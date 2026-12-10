import type { PoolClient } from "pg";
import type { EntityProjectionRow } from "@harness-anything/kernel";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { getActivePgProjectionValueBuffer } from "./pg-projection-value-buffer.ts";

type ExecutionEntry = TaskLifecycleSnapshot["executions"][number];
type ReviewEntry = TaskLifecycleSnapshot["reviews"][number];

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortExecutions(executions: readonly ExecutionEntry[]): ExecutionEntry[] {
  return [...executions].sort(
    (left, right) =>
      left.iteration - right.iteration ||
      compareCodePoint(left.claimedAt, right.claimedAt) ||
      compareCodePoint(left.executionId, right.executionId),
  );
}

export function sortReviews(reviews: readonly ReviewEntry[]): ReviewEntry[] {
  return [...reviews].sort((left, right) => compareCodePoint(left.reviewId, right.reviewId));
}

/**
 * Strip the unbounded `executions` and `reviews` arrays before persisting `ha_task_snapshots.snapshot`,
 * matching SQLite's `task_snapshot` layout so long-lived tasks incur O(1) JSONB write amplification.
 * Authoritative execution/review rows live in `ha_projection_values` (`entity:execution` / `entity:review`).
 */
export function stripTaskSnapshotArrays(snapshot: TaskLifecycleSnapshot): TaskLifecycleSnapshot {
  const hasDecisionRelations = Object.hasOwn(snapshot, "decisionRelations");
  if (snapshot.executions.length === 0 && snapshot.reviews.length === 0 && !hasDecisionRelations) return snapshot;
  const { decisionRelations: _decisionRelations, ...rest } = snapshot as TaskLifecycleSnapshot & {
    readonly decisionRelations?: unknown;
  };
  return {
    ...rest,
    executions: [],
    reviews: [],
  };
}

/**
 * Latest submitted commit SHA matching PG's historical `COALESCE(executions[-1].submission.commitSha,
 * executions[-2].submission.commitSha)` and SQLite's `latestTaskSubmissionCommitSql`.
 */
export function latestSubmissionCommitShaFromExecutions(executions: readonly ExecutionEntry[]): string | null {
  if (executions.length === 0) return null;
  const ordered = sortExecutions(executions),
    latest = ordered.at(-1)?.submission?.commitSha,
    previous = ordered.at(-2)?.submission?.commitSha;
  if (typeof latest === "string" && latest.length > 0) return latest;
  if (typeof previous === "string" && previous.length > 0) return previous;
  return null;
}

/**
 * Merge authoritative subtable rows from `ha_projection_values` with any legacy embedded entries still
 * present in pre-upgrade `ha_task_snapshots.snapshot` JSONB rows (Expand-Only backward compatibility).
 */
export function mergeTaskSnapshotExecutionsAndReviews(
  snapshot: TaskLifecycleSnapshot,
  projectedExecutions: readonly ExecutionEntry[] = [],
  projectedReviews: readonly ReviewEntry[] = [],
): TaskLifecycleSnapshot {
  let executions: ExecutionEntry[];
  if (projectedExecutions.length === 0) {
    executions = sortExecutions(snapshot.executions ?? []);
  } else {
    const executionsById = new Map<string, ExecutionEntry>();
    for (const legacy of snapshot.executions ?? []) executionsById.set(legacy.executionId, legacy);
    for (const projected of projectedExecutions) executionsById.set(projected.executionId, projected);
    executions = sortExecutions([...executionsById.values()]);
  }

  let reviews: ReviewEntry[];
  if (projectedReviews.length === 0) {
    reviews = sortReviews(snapshot.reviews ?? []);
  } else {
    const reviewsById = new Map<string, ReviewEntry>();
    for (const legacy of snapshot.reviews ?? []) reviewsById.set(legacy.reviewId, legacy);
    for (const projected of projectedReviews) reviewsById.set(projected.reviewId, projected);
    reviews = sortReviews([...reviewsById.values()]);
  }

  return {
    ...snapshot,
    executions,
    reviews,
  };
}

export interface PgTaskSubtableRows {
  readonly executionsByTask: ReadonlyMap<string, readonly ExecutionEntry[]>;
  readonly reviewsByTask: ReadonlyMap<string, readonly ReviewEntry[]>;
}

function extractEntityValue<Value>(row: EntityProjectionRow): Value {
  return row.value as unknown as Value;
}

/**
 * Batch-read `entity:execution` and `entity:review` subtable rows for a set of tasks via the
 * primary key prefix `(tenant_id, project_id, policy_epoch, model, owner_id, entity_id)`.
 * Transparently reads through `PgProjectionValueBuffer` during streaming rebuilds.
 */
export async function readPgTaskExecutionsAndReviews(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
  taskIds: readonly string[],
  readers: readonly string[],
): Promise<PgTaskSubtableRows> {
  const executionsByTask = new Map<string, ExecutionEntry[]>(),
    reviewsByTask = new Map<string, ReviewEntry[]>();
  if (taskIds.length === 0) return { executionsByTask, reviewsByTask };
  const uniqueTaskIds = [...new Set(taskIds)];
  const buffer = getActivePgProjectionValueBuffer(client, scope);
  if (buffer) {
    const [bufferedExecutions, bufferedReviews] = await Promise.all([
      buffer.listOwnerValues<EntityProjectionRow>(client, scope, "entity:execution", uniqueTaskIds, readers),
      buffer.listOwnerValues<EntityProjectionRow>(client, scope, "entity:review", uniqueTaskIds, readers),
    ]);
    for (const [taskId, entries] of bufferedExecutions)
      executionsByTask.set(
        taskId,
        entries.map((entry) => extractEntityValue<ExecutionEntry>(entry)),
      );
    for (const [taskId, entries] of bufferedReviews)
      reviewsByTask.set(
        taskId,
        entries.map((entry) => extractEntityValue<ReviewEntry>(entry)),
      );
    return { executionsByTask, reviewsByTask };
  }
  const result = await client.query<{
    readonly model: string;
    readonly owner_id: string;
    readonly value: string;
  }>(
    `SELECT model, owner_id, value FROM ha_projection_values
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
       AND model IN ('entity:execution','entity:review')
       AND owner_id=ANY($4::text[])
       AND (cardinality($5::text[])=0 OR readers && $5::text[])`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, uniqueTaskIds, [...readers]],
  );
  for (const row of result.rows) {
    const parsed = JSON.parse(row.value) as EntityProjectionRow;
    if (row.model === "entity:execution") {
      const list = executionsByTask.get(row.owner_id) ?? [];
      list.push(extractEntityValue<ExecutionEntry>(parsed));
      executionsByTask.set(row.owner_id, list);
    } else if (row.model === "entity:review") {
      const list = reviewsByTask.get(row.owner_id) ?? [];
      list.push(extractEntityValue<ReviewEntry>(parsed));
      reviewsByTask.set(row.owner_id, list);
    }
  }
  return { executionsByTask, reviewsByTask };
}
