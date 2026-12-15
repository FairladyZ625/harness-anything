// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { proposal, accepted } from "../store/relation-graph-projection.fixtures.ts";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import {
  emptyTaskLifecycleSnapshot,
  reduceTaskEvent,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { backfillPgDecisionSearchPage } from "@harness-anything/storage";
import { refreshPgDecisionSearch } from "../../src/pg/pg-decision-search.ts";
import { PG_PROJECTION_SCHEMA_VERSION, ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { readRelationsInTransaction } from "../../src/pg/pg-relation-queries.ts";
import {
  tracedPgReads,
  explainNodes,
  measurePgRead,
  pgTableRowsVisited,
  reportPgVersion,
} from "./pg-explain.fixture.ts";
import { assertTaskStatusCost } from "./pg-task-status-cost.fixture.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-typed-core-read-budget", () => {
  test("batched task hydration keeps decision-relation SQL constant across candidate rows", async () => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "task-hydration-budget", projectId: "task-hydration-budget", policyEpoch: 1 },
      taskIds = Array.from({ length: 32 }, (_, index) => `candidate-${String(index).padStart(2, "0")}`),
      taskSnapshot = reduceTaskEvent(
        emptyTaskLifecycleSnapshot(),
        lifecycleFixture({ taskId: "candidate-template" }).events[0]!,
      ),
      plans: unknown[] = [],
      source = createPgTaskProjectionSource({
        pool: tracedPgReads(fixture.pool, plans, (sql) => /^\s*(SELECT|WITH)\b/iu.test(sql)),
        scope,
        repoId: "task-hydration-budget",
        ownsPool: false,
      });
    try {
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_repo_heads
          (tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'task-hydration-budget',32,'fixture','fixture','fixture')`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          await client.query(
            `INSERT INTO ha_projection_meta
          (tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,$4,32,32)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, PG_PROJECTION_SCHEMA_VERSION],
          );
          await client.query(
            `INSERT INTO ha_task_snapshots
          (tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot)
          SELECT $1,$2,$3,'candidate-'||lpad(n::text,2,'0'),1,
            jsonb_set($4::jsonb,'{task,taskId}',to_jsonb('candidate-'||lpad(n::text,2,'0')))
          FROM generate_series(0,31)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, JSON.stringify(taskSnapshot)],
          );
          await client.query(
            `INSERT INTO ha_relations
          (tenant_id,project_id,policy_epoch,relation_id,source_ref,target_ref,relation_type,relation_state,workspace_revision,value)
          SELECT $1,$2,$3,'history-'||lpad(n::text,5,'0'),'decision/history-'||n,'task/history-'||n,
            'derives','active',1,jsonb_build_object('relationId','history-'||n,'direction','directed')
          FROM generate_series(1,10000)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          await client.query("ANALYZE ha_task_snapshots");
          await client.query("ANALYZE ha_relations");
        },
        scope,
      );

      const previousPlans: unknown[] = [],
        previousPool = tracedPgReads(fixture.pool, previousPlans, (sql) => /^\s*(SELECT|WITH)\b/iu.test(sql)),
        previousStartedAt = performance.now();
      await withPostgresTransaction(
        previousPool,
        async (client) => {
          for (const taskId of taskIds)
            await readRelationsInTransaction(client, scope, [], {
              target: `task/${taskId}`,
              sourceRoot: "decision/",
              relationType: "derives",
            });
        },
        scope,
      );
      const previousElapsedMs = performance.now() - previousStartedAt,
        previousRelationReads = previousPlans.filter((plan) =>
          /ha_relations/iu.test(String((plan as { sql?: unknown }).sql)),
        );
      assert.equal(previousRelationReads.length, taskIds.length);
      assert.equal(pgTableRowsVisited(previousRelationReads, "ha_relations"), 0);

      plans.length = 0;
      const afterStartedAt = performance.now(),
        result = await measurePgRead("postgres", "task-list/decision-relations/32-candidates", () =>
          source.list({ taskIds, presentationStatus: false, decisionRelationsOnly: true }),
        ),
        afterElapsedMs = performance.now() - afterStartedAt,
        relationReads = plans.filter((plan) => /ha_relations/iu.test(String((plan as { sql?: unknown }).sql)));
      assert.equal(result.status, "ready");
      assert.deepEqual(
        result.rows.map(({ taskId }) => taskId),
        taskIds,
      );
      assert.ok(result.rows.every(({ snapshot }) => snapshot.decisionRelations?.length === 0));
      assert.equal(relationReads.length, 1, "candidate task count must not add relation-query round-trips");
      const relationSql = String((relationReads[0] as { sql?: unknown }).sql);
      assert.match(relationSql, /unnest\(\$5::text\[\]\).*CROSS JOIN LATERAL/isu);
      const relationRowsVisited = pgTableRowsVisited(relationReads, "ha_relations");
      process.stdout.write(
        `TASK_HYDRATION_BUDGET ${JSON.stringify({
          candidates: taskIds.length,
          unrelatedRelations: 10000,
          beforeRelationQueries: previousRelationReads.length,
          beforeElapsedMs: previousElapsedMs,
          afterRelationQueries: relationReads.length,
          afterElapsedMs,
          relationRowsVisited,
        })}\n`,
      );
      assert.equal(relationRowsVisited, 0, "empty derivation sets must not scan unrelated relation history");
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("fleet lease reads stay inside the live-lease index range", async () => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "fleet-lease-budget", projectId: "fleet-lease-budget", policyEpoch: 1 },
      taskSnapshot = reduceTaskEvent(
        emptyTaskLifecycleSnapshot(),
        lifecycleFixture({ taskId: "fleet-lease-template" }).events[0]!,
      ),
      plans: unknown[] = [],
      source = createPgTaskProjectionSource({
        pool: tracedPgReads(fixture.pool, plans, (sql) => /^\s*(SELECT|WITH)\b/iu.test(sql)),
        scope,
        repoId: "fleet-lease-budget",
        ownsPool: false,
      });
    try {
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_repo_heads
          (tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'fleet-lease-budget',10010,'fixture','fixture','fixture')`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          await client.query(
            `INSERT INTO ha_projection_meta
          (tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,$4,10010,10010)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, PG_PROJECTION_SCHEMA_VERSION],
          );
          await client.query(
            `INSERT INTO ha_task_snapshots
          (tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot)
          SELECT $1,$2,$3,'history-'||lpad(n::text,5,'0'),1,
            jsonb_set(jsonb_set($4::jsonb,'{task,taskId}',to_jsonb('history-'||lpad(n::text,5,'0'))),
              '{task,status}','"done"'::jsonb)
          FROM generate_series(1,10000)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, JSON.stringify(taskSnapshot)],
          );
          await client.query(
            `INSERT INTO ha_task_snapshots
          (tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot,raw_lease)
          SELECT $1,$2,$3,'leased-'||lpad(n::text,2,'0'),1,
            jsonb_set(jsonb_set($4::jsonb,'{task,taskId}',to_jsonb('leased-'||lpad(n::text,2,'0'))),
              '{task,status}','"active"'::jsonb),
            jsonb_build_object('phase','active','expiresAt','2099-01-01T00:00:00.000Z')
          FROM generate_series(1,10)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, JSON.stringify(taskSnapshot)],
          );
          await client.query("ANALYZE ha_task_snapshots");
        },
        scope,
      );

      plans.length = 0;
      const startedAt = performance.now(),
        result = await source.list({
          status: "active",
          leaseOnly: true,
          presentationStatus: false,
          limit: 500,
        }),
        elapsedMs = performance.now() - startedAt,
        taskReads = plans.filter((plan) => /ha_task_snapshots/iu.test(String((plan as { sql?: unknown }).sql)));
      assert.equal(result.status, "ready");
      assert.equal(result.rows.length, 10);
      assert.deepEqual(
        result.rows.map(({ taskId }) => taskId),
        Array.from({ length: 10 }, (_, index) => `leased-${String(index + 1).padStart(2, "0")}`),
      );
      assert.equal(taskReads.length, 1);
      const visited = pgTableRowsVisited(taskReads, "ha_task_snapshots");
      process.stdout.write(
        `FLEET_LEASE_BUDGET ${JSON.stringify({ historicalTasks: 10000, liveLeases: 10, queries: taskReads.length, visited, elapsedMs })}\n`,
      );
      assert.ok(visited <= 10, `live lease query visited ${visited} rows for 10 leases`);
      await fixture.adminPool.query(
        `UPDATE ha_task_snapshots SET task_index_version=0
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='leased-01'`,
        [scope.tenantId, scope.projectId, scope.policyEpoch],
      );
      await assert.rejects(source.list({ status: "active", leaseOnly: true, presentationStatus: false, limit: 500 }), {
        code: "projection_pending",
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("typed-core ready-cut result budgets at 100001 rows", async (t) => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "typed-budget", projectId: "typed-budget", policyEpoch: 1 },
      proposed = reduceDecisionDocument(null, proposal(1, "dec_template")),
      inEffect = reduceDecisionDocument(proposed, accepted(2, "dec_template"));
    try {
      await reportPgVersion(fixture.pool, "postgres");
      await fixture.adminPool.query("ALTER TABLE ha_decisions SET (autovacuum_enabled=false)");
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_decisions
          (tenant_id,project_id,policy_epoch,decision_id,workspace_revision,value)
          SELECT $1,$2,$3,'dec_'||lpad(n::text,6,'0'),CASE WHEN n=100001 THEN 1 ELSE 2 END,
            (CASE WHEN n=100001 THEN $4::jsonb ELSE $5::jsonb END)
            || jsonb_build_object('decisionId','dec_'||lpad(n::text,6,'0'),
               'title',CASE WHEN n=100001 THEN 'uniquemarker alpha needle' ELSE 'historical alpha gap needle' END)
            FROM generate_series(1,100001)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, JSON.stringify(proposed), JSON.stringify(inEffect)],
          );
          await client.query(
            `INSERT INTO ha_repo_heads
          (tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'typed-budget',100001,'fixture','fixture','fixture')`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          await client.query(
            `INSERT INTO ha_projection_meta
          (tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,$4,100001,100001)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, PG_PROJECTION_SCHEMA_VERSION],
          );
          // All historical documents have identical searchable fields. Derive their
          // positional template with the real writer, then bulk-copy that exact fixture.
          await refreshPgDecisionSearch(client, scope, "dec_000001");
          await refreshPgDecisionSearch(client, scope, "dec_100001");
          await client.query(
            `INSERT INTO ha_decision_positions
            (tenant_id,project_id,policy_epoch,readers,term_key,term_slot,decision_id,column_id,position,repo_id,head_readers,blob_readers)
            SELECT p.tenant_id,p.project_id,p.policy_epoch,p.readers,p.term_key,p.term_slot,'dec_'||lpad(n::text,6,'0'),
              p.column_id,p.position,p.repo_id,p.head_readers,p.blob_readers
            FROM ha_decision_positions p CROSS JOIN generate_series(2,100000)n
            WHERE p.tenant_id=$1 AND p.project_id=$2 AND p.policy_epoch=$3 AND p.decision_id='dec_000001'`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          await client.query(
            `UPDATE ha_decisions SET search_ready=true,review_summary=(
              SELECT review_summary FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id='dec_000001')
              WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3`,
            [scope.tenantId, scope.projectId, scope.policyEpoch],
          );
          assert.deepEqual(await backfillPgDecisionSearchPage(client, scope), { processed: 0, done: true });
          await client.query("ANALYZE ha_decision_positions");
          await client.query("ANALYZE ha_search_terms");
          await client.query("ANALYZE ha_decisions");
        },
        scope,
      );
      const plans: unknown[] = [],
        source = createPgTaskProjectionSource({
          pool: tracedPgReads(fixture.pool, plans, (sql) => /^\s*(SELECT|WITH)\b/iu.test(sql)),
          scope,
          repoId: "typed-budget",
          ownsPool: false,
        });
      const assertBudget = (method: string, table: string, returned: number, maxScanned = 2) => {
        const scans = explainNodes(plans).filter((row) => row["Relation Name"] === table),
          scanned = scans.reduce(
            (total, row) =>
              total +
              Math.max(
                Number(row["Heap Fetches"] ?? 0),
                Number(row["Actual Rows"]) +
                  Number(row["Rows Removed by Filter"] ?? 0) +
                  Number(row["Rows Removed by Index Recheck"] ?? 0),
              ) *
                Number(row["Actual Loops"]),
            0,
          );
        process.stdout.write(
          `TYPED_BUDGET ${JSON.stringify({ method, returned, scanned, scale: 100001, heapFetches: scans.reduce((n, r) => n + Number(r["Heap Fetches"] ?? 0) * Number(r["Actual Loops"]), 0) })}\n`,
        );
        const guards = plans.filter((p) => JSON.stringify(p).includes("ha_decision_read_status"));
        assert.ok(guards.length > 0, "must observe production readiness point reads");
        assert.ok(guards.length <= 2, "at most one scalar and one search readiness point read");
        const readyNodes = explainNodes(guards).filter((n) => n["Relation Name"] === "ha_decision_read_status");
        const readyRows = readyNodes.reduce(
          (sum, n) =>
            sum +
            Math.max(
              Number(n["Heap Fetches"] ?? 0),
              Number(n["Actual Rows"]) + Number(n["Rows Removed by Filter"] ?? 0),
            ) *
              Number(n["Actual Loops"]),
          0,
        );
        assert.ok(readyRows <= 2, "all readiness tuple/heap access must stay bounded");
        process.stdout.write(
          `READY_BUDGET ${JSON.stringify({
            method,
            queries: guards.length,
            scanned: readyRows,
            heapFetches: readyNodes.reduce(
              (sum, n) => sum + Number(n["Heap Fetches"] ?? 0) * Number(n["Actual Loops"]),
              0,
            ),
          })}\n`,
        );

        for (const guard of guards) {
          const roots = (guard as { plan: { Plan: Record<string, unknown> }[] }).plan;
          const root = roots[0]!.Plan;
          assert.ok(
            Number(root["Shared Hit Blocks"] ?? 0) + Number(root["Shared Read Blocks"] ?? 0) <= 32,
            "readiness must have bounded physical buffer access",
          );
        }
        assert.ok(scans.length > 0, "must observe the production SQL");
        assert.ok(scanned <= maxScanned, `${method} returns ${returned} but scans ${scanned}`);
      };
      await t.test("state-filtered decision page", async () => {
        plans.length = 0;
        const result = await source.listDecisions({ state: "proposed", limit: 1 });
        assert.equal(result.status, "ready");
        assert.equal(result.watermark, 100001);
        assert.equal(result.sourceRevision, 100001);
        assert.deepEqual(
          result.decisions.map((row) => row.decisionId),
          ["dec_100001"],
        );
        assertBudget("listDecisions(state=proposed,limit=1)", "ha_decisions", result.decisions.length);
      });
      await t.test("literal full-text decision page", async () => {
        plans.length = 0;
        const result = await source.listDecisions({ search: "uniquemarker", limit: 1 });
        assert.equal(result.status, "ready");
        assert.deepEqual(
          result.decisions.map((row) => row.decisionId),
          ["dec_100001"],
        );
        assertBudget("listDecisions(search,limit=1)", "ha_decisions", result.decisions.length);
      });
      await t.test("high-frequency phrase reads only its token postings", async () => {
        plans.length = 0;
        const result = await source.listDecisions({ search: "alpha needle", limit: 1 });
        assert.deepEqual(
          result.decisions.map((r) => r.decisionId),
          ["dec_100001"],
        );
        assertBudget("listDecisions(high-frequency phrase,limit=1)", "ha_decisions", 1);
        const scanned = explainNodes(plans)
          .filter((node) => node["Relation Name"] === "ha_decision_positions")
          .reduce(
            (sum, node) =>
              sum +
              (Number(node["Actual Rows"]) +
                Number(node["Rows Removed by Filter"] ?? 0) +
                Number(node["Rows Removed by Index Recheck"] ?? 0)) *
                Number(node["Actual Loops"]),
            0,
          );
        process.stdout.write(
          `POSITION_BUDGET ${JSON.stringify({ queryTokens: 2, postings: 200002, scanned, returned: 1 })}\n`,
        );
        assert.ok(scanned <= 200002, `query has 200002 token postings but scans ${scanned}`);
      });
      await t.test("missing summary rejects a populated scope with one owner seek", async () => {
        await withPostgresTransaction(
          fixture.adminPool,
          (client) => client.query("DELETE FROM ha_decision_read_status"),
          scope,
        );
        plans.length = 0;
        await assert.rejects(() => source.listDecisions({ state: "proposed", limit: 1 }), {
          code: "projection_pending",
        });
        // The first owner has three heap versions: insertion, its search refresh,
        // then the bulk ready update. Do not VACUUM away these visibility checks.
        assertBudget("missing summary at 100001 owners", "ha_decisions", 0, 3);
        const ownerPlan = explainNodes(plans).find((node) => node["Relation Name"] === "ha_decisions")!;
        assert.ok(
          Number(ownerPlan["Shared Hit Blocks"] ?? 0) + Number(ownerPlan["Shared Read Blocks"] ?? 0) <= 32,
          "the first-owner seek must not traverse historical heap pages",
        );
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-task-status-cost", () => {
  test("PG raw and presentation task reads exclude unrelated task history", async () => {
    const fixture = await pgRuntimeFixture();
    try {
      await assertTaskStatusCost(fixture.pool, fixture.adminPool, "postgres");
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  // These cases exercise the real schema upgrader, RLS runtime queries and management
  // batch function. A same-name IF NOT EXISTS index is deliberately present at upgrade.
  test("PG task lists and legacy index upgrade preserve wide titles and bounded reads", async () => {
    const fixture = await pgRuntimeFixture();
    const scope = { tenantId: "task-list-upgrade", projectId: "task-list-upgrade", policyEpoch: 1 };
    const keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
    const snapshot = reduceTaskEvent(emptyTaskLifecycleSnapshot(), lifecycleFixture({ taskId: "target" }).events[0]!);
    const plans: unknown[] = [];
    const source = createPgTaskProjectionSource({
      pool: tracedPgReads(fixture.pool, plans, (sql) => /^\s*(SELECT|WITH)\b/iu.test(sql)),
      scope,
      repoId: "task-list-upgrade",
      ownsPool: false,
    });
    const manage = <T>(run: (client: import("pg").PoolClient) => Promise<T>) =>
      withPostgresTransaction(fixture.adminPool, run, scope);
    const pairs: Record<string, number[]> = {};
    const observe = (name: string, size: number) => {
      const visited = explainNodes(plans)
        .filter((node) => node["Relation Name"] === "ha_task_snapshots")
        .reduce(
          (sum, node) =>
            sum +
            Math.max(
              Number(node["Heap Fetches"] ?? 0),
              Number(node["Actual Rows"]) +
                Number(node["Rows Removed by Filter"] ?? 0) +
                Number(node["Rows Removed by Index Recheck"] ?? 0),
            ) *
              Number(node["Actual Loops"]),
          0,
        );
      (pairs[name] ??= []).push(visited);
      process.stdout.write(`TASK_LIST_UPGRADE ${JSON.stringify({ name, size, visited })}\n`);
      plans.length = 0;
    };
    try {
      await manage(async (client) => {
        await client.query(
          `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'task-list-upgrade',1,'fixture','fixture','fixture')`,
          keys,
        );
        await client.query(
          `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,5,1,1)`,
          keys,
        );
      });
      for (const size of [200, 2000]) {
        await manage(async (client) => {
          await client.query(
            `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot)
            SELECT $1,$2,$3,'history-'||lpad(n::text,6,'0'),1,
              jsonb_set(jsonb_set(jsonb_set($4::jsonb,'{task,taskId}',to_jsonb('history-'||lpad(n::text,6,'0'))),
                '{task,packageDisposition}','"archived"'::jsonb),'{task,status}','"done"'::jsonb)
            FROM generate_series(1,$5::integer)n ON CONFLICT DO NOTHING`,
            [...keys, JSON.stringify(snapshot), size],
          );
          for (const id of ["target-a", "target-b", "target-c"])
            await client.query(
              `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot,raw_lease)
              VALUES($1,$2,$3,$4,1,jsonb_set(jsonb_set($5::jsonb,'{task,taskId}',to_jsonb($4::text)),
                '{task,pinned}',to_jsonb($4::text <> 'target-c')),NULL) ON CONFLICT DO NOTHING`,
              [...keys, id, JSON.stringify(snapshot)],
            );
          // Simulate a pre-expansion task scalar generation, independently of parent readiness.
          await client.query(
            `UPDATE ha_task_snapshots SET task_index_version=0 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3`,
            keys,
          );
        });
        const admin = await fixture.adminPool.connect();
        try {
          await admin.query("DROP INDEX IF EXISTS ha_task_snapshots_parent_pending_v2");
          await admin.query("DROP INDEX IF EXISTS ha_task_snapshots_lease_phase_v2");
          await admin.query(`CREATE INDEX IF NOT EXISTS ha_task_snapshots_parent_pending ON ha_task_snapshots
            (tenant_id,project_id,policy_epoch,task_id) WHERE parent_index_version=0`);
          await admin.query(`CREATE INDEX IF NOT EXISTS ha_task_snapshots_task_index ON ha_task_snapshots
            (tenant_id,project_id,policy_epoch,task_id) INCLUDE(task_title,task_slug,package_path)`);
          await admin.query(`CREATE INDEX IF NOT EXISTS ha_task_snapshots_active_task_index ON ha_task_snapshots
            (tenant_id,project_id,policy_epoch,task_id) INCLUDE(task_title,task_slug,package_path) WHERE task_package_disposition='active'`);
          await admin.query(`CREATE INDEX IF NOT EXISTS ha_task_snapshots_lease_active ON ha_task_snapshots
            (tenant_id,project_id,policy_epoch,task_id)
            WHERE (snapshot #>> '{task,status}') = 'active' AND raw_lease IS NOT NULL AND raw_lease->>'phase' <> 'released'`);
          await admin.query(`CREATE INDEX IF NOT EXISTS ha_task_snapshots_lease_phase ON ha_task_snapshots
            (tenant_id,project_id,policy_epoch,task_lease_phase,task_id)
            WHERE task_lease_phase IS NOT NULL AND task_lease_phase <> 'released'`);
          await ensurePgProjectionSchema(admin);
          const indexes = await admin.query(
            `SELECT indexname,indexdef FROM pg_indexes WHERE tablename='ha_task_snapshots'`,
          );
          assert.ok(indexes.rows.some(({ indexname }) => indexname === "ha_task_snapshots_parent_pending_v2"));
          assert.ok(
            !indexes.rows.some(({ indexname }) =>
              [
                "ha_task_snapshots_parent_pending",
                "ha_task_snapshots_task_index",
                "ha_task_snapshots_active_task_index",
                "ha_task_snapshots_lease_active",
                "ha_task_snapshots_lease_phase",
              ].includes(indexname),
            ),
          );
          assert.ok(indexes.rows.some(({ indexname }) => indexname === "ha_task_snapshots_lease_phase_v2"));
        } finally {
          admin.release();
        }
        await assert.rejects(source.readTaskIndex(), { code: "projection_pending" });
        plans.length = 0;
        const fill = (client: import("pg").PoolClient) =>
          client.query<{ processed: number }>(
            "SELECT ha_backfill_projection_read_indexes($1,$2,$3) AS processed",
            keys,
          );
        const interrupted = new Error("interrupt task scalar backfill");
        await assert.rejects(
          manage(async (client) => {
            assert.equal((await fill(client)).rows[0]!.processed, 64);
            throw interrupted;
          }),
          (error) => error === interrupted,
        );
        const pending = await manage((client) =>
          client.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_index_version=0",
            keys,
          ),
        );
        assert.equal(Number(pending.rows[0]!.count), size + 3);
        let filled = 0;
        for (;;) {
          const count = (await manage(fill)).rows[0]!.processed;
          assert.ok(count >= 0 && count <= 64);
          if (!count) break;
          filled += count;
          assert.ok(filled <= size + 3);
        }
        assert.equal(filled, size + 3);
        await fixture.adminPool.query("VACUUM ANALYZE ha_task_snapshots");
        for (const phase of ["first", "warm"]) {
          plans.length = 0;
          const first = await source.list({ activePackagesOnly: true, pinnedFirst: true, limit: 1 });
          assert.equal(first.rows[0]!.taskId, "target-a");
          observe(`active-pinned/${phase}`, size);
          const second = await source.list({
            activePackagesOnly: true,
            pinnedFirst: true,
            limit: 1,
            cursor: first.page!.nextCursor!,
          });
          assert.equal(second.rows[0]!.taskId, "target-b");
          observe(`pin-next/${phase}`, size);
          const third = await source.list({
            activePackagesOnly: true,
            pinnedFirst: true,
            limit: 1,
            cursor: second.page!.nextCursor!,
          });
          assert.equal(third.rows[0]!.taskId, "target-c");
          assert.equal(third.page!.nextCursor, null);
          observe(`unpin-tail/${phase}`, size);
          assert.deepEqual((await source.list({ leaseOnly: true })).rows, []);
          observe(`lease-empty/${phase}`, size);
          assert.equal((await source.readTaskIndex({ activePackagesOnly: true })).rows.length, 3);
          observe(`active-index/${phase}`, size);
          assert.equal((await source.list({ status: "planned", limit: 1 })).rows.length, 1);
          observe(`raw-status/${phase}`, size);
          assert.deepEqual(
            (await source.readTaskIndex({ scopeRootTaskId: "target-a", presentationStatus: true })).rows.map(
              ({ taskId }) => taskId,
            ),
            ["target-a"],
          );
          observe(`scope-index/${phase}`, size);
          assert.deepEqual(
            (await source.list({ scopeRootTaskId: "target-a", presentationStatus: true })).rows.map(
              ({ taskId }) => taskId,
            ),
            ["target-a"],
          );
          observe(`scope-list/${phase}`, size);
          // The daemon's bounded list/claimable path hydrates only selected ids.
          // Keep this point-list probe beside the index probe so a future change cannot
          // silently route the real consumer back through an unbounded snapshot scan.
          plans.length = 0;
          const pointList = await source.list({ taskIds: ["target-a"], presentationStatus: false });
          assert.deepEqual(
            pointList.rows.map(({ taskId }) => taskId),
            ["target-a"],
          );
          observe(`point-list/${phase}`, size);

          // Raw lease discovery must remain valid with an empty reader scope.  The
          // reader predicate is always bound at $4 even when the array is empty.
          plans.length = 0;
          const indexed = await source.readTaskIndex({ taskIds: ["target-a"], presentationStatus: false });
          assert.deepEqual(
            indexed.rows.map(({ taskId }) => taskId),
            ["target-a"],
          );
          observe(`index/raw-point/${phase}`, size);
        }
      }
      for (const [name, [small, large]] of Object.entries(pairs))
        assert.ok(large! <= small! + 20 && large! <= 20, `${name}: ${small} -> ${large}`);
      const started = lifecycleFixture({ taskId: "target-a" })
        .events.slice(0, 2)
        .reduce(reduceTaskEvent, emptyTaskLifecycleSnapshot());
      await manage((client) =>
        client.query(
          "UPDATE ha_task_snapshots SET raw_lease=$4::jsonb WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='target-a'",
          [...keys, JSON.stringify(started.lease)],
        ),
      );
      assert.deepEqual(
        (await source.list({ leaseOnly: true })).rows.map(({ taskId }) => taskId),
        ["target-a"],
        "leaseOnly does not require raw active task status",
      );
      await manage((client) =>
        client.query(
          "UPDATE ha_task_snapshots SET raw_lease=NULL WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='target-a'",
          keys,
        ),
      );
      assert.deepEqual((await source.list({ leaseOnly: true })).rows, []);
      // A valid, incompressible payload larger than a B-tree tuple must remain legal.
      const title = Array.from({ length: 400 }, (_, i) =>
        createHash("sha256").update(`wide-title-${i}`).digest("hex"),
      ).join("");
      for (const suffix of ["create", "update", "backfill"]) {
        await manage(async (client) => {
          await client.query(
            `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,task_id,workspace_revision,snapshot)
            VALUES($1,$2,$3,'wide',1,jsonb_set(jsonb_set($4::jsonb,'{task,taskId}','"wide"'::jsonb),'{task,title}',to_jsonb($5::text)))
            ON CONFLICT (tenant_id,project_id,policy_epoch,task_id) DO UPDATE SET snapshot=EXCLUDED.snapshot`,
            [...keys, JSON.stringify(snapshot), title + suffix],
          );
          if (suffix === "backfill") {
            await client.query(
              "UPDATE ha_task_snapshots SET task_index_version=0 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id='wide'",
              keys,
            );
            assert.equal(
              (
                await client.query<{ processed: number }>(
                  "SELECT ha_backfill_projection_read_indexes($1,$2,$3) AS processed",
                  keys,
                )
              ).rows[0]!.processed,
              1,
            );
          }
        });
        assert.equal((await source.readTaskIndex({ taskIds: ["wide"] })).rows[0]!.title, title + suffix);
        process.stdout.write(
          `TASK_WIDE_TITLE ${JSON.stringify({ operation: suffix, bytes: Buffer.byteLength(title + suffix), ok: true })}\n`,
        );
      }
      const event = lifecycleFixture({ taskId: "rebuilt-wide" }).events[0]!;
      assert.equal(event.type, "task_created");
      if (event.type !== "task_created") throw new Error("expected creation fixture");
      const replay = { ...event, payload: { ...event.payload, task: { ...event.payload.task, title } } };
      await manage((client) => rebuildPgProjection(client, scope, { events: [replay], readContentBlob: () => null }));
      assert.equal((await source.readTaskIndex({ taskIds: ["rebuilt-wide"] })).rows[0]!.title, title);
      process.stdout.write(
        `TASK_WIDE_TITLE ${JSON.stringify({ operation: "canonical-rebuild", bytes: Buffer.byteLength(title), ok: true })}\n`,
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("PG presentation and scope retain nested, terminal, hidden and cyclic members", async () => {
    const fixture = await pgRuntimeFixture();
    const scope = {
      tenantId: "presentation-matrix",
      projectId: "presentation-matrix",
      policyEpoch: 1,
      readers: ["visible"],
    };
    const keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
    const snapshot = reduceTaskEvent(emptyTaskLifecycleSnapshot(), lifecycleFixture().events[0]!);
    const cases = [
      ["declared", null, "work", "planned", "active", "visible"],
      ["declared-done", "declared", "standard", "done", "active", "visible"],
      ["derived", null, "standard", "planned", "active", "visible"],
      ["nested", "derived", "work", "planned", "active", "visible"],
      ["nested-done", "nested", "standard", "done", "active", "visible"],
      ["cancelled", null, "work", "planned", "active", "visible"],
      ["cancelled-child", "cancelled", "standard", "cancelled", "active", "visible"],
      ["mixed", null, "work", "planned", "active", "visible"],
      ["mixed-done", "mixed", "standard", "done", "archived", "visible"],
      ["mixed-cancelled", "mixed", "standard", "cancelled", "active", "visible"],
      ["acl", null, "work", "planned", "active", "visible"],
      ["acl-done", "acl", "standard", "done", "archived", "visible"],
      ["acl-hidden", "acl", "standard", "active", "active", "hidden"],
      ["cycle-a", "cycle-b", "work", "planned", "active", "visible"],
      ["cycle-b", "cycle-a", "standard", "active", "active", "visible"],
      ["orphan", "missing", "standard", "planned", "active", "visible"],
      ["self", "self", "work", "planned", "active", "visible"],
    ] as const;
    try {
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'presentation-matrix',ARRAY['visible'],1,'fixture','fixture','fixture')`,
            keys,
          );
          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,5,1,1)`,
            keys,
          );
          for (const [id, parent, taskClass, status, packageDisposition, reader] of cases) {
            const value = {
              ...snapshot,
              task: {
                ...snapshot.task!,
                taskId: id,
                metadata: { parentTaskId: parent },
                taskClass,
                status,
                packageDisposition,
              },
            };
            await client.query(
              `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,task_id,workspace_revision,readers,snapshot)
            VALUES($1,$2,$3,$4,1,$5::text[],$6::jsonb)`,
              [...keys, id, [reader], JSON.stringify(value)],
            );
          }
        },
        scope,
      );
      const source = createPgTaskProjectionSource({
        pool: fixture.pool,
        scope,
        repoId: "presentation-matrix",
        ownsPool: false,
      });
      for (const [id, status] of Object.entries({
        declared: "done",
        derived: "active",
        nested: "done",
        cancelled: "cancelled",
        mixed: "done",
        acl: "done",
        "cycle-a": "active",
        orphan: "planned",
        self: "planned",
      })) {
        assert.equal((await source.read(id, true)).snapshot.task?.status, status, id);
        assert.equal(
          (await source.readTaskIndex({ taskIds: [id], presentationStatus: true })).rows[0]!.status,
          status,
          id,
        );
        assert.equal((await source.list({ taskIds: [id], presentationStatus: true, status })).rows.length, 1, id);
      }
      const ids = (rows: readonly { taskId: string }[]) => rows.map(({ taskId }) => taskId);
      assert.deepEqual(ids((await source.readTaskIndex({ scopeRootTaskId: "nested" })).rows), [
        "derived",
        "nested",
        "nested-done",
      ]);
      assert.deepEqual(ids((await source.list({ scopeRootTaskId: "cycle-a" })).rows), ["cycle-a", "cycle-b"]);
      assert.deepEqual(ids((await source.readTaskIndex({ scopeRootTaskId: "orphan" })).rows), ["orphan"]);
      assert.deepEqual(ids((await source.readTaskIndex({ scopeRootTaskId: "self" })).rows), ["self"]);
      assert.deepEqual(ids((await source.readTaskIndex({ scopeRootTaskId: "acl" })).rows), ["acl", "acl-done"]);
      assert.deepEqual((await source.readTaskIndex({ scopeRootTaskId: "missing" })).rows, []);
      assert.equal((await source.readTaskIndex({ activePackagesOnly: true })).rows.length, cases.length - 3);
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
