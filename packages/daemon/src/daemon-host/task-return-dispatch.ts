import {
  documentWorkspacePath,
  reviewsForExecution,
  runtimeSessionIdFromActor,
  type TaskProjectionListRow,
  type ExecutionV1,
  type TaskEventV1,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import {
  automaticReworkIsUnclaimed,
  currentExecutionArrangement,
} from "@harness-anything/kernel/internal/domain/task-execution-arrangement.ts";
import {
  evaluateSubmissionCircuitBreaker,
  submissionCircuitBreakerWindowFromSettings,
  type SubmissionCircuitBreakerEvaluation,
} from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";
import { submissionCircuitBreakerAwaitAction } from "@harness-anything/application/internal/commands/submission-circuit-breaker.ts";
import { decideReadableTaskLease } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import { runtimeDispatchIdentity } from "./task-dispatch-recovery.ts";
import { readLastExecutionWorkerDispatch } from "./dispatch-read.ts";
import { evaluateRepoCellAction } from "./repo-cell-authorization.ts";
import { readEffectiveReviewReturnBudget } from "./repo-cell-settings-state.ts";
import { reviewReportRelativePath } from "./reviewer-artifact-publication.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import type { RepoCellBinding, RepoCellContinuationWrite } from "./repo-cell-types.ts";
import type { TaskDispatchRow } from "./protocol/task-dispatch-contract.ts";
import type { NodeAutoDispatchCandidate } from "./node-auto-dispatch.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { taskExecutionPlacement } from "./task-execution-placement.ts";

/** The receipt extension a rework continuation contributes to the recorded review's receipt. */
type ReviewReworkStep = {
  readonly continuation: Readonly<Record<string, unknown>>;
  readonly next?: readonly { readonly command: string; readonly reason: string }[];
  readonly steps?: readonly WriteReceiptDraft[];
  readonly warnings?: readonly string[];
};

type ReworkContext = {
  readonly taskId: string;
  /** The execution the cut closed: changes_requested, or the owner-returned consented approved cut. */
  readonly execution: ExecutionV1;
  /** The recorded review verdict record, when the owner returned a reviewed cut. */
  readonly review?: { readonly reviewId: string; readonly reason: string };
  /** Ledger-relative path of the review report the reviewer registered, when one exists. */
  readonly reportPath: string | null;
  /** The owner's reason for a non-changes_requested ReworkTask; absent when the review verdict leads. */
  readonly ownerReturnReason: string | null;
};

type WorkerIdentityOverrides = {
  readonly agentId?: string;
  readonly runtimeInstanceId?: string;
  readonly model?: string;
};

export async function dispatchReviewRework(
  cell: RepoCellOperationalContext,
  input: ReworkContext & {
    /** The review write's binding; the continuation runs as its principal. */
    readonly binding: RepoCellBinding;
    readonly opId: string;
    readonly workerIdentity?: WorkerIdentityOverrides;
    /** A node-owned continuation is returned as a pending intent for that node. */
    readonly requiredNodeId?: string;
    readonly write: RepoCellContinuationWrite;
  },
): Promise<ReviewReworkStep> {
  return dispatchContinuation(cell, input, principalBinding(input.binding));
}

/**
 * Rebuilds a node-owned rework continuation from canonical task facts. The candidate is deliberately
 * not persisted: the implementation dispatch/source and the current execution state remain the
 * authority, so an offline node can retry the same intent after its replica catches up.
 */
export function nodeReworkDispatchCandidate(
  cell: RepoCellOperationalContext,
  input: { readonly taskId: string; readonly requiredNodeId: string } & {
    readonly taskRow?: Pick<TaskProjectionListRow, "taskId" | "snapshot" | "packagePath">;
  },
): NodeAutoDispatchCandidate | null {
  const read = input.taskRow ?? cell.projection.read(input.taskId),
    task = read.snapshot.task,
    arrangement = currentExecutionArrangement(read.snapshot);
  if (task?.status !== "active" || !read.packagePath) return null;
  if (
    !arrangement?.agentId &&
    !arrangement?.runtimeInstanceId &&
    !arrangement?.model &&
    !automaticReworkIsUnclaimed(read.snapshot)
  )
    return null;
  const execution = read.snapshot.executions
    .filter(
      (candidate): candidate is ExecutionV1 =>
        candidate.schema === "execution/v1" && candidate.state === "changes_requested" && candidate.submission !== null,
    )
    .find((candidate) => task.iteration === candidate.iteration + 1);
  if (!execution) return null;
  const placement = taskExecutionPlacement(cell, input.taskId, execution.executionId);
  if (placement.kind !== "node" || placement.nodeId !== input.requiredNodeId) return null;
  const review = read.snapshot.reviews
    .filter((candidate) => candidate.executionId === execution.executionId && candidate.verdict === "changes_requested")
    .toSorted((left, right) => Date.parse(left.reviewedAt) - Date.parse(right.reviewedAt))
    .at(-1);
  if (arrangement && !arrangement.ready) return null;
  if (!arrangement && evaluateTaskSubmissionCircuitBreaker(cell, input.taskId, read.snapshot, null).tripped)
    return null;
  const ownerReturnReason = review ? null : (arrangement?.reason ?? null),
    reportPath = review ? reviewReportRelativePath(read.packagePath, review.reviewId) : null,
    previous = submittingWorkerDispatch(cell, input.taskId, execution.executionId),
    active = read.snapshot.lease
      ? submittingWorkerDispatch(cell, input.taskId, read.snapshot.lease.executionId)
      : undefined;
  if (
    [previous, active].some(
      (worker) =>
        worker !== undefined &&
        (worker.status === "running" || (worker.status === "unknown" && worker.outcome === null)),
    )
  )
    return null;
  const reworkContext = {
      taskId: input.taskId,
      execution,
      ...(review ? { review: { reviewId: review.reviewId, reason: review.reason } } : {}),
      reportPath,
      ownerReturnReason,
    },
    existingKeys = arrangement
      ? [`task-arrangement:${arrangement.id}`]
      : (["resume", "fresh"] as const).map((mode) => returnDispatchKey(reworkContext, mode));
  if (existingKeys.some((key) => cell.projection.readRuntimeDispatchByDispatchKey(key) !== null)) return null;
  const hasIdentityOverride = Object.values(arrangement ?? {}).some((value) => value !== undefined),
    mode = previous?.resume === undefined || hasIdentityOverride ? "fresh" : "resume",
    continuation = prepareWorkerContinuation(
      cell,
      {
        taskId: input.taskId,
        execution,
        ...(review ? { review: { reviewId: review.reviewId, reason: review.reason } } : {}),
        reportPath,
        ownerReturnReason,
        ...(arrangement
          ? {
              workerIdentity: {
                ...(arrangement.agentId ? { agentId: arrangement.agentId } : {}),
                ...(arrangement.runtimeInstanceId ? { runtimeInstanceId: arrangement.runtimeInstanceId } : {}),
                ...(arrangement.model ? { model: arrangement.model } : {}),
              },
            }
          : {}),
      },
      mode,
    ),
    payload = {
      ...continuation.payload,
      ...(arrangement ? { arrangementId: arrangement.id, dispatchKey: `task-arrangement:${arrangement.id}` } : {}),
    },
    dispatchKey = payload.dispatchKey;
  if (typeof dispatchKey !== "string") return null;
  return {
    repoId: cell.input.repoId,
    taskId: input.taskId,
    executionId: execution.executionId,
    kind: "rework",
    requiredNodeId: input.requiredNodeId,
    dispatchKey,
    payload: payload as JsonObject,
    ...(mode === "resume"
      ? {
          fallbackPayload: prepareWorkerContinuation(
            cell,
            {
              taskId: input.taskId,
              execution,
              ...(review ? { review: { reviewId: review.reviewId, reason: review.reason } } : {}),
              reportPath,
              ownerReturnReason,
            },
            "fresh",
          ).payload as JsonObject,
        }
      : {}),
  };
}

/** The plain-principal view of a session binding: the loop acts on the principal's standing
 * authorization, never on the reviewer session's execution credential. */
function principalBinding(binding: RepoCellBinding): RepoCellBinding {
  const {
    authorizationDecision: _staleAuth,
    delegatedExecutionToken: _staleToken,
    executionPrincipal: _staleExec,
    ...rest
  } = binding;
  return { ...rest, actor: { principal: binding.actor.principal, executor: null } };
}

/**
 * The post-write half of the automatic review loop: after `ha task review-execution` lands, a
 * changes_requested verdict that reopened the implementation round (kernel review transition)
 * gets its rework worker dispatched here, and a verdict that exhausted the repository rework
 * budget names the owner's disposition lanes instead. Any other verdict returns the receipt.
 */
export async function continueReviewRework(
  cell: RepoCellOperationalContext,
  command: TaskEventV1,
  binding: RepoCellBinding,
  receipt: WriteReceiptDraft,
  write: RepoCellContinuationWrite,
  workerIdentity?: WorkerIdentityOverrides,
): Promise<WriteReceiptDraft> {
  // The applied command names the review it recorded or returned; a search over the projection
  // would be a different question (`snapshot.reviews` is ordered by entity id, not time) and would
  // let a superseded verdict decide this continuation's prompt and dispatch identity.
  const taskId = cell.requiredCellText(command.taskId, "taskId"),
    read = cell.projection.read(taskId),
    arrangedCut =
      command.type === "task_amended" && command.payload.mutation.fields.includes("executionArrangement")
        ? read.snapshot.executions.find(
            (value): value is ExecutionV1 =>
              value.schema === "execution/v1" &&
              value.executionId === read.snapshot.task?.executionArrangement?.executionId,
          )
        : undefined,
    cutReviews = arrangedCut ? reviewsForExecution(read.snapshot.reviews, arrangedCut) : [],
    // An arrangement names a cut, not a review command. Prefer its return-driving verdict;
    // owner-returned approved cuts use the most recent review of that same submitted packet.
    arrangedReview =
      cutReviews.find((value) => value.verdict === "changes_requested" && value.reviewedAt === arrangedCut?.closedAt) ??
      cutReviews.toSorted((left, right) => Date.parse(left.reviewedAt) - Date.parse(right.reviewedAt)).at(-1),
    reviewId =
      command.type === "review_recorded"
        ? command.payload.review.reviewId
        : command.type === "submission_returned"
          ? command.payload.reviewId
          : arrangedReview?.reviewId,
    review = reviewId ? read.snapshot.reviews.find((value) => value.reviewId === reviewId) : undefined,
    execution = review
      ? read.snapshot.executions.find((value) => value.executionId === review.executionId)
      : command.type === "submission_returned"
        ? read.snapshot.executions.find((value) => value.executionId === command.payload.execution.executionId)
        : arrangedCut,
    // A ReworkTask whose review is not changes_requested is an owner return: an approved cut the
    // owner already consented (pre-merge CI red) or one with a confirmed blocker has no review
    // verdict to continue from, so the owner's reason is the work order. A changes_requested return
    // keeps the review verdict and reviewer reason in the prompt even when the owner issued it.
    ownerReturnReason =
      review?.verdict === "changes_requested"
        ? null
        : command.type === "submission_returned"
          ? command.payload.reason
          : arrangedCut
            ? (read.snapshot.task?.executionArrangement?.reason ?? null)
            : null;
  if (!execution?.submission || (command.type === "review_recorded" && (!review || !reviewId))) return receipt;
  const breaker = evaluateTaskSubmissionCircuitBreaker(
    cell,
    taskId,
    read.snapshot,
    execution.state === "submitted" ? execution.executionId : null,
  );
  if (read.snapshot.task?.status === "active" && execution.state === "changes_requested") {
    if (read.snapshot.task.iteration !== execution.iteration + 1) return receipt;
    if (command.type === "review_recorded" && breaker.tripped) {
      const awaitStep = await raiseSubmissionCircuitBreakerAwait(
        cell,
        taskId,
        read.snapshot.task.createdBy.principal.personId,
        breaker,
        binding,
        write,
      );
      return {
        ...receipt,
        warnings: [...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []), breaker.message!],
        ...(awaitStep
          ? {
              steps: [...((receipt as { readonly steps?: readonly WriteReceiptDraft[] }).steps ?? []), awaitStep],
            }
          : {}),
      } as WriteReceiptDraft;
    }
    const reportPath = read.packagePath && reviewId ? reviewReportRelativePath(read.packagePath, reviewId) : null;
    if (ownerReturnReason === null && reportPath === null && !currentExecutionArrangement(read.snapshot))
      return receipt;
    const placement = taskExecutionPlacement(cell, taskId, execution.executionId);
    if (placement.kind === "unresolved")
      return {
        ...receipt,
        warnings: [
          ...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []),
          `Task ${taskId} rework is pending: ${placement.reason}. The continuation will not run on the center.`,
        ],
      } as WriteReceiptDraft;
    const step = await dispatchReviewRework(cell, {
      taskId,
      execution,
      review,
      reportPath,
      ownerReturnReason,
      binding,
      opId: receipt.opId ?? taskId,
      write,
      ...(placement.kind === "node" ? { requiredNodeId: placement.nodeId } : {}),
      ...(workerIdentity ? { workerIdentity } : {}),
    });
    return {
      ...receipt,
      ...step,
      ...("steps" in step
        ? {
            steps: [
              ...((receipt as { readonly steps?: readonly WriteReceiptDraft[] }).steps ?? []),
              ...(step.steps ?? []),
            ],
          }
        : {}),
    } as WriteReceiptDraft;
  }
  if (!review) return receipt;
  // An approved Review completes the review leg. It must never inherit the exhausted-rework
  // warning used for changes_requested verdicts, even when the packet carries empty finding and
  // resolution arrays (the normal wire shape for an approval).
  if (command.type === "review_recorded" && review.verdict === "approved") return receipt;
  const resolutions = review.resolutions ?? [],
    priorReviews = read.snapshot.reviews.filter((value) => value.iteration < review.iteration),
    priorIteration = priorReviews.length ? Math.max(...priorReviews.map((value) => value.iteration)) : -1,
    priorIds = new Set(
      priorReviews.filter((value) => value.iteration === priorIteration).map((value) => value.reviewId),
    ),
    rebutted = (read.snapshot.reviewResponses ?? []).filter(
      (response) => response.disposition === "rebut" && priorIds.has(response.reviewId),
    ),
    upheld =
      resolutions.some((resolution) => resolution.resolution === "upheld") ||
      rebutted.some(
        (response) =>
          !resolutions.some(
            (resolution) =>
              resolution.reviewId === response.reviewId &&
              resolution.findingId === response.findingId &&
              resolution.resolution === "withdrawn",
          ),
      ),
    newBlocking = (review.findings ?? []).some(
      (finding) =>
        finding.blocking &&
        !resolutions.some(
          (resolution) =>
            resolution.reviewId === review.reviewId &&
            resolution.findingId === finding.findingId &&
            resolution.resolution === "withdrawn",
        ),
    );
  if (review.findings !== undefined || review.resolutions !== undefined) {
    if (read.snapshot.task?.status === "in_review" && execution.state === "submitted") {
      const awaitStep = breaker.tripped
        ? await raiseSubmissionCircuitBreakerAwait(
            cell,
            taskId,
            read.snapshot.task.createdBy.principal.personId,
            breaker,
            binding,
            write,
          )
        : null;
      return {
        ...receipt,
        warnings: [
          ...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []),
          `Review ${reviewId} requested changes and the repository rework budget is exhausted; the cut stays at the ` +
            `review gate. The owner can return it with ha task rework ${taskId} --reason <why>, ` +
            `or supersede the task. A changes_requested verdict cannot be overridden through task completion.`,
        ],
        ...(awaitStep
          ? {
              steps: [...((receipt as { readonly steps?: readonly WriteReceiptDraft[] }).steps ?? []), awaitStep],
            }
          : {}),
      } as WriteReceiptDraft;
    }
    return {
      ...receipt,
      warnings: [
        ...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []),
        upheld
          ? `Review ${reviewId} upheld a prior blocking finding; the cut stays at the review gate for CEO disposition.`
          : newBlocking
            ? `Review ${reviewId} has a new blocking finding; automatic rework dispatch was unavailable.`
            : `Review ${reviewId} withdrew prior findings and has no new blocking finding; the cut stays at the review gate.`,
      ],
    } as WriteReceiptDraft;
  }
  const awaitStep =
    breaker.tripped && read.snapshot.task
      ? await raiseSubmissionCircuitBreakerAwait(
          cell,
          taskId,
          read.snapshot.task.createdBy.principal.personId,
          breaker,
          binding,
          write,
        )
      : null;
  return {
    ...receipt,
    warnings: [
      ...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []),
      `Review ${reviewId} requested changes and the repository rework budget is exhausted; the task stays at the ` +
        `review gate. The owner can return it with ha task rework ${taskId} --reason <why>, ` +
        `or supersede the task. A changes_requested verdict cannot be overridden through task completion.`,
    ],
    ...(awaitStep
      ? {
          steps: [...((receipt as { readonly steps?: readonly WriteReceiptDraft[] }).steps ?? []), awaitStep],
        }
      : {}),
  } as WriteReceiptDraft;
}

function evaluateTaskSubmissionCircuitBreaker(
  cell: RepoCellOperationalContext,
  taskId: string,
  snapshot: ReturnType<RepoCellOperationalContext["projection"]["read"]>["snapshot"],
  currentSubmittedExecutionId: string | null,
): SubmissionCircuitBreakerEvaluation {
  const settings = cell.settings?.readRepository?.(),
    returnBudget =
      typeof cell.projection.getEntity === "function"
        ? readEffectiveReviewReturnBudget(cell.projection)
        : (settings?.reviewReturnBudget ?? 2);
  return evaluateSubmissionCircuitBreaker({
    taskId,
    executions: snapshot.executions,
    reviews: snapshot.reviews,
    returnBudget,
    currentSubmittedExecutionId,
    nowIso: typeof cell.now === "function" ? cell.now() : new Date().toISOString(),
    window: submissionCircuitBreakerWindowFromSettings(settings?.review),
  });
}

async function raiseSubmissionCircuitBreakerAwait(
  cell: RepoCellOperationalContext,
  taskId: string,
  ownerPersonId: string,
  evaluation: SubmissionCircuitBreakerEvaluation,
  binding: RepoCellBinding,
  write: RepoCellContinuationWrite,
): Promise<WriteReceiptDraft | null> {
  if (typeof cell.projection.readRelationEdge !== "function") return null;
  const action = submissionCircuitBreakerAwaitAction({
    projection: cell.projection,
    taskId,
    ownerPersonId,
    evaluation,
  });
  if (action === null) return null;
  return write({ ...action, kind: "relation-relate" }, principalBinding(binding));
}

async function dispatchContinuation(
  cell: RepoCellOperationalContext,
  input: ReworkContext & {
    readonly binding: RepoCellBinding;
    readonly opId: string;
    readonly workerIdentity?: WorkerIdentityOverrides;
    readonly requiredNodeId?: string;
    readonly write: RepoCellContinuationWrite;
  },
  binding: RepoCellBinding,
): Promise<ReviewReworkStep> {
  const initial = cell.projection.read(input.taskId).snapshot,
    arrangement = currentExecutionArrangement(initial),
    arrangementId = arrangement?.id,
    previous = submittingWorkerDispatch(cell, input.taskId, input.execution.executionId),
    active = initial.lease ? submittingWorkerDispatch(cell, input.taskId, initial.lease.executionId) : undefined;
  if (!arrangement && !automaticReworkIsUnclaimed(initial))
    return {
      continuation: {
        mode: "active",
        outcome: "no_changes",
        taskId: input.taskId,
        ...(active ? { runtimeSessionId: active.runtimeSessionId } : {}),
      },
    };
  // A submitted provider turn can keep using its checkout for post-submit CI repair. Rework
  // retires its execution lease but cannot revoke those OS-level writes, so settle a live source
  // runtime before the continuation receives the same worktree. The existing cancel path waits
  // for terminal publication; if another node owns the source, its ownership refusal fails this
  // continuation closed instead of starting a second writer here.
  const existingKeys = arrangement
      ? arrangement.ready
        ? [`task-arrangement:${arrangement.id}`]
        : []
      : (["resume", "fresh"] as const).map((mode) => returnDispatchKey(input, mode)),
    existing = existingKeys
      .map((key) => cell.projection.readRuntimeDispatchByDispatchKey(key))
      .find((row) => row !== null);
  if (existing)
    return {
      continuation: {
        mode: "fresh",
        outcome: "no_changes",
        ...(arrangementId ? { arrangementId, ready: true, targetExecutionId: input.execution.executionId } : {}),
        dispatchId: existing.event.payload.dispatchId,
        runtimeSessionId: existing.event.payload.runtimeSessionId,
      },
    };
  if (!input.requiredNodeId) {
    for (const prior of new Map(
      [previous, active].filter((value) => value !== undefined).map((value) => [value.runtimeSessionId, value]),
    ).values()) {
      if (prior.status === "running" || (prior.status === "unknown" && prior.outcome === null)) {
        try {
          await cancelSubmittingWorker(cell, input.taskId, prior.runtimeSessionId, binding);
        } catch (error) {
          const failure = cell.failed(input.opId, error);
          return {
            continuation: { mode: prior.resume === undefined ? "fresh" : "resume", ...failure },
            steps: [failure],
          };
        }
      }
    }
  }
  if (arrangement && !arrangement.ready) {
    const ownerBinding = {
        ...binding,
        actor: { principal: arrangement.actor.principal, executor: null },
        source: arrangement.source,
      },
      completed = await input.write(
        {
          kind: "task-rework",
          taskId: input.taskId,
          executionId: arrangement.executionId,
          reason: arrangement.reason,
          takeover: true,
          submissionDigest: arrangement.submissionDigest,
          handoffId: arrangement.id,
        },
        ownerBinding,
      );
    if (completed.outcome !== "applied") return { continuation: { mode: "handoff", ...completed }, steps: [completed] };
  }
  if (arrangement && !arrangement.agentId && !arrangement.runtimeInstanceId && !arrangement.model)
    return {
      continuation: { mode: "owner", outcome: "applied", arrangementId, taskId: input.taskId, ready: true },
      next: [
        {
          command: `ha task start ${input.taskId}`,
          reason: "交接完成，可以由声明本轮安排的执行会话继续；本轮提交后恢复自动。",
        },
      ],
    };
  if (input.requiredNodeId)
    return {
      continuation: {
        mode: "pending",
        outcome: "pending",
        requiredNodeId: input.requiredNodeId,
        ...(arrangementId ? { arrangementId, ready: true, targetExecutionId: input.execution.executionId } : {}),
      },
      warnings: [
        `Task ${input.taskId} rework is pending on implementation node ${input.requiredNodeId}; ` +
          "the center did not create a runtime dispatch.",
      ],
    };
  // One resume attempt, then one fresh fallback: a provider that cannot resume the prior session
  // is not a stop — the fresh session carries the same report (dec_E369B861 CH3 checkpoint).
  for (let attempt = 0; ; attempt += 1) {
    const previous = submittingWorkerDispatch(cell, input.taskId, input.execution.executionId),
      identity = arrangement ?? input.workerIdentity,
      hasIdentityOverride = Object.values(identity ?? {}).some((value) => value !== undefined),
      mode = attempt > 0 || hasIdentityOverride ? "fresh" : previous?.resume !== undefined ? "resume" : "fresh",
      continuation = prepareWorkerContinuation(cell, { ...input, workerIdentity: identity }, mode);
    const resumeKey = returnDispatchKey(input, "resume");
    const retrySession = attempt ? runtimeDispatchIdentity(cell.input.repoId, resumeKey).runtimeSessionId : null;
    try {
      const payload = {
          ...continuation.payload,
          ...(arrangementId ? { arrangementId, dispatchKey: `task-arrangement:${arrangementId}` } : {}),
        },
        worktree = await cell.runtimeSpawner.prepareWorktree(payload),
        causalGitHistory = await cell.runtimeSpawner.prepareCausalGitHistory?.(payload),
        spawned = await input.write({ kind: "runtime-spawn", ...payload }, binding, async (authorizedBinding) => {
          const snapshot = cell.projection.read(input.taskId).snapshot;
          if (
            snapshot.task?.iteration !== input.execution.iteration + 1 ||
            currentExecutionArrangement(snapshot)?.id !== arrangementId
          )
            throw cell.cellCodedError(
              "execution_scope_mismatch",
              "The return continuation was superseded by another execution arrangement.",
            );
          // A failed resume releases its lease but its execution stays active.
          // Only this retry can reuse it. Any other execution still fences the return.
          const released = retrySession ? cell.projection.currentLease(input.taskId) : null;
          const admission =
            released && !decideReadableTaskLease(released) && runtimeSessionIdFromActor(released.actor) === retrySession
              ? {
                  ...snapshot,
                  executions: snapshot.executions.filter((entry) => entry.executionId !== released.executionId),
                }
              : snapshot;
          if (!arrangement && !automaticReworkIsUnclaimed(admission))
            return { outcome: "no_changes", opId: input.opId, taskId: input.taskId };
          if (authorizedBinding.authorizationDecision?.outcome !== "allowed")
            throw cell.cellCodedError(
              "authorization_denied",
              authorizedBinding.authorizationDecision?.nextActions.join(" ") ||
                "runtime-spawn requires repository write authority.",
            );
          const existing = cell.projection.readRuntimeDispatchByDispatchKey(payload.dispatchKey);
          if (existing)
            return {
              outcome: "no_changes",
              opId: existing.event.opId,
              dispatchId: existing.event.payload.dispatchId,
              runtimeSessionId: existing.event.payload.runtimeSessionId,
            } as WriteReceiptDraft;
          return (await cell.runtimeSpawner.spawn(payload, authorizedBinding, worktree, false, {
            causalGitHistory,
          })) as unknown as WriteReceiptDraft;
        });
      if (spawned.outcome !== "applied" && spawned.outcome !== "no_changes") {
        if (retryResume(attempt, continuation.mode, spawned.code)) continue;
        return failedReturn(input, continuation, spawned);
      }
      if (spawned.outcome === "no_changes" && !("dispatchId" in spawned))
        return {
          continuation: { mode: "active", ...spawned },
          next: [{ command: `ha task show ${input.taskId}`, reason: "The current executor owns this rework round." }],
        };
      return {
        continuation: {
          mode: continuation.mode,
          ...spawned,
          ...(arrangementId ? { arrangementId, ready: true, targetExecutionId: input.execution.executionId } : {}),
        },
        next: [
          {
            command: `ha task show ${input.taskId}`,
            reason:
              "the worker was dispatched automatically; monitor its rework execution instead of starting another worker",
          },
        ],
      };
    } catch (error) {
      const failure = cell.failed(input.opId, error);
      if (retryResume(attempt, continuation.mode, failure.code)) continue;
      const rejected = failedReturn(input, continuation, failure);
      return rejected;
    }
  }
}

// The writer returns rejected receipts, while preparation may throw. Preserve either failure's
// original code and the existing one-resume/one-fresh behavior at their common exit.
function retryResume(attempt: number, mode: string, code: string | undefined): boolean {
  return (
    attempt === 0 &&
    mode === "resume" &&
    ["runtime_resume_failed", "runtime_dispatch_not_resumable"].includes(code ?? "")
  );
}

function failedReturn(
  input: ReworkContext,
  continuation: ReturnType<typeof prepareWorkerContinuation>,
  failure: WriteReceiptDraft,
): ReviewReworkStep {
  return {
    continuation: { mode: continuation.mode, ...failure },
    steps: [failure],
    warnings: [
      `Task ${input.taskId}'s return to rework was recorded; only the worker dispatch failed. ` +
        "Fix the cause, then run the next command to re-dispatch the worker.",
    ],
    ...(continuation.resumeCommand
      ? {
          next: [
            {
              command: continuation.resumeCommand,
              reason: "continue the recorded rework without returning the task again",
            },
          ],
        }
      : {}),
  };
}

async function cancelSubmittingWorker(
  cell: RepoCellOperationalContext,
  taskId: string,
  runtimeSessionId: string,
  binding: RepoCellBinding,
): Promise<void> {
  const payload = { runtimeSessionId },
    revision = cell.store.readHead()?.revision ?? 0,
    authorizationDecision = await evaluateRepoCellAction({
      action: { kind: "runtime-cancel", ...payload },
      repoId: cell.input.repoId,
      binding,
      actionId: `task-return-cancel:${taskId}:${runtimeSessionId}:${revision}`,
      revision,
      now: cell.now(),
      readTask: (id) => cell.projection.read(id).snapshot.task,
    });
  if (authorizationDecision.outcome !== "allowed")
    throw cell.cellCodedError("authorization_denied", authorizationDecision.nextActions.join(" "));
  await cell.runtimeSpawner.cancel(payload, { ...binding, authorizationDecision });
}

export const stopTaskRuntimeSession = cancelSubmittingWorker;

/** The last dispatch of the execution's lease holders — the session that submitted the cut. */
function submittingWorkerDispatch(
  cell: RepoCellOperationalContext,
  taskId: string,
  executionId: string,
): TaskDispatchRow | undefined {
  const workerExecutorIds = new Set(
    cell.projection
      .readLeaseIntervals(taskId)
      .filter((interval) => interval.executionId === executionId)
      .flatMap((interval) => {
        const executorId = interval.holder.actor.executor?.id;
        return executorId === undefined ? [] : [executorId];
      }),
  );
  return readLastExecutionWorkerDispatch(cell.projection, { taskId, executionId, workerExecutorIds });
}

function prepareWorkerContinuation(
  cell: RepoCellOperationalContext,
  input: ReworkContext & { readonly workerIdentity?: WorkerIdentityOverrides },
  mode: "resume" | "fresh",
) {
  const snapshot = cell.projection.read(input.taskId).snapshot,
    execution = snapshot.executions.find((value) => value.executionId === input.execution.executionId)!,
    previous = submittingWorkerDispatch(cell, input.taskId, input.execution.executionId),
    submission = execution.submission!,
    agentOverride = input.workerIdentity?.agentId !== undefined,
    agentId = input.workerIdentity?.agentId ?? previous?.agentId ?? cell.settings.readRepository().roles?.defaultWorker,
    // A selected Agent owns its instance too. Only an explicit --instance pins the continuation's
    // execution resource; otherwise the spawner resolves the declared runtime kind exactly like
    // `ha agent run`, so an agent change never inherits an instance of the previous dispatch's kind.
    runtimeInstanceId = input.workerIdentity?.runtimeInstanceId ?? (agentOverride ? undefined : previous?.instanceId),
    // A selected Agent owns its model. When the owner names one, the continuation must not pin the
    // previous dispatch's model: the runtime spawner resolves the declared Agent's model for the
    // selected instance, exactly like `ha agent run` does. Only a plain continuation (and an
    // instance-only resource move) inherits the previous dispatch's model.
    model = input.workerIdentity?.model ?? (agentOverride ? undefined : (previous?.provider.model ?? undefined)),
    resumeCommand = agentId
      ? `ha agent run ${agentId} --task ${input.taskId}` +
        (runtimeInstanceId ? ` --instance ${runtimeInstanceId}` : "") +
        (model ? ` --model ${model}` : "")
      : null;
  const workspaceReportPath = input.reportPath === null ? null : documentWorkspacePath(cell.rootDir, input.reportPath);
  return {
    mode,
    resumeCommand,
    payload: {
      taskId: input.taskId,
      ...(agentId ? { agentId } : {}),
      ...(runtimeInstanceId ? { runtimeInstanceId } : {}),
      ...(model ? { model } : {}),
      ...(mode === "resume" && previous?.resume ? { dispatchId: previous.dispatchId } : {}),
      prompt: [
        `Continue task ${input.taskId}. Read its task package before ` +
          (input.ownerReturnReason === null ? "addressing the review findings." : "acting on the owner return."),
        ...(mode === "fresh"
          ? [
              "# Previous submitted conclusion",
              submission.completionClaim,
              "## Verification",
              ...submission.verificationNotes,
              "## Known gaps",
              ...submission.knownGaps,
              "## Residual risks",
              ...submission.residualRisks,
            ]
          : []),
        "# Feedback",
        (input.ownerReturnReason !== null
          ? [
              "# Owner return",
              `The owner returned your submitted cut to implementation: ${input.ownerReturnReason}`,
              ...(input.reportPath === null
                ? []
                : [`Read the review report with ha doc show --path ${workspaceReportPath} --raw`]),
              "Fix the cause of the return, then submit the reworked cut again.",
            ]
          : [
              "# Review verdict: changes_requested",
              `Review ${input.review?.reviewId ?? "the recorded review"} on your submitted cut requested changes: ${input.review?.reason ?? "the owner returned this cut without a recorded review"}`,
              `Read the full review report with ha doc show --path ${workspaceReportPath} --raw`,
              "Address the findings, then submit the reworked cut again.",
            ]
        ).join("\n"),
      ].join("\n"),
      // The review names the return order: one cut can be returned again after another round, and
      // each order needs its own dispatch identity so a later return never re-mints an earlier
      // execution credential client.
      dispatchKey: returnDispatchKey(input, mode),
    },
  };
}

function returnDispatchKey(input: ReworkContext, mode: "resume" | "fresh"): string {
  return `task-return:${input.taskId}:${input.execution.executionId}:${input.review?.reviewId ?? "owner"}:${mode}`;
}
