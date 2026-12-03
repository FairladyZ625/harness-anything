// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { postgresContentBlobSchemaStatements } from "../../src/postgres/event-ledger-schema.ts";
import { makePostgresTaskEventStore } from "../../src/postgres/pg-task-event-store.ts";
import { S3ContentBlobStore } from "../../src/postgres/s3-content-blob-store.ts";
import { prepareSqlBaseBackup } from "../../src/postgres/pg-basebackup.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { assertContentBlobRangeContract } from "../content-blob-range.assertions.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { startLocalS3Fixture } from "./s3-mock-server.fixture.ts";

test("managed PostgreSQL content blob storage fulfills inline default, online migration, S3 Claim-Check dual-read, RLS gate, tamper rejection, basebackup, and migration export", async (t) => {
  const fixture = await pgRuntimeFixture();
  const s3 = await startLocalS3Fixture();
  const blobStore = new S3ContentBlobStore(s3.config());
  const workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-s3-blob-int-"));
  initRepo(workDir);
  const sqlite = makeTaskEventStore({ repoId: "pg-s3-claim-repo", rootDir: workDir });

  try {
    const scope = {
      tenantId: "tenant-content-range",
      projectId: "project-content-range",
      policyEpoch: 1,
      readers: ["reader-a"],
    };

    await t.test("unconfigured blobStore preserves exact PG inline behavior and range-read contract", async (sub) => {
      const inlineStore = makePostgresTaskEventStore({
        pool: fixture.pool,
        repoId: "pg-content-range-contract",
        scope,
      });
      const body = Buffer.from("range reads stay bounded across storage backends");
      const sha256 = sha256Bytes(body);
      const inlineBundle = docBundle(sqlite, body.toString("utf8"), 1, "op-inline-1", "harness/inline.md");
      await inlineStore.append(inlineBundle, 0, {
        repoId: "pg-content-range-contract",
        holderId: "writer-inline",
        epoch: 1,
      });

      const stored = (
        await fixture.adminPool.query<{ readonly storage_backend: string; readonly body: Buffer | null }>(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, sha256],
        )
      ).rows[0]!;
      assert.equal(stored.storage_backend, "pg");
      assert.deepEqual(stored.body, body);
      assert.equal(s3.requests.length, 0);

      await assertContentBlobRangeContract(
        sub,
        {
          readContentBlobRange: async (digest, offset, maxBytes) =>
            (await inlineStore.execute({
              operation: "content-range",
              sha256: digest,
              offset,
              maxBytes,
            })) as Uint8Array | null,
          readContentBlobSize: async (digest) =>
            (await inlineStore.execute({ operation: "content-size", sha256: digest })) as number | null,
        },
        sha256,
        body,
      );
      assert.equal(s3.requests.length, 0);
    });

    await t.test(
      "online-safe schema migration upgrades legacy non-null ha_content_blobs without data loss",
      async () => {
        const client = await fixture.adminPool.connect();
        try {
          await client.query("BEGIN");
          await client.query("CREATE SCHEMA legacy_blob_mig");
          await client.query("SET LOCAL search_path TO legacy_blob_mig, public");
          await client.query(`CREATE TABLE ha_content_blobs (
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
          const legacyBody = Buffer.from("legacy-inline-row-before-migration");
          const legacySha = sha256Bytes(legacyBody);
          await client.query(
            "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
            ["t1", "p1", legacySha, legacyBody.byteLength, legacyBody, ["reader-a"], 1],
          );

          for (const stmt of postgresContentBlobSchemaStatements()) await client.query(stmt);
          // Re-running migration statements is idempotent.
          for (const stmt of postgresContentBlobSchemaStatements()) await client.query(stmt);

          const migrated = (
            await client.query<{ readonly storage_backend: string; readonly body: Buffer | null }>(
              "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id='t1' AND project_id='p1' AND sha256=$1",
              [legacySha],
            )
          ).rows[0]!;
          assert.equal(migrated.storage_backend, "pg");
          assert.deepEqual(migrated.body, legacyBody);
          // The trailing VALIDATE CONSTRAINT statements validated both NOT VALID constraints on the legacy table.
          const constraints = (
            await client.query<{ readonly conname: string; readonly convalidated: boolean }>(
              `SELECT c.conname, c.convalidated FROM pg_catalog.pg_constraint c
                 JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
                WHERE t.relname = 'ha_content_blobs' AND pg_catalog.pg_table_is_visible(t.oid) AND c.contype = 'c'
                ORDER BY c.conname`,
            )
          ).rows;
          assert.deepEqual(
            constraints.filter((row) => row.conname.startsWith("ha_content_blobs_")),
            [
              { conname: "ha_content_blobs_body_backend_check", convalidated: true },
              { conname: "ha_content_blobs_size_check", convalidated: true },
              { conname: "ha_content_blobs_storage_backend_check", convalidated: true },
            ],
          );

          // New S3 row with body=NULL and storage_backend='s3' is accepted; invalid combinations are rejected.
          const s3Sha = sha256Bytes(Buffer.from("new-s3-row-after-migration"));
          await client.query(
            "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch,storage_backend) VALUES($1,$2,$3,$4,NULL,$5,$6,'s3')",
            ["t1", "p1", s3Sha, 26, ["reader-a"], 1],
          );
          await client.query("SAVEPOINT invalid_backend_check");
          await assert.rejects(
            client.query(
              "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch,storage_backend) VALUES($1,$2,$3,$4,NULL,$5,$6,'pg')",
              ["t1", "p1", "a".repeat(64), 10, ["reader-a"], 1],
            ),
            /ha_content_blobs_body_backend_check/u,
          );
          await client.query("ROLLBACK TO SAVEPOINT invalid_backend_check");
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
      },
    );

    await t.test(
      "S3 Claim-Check write, zero-downtime dual-read, FORCE RLS gate, tamper/missing fail-closed, basebackup, and migration export",
      async (sub) => {
        const repoId = "pg-s3-dual-read-repo";
        const dualScope = {
          tenantId: "tenant-s3-dual",
          projectId: "project-s3-dual",
          policyEpoch: 1,
          readers: ["reader-a"],
        };
        const fence = { repoId, holderId: "writer-s3", epoch: 1 };

        // 1. Seed a legacy inline row via an inline backend (unconfigured blobStore) with full projection.
        const inlineBackend = createPgStorageBackend({ pool: fixture.pool, repoId, scope: dualScope });
        const legacyText = "legacy inline document before S3 rollout\n";
        const legacyBundle = docBundle(sqlite, legacyText, 1, "op-dual-1", "harness/legacy.md");
        const legacySha = legacyBundle.blobs[0]!.sha256;
        await inlineBackend.eventStore.append(legacyBundle, 0, fence);

        // 2. Append a new S3-backed blob via S3-enabled backend (tests Claim-Check + projection materialization).
        const s3Backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope: dualScope, blobStore });
        const s3Store = s3Backend.eventStore;
        const s3Text = "offloaded S3 document body with Claim-Check and native range reads\n";
        const s3Body = Buffer.from(s3Text, "utf8");
        const s3Bundle = docBundle(sqlite, s3Text, 2, "op-dual-2", "harness/offloaded.md");
        const s3Sha = s3Bundle.blobs[0]!.sha256;
        s3.clearRequests();
        await s3Store.append(s3Bundle, 1, fence);

        // Verify PG stores NULL body + storage_backend='s3' and S3 holds deterministic key.
        const s3Row = (
          await fixture.adminPool.query<{
            readonly size: string;
            readonly body: Buffer | null;
            readonly storage_backend: string;
          }>(
            "SELECT size, body, storage_backend FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
            [dualScope.tenantId, dualScope.projectId, s3Sha],
          )
        ).rows[0]!;
        assert.equal(Number(s3Row.size), s3Body.byteLength);
        assert.equal(s3Row.body, null);
        assert.equal(s3Row.storage_backend, "s3");

        const expectedKey = blobStore.keyFor({
          tenantId: dualScope.tenantId,
          projectId: dualScope.projectId,
          sha256: s3Sha,
        });
        assert.ok(s3.objects.has(`${s3.bucket}/${expectedKey}`));

        // 3. Zero-downtime dual-read: legacy inline row reads from PG with ZERO S3 requests.
        s3.clearRequests();
        const readLegacy = (await s3Store.execute({ operation: "content", sha256: legacySha })) as Uint8Array;
        assert.equal(Buffer.from(readLegacy).toString("utf8"), legacyText);
        assert.equal(s3.requests.length, 0, "inline PG row must never trigger an S3 request");

        // New S3 row reads back identically (full read + range contract + size).
        const readS3 = (await s3Store.execute({ operation: "content", sha256: s3Sha })) as Uint8Array;
        assert.deepEqual(Buffer.from(readS3), s3Body);
        await assertContentBlobRangeContract(
          sub,
          {
            readContentBlobRange: async (digest, offset, maxBytes) =>
              (await s3Store.execute({
                operation: "content-range",
                sha256: digest,
                offset,
                maxBytes,
              })) as Uint8Array | null,
            readContentBlobSize: async (digest) =>
              (await s3Store.execute({ operation: "content-size", sha256: digest })) as number | null,
          },
          s3Sha,
          s3Body,
        );

        // 4. PG FORCE ROW LEVEL SECURITY rejects unauthorized scopes BEFORE any S3 GetObject is issued.
        for (const [label, unauthorizedScope] of [
          ["wrong tenantId", { ...dualScope, tenantId: "tenant-other" }],
          ["wrong projectId", { ...dualScope, projectId: "project-other" }],
          ["wrong policyEpoch", { ...dualScope, policyEpoch: dualScope.policyEpoch + 1 }],
        ] as const) {
          const unauthorizedStore = makePostgresTaskEventStore({
            pool: fixture.pool,
            repoId,
            scope: unauthorizedScope,
            blobStore,
          });
          s3.clearRequests();
          assert.equal(await unauthorizedStore.execute({ operation: "content", sha256: s3Sha }), null, label);
          assert.equal(
            await unauthorizedStore.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }),
            null,
            label,
          );
          assert.equal(await unauthorizedStore.execute({ operation: "content-size", sha256: s3Sha }), null, label);
          assert.equal(s3.requests.length, 0, `${label}: PG RLS must block before any S3 call`);
        }

        // 4b. RLS admits the scope but the application-layer readers gate rejects a principal outside
        //     the row's readers set, again before any S3 GetObject (RLS does not compare readers).
        const outsiderStore = makePostgresTaskEventStore({
          pool: fixture.pool,
          repoId,
          scope: { ...dualScope, readers: ["reader-outsider"] },
          blobStore,
        });
        s3.clearRequests();
        assert.equal(await outsiderStore.execute({ operation: "content", sha256: s3Sha }), null);
        assert.equal(
          await outsiderStore.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }),
          null,
        );
        assert.equal(await outsiderStore.execute({ operation: "content-size", sha256: s3Sha }), null);
        assert.equal(s3.requests.length, 0, "readers gate must block before any S3 call");

        // 5. Basebackup (split + monolithic) handles mixed legacy inline + S3 rows identically.
        const backupStorage = {
          backend: "postgres" as const,
          connectionString: fixture.connectionString,
          authorityConnectionString: fixture.managementConnectionString,
          scope: dualScope,
          blobStore: s3.config(),
        };
        const splitDir = path.join(workDir, "backup-split");
        await prepareSqlBaseBackup(
          { repoId, directory: splitDir, mode: "split", format: "v4", storage: backupStorage },
          () => undefined,
          fixture.pool,
          blobStore,
        );
        const splitObjects = JSON.parse(readFileSync(path.join(splitDir, "payload", "objects.json"), "utf8")) as {
          readonly sha256: string;
          readonly size: number;
        }[];
        const sizeBySha = new Map(splitObjects.map((entry) => [entry.sha256, entry.size]));
        assert.equal(sizeBySha.get(legacySha), Buffer.byteLength(legacyText));
        assert.equal(sizeBySha.get(s3Sha), s3Body.byteLength);

        const monoDir = path.join(workDir, "backup-mono");
        await prepareSqlBaseBackup(
          { repoId, directory: monoDir, mode: "monolithic", format: "v3", storage: backupStorage },
          () => undefined,
          fixture.pool,
          blobStore,
        );
        const monoObjectPath = (digest: string) =>
          path.join(
            monoDir,
            "payload",
            BASE_BACKUP_ARCHIVE_ROOT,
            "store",
            "generations",
            "3",
            "objects",
            "sha256",
            digest.slice(0, 2),
            digest.slice(2),
          );
        assert.equal(readFileSync(monoObjectPath(legacySha), "utf8"), legacyText);
        assert.deepEqual(readFileSync(monoObjectPath(s3Sha)), s3Body);

        // 6. Storage migration export + projection audit reads mixed inline + S3 blobs cleanly.
        const exportDir = path.join(workDir, "migration-export");
        const endpoint = await openPgMigrationEndpoint({
          pool: fixture.adminPool,
          repoId,
          scope: dualScope,
          blobStore,
        });
        const exported = await endpoint.export("mig-s3-export-1", { exportDirectory: exportDir });
        assert.equal(exported.length, 1);
        assert.ok(exported[0]!.counts.blobs >= 2);
        const exportedS3Blob = readFileSync(
          path.join(exportDir, exported[0]!.files!.blobDirectory, s3Sha.slice(0, 2), s3Sha.slice(2)),
        );
        assert.deepEqual(exportedS3Blob, s3Body);

        // 7. Fail-closed on S3 byte corruption (SHA-256 mismatch) and missing S3 object.
        const tampered = Buffer.from(s3Body);
        tampered[3] ^= 0x55;
        s3.tamperObject(expectedKey, tampered);
        await assert.rejects(s3Store.execute({ operation: "content", sha256: s3Sha }), {
          code: "invalid_store",
          message: /SHA-256 integrity verification/u,
        });
        // A partial range read whose window lies inside the tampered bytes also fails closed.
        await assert.rejects(s3Store.execute({ operation: "content-range", sha256: s3Sha, offset: 2, maxBytes: 4 }), {
          code: "invalid_store",
          message: /SHA-256 integrity verification/u,
        });

        assert.equal(s3.deleteObject(expectedKey), true);
        await assert.rejects(s3Store.execute({ operation: "content", sha256: s3Sha }), {
          code: "invalid_store",
          message: /missing from S3 backend/u,
        });
        await assert.rejects(s3Store.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }), {
          code: "invalid_store",
          message: /missing from S3 backend/u,
        });
      },
    );
  } finally {
    await sqlite.drain();
    await blobStore.close();
    await s3.close();
    await fixture.pool.end();
    await fixture.close();
    removeTempRepository(workDir);
  }
});
