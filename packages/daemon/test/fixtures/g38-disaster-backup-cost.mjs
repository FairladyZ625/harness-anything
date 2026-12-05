import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function measureDisasterBackupPull(rootDir, size, retentionOnly = false) {
  const { pullDisasterBackup } = await import(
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
    files = [add(Buffer.from("PG repository fixture"), "pg/fixture"), add(Buffer.from("RBAC fixture"), "rbac/fixture")];
  for (let index = 0; index < size; index += 1) {
    files.push(add(Buffer.from(`content-${String(index).padStart(8, "0")}`)));
  }
  const input = { userRoot: root, repoId, nodeId: "edge-g38", key: Buffer.alloc(32, 7), retentionCount: 3 };
  const pull = (revision, inventory) => {
    const manifest = Buffer.from(
      JSON.stringify({
        schema: "fleet-backup-cut/v1",
        repoId,
        revision,
        headDigest: `sha256:${"9".repeat(64)}`,
        completedAt: `2026-12-05T00:00:${String(revision).padStart(2, "0")}.000Z`,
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
    const { pulledObjects, pulledBytes } = await pull(1, files),
      increment = add(Buffer.from("one new object")),
      incremental = await pull(2, [...files, increment]),
      repeated = await pull(3, [...files, increment]),
      retained = await pull(4, [...files, increment]);
    assert.equal(pulledObjects, size + 2);
    assert.equal(incremental.pulledObjects, 1);
    assert.equal(incremental.pulledBytes, increment.size);
    assert.equal(repeated.pulledObjects, 0);
    assert.equal(retained.retainedCuts, 3);
    return {
      size,
      counts: retentionOnly
        ? { retainedCuts: retained.retainedCuts, pulledObjects: retained.pulledObjects }
        : { pulledObjects, pulledBytes },
    };
  } finally {
    removeTempRepository(root);
  }
}
