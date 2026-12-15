import assert from "node:assert/strict";
import type { Pool } from "pg";
import { canonicalEventWritePlan } from "../../src/store/task-event-store.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { pgReplicationPage } from "../../src/postgres/pg-replication.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import type { PostgresEventStoreScope } from "../../src/postgres/pg-event-store.ts";
import { requested, runtimeEvent, started } from "../store/dispatch-lifecycle.fixtures.ts";
import { bundle, eventAt } from "../store/task-event-store.fixtures.ts";
import { pgTableRowsVisited, tracedPgReads } from "./pg-explain.fixture.ts";

export async function assertReceiptCost(pool: Pool, admin: Pool, scope: PostgresEventStoreScope) {
  const repoId = "receipt-cost",
    fence = { repoId, holderId: "writer", epoch: 1 },
    statements: string[] = [],
    plans: unknown[] = [],
    traced = tracedPgReads(pool, plans, (sql) => {
      statements.push(sql);
      return sql.includes("FROM ha_command_outcomes") && sql.includes("replication_sequence") && sql.includes("$5");
    }),
    { eventStore, projection } = createPgStorageBackend({ pool: traced, repoId, scope, admitLiveRelationCycles: true }),
    outcome = (opId: string) => eventStore.execute({ operation: "outcome", opId }),
    entry = (event: ReturnType<typeof runtimeEvent>, revision: number) => {
      const value = { ...event, workspaceRevision: revision };
      return { event: value, plan: canonicalEventWritePlan(value, "agent-runtime/v1", value.opId), blobs: [] };
    };
  const first = entry(requested("dispatch-cost", "session-cost"), 1),
    last = entry(started("session-cost"), 2);
  await eventStore.append({ ...last, preceding: [first] }, 0, fence);
  // Same tenant, repo, policy and confirmed sequence. An array-membership scan cannot prune this history.
  await admin.query(
    `INSERT INTO ha_command_outcomes
      (tenant_id,project_id,repo_id,op_id,status,intent_digest,intent_summary,rejection_code,recorded_at,
       member_op_ids,readers,policy_epoch,replication_sequence)
     SELECT $1,$2,$3,'reject-'||i,'rejected','digest','unrelated','denied',now(),'{}',$4,$5,1
     FROM generate_series(1,40000) i`,
    [scope.tenantId, scope.projectId, repoId, scope.readers, scope.policyEpoch],
  );
  await admin.query("ANALYZE ha_command_outcomes");
  const beat = entry(
    runtimeEvent("runtime_session_liveness_changed", { runtimeSessionId: "session-cost", liveness: "unknown" }),
    3,
  );
  const value = eventAt(4),
    task = bundle(value);
  const setupCounts: number[] = [];
  for (const candidate of [beat, task]) {
    statements.length = 0;
    const start = performance.now();
    await eventStore.append(candidate, candidate.event.workspaceRevision - 1, fence);
    const elapsed = performance.now() - start;
    const setup = statements.filter((sql) => /synchronous_commit|statement_timeout|transaction_timeout/u.test(sql));
    setupCounts.push(setup.length);
    console.log(
      "PG_TURN",
      candidate.event.type,
      statements.length,
      elapsed,
      statements.map((sql) => sql.trim().split(/\s+/u)[0] + ":" + (sql.match(/\bha_[a-z_]+/u)?.[0] ?? "-")).join(" "),
    );
    const begin = performance.now();
    const accepted = await outcome(candidate.event.opId);
    console.log("PG_RECEIPT", candidate.event.type, performance.now() - begin);
    assert.deepEqual(accepted, {
      opId: candidate.event.opId,
      status: "accepted_durable",
      memberOpIds: [candidate.event.opId],
      firstRevision: candidate.event.workspaceRevision,
      lastRevision: candidate.event.workspaceRevision,
      recordedAt: (accepted as { recordedAt: string }).recordedAt,
    });
  }
  assert.deepEqual(await outcome(first.event.opId), await outcome(last.event.opId));
  assert.equal(((await outcome(first.event.opId)) as { opId: string }).opId, last.event.opId);
  assert.equal(((await outcome("reject-1")) as { status: string }).status, "rejected");
  assert.equal(await outcome("missing"), null);
  assert.equal((await projection.readCut()).watermark, 4);
  assert.equal((await projection.readRuntimeSession("session-cost"))?.liveness, "unknown");
  assert.equal((await projection.readSnapshot(value.taskId))?.task?.taskId, value.taskId);
  const history = (await admin.query("SELECT replication_history FROM ha_repo_heads WHERE repo_id=$1", [repoId]))
    .rows[0].replication_history;
  const page = await withPostgresTransaction(
    pool,
    (client) => pgReplicationPage(client, scope, repoId, { history, sequence: 1, revision: 2 }, 10),
    scope,
  );
  assert.deepEqual(
    page.commits.map((c) => [c.position.sequence, c.outcome?.opId, c.events[0]?.opId]),
    [
      [2, beat.event.opId, beat.event.opId],
      [3, task.event.opId, task.event.opId],
    ],
  );
  assert.equal(page.done, true);
  const warm = createPgStorageBackend({ pool, scope, repoId }).eventStore;
  const times = [];
  for (let index = 0; index < 20; index++) {
    const start = performance.now();
    await warm.execute({ operation: "outcome", opId: beat.event.opId });
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log("PG_WARM_RECEIPT_MS", times[9], times[18], times[19]);
  // A direct rejection and membership can name the same operation. The earliest
  // confirmed receipt must win; a speculative or legacy row cannot mask it.
  await admin.query(
    `UPDATE ha_command_outcomes SET op_id=$1,recorded_at='2000-01-01',replication_sequence=NULL
    WHERE repo_id=$2 AND op_id='reject-1'`,
    [first.event.opId, repoId],
  );
  const readFirst = () => warm.execute({ operation: "outcome", opId: first.event.opId });
  const member = await readFirst();
  assert.equal((member as { opId: string }).opId, last.event.opId);
  for (const sequence of [4, 1]) {
    await admin.query("UPDATE ha_command_outcomes SET replication_sequence=$1 WHERE repo_id=$2 AND op_id=$3", [
      sequence,
      repoId,
      first.event.opId,
    ]);
    const result = await readFirst();
    if (sequence === 4) assert.deepEqual(result, member);
    else assert.equal((result as { status: string }).status, "rejected");
  }
  const visits = plans.map((plan) => pgTableRowsVisited([plan], "ha_command_outcomes"));
  console.log("PG_OUTCOME_COST", { visits, setupCounts });
  assert.equal(plans.length, 7);
  assert.ok(
    visits.every((count) => count <= 2),
    JSON.stringify(visits),
  );
  assert.deepEqual(setupCounts, [1, 1]);
}
