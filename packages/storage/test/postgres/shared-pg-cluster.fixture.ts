import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS, POSTGRES_EVENT_LEDGER_TABLES } from "../../src/postgres/index.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../../src/postgres/scope-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { ensurePgProjectionSchema, grantPgProjectionRuntimeAccess } from "../../src/pg/index.ts";
import { startManagedPostgresFixture, type ManagedPostgresFixture } from "./managed-postgres.fixture.ts";

export interface SharedPgRuntimeLease {
  readonly adminPool: Pool;
  readonly root: string;
  readonly port: number;
  readonly database: string;
  readonly startupMs: number;
  readonly migrationMs: number;
  readonly connectionString: string;
  readonly managementConnectionString: string;
  readonly pool: Pool;
  close(): Promise<void>;
}

export interface SharedBarePgDatabaseLease {
  readonly adminPool: Pool;
  readonly root: string;
  readonly port: number;
  readonly database: string;
  readonly managementConnectionString: string;
  close(): Promise<void>;
}

export interface SharedPgRuntimeCluster {
  acquire(): Promise<SharedPgRuntimeLease>;
  acquireBareDatabase(): Promise<SharedBarePgDatabaseLease>;
  close(): Promise<void>;
}

interface InitializedCluster {
  readonly managed: ManagedPostgresFixture;
  readonly password: string;
  readonly templateDatabase: string;
  readonly startupMs: number;
  readonly migrationMs: number;
}

const TEMPLATE_DATABASE = "ha_rt_template";

async function endPoolIdempotently(pool: Pool): Promise<void> {
  if (pool.ended) return;
  await pool.end();
}

async function resetSyncRepIfSet(rootAdminPool: Pool): Promise<void> {
  const res = await rootAdminPool.query<{ readonly synchronous_standby_names: string }>(
    "SHOW synchronous_standby_names",
  );
  if (!res.rows[0]?.synchronous_standby_names) return;
  await rootAdminPool.query("ALTER SYSTEM RESET synchronous_standby_names");
  await rootAdminPool.query("SELECT pg_reload_conf()");
  for (let i = 0; i < 40; i += 1) {
    const check = await rootAdminPool.query<{ readonly synchronous_standby_names: string }>(
      "SHOW synchronous_standby_names",
    );
    if (!check.rows[0]?.synchronous_standby_names) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Shares a single managed PostgreSQL 18.3 cluster across all tests inside one integration test host
 * file while isolating every acquired lease into its own dedicated database cloned from a
 * pre-migrated template database (`CREATE DATABASE ... TEMPLATE`).
 */
export function createSharedPgRuntimeCluster(): SharedPgRuntimeCluster {
  let initPromise: Promise<InitializedCluster> | undefined;
  let initialized: InitializedCluster | undefined;
  let closed = false;
  let dbCounter = 0;
  let ddlChain: Promise<void> = Promise.resolve();

  function runSerializedDdl<T>(fn: () => Promise<T>): Promise<T> {
    const next = ddlChain.then(fn, fn);
    ddlChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function ensureInitialized(): Promise<InitializedCluster> {
    if (closed) throw new Error("SharedPgRuntimeCluster is already closed.");
    if (initialized) return initialized;
    if (!initPromise) {
      initPromise = (async () => {
        const started = performance.now();
        const managed = await startManagedPostgresFixture({ shutdownMode: "immediate" });
        const migrationStarted = performance.now();
        const password = randomUUID().replaceAll("-", "");
        const { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT;
        let templatePool: Pool | undefined;
        try {
          await withPostgresTransaction(managed.adminPool, async (client) => {
            await client.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
            await client.query(`CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${password}'`);
            await client.query(`CREATE ROLE "${roles.migration}" ${roleAttributes.migration}`);
            await client.query(`GRANT pg_read_all_stats TO "${roles.schemaOwner}" WITH INHERIT TRUE`);
          });
          await managed.adminPool.query(`CREATE DATABASE "${TEMPLATE_DATABASE}"`);
          templatePool = new Pool({
            host: "127.0.0.1",
            port: managed.port,
            user: "postgres",
            database: TEMPLATE_DATABASE,
            max: 1,
          });
          await withPostgresTransaction(templatePool, async (client) => {
            await client.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);
            await client.query(`SET LOCAL ROLE "${roles.schemaOwner}"`);
            for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(statement);
            await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
            await client.query("RESET ROLE");
            await grantPgProjectionRuntimeAccess(client);
            for (const table of POSTGRES_EVENT_LEDGER_TABLES) {
              await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${roles.runtime}"`);
            }
          });
          await templatePool.end();
          templatePool = undefined;
          // Ensure no lingering sessions remain attached to the template database before cloning.
          await managed.adminPool.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [TEMPLATE_DATABASE],
          );
          const state: InitializedCluster = {
            managed,
            password,
            templateDatabase: TEMPLATE_DATABASE,
            startupMs: migrationStarted - started,
            migrationMs: performance.now() - migrationStarted,
          };
          initialized = state;
          return state;
        } catch (error) {
          if (templatePool && !templatePool.ended) await templatePool.end().catch(() => undefined);
          await managed.close().catch(() => undefined);
          initPromise = undefined;
          throw error;
        }
      })();
    }
    return initPromise;
  }

  return {
    async acquire(): Promise<SharedPgRuntimeLease> {
      const cluster = await ensureInitialized();
      const cloneStarted = performance.now();
      dbCounter += 1;
      const database = `ha_rt_${dbCounter}_${randomUUID().slice(0, 8)}`;
      const { roles } = POSTGRES_SCOPE_SCHEMA_CONTRACT;
      await runSerializedDdl(async () => {
        await cluster.managed.adminPool.query(`CREATE DATABASE "${database}" TEMPLATE "${cluster.templateDatabase}"`);
      });
      const cloneMs = performance.now() - cloneStarted;
      const connectionString = `postgres://${roles.runtime}:${cluster.password}@127.0.0.1:${cluster.managed.port}/${database}`;
      const managementConnectionString = `postgres://postgres@127.0.0.1:${cluster.managed.port}/${database}`;
      const adminPool = new Pool({
        host: "127.0.0.1",
        port: cluster.managed.port,
        user: "postgres",
        database,
        max: 1,
      });
      const pool = new Pool({ connectionString, max: 2 });
      const leaseRoot = mkdtempSync(path.join(tmpdir(), "ha-pg-lease-"));
      let leaseClosed = false;
      return {
        adminPool,
        root: leaseRoot,
        port: cluster.managed.port,
        database,
        startupMs: dbCounter === 1 ? cluster.startupMs : 0,
        migrationMs: dbCounter === 1 ? cluster.migrationMs + cloneMs : cloneMs,
        connectionString,
        managementConnectionString,
        pool,
        async close(): Promise<void> {
          if (leaseClosed) return;
          leaseClosed = true;
          const cleanupErrors: unknown[] = [];
          try {
            await endPoolIdempotently(pool);
          } catch (error) {
            cleanupErrors.push(error);
          }
          try {
            await endPoolIdempotently(adminPool);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (!closed) {
            try {
              await runSerializedDdl(async () => {
                await resetSyncRepIfSet(cluster.managed.adminPool);
              });
            } catch (error) {
              cleanupErrors.push(error);
            }
          }
          try {
            removeTempRepository(leaseRoot);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (cleanupErrors.length > 0) {
            throw new AggregateError(cleanupErrors, `Could not release shared PostgreSQL lease ${database}.`);
          }
        },
      };
    },

    async acquireBareDatabase(): Promise<SharedBarePgDatabaseLease> {
      const cluster = await ensureInitialized();
      dbCounter += 1;
      const database = `ha_bare_${dbCounter}_${randomUUID().slice(0, 8)}`;
      await runSerializedDdl(async () => {
        await cluster.managed.adminPool.query(`CREATE DATABASE "${database}"`);
      });
      const managementConnectionString = `postgres://postgres@127.0.0.1:${cluster.managed.port}/${database}`;
      const adminPool = new Pool({
        host: "127.0.0.1",
        port: cluster.managed.port,
        user: "postgres",
        database,
        max: 1,
      });
      const leaseRoot = mkdtempSync(path.join(tmpdir(), "ha-pg-lease-"));
      let leaseClosed = false;
      return {
        adminPool,
        root: leaseRoot,
        port: cluster.managed.port,
        database,
        managementConnectionString,
        async close(): Promise<void> {
          if (leaseClosed) return;
          leaseClosed = true;
          const cleanupErrors: unknown[] = [];
          try {
            await endPoolIdempotently(adminPool);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (!closed) {
            try {
              await runSerializedDdl(async () => {
                await resetSyncRepIfSet(cluster.managed.adminPool);
              });
            } catch (error) {
              cleanupErrors.push(error);
            }
          }
          try {
            removeTempRepository(leaseRoot);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (cleanupErrors.length > 0) {
            throw new AggregateError(cleanupErrors, `Could not release shared bare PostgreSQL lease ${database}.`);
          }
        },
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const state = initialized ?? (initPromise ? await initPromise.catch(() => undefined) : undefined);
      initialized = undefined;
      initPromise = undefined;
      if (state) {
        await state.managed.close();
      }
    },
  };
}
