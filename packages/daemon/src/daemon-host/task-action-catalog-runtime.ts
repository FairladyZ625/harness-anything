import { assertEntityAssignment, assignmentFromRelations } from "./entity-assignment-runtime.ts";
import {
  canStartExecution,
  evaluateTaskActionCapability,
  getExecutableEntityAction,
  getTaskActionForTransition,
  heldLeaseForExecutionActor,
  revisionIssues,
  TASK_LIFECYCLE_TRANSITIONS,
  taskLifecycleNextActions,
  type EntityActionContract,
  type EntityActionUnmetCriterionV1,
  type TaskLifecycleCommand,
  type TaskRiskTierAdviceV1,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import { executionArrangementAllows } from "@harness-anything/kernel/internal/domain/task-execution-arrangement.ts";
import { TaskLifecycleContractError } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { actionCriterionFailure, attributeCellCriterion } from "./repo-cell-errors.ts";
import { relationDirectionRegistry } from "./artifact-entity-action.ts";
import { resolveWriteSessionIdentity } from "./session-identity/index.ts";
import { retireTaskAwaitsAtTerminalStatus } from "@harness-anything/application/internal/commands/terminal-awaits-retirement.ts";
import { actorHint, runtimeSessionDispatchRole } from "./repo-cell-proof.ts";
import { readEffectiveCloseoutGates } from "./repo-cell-settings-state.ts";
import { assertCurrentSubmittedExecution } from "./repo-cell-execution-selection.ts";
import { leaseTtlMs, type RepoCellBinding, type RepoTaskAction, type Snapshot } from "./repo-cell-types.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import { reviewerArtifactsForReview } from "./reviewer-artifact-publication.ts";

const REVISION_CRITERION = "task-lifecycle-contract-support/revisionIssues";
const START_CRITERION = "task-lifecycle-command-transitions/canStartExecution";
const SUBMIT_VALIDATION_CRITERION = "task-lifecycle-command-transitions/submit.validate";
const SUBMIT_PROOF_CRITERION = "repo-cell-proof/proofFor.SubmitExecution";

function taskRiskTierAdvice(snapshot: Snapshot): TaskRiskTierAdviceV1 {
  const metadata = snapshot.task?.metadata,
    declaredTier = metadata?.riskTier ?? "medium",
    profileId = metadata?.profileId ?? "baseline";
  return {
    schema: "task-risk-tier-advice/v1",
    declaredTier,
    suggestedTier: declaredTier,
    profileId,
    reasons: [
      `task declares ${declaredTier}; its frozen ${profileId} profile remains in effect at start`,
      "delivery changes are assessed at submit and may only raise the effective tier",
    ],
  };
}

export async function runTaskActionCatalogRuntime(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  carriedReview?: NonNullable<ReturnType<typeof reviewerArtifactsForReview>>,
): Promise<WriteReceipt> {
  // A reviewer runtime session may only record a review; every other task action belongs to an
  // implementation executor. This runs before lease and transition checks so a reviewer can never
  // reach a path that would open or mutate an implementation iteration.
  const actorRuntime = runtimeSessionDispatchRole(cell.projection, cell.rootDir, binding.actor);
  if (actorRuntime?.role === "reviewer" && action.kind !== "task-review-execution")
    throw cell.cellCodedError(
      "runtime_reviewer_lifecycle_forbidden",
      `Reviewer runtime ${actorRuntime.runtimeSessionId} may only record a review; ${action.kind} belongs to an ` +
        "implementation executor and would mutate the task's implementation iteration.",
    );
  const taskId = cell.requiredCellText(action.taskId, "taskId"),
    current = await cell.service.read(taskId),
    expectedRevision = Number.isSafeInteger(action.expectedVersion)
      ? Number(action.expectedVersion)
      : current.snapshot.revision,
    contract = getExecutableEntityAction(action.kind),
    lifecycle = contract?.execution?.lifecycle,
    preview = lifecycle?.coordination === "reserve" && action.dryRun === true,
    evaluations =
      contract?.target.kind === "task"
        ? evaluateTaskActionCapability({
            action: contract,
            snapshot: current.snapshot,
            actor: binding.actor,
            closeoutGates: readEffectiveCloseoutGates(cell.projection, current.snapshot),
            invocation: {
              taskId,
              ...(typeof action.executionId === "string" ? { executionId: action.executionId } : {}),
              ...(typeof action.reviewId === "string" ? { reviewId: action.reviewId } : {}),
              ...(action.asOwner === true ? { asOwner: true } : {}),
              ...(action.kind === "task-submit" ? { amend: action.amend === true } : {}),
            },
          })
        : [],
    activeLease = cell.projection.currentLease(taskId, cell.now());
  if (lifecycle?.coordination === "reserve")
    binding = {
      ...binding,
      taskClaimant: await assertEntityAssignment(
        assignmentFromRelations(cell.projection, `task/${taskId}`),
        binding,
        cell.now(),
      ),
    };
  if (!current.snapshot.task) throw cell.cellCodedError("entity_not_found", `Task ${taskId} does not exist.`);
  if (
    lifecycle?.coordination === "reserve" &&
    !preview &&
    activeLease &&
    ["held", "reserving"].includes(activeLease.phase)
  ) {
    if (
      heldLeaseForExecutionActor(current.snapshot, activeLease.executionId, binding.actor) &&
      JSON.stringify(activeLease.source) === JSON.stringify(binding.source)
    ) {
      // The caller's own preconditions are checked before the held lease is reported as reused:
      // `no_changes` must mean "already in the state you named", never "a lease exists".
      if (contract && expectedRevision !== current.snapshot.revision)
        return revisionRejection(cell, action, binding, current.snapshot, contract);
      if (contract && typeof action.executionId === "string" && action.executionId !== activeLease.executionId)
        return taskActionRejection(
          cell,
          action,
          binding,
          current.snapshot,
          contract,
          [criterionEvaluation(evaluations, START_CRITERION)],
          cell.failed(
            cell.operationId(action, binding, cell.input.repoId, current.snapshot.revision),
            cell.cellCodedError(
              "invalid_transition",
              `Task ${taskId} lease is held for execution ${activeLease.executionId}, not ${action.executionId}.`,
              {
                kind: "validation",
                entity: `task ${taskId}`,
                field: "executionId",
                actual: `held execution=${activeLease.executionId} revision=${String(current.snapshot.revision)}`,
                expectation:
                  `Re-read the task and retry with --execution-id ${activeLease.executionId} ` +
                  `--expected-version ${String(current.snapshot.revision)}`,
              },
            ),
            contract,
            action,
          ),
        );
      if (
        action.kind === "task-start" &&
        !executionArrangementAllows(
          current.snapshot,
          binding.actor,
          typeof action.arrangementId === "string" ? action.arrangementId : undefined,
          binding.source,
        )
      )
        return taskActionRejection(
          cell,
          action,
          binding,
          current.snapshot,
          contract!,
          [criterionEvaluation(evaluations, START_CRITERION)],
          cell.failed(
            cell.operationId(action, binding, cell.input.repoId, current.snapshot.revision),
            cell.cellCodedError("invalid_proof", "This execution arrangement has not handed this round to the caller"),
            contract!,
            action,
          ),
        );
      const revision = current.snapshot.revision;
      return {
        outcome: "no_changes",
        code: "no_changes",
        origin: "daemon",
        opId: `noop:${cell.operationId(action, binding, cell.input.repoId, revision)}`,
        revision,
        evidence: JSON.stringify({ noOp: true, taskId, executionId: activeLease.executionId }),
        visibility: "center",
        proof: {
          committedRevision: revision,
          appliedCut: revision,
          durable: true,
          canonicalVisible: true,
          worktreeVisible: true,
        },
        taskId,
        executionId: activeLease.executionId,
        changedPaths: [],
        worktreeVisible: true,
        summary: `reused active execution ${activeLease.executionId}`,
        riskTierAdvice: taskRiskTierAdvice(current.snapshot),
      } as WriteReceipt;
    }
    if (!contract) throw new Error(`Task Action ${action.kind} is not declared.`);
    const leaseEvaluation = criterionEvaluation(evaluations, START_CRITERION),
      rejected = {
        ...cell.rejected(
          cell.operationId(action, binding, cell.input.repoId, current.snapshot.revision),
          "lease_conflict",
        ),
        rejectionExplanation:
          `Task ${taskId} has an active ${activeLease.phase} lease for execution ${activeLease.executionId}, ` +
          `held by ${actorHint(activeLease.actor)} until ${activeLease.expiresAt}; wait until it expires or ask ` +
          `that holder to run ha task release ${taskId}.`,
      };
    return taskActionRejection(cell, action, binding, current.snapshot, contract, [leaseEvaluation], rejected);
  }
  const submitValidationEvaluation = evaluations.find(
      ({ criterionRef }) => criterionRef === SUBMIT_VALIDATION_CRITERION,
    ),
    submitLeaseEvaluation = evaluations.find(({ criterionRef }) => criterionRef === SUBMIT_PROOF_CRITERION),
    submitValidationUnmet = submitValidationEvaluation?.status === "unmet",
    submitLeaseUnmet = submitLeaseEvaluation?.status === "unmet";
  if (
    action.kind === "task-submit" &&
    action.amend === true &&
    typeof action.executionId === "string" &&
    action.executionId.trim()
  )
    assertCurrentSubmittedExecution(current.snapshot, taskId, action.executionId);
  if (action.kind === "task-submit" && submitLeaseUnmet && contract)
    return submitActionRejection(cell, action, binding, current.snapshot, contract, submitLeaseEvaluation);
  if (lifecycle?.coordination === "reserve" && !preview)
    cell.assertTaskTransitionDocumentReady({
      rootDir: cell.rootDir,
      projection: cell.projection,
      taskId,
      slot: "task.plan",
      transition: "task.start",
    });
  let normalized: ReturnType<RepoCellOperationalContext["buildCommand"]>;
  try {
    normalized = cell.buildCommand(
      preview ? cell.withoutDryRun(action) : action,
      taskId,
      binding,
      cell.input.repoId,
      expectedRevision,
      cell.rootDir,
      current.snapshot,
      current.packagePath,
      carriedReview
        ? (() => {
            const index = carriedReview.changes.findIndex((change) => change.path.endsWith(".md")),
              change = index >= 0 ? carriedReview.changes[index]! : carriedReview.changes[0]!,
              blob = index >= 0 ? carriedReview.blobs[index]! : carriedReview.blobs[0]!;
            return { path: change.path, body: blob.body };
          })()
        : undefined,
      cell.projection,
    );
  } catch (error) {
    const rejection = taskActionFailure(
      cell,
      action,
      binding,
      current.snapshot,
      contract,
      evaluations,
      attributeInvocationFailure(error, contract),
    );
    if (rejection) return rejection;
    throw error;
  }
  if (action.kind === "task-submit" && submitValidationUnmet && contract)
    return submitActionRejection(cell, action, binding, current.snapshot, contract, submitValidationEvaluation);
  if (
    contract?.target.kind === "task" &&
    revisionIssues(current.snapshot, {
      ...normalized,
      workspaceRevision: current.snapshot.revision + 1,
    } as TaskLifecycleCommand).length > 0
  )
    return revisionRejection(cell, action, binding, current.snapshot, contract);
  if (lifecycle?.coordination === "reserve") {
    const commandFields = normalized as unknown as Readonly<Record<string, unknown>>,
      executionId = commandFields[lifecycle.targetIdField];
    if (typeof executionId !== "string")
      throw cell.cellCodedError("invalid_command", `${lifecycle.commandType} requires a target entity id.`);
    if (!canStartExecution(current.snapshot, executionId) && contract) {
      const activeExecution = current.snapshot.executions.find(
          (candidate) => candidate.state === "active" && candidate.iteration === current.snapshot.task?.iteration,
        ),
        rejected = activeExecution
          ? cell.failed(
              cell.operationId(action, binding, cell.input.repoId, current.snapshot.revision),
              cell.cellCodedError(
                "invalid_transition",
                `Current task round already has active execution ${activeExecution.executionId}.`,
                {
                  kind: "validation",
                  entity: `task ${taskId}`,
                  field: "executionId",
                  actual:
                    `active execution=${activeExecution.executionId} ` +
                    `status=${current.snapshot.task?.status ?? "missing"} ` +
                    `node=${current.snapshot.task?.currentNode ?? "missing"}`,
                  expectation:
                    `Current round already has active execution ${activeExecution.executionId}; ` +
                    `run ha task start ${taskId} without --execution-id, or with ` +
                    `--execution-id ${activeExecution.executionId}, to rejoin it`,
                },
              ),
              contract,
              action,
            )
          : undefined;
      return taskActionRejection(
        cell,
        action,
        binding,
        current.snapshot,
        contract,
        [criterionEvaluation(evaluations, START_CRITERION)],
        rejected,
      );
    }
  }
  if (preview && lifecycle) {
    const commandFields = normalized as unknown as Readonly<Record<string, unknown>>,
      executionId = commandFields[lifecycle.targetIdField];
    if (typeof executionId !== "string")
      throw cell.cellCodedError("invalid_command", `${lifecycle.commandType} requires a target entity id.`);
    return cell.previewResult(
      `preview:${normalized.opId}`,
      {
        taskId,
        executionId,
        ttlMs: typeof commandFields.ttlMs === "number" ? commandFields.ttlMs : leaseTtlMs,
        admissible: canStartExecution(current.snapshot, executionId),
      },
      current.snapshot.revision,
      action.kind,
    );
  }
  const command = cell.withServerMeta(
    normalized,
    cell.store.readTaskEvent(normalized.opId),
    cell.store.readHead()?.revision ?? 0,
    cell.now(),
  );
  let authorityProof: Awaited<ReturnType<RepoCellOperationalContext["proofFor"]>>;
  try {
    authorityProof = await cell.proofFor(command, current.snapshot, binding, cell.projection);
  } catch (error) {
    const rejection = taskActionFailure(cell, action, binding, current.snapshot, contract, evaluations, error);
    if (rejection) return rejection;
    throw error;
  }
  let result: Awaited<ReturnType<RepoCellOperationalContext["service"]["execute"]>>;
  try {
    const reviewerArtifacts =
      carriedReview ??
      (action.kind === "task-review-execution" ? reviewerArtifactsForReview(cell, action, binding) : null);
    result = reviewerArtifacts
      ? await cell.service.executeWithDocuments(command, authorityProof, reviewerArtifacts)
      : await cell.service.execute(command, authorityProof);
  } catch (error) {
    if (!(error instanceof TaskLifecycleContractError) || !contract) throw error;
    const rejection = taskActionFailure(
      cell,
      action,
      binding,
      current.snapshot,
      contract,
      evaluations,
      attributeInvocationFailure(error, contract),
    );
    if (rejection) return rejection;
    throw error;
  }
  if (result.outcome === "applied")
    retireTaskAwaitsAtTerminalStatus({
      taskId,
      status: result.snapshot.task?.status,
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
  if (result.outcome === "applied" && result.event && result.proof) {
    const receipt = cell.lifecycleReceipt(
      result.event,
      result.snapshot,
      cell.publicPublication(cell.store.publication(result.event)),
      result.proof,
      authorityProof.authorizationDecision,
    );
    if (action.kind === "task-start")
      return { ...receipt, riskTierAdvice: taskRiskTierAdvice(result.snapshot) } as WriteReceipt;
    return receipt;
  }
  if (result.outcome === "pending")
    return {
      outcome: "pending",
      opId: command.opId,
      revision: result.revision,
      evidence: result.evidence,
      visibility: result.visibility,
      proof: result.proof,
    };
  return cell.rejected(command.opId, result.code ?? "publication_unknown");
}

function revisionRejection(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  snapshot: Snapshot,
  contract: EntityActionContract,
): WriteReceipt {
  const criterion = contract.criteria.find(({ ref }) => ref === REVISION_CRITERION);
  if (!criterion) throw new Error(`Task Action ${contract.id} does not declare its existing revisionIssues predicate.`);
  return taskActionRejection(cell, action, binding, snapshot, contract, [
    {
      criterionRef: criterion.ref,
      nextActions: [`${criterion.explain} Then retry with --expected-version ${String(snapshot.revision)}.`],
    },
  ]);
}

function submitActionRejection(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  snapshot: Snapshot,
  contract: EntityActionContract,
  evaluation: { readonly criterionRef: string; readonly nextActions: readonly string[] },
): WriteReceipt {
  const criterion = contract.criteria.find(({ ref }) => ref === evaluation.criterionRef);
  if (!criterion) throw new Error(`Task Action ${contract.id} criterion ${evaluation.criterionRef} is not declared.`);
  const proofFailure = evaluation.criterionRef === SUBMIT_PROOF_CRITERION,
    lease = snapshot.lease,
    executor = lease?.actor.executor,
    actual = proofFailure
      ? lease
        ? `held by personId=${lease.actor.principal.personId}, ` +
          `executor=${executor ? `${executor.kind}:${executor.id}` : "none"}`
        : "no matching active lease for the authenticated actor"
      : `status=${snapshot.task?.status ?? "missing"} node=${snapshot.task?.currentNode ?? "missing"} ` +
        `amend=${String(action.amend === true)}`,
    rejected = cell.failed(
      cell.operationId(action, binding, cell.input.repoId, snapshot.revision),
      cell.cellCodedError(criterion.failureCode, criterion.explain, {
        kind: "validation",
        entity:
          typeof action.executionId === "string"
            ? `task ${String(action.taskId)} execution ${action.executionId}`
            : `task ${String(action.taskId)}`,
        field: proofFailure ? "lease" : "status",
        actual,
        expectation: evaluation.nextActions.join(" ") || criterion.explain,
      }),
      contract,
      action,
    );
  return {
    ...taskActionRejection(cell, action, binding, snapshot, contract, [evaluation], rejected),
    nextActions: Object.freeze([...new Set(evaluation.nextActions)]),
  };
}

function taskActionFailure(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  snapshot: Snapshot,
  contract: EntityActionContract | undefined,
  evaluations: readonly {
    readonly criterionRef: string;
    readonly status: string;
    readonly nextActions: readonly string[];
  }[],
  error: unknown,
): WriteReceipt | null {
  const failure = actionCriterionFailure(error);
  if (!contract || failure?.actionId !== contract.id) return null;
  const evaluation = evaluations.find(({ criterionRef }) => criterionRef === failure.criterionRef),
    failed = cell.failed(
      cell.errorOperationId(error) ?? cell.operationId(action, binding, cell.input.repoId, snapshot.revision),
      error,
      contract,
      action,
    ),
    missingCancellationField = cancellationMissingField(action, error),
    rejected = missingCancellationField
      ? {
          ...failed,
          diagnostic: {
            kind: "validation" as const,
            entity: "task-transition",
            field: missingCancellationField,
            actual: "missing",
            expectation:
              missingCancellationField === "reason"
                ? "a non-empty cancellation reason"
                : "--force after execution has started",
          },
        }
      : failed;
  return taskActionRejection(
    cell,
    action,
    binding,
    snapshot,
    contract,
    [
      {
        criterionRef: failure.criterionRef,
        nextActions: failure.nextActions.length ? failure.nextActions : (evaluation?.nextActions ?? []),
      },
    ],
    rejected,
  );
}

function taskActionRejection(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  snapshot: Snapshot,
  contract: EntityActionContract,
  unmet: readonly {
    readonly criterionRef: string;
    readonly nextActions: readonly string[];
  }[],
  rejected?: WriteReceipt,
): WriteReceipt {
  const unmetCriteria: readonly EntityActionUnmetCriterionV1[] = unmet.map(({ criterionRef }) => {
      const criterion = contract.criteria.find(({ ref }) => ref === criterionRef);
      if (!criterion) throw new Error(`Task Action ${contract.id} criterion ${criterionRef} is not declared.`);
      return criterion;
    }),
    declaredNextActions = unmet.flatMap(({ nextActions: next }) => next),
    nextActions = Object.freeze([
      ...new Set(
        declaredNextActions.length > 0
          ? declaredNextActions
          : lifecycleNextActions(action.kind, binding, snapshot, contract, taskIdFromAction(action)),
      ),
    ]),
    first = unmetCriteria[0]!;
  return {
    ...(rejected ??
      cell.rejected(cell.operationId(action, binding, cell.input.repoId, snapshot.revision), first.failureCode)),

    evidence: `criterion:${first.ref}`,
    unmetCriteria,
    // The guard's own reason says what is wrong; the criterion text only states what must hold.
    rejectionExplanation: rejected?.rejectionExplanation || first.explain,
    nextActions,
  };
}

function lifecycleNextActions(
  rejectedKind: RepoTaskAction["kind"],
  binding: RepoCellBinding,
  snapshot: Snapshot,
  rejectedContract: EntityActionContract,
  taskId: string,
): readonly string[] {
  const actions = [...new Set(TASK_LIFECYCLE_TRANSITIONS.map(({ actionId }) => actionId))].flatMap((actionId) => {
    const action = getTaskActionForTransition(actionId);
    return action && action.execution?.ingress !== rejectedKind ? [action] : [];
  });
  return taskLifecycleNextActions({
    snapshot,
    actor: binding.actor,
    taskId,
    rejectedActionId: rejectedContract.id,
    actions,
  });
}

function taskIdFromAction(action: RepoTaskAction): string {
  if (typeof action.taskId !== "string" || !action.taskId.trim()) throw new Error("Task Action requires taskId.");
  return action.taskId;
}

function criterionEvaluation(
  evaluations: readonly {
    readonly criterionRef: string;
    readonly nextActions: readonly string[];
  }[],
  criterionRef: string,
): { readonly criterionRef: string; readonly nextActions: readonly string[] } {
  const evaluation = evaluations.find((candidate) => candidate.criterionRef === criterionRef);
  if (!evaluation) throw new Error(`Task Action criterion ${criterionRef} has no capability evaluation.`);
  return evaluation;
}

/**
 * Attribute a rejection to the guard that produced it, reading the criterion the Action declares.
 * Nothing here may throw: attribution runs inside the `catch` that already holds the real rejection,
 * so a second error would replace the guard's own code and sentence — exactly the defect that made
 * a refused `respondReview` report a missing validator instead of its actual reason. The declaration
 * itself is checked when the catalog is built (`createTaskActionCatalog`), so an Action that reaches
 * this point names a criterion it really has; the guard is only for a hand-built contract.
 */
function attributeInvocationFailure(error: unknown, contract: EntityActionContract | undefined): unknown {
  const declared = contract?.execution?.lifecycle?.validatorCriterionRef;
  return !contract || !declared || !contract.criteria.some(({ ref }) => ref === declared)
    ? error
    : attributeCellCriterion(error, contract.id, declared);
}

// The kernel cancel rule is the single source: it emits `missing_field` for an empty reason and
// `force_reason_required` once execution has started. The handler only names the field.
function cancellationMissingField(action: RepoTaskAction, error: unknown): "reason" | "force" | null {
  if (action.kind !== "task-transition" || !(error instanceof TaskLifecycleContractError)) return null;
  const codes = new Set(
    error.issues.map((issue) => (issue && typeof issue === "object" && "code" in issue ? String(issue.code) : "")),
  );
  return codes.has("missing_field") ? "reason" : codes.has("force_reason_required") ? "force" : null;
}
