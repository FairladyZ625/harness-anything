import {
  activeCutReviewDispatches as readActiveCutReviewDispatches,
  latestFailedCutReviewDispatch as readLatestFailedCutReviewDispatch,
  reviewAttemptEnded as projectionReviewAttemptEnded,
  reviewDispatchGroupSettled as projectionReviewDispatchGroupSettled,
  type CutReviewDispatchProjection,
  type LatestCutReviewFailure,
} from "@harness-anything/application/queries";
import {
  submissionDigest,
  type ExecutionV1,
  type TaskProjectionQueries,
  type TaskReviewDispatchFailureV1,
} from "@harness-anything/kernel";
import { reviewDispatchKey } from "./review-dispatch-key.ts";

export type { LatestCutReviewFailure };

export function reviewAttemptEnded(
  cell: { readonly projection: Pick<TaskProjectionQueries, "readRuntimeSessionEventsByType"> },
  runtimeSessionId: string,
): boolean {
  return projectionReviewAttemptEnded(cell.projection, runtimeSessionId);
}

/** Group-level settlement judgment shared by task show, agenda, and review dispatch admission. */
export function reviewDispatchGroupSettled(
  cell: {
    readonly projection: Pick<TaskProjectionQueries, "readRuntimeSessionEventsByType"> &
      Partial<Pick<TaskProjectionQueries, "readDispatchLifecycle">>;
  },
  dispatch: { readonly dispatchId: string; readonly runtimeSessionId: string },
): boolean {
  return projectionReviewDispatchGroupSettled(cell.projection, dispatch);
}

/** A task cut can have only one active primary reviewer, including groups in waiting_backoff. */
export function activeCutReviewDispatches(
  cell: { readonly projection: CutReviewDispatchProjection },
  taskId: string,
  execution: ExecutionV1,
): ReturnType<TaskProjectionQueries["readRuntimeDispatchesByTaskExecution"]> {
  return readActiveCutReviewDispatches(cell.projection, taskId, execution);
}

/** Latest failed/exhausted review dispatch for a submitted cut when no active reviewer remains. */
export function latestFailedCutReviewDispatch(
  cell: { readonly projection: CutReviewDispatchProjection },
  taskId: string,
  execution: ExecutionV1,
  recordedFailure?: TaskReviewDispatchFailureV1,
): LatestCutReviewFailure | null {
  return readLatestFailedCutReviewDispatch(cell.projection, taskId, execution, recordedFailure);
}

/** Recognizes the cut-review scheduler's own dispatch keys; out-of-band reviewer spawns use other keys. */
function isCutReviewDispatchKey(dispatchKey: unknown): dispatchKey is string {
  return (
    typeof dispatchKey === "string" &&
    (dispatchKey.startsWith("task-review:") || dispatchKey.startsWith("complete-review:"))
  );
}

/** True when a cut-scoped review dispatch key matches the execution's current submission digest. */
export function matchesCutReviewDispatchKey(dispatchKey: unknown, taskId: string, execution: ExecutionV1): boolean {
  if (!isCutReviewDispatchKey(dispatchKey) || !execution.submission) return true;
  const currentKey = reviewDispatchKey(taskId, execution),
    legacyKey = currentKey.replace(/^task-review:/u, "complete-review:");
  return [currentKey, legacyKey].some((cut) => dispatchKey === cut || dispatchKey.startsWith(`${cut}:`));
}

/** Unsettled non-backoff cut-reviewer dispatches for the same execution whose digest or key predates the current cut. */
export function staleCutReviewDispatches(
  cell: { readonly projection: CutReviewDispatchProjection },
  taskId: string,
  execution: ExecutionV1,
): ReturnType<TaskProjectionQueries["readRuntimeDispatchesByTaskExecution"]> {
  if (!execution.submission) return [];
  const currentDigest = submissionDigest(execution.submission),
    candidates = cell.projection
      .readRuntimeDispatchesByTaskExecution(taskId, execution.executionId)
      .filter(({ event }) => {
        if (event.payload.role !== "reviewer") return false;
        // Amend cancels only dispatches the cut-review scheduler issued. A reviewer spawned out of
        // band keeps its session; the execution-credential scope already fences its stale writes.
        if (!isCutReviewDispatchKey(event.payload.dispatchKey)) return false;
        const target = event.payload.reviewTarget,
          targetMismatch = target?.kind === "task" && target.digest !== currentDigest,
          keyMismatch = !matchesCutReviewDispatchKey(event.payload.dispatchKey, taskId, execution);
        return targetMismatch || keyMismatch;
      });
  if (candidates.length === 0) return [];
  const lifecycleRead =
    typeof cell.projection.readDispatchLifecycle === "function"
      ? cell.projection.readDispatchLifecycle({
          by: "dispatch-batch",
          dispatchIds: [...new Set(candidates.map(({ event }) => event.payload.dispatchId))],
        })
      : null;
  if (lifecycleRead?.status === "ready") {
    const byId = new Map(lifecycleRead.rows.map((row) => [row.attempt.dispatchId, row]));
    return candidates.filter(({ event }) => {
      const view = byId.get(event.payload.dispatchId);
      if (!view) return !reviewAttemptEnded(cell, event.payload.runtimeSessionId);
      return !view.policy.attemptSettled && !view.policy.groupSettled;
    });
  }
  return candidates.filter(({ event }) => !reviewAttemptEnded(cell, event.payload.runtimeSessionId));
}
