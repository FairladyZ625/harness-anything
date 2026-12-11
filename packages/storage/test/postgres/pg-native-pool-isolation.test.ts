// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";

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
