// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import {
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
  makePgCanonicalEventStore,
  makeTaskEventStore,
  migratePostgresSchema,
  postgresScopeRlsStatements,
} from "../../src/index.ts";
import { applyAttachMigrations, attachMigrationRegistry } from "../../src/store/attach-migrations.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const eventMigrationNames = attachMigrationRegistry
  .filter((entry) => entry.kind === "event-migration")
  .map(({ name }) => name);

function spyReadBatch(store: ReturnType<typeof makePgCanonicalEventStore>) {
  const calls = { count: 0, scannedRevisions: [] as number[] };
  const spied = {
    ...store,
    readBatch: (cursor: string | null, maxItems: number) => {
      calls.count += 1;
      const batch = store.readBatch(cursor, maxItems);
      calls.scannedRevisions.push(...batch.events.map(({ workspaceRevision }) => workspaceRevision));
      return batch;
    },
  };
  return { spied, calls };
}

test(
  "PG attach-migration scan watermarks persist across restarts, scan incrementally, enforce RLS/read-only, and degrade safely on 42P01 expand window",
  { timeout: 120_000 },
  async () => {
    const fixture = await pgRuntimeFixture(),
      workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-attach-wm-")),
      { roles } = POSTGRES_SCOPE_SCHEMA_CONTRACT,
      repoId = "pg-attach-wm-repo",
      scopeA = { tenantId: "tenant-wm-a", projectId: "project-wm-a", policyEpoch: 1, readers: ["reader-a"] },
      scopeB = { tenantId: "tenant-wm-b", projectId: "project-wm-b", policyEpoch: 1, readers: ["reader-b"] };
    initRepo(workDir);
    const sqliteHelper = makeTaskEventStore({ repoId, rootDir: workDir });

    const openStore = (scope = scopeA, mutable = true) =>
      makePgCanonicalEventStore({
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        repoId,
        rootDir: workDir,
        mutable,
        writerFence: () => ({ repoId, holderId: "pg-wm-writer", epoch: 1 }),
      });

    try {
      // Seed 3 historical events in PostgreSQL via least-privilege ha_runtime.
      const seedStore = openStore(scopeA);
      try {
        seedStore.append(docBundle(sqliteHelper, "event-1\n", 1, "op-wm-1", "harness/doc-1.md"));
        seedStore.append(docBundle(sqliteHelper, "event-2\n", 2, "op-wm-2", "harness/doc-2.md"));
        seedStore.append(docBundle(sqliteHelper, "event-3\n", 3, "op-wm-3", "harness/doc-3.md"));

        // 1st attach: scans revisions 1..3 and persists watermarks at revision 3.
        const first = spyReadBatch(seedStore);
        const firstReport = applyAttachMigrations({ store: first.spied });
        assert.deepEqual(firstReport.applied, []);
        assert.equal(first.calls.count, 1);
        assert.deepEqual(first.calls.scannedRevisions, [1, 2, 3]);

        const persisted = seedStore.readAttachMigrationScanWatermarks!();
        assert.ok(eventMigrationNames.length > 0);
        for (const name of eventMigrationNames) {
          assert.equal(persisted.get(name), 3, `expected persisted watermark=3 for ${name}`);
        }
      } finally {
        await seedStore.drain();
      }

      // 2nd attach (fresh store simulating Pure Center restart): 0 readBatch queries!
      const secondStore = openStore(scopeA);
      try {
        const second = spyReadBatch(secondStore);
        const secondReport = applyAttachMigrations({ store: second.spied });
        assert.deepEqual(secondReport.applied, []);
        assert.equal(second.calls.count, 0, "second attach with no new events must issue 0 readBatch calls");
        assert.deepEqual(second.calls.scannedRevisions, []);

        // Monotonic GREATEST guard: attempting to write a lower revision must not regress watermark.
        secondStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 1 }]);
        assert.equal(secondStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 3);
      } finally {
        await secondStore.drain();
      }

      // 3rd attach (negative control): append 1 new event (rev 4), reopen -> scans ONLY [4].
      const thirdStore = openStore(scopeA);
      try {
        thirdStore.append(docBundle(sqliteHelper, "event-4\n", 4, "op-wm-4", "harness/doc-4.md"));
        const third = spyReadBatch(thirdStore);
        const thirdReport = applyAttachMigrations({ store: third.spied });
        assert.deepEqual(thirdReport.applied, []);
        assert.equal(third.calls.count, 1, "incremental attach must issue 1 readBatch for new revision");
        assert.deepEqual(third.calls.scannedRevisions, [4], "incremental attach must scan ONLY revision 4");
        for (const name of eventMigrationNames) {
          assert.equal(thirdStore.readAttachMigrationScanWatermarks!().get(name), 4);
        }
      } finally {
        await thirdStore.drain();
      }

      // Read-only store must allow reads and reject watermark writes with invalid_write_plan.
      const readOnlyStore = openStore(scopeA, false);
      try {
        assert.equal(readOnlyStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 4);
        assert.throws(
          () =>
            readOnlyStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 5 }]),
          (error: unknown) => error instanceof TaskEventStoreError && error.code === "invalid_write_plan",
        );
      } finally {
        await readOnlyStore.drain();
      }

      // Multi-tenant RLS isolation: tenant-b cannot observe tenant-a watermarks and writes independently.
      const tenantBStore = openStore(scopeB);
      try {
        assert.equal(tenantBStore.readAttachMigrationScanWatermarks!().size, 0);
        tenantBStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 1 }]);
        assert.equal(tenantBStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 1);
      } finally {
        await tenantBStore.drain();
      }
      const verifyTenantA = openStore(scopeA, false);
      try {
        assert.equal(verifyTenantA.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 4);
      } finally {
        await verifyTenantA.drain();
      }

      // Online expand-window negative control 1: missing table (42P01) before ha migrate pg runs.
      await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
      try {
        await fixture.adminPool.query("DROP TABLE ha_attach_migration_watermarks");
      } finally {
        await fixture.adminPool.query("RESET ROLE");
      }

      const missingCheck = await migratePostgresSchema({
        connectionString: fixture.managementConnectionString,
        mode: "check",
      });
      assert.equal(missingCheck.ok, false);
      assert.ok(missingCheck.inspection.missingTables.includes("ha_attach_migration_watermarks"));

      // ha_runtime startup and applyAttachMigrations degrade gracefully on 42P01 without crashing.
      const expandMissingStore = openStore(scopeA);
      try {
        assert.equal(expandMissingStore.readAttachMigrationScanWatermarks!().size, 0);
        const expandSpy = spyReadBatch(expandMissingStore);
        const expandReport = applyAttachMigrations({ store: expandSpy.spied });
        assert.deepEqual(expandReport.applied, []);
        assert.equal(expandSpy.calls.count, 1);
        assert.deepEqual(expandSpy.calls.scannedRevisions, [1, 2, 3, 4]);
      } finally {
        await expandMissingStore.drain();
      }

      // Online expand-window negative control 2: table exists WITH RLS, but ha_runtime grants not applied yet.
      await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
      try {
        await fixture.adminPool.query(`CREATE TABLE ha_attach_migration_watermarks (
          tenant_id text NOT NULL,
          project_id text NOT NULL,
          repo_id text NOT NULL,
          migration_name text NOT NULL,
          scanned_revision bigint NOT NULL CHECK (scanned_revision >= 0),
          readers text[] NOT NULL DEFAULT '{}',
          policy_epoch bigint NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (tenant_id, project_id, repo_id, migration_name)
        )`);
        for (const stmt of postgresScopeRlsStatements("ha_attach_migration_watermarks", { ifNotExists: true })) {
          await fixture.adminPool.query(stmt);
        }
      } finally {
        await fixture.adminPool.query("RESET ROLE");
      }

      const expandNoGrantStore = openStore(scopeA);
      try {
        assert.equal(expandNoGrantStore.readAttachMigrationScanWatermarks!().size, 0);
        const noGrantSpy = spyReadBatch(expandNoGrantStore);
        applyAttachMigrations({ store: noGrantSpy.spied });
        assert.deepEqual(noGrantSpy.calls.scannedRevisions, [1, 2, 3, 4]);
      } finally {
        await expandNoGrantStore.drain();
      }

      // Security negative control: if table exists WITHOUT RLS, runtime startup MUST still fail closed!
      await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
      try {
        await fixture.adminPool.query(
          "DROP POLICY ha_attach_migration_watermarks_scope_policy ON ha_attach_migration_watermarks",
        );
      } finally {
        await fixture.adminPool.query("RESET ROLE");
      }
      assert.throws(
        () => openStore(scopeA),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: string }).code === "pg_schema_migration_required" &&
          error.message.includes("ha_attach_migration_watermarks"),
      );

      // Applying online migration restores RLS + grants, and restart scanning drops back to 0 readBatch calls.
      const repaired = await migratePostgresSchema({
        connectionString: fixture.managementConnectionString,
        mode: "apply",
      });
      assert.equal(repaired.ok, true);
      assert.equal(repaired.migrationRequired, false);

      const postMigFirst = openStore(scopeA);
      try {
        const spy1 = spyReadBatch(postMigFirst);
        applyAttachMigrations({ store: spy1.spied });
        assert.deepEqual(spy1.calls.scannedRevisions, [1, 2, 3, 4]);
      } finally {
        await postMigFirst.drain();
      }

      const postMigSecond = openStore(scopeA);
      try {
        const spy2 = spyReadBatch(postMigSecond);
        applyAttachMigrations({ store: spy2.spied });
        assert.equal(spy2.calls.count, 0, "after migration, second attach must perform 0 readBatch calls");
      } finally {
        await postMigSecond.drain();
      }
    } finally {
      await sqliteHelper.drain();
      await fixture.pool.end();
      await fixture.close();
      removeTempRepository(workDir);
    }
  },
);
