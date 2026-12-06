// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  applyEdgeAutoUpgradeOperation,
  DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
  edgeAutoUpgradeConfigPath,
  parseEdgeAutoUpgradePolicy,
  readEdgeAutoUpgradePolicy,
  recordBlockedCommitFailure,
  writeEdgeAutoUpgradePolicy,
} from "../src/daemon-host/edge-auto-upgrade-config.ts";
import {
  decideEdgeAutoUpgrade,
  defaultCommitIsAncestor,
  openDaemonEdgeAutoUpgradeService,
  openEdgeAutoUpgradeLoop,
  type EdgeAutoUpgradeLaunchRequest,
} from "../src/daemon-host/edge-auto-upgrade.ts";
import {
  FLEET_CHUNK_BYTES,
  FLEET_FRAME_BYTES,
  FleetUtf8LineDecoder,
  parseFleetFrame,
  serializeFleetFrame,
} from "../src/daemon-host/fleet/command-protocol.ts";
import { runFleetReplicaStream, type FleetVersionWarning } from "../src/daemon-host/fleet/peer.ts";
import { openNodeAutoClaimLoop } from "../src/daemon-host/node-auto-claim.ts";
import { DEFAULT_NODE_AUTO_CLAIM_POLICY, writeNodeAutoClaimPolicy } from "../src/daemon-host/node-auto-claim-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host-open.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const COMMIT_C = "c".repeat(40);

test("edge auto-upgrade policy parser is fail-closed on missing, corrupt, and unknown fields", (t) => {
  const userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-cfg-"));
  t.after(() => removeTempRepository(userRoot));

  const missing = readEdgeAutoUpgradePolicy(userRoot);
  assert.equal(missing.diagnostic, "missing");
  assert.equal(missing.policy.enabled, false);

  writeFileSync(edgeAutoUpgradeConfigPath(userRoot), "{broken json");
  const corrupt = readEdgeAutoUpgradePolicy(userRoot);
  assert.equal(corrupt.diagnostic, "invalid_json");
  assert.equal(corrupt.policy.enabled, false);

  writeFileSync(
    edgeAutoUpgradeConfigPath(userRoot),
    JSON.stringify({ ...DEFAULT_EDGE_AUTO_UPGRADE_POLICY, enabled: true, extraField: 123 }),
  );
  const unknown = readEdgeAutoUpgradePolicy(userRoot);
  assert.equal(unknown.diagnostic, "invalid_policy");
  assert.equal(unknown.policy.enabled, false);

  const invalidBlockedCommitPolicy = {
    ...DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
    blockedCommits: [
      {
        commit: COMMIT_B,
        attempts: 1,
        lastFailureCode: "err",
        lastFailureHint: "hint",
        blockedAt: "2026-12-02T00:00:00.000Z",
        nextRetryAt: null,
        circuitBroken: true,
        unexpected: true,
      },
    ],
  };
  assert.throws(() => parseEdgeAutoUpgradePolicy(invalidBlockedCommitPolicy), /unknown blockedCommits\[0\] field/u);

  const written = writeEdgeAutoUpgradePolicy(userRoot, {
    ...DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
    enabled: true,
    stabilizeDelayMs: 5_000,
  });
  assert.equal(written.enabled, true);
  assert.equal(written.stabilizeDelayMs, 5_000);
  if (process.platform !== "win32") {
    chmodSync(edgeAutoUpgradeConfigPath(userRoot), 0o600);
    assert.equal(statSync(edgeAutoUpgradeConfigPath(userRoot)).mode & 0o777, 0o600);
  }
});

test("applyEdgeAutoUpgradeOperation preserves blockedCommits on enable/disable and clears on unblock", (t) => {
  const userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-op-"));
  t.after(() => removeTempRepository(userRoot));

  applyEdgeAutoUpgradeOperation(userRoot, "enable", { stabilizeDelayMs: 1_000 });
  recordBlockedCommitFailure(userRoot, {
    targetCommit: COMMIT_B,
    code: "edge_upgrade_sync_failed",
    hint: "sync failed",
    hardBlocked: true,
    outcome: "rolled_back",
    now: "2026-12-02T00:00:00.000Z",
  });
  recordBlockedCommitFailure(userRoot, {
    targetCommit: COMMIT_C,
    code: "edge_upgrade_untrusted_commit",
    hint: "not ancestor",
    hardBlocked: true,
    outcome: "failed",
    now: "2026-12-02T00:01:00.000Z",
  });

  const disabled = applyEdgeAutoUpgradeOperation(userRoot, "disable");
  assert.equal(disabled.policy.enabled, false);
  assert.equal(disabled.policy.blockedCommits.length, 2);

  const reenabled = applyEdgeAutoUpgradeOperation(userRoot, "enable");
  assert.equal(reenabled.policy.enabled, true);
  assert.equal(reenabled.policy.blockedCommits.length, 2);

  const unblockedOne = applyEdgeAutoUpgradeOperation(userRoot, "unblock", { commit: COMMIT_B.slice(0, 12) });
  assert.deepEqual(unblockedOne.unblockedCommits, [COMMIT_B]);
  assert.equal(unblockedOne.policy.blockedCommits.length, 1);
  assert.equal(unblockedOne.policy.blockedCommits[0]?.commit, COMMIT_C);

  const unblockedAll = applyEdgeAutoUpgradeOperation(userRoot, "unblock");
  assert.deepEqual(unblockedAll.unblockedCommits, [COMMIT_C]);
  assert.equal(unblockedAll.policy.blockedCommits.length, 0);
});

test("decideEdgeAutoUpgrade covers every branch deterministically", () => {
  const enabledPolicy = {
    ...DEFAULT_EDGE_AUTO_UPGRADE_POLICY,
    enabled: true,
    stabilizeDelayMs: 60_000,
    maxAttemptsPerCommit: 2,
    retryBackoffMs: 120_000,
  };
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  const baseInput = {
    policy: enabledPolicy,
    policyDiagnostic: "valid" as const,
    localBuildCommit: COMMIT_A,
    centerBuilds: [{ repoId: "repo-1", centerBuildCommit: COMMIT_B }],
    firstDriftObservedAtMs: nowMs - 65_000,
    observedTargetCommit: COMMIT_B,
    nowMs,
    activity: { activeRuntimeCount: 0, activeDispatchStreamCount: 0 },
    lockHeld: false,
    targetAncestry: () => false,
  };

  assert.equal(
    decideEdgeAutoUpgrade({ ...baseInput, policy: { ...enabledPolicy, enabled: false } }).decision,
    "disabled",
  );
  assert.equal(decideEdgeAutoUpgrade({ ...baseInput, policyDiagnostic: "invalid_json" }).decision, "disabled");

  assert.equal(decideEdgeAutoUpgrade({ ...baseInput, centerBuilds: [] }).decision, "up_to_date");
  assert.equal(
    decideEdgeAutoUpgrade({
      ...baseInput,
      centerBuilds: [{ repoId: "repo-1", centerBuildCommit: COMMIT_A }],
    }).decision,
    "up_to_date",
  );

  const matchingAndDriftedConflict = decideEdgeAutoUpgrade({
    ...baseInput,
    centerBuilds: [
      { repoId: "repo-canonical", centerBuildCommit: COMMIT_A },
      { repoId: "repo-other", centerBuildCommit: COMMIT_B },
    ],
  });
  assert.equal(matchingAndDriftedConflict.decision, "deferred_conflict");
  assert.equal(matchingAndDriftedConflict.targetCommit, null);
  assert.equal(matchingAndDriftedConflict.shouldPauseAutoClaim, false);

  const ancestorGuarded = decideEdgeAutoUpgrade({
    ...baseInput,
    targetAncestry: () => true,
  });
  assert.equal(ancestorGuarded.decision, "up_to_date");
  assert.equal(ancestorGuarded.reason, "local_build_ahead_of_center");
  assert.equal(ancestorGuarded.targetCommit, null);
  assert.equal(ancestorGuarded.shouldPauseAutoClaim, false);

  const pendingAncestry = decideEdgeAutoUpgrade({
    ...baseInput,
    targetAncestry: () => "pending",
  });
  assert.equal(pendingAncestry.decision, "waiting_delay");
  assert.equal(pendingAncestry.reason, "checking_commit_ancestry");
  assert.equal(pendingAncestry.shouldPauseAutoClaim, false);

  for (const input of [
    { ...baseInput, targetAncestry: () => null },
    { ...baseInput, localBuildCommit: null },
  ]) {
    const unresolved = decideEdgeAutoUpgrade(input);
    assert.equal(unresolved.decision, "waiting_delay");
    assert.equal(unresolved.reason, "commit_ancestry_unresolved");
    assert.equal(unresolved.targetCommit, null);
    assert.equal(unresolved.shouldPauseAutoClaim, false);
  }

  const conflict = decideEdgeAutoUpgrade({
    ...baseInput,
    centerBuilds: [
      { repoId: "repo-1", centerBuildCommit: COMMIT_B },
      { repoId: "repo-2", centerBuildCommit: COMMIT_C },
    ],
  });
  assert.equal(conflict.decision, "deferred_conflict");
  assert.equal(conflict.shouldPauseAutoClaim, false);

  const waiting = decideEdgeAutoUpgrade({ ...baseInput, firstDriftObservedAtMs: nowMs - 10_000 });
  assert.equal(waiting.decision, "waiting_delay");
  assert.equal(waiting.shouldPauseAutoClaim, false);
  assert.equal(waiting.retryAtMs, nowMs + 50_000);

  const drainingRuntime = decideEdgeAutoUpgrade({
    ...baseInput,
    activity: { activeRuntimeCount: 1, activeDispatchStreamCount: 0 },
  });
  assert.equal(drainingRuntime.decision, "draining");
  assert.equal(drainingRuntime.shouldPauseAutoClaim, true);

  const drainingStream = decideEdgeAutoUpgrade({
    ...baseInput,
    activity: { activeRuntimeCount: 0, activeDispatchStreamCount: 2 },
  });
  assert.equal(drainingStream.decision, "draining");
  assert.equal(drainingStream.shouldPauseAutoClaim, true);

  const backoff = decideEdgeAutoUpgrade({
    ...baseInput,
    policy: {
      ...enabledPolicy,
      blockedCommits: [
        {
          commit: COMMIT_B,
          attempts: 1,
          lastFailureCode: "edge_upgrade_fetch_failed",
          lastFailureHint: "transient",
          blockedAt: new Date(nowMs - 10_000).toISOString(),
          nextRetryAt: new Date(nowMs + 60_000).toISOString(),
          circuitBroken: false,
        },
      ],
    },
  });
  assert.equal(backoff.decision, "backoff");
  assert.equal(backoff.shouldPauseAutoClaim, false);

  const circuitBroken = decideEdgeAutoUpgrade({
    ...baseInput,
    policy: {
      ...enabledPolicy,
      blockedCommits: [
        {
          commit: COMMIT_B,
          attempts: 1,
          lastFailureCode: "edge_upgrade_sync_failed",
          lastFailureHint: "failed",
          blockedAt: new Date(nowMs - 10_000).toISOString(),
          nextRetryAt: null,
          circuitBroken: true,
        },
      ],
    },
  });
  assert.equal(circuitBroken.decision, "circuit_broken");
  assert.equal(circuitBroken.shouldPauseAutoClaim, false);

  const launch = decideEdgeAutoUpgrade(baseInput);
  assert.equal(launch.decision, "launch");
  assert.equal(launch.shouldPauseAutoClaim, true);
  assert.equal(launch.targetCommit, COMMIT_B);
});

test("openEdgeAutoUpgradeLoop pauses auto-claim while draining, wakes on runtime-terminal, and launches detached upgrade", async (t) => {
  const userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-loop-"));
  t.after(() => removeTempRepository(userRoot));

  applyEdgeAutoUpgradeOperation(userRoot, "enable", { stabilizeDelayMs: 0 });
  writeNodeAutoClaimPolicy(userRoot, {
    ...DEFAULT_NODE_AUTO_CLAIM_POLICY,
    enabled: true,
    allowedAgentIds: ["hydrogen"],
  });

  let nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  let activeRuntimes = 1;
  let centerBuilds = [{ repoId: "repo-1", centerBuildCommit: COMMIT_B }];
  const launches: EdgeAutoUpgradeLaunchRequest[] = [];
  const claimedTasks: string[] = [];

  const upgradeLoop = openEdgeAutoUpgradeLoop({
    userRoot,
    daemonId: "default",
    now: () => new Date(nowMs).toISOString(),
    localBuildCommit: () => COMMIT_A,
    centerBuilds: () => centerBuilds,
    commitIsAncestor: async () => false,
    activity: () => ({ activeRuntimeCount: activeRuntimes, activeDispatchStreamCount: 0 }),
    isLockHeld: () => false,
    launchUpgrade: async (req) => {
      launches.push(req);
    },
  });
  const claimLoop = openNodeAutoClaimLoop({
    userRoot,
    now: () => new Date(nowMs).toISOString(),
    repos: () => [{ repoId: "repo-1" }],
    repoIdOf: (repo) => repo.repoId,
    ownerPersonIdFor: async () => "person-owner",
    candidates: async () => [
      {
        taskId: "task_1",
        autoAssignment: {
          taskId: "task_1",
          workspaceRevision: 1,
          expiresAt: "2026-12-03T00:00:00.000Z",
          assignedByPersonId: "person-owner",
          assignedByTeamIds: [],
        },
      },
    ],
    taskIdOf: (c) => c.taskId,
    assignmentOf: async (c) => c.autoAssignment,
    activeTaskKeys: async () => [],
    agentIds: (_repo, p) => p.allowedAgentIds,
    claimAndRun: async (_repo, c) => {
      claimedTasks.push(c.taskId);
    },
    pauseReason: () => upgradeLoop.isAutoClaimPaused(),
  });
  t.after(async () => {
    await claimLoop.close();
    await upgradeLoop.close();
  });

  await upgradeLoop.trigger("version-warning");
  assert.equal(upgradeLoop.snapshot().decision, "draining");
  assert.equal(launches.length, 0);

  await claimLoop.trigger("replica-confirmed");
  assert.deepEqual(claimedTasks, []);
  assert.equal(claimLoop.diagnostics().at(-1)?.reason, "auto_upgrade_draining");

  activeRuntimes = 0;
  nowMs += 1_000;
  await upgradeLoop.trigger("runtime-terminal");
  assert.equal(launches.length, 1);
  assert.equal(launches[0]?.targetCommit, COMMIT_B);

  centerBuilds = [];
  await upgradeLoop.trigger("version-warning");
  assert.equal(upgradeLoop.snapshot().decision, "up_to_date");
  assert.equal(upgradeLoop.isAutoClaimPaused(), null);
});

test("host.configureEdgeAutoUpgrade enforces local-only host isolation and rejects remote and execution principals", async (t) => {
  const userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-auth-"));
  const host = await openDaemonHost({ daemonId: "edge-auto-upgrade-auth", userRoot });
  t.after(async () => {
    await host.close();
    removeTempRepository(userRoot);
  });

  const ownerAuth = {
    transportKind: "unix-socket" as const,
    unixSocketOwnerBoundary: {
      ownerUid: process.getuid?.() ?? 0,
      source: "unix-socket-filesystem-owner-boundary" as const,
    },
  };

  const enabled = await host.configureEdgeAutoUpgrade({ operation: "enable", stabilizeDelayMs: 1_500 }, ownerAuth);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.stabilizeDelayMs, 1_500);
  assert.equal(JSON.parse(readFileSync(edgeAutoUpgradeConfigPath(userRoot), "utf8")).enabled, true);

  assert.equal(host.status().edgeAutoUpgrade?.enabled, true);

  const remoteAuth = {
    transportKind: "fleet-tls",
    nodePrincipal: { nodeId: "edge-1", personId: "person-1" },
  } as never;
  const runRemoteDisable = () => host.configureEdgeAutoUpgrade({ operation: "disable" }, remoteAuth);
  await assert.rejects(runRemoteDisable, { code: "local_transport_required" });

  const foreignOwnerAuth = {
    transportKind: "unix-socket" as const,
    unixSocketOwnerBoundary: {
      ownerUid: (process.getuid?.() ?? 0) + 1,
      source: "unix-socket-filesystem-owner-boundary" as const,
    },
  };
  const runForeignDisable = () => host.configureEdgeAutoUpgrade({ operation: "disable" }, foreignOwnerAuth);
  await assert.rejects(runForeignDisable, { code: "authentication_required" });

  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: ownerAuth,
    emit: async () => undefined,
    executionPrincipal: async () => ({
      personId: "person-1",
      repoId: "repo-1",
      taskId: "task-1",
      executionId: "exe-1",
      dispatchId: "dispatch-1",
      runtimeSessionId: "rt-1",
      source: { kind: "node", nodeId: "edge-1" },
      expiresAt: Date.now() + 60_000,
    }),
  });
  t.after(() => server.close());

  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: {
      protocolVersion: currentDaemonProtocolVersion,
      buildCommit: daemonBuildStamp().commit,
      executionCredential: "exec-token",
    },
  });
  const execReply = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "daemon.edgeAutoUpgrade.configure",
    params: { operation: "enable" },
  });
  assert.ok(execReply && !Array.isArray(execReply) && "result" in execReply);
  assert.equal((execReply.result as { code?: string }).code, "execution_credential_rejected");
});

test("edge auto-upgrade never downgrades to an ancestor of localBuildCommit even when another repo matches local", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-ancestor-"));
  const installRoot = path.join(root, "install");
  const userRoot = path.join(root, "user");
  mkdirSync(path.join(installRoot, "scripts"), { recursive: true });
  mkdirSync(userRoot, { recursive: true });
  t.after(() => removeTempRepository(root));

  const git = (args: readonly string[]): string =>
    execFileSync("git", ["-C", installRoot, ...args], { encoding: "utf8" }).trim();
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Tester"]);
  writeFileSync(path.join(installRoot, "scripts", "install-source.sh"), "#!/usr/bin/env bash\n");
  writeFileSync(path.join(installRoot, "scripts", "install-source.ps1"), "# ps\n");
  writeFileSync(path.join(installRoot, "version.txt"), "1\n");
  git(["add", "."]);
  git(["commit", "-m", "ancestor"]);
  const ancestorCommit = git(["rev-parse", "HEAD"]);

  writeFileSync(path.join(installRoot, "version.txt"), "2\n");
  git(["add", "version.txt"]);
  git(["commit", "-m", "local head"]);
  const localCommit = git(["rev-parse", "HEAD"]);

  writeFileSync(path.join(installRoot, "version.txt"), "3\n");
  git(["add", "version.txt"]);
  git(["commit", "-m", "future child"]);
  const childCommit = git(["rev-parse", "HEAD"]);

  assert.equal(await defaultCommitIsAncestor(ancestorCommit, localCommit, { installRoot }), true);
  assert.equal(await defaultCommitIsAncestor(childCommit, localCommit, { installRoot }), false);
  assert.equal(await defaultCommitIsAncestor("f".repeat(40), localCommit, { installRoot }), false);

  applyEdgeAutoUpgradeOperation(userRoot, "enable", { stabilizeDelayMs: 0 });
  let centerBuilds = [
    { repoId: "canonical", centerBuildCommit: localCommit },
    { repoId: "deli-ai-lab", centerBuildCommit: ancestorCommit },
  ];
  const launches: EdgeAutoUpgradeLaunchRequest[] = [];
  const loop = openEdgeAutoUpgradeLoop({
    userRoot,
    daemonId: "ancestor-guard",
    now: () => "2026-12-06T03:00:00.000Z",
    localBuildCommit: () => localCommit,
    centerBuilds: () => centerBuilds,
    commitIsAncestor: (target, local) => defaultCommitIsAncestor(target, local, { installRoot }),
    activity: () => ({ activeRuntimeCount: 0, activeDispatchStreamCount: 0 }),
    isLockHeld: () => false,
    launchUpgrade: async (req) => {
      launches.push(req);
    },
  });
  t.after(() => loop.close());

  await loop.trigger("center-build");
  assert.equal(launches.length, 0, "matching canonical + ancestor center must never launch a downgrade");
  assert.equal(loop.snapshot().decision, "deferred_conflict");
  assert.equal(loop.snapshot().targetCommit, null);
  assert.equal(loop.isAutoClaimPaused(), null);

  // Even if canonical has not connected yet, an ancestor center commit must be blocked on its own.
  centerBuilds = [{ repoId: "deli-ai-lab", centerBuildCommit: ancestorCommit }];
  await loop.trigger("center-build");
  assert.equal(launches.length, 0, "single ancestor center commit must never downgrade local build");
  assert.equal(loop.snapshot().decision, "up_to_date");
  assert.equal(loop.snapshot().reason, "local_build_ahead_of_center");
  assert.equal(loop.snapshot().targetCommit, null);
  assert.equal(loop.isAutoClaimPaused(), null);

  // Once all connected centers move to a genuine descendant commit, auto-upgrade proceeds.
  centerBuilds = [
    { repoId: "canonical", centerBuildCommit: childCommit },
    { repoId: "deli-ai-lab", centerBuildCommit: childCommit },
  ];
  await loop.trigger("center-build");
  assert.deepEqual(
    launches.map((entry) => entry.targetCommit),
    [childCommit],
  );
});

test("edge auto-upgrade waits for ancestry proof when shallow history hides a downgrade", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-shallow-"));
  t.after(() => removeTempRepository(root));
  const source = path.join(root, "source");
  const installRoot = path.join(root, "install");
  const userRoot = path.join(root, "user");
  mkdirSync(source);
  mkdirSync(userRoot);
  const git = (cwd: string, args: readonly string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(source, ["init", "--quiet"]);
  git(source, ["-c", "user.email=test@example.com", "-c", "user.name=Tester", "commit", "--allow-empty", "-m", "old"]);
  const ancestorCommit = git(source, ["rev-parse", "HEAD"]);
  git(source, ["-c", "user.email=test@example.com", "-c", "user.name=Tester", "commit", "--allow-empty", "-m", "new"]);
  const localCommit = git(source, ["rev-parse", "HEAD"]);
  git(root, ["clone", "--quiet", "--depth", "1", pathToFileURL(source).href, installRoot]);

  applyEdgeAutoUpgradeOperation(userRoot, "enable", { stabilizeDelayMs: 0 });
  const launches: string[] = [];
  const loop = openEdgeAutoUpgradeLoop({
    userRoot,
    daemonId: "shallow-ancestry-guard",
    now: () => "2026-12-06T03:00:00.000Z",
    localBuildCommit: () => localCommit,
    centerBuilds: () => [{ repoId: "canonical", centerBuildCommit: ancestorCommit }],
    commitIsAncestor: (target, local) => defaultCommitIsAncestor(target, local, { installRoot }),
    activity: () => ({ activeRuntimeCount: 0, activeDispatchStreamCount: 0 }),
    isLockHeld: () => false,
    launchUpgrade: async (request) => {
      launches.push(request.targetCommit);
    },
  });
  t.after(() => loop.close());

  assert.equal(await defaultCommitIsAncestor(ancestorCommit, localCommit, { installRoot }), null);
  await loop.trigger("center-build");
  assert.deepEqual(launches, [], "shallow checkout must never launch an unproven target");
  assert.equal(loop.snapshot().reason, "commit_ancestry_unresolved");
  assert.equal(loop.isAutoClaimPaused(), null);

  git(installRoot, ["fetch", "--quiet", "--depth", "1", "origin", ancestorCommit]);
  assert.equal(git(installRoot, ["rev-parse", "FETCH_HEAD"]), ancestorCommit);
  await loop.trigger("target-object-available");
  assert.deepEqual(launches, [], "a shallow graph still hides ancestry even when both commits resolve");
  assert.equal(loop.snapshot().reason, "commit_ancestry_unresolved");

  git(installRoot, ["fetch", "--quiet", "--unshallow"]);
  await loop.trigger("complete-history-available");
  assert.deepEqual(launches, []);
  assert.equal(loop.snapshot().reason, "local_build_ahead_of_center");
});

test("fleet peer handshake feeds matching remote-edge center builds into edge auto-upgrade without losing conflict detection", async (t) => {
  const stampedBuildCommit = daemonBuildStamp().commit;
  const localBuildCommit = stampedBuildCommit ?? "c".repeat(40);

  const root = mkdtempSync(path.join(os.tmpdir(), "ha-edge-auto-upgrade-fleet-"));
  const userRoot = path.join(root, "user");
  const keyFile = path.join(root, "key.pem");
  const certFile = path.join(root, "cert.pem");
  mkdirSync(userRoot, { recursive: true });
  t.after(() => removeTempRepository(root));

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(keyFile);
  const cert = readFileSync(certFile);

  applyEdgeAutoUpgradeOperation(userRoot, "enable", { stabilizeDelayMs: 0 });
  const service = openDaemonEdgeAutoUpgradeService({
    userRoot,
    daemonId: "fleet-matrix",
    now: () => "2026-12-06T03:05:00.000Z",
    edgeRuntimeOwners: new Map(),
    remoteEdgeRoots: () => [],
    autoClaimInFlightCount: () => 0,
    onAutoClaimResume: () => undefined,
  });
  t.after(() => service.loop.close());

  const fleetWarnings = new Map<string, FleetVersionWarning>();
  const sockets = new Set<TLSSocket>();
  const startCenterMock = async (repoId: string, centerBuildCommit: string, versionWarning?: string) => {
    const centerObserved = Promise.withResolvers<void>();
    const server = createServer({ key, cert }, (socket) => {
      sockets.add(socket);
      const decoder = new FleetUtf8LineDecoder();
      let handshakeReplied = false;
      socket.on("error", () => undefined);
      socket.once("close", () => sockets.delete(socket));
      socket.on("data", (chunk) => {
        if (handshakeReplied) return;
        for (const line of decoder.push(chunk)) {
          const frame = parseFleetFrame(line);
          if (frame.schema !== "fleet.session.hello/v1") continue;
          handshakeReplied = true;
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: `ready-${repoId}`,
              inReplyTo: frame.messageId,
              sessionId: `session-${repoId}`,
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
              centerBuildCommit,
              ...(versionWarning ? { versionWarning } : {}),
              loginAuthority: null,
            }),
          );
          break;
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const ac = new AbortController();
    const stream = runFleetReplicaStream({
      hostname: "127.0.0.1",
      port: address.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-node-1",
      credential: "secret",
      repoId,
      viewRoot: path.join(root, "views", repoId),
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: ac.signal,
      readAccessToken: async () => "token",
      onCenterBuildCommit: (commit) => {
        service.observeCenterBuild(repoId, commit);
        if (commit) centerObserved.resolve();
      },
      onVersionWarning: (warning) => {
        if (warning === null) fleetWarnings.delete(repoId);
        else fleetWarnings.set(repoId, warning);
      },
    }).catch(() => undefined);

    t.after(async () => {
      ac.abort(new Error("test done"));
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await stream;
    });
    await centerObserved.promise;
    return ac;
  };

  // Canonical matches local buildCommit (no versionWarning); secondary differs.
  await startCenterMock("canonical", localBuildCommit);
  await startCenterMock("other-repo", "d".repeat(40), "Fleet build differs");
  await service.loop.trigger("verify-fleet-matrix");

  if (stampedBuildCommit) {
    assert.deepEqual([...fleetWarnings.keys()], ["other-repo"]);
  }
  assert.equal(service.loop.snapshot().decision, "deferred_conflict");
  assert.equal(service.loop.snapshot().targetCommit, null);
  assert.equal(service.loop.isAutoClaimPaused(), null);
});
