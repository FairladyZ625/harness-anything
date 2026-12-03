// harness-test-tier: fast
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
  openEdgeAutoUpgradeLoop,
  type EdgeAutoUpgradeLaunchRequest,
} from "../src/daemon-host/edge-auto-upgrade.ts";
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
    warnings: [{ repoId: "repo-1", centerBuildCommit: COMMIT_B, localBuildCommit: COMMIT_A }],
    firstDriftObservedAtMs: nowMs - 65_000,
    observedTargetCommit: COMMIT_B,
    nowMs,
    activity: { activeRuntimeCount: 0, activeDispatchStreamCount: 0 },
    lockHeld: false,
  };

  assert.equal(
    decideEdgeAutoUpgrade({ ...baseInput, policy: { ...enabledPolicy, enabled: false } }).decision,
    "disabled",
  );
  assert.equal(decideEdgeAutoUpgrade({ ...baseInput, policyDiagnostic: "invalid_json" }).decision, "disabled");

  assert.equal(decideEdgeAutoUpgrade({ ...baseInput, warnings: [] }).decision, "up_to_date");
  assert.equal(
    decideEdgeAutoUpgrade({
      ...baseInput,
      warnings: [{ repoId: "repo-1", centerBuildCommit: COMMIT_A, localBuildCommit: COMMIT_A }],
    }).decision,
    "up_to_date",
  );

  const conflict = decideEdgeAutoUpgrade({
    ...baseInput,
    warnings: [
      { repoId: "repo-1", centerBuildCommit: COMMIT_B, localBuildCommit: COMMIT_A },
      { repoId: "repo-2", centerBuildCommit: COMMIT_C, localBuildCommit: COMMIT_A },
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
  let warnings = [{ repoId: "repo-1", centerBuildCommit: COMMIT_B, localBuildCommit: COMMIT_A }];
  const launches: EdgeAutoUpgradeLaunchRequest[] = [];
  const claimedTasks: string[] = [];

  const upgradeLoop = openEdgeAutoUpgradeLoop({
    userRoot,
    daemonId: "default",
    now: () => new Date(nowMs).toISOString(),
    localBuildCommit: () => COMMIT_A,
    warnings: () => warnings,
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

  warnings = [];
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
