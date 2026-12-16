// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { Pool } from "pg";
import {
  POSTGRES_SCOPE_COLUMNS_SQL,
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
  createPostgresPool,
  postgresScopeRlsStatements,
  withPostgresTransaction,
  type PostgresScopeClaims,
} from "../../src/postgres/index.ts";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";
import { createHook } from "node:async_hooks";
import { openPgNativeAsyncSession } from "../../src/pg/pg-native-async-session.ts";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createPgTaskQueryReader, type PgTaskQueryReader } from "../../src/pg/pg-task-query-reader.ts";
import { ensurePgProjectionSchema, grantPgProjectionRuntimeAccess } from "../../src/pg/pg-projection-schema.ts";
import {
  POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS,
  POSTGRES_EVENT_LEDGER_TABLES,
  ensurePostgresEventLedgerSchema,
} from "../../src/postgres/event-ledger-schema.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileDecisionWrite } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import { compileFactWrite, type FactMemoryClass } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { TaskCreatedEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { LeaseV1 } from "@harness-anything/kernel";
import type { CanonicalWriteBundle } from "../../src/store/task-event-store.ts";
import {
  capabilitiesFromProbeRow,
  detectPgDialectCapabilities,
  dialectRuntimeRoleUnsafeQuery,
  ensurePoolDialectCapabilities,
} from "../../src/postgres/dialect.ts";
import { makePostgresTaskEventStore } from "../../src/postgres/pg-task-event-store.ts";
import { changePgLease } from "../../src/pg/pg-lease-cas.ts";
import { materializePgProjectionEvents, rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { createMigrationGrant } from "../../src/migration/postgres-grant.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { realizedDecisionBody } from "../../../../tools/fixtures/task-plan.mjs";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("postgres-foundation", () => {
  const tableName = "pg_scope_probe",
    scope: PostgresScopeClaims = { tenantId: "tenant-a", projectId: "project-a", policyEpoch: 7 };

  test("managed PostgreSQL transaction bridge enforces the shared scope and RLS contract", async () => {
    const fixture = await startManagedPostgresFixture();
    const pools: Pool[] = [];
    try {
      const version = await fixture.adminPool.query<{ version: string }>("SELECT version() AS version");
      assert.match(version.rows[0]!.version, /^PostgreSQL 18\.3(?:\s|$)/u);
      process.stdout.write(`PG_SERVER_VERSION ${version.rows[0]!.version}\n`);

      const database = `ha_test_${randomUUID().replaceAll("-", "")}`;
      await fixture.adminPool.query(`CREATE DATABASE "${database}"`);
      const adminPool = new Pool({
        host: "127.0.0.1",
        port: fixture.port,
        user: "postgres",
        database,
        max: 1,
      });
      pools.push(adminPool);
      const runtimePassword = randomUUID().replaceAll("-", ""),
        migratorPassword = randomUUID().replaceAll("-", ""),
        runtimePool = createPostgresPool(
          `postgres://${POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime}:${runtimePassword}@127.0.0.1:${fixture.port}/${database}`,
          { max: 1 },
        ),
        migratorPool = createPostgresPool(
          `postgres://${POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.migration}:${migratorPassword}@127.0.0.1:${fixture.port}/${database}`,
          { max: 1 },
        );
      pools.push(runtimePool, migratorPool);
      await createRolesAndProbeTable(adminPool, runtimePassword, migratorPassword);

      const roleResult = await adminPool.query<{
        readonly role: string;
        readonly canLogin: boolean;
        readonly superuser: boolean;
        readonly bypassRls: boolean;
      }>(
        `SELECT rolname AS role, rolcanlogin AS "canLogin", rolsuper AS superuser, rolbypassrls AS "bypassRls"
         FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
        [
          [
            POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner,
            POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime,
            POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.migration,
          ],
        ],
      );
      assert.deepEqual(
        roleResult.rows.map((role) => ({
          role: role.role,
          canLogin: role.canLogin,
          superuser: role.superuser,
          bypassRls: role.bypassRls,
        })),
        [
          { role: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.migration, canLogin: true, superuser: false, bypassRls: false },
          { role: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime, canLogin: true, superuser: false, bypassRls: false },
          {
            role: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner,
            canLogin: false,
            superuser: false,
            bypassRls: false,
          },
        ],
      );

      const identity = await withPostgresTransaction(runtimePool, (client) =>
        client.query<{
          readonly currentUser: string;
          readonly sessionUser: string;
          readonly tableOwner: string;
        }>(
          `SELECT current_user AS "currentUser", session_user AS "sessionUser",
                  (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = $1) AS "tableOwner"`,
          [tableName],
        ),
      );
      assert.deepEqual(identity.rows[0], {
        currentUser: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime,
        sessionUser: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime,
        tableOwner: POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner,
      });

      const visible = await readPayloads(runtimePool, scope);
      assert.deepEqual(visible, ["tenant-a/project-a/epoch-7"]);
      process.stdout.write(
        "PG_RLS_NEGATIVE tenant-a/project-a/epoch-7 cannot read other tenant, project, or epoch rows\n",
      );
      const missingClaims = await readPayloads(runtimePool, undefined);
      assert.deepEqual(missingClaims, []);
      process.stdout.write("PG_RLS_NEGATIVE missing claims returned 0 rows\n");
      assert.deepEqual(await readPayloads(runtimePool, { ...scope, projectId: "project-b" }), [
        "tenant-a/project-b/epoch-7",
      ]);
      assert.deepEqual(await readPayloads(runtimePool, { ...scope, policyEpoch: 8 }), ["tenant-a/project-a/epoch-8"]);
      process.stdout.write(
        "PG_RLS_SCOPE sequential project and policy-epoch claims remained isolated on a max=1 pool\n",
      );
      assert.deepEqual(await readPayloads(migratorPool, scope), ["tenant-a/project-a/epoch-7"]);
      assert.deepEqual(await readPayloads(migratorPool, undefined), []);

      await assert.rejects(
        withPostgresTransaction(
          runtimePool,
          (client) =>
            client.query(
              `INSERT INTO "${tableName}" (id, tenant_id, project_id, policy_epoch, payload)
             VALUES ($1, 'tenant-b', 'project-a', 7, 'cross-scope-write')`,
              [randomUUID()],
            ),
          scope,
        ),
        { code: "42501" },
      );
      process.stdout.write("PG_RLS_NEGATIVE cross-tenant/project write rejected SQLSTATE 42501\n");
      await assert.rejects(
        withPostgresTransaction(
          runtimePool,
          (client) =>
            client.query(
              `INSERT INTO "${tableName}" (id, tenant_id, project_id, policy_epoch, payload)
             VALUES ($1, 'tenant-a', 'project-b', 7, 'cross-project-write')`,
              [randomUUID()],
            ),
          scope,
        ),
        { code: "42501" },
      );
      process.stdout.write("PG_RLS_NEGATIVE cross-project write rejected SQLSTATE 42501\n");
      await assert.rejects(
        withPostgresTransaction(
          runtimePool,
          (client) => client.query(`SET ROLE "${POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner}"`),
          scope,
        ),
        { code: "42501" },
      );
      process.stdout.write("PG_RLS_NEGATIVE runtime cannot assume schema-owner role SQLSTATE 42501\n");

      await assert.rejects(
        withPostgresTransaction(
          migratorPool,
          async (client) => {
            await client.query("SET LOCAL row_security = off");
            return client.query(`SELECT * FROM "${tableName}"`);
          },
          scope,
        ),
        { code: "42501" },
      );
      process.stdout.write("PG_RLS_NEGATIVE migration role cannot disable row security SQLSTATE 42501\n");

      const beforeRollback = await withPostgresTransaction(
        runtimePool,
        (client) => client.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid"),
        scope,
      );
      await assert.rejects(
        withPostgresTransaction(
          runtimePool,
          async (client) => {
            await client.query(
              `INSERT INTO "${tableName}" (id, tenant_id, project_id, policy_epoch, payload)
               VALUES ($1, $2, $3, $4, 'rollback-only')`,
              [randomUUID(), scope.tenantId, scope.projectId, scope.policyEpoch],
            );
            throw new Error("rollback witness");
          },
          scope,
        ),
        /rollback witness/u,
      );
      const afterRollback = await withPostgresTransaction(runtimePool, async (client) => {
        const pid = await client.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid"),
          claim = await client.query<{
            readonly tenantId: string;
            readonly projectId: string;
            readonly policyEpoch: string;
          }>(
            `SELECT current_setting($1, true) AS "tenantId",
                    current_setting($2, true) AS "projectId",
                    current_setting($3, true) AS "policyEpoch"`,
            [
              POSTGRES_SCOPE_SCHEMA_CONTRACT.claims.tenantId,
              POSTGRES_SCOPE_SCHEMA_CONTRACT.claims.projectId,
              POSTGRES_SCOPE_SCHEMA_CONTRACT.claims.policyEpoch,
            ],
          ),
          rows = await client.query<{ readonly count: string }>(`SELECT count(*) AS count FROM "${tableName}"`);
        return { pid: pid.rows[0]!.pid, claims: Object.values(claim.rows[0]!), rowCount: rows.rows[0]!.count };
      });
      assert.equal(afterRollback.pid, beforeRollback.rows[0]!.pid);
      assert.deepEqual(afterRollback.claims, ["", "", ""]);
      assert.equal(afterRollback.rowCount, "0");
      process.stdout.write(
        "PG_POOL_NEGATIVE rollback reused same connection; all transaction-local claims reset to empty\n",
      );

      const latency = await measureSynchronousCapability(runtimePool, 40);
      assert.equal(latency.samples, 40);
      process.stdout.write(`PG_BRIDGE_LATENCY ${JSON.stringify(latency)}\n`);
    } finally {
      try {
        await Promise.all(pools.map((pool) => pool.end()));
      } finally {
        await fixture.close();
      }
    }
  });

  async function createRolesAndProbeTable(
    adminPool: Pool,
    runtimePassword: string,
    migratorPassword: string,
  ): Promise<void> {
    const { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT;
    await adminPool.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
    await adminPool.query(`CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${runtimePassword}'`);
    await adminPool.query(
      `CREATE ROLE "${roles.migration}" ${roleAttributes.migration} PASSWORD '${migratorPassword}'`,
    );
    await adminPool.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);
    await adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
    try {
      await adminPool.query(
        `CREATE TABLE "${tableName}" (
          id text NOT NULL,
          ${POSTGRES_SCOPE_COLUMNS_SQL},
          payload text NOT NULL,
          PRIMARY KEY (tenant_id, project_id, id)
        )`,
      );
      for (const statement of postgresScopeRlsStatements(tableName)) await adminPool.query(statement);
    } finally {
      await adminPool.query("RESET ROLE");
    }
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO "${roles.runtime}", "${roles.migration}"`);
    await adminPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "${tableName}" TO "${roles.runtime}", "${roles.migration}"`,
    );
    await adminPool.query(
      `INSERT INTO "${tableName}" (id, tenant_id, project_id, policy_epoch, payload) VALUES
        ('visible', 'tenant-a', 'project-a', 7, 'tenant-a/project-a/epoch-7'),
        ('other-project', 'tenant-a', 'project-b', 7, 'tenant-a/project-b/epoch-7'),
        ('other-tenant', 'tenant-b', 'project-a', 7, 'tenant-b/project-a/epoch-7'),
        ('newer-policy', 'tenant-a', 'project-a', 8, 'tenant-a/project-a/epoch-8')`,
    );
  }

  async function readPayloads(pool: Pool, claims: PostgresScopeClaims | undefined): Promise<string[]> {
    return withPostgresTransaction(
      pool,
      async (client) => {
        const result = await client.query<{ readonly payload: string }>(
          `SELECT payload FROM "${tableName}" ORDER BY payload`,
        );
        return result.rows.map((row) => row.payload);
      },
      claims,
    );
  }

  async function measureSynchronousCapability(
    pool: Pool,
    iterations: number,
  ): Promise<{
    readonly samples: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
  }> {
    const source = `
      const { parentPort, workerData } = require("node:worker_threads");
      const stateBuffer = new SharedArrayBuffer(8);
      const resultBuffer = new SharedArrayBuffer(1024 * 1024);
      const state = new Int32Array(stateBuffer);
      const samples = [];
      for (let sequence = 0; sequence < workerData.iterations; sequence += 1) {
        Atomics.store(state, 0, 0);
        Atomics.store(state, 1, 0);
        const started = performance.now();
        parentPort.postMessage({ type: "call", sequence, stateBuffer, resultBuffer });
        Atomics.wait(state, 0, 0);
        const length = Atomics.load(state, 1);
        const result = JSON.parse(new TextDecoder().decode(new Uint8Array(resultBuffer, 0, length)));
        if (!result.ok) throw new Error(result.error);
        samples.push(performance.now() - started);
      }
      parentPort.postMessage({ type: "complete", samples });
      parentPort.close();
    `;
    const worker = new Worker(source, { eval: true, workerData: { iterations } });
    try {
      const samples = await new Promise<number[]>((resolve, reject) => {
        worker.on("error", reject);
        worker.on("message", (message: SyncBridgeWorkerMessage) => {
          if (message.type === "complete") {
            resolve(message.samples);
            return;
          }
          void withPostgresTransaction(
            pool,
            async (client) => {
              const result = await client.query<{ readonly id: string }>(
                `INSERT INTO "${tableName}" (id, tenant_id, project_id, policy_epoch, payload)
                 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                [
                  `bridge-${message.sequence}`,
                  scope.tenantId,
                  scope.projectId,
                  scope.policyEpoch,
                  `bridge-payload-${message.sequence}`,
                ],
              );
              return result.rows[0]!.id;
            },
            scope,
          )
            .then(
              (value) => ({ ok: true, value }),
              (error: unknown) => ({ ok: false, error: errorMessage(error) }),
            )
            .then((result) => {
              const bytes = new TextEncoder().encode(JSON.stringify(result)),
                destination = new Uint8Array(message.resultBuffer);
              destination.set(bytes);
              const state = new Int32Array(message.stateBuffer);
              Atomics.store(state, 1, bytes.length);
              Atomics.store(state, 0, 1);
              Atomics.notify(state, 0);
            });
        });
      });
      const sorted = [...samples].sort((left, right) => left - right),
        percentile = (rank: number) => Number(sorted[Math.ceil(rank * sorted.length) - 1]!.toFixed(3));
      return { samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
    } finally {
      await worker.terminate();
    }
  }

  type SyncBridgeWorkerMessage =
    | {
        readonly type: "call";
        readonly sequence: number;
        readonly stateBuffer: SharedArrayBuffer;
        readonly resultBuffer: SharedArrayBuffer;
      }
    | { readonly type: "complete"; readonly samples: number[] };

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
});

describe("pg-native-async-session", () => {
  test("native async PostgreSQL session executes event-store and writer-epoch calls on pg.Pool", async () => {
    const fixture = await pgRuntimeFixture();
    let workerResources = 0;
    const hook = createHook({
      init(_id, type) {
        if (type === "WORKER" || type === "MESSAGEPORT") workerResources++;
      },
    }).enable();
    try {
      const session = await openPgNativeAsyncSession({
        connectionString: fixture.connectionString,
        authorityConnectionString: fixture.managementConnectionString,
        requireRuntimeRole: true,
        repoId: "native-async-session",
        scope: {
          tenantId: "tenant-native-async-session",
          projectId: "project-native-async-session",
          policyEpoch: 1,
          readers: [],
        },
      });
      try {
        assert.equal(await session.canonical({ operation: "head" }), null);
        assert.equal(
          await session.epoch({
            operation: "current",
            repoId: "native-async-session",
            holderId: "test-holder",
            now: new Date().toISOString(),
          }),
          null,
        );
      } finally {
        await session.close();
      }
      assert.equal(workerResources, 0);
    } finally {
      hook.disable();
      await fixture.close();
    }
  });
});

describe("pg-query-multiplex", () => {
  test("18 overlapping PG snapshots share one worker and drain on last close", { timeout: 120_000 }, async (t) => {
    const fixture = await sharedCluster.acquireBareDatabase(),
      pool = fixture.adminPool,
      options = {
        connectionString: `${fixture.managementConnectionString}?application_name=multiplex`,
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
      // A failed one-shot SQL query must roll back its owner. In a multi-query
      // session the very same error must permit another query on the original cut.
      const reader = readers[0]!,
        cut = reader.readOne("readCut", []),
        invalid = "invalid\0id";
      assert.throws(() => reader.readOne("readRuntimeSession", [invalid]), { code: "22021" });
      assert.deepEqual(reader.readOne("readCut", []), cut);
      reader.withSession((queries) => {
        assert.throws(() => reader.readOne("readCut", []), /cannot be nested/u);
        assert.throws(() => queries.readRuntimeSession(invalid), { code: "22021" });
        assert.equal(queries.readRuntimeSession("missing"), null);
        assert.deepEqual(queries.readCut(), cut);
      });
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
});

describe("pg-reader-failure", () => {
  test("query worker failures stay inside the reader and preserve the calling process", async (t) => {
    const fixture = await sharedCluster.acquireBareDatabase();
    try {
      await withPostgresTransaction(fixture.adminPool, async (client) => {
        for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(statement);
        await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      });
      for (const mode of ["idle", "session", "crash", "exit"])
        await t.test(mode, async () => {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [
              fileURLToPath(new URL("./pg-reader-failure-child.fixture.ts", import.meta.url)),
              mode,
              fixture.managementConnectionString,
            ],
            { timeout: 30000 },
          );
          const result = JSON.parse(stdout);
          assert.equal(result.alive, true);
          assert.equal(result.mode, mode);
          assert.equal(
            result.code,
            mode === "crash" ? "injected_worker_crash" : mode === "exit" ? "pg_query_worker_exited" : "57P01",
          );
          assert.doesNotMatch(result.message, /timed out/);
          process.stdout.write(`PG_READER_FAILURE ${stdout}\n`);
        });
      const active = await fixture.adminPool.query(
        "SELECT pid FROM pg_stat_activity WHERE application_name LIKE 'reader-failure-%'",
      );
      assert.deepEqual(active.rows, [], "failed readers must release their connections");
    } finally {
      await fixture.close();
    }
  });
});

describe("pg-opengauss-dialect", () => {
  const ADMIN_URL = process.env.HARNESS_OPENGAUSS_ADMIN_URL;
  const RUNTIME_URL = process.env.HARNESS_OPENGAUSS_RUNTIME_URL;
  const B_MODE_URL = process.env.HARNESS_OPENGAUSS_B_URL;
  const C_MODE_URL = process.env.HARNESS_OPENGAUSS_C_URL;
  const SKIP_REASON =
    !ADMIN_URL || !RUNTIME_URL
      ? "Set HARNESS_OPENGAUSS_ADMIN_URL and HARNESS_OPENGAUSS_RUNTIME_URL to run live openGauss integration tests"
      : false;

  const actor = {
    principal: { personId: "person_og_1" },
    executor: { kind: "agent" as const, id: "codex" },
  };

  function makeTaskBundle(
    taskId: string,
    opId: string,
    revision: number,
    title = "OpenGauss compatibility task",
  ): CanonicalWriteBundle {
    const value: TaskCreatedEvent = {
      schema: "task-event/v1",
      eventId: `evt_${opId}`,
      workspaceRevision: revision,
      opId,
      taskId,
      type: "task_created",
      actor,
      source: "local",
      occurredAt: "2026-11-23T08:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId,
          title,
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: null,
          pinned: false,
        },
      },
    };
    return {
      event: value,
      plan: taskLifecycleWritePlan(value),
      blobs: [],
    };
  }

  function makeFactBundle(
    factId: string,
    opId: string,
    revision: number,
    memoryClass: FactMemoryClass,
  ): CanonicalWriteBundle {
    return compileFactWrite({
      event: {
        schema: "fact-event/v1",
        eventId: `evt_${opId}`,
        workspaceRevision: revision,
        opId,
        factId,
        type: "fact_recorded",
        actor,
        source: "local",
        occurredAt: "2026-11-23T08:01:00.000Z",
        payload: {
          statement: `Empirical fact ${factId}`,
          evidenceSource: "opengauss-integration-test",
          observedAt: "2026-11-23T08:01:00.000Z",
          confidence: "high",
          memoryClass,
          memoryTags: ["pattern"],
          provenance: [
            {
              runtime: "unavailable",
              sessionId: null,
              transcriptReachability: "unavailable",
              boundAt: "2026-11-23T08:01:00.000Z",
            },
          ],
        },
      },
    });
  }

  function makeDecisionBundle(decisionId: string, opId: string, revision: number): CanonicalWriteBundle {
    return compileDecisionWrite({
      event: {
        schema: "decision-event/v1",
        eventId: `evt_${opId}`,
        workspaceRevision: revision,
        opId,
        decisionId,
        type: "decision_proposed",
        actor,
        source: "local",
        occurredAt: "2026-11-23T08:02:00.000Z",
        payload: {
          title: `OpenGauss lock-order decision ${decisionId}`,
          question: "Does warm append acquire authority before head?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "test",
          preset: "default",
          appliesTo: { modules: ["storage"], productLines: [] },
          decisionClass: "ordinary",
          chosen: [{ id: "CH1", text: "Acquire authority SHARE before touching ha_repo_heads." }],
          rejected: [{ id: "RJ1", text: "Acquire head first.", whyNot: "Deadlocks with migration freeze." }],
          body: realizedDecisionBody(`OpenGauss lock-order decision ${decisionId}`),
          claims: [],
          fulfillments: [],
          relations: [],
          provenance: [
            {
              runtime: "unavailable",
              sessionId: null,
              transcriptReachability: "unavailable",
              boundAt: "2026-11-23T08:02:00.000Z",
            },
          ],
        },
      },
      currentDecision: null,
      currentRelations: [],
      currentDocument: null,
      decisionReviewRequirement: "off",
    });
  }

  async function assertNoAuthorityRow(adminPool: Pool, targetRepoId: string, message: string): Promise<void> {
    const rows = await adminPool.query<{ repo_id: string }>(
      "SELECT repo_id FROM public.ha_repo_writer_epochs WHERE repo_id = $1",
      [targetRepoId],
    );
    assert.equal(rows.rows.length, 0, message);
  }

  test(
    "openGauss 5.0+ live compatibility: dialect probe, ledger, projection, index scan, and RLS isolation",
    { skip: SKIP_REASON },
    async () => {
      const adminPool = new Pool({ connectionString: ADMIN_URL, max: 4 });
      const runtimePool = new Pool({ connectionString: RUNTIME_URL, max: 4 });
      const suffix = `${Date.now()}`;
      const repoId = `repo_og_${suffix}`;
      const fence = { repoId, holderId: "og-center-writer", epoch: 1 };
      const tenantA = {
        tenantId: `tenant_a_${suffix}`,
        projectId: "proj_1",
        policyEpoch: 0,
        readers: [] as string[],
      };
      const tenantB = {
        tenantId: `tenant_b_${suffix}`,
        projectId: "proj_1",
        policyEpoch: 0,
        readers: [] as string[],
      };

      try {
        // 1. Dialect capability probe & schema initialization
        const adminClient = await adminPool.connect();
        let capabilities;
        try {
          capabilities = await detectPgDialectCapabilities(adminClient);
          assert.equal(capabilities.engine, "opengauss");
          assert.equal(capabilities.sqlCompatibility, "PG");
          assert.equal(capabilities.supportsOnConflict, false);
          assert.equal(capabilities.supportsRlsWithCheck, false);
          assert.equal(capabilities.supportsForceRls, true);
          assert.equal(capabilities.supportsXlogLocation, true);

          // Fail-closed guard for non-PG compatibility modes (A / B / C)
          for (const mode of ["A", "B", "C"] as const) {
            assert.throws(
              () =>
                capabilitiesFromProbeRow({
                  version_text: capabilities!.serverVersion,
                  server_version: "9.2.4",
                  server_version_num: String(capabilities!.serverVersionNum),
                  sql_compatibility: mode,
                  has_pg_lsn: false,
                  has_xid8: false,
                  has_wal_flush_lsn: false,
                  has_xlog_location: true,
                  has_current_setting_2arg: false,
                  has_gen_random_uuid: false,
                  has_starts_with: false,
                  has_cardinality: false,
                  has_to_regclass: false,
                  has_row_security_active: false,
                  has_jsonb_to_recordset: false,
                  has_jsonb_build_object: false,
                  has_jsonb_set: false,
                  has_transaction_timeout: false,
                  has_rolbypassrls: false,
                  has_stat_rep_flush_lsn: false,
                  has_stat_rep_receiver_flush: true,
                  has_pg_policies: false,
                  has_pg_rlspolicies: true,
                }),
              (error: unknown) => (error as { code?: string }).code === "pg_dialect_incompatible",
              `expected sql_compatibility=${mode} to fail closed`,
            );
          }
          // Live non-PG database fail-closed verification when B/C DB URLs are supplied
          for (const [label, url] of [
            ["B", B_MODE_URL],
            ["C", C_MODE_URL],
          ] as const) {
            if (!url) continue;
            const nonPgPool = new Pool({ connectionString: url, max: 1 });
            try {
              const nonPgClient = await nonPgPool.connect();
              try {
                await assert.rejects(
                  detectPgDialectCapabilities(nonPgClient),
                  (error: unknown) =>
                    (error as { code?: string }).code === "pg_dialect_incompatible" &&
                    error instanceof Error &&
                    new RegExp(`sql_compatibility='${label}'`, "u").test(error.message),
                  `live openGauss ${label}-mode database must fail closed`,
                );
              } finally {
                nonPgClient.release();
              }
            } finally {
              await nonPgPool.end();
            }
          }

          await ensurePostgresEventLedgerSchema(adminClient, capabilities);
          await ensurePgProjectionSchema(adminClient, { indexBuild: "isolated", capabilities });

          const runtimeRole = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime;
          const migrationRole = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.migration;
          for (const role of [runtimeRole, migrationRole]) {
            const exists = await adminClient.query<{ exists: boolean }>(
              "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists",
              [role],
            );
            assert.equal(exists.rows[0]?.exists, true, `expected role ${role} to be provisioned before live test`);
          }
          await adminClient.query(`GRANT USAGE ON SCHEMA public TO "${runtimeRole}", "${migrationRole}"`);
          for (const table of POSTGRES_EVENT_LEDGER_TABLES) {
            await adminClient.query(
              `GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO "${runtimeRole}", "${migrationRole}"`,
            );
          }
          await grantPgProjectionRuntimeAccess(adminClient);

          const adminUnsafe = await adminClient.query<{ unsafe: boolean }>(dialectRuntimeRoleUnsafeQuery(capabilities));
          assert.equal(adminUnsafe.rows[0]?.unsafe, true, "admin role must be flagged unsafe for runtime");
        } finally {
          adminClient.release();
        }

        // 2. Verify runtime role safety check passes
        const rtCheckClient = await runtimePool.connect();
        try {
          const rtCaps = await ensurePoolDialectCapabilities(runtimePool, rtCheckClient);
          assert.equal(rtCaps.engine, "opengauss");
          const rtUnsafe = await rtCheckClient.query<{ unsafe: boolean }>(dialectRuntimeRoleUnsafeQuery(rtCaps));
          assert.equal(rtUnsafe.rows[0]?.unsafe, false, "runtime role must be non-owner without rolsystemadmin");
        } finally {
          rtCheckClient.release();
        }

        // 3. Event ledger append, idempotent duplicate replay, op_conflict, revision_conflict, LSN/watermark
        const storeA = makePostgresTaskEventStore({ pool: runtimePool, scope: tenantA, repoId });
        const taskId = `task_og_${suffix}`;
        const taskBundle = makeTaskBundle(taskId, `op_og_1_${suffix}`, 1);
        const r1 = await storeA.append(taskBundle, 0, fence);
        assert.equal(r1.status, "applied");
        assert.equal(r1.revision, 1);

        // Idempotent duplicate replay (must not advance revision)
        const r1Dup = await storeA.append(taskBundle, 0, fence);
        assert.equal(r1Dup.status, "applied");
        assert.equal(r1Dup.revision, 1);
        assert.equal((await storeA.readHead())?.revision, 1);

        // Divergent intent on same opId -> op_conflict
        await assert.rejects(
          storeA.append(makeTaskBundle(taskId, `op_og_1_${suffix}`, 1, "Different title"), 0, fence),
          (error: unknown) => (error as { code?: string }).code === "op_conflict",
        );

        // Stale expectedRevision -> revision_conflict
        const factId1 = `F-${suffix.slice(-8).toUpperCase()}`;
        const factId2 = `F-${(Number(suffix.slice(-8)) + 1).toString().padStart(8, "0")}`;
        const fact1Bundle = makeFactBundle(factId1, `op_og_2_${suffix}`, 2, "semantic");
        await assert.rejects(
          storeA.append(fact1Bundle, 0, fence),
          (error: unknown) => (error as { code?: string }).code === "revision_conflict",
        );

        // Append two facts with distinct memoryClass values
        const r2 = await storeA.append(fact1Bundle, 1, fence);
        assert.equal(r2.status, "applied");
        assert.equal(r2.revision, 2);

        const fact2Bundle = makeFactBundle(factId2, `op_og_3_${suffix}`, 3, "procedural");
        const r3 = await storeA.append(fact2Bundle, 2, fence);
        assert.equal(r3.status, "applied");
        assert.equal(r3.revision, 3);

        // Verify LSN confirmation function and watermark advancement
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            const lsnCheck = await client.query<{ confirmed: boolean }>(
              "SELECT ha_is_lsn_sync_confirmed(pg_current_xlog_location()) AS confirmed",
            );
            assert.equal(lsnCheck.rows[0]?.confirmed, true);
            const wm = await client.query<{ confirmed_revision: string }>(
              "SELECT confirmed_revision::text FROM ha_repo_sync_watermarks WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
              [tenantA.tenantId, tenantA.projectId, repoId],
            );
            assert.equal(Number(wm.rows[0]?.confirmed_revision), 3);
          },
          tenantA,
        );

        // 4. Projection materialization + reads + ha_facts.memory_class B-Tree index under forced RLS
        const readBlob =
          (client: import("pg").PoolClient) =>
          async (sha256: string): Promise<Uint8Array | null> =>
            (
              await client.query<{ body: Buffer }>(
                "SELECT body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
                [tenantA.tenantId, tenantA.projectId, sha256],
              )
            ).rows[0]?.body ?? null;
        const eventsA = (await storeA.execute({
          operation: "events",
          afterRevision: 0,
        })) as readonly import("@harness-anything/kernel").CanonicalEventV1[];
        assert.equal(eventsA.length, 3);
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await materializePgProjectionEvents(client, tenantA, {
              events: eventsA,
              revision: 3,
              readContentBlob: readBlob(client),
            });
          },
          tenantA,
        );

        const sourceA = createPgTaskProjectionSource({ pool: runtimePool, scope: tenantA, repoId });
        const readTask = await sourceA.read(taskId);
        assert.equal(readTask.snapshot.task?.taskId, taskId);
        assert.equal(readTask.snapshot.task?.title, "OpenGauss compatibility task");

        const semanticFacts = await sourceA.searchFacts({ memoryClass: "semantic" });
        assert.equal(semanticFacts.facts.length, 1);
        assert.equal(semanticFacts.facts[0]?.factId, factId1);

        // Verify ha_facts.memory_class B-Tree index scan under forced RLS
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await client.query("SET LOCAL enable_seqscan = off");
            const explain = await client.query<{ "QUERY PLAN": unknown }>(
              `EXPLAIN (FORMAT JSON)
               SELECT fact_id, value FROM ha_facts
               WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND memory_class = $4`,
              [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch, "semantic"],
            );
            const planText = JSON.stringify(explain.rows[0]?.["QUERY PLAN"]);
            assert.match(
              planText,
              /ha_facts_memory_class/u,
              `expected ha_facts_memory_class index scan, got: ${planText}`,
            );
          },
          tenantA,
        );

        // 5. Multi-tenant RLS positive & negative isolation (including cross-tenant INSERT/UPDATE blocked with 42501)
        // 5a. Tenant B cannot see Tenant A's events, tasks, or facts
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            const eventsB = await client.query("SELECT event_id FROM ha_events WHERE tenant_id = $1", [
              tenantA.tenantId,
            ]);
            assert.equal(eventsB.rows.length, 0, "tenant B must see 0 rows of tenant A in ha_events");
            const factsB = await client.query("SELECT fact_id FROM ha_facts WHERE tenant_id = $1", [tenantA.tenantId]);
            assert.equal(factsB.rows.length, 0, "tenant B must see 0 rows of tenant A in ha_facts");
            const tasksB = await client.query("SELECT task_id FROM ha_task_snapshots WHERE tenant_id = $1", [
              tenantA.tenantId,
            ]);
            assert.equal(tasksB.rows.length, 0, "tenant B must see 0 rows of tenant A in ha_task_snapshots");
          },
          tenantB,
        );

        // 5b. Cross-tenant INSERT must fail with SQLSTATE 42501 (enforced by ha_enforce_scope_write_check trigger)
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await assert.rejects(
              client.query(
                `INSERT INTO ha_facts (tenant_id, project_id, policy_epoch, readers, fact_id, workspace_revision, value)
                 VALUES ($1, $2, $3, '{}', 'F-ILLEGAL', 1, '{"memoryClass":"decision_context"}'::jsonb)`,
                [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch],
              ),
              (error: unknown) => (error as { code?: string }).code === "42501",
              "cross-tenant INSERT must be rejected with SQLSTATE 42501",
            );
          },
          tenantB,
        );

        // 5c. Tenant B can write its own row, but cross-tenant UPDATE changing tenant_id must fail with 42501
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await client.query(
              `INSERT INTO ha_facts (tenant_id, project_id, policy_epoch, readers, fact_id, workspace_revision, value)
               VALUES ($1, $2, $3, '{}', 'F-TENANT-B', 1, '{"memoryClass":"decision_context"}'::jsonb)`,
              [tenantB.tenantId, tenantB.projectId, tenantB.policyEpoch],
            );
            await assert.rejects(
              client.query(
                `UPDATE ha_facts SET tenant_id = $1 WHERE tenant_id = $2 AND project_id = $3 AND policy_epoch = $4 AND fact_id = 'F-TENANT-B'`,
                [tenantA.tenantId, tenantB.tenantId, tenantB.projectId, tenantB.policyEpoch],
              ),
              (error: unknown) => (error as { code?: string }).code === "42501",
              "cross-tenant UPDATE must be rejected with SQLSTATE 42501",
            );
          },
          tenantB,
        );

        // 5d. Unscoped runtime session (no ha.* GUCs set) sees 0 rows and cannot INSERT (SQLSTATE 42501)
        const unscopedClient = await runtimePool.connect();
        try {
          const hidden = await unscopedClient.query("SELECT fact_id FROM ha_facts");
          assert.equal(hidden.rows.length, 0, "unscoped runtime session must see 0 rows");
          await assert.rejects(
            unscopedClient.query(
              `INSERT INTO ha_facts (tenant_id, project_id, policy_epoch, readers, fact_id, workspace_revision, value)
               VALUES ($1, $2, $3, '{}', 'F-UNSCOPED', 1, '{}'::jsonb)`,
              [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch],
            ),
            (error: unknown) => (error as { code?: string }).code === "42501",
            "unscoped INSERT must be rejected with SQLSTATE 42501",
          );
        } finally {
          unscopedClient.release();
        }

        // 6. G9-01: Empty lease writes SQL NULL, and lease reserve + currentLeaseForExecution handle both SQL NULL and historical JSON null
        const taskLegacyNullId = `task_og_legacy_${suffix}`;
        const r4 = await storeA.append(
          makeTaskBundle(taskLegacyNullId, `op_og_4_${suffix}`, 4, "Legacy JSON null task"),
          3,
          fence,
        );
        assert.equal(r4.revision, 4);
        const eventsAfterTask2 = (await storeA.execute({
          operation: "events",
          afterRevision: 3,
        })) as readonly import("@harness-anything/kernel").CanonicalEventV1[];
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await materializePgProjectionEvents(client, tenantA, { events: eventsAfterTask2, revision: 4 });
            // Verify newly materialized empty lease is stored as SQL NULL (not JSON 'null'::jsonb)
            const rawCheck = await client.query<{ is_sql_null: boolean }>(
              "SELECT raw_lease IS NULL AS is_sql_null FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
              [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch, taskId],
            );
            assert.equal(rawCheck.rows[0]?.is_sql_null, true, "new empty lease must be stored as SQL NULL");
            // Simulate a historical row storing JSON null scalar ('null'::jsonb)
            await client.query(
              "UPDATE ha_task_snapshots SET raw_lease='null'::jsonb WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
              [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch, taskLegacyNullId],
            );
          },
          tenantA,
        );
        const leaseNow = "2026-11-23T08:05:00.000Z";
        assert.equal(await sourceA.currentLease(taskId, leaseNow), null);
        assert.equal(await sourceA.currentLease(taskLegacyNullId, leaseNow), null);
        assert.equal(await sourceA.currentLeaseForExecution("exe_nonexistent", leaseNow), null);
        const lease: LeaseV1 = {
          schema: "lease/v1",
          taskId,
          executionId: `exe_og_${suffix}`,
          actor,
          source: "local",
          phase: "reserving",
          version: 0,
          ttlMs: 3_600_000,
          expiresAt: "2026-11-23T09:05:00.000Z",
        };
        const reserved = await changePgLease({
          pool: runtimePool,
          scope: tenantA,
          repoId,
          operation: "reserve",
          expected: lease,
          now: leaseNow,
        });
        assert.equal(reserved.phase, "reserving");
        assert.equal(
          (await sourceA.currentLeaseForExecution(lease.executionId, leaseNow))?.executionId,
          lease.executionId,
        );
        const held = await changePgLease({
          pool: runtimePool,
          scope: tenantA,
          repoId,
          operation: "activate",
          expected: reserved,
          now: leaseNow,
        });
        assert.equal(held.phase, "held");
        const released = await changePgLease({
          pool: runtimePool,
          scope: tenantA,
          repoId,
          operation: "release",
          expected: held,
          now: leaseNow,
        });
        assert.equal(released.phase, "released");
        const afterRelease = await sourceA.currentLeaseForExecution(lease.executionId, leaseNow);
        assert.equal(afterRelease?.phase, "released");
        assert.equal(afterRelease?.version, released.version);

        // 7. G9-02, G9-03, G9-05 & G9-06: Scoped authority-share guard, deterministic pre-head-UPDATE authority->head lock order, readStateDigest, and cold migration
        // 7a. G9-05: ha_acquire_repo_writer_epoch_share must fail closed (42501) and leave zero authority rows for read-only, unscoped, or mismatched-scope sessions
        const checkGrant = await createMigrationGrant(adminPool, `grant_check_${suffix}`, [tenantA]);
        try {
          const roRepoId = `repo_ro_denied_${suffix}`;
          await withPostgresTransaction(
            checkGrant.pool,
            async (client) => {
              await assert.rejects(
                client.query("SELECT public.ha_acquire_repo_writer_epoch_share($1, $2, $3, $4)", [
                  tenantA.tenantId,
                  tenantA.projectId,
                  tenantA.policyEpoch,
                  roRepoId,
                ]),
                (error: unknown) => (error as { code?: string }).code === "42501",
                "read-only migration grant role must not invoke ha_acquire_repo_writer_epoch_share even with matching scope GUCs",
              );
            },
            tenantA,
          );
          await assertNoAuthorityRow(
            adminPool,
            roRepoId,
            "read-only migration grant denial must not leave an authority row",
          );
          await assert.rejects(
            checkGrant.pool.query("SELECT public.ha_inherit_repo_writer_epoch()"),
            (error: unknown) => (error as { code?: string }).code === "42501",
          );
        } finally {
          await checkGrant.close();
        }
        await assert.rejects(
          runtimePool.query("SELECT public.ha_inherit_repo_writer_epoch()"),
          (error: unknown) => (error as { code?: string }).code === "42501",
        );
        // Legacy 1-arg unguarded overload must not exist
        await assert.rejects(
          runtimePool.query("SELECT public.ha_acquire_repo_writer_epoch_share($1)", [repoId]),
          (error: unknown) => (error as { code?: string }).code === "42883",
          "legacy 1-arg ha_acquire_repo_writer_epoch_share(text) must not exist",
        );
        // Unscoped runtime session (no ha.* GUCs) must be rejected with 42501 and leave zero authority rows
        const unscopedRepoId = `repo_unscoped_${suffix}`;
        const unscopedFenceClient = await runtimePool.connect();
        try {
          await assert.rejects(
            unscopedFenceClient.query("SELECT public.ha_acquire_repo_writer_epoch_share($1, $2, $3, $4)", [
              tenantA.tenantId,
              tenantA.projectId,
              tenantA.policyEpoch,
              unscopedRepoId,
            ]),
            (error: unknown) => (error as { code?: string }).code === "42501",
            "unscoped runtime session must fail closed with 42501",
          );
          await assert.rejects(
            unscopedFenceClient.query("SELECT public.ha_acquire_repo_writer_epoch_share($1, $2, $3, $4)", [
              null,
              null,
              null,
              unscopedRepoId,
            ]),
            (error: unknown) => (error as { code?: string }).code === "42501",
            "null scope arguments must fail closed with 42501 instead of returning NULL via STRICT",
          );
        } finally {
          unscopedFenceClient.release();
        }
        await assertNoAuthorityRow(
          adminPool,
          unscopedRepoId,
          "unscoped runtime denial must not create a ha_repo_writer_epochs row",
        );
        // Scoped runtime session (tenantB) with mismatched tenant/project/policy_epoch or blank repo_id must fail closed with 42501 and leave zero authority rows
        const crossTenantRepoId = `repo_cross_tenant_${suffix}`;
        const crossProjectRepoId = `repo_cross_project_${suffix}`;
        const crossEpochRepoId = `repo_cross_epoch_${suffix}`;
        for (const [label, args] of [
          ["mismatched tenant_id", [tenantA.tenantId, tenantA.projectId, tenantA.policyEpoch, crossTenantRepoId]],
          ["mismatched project_id", [tenantB.tenantId, "proj_other", tenantB.policyEpoch, crossProjectRepoId]],
          ["mismatched policy_epoch", [tenantB.tenantId, tenantB.projectId, tenantB.policyEpoch + 1, crossEpochRepoId]],
          ["blank target_repo_id", [tenantB.tenantId, tenantB.projectId, tenantB.policyEpoch, "   "]],
        ] as const) {
          await withPostgresTransaction(
            runtimePool,
            async (client) => {
              await assert.rejects(
                client.query("SELECT public.ha_acquire_repo_writer_epoch_share($1, $2, $3, $4)", [...args]),
                (error: unknown) => (error as { code?: string }).code === "42501",
                `${label} must fail closed with 42501`,
              );
            },
            tenantB,
          );
        }
        await assertNoAuthorityRow(
          adminPool,
          crossTenantRepoId,
          "mismatched tenant denial must not create a ha_repo_writer_epochs row",
        );
        await assertNoAuthorityRow(
          adminPool,
          crossProjectRepoId,
          "mismatched project denial must not create a ha_repo_writer_epochs row",
        );
        await assertNoAuthorityRow(
          adminPool,
          crossEpochRepoId,
          "mismatched policy_epoch denial must not create a ha_repo_writer_epochs row",
        );

        // 7b. readStateDigest matches across online materialization vs full rebuild
        // Clear the synthetic legacy JSON null and released lease on the two tasks by rebuilding cleanly from canonical events
        const canonicalEventsA = (await storeA.execute({
          operation: "events",
          afterRevision: 0,
        })) as readonly import("@harness-anything/kernel").CanonicalEventV1[];
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await rebuildPgProjection(client, tenantA, {
              events: canonicalEventsA,
              sourceRevision: 4,
              readContentBlob: readBlob(client),
            });
          },
          tenantA,
        );
        const digestBefore = await sourceA.readStateDigest();
        assert.match(digestBefore ?? "", /^sha256:[a-f0-9]{64}$/u);
        await withPostgresTransaction(
          runtimePool,
          async (client) => {
            await rebuildPgProjection(client, tenantA, {
              events: canonicalEventsA,
              sourceRevision: 4,
              readContentBlob: readBlob(client),
            });
          },
          tenantA,
        );
        assert.equal(await sourceA.readStateDigest(), digestBefore, "readStateDigest must be stable across rebuild");

        // 7c. G9-06: Warm append (existing ha_repo_heads row) vs concurrent migration freeze staged BEFORE UPDATE ha_repo_heads (zero wall-clock timers)
        const migrationRoot = mkdtempSync(path.join(tmpdir(), "ha-og-migration-"));
        try {
          initRepo(migrationRoot);
          const ogSource = await openPgMigrationEndpoint({ pool: adminPool, repoId, scope: tenantA });
          const sqliteTarget = openSqliteMigrationEndpoint({
            rootDir: migrationRoot,
            role: "target",
            repoId,
            scope: tenantA,
          });
          try {
            const warmBundle = makeDecisionBundle(`dec_OG_${suffix}`, `op_og_warm_${suffix}`, 5);
            let warmCommitted = false;
            await assert.rejects(
              migrateStorage({
                repoId,
                runId: `og_race_${suffix}`,
                exportDirectory: path.join(migrationRoot, "export-race"),
                target: sqliteTarget,
                source: {
                  ...ogSource,
                  async change(expected, next, activate) {
                    if (next.phase !== "freezing") return ogSource.change(expected, next, activate);
                    const enteredBeforeHeadUpdate = Promise.withResolvers<void>();
                    const releaseBeforeHeadUpdate = Promise.withResolvers<void>();
                    const warmStore = makePostgresTaskEventStore({
                      pool: runtimePool,
                      repoId,
                      scope: tenantA,
                      async readAuthoredDocument() {
                        // Runs inside authorizeReplacements: AFTER authority SHARE + SELECT ha_repo_heads FOR UPDATE,
                        // and STRICTLY BEFORE INSERT ha_events / UPDATE ha_repo_heads.
                        enteredBeforeHeadUpdate.resolve();
                        await releaseBeforeHeadUpdate.promise;
                        return null;
                      },
                      async project(client, value) {
                        await materializePgProjectionEvents(client, tenantA, {
                          ...value,
                          readContentBlob: readBlob(client),
                        });
                      },
                    });
                    const warmAppend = warmStore.append(warmBundle, 4, fence).then((res) => {
                      warmCommitted = true;
                      return res;
                    });
                    await enteredBeforeHeadUpdate.promise;

                    let freezing: Promise<unknown> | null = null;
                    let released = false;
                    let failed = false;
                    const releaseWarmAppend = () => {
                      if (released) return;
                      released = true;
                      releaseBeforeHeadUpdate.resolve();
                    };
                    try {
                      // Deterministic zero-timer proof #1: BEFORE UPDATE ha_repo_heads runs, warmAppend must already hold
                      // BOTH ha_repo_heads FOR UPDATE and ha_repo_writer_epochs FOR SHARE (under head-first order,
                      // ha_repo_writer_epochs FOR UPDATE NOWAIT would succeed here instead of throwing 55P03).
                      const probeClient = await adminPool.connect();
                      try {
                        await probeClient.query("BEGIN");
                        try {
                          await assert.rejects(
                            probeClient.query(
                              "SELECT repo_id FROM public.ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 FOR UPDATE NOWAIT",
                              [tenantA.tenantId, tenantA.projectId, repoId],
                            ),
                            (error: unknown) => (error as { code?: string }).code === "55P03",
                            "warm append must hold ha_repo_heads FOR UPDATE before UPDATE ha_repo_heads",
                          );
                        } finally {
                          await probeClient.query("ROLLBACK");
                        }
                        await probeClient.query("BEGIN");
                        try {
                          await assert.rejects(
                            probeClient.query(
                              "SELECT repo_id FROM public.ha_repo_writer_epochs WHERE repo_id=$1 FOR UPDATE NOWAIT",
                              [repoId],
                            ),
                            (error: unknown) => (error as { code?: string }).code === "55P03",
                            "warm append must already hold ha_repo_writer_epochs FOR SHARE before UPDATE ha_repo_heads",
                          );
                        } finally {
                          await probeClient.query("ROLLBACK");
                        }
                      } finally {
                        probeClient.release();
                      }

                      // Deterministic zero-timer proof #2: Start migration freeze BEFORE UPDATE ha_repo_heads and observe
                      // via pg_locks + pg_stat_activity that freeze blocks on ha_repo_writer_epochs
                      // (never acquiring authority and blocking on ha_repo_heads, which would deadlock on resume).
                      let freezeFinished = false;
                      freezing = ogSource.change(expected, next, activate).then(
                        () => {
                          freezeFinished = true;
                          return null;
                        },
                        (error: unknown) => {
                          freezeFinished = true;
                          return error;
                        },
                      );
                      let blockedOnAuthority = false;
                      let blockedOnHead = false;
                      for (let attempt = 0; attempt < 500 && !freezeFinished && !blockedOnAuthority; attempt += 1) {
                        const waiting = await adminPool.query<{ query: string }>(
                          `SELECT a.query
                           FROM pg_catalog.pg_stat_activity a
                           JOIN pg_catalog.pg_locks l ON l.pid = a.pid
                           WHERE a.datname = current_database()
                             AND a.pid <> pg_backend_pid()
                             AND NOT l.granted`,
                        );
                        blockedOnAuthority = waiting.rows.some((row) => row.query.includes("ha_repo_writer_epochs"));
                        blockedOnHead = waiting.rows.some((row) => row.query.includes("ha_repo_heads"));
                        assert.equal(
                          blockedOnHead,
                          false,
                          "lock inversion: freeze acquired authority and blocked on ha_repo_heads before head UPDATE",
                        );
                      }
                      assert.equal(
                        blockedOnAuthority,
                        true,
                        "migration freeze must be deterministically observed blocked on ha_repo_writer_epochs in pg_locks",
                      );
                      assert.equal(
                        freezeFinished,
                        false,
                        "migration freeze must wait for in-flight warm append holding authority SHARE lock",
                      );
                    } catch (error) {
                      failed = true;
                      throw error;
                    } finally {
                      releaseWarmAppend();
                      const res = await warmAppend.catch((error: unknown) => {
                        if (!failed) throw error;
                        return null;
                      });
                      if (!failed) assert.equal(res?.revision, 5);
                      if (failed) await freezing?.catch(() => undefined);
                    }
                    const freezeError = await freezing!;
                    assert.ok(freezeError, "freeze must reject stale preflight cut after warm append commits");
                    throw freezeError;
                  },
                },
              }),
              (error: unknown) => (error as { code?: string }).code === "storage_migration_mismatch",
            );
            assert.equal(warmCommitted, true);
            assert.equal(await ogSource.state(), null, "failed freeze must leave source unfrozen");

            // 7d. Full cold migration export (invokes createMigrationGrant + auditPgProjectionRows + replay verification) -> SQLite target
            const exported = await ogSource.export(`og_cold_${suffix}`);
            assert.equal(exported.length, 1);
            assert.equal(exported[0]?.counts.events, 5);
            await migrateStorage({
              repoId,
              runId: `og_cold_${suffix}`,
              exportDirectory: path.join(migrationRoot, "export-cold"),
              source: ogSource,
              target: sqliteTarget,
            });
            assert.equal(await sqliteTarget.marker(`og_cold_${suffix}`), true);
            const migratedTuples = await sqliteTarget.export(`og_cold_${suffix}`);
            assert.equal(migratedTuples.length, 1);
            assert.equal(migratedTuples[0]?.counts.events, 5);
            assert.deepEqual(migratedTuples[0]?.cut, exported[0]?.cut);
            assert.deepEqual(migratedTuples[0]?.projection, exported[0]?.projection);

            // 7e. Once frozen/migrated, subsequent warm append must fail closed with storage_migration_read_only
            await assert.rejects(
              storeA.append(
                makeFactBundle(
                  `F-${(Number(suffix.slice(-8)) + 3).toString().padStart(8, "0")}`,
                  `op_og_after_freeze_${suffix}`,
                  6,
                  "semantic",
                ),
                5,
                fence,
              ),
              (error: unknown) =>
                (error as { code?: string }).code === "revision_conflict" &&
                error instanceof Error &&
                /storage_migration_read_only/u.test(error.message),
            );
          } finally {
            await sqliteTarget.close();
            await ogSource.close();
          }
        } finally {
          removeTempRepository(migrationRoot);
        }
      } finally {
        await runtimePool.end();
        await adminPool.end();
      }
    },
  );
});
