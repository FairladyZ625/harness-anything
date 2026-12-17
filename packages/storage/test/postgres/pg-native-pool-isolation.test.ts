// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool, withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgReadSessionPool } from "../../src/pg/pg-read-savepoint.ts";

function fakePool() {
  const queries: { sql: string; values?: readonly unknown[] }[] = [];
  const releases: Array<Error | undefined> = [];
  const listeners = new Map<string, Set<(payload: { readonly routine?: string }) => void>>();
  let failCommit: Error | undefined;
  let noticeOnCommit = false;
  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      queries.push({ sql, values });
      if (sql === "COMMIT" && failCommit) throw failCommit;
      if (sql === "COMMIT" && noticeOnCommit) {
        for (const listener of listeners.get("notice") ?? []) listener({ routine: "SyncRepWaitForLSN" });
      }
      return { rows: [] };
    },
    release(error?: Error) {
      releases.push(error);
    },
    on(event: string, listener: (payload: { readonly routine?: string }) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return client;
    },
    removeListener(event: string, listener: (payload: { readonly routine?: string }) => void) {
      listeners.get(event)?.delete(listener);
      return client;
    },
  };
  return {
    pool: { connect: async () => client as unknown as PoolClient } as unknown as Pool,
    client: client as unknown as PoolClient,
    queries,
    releases,
    setFailCommit(error: Error | undefined) {
      failCommit = error;
    },
    setNoticeOnCommit(enabled: boolean) {
      noticeOnCommit = enabled;
    },
  };
}

const claimsFor = (tenantId: string) => ({ tenantId, projectId: "project", policyEpoch: 1 });

test("one pool alternates tenant claims with transaction-local set_config", async () => {
  const fake = fakePool();
  await withPostgresTransaction(fake.pool, async () => "a", claimsFor("tenant-a"));
  await withPostgresTransaction(fake.pool, async () => "b", claimsFor("tenant-b"));
  const claimSql = fake.queries.filter((query) => query.sql.includes("set_config"));
  assert.equal(claimSql.length, 2);
  for (const query of claimSql) assert.match(query.sql, /set_config\(\$1, \$2, true\).*set_config\(\$5, \$6, true\)/u);
  assert.deepEqual(claimSql[0]?.values, [
    "ha.tenant_id",
    "tenant-a",
    "ha.project_id",
    "project",
    "ha.policy_epoch",
    "1",
  ]);
  assert.deepEqual(claimSql[1]?.values, [
    "ha.tenant_id",
    "tenant-b",
    "ha.project_id",
    "project",
    "ha.policy_epoch",
    "1",
  ]);
  assert.deepEqual(fake.releases, [undefined, undefined]);
});

test("a COMMIT failure destroys the connection instead of returning it to the pool", async () => {
  const fake = fakePool();
  const failure = Object.assign(new Error("sync_replication_unconfirmed"), { code: "publication_indeterminate" });
  fake.setFailCommit(failure);
  await assert.rejects(
    withPostgresTransaction(fake.pool, async () => "committed", claimsFor("tenant-a")),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(fake.releases, [failure]);
});

test("an interrupted SyncRep wait destroys the connection", async () => {
  const fake = fakePool();
  fake.setNoticeOnCommit(true);
  await assert.rejects(
    withPostgresTransaction(fake.pool, async () => "committed", claimsFor("tenant-a")),
    {
      code: "sync_rep_wait_canceled",
    },
  );
  assert.equal(fake.releases.length, 1);
  assert.equal(fake.releases[0]?.code, "sync_rep_wait_canceled");
});

test("createPostgresPool strips statement_timeout from Pool options and enforces it transaction-locally", async () => {
  const pool = createPostgresPool("postgres://127.0.0.1:1/harness", { statement_timeout: 5000, max: 2 });
  const fake = fakePool();
  try {
    assert.equal(pool.options.statement_timeout, undefined);
    assert.equal("statement_timeout" in pool.options, false);
    pool.connect = (async () => fake.client) as typeof pool.connect;

    await withPostgresTransaction(pool, async (client) => {
      await client.query("SELECT 1");
    });
    assert.deepEqual(
      fake.queries.map((q) => ({ sql: q.sql, values: q.values })),
      [
        { sql: "BEGIN", values: undefined },
        { sql: "SELECT set_config('statement_timeout', $1, true)", values: ["5000"] },
        { sql: "SELECT 1", values: undefined },
        { sql: "COMMIT", values: undefined },
      ],
    );

    fake.queries.length = 0;
    await withPostgresTransaction(
      pool,
      async (client) => {
        await client.query("SELECT 2");
      },
      claimsFor("tenant-timeout"),
    );
    const claimAndTimeout = fake.queries.filter((q) => q.sql.includes("set_config"));
    assert.equal(claimAndTimeout.length, 1);
    assert.match(
      claimAndTimeout[0]!.sql,
      /set_config\(\$1, \$2, true\).*set_config\(\$5, \$6, true\), set_config\('statement_timeout', \$7, true\)/u,
    );
    assert.deepEqual(claimAndTimeout[0]!.values, [
      "ha.tenant_id",
      "tenant-timeout",
      "ha.project_id",
      "project",
      "ha.policy_epoch",
      "1",
      "5000",
    ]);
  } finally {
    await pool.end();
  }
});

test("non-positive, omitted, and non-finite statement_timeout emit zero statement_timeout SQL", async () => {
  for (const timeout of [undefined, false, 0, -100, Number.NaN, Number.POSITIVE_INFINITY] as const) {
    const pool = createPostgresPool("postgres://127.0.0.1:1/harness", {
      max: 2,
      ...(timeout === undefined ? {} : { statement_timeout: timeout }),
    });
    const fake = fakePool();
    try {
      assert.equal(pool.options.statement_timeout, undefined);
      pool.connect = (async () => fake.client) as typeof pool.connect;
      await withPostgresTransaction(pool, async (client) => {
        await client.query("SELECT 1");
      });
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query("SELECT 2");
        },
        claimsFor("tenant-zero"),
      );
      assert.equal(
        fake.queries.some((q) => q.sql.includes("statement_timeout")),
        false,
        `unexpected statement_timeout SQL for timeout=${String(timeout)}`,
      );
    } finally {
      await pool.end();
    }
  }
});

test("wrapped sessionPool enforces client statement_timeout while borrowed savepoints preserve outer timeout", async () => {
  const shared = createPostgresPool("postgres://127.0.0.1:1/harness", { statement_timeout: 2500, max: 2 });
  const fake = fakePool();
  try {
    shared.emit("connect", fake.client);
    const wrappedPool = { connect: async () => fake.client } as unknown as Pool;

    await withPostgresTransaction(
      wrappedPool,
      async (owner) => {
        const innerPool = pgReadSessionPool(() => owner);
        await withPostgresTransaction(
          innerPool,
          async (inner) => {
            await inner.query("SELECT 1");
          },
          claimsFor("tenant-inner"),
        );
      },
      claimsFor("tenant-outer"),
    );

    const timeoutConfigs = fake.queries.filter((q) => q.sql.includes("statement_timeout"));
    assert.equal(timeoutConfigs.length, 1);
    assert.deepEqual(timeoutConfigs[0]!.values?.at(-1), "2500");
    assert.equal(
      fake.queries.filter((q) => q.sql.includes("set_config")).length,
      2,
      "inner scope change sets claims without overwriting outer statement_timeout",
    );
  } finally {
    await shared.end();
  }
});
