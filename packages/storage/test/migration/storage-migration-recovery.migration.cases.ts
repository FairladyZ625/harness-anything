// Consolidated test case bodies from packages/storage/test/migration/storage-migration.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import type { PoolClient } from "pg";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { startManagedPostgresFixture } from "../postgres/managed-postgres.fixture.ts";
import { POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS } from "../../src/postgres/event-ledger-schema.ts";
import { S3ContentBlobStore } from "../../src/postgres/s3-content-blob-store.ts";
import { startLocalS3Fixture } from "../postgres/s3-mock-server.fixture.ts";
import { ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { openSqliteMigrationEndpoint } from "../../src/migration/sqlite-endpoint.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { migrationBlobPath } from "../../src/migration/stream-files.ts";
import type { StorageMigrationManifest } from "../../src/migration/types.ts";
import { bundle, docBundle, eventAt, initRepo } from "../store/task-event-store.fixtures.ts";
import { assertHistoricalMigrationParity } from "./historical-parity.assertions.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createStorageMigrationCases() {
  let case0!: Wave15CaseFn;

  const repoId = "migration",
    scope = { tenantId: "migration-tenant", projectId: "migration-project", readers: [], policyEpoch: 0 };
  case0 = async () => {
    const fixture = await startManagedPostgresFixture(),
      root = mkdtempSync(path.join(tmpdir(), "ha-storage-switch-")),
      sourceRoot = path.join(root, "source"),
      targetRoot = path.join(root, "target");
    let source: ReturnType<typeof openSqliteMigrationEndpoint> | undefined,
      target: ReturnType<typeof openSqliteMigrationEndpoint> | undefined;
    try {
      process.stdout.write(`MIGRATION_SERVER ${(await fixture.adminPool.query("SELECT version() AS v")).rows[0].v}\n`);
      await withPostgresTransaction(fixture.adminPool, async (client) => {
        for (const sql of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(sql);
        await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      });
      mkdirSync(sourceRoot, { recursive: true });
      mkdirSync(targetRoot, { recursive: true });
      initRepo(sourceRoot);
      initRepo(targetRoot);
      const writer = makeTaskEventStore({ repoId, rootDir: sourceRoot });
      writer.append(bundle(eventAt(1)));
      writer.append(docBundle(writer, "台账\0😀\n", 2, "OP-DOC", "docs/value.md"));
      await writer.drain();
      source = openSqliteMigrationEndpoint({ rootDir: sourceRoot, repoId, scope });
      target = openSqliteMigrationEndpoint({ rootDir: targetRoot, role: "target", repoId, scope });
      const pg = await openPgMigrationEndpoint({ pool: fixture.adminPool, repoId, scope }),
        before = await source.export("forward");
      const forwardInput = {
        repoId,
        runId: "forward",
        source,
        target: pg,
        exportDirectory: path.join(root, "forward"),
      };
      await assert.rejects(
        migrateStorage({
          ...forwardInput,
          checkpoint(boundary) {
            if (boundary === "source_sealed") throw new Error("PG sealed crash");
          },
        }),
        /PG sealed crash/,
      );
      assert.equal((await source.state())!.phase, "source_sealed");
      await assert.rejects(
        migrateStorage({
          ...forwardInput,
          mode: "resume",
          target: {
            ...pg,
            async change(expected, next, activate) {
              if (activate) throw new Error("PG marker write failure");
              return pg.change(expected, next, activate);
            },
          },
        }),
        /PG marker write failure/,
      );
      assert.equal((await source.state())!.phase, "activation_failed");
      assert.equal((await pg.state())!.phase, "activation_failed");
      assert.equal(await pg.marker("forward"), false);
      process.stdout.write(
        "MIGRATION_PG_RECOVERY source_sealed crash; activation_failed persisted; marker absent; retry\n",
      );
      const reopenedPg = await openPgMigrationEndpoint({ pool: fixture.adminPool, repoId, scope });
      const forward = await migrateStorage({ ...forwardInput, target: reopenedPg, mode: "resume" });
      assert.equal(forward.phase, "target_activated");
      assert.deepEqual(await pg.export("forward"), before);
      assert.equal(await pg.marker("forward"), true);
      const stale = makeTaskEventStore({ repoId, rootDir: sourceRoot });
      assert.throws(() => stale.append(bundle(eventAt(3))), /storage_migration_read_only/);
      await stale.drain();
      await fixture.adminPool.query(
        "INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,model,entity_id,owner_id,workspace_revision,value) VALUES($1,$2,0,'rogue-model','orphan','',1,'{}')",
        [scope.tenantId, scope.projectId],
      );
      await assert.rejects(pg.export("corruption-probe"), { code: "storage_migration_mismatch" });
      await fixture.adminPool.query("DELETE FROM ha_projection_values WHERE model='rogue-model'");
      process.stdout.write("MIGRATION_PROJECTION_CORRUPTION unlisted model row refused before freeze\n");
      const backwardInput = {
        repoId,
        runId: "backward",
        source: pg,
        target,
        exportDirectory: path.join(root, "backward"),
      };
      await assert.rejects(
        migrateStorage({
          ...backwardInput,
          source: {
            ...pg,
            async change(expected, next, activate) {
              if (next.phase === "freezing")
                await fixture.adminPool.query(
                  "UPDATE ha_repo_heads SET writer_epoch=writer_epoch+50 WHERE repo_id=$1",
                  [repoId],
                );
              return pg.change(expected, next, activate);
            },
          },
        }),
        { code: "storage_migration_conflict" },
      );
      assert.equal((await pg.state())!.runId, "forward");
      process.stdout.write("MIGRATION_PG_EPOCH_RACE unchanged event cut; newer epoch preserved; takeover refused\n");
      await assert.rejects(
        migrateStorage({
          ...backwardInput,
          checkpoint(boundary) {
            if (boundary === "source_frozen") throw new Error("PG freeze interruption");
          },
        }),
        /PG freeze interruption/,
      );
      assert.equal((await reopenedPg.state())!.phase, "freezing");
      process.stdout.write("MIGRATION_PG_RECOVERY source freeze interruption; reopened endpoint resumes\n");
      const backward = await migrateStorage({ ...backwardInput, source: reopenedPg, mode: "resume" });
      assert.equal(backward.phase, "target_activated");
      assert.deepEqual(await target.export("backward"), before);
      assert.notEqual((await pg.state())!.phase, "source_resumed");
      process.stdout.write(
        `MIGRATION_ROUNDTRIP ${JSON.stringify(before.map((t) => ({ cut: t.cut, events: t.counts.events, blobs: t.counts.blobs })))}\n`,
      );

      // Multi-batch streaming verification (crosses both 64-blob and 500-event batch boundaries,
      // verifies compact manifest.json without bodyBase64, raw CAS blob tamper detection, and resume idempotency).
      const streamRepoId = "streaming-migration",
        streamScope = { tenantId: "stream-tenant", projectId: "stream-project", readers: [], policyEpoch: 0 },
        streamSourceRoot = path.join(root, "stream-source"),
        streamExportDir = path.join(root, "stream-export");
      mkdirSync(streamSourceRoot, { recursive: true });
      initRepo(streamSourceRoot);
      const streamWriter = makeTaskEventStore({ repoId: streamRepoId, rootDir: streamSourceRoot }),
        blobCount = 70,
        totalEvents = 510,
        sampleMarker = "STREAMING_BLOB_PAYLOAD_NEVER_IN_MANIFEST_0001";
      let streamRevision = 0,
        firstBlobSha = "",
        firstBlobBody = "",
        secondBlobSha = "",
        secondBlobBody = "";
      for (let index = 0; index < blobCount; index++) {
        streamRevision++;
        const marker = index === 0 ? sampleMarker : `blob-marker-${index}`,
          body = `${marker}\0台账😀\n${"x".repeat(1024)}-${index}\n`;
        if (index === 0) {
          firstBlobSha = sha256Text(body);
          firstBlobBody = body;
        } else if (index === 1) {
          secondBlobSha = sha256Text(body);
          secondBlobBody = body;
        }
        streamWriter.append(
          docBundle(
            streamWriter,
            body,
            streamRevision,
            `op-doc-${index}`,
            `docs/blob-${String(index).padStart(3, "0")}.md`,
          ),
        );
      }
      let rollingBaseSha: string | null = null;
      while (streamRevision < totalEvents) {
        streamRevision++;
        const useFirst = rollingBaseSha !== firstBlobSha,
          nextBody = useFirst ? firstBlobBody : secondBlobBody,
          nextSha = useFirst ? firstBlobSha : secondBlobSha;
        streamWriter.append(
          docBundle(
            streamWriter,
            nextBody,
            streamRevision,
            `op-doc-roll-${streamRevision}`,
            "docs/rolling.md",
            rollingBaseSha,
          ),
        );
        rollingBaseSha = nextSha;
      }
      await streamWriter.drain();
      const streamSource = openSqliteMigrationEndpoint({
        rootDir: streamSourceRoot,
        repoId: streamRepoId,
        scope: streamScope,
      });
      const s3 = await startLocalS3Fixture(),
        blobStore = new S3ContentBlobStore(s3.config());
      try {
        const streamPg = await openPgMigrationEndpoint({
            pool: fixture.adminPool,
            repoId: streamRepoId,
            scope: streamScope,
            blobStore,
          }),
          streamBefore = await streamSource.export("stream-run");
        assert.equal(streamBefore[0]!.counts.events, totalEvents);
        assert.equal(streamBefore[0]!.counts.blobs, blobCount);
        const streamInput = {
          repoId: streamRepoId,
          runId: "stream-run",
          source: streamSource,
          target: streamPg,
          exportDirectory: streamExportDir,
        };
        const originalConnect = fixture.adminPool.connect.bind(fixture.adminPool);
        const restoreQueries: (() => void)[] = [];
        const wrapped = new WeakSet<PoolClient>();
        let eventInsertStatements = 0,
          outcomeInsertStatements = 0,
          interruptImport = true;
        fixture.adminPool.connect = ((...args: unknown[]) => {
          if (typeof args[0] === "function") return (originalConnect as (...values: unknown[]) => unknown)(...args);
          return (originalConnect as (...values: unknown[]) => Promise<PoolClient>)(...args).then((client) => {
            if (wrapped.has(client)) return client;
            wrapped.add(client);
            const query = client.query;
            restoreQueries.push(() => {
              client.query = query;
            });
            client.query = (async (sql: unknown, ...values: unknown[]) => {
              if (typeof sql === "string" && sql.includes("INSERT INTO ha_events")) eventInsertStatements++;
              if (typeof sql === "string" && sql.includes("INSERT INTO ha_command_outcomes")) outcomeInsertStatements++;
              if (
                interruptImport &&
                typeof sql === "string" &&
                sql.startsWith("UPDATE ha_projection_meta SET state_digest")
              )
                throw new Error("interrupt:before_projection_digest");
              return (query as (...queryValues: unknown[]) => Promise<unknown>).call(client, sql, ...values);
            }) as PoolClient["query"];
            return client;
          });
        }) as typeof fixture.adminPool.connect;
        try {
          await assert.rejects(migrateStorage(streamInput), /interrupt:before_projection_digest/);
          const legacyStatements = Math.ceil(totalEvents / 100);
          process.stdout.write(
            `MIGRATION_BULK_SQL events=${totalEvents} legacy_100_row_statements=${legacyStatements} event_insert_statements=${eventInsertStatements} outcome_insert_statements=${outcomeInsertStatements}\n`,
          );
          const partial = await fixture.adminPool.query(
            `SELECT
              (SELECT count(*)::int FROM ha_events WHERE tenant_id=$1 AND project_id=$2) AS events,
              (SELECT count(*)::int FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2) AS blobs,
              (SELECT count(*)::int FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2) AS outcomes,
              (SELECT count(*)::int FROM ha_document_heads WHERE tenant_id=$1 AND project_id=$2) AS heads,
              (SELECT count(*)::int FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2) AS projections`,
            [streamScope.tenantId, streamScope.projectId],
          );
          assert.deepEqual(partial.rows[0], { events: 0, blobs: 0, outcomes: 0, heads: 0, projections: 0 });
          assert.equal(await streamPg.marker(streamInput.runId), false);
          assert.equal(eventInsertStatements, 2);
          assert.equal(outcomeInsertStatements, 2);
          assert.ok(eventInsertStatements < legacyStatements);
          process.stdout.write(`MIGRATION_IMPORT_ROLLBACK ${JSON.stringify(partial.rows[0])}\n`);
          interruptImport = false;
          await assert.rejects(
            migrateStorage({
              ...streamInput,
              mode: "resume",
              checkpoint(boundary) {
                if (boundary === "target_imported") throw new Error("interrupt:target_imported");
              },
            }),
            /interrupt:target_imported/,
          );
        } finally {
          fixture.adminPool.connect = originalConnect;
          for (const restore of restoreQueries) restore();
        }
        const manifestText = readFileSync(path.join(streamExportDir, "manifest.json"), "utf8"),
          manifest = JSON.parse(manifestText) as StorageMigrationManifest;
        assert.equal(manifest.schema, "storage-migration/v2");
        assert.equal(manifestText.includes("bodyBase64"), false, "manifest.json must not embed base64 blobs");
        assert.equal(manifestText.includes(sampleMarker), false, "manifest.json must not embed blob payloads");
        assert.ok(manifestText.length < 16 * 1024, `manifest.json should be compact, got ${manifestText.length} bytes`);
        const blobFile = migrationBlobPath(streamExportDir, manifest.tuples[0]!.files!.blobDirectory, firstBlobSha),
          originalBlob = readFileSync(blobFile),
          tampered = Buffer.from(originalBlob);
        tampered[0] = tampered[0]! ^ 0xff;
        writeFileSync(blobFile, tampered);
        await assert.rejects(migrateStorage({ ...streamInput, mode: "resume" }), {
          code: "storage_migration_mismatch",
        });
        writeFileSync(blobFile, originalBlob);
        const streamResumed = await migrateStorage({ ...streamInput, mode: "resume" });
        assert.equal(streamResumed.phase, "target_activated");
        assert.deepEqual(await streamPg.export("stream-run"), streamBefore);
        const { rows } = await fixture.adminPool.query(
          "SELECT count(*)::int AS blobs, count(body)::int AS inline FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND storage_backend='s3'",
          [streamScope.tenantId, streamScope.projectId],
        );
        assert.deepEqual(rows[0], { blobs: blobCount, inline: 0 });
        process.stdout.write(`MIGRATION_EXTERNAL_BLOBS ${JSON.stringify(rows[0])}\n`);
      } finally {
        await blobStore.close();
        await s3.close();
        await streamSource.close();
      }

      // Historical parity matrix covering all 7 SQLite<->PG projection and migration-export fixes.
      await assertHistoricalMigrationParity(fixture.adminPool);
    } finally {
      await source?.close();
      await target?.close();
      removeTempRepository(root);
      await fixture.close();
    }
  };

  return { case0 };
}
