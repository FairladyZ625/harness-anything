import type { PoolClient } from "pg";
import { checkedPageLimit } from "./pg-query-page.ts";
import { assertPgReadIndexReady } from "./pg-read-index-migration.ts";
import { pgEventReadIndexGate } from "./pg-event-read-index-migration.ts";
import type { RuntimeSession, RuntimeSessionReadQuery } from "@harness-anything/kernel";
import { runtimeSessionInActivityWindow } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { canonicalJson } from "../projection/iso-timestamp-sql.ts";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  dialectUpsertValuesSql,
  getClientDialectCapabilities,
  type PgDialectCapabilities,
} from "../postgres/dialect.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { getActivePgProjectionValueBuffer, isBufferedProjectionValueModel } from "./pg-projection-value-buffer.ts";

/**
 * Named read models share the projection lifecycle, transaction, scope and revision fence.
 * Serialized JSON is text: JSONB cannot represent the NUL characters legal in document bodies.
 * Decode in this adapter, without passing the stored text through PostgreSQL JSON processing.
 */
export async function putPgProjectionValue(
  client: PoolClient,
  scope: PgProjectionScope,
  model: string,
  id: string,
  owner: string,
  revision: number,
  value: unknown,
): Promise<void> {
  const buffer = getActivePgProjectionValueBuffer(client, scope);
  if (buffer && isBufferedProjectionValueModel(model)) {
    buffer.put(scope, model, id, owner, revision, value);
    return;
  }
  let documentMetadata: string | null = null;
  if (model === "document" || model === "document-history") {
    const { body: _body, ...metadata } =
      value as import("@harness-anything/kernel/internal/domain/doc-sync.contract.ts").DocumentState;
    documentMetadata = canonicalJson(metadata);
  }
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_projection_values",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "model", valueSql: "$5::text" },
        { name: "entity_id", valueSql: "$6::text" },
        { name: "owner_id", valueSql: "$7::text" },
        { name: "workspace_revision", valueSql: "$8::bigint" },
        { name: "value", valueSql: "$9::text" },
        { name: "document_metadata", valueSql: "$10::text" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "model", "owner_id", "entity_id"],
      updates: [
        { column: "readers", valueSql: "excluded.readers" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "value", valueSql: "excluded.value" },
        { column: "document_metadata", valueSql: "excluded.document_metadata" },
      ],
      whereSql: "ha_projection_values.workspace_revision <= excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      model,
      id,
      owner,
      revision,
      canonicalJson(value),
      documentMetadata,
    ],
  );
}
export async function deletePgProjectionValue(
  client: PoolClient,
  scope: PgProjectionScope,
  model: string,
  id: string,
  owner = "",
): Promise<void> {
  const buffer = getActivePgProjectionValueBuffer(client, scope);
  if (buffer && isBufferedProjectionValueModel(model)) {
    buffer.erase(model, id, owner);
    return;
  }
  await client.query(
    "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5 AND owner_id=$6",
    [scope.tenantId, scope.projectId, scope.policyEpoch, model, id, owner],
  );
}
export async function listPgProjectionValues<Value>(
  client: PoolClient,
  scope: PgProjectionScope,
  model: string,
  owner?: string,
  limit?: number,
): Promise<readonly Value[]> {
  const values: unknown[] = [scope.tenantId, scope.projectId, scope.policyEpoch, model, [...(scope.readers ?? [])]];
  const ownerClause = owner === undefined ? "" : ` AND owner_id=$${values.push(owner)}`;
  const limitClause = limit === undefined ? "" : ` LIMIT $${values.push(checkedPageLimit(limit))}`;
  const result = await client.query<{ value: string }>(
    `SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4
     AND (cardinality($5::text[])=0 OR readers && $5::text[])${ownerClause} ORDER BY entity_id,owner_id${limitClause}`,
    values,
  );
  return result.rows.map(({ value }) => JSON.parse(value) as Value);
}
export async function getPgProjectionValue<Value>(
  client: PoolClient,
  scope: PgProjectionScope,
  model: string,
  id: string,
  owner: string | null = "",
): Promise<Value | null> {
  const buffer = getActivePgProjectionValueBuffer(client, scope);
  if (buffer && isBufferedProjectionValueModel(model)) {
    if (owner === null) return buffer.getLatestOwner<Value>(client, scope, model, id);
    const exact = buffer.getExact<Value>(model, id, owner, scope.readers);
    if (exact.resolved) return exact.value;
  }
  const result = await client.query<{ value: string }>(
    `SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5 AND ($6::text IS NULL OR owner_id=$6)
     AND (cardinality($7::text[])=0 OR readers && $7::text[]) ORDER BY owner_id DESC LIMIT 1`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, model, id, owner, [...(scope.readers ?? [])]],
  );
  return result.rows[0] ? (JSON.parse(result.rows[0].value) as Value) : null;
}

/**
 * Outcome is a materialized scalar: a JSONB cast cannot cross runtime RLS safely or represent
 * every accepted opaque provider id. Keep the model literal so its partial index is provable.
 */
export function pgRuntimeSessionReadStatement(
  scope: PgProjectionScope,
  repoId: string,
  query: RuntimeSessionReadQuery = {},
  capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
): { readonly text: string; readonly values: readonly unknown[] } {
  const values: unknown[] = [scope.tenantId, scope.projectId, scope.policyEpoch, [...(scope.readers ?? [])]];
  if (query.inFlightOnly && query.providerSessionId === undefined)
    // Current-set projection maintained by the same write transaction: sized by what is running
    // now, never by the settled sessions' index entries.
    return {
      text: `SELECT v.value FROM ha_runtime_unsettled v
        WHERE v.tenant_id=$1 AND v.project_id=$2 AND v.policy_epoch=$3
          AND (cardinality($4::text[])=0 OR v.readers && $4::text[])
        ORDER BY v.entity_id`,
      values,
    };
  const where = [
      "v.tenant_id=$1",
      "v.project_id=$2",
      "v.policy_epoch=$3",
      "v.model='runtime-session'",
      "v.owner_id=''",
      "(cardinality($4::text[])=0 OR v.readers && $4::text[])",
    ],
    bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
  const sessionParameter = query.runtimeSessionId === undefined ? undefined : bind(query.runtimeSessionId);
  if (sessionParameter) where.push(`v.entity_id=${sessionParameter}`);
  if (query.unsettledOnly || query.inFlightOnly) where.push("v.runtime_outcome IS NULL");
  if (query.nonExitedOnly)
    // Resolve current attempts once. Joining on the serialized group id first walks both
    // address and session history under RLS, even when only one group is active.
    where.push(`v.entity_id=ANY(ARRAY(
      WITH active AS MATERIALIZED (
        SELECT entity_id, (SELECT attempt->>'runtimeSessionId'
          FROM jsonb_array_elements(ha_read_index_json(g.value)->'attempts') attempt
          WHERE attempt->>'dispatchId'=ha_read_index_json(g.value)->>'currentDispatchId' LIMIT 1) AS session_id
        FROM ha_projection_values g
        WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='dispatch-lifecycle-active'
          AND (cardinality($4::text[])=0 OR readers && $4::text[])
      )
      SELECT active.session_id FROM active JOIN ha_projection_values address
        ON address.tenant_id=$1 AND address.project_id=$2 AND address.policy_epoch=$3
        AND address.model='dispatch-lifecycle-session' AND address.owner_id='' AND address.entity_id=active.session_id
        AND address.value=${capabilities.supportsExtendedJsonb ? "to_jsonb(active.entity_id)::text" : "to_json(active.entity_id)::text"}
        AND (cardinality($4::text[])=0 OR address.readers && $4::text[])))`);
  if (query.providerSessionId !== undefined)
    where.push(`v.runtime_provider_session_id=${bind(query.providerSessionId)}`);
  const observed = "v.order_at";
  for (const [boundary, operator] of [
    [query.observedAfter, ">="],
    [query.observedBefore, "<="],
  ] as const)
    if (boundary !== undefined)
      where.push(`${observed}${operator}${bind(new Date(boundary).toISOString().slice(0, -1))}`);
  if (query.executionOwnerNodeId !== undefined) {
    const repoParameter = bind(repoId),
      nodeParameter = bind(query.executionOwnerNodeId);
    if (!capabilities.supportsLateralJoin) {
      return {
        text: `SELECT v.value FROM ha_projection_values v
          WHERE ${where.join(" AND ")}
            AND EXISTS (
              SELECT 1 FROM ha_events e
              WHERE e.tenant_id=$1 AND e.project_id=$2 AND e.policy_epoch=$3 AND e.repo_id=${repoParameter}
                AND e.event_schema='agent-runtime-event/v1' AND e.event_type='runtime_dispatch_requested'
                AND e.source_node_id=${nodeParameter} AND e.runtime_session_present${query.unsettledOnly ? " AND e.runtime_session_unsettled" : ""}
                AND (cardinality($4::text[])=0 OR e.readers && $4::text[])
                AND e.runtime_session_id COLLATE "default"=v.entity_id
            )
          ORDER BY v.entity_id`,
        values,
      };
    }
    const candidate = (after: boolean) => `SELECT e.runtime_session_id COLLATE "default" AS runtime_session_id
      FROM ha_events e WHERE e.tenant_id=$1 AND e.project_id=$2 AND e.policy_epoch=$3 AND e.repo_id=${repoParameter}
      AND e.event_schema='agent-runtime-event/v1' AND e.event_type='runtime_dispatch_requested'
      AND e.source_node_id=${nodeParameter} AND e.runtime_session_present${query.unsettledOnly ? " AND e.runtime_session_unsettled" : ""}
      AND (cardinality($4::text[])=0 OR e.readers && $4::text[])
      ${sessionParameter ? `AND e.runtime_session_id COLLATE "default"=${sessionParameter}` : ""}
      ${after ? 'AND e.runtime_session_id COLLATE "default">previous.runtime_session_id' : ""}
      ORDER BY e.runtime_session_id COLLATE "default" LIMIT 1`;
    return {
      text: `WITH RECURSIVE owned AS ((${candidate(false)}) UNION ALL
        SELECT next.* FROM owned previous CROSS JOIN LATERAL (${candidate(true)}) next)
        SELECT selected.value FROM owned CROSS JOIN LATERAL (
          SELECT v.value FROM ha_projection_values v WHERE ${where.join(" AND ")}
            AND v.entity_id=owned.runtime_session_id COLLATE "default" LIMIT 1
        ) selected ORDER BY owned.runtime_session_id`,
      values,
    };
  }
  if (query.activitySince !== undefined) {
    const since = bind(new Date(query.activitySince).toISOString().slice(0, -1)),
      selected = `SELECT v.entity_id,v.value FROM ha_projection_values v WHERE ${where.join(" AND ")}`;
    // Separate indexed arms keep old live sessions and recent closed sessions without walking
    // the settled history in id order. UNION removes sessions that satisfy both arms.
    return {
      text: `SELECT value FROM (${selected} AND v.runtime_liveness='live'
        UNION ${selected} AND ${observed}>=${since}) selected ORDER BY entity_id`,
      values,
    };
  }
  return {
    text: `SELECT v.value FROM ha_projection_values v WHERE ${where.join(" AND ")} ORDER BY v.entity_id, v.owner_id`,
    values,
  };
}

export async function listPgRuntimeSessions(
  client: PoolClient,
  scope: PgProjectionScope,
  repoId: string,
  query: RuntimeSessionReadQuery = {},
): Promise<readonly RuntimeSession[]> {
  if (query.providerSessionId !== undefined) await assertPgReadIndexReady(client, scope, "runtime-session", 4);
  else if (
    query.unsettledOnly ||
    query.nonExitedOnly ||
    query.activitySince !== undefined ||
    query.observedAfter !== undefined ||
    query.observedBefore !== undefined
  )
    await assertPgReadIndexReady(client, scope, "runtime-session");
  if (query.executionOwnerNodeId !== undefined) await pgEventReadIndexGate(client, scope, repoId);
  const statement = pgRuntimeSessionReadStatement(scope, repoId, query, getClientDialectCapabilities(client)),
    result = await client.query<{ value: string }>(statement.text, [...statement.values]);
  // inFlightOnly uses the bounded current-set table; all other ranges are indexed in SQL.
  return result.rows
    .map(({ value }) => JSON.parse(value) as RuntimeSession)
    .filter(
      (session) =>
        (query.activitySince === undefined || runtimeSessionInActivityWindow(session, query.activitySince)) &&
        (query.observedAfter === undefined || Date.parse(session.lastObservedAt) >= Date.parse(query.observedAfter)) &&
        (query.observedBefore === undefined || Date.parse(session.lastObservedAt) <= Date.parse(query.observedBefore)),
    );
}
