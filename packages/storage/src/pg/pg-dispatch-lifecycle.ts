// Postgres half of the dispatch lifecycle read model: the same kernel reducer, folded in the
// canonical event transaction into generic projection values. No lifecycle state is inferred in SQL.
// Admission is decided by the center writer before the append; the fold records a rejected event as
// ignored, exactly like the SQLite fold, so canonical history (including imported or migrated
// events) always replays. A projection written before this model existed (or by another model
// version) carries an older `dispatch_lifecycle_version` in its meta row: reads are pending until
// the backfill refolds it from the canonical events through the same reducer.
import type { Pool, PoolClient } from "pg";
import type { TaskProjectionQueries } from "@harness-anything/kernel";
import {
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  dispatchLifecycleEventTypes,
  dispatchLifecycleTaskEventTypes,
  currentDispatchAttempt,
  dispatchGroupIsActive,
  dispatchLifecycleAddress,
  dispatchLifecycleTaskId,
  dispatchLifecycleView,
  isDispatchLifecycleInput,
  reduceDispatchLifecycle,
  taskLeaseAfter,
  type DispatchLifecycleGroup,
  type DispatchLifecycleInput,
  type DispatchLifecycleRead,
  type DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { withPostgresTransaction, type PostgresScopeClaims } from "../postgres/transaction.ts";
import { deletePgProjectionValue, getPgProjectionValue, putPgProjectionValue } from "./pg-projection-values.ts";
import {
  attachPgProjectionValueBuffer,
  detachPgProjectionValueBuffer,
  getActivePgProjectionValueBuffer,
  isBufferedProjectionValueModel,
  PgProjectionValueBuffer,
} from "./pg-projection-value-buffer.ts";
import { readCutInTransaction } from "./pg-event-queries.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

const GROUP = "dispatch-lifecycle-group",
  SESSION = "dispatch-lifecycle-session",
  DISPATCH = "dispatch-lifecycle-dispatch",
  ACTIVE = "dispatch-lifecycle-active",
  EXECUTION = "dispatch-lifecycle-execution",
  TASK = "dispatch-lifecycle-task",
  TASK_CAS_CONTEXT = "dispatch-lifecycle-task-lease";
const MODELS = [GROUP, SESSION, DISPATCH, ACTIVE, EXECUTION, TASK, TASK_CAS_CONTEXT] as const;
const BACKFILL_PAGE_SIZE = 500;

/** Fold one event; a rejected step leaves the group unchanged. */
export async function projectPgDispatchLifecycle(
  client: PoolClient,
  scope: PgProjectionScope,
  event: { readonly schema: string; readonly type: string },
): Promise<void> {
  if (!isDispatchLifecycleInput(event)) return;
  const input = event as DispatchLifecycleInput,
    revision = input.workspaceRevision,
    taskId = dispatchLifecycleTaskId(input),
    context = {
      taskLease:
        taskId === null ? null : await getPgProjectionValue<DispatchTaskLease>(client, scope, TASK_CAS_CONTEXT, taskId),
    },
    address = dispatchLifecycleAddress(input, context),
    groupIds =
      address === null
        ? []
        : address.by === "group"
          ? [address.attemptGroupId]
          : address.by === "session"
            ? [await getPgProjectionValue<string>(client, scope, SESSION, address.runtimeSessionId)]
            : address.by === "task"
              ? await activeGroupsForOwner(client, scope, TASK, [address.taskId])
              : await activeGroupsForOwner(client, scope, EXECUTION, address.executionIds);
  for (const groupId of groupIds) {
    const previous =
        groupId === null ? null : await getPgProjectionValue<DispatchLifecycleGroup>(client, scope, GROUP, groupId),
      step = reduceDispatchLifecycle(previous, input, context);
    if (step.kind === "applied") await writeGroup(client, scope, previous, step.group, revision);
  }
  const lease = taskLeaseAfter(input);
  if (lease === null && taskId !== null) await deletePgProjectionValue(client, scope, TASK_CAS_CONTEXT, taskId);
  else if (lease && taskId !== null)
    await putPgProjectionValue(client, scope, TASK_CAS_CONTEXT, taskId, "", revision, lease);
}

async function activeGroupsForOwner(
  client: PoolClient,
  scope: PgProjectionScope,
  model: typeof EXECUTION | typeof TASK,
  owners: readonly string[],
): Promise<readonly string[]> {
  const buffer = getActivePgProjectionValueBuffer(client, scope);
  if (buffer && isBufferedProjectionValueModel(model)) return buffer.listOwnerEntityIds(client, scope, model, owners);
  const result = await client.query<{ entity_id: string }>(
    `SELECT entity_id FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
     AND model=$4 AND owner_id = ANY($5::text[]) ORDER BY entity_id COLLATE "C"`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, model, [...owners]],
  );
  return result.rows.map(({ entity_id }) => entity_id);
}

async function syncActiveIndex(
  client: PoolClient,
  scope: PgProjectionScope,
  groupId: string,
  model: typeof EXECUTION | typeof TASK,
  beforeOwner: string | null,
  afterOwner: string | null,
  active: boolean,
  revision: number,
): Promise<void> {
  if (beforeOwner !== null && (beforeOwner !== afterOwner || !active))
    await deletePgProjectionValue(client, scope, model, groupId, beforeOwner);
  if (active && afterOwner !== null)
    await putPgProjectionValue(client, scope, model, groupId, afterOwner, revision, groupId);
}

async function writeGroup(
  client: PoolClient,
  scope: PgProjectionScope,
  previous: DispatchLifecycleGroup | null,
  group: DispatchLifecycleGroup,
  revision: number,
): Promise<void> {
  const current = currentDispatchAttempt(group),
    active = dispatchGroupIsActive(group);
  await putPgProjectionValue(client, scope, GROUP, group.attemptGroupId, "", revision, group);
  await putPgProjectionValue(client, scope, SESSION, current.runtimeSessionId, "", revision, group.attemptGroupId);
  await putPgProjectionValue(client, scope, DISPATCH, current.dispatchId, "", revision, group.attemptGroupId);
  const before = previous ? currentDispatchAttempt(previous) : null;
  if (before !== null && (before.instanceId !== current.instanceId || !active))
    await deletePgProjectionValue(client, scope, ACTIVE, group.attemptGroupId, before.instanceId);
  await syncActiveIndex(
    client,
    scope,
    group.attemptGroupId,
    EXECUTION,
    before?.task?.executionId ?? null,
    current.task?.executionId ?? null,
    active,
    revision,
  );
  await syncActiveIndex(
    client,
    scope,
    group.attemptGroupId,
    TASK,
    before?.task?.taskId ?? null,
    current.task?.taskId ?? null,
    active,
    revision,
  );
  if (!active) return;
  await putPgProjectionValue(client, scope, ACTIVE, group.attemptGroupId, current.instanceId, revision, group);
}

async function lifecycleModelCurrent(client: PoolClient, scope: PgProjectionScope): Promise<boolean> {
  const meta = await client.query<{ dispatch_lifecycle_version: number }>(
    `SELECT dispatch_lifecycle_version FROM ha_projection_meta
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  // No meta row yet means no events were folded: the (empty) model is current.
  return (
    (meta.rows[0]?.dispatch_lifecycle_version ?? DISPATCH_LIFECYCLE_MODEL_VERSION) === DISPATCH_LIFECYCLE_MODEL_VERSION
  );
}

/**
 * Refold the lifecycle model of a projection whose meta row names an older model version (written
 * before this model existed, or by another model version): O(canonical events) once, under the repository head lock
 * so no append interleaves; later calls are a single meta read.
 */
export async function backfillPgDispatchLifecycle(
  client: PoolClient,
  scope: PgProjectionScope,
  repoId: string,
): Promise<number> {
  const keys = [scope.tenantId, scope.projectId, repoId];
  await client.query(
    "SELECT revision FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 FOR UPDATE",
    keys,
  );
  if (await lifecycleModelCurrent(client, scope)) return 0;
  await client.query(
    "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model = ANY($4::text[])",
    [scope.tenantId, scope.projectId, scope.policyEpoch, [...MODELS]],
  );
  const buffer = new PgProjectionValueBuffer(scope);
  attachPgProjectionValueBuffer(client, buffer);
  let folded = 0,
    afterRevision = 0;
  try {
    for (;;) {
      const events = await client.query<{ revision: number; event_json: string; readers: string[] }>(
        `SELECT revision, event_json, readers FROM ha_events
         WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3
           AND revision>$4
           AND ((event_schema='agent-runtime-event/v1' AND event_type = ANY($5::text[]))
             OR (event_schema='task-event/v1' AND event_type = ANY($6::text[])))
         ORDER BY revision LIMIT $7`,
        [
          ...keys,
          afterRevision,
          [...dispatchLifecycleEventTypes],
          [...dispatchLifecycleTaskEventTypes],
          BACKFILL_PAGE_SIZE,
        ],
      );
      if (events.rows.length === 0) break;
      for (const row of events.rows) {
        afterRevision = Number(row.revision);
        const event = JSON.parse(row.event_json) as { readonly schema: string; readonly type: string };
        if (!isDispatchLifecycleInput(event)) continue;
        await projectPgDispatchLifecycle(client, { ...scope, readers: row.readers }, event);
        await buffer.flushIfNeeded(client);
        folded++;
      }
    }
    await buffer.flush(client);
  } finally {
    detachPgProjectionValueBuffer(client);
  }
  await client.query(
    `UPDATE ha_projection_meta SET dispatch_lifecycle_version=$4
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, DISPATCH_LIFECYCLE_MODEL_VERSION],
  );
  return folded;
}

export interface PgDispatchLifecycleQueries {
  readonly readDispatchLifecycle: (
    query: Parameters<TaskProjectionQueries["readDispatchLifecycle"]>[0],
  ) => Promise<DispatchLifecycleRead>;
}

async function readDispatchPointRows(client: PoolClient, scope: PgProjectionScope, dispatchIds: readonly string[]) {
  if (dispatchIds.length === 0) return [];
  // Materialize the bounded dispatch lookup and extract group_id before probing g so
  // non-LEAKPROOF ha_read_index_json never crosses g's FORCE RLS barrier (PG 17 blocks pushdown),
  // while keeping g correlated so PostgreSQL never hashes all historical groups.
  const { rows } = await client.query<{ entity_id: string; value: string | null }>(
    `WITH d AS MATERIALIZED (
       SELECT entity_id, (ha_read_index_json(value) #>> '{}') AS group_id
       FROM ha_projection_values
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id=''
         AND entity_id=ANY($6::text[])
         AND (cardinality($7::text[])=0 OR readers && $7::text[])
     )
     SELECT d.entity_id,
       (SELECT g.value FROM ha_projection_values g
        WHERE g.tenant_id=$1 AND g.project_id=$2 AND g.policy_epoch=$3 AND g.model=$5 AND g.owner_id=''
          AND g.entity_id=d.group_id
          AND (cardinality($7::text[])=0 OR g.readers && $7::text[])) AS value
     FROM d`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, DISPATCH, GROUP, dispatchIds, scope.readers ?? []],
  );
  const groups = new Map<string, DispatchLifecycleGroup>();
  for (const { entity_id, value } of rows) {
    if (value !== null) groups.set(entity_id, JSON.parse(value) as DispatchLifecycleGroup);
  }
  return dispatchIds.flatMap((id) => {
    const group = groups.get(id);
    return group ? [dispatchLifecycleView(group, id)] : [];
  });
}

export function pgDispatchLifecycleQueries(options: {
  readonly pool: Pool;
  readonly scope: PostgresScopeClaims & { readonly readers?: readonly string[] };
  readonly repoId: string;
}): PgDispatchLifecycleQueries {
  const scope = options.scope,
    readers = [...(scope.readers ?? [])];
  return {
    readDispatchLifecycle: (query) =>
      withPostgresTransaction(
        options.pool,
        async (client) => {
          const cut = await readCutInTransaction(client, scope, readers, options.repoId);
          if (cut.status !== "ready" || !(await lifecycleModelCurrent(client, scope)))
            return { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
          const base = { status: "ready" as const, watermark: cut.watermark, sourceRevision: cut.sourceRevision };
          if (query.by === "dispatch") {
            if (query.dispatchIds.length > DISPATCH_LIFECYCLE_PAGE_LIMIT)
              throw new Error(`dispatch lifecycle point reads accept at most ${DISPATCH_LIFECYCLE_PAGE_LIMIT} ids`);
          }
          if (query.by === "dispatch" || query.by === "dispatch-batch") {
            const rows = await readDispatchPointRows(client, scope, query.dispatchIds);
            return { ...base, rows, nextCursor: null };
          }
          if (query.by !== "active") {
            const groupId =
              query.by === "group"
                ? query.attemptGroupId
                : await getPgProjectionValue<string>(client, scope, SESSION, query.runtimeSessionId);
            const group =
              groupId === null
                ? null
                : await getPgProjectionValue<DispatchLifecycleGroup>(client, scope, GROUP, groupId);
            const dispatchId =
              query.by === "session"
                ? group?.attempts.find((attempt) => attempt.runtimeSessionId === query.runtimeSessionId)?.dispatchId
                : undefined;
            const rows = group ? [dispatchLifecycleView(group, dispatchId)] : [];
            return { ...base, rows, nextCursor: null };
          }
          const limit = Math.min(Math.max(1, Math.trunc(query.limit)), DISPATCH_LIFECYCLE_PAGE_LIMIT),
            values: unknown[] = [scope.tenantId, scope.projectId, scope.policyEpoch, readers],
            predicates = [
              "tenant_id=$1",
              "project_id=$2",
              "policy_epoch=$3",
              `model='${ACTIVE}'`,
              "(cardinality($4::text[])=0 OR readers && $4::text[])",
            ];
          if (query.instanceId !== undefined) {
            values.push(query.instanceId);
            predicates.push(`owner_id=$${values.length}`);
          }
          if (query.cursor !== undefined) {
            values.push(query.cursor);
            predicates.push(`entity_id COLLATE "C">$${values.length}`);
          }
          values.push(limit + 1);
          const groups = (
              await client.query<{ value: string }>(
                `SELECT value FROM ha_projection_values WHERE ${predicates.join(" AND ")}
                 ORDER BY entity_id COLLATE "C" LIMIT $${values.length}`,
                values,
              )
            ).rows.map(({ value }) => JSON.parse(value) as DispatchLifecycleGroup),
            page = groups.slice(0, limit);
          return {
            ...base,
            rows: page.map((group) => dispatchLifecycleView(group)),
            nextCursor: groups.length > limit ? page.at(-1)!.attemptGroupId : null,
          };
        },
        scope,
        { isolationLevel: "repeatable read" },
      ),
  };
}
