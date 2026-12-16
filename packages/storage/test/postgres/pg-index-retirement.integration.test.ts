// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { pgTaskAttributionColumns } from "../../src/pg/pg-event-queries.ts";
import {
  getPgProjectionValue,
  pgRuntimeSessionReadStatement,
  putPgProjectionValue,
} from "../../src/pg/pg-projection-values.ts";
import { assertPgReadIndexReady } from "../../src/pg/pg-read-index-migration.ts";
import { pgRuntimeDispatchQueries } from "../../src/pg/pg-runtime-dispatch-queries.ts";
import { applyPostgresEventLedgerSchemaOnline } from "../../src/pg/pg-schema-migration.ts";
import { ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../../src/postgres/scope-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { explainNodes, tracedPgReads } from "./pg-explain.fixture.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

// Frozen previous-owner DDL. This fixture must continue to exercise upgrade after fresh init stops building them.
const previous = [
  `CREATE INDEX IF NOT EXISTS ha_command_outcomes_members_gin_idx
    ON ha_command_outcomes USING gin (member_op_ids)`,
  `CREATE INDEX IF NOT EXISTS ha_projection_values_lookup ON ha_projection_values (tenant_id,project_id,policy_epoch,model,entity_id)`,
  `CREATE INDEX IF NOT EXISTS ha_projection_read_index_pending ON ha_projection_values
      (tenant_id,project_id,policy_epoch,model,owner_id,entity_id)
      WHERE read_index_version=0 AND model IN ('pin','lease-interval','relation-write','runtime-session')`,
  `CREATE INDEX IF NOT EXISTS ha_projection_read_index_pending_v2 ON ha_projection_values
      (tenant_id,project_id,policy_epoch,model,owner_id,entity_id)
      WHERE (model='runtime-session' AND read_index_version<2)
         OR (model IN ('pin','lease-interval','relation-write') AND read_index_version=0)`,
  `CREATE INDEX IF NOT EXISTS ha_projection_runtime_observed ON ha_projection_values
      (tenant_id,project_id,policy_epoch,(left((ha_read_index_json(value)->>'lastObservedAt'),19)||'.'||rpad(left(split_part(split_part((ha_read_index_json(value)->>'lastObservedAt'),'.',2),'Z',1),3),3,'0')),entity_id)
      WHERE model='runtime-session' AND owner_id=''`,
  `CREATE INDEX IF NOT EXISTS ha_events_fleet_task_node
      ON ha_events (tenant_id,project_id,policy_epoch,repo_id,fleet_task_id,revision DESC) WHERE fleet_node_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ha_events_dispatch_agent_session
      ON ha_events (tenant_id,project_id,policy_epoch,repo_id,agent_id,runtime_session_id,dispatch_activity_at DESC,dispatch_id DESC) WHERE event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'`,
  `CREATE INDEX IF NOT EXISTS ha_events_dispatch_squad_session
      ON ha_events (tenant_id,project_id,policy_epoch,repo_id,squad_id,runtime_session_id,dispatch_activity_at DESC,dispatch_id DESC) WHERE event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'`,
  `CREATE INDEX IF NOT EXISTS ha_events_dispatch_page
      ON ha_events (tenant_id,project_id,policy_epoch,repo_id,dispatch_started_at,dispatch_id) WHERE event_schema='agent-runtime-event/v1' AND event_type='runtime_dispatch_requested'`,
];
const retired = previous.map((sql) => sql.split(/\s+/u)[5]!).sort();
const scope = { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: [] };
const repoId = "repo";

async function seed(admin: PoolClient) {
  await admin.query(`INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
    VALUES ('tenant','project',1,'repo',4000,'head','digest','digest')`);
  await admin.query(`INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
    VALUES ('tenant','project',1,5,4000,4000)`);
  await admin.query(`INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,model,entity_id,workspace_revision,value)
    SELECT 'tenant','project',1,'runtime-session','s-'||n,n,json_build_object('runtimeSessionId','s-'||n,'taskBindings','[]'::json,
      'outcome','succeeded','lastObservedAt',CASE WHEN n=1 THEN '2026-11-04T00:00:00Z' ELSE '2020-01-01T00:00:00Z' END)::text
    FROM generate_series(1,4000) n`);
  await admin.query(`INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,revision,op_id,event_id,event_type,event_digest,occurred_at,event_json)
    SELECT 'tenant','project',1,'repo',n,'op-'||n,'e-'||n,'runtime_dispatch_requested','digest','2026-11-04',
      json_build_object('schema','agent-runtime-event/v1','type','runtime_dispatch_requested','workspaceRevision',n,
        'eventId','e-'||n,'opId','op-'||n,'occurredAt','2026-11-04',
        'source',json_build_object('kind','node','nodeId','node-'||n),
        'actor',json_build_object('principal',json_build_object('personId','person-'||n)),
        'payload',json_build_object('dispatchId','d-'||n,'taskId','task-'||n,'agentId','agent','squadId','squad',
          'runtimeSessionId',CASE WHEN n=1 THEN 's-1' ELSE 'absent' END,
          'startedAt',CASE WHEN n=1 THEN '2026-11-04' ELSE '2020-01-01' END))::text
    FROM generate_series(1,4000) n`);
  await admin.query("ANALYZE ha_events, ha_projection_values, ha_projection_meta");
}

async function measureRevisionUpserts(pool: Pool, phase: string): Promise<void> {
  // PostgreSQL pg_stat_xact_user_tables.n_tup_upd reads backend-local tabentry->counts.tuples_updated,
  // which is not cleared on ROLLBACK and only flushes to shared stats once PGSTAT_MIN_INTERVAL (1000ms)
  // elapses between transactions. Measure the intra-transaction delta so pooled-client reuse is exact.
  await withPostgresTransaction(
    pool,
    async (client) => {
      const readStats = async () =>
        (
          await client.query<{ pid: number; n_tup_upd: string; n_tup_hot_upd: string }>(
            `SELECT pg_backend_pid() AS pid, n_tup_upd, n_tup_hot_upd FROM pg_stat_xact_user_tables
             WHERE relid='ha_projection_values'::regclass`,
          )
        ).rows[0]!;
      const before = await readStats();
      for (let revision = 1; revision <= 33; revision++)
        await putPgProjectionValue(client, scope, "entity:agent", "probe", "", revision, { id: "probe" });
      const after = await readStats();
      const delta = Number(after.n_tup_upd) - Number(before.n_tup_upd);
      const hotDelta = Number(after.n_tup_hot_upd) - Number(before.n_tup_hot_upd);
      assert.equal(delta, 32);
      console.log("PG_REVISION_UPSERTS", phase, {
        pid: after.pid,
        before: Number(before.n_tup_upd),
        after: Number(after.n_tup_upd),
        n_tup_upd: delta,
        n_tup_hot_upd: hotDelta,
      });
    },
    scope,
    { rollbackOnly: () => true },
  );
}

async function readIndexed(pool: Pool, phase: string) {
  const plans: unknown[] = [];
  const traced = tracedPgReads(pool, plans, (sql) => /FROM ha_(events|projection_values)/u.test(sql));
  const values = await withPostgresTransaction(
    traced,
    async (client) => {
      await assertPgReadIndexReady(client, scope, "runtime-session");
      await assertPgReadIndexReady(client, scope, "pin");
      const value = await getPgProjectionValue(client, scope, "runtime-session", "s-1", null);
      const observed = pgRuntimeSessionReadStatement(scope, repoId, { observedAfter: "2026-11-01" });
      const recent = await client.query(observed.text, [...observed.values]);
      assert.equal(recent.rows.length, 1);
      assert.deepEqual(value, JSON.parse(recent.rows[0].value));
      const attribution = await client.query(
        `SELECT ${pgTaskAttributionColumns(5)}
      FROM (VALUES ('task-1'::text)) AS ha_task_snapshots(task_id)`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, scope.readers, repoId],
      );
      assert.equal(attribution.rows[0].latest_node_id, "node-1");
      return { value, attribution: attribution.rows };
    },
    scope,
  );
  const source = pgRuntimeDispatchQueries({ pool: traced, scope, repoId, ownsPool: false });
  const page = await source.readRuntimeDispatchPage({ startedAtGte: "2026-11-01", limit: 1 });
  assert.equal(page.rows[0]?.event.payload.dispatchId, "d-1");
  const agent = await source.readRuntimeDispatchesByMember({ agentId: "agent", limit: 1 });
  const squad = await source.readRuntimeDispatchesByMember({ squadId: "squad", limit: 1 });
  assert.deepEqual(
    agent.sessions.map((row) => row.runtimeSessionId),
    ["s-1"],
  );
  assert.deepEqual(squad.sessions, agent.sessions);
  const nodes = explainNodes(plans);
  const indexes = new Set(nodes.map((node) => node["Index Name"]).filter(Boolean));
  console.log("PG_RETIREMENT_PLANS", phase, [...indexes]);
  for (const node of nodes) {
    if (node["Relation Name"] === "ha_events" || node["Relation Name"] === "ha_projection_values")
      assert.notEqual(node["Node Type"], "Seq Scan", JSON.stringify(node));
  }
  for (const index of [
    "ha_projection_read_index_pending_v3",
    "ha_projection_values_ordered",
    "ha_projection_runtime_observed_at",
    "ha_events_fleet_task_origin",
    "ha_events_fleet_task_person",
    "ha_events_dispatch_epoch_ms",
    "ha_events_dispatch_agent_live_session",
    "ha_events_dispatch_squad_live_session",
  ])
    assert.ok(indexes.has(index), `${phase} missing ${index}`);
  // Measure revision-only conflicts separately from the paired reads. The retained revision
  // indexes still cost writes. Avoid making zero HOT updates a requirement.
  await measureRevisionUpserts(pool, phase);
  return { values, page, agent, squad };
}

test("fresh and upgraded schemas retire obsolete indexes and preserve indexed runtime reads", async () => {
  const fixture = await pgRuntimeFixture();
  const admin = await fixture.adminPool.connect();
  try {
    const inventory = async () =>
      (
        await admin.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename IN
        ('ha_command_outcomes','ha_projection_values','ha_events') ORDER BY indexname`,
        )
      ).rows.map((row) => row.indexname);
    const fresh = await inventory();
    await seed(admin);
    await admin.query(`SET ROLE "${POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner}"`);
    for (const statement of previous) await admin.query(statement);
    const old = await inventory();
    assert.deepEqual(old.filter((name) => retired.includes(name)).sort(), retired);
    const before = await readIndexed(fixture.pool, "previous");
    const drops: string[] = [];
    const owner = new Proxy(admin, {
      get(target, key) {
        if (key === "query")
          return (sql: string, ...args: unknown[]) => {
            if (sql.startsWith("DROP INDEX")) drops.push(sql);
            return Reflect.apply(target.query, target, [sql, ...args]);
          };
        return Reflect.get(target, key);
      },
    });
    for (let pass = 0; pass < 2; pass++) {
      const capabilities = await applyPostgresEventLedgerSchemaOnline(owner);
      await ensurePgProjectionSchema(owner, { capabilities });
      const upgraded = await inventory();
      console.log("PG_RETIREMENT_INDEXES", { fresh: fresh.length, old: old.length, upgraded: upgraded.length });
      assert.deepEqual(
        upgraded,
        old.filter((name) => !retired.includes(name)),
      );
      assert.deepEqual(fresh, upgraded);
    }
    for (const name of retired)
      assert.equal(drops.filter((sql) => sql === `DROP INDEX CONCURRENTLY IF EXISTS ${name}`).length, 2, name);
    assert.deepEqual(await readIndexed(fixture.pool, "upgraded"), before);
    // Repeated back-to-back rollbackOnly calls reuse the pooled connection within PGSTAT_MIN_INTERVAL.
    await measureRevisionUpserts(fixture.pool, "back-to-back-1");
    await measureRevisionUpserts(fixture.pool, "back-to-back-2");
  } finally {
    admin.release();
    await fixture.pool.end();
    await fixture.close();
  }
});
