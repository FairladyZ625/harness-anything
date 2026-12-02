import { compileTaskMutationWrite } from "@harness-anything/application/internal/commands/task-mutation-write.ts";
import { assertEntityAssignment, assignmentFromRelations } from "./entity-assignment-runtime.ts";
import { preparedSubmission, type PreparedSubmissionAction } from "./submission-preparation.ts";
import { readCloseoutSubmission, submissionAnchorDriftWarnings, submissionStopped } from "./repo-cell-submit.ts";
import {
  canEdgeSelfCleanHistoricalTask,
  compileTaskLifecycleWrite,
  isHistoricalTaskCleanupAction,
  taskCompletionNext,
  getExecutableEntityAction,
  isTaskEvent,
  isSameExecution,
  sameWriteSource,
  parseDocWriteIntent,
  serializeEventHead,
  serializePersistedCanonicalEvent,
  sha256Text,
  type DocClaimRef,
  type DocEventChange,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import { adjudicateDocIntent, claimBytes, recycleClaims, rejectDocSyncAction } from "./doc-sync-actions.ts";
import { someQueryEvent } from "@harness-anything/application/internal/queries/repo-cell-event-query.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import { readCompletionContext } from "./task-completion-read.ts";
import { assertTaskTransitionDocumentReady, readOnDiskBody } from "./transition-document-access.ts";
import { enrichCarriedCloseoutFacts } from "./submit-closeout-facts.ts";
import type { RepoCellActionContext, RepoCellOperationalContext } from "./repo-cell-types.ts";
import { archiveTaskOnComplete } from "./repo-cell-task-auto-archive.ts";
import { reviewerArtifactsForReview } from "./reviewer-artifact-publication.ts";
import { runTaskActionCatalogRuntime } from "./task-action-catalog-runtime.ts";
import { relationDirectionRegistry } from "./artifact-entity-action.ts";
import { resolveWriteSessionIdentity } from "./session-identity/index.ts";
import { retireTaskAwaitsAtTerminalStatus } from "@harness-anything/application/internal/commands/terminal-awaits-retirement.ts";
import { reviewExecutionSelection } from "./repo-cell-execution-selection.ts";

export type TaskCommandWithDocsAction = RepoTaskAction & {
  readonly docChanges: readonly {
    readonly path: string;
    readonly baseBlobSha256: string | null;
    readonly policyId: string;
    readonly candidate: {
      readonly ref: string;
      readonly sha256: string;
      readonly size: number;
      readonly mediaType: string;
    };
  }[];
  readonly mirrorBaseCut?: {
    readonly revision: number;
    readonly headDigest: string;
  };
};

// Class-A sync (design-v2 §3): one serial cell command carries the lifecycle
// intent AND the locally changed task-package documents with their mirror
// base cut. Holder, document base, and transition are adjudicated together —
// any conflict voids the whole command, so a task can never complete at the
// center while its closing documents stay behind on the edge.
export async function runTaskCommandWithDocs(
  cell: RepoCellOperationalContext,
  action: TaskCommandWithDocsAction,
  binding: RepoCellBinding,
): Promise<WriteReceipt> {
  const { docChanges, mirrorBaseCut, ...taskAction } = action,
    taskId = cell.requiredCellText(taskAction.taskId, "taskId");
  if (
    taskAction.kind === "task-submit" &&
    ["submission", "fromFile", "jsonInput"].some((key) => taskAction[key] !== undefined)
  )
    throw cell.cellCodedError("invalid_command", "Submit derives its packet from closeout.md.");
  const head = cell.store.readHead(),
    headRevision = head?.revision ?? 0,
    opId = cell.operationId(action, binding, cell.input.repoId, headRevision);
  if (taskAction.kind === "task-complete" && taskAction.resolvedBy === undefined) {
    const current = await cell.service.read(taskId),
      decision = taskCompletionNext(
        current.snapshot,
        readCompletionContext(cell.projection, taskId, current.snapshot, current.status, cell.rootDir, binding.actor),
        typeof taskAction.executionId === "string" ? taskAction.executionId : undefined,
      );
    if (decision.blocker)
      return cell.completionStopped(opId, current.snapshot, decision.executionId ?? "", decision.blocker, []);
  }
  // A carried base must be a real cut in this center's history. Unrelated
  // events may advance the head; the document adjudication below compares
  // each carried path's base against its current blob in the same queue turn.
  if (!mirrorBaseCutMatches(cell, mirrorBaseCut)) return cell.rejected(opId, "mirror_behind_center");
  const reservingTaskId =
    getExecutableEntityAction(taskAction.kind)?.execution?.lifecycle?.coordination === "reserve" ? taskId : undefined;
  if (reservingTaskId !== undefined) {
    binding = {
      ...binding,
      taskClaimant: await assertEntityAssignment(
        assignmentFromRelations(cell.projection, `task/${taskId}`),
        binding,
        cell.now(),
      ),
    };
  }
  let unleasedTaskCommandId = reservingTaskId;
  if (taskAction.kind === "task-submit" && taskAction.amend === true && typeof taskAction.executionId === "string") {
    const acceptedOp = cell.projection.readTaskSubmissionOperation(taskId, taskAction.executionId),
      accepted = acceptedOp === null ? null : cell.store.readEvent(acceptedOp);
    if (
      accepted &&
      isTaskEvent(accepted) &&
      accepted.type === "execution_submitted" &&
      accepted.taskId === taskId &&
      accepted.payload.execution.executionId === taskAction.executionId &&
      isSameExecution(accepted.actor, binding.actor) &&
      sameWriteSource(accepted.source, binding.source)
    )
      unleasedTaskCommandId = taskId;
  }
  const lease = cell.projection.currentLease(taskId, cell.now());
  if (
    unleasedTaskCommandId === undefined &&
    binding.executionPrincipal === undefined &&
    isHistoricalTaskCleanupAction(taskAction) &&
    canEdgeSelfCleanHistoricalTask({
      action: taskAction,
      task: cell.projection.read(taskId).snapshot.task,
      lease,
      actor: binding.actor,
    })
  )
    unleasedTaskCommandId = taskId;
  const intent = parseDocWriteIntent(
    {
      schema: "doc-write-intent/v1",
      executionId: lease?.phase === "held" ? lease.executionId : null,
      baseLedgerSha: cell.store.currentCut(),
      changes: docChanges,
    },
    cell.input.repoId,
  );
  const docOpId = cell.operationId(
    {
      kind: "doc-submit",
      executionId: intent.executionId,
      baseLedgerSha: intent.baseLedgerSha,
      changes: docChanges,
    },
    binding,
    cell.input.repoId,
    headRevision,
  );
  if (taskAction.kind === "task-review-execution") {
    try {
      const current = await cell.service.read(taskId),
        selection = reviewExecutionSelection(taskAction, current.snapshot, taskId),
        submittedOp = cell.projection.readTaskSubmissionOperation(taskId, selection.executionId),
        submitted = submittedOp === null ? null : cell.store.readEvent(submittedOp);
      if (!mirrorBaseCut || !submitted || submitted.workspaceRevision > mirrorBaseCut.revision)
        throw cell.cellCodedError("invalid_proof", "Review report must observe the current submitted cut.");
      const artifacts = reviewerArtifactsForReview(cell, taskAction, binding, intent);
      if (!artifacts) throw cell.cellCodedError("review_report_missing", "Review requires its declared report.");
      return await runTaskActionCatalogRuntime(cell, taskAction, binding, artifacts);
    } finally {
      recycleClaims(cell.rootDir, intent);
    }
  }
  const adjudication = adjudicateDocIntent(
    {
      binding,
      workspaceId: cell.input.repoId,
      store: cell.store,
      projection: cell.projection,
      now: cell.now,
      taskDocumentChannel: "task-command",
      taskId,
      ...(unleasedTaskCommandId === undefined ? {} : { unleasedTaskCommandId }),
    },
    intent,
    docChanges.map((change) => claimBytes(cell.rootDir, change.candidate.ref as DocClaimRef)),
    lease?.phase === "held" ? lease : null,
    docOpId,
  );
  if (!adjudication.accepted)
    return {
      ...rejectDocSyncAction(opId, adjudication.code, adjudication.detail),
      authorizationDecision: adjudication.authorizationDecision,
      taskId,
      docSync: {
        outcome: "not_applied",
        code: adjudication.code,
        transition: "blocked",
      },
    } as WriteReceipt;
  const carriedChanges = adjudication.decision.event.payload.changes.filter(
    (change): change is DocEventChange => change.candidate !== null,
  );
  // Task-carried documents are prose slots — progress.md, the lifecycle contract documents. Raw bytes
  // reach a task only through its declared artifact route, so a non-text blob here is a routing error.
  const carriedBlobs = adjudication.decision.blobs.map((blob) => {
    if (typeof blob.body !== "string")
      throw cell.cellCodedError("invalid_command", "task-carried documents must be UTF-8 text");
    return { ...blob, body: blob.body };
  });
  if (carriedChanges.length !== adjudication.decision.event.payload.changes.length)
    throw cell.cellCodedError("invalid_command", "task-carried documents cannot contain retirement changes");
  if (taskAction.kind === "task-progress-append") {
    try {
      const progress = cell.appendProgress(taskAction, binding, {
        changes: carriedChanges,
        blobs: carriedBlobs,
      });
      return {
        ...progress,
        docSync: {
          outcome: progress.outcome === "applied" ? "applied" : "not_applied",
          code: progress.code ?? null,
          transition:
            progress.outcome === "pending" ? "pending" : progress.outcome === "applied" ? "applied" : "rejected",
          paths: docChanges.map((change) => change.path),
        },
      } as WriteReceipt;
    } finally {
      recycleClaims(cell.rootDir, intent);
    }
  }
  // The lifecycle service publishes one task event whose carried-document
  // claims and machine lifecycle claims share the same canonical commit.
  // Projection replay therefore restores both sides after any crash.
  const resolvedLifecycle = getExecutableEntityAction(taskAction.kind)?.execution?.lifecycle,
    bodyOverrides = new Map<string, string>(
      carriedChanges.map((change) => {
        const blob = carriedBlobs.find((candidate) => candidate.sha256 === change.candidate!.sha256);
        if (!blob) throw cell.cellCodedError("content_not_ready", `Candidate body for ${change.path} is unavailable.`);
        return [change.path, blob.body] as const;
      }),
    );
  if (resolvedLifecycle?.coordination === "reserve" && taskAction.dryRun !== true)
    try {
      assertTaskTransitionDocumentReady({
        rootDir: cell.rootDir,
        projection: cell.projection,
        taskId,
        slot: "task.plan",
        transition: "task.start",
        bodyOverrides,
      });
    } catch (error) {
      recycleClaims(cell.rootDir, intent);
      throw error;
    }
  const current = await cell.service.read(taskId);
  let completionExecutionId: string | null = null;
  if (taskAction.kind === "task-complete" && taskAction.resolvedBy === undefined) {
    const context = readCompletionContext(
        cell.projection,
        taskId,
        current.snapshot,
        current.status,
        cell.rootDir,
        binding.actor,
      ),
      decision = taskCompletionNext(
        current.snapshot,
        context,
        typeof taskAction.executionId === "string" ? taskAction.executionId : undefined,
      );
    if (decision.blocker) {
      recycleClaims(cell.rootDir, intent);
      return cell.completionStopped(opId, current.snapshot, decision.executionId ?? "", decision.blocker, []);
    }
    completionExecutionId = decision.executionId;
  }
  const submittedExecutionId =
    taskAction.kind === "task-submit"
      ? typeof taskAction.executionId === "string"
        ? taskAction.executionId
        : current.snapshot.lease?.executionId
      : undefined;
  let submittedAction = taskAction,
    effectiveCarriedChanges: readonly DocEventChange[] = carriedChanges,
    effectiveCarriedBlobs: readonly {
      readonly sha256: string;
      readonly size: number;
      readonly mediaType: string;
      readonly body: string;
    }[] = carriedBlobs,
    anchorDriftWarnings: readonly string[] = [];
  if (submittedExecutionId) {
    const derived = await readCloseoutSubmission(
      cell,
      taskId,
      submittedExecutionId,
      current.snapshot,
      (taskAction as PreparedSubmissionAction)[preparedSubmission]!.delivery!,
      bodyOverrides,
      { changes: carriedChanges, revision: headRevision + 1 },
      taskAction.amend !== true &&
        Boolean(
          current.snapshot.executions.find((execution) => execution.executionId === submittedExecutionId)?.submission,
        ),
    );
    if (!derived.ok) {
      recycleClaims(cell.rootDir, intent);
      return submissionStopped(
        cell,
        taskAction,
        binding,
        current.snapshot,
        submittedExecutionId,
        current.packagePath,
        derived.error,
      );
    }
    const enrichedCarried = enrichCarriedCloseoutFacts({
      cell,
      taskId,
      opId,
      docOpId,
      binding,
      executionId: intent.executionId,
      activeLease: intent.executionId === null ? null : lease,
      ...(unleasedTaskCommandId === undefined ? {} : { unleasedTaskCommandId }),
      submission: derived.submission,
      bodyOverrides,
      changes: effectiveCarriedChanges,
      blobs: effectiveCarriedBlobs,
    });
    if (!enrichedCarried.ok) {
      recycleClaims(cell.rootDir, intent);
      return "rejected" in enrichedCarried
        ? enrichedCarried.rejected
        : submissionStopped(
            cell,
            taskAction,
            binding,
            current.snapshot,
            submittedExecutionId,
            current.packagePath,
            enrichedCarried.invalidError,
          );
    }
    effectiveCarriedChanges = enrichedCarried.changes;
    effectiveCarriedBlobs = enrichedCarried.blobs;
    anchorDriftWarnings = [
      ...derived.warnings,
      ...submissionAnchorDriftWarnings(
        current.snapshot.executions.find((execution) => execution.executionId === submittedExecutionId)?.submission,
        derived.submission,
      ),
    ];
    submittedAction = { ...taskAction, executionId: submittedExecutionId, submission: derived.submission };
  }
  const normalized = cell.buildCommand(
      {
        ...submittedAction,
        ...(completionExecutionId ? { executionId: completionExecutionId } : {}),
      } as RepoTaskAction,
      taskId,
      binding,
      cell.input.repoId,
      current.snapshot.revision,
      cell.rootDir,
      current.snapshot,
      current.packagePath,
      undefined,
      cell.projection,
    ),
    command = cell.withServerMeta(
      normalized,
      cell.store.readTaskEvent(normalized.opId),
      cell.store.readHead()?.revision ?? 0,
      cell.now(),
    ),
    proof = await cell.proofFor(command, current.snapshot, binding, cell.projection);
  let transition: Awaited<ReturnType<typeof cell.service.executeWithDocuments>>;
  try {
    transition = await cell.service.executeWithDocuments(command, proof, {
      changes: effectiveCarriedChanges,
      blobs: effectiveCarriedBlobs,
    });
  } finally {
    recycleClaims(cell.rootDir, intent);
  }
  if (transition.outcome === "applied" && transition.event && transition.proof) {
    retireTaskAwaitsAtTerminalStatus({
      taskId,
      status: transition.snapshot.task?.status,
      binding,
      opId: command.opId,
      authorizationDecision: binding.authorizationDecision ?? null,
      context: {
        rootDir: cell.rootDir,
        repositoryId: cell.input.repoId,
        store: cell.store,
        projection: cell.projection,
        now: cell.now,
        sessionIdentity: (value) => resolveWriteSessionIdentity(value, cell.projection),
        relationDirections: () => relationDirectionRegistry(cell.projection, cell.input.repoId),
        ...(cell.input.killpoint ? { killpoint: cell.input.killpoint } : {}),
      },
    });
    const publication = cell.publicPublication(cell.store.publication(transition.event)),
      receipt = cell.lifecycleReceipt(
        transition.event,
        transition.snapshot,
        publication,
        transition.proof,
        proof.authorizationDecision,
      ),
      archive =
        taskAction.kind === "task-complete"
          ? archiveTaskOnComplete(cell, taskId, transition.snapshot, binding)
          : { receipt: null, warning: null },
      warnings = [...anchorDriftWarnings, ...(archive.warning ? [archive.warning] : [])];
    return {
      ...receipt,
      ...(warnings.length ? { warnings } : {}),
      ...(archive.receipt ? { steps: [archive.receipt] } : {}),
      taskId,
      docSync: {
        outcome: "applied",
        revision: transition.revision,
        commitSha: publication.commitSha,
        cut: publication.cut,
        transition: "applied",
        paths: docChanges.map((change) => change.path),
      },
    } as WriteReceipt;
  }
  if (transition.outcome === "pending")
    return {
      outcome: "pending",
      opId: command.opId,
      revision: transition.revision,
      evidence: transition.evidence,
      visibility: transition.visibility,
      proof: transition.proof,

      taskId,
      docSync: {
        outcome: "pending",
        code: transition.code ?? null,
        transition: "pending",
        paths: docChanges.map((change) => change.path),
      },
    } as WriteReceipt;
  return {
    ...cell.rejected(command.opId, transition.code ?? "publication_unknown"),
    taskId,
    docSync: {
      outcome: "not_applied",
      code: transition.code ?? "publication_unknown",
      transition: "rejected",
      paths: docChanges.map((change) => change.path),
    },
  } as WriteReceipt;
}

export function taskSurfaceWrite(
  cell: RepoCellActionContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
): WriteReceipt {
  return taskSurfaceWriteAt(cell, action, binding, cell.now());
}

export function taskSurfaceWriteAt(
  cell: RepoCellActionContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  occurredAt: string,
): WriteReceipt {
  const prepared = prepareTaskSurfaceWriteAt(cell, action, binding, occurredAt);
  if (!("compiled" in prepared)) return prepared;
  return acceptPreparedTaskSurfaceWrites(cell, [prepared])[0]!;
}

export interface PreparedTaskSurfaceWrite {
  readonly compiled: ReturnType<typeof compileTaskLifecycleWrite>;
  readonly taskId: string;
  readonly action: RepoTaskAction;
  readonly authorizationDecision: ReturnType<RepoCellActionContext["taskMutation"]>["authorizationDecision"];
  readonly report: { readonly command: string; readonly reason: string; readonly fields: readonly string[] };
}

export function prepareTaskSurfaceWriteAt(
  cell: RepoCellActionContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  occurredAt: string,
  assigned?: { readonly workspaceRevision: number; readonly opId?: string },
): WriteReceipt | PreparedTaskSurfaceWrite {
  const taskId = cell.requiredCellText(
      action.kind === "task-supersede" ? action.oldTaskId : action.taskId,
      action.kind === "task-supersede" ? "oldTaskId" : "taskId",
    ),
    current = cell.projection.read(taskId);
  if (!cell.projectionReady(current) || !current.snapshot.task || !current.packagePath)
    throw cell.cellCodedError("task_not_found", `Create or import task ${taskId} before running ${action.kind}.`);
  const snapshot = current.snapshot,
    original = snapshot.task!,
    mutation = cell.taskMutation(action, original, snapshot, binding),
    canonicalAction = cell.withoutDryRun(action),
    canonicalOpId = cell.operationId(canonicalAction, binding, cell.input.repoId, snapshot.revision);
  if (action.dryRun === true)
    return cell.previewResult(
      `preview:${canonicalOpId}`,
      {
        taskId,
        command: action.kind,
        eventType: mutation.type,
        mutation: mutation.audit,
        task: mutation.task,
      },
      snapshot.revision,
      action.kind,
    );
  if (mutation.type === "lease_released" && mutation.execution === undefined) {
    const reservation = mutation.releasedLease;
    if (!reservation) throw cell.cellCodedError("invalid_command", "A reservation release requires the current lease.");
    const published = someQueryEvent(
      cell.store,
      { eventType: "execution_started", entity: `task/${taskId}` },
      (event) =>
        isTaskEvent(event) &&
        event.type === "execution_started" &&
        event.taskId === taskId &&
        event.payload.execution.executionId === reservation.executionId,
    );
    if (published)
      throw cell.cellCodedError(
        "projection_pending",
        [
          `Execution ${reservation.executionId} is canonical but missing from the projection; `,
          "retry after projection rebuild.",
        ].join(""),
      );
    cell.projection.releaseLease(reservation);
    const revision = cell.store.readHead()?.revision ?? snapshot.revision;
    return {
      outcome: "no_changes",
      opId: canonicalOpId,
      revision,
      code: "no_changes",
      origin: "task-release",
      evidence: `projection-reservation-released:${reservation.executionId}`,
      visibility: "center",
      proof: {
        committedRevision: revision,
        appliedCut: revision,
        durable: true,
        canonicalVisible: true,
        worktreeVisible: true,
      },
      authorizationDecision: mutation.authorizationDecision ?? null,

      taskId,
      executionId: reservation.executionId,
      report: {
        command: action.kind,
        reason: mutation.audit.reason,
        fields: mutation.audit.fields,
      },
    } as WriteReceipt;
  }
  const opId = assigned?.opId ?? canonicalOpId,
    existing = cell.store.readEvent(opId);
  if (existing) return cell.receiptForOperation(opId, binding);
  const compiled = compileTaskMutationWrite({
    taskId,
    packagePath: current.packagePath,
    snapshot,
    mutation,
    binding,
    opId,
    workspaceRevision: assigned?.workspaceRevision ?? (cell.store.readHead()?.revision ?? 0) + 1,
    occurredAt,
    readDocument: (target) => {
      const active = cell.projection.readDocument(target),
        read = active.document ? active : (cell.projection.readDocumentHistory?.(target) ?? active);
      if (!cell.projectionReady(read))
        throw cell.cellCodedError(
          "content_not_ready",
          `Retry ${action.kind} after document projection ${target} catches up.`,
        );
      // A title amend re-renders the plan heading from the canonical body, so unsynced local
      // edits at that path would be replaced on the worktree — preserved only into a hidden
      // conflict scratch. Refuse first: sync (or restore), then amend.
      if (target === `${current.packagePath}/task_plan.md` && read.document !== null) {
        const onDisk = readOnDiskBody(cell.rootDir, target),
          canonical = onDisk === null ? null : sha256Text(onDisk.replace(/\r\n?/gu, "\n"));
        if (canonical !== read.document.blobSha256) {
          const worktreeRevision = cell.store.followerStatus().worktree.cut?.revision ?? 0;
          if (worktreeRevision < read.document.workspaceRevision)
            throw cell.cellCodedError(
              "materialization_failed",
              `Task ${taskId} plan ${target} is awaiting worktree revision ${read.document.workspaceRevision}. Retry the amend after publication.`,
            );
          throw cell.cellCodedError(
            "plan_local_modified",
            [
              `Task ${taskId} plan ${target} has local changes that ha doc sync has not submitted; `,
              "run ha doc sync --submit --task <task-id> (or restore the published body) before ha task amend, ",
              "because a title amend rewrites the plan from the canonical body.",
            ].join(""),
          );
        }
      }
      const repairBody =
        target === `${current.packagePath}/task-contract.json` && typeof action.repairTaskContractBody === "string"
          ? action.repairTaskContractBody
          : null;
      return repairBody !== null
        ? { path: target, body: repairBody, blobSha256: sha256Text(repairBody) }
        : read.document
          ? { path: target, body: read.document.body, blobSha256: read.document.blobSha256 }
          : null;
    },
    completionContext: (next) => readCompletionContext(cell.projection, taskId, next, current.status, cell.rootDir),
  });
  return {
    compiled,
    taskId,
    action,
    authorizationDecision: mutation.authorizationDecision,
    report: { command: action.kind, reason: mutation.audit.reason, fields: mutation.audit.fields },
  };
}

export function acceptPreparedTaskSurfaceWrites(
  cell: RepoCellActionContext,
  prepared: readonly PreparedTaskSurfaceWrite[],
): readonly WriteReceipt[] {
  if (prepared.length === 0) return [];
  const terminal = prepared.at(-1)!,
    appended = cell.store.append({
      ...terminal.compiled,
      preceding: prepared.slice(0, -1).map(({ compiled }) => compiled),
    }),
    publication = cell.publicPublication(appended);
  for (const member of prepared) cell.projection.apply(member.compiled.event, member.compiled.plan);
  cell.input.killpoint?.("after_store_commit");
  const receipts = prepared.map((member) => {
    const receipt = cell.lifecycleReceipt(
      member.compiled.event,
      cell.projection.read(member.taskId).snapshot,
      publication,
      cell.receiptProof(member.compiled.event, publication),
      member.authorizationDecision,
    );
    return {
      ...receipt,
      mode: member.action.kind === "task-delete" ? "soft" : undefined,
      report: member.report,
    } as WriteReceipt;
  });
  cell.input.killpoint?.("before_response_write");
  cell.input.killpoint?.("after_response_write");
  return receipts;
}

export function mirrorBaseCutMatches(cell: Pick<RepoCellActionContext, "store">, mirrorBaseCut: unknown): boolean {
  if (mirrorBaseCut === undefined) return true;
  if (
    mirrorBaseCut === null ||
    typeof mirrorBaseCut !== "object" ||
    typeof (mirrorBaseCut as { readonly revision?: unknown }).revision !== "number" ||
    typeof (mirrorBaseCut as { readonly headDigest?: unknown }).headDigest !== "string"
  )
    return false;
  const cut = mirrorBaseCut as { readonly revision: number; readonly headDigest: string },
    headRevision = cell.store.readHead()?.revision ?? 0,
    baseEvent = cell.store.readEventAtRevision?.(cut.revision);
  return (
    cut.revision <= headRevision &&
    baseEvent !== undefined &&
    baseEvent !== null &&
    cut.headDigest ===
      `sha256:${sha256Text(
        serializeEventHead({
          revision: baseEvent.workspaceRevision,
          opId: baseEvent.opId,
          eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(baseEvent))}`,
        }),
      )}`
  );
}
