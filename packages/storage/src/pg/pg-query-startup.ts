import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { Client, type Pool, type PoolClient } from "pg";
import { dialectRuntimeRoleUnsafeQuery, ensurePoolDialectCapabilities } from "../postgres/dialect.ts";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import { verifyPostgresRuntimeSchema } from "./pg-schema-migration.ts";
import { maintainPgRelationCycleAuditPage } from "./pg-relation-cycle-audit.ts";
import { backfillPgRelationReaderIndexPage } from "./pg-relation-queries.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

export async function cancelPgQueries(pool: Pool, active: ReadonlySet<PoolClient>) {
  if (!active.size) return;
  // An out-of-band connection can still cancel when all shared slots are pinned.
  const control = new Client({
    connectionString: pool.options.connectionString,
    connectionTimeoutMillis: pool.options.connectionTimeoutMillis ?? storageReadPolicy.defaultValue.deadlines.query,
  });
  control.on("error", consumeKnownError);
  try {
    await control.connect();
    for (const client of active)
      await control.query("SELECT pg_cancel_backend($1)", [Reflect.get(client, "processID")]);
  } finally {
    await control.end();
  }
}

export function pgQueryStartup(pool: Pool, native: boolean, fail: (error: Error) => void) {
  const checks = new Map<string, Promise<void>>(),
    jobs = new Map<PgProjectionScope, Promise<void>>();
  const active = new Set<PoolClient>();
  let closing: Promise<void> | undefined;
  function once(key: string, check: () => Promise<void>) {
    const previous = checks.get(key);
    if (previous) return previous;
    const promise = check().catch((error) => {
      checks.delete(key);
      throw error;
    });
    checks.set(key, promise);
    return promise;
  }

  async function verify(runtime: boolean, embedded: boolean, owner = pool) {
    let borrowed = false;
    await once("connection", async () => {
      const client = await owner.connect();
      try {
        await ensurePoolDialectCapabilities(pool, client);
        if (embedded) {
          borrowed = (await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only === "on";
          return;
        }
        const row = (await client.query("SHOW synchronous_commit")).rows[0];
        if (!row || !["on", "remote_apply"].includes(row.synchronous_commit))
          throw Object.assign(new Error("PostgreSQL runtime requires synchronous_commit=on or remote_apply"), {
            code: "pg_synchronous_commit_unsafe",
          });
      } finally {
        await client.release();
      }
    });
    if (runtime)
      await once("runtime", async () => {
        const client = await owner.connect();
        try {
          const capabilities = await ensurePoolDialectCapabilities(pool, client);
          const row = (await client.query<{ unsafe: boolean }>(dialectRuntimeRoleUnsafeQuery(capabilities))).rows[0];
          if (!row || row.unsafe)
            throw Object.assign(new Error("PostgreSQL runtime requires a non-owner role without BYPASSRLS"), {
              code: "pg_runtime_role_unsafe",
            });
          await verifyPostgresRuntimeSchema(client, capabilities);
        } finally {
          await client.release();
        }
      });
    return borrowed;
  }

  async function backfill(scope: PgProjectionScope) {
    while (!closing) {
      const processed = await withPostgresTransaction(
        pool,
        async (client) => {
          if (closing) return 0;
          active.add(client);
          try {
            return await backfillPgRelationReaderIndexPage(client, scope);
          } finally {
            active.delete(client);
            // Keep this PID checked out until any racing cancellation has settled.
            if (closing) await closing;
          }
        },
        scope,
        { rollbackOnly: () => !!closing },
      );
      if (processed === 0) return;
    }
  }

  async function prepare(scope: PgProjectionScope, owner = pool) {
    const keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
    // Cycle counts are partitioned by reader_key. Index expansion covers the entire tenant scope.
    await once(JSON.stringify([...keys, [...new Set(scope.readers)].sort()]), async () => {
      for (;;) {
        const page = await withPostgresTransaction(
          owner,
          (client) => maintainPgRelationCycleAuditPage(client, scope),
          scope,
        );
        if (page.done) break;
      }
    });
    if (native)
      await once(JSON.stringify(keys), async () => {
        const needed = await withPostgresTransaction(
          owner,
          async (client) =>
            (
              await client.query(
                "SELECT 1 FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND reader_index_version=0 LIMIT 1",
                keys,
              )
            ).rows.length > 0,
          scope,
        );
        if (needed && !closing)
          jobs.set(
            scope,
            backfill(scope)
              .catch((error) => {
                if (closing && error.code === "57014") return;
                fail(error);
              })
              .finally(() => jobs.delete(scope)),
          );
      });
  }

  async function close() {
    closing ??= cancelPgQueries(pool, active);
    await closing;
    await Promise.all(jobs.values());
  }
  return { verify, prepare, close };
}
