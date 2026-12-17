// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { createPostgresPool, withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";

test("real PG enforces createPostgresPool statement_timeout transaction-locally without startup parameters", async () => {
  const fixture = await startManagedPostgresFixture();
  const connectionString = `postgres://postgres@127.0.0.1:${fixture.port}/postgres`;
  const observedClients: PoolClient[] = [];
  const timeoutPool = createPostgresPool(connectionString, { statement_timeout: 50, max: 1 });
  const defaultPool = createPostgresPool(connectionString, { max: 1 });
  timeoutPool.on("connect", (client) => {
    observedClients.push(client);
  });

  try {
    assert.equal(timeoutPool.options.statement_timeout, undefined);
    assert.equal("statement_timeout" in timeoutPool.options, false);

    // Positive control without claims: exceeds 50ms timeout -> SQLSTATE 57014, connection recovers cleanly.
    await assert.rejects(
      withPostgresTransaction(timeoutPool, (client) => client.query("SELECT pg_sleep(0.3)")),
      (error: { readonly code?: string }) => error.code === "57014",
    );
    assert.equal(observedClients.length, 1);
    const clientMeta = observedClients[0] as unknown as {
      readonly connectionParameters?: { readonly statement_timeout?: unknown };
      readonly getStartupConf?: () => Record<string, unknown>;
    };
    assert.equal(clientMeta.connectionParameters?.statement_timeout, false);
    assert.equal("statement_timeout" in (clientMeta.getStartupConf?.() ?? {}), false);

    const afterTimeout = await withPostgresTransaction(timeoutPool, (client) =>
      client.query<{ readonly ok: number; readonly st: string }>(
        "SELECT 1 AS ok, current_setting('statement_timeout') AS st",
      ),
    );
    assert.deepEqual(afterTimeout.rows[0], { ok: 1, st: "50ms" });

    // Positive control with claims: folded into single set_config round-trip, SQLSTATE 57014 + clean reuse.
    const scope = { tenantId: "tenant-timeout", projectId: "project-timeout", policyEpoch: 3 };
    await assert.rejects(
      withPostgresTransaction(timeoutPool, (client) => client.query("SELECT pg_sleep(0.3)"), scope),
      (error: { readonly code?: string }) => error.code === "57014",
    );
    const afterClaimsTimeout = await withPostgresTransaction(
      timeoutPool,
      (client) =>
        client.query<{ readonly ok: number; readonly tenant: string; readonly st: string }>(
          "SELECT 1 AS ok, current_setting('ha.tenant_id', true) AS tenant, current_setting('statement_timeout') AS st",
        ),
      scope,
    );
    assert.deepEqual(afterClaimsTimeout.rows[0], { ok: 1, tenant: "tenant-timeout", st: "50ms" });

    // Negative control: pool created without statement_timeout keeps PostgreSQL default ('0') and sleeps cleanly.
    const defaultResult = await withPostgresTransaction(defaultPool, (client) =>
      client.query<{ readonly st: string }>("SELECT current_setting('statement_timeout') AS st, pg_sleep(0.08)"),
    );
    assert.equal(defaultResult.rows[0]?.st, "0");
  } finally {
    await Promise.all([timeoutPool.end(), defaultPool.end()]);
    await fixture.close();
  }
});
