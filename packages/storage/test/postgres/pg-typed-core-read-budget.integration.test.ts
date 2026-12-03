// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { proposal, accepted } from "../store/relation-graph-projection.fixtures.ts";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import {
  emptyTaskLifecycleSnapshot,
  reduceTaskEvent,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { backfillPgDecisionSearchPage } from "@harness-anything/storage";
import { refreshPgDecisionSearch } from "../../src/pg/pg-decision-search.ts";
import { PG_PROJECTION_SCHEMA_VERSION } from "../../src/pg/pg-projection-schema.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { readRelationsInTransaction } from "../../src/pg/pg-relation-queries.ts";
import {
  tracedPgReads,
  explainNodes,
  measurePgRead,
  pgTableRowsVisited,
  reportPgVersion,
} from "./pg-explain.fixture.ts";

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
