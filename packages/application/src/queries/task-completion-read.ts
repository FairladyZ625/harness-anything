import path from "node:path";
import {
  assessFactRetirement,
  consumeKnownError,
  currentExecutionCuts,
  currentSubmittedExecutions,
  deliveryTargetRef,
  INITIAL_SETTINGS_V1,
  hasEffectiveReviewForExecution,
  normalizeDomainError,
  resolveHarnessLayout,
  reviewsForExecution,
  type CloseoutSnapshot,
  type ExecutionV1,
  type ActorIdentity,
  type CompletionDeliveryStatus,
  taskCompletionAction,
  taskCompletionNext,
  type CompletionReadinessContext,
  type FactRetirementAssessment,
  type FactStillHoldsAttestation,
  type TaskProjectionQueries,
  type TaskLifecycleSnapshot,
  type RepositorySettingsV1,
  reviewReverifyRoute,
  reviewDispatchFailureGuidance,
} from "@harness-anything/kernel";
import { locateTaskTransitionDocument } from "./task-transition-locate.ts";
import { presetSnapshotReader, taskOutputShape } from "./task-workspace-read.ts";
import { readEffectiveCloseoutGates } from "./task-settings-read.ts";
import { requireCurrentTaskProjection } from "./projection-task-read.ts";
import type { DaemonTaskCompletionResult } from "./task-completion-types.ts";
import { cutReviewTargetKey, readCutReviewDispatchStates } from "./review-dispatch-failure-read.ts";
import { queryCodedError, type TaskCoreQueryPorts, type TaskGitProbe } from "./task-query-ports.ts";
import type {
  CompletionDeliveryBasis,
  DeferredDeliveryEntry,
  DeferredTaskCompletionSpec,
} from "./deferred-delivery-completion.ts";

export type { CompletionDeliveryBasis };

type ReviewDispatchDiagnostic = ReturnType<typeof reviewDispatchFailureGuidance> & { readonly executionId: string };
type CompletionContext = CompletionReadinessContext & {
  readonly reviewDispatchFailures?: readonly ReviewDispatchDiagnostic[];
  readonly deferredDelivery?: DeferredDeliveryEntry;
};

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function completionErrorCode(error: unknown): string {
  const normalized = normalizeDomainError(error);
  switch (normalized._tag) {
    case "LeaseConflictError":
    case "TaskNotFoundError":
    case "InvalidWritePlanError":
    case "ProtocolVersionMismatchError":
    case "OtherCodedError":
      return normalized.code;
    case "UnclassifiedError":
      return "service_rejected";
  }
}

function projectionExecutorCandidates(
  projection: TaskProjectionQueries,
  taskId: string,
  executionId: string,
): readonly string[] {
  const exact = new Map<string, string>();
  for (const row of projection.readRuntimeDispatchesByTaskExecution(taskId, executionId)) {
    const payload = row.event.payload;
    if (payload.role === "reviewer" || payload.reviewTarget !== undefined) continue;
    if (!exact.has(payload.runtimeSessionId))
      exact.set(payload.runtimeSessionId, `runtime-session:${payload.runtimeSessionId}`);
  }
  return [...exact.values()];
}

/** Canonical completion inputs shared by command and GUI projection consumers. */
export function readCompletionContext(
  projection: TaskProjectionQueries,
  taskId: string,
  snapshot: TaskLifecycleSnapshot,
  status: "ready" | "pending",
  rootDir?: string,
  actor?: ActorIdentity,
  ports?: TaskCoreQueryPorts,
): CompletionContext {
  const taskRead = projection.read(taskId),
    contractPath = taskRead.packagePath ? `${taskRead.packagePath}/task-contract.json` : null,
    completedArchive =
      taskRead.snapshot.task?.status === "done" && (taskRead.snapshot.task.packageDisposition ?? "active") !== "active",
    contractDocument =
      contractPath === null
        ? null
        : (projection.readDocument(contractPath).document ??
          (completedArchive ? (projection.readDocumentHistory?.(contractPath).document ?? null) : null)),
    unavailable: CompletionReadinessContext = {
      closeout: "missing",
      closeoutPath: "",
      eligibleDirtyPaths: [],
      projectionStatus: status,
    },
    availability = taskCompletionNext(snapshot, unavailable);
  if (
    availability.blocker?.code === "projection_unknown" ||
    !snapshot.task ||
    !taskRead.packagePath ||
    !contractDocument
  )
    return {
      closeout: "missing",
      closeoutPath: "",
      eligibleDirtyPaths: [],
      projectionStatus: "pending",
    };
  // Completion names its next step for packages of any generation. The contract declaring no
  // closeout document stays a step to take; an unwritten one is read when submit derives its
  // prose, where the Submission schema — not a scaffold comparison — decides the empty claim.
  const closeout = locateTaskTransitionDocument({ projection, taskId, slot: "task.closeout" }),
    projectionStatus = projection.readRelationQuery({
      source: `task/${taskId}`,
      relationType: "produces",
      state: "active",
    }).status,
    closeoutGates = readEffectiveCloseoutGates(projection, snapshot),
    reviewCuts =
      snapshot.task?.status === "in_review" && closeoutGates.review !== false
        ? currentSubmittedExecutions(snapshot)
        : [],
    // The executor gate only asks for dispatch proof while an independent review is still owed.
    // Reading lineage otherwise would add a dispatch scan to every task read for a value no
    // judgment consumes, and a read that cannot answer it would turn into a false "no dispatch".
    executorlessReview = reviewCuts.find(
      (execution) => execution.actor.executor === null && reviewsForExecution(snapshot.reviews, execution).length === 0,
    ),
    unreviewedCuts = reviewCuts.filter(
      (execution) => !hasEffectiveReviewForExecution(snapshot.reviews, execution, snapshot.reviewDispositions),
    ),
    recordedFailure = snapshot.task.reviewDispatchFailure,
    reviewCutStates = readCutReviewDispatchStates(
      projection,
      unreviewedCuts.map((execution) => ({ taskId, execution, ...(recordedFailure ? { recordedFailure } : {}) })),
    ),
    onlyCut = reviewCuts.length === 1 ? reviewCuts[0] : undefined,
    onlyCutState = onlyCut ? reviewCutStates.get(cutReviewTargetKey(taskId, onlyCut.executionId)) : undefined,
    reviewDispatchFailures = unreviewedCuts.flatMap(({ executionId }) => {
      const failure = reviewCutStates.get(cutReviewTargetKey(taskId, executionId))?.latestFailure;
      return failure
        ? [
            {
              executionId,
              ...reviewDispatchFailureGuidance(taskId, failure, reviewCuts.length > 1 ? executionId : undefined),
            },
          ]
        : [];
    }),
    deliveryBasis = readCompletionDeliveryBasis(projection, snapshot, rootDir),
    deliveryDeferred = ports?.deferDelivery !== undefined && deliveryBasisNeedsGit(deliveryBasis, rootDir),
    common = {
      ...(actor === undefined ? {} : { actor }),
      activeReviewDispatchIds: onlyCutState?.activeDispatches.map(({ event }) => event.payload.dispatchId) ?? [],
      latestReviewDispatchFailure: onlyCutState?.latestFailure ?? null,
      reviewDispatchFailures,
      closeoutGates,
      ...(executorlessReview
        ? {
            executorDeclarationCandidates: ports?.executorDeclarationCandidates
              ? ports.executorDeclarationCandidates(projection, taskId, executorlessReview.executionId)
              : projectionExecutorCandidates(projection, taskId, executorlessReview.executionId),
          }
        : {}),
      delivery: deliveryDeferred
        ? unresolvedCompletionDeliveryStatus(deliveryBasis)
        : evaluateCompletionDeliveryStatus(deliveryBasis, rootDir, ports?.git),
      ...(deliveryDeferred ? { deferredDelivery: { rootDir: rootDir!, basis: deliveryBasis } } : {}),
      eligibleDirtyPaths: [],
      projectionStatus,
      childTaskCount: projection.readTaskChildCounts([taskId])[taskId] ?? 0,
    };
  return closeout.path === null
    ? { ...common, closeout: "missing", closeoutPath: "" }
    : { ...common, closeout: "ready", closeoutPath: closeout.path };
}

export function frozenDeliveryComparisonBase(
  execution: Pick<ExecutionV1, "submission" | "deliveryBaseline">,
): string | undefined {
  const productionBase = execution.submission?.productionDelta?.baseSha;
  if (typeof productionBase === "string" && /^[0-9a-f]{40}$/u.test(productionBase)) return productionBase;
  return execution.deliveryBaseline?.kind === "commit" ? execution.deliveryBaseline.commitSha : undefined;
}

/** A replacement head needs a proof tied to both sides of the actual merge. */
export function resolveMergedDeliveryCommit(
  execution: ExecutionV1,
  rootDir: string,
  frozen: string,
  mergeSha: string,
  git: Pick<TaskGitProbe, "isAncestor" | "rebaseEquivalentDelivery">,
): string | null {
  const proof = execution.annotations
    ?.filter((entry) => entry.kind === "correction")
    .map((entry) => /^rebase-equivalent:([0-9a-f]{40})->([0-9a-f]{40}):base=([0-9a-f]{40})$/u.exec(entry.note))
    .findLast((match) => match?.[1] === frozen);
  if (!proof) return frozen;
  const head = proof[2]!,
    base = proof[3]!,
    mergedHead = `${mergeSha}^2`;
  return git.isAncestor(rootDir, base, `${mergeSha}^1`) &&
    git.isAncestor(rootDir, head, mergedHead) &&
    git.isAncestor(rootDir, mergedHead, head) &&
    git.rebaseEquivalentDelivery(rootDir, frozenDeliveryComparisonBase(execution) ?? "", frozen, base, head)
    ? head
    : null;
}

/** Extracts the pure serializable projection inputs required for delivery-containment verification. */
export function readCompletionDeliveryBasis(
  projection: TaskProjectionQueries,
  snapshot: CloseoutSnapshot,
  rootDir?: string,
): CompletionDeliveryBasis {
  const projected = projection.getEntity("settings", "repository")?.value as RepositorySettingsV1 | undefined,
    delivery = projected?.delivery ?? INITIAL_SETTINGS_V1.delivery,
    cuts = currentExecutionCuts(snapshot),
    execution = cuts.length === 1 ? cuts[0] : undefined,
    files = execution?.submission?.changedFiles,
    packagePath =
      files?.length && rootDir && snapshot.task?.taskId ? projection.read(snapshot.task.taskId).packagePath : undefined,
    packagePrefix =
      packagePath && rootDir
        ? `${path
            .relative(rootDir, path.join(resolveHarnessLayout(rootDir).authoredRoot, packagePath))
            .split(path.sep)
            .join("/")}/`
        : undefined,
    // Use the accepted manifest, never today's Git diff: old task-package-only cuts already
    // reviewed and consented have no repository delivery to merge. Missing facts stay conservative.
    packageOnly =
      files !== undefined && files.every((file) => packagePrefix !== undefined && file.startsWith(packagePrefix)),
    required =
      delivery.requireMerged &&
      execution?.submission?.commitSha != null &&
      !packageOnly &&
      taskOutputShape(snapshot.task, presetSnapshotReader(projection)) !== "task-package-artifact",
    mergeSha =
      execution?.schema === "execution/v1"
        ? execution.annotations
            ?.findLast((entry) => /^merge_commit_sha:[0-9a-f]{40}$/u.test(entry.note))
            ?.note.slice(17)
        : undefined,
    submissionCommitSha = execution?.submission?.commitSha ?? undefined,
    baseline = execution?.deliveryBaseline,
    baselineRef = baseline === undefined ? null : baseline.kind === "empty-tree" ? EMPTY_TREE_SHA : baseline.commitSha,
    resolvedTargetRef = deliveryTargetRef(delivery),
    frozenComparisonBase = execution ? frozenDeliveryComparisonBase(execution) : undefined,
    proof =
      execution && submissionCommitSha
        ? execution.annotations
            ?.filter((entry) => entry.kind === "correction")
            .map((entry) => /^rebase-equivalent:([0-9a-f]{40})->([0-9a-f]{40}):base=([0-9a-f]{40})$/u.exec(entry.note))
            .findLast((match) => match?.[1] === submissionCommitSha)
        : undefined;
  return {
    required,
    targetBranch: delivery.targetBranch,
    ...(delivery.targetRef !== undefined ? { targetRef: delivery.targetRef } : {}),
    resolvedTargetRef,
    ...(mergeSha !== undefined ? { mergeSha } : {}),
    ...(submissionCommitSha !== undefined ? { submissionCommitSha } : {}),
    baselineRef,
    ...(frozenComparisonBase !== undefined ? { frozenComparisonBase } : {}),
    ...(proof ? { rebaseProof: { head: proof[2]!, base: proof[3]! } } : {}),
  };
}

export function deliveryBasisNeedsGit(basis: CompletionDeliveryBasis, rootDir?: string): boolean {
  return basis.required && rootDir !== undefined && basis.mergeSha !== undefined;
}

export function unresolvedCompletionDeliveryStatus(basis: CompletionDeliveryBasis): CompletionDeliveryStatus {
  return {
    required: basis.required,
    merged: null,
    targetBranch: basis.targetBranch,
    ...(basis.targetRef !== undefined ? { targetRef: basis.targetRef } : {}),
    ...(basis.mergeSha !== undefined ? { mergeSha: basis.mergeSha } : {}),
  };
}

export function evaluateCompletionDeliveryStatus(
  basis: CompletionDeliveryBasis,
  rootDir?: string,
  git?: TaskGitProbe,
): CompletionDeliveryStatus {
  let deliveryCommitSha = basis.submissionCommitSha,
    merged: boolean | null = null,
    deliveryIssue: "merge-not-on-target" | "delivery-not-contained" | "delivery-evidence-unavailable" | undefined;
  const mergeSha = basis.mergeSha,
    targetRef = basis.resolvedTargetRef;
  if (
    basis.required &&
    rootDir !== undefined &&
    git !== undefined &&
    mergeSha !== undefined &&
    git.hasCommit(rootDir, mergeSha) &&
    git.hasCommit(rootDir, targetRef)
  ) {
    if (!git.isAncestor(rootDir, mergeSha, targetRef)) {
      merged = false;
      deliveryIssue = "merge-not-on-target";
    } else {
      let verified: string | null | undefined;
      if (basis.submissionCommitSha !== undefined) {
        if (!basis.rebaseProof) {
          verified = basis.submissionCommitSha;
        } else {
          const { head, base } = basis.rebaseProof,
            mergedHead = `${mergeSha}^2`;
          verified =
            git.isAncestor(rootDir, base, `${mergeSha}^1`) &&
            git.isAncestor(rootDir, head, mergedHead) &&
            git.isAncestor(rootDir, mergedHead, head) &&
            git.rebaseEquivalentDelivery(
              rootDir,
              basis.frozenComparisonBase ?? "",
              basis.submissionCommitSha,
              base,
              head,
            )
              ? head
              : null;
        }
      }
      if (verified === null) {
        merged = false;
        deliveryIssue = "delivery-not-contained";
      } else if (verified === undefined || !git.hasCommit(rootDir, verified)) {
        deliveryIssue = "delivery-evidence-unavailable";
      } else {
        deliveryCommitSha = verified;
        const containment = git.deliveryContainment(rootDir, basis.baselineRef, verified, mergeSha);
        if (containment === "unavailable") deliveryIssue = "delivery-evidence-unavailable";
        else {
          merged = containment === "contained";
          if (!merged) deliveryIssue = "delivery-not-contained";
        }
      }
    }
  }
  return {
    required: basis.required,
    merged,
    targetBranch: basis.targetBranch,
    ...(basis.targetRef !== undefined ? { targetRef: basis.targetRef } : {}),
    ...(mergeSha !== undefined ? { mergeSha } : {}),
    ...(deliveryIssue === "delivery-not-contained" && deliveryCommitSha !== undefined ? { deliveryCommitSha } : {}),
    ...(deliveryIssue !== undefined ? { deliveryIssue } : {}),
  };
}

export function readCompletionDeliveryStatus(
  projection: TaskProjectionQueries,
  snapshot: CloseoutSnapshot,
  rootDir?: string,
  git?: TaskGitProbe,
): CompletionDeliveryStatus {
  return evaluateCompletionDeliveryStatus(readCompletionDeliveryBasis(projection, snapshot, rootDir), rootDir, git);
}

export function requireFactRetirementAssessment(
  projection: TaskProjectionQueries,
  taskId: string,
  stillHoldsAttestations: readonly FactStillHoldsAttestation[],
): FactRetirementAssessment {
  const assessment = factRetirementAssessment(projection, taskId, stillHoldsAttestations);
  if ("unavailable" in assessment) throw queryCodedError("content_not_ready", assessment.unavailable);
  return assessment;
}

type ActiveRelationRow = ReturnType<TaskProjectionQueries["readRelationQuery"]>["rows"][number];

function readAllActiveRelationPages(
  projection: TaskProjectionQueries,
  query: Omit<NonNullable<Parameters<TaskProjectionQueries["readRelationQuery"]>[0]>, "cursor">,
): { readonly ready: true; readonly rows: readonly ActiveRelationRow[] } | { readonly ready: false } {
  const rows: ActiveRelationRow[] = [],
    seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const read = projection.readRelationQuery(cursor === undefined ? query : { ...query, cursor });
    if (read.status !== "ready") return { ready: false };
    rows.push(...read.rows);
    const nextCursor = read.page?.nextCursor ?? null;
    if (nextCursor === null) return { ready: true, rows };
    if (seenCursors.has(nextCursor)) return { ready: false };
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

export function factRetirementAssessment(
  projection: TaskProjectionQueries,
  taskId: string,
  stillHoldsAttestations: readonly FactStillHoldsAttestation[],
): FactRetirementAssessment | { readonly unavailable: string } {
  const taskRef = `task/${taskId}`,
    taskRelationReads = [
      readAllActiveRelationPages(projection, { source: taskRef, state: "active", limit: 500 }),
      readAllActiveRelationPages(projection, { target: taskRef, state: "active", limit: 500 }),
    ];
  if (!taskRelationReads.every((read) => read.ready))
    return { unavailable: `Relation projection is not ready for Fact retirement assessment on Task ${taskId}.` };
  const taskRelationRows = [
      ...new Map(
        taskRelationReads.flatMap((read) => (read.ready ? read.rows : [])).map((edge) => [edge.relationId, edge]),
      ).values(),
    ],
    decisionIds = [
      ...new Set(
        taskRelationRows.flatMap((edge) => {
          if (
            edge.state !== "active" ||
            edge.relationType !== "derives" ||
            edge.targetRef !== taskRef ||
            typeof edge.sourceRef !== "string"
          )
            return [];
          const source = /^decision\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)?$/u.exec(
            edge.sourceRef,
          );
          return source?.[1] ? [source[1]] : [];
        }),
      ),
    ],
    decisionRead = projection.readDecisions(decisionIds),
    decisionReady = decisionRead.status === "ready";
  if (!decisionReady)
    return { unavailable: `Decision projection is not ready for Fact retirement assessment on Task ${taskId}.` };
  const claimRefs = decisionRead.decisions.flatMap((decision) =>
      decision.claims
        .filter((claim) => claim.loadBearing)
        .map((claim) => `decision/${decision.decisionId}/${claim.id}`),
    ),
    producedFactRefs = taskRelationRows
      .filter((edge) => edge.relationType === "produces" && edge.sourceRef === taskRef)
      .map((edge) => edge.targetRef),
    narrowSources = [...new Set([...claimRefs, ...producedFactRefs])],
    narrowReads = narrowSources.map((source) =>
      readAllActiveRelationPages(projection, { source, state: "active", limit: 500 }),
    );
  if (!narrowReads.every((read) => read.ready))
    return { unavailable: `Task ${taskId} Fact retirement neighborhood is not ready.` };
  const narrowRows = narrowReads.flatMap((read) => (read.ready ? read.rows : [])),
    upstreamFactRefs = [
      ...new Set(narrowRows.filter((edge) => edge.relationType === "evidenced-by").map((edge) => edge.targetRef)),
    ],
    livenessReads = upstreamFactRefs.map((target) =>
      readAllActiveRelationPages(projection, { target, relationType: "supersedes-fact", state: "active", limit: 500 }),
    );
  if (!livenessReads.every((read) => read.ready))
    return { unavailable: `Task ${taskId} Fact liveness neighborhood is not ready.` };
  const livenessRows = livenessReads.flatMap((read) => (read.ready ? read.rows : [])),
    dedupedRelations = [
      ...new Map([...taskRelationRows, ...narrowRows, ...livenessRows].map((edge) => [edge.relationId, edge])).values(),
    ];
  return assessFactRetirement({
    taskId,
    decisions: decisionRead.decisions,
    relations: dedupedRelations,
    stillHoldsAttestations,
  });
}

export function readTaskCompletion(
  projection: TaskProjectionQueries,
  taskId: string,
  rootDir?: string,
  actor?: ActorIdentity,
  ports?: TaskCoreQueryPorts,
): {
  readonly completion: DaemonTaskCompletionResult;
  readonly reviewDispatchFailures: readonly ReviewDispatchDiagnostic[];
  readonly deferredDelivery?: Omit<DeferredTaskCompletionSpec, "kind">;
} {
  // The same judgment task show, task dispatches, task read-set, task review and the task document
  // reads consult: a lagging cut is not an answer about this task, and a current cut without it is a
  // not-found naming the id — never an ok-shaped completion for a task that does not exist.
  const read = requireCurrentTaskProjection(projection, taskId, "task completion read"),
    context = readCompletionContext(projection, taskId, read.snapshot, read.status, rootDir, actor, ports),
    { blocker } = taskCompletionNext(read.snapshot, context),
    // The action, not just the blocker's narration: once no blocker remains the reader must see
    // `ha task complete`, otherwise a submitted low-risk cut reads as a dead end and invites a
    // review dispatch its frozen contract refuses.
    next = taskCompletionAction(read.snapshot, context);
  // Surface the upstream Facts that still need an explicit disposition before the agent runs
  // complete, so fact_retirement_undeclared never arrives as a surprise. The assessment needs
  // relation/decision projections that can lag the task read; a lagging neighborhood is reported
  // as null rather than blocking the whole completion read.
  let factRetirement: DaemonTaskCompletionResult["factRetirement"] = null;
  const producesReady = context.projectionStatus === "ready";
  if (read.snapshot.task && context.closeoutGates?.factDisposition && producesReady)
    try {
      const assessment = requireFactRetirementAssessment(projection, taskId, []);
      if (assessment.undischarged.length) factRetirement = { undischarged: assessment.undischarged };
    } catch (error) {
      if (completionErrorCode(error) !== "content_not_ready") throw error;
      consumeKnownError(error);
    }
  const reviewReverify = read.snapshot.task ? reviewReverifyView(read.snapshot, read.snapshot.task.iteration) : null,
    { deferredDelivery, reviewDispatchFailures: _failures, ...plainContext } = context;
  return {
    completion: {
      ok: true,
      taskId,
      completionNext: next,
      completionBlocker: blocker === null ? null : { code: blocker.code, gate: blocker.gate },
      factRetirement,
      reviewReverify,
    },
    reviewDispatchFailures: context.reviewDispatchFailures ?? [],
    ...(deferredDelivery
      ? {
          deferredDelivery: {
            taskId,
            snapshot: read.snapshot,
            context: plainContext,
            factRetirement,
            reviewReverify,
            rootDir: deferredDelivery.rootDir,
            basis: deferredDelivery.basis,
          },
        }
      : {}),
  };
}

/** The kernel reverify route for the task's current round, shaped for CLI and GUI display. */
function reviewReverifyView(
  snapshot: Omit<Parameters<typeof reviewReverifyRoute>[0], "execution">,
  iteration: number,
): DaemonTaskCompletionResult["reviewReverify"] {
  const route = reviewReverifyRoute({
    reviews: snapshot.reviews,
    reviewResponses: snapshot.reviewResponses,
    execution: { iteration },
  });
  return {
    route: route.kind,
    findings:
      route.kind === "full"
        ? []
        : route.findings.map(({ reviewId, finding, reverify, adopted }) => ({
            reviewId,
            findingId: finding.findingId,
            reverify,
            adopted,
          })),
  };
}
