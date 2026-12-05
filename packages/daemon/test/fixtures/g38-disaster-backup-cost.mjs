import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function withBackupProbe(rootDir, retentionCount, measure) {
  const { pullDisasterBackup, stageDisasterBackupRestore } = await import(
    pathToFileURL(path.join(rootDir, "packages/daemon/src/daemon-host/fleet/disaster-backup-store.ts")).href
  );
  const root = mkdtempSync(path.join(tmpdir(), "ha-g38-disaster-backup-")),
    repoId = "g38-disaster-backup",
    payloads = new Map(),
    add = (bytes, logicalPath) => {
      const sha = sha256(bytes);
      payloads.set(sha, bytes);
      return { sha256: sha, size: bytes.length, path: logicalPath ?? `silo/${sha}` };
    },
    files = [add(Buffer.from("PG repository fixture"), "pg/fixture"), add(Buffer.from("RBAC fixture"), "rbac/fixture")],
    input = { userRoot: root, repoId, nodeId: "edge-g38", key: Buffer.alloc(32, 7), retentionCount };
  const pull = (revision, inventory) => {
    const manifest = Buffer.from(
      JSON.stringify({
        schema: "fleet-backup-cut/v1",
        repoId,
        revision,
        headDigest: `sha256:${"9".repeat(64)}`,
        completedAt: new Date(Date.UTC(2026, 11, 5) + revision * 1000).toISOString(),
        files: inventory,
      }),
    );
    const digest = sha256(manifest);
    payloads.set(digest, manifest);
    return pullDisasterBackup({
      ...input,
      source: {
        latest: async () => ({ sha256: digest, size: manifest.length }),
        read: async function* ({ sha256 }) {
          yield payloads.get(sha256);
        },
      },
    });
  };
  try {
    return await measure({
      add,
      files,
      pull,
      restore: (manifestSha256) => stageDisasterBackupRestore({ ...input, isolationRoot: root, manifestSha256 }),
    });
  } finally {
    removeTempRepository(root);
  }
}

export async function measureDisasterBackupPull(rootDir, size) {
  return withBackupProbe(rootDir, 3, async ({ add, files, pull }) => {
    for (let index = 0; index < size; index += 1) {
      files.push(add(Buffer.from(`content-${String(index).padStart(8, "0")}`)));
    }
    const { pulledObjects, pulledBytes } = await pull(1, files),
      increment = add(Buffer.from("one new object")),
      incremental = await pull(2, [...files, increment]),
      repeated = await pull(3, [...files, increment]);
    assert.equal(pulledObjects, size + 2);
    assert.equal(incremental.pulledObjects, 1);
    assert.equal(incremental.pulledBytes, increment.size);
    assert.equal(repeated.pulledObjects, 0);
    return { size, counts: { pulledObjects, pulledBytes } };
  });
}

export async function measureDisasterBackupRetention(rootDir, size) {
  // Keep this fixture small while varying the number of stored cuts independently of the object inventory.
  const retainedCount = Math.min(size, size <= 100 ? 3 : 12);
  return withBackupProbe(rootDir, retainedCount, async ({ files, pull, restore }) => {
    const first = await pull(1, files);
    for (let revision = 2; revision <= retainedCount; revision += 1) await pull(revision, files);
    const newest = await pull(retainedCount + 1, files);
    assert.equal(newest.retainedCuts, retainedCount);
    assert.equal(newest.pulledObjects, 0);
    await assert.rejects(restore(first.manifestSha256), /No matching Fleet disaster backup/u);
    assert.equal((await restore(newest.manifestSha256)).revision, retainedCount + 1);
    return {
      size: retainedCount,
      counts: { pulledObjects: newest.pulledObjects },
    };
  });
}
