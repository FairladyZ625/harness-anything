// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { createTextDigestAccumulator } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { StorageMigrationError } from "../../src/migration/types.ts";
import { feedCanonicalJson } from "../../src/migration/stream-files.ts";
import { auditPgProjectionRows } from "../../src/migration/postgres-projection-audit.ts";
import { putPgProjectionValue } from "../../src/pg/pg-projection-values.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { canonicalJson } from "../../src/projection/iso-timestamp-sql.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { assertValueIndexes } from "./pg-value-index.fixture.ts";

const wideScope = {
  tenantId: "wide-tenant",
  projectId: "wide-project",
  policyEpoch: 0,
  readers: [] as readonly string[],
};
const wideMarker = "WIDE_TAIL_MARK";

function auditRowDigest(row: Record<string, unknown>): string {
  const accumulator = createTextDigestAccumulator("sha256");
  feedCanonicalJson(accumulator.feed, row);
  return accumulator.digest();
}

test("PG value indexes exclude unrelated history under runtime RLS", async () => {
  const fixture = await pgRuntimeFixture();
  try {
    await assertValueIndexes(fixture.pool, fixture.adminPool, "postgres");
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});

test("wide projection values survive stored-row reads and audit rejects a one-byte tail change", async () => {
  const fixture = await pgRuntimeFixture();
  const document = {
    nested: {
      body: `${'quote"slash\\'.repeat(8_000)}${wideMarker}`,
      list: [1, { inner: "json" }],
    },
  };
  const stored = canonicalJson(document);
  assert.ok(stored.length > 100_000);
  assert.ok(stored.includes(wideMarker));
  const mutated = stored.replace(wideMarker, "WIDE_TAIL_MARL");
  assert.equal(mutated.length, stored.length);
  assert.notEqual(mutated, stored);
  try {
    let originalDigest = "";
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await putPgProjectionValue(client, wideScope, "wide-audit", "wide-1", "", 1, document);
        const sqls: string[] = [];
        const raw = client.query.bind(client);
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string") sqls.push(sql);
          return (raw as (...args: unknown[]) => unknown)(sql, ...rest);
        }) as PoolClient["query"];
        try {
          const rows = await readPgProjectionStoredRows(client, "ha_projection_values", wideScope, {
            excludeColumns: ["updated_at", "state_digest"],
          });
          assert.equal(rows.length, 1);
          assert.equal(rows[0]?.value, stored);
          assert.equal(rows[0]?.model, "wide-audit");
          assert.equal(rows[0]?.entity_id, "wide-1");
          originalDigest = auditRowDigest(rows[0]!);
          const select = sqls.find((sql) => sql.includes("row_value"));
          assert.ok(select);
          assert.doesNotMatch(select, /to_jsonb\s*\(\s*projection\s*\)/u);
          assert.match(select, /projection\."value"/u);
        } finally {
          client.query = raw as PoolClient["query"];
        }
        const legacy = await client.query<{ row_value: Record<string, unknown> }>(
          `SELECT (to_jsonb(projection) - 'updated_at' - 'state_digest') AS row_value
             FROM ha_projection_values projection
            WHERE projection.tenant_id=$1 AND projection.project_id=$2 AND projection.policy_epoch=$3 AND projection.model=$4`,
          [wideScope.tenantId, wideScope.projectId, wideScope.policyEpoch, "wide-audit"],
        );
        const reread = await readPgProjectionStoredRows(client, "ha_projection_values", wideScope, {
          excludeColumns: ["updated_at", "state_digest"],
        });
        assert.deepEqual(reread[0], legacy.rows[0]?.row_value);
        await client.query(
          `UPDATE ha_projection_values SET value=$4
            WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='wide-audit' AND entity_id='wide-1'`,
          [wideScope.tenantId, wideScope.projectId, wideScope.policyEpoch, mutated],
        );
        const changed = await readPgProjectionStoredRows(client, "ha_projection_values", wideScope, {
          excludeColumns: ["updated_at", "state_digest"],
        });
        assert.equal(changed[0]?.value, mutated);
        assert.notEqual(auditRowDigest(changed[0]!), originalDigest);
      },
      wideScope,
    );
    await assert.rejects(
      () =>
        auditPgProjectionRows(fixture.adminPool, fixture.adminPool, {
          scope: wideScope,
          repoId: "wide-repo",
          cutRevision: 0,
        }),
      (error: unknown) => {
        assert.ok(error instanceof StorageMigrationError, error instanceof Error ? error.message : String(error));
        assert.equal(error.code, "storage_migration_mismatch");
        assert.doesNotMatch(error.message, /string too long|jsonb string/u);
        return true;
      },
    );
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
