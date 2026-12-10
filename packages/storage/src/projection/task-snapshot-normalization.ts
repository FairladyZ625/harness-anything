import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortExecutions(executions: readonly TaskLifecycleSnapshot["executions"][number][]) {
  return [...executions].sort(
    (left, right) =>
      left.iteration - right.iteration ||
      compareCodePoint(left.claimedAt, right.claimedAt) ||
      compareCodePoint(left.executionId, right.executionId),
  );
}

/** Strip hydrated child collections before persisting the task aggregate snapshot. */
export function stripTaskSnapshotArrays(snapshot: TaskLifecycleSnapshot): TaskLifecycleSnapshot {
  const hasDecisionRelations = Object.hasOwn(snapshot, "decisionRelations");
  if (snapshot.executions.length === 0 && snapshot.reviews.length === 0 && !hasDecisionRelations) return snapshot;
  const { decisionRelations: _decisionRelations, ...rest } = snapshot as TaskLifecycleSnapshot & {
    readonly decisionRelations?: unknown;
  };
  return { ...rest, executions: [], reviews: [] };
}

/** Latest submitted SHA, matching the execution ordering shared by both stores. */
export function latestSubmissionCommitShaFromExecutions(
  executions: readonly TaskLifecycleSnapshot["executions"][number][],
): string | null {
  if (executions.length === 0) return null;
  const ordered = sortExecutions(executions),
    latest = ordered.at(-1)?.submission?.commitSha,
    previous = ordered.at(-2)?.submission?.commitSha;
  if (typeof latest === "string" && latest.length > 0) return latest;
  if (typeof previous === "string" && previous.length > 0) return previous;
  return null;
}
