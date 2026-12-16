import type { PoolClient } from "pg";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  dialectAddColumnIfNotExistsSql,
  dialectCreateTriggerStatements,
  getClientDialectCapabilities,
  type PgDialectCapabilities,
} from "../postgres/dialect.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT, postgresScopeRlsStatements } from "../postgres/scope-schema.ts";
import type { EntityProjectionRow, VersionedRelationProjectionRow } from "@harness-anything/kernel";
import { getActivePgProjectionValueBuffer } from "./pg-projection-value-buffer.ts";
import { isRelationFreshness, relationProjectionRowFromColumns } from "../projection/relation-freshness-columns.ts";
import type { RelationEntity } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import type {
  EntityVersion,
  EntityVersionWitness,
  RelationFreshness,
} from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import { parseEntityRef } from "@harness-anything/kernel/internal/domain/entity-ref.ts";
import type { TaskRelationProjectionRow } from "@harness-anything/kernel/internal/ports/projection-contracts.ts";
import type { PostgresScopeClaims } from "../postgres/transaction.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { checkedPageLimit } from "./pg-query-page.ts";

const WITNESS_BATCH_CHUNK = 2_000;

const WITNESS_TABLES: Readonly<Record<string, { readonly table: string; readonly idColumn: string }>> = {
  relation: { table: "ha_relations", idColumn: "relation_id" },
  task: { table: "ha_task_snapshots", idColumn: "task_id" },
  decision: { table: "ha_decisions", idColumn: "decision_id" },
  fact: { table: "ha_facts", idColumn: "fact_id" },
  agent: { table: "ha_agents", idColumn: "agent_id" },
  squad: { table: "ha_squads", idColumn: "squad_id" },
};

export async function readEntityVersionWitnesses(
  client: import("pg").PoolClient,
  claims: PostgresScopeClaims,
  readers: readonly string[],
  refs: readonly string[],
): Promise<ReadonlyMap<string, EntityVersionWitness>> {
  const result = new Map<string, EntityVersionWitness>();
  if (refs.length === 0) return result;
  const uniqueRefs = [...new Set(refs)],
    parsedByRef = new Map<string, { readonly kind: string; readonly id: string }>(),
    entityModelIds = new Map<string, Map<string, string>>();
  for (const ref of uniqueRefs) {
    const parsed = parseEntityRef(ref);
    if (parsed === null || parsed.externalHarness) {
      result.set(ref, { entityRef: ref, freshness: "unknown", currentVersion: null });
      continue;
    }
    parsedByRef.set(ref, { kind: parsed.kind, id: parsed.id });
    if (ref === `${parsed.kind}/${parsed.id}`) {
      const model = `entity:${parsed.kind}`;
      let ids = entityModelIds.get(model);
      if (!ids) {
        ids = new Map();
        entityModelIds.set(model, ids);
      }
      ids.set(parsed.id, ref);
    }
  }

  const buffer = getActivePgProjectionValueBuffer(client, claims);
  for (const [model, idToRef] of entityModelIds) {
    const ids = [...idToRef.keys()];
    if (buffer) {
      const projected = await buffer.readEntityProjections<EntityProjectionRow>(client, claims, readers, model, ids);
      for (const [id, row] of projected) {
        const ref = idToRef.get(id)!;
        result.set(ref, { entityRef: ref, freshness: row.freshness, currentVersion: row.currentVersion });
      }
      continue;
    }
    for (let offset = 0; offset < ids.length; offset += WITNESS_BATCH_CHUNK) {
      const chunk = ids.slice(offset, offset + WITNESS_BATCH_CHUNK),
        rows = await client.query<{ entity_id: string; value: string }>(
          `SELECT DISTINCT ON (entity_id) entity_id, value FROM ha_projection_values
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4
             AND entity_id = ANY($5::text[])
             AND (cardinality($6::text[])=0 OR readers && $6::text[])
           ORDER BY entity_id, owner_id DESC`,
          [claims.tenantId, claims.projectId, claims.policyEpoch, model, chunk, [...readers]],
        );
      for (const row of rows.rows) {
        const ref = idToRef.get(row.entity_id);
        if (!ref) continue;
        const projected = JSON.parse(row.value) as EntityProjectionRow;
        result.set(ref, {
          entityRef: ref,
          freshness: projected.freshness,
          currentVersion: projected.currentVersion,
        });
      }
    }
  }

  const executionRefs: string[] = [],
    tableRefsByKind = new Map<string, Map<string, string[]>>();
  for (const [ref, { kind, id }] of parsedByRef) {
    if (result.has(ref)) continue;
    if (kind === "execution") {
      executionRefs.push(ref);
      continue;
    }
    if (!WITNESS_TABLES[kind]) {
      result.set(ref, { entityRef: ref, freshness: "unknown", currentVersion: null });
      continue;
    }
    let byId = tableRefsByKind.get(kind);
    if (!byId) {
      byId = new Map();
      tableRefsByKind.set(kind, byId);
    }
    let list = byId.get(id);
    if (!list) {
      list = [];
      byId.set(id, list);
    }
    list.push(ref);
  }

  for (let offset = 0; offset < executionRefs.length; offset += WITNESS_BATCH_CHUNK) {
    const chunk = executionRefs.slice(offset, offset + WITNESS_BATCH_CHUNK),
      executions = await client.query<{ source_ref: string; source_version: string }>(
        `SELECT source_ref, MAX((value->>'sourceObservedVersion')::bigint)::text AS source_version FROM ha_relations
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND source_ref = ANY($4::text[])
           AND relation_type='executes' AND value ? 'sourceObservedVersion'
           AND (cardinality($5::text[])=0 OR readers && $5::text[])
         GROUP BY source_ref`,
        [claims.tenantId, claims.projectId, claims.policyEpoch, chunk, [...readers]],
      ),
      byRef = new Map(executions.rows.map((row) => [row.source_ref, Number(row.source_version)]));
    for (const ref of chunk) {
      const version = byRef.get(ref);
      result.set(
        ref,
        version === undefined
          ? { entityRef: ref, freshness: "unknown", currentVersion: null }
          : { entityRef: ref, freshness: "current", currentVersion: version },
      );
    }
  }

  for (const [kind, byId] of tableRefsByKind) {
    const { table, idColumn } = WITNESS_TABLES[kind]!,
      ids = [...byId.keys()],
      stateColumn = kind === "decision" ? ", value->>'state' AS state" : "";
    for (let offset = 0; offset < ids.length; offset += WITNESS_BATCH_CHUNK) {
      const chunk = ids.slice(offset, offset + WITNESS_BATCH_CHUNK),
        rows = await client.query<{ entity_id: string; workspace_revision: string; state?: string | null }>(
          `SELECT ${idColumn} AS entity_id, workspace_revision::text${stateColumn} FROM ${table}
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND ${idColumn} = ANY($4::text[])
             AND (cardinality($5::text[])=0 OR readers && $5::text[])`,
          [claims.tenantId, claims.projectId, claims.policyEpoch, chunk, [...readers]],
        ),
        found = new Map(rows.rows.map((row) => [row.entity_id, row]));
      for (const id of chunk) {
        const row = found.get(id);
        for (const ref of byId.get(id)!) {
          if (!row) result.set(ref, { entityRef: ref, freshness: "unknown", currentVersion: null });
          else
            result.set(ref, {
              entityRef: ref,
              freshness: "current",
              currentVersion: Number(row.workspace_revision),
              ...(kind === "decision" && row.state ? { state: row.state } : {}),
            });
        }
      }
    }
  }
  return result;
}

export interface PgRelationQuery {
  readonly source?: string;
  readonly excludeFactOwned?: boolean;
  readonly targetRoot?: string;
  /** Restrict sources to one entity-kind prefix, e.g. `decision/` for task snapshot lineage. */
  readonly sourceRoot?: string;
  readonly taskOwned?: boolean;
  readonly target?: string;
  readonly targets?: readonly string[];
  readonly sources?: readonly string[];
  readonly sourceRelationTypes?: readonly string[];
  readonly relationId?: string;
  readonly relationIds?: readonly string[];
  readonly entity?: string;
  readonly state?: string;
  readonly direction?: string;
  readonly ownerRef?: string;
  readonly sourceOwnerPersonId?: string;
  readonly updatedAfter?: string;
  readonly updatedBefore?: string;
  readonly afterRelationId?: string;
  readonly relationType?: string;
  readonly freshness?: RelationFreshness;
  readonly limit?: number;
}

export async function readVersionedRelationsInTransaction(
  client: import("pg").PoolClient,
  claims: PgProjectionScope,
  readers: readonly string[],
  query: PgRelationQuery,
): Promise<readonly VersionedRelationProjectionRow[]> {
  if (query.targets?.length === 0 || query.sources?.length === 0 || query.relationIds?.length === 0) return [];
  if (
    readers.length &&
    query.limit !== undefined &&
    query.source === undefined &&
    query.target === undefined &&
    query.sources === undefined &&
    query.targets === undefined &&
    query.sourceRoot === undefined &&
    query.targetRoot === undefined &&
    !query.taskOwned &&
    !query.excludeFactOwned &&
    query.relationId === undefined &&
    query.relationIds === undefined &&
    query.ownerRef === undefined &&
    query.sourceOwnerPersonId === undefined &&
    query.entity === undefined &&
    query.direction === undefined &&
    query.freshness === undefined &&
    query.updatedAfter === undefined &&
    query.updatedBefore === undefined
  ) {
    const ids = await readReaderRelationPage(client, claims, readers, query);
    if (ids !== null)
      return readVersionedRelationsInTransaction(client, claims, readers, {
        ...query,
        limit: undefined,
        relationIds: ids,
      });
  }
  const values: unknown[] = [claims.tenantId, claims.projectId, claims.policyEpoch, readers],
    where = [
      "tenant_id = $1",
      "project_id = $2",
      "policy_epoch = $3",
      "(cardinality($4::text[]) = 0 OR readers && $4::text[])",
    ];
  // OFFSET 0 keeps each explicit input key as the parameterized index driver. A
  // flattened ANY/join can otherwise scan the entire relation history at fixed k.
  const batch = query.targets ?? query.sources ?? query.relationIds;
  const batchColumn =
    query.targets !== undefined ? "target_ref" : query.sources !== undefined ? "source_ref" : "relation_id";
  if (batch !== undefined) values.push([...new Set(batch)]);
  const batchParameter = values.length;
  if (query.excludeFactOwned) where.push(`(source_ref COLLATE "C" < 'fact/' OR source_ref COLLATE "C" >= 'fact0')`);
  if (query.sourceRoot !== undefined) {
    values.push(query.sourceRoot);
    where.push(`starts_with(source_ref, $${values.length})`);
    if (query.sourceRoot.endsWith("/")) {
      values.push(`${query.sourceRoot.slice(0, -1)}0`);
      where.push(`source_ref COLLATE "C" >= $${values.length - 1} AND source_ref COLLATE "C" < $${values.length}`);
    }
  }
  if (query.targetRoot !== undefined) {
    values.push(query.targetRoot, `${query.targetRoot}/`, `${query.targetRoot}0`);
    where.push(
      `(target_ref=$${values.length - 2} OR (target_ref COLLATE "C" >= $${values.length - 1} AND target_ref COLLATE "C" < $${values.length}))`,
    );
  }
  if (query.taskOwned === true) where.push(`source_ref COLLATE "C" >= 'task/' AND source_ref COLLATE "C" < 'task0'`);
  if (query.source !== undefined) {
    values.push(query.source);
    where.push(`source_ref = $${values.length}`);
  }
  // The driver supplies one column predicate; shared arrays still represent independent filters.
  if (query.targets !== undefined && batchColumn !== "target_ref") {
    values.push(query.targets);
    where.push(`target_ref = ANY($${values.length}::text[])`);
  }
  if (query.target !== undefined) {
    values.push(query.target);
    where.push(`target_ref = $${values.length}`);
  }
  if (query.relationType !== undefined) {
    values.push(query.relationType);
    where.push(`relation_type = $${values.length}`);
  }
  if (query.sourceRelationTypes !== undefined) {
    values.push(query.sourceRelationTypes);
    where.push(`relation_type = ANY($${values.length}::text[])`);
  }
  if (query.relationIds !== undefined && batchColumn !== "relation_id") {
    values.push(query.relationIds);
    where.push(`relation_id=ANY($${values.length}::text[])`);
  }
  if (query.sources !== undefined && batchColumn !== "source_ref") {
    values.push(query.sources);
    where.push(`source_ref = ANY($${values.length}::text[])`);
  }
  if (query.entity !== undefined) {
    // Own edges plus sub-refs (`decision/<id>/<claim>`), matching the SQLite range predicate.
    values.push(query.entity, `${query.entity}/`, `${query.entity}0`);
    const entity = values.length - 2,
      lower = values.length - 1,
      upper = values.length;
    where.push(
      `(source_ref=$${entity} OR target_ref=$${entity} OR (source_ref COLLATE "C" >= $${lower} AND source_ref COLLATE "C" < $${upper}) OR (target_ref COLLATE "C" >= $${lower} AND target_ref COLLATE "C" < $${upper}))`,
    );
  }
  if (query.ownerRef !== undefined) {
    // A decision anchor's owner is its root, never the anchor itself.
    if (query.ownerRef.startsWith("decision/") && !/^decision\/[^/]+$/u.test(query.ownerRef)) return [];
    values.push(query.ownerRef);
    if (/^decision\/[^/]+$/u.test(query.ownerRef)) {
      values.push(`${query.ownerRef}/`, `${query.ownerRef}0`);
      where.push(
        `(source_ref=$${values.length - 2} OR (source_ref COLLATE "C" >= $${values.length - 1} AND source_ref COLLATE "C" < $${values.length}))`,
      );
    } else {
      where.push(`source_ref=$${values.length}`);
    }
  }
  // One visible owner probe per candidate edge, before LIMIT: other people's edges never fill the page.
  if (query.sourceOwnerPersonId !== undefined) {
    values.push(query.sourceOwnerPersonId);
    const owner = values.length,
      visible = (alias: string) =>
        `${alias}.tenant_id=$1 AND ${alias}.project_id=$2 AND ${alias}.policy_epoch=$3
          AND (cardinality($4::text[])=0 OR ${alias}.readers && $4::text[])`;
    where.push(`(EXISTS (SELECT 1 FROM ha_task_snapshots owner_task WHERE ${visible("owner_task")}
        AND source_ref COLLATE "C" >= 'task/' AND source_ref COLLATE "C" < 'task0'
        AND owner_task.task_id=substr(source_ref, 6)
        AND owner_task.snapshot #>> '{task,createdBy,principal,personId}'=$${owner})
      OR EXISTS (SELECT 1 FROM ha_decisions owner_decision WHERE ${visible("owner_decision")}
        AND source_ref COLLATE "C" >= 'decision/' AND source_ref COLLATE "C" < 'decision0'
        AND owner_decision.decision_id=substr(source_ref, 10)
        AND owner_decision.value #>> '{proposer,principal,personId}'=$${owner}))`);
  }
  for (const [value, expression, comparison] of [
    [query.relationId, "relation_id", "="],
    [query.state, "relation_state", "="],
    [query.direction, "value->>'direction'", "="],
    [query.updatedAfter, "updated_at", ">="],
    [query.updatedBefore, "updated_at", "<="],
    [query.afterRelationId, "relation_id", ">"],
  ] as const)
    if (value !== undefined) {
      values.push(value);
      where.push(`${expression} ${comparison} $${values.length}`);
    }
  // dec_E34C4284B48AFAF152D7BF1980: freshness is stored at the write cut, so a visible relation
  // returns that one global value and a freshness filter is an indexed column predicate.
  if (query.freshness !== undefined) {
    values.push(query.freshness);
    where.push(`freshness = $${values.length}`);
  }
  if (query.limit !== undefined) values.push(checkedPageLimit(query.limit, 4096));
  const predicate = where.join(" AND "),
    capabilities = getClientDialectCapabilities(client),
    from =
      batch === undefined
        ? `ha_relations WHERE ${predicate}`
        : capabilities.supportsLateralJoin
          ? `unnest($${batchParameter}::text[]) AS endpoint(ref) CROSS JOIN LATERAL (
        SELECT * FROM ha_relations WHERE ${predicate} AND ${batchColumn}=endpoint.ref OFFSET 0) AS relation`
          : `ha_relations WHERE ${predicate} AND ${batchColumn}=ANY($${batchParameter}::text[])`;
  const result = await client.query<SelectedRelationRow & { freshness: string | null }>(
    `SELECT ${selectedRelationColumns}, freshness, current_target_version
           FROM ${from} ORDER BY relation_id${query.limit === undefined ? "" : ` LIMIT $${values.length}`}`,
    values,
  );
  return result.rows.map((row) => {
    // A row without stored freshness was written before the settle that precedes serving; fail closed.
    if (!isRelationFreshness(row.freshness)) throw new Error(`relation ${row.relation_id} has no stored freshness`);
    return relationProjectionRowFromColumns(relationEntity(row), String(row.value.sourcePath), {
      freshness: row.freshness,
      currentTargetVersion: row.current_target_version,
    });
  });
}

// Distinct CASE pathkeys prevent one-row estimates from choosing a narrower
// index that filters type/state. NOT NULL makes every expression the original
// ID with its default collation. CASE/NullTest are explicitly leakproof nodes in
// PostgreSQL's contain_leaked_vars; textcat and COALESCE keep cursors as Filters
// under RLS. Share these expressions between index order and cursor predicates.
const relationReaderPages = [
  { columns: "", name: "all", order: "(CASE WHEN relation_id IS NULL THEN 'all' ELSE relation_id END)" },
  { columns: "relation_type,", name: "0", order: "(CASE WHEN relation_id IS NULL THEN 'type' ELSE relation_id END)" },
  { columns: "relation_state,", name: "1", order: "(CASE WHEN relation_id IS NULL THEN 'state' ELSE relation_id END)" },
  {
    columns: "relation_type,relation_state,",
    name: "2",
    order: "(CASE WHEN relation_id IS NULL THEN 'type-state' ELSE relation_id END)",
  },
] as const;
/** Per verified authorization key take at most k candidates, then deduplicate
 * and take the global k. Overlapping keys cannot skip a row or distort nextCursor.
 * The payload query still applies ha_relations' authoritative visibility predicate
 * in this repeatable-read cut; the expansion never becomes a second ACL policy.
 */
async function readReaderRelationPage(
  client: import("pg").PoolClient,
  scope: PgProjectionScope,
  readers: readonly string[],
  query: PgRelationQuery,
): Promise<readonly string[] | null> {
  const values: unknown[] = [scope.tenantId, scope.projectId, scope.policyEpoch, [...new Set(readers)]],
    pending = await client.query(
      `SELECT 1 FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      AND reader_index_version=0 LIMIT 1`,
      values.slice(0, 3),
    );
  // During the dated expansion, keep the previous reader available until the
  // scoped pending index is empty. A read never repairs or partially trusts keys.
  if (pending.rows.length) return null;
  const page = relationReaderPages[(query.relationType === undefined ? 0 : 1) + (query.state === undefined ? 0 : 2)]!,
    where = ["tenant_id=$1", "project_id=$2", "policy_epoch=$3", "reader_key=allowed.key"];
  for (const [value, column, op] of [
    [query.relationType, "relation_type", "="],
    [query.state, "relation_state", "="],
    [query.afterRelationId, page.order, ">"],
  ] as const)
    if (value !== undefined) {
      values.push(value);
      where.push(`${column}${op}$${values.length}`);
    }
  values.push(checkedPageLimit(query.limit!, 4096));
  const capabilities = getClientDialectCapabilities(client),
    result = capabilities.supportsLateralJoin
      ? await client.query<{ relation_id: string }>(
          `SELECT DISTINCT relation_id FROM unnest($4::text[]) AS allowed(key) CROSS JOIN LATERAL (
            SELECT relation_id FROM ha_relation_reader_keys WHERE ${where.join(" AND ")}
            ORDER BY ${page.order} LIMIT $${values.length} OFFSET 0) AS candidate
            ORDER BY relation_id LIMIT $${values.length}`,
          values,
        )
      : await client.query<{ relation_id: string }>(
          `SELECT DISTINCT relation_id FROM ha_relation_reader_keys
            WHERE ${where.map((clause) => (clause === "reader_key=allowed.key" ? "reader_key=ANY($4::text[])" : clause)).join(" AND ")}
            ORDER BY relation_id LIMIT $${values.length}`,
          values,
        );
  return result.rows.map(({ relation_id }) => relation_id);
}

interface SelectedRelationRow {
  relation_id: string;
  source_ref: string;
  target_ref: string;
  relation_type: string;
  relation_state: string;
  workspace_revision: string;
  value: Record<string, unknown>;
  current_target_version: EntityVersion | null;
}

const selectedRelationColumns =
  "relation_id, source_ref, target_ref, relation_type, relation_state, workspace_revision::text, value";

function relationEntity(row: SelectedRelationRow): RelationEntity {
  const {
    sourcePath: _sourcePath,
    recordIndex: _recordIndex,
    sourceObservedVersion: _sourceObservedVersion,
    ...value
  } = row.value;
  return value as unknown as RelationEntity;
}

export async function readRelationsInTransaction(
  client: import("pg").PoolClient,
  scope: PgProjectionScope,
  readers: readonly string[],
  query: PgRelationQuery,
): Promise<readonly TaskRelationProjectionRow[]> {
  return (await readVersionedRelationsInTransaction(client, scope, readers, query)).map(
    ({ schema: _schema, entity: _entity, ...row }) => row,
  );
}

/** Additive v5 expansion. The existing relation remains the only payload and ACL
 * authority. Triggers maintain the ordered multi-value index for current and
 * previous writers. Contract the backfill/version column after 2026-11-28 once
 * the previous-writer window and all scoped backfills have completed.
 */
export function relationReaderIndexDdl(
  capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
): readonly string[] {
  return [
    /* @gate-identity state-store/task.projection.ha_relation_reader_keys */ `CREATE TABLE IF NOT EXISTS ha_relation_reader_keys (
      tenant_id text NOT NULL, project_id text NOT NULL, policy_epoch bigint NOT NULL,
      readers text[] NOT NULL DEFAULT '{}', reader_key text NOT NULL, relation_id text NOT NULL,
      relation_type text NOT NULL, relation_state text NOT NULL,
      PRIMARY KEY(tenant_id,project_id,policy_epoch,relation_id,reader_key)
    )`,
    // The previous runtime can fire the trigger as soon as it is installed. Give
    // its writes scoped access first, without a schema-owner/SECURITY DEFINER path.
    ...postgresScopeRlsStatements("ha_relation_reader_keys", { ifNotExists: true, capabilities }),
    ...[POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime, POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.migration].map(
      (role) => `DO $grant$ BEGIN IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN
        GRANT SELECT,INSERT,UPDATE,DELETE ON ha_relation_reader_keys TO "${role}";
      END IF; END $grant$`,
    ),
    // Each full equality prefix owns its order/cursor expression, including no filters.
    ...relationReaderPages.map(
      ({ columns, name, order }) =>
        `CREATE INDEX IF NOT EXISTS ha_relation_reader_keys_page_${name} ON ha_relation_reader_keys
        (tenant_id,project_id,policy_epoch,reader_key,${columns}${order})`,
    ),
    dialectAddColumnIfNotExistsSql(capabilities, "ha_relations", "reader_index_version", "smallint NOT NULL DEFAULT 0"),
    `CREATE INDEX IF NOT EXISTS ha_relations_reader_index_pending ON ha_relations
      (tenant_id,project_id,policy_epoch,relation_id) WHERE reader_index_version=0`,
    `CREATE OR REPLACE FUNCTION ha_relation_reader_index_sync() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $function$
      BEGIN
        IF TG_OP<>'INSERT' THEN
          DELETE FROM ha_relation_reader_keys WHERE tenant_id=OLD.tenant_id AND project_id=OLD.project_id
            AND policy_epoch=OLD.policy_epoch AND reader_key=ANY(OLD.readers) AND relation_id=OLD.relation_id;
        END IF;
        IF TG_OP<>'DELETE' THEN
          INSERT INTO ha_relation_reader_keys(tenant_id,project_id,policy_epoch,readers,reader_key,relation_id,relation_type,relation_state)
          SELECT NEW.tenant_id,NEW.project_id,NEW.policy_epoch,ARRAY[key],key,NEW.relation_id,NEW.relation_type,NEW.relation_state
          FROM (SELECT DISTINCT unnest(NEW.readers) AS key) keys;
          RETURN NEW;
        END IF;
        RETURN OLD;
      END $function$`,
    ...dialectCreateTriggerStatements(capabilities, {
      triggerName: "ha_relation_reader_index_sync",
      tableName: "ha_relations",
      timingAndEvent:
        "AFTER INSERT OR UPDATE OF readers,relation_type,relation_state,relation_id,tenant_id,project_id,policy_epoch OR DELETE",
      functionCall: "ha_relation_reader_index_sync()",
    }),
    // Certify readiness only after the maintaining trigger exists. A previous
    // writer between DDL statements may leave a conservative pending row, never
    // a ready row without keys. Both triggers then share the relation transaction.
    `CREATE OR REPLACE FUNCTION ha_relation_reader_index_mark() RETURNS trigger
      LANGUAGE plpgsql AS $function$ BEGIN NEW.reader_index_version:=1; RETURN NEW; END $function$`,
    ...dialectCreateTriggerStatements(capabilities, {
      triggerName: "ha_relation_reader_index_mark",
      tableName: "ha_relations",
      timingAndEvent:
        "BEFORE INSERT OR UPDATE OF readers,relation_type,relation_state,relation_id,tenant_id,project_id,policy_epoch",
      functionCall: "ha_relation_reader_index_mark()",
    }),
  ];
}

/** A management call, never a lazy reader repair. Each transaction fills at most
 * 64 rows through the same previous-writer trigger. processed=0 ends the drain;
 * the pending partial index is the monotonic remainder across committed pages.
 */
export async function backfillPgRelationReaderIndexPage(client: PoolClient, scope: PgProjectionScope): Promise<number> {
  const result = await client.query<{ processed: number }>(
    `WITH batch AS (SELECT relation_id FROM ha_relations
      WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND reader_index_version=0
      ORDER BY relation_id LIMIT 64 FOR UPDATE), filled AS (
      UPDATE ha_relations r SET readers=r.readers FROM batch b
      WHERE r.tenant_id=$1 AND r.project_id=$2 AND r.policy_epoch=$3 AND r.relation_id=b.relation_id RETURNING 1)
      SELECT count(*)::integer AS processed FROM filled`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  return result.rows[0]!.processed;
}
