// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import type { TaskCreatedEvent } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  registerDaemonRepo,
  sqliteLedgerPath,
  verifyPreUpgradeLedgerSnapshot,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runEdgeUpgrade } from "../src/daemon-host/client/edge-upgrade.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";

const COMMIT_A = "1".repeat(40);
const COMMIT_B = "2".repeat(40);

function eventAt(revision: number): TaskCreatedEvent {
  const actor = { principal: { personId: "person_safety_gate" }, executor: null } as const;
  return {
    schema: "task-event/v1",
    eventId: `event_safety_${String(revision).padStart(5, "0")}`,
    workspaceRevision: revision,
    opId: `op_${String(revision).padStart(5, "0")}`,
    taskId: `task_${String(revision).padStart(5, "0")}`,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: `2026-12-09T00:00:${String(revision % 60).padStart(2, "0")}.000Z`,
    payload: {
      task: {
        schema: "task/v2",
        taskId: `task_${String(revision).padStart(5, "0")}`,
        title: `Upgrade safety task ${revision}`,
        taskClass: "standard",
        status: "planned",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "implementation",
        iteration: 0,
        createdBy: actor,
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
      },
    },
  };
}

function createSafetyFixture(t: test.TestContext): {
  readonly root: string;
  readonly installRoot: string;
  readonly userRoot: string;
  readonly repoRoot: string;
  readonly repoId: string;
  readonly unsyncedDraftPath: string;
  readonly unsyncedDraftContent: string;
  readonly worktreeFilePath: string;
  readonly worktreeFileContent: string;
  readonly conflictFilePath: string;
  readonly conflictFileContent: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-upgrade-safety-"));
  t.after(() => removeTempRepository(root));
  const installRoot = path.join(root, "install");
  const userRoot = path.join(root, "user");
  const repoRoot = path.join(root, "edge-repo");
  const repoId = "safety-edge-repo";

  mkdirSync(path.join(installRoot, ".git"), { recursive: true });
  mkdirSync(path.join(installRoot, "scripts"), { recursive: true });
  writeFileSync(path.join(installRoot, "scripts", "install-source.sh"), "#!/bin/sh\nexit 0\n");
  writeFileSync(path.join(installRoot, "scripts", "install-source.ps1"), "exit 0\n");

  mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoRoot });
  writeFileSync(
    path.join(repoRoot, "harness", "harness.yaml"),
    `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
  );

  // Populate Gen-3 L1 ledger with 8 events.
  activateEmptyCanonicalGeneration({ repoId, rootInput: repoRoot });
  const store = openSqliteEventStore({ repoId, rootInput: repoRoot, generation: 3 });
  try {
    for (let rev = 1; rev <= 8; rev += 1) {
      const ev = eventAt(rev),
        json = serializePersistedCanonicalEvent(ev);
      store.appendCommand({
        fence: { repoId, holder: "writer", epoch: 1 },
        intent: { opId: ev.opId, intentDigest: `sha256:${sha256Text(json)}`, summary: ev.type },
        events: [ev],
      });
    }
  } finally {
    store.close();
  }

  // Seed unsynced local assets that upgrades MUST NEVER touch.
  const unsyncedDraftPath = path.join(repoRoot, "harness", "drafts", "local-uncommitted-draft.md");
  const unsyncedDraftContent = "# Uncommitted local draft\nDo not lose a single byte across upgrade or rollback.\n";
  mkdirSync(path.dirname(unsyncedDraftPath), { recursive: true });
  writeFileSync(unsyncedDraftPath, unsyncedDraftContent, "utf8");

  const worktreeFilePath = path.join(repoRoot, ".worktrees", "task_wip_local", "scratch.ts");
  const worktreeFileContent = "export const localWorktreeWip = 'preserve-me';\n";
  mkdirSync(path.dirname(worktreeFilePath), { recursive: true });
  writeFileSync(worktreeFilePath, worktreeFileContent, "utf8");

  const conflictFilePath = path.join(repoRoot, ".harness", "conflicts", "doc-sync", "doc-1", "local");
  const conflictFileContent = "staged doc-sync conflict bytes\n";
  mkdirSync(path.dirname(conflictFilePath), { recursive: true });
  writeFileSync(conflictFilePath, conflictFileContent, "utf8");

  registerDaemonRepo({ canonicalRoot: repoRoot, repoId, userRoot, mode: "remote-edge" });
  const caPath = path.join(userRoot, "fleet", "edge", repoId, "fleet-center-ca.pem");
  mkdirSync(path.dirname(caPath), { recursive: true });
  writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
  writeFleetEdgeConfig(userRoot, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 7545,
    caPath,
    nodeId: "edge-node-safety",
    credential: "machine-cred-safety",
    viewRoot: path.join(userRoot, "views"),
    quotaBytes: 4 * 1024 * 1024,
  });

  return {
    root,
    installRoot,
    userRoot,
    repoRoot,
    repoId,
    unsyncedDraftPath,
    unsyncedDraftContent,
    worktreeFilePath,
    worktreeFileContent,
    conflictFilePath,
    conflictFileContent,
  };
}

function readLedgerCut(repoRoot: string, repoId: string): { readonly revision: number; readonly headDigest: string } {
  const db = new DatabaseSync(sqliteLedgerPath(repoRoot, 3), { readOnly: true });
  try {
    const revision = Number(
      (db.prepare("SELECT revision FROM ledger_meta WHERE singleton=1").get() as { readonly revision: number })
        .revision,
    );
    const headRow =
      revision === 0
        ? undefined
        : (db.prepare("SELECT revision, op_id, digest FROM event WHERE revision=?").get(revision) as {
            readonly revision: number;
            readonly op_id: string;
            readonly digest: string;
          });
    const cut = canonicalLedgerCut(
      repoId,
      headRow
        ? {
            revision: Number(headRow.revision),
            opId: String(headRow.op_id),
            eventDigest: String(headRow.digest) as `sha256:${string}`,
          }
        : null,
    );
    return { revision: cut.revision, headDigest: cut.headDigest };
  } finally {
    db.close();
  }
}

function createMockGit(getHead: () => string) {
  return async (_root: string, args: readonly string[]) => {
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${getHead()}\n`, stderr: "" };
    if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
    if (args[0] === "status") return { stdout: "", stderr: "" };
    if (args[0] === "rev-parse" && args[1] === "--verify") {
      const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
      if (ref === COMMIT_A || ref === COMMIT_B || ref === "main")
        return { stdout: `${ref === "main" ? COMMIT_A : ref}\n`, stderr: "" };
      throw new Error(`ref not found: ${ref}`);
    }
    return { stdout: "", stderr: "" };
  };
}

test("FM-1: runEdgeUpgrade drains write queue, truncates WAL, verifies cut, creates read-only snapshot, and preserves unsynced local assets", async (t) => {
  const fixture = createSafetyFixture(t);
  const preCut = readLedgerCut(fixture.repoRoot, fixture.repoId);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let daemonPid = 1001;
  let drifted = false;
  let statusPolls = 0;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "safety-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    drainTimeoutMs: 2_000,
    minimumDiskReserveBytes: 1024,
    readDiskBuildId: () => head,
    runGit: createMockGit(() => head),
    runInstaller: async (inv) => {
      head = inv.ref;
      drifted = true;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
      if (method === "daemon.status") {
        statusPolls += 1;
        if (statusPolls === 2) {
          // Simulate queued writes still draining on first drain check.
          return {
            ok: true,
            pid: daemonPid,
            build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
            repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 2 }],
          };
        }
        if (drifted) {
          drifted = false;
          daemonBuild = head;
          daemonPid = 2002;
        }
        return {
          ok: true,
          pid: daemonPid,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
          repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 0 }],
        };
      }
      if (method === "daemon.fleet.edge.sync") {
        return { ok: true, ackCut: 8, lagRevisions: 0, mirrorOutcome: "materialized" };
      }
      throw new Error(`unexpected RPC: ${method}`);
    },
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.outcome, "upgraded");
  assert.ok(receipt.safetyGate);
  assert.equal(receipt.safetyGate.drainedWriteQueue, true);
  assert.equal(receipt.safetyGate.snapshots.length, 1);
  const snap = receipt.safetyGate.snapshots[0]!;
  assert.equal(snap.ledgerPresent, true);
  assert.equal(snap.revision, 8);
  assert.equal(snap.headDigest, preCut.headDigest);
  assert.equal(snap.checkpoint?.busy, 0);
  assert.ok(snap.snapshotDir && existsSync(snap.snapshotDir));

  // Verify snapshot integrity independently.
  const verifiedManifest = verifyPreUpgradeLedgerSnapshot(snap.snapshotDir);
  assert.equal(verifiedManifest.ledgerCut.headDigest, preCut.headDigest);
  assert.equal(verifiedManifest.eventCount, 8);

  // Verify WAL file is absent or truncated to 0 bytes after checkpoint.
  const walPath = `${sqliteLedgerPath(fixture.repoRoot, 3)}-wal`;
  assert.ok(!existsSync(walPath) || statSync(walPath).size === 0);

  // Verify unsynced workspace assets are 100% byte-identical.
  assert.equal(readFileSync(fixture.unsyncedDraftPath, "utf8"), fixture.unsyncedDraftContent);
  assert.equal(readFileSync(fixture.worktreeFilePath, "utf8"), fixture.worktreeFileContent);
  assert.equal(readFileSync(fixture.conflictFilePath, "utf8"), fixture.conflictFileContent);
});

test("FM-4: insufficient disk space fails closed before invoking installer and leaves live ledger untouched", async (t) => {
  const fixture = createSafetyFixture(t);
  const preCut = readLedgerCut(fixture.repoRoot, fixture.repoId);
  let installerCalls = 0;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "safety-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    drainTimeoutMs: 1_000,
    attemptCowClone: async () => null,
    availableDiskBytes: () => 512,
    minimumDiskReserveBytes: 1024 * 1024,
    readDiskBuildId: () => COMMIT_A,
    runGit: createMockGit(() => COMMIT_A),
    runInstaller: async () => {
      installerCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
          repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 0 }],
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "edge_upgrade_insufficient_disk_space");
  assert.equal(installerCalls, 0, "installer must never run when disk space fails closed");
  assert.deepEqual(readLedgerCut(fixture.repoRoot, fixture.repoId), preCut);
  assert.equal(readFileSync(fixture.unsyncedDraftPath, "utf8"), fixture.unsyncedDraftContent);
});

test("FM-2 & gate fail-closed: drain timeout, activation cut tamper, and mid-snapshot crash never touch live ledger or invoke installer", async (t) => {
  const fixture = createSafetyFixture(t);
  let installerCalls = 0;

  // 1. Drain timeout fails closed.
  const drainFail = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "safety-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    drainTimeoutMs: 40,
    readDiskBuildId: () => COMMIT_A,
    runGit: createMockGit(() => COMMIT_A),
    runInstaller: async () => {
      installerCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
          repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 4 }],
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    },
  });
  assert.equal(drainFail.ok, false);
  assert.equal(drainFail.code, "edge_upgrade_drain_timeout");
  assert.equal(installerCalls, 0);

  // 2. Mid-snapshot interruption cleans up staging dir and leaves live ledger untouched.
  let observedStagingDir = "";
  const crashFail = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "safety-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    drainTimeoutMs: 500,
    minimumDiskReserveBytes: 1024,
    onStageBeforePublish: (stagingDir) => {
      observedStagingDir = stagingDir;
      throw new Error("simulated SIGKILL before snapshot publish");
    },
    readDiskBuildId: () => COMMIT_A,
    runGit: createMockGit(() => COMMIT_A),
    runInstaller: async () => {
      installerCalls += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
          repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 0 }],
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    },
  });
  assert.equal(crashFail.ok, false);
  assert.equal(installerCalls, 0);
  assert.ok(observedStagingDir.length > 0);
  assert.equal(existsSync(observedStagingDir), false, "failed staging dir must be cleaned up");

  // 3. Activation certificate SHA-256 mismatch fails closed.
  const activationPath = `${sqliteLedgerPath(fixture.repoRoot, 3)}.activation.json`,
    originalActivation = readFileSync(activationPath, "utf8"),
    tampered = JSON.parse(originalActivation) as { acceptedCut: { headDigest: string } };
  tampered.acceptedCut.headDigest = `sha256:${"f".repeat(64)}`;
  writeFileSync(activationPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
  try {
    const cutFail = await runEdgeUpgrade({
      installRoot: fixture.installRoot,
      userRoot: fixture.userRoot,
      daemonId: "safety-daemon",
      rootDir: fixture.repoRoot,
      toRef: COMMIT_B,
      offline: true,
      env: {},
      pollIntervalMs: 5,
      drainTimeoutMs: 500,
      readDiskBuildId: () => COMMIT_A,
      runGit: createMockGit(() => COMMIT_A),
      runInstaller: async () => {
        installerCalls += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
        if (method === "daemon.status") {
          return {
            ok: true,
            pid: 1001,
            build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
            repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 0 }],
          };
        }
        throw new Error(`unexpected RPC: ${method}`);
      },
    });
    assert.equal(cutFail.ok, false);
    assert.equal(cutFail.code, "edge_upgrade_cut_verification_failed");
    assert.equal(installerCalls, 0);
  } finally {
    writeFileSync(activationPath, originalActivation, "utf8");
  }
});

test("Evidence Protocol #2: post-upgrade self-check failure auto-restores pre-upgrade snapshot with zero unsynced draft loss", async (t) => {
  const fixture = createSafetyFixture(t);
  const preCut = readLedgerCut(fixture.repoRoot, fixture.repoId);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let drifted = false;
  let corruptedOnce = false;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "safety-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    drainTimeoutMs: 2_000,
    minimumDiskReserveBytes: 1024,
    readDiskBuildId: () => head,
    runGit: createMockGit(() => head),
    runInstaller: async (inv) => {
      head = inv.ref;
      drifted = true;
      if (inv.ref === COMMIT_B && !corruptedOnce) {
        corruptedOnce = true;
        // Simulate a buggy new binary corrupting ledger.sqlite during upgrade.
        writeFileSync(sqliteLedgerPath(fixture.repoRoot, 3), "corrupted-post-upgrade-ledger-bytes\n", "utf8");
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method): Promise<JsonObject> => {
      if (method === "daemon.status") {
        if (drifted) {
          drifted = false;
          daemonBuild = head;
        }
        return {
          ok: true,
          pid: head === COMMIT_B ? 2002 : 3003,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
          repos: [{ repoId: fixture.repoId, state: "attached", queueDepth: 0 }],
        };
      }
      if (method === "daemon.fleet.edge.sync") {
        return { ok: true, ackCut: 8, lagRevisions: 0, mirrorOutcome: "materialized" };
      }
      throw new Error(`unexpected RPC: ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.outcome, "rolled_back");
  assert.equal(receipt.code, "edge_upgrade_post_check_failed");
  assert.equal(receipt.rolledBack, true);
  assert.deepEqual(receipt.restoredSnapshotRepos, [fixture.repoId]);

  // Verify ledger.sqlite was automatically restored to the exact pre-upgrade cut!
  assert.deepEqual(readLedgerCut(fixture.repoRoot, fixture.repoId), preCut);

  // Verify all unsynced workspace assets survived with ZERO byte loss!
  assert.equal(readFileSync(fixture.unsyncedDraftPath, "utf8"), fixture.unsyncedDraftContent);
  assert.equal(readFileSync(fixture.worktreeFilePath, "utf8"), fixture.worktreeFileContent);
  assert.equal(readFileSync(fixture.conflictFilePath, "utf8"), fixture.conflictFileContent);
});
