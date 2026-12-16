// harness-test-tier: integration
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Pool } from "pg";
import type { DispatchLifecycleGroup } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import {
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  reduceDispatchLifecycle,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { pgDispatchLifecycleQueries } from "../../src/pg/pg-dispatch-lifecycle.ts";
import { PG_PROJECTION_SCHEMA_VERSION } from "../../src/pg/pg-projection-schema.ts";
import { withPostgresTransaction, type PostgresScopeClaims } from "../../src/postgres/transaction.ts";
import { requested } from "../store/dispatch-lifecycle.fixtures.ts";
import { explainNodes, pgTableRowsVisited, reportPgVersion, tracedPgReads } from "./pg-explain.fixture.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

interface CapturedQuery {
  readonly sql: string;
  readonly params: unknown[];
}

function capturePointReadSql(pool: Pool, captured: CapturedQuery[]): Pool {
  return new Proxy(pool, {
    get(target, property) {
      if (property !== "connect") {
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(connection, key) {
            if (key === "query")
              return async (...args: unknown[]) => {
                if (typeof args[0] === "string" && args[0].includes("ha_read_index_json"))
                  captured.push({ sql: args[0], params: Array.isArray(args[1]) ? [...args[1]] : [] });
                return Reflect.apply(connection.query, connection, args);
              };
            const value: unknown = Reflect.get(connection, key);
            return typeof value === "function" ? value.bind(connection) : value;
          },
        });
      };
    },
  });
}

const TARGET_SCOPE = { tenantId: "tenant-a", projectId: "project-a", policyEpoch: 1 } as const;
const OTHER_SCOPE = { tenantId: "tenant-b", projectId: "project-b", policyEpoch: 1 } as const;
const REPO_ID = "dispatch-lifecycle-rls-plan";
const GROUP_COUNT = 300;
const DISPATCH_COUNT = 120;

const TEMPLATE_EVENT = requested("dispatch-0000", "session-0000", "group-0000");

function makeGroupValue(index: number): { dispatchId: string; groupId: string; value: DispatchLifecycleGroup } {
  const dispatchId = `dispatch-${String(index).padStart(4, "0")}`;
  const sessionId = `session-${String(index).padStart(4, "0")}`;
  const groupId = `group-${String(index).padStart(4, "0")}`;
  const event = {
    ...TEMPLATE_EVENT,
    eventId: `event-rls-plan-${index}`,
    opId: `op-rls-plan-${index}`,
    workspaceRevision: index + 1,
    payload: {
      ...TEMPLATE_EVENT.payload,
      dispatchId,
      runtimeSessionId: sessionId,
      attemptGroupId: groupId,
      dispatchKey: `${dispatchId}-key`,
    },
  };
  const step = reduceDispatchLifecycle(null, event, { taskLease: null });
  assert.equal(step.kind, "applied");
  return { dispatchId, groupId, value: step.group };
}

test("readDispatchPointRows pushes entity_id into Index Cond under non-superuser ha_runtime FORCE RLS", async (t: TestContext) => {
  const pg = await pgRuntimeFixture();
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  await reportPgVersion(pg.pool, "dispatch-lifecycle-rls-plan");

  // Negative control 1: verify runtime role is truly non-superuser without BYPASSRLS,
  // and ha_projection_values enforces FORCE ROW LEVEL SECURITY.
  const roleRow = (
    await pg.pool.query<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT current_user, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user",
    )
  ).rows[0]!;
  assert.equal(roleRow.current_user, "ha_runtime");
  assert.equal(roleRow.rolsuper, false);
  assert.equal(roleRow.rolbypassrls, false);

  const rlsRow = (
    await pg.pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'ha_projection_values'",
    )
  ).rows[0]!;
  assert.equal(rlsRow.relrowsecurity, true);
  assert.equal(rlsRow.relforcerowsecurity, true);

  // Seed target tenant + another tenant via adminPool.
  for (const scope of [TARGET_SCOPE, OTHER_SCOPE]) {
    await pg.adminPool.query(
      `INSERT INTO ha_repo_heads(tenant_id, project_id, policy_epoch, repo_id, readers)
       VALUES ($1, $2, $3, $4, '{alice,bob}')`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, REPO_ID],
    );
    await pg.adminPool.query(
      `INSERT INTO ha_projection_meta(tenant_id, project_id, policy_epoch, schema_version, dispatch_lifecycle_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        PG_PROJECTION_SCHEMA_VERSION,
        DISPATCH_LIFECYCLE_MODEL_VERSION,
      ],
    );
  }

  const seededGroups = Array.from({ length: GROUP_COUNT }, (_, i) => makeGroupValue(i));
  await pg.adminPool.query(
    `INSERT INTO ha_projection_values(tenant_id, project_id, policy_epoch, readers, model, entity_id, owner_id, workspace_revision, value)
     SELECT $1, $2, $3,
       CASE
         WHEN (item->>'idx')::int = 1 THEN ARRAY['bob']::text[]
         WHEN (item->>'idx')::int = 2 THEN ARRAY['alice']::text[]
         ELSE ARRAY['alice','bob']::text[]
       END,
       'dispatch-lifecycle-group',
       item->>'groupId',
       '',
       1,
       item->>'value'
     FROM jsonb_array_elements($4::jsonb) AS item`,
    [
      TARGET_SCOPE.tenantId,
      TARGET_SCOPE.projectId,
      TARGET_SCOPE.policyEpoch,
      JSON.stringify(seededGroups.map((g, idx) => ({ idx, groupId: g.groupId, value: JSON.stringify(g.value) }))),
    ],
  );

  // Reader visibility cases:
  // idx 0: d={alice,bob}, g={alice,bob} -> visible to alice & bob
  // idx 1: d={alice}, g={bob} -> hidden to alice (group filtered) & hidden to bob (dispatch filtered)
  // idx 2: d={bob}, g={alice} -> hidden to alice (dispatch filtered) & hidden to bob (group filtered)
  await pg.adminPool.query(
    `INSERT INTO ha_projection_values(tenant_id, project_id, policy_epoch, readers, model, entity_id, owner_id, workspace_revision, value)
     SELECT $1, $2, $3,
       CASE
         WHEN (item->>'idx')::int = 1 THEN ARRAY['alice']::text[]
         WHEN (item->>'idx')::int = 2 THEN ARRAY['bob']::text[]
         ELSE ARRAY['alice','bob']::text[]
       END,
       'dispatch-lifecycle-dispatch',
       item->>'dispatchId',
       '',
       1,
       to_jsonb(item->>'groupId')::text
     FROM jsonb_array_elements($4::jsonb) AS item`,
    [
      TARGET_SCOPE.tenantId,
      TARGET_SCOPE.projectId,
      TARGET_SCOPE.policyEpoch,
      JSON.stringify(
        seededGroups.slice(0, DISPATCH_COUNT).map((g, idx) => ({ idx, dispatchId: g.dispatchId, groupId: g.groupId })),
      ),
    ],
  );

  // Other tenant rows with distinct ID to prove RLS tenant isolation.
  const otherItem = makeGroupValue(999);
  await pg.adminPool.query(
    `INSERT INTO ha_projection_values(tenant_id, project_id, policy_epoch, readers, model, entity_id, owner_id, workspace_revision, value)
     VALUES
       ($1, $2, $3, '{alice,bob}', 'dispatch-lifecycle-group', 'group-other-0', '', 1, $4),
       ($1, $2, $3, '{alice,bob}', 'dispatch-lifecycle-dispatch', 'dispatch-other-0', '', 1, '"group-other-0"')`,
    [OTHER_SCOPE.tenantId, OTHER_SCOPE.projectId, OTHER_SCOPE.policyEpoch, JSON.stringify(otherItem.value)],
  );
  await pg.adminPool.query("ANALYZE ha_projection_values");

  // Negative control 2: keep the exact target rows and TARGET_SCOPE SQL parameters constant,
  // and vary ONLY the transaction RLS claims on ha_runtime so SQL WHERE alone cannot explain 0 rows.
  const capturedQueries: CapturedQuery[] = [];
  const captureQueries = pgDispatchLifecycleQueries({
    pool: capturePointReadSql(pg.pool, capturedQueries),
    scope: { ...TARGET_SCOPE, readers: ["alice"] },
    repoId: REPO_ID,
  });
  const baselineTargetRead = await captureQueries.readDispatchLifecycle({
    by: "dispatch",
    dispatchIds: ["dispatch-0000", "dispatch-0005"],
  });
  assert.equal(baselineTargetRead.status, "ready");
  assert.deepEqual(
    baselineTargetRead.rows.map((r) => r.attempt.dispatchId),
    ["dispatch-0000", "dispatch-0005"],
  );
  assert.equal(capturedQueries.length, 1, "expected exactly one captured readDispatchPointRows query");
  const pointQuery = capturedQueries[0]!;
  assert.equal(pointQuery.params[0], TARGET_SCOPE.tenantId);
  assert.equal(pointQuery.params[1], TARGET_SCOPE.projectId);
  assert.equal(pointQuery.params[2], TARGET_SCOPE.policyEpoch);
  assert.deepEqual(pointQuery.params[5], ["dispatch-0000", "dispatch-0005"]);

  const runPointQueryWithClaims = (pool: Pool, claims: PostgresScopeClaims) =>
    withPostgresTransaction(
      pool,
      async (client) =>
        (await client.query<{ entity_id: string; value: string | null }>(pointQuery.sql, pointQuery.params)).rows,
      claims,
      { isolationLevel: "repeatable read" },
    );

  // Positive control on ha_runtime: matching transaction claims return both target rows with group payloads.
  const matchedRows = await runPointQueryWithClaims(pg.pool, TARGET_SCOPE);
  assert.deepEqual(matchedRows.map((r) => r.entity_id).sort(), ["dispatch-0000", "dispatch-0005"]);
  assert.ok(
    matchedRows.every((r) => r.value !== null),
    "expected non-null group payload for matched TARGET_SCOPE claims",
  );

  // Superuser contrast: with the same SQL, same TARGET_SCOPE params, and mismatched OTHER_SCOPE claims,
  // superuser bypasses FORCE RLS and still sees both rows—proving SQL WHERE itself matches them.
  const superuserRows = await runPointQueryWithClaims(pg.adminPool, OTHER_SCOPE);
  assert.deepEqual(superuserRows.map((r) => r.entity_id).sort(), ["dispatch-0000", "dispatch-0005"]);

  // Negative controls on ha_runtime: same SQL and same TARGET_SCOPE params under mismatched claims return 0 rows.
  const mismatchedClaimsCases: ReadonlyArray<readonly [string, PostgresScopeClaims]> = [
    ["other-tenant-and-project", OTHER_SCOPE],
    ["wrong-tenant-only", { ...TARGET_SCOPE, tenantId: OTHER_SCOPE.tenantId }],
    ["wrong-project-only", { ...TARGET_SCOPE, projectId: OTHER_SCOPE.projectId }],
    ["wrong-policy-epoch-only", { ...TARGET_SCOPE, policyEpoch: TARGET_SCOPE.policyEpoch + 1 }],
  ];
  const deniedCounts: number[] = [];
  for (const [label, wrongClaims] of mismatchedClaimsCases) {
    const deniedRows = await runPointQueryWithClaims(pg.pool, wrongClaims);
    deniedCounts.push(deniedRows.length);
    assert.deepEqual(
      deniedRows,
      [],
      `ha_runtime FORCE RLS must reject TARGET_SCOPE SQL params when transaction claims have ${label}`,
    );
  }
  t.diagnostic(
    `RLS_NEGATIVE_CONTROL matchedRows=${matchedRows.length}, superuserWithOtherClaimsRows=${superuserRows.length}, deniedClaimsCounts=${deniedCounts.join("/")}`,
  );

  // Functional parity: empty, duplicates, missing, reader filters on BOTH d and g.
  const aliceQueries = pgDispatchLifecycleQueries({
    pool: pg.pool,
    scope: { ...TARGET_SCOPE, readers: ["alice"] },
    repoId: REPO_ID,
  });
  const emptyRead = await aliceQueries.readDispatchLifecycle({ by: "dispatch", dispatchIds: [] });
  assert.equal(emptyRead.status, "ready");
  assert.deepEqual(emptyRead.rows, []);

  const parityRead = await aliceQueries.readDispatchLifecycle({
    by: "dispatch",
    dispatchIds: ["dispatch-0003", "dispatch-0001", "dispatch-0002", "missing-id", "dispatch-0000", "dispatch-0003"],
  });
  assert.equal(parityRead.status, "ready");
  assert.deepEqual(
    parityRead.rows.map((r) => r.attempt.dispatchId),
    ["dispatch-0003", "dispatch-0000", "dispatch-0003"],
  );

  // Unrestricted readers sees idx 1 & idx 2 as well.
  const allReadersQueries = pgDispatchLifecycleQueries({
    pool: pg.pool,
    scope: { ...TARGET_SCOPE, readers: [] },
    repoId: REPO_ID,
  });
  const unrestrictedRead = await allReadersQueries.readDispatchLifecycle({
    by: "dispatch",
    dispatchIds: ["dispatch-0001", "dispatch-0002", "dispatch-other-0"],
  });
  assert.equal(unrestrictedRead.status, "ready");
  assert.deepEqual(
    unrestrictedRead.rows.map((r) => r.attempt.dispatchId),
    ["dispatch-0001", "dispatch-0002"],
  );

  // EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) plan verification for 1-row, 30-row, and 100-row batches.
  const plans: Array<{ sql: string; plan: unknown }> = [];
  const tracedPool = tracedPgReads(pg.pool, plans, (sql) => sql.includes("ha_read_index_json"));
  const tracedQueries = pgDispatchLifecycleQueries({
    pool: tracedPool,
    scope: { ...TARGET_SCOPE, readers: ["alice"] },
    repoId: REPO_ID,
  });

  const batch1 = ["dispatch-0010"];
  const batch30 = Array.from({ length: 30 }, (_, i) => `dispatch-${String(i + 10).padStart(4, "0")}`);
  const batch100 = Array.from({ length: 100 }, (_, i) => `dispatch-${String(i + 10).padStart(4, "0")}`);

  for (const [label, ids] of [
    ["batch-1", batch1],
    ["batch-30", batch30],
    ["batch-100", batch100],
  ] as const) {
    plans.length = 0;
    const res = await tracedQueries.readDispatchLifecycle(
      ids.length === 100 ? { by: "dispatch-batch", dispatchIds: ids } : { by: "dispatch", dispatchIds: ids },
    );
    assert.equal(res.status, "ready");
    assert.equal(res.rows.length, ids.length);
    assert.equal(plans.length, 1, `${label}: expected exactly one readDispatchPointRows query`);

    const rootPlan = (plans[0]!.plan as Array<{ Plan: Record<string, unknown>; "Execution Time": number }>)[0]!;
    const nodes = explainNodes(rootPlan.Plan);

    // Must never Seq Scan or Hash Join over ha_projection_values.
    const seqScans = nodes.filter(
      (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "ha_projection_values",
    );
    assert.equal(seqScans.length, 0, `${label}: unexpected Seq Scan: ${JSON.stringify(seqScans)}`);

    const hashJoins = nodes.filter((n) => n["Node Type"] === "Hash Join" || n["Node Type"] === "Hash");
    assert.equal(hashJoins.length, 0, `${label}: unexpected Hash Join: ${JSON.stringify(hashJoins)}`);

    // Group lookup node (Alias === "g") must be an Index Scan / Index Only Scan with entity_id in Index Cond and 0 rows removed by filter.
    const groupNodes = nodes.filter((n) => n["Relation Name"] === "ha_projection_values" && n["Alias"] === "g");
    assert.equal(groupNodes.length, 1, `${label}: expected one group scan node`);
    const groupNode = groupNodes[0]!;
    assert.ok(
      groupNode["Node Type"] === "Index Scan" || groupNode["Node Type"] === "Index Only Scan",
      `${label}: expected Index Scan on g, got ${String(groupNode["Node Type"])}`,
    );
    assert.match(
      String(groupNode["Index Cond"] ?? ""),
      /entity_id\s*=/u,
      `${label}: entity_id missing from Index Cond on g: ${String(groupNode["Index Cond"])}`,
    );
    assert.doesNotMatch(
      String(groupNode["Index Cond"] ?? ""),
      /ha_read_index_json/u,
      `${label}: non-leakproof ha_read_index_json must not appear inside g Index Cond (PG 17 FORCE RLS blocks pushdown): ${String(groupNode["Index Cond"])}`,
    );
    assert.doesNotMatch(
      String(groupNode["Filter"] ?? ""),
      /ha_read_index_json/u,
      `${label}: non-leakproof ha_read_index_json must not appear inside g Filter: ${String(groupNode["Filter"])}`,
    );
    assert.equal(
      Number(groupNode["Rows Removed by Filter"] ?? 0),
      0,
      `${label}: expected 0 Rows Removed by Filter on g, got ${String(groupNode["Rows Removed by Filter"])}`,
    );

    const totalRowsVisited = pgTableRowsVisited([rootPlan.Plan], "ha_projection_values");
    t.diagnostic(
      `RLS_PLAN ${label}: executionMs=${rootPlan["Execution Time"]}, totalRowsVisited=${totalRowsVisited}, groupLoops=${String(groupNode["Actual Loops"])}, groupIndexCond=${String(groupNode["Index Cond"])}`,
    );
    assert.ok(
      totalRowsVisited <= ids.length * 2 + 2,
      `${label}: scanned ${totalRowsVisited} rows (expected <= ${ids.length * 2 + 2} for ${ids.length} dispatches out of ${GROUP_COUNT} groups)`,
    );
  }
});
