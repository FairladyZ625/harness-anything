// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { registerDaemonRepo } from "@harness-anything/storage";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import {
  restoreSavedFleetCenter,
  startSavedFleetCenterRestoreRetry,
} from "../src/daemon-host/daemon-host-fleet-center-restore.ts";
import type { FleetCenterOptions, FleetTlsCenter } from "../src/daemon-host/fleet/center-types.ts";
import { saveFleetCenterConfig } from "../src/daemon-host/fleet-center-config.ts";
import type { DaemonLifecycleEntry } from "../src/daemon-host/lifecycle-log.ts";
import { mapListenerBindError } from "../src/daemon-host/tls-listener-admission.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function makeFakeCenter(port = 7545, onClose?: () => void): FleetTlsCenter {
  return {
    port,
    pendingDeliveries: () => 0,
    connectionMetrics: () => ({
      activeConnections: 0,
      authenticatedNodes: 0,
      replicationStreams: 0,
      pendingDeliveries: 0,
    }),
    inspectNode: () => ({ online: false, replicationOnline: false, inFlight: 0, slots: [] }),
    drainNode: async () => undefined,
    fenceNode: async () => undefined,
    removeNode: () => undefined,
    disconnectNode: () => undefined,
    close: async () => {
      onClose?.();
    },
    replicaReceipt: () => {
      throw new Error("unused");
    },
    status: () => ({ replicas: [], nodeSessions: [], uploads: [], versionWarnings: [] }),
    versionWarnings: () => [],
  };
}

function createRestoreFixture(options?: { readonly registerRepo?: boolean }) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-center-restore-test-"));
  const userRoot = path.join(root, "user");
  const repoRoot = path.join(root, "repo");
  const repoId = "center-restore";
  const daemonId = "default";
  mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
  writeFileSync(path.join(repoRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n", "utf8");
  execFileSync("git", ["-C", repoRoot, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", repoRoot, "config", "user.name", "Restore Test"]);
  execFileSync("git", ["-C", repoRoot, "config", "user.email", "restore@example.invalid"]);
  execFileSync("git", ["-C", repoRoot, "add", "harness/harness.yaml"]);
  execFileSync("git", ["-C", repoRoot, "commit", "-qm", "init"]);
  const canonicalRepoRoot = realpathSync.native(path.resolve(repoRoot));
  if (options?.registerRepo !== false) {
    registerDaemonRepo({
      userRoot,
      canonicalRoot: canonicalRepoRoot,
      repoId,
      mode: "local",
      createConvenienceLinks: false,
    });
  }
  const keyPath = path.join(root, "tls.key");
  const certPath = path.join(root, "tls.crt");
  writeFileSync(keyPath, "dummy-key", "utf8");
  writeFileSync(certPath, "dummy-cert", "utf8");
  saveFleetCenterConfig(userRoot, daemonId, {
    port: 7545,
    bind: "10.211.55.2",
    keyPath,
    certPath,
    repoId,
    quotaBytes: 1024 * 1024,
    stateRoot: path.join(userRoot, "fleet"),
  });

  const records: DaemonLifecycleEntry[] = [];
  const resumedPorts: number[] = [];
  const closeController = new AbortController();
  let fleetCenter: FleetTlsCenter | null = null;
  let restoreFailed = false;
  let closing = false;

  const disconnectedNodes: string[] = [];
  let unscopedRefreshCalls = 0;
  const hostContext = {
    input: {
      userRoot,
      daemonId,
      recordLifecycle: (entry: DaemonLifecycleEntry) => records.push(entry),
    },
    host: {
      attachmentsSettled: () => Promise.resolve(),
    },
    oidc: {
      discovery: () => null,
      bind: async () => ({
        transportKind: "unix-socket" as const,
        oidcPrincipal: null,
        sessionUnavailable: null,
      }),
    },
    accessAdmin: {
      createMemberEdgeJoin: async () => {
        throw new Error("unused");
      },
      edgeJoinStatus: async () => {
        throw new Error("unused");
      },
      admitEdgeJoin: async () => {
        throw new Error("unused");
      },
      resumeEdgeJoinTunnels: async (port: number) => {
        resumedPorts.push(port);
      },
    },
    authorizationCenter: async () => {
      throw new Error("unused");
    },
    scheduleScheduler: {
      refresh: async () => {
        unscopedRefreshCalls += 1;
      },
      notifyNodeDisconnected: async (nodeId: string) => {
        disconnectedNodes.push(nodeId);
      },
    },
    get fleetCenter() {
      return fleetCenter;
    },
    set fleetCenter(value: FleetTlsCenter | null) {
      fleetCenter = value;
      if (value !== null) restoreFailed = false;
    },
    fleetCenterRestoreFailed: () => restoreFailed,
    get closing() {
      return closing;
    },
    set closing(value: boolean) {
      closing = value;
    },
    closeSignal: closeController.signal,
  };

  return {
    root,
    records,
    resumedPorts,
    disconnectedNodes,
    unscopedRefreshCalls: () => unscopedRefreshCalls,
    closeController,
    hostContext: hostContext as unknown as DaemonHostApiContext,
    markRestoreFailed: (value: boolean) => {
      restoreFailed = value;
    },
    prepareStub: async () => ({ stateRoot: path.join(userRoot, "fleet") }) as unknown as FleetCenterOptions,
  };
}

test("EADDRNOTAVAIL triggers exponential backoff retry and clears fleetCenterRestoreFailed once bound", async (t) => {
  const f = createRestoreFixture();
  t.after(() => removeTempRepository(f.root));

  let startCalls = 0;
  const fakeCenter = makeFakeCenter(7545);
  const deps = {
    prepareAdmission: f.prepareStub,
    startAdmission: async () => {
      startCalls += 1;
      if (startCalls === 1) {
        throw mapListenerBindError(
          Object.assign(new Error("listen EADDRNOTAVAIL 10.211.55.2:7545"), { code: "EADDRNOTAVAIL" }),
        );
      }
      if (startCalls === 2) {
        throw new Error("listener bind failed", {
          cause: Object.assign(new Error("connect/bind EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }),
        });
      }
      return { center: fakeCenter, stateRoot: path.join(f.root, "user", "fleet") };
    },
  };

  const initial = await restoreSavedFleetCenter(f.hostContext, () => undefined, deps);
  if (initial.restoreFailed) f.markRestoreFailed(true);

  assert.deepEqual(initial, { restoreFailed: true, retryable: true });
  assert.equal(f.hostContext.fleetCenter, null);
  assert.equal(f.hostContext.fleetCenterRestoreFailed?.(), true);

  await startSavedFleetCenterRestoreRetry({
    hostContext: f.hostContext,
    announceStandbyIfReady: () => undefined,
    signal: f.closeController.signal,
    baseMs: 1,
    maxMs: 5,
    random: 0,
    restore: (ctx, announce) => restoreSavedFleetCenter(ctx, announce, deps),
  });

  assert.equal(startCalls, 3);
  assert.equal(f.hostContext.fleetCenter, fakeCenter);
  assert.equal(f.hostContext.fleetCenterRestoreFailed?.(), false);
  assert.deepEqual(f.resumedPorts, [7545]);
  assert.equal(
    f.records.filter((entry) => entry.event === "fleet_center_restore_failed" && entry.code === "EADDRNOTAVAIL").length,
    2,
  );
  assert.ok(
    f.records.some(
      (entry) =>
        entry.event === "diagnostics" &&
        entry.service === "fleet-center-restore" &&
        entry.outcome === "restored" &&
        entry.ok === true &&
        entry.attempt === 2,
    ),
  );
});

test("initial success and permanent failures (EADDRINUSE, repo_namespace_unknown) do not schedule retries", async (t) => {
  const immediate = createRestoreFixture();
  t.after(() => removeTempRepository(immediate.root));
  const immediateCenter = makeFakeCenter(7545);
  const immediateOutcome = await restoreSavedFleetCenter(immediate.hostContext, () => undefined, {
    prepareAdmission: immediate.prepareStub,
    startAdmission: async () => ({
      center: immediateCenter,
      stateRoot: path.join(immediate.root, "user", "fleet"),
    }),
  });
  assert.equal(immediateOutcome.restoreFailed, false);
  assert.notEqual(immediateOutcome.retryable, true);
  assert.equal(immediate.hostContext.fleetCenter, immediateCenter);
  assert.equal(immediate.hostContext.fleetCenterRestoreFailed?.(), false);

  const inUse = createRestoreFixture();
  t.after(() => removeTempRepository(inUse.root));

  let startCalls = 0;
  const inUseDeps = {
    prepareAdmission: inUse.prepareStub,
    startAdmission: async () => {
      startCalls += 1;
      throw mapListenerBindError(Object.assign(new Error("listen EADDRINUSE 127.0.0.1:7545"), { code: "EADDRINUSE" }));
    },
  };

  const inUseOutcome = await restoreSavedFleetCenter(inUse.hostContext, () => undefined, inUseDeps);
  if (inUseOutcome.restoreFailed) inUse.markRestoreFailed(true);

  assert.deepEqual(inUseOutcome, { restoreFailed: true, retryable: false });
  assert.equal(startCalls, 1);
  assert.equal(inUse.hostContext.fleetCenterRestoreFailed?.(), true);

  let retryCalls = 0;
  await startSavedFleetCenterRestoreRetry({
    hostContext: inUse.hostContext,
    announceStandbyIfReady: () => undefined,
    signal: inUse.closeController.signal,
    baseMs: 1,
    maxMs: 5,
    random: 0,
    restore: async (ctx, announce) => {
      retryCalls += 1;
      return restoreSavedFleetCenter(ctx, announce, inUseDeps);
    },
  });
  assert.equal(retryCalls, 1);
  assert.equal(inUse.hostContext.fleetCenterRestoreFailed?.(), true);

  const missingRepo = createRestoreFixture({ registerRepo: false });
  t.after(() => removeTempRepository(missingRepo.root));

  let prepareCalls = 0;
  const missingRepoOutcome = await restoreSavedFleetCenter(missingRepo.hostContext, () => undefined, {
    prepareAdmission: async (...args) => {
      prepareCalls += 1;
      return missingRepo.prepareStub(...args);
    },
  });
  if (missingRepoOutcome.restoreFailed) missingRepo.markRestoreFailed(true);

  assert.deepEqual(missingRepoOutcome, { restoreFailed: true, retryable: false });
  assert.equal(prepareCalls, 0);
  assert.equal(missingRepo.hostContext.fleetCenterRestoreFailed?.(), true);
});

test("AbortSignal cancels pending backoff sleep and in-flight retry without unhandled rejections", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  // Case A: abort while parked in the initial 60s backoff sleep.
  const sleeping = createRestoreFixture();
  t.after(() => removeTempRepository(sleeping.root));
  sleeping.markRestoreFailed(true);
  let sleepingRestoreCalls = 0;
  const sleepingRetry = startSavedFleetCenterRestoreRetry({
    hostContext: sleeping.hostContext,
    announceStandbyIfReady: () => undefined,
    signal: sleeping.closeController.signal,
    baseMs: 60_000,
    maxMs: 60_000,
    random: 0,
    restore: async () => {
      sleepingRestoreCalls += 1;
      return { restoreFailed: true, retryable: true };
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  sleeping.closeController.abort(new Error("daemon closed"));
  await sleepingRetry;
  assert.equal(sleepingRestoreCalls, 0);

  // Case B: abort while a retry attempt is actively in flight.
  const inFlight = createRestoreFixture();
  t.after(() => removeTempRepository(inFlight.root));
  inFlight.markRestoreFailed(true);
  let signalAttempt1!: () => void;
  let releaseAttempt1!: () => void;
  const attempt1Started = new Promise<void>((resolve) => {
    signalAttempt1 = resolve;
  });
  const attempt1Gate = new Promise<void>((resolve) => {
    releaseAttempt1 = resolve;
  });
  let inFlightCalls = 0;
  const inFlightRetry = startSavedFleetCenterRestoreRetry({
    hostContext: inFlight.hostContext,
    announceStandbyIfReady: () => undefined,
    signal: inFlight.closeController.signal,
    baseMs: 1,
    maxMs: 5,
    random: 0,
    restore: async () => {
      inFlightCalls += 1;
      signalAttempt1();
      await attempt1Gate;
      return { restoreFailed: true, retryable: true };
    },
  });

  await attempt1Started;
  inFlight.closeController.abort(new Error("daemon closed"));
  await inFlightRetry;
  releaseAttempt1();

  assert.equal(inFlightCalls, 1);
  assert.deepEqual(unhandled, []);
});

test("retry stops without overwriting when hostContext.fleetCenter is set externally", async (t) => {
  const f = createRestoreFixture();
  t.after(() => removeTempRepository(f.root));

  const externalCenter = makeFakeCenter(8545);
  let restoreCalls = 0;
  f.markRestoreFailed(true);

  const retryPromise = startSavedFleetCenterRestoreRetry({
    hostContext: f.hostContext,
    announceStandbyIfReady: () => undefined,
    signal: f.closeController.signal,
    baseMs: 1,
    maxMs: 5,
    random: 0,
    restore: async () => {
      restoreCalls += 1;
      return { restoreFailed: false };
    },
  });

  // Simulate operator starting fleetCenter manually during the backoff sleep.
  f.hostContext.fleetCenter = externalCenter;
  await retryPromise;

  assert.equal(restoreCalls, 0);
  assert.equal(f.hostContext.fleetCenter, externalCenter);
  assert.equal(f.hostContext.fleetCenterRestoreFailed?.(), false);

  // Also verify mid-flight race: if fleetCenter is assigned while startAdmission is running,
  // restoreSavedFleetCenter closes the redundant listener without overwriting externalCenter.
  const racing = createRestoreFixture();
  t.after(() => removeTempRepository(racing.root));
  let closedDuplicate = false;
  const racingExternal = makeFakeCenter(8546);
  const duplicateOutcome = await restoreSavedFleetCenter(racing.hostContext, () => undefined, {
    prepareAdmission: racing.prepareStub,
    startAdmission: async () => {
      racing.hostContext.fleetCenter = racingExternal;
      return {
        center: makeFakeCenter(9545, () => {
          closedDuplicate = true;
        }),
        stateRoot: path.join(racing.root, "user", "fleet"),
      };
    },
  });
  assert.deepEqual(duplicateOutcome, { restoreFailed: false });
  assert.equal(racing.hostContext.fleetCenter, racingExternal);
  assert.equal(closedDuplicate, true);
});

test("restored fleet center routes onNodeDisconnected to notifyNodeDisconnected without unscoped refresh", async (t) => {
  const f = createRestoreFixture();
  t.after(() => removeTempRepository(f.root));

  let capturedOnNodeDisconnected: ((nodeId: string) => void) | undefined;
  const outcome = await restoreSavedFleetCenter(f.hostContext, () => undefined, {
    prepareAdmission: async (request) => {
      capturedOnNodeDisconnected = request.onNodeDisconnected;
      return f.prepareStub();
    },
    startAdmission: async () => ({
      center: makeFakeCenter(9645),
      stateRoot: path.join(f.root, "user", "fleet"),
    }),
  });
  assert.deepEqual(outcome, { restoreFailed: false });
  assert.equal(typeof capturedOnNodeDisconnected, "function");
  capturedOnNodeDisconnected!("edge-node-42");
  assert.deepEqual(f.disconnectedNodes, ["edge-node-42"]);
  assert.equal(f.unscopedRefreshCalls(), 0, "node disconnect must not trigger unscoped scheduleScheduler.refresh()");
});
