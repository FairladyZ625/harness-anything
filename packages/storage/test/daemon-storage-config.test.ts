// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readDaemonStorageConfig } from "../src/storage-daemon-composition.ts";
import { makeTaskEventReader } from "../src/store/task-event-store.ts";
import { makeTaskProjectionReader } from "../src/projection/rebuildable-task-projection.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const valid = {
  backend: "postgres" as const,
  connectionString: "postgresql://runtime@unused/database",
  authorityConnectionString: "postgresql://authority@unused/database",
  scope: { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: ["person"] },
};

test("embedded daemon deployment requires a durable directory and the same explicit scope", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-embedded-storage-config-"));
  try {
    const embedded = { backend: "pglite", dataDir: path.join(root, "database"), scope: valid.scope };
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: embedded }));
    assert.deepEqual(readDaemonStorageConfig(root), { repo: embedded });
    for (const config of [
      { ...embedded, dataDir: undefined },
      { ...embedded, dataDir: "memory://daemon" },
      { ...embedded, dataDir: "relative-database" },
      { ...embedded, scope: undefined },
    ]) {
      writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: config }));
      assert.throws(() => readDaemonStorageConfig(root), TypeError);
    }
  } finally {
    removeTempRepository(root);
  }
});

test("absent deployment config preserves SQLite; explicit PG config preserves its independent Git and tree options", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-storage-config-"));
  try {
    assert.deepEqual(readDaemonStorageConfig(root), {});
    const config = { repo: { ...valid, materialize: false, gitFollower: { branch: "main" } } };
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify(config));
    assert.deepEqual(readDaemonStorageConfig(root), config);
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: valid }));
    assert.deepEqual(readDaemonStorageConfig(root), { repo: valid });
  } finally {
    removeTempRepository(root);
  }
});

test("node task materialization policy is validated from the Ontology vocabulary", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-storage-materialization-policy-"));
  try {
    const config = { ...valid, nodeTaskMaterializationPolicy: "none" };
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: config }));
    assert.deepEqual(readDaemonStorageConfig(root), { repo: config });
    writeFileSync(
      path.join(root, "daemon-storage.json"),
      JSON.stringify({ repo: { ...valid, nodeTaskMaterializationPolicy: "all" } }),
    );
    assert.throws(() => readDaemonStorageConfig(root), /must be one of none, in_flight, include_done/u);
  } finally {
    removeTempRepository(root);
  }
});

test("malformed external PG scope is rejected before any connection or local fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-storage-config-invalid-"));
  try {
    for (const scope of [
      { ...valid.scope, tenantId: 4 },
      { ...valid.scope, projectId: ["project"] },
      { ...valid.scope, policyEpoch: -1 },
      { ...valid.scope, readers: "person" },
      { ...valid.scope, readers: [null] },
    ]) {
      const storage = { ...valid, scope } as never;
      writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: storage }));
      assert.throws(() => readDaemonStorageConfig(root), TypeError);
      assert.throws(() => makeTaskEventReader({ rootDir: root, repoId: "repo", storage }), TypeError);
      assert.throws(() => makeTaskProjectionReader({ repoId: "repo", storage }), TypeError);
    }
    for (const config of [
      { ...valid, authorityConnectionString: undefined },
      { ...valid, backend: "unknown" },
      { ...valid, materialize: "false" },
      { ...valid, gitFollower: { branch: "" } },
      { ...valid, blobStore: "s3" },
      { ...valid, blobStore: { backend: "gcs", bucket: "b", region: "us-east-1" } },
      { ...valid, blobStore: { backend: "s3", bucket: "", region: "us-east-1" } },
      { ...valid, blobStore: { backend: "s3", bucket: "b", region: "" } },
      { ...valid, blobStore: { backend: "s3", bucket: "b", region: "us-east-1", endpoint: "ftp://invalid" } },
      { ...valid, blobStore: { backend: "s3", bucket: "b", region: "us-east-1", prefix: "../escape" } },
      { ...valid, blobStore: { backend: "s3", bucket: "b", region: "us-east-1", forcePathStyle: "yes" } },
      {
        ...valid,
        blobStore: {
          backend: "s3",
          bucket: "b",
          region: "us-east-1",
          credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
          credentialsFromEnv: { accessKeyIdEnv: "AK", secretAccessKeyEnv: "SK" },
        },
      },
      { backend: "sqlite", blobStore: { backend: "s3", bucket: "b", region: "us-east-1" } },
    ]) {
      writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: config }));
      assert.throws(() => readDaemonStorageConfig(root), TypeError);
    }

    const validS3 = {
      ...valid,
      blobStore: {
        backend: "s3" as const,
        bucket: "harness-blobs",
        region: "ap-guangzhou",
        endpoint: "https://cos.ap-guangzhou.myqcloud.com",
        prefix: "prod/blobs",
        forcePathStyle: true,
        credentialsFromEnv: {
          accessKeyIdEnv: "COS_SECRET_ID",
          secretAccessKeyEnv: "COS_SECRET_KEY",
        },
        requestTimeoutMs: 15_000,
      },
    };
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: validS3 }));
    assert.deepEqual(readDaemonStorageConfig(root), { repo: validS3 });
    const cjszBlobStore = {
      backend: "postgres" as const,
      ...valid,
      blobStore: {
        backend: "s3" as const,
        bucket: "ha-blobs",
        region: "us-east-1",
        endpoint: "http://127.0.0.1:9000",
        prefix: "canonical",
        forcePathStyle: true,
        credentialsFromEnv: {
          accessKeyIdEnv: "HA_S3_ACCESS_KEY_ID",
          secretAccessKeyEnv: "HA_S3_SECRET_ACCESS_KEY",
        },
      },
    };
    writeFileSync(path.join(root, "daemon-storage.json"), JSON.stringify({ repo: cjszBlobStore }));
    assert.deepEqual(readDaemonStorageConfig(root), { repo: cjszBlobStore });
  } finally {
    removeTempRepository(root);
  }
});
