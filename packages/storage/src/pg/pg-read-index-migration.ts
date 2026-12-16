import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  dialectAddColumnIfNotExistsSql,
  dialectCreateTriggerStatements,
  type PgDialectCapabilities,
} from "../postgres/dialect.ts";
import { POSTGRES_SCOPE_COLUMNS_SQL } from "../postgres/scope-schema.ts";
import type { PoolClient } from "pg";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

// Match each reader's partial index exactly. Only provider lookups need v4 during backfill.
const pendingRuntime = (version: 3 | 4) => `model='runtime-session' AND read_index_version<${version}`;
const pendingProjection = (runtimeVersion: 3 | 4) =>
  `(${pendingRuntime(runtimeVersion)})
    OR (model IN ('pin','lease-interval','relation-write') AND read_index_version=0)`;

/** Additive v5 expansion. Current and previous writers share these materialization triggers.
 * Keep them after the previous-binary window (2026-11-18): current writes still require them.
 * Backfill runs as bounded management transactions; canonical text is never converted to JSONB.
 */
export function readIndexDdl(
  capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
): readonly string[] {
  const addCol = (col: string, def: string) =>
      dialectAddColumnIfNotExistsSql(capabilities, "ha_projection_values", col, def),
    readIndexJsonBody = capabilities.supportsWithOrdinality
      ? String.raw`SELECT COALESCE(string_agg(CASE WHEN part[1] ~ $unsafe$^\\u(?:0000|[dD][89a-fA-F][0-9A-Fa-f]{2})$$unsafe$
          THEN $replacement$\ufffd$replacement$ ELSE part[1] END,'' ORDER BY position),'')::jsonb
        FROM regexp_matches(serialized,$tokens$(\\u[dD][89aAbB][0-9A-Fa-f]{2}\\u[dD][c-fC-F][0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|\\.|[^\\]+)$tokens$,'g')
          WITH ORDINALITY AS tokens(part,position)`
      : String.raw`SELECT COALESCE(string_agg(CASE WHEN part[1] ~ $unsafe$^\\u(?:0000|[dD][89a-fA-F][0-9A-Fa-f]{2})$$unsafe$
          THEN $replacement$\ufffd$replacement$ ELSE part[1] END,'' ORDER BY position),'')::jsonb
        FROM (SELECT part, row_number() OVER () AS position
          FROM regexp_matches(serialized,$tokens$(\\u[dD][89aAbB][0-9A-Fa-f]{2}\\u[dD][c-fC-F][0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|\\.|[^\\]+)$tokens$,'g') AS part) tokens`;
  return [
    /* @gate-identity state-store/task.projection.ha_runtime_session_tasks */ `CREATE TABLE IF NOT EXISTS ha_runtime_session_tasks (
      ${POSTGRES_SCOPE_COLUMNS_SQL},readers text[] NOT NULL DEFAULT '{}',task_id text NOT NULL,session_id text NOT NULL,
      PRIMARY KEY(tenant_id,project_id,policy_epoch,task_id,session_id))`,
    `CREATE INDEX IF NOT EXISTS ha_runtime_session_tasks_session ON ha_runtime_session_tasks
      (tenant_id,project_id,policy_epoch,session_id,task_id)`,
    addCol("runtime_liveness", "text"),
    addCol("runtime_outcome", "text"),
    addCol("runtime_provider_session_id", "text"),
    addCol("read_index_version", "smallint NOT NULL DEFAULT 0"),
    addCol("order_at", "text"),
    addCol("order_revision", "bigint"),
    addCol("execution_id", "text"),
    addCol("interval_open", "boolean"),
    addCol("fact_edge", "boolean"),
    // Even json getters decode unrelated strings. Tokenize escapes in the disposable copy:
    // preserve valid surrogate pairs and escaped backslashes; repair only NUL/lone surrogates.
    // Canonical text is untouched. Indexed identities already cross PostgreSQL text columns.
    `CREATE OR REPLACE FUNCTION ha_read_index_json(serialized text) RETURNS jsonb
      LANGUAGE sql IMMUTABLE STRICT AS $function$
        ${readIndexJsonBody}
      $function$`,
    `CREATE OR REPLACE FUNCTION ha_projection_read_index_fields() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $function$
      DECLARE v jsonb;
      BEGIN
        v := ha_read_index_json(NEW.value);
        IF NEW.model='runtime-session' THEN
          NEW.runtime_liveness := v->>'liveness';
          NEW.runtime_outcome := v->>'outcome';
          NEW.runtime_provider_session_id := NULLIF(v->>'providerSessionId', '');
          NEW.order_at := left(v->>'lastObservedAt',19)||'.'||rpad(left(split_part(split_part(v->>'lastObservedAt','.',2),'Z',1),3),3,'0');
        ELSIF NEW.model='pin' THEN NEW.order_at := v->>'pinnedAt';
        ELSIF NEW.model='lease-interval' THEN
          NEW.order_revision := (v->>'acquiredRevision')::bigint;
          NEW.execution_id := v->>'executionId';
          NEW.interval_open := (v->>'releasedRevision') IS NULL;
        ELSIF NEW.model='relation-write' THEN
          NEW.fact_edge := starts_with(v->>'ownerRef','fact/') OR starts_with(v->>'targetRef','fact/');
        END IF;
        NEW.read_index_version := CASE WHEN NEW.model='runtime-session' THEN 4 ELSE 1 END;
        RETURN NEW;
      END $function$`,
    ...dialectCreateTriggerStatements(capabilities, {
      triggerName: "ha_projection_read_index_fields",
      tableName: "ha_projection_values",
      timingAndEvent: "BEFORE INSERT OR UPDATE OF value,readers",
      whenSql: "NEW.model IN ('pin','lease-interval','relation-write','runtime-session')",
      functionCall: "ha_projection_read_index_fields()",
    }),
    `CREATE OR REPLACE FUNCTION ha_runtime_session_task_fields() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $function$
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          DELETE FROM ha_runtime_session_tasks WHERE tenant_id=OLD.tenant_id AND project_id=OLD.project_id
            AND policy_epoch=OLD.policy_epoch AND session_id=OLD.entity_id;
        END IF;
        IF TG_OP <> 'DELETE' THEN
          INSERT INTO ha_runtime_session_tasks(tenant_id,project_id,policy_epoch,readers,task_id,session_id)
          SELECT NEW.tenant_id,NEW.project_id,NEW.policy_epoch,NEW.readers,binding->>'taskId',NEW.entity_id
          FROM jsonb_array_elements(ha_read_index_json(NEW.value)->'taskBindings') binding
          GROUP BY binding->>'taskId';
        END IF;
        RETURN NULL;
      END $function$`,
    ...dialectCreateTriggerStatements(capabilities, {
      triggerName: "ha_runtime_session_task_fields",
      tableName: "ha_projection_values",
      timingAndEvent: "AFTER INSERT OR UPDATE OF value,readers",
      whenSql: "NEW.model='runtime-session'",
      functionCall: "ha_runtime_session_task_fields()",
    }),
    ...dialectCreateTriggerStatements(capabilities, {
      triggerName: "ha_runtime_session_task_delete",
      tableName: "ha_projection_values",
      timingAndEvent: "AFTER DELETE",
      whenSql: "OLD.model='runtime-session'",
      functionCall: "ha_runtime_session_task_fields()",
    }),
    ...([3, 4] as const).map(
      (version) => `CREATE INDEX IF NOT EXISTS ha_projection_read_index_pending_v${version} ON ha_projection_values
        (tenant_id,project_id,policy_epoch,model,owner_id,entity_id) WHERE ${pendingProjection(version)}`,
    ),
    "DROP INDEX IF EXISTS ha_projection_read_index_pending",
    "DROP INDEX IF EXISTS ha_projection_read_index_pending_v2",
    `CREATE INDEX IF NOT EXISTS ha_projection_runtime_unsettled_order ON ha_projection_values
      (tenant_id,project_id,policy_epoch,entity_id,owner_id) WHERE model='runtime-session' AND runtime_outcome IS NULL`,
    // Keep the expression index for the previous reader until the next contract migration.
    `CREATE INDEX IF NOT EXISTS ha_projection_runtime_provider_session ON ha_projection_values
      (tenant_id,project_id,policy_epoch,(ha_read_index_json(value)->>'providerSessionId'),entity_id)
      WHERE model='runtime-session' AND owner_id=''`,
    // Scalar keys allow index conditions below RLS without marking JSON parsing leakproof.
    `CREATE INDEX IF NOT EXISTS ha_projection_runtime_provider_session_v2 ON ha_projection_values
      (tenant_id,project_id,policy_epoch,runtime_provider_session_id,entity_id)
      WHERE model='runtime-session' AND owner_id='' AND runtime_provider_session_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ha_projection_runtime_observed_at ON ha_projection_values
      (tenant_id,project_id,policy_epoch,order_at,entity_id)
      WHERE model='runtime-session' AND owner_id=''`,
    "DROP INDEX IF EXISTS ha_projection_runtime_observed",
    `CREATE INDEX IF NOT EXISTS ha_projection_runtime_live ON ha_projection_values
      (tenant_id,project_id,policy_epoch,entity_id) WHERE model='runtime-session' AND owner_id='' AND runtime_liveness='live'`,
    `CREATE INDEX IF NOT EXISTS ha_projection_pin_order ON ha_projection_values
      (tenant_id,project_id,policy_epoch,order_at DESC,entity_id) WHERE model='pin'`,
    `CREATE INDEX IF NOT EXISTS ha_projection_interval_order ON ha_projection_values
      (tenant_id,project_id,policy_epoch,owner_id,order_revision) WHERE model='lease-interval'`,
    `CREATE INDEX IF NOT EXISTS ha_projection_interval_execution ON ha_projection_values
      (tenant_id,project_id,policy_epoch,owner_id,execution_id,order_revision DESC) WHERE model='lease-interval'`,
    `CREATE INDEX IF NOT EXISTS ha_projection_interval_open ON ha_projection_values
      (tenant_id,project_id,policy_epoch,owner_id,execution_id,order_revision)
      WHERE model='lease-interval' AND interval_open`,
    `CREATE INDEX IF NOT EXISTS ha_projection_fact_edges ON ha_projection_values
      (tenant_id,project_id,policy_epoch,entity_id,owner_id) WHERE model='relation-write' AND fact_edge`,
    `CREATE OR REPLACE FUNCTION ha_backfill_projection_read_indexes(tenant text,project text,epoch bigint)
      RETURNS integer LANGUAGE plpgsql SET search_path FROM CURRENT AS $function$
      DECLARE processed integer;
      BEGIN
        WITH batch AS (
          SELECT tenant_id,project_id,policy_epoch,model,owner_id,entity_id FROM ha_projection_values
          WHERE tenant_id=tenant AND project_id=project AND policy_epoch=epoch
            AND (${pendingProjection(4)})
          ORDER BY model,owner_id,entity_id LIMIT 64 FOR UPDATE
        ), filled AS (
          UPDATE ha_projection_values p SET value=p.value FROM batch b
          WHERE (p.tenant_id,p.project_id,p.policy_epoch,p.model,p.owner_id,p.entity_id)
            = (b.tenant_id,b.project_id,b.policy_epoch,b.model,b.owner_id,b.entity_id) RETURNING 1
        ) SELECT count(*)::integer INTO processed FROM filled;
        IF processed=0 THEN
          WITH batch AS (
            SELECT task_id FROM ha_task_snapshots WHERE tenant_id=tenant AND project_id=project
              AND policy_epoch=epoch AND (parent_index_version=0 OR task_index_version<2)
              ORDER BY task_id LIMIT 64 FOR UPDATE
          ), filled AS (
            UPDATE ha_task_snapshots p SET snapshot=p.snapshot FROM batch b
            WHERE p.tenant_id=tenant AND p.project_id=project AND p.policy_epoch=epoch
              AND p.task_id=b.task_id RETURNING 1
          ) SELECT count(*)::integer INTO processed FROM filled;
        END IF;
        RETURN processed;
      END $function$`,
  ];
}

/** Only legacy rows can lack these fields: current and previous writers both run the trigger. */
export async function assertPgReadIndexReady(
  client: PoolClient,
  scope: PgProjectionScope,
  model: string,
): Promise<void> {
  const pending = await client.query(
    `SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      AND model=$4 AND ((model='runtime-session' AND read_index_version<3)
        OR (model IN ('pin','lease-interval','relation-write') AND read_index_version=0)) LIMIT 1`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, model],
  );
  if (pending.rows.length)
    throw Object.assign(new Error(`Projection read-index backfill is pending for ${model}`), {
      code: "projection_pending",
    });
}

// Other models keep version zero. A plain LIMIT can predict an early match and scan
// the entire table for an empty pending set. Seek in the backfill index's order.
export async function pgRuntimeSessionIndexGate(
  client: PoolClient,
  scope: PgProjectionScope,
  version: 3 | 4,
): Promise<void> {
  const pending = await client.query(
    `SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      AND ${pendingRuntime(version)} ORDER BY owner_id,entity_id LIMIT 1`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  if (pending.rows.length) {
    const error = new Error("Projection read-index backfill is pending for runtime-session");
    Object.defineProperty(error, "code", { value: "projection_pending" });
    throw error;
  }
}
