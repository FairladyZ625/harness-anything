// harness-test-tier: integration
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { createPgTaskQueryReader, type PgTaskQueryReader } from "../../src/pg/pg-task-query-reader.ts";
import { ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS } from "../../src/postgres/event-ledger-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";

test("18 overlapping PG snapshots share one worker and drain on last close", { timeout: 120_000 }, async (t) => {
  const fixture = await startManagedPostgresFixture(),
    pool = fixture.adminPool,
    options = {
      connectionString: `postgres://postgres@127.0.0.1:${fixture.port}/postgres?application_name=multiplex`,
      scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
      repoId: "multiplex",
    };
  t.after(() => fixture.close());
  await withPostgresTransaction(pool, async (client) => {
    for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(statement);
    await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
  });
  const readers: PgTaskQueryReader[] = [],
    workers: Worker[] = [];
  const observe = (worker: Worker) => workers.push(worker);
  process.on("worker", observe);
  t.after(() => process.off("worker", observe));
  const rss = process.memoryUsage.rss(),
    start = performance.now(),
    times: number[] = [];
  try {
    for (let i = 0; i < 18; i++) {
      const before = performance.now();
      readers.push(createPgTaskQueryReader(options));
      times.push(performance.now() - before);
    }
    const elapsed = performance.now() - start,
      rssDelta = process.memoryUsage.rss() - rss;
    await setImmediate();
    const stats = await Promise.all(workers.map((worker) => worker.getHeapStatistics()));
    times.sort((a, b) => a - b);
    console.log(
      "PG_MULTIPLEX",
      JSON.stringify({
        workers: workers.length,
        elapsed,
        p50: times[8],
        p95: times[17],
        rssDelta,
        heap: stats.reduce((n, entry) => n + entry.used_heap_size, 0),
      }),
    );
    assert.equal(workers.length, 1);
    function overlap(i: number): void {
      if (i === readers.length) return;
      readers[i]!.withSession((queries) => {
        const cut = queries.readCut();
        overlap(i + 1);
        assert.deepEqual(queries.readCut(), cut);
      });
    }
    overlap(0);
    assert.throws(() => createPgTaskQueryReader({ ...options, repoId: "" }), /requires repo/);
    assert.throws(() => createPgTaskQueryReader({ ...options, requireRuntimeRole: true }), {
      code: "pg_runtime_role_unsafe",
    });
    await setImmediate();
    assert.equal(workers.length, 1);
    assert.equal(readers[0]!.maintainRelationCycleAuditPage().done, true);
    await pool.query(
      "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch,readers) VALUES ('t','p','multiplex',1,'{}') ON CONFLICT DO NOTHING",
    );
    const clients = ["write", "replicate", "read"].map(
      (mode) =>
        new Worker(new URL("./pg-multiplex-client.fixture.ts", import.meta.url), { workerData: { options, mode } }),
    );
    const exited = clients.map((client) => once(client, "exit"));
    await Promise.all(clients.map((client) => once(client, "message")));
    const lag = monitorEventLoopDelay({ resolution: 5 });
    lag.enable();
    const results = clients.map((client) => once(client, "message"));
    for (const client of clients) client.postMessage("go");
    for (const [result] of await Promise.all(results)) assert.deepEqual(result, { hosts: 0, completed: 32 });
    lag.disable();
    console.log(
      "PG_MIXED",
      JSON.stringify({ operations: 96, mainP99Ms: lag.percentile(99) / 1e6, samples: lag.count }),
    );
    for (const [code] of await Promise.all(exited)) assert.equal(code, 0);
    assert.deepEqual(workers.slice(1), clients);
    const slow = createPgTaskQueryReader({ ...options, queryTimeoutMs: 250 });
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE ha_projection_meta IN ACCESS EXCLUSIVE MODE");
      assert.throws(() => slow.withSession((q) => q.readCut()), { code: "pg_query_worker_timeout" });
      assert.ok(slow.isClosed());
      // The lock stays in force through shutdown. A leaked backend would prevent pool.end().
      assert.equal((readers[0]!.replication("head") as { revision: number }).revision, 0);
      const exit = once(workers[0]!, "exit", { signal: AbortSignal.timeout(10_000) });
      for (const reader of readers) reader.close();
      assert.deepEqual(await exit, [0]);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      slow.close();
    }
  } finally {
    for (const reader of readers) reader.close();
  }
  assert.equal((await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name='multiplex'")).rowCount, 0);
});
