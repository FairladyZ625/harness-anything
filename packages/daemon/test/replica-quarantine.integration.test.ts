// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import type { ReplicationPosition } from "@harness-anything/storage";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { fleetEdgeConfigPath, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  clearReplicaQuarantine,
  collectExpiredQuarantinedReplica,
  quarantineReplicaView,
  readReplicaGeneration,
  readReplicaQuarantine,
  replicaGenerationReaders,
  revokeReplicaView,
  withReplicaGeneration,
} from "../src/fleet-sync/fleet/replica-generation.ts";

const repoId = "replica-quarantine-repo";

test("quarantine locks reads durably, retains the generation through TTL, and leaves explicit revoke immediate", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-replica-quarantine-"));
  t.after(() => removeTempRepository(root));
  const generationId = "generation-1";
  const generationDir = path.join(root, "generations", generationId);
  const metadata = {
    schema: "fleet-basebackup/v3",
    repoId,
    position: { history: "a".repeat(64), sequence: 19, revision: 12 },
    ledgerGeneration: 1,
  };
  mkdirSync(generationDir, { recursive: true });
  writeFileSync(path.join(root, "current.json"), JSON.stringify({ id: generationId, metadata }));

  const revokedRoot = path.join(root, "explicit-revoke-control");
  const revokedGeneration = path.join(revokedRoot, "generations", "revoked-generation");
  mkdirSync(revokedGeneration, { recursive: true });
  writeFileSync(path.join(revokedRoot, "current.json"), JSON.stringify({ id: "revoked-generation", metadata }));
  quarantineReplicaView(revokedRoot);
  revokeReplicaView(revokedRoot);
  clearReplicaQuarantine(revokedRoot);
  await replicaGenerationReaders(revokedRoot).collect();
  assert.equal(existsSync(path.join(revokedRoot, "current.json")), false);
  assert.equal(existsSync(revokedGeneration), false);
  assert.equal(readReplicaQuarantine(revokedRoot), null, "explicit revocation removes quarantine immediately");

  let finishPendingRead!: () => void;
  const pendingRead = withReplicaGeneration(root, async () => {
    await new Promise<void>((resolve) => {
      finishPendingRead = resolve;
    });
    return "cached repository data";
  });
  quarantineReplicaView(root, new Date("2026-01-01T00:00:00.000Z"));
  const simulatedRestartRead = async () => withReplicaGeneration(root, () => "cached repository data");
  await assert.rejects(simulatedRestartRead(), { code: "authorization_denied" });
  assert.equal(
    await collectExpiredQuarantinedReplica(root, { graceMs: 0, nowMs: Date.parse("2026-01-01T00:00:00.000Z") }),
    false,
    "expiry must wait for a reader that still holds the generation open",
  );
  finishPendingRead();
  await assert.rejects(pendingRead, { code: "authorization_denied" });
  assert.deepEqual(readReplicaQuarantine(root), {
    schema: "fleet-replica-quarantine/v1",
    quarantinedAt: "2026-01-01T00:00:00.000Z",
    reason: "authorization_denied",
  });
  assert.throws(() => withReplicaGeneration(root, () => "cached repository data"), {
    code: "authorization_denied",
  });
  assert.throws(() => readReplicaGeneration(root), { code: "authorization_denied" });
  assert.equal(replicaGenerationReaders(root).retainedGeneration()?.rootDir, generationDir);
  assert.equal(existsSync(generationDir), true, "the complete generation remains on disk during quarantine");

  assert.equal(
    await collectExpiredQuarantinedReplica(root, {
      graceMs: 86_400_000,
      nowMs: Date.parse("2026-01-01T23:59:59.999Z"),
    }),
    false,
  );
  assert.equal(
    await collectExpiredQuarantinedReplica(root, {
      graceMs: 86_400_000,
      nowMs: Date.parse("2026-01-02T00:00:00.000Z"),
    }),
    true,
  );
  assert.equal(replicaGenerationReaders(root).retainedGeneration(), null);
  assert.throws(() => readReplicaGeneration(root), { code: "authorization_denied" });
  assert.equal(existsSync(generationDir), false, "expired quarantine physically removes the generation");
});

test("a reconnect attempt collects expired data even if it cannot reach the center", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-expired-replica-"));
  t.after(() => removeTempRepository(root));
  const view = path.join(root, "repos", repoId, "views", "node-one");
  const objects = path.join(view, "objects", "sha256");
  mkdirSync(objects, { recursive: true });
  quarantineReplicaView(view, new Date(0));
  await assert.rejects(
    runFleetReplicaStream({
      repoId,
      nodeId: "node-one",
      credential: "fixture-credential",
      port: 1,
      ca: "",
      viewRoot: root,
      diskQuotaBytes: 1024,
      signal: AbortSignal.abort(new Error("offline")),
    }),
    /offline/u,
  );
  assert.equal(existsSync(objects), false);
  assert.throws(() => readReplicaGeneration(view), { code: "authorization_denied" });
});

test("an admitted resume-only stream quarantines a subsequent authorization resync", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ha-resume-only-quarantine-"));
  t.after(() => removeTempRepository(directory));
  let accepted = false;
  await assert.rejects(
    runWalReceiver({
      peer: {
        send: async () => {},
        receive: async () => {
          if (accepted) return { type: "replica.resync", reason: "authorization_denied" };
          accepted = true;
          return { type: "replica.accept", taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION };
        },
      },
      resumeOnly: true,
      repoId,
      target: {
        position: () => ({ history: "a".repeat(64), sequence: 19, revision: 12 }),
        install: async () => assert.fail("denial must not install a backup"),
        apply: () => assert.fail("denial must not apply a commit"),
        installObject: async () => assert.fail("denial must not install an object"),
        project: async () => assert.fail("denial must not project a commit"),
        quarantine: () => quarantineReplicaView(directory),
      },
      directory,
      quotaBytes: 1_024,
      maxBufferedBytes: 1_024,
      signal: new AbortController().signal,
    }),
    { code: "authorization_denied" },
  );
  assert.throws(() => readReplicaGeneration(directory), { code: "authorization_denied" });
});

test("an accepted recovery handshake clears quarantine and advertises the same WAL position without basebackup", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ha-quarantine-recovery-"));
  t.after(() => removeTempRepository(directory));
  const position: ReplicationPosition = { history: "b".repeat(64), sequence: 19, revision: 12 };
  let recoveryPosition: ReplicationPosition | null = null;
  let basebackupCount = 0;
  await assert.rejects(
    runWalReceiver({
      peer: {
        send: async () => {},
        receive: async () => ({ type: "replica.resync", reason: "authorization_denied" }),
      },
      repoId,
      target: {
        position: () => position,
        install: async () => {
          basebackupCount += 1;
        },
        apply: () => {},
        installObject: async () => {},
        project: async () => {},
        quarantine: () => quarantineReplicaView(directory),
      },
      directory,
      quotaBytes: 1_024,
      maxBufferedBytes: 1_024,
      signal: new AbortController().signal,
    }),
    { code: "authorization_denied" },
  );
  assert.equal(readReplicaQuarantine(directory)?.reason, "authorization_denied");

  let received = 0;
  await assert.rejects(
    runWalReceiver({
      peer: {
        send: async (frame) => {
          if (frame.type === "replica.start") recoveryPosition = frame.position;
        },
        receive: async () => {
          received += 1;
          if (received === 1) return { type: "replica.accept", taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION };
          throw new Error("stop after accepted recovery handshake");
        },
      },
      repoId,
      target: {
        position: () => position,
        install: async () => {
          basebackupCount += 1;
        },
        apply: () => {},
        installObject: async () => {},
        project: async () => {},
        restore: () => clearReplicaQuarantine(directory),
      },
      directory,
      quotaBytes: 1_024,
      maxBufferedBytes: 1_024,
      signal: new AbortController().signal,
    }),
    /stop after accepted recovery handshake/u,
  );
  assert.deepEqual(recoveryPosition, position);
  assert.equal(readReplicaQuarantine(directory), null);
  assert.equal(basebackupCount, 0);
});

test("repo-cell proxy rejects direct edge replica reads while the durable quarantine marker exists", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-quarantine-proxy-")),
    userRoot = path.join(root, "user"),
    viewRoot = path.join(root, "views"),
    viewDir = path.join(viewRoot, "repos", repoId, "views", "node-one");
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "repo", "harness"), { recursive: true });
  mkdirSync(viewDir, { recursive: true });
  writeFleetEdgeConfig(userRoot, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 7545,
    caPath: path.join(root, "ca.pem"),
    nodeId: "node-one",
    credential: "fixture-credential",
    viewRoot,
    quotaBytes: 1024,
  });
  quarantineReplicaView(viewDir);
  const cell = await openRepoCellProxy(
    {
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(path.join(root, "repo")),
      userRoot,
      ownerId: "quarantine-test",
      mode: "remote-edge",
    },
    {
      createReadWorker: () => {
        throw new Error("quarantined reads must stop before creating a reader worker");
      },
      createWriterWorker: () => {
        throw new Error("replica-only edge must not start a writer worker");
      },
    },
  );
  try {
    await assert.rejects(cell.read("repo.tasks.list", {}), { code: "authorization_denied" });
    await assert.rejects(
      cell.observeTail({ kind: "repo-log", direction: "latest" }, { userRoot, daemonId: "fixture" }),
      {
        code: "authorization_denied",
      },
    );
    const binding = { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const };
    const write = await cell.run({ kind: "task-amend", taskId: "task-1", patches: [] }, binding);
    assert.equal(write.code, "authorization_denied");
  } finally {
    await cell.close();
  }
  assert.equal(existsSync(fleetEdgeConfigPath(userRoot, repoId)), true);
});
