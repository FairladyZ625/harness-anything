// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { localSettings, resolveHarnessLayout, serializeLocalSettings } from "@harness-anything/kernel";
import type { FleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center-listener.ts";
import { FLEET_DISASTER_BACKUP_WINDOW_BYTES } from "../src/daemon-host/fleet/command-protocol.ts";
import { runEdgeDisasterBackup } from "../src/daemon-host/fleet/disaster-backup-client.ts";
import { pullDisasterBackup, stageDisasterBackupRestore } from "../src/daemon-host/fleet/disaster-backup-store.ts";
import { readLocalState } from "../src/daemon-host/repo-cell-settings-state.ts";
import { writeSelfSignedLocalhostCertificate } from "./center-relocation-fencing.fixture.ts";

const repoId = "dr-fixture";
const headDigest = `sha256:${"2".repeat(64)}`;
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function backup(revision: number, pg = Buffer.from(`postgres ${revision}`)) {
  const document = Buffer.from("silo document from the completed cut\n".repeat(8)),
    rbac = Buffer.from("exported RBAC fixture\n"),
    contents = new Map<string, Buffer>();
  const add = (bytes: Buffer, logical?: string) => {
    const digest = sha256(bytes);
    contents.set(digest, bytes);
    return { path: logical ?? `silo/${digest}`, sha256: digest, size: bytes.length };
  };
  const files = [add(pg, "pg/pgbackrest.fixture"), add(document), add(rbac, "rbac/export.json")],
    manifest = Buffer.from(
      JSON.stringify({
        schema: "fleet-backup-cut/v1",
        repoId,
        revision,
        headDigest,
        completedAt: `2026-12-01T00:00:${String(revision).padStart(2, "0")}.000Z`,
        files,
      }),
    ),
    descriptor = add(manifest, "manifest.json");
  return {
    contents,
    files,
    document,
    descriptor: { sha256: descriptor.sha256, size: descriptor.size },
    read: async function* ({ sha256 }: FleetBackupObject) {
      yield contents.get(sha256)!;
    },
  };
}

test("verified atomic pulls reuse objects, retain complete cuts and isolate edges", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ha-fleet-backup-store-"));
  t.after(() => removeTempRepository(root));
  const edge = { userRoot: root, repoId, key: randomBytes(32), nodeId: "edge-a" },
    edgeB = { ...edge, nodeId: "edge-b" },
    one = backup(1),
    two = backup(2),
    three = backup(3),
    pull = (data: typeof one, retentionCount = 2, identity = edge) =>
      pullDisasterBackup({
        ...identity,
        retentionCount,
        source: { latest: async () => data.descriptor, read: data.read },
      }),
    restore = (manifestSha256?: string, identity = edge) =>
      stageDisasterBackupRestore({ ...identity, isolationRoot: root, manifestSha256 });
  assert.equal((await pull(one)).pulledObjects, 3);
  assert.equal((await pull(one)).pulledObjects, 0);
  assert.equal((await pull(one, 1, edgeB)).pulledObjects, 3);

  const interrupted = {
    ...two,
    read: async function* (object: FleetBackupObject) {
      if (object.sha256 === two.files[0]!.sha256) throw new Error("test interruption");
      yield* two.read(object);
    },
  };
  await assert.rejects(pull(interrupted), /test interruption/u);
  assert.equal((await restore()).manifestSha256, one.descriptor.sha256);

  const corrupted = {
    ...two,
    read: async function* (object: FleetBackupObject) {
      if (object.sha256 === two.files[0]!.sha256) yield Buffer.alloc(object.size, 42);
      else yield* two.read(object);
    },
  };
  await assert.rejects(pull(corrupted), /digest or length mismatch/u);
  assert.equal((await restore()).manifestSha256, one.descriptor.sha256);

  const second = await pull(two);
  assert.deepEqual([second.pulledObjects, second.pulledBytes, second.retainedCuts], [1, two.files[0]!.size, 2]);
  await assert.rejects(pull(three, 1, { ...edge, key: randomBytes(32) }));
  assert.equal((await restore()).revision, 2);
  await assert.rejects(pull(one, 1), /older than/u);
  assert.equal((await pull(three)).retainedCuts, 2);
  await assert.rejects(restore(one.descriptor.sha256), /No matching Fleet disaster backup/u);
  const recovery = await restore(two.descriptor.sha256);
  assert.equal(recovery.revision, 2);
  assert.equal(recovery.headDigest, headDigest);
  assert.equal(sha256(await readFile(path.join(recovery.directory, "manifest.json"))), two.descriptor.sha256);
  assert.deepEqual(await readFile(path.join(recovery.directory, two.files[1]!.path)), two.document);
  assert.equal((await restore(undefined, edgeB)).revision, 1);

  const objectsRoot = path.join(
      root,
      "fleet",
      "disaster-backups",
      sha256(JSON.stringify([repoId, edge.nodeId])),
      "objects",
    ),
    files = await readdir(objectsRoot, { recursive: true, withFileTypes: true });
  for (const file of files.filter((entry) => entry.isFile()))
    assert.equal((await readFile(path.join(file.parentPath, file.name))).includes(two.document), false);
  await assert.rejects(restore(undefined, { ...edge, key: randomBytes(32) }));
});

test("a backup edge reads a completed cut over real Fleet TLS without entering the writer", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ha-fleet-backup-wire-"));
  t.after(() => removeTempRepository(root));
  const workspaceRoot = path.join(root, "workspace"),
    stateRoot = path.join(root, "center"),
    userRoot = path.join(root, "edge"),
    keyPath = path.join(root, "center.key"),
    certPath = path.join(root, "center.crt"),
    pg = randomBytes(FLEET_DISASTER_BACKUP_WINDOW_BYTES + 2),
    cut = backup(1, pg),
    published = path.join(stateRoot, "disaster-backups", sha256(repoId));
  await mkdir(path.join(workspaceRoot, "harness"), { recursive: true });
  await writeFile(
    path.join(workspaceRoot, "harness", "harness.yaml"),
    "schema: harness-anything/v1\nname: dr-fixture\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  const envName = `HA_DR_FIXTURE_BACKUP_KEY_${randomBytes(8).toString("hex").toUpperCase()}`;
  process.env[envName] = randomBytes(32).toString("hex");
  t.after(() => {
    delete process.env[envName];
  });
  const { localRoot, settingsLocalPath } = resolveHarnessLayout(workspaceRoot),
    role = { enabled: true, retentionCount: 3, encryptionKeyEnv: envName };
  await mkdir(localRoot, { recursive: true });
  await writeFile(settingsLocalPath, serializeLocalSettings(localSettings({ fleetBackup: role })));
  assert.deepEqual(readLocalState(workspaceRoot).value.fleetBackup, role);
  for (const [digest, bytes] of cut.contents) {
    const release = path.join(published, "cuts", cut.descriptor.sha256),
      file =
        digest === cut.descriptor.sha256
          ? path.join(release, "manifest.json")
          : path.join(release, "objects", digest.slice(0, 2), digest.slice(2));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(path.join(published, "latest.json"), JSON.stringify(cut.descriptor));
  await writeFile(path.join(published, "nodes.json"), JSON.stringify(["approved-edge"]));
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const host = {
    status: () => ({ repos: [{ repoId, state: "attached", rootDir: workspaceRoot }] }),
    run: () => assert.fail("Disaster backup entered the center writer."),
    settleMaterialization: async () => undefined,
  } as unknown as Parameters<typeof listenFleetTls>[0]["host"];
  const center = await listenFleetTls({
    host,
    stateRoot,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
    hostname: "127.0.0.1",
    port: 0,
    authenticate: (_node, credential) => credential === "fixture-device-credential",
    nodeOwner: () => "fixture-owner",
  });
  try {
    const configure = (nodeId: string) =>
      writeFleetEdgeConfig(userRoot, repoId, {
        repoId,
        nodeId,
        host: "127.0.0.1",
        servername: "localhost",
        port: center.port,
        caPath: certPath,
        credential: "fixture-device-credential",
        viewRoot: path.join(root, "view"),
        quotaBytes: 8 * 1024 * 1024,
      });
    const pull = () => runEdgeDisasterBackup({ userRoot, request: { repoId, workspaceRoot, operation: "pull" } });
    configure("ordinary-edge");
    await assert.rejects(pull, { code: "authorization_denied" });
    configure("approved-edge");
    const receipt = await pull();
    assert.equal(receipt.manifestSha256, cut.descriptor.sha256);
    assert.equal(receipt.pulledObjects, 3);
    const restored = await runEdgeDisasterBackup({
      userRoot,
      request: { repoId, workspaceRoot, operation: "restore", isolationRoot: root },
    });
    assert.equal(restored.headDigest, headDigest);
    assert.deepEqual(await readFile(path.join(String(restored.directory), cut.files[0]!.path)), pg);
    assert.deepEqual(await readFile(path.join(String(restored.directory), cut.files[1]!.path)), cut.document);
  } finally {
    await center.close();
  }
});
