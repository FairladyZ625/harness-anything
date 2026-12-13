// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { MessageChannel, type Worker } from "node:worker_threads";
import type { Pool } from "pg";
import { openPgQueryEndpoint } from "../../src/pg/pg-query-host.ts";
import { startPgQuerySession } from "../../src/pg/pg-task-query-worker.ts";

test(
  "closing a standalone query endpoint drains its active operation before returning the client",
  { timeout: 5_000 },
  async () => {
    let unblock!: () => void, observed!: () => void;
    const blocked = new Promise<void>((resolve) => {
        unblock = resolve;
      }),
      reached = new Promise<void>((resolve) => {
        observed = resolve;
      });
    let checkedOut = false,
      releases = 0,
      waiting = false;
    const client = Object.assign(new EventEmitter(), {
      async query(sql: string, values?: readonly unknown[]) {
        assert.equal(checkedOut, true, "an unfinished operation used a returned pool client");
        if (sql === "SHOW synchronous_commit") return { rows: [{ synchronous_commit: "on" }], rowCount: 1 };
        if (sql === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "off" }], rowCount: 1 };
        if (sql.includes("SELECT backfill_cursor,backfill_complete FROM ha_relation_cycle_count"))
          return { rows: [{ backfill_cursor: null, backfill_complete: true }], rowCount: 1 };
        if (/^\s*SELECT value FROM ha_projection_values/u.test(sql) && values?.[3] === "runtime-session" && !waiting) {
          waiting = true;
          observed();
          await blocked;
        }
        return { rows: [], rowCount: 0 };
      },
      release() {
        assert.equal(checkedOut, true);
        checkedOut = false;
        releases++;
      },
    });
    const pool = {
        connect: async () => {
          assert.equal(checkedOut, false);
          checkedOut = true;
          return client;
        },
      } as unknown as Pool,
      { port1, port2 } = new MessageChannel(),
      startup = once(port1, "message"),
      session = startPgQuerySession(
        {
          repoId: "drain",
          path: "test",
          scope: { tenantId: "drain", projectId: "drain", policyEpoch: 1 },
          ready: new Int32Array(new SharedArrayBuffer(12)),
          state: new Int32Array(new SharedArrayBuffer(12)),
          requestPort: port2,
          responsePort: port2,
        },
        pool,
        null,
        { ownsPools: false },
      );
    try {
      const [ready] = await startup;
      assert.equal(ready.error, undefined);
      const begin = once(port1, "message");
      port1.postMessage({ id: 1, op: "begin" });
      await begin;
      const result = once(port1, "message");
      port1.postMessage({ id: 2, op: "query", method: "readRuntimeSession", args: ["session"] });
      await reached;
      let closed = false;
      const closing = session.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(closed, false, "close returned while its query still owned the connection");
      assert.equal(releases, 3, "only initialization and standalone maintenance have released clients");
      unblock();
      const [reply] = await result;
      assert.equal(reply.error, undefined);
      assert.equal(reply.result, null);
      await closing;
      assert.equal(releases, 4);
      assert.equal(checkedOut, false);
    } finally {
      unblock();
      await session.close();
      port1.close();
      port2.close();
    }
  },
);

// A cancellation must be decided by the transaction owner before COMMIT starts.
import { withPostgresTransaction, withPostgresCommitGuard } from "../../src/postgres/transaction.ts";

test("C6a: cancellation winning before the final SQL returns prevents COMMIT", { timeout: 5000 }, async () => {
  const state = new Int32Array(new SharedArrayBuffer(12));
  let arm = false,
    commitCalls = 0,
    rollbackCalls = 0;
  const reached = Promise.withResolvers<void>(),
    released = Promise.withResolvers<void>();
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      if (sql === "SHOW synchronous_commit") return { rows: [{ synchronous_commit: "on" }], rowCount: 1 };
      if (sql.includes("SELECT backfill_cursor,backfill_complete FROM ha_relation_cycle_count")) {
        if (arm) {
          reached.resolve();
          await released.promise;
        }
        return { rows: [{ backfill_cursor: null, backfill_complete: true }], rowCount: 1 };
      }
      if (arm && sql === "COMMIT") commitCalls++;
      if (arm && sql === "ROLLBACK") rollbackCalls++;
      return { rows: [], rowCount: 0 };
    },
    release() {},
  });
  const pool = { connect: async () => client } as unknown as Pool;
  const { port1, port2 } = new MessageChannel();
  const startup = once(port1, "message");
  const session = startPgQuerySession(
    {
      repoId: "cas-baseline",
      path: "test",
      scope: { tenantId: "cas", projectId: "cas", policyEpoch: 1 },
      ready: new Int32Array(new SharedArrayBuffer(12)),
      state,
      requestPort: port2,
      responsePort: port2,
    },
    pool,
    null,
    { ownsPools: false },
  );
  try {
    const [ready] = await startup;
    assert.equal(ready.error, undefined);
    arm = true;
    Atomics.store(state, 2, 1);
    const response = once(port1, "message");
    port1.postMessage({ id: 1, op: "relation-cycle-maintenance" });
    await reached.promise;
    const cancelPrevious = Atomics.compareExchange(state, 1, 0, -1);
    assert.equal(cancelPrevious, 0);
    released.resolve();
    const [reply] = await response;
    console.log("S2_C6A", JSON.stringify({ cancelPrevious, state: [...state], commitCalls, rollbackCalls, reply }));
    assert.equal(commitCalls, 0, "a successful pre-commit cancellation must exclude COMMIT");
    assert.equal(rollbackCalls, 1);
  } finally {
    released.resolve();
    await session.close();
    port1.close();
    port2.close();
  }
});

test("commit guard rejection remains a transaction-owner rollback", async () => {
  const queries: string[] = [];
  const aborted = Object.assign(new Error("pre-commit CAS lost"), { code: "write_aborted_pre_commit" });
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      queries.push(sql);

      return { rows: [], rowCount: 0 };
    },
    release() {},
  });
  const pool = { connect: async () => client } as unknown as Pool;
  await assert.rejects(
    withPostgresCommitGuard(
      async () => {
        throw aborted;
      },
      () => withPostgresTransaction(pool, async () => null),
    ),
    (error) => error === aborted,
  );
  console.log(
    "S2_COMMIT_OWNER",
    JSON.stringify({ queries, rollbackCalls: queries.filter((sql) => sql === "ROLLBACK").length }),
  );
  assert.equal(
    queries.filter((sql) => sql === "ROLLBACK").length,
    1,
    "CAS rejection must remain a pre-commit rollback path",
  );
});

test("PG startup shares concurrent checks and retries a failed role upgrade", async () => {
  const { pgQueryStartup } = await import("../../src/pg/pg-query-startup.ts");
  let durability = 0,
    audits = 0,
    scans = 0,
    roles = 0;
  const pool = {
    async connect() {
      return Object.assign(new EventEmitter(), {
        async query(sql: string) {
          if (sql === "SHOW synchronous_commit") {
            durability++;
            return { rows: [{ synchronous_commit: "on" }] };
          }
          if (sql.includes("AS unsafe FROM pg_roles")) {
            roles++;
            return { rows: [{ unsafe: true }] };
          }
          if (sql.includes("SELECT backfill_cursor,backfill_complete")) {
            audits++;
            return { rows: [{ backfill_complete: true, backfill_cursor: null }] };
          }
          if (sql.includes("reader_index_version=0")) scans++;
          return { rows: [], rowCount: 0 };
        },
        release() {},
      });
    },
  } as unknown as Pool;
  const startup = pgQueryStartup(pool, true, assert.fail);
  const scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: ["b", "a"] };
  await Promise.all(
    Array.from({ length: 18 }, async () => {
      await startup.verify(false, false);
      await startup.prepare(scope);
    }),
  );
  await startup.prepare({ ...scope, readers: ["a", "b"] });
  assert.deepEqual({ durability, audits, scans }, { durability: 1, audits: 1, scans: 1 });
  await startup.prepare({ ...scope, readers: ["b"] });
  assert.deepEqual({ audits, scans }, { audits: 2, scans: 1 });
  await startup.prepare({ ...scope, policyEpoch: 2 });
  assert.deepEqual({ audits, scans }, { audits: 3, scans: 2 });
  for (let i = 0; i < 2; i++) await assert.rejects(startup.verify(true, false), { code: "pg_runtime_role_unsafe" });
  assert.equal(roles, 2);
  await startup.close();
});

test("pg query host names its background worker", { timeout: 5_000 }, async (t) => {
  const spawned: Worker[] = [];
  const workerCreated = new Promise<Worker>((resolve) => {
    const onWorker = (worker: Worker) => {
      spawned.push(worker);
      if (worker.threadName === "pg-query-host") {
        process.off("worker", onWorker);
        resolve(worker);
      }
    };
    process.on("worker", onWorker);
    t.after(() => process.off("worker", onWorker));
  });
  t.after(async () => {
    await Promise.all(spawned.map((worker) => worker.terminate()));
  });
  const requestChannel = new MessageChannel();
  const responseChannel = new MessageChannel();
  const endpoint = openPgQueryEndpoint(
    {
      connectionString: "postgres://127.0.0.1:1/nonexistent",
      statementTimeoutMs: 100,
    },
    "test",
    new Int32Array(new SharedArrayBuffer(12)),
    new Int32Array(new SharedArrayBuffer(12)),
    requestChannel.port2,
    responseChannel.port2,
  );
  const worker = await workerCreated;
  endpoint.terminate();
  requestChannel.port1.close();
  responseChannel.port1.close();
  assert.equal(worker.threadName, "pg-query-host");
});
