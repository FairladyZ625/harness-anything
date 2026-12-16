// harness-test-tier: integration
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import { pgCoreReadQueries } from "../../src/pg/pg-core-reads.ts";
import {
  assertPgEventReadIndexReady,
  pgDefaultEventSummaryGate,
  pgDispatchPageTimeGate,
  pgEventReadIndexGate,
} from "../../src/pg/pg-event-read-index-migration.ts";
import { withPgProjectionReadSession } from "../../src/pg/pg-projection-read-session.ts";
import { pgReadSessionPool } from "../../src/pg/pg-read-savepoint.ts";
import { pgTaskIndexQueries } from "../../src/pg/pg-task-index-queries.ts";
import { getClientDialectCapabilities, setClientDialectCapabilities } from "../../src/postgres/dialect.ts";
import { afterPostgresCommit, withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { taskAttributionRows } from "../../src/projection/event-summary-read-index.ts";
import { explainNodes, pgReadinessCount, reportPgVersion, tracedPgReads } from "./pg-explain.fixture.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const scope = { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: ["a", "b"] };
const repoId = "repo";
const snapshot = { isolationLevel: "repeatable read", readOnly: true } as const;

async function fixture(t: TestContext) {
  const pg = await pgRuntimeFixture();
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  await reportPgVersion(pg.pool, "event-read-cost");
  await pg.adminPool.query(`INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers)
    VALUES ('tenant','project',1,'repo','{a,b}')`);
  return pg;
}

const taskId = (n: number) => "task-" + String(n).padStart(4, "0");
const events = Array.from({ length: 512 }, (_, i) => {
  const task = taskId(i);
  const row = (type: string, reader: string, node: string | null, person: string | null) => ({
    task,
    type,
    reader,
    node,
    person,
  });
  return [
    row(i === 1 ? "task_bootstrapped" : "task_created", "a", "origin-" + i, null),
    ...(i === 2
      ? []
      : [row("task_progress", "a", "edge-a", "alice"), row("task_progress", "b", i === 0 ? null : "edge-b", "bob")]),
    row("task_progress", "b", "unattributed", null),
  ];
})
  .flat()
  .map((event, i) => ({ ...event, revision: i + 1, at: new Date(1700000000000 + i).toISOString() }));

async function seedTasks(db: Pool) {
  await db.query(`INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,readers,task_id,workspace_revision,snapshot)
    SELECT 'tenant','project',1,'{a,b}',id,1,jsonb_build_object('lease',null,'task',jsonb_build_object(
      'taskId',id,'title',id,'status','active','taskClass','standard','pinned',id='task-0511',
      'createdBy',jsonb_build_object('principal',jsonb_build_object('personId','creator'))))
    FROM (SELECT 'task-'||lpad(n::text,4,'0') AS id FROM generate_series(0,511) n) tasks`);
  await db.query(
    `INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,readers,revision,op_id,event_id,
    event_type,event_digest,occurred_at,event_json)
    SELECT 'tenant','project',1,'repo',ARRAY[x->>'reader'],(x->>'revision')::int,'op-'||(x->>'revision'),
      'e-'||(x->>'revision'),x->>'type','digest',x->>'at',
      jsonb_build_object('schema',CASE x->>'type' WHEN 'task_bootstrapped' THEN 'task-bootstrap-event/v1'
        WHEN 'task_created' THEN 'task-event/v1' ELSE 'task-progress-event/v1' END,
        'type',x->>'type','taskId',x->>'task','workspaceRevision',x->'revision','occurredAt',x->>'at',
        'source',jsonb_build_object('kind','node','nodeId',x->>'node'),
        'actor',jsonb_build_object('principal',jsonb_build_object('personId',x->>'person')))::text
    FROM jsonb_array_elements($1::jsonb) x`,
    [JSON.stringify(events)],
  );
  await db.query("ANALYZE ha_events, ha_task_snapshots");
}

function sqliteAttribution(readers: string[], ids: string[]) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE event_summary(activity_task_id TEXT,event_type TEXT,workspace_revision INTEGER,
      occurred_at TEXT,source_node_id TEXT,actor_person_id TEXT)`);
    const insert = db.prepare("INSERT INTO event_summary VALUES(?,?,?,?,?,?)");
    for (const e of events)
      if (!readers.length || readers.includes(e.reader)) insert.run(e.task, e.type, e.revision, e.at, e.node, e.person);
    return taskAttributionRows(db, ids);
  } finally {
    db.close();
  }
}

async function page(t: TestContext, client: PoolClient, readers: string[], lateral: boolean, limit: number) {
  const original = getClientDialectCapabilities(client);
  setClientDialectCapabilities(client, { ...original, supportsLateralJoin: lateral });
  const options = { pool: pgReadSessionPool(() => client), scope: { ...scope, readers }, repoId };
  const core = pgCoreReadQueries(options);
  const index = pgTaskIndexQueries(options, core, () => new Date().toISOString());
  const query = t.mock.method(client, "query");
  try {
    const tasks = await core.list({ limit, pinnedFirst: true });
    const attributed = await index.readTaskIndex({ limit, withAttribution: true });
    assert.equal(tasks.rows.length, limit);
    assert.equal(tasks.rows[0]?.taskId, taskId(511));
    assert.equal(attributed.rows.length, limit);
    assert.equal(attributed.rows[0]?.taskId, taskId(0));
    assert.ok(tasks.page?.nextCursor && attributed.page?.nextCursor);
    const statements = query.mock.calls.filter(({ arguments: [sql] }) => String(sql).includes("origin_node_id"));
    assert.equal(statements.length, 2);
    const expected = sqliteAttribution(
      readers,
      [...tasks.rows, ...attributed.rows].map((row) => row.taskId),
    );
    const costs = [];
    for (const call of statements) {
      const [sql, params] = call.arguments as unknown as [string, unknown[]];
      const { rows } = await (call.result as unknown as Promise<QueryResult>);
      for (const { task_id, origin_node_id, origin_at, latest_node_id, latest_person_id, latest_at } of rows.slice(
        0,
        limit,
      )) {
        assert.deepEqual(
          { task_id, origin_node_id, origin_at, latest_node_id, latest_person_id, latest_at },
          { ...expected.get(task_id) },
        );
      }
      const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params);
      const plan = result.rows[0]["QUERY PLAN"][0];
      const scans = explainNodes(plan.Plan).filter((node) => node["Relation Name"] === "ha_events");
      const loops = scans.map((node) => node["Actual Loops"]);
      const cost = {
        reader: sql.includes("task_index_readiness") ? "list" : "index",
        lateral,
        limit,
        planningMs: plan["Planning Time"],
        executionMs: plan["Execution Time"],
        planningHits: plan.Planning["Shared Hit Blocks"],
        executionHits: plan.Plan["Shared Hit Blocks"],
        loops,
        joins: sql.match(/LEFT JOIN LATERAL/gu)?.length ?? 0,
        subplans: explainNodes(plan.Plan).filter((node) => node["Parent Relationship"] === "SubPlan").length,
      };
      t.diagnostic("PG_ATTRIBUTION " + JSON.stringify(cost));
      costs.push(cost);
    }
    return { tasks, attributed, costs };
  } finally {
    query.mock.restore();
    setClientDialectCapabilities(client, original);
  }
}

test("list and index bound both attribution seeks to the visible page and match SQLite under reader filters", async (t) => {
  const pg = await fixture(t);
  await seedTasks(pg.adminPool);
  await withPostgresTransaction(
    pg.pool,
    async (client) => {
      const previous = await page(t, client, [], false, 50);
      const current = await page(t, client, [], true, 50);
      assert.deepEqual(current.tasks, previous.tasks);
      assert.deepEqual(current.attributed, previous.attributed);
      for (const cost of previous.costs) assert.equal(cost.loops.length, 5);
      for (const cost of current.costs) {
        assert.equal(cost.joins, 2);
        assert.equal(cost.subplans, 0);
        assert.deepEqual(cost.loops, [50, 50]);
      }
      for (const readers of [["a"], ["b"], ["a", "b"]]) await page(t, client, readers, true, 3);
      const options = { pool: pgReadSessionPool(() => client), scope, repoId };
      const core = pgCoreReadQueries(options);
      const index = pgTaskIndexQueries(options, core, () => new Date().toISOString());
      const last = await index.readTaskIndex({
        limit: 1,
        cursor: current.attributed.page!.nextCursor!,
        withAttribution: true,
      });
      assert.equal(last.rows[0]?.taskId, taskId(50));
      const next = await core.list({ limit: 1, pinnedFirst: true, cursor: current.tasks.page!.nextCursor! });
      assert.equal(next.rows[0]?.taskId, taskId(49));
      for (const taskIds of [[], [taskId(511)]]) {
        const end = await index.readTaskIndex({ limit: 1, taskIds, withAttribution: true });
        assert.deepEqual(
          end.rows.map((row) => row.taskId),
          taskIds,
        );
        assert.equal(end.page?.nextCursor, null);
        assert.equal((await core.list({ limit: 1, taskIds })).page?.nextCursor, null);
      }
    },
    scope,
    snapshot,
  );
});

test("one snapshot shares passing version, summary and dispatch probes across physical and savepoint reads", async (t) => {
  const pg = await fixture(t);
  const probes: string[] = [];
  const pool = tracedPgReads(pg.pool, [], (sql) => {
    if (pgReadinessCount(sql)) probes.push(sql);
    return false;
  });
  for (const pinCut of [false, true]) {
    probes.length = 0;
    await withPgProjectionReadSession(
      pool,
      { scope, repoId, signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, pinCut },
      async (reader) => {
        await reader.readEventSummaries(0, 2, { fleetNodeIds: ["a"] });
        await Promise.all([reader.readEventList({ limit: 1 }), reader.readRuntimeDispatchById("absent")]);
        await reader.readTaskEventExists("absent");
        await reader.readEventSummaries(0, 2);
        await reader.readEventSummaries(0, 2, { taskIds: ["absent"] });
        for (let i = 0; i < 2; i++) await reader.readRuntimeDispatchPage({ startedAtGte: "2026-01-01", limit: 1 });
      },
    );
    t.diagnostic("PG_EVENT_PROBES " + JSON.stringify({ pinCut, count: probes.length }));
    assert.equal(probes.length, 3);
    assert.match(probes[0]!, /read_index_version<7/u);
    assert.match(probes[1]!, /default_summary_json IS NULL/u);
    assert.match(probes[2]!, /dispatch_activity_epoch_ms IS NULL/u);
  }
  probes.length = 0;
  await withPgProjectionReadSession(
    pool,
    { scope, repoId, signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 },
    async (reader) => {
      await reader.readEventSummaries(0, 2);
      await reader.readTaskEventExists("absent");
      await reader.readEventSummaries(0, 2);
    },
  );
  assert.equal(probes.length, 1);
  assert.match(probes[0]!, /read_index_version<5/u);
  assert.match(probes[0]!, /default_summary_json IS NULL/u);
});

test("pending rows are visible on the next checkout, including rollback and independent gate failures", async (t) => {
  const pg = await fixture(t);
  const pool = pg.pool;
  const db = pg.adminPool;
  await db.query(`INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,revision,op_id,event_id,
    event_type,event_digest,occurred_at,event_json) VALUES
    ('tenant','project',1,'repo',1,'op','event','runtime_dispatch_requested','digest','2026-01-01',
    '{"schema":"agent-runtime-event/v1","type":"runtime_dispatch_requested","payload":{"startedAt":"2026-01-01"}}')`);
  const pending = { code: "projection_pending" };
  const check = async (client: PoolClient) => {
    await pgEventReadIndexGate(client, scope, repoId, 7);
    await pgDefaultEventSummaryGate(client, scope, repoId);
    await pgDispatchPageTimeGate(client, scope, repoId);
  };
  for (const rollback of [false, true]) {
    await db.query("UPDATE ha_events SET event_json=event_json");
    const first = await withPostgresTransaction(
      pool,
      async (client) => {
        await check(client);
        await db.query(
          "UPDATE ha_events SET read_index_version=4,default_summary_json=NULL,dispatch_activity_epoch_ms=NULL",
        );
        await check(client);
        return client;
      },
      scope,
      { ...snapshot, rollbackOnly: () => rollback },
    );
    await withPostgresTransaction(
      pool,
      async (client) => {
        assert.ok(first === client, "the test must reuse the same physical connection");
        const loan = pgReadSessionPool(() => client);
        for (const change of [{ tenantId: "other" }, { projectId: "other" }, { policyEpoch: 2 }]) {
          const sibling = { ...scope, ...change };
          await withPostgresTransaction(loan, (tx) => pgEventReadIndexGate(tx, sibling, repoId, 7), sibling, snapshot);
        }
        await pgEventReadIndexGate(client, scope, "other", 7);
        await pgDefaultEventSummaryGate(client, scope, "other");
        await pgDispatchPageTimeGate(client, scope, "other");
        await assert.rejects(pgDefaultEventSummaryGate(client, scope, repoId, 5), {
          ...pending,
          message: "Event read-index backfill is pending",
        });
        await assert.rejects(pgEventReadIndexGate(client, scope, repoId), pending);
        await assert.rejects(pgDefaultEventSummaryGate(client, scope, repoId), pending);
        await assert.rejects(pgDispatchPageTimeGate(client, scope, repoId), pending);
        await assert.rejects(pgEventReadIndexGate(client, scope, repoId), pending);
      },
      scope,
      snapshot,
    );
  }
  await db.query("UPDATE ha_events SET read_index_version=5");
  await withPostgresTransaction(
    pool,
    async (client) => {
      await pgEventReadIndexGate(client, scope, repoId);
      await assert.rejects(pgDefaultEventSummaryGate(client, scope, repoId, 5), {
        ...pending,
        message: "Default event summaries are not backfilled",
      });
      await assert.rejects(pgEventReadIndexGate(client, scope, repoId, 6), pending);
      await assert.rejects(pgEventReadIndexGate(client, scope, repoId, 7), pending);
      await assert.rejects(pgDefaultEventSummaryGate(client, scope, repoId), pending);
      await assert.rejects(pgDispatchPageTimeGate(client, scope, repoId), pending);
    },
    scope,
    snapshot,
  );
  await db.query("UPDATE ha_events SET event_json=event_json");
  // READ COMMITTED sees a concurrent change between statements, even in READ ONLY mode.
  await withPostgresTransaction(
    pool,
    async (client) => {
      await check(client);
      await db.query("UPDATE ha_events SET read_index_version=6");
      await assert.rejects(pgEventReadIndexGate(client, scope, repoId, 7), pending);
    },
    scope,
    { readOnly: true },
  );
  await withPostgresTransaction(
    pool,
    async (client) => {
      await pgEventReadIndexGate(client, scope, repoId, 6);
      await pgEventReadIndexGate(client, scope, repoId);
      await assert.rejects(pgEventReadIndexGate(client, scope, repoId, 7), pending);
    },
    scope,
    snapshot,
  );
  await db.query("UPDATE ha_events SET event_json=event_json");
  // Commit callbacks can issue fresh SQL on the same connection before release.
  await withPostgresTransaction(
    db,
    async (client) => {
      await check(client);
      afterPostgresCommit(client, async () => {
        await client.query("UPDATE ha_events SET read_index_version=4");
        await assert.rejects(pgEventReadIndexGate(client, scope, repoId), pending);
      });
    },
    scope,
    snapshot,
  );
  await db.query("UPDATE ha_events SET event_json=event_json");
  // A writable repeatable-read transaction sees its own mutations. A nested BEGIN is a no-op.
  await withPostgresTransaction(
    pg.adminPool,
    async (client) => {
      const loan = pgReadSessionPool(() => client);
      await withPostgresTransaction(loan, check, scope, snapshot);
      await client.query("UPDATE ha_events SET read_index_version=4");
      await assert.rejects(withPostgresTransaction(loan, check, scope, snapshot), pending);
    },
    scope,
    { isolationLevel: "repeatable read" },
  );
});

test("the snapshot gate agrees with the physical version check during mixed-version upgrades without pending indexes", async (t) => {
  const pg = await fixture(t);
  await seedTasks(pg.adminPool);
  await pg.adminPool.query(
    "DROP INDEX ha_events_fleet_pending, ha_events_read_index_pending_v5, ha_events_read_index_pending_v6",
  );
  for (const floor of [4, 5, 6, 7]) {
    await pg.adminPool.query("UPDATE ha_events SET read_index_version=$1 WHERE revision=2", [floor]);
    await pg.adminPool.query("UPDATE ha_events SET read_index_version=GREATEST(6,$1::int) WHERE revision=1", [floor]);
    await withPostgresTransaction(
      pg.pool,
      async (client) => {
        for (const version of [5, 6, 7, 5] as const) {
          for (const probe of [assertPgEventReadIndexReady, pgEventReadIndexGate]) {
            if (version > floor)
              await assert.rejects(probe(client, scope, repoId, version), { code: "projection_pending" });
            else await probe(client, scope, repoId, version);
          }
        }
      },
      scope,
      snapshot,
    );
  }
});
