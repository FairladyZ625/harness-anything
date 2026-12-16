// harness-test-tier: integration
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import test from "node:test";
import {
  createPgTaskQueryReader,
  withPgReadSnapshot,
  withStorageWriteRequest,
} from "../../src/pg/pg-task-query-reader.ts";
import { pgReadSessionPool } from "../../src/pg/pg-read-savepoint.ts";
import { makePgCanonicalEventStore } from "../../src/postgres/pg-canonical-event-store.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { bundle, eventAt } from "../store/task-event-store.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

test("a writer snapshot ends before an isolated append, failed query, scope switch or slot release", async (t) => {
  const pg = await pgRuntimeFixture();
  const repoId = "writer-snapshot",
    scope = { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: ["reader"] },
    options = { repoId, scope, connectionString: pg.connectionString, requireRuntimeRole: true },
    storage = { backend: "postgres" as const, scope, materialize: false, connectionString: pg.connectionString },
    writer = makePgCanonicalEventStore({ storage, repoId }),
    // The host commit runs in a different isolate, without the caller's read context.
    remoteAppend = AsyncResource.bind(writer.append),
    store = makePgCanonicalEventStore({
      storage,
      repoId,
      canonicalWriter: {
        append: remoteAppend,
        appendRejection: writer.appendRejection!,
        pruneReplicationLog: writer.pruneReplicationLog,
      },
    }),
    reader = createPgTaskQueryReader(options),
    cut = () => reader.readOne("readCut", []),
    state = new Int32Array(new SharedArrayBuffer(12)),
    visible = (revision: number) => ({ status: "ready", sourceRevision: revision, watermark: revision });
  t.after(async () => {
    reader.close();
    await store.drain();
    await writer.drain();
    await pg.pool.end();
    await pg.close();
  });
  state[2] = 1;
  const escaped = reader.withSession((q) => q);
  const detached = await withStorageWriteRequest(
    { state, id: 1 },
    async () => {
      assert.deepEqual(cut(), visible(0));
      assert.throws(() => escaped.readCut(), /active reader session/u);
      store.append(bundle(eventAt(1)));
      assert.deepEqual(cut(), visible(1));
      assert.equal(reader.readOne("readTaskExists", [eventAt(1).taskId]), true);
      assert.throws(() => reader.readOne("readRuntimeSession", ["invalid\0id"]), { code: "22021" });
      assert.deepEqual(cut(), visible(1));
      for (const change of [{ tenantId: "other" }, { projectId: "other" }, { policyEpoch: 2 }]) {
        const hidden = createPgTaskQueryReader({ ...options, scope: { ...scope, ...change } });
        try {
          assert.deepEqual(hidden.readOne("readCut", []), visible(0));
          assert.equal(hidden.readOne("readTaskExists", [eventAt(1).taskId]), false);
          assert.deepEqual(cut(), visible(1));
        } finally {
          hidden.close();
        }
      }
      const denied = createPgTaskQueryReader({ ...options, scope: { ...scope, readers: ["different"] } });
      try {
        assert.deepEqual(cut(), visible(1));
        assert.throws(() => denied.readOne("readCut", []), /exceeds ledger head/u);
        assert.equal(store.readHead()?.revision, 1);
      } finally {
        denied.close();
      }
      const sibling = createPgTaskQueryReader({ ...options, repoId: "sibling" });
      try {
        assert.equal(sibling.executeCanonical({ operation: "head" }), null);
        assert.deepEqual(cut(), visible(1));
      } finally {
        sibling.close();
      }
      return AsyncResource.bind(cut);
    },
    repoId,
  );
  // The same endpoint can be used by a sibling async resource while a turn is suspended.
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const suspended = withStorageWriteRequest(
    { state, id: 1 },
    async () => {
      assert.deepEqual(cut(), visible(1));
      entered.resolve();
      await resume.promise;
      assert.equal(store.readHead()?.revision, 1);
      assert.deepEqual(cut(), visible(1));
    },
    repoId,
  );
  await entered.promise;
  try {
    assert.deepEqual(cut(), visible(1));
  } finally {
    resume.resolve();
    await suspended;
  }
  state[2] = 2;
  await assert.rejects(
    withStorageWriteRequest(
      { state, id: 2 },
      async () => {
        assert.equal(store.readHead()?.revision, 1);
        throw new Error("abort writer turn");
      },
      repoId,
    ),
    /abort writer turn/u,
  );
  remoteAppend(bundle(eventAt(2)));
  assert.deepEqual(detached(), visible(2));
  assert.equal(
    withPgReadSnapshot(repoId, () => store.readHead()?.revision),
    2,
  );
  await assert.rejects(
    withStorageWriteRequest(
      { state, id: 2 },
      async () => {
        assert.deepEqual(cut(), visible(2));
        state[2] = 3;
      },
      repoId,
    ),
    { code: "write_request_stale" },
  );
  assert.deepEqual(cut(), visible(2));
  const idle = await pg.adminPool.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'",
  );
  assert.equal(idle.rows[0].n, 0);
});

test("borrowed claims switch only inside the savepoint and reset after SQL failure", async (t) => {
  const pg = await pgRuntimeFixture();
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  const claims = { tenantId: "a", projectId: "project", policyEpoch: 1 },
    sql = "SELECT current_setting('ha.tenant_id', true) AS tenant";
  await withPostgresTransaction(
    pg.pool,
    async (client) => {
      const loan = pgReadSessionPool(() => client);
      for (const tenantId of ["a", "b"]) {
        await assert.rejects(
          withPostgresTransaction(
            loan,
            async (nested) => {
              assert.equal((await nested.query(sql)).rows[0].tenant, tenantId);
              await nested.query("SELECT 1/0");
            },
            { ...claims, tenantId },
          ),
          { code: "22012" },
        );
        assert.equal((await client.query(sql)).rows[0].tenant, "a");
      }
    },
    claims,
  );
  assert.ok(!(await pg.pool.query(sql)).rows[0].tenant);
});
