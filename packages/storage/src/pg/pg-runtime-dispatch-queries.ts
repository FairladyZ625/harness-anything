import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  assertPgEventReadIndexReady,
  pgDispatchPageTimeGate,
  pgDispatchPageTimeKey,
} from "./pg-event-read-index-migration.ts";
import { prefixUpperBound } from "../projection/document-read-range.ts";
import type { PoolClient } from "pg";
import type {
  AgentRuntimeEventV1,
  RuntimeDispatchProjectionRow,
  TaskProjectionQueries,
  RuntimeSession,
} from "@harness-anything/kernel";
import {
  compareRuntimeDispatchPageKeys,
  publicRuntimeDispatch,
  runtimeDispatchPageKey,
  runtimeDispatchPageTimeKey,
} from "@harness-anything/kernel/internal/domain/runtime-public-query.ts";
import { eventIndexEvent } from "./pg-event-queries.ts";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import { getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { PgTaskProjectionSourceOptions } from "./pg-task-source.ts";

const nodeOf = (alias: string) => `CASE ${alias}.fleet_source_json WHEN '"local"' THEN 'center'
            ELSE NULLIF(${alias}.source_node_id,'') END`;
function dispatchNodeSql(alias: string) {
  return `COALESCE(${nodeOf(alias)}, CASE
              WHEN left(${alias}.fleet_source_json,17)='"runtime-session/' THEN (
                SELECT ${nodeOf("launch")} FROM ha_events launch
                WHERE launch.tenant_id=$1 AND launch.project_id=$2 AND launch.repo_id=$3 AND launch.policy_epoch=$4
                  AND (cardinality($5::text[])=0 OR launch.readers && $5::text[])
                  AND launch.revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
                  AND launch.event_schema='agent-runtime-event/v1' AND launch.event_type='runtime_session_started'
                  AND launch.runtime_session_id=substr(${alias}.fleet_source_json,18,length(${alias}.fleet_source_json)-18)
                ORDER BY launch.revision DESC LIMIT 1
              ) END)`;
}

export type AsyncQueries<Keys extends keyof TaskProjectionQueries> = {
  readonly [Key in Keys]-?: NonNullable<TaskProjectionQueries[Key]> extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Result>
    : never;
};
type Dispatch = Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>;
export type PgRuntimeDispatchQueries = AsyncQueries<
  | "readRuntimeDispatch"
  | "readRuntimeDispatchById"
  | "readRuntimeDispatchByDispatchKey"
  | "readRuntimeDispatchByResumeSource"
  | "readRuntimeDispatchesBySession"
  | "readRuntimeDispatchEventsBySession"
  | "readRuntimeDispatchesByTaskIds"
  | "readLatestRuntimeDispatchesByTaskIds"
  | "readLatestRuntimeDispatchBySession"
  | "readRuntimeDispatchByDispatchIdPrefix"
  | "countRuntimeDispatchesByAgent"
  | "readRuntimeDispatchesByTaskExecution"
  | "readRuntimeDispatchesByAttemptGroup"
  | "readRuntimeDispatchesByDecision"
  | "readRuntimeDispatchesByDecisions"
  | "readRuntimeDispatchPage"
  | "readRuntimeDispatchAgentTaskEdges"
  | "readRuntimeDispatchesByMember"
>;

/** Runtime dispatches are canonical-event queries; no second runtime state reducer is needed. */
export function pgRuntimeDispatchQueries(options: PgTaskProjectionSourceOptions): PgRuntimeDispatchQueries {
  const { scope, repoId } = options,
    readers = [...(scope.readers ?? [])];
  const transaction = <Result>(read: (client: PoolClient) => Promise<Result>) =>
    withPostgresTransaction(options.pool, read, scope, { isolationLevel: "repeatable read" });
  const readDispatchRows = async (
    client: PoolClient,
    predicate: string,
    values: readonly unknown[] = [],
    order = "ha_events.revision",
    limit?: number,
  ): Promise<Dispatch[]> => {
    await assertPgEventReadIndexReady(client, scope, repoId);
    const parameters = [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, ...values];
    if (limit !== undefined) parameters.push(limit);
    const result = await client.query<{ event_json: string }>(
      `SELECT event_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
       AND (cardinality($5::text[])=0 OR readers && $5::text[])
       AND revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
       AND event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'
       AND ${predicate} ORDER BY ${order}${limit === undefined ? "" : ` LIMIT $${parameters.length}`}`,
      parameters,
    );
    return result.rows.map(({ event_json }) => eventIndexEvent(JSON.parse(event_json) as Dispatch));
  };
  const projected = async (
    client: PoolClient,
    event: Dispatch,
    maxRevision?: number,
  ): Promise<RuntimeDispatchProjectionRow> => {
    const result = await client.query<{ event_json: string }>(
      `SELECT event_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
       AND (cardinality($5::text[])=0 OR readers && $5::text[]) AND event_type='runtime_session_outcome_observed'
       AND revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
       ${maxRevision === undefined ? "" : "AND revision <= $7::bigint"}
       AND event_schema='agent-runtime-event/v1' AND dispatch_id=$6
       ORDER BY ha_events.revision DESC LIMIT 1`,
      maxRevision === undefined
        ? [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, event.payload.dispatchId]
        : [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, event.payload.dispatchId, maxRevision],
    );
    const outcome = result.rows[0]
      ? (JSON.parse(result.rows[0].event_json) as Extract<
          AgentRuntimeEventV1,
          { readonly type: "runtime_session_outcome_observed" }
        >)
      : null;
    const rawMetrics = outcome?.payload.runtimeMetrics ?? null,
      cacheWriteTokens = outcome?.payload.cacheWriteTokens ?? rawMetrics?.cacheWriteTokens,
      metrics =
        rawMetrics === null || cacheWriteTokens === undefined ? rawMetrics : { ...rawMetrics, cacheWriteTokens };
    return {
      event: publicRuntimeDispatch(event),
      metrics,
      endedAt: outcome?.payload.endedAt ?? null,
      outcome: outcome?.payload.outcome ?? null,
      reasonCode: outcome?.payload.reasonCode ?? null,
      attemptClassification: outcome?.payload.attempt?.classification ?? null,
      attemptReason: outcome?.payload.attempt?.reason ?? null,
    };
  };
  const dispatchFields = {
    dispatchId: "dispatch_id",
    resumedFromDispatchId: "resumed_from_dispatch_id",
    runtimeSessionId: "runtime_session_id",
    ["attemptGroupId"]: "attempt_group_id",
    "reviewTarget,decisionId": "review_decision_id",
  } as const;
  const byField = (field: keyof typeof dispatchFields, value: string, first: boolean) =>
    transaction(async (client) => {
      const rows = await readDispatchRows(
        client,
        `${dispatchFields[field]}=$6`,
        [value],
        "ha_events.revision",
        first ? 1 : undefined,
      );
      return Promise.all(rows.map((event) => projected(client, event)));
    });
  return {
    readRuntimeDispatch: (sessionId, definitionSnapshotRef) =>
      transaction(async (client) => {
        const rows = await readDispatchRows(
          client,
          `runtime_session_id=$6${definitionSnapshotRef === undefined ? "" : " AND definition_snapshot_ref=$7"}`,
          definitionSnapshotRef === undefined ? [sessionId] : [sessionId, definitionSnapshotRef],
          "ha_events.revision",
          1,
        );
        return rows[0] ? publicRuntimeDispatch(rows[0]) : null;
      }),
    readRuntimeDispatchById: async (id) => (await byField("dispatchId", id, true))[0] ?? null,
    readRuntimeDispatchByDispatchKey: (key) =>
      transaction(async (client) => {
        // The scalar column covers both historical and current non-reviewer spellings. Reviewer
        // keys are qualified by a read-time transform, so their normalized projection row remains
        // the only place that carries the qualified bytes; both branches are index seeks.
        const [event] = await readDispatchRows(
          client,
          `(dispatch_key=$6 OR revision = (SELECT workspace_revision FROM ha_projection_values
            WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4
              AND model='runtime-dispatch-key' AND entity_id=$6
              AND (cardinality($5::text[])=0 OR readers && $5::text[]) ORDER BY workspace_revision LIMIT 1))`,
          [key],
          "ha_events.revision",
          1,
        );
        return event ? projected(client, event) : null;
      }),
    readRuntimeDispatchByResumeSource: async (id) => (await byField("resumedFromDispatchId", id, true))[0] ?? null,
    readRuntimeDispatchesBySession: (id) => byField("runtimeSessionId", id, false),
    readRuntimeDispatchEventsBySession: (id) =>
      transaction(async (client) =>
        (await readDispatchRows(client, "runtime_session_id=$6", [id])).map(publicRuntimeDispatch),
      ),
    readRuntimeDispatchesByTaskIds: (taskIds) =>
      transaction(async (client) => {
        if (
          !Array.isArray(taskIds) ||
          taskIds.length === 0 ||
          taskIds.length > 500 ||
          taskIds.some((taskId) => typeof taskId !== "string" || taskId.length === 0) ||
          new Set(taskIds).size !== taskIds.length
        )
          throw new Error("runtime dispatch task read requires 1..500 unique task ids");
        return (await readDispatchRows(client, "payload_task_id = ANY($6::text[])", [taskIds])).map(
          publicRuntimeDispatch,
        );
      }),
    readLatestRuntimeDispatchesByTaskIds: (taskIds, withSession = false) =>
      transaction(async (client) => {
        if (
          !Array.isArray(taskIds) ||
          taskIds.length === 0 ||
          taskIds.length > 500 ||
          taskIds.some((taskId) => typeof taskId !== "string" || taskId.length === 0) ||
          new Set(taskIds).size !== taskIds.length
        )
          throw new Error("runtime dispatch task latest read requires 1..500 unique task ids");
        await assertPgEventReadIndexReady(client, scope, repoId);
        // One LATERAL index seek per requested id: the task's total dispatch history is never
        // materialized just to pick its newest row.
        const capabilities = getClientDialectCapabilities(client),
          fields = withSession
            ? ", ha_events.runtime_session_id, ha_events.fleet_source_json, ha_events.source_node_id"
            : "",
          context = withSession
            ? `, ${dispatchNodeSql("latest")} AS node_id, (
            SELECT s.value FROM ha_projection_values s
             WHERE s.tenant_id=$1 AND s.project_id=$2 AND s.policy_epoch=$4
               AND (cardinality($5::text[])=0 OR s.readers && $5::text[])
               AND s.model='runtime-session' AND s.owner_id='' AND s.entity_id=latest.runtime_session_id COLLATE "default"
          ) AS session_json`
            : "",
          result = await client.query<{ event_json: string; session_json: string | null; node_id: string | null }>(
            capabilities.supportsLateralJoin && capabilities.supportsWithOrdinality
              ? `SELECT latest.event_json${context}
                   FROM unnest($6::text[]) WITH ORDINALITY AS requested(task_id, position)
                   CROSS JOIN LATERAL (
                     SELECT ha_events.event_json${fields}
                       FROM ha_events
                      WHERE ha_events.tenant_id=$1 AND ha_events.project_id=$2 AND ha_events.repo_id=$3
                        AND ha_events.policy_epoch=$4
                        AND (cardinality($5::text[])=0 OR ha_events.readers && $5::text[])
                        AND ha_events.revision <= (SELECT watermark FROM ha_projection_meta
                          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
                        AND ha_events.event_schema='agent-runtime-event/v1'
                        AND ha_events.event_type='runtime_dispatch_requested'
                        AND ha_events.payload_task_id=requested.task_id
                      ORDER BY COALESCE(ha_events.dispatch_started_at, ha_events.occurred_at) DESC, ha_events.dispatch_id DESC
                      LIMIT 1
                   ) AS latest
                  ORDER BY requested.position`
              : `SELECT latest.event_json${context}
                   FROM (SELECT ($6::text[])[i] AS task_id, i AS position FROM generate_subscripts($6::text[], 1) AS i) AS requested
                   JOIN (
                     SELECT DISTINCT ON (ha_events.payload_task_id) ha_events.payload_task_id, ha_events.event_json${fields}
                       FROM ha_events
                      WHERE ha_events.tenant_id=$1 AND ha_events.project_id=$2 AND ha_events.repo_id=$3
                        AND ha_events.policy_epoch=$4
                        AND (cardinality($5::text[])=0 OR ha_events.readers && $5::text[])
                        AND ha_events.revision <= (SELECT watermark FROM ha_projection_meta
                          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
                        AND ha_events.event_schema='agent-runtime-event/v1'
                        AND ha_events.event_type='runtime_dispatch_requested'
                        AND ha_events.payload_task_id = ANY($6::text[])
                      ORDER BY ha_events.payload_task_id, COALESCE(ha_events.dispatch_started_at, ha_events.occurred_at) DESC, ha_events.dispatch_id DESC
                   ) AS latest ON latest.payload_task_id = requested.task_id
                  ORDER BY requested.position`,
            [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, taskIds],
          );
        return result.rows.map(({ event_json, session_json, node_id }) => {
          const event = publicRuntimeDispatch(eventIndexEvent(JSON.parse(event_json) as Dispatch));
          return withSession
            ? {
                ...event,
                latestContext: {
                  nodeId: node_id,
                  session: session_json ? (JSON.parse(session_json) as RuntimeSession) : null,
                },
              }
            : event;
        });
      }),
    readLatestRuntimeDispatchBySession: (runtimeSessionId) =>
      transaction(async (client) => {
        if (typeof runtimeSessionId !== "string" || runtimeSessionId.length === 0)
          throw new Error("runtime dispatch session latest read requires a non-empty session id");
        const rows = await readDispatchRows(
          client,
          "runtime_session_id=$6",
          [runtimeSessionId],
          "COALESCE(ha_events.dispatch_started_at, ha_events.occurred_at) DESC, ha_events.dispatch_id DESC",
          1,
        );
        return rows[0] ? publicRuntimeDispatch(rows[0]) : null;
      }),
    readRuntimeDispatchByDispatchIdPrefix: (prefix, limit) =>
      transaction(async (client) => {
        if (typeof prefix !== "string" || prefix.length === 0)
          throw new Error("runtime dispatch id prefix requires a non-empty prefix");
        if (!validateStorageReadWindow(limit, storageReadPolicy.defaultValue.pageSizes.standard))
          throw new Error("runtime dispatch id prefix limit must be from 1 to 500");
        const upper = prefixUpperBound(prefix);
        const rows = await readDispatchRows(
          client,
          `dispatch_id >= $6${upper === null ? "" : " AND dispatch_id < $7"}`,
          [prefix, ...(upper === null ? [] : [upper])],
          "dispatch_id",
          limit,
        );
        return Promise.all(rows.map((event) => projected(client, event)));
      }),
    countRuntimeDispatchesByAgent: (agentId) =>
      transaction(async (client) => {
        await assertPgEventReadIndexReady(client, scope, repoId);
        const result = await client.query<{ count: string }>(
          `SELECT count(*) AS count FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
           AND (cardinality($5::text[])=0 OR readers && $5::text[])
           AND revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
           AND event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'
           AND agent_id=$6`,
          [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, agentId],
        );
        return Number(result.rows[0]?.count ?? 0);
      }),
    readRuntimeDispatchesByAttemptGroup: (id) => byField("attemptGroupId", id, false),
    readRuntimeDispatchesByDecision: (id) => byField("reviewTarget,decisionId", id, false),
    readRuntimeDispatchesByDecisions: async (ids) =>
      ids.length === 0
        ? []
        : transaction(async (client) =>
            (await readDispatchRows(client, "review_decision_id = ANY($6::text[])", [ids]))
              .filter(({ payload }) => payload.reviewTarget?.kind === "decision")
              .map(publicRuntimeDispatch),
          ),
    readRuntimeDispatchesByTaskExecution: (taskId, executionId) =>
      transaction(async (client) => {
        const rows = await readDispatchRows(client, "payload_task_id=$6 AND payload_execution_id=$7", [
          taskId,
          executionId,
        ]);
        return Promise.all(rows.map((event) => projected(client, event)));
      }),
    readRuntimeDispatchesByMember: ({ agentId, squadId, personId, nodeId, limit }) =>
      transaction(async (client) => {
        if ((agentId === undefined) === (squadId === undefined))
          throw new Error("runtime dispatch member page requires exactly one of agentId or squadId");
        if (!validateStorageReadWindow(limit, storageReadPolicy.defaultValue.pageSizes.standard))
          throw new Error("runtime dispatch member page requires a limit from 1 to 500");
        const field = agentId === undefined ? "squad_id" : "agent_id",
          values = [
            agentId ?? squadId!,
            ...(personId === undefined ? [] : [personId]),
            ...(nodeId === undefined ? [] : [nodeId]),
          ],
          scopeFor = (alias: string) =>
            [
              personId === undefined ? "" : `AND ${alias}.actor_person_id=$7`,
              nodeId === undefined ? "" : `AND ${dispatchNodeSql(alias)}=$${personId === undefined ? 7 : 8}`,
            ].join(" "),
          raw = await readDispatchRows(
            client,
            `${field}=$6 ${scopeFor("ha_events")}`,
            values,
            "dispatch_activity_at DESC,dispatch_id DESC",
            limit + 1,
          ),
          candidate = (after: boolean) => `SELECT d.event_json,p.value AS session,d.runtime_session_id
            FROM ha_events d JOIN ha_projection_values p ON p.tenant_id=d.tenant_id AND p.project_id=d.project_id
              AND p.policy_epoch=d.policy_epoch AND p.model='runtime-session' AND p.owner_id='' AND p.entity_id=d.runtime_session_id COLLATE "default"
            WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.repo_id=$3 AND d.policy_epoch=$4
              AND d.revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
              AND (cardinality($5::text[])=0 OR (d.readers && $5::text[] AND p.readers && $5::text[]))
              AND d.event_schema='agent-runtime-event/v1' AND d.event_type='runtime_dispatch_requested' AND d.runtime_session_present AND d.${field}=$6
              ${scopeFor("d")}
              ${after ? "AND d.runtime_session_id > previous.runtime_session_id" : ""}
            ORDER BY d.runtime_session_id,d.dispatch_activity_at DESC,d.dispatch_id DESC LIMIT 1`,
          // One index seek per distinct session; the lateral query returning no row ends the recursion.
          // https://wiki.postgresql.org/wiki/Loose_indexscan
          sessions = await client.query<{ event_json: string; session: string }>(
            getClientDialectCapabilities(client).supportsLateralJoin
              ? `WITH RECURSIVE latest AS ((${candidate(false)}) UNION ALL
                  SELECT next.* FROM latest previous CROSS JOIN LATERAL (${candidate(true)}) next)
                  SELECT event_json,session FROM latest ORDER BY runtime_session_id`
              : `SELECT DISTINCT ON (d.runtime_session_id) d.event_json, p.value AS session
                 FROM ha_events d JOIN ha_projection_values p ON p.tenant_id=d.tenant_id AND p.project_id=d.project_id
                   AND p.policy_epoch=d.policy_epoch AND p.model='runtime-session' AND p.owner_id='' AND p.entity_id=d.runtime_session_id COLLATE "default"
                 WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.repo_id=$3 AND d.policy_epoch=$4
                   AND d.revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1')
                   AND (cardinality($5::text[])=0 OR (d.readers && $5::text[] AND p.readers && $5::text[]))
                   AND d.event_schema='agent-runtime-event/v1' AND d.event_type='runtime_dispatch_requested' AND d.runtime_session_present AND d.${field}=$6
                   ${scopeFor("d")}
                 ORDER BY d.runtime_session_id, d.dispatch_activity_at DESC, d.dispatch_id DESC`,
            [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, ...values],
          );
        return {
          rows: raw.slice(0, limit).map(publicRuntimeDispatch),
          truncated: raw.length > limit,
          sessions: sessions.rows.map(({ event_json, session: serializedSession }) => {
            const event = JSON.parse(event_json) as Dispatch,
              session = JSON.parse(serializedSession) as RuntimeSession;
            return {
              runtimeSessionId: session.runtimeSessionId,
              taskIds: [...new Set(session.taskBindings.map(({ taskId }) => taskId))].sort(),
              latestDecisionId:
                event.payload.reviewTarget?.kind === "decision" ? event.payload.reviewTarget.decisionId! : null,
            };
          }),
        };
      }),
    readRuntimeDispatchAgentTaskEdges: () =>
      transaction(async (client) => {
        await assertPgEventReadIndexReady(client, scope, repoId);
        const result = await client.query<{
          dispatch_id: string;
          payload_task_id: string;
          agent_id: string;
          dispatch_activity_at: string;
        }>(
          `SELECT DISTINCT ON (agent_id,payload_task_id) dispatch_id,payload_task_id,agent_id,dispatch_activity_at
           FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
             AND (cardinality($5::text[])=0 OR readers && $5::text[])
             AND revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2
               AND policy_epoch=$4 AND projection_name='task/v1')
             AND event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'
             AND agent_id IS NOT NULL AND payload_task_id IS NOT NULL
           ORDER BY agent_id,payload_task_id,dispatch_activity_at ASC,dispatch_id ASC`,
          [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers],
        );
        return result.rows.map((row) => ({
          dispatchId: row.dispatch_id,
          taskId: row.payload_task_id,
          agentId: row.agent_id,
          startedAt: row.dispatch_activity_at,
        }));
      }),
    readRuntimeDispatchPage: ({
      taskIds,
      agentId,
      squadId,
      personId,
      startedAtGte,
      startedAtLte,
      order = "asc",
      maxRevision,
      cursor,
      limit,
    }) =>
      transaction(async (client) => {
        if (!validateStorageReadWindow(limit, storageReadPolicy.defaultValue.pageSizes.standard))
          throw new Error("runtime dispatch page requires a limit from 1 to 500");
        if (order !== "asc" && order !== "desc") throw new Error("runtime dispatch page order must be asc or desc");
        if (agentId !== undefined && squadId !== undefined)
          throw new Error("runtime dispatch page cannot filter by both agentId and squadId");
        if (agentId !== undefined && agentId.length === 0)
          throw new Error("runtime dispatch page agentId must be non-empty");
        if (squadId !== undefined && squadId.length === 0)
          throw new Error("runtime dispatch page squadId must be non-empty");
        if (personId !== undefined && personId.length === 0)
          throw new Error("runtime dispatch page personId must be non-empty");
        if (maxRevision !== undefined && (!Number.isSafeInteger(maxRevision) || maxRevision < 0))
          throw new Error("runtime dispatch page maxRevision must be a non-negative safe integer");
        await pgDispatchPageTimeGate(client, scope, repoId);
        const minMs = runtimeDispatchPageTimeKey(startedAtGte);
        if (startedAtLte !== undefined && startedAtLte === "") throw new Error("Invalid dispatch page timestamp");
        const maxMs = startedAtLte === undefined ? null : runtimeDispatchPageTimeKey(startedAtLte);
        const clauses: string[] = [],
          values: unknown[] = [],
          bind = (value: unknown) => {
            values.push(value);
            return `$${5 + values.length}`;
          };
        if (agentId !== undefined) clauses.push(`agent_id=${bind(agentId)}`);
        if (squadId !== undefined) clauses.push(`squad_id=${bind(squadId)}`);
        if (personId !== undefined) clauses.push(`actor_person_id=${bind(personId)}`);
        if (maxRevision !== undefined) clauses.push(`revision<=${bind(maxRevision)}::bigint`);
        let orderSql: string;
        if (order === "asc") {
          const after = runtimeDispatchPageTimeKey(cursor?.startedAt ?? "");
          clauses.push(`${pgDispatchPageTimeKey}>=${bind(Math.max(minMs, after))}::bigint`);
          if (maxMs !== null) clauses.push(`${pgDispatchPageTimeKey}<=${bind(maxMs)}::bigint`);
          const afterParam = bind(after),
            idParam = bind(cursor?.dispatchId ?? "");
          clauses.push(`(${pgDispatchPageTimeKey},dispatch_id)>(${afterParam}::bigint,${idParam}::text COLLATE "C")`);
          orderSql = `${pgDispatchPageTimeKey} ASC,dispatch_id ASC`;
        } else {
          clauses.push(`${pgDispatchPageTimeKey}>=${bind(minMs)}::bigint`);
          if (cursor !== undefined) {
            if (cursor.startedAt === "") throw new Error("Invalid dispatch page timestamp");
            const cursorMs = runtimeDispatchPageTimeKey(cursor.startedAt),
              effectiveMax = maxMs === null ? cursorMs : Math.min(maxMs, cursorMs);
            clauses.push(`${pgDispatchPageTimeKey}<=${bind(effectiveMax)}::bigint`);
            const cursorMsParam = bind(cursorMs),
              cursorIdParam = bind(cursor.dispatchId);
            clauses.push(
              `(${pgDispatchPageTimeKey}<${cursorMsParam}::bigint OR (${pgDispatchPageTimeKey}=${cursorMsParam}::bigint AND dispatch_id>${cursorIdParam}::text COLLATE "C"))`,
            );
          } else if (maxMs !== null) {
            clauses.push(`${pgDispatchPageTimeKey}<=${bind(maxMs)}::bigint`);
          }
          orderSql = `${pgDispatchPageTimeKey} DESC,dispatch_id ASC`;
        }
        const window = clauses.join(" AND "),
          compareKeys =
            order === "asc"
              ? compareRuntimeDispatchPageKeys
              : (left: ReturnType<typeof runtimeDispatchPageKey>, right: ReturnType<typeof runtimeDispatchPageKey>) =>
                  runtimeDispatchPageTimeKey(right.startedAt) - runtimeDispatchPageTimeKey(left.startedAt) ||
                  Buffer.compare(Buffer.from(left.dispatchId), Buffer.from(right.dispatchId)),
          rows =
            taskIds === undefined
              ? await readDispatchRows(client, window, values, orderSql, limit + 1)
              : (
                  await Promise.all(
                    taskIds.map((taskId) =>
                      readDispatchRows(
                        client,
                        `${window} AND payload_task_id=$${6 + values.length}`,
                        [...values, taskId],
                        orderSql,
                        limit + 1,
                      ),
                    ),
                  )
                )
                  .flat()
                  .map((event) => ({ event, key: runtimeDispatchPageKey(event) }))
                  .sort((left, right) => compareKeys(left.key, right.key))
                  .slice(0, limit + 1)
                  .map(({ event }) => event);
        const selected = rows.slice(0, limit),
          last = selected.at(-1),
          done = rows.length <= limit;
        return {
          rows: await Promise.all(selected.map((event) => projected(client, event, maxRevision))),
          done,
          nextCursor: !done && last ? runtimeDispatchPageKey(last) : null,
        };
      }),
  };
}
