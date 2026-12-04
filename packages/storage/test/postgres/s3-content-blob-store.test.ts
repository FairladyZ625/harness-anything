// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  POSTGRES_INLINE_BLOB_STORE,
  formatS3ContentBlobKey,
  parseContentBlobStoreConfig,
  type ContentBlobAddress,
} from "../../src/postgres/content-blob-store.ts";
import { S3ContentBlobStore, createContentBlobStore } from "../../src/postgres/s3-content-blob-store.ts";
import { STANDARD_POSTGRES_DIALECT_CAPABILITIES, setClientDialectCapabilities } from "../../src/postgres/dialect.ts";
import {
  executePostgresAppend,
  executePostgresRead,
  type PostgresEventStoreScope,
} from "../../src/postgres/pg-event-store.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { startLocalS3Fixture } from "./s3-mock-server.fixture.ts";

test("S3ContentBlobStore key formatting is deterministic and rejects unsafe segments", () => {
  const body = Buffer.from("deterministic-key-payload");
  const digest = sha256Bytes(body);
  const address: ContentBlobAddress = { tenantId: "tenant-1", projectId: "project-a", sha256: digest };

  assert.equal(
    formatS3ContentBlobKey("ha/blobs/", address),
    `ha/blobs/tenant-1/project-a/sha256/${digest.slice(0, 2)}/${digest}`,
  );
  assert.equal(formatS3ContentBlobKey(undefined, address), `tenant-1/project-a/sha256/${digest.slice(0, 2)}/${digest}`);
  assert.throws(() => formatS3ContentBlobKey("ha", { ...address, sha256: "not-a-sha" }), TypeError);
  assert.throws(() => formatS3ContentBlobKey("ha", { ...address, tenantId: "../escape" }), TypeError);
  assert.throws(() => formatS3ContentBlobKey("ha/../bad", address), TypeError);
});

test("createContentBlobStore returns PostgresInlineBlobStore when omitted and S3ContentBlobStore when configured", async () => {
  assert.equal(createContentBlobStore(undefined), POSTGRES_INLINE_BLOB_STORE);
  assert.equal(createContentBlobStore(undefined).backend, "pg");

  const s3 = await startLocalS3Fixture();
  try {
    const store = createContentBlobStore(s3.config());
    assert.equal(store.backend, "s3");
    assert.ok(store instanceof S3ContentBlobStore);
    await store.close?.();

    // credentialsFromEnv fails closed when env vars are missing and succeeds when set.
    const envConfig = parseContentBlobStoreConfig({
      backend: "s3",
      bucket: s3.bucket,
      region: "us-east-1",
      endpoint: s3.endpoint,
      forcePathStyle: true,
      credentialsFromEnv: {
        accessKeyIdEnv: "TEST_S3_KEY_ID",
        secretAccessKeyEnv: "TEST_S3_SECRET",
      },
    });
    assert.throws(() => createContentBlobStore(envConfig, {}), { code: "invalid_store" });
    const envStore = createContentBlobStore(envConfig, {
      TEST_S3_KEY_ID: "env-ak",
      TEST_S3_SECRET: "env-sk",
    });
    assert.equal(envStore.backend, "s3");
    await envStore.close?.();
  } finally {
    await s3.close();
  }
});

test("S3ContentBlobStore fulfills put/get/getRange/stat/exists, ChecksumSHA256, dedup, and fail-closed tamper rejection", async () => {
  const s3 = await startLocalS3Fixture();
  const store = new S3ContentBlobStore(s3.config());
  try {
    const body = Buffer.from("claim-check-s3-blob-content-0123456789abcdefghijklmnopqrstuvwxyz");
    const sha256 = sha256Bytes(body);
    const address: ContentBlobAddress = { tenantId: "tenant-s3", projectId: "project-s3", sha256 };
    const expectedKey = store.keyFor(address);
    assert.equal(expectedKey, `ha-blobs/tenant-s3/project-s3/sha256/${sha256.slice(0, 2)}/${sha256}`);

    assert.equal(await store.exists(address), false);
    assert.equal(await store.stat(address), null);
    assert.equal(await store.get(address), null);
    assert.equal(await store.getRange(address, 0, 8), null);

    // Put with mismatched SHA-256 fails closed before hitting S3.
    s3.clearRequests();
    await assert.rejects(store.put(address, Buffer.from("wrong-bytes")), { code: "invalid_write_plan" });
    assert.equal(s3.requests.length, 0);

    // Valid put sends ChecksumSHA256 and stores deterministic key.
    await store.put(address, body);
    const putReq = s3.requests.find((req) => req.method === "PUT");
    assert.ok(putReq);
    assert.equal(putReq.key, expectedKey);
    assert.equal(putReq.checksumSha256, Buffer.from(sha256, "hex").toString("base64"));

    // Idempotent second put skips re-uploading via HeadObject dedup.
    s3.clearRequests();
    await store.put(address, body);
    assert.equal(s3.requests.filter((req) => req.method === "HEAD").length, 1);
    assert.equal(s3.requests.filter((req) => req.method === "PUT").length, 0);

    // Full read + stat + exists.
    assert.equal(await store.exists(address), true);
    assert.deepEqual(await store.stat(address), { size: body.byteLength, sha256 });
    assert.deepEqual(Buffer.from((await store.get(address, { expectedSize: body.byteLength }))!), body);

    // Range reads stream the whole object once to verify its SHA-256 and return only the window
    // (middle window, EOF clamp, past-EOF empty slice). No S3 Range header is sent.
    s3.clearRequests();
    const slice = await store.getRange(address, 6, 10, { expectedSize: body.byteLength });
    assert.deepEqual(Buffer.from(slice!), body.subarray(6, 16));
    assert.equal(s3.requests.at(-1)?.method, "GET");
    assert.equal(s3.requests.at(-1)?.range, undefined);

    const tail = await store.getRange(address, body.byteLength - 4, 32, { expectedSize: body.byteLength });
    assert.deepEqual(Buffer.from(tail!), body.subarray(-4));

    const empty = await store.getRange(address, body.byteLength + 10, 4, { expectedSize: body.byteLength });
    assert.equal(empty!.byteLength, 0);

    // Tamper object bytes in S3: get() fails closed with SHA-256 integrity error.
    const corrupted = Buffer.from(body);
    corrupted[0] ^= 0xff;
    s3.tamperObject(expectedKey, corrupted);
    await assert.rejects(store.get(address, { expectedSize: body.byteLength }), {
      code: "invalid_store",
      message: /SHA-256 integrity verification/u,
    });
    // Full-object range read also catches SHA-256 tamper.
    await assert.rejects(store.getRange(address, 0, body.byteLength, { expectedSize: body.byteLength }), {
      code: "invalid_store",
      message: /SHA-256 integrity verification/u,
    });
    // Same-length tamper inside the requested partial window fails closed.
    const windowTamper = Buffer.from(body);
    windowTamper[8] ^= 0x01;
    s3.tamperObject(expectedKey, windowTamper);
    await assert.rejects(store.getRange(address, 6, 10, { expectedSize: body.byteLength }), {
      code: "invalid_store",
      message: /SHA-256 integrity verification/u,
    });
    // Same-length tamper outside the requested window still fails closed: integrity covers the object.
    const outsideTamper = Buffer.from(body);
    outsideTamper[body.byteLength - 1] ^= 0x01;
    s3.tamperObject(expectedKey, outsideTamper);
    await assert.rejects(store.getRange(address, 0, 4, { expectedSize: body.byteLength }), {
      code: "invalid_store",
      message: /SHA-256 integrity verification/u,
    });
    // Truncated object fails closed on size before any byte is returned.
    s3.tamperObject(expectedKey, body.subarray(0, body.byteLength - 1));
    await assert.rejects(store.getRange(address, 0, 4, { expectedSize: body.byteLength }), {
      code: "invalid_store",
      message: /size mismatch/u,
    });

    // Missing object after deletion returns null from S3ContentBlobStore.
    assert.equal(s3.deleteObject(expectedKey), true);
    assert.equal(await store.get(address), null);
    assert.equal(await store.exists(address), false);
  } finally {
    await store.close();
    await s3.close();
  }
});

test("Claim-Check append uploads to S3 strictly BEFORE ha_repo_heads FOR UPDATE and writes body=NULL, storage_backend='s3'", async () => {
  const s3 = await startLocalS3Fixture();
  const blobStore = new S3ContentBlobStore(s3.config());
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-claim-check-order-"));
  initRepo(rootDir);
  const sqlite = makeTaskEventStore({ repoId: "claim-s3-repo", rootDir });
  const scope: PostgresEventStoreScope = {
    tenantId: "tenant-order",
    projectId: "project-order",
    policyEpoch: 3,
    readers: ["reader-a"],
  };
  try {
    const bundle = docBundle(sqlite, "large payload uploaded before PG lock\n", 1, "op-s3-order-1", "harness/s3.md");
    const expectedSha = bundle.blobs[0]!.sha256;
    const expectedSize = bundle.blobs[0]!.size;
    const timeline: string[] = [];
    const storedRows = new Map<
      string,
      {
        readonly size: number;
        readonly body: Buffer | null;
        readonly storage_backend: string;
        readonly readers: readonly string[];
      }
    >();

    // Wrap blobStore.put to record exact timeline ordering relative to PG BEGIN / FOR UPDATE.
    const tracedBlobStore = {
      backend: "s3" as const,
      put: async (addr: ContentBlobAddress, body: Uint8Array, opts?: { readonly signal?: AbortSignal }) => {
        timeline.push(`s3:put:${addr.sha256}`);
        await blobStore.put(addr, body, opts);
      },
      get: blobStore.get.bind(blobStore),
      getRange: blobStore.getRange.bind(blobStore),
      stat: blobStore.stat.bind(blobStore),
      exists: blobStore.exists.bind(blobStore),
    };

    const client = {
      on: () => client,
      off: () => client,
      once: () => client,
      removeListener: () => client,
      release: () => {},
      query: async (sql: string, params?: readonly unknown[]): Promise<Partial<QueryResult>> => {
        const normalized = sql.replace(/\s+/gu, " ").trim();
        if (normalized === "BEGIN" || normalized.startsWith("BEGIN ISOLATION LEVEL")) {
          timeline.push("pg:begin");
          return { rows: [], rowCount: 0 };
        }
        if (
          normalized === "COMMIT" ||
          normalized === "ROLLBACK" ||
          normalized.startsWith("SET LOCAL ") ||
          normalized.startsWith("SELECT set_config(") ||
          normalized.startsWith("SELECT pg_notify(") ||
          normalized.startsWith("INSERT INTO ha_repo_heads") ||
          normalized.startsWith("INSERT INTO ha_events") ||
          normalized.startsWith("INSERT INTO ha_document_heads") ||
          normalized.startsWith("UPDATE ha_repo_heads") ||
          normalized.startsWith("INSERT INTO ha_command_outcomes") ||
          normalized.includes("ha_repo_sync_watermarks")
        ) {
          return { rows: [], rowCount: 1 };
        }
        if (
          normalized.includes("FROM ha_command_outcomes") ||
          normalized.includes("FROM ha_document_heads") ||
          normalized.includes("FROM ha_events")
        ) {
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("FROM ha_repo_heads") && normalized.includes("FOR UPDATE")) {
          timeline.push("pg:for_update");
          return {
            rows: [
              {
                revision: 0,
                head_op_id: null,
                head_event_digest: null,
                head_digest: null,
                writer_holder_id: null,
                writer_epoch: 0,
                replication_history: "00000000-0000-4000-8000-000000000002",
                migration_control: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (normalized.startsWith("INSERT INTO ha_content_blobs")) {
          timeline.push("pg:insert_blob_meta");
          const [, , sha256, size, body, readers, , storageBackend] = params as [
            string,
            string,
            string,
            number,
            Buffer | null,
            readonly string[],
            number,
            string,
          ];
          assert.equal(body, null, "S3 Claim-Check PG insert must store body = NULL");
          assert.equal(storageBackend, "s3", "S3 Claim-Check PG insert must store storage_backend = 's3'");
          storedRows.set(sha256, { size, body, storage_backend: storageBackend, readers });
          return { rows: [], rowCount: 1 };
        }
        if (normalized.startsWith("INSERT INTO ha_replication_positions")) {
          return { rows: [{ sequence: "1" }], rowCount: 1 };
        }
        if (normalized.includes("FROM ha_content_blobs")) {
          const sha256 = params![2] as string;
          const row = storedRows.get(sha256);
          if (!row) return { rows: [], rowCount: 0 };
          if (normalized.includes("body_is_null")) {
            return {
              rows: [
                {
                  size: String(row.size),
                  storage_backend: row.storage_backend,
                  body_is_null: row.body === null,
                  body: row.body,
                  readers: row.readers,
                },
              ],
              rowCount: 1,
            };
          }
          return {
            rows: [
              { size: String(row.size), body: row.body, storage_backend: row.storage_backend, readers: row.readers },
            ],
            rowCount: 1,
          };
        }
        throw new Error(`Unexpected SQL: ${normalized}`);
      },
    } as unknown as PoolClient;
    setClientDialectCapabilities(client, STANDARD_POSTGRES_DIALECT_CAPABILITIES);
    const pool = { connect: async () => client } as unknown as Pool;

    await executePostgresAppend(
      pool,
      scope,
      {
        repoId: "claim-s3-repo",
        writerFence: { repoId: "claim-s3-repo", holderId: "writer-s3", epoch: 1 },
        expectedRevision: 0,
        bundle,
      },
      { blobStore: tracedBlobStore },
    );

    const s3Index = timeline.indexOf(`s3:put:${expectedSha}`);
    const beginIndex = timeline.indexOf("pg:begin");
    const forUpdateIndex = timeline.indexOf("pg:for_update");
    const insertIndex = timeline.indexOf("pg:insert_blob_meta");
    assert.ok(
      s3Index >= 0 && beginIndex > s3Index && forUpdateIndex > beginIndex && insertIndex > forUpdateIndex,
      `S3 put must execute strictly before PG BEGIN and FOR UPDATE (observed: ${timeline.join(" -> ")})`,
    );

    // Dual-read returns exact bytes from S3; missing blobStore fails closed.
    const b64 = (await executePostgresRead(
      pool,
      scope,
      "content-blob",
      { sha256: expectedSha },
      { blobStore: tracedBlobStore },
    )) as string;
    assert.equal(Buffer.from(b64, "base64").toString("utf8"), "large payload uploaded before PG lock\n");
    assert.equal(Buffer.from(b64, "base64").byteLength, expectedSize);

    await assert.rejects(executePostgresRead(pool, scope, "content-blob", { sha256: expectedSha }), {
      code: "invalid_store",
      message: /no S3 ContentBlobStore is configured/u,
    });
  } finally {
    await sqlite.drain();
    await blobStore.close();
    await s3.close();
    removeTempRepository(rootDir);
  }
});
