// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout, sha256Text } from "@harness-anything/kernel";
import { applyCanonicalTree, registerDaemonRepo } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { sourceDependencyDigest } from "../../../scripts/install-source-dependency-digest.mjs";
import {
  checkEdgeUpgradeStatus,
  commitsMatch,
  parseCenterBuildCommitFromText,
  readEdgeUpgradeState,
  resolveEdgeInstallRoot,
  runEdgeUpgrade,
  writeEdgeUpgradeState,
  type EdgeUpgradeInstallerInvocation,
  type EdgeUpgradeProgress,
} from "../src/daemon-host/client/edge-upgrade.ts";
import { DEFAULT_SYNC_TIMEOUT_MS } from "../src/daemon-host/client/edge-upgrade-support.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import {
  applyEdgeAutoUpgradeOperation,
  edgeAutoUpgradeLockPath,
  readEdgeAutoUpgradePolicy,
} from "../src/daemon-host/edge-auto-upgrade-config.ts";
import { decideEdgeAutoUpgrade } from "../src/daemon-host/edge-auto-upgrade.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { writeDaemonStoppedMarker } from "../src/daemon-host/client/daemon-autostart.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const COMMIT_C = "c".repeat(40);

test("source dependency digest ignores package scripts and tracks dependency declarations", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-source-dependency-digest-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "packages", "cli"), { recursive: true });
  writeFileSync(path.join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "root", scripts: { build: "old" }, dependencies: { effect: "1.0.0" } }),
  );
  const workspaceManifestPath = path.join(root, "packages", "cli", "package.json");
  writeFileSync(workspaceManifestPath, JSON.stringify({ name: "cli", scripts: { test: "old" } }));
  const initial = sourceDependencyDigest(root);

  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "root", scripts: { build: "new" }, dependencies: { effect: "1.0.0" } }),
  );
  writeFileSync(workspaceManifestPath, JSON.stringify({ name: "cli", scripts: { test: "new" } }));
  assert.equal(sourceDependencyDigest(root), initial);

  writeFileSync(workspaceManifestPath, JSON.stringify({ name: "cli", dependencies: { "@types/node": "24.0.0" } }));
  assert.notEqual(sourceDependencyDigest(root), initial);

  const dependencyChanged = sourceDependencyDigest(root);
  writeFileSync(path.join(root, "package-lock.json"), '{"lockfileVersion":3,"name":"updated"}\n');
  assert.notEqual(sourceDependencyDigest(root), dependencyChanged);
});

function createCheckoutFixture(t: test.TestContext): {
  readonly root: string;
  readonly installRoot: string;
  readonly userRoot: string;
  readonly repoRoot: string;
  readonly repoId: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-upgrade-contract-"));
  t.after(() => removeTempRepository(root));
  const installRoot = path.join(root, "install");
  const userRoot = path.join(root, "user");
  const repoRoot = path.join(root, "edge-repo");
  const repoId = "demo-edge";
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
  registerDaemonRepo({ canonicalRoot: repoRoot, repoId, userRoot, mode: "remote-edge" });
  const caPath = path.join(userRoot, "fleet", "edge", repoId, "fleet-center-ca.pem");
  mkdirSync(path.dirname(caPath), { recursive: true });
  writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
  writeFleetEdgeConfig(userRoot, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 7545,
    caPath,
    nodeId: "edge-node-1",
    credential: "machine-cred-1",
    viewRoot: path.join(userRoot, "views"),
    quotaBytes: 1024 * 1024,
  });
  return { root, installRoot, userRoot, repoRoot, repoId };
}

test("parseCenterBuildCommitFromText extracts commit from structured and error messages", () => {
  assert.equal(
    parseCenterBuildCommitFromText(
      `Fleet protocol 1 is incompatible; node n1 build=${COMMIT_A}, center build=${COMMIT_B}.`,
    ),
    COMMIT_B,
  );
  assert.equal(
    parseCenterBuildCommitFromText("Edge must upgrade to center build deadbee before applying task event shape 2."),
    "deadbee",
  );
  assert.equal(
    parseCenterBuildCommitFromText("Fleet build differs (center=123456789abc, edge=abcdef123456); upgrade."),
    "123456789abc",
  );
  assert.equal(parseCenterBuildCommitFromText("no commit here"), null);
  assert.equal(commitsMatch(COMMIT_A, COMMIT_A.slice(0, 12)), true);
  assert.equal(commitsMatch(COMMIT_A, COMMIT_B), false);
});

test("resolveEdgeInstallRoot honors explicit installRoot and HARNESS_INSTALL_ROOT and rejects invalid dirs", (t) => {
  const fixture = createCheckoutFixture(t);
  assert.equal(resolveEdgeInstallRoot({ installRoot: fixture.installRoot }), fixture.installRoot);
  assert.equal(resolveEdgeInstallRoot({ env: { HARNESS_INSTALL_ROOT: fixture.installRoot } }), fixture.installRoot);
  assert.equal(resolveEdgeInstallRoot({ installRoot: fixture.repoRoot }), null);
});

test("runEdgeUpgrade discovers center commit, delegates to install-source, waits for handoff, and confirms sync", async (t) => {
  const fixture = createCheckoutFixture(t);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let daemonPid = 1001;
  let drifted = false;
  const installerCalls: EdgeUpgradeInstallerInvocation[] = [];
  const syncedPayloads: JsonObject[] = [];
  const stages: string[] = [];

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    onProgress: (p: EdgeUpgradeProgress) => stages.push(p.stage),
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        if (ref === COMMIT_A || ref === COMMIT_B || ref === "main")
          return { stdout: `${ref === "main" ? COMMIT_A : ref}\n`, stderr: "" };
        throw new Error("not found");
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      installerCalls.push(invocation);
      head = invocation.ref;
      drifted = true;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method, params) => {
      if (method === "daemon.status") {
        if (drifted) {
          // Simulate build_superseded handoff completing on the next status poll.
          drifted = false;
          daemonBuild = head;
          daemonPid = 2002;
          return {
            ok: true,
            pid: 1001,
            build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: head, drifted: true },
          };
        }
        return {
          ok: true,
          pid: daemonPid,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") {
        return {
          ok: true,
          center: { commitSha: COMMIT_B },
          versionWarning: {
            centerBuildCommit: COMMIT_B,
            localBuildCommit: COMMIT_A,
            upgradeCommand: "ha edge upgrade",
          },
        };
      }
      if (method === "daemon.fleet.edge.sync") {
        syncedPayloads.push(params);
        return { ok: true, ackCut: 42, lagRevisions: 0, mirrorOutcome: "materialized" };
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.outcome, "upgraded");
  assert.equal(receipt.fromCommit, COMMIT_A);
  assert.equal(receipt.toCommit, COMMIT_B);
  assert.equal(receipt.daemonPid, 2002);
  assert.equal(receipt.daemonBuildId, COMMIT_B);
  assert.equal(receipt.daemonRestarted, true);
  assert.equal(receipt.guiRestartRequired, true);
  assert.deepEqual(receipt.syncedRepos, [
    { repoId: fixture.repoId, revision: 42, lagRevisions: 0, mirrorOutcome: "materialized" },
  ]);
  assert.equal(installerCalls.length, 1);
  assert.equal(installerCalls[0]!.ref, COMMIT_B);
  assert.equal(installerCalls[0]!.offline, false);
  assert.equal(syncedPayloads.length, 1);
  assert.deepEqual(stages, ["preflight", "installing", "handing_off", "syncing", "completed"]);
  const saved = readEdgeUpgradeState(fixture.userRoot);
  assert.equal(saved?.previousCommit, COMMIT_A);
  assert.equal(saved?.targetCommit, COMMIT_B);
  assert.equal(saved?.outcome, "upgraded");
});

test("runEdgeUpgrade rejects an operator-stopped daemon before checkout work or installation", async (t) => {
  const fixture = createCheckoutFixture(t);
  writeDaemonStoppedMarker(fixture.userRoot, "test-daemon");
  let gitCalls = 0;
  let installerCalled = false;
  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    env: {},
    runGit: async () => {
      gitCalls += 1;
      return { stdout: "", stderr: "" };
    },
    runInstaller: async () => {
      installerCalled = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "daemon_stopped_by_operator");
  assert.match(receipt.error?.hint ?? "", /ha daemon start --service/u);
  assert.equal(gitCalls, 0);
  assert.equal(installerCalled, false);
  assert.equal(readEdgeUpgradeState(fixture.userRoot), null);
});

test("runEdgeUpgrade reports active runtimes during preflight before invoking the installer", async (t) => {
  const fixture = createCheckoutFixture(t);
  let installerCalled = false;
  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    env: {},
    readDiskBuildId: () => COMMIT_A,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${COMMIT_B}\n`, stderr: "" };
      return { stdout: "", stderr: "" };
    },
    runInstaller: async () => {
      installerCalled = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          activeRuntimeCount: 1,
          activeDispatchStreamCount: 1,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") return { ok: true, center: { commitSha: COMMIT_B } };
      throw new Error(`unexpected RPC ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "edge_upgrade_active_work");
  assert.match(receipt.error?.hint ?? "", /runtimes=1, streams=1/u);
  assert.equal(installerCalled, false);
  assert.equal(readEdgeUpgradeState(fixture.userRoot), null);
});

test("runEdgeUpgrade scopes center discovery to --repo, including unknown repositories", async (t) => {
  const fixture = createCheckoutFixture(t);
  let installerCalled = false;
  const upgrade = (repoId: string) =>
    runEdgeUpgrade({
      installRoot: fixture.installRoot,
      userRoot: fixture.userRoot,
      daemonId: "test-daemon",
      repoId,
      env: {},
      readDiskBuildId: () => COMMIT_A,
      runGit: async (_root, args) => {
        if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
        if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
        if (args[0] === "status") return { stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--verify") return { stdout: `${COMMIT_A}\n`, stderr: "" };
        return { stdout: "", stderr: "" };
      },
      runInstaller: async () => {
        installerCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      requestDaemonRpc: async (_socket, method) => {
        if (method === "daemon.status")
          return {
            ok: true,
            pid: 1001,
            fleetVersionWarnings: [`[repoId=lab-next role=remote-edge] center build=${COMMIT_B}`],
            build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
          };
        if (method === "repo.fleet.overview.read") return { ok: true, center: null, nodes: [] };
        throw new Error(`unexpected RPC ${method}`);
      },
    });
  const receipt = await upgrade(fixture.repoId);
  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, "edge_center_version_unavailable");
  const unknown = await upgrade("unknown-repo");
  assert.equal(unknown.code, "edge_repo_not_found", JSON.stringify(unknown));
  assert.equal(installerCalled, false);
});

test("runEdgeUpgrade refreshes origin/main and resolves a short SHA before invoking install-source", async (t) => {
  const fixture = createCheckoutFixture(t);
  const shortCommit = COMMIT_B.slice(0, 12);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let drifted = false;
  let fetchedMain = false;
  const gitCalls: string[][] = [];
  const installerCalls: EdgeUpgradeInstallerInvocation[] = [];

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: shortCommit,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      gitCalls.push([...args]);
      if (args[0] === "fetch" && args[1] === "origin" && args[2] === "main") {
        fetchedMain = true;
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        if (ref === shortCommit) {
          if (!fetchedMain) throw new Error("short SHA not present before origin/main fetch");
          return { stdout: `${COMMIT_B}\n`, stderr: "" };
        }
        if (ref === COMMIT_A || ref === COMMIT_B) return { stdout: `${ref}\n`, stderr: "" };
        throw new Error("not found");
      }
      if (args[0] === "checkout") {
        head = args.at(-1)!;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      installerCalls.push(invocation);
      head = invocation.ref;
      drifted = true;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        if (drifted) {
          drifted = false;
          daemonBuild = head;
          return { ok: true, pid: 2002, build: { commit: daemonBuild, loadedBuildId: daemonBuild, drifted: false } };
        }
        return { ok: true, pid: 1001, build: { commit: daemonBuild, loadedBuildId: daemonBuild, drifted: false } };
      }
      if (method === "daemon.fleet.edge.sync") return { ok: true, ackCut: 42, lagRevisions: 0, mirrorOutcome: "clean" };
      throw new Error(`unexpected RPC ${method}`);
    },
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.ok(gitCalls.some((args) => args[0] === "fetch" && args[1] === "origin" && args[2] === "main"));
  assert.equal(installerCalls[0]?.ref, COMMIT_B);
});

test("runEdgeUpgrade returns already_current idempotently without re-running installer", async (t) => {
  const fixture = createCheckoutFixture(t);
  let installerCalled = 0;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    readDiskBuildId: () => COMMIT_A,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref}\n`, stderr: "" };
      }
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      return { stdout: "", stderr: "" };
    },
    runInstaller: async () => {
      installerCalled += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") return { ok: true, center: { commitSha: COMMIT_A } };
      if (method === "daemon.fleet.edge.sync") return { ok: true, ackCut: 10, lagRevisions: 0, mirrorOutcome: "clean" };
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.outcome, "already_current");
  assert.equal(installerCalled, 0);
  assert.equal(receipt.guiRestartRequired, false);

  const failedSync = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    readDiskBuildId: () => COMMIT_A,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref}\n`, stderr: "" };
      }
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      return { stdout: "", stderr: "" };
    },
    runInstaller: async () => {
      installerCalled += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") return { ok: true, center: { commitSha: COMMIT_A } };
      if (method === "daemon.fleet.edge.sync") {
        return { ok: false, code: "fleet_unreachable", error: { code: "fleet_unreachable", hint: "center offline" } };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.equal(failedSync.ok, false);
  assert.equal(failedSync.outcome, "failed");
  assert.equal(failedSync.code, "edge_upgrade_sync_failed");
  assert.equal(installerCalled, 0);
});

test("runEdgeUpgrade refuses dirty checkouts and task-bound runtime sessions before modifying anything", async (t) => {
  const fixture = createCheckoutFixture(t);
  const runtimeBlocked = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    env: { HARNESS_ACTOR: "agent:runtime-session:rt_1" },
  });
  assert.equal(runtimeBlocked.ok, false);
  assert.equal(runtimeBlocked.code, "daemon_start_runtime_forbidden");

  const dirty = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    env: {},
    toRef: COMMIT_B,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
      if (args[0] === "status") return { stdout: " M packages/cli/src/index.ts\n", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.code, "edge_checkout_dirty");
});

test("runEdgeUpgrade automatically rolls back when first sync fails on the new build", async (t) => {
  const fixture = createCheckoutFixture(t);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let syncCalls = 0;
  const installerCalls: EdgeUpgradeInstallerInvocation[] = [];
  const gitCheckouts: string[] = [];

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref === "main" ? COMMIT_A : ref}\n`, stderr: "" };
      }
      if (args[0] === "checkout") {
        const target = args.at(-1)!;
        gitCheckouts.push(target);
        head = target === "main" ? COMMIT_A : target;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      installerCalls.push(invocation);
      head = invocation.ref;
      daemonBuild = invocation.ref;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 3003,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
        };
      }
      if (method === "daemon.fleet.edge.sync") {
        syncCalls += 1;
        if (syncCalls === 1) {
          return {
            ok: false,
            code: "edge_upgrade_required",
            error: { code: "edge_upgrade_required", hint: "incompatible shape on target commit" },
          };
        }
        return { ok: true, ackCut: 15, lagRevisions: 0, mirrorOutcome: "clean" };
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.outcome, "rolled_back");
  assert.equal(receipt.rolledBack, true);
  assert.equal(receipt.rollbackSyncOk, true);
  assert.equal(receipt.code, "edge_upgrade_required");
  assert.equal(receipt.toCommit, COMMIT_A);
  assert.equal(head, COMMIT_A);
  assert.equal(installerCalls.length, 2);
  assert.equal(installerCalls[0]!.ref, COMMIT_B);
  assert.equal(installerCalls[0]!.offline, false);
  assert.equal(installerCalls[1]!.ref, COMMIT_A);
  assert.equal(installerCalls[1]!.offline, true);
  assert.ok(gitCheckouts.includes(COMMIT_A));
});

test("runEdgeUpgrade automatically rolls back when installer fails or handoff times out", async (t) => {
  const fixture = createCheckoutFixture(t);
  let head = COMMIT_A;
  let attempt = 0;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_C,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref}\n`, stderr: "" };
      }
      if (args[0] === "checkout") {
        head = args.at(-1)!;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      attempt += 1;
      if (attempt === 1) {
        head = COMMIT_C;
        return { exitCode: 1, stdout: "", stderr: "tsc failed on target commit" };
      }
      head = invocation.ref;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: head, drifted: false },
        };
      }
      if (method === "daemon.fleet.edge.sync") return { ok: true, ackCut: 5, lagRevisions: 0, mirrorOutcome: "clean" };
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.outcome, "rolled_back");
  assert.equal(receipt.code, "edge_upgrade_install_failed");
  assert.equal(receipt.rolledBack, true);
  assert.equal(head, COMMIT_A);
});

test("explicit --rollback restores previousCommit recorded in edge-upgrade-state.json", async (t) => {
  const fixture = createCheckoutFixture(t);
  writeEdgeUpgradeState(fixture.userRoot, {
    schema: "edge-upgrade-state/v1",
    installRoot: fixture.installRoot,
    previousCommit: COMMIT_A,
    previousBranch: "main",
    targetCommit: COMMIT_B,
    repoId: fixture.repoId,
    updatedAt: new Date().toISOString(),
    outcome: "upgraded",
  });
  let head = COMMIT_B;
  let daemonBuild = COMMIT_B;
  const installerCalls: EdgeUpgradeInstallerInvocation[] = [];

  const receipt = await runEdgeUpgrade({
    rollback: true,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref}\n`, stderr: "" };
      }
      if (args[0] === "checkout") {
        head = args.at(-1)!;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      installerCalls.push(invocation);
      head = invocation.ref;
      daemonBuild = invocation.ref;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 4004,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
        };
      }
      if (method === "daemon.fleet.edge.sync") return { ok: true, ackCut: 11, lagRevisions: 0, mirrorOutcome: "clean" };
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.outcome, "rolled_back");
  assert.equal(receipt.fromCommit, COMMIT_B);
  assert.equal(receipt.toCommit, COMMIT_A);
  assert.equal(installerCalls.length, 1);
  assert.equal(installerCalls[0]!.offline, true);
  assert.equal(installerCalls[0]!.ref, COMMIT_A);
});

test("checkEdgeUpgradeStatus detects center commit from protocol_version_unsupported failure text", async (t) => {
  const fixture = createCheckoutFixture(t);
  const status = await checkEdgeUpgradeStatus({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    runGit: async () => ({ stdout: `${COMMIT_A}\n`, stderr: "" }),
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: COMMIT_A, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") {
        return {
          ok: false,
          code: "protocol_version_unsupported",
          rejectionExplanation: `Fleet protocol 1 is incompatible; node edge-1 build=${COMMIT_A}, center build=${COMMIT_B}. Run ha edge upgrade.`,
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(status.ok, true);
  assert.equal(status.channel, "source");
  assert.equal(status.localCommit, COMMIT_A);
  assert.equal(status.centerCommit, COMMIT_B);
  assert.equal(status.updateAvailable, true);
});

test("runEdgeUpgrade --auto rejects non-origin/main ancestor commit and records circuit-broken blockedCommits", async (t) => {
  const fixture = createCheckoutFixture(t);
  applyEdgeAutoUpgradeOperation(fixture.userRoot, "enable", { stabilizeDelayMs: 0 });
  const gitCalls: string[][] = [];
  let installerCalled = false;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    auto: true,
    env: {},
    runGit: async (_root, args) => {
      gitCalls.push([...args]);
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${COMMIT_A}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "fetch") return { stdout: "", stderr: "" };
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        throw new Error(`commit ${COMMIT_B} is not an ancestor of origin/main`);
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async () => {
      installerCalled = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "edge_upgrade_untrusted_commit");
  assert.equal(installerCalled, false);
  assert.ok(gitCalls.some((args) => args[0] === "fetch" && args[1] === "origin" && args[2] === "main"));
  assert.ok(
    gitCalls.some(
      (args) =>
        args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] === COMMIT_B && args[3] === "origin/main",
    ),
  );

  const policy = readEdgeAutoUpgradePolicy(fixture.userRoot);
  assert.equal(policy.diagnostic, "valid");
  assert.equal(policy.policy.blockedCommits.length, 1);
  assert.equal(policy.policy.blockedCommits[0]?.commit, COMMIT_B);
  assert.equal(policy.policy.blockedCommits[0]?.circuitBroken, true);
  assert.equal(policy.policy.blockedCommits[0]?.lastFailureCode, "edge_upgrade_untrusted_commit");
  assert.equal(existsSync(edgeAutoUpgradeLockPath(fixture.userRoot)), false);
});

test("cross-process edge-auto-upgrade.lock blocks concurrent runEdgeUpgrade", async (t) => {
  const fixture = createCheckoutFixture(t);
  writeFileSync(edgeAutoUpgradeLockPath(fixture.userRoot), `${process.pid}\n`);

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    auto: true,
    env: {},
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "edge_upgrade_in_progress");
});

test("runEdgeUpgrade --auto records circuit break after rollback so second trigger does not relaunch", async (t) => {
  const fixture = createCheckoutFixture(t);
  applyEdgeAutoUpgradeOperation(fixture.userRoot, "enable", { stabilizeDelayMs: 0 });
  let head = COMMIT_A;
  let attempt = 0;

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    auto: true,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref}\n`, stderr: "" };
      }
      if (args[0] === "checkout") {
        head = args.at(-1)!;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      attempt += 1;
      head = invocation.ref;
      return attempt === 1
        ? { exitCode: 1, stdout: "", stderr: "build failed" }
        : { exitCode: 0, stdout: "", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        return {
          ok: true,
          pid: 1001,
          build: { commit: COMMIT_A, loadedBuildId: COMMIT_A, diskBuildId: head, drifted: false },
        };
      }
      if (method === "daemon.fleet.edge.sync") return { ok: true, ackCut: 5, lagRevisions: 0, mirrorOutcome: "clean" };
      throw new Error(`unexpected ${method}`);
    },
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.outcome, "rolled_back");
  const loaded = readEdgeAutoUpgradePolicy(fixture.userRoot);
  assert.equal(loaded.policy.blockedCommits.length, 1);
  assert.equal(loaded.policy.blockedCommits[0]?.commit, COMMIT_B);
  assert.equal(loaded.policy.blockedCommits[0]?.circuitBroken, true);

  const nextDecision = decideEdgeAutoUpgrade({
    policy: loaded.policy,
    policyDiagnostic: loaded.diagnostic,
    localBuildCommit: COMMIT_A,
    centerBuilds: [{ repoId: fixture.repoId, centerBuildCommit: COMMIT_B }],
    firstDriftObservedAtMs: null,
    observedTargetCommit: null,
    nowMs: Date.now(),
    activity: { activeRuntimeCount: 0, activeDispatchStreamCount: 0 },
    lockHeld: false,
    targetAncestry: () => false,
  });
  assert.equal(nextDecision.decision, "circuit_broken");
});

test("runEdgeUpgrade first-sync does not roll back when Windows symlink materialization hits EPERM", async (t) => {
  const fixture = createCheckoutFixture(t);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let daemonPid = 1001;
  let drifted = false;
  const linkLogical = "context/development/external-source-packs/personal-agent-context/raw-local/alter-ego-app";
  const linkTarget = "/Users/example/Projects/alter-ego-app";
  const layout = resolveHarnessLayout(fixture.repoRoot);
  const markerPath = path.join(layout.localRoot, "fleet-materialized.json");

  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSymlinkSync = fs.symlinkSync;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  fs.symlinkSync = function failingSymlinkSync() {
    throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
  } as typeof fs.symlinkSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.symlinkSync = originalSymlinkSync;
    syncBuiltinESMExports();
    if (originalPlatformDescriptor) Object.defineProperty(process, "platform", originalPlatformDescriptor);
  });

  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        if (ref === COMMIT_A || ref === COMMIT_B || ref === "main")
          return { stdout: `${ref === "main" ? COMMIT_A : ref}\n`, stderr: "" };
        throw new Error("not found");
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      head = invocation.ref;
      drifted = true;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method) => {
      if (method === "daemon.status") {
        if (drifted) {
          drifted = false;
          daemonBuild = head;
          daemonPid = 2002;
        }
        return {
          ok: true,
          pid: daemonPid,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
        };
      }
      if (method === "repo.fleet.overview.read") {
        return { ok: true, center: { commitSha: COMMIT_B } };
      }
      if (method === "daemon.fleet.edge.sync") {
        try {
          const materialized = applyCanonicalTree({
            layout,
            markerPath,
            generation: 1,
            revision: 42,
            entries: new Map([
              [linkLogical, { sha256: sha256Text(linkTarget), mediaType: "application/vnd.harness.symbolic-link" }],
            ]),
            readContent: (logical) => (logical === linkLogical ? Buffer.from(linkTarget, "utf8") : null),
          });
          return {
            ok: materialized.dirtyPaths.length === 0,
            ackCut: 42,
            lagRevisions: 0,
            mirrorOutcome: "applied",
          };
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
              ? error.code
              : "EPERM";
          return {
            ok: false,
            code,
            error: { code, hint: `First sync failed for ${fixture.repoId} (${code})` },
          };
        }
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.outcome, "upgraded");
  assert.equal(receipt.rolledBack, false);
  assert.equal(readFileSync(path.join(layout.authoredRoot, ...linkLogical.split("/")), "utf8"), linkTarget);
});

test("daemon.fleet.edge.sync is a daemon control that never blocks on local sessionPrincipal while rejecting execution credentials", async () => {
  let sessionPrincipalCalls = 0;
  let edgeSyncCalls = 0;
  const server = createJsonRpcProtocolServer({
    protocolVersion: currentDaemonProtocolVersion,
    authContext: { transportKind: "unix-socket" },
    sessionPrincipal: async () => {
      sessionPrincipalCalls += 1;
      throw new Error("local managed Keycloak startup must not gate daemon.fleet.edge.sync");
    },
    host: {
      fleet: {
        edgeSync: async () => {
          edgeSyncCalls += 1;
          return { ok: true, outcome: "applied", ackCut: 320758, lagRevisions: 0, mirrorOutcome: "applied" };
        },
      },
    } as never,
  });

  const hello = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion },
  });
  assert.ok(hello && !Array.isArray(hello) && "result" in hello, JSON.stringify(hello));
  assert.equal((hello.result as Record<string, unknown>).ok, true, JSON.stringify(hello.result));

  const syncPayload = {
    host: "127.0.0.1",
    port: 4443,
    caPath: "/tmp/ca.pem",
    nodeId: "abfb4d23-8398-4132-a0c5-561d85e269a2",
    credential: "test-node-secret",
    repoId: "canonical",
    viewRoot: "/tmp/views",
    quotaBytes: 64 * 1024 * 1024,
    workspaceRoot: "/tmp/canonical",
    timeoutMs: 180_000,
  };

  const sync = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "daemon.fleet.edge.sync",
    params: { payload: syncPayload },
  });
  assert.ok(sync && !Array.isArray(sync) && "result" in sync, JSON.stringify(sync));
  assert.equal((sync.result as Record<string, unknown>).ok, true, JSON.stringify(sync.result));
  assert.equal(sessionPrincipalCalls, 0, "normal daemon.fleet.edge.sync must not wait on local sessionPrincipal");
  assert.equal(edgeSyncCalls, 1);

  const scopedHello = await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "protocol.hello",
    params: {
      protocolVersion: currentDaemonProtocolVersion,
      executionCredential: "dispatch_0123456789abcdef01234567:secret",
    },
  });
  assert.ok(scopedHello && !Array.isArray(scopedHello) && "result" in scopedHello, JSON.stringify(scopedHello));
  assert.equal((scopedHello.result as Record<string, unknown>).ok, true, JSON.stringify(scopedHello.result));

  const scoped = await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "daemon.fleet.edge.sync",
    params: { payload: syncPayload },
  });
  assert.ok(scoped && !Array.isArray(scoped) && "result" in scoped, JSON.stringify(scoped));
  assert.equal((scoped.result as Record<string, unknown>).code, "execution_credential_rejected");
  assert.equal(edgeSyncCalls, 1, "execution credentials must remain rejected on daemon.fleet.edge.sync");
});

test("runEdgeUpgrade uses measured large-ledger default sync timeout (180s sync / 190s RPC) rather than premature 70s rollback", async (t) => {
  const fixture = createCheckoutFixture(t);
  let head = COMMIT_A;
  let daemonBuild = COMMIT_A;
  let drifted = false;
  const observedTimeouts: Array<{ readonly payloadTimeoutMs: unknown; readonly rpcTimeoutMs: number | undefined }> = [];

  assert.equal(DEFAULT_SYNC_TIMEOUT_MS, 180_000);
  const receipt = await runEdgeUpgrade({
    installRoot: fixture.installRoot,
    userRoot: fixture.userRoot,
    daemonId: "test-daemon",
    rootDir: fixture.repoRoot,
    toRef: COMMIT_B,
    offline: true,
    env: {},
    pollIntervalMs: 5,
    handoffTimeoutMs: 2_000,
    readDiskBuildId: () => head,
    runGit: async (_root, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: `${head}\n`, stderr: "" };
      if (args[0] === "symbolic-ref") return { stdout: "main\n", stderr: "" };
      if (args[0] === "status") return { stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args.at(-1)!.replace(/\^\{commit\}$/u, "");
        return { stdout: `${ref === "main" ? COMMIT_A : ref}\n`, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    runInstaller: async (invocation) => {
      head = invocation.ref;
      drifted = true;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    requestDaemonRpc: async (_socket, method, params, _connectMs, responseTimeoutMs) => {
      if (method === "daemon.status") {
        if (drifted) {
          drifted = false;
          daemonBuild = head;
        }
        return {
          ok: true,
          pid: 2002,
          build: { commit: daemonBuild, loadedBuildId: daemonBuild, diskBuildId: head, drifted: false },
        };
      }
      if (method === "daemon.fleet.edge.sync") {
        const payload = params.payload as Record<string, unknown>;
        observedTimeouts.push({ payloadTimeoutMs: payload.timeoutMs, rpcTimeoutMs: responseTimeoutMs });
        return { ok: true, ackCut: 320758, lagRevisions: 0, mirrorOutcome: "applied" };
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.deepEqual(observedTimeouts, [{ payloadTimeoutMs: 180_000, rpcTimeoutMs: 190_000 }]);
});
