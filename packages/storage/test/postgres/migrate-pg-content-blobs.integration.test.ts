// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { readPgContentBlobDual } from "../../src/postgres/pg-blob-read.ts";
import { migratePgContentBlobsToS3 } from "../../src/postgres/migrate-pg-content-blobs.ts";
import { S3ContentBlobStore } from "../../src/postgres/s3-content-blob-store.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { startLocalS3Fixture } from "./s3-mock-server.fixture.ts";

test("PG inline blob migration verifies S3 before switching and safely resumes", async () => {
  const pg = await pgRuntimeFixture(),
    s3 = await startLocalS3Fixture(),
    blobStore = new S3ContentBlobStore(s3.config()),
    scope = {
      tenantId: "migration-test-tenant",
      projectId: "migration-test-project",
      policyEpoch: 1,
      readers: ["reader"],
    },
    bodies = [
      Buffer.from("first migration payload"),
      Buffer.from("second migration payload"),
      Buffer.from("third migration payload"),
    ],
    rows = bodies.map((body) => ({ body, sha256: sha256Bytes(body) }));
  try {
    for (const row of rows) {
      await pg.adminPool.query(
        `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
        [scope.tenantId, scope.projectId, row.sha256, row.body.byteLength, row.body, scope.readers, scope.policyEpoch],
      );
    }

    const migrated = await migratePgContentBlobsToS3({ pool: pg.pool, scope, blobStore, batchSize: 2, parallelism: 2 });
    assert.equal(migrated.migrated, 3);
    assert.equal(migrated.verified, 3);
    assert.deepEqual(migrated.failed, []);
    assert.ok(migrated.cursor);

    for (const row of rows) {
      const stored = (
        await pg.adminPool.query(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, row.sha256],
        )
      ).rows[0]!;
      assert.equal(stored.storage_backend, "s3");
      assert.equal(stored.body, null);
      const content = await withPostgresTransaction(
        pg.pool,
        (client) => readPgContentBlobDual(client, scope, row.sha256, blobStore),
        scope,
        { readOnly: true },
      );
      assert.deepEqual(Buffer.from(content!), row.body);
      assert.equal(sha256Bytes(content!), row.sha256);
    }

    const repeated = await migratePgContentBlobsToS3({ pool: pg.pool, scope, blobStore, cursor: undefined });
    assert.equal(repeated.scanned, 0);
    assert.equal(repeated.migrated, 0);

    const verificationBody = Buffer.from("verification does not switch the PostgreSQL pointer"),
      verificationDigest = sha256Bytes(verificationBody);
    await pg.adminPool.query(
      `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
      [
        scope.tenantId,
        scope.projectId,
        verificationDigest,
        verificationBody.byteLength,
        verificationBody,
        scope.readers,
        scope.policyEpoch,
      ],
    );
    await blobStore.put(
      { tenantId: scope.tenantId, projectId: scope.projectId, sha256: verificationDigest },
      verificationBody,
    );
    const verification = await migratePgContentBlobsToS3({ pool: pg.pool, scope, blobStore, verifyOnly: true });
    assert.equal(verification.verified, 1);
    assert.equal(verification.migrated, 0);
    assert.equal(verification.cursor, undefined);
    const stillInline = (
      await pg.adminPool.query(
        "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
        [scope.tenantId, scope.projectId, verificationDigest],
      )
    ).rows[0]!;
    assert.equal(stillInline.storage_backend, "pg");
    assert.deepEqual(stillInline.body, verificationBody);

    const failingScope = { ...scope, tenantId: "migration-failure-tenant" },
      failureBody = Buffer.from("preserve inline data when S3 is missing the object"),
      failureDigest = sha256Bytes(failureBody);
    await pg.adminPool.query(
      `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
      [
        failingScope.tenantId,
        failingScope.projectId,
        failureDigest,
        failureBody.byteLength,
        failureBody,
        scope.readers,
        scope.policyEpoch,
      ],
    );
    const missingObjectStore = {
      backend: "s3" as const,
      put: async () => undefined,
      stat: async () => null,
      get: async () => null,
      getRange: async () => null,
      exists: async () => false,
    };
    const failed = await migratePgContentBlobsToS3({
      pool: pg.pool,
      scope: failingScope,
      blobStore: missingObjectStore,
    });
    assert.equal(failed.failed.length, 1);
    const preserved = (
      await pg.adminPool.query(
        "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
        [failingScope.tenantId, failingScope.projectId, failureDigest],
      )
    ).rows[0]!;
    assert.equal(preserved.storage_backend, "pg");
    assert.deepEqual(preserved.body, failureBody);

    const putFailureScope = { ...scope, tenantId: "migration-put-failure-tenant" },
      putFailureBody = Buffer.from("preserve inline data when the upload fails"),
      putFailureDigest = sha256Bytes(putFailureBody);
    await pg.adminPool.query(
      `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
      [
        putFailureScope.tenantId,
        putFailureScope.projectId,
        putFailureDigest,
        putFailureBody.byteLength,
        putFailureBody,
        scope.readers,
        scope.policyEpoch,
      ],
    );
    const putFailure = await migratePgContentBlobsToS3({
      pool: pg.pool,
      scope: putFailureScope,
      blobStore: {
        ...missingObjectStore,
        put: async () => {
          throw new Error("injected S3 upload failure");
        },
      },
    });
    assert.equal(putFailure.failed.length, 1);
    const putPreserved = (
      await pg.adminPool.query(
        "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
        [putFailureScope.tenantId, putFailureScope.projectId, putFailureDigest],
      )
    ).rows[0]!;
    assert.equal(putPreserved.storage_backend, "pg");
    assert.deepEqual(putPreserved.body, putFailureBody);

    const tamperedScope = { ...scope, tenantId: "migration-tampered-object-tenant" },
      tamperedBody = Buffer.from("intended payload"),
      tamperedDigest = sha256Bytes(tamperedBody);
    await pg.adminPool.query(
      `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
      [
        tamperedScope.tenantId,
        tamperedScope.projectId,
        tamperedDigest,
        tamperedBody.byteLength,
        tamperedBody,
        scope.readers,
        scope.policyEpoch,
      ],
    );
    const tampered = await migratePgContentBlobsToS3({
      pool: pg.pool,
      scope: tamperedScope,
      blobStore: {
        ...missingObjectStore,
        stat: async () => ({ size: tamperedBody.byteLength, sha256: tamperedDigest }),
        get: async () => Buffer.from("tampered payload"),
      },
    });
    assert.equal(tampered.failed.length, 1);
    const tamperedPreserved = (
      await pg.adminPool.query(
        "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
        [tamperedScope.tenantId, tamperedScope.projectId, tamperedDigest],
      )
    ).rows[0]!;
    assert.equal(tamperedPreserved.storage_backend, "pg");
    assert.deepEqual(tamperedPreserved.body, tamperedBody);
  } finally {
    await blobStore.close();
    await Promise.all([pg.pool.end(), pg.close(), s3.close()]);
  }
});
