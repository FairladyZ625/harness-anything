// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { withPostgresCommitGuard, withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgEpochTransactions } from "../../src/postgres/pg-epoch-transaction.ts";
import { assertEntityFactory } from "../entity-factory.assertions.ts";
import { openEntityStore } from "../../src/store/entity-store.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync, mkdtempSync } from "node:fs";
import path, { join } from "node:path";
import { assertWriterEpochFactory } from "../writer-epoch-factory.assertions.ts";
import { assertCanonicalFactoryLifecycle } from "../canonical-factory.assertions.ts";
import { resolveHarnessLayout, taskLifecycleWritePlan, type CanonicalEventStore } from "@harness-anything/kernel";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeTaskProjection, makeTaskProjectionReader } from "../../src/projection/rebuildable-task-projection.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { openPersistentWriterEpoch } from "../../src/writer-epoch.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { execFileSync } from "node:child_process";
import { openReplicationSlots } from "../../src/fleet-replication-slot.ts";
import { openFleetStorage } from "../../src/storage-daemon-composition.ts";
import type { TaskCreatedEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { assertContentBlobRangeContract } from "../content-blob-range.assertions.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  PG_SCHEMA_MIGRATION_REMEDIATION,
  PostgresSchemaMigrationError,
  createPgTaskQueryReader,
  migratePostgresSchema,
} from "../../src/pg/index.ts";
import {
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
  makePgCanonicalEventStore,
  makePostgresTaskEventStore,
} from "../../src/postgres/index.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { startManagedPostgresFixture } from "./managed-postgres.fixture.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-epoch-transaction", () => {
  test("PG writer epoch fence resists idle_in_transaction_session_timeout without leaking session state", async () => {
    const fixture = await pgRuntimeFixture();
    const authorityRole = "ha_epoch_timeout_probe";
    let authorityPool: Pool | undefined;
    try {
      await fixture.adminPool.query(`CREATE ROLE "${authorityRole}" LOGIN NOSUPERUSER BYPASSRLS`);
      await fixture.adminPool.query(`GRANT SELECT, INSERT, UPDATE ON ha_repo_writer_epochs TO "${authorityRole}"`);
      await fixture.adminPool.query(`GRANT SELECT ON ha_repo_heads TO "${authorityRole}"`);
      await fixture.adminPool.query(`ALTER ROLE "${authorityRole}" SET idle_in_transaction_session_timeout = '50ms'`);

      authorityPool = new Pool({
        connectionString: `postgres://${authorityRole}@127.0.0.1:${fixture.port}/${fixture.database}`,
        max: 1,
      });
      const configured = (
        await authorityPool.query<{ idle_in_transaction_session_timeout: string }>(
          "SHOW idle_in_transaction_session_timeout",
        )
      ).rows[0]!.idle_in_transaction_session_timeout;
      assert.equal(configured, "50ms");

      const epochs = pgEpochTransactions(authorityPool);
      const repoId = "pg-fence-idle-timeout";
      const holderId = "center-1";
      const now = "2026-11-13T00:00:00.000Z";
      try {
        const lease = await epochs.execute({ operation: "acquire", repoId, holderId, now });
        assert.ok(lease && typeof lease === "object");

        await epochs.execute({ operation: "begin", repoId, holderId, now, epoch: lease.epoch });
        // Wait inside PostgreSQL on a separate connection longer than the 50ms role timeout.
        await fixture.adminPool.query("SELECT pg_sleep(0.25)");
        await epochs.execute({ operation: "end", repoId, holderId, now });
      } finally {
        await epochs.close();
      }

      const after = (
        await authorityPool.query<{ idle_in_transaction_session_timeout: string }>(
          "SHOW idle_in_transaction_session_timeout",
        )
      ).rows[0]!.idle_in_transaction_session_timeout;
      assert.equal(after, "50ms", "SET LOCAL must revert when the fence transaction ends");
    } finally {
      await authorityPool?.end();
      await fixture.pool.end();
      await fixture.close();
    }
  });

  async function strict(fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>, enabled: boolean) {
    await fixture.adminPool.query(
      enabled ? "ALTER SYSTEM SET synchronous_standby_names='*'" : "ALTER SYSTEM RESET synchronous_standby_names",
    );
    await fixture.adminPool.query("SELECT pg_reload_conf()");
    while (
      (await fixture.adminPool.query("SHOW synchronous_standby_names")).rows[0]!.synchronous_standby_names !==
      (enabled ? "*" : "")
    ) {
      /* configuration acknowledgement */
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  test(
    "read-only epoch current/floor must not acquire WAL-bearing locks or claim COMMIT phase",
    { timeout: 60_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        pool = new Pool({ connectionString: fixture.managementConnectionString, max: 1 }),
        queries: string[] = [];
      const traced = new Proxy(pool, {
        get(target, key) {
          if (key === "connect")
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(connection, method) {
                  if (method === "query")
                    return (sql: string, args?: unknown[]) => {
                      queries.push(sql);
                      return connection.query(sql, args);
                    };
                  const value = Reflect.get(connection, method);
                  return typeof value === "function" ? value.bind(connection) : value;
                },
              });
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const epochs = pgEpochTransactions(traced);
      let pending: ReturnType<typeof epochs.execute> | undefined;
      try {
        await fixture.adminPool.query(
          "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at) VALUES('epoch-read-probe',1,'holder','2026-11-15T00:00:00.000Z')",
        );
        await strict(fixture, true);
        let done = false;
        let commitGuardCalls = 0;
        const read = (operation: "current" | "floor") =>
          withPostgresCommitGuard(
            async () => {
              commitGuardCalls++;
            },
            () =>
              epochs.execute({
                operation,
                repoId: "epoch-read-probe",
                holderId: "holder",
                now: "2026-11-15T00:00:00.000Z",
              }),
          );
        pending = read("current");
        void pending.then(() => {
          done = true;
        });
        let blocked: { pid: number; usename: string; query: string }[] = [];
        while (!done && !blocked.length)
          blocked = (
            await fixture.adminPool.query(
              "SELECT pid,usename,query FROM pg_stat_activity WHERE wait_event='SyncRep' AND state='active'",
            )
          ).rows;
        console.log("EPOCH_CURRENT_SYNCREP", JSON.stringify({ blocked, queries }));
        assert.deepEqual(
          blocked,
          [],
          "epoch current is a snapshot check; its FOR SHARE/COMMIT must not block backup admission or the next canonical write",
        );
        assert.deepEqual(await pending, {
          repoId: "epoch-read-probe",
          holderId: "holder",
          epoch: 1,
          version: 1,
          issuedAt: "2026-11-15T00:00:00.000Z",
        });
        assert.equal(await read("floor"), 1);
        assert.equal(commitGuardCalls, 0, "snapshot reads must leave the enclosing request's COMMIT phase untouched");
        assert.equal(queries.length, 2);
        assert.ok(queries.every((sql) => sql.startsWith("SELECT ") && !/FOR (?:SHARE|UPDATE)/u.test(sql)));

        const request = { repoId: "epoch-read-probe", holderId: "holder", now: "2026-11-15T00:00:00.000Z", epoch: 1 };
        await epochs.execute({ ...request, operation: "begin" });
        const contender = await fixture.adminPool.connect();
        try {
          await contender.query("BEGIN");
          await assert.rejects(
            contender.query("SELECT * FROM ha_repo_writer_epochs WHERE repo_id='epoch-read-probe' FOR UPDATE NOWAIT"),
            { code: "55P03" },
          );
          await contender.query("ROLLBACK");
          done = false;
          pending = withPostgresCommitGuard(
            async () => {
              commitGuardCalls++;
            },
            () => epochs.execute({ ...request, operation: "end" }),
          );
          void pending.then(() => {
            done = true;
          });
          blocked = [];
          while (!done && !blocked.length)
            blocked = (
              await contender.query(
                "SELECT pid,usename,query FROM pg_stat_activity WHERE wait_event='SyncRep' AND state='active'",
              )
            ).rows;
          console.log("EPOCH_FENCE_SYNCREP", JSON.stringify({ blocked, queries }));
          assert.deepEqual(blocked, [], "releasing the read-only held fence must discard row-lock WAL without SyncRep");
          await pending;
          assert.equal(commitGuardCalls, 0);
          await contender.query("BEGIN");
          await contender.query(
            "SELECT * FROM ha_repo_writer_epochs WHERE repo_id='epoch-read-probe' FOR UPDATE NOWAIT",
          );
          await contender.query("ROLLBACK");
        } finally {
          await contender.query("ROLLBACK");
          contender.release();
        }
      } finally {
        await strict(fixture, false);
        await pending;
        await epochs.close();
        await pool.end();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  test("PG writer epoch preserves continuityFloorEpoch across pre-upgrade and same-center restarts and advances it on retire, switchover floor, higher observed epoch, or migration change", async () => {
    const fixture = await pgRuntimeFixture();
    const pool = new Pool({ connectionString: fixture.managementConnectionString, max: 2 });
    const epochs = pgEpochTransactions(pool);
    const repoId = "pg-continuity-probe";
    const now = "2026-12-15T10:10:00.000Z";
    try {
      // Pre-upgrade row with continuity_floor_epoch = NULL at epoch 96.
      await fixture.adminPool.query(
        "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at) VALUES($1,96,'pre-upgrade-center',$2)",
        [repoId, now],
      );

      // First same-center restart: 96 -> 97, continuityFloorEpoch = 96 (in-flight 96 survives, <= 95 stays fenced).
      const lease97 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-97", now });
      assert.ok(lease97 && typeof lease97 === "object");
      assert.equal(lease97.epoch, 97);
      assert.equal(lease97.continuityFloorEpoch, 96);
      assert.deepEqual(await epochs.execute({ operation: "current", repoId, holderId: "center-97", now }), lease97);

      // Second same-center restart: 97 -> 98, continuityFloorEpoch remains 96.
      const lease98 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-98", now });
      assert.ok(lease98 && typeof lease98 === "object");
      assert.equal(lease98.epoch, 98);
      assert.equal(lease98.continuityFloorEpoch, 96);

      // Retire clears holder & floor; next acquire advances continuityFloorEpoch to 99.
      await epochs.execute({ operation: "retire", repoId, holderId: "center-98", now });
      assert.equal(await epochs.execute({ operation: "current", repoId, holderId: "center-98", now }), null);
      const lease99 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-99", now });
      assert.ok(lease99 && typeof lease99 === "object");
      assert.equal(lease99.epoch, 99);
      assert.equal(lease99.continuityFloorEpoch, 99);

      // Same-center restart preserves floor 99 (99 -> 100, floor stays 99).
      const lease100 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-100", now });
      assert.ok(lease100 && typeof lease100 === "object");
      assert.equal(lease100.epoch, 100);
      assert.equal(lease100.continuityFloorEpoch, 99);

      // Switchover floor advance (retire with floor) fences any holder and advances floor on next acquire.
      await epochs.execute({ operation: "retire", repoId, holderId: "switchover-other-holder", now, floor: 105 });
      assert.equal(await epochs.execute({ operation: "floor", repoId, holderId: "center-106", now }), 105);
      const lease106 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-106", now });
      assert.ok(lease106 && typeof lease106 === "object");
      assert.equal(lease106.epoch, 106);
      assert.equal(lease106.continuityFloorEpoch, 106);

      // Importing a higher observed epoch (> existing 106) advances continuityFloorEpoch to new epoch (121).
      const lease121 = await epochs.execute({ operation: "acquire", repoId, holderId: "center-121", now, floor: 120 });
      assert.ok(lease121 && typeof lease121 === "object");
      assert.equal(lease121.epoch, 121);
      assert.equal(lease121.continuityFloorEpoch, 121);

      // PG migration endpoint switchover writes continuity_floor_epoch = next.epoch and breaks same-center continuity.
      const migRepoId = "pg-continuity-migration";
      const endpoint = await openPgMigrationEndpoint({
        pool,
        repoId: migRepoId,
        scope: { tenantId: "tenant-mig", projectId: "proj-mig", policyEpoch: 0, readers: [] },
      });
      const preMig = await epochs.execute({ operation: "acquire", repoId: migRepoId, holderId: "old-center", now });
      assert.ok(preMig && typeof preMig === "object");
      const activatedRecord = {
        runId: "run-switchover-1",
        source: "sqlite:src",
        target: endpoint.id,
        role: "target" as const,
        phase: "target_activated" as const,
        epoch: 15,
        cut: canonicalLedgerCut(migRepoId, null),
      };
      await endpoint.change(null, activatedRecord, true);
      const persisted = (
        await fixture.adminPool.query<{
          writer_epoch: string;
          continuity_floor_epoch: string | null;
          continuity_epoch: string | null;
          writer_holder_id: string | null;
        }>(
          "SELECT writer_epoch, continuity_floor_epoch, continuity_epoch, writer_holder_id FROM ha_repo_writer_epochs WHERE repo_id=$1",
          [migRepoId],
        )
      ).rows[0]!;
      assert.equal(Number(persisted.writer_epoch), 15);
      assert.equal(Number(persisted.continuity_floor_epoch), 15);
      assert.equal(Number(persisted.continuity_epoch), 15);
      assert.equal(persisted.writer_holder_id, "migration:run-switchover-1");
      const postMig = await epochs.execute({ operation: "acquire", repoId: migRepoId, holderId: "new-center", now });
      assert.ok(postMig && typeof postMig === "object");
      assert.equal(postMig.epoch, 16);
      assert.equal(postMig.continuityFloorEpoch, 16);

      // Mixed-version N <-> N-1 regression (F1):
      // 1) N establishes continuityFloorEpoch = 1 across epochs 1 -> 2.
      const mixedRepoId = "pg-mixed-version-probe";
      const n1 = await epochs.execute({ operation: "acquire", repoId: mixedRepoId, holderId: "n-holder-1", now });
      assert.ok(n1 && typeof n1 === "object");
      assert.equal(n1.epoch, 1);
      assert.equal(n1.continuityFloorEpoch, 1);
      const n2 = await epochs.execute({ operation: "acquire", repoId: mixedRepoId, holderId: "n-holder-2", now });
      assert.ok(n2 && typeof n2 === "object");
      assert.equal(n2.epoch, 2);
      assert.equal(n2.continuityFloorEpoch, 1);

      // 2) Roll back to N-1: N-1 writes a source_resumed migration boundary at epoch 10 (exact N-1 SQL, does not touch
      //    continuity columns), then N-1 reacquires writer at epoch 11 (exact N-1 SQL, overwrites migration holder).
      const resumedRecord = {
        runId: "run-n-minus-1-abort",
        source: "postgres:src",
        target: "postgres:dst",
        role: "source",
        phase: "source_resumed",
        epoch: 10,
        cut: canonicalLedgerCut(mixedRepoId, null),
      };
      await fixture.adminPool.query(
        "UPDATE ha_repo_writer_epochs SET migration_control=$2::jsonb,writer_epoch=$3,writer_holder_id=$4 WHERE repo_id=$1",
        [mixedRepoId, JSON.stringify(resumedRecord), 10, "migration:run-n-minus-1-abort"],
      );
      await fixture.adminPool.query(
        "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=$3,writer_issued_at=$4 WHERE repo_id=$1",
        [mixedRepoId, 11, "n-minus-1-resumed-holder", now],
      );

      // 3) Upgrade back to N: current() does not expose stale floor 1, and acquire() sets continuityFloorEpoch = 11
      //    so pre-migration epochs (1, 2, 10) are permanently fenced while post-migration N-1 epoch 11 survives.
      const staleCurrent = await epochs.execute({
        operation: "current",
        repoId: mixedRepoId,
        holderId: "n-holder-12",
        now,
      });
      assert.ok(staleCurrent && typeof staleCurrent === "object");
      assert.equal(staleCurrent.continuityFloorEpoch, undefined);
      const nAfterMig = await epochs.execute({
        operation: "acquire",
        repoId: mixedRepoId,
        holderId: "n-holder-12",
        now,
      });
      assert.ok(nAfterMig && typeof nAfterMig === "object");
      assert.equal(nAfterMig.epoch, 12);
      assert.equal(nAfterMig.continuityFloorEpoch, 11);

      // 4) Roll back to N-1 again: exact N-1 retire (keeps continuity columns stale) -> exact N-1 acquire (epoch 13).
      await fixture.adminPool.query(
        "UPDATE ha_repo_writer_epochs SET writer_holder_id=NULL,writer_issued_at=NULL WHERE repo_id=$1 AND writer_holder_id=$2",
        [mixedRepoId, "n-holder-12"],
      );
      await fixture.adminPool.query(
        "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=$3,writer_issued_at=$4 WHERE repo_id=$1",
        [mixedRepoId, 13, "n-minus-1-after-retire", now],
      );

      // 5) Upgrade back to N: acquire() sets continuityFloorEpoch = 13 (fencing pre-retire epoch 12), and next N restart keeps 13.
      const nAfterRetire = await epochs.execute({
        operation: "acquire",
        repoId: mixedRepoId,
        holderId: "n-holder-14",
        now,
      });
      assert.ok(nAfterRetire && typeof nAfterRetire === "object");
      assert.equal(nAfterRetire.epoch, 14);
      assert.equal(nAfterRetire.continuityFloorEpoch, 13);
      const nNext = await epochs.execute({
        operation: "acquire",
        repoId: mixedRepoId,
        holderId: "n-holder-15",
        now,
      });
      assert.ok(nNext && typeof nNext === "object");
      assert.equal(nNext.epoch, 15);
      assert.equal(nNext.continuityFloorEpoch, 13);

      // 6) First-ever upgrade from an N-1 row that previously ran source_resumed (epoch 20) + N-1 acquire (epoch 21)
      //    with NULL continuity columns: N sets continuityFloorEpoch = 21 (fencing pre-migration <= 20, keeping 21).
      const preMigRepoId = "pg-pre-upgrade-source-resumed";
      await fixture.adminPool.query(
        "INSERT INTO ha_repo_writer_epochs(repo_id,writer_epoch,writer_holder_id,writer_issued_at,migration_control) VALUES($1,21,'n-minus-1-resumed',$2,$3::jsonb)",
        [preMigRepoId, now, JSON.stringify({ ...resumedRecord, epoch: 20 })],
      );
      const firstAfterPreMig = await epochs.execute({
        operation: "acquire",
        repoId: preMigRepoId,
        holderId: "n-holder-22",
        now,
      });
      assert.ok(firstAfterPreMig && typeof firstAfterPreMig === "object");
      assert.equal(firstAfterPreMig.epoch, 22);
      assert.equal(firstAfterPreMig.continuityFloorEpoch, 21);
    } finally {
      await epochs.close();
      await pool.end();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-daemon-ports", () => {
  test("daemon PG storage factories expose canonical lifecycle ports without local SQLite", async (t) => {
    const fixture = await pgRuntimeFixture(),
      rootDir = join(fixture.root, "workspace"),
      repoId = "pg-daemon-ports",
      storage = {
        backend: "postgres" as const,
        connectionString: fixture.connectionString,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-fixture"], policyEpoch: 1 },
      };
    let store: CanonicalEventStore | undefined, projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      store = makeTaskEventStore({ rootDir, repoId, storage });
      projection = makeTaskProjection({ rootDir, storage, eventStore: store });
      await t.test("canonical PostgreSQL store exposes bounded content blob reads", async (contentTest) => {
        const body = Buffer.from("canonical PG store range reads stay bounded"),
          sha256 = sha256Bytes(body);
        await withPostgresTransaction(
          fixture.pool,
          (client) =>
            client.query(
              "INSERT INTO ha_content_blobs (tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES ($1,$2,$3,$4,$5,$6,$7)",
              [
                storage.scope.tenantId,
                storage.scope.projectId,
                sha256,
                body.byteLength,
                body,
                storage.scope.readers,
                storage.scope.policyEpoch,
              ],
            ),
          storage.scope,
        );
        await assertContentBlobRangeContract(contentTest, store!, sha256, body);
      });
      const { events } = assertCanonicalFactoryLifecycle({
        store,
        projection,
        taskId: "task-pg-daemon",
        executionId: "execution-pg-daemon",
        reader: () => makeTaskProjectionReader({ repoId, storage }),
      });
      assertEntityFactory({
        store,
        open: () => openEntityStore(rootDir, { repoId, storage }),
        withReadSession: (read) => {
          const reader = makeTaskProjectionReader({ repoId, storage });
          try {
            reader.withSession(() => read());
          } finally {
            reader.close();
          }
        },
      });
      await t.test("projection catch-up warms an old declaration index without a full rebuild", async () => {
        const scope = storage.scope;
        await withPostgresTransaction(
          fixture.pool,
          async (client) => {
            await client.query(
              "DELETE FROM ha_entity_declaration_heads WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [scope.tenantId, scope.projectId, scope.policyEpoch],
            );
            await client.query(
              "UPDATE ha_projection_meta SET entity_declaration_watermark=0 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
              [scope.tenantId, scope.projectId, scope.policyEpoch],
            );
          },
          scope,
        );
        const progress: number[] = [],
          warmed = makeTaskProjection({
            rootDir,
            storage,
            eventStore: store!,
            catchUpLimit: 2,
            onProgress: ({ watermark }) => progress.push(watermark),
          });
        try {
          const receipt = warmed.catchUp!();
          assert.equal(receipt.watermark, store!.readHead()!.revision);
          assert.equal(receipt.metrics.maxBatchItems, 2);
          assert.equal(progress.at(-1), receipt.watermark);
          assert.equal((await warmed.catchUpAsync!()).metrics.reducedItems, 0);
        } finally {
          warmed.close();
        }
      });
      const createdAt = (taskId: string, revision: number): TaskCreatedEvent => {
        const base = events[0] as TaskCreatedEvent;
        return {
          ...base,
          taskId,
          workspaceRevision: revision,
          opId: `op-${taskId}`,
          eventId: `event-${taskId}`,
          payload: { ...base.payload, task: { ...base.payload.task, taskId } },
        };
      };
      for (const mode of ["local", "remote-center"] as const)
        await t.test(
          `PG ${mode} leaves Git unchanged and keeps materialized Task documents when the snapshot cache is missing`,
          async () => {
            const id = `pg-metadata-guard-${mode}`,
              root = join(fixture.root, id),
              taskId = `task_${id}`;
            mkdirSync(root, { recursive: true });
            initRepo(root);
            mkdirSync(join(root, "harness/context"), { recursive: true });
            writeFileSync(join(root, "harness/context/bootstrap.md"), "Unadmitted bootstrap prose\n");
            execFileSync("git", ["-C", root, "add", "harness/context/bootstrap.md"]);
            execFileSync("git", ["-C", root, "commit", "-qm", "bootstrap prose"]);
            const branch = execFileSync("git", ["-C", root, "symbolic-ref", "--short", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              head = () => execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
              initialHead = head(),
              configuration = {
                ...storage,
                scope: { ...storage.scope, projectId: id },
                gitFollower: { branch },
              },
              follower = makeTaskEventStore({ rootDir: root, repoId: id, storage: configuration, mode }),
              logical = `tasks/${taskId}-guard/INDEX.md`,
              body = "# Retained Task document\n",
              claim = {
                path: logical,
                sha256: sha256Bytes(Buffer.from(body)),
                size: Buffer.byteLength(body),
                mediaType: "text/markdown" as const,
                policyId: "typed-machine-writer/v1" as const,
              },
              base = createdAt(taskId, 1),
              event = {
                ...base,
                payload: { ...base.payload, task: { ...base.payload.task, title: "Guard" }, documentClaims: [claim] },
              };
            try {
              follower.append({
                event,
                plan: taskLifecycleWritePlan(event),
                blobs: [{ sha256: claim.sha256, size: claim.size, mediaType: claim.mediaType, body }],
              });
              await follower.settlePendingMaterialization!("metadata guard initial");
              assert.equal(follower.materializationHealth().state, "ok");
              assert.equal(
                readFileSync(join(root, "harness/context/bootstrap.md"), "utf8"),
                "Unadmitted bootstrap prose\n",
              );
              assert.equal(follower.currentCommit(), null);
              assert.equal(Object.hasOwn(follower.followerStatus(), "git"), false);
              assert.deepEqual(follower.followerStatus().worktree.cut, follower.currentCut());
              assert.equal(head(), initialHead);
              const marker = join(resolveHarnessLayout(root).localRoot, "fleet-materialized.json"),
                before = readFileSync(marker, "utf8");
              await withPostgresTransaction(
                fixture.pool,
                (client) =>
                  client.query(
                    "DELETE FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
                    [
                      configuration.scope.tenantId,
                      configuration.scope.projectId,
                      configuration.scope.policyEpoch,
                      taskId,
                    ],
                  ),
                configuration.scope,
              );
              await follower.settlePendingMaterialization!("metadata guard corrupt");
              assert.equal(follower.materializationHealth().state, "failed");
              assert.equal(readFileSync(join(resolveHarnessLayout(root).authoredRoot, logical), "utf8"), body);
              assert.equal(readFileSync(marker, "utf8"), before);
              assert.equal(head(), initialHead);
              const rebuilt = makeTaskProjection({ rootDir: root, storage: configuration, eventStore: follower });
              try {
                rebuilt.rebuild();
              } finally {
                rebuilt.close();
              }
              await follower.settlePendingMaterialization!("metadata guard repaired");
              assert.equal(follower.materializationHealth().state, "ok");
            } finally {
              await follower.drain();
            }
          },
        );
      await t.test(
        "failed PG tree publication retries its durable cut without another append",
        { timeout: 5_000 },
        async () => {
          const retryRoot = join(fixture.root, "tree-follower-retry"),
            marker = join(retryRoot, ".harness", "fleet-materialized.json"),
            retryRepoId = "pg-tree-follower-retry";
          mkdirSync(join(retryRoot, ".harness"), { recursive: true });
          writeFileSync(marker, "{\n");
          let reportFailure!: () => void, reportRecovery!: () => void;
          const failureReported = new Promise<void>((resolve) => {
              reportFailure = resolve;
            }),
            recoveryReported = new Promise<void>((resolve) => {
              reportRecovery = resolve;
            }),
            retryStore = makeTaskEventStore({
              rootDir: retryRoot,
              repoId: retryRepoId,
              storage: {
                ...storage,
                scope: { ...storage.scope, tenantId: "tenant-tree-retry", projectId: "project-tree-retry" },
              },
              onMaterializationHealthChange: (health) => {
                if (health.state === "failed") reportFailure();
                else if (health.state === "ok") reportRecovery();
              },
            }),
            event = createdAt("task-pg-tree-follower-retry", 1);
          try {
            const receipt = retryStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
            assert.equal(receipt.status, "applied");
            await failureReported;
            unlinkSync(marker);
            await recoveryReported;
            assert.equal(retryStore.readHead()?.revision, 1);
            assert.equal(retryStore.materializationHealth().state, "ok");
            assert.equal(JSON.parse(readFileSync(marker, "utf8")).revision, 1);
          } finally {
            await retryStore.drain();
          }
        },
      );
      await t.test("two node transactions compete for the same canonical revision", async () => {
        const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope: storage.scope }),
          before = store!.readHead()!.revision,
          fence = { repoId, holderId: "direct-store", epoch: 1 },
          results = await Promise.allSettled(
            ["node-one", "node-two"].map((node) => {
              const event = createdAt(`task-${node}`, before + 1);
              return backend.eventStore.append(
                { event, plan: taskLifecycleWritePlan(event), blobs: [] },
                before,
                fence,
              );
            }),
          );
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
        assert.equal(rejected.reason.code, "revision_conflict");
        const stream = store!.read();
        assert.equal(stream.revision, before + 1);
        assert.equal(stream.events.length, stream.revision);
        let cursor: string | null = null,
          done = false,
          count = 0;
        const replayed: (typeof stream.events)[number][] = [];
        for (let pages = 0; pages < stream.revision + 1 && !done; pages++) {
          const page = store!.readBatch(cursor, 2);
          assert.equal(page.sourceRevision, stream.revision);
          assert.ok(page.events.length > 0 && page.events.length <= 2);
          assert.equal(page.cursor, String(page.events.at(-1)?.workspaceRevision));
          replayed.push(...page.events);
          count += page.events.length;
          cursor = page.cursor;
          done = page.done;
        }
        assert.equal(done, true);
        assert.equal(count, stream.revision);
        assert.deepEqual(replayed, stream.events);
        assert.deepEqual(store!.readBatch(cursor, 2), {
          accessedItems: 0,
          cursor,
          done: true,
          events: [],
          sourceRevision: stream.revision,
        });
        assert.notEqual(cursor, null, "a nonempty tail cursor still terminates on done");
        console.log("PG_TWO_NODE_COMPETITION accepted=1 rejected=1 code=revision_conflict");
      });
      const paths = readdirSync(fixture.root, { recursive: true }).map(String);
      assert.deepEqual(
        paths.filter((name) => /\.sqlite(?:$|-)/u.test(name)),
        [],
      );
      console.log("PG_DAEMON_PORTS lifecycle=done SQLiteFiles=0");
      await t.test("durable node slots use PG and preserve ACK fencing", () => {
        const slots = openReplicationSlots(join(fixture.root, "slots.sqlite"), { [repoId]: storage }),
          source = openFleetStorage({ rootDir, repoId, storage });
        try {
          const position = source.replicationPosition(),
            prior = slots.claim({ repoId, nodeId: "node-one" }, position.history),
            lease = slots.claim({ repoId, nodeId: "node-one" }, position.history);
          assert.equal(slots.current(prior), false);
          slots.acknowledge(lease, { durable: position, applied: position }, position);
          assert.equal(slots.minimumAck(repoId, position.history), position.sequence);
          assert.throws(
            () => slots.acknowledge(prior, { durable: position, applied: position }, position),
            /replication session fenced/u,
          );
          assert.throws(
            () =>
              slots.acknowledge(
                lease,
                { durable: { ...position, sequence: position.sequence + 1 }, applied: position },
                position,
              ),
            /ACK exceeds/u,
          );
          slots.removeNode("node-one");
          assert.deepEqual(slots.list(), []);
          assert.equal(existsSync(join(fixture.root, "slots.sqlite")), false);
        } finally {
          source.close();
          slots.close();
        }
        // Leftover pre-migration replication-slots.sqlite rows for a PG-backed repo must never leak into list(),
        // while slots for repositories still using SQLite remain visible.
        const mixedSlotsFile = join(fixture.root, "mixed-slots.sqlite");
        const legacySqliteSlots = openReplicationSlots(mixedSlotsFile);
        try {
          legacySqliteSlots.claim({ repoId, nodeId: "stale-sqlite-node" }, "old-sqlite-history");
          legacySqliteSlots.claim({ repoId: "sqlite-only-repo", nodeId: "sqlite-node" }, "sqlite-only-history");
        } finally {
          legacySqliteSlots.close();
        }
        const mixedSlots = openReplicationSlots(mixedSlotsFile, { [repoId]: storage });
        try {
          mixedSlots.claim({ repoId, nodeId: "pg-node" }, "pg-history");
          const listed = mixedSlots.list();
          assert.deepEqual(
            listed.map((row) => ({ repoId: row.repoId, nodeId: row.nodeId, history: row.history })),
            [
              { repoId: "sqlite-only-repo", nodeId: "sqlite-node", history: "sqlite-only-history" },
              { repoId, nodeId: "pg-node", history: "pg-history" },
            ],
          );
          mixedSlots.removeNode("pg-node");
        } finally {
          mixedSlots.close();
        }
      });
      await t.test("shared writer epoch factory contract", async () => {
        await assertWriterEpochFactory({
          rootDir: join(fixture.root, "epoch-shared"),
          repoId: "pg-shared-epoch",
          storage: { ...storage, materialize: false, authorityConnectionString: fixture.managementConnectionString },
        });
      });
      await t.test("slot and epoch runtime connections reject schema-owner credentials", () => {
        const unsafe = {
            ...storage,
            connectionString: fixture.managementConnectionString,
            authorityConnectionString: fixture.managementConnectionString,
          },
          slots = openReplicationSlots(join(fixture.root, "unsafe-slots.sqlite"), { [repoId]: unsafe }),
          authority = openPersistentWriterEpoch({ stateRoot: join(fixture.root, "unsafe-epochs"), storage: unsafe });
        try {
          const denied = (error: Error & { code?: string }) => error.code === "pg_runtime_role_unsafe";
          assert.throws(() => slots.claim({ repoId, nodeId: "unsafe" }, "history"), denied);
          assert.throws(() => authority.current(repoId), denied);
        } finally {
          slots.close();
          authority.close();
        }
      });
      await t.test(
        "PG accepts documents without publishing files or Git when materialization is disabled",
        async () => {
          let publications = 0;
          const id = "pg-disabled-tree",
            root = join(fixture.root, id),
            logical = "context/disabled.md",
            disabled = makeTaskEventStore({
              rootDir: root,
              repoId: id,
              storage: { ...storage, scope: { ...storage.scope, projectId: id }, materialize: false },
              onMaterializationHealthChange: () => {
                publications++;
              },
            });
          try {
            const receipt = disabled.append(docBundle(disabled, "database only", 1, "disabled-document", logical));
            assert.equal(receipt.status, "applied");
            await disabled.settlePendingMaterialization!("disabled tree");
            assert.equal(disabled.readHead()?.revision, 1);
            assert.equal(disabled.currentCommit(), null);
            assert.equal(Object.hasOwn(disabled.followerStatus(), "git"), false);
            assert.equal(disabled.followerStatus().worktree.status, "pending");
            assert.equal(disabled.materializationHealth().pendingWalEvents, 0);
            assert.equal(existsSync(resolveHarnessLayout(root).authoredRoot), false);
            assert.throws(() => disabled.materialize({ paths: [logical] }), /disabled/u);
            assert.equal(publications, 1);
            disabled.append(docBundle(disabled, "second", 2, "next-document", "context/next.md"));
          } finally {
            await disabled.drain();
          }
          assert.equal(publications, 1, "append must not enqueue an automatic disabled-tree settlement");
        },
      );
      for (const named of [false, true])
        await t.test(
          `PG without Git rejects stale ${named ? "named-path" : "whole-tree"} materialization`,
          async () => {
            const id = `pg-stale-tree-${named}`,
              root = join(fixture.root, id),
              configuration = {
                ...storage,
                scope: { ...storage.scope, projectId: id },
                authorityConnectionString: fixture.managementConnectionString,
              },
              first = openPersistentWriterEpoch({ stateRoot: root, storage: configuration, holderId: "old" }),
              second = openPersistentWriterEpoch({ stateRoot: root, storage: configuration, holderId: "new" }),
              lease = first.acquire(id),
              old = makeTaskEventStore({
                rootDir: root,
                repoId: id,
                storage: configuration,
                writerFence: () => lease,
                withAppendFence: (operation) => first.withAppendFence(id, lease.epoch, lease.holderId, operation),
                withFollowerFence: (operation) => first.withFollowerFence(id, lease.epoch, lease.holderId, operation),
              }),
              logical = "context/epoch.md",
              target = join(resolveHarnessLayout(root).authoredRoot, logical);
            try {
              old.append(docBundle(old, "old cut", 1, "old-cut", logical));
              old.materialize();
              second.acquire(id);
              writeFileSync(target, "operator bytes");
              const marker = join(resolveHarnessLayout(root).localRoot, "fleet-materialized.json"),
                before = readFileSync(marker, "utf8");
              assert.throws(
                () => old.materialize(named ? { paths: [logical] } : undefined),
                (error: { code?: string }) => error.code === "writer_epoch_stale",
              );
              assert.equal(readFileSync(target, "utf8"), "operator bytes");
              assert.equal(readFileSync(marker, "utf8"), before);
            } finally {
              await old.drain();
              first.close();
              second.close();
            }
          },
        );
      await t.test("PG takeover during content preparation cannot regress the successor's tree or marker", async () => {
        let armed = false,
          successor: CanonicalEventStore | undefined;
        const id = "pg-tree-takeover",
          root = join(fixture.root, id),
          configuration = {
            ...storage,
            scope: { ...storage.scope, projectId: id },
            authorityConnectionString: fixture.managementConnectionString,
          },
          first = openPersistentWriterEpoch({ stateRoot: root, storage: configuration, holderId: "old" }),
          second = openPersistentWriterEpoch({ stateRoot: root, storage: configuration, holderId: "new" }),
          lease = first.acquire(id),
          old = makeTaskEventStore({
            rootDir: root,
            repoId: id,
            storage: configuration,
            writerFence: () => lease,
            withFollowerFence: (operation) => {
              // The old body's durable temporary proves preparation finished, before its final rename.
              if (
                armed &&
                readdirSync(join(layout.authoredRoot, "context")).some(
                  (name) => name.startsWith("epoch.md.") && name.endsWith(".tmp"),
                )
              ) {
                armed = false;
                const next = second.acquire(id);
                successor = makeTaskEventStore({
                  rootDir: root,
                  repoId: id,
                  storage: configuration,
                  writerFence: () => next,
                  withFollowerFence: (publish) => second.withFollowerFence(id, next.epoch, next.holderId, publish),
                });
                successor.append(docBundle(successor, "new cut", 2, "new-cut", logical));
                successor.materialize();
              }
              return first.withFollowerFence(id, lease.epoch, lease.holderId, operation);
            },
          }),
          layout = resolveHarnessLayout(root),
          logical = "context/epoch.md",
          target = join(layout.authoredRoot, logical),
          markerPath = join(layout.localRoot, "fleet-materialized.json");
        try {
          old.append(docBundle(old, "old cut", 1, "old-cut", logical));
          old.materialize();
          unlinkSync(target);
          armed = true;
          assert.throws(
            () => old.materialize(),
            (error: { code?: string }) => error.code === "writer_epoch_stale",
          );
          assert.equal(armed, false, "takeover completed while the old owner's body was staged");
          assert.equal(readFileSync(target, "utf8"), "new cut");
          assert.equal(JSON.parse(readFileSync(markerPath, "utf8")).revision, 2);
        } finally {
          await old.drain();
          await successor?.drain();
          first.close();
          second.close();
        }
      });
      await t.test("PG follower and append fences use independent query owners", () => {
        const configuration = { ...storage, authorityConnectionString: fixture.managementConnectionString },
          epochs = openPersistentWriterEpoch({
            stateRoot: join(fixture.root, "parallel-epochs"),
            storage: configuration,
          }),
          lease = epochs.acquire(repoId);
        try {
          epochs.withFollowerFence(repoId, lease.epoch, lease.holderId, () => {
            epochs.withAppendFence(repoId, lease.epoch, lease.holderId, () => {
              epochs.assert(repoId, lease.epoch, lease.holderId);
            });
            // Snapshot dispatch would fail with "A PG append fence is already held" if
            // follower and append shared a PgTaskQueryReader's retained transaction.
            assert.equal(epochs.current(repoId)?.epoch, lease.epoch);
          });
        } finally {
          epochs.close();
        }
      });
      await t.test("restart allocates a newer PG epoch and fences the former center", () => {
        const configuration = { ...storage, authorityConnectionString: fixture.managementConnectionString },
          first = openPersistentWriterEpoch({
            stateRoot: join(fixture.root, "epochs"),
            holderId: "center-one",
            storage: configuration,
          }),
          second = openPersistentWriterEpoch({
            stateRoot: join(fixture.root, "epochs"),
            holderId: "center-two",
            storage: configuration,
          });
        try {
          const old = first.acquire(repoId),
            next = second.acquire(repoId);
          assert.ok(next.epoch > old.epoch);
          assert.throws(
            () => first.assert(repoId, old.epoch),
            (error: Error & { code?: string }) => error.code === "writer_epoch_stale",
          );
          second.assert(repoId, next.epoch);
          assert.equal(existsSync(join(fixture.root, "epochs", "writer-epochs", `${repoId}.sqlite`)), false);
        } finally {
          first.close();
          second.close();
        }
      });
    } finally {
      projection?.close();
      await store?.drain();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-runtime-ddl-migration", () => {
  test("PostgreSQL 18.3 least-privilege runtime preflight and online idempotent DDL migration", async () => {
    const fixture = await startManagedPostgresFixture(),
      runtimePassword = `rt_${randomUUID().replaceAll("-", "")}`,
      adminPassword = `adm_${randomUUID().replaceAll("-", "")}`,
      { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT,
      workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-ddl-mig-"));
    initRepo(workDir);
    const sqlite = makeTaskEventStore({ repoId: "pg-ddl-mig-fixture", rootDir: workDir });

    let runtimePool: Pool | undefined;
    try {
      await fixture.adminPool.query(`ALTER ROLE postgres WITH PASSWORD '${adminPassword}'`);
      await fixture.adminPool.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
      await fixture.adminPool.query(
        `CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${runtimePassword}'`,
      );
      await fixture.adminPool.query(`CREATE ROLE "${roles.migration}" ${roleAttributes.migration}`);
      await fixture.adminPool.query(`GRANT pg_read_all_stats TO "${roles.schemaOwner}" WITH INHERIT TRUE`);
      await fixture.adminPool.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);

      const managementUrl = `postgres://postgres:${adminPassword}@127.0.0.1:${fixture.port}/postgres`,
        runtimeUrl = `postgres://${roles.runtime}:${runtimePassword}@127.0.0.1:${fixture.port}/postgres`;

      // Fresh empty DB: --check reports missing tables; ha_runtime is refused for DDL; apply initializes schema.
      const emptyCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
      assert.equal(emptyCheck.ok, false);
      assert.equal(emptyCheck.code, "pg_schema_migration_required");
      assert.equal(emptyCheck.target.includes(adminPassword), false);
      assert.ok(emptyCheck.inspection.missingTables.includes("ha_content_blobs"));
      assert.ok(emptyCheck.inspection.missingTables.includes("ha_events"));

      await assert.rejects(
        () => migratePostgresSchema({ connectionString: runtimeUrl, mode: "apply" }),
        (err: unknown) =>
          err instanceof PostgresSchemaMigrationError &&
          err.code === "pg_migration_role_forbidden" &&
          err.message.includes(roles.runtime),
      );

      const bootstrapApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
      assert.equal(bootstrapApply.ok, true);
      assert.equal(bootstrapApply.effectiveSchemaOwner, roles.schemaOwner);
      assert.equal(bootstrapApply.migrationRequired, false);
      const membershipIndex = async () =>
        (await fixture.adminPool.query("SELECT to_regclass('ha_command_outcomes_members_gin_idx') AS name")).rows[0]
          .name;
      assert.equal(await membershipIndex(), null);

      // Simulate blue-green upgrade onto a legacy pre-PR-#4929 database missing ha_content_blobs.storage_backend.
      const legacyBody = Buffer.from("legacy-inline-blob-preserved-across-online-ddl");
      const legacySha = sha256Bytes(legacyBody);
      await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
      try {
        await fixture.adminPool.query(
          "CREATE INDEX ha_command_outcomes_members_gin_idx ON ha_command_outcomes USING gin (member_op_ids)",
        );
        await fixture.adminPool.query("DROP INDEX ha_command_outcomes_last_revision_idx");
        await fixture.adminPool.query("DROP TABLE ha_content_blobs");
        await fixture.adminPool.query(`CREATE TABLE ha_content_blobs (
          tenant_id text NOT NULL,
          project_id text NOT NULL,
          sha256 text NOT NULL,
          size bigint NOT NULL CHECK (size >= 0),
          body bytea NOT NULL,
          readers text[] NOT NULL DEFAULT '{}',
          policy_epoch bigint NOT NULL,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (tenant_id, project_id, sha256),
          CHECK (octet_length(body) = size)
        )`);
        await fixture.adminPool.query(
          "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
          ["tenant-mig", "project-mig", legacySha, legacyBody.byteLength, legacyBody, ["reader-a"], 1],
        );
        await fixture.adminPool.query(`REVOKE SELECT ON ha_projection_meta FROM "${roles.runtime}"`);
      } finally {
        await fixture.adminPool.query("RESET ROLE");
      }

      // Case 1: --check and --dry-run detect exact missing columns, legacy NOT NULL, constraints, RLS, and grants.
      const legacyCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
      assert.equal(legacyCheck.ok, false);
      assert.equal(legacyCheck.code, "pg_schema_migration_required");
      assert.deepEqual(legacyCheck.inspection.missingColumns, ["ha_content_blobs.storage_backend"]);
      assert.deepEqual(legacyCheck.inspection.legacyNotNullColumns, ["ha_content_blobs.body"]);
      assert.deepEqual(legacyCheck.inspection.missingConstraints, [
        "ha_content_blobs.ha_content_blobs_body_backend_check",
        "ha_content_blobs.ha_content_blobs_storage_backend_check",
      ]);
      assert.ok(legacyCheck.inspection.missingRlsTables.includes("ha_content_blobs"));
      assert.ok(legacyCheck.inspection.missingRuntimePrivileges.includes(`${roles.runtime}:ha_projection_meta:SELECT`));

      const dryRun = await migratePostgresSchema({ connectionString: managementUrl, mode: "dry-run" });
      assert.equal(dryRun.ok, true);
      assert.equal(dryRun.migrationRequired, true);
      assert.equal(dryRun.plan?.indexBuild, "concurrent");
      // Verify dry-run performed zero DDL mutations.
      const postDryRunCols = await fixture.adminPool.query(
        "SELECT attname FROM pg_attribute WHERE attrelid = 'ha_content_blobs'::regclass AND attname = 'storage_backend'",
      );
      assert.equal(postDryRunCols.rowCount, 0);

      // Case 4: ha_runtime is refused for migration AND fails fast on startup with structured diagnostic.
      await assert.rejects(
        () => migratePostgresSchema({ connectionString: runtimeUrl, mode: "apply" }),
        (err: unknown) => err instanceof PostgresSchemaMigrationError && err.code === "pg_migration_role_forbidden",
      );

      const scope = { tenantId: "tenant-mig", projectId: "project-mig", policyEpoch: 1, readers: ["reader-a"] };
      assert.throws(
        () =>
          createPgTaskQueryReader({
            connectionString: runtimeUrl,
            repoId: "mig-repo",
            path: workDir,
            scope,
            requireRuntimeRole: true,
          }),
        (err: unknown) => {
          const record = err as Record<string, unknown>;
          return (
            err instanceof Error &&
            record.code === "pg_schema_migration_required" &&
            record.nextAction === PG_SCHEMA_MIGRATION_REMEDIATION &&
            err.message.includes("ha_content_blobs.storage_backend") &&
            err.message.includes("ha migrate pg")
          );
        },
      );

      assert.throws(
        () =>
          makePgCanonicalEventStore({
            storage: { backend: "postgres", connectionString: runtimeUrl, scope },
            repoId: "mig-repo",
            rootDir: workDir,
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "pg_schema_migration_required" &&
          err.message.includes("ha_content_blobs.storage_backend"),
      );

      // Case 2: ha_schema_owner executes online migration TWICE (100% idempotent) and preserves legacy rows.
      const firstApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
      assert.equal(firstApply.ok, true);
      assert.equal(firstApply.effectiveSchemaOwner, roles.schemaOwner);
      assert.equal(firstApply.before?.migrationRequired, true);
      assert.equal(firstApply.after?.migrationRequired, false);

      const secondApply = await migratePostgresSchema({ connectionString: managementUrl, mode: "apply" });
      assert.equal(secondApply.ok, true);
      assert.equal(secondApply.effectiveSchemaOwner, roles.schemaOwner);
      assert.equal(secondApply.before?.migrationRequired, false);
      assert.equal(secondApply.after?.migrationRequired, false);

      const indexes = await fixture.adminPool.query(
        `SELECT indexrelid::regclass::text AS name FROM pg_index WHERE indisvalid AND indisready
           AND indexrelid IN ('ha_command_outcomes_last_revision_idx'::regclass,'ha_command_outcomes_pkey'::regclass)`,
      );
      assert.equal(indexes.rowCount, 2, "both receipt readers seek the command range and primary key");
      assert.equal(await membershipIndex(), null);
      const postCheck = await migratePostgresSchema({ connectionString: managementUrl, mode: "check" });
      assert.equal(postCheck.ok, true);
      assert.equal(postCheck.migrationRequired, false);

      const preserved = (
        await fixture.adminPool.query<{ readonly storage_backend: string; readonly body: Buffer }>(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, legacySha],
        )
      ).rows[0]!;
      assert.equal(preserved.storage_backend, "pg");
      assert.deepEqual(preserved.body, legacyBody);

      // Least-privilege invariants: ha_event_entity_refs has no UPDATE; ha_runtime has no BYPASSRLS or DDL privileges.
      const refAcl = (
        await fixture.adminPool.query<{
          readonly allowed: boolean;
          readonly updates: boolean;
          readonly rolbypassrls: boolean;
        }>(
          `SELECT rolbypassrls,
                  (has_table_privilege(rolname,'ha_event_entity_refs','SELECT')
                    AND has_table_privilege(rolname,'ha_event_entity_refs','INSERT')
                    AND has_table_privilege(rolname,'ha_event_entity_refs','DELETE')) AS allowed,
                  has_table_privilege(rolname,'ha_event_entity_refs','UPDATE') AS updates
           FROM pg_roles WHERE rolname = $1`,
          [roles.runtime],
        )
      ).rows[0]!;
      assert.equal(refAcl.allowed, true);
      assert.equal(refAcl.updates, false);
      assert.equal(refAcl.rolbypassrls, false);

      runtimePool = new Pool({ connectionString: runtimeUrl, max: 2 });
      await assert.rejects(() => runtimePool!.query("CREATE TABLE forbidden_runtime_ddl (id int)"), { code: "42501" });

      // Case 3: ha_runtime attaches and writes/reads canonical events + content blobs with zero errors.
      const runtimeReader = createPgTaskQueryReader({
        connectionString: runtimeUrl,
        repoId: "mig-repo",
        path: workDir,
        scope,
        requireRuntimeRole: true,
      });
      try {
        const cut = runtimeReader.withSession((queries) => queries.readCut());
        assert.equal(cut.watermark, 0);
      } finally {
        runtimeReader.close();
      }

      const store = makePostgresTaskEventStore({ pool: runtimePool, repoId: "mig-repo", scope });
      const newBody = Buffer.from("post-migration-runtime-blob-payload");
      const newSha = sha256Bytes(newBody);
      const appendBundle = docBundle(sqlite, newBody.toString("utf8"), 1, "op-post-mig-1", "harness/post-mig.md");
      await store.append(appendBundle, 0, { repoId: "mig-repo", holderId: "writer-post-mig", epoch: 1 });

      const rangeBytes = (await store.execute({
        operation: "content-range",
        sha256: newSha,
        offset: 0,
        maxBytes: newBody.byteLength,
      })) as Uint8Array;
      assert.deepEqual(Buffer.from(rangeBytes), newBody);
      const head = (await store.execute({ operation: "head" })) as { readonly revision: number } | null;
      assert.equal(head?.revision, 1);
    } finally {
      await sqlite.drain();
      await runtimePool?.end();
      await fixture.close();
      removeTempRepository(workDir);
    }
  });
});
