// harness-test-tier: integration
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt, signOutAt } from "./keycloak.fixtures.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { readDaemonRegistry, taskLifecycleWritePlan } from "@harness-anything/kernel";
import { WRITE_RECEIPT_SCHEMA } from "@harness-anything/kernel/internal/domain/receipt-domain-registry";
import { validateWriteReceipt } from "../../kernel/test/contracts/receipt-acceptance.fixtures.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { backupRepo, drillRepoBackup } from "../src/daemon-host/repo-all-purge.ts";
import { localUserDaemonEndpoint, perUserSocketRoot } from "../src/daemon-host/client/local-daemon-target.ts";
import { runtimeCallbackRelaySpec } from "../src/daemon-host/runtime-callback-relay.ts";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import {
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  openPersistentWriterEpoch,
  restoreLedgerBackup,
  sqliteLedgerPath,
} from "@harness-anything/storage";
import { localSystemBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { rejectHostAction, rejectPresetRun } from "../src/daemon-host/daemon-host-errors.ts";
import type { DaemonHostOpenInput } from "../src/daemon-host/daemon-host-types.ts";
import {
  canonicalRoot,
  workspaceId,
  type DaemonStatusResult,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellStatus, RepoTaskAction } from "../src/daemon-host/repo-cell-types.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";
import { registerDaemonRepo as registerProductDaemonRepo } from "@harness-anything/storage";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";

function assertValidWriteReceipt(value: unknown): void {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  const allowed = new Set([...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional]),
    receipt = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => allowed.has(key)));
  assert.deepEqual(validateWriteReceipt(receipt), []);
}

test("a startup-failed repo self-heals on the next command and reports honest status", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-heal-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-heal");
  const root = canonicalRoot(rootDir),
    lockPath = `${root}.harness-anything-writer.lock`;
  registerDaemonRepo({ canonicalRoot: root, repoId: "host-heal", userRoot, createConvenienceLinks: false });
  let clock = "2026-08-18T00:00:00.000Z";
  writeFileSync(lockPath, `${process.pid}\n`); // a live lock holder: the startup open must fail
  const host = await openSignedInHost({ daemonId: "host-heal", userRoot, now: () => clock });
  await host.attachmentsSettled();
  try {
    const latched = host.status().repos.find((repo) => repo.repoId === "host-heal");
    assert.ok(latched, "startup failure must park the repo in the status list");
    assert.equal(latched.state, "unavailable");
    assert.equal(latched.causeClass, "infrastructure");
    assert.match(String(latched.lastError), /writer lock/u);
    assert.equal(latched.generation, null);
    assert.equal(latched.queueDepth, null);
    assert.equal(latched.recoveryMs, null);
    const systemLatched = systemRow(host, "host-heal");
    assert.equal(systemLatched.cellState, "unavailable");
    assert.equal(systemLatched.generation, null);
    assert.equal(systemLatched.queueDepth, null);
    assert.match(String(systemLatched.unavailableReason), /writer lock/u);
    // Repair the workspace underneath the live daemon; the next command re-attaches it.
    rmSync(lockPath);
    clock = "2026-08-18T00:00:01.000Z"; // fresh latch earned one immediate probe
    const healed = await host.run(
      "host-heal",
      { kind: "task-create", taskId: "task_host_heal", title: "Host heal" },
      auth,
    );
    assert.equal(healed.outcome, "applied", JSON.stringify(healed));
    const attached = host.status().repos.find((repo) => repo.repoId === "host-heal")!;
    assert.equal(attached.state, "attached");
    assert.equal(attached.lastError, null);
    assert.equal(typeof attached.generation, "number");
    assert.ok(attached.generation! > 0);
    assert.equal(typeof attached.queueDepth, "number");
    const systemAttached = systemRow(host, "host-heal");
    assert.equal(systemAttached.cellState, "attached");
    assert.equal(typeof systemAttached.generation, "number");
    assert.equal(systemAttached.unavailableReason, null);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("startup retires a registered root that no longer exists and records the attach outcomes that remain", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-lifecycle-")),
    userRoot = path.join(parent, "user"),
    live = path.join(parent, "live"),
    dead = path.join(parent, "dead"),
    records: Record<string, unknown>[] = [];
  rosterRepo(live, "lifecycle-live");
  rosterRepo(dead, "lifecycle-dead");
  registerDaemonRepo({ canonicalRoot: live, repoId: "lifecycle-live", userRoot, createConvenienceLinks: false });
  const deadRow = registerDaemonRepo({
    canonicalRoot: dead,
    repoId: "lifecycle-dead",
    userRoot,
    createConvenienceLinks: false,
  }).repo;
  removeTempRepository(dead);
  const host = await openSignedInHost({
    daemonId: "host-lifecycle",
    userRoot,
    recordLifecycle: (record) => records.push(record),
  });
  await host.attachmentsSettled();
  try {
    const pruned = records.filter((record) => record.event === "repo_registry_pruned");
    assert.equal(pruned.length, 1);
    assert.equal(pruned[0]?.repoId, "lifecycle-dead");
    assert.equal(pruned[0]?.rootDir, deadRow.canonicalRoot);
    assert.equal(typeof pruned[0]?.registeredAt, "string");
    assert.deepEqual(
      records.filter((record) => record.event === "repo_attach_started").map((record) => record.repoId),
      ["lifecycle-live"],
    );
    const settled = records.filter((record) => record.event === "repo_attach_completed");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?.repoId, "lifecycle-live");
    assert.equal(settled[0]?.attachTotal, 2);
    assert.equal(settled[0]?.attachIndex, 2);
    assert.equal(typeof settled[0]?.durationMs, "number");
    const summary = records.find((record) => record.event === "attachments_settled");
    assert.equal(summary?.attachTotal, 2);
    assert.equal(summary?.attached, 1);
    assert.equal(summary?.unavailable, 0);
    assert.equal(summary?.pruned, 1);
    const registry = readDaemonRegistry({ userRoot }),
      row = registry.repos.find((repo) => repo.repoId === "lifecycle-dead");
    assert.equal(row?.state, "disabled");
    const disabled = host.status().repos.find((repo) => repo.repoId === "lifecycle-dead");
    assert.equal(disabled?.registrationState, "disabled");
    assert.equal(disabled?.state, "closed");
    assert.equal(disabled?.nextAction, "ha repo unbind lifecycle-dead");
    assert.match(String(disabled?.lastError), /canonical root does not exist/u);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("a request arriving while a registered repo warms parks until background attachment settles", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-warming-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-warming");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId: "host-warming", userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: "host-warming", userRoot });
  try {
    assert.equal(host.status().repos.find((repo) => repo.repoId === "host-warming")?.state, "warming");
    const receipt = await host.run("host-warming", { kind: "task-list" }, auth);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(host.status().repos.find((repo) => repo.repoId === "host-warming")?.state, "attached");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("startup attachments are bounded and a warming request takes the next slot", async () => {
  // dec_25C40712521008951E7EBDF56B/CH3: bounded startup attach concurrency is 4 (matching the 4 SQLite orchestration shards).
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-attach-queue-")),
    userRoot = path.join(parent, "user"),
    repoIds = ["queue-a", "queue-b", "queue-c", "queue-d", "queue-e", "queue-f", "queue-g"],
    started: string[] = [],
    releaseByRepo = new Map<string, () => void>(),
    startWaiters = new Map<string, () => void>();
  for (const repoId of repoIds) {
    const rootDir = path.join(parent, repoId);
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  }
  signInPolicyTestUser(userRoot, "writer", repoIds, "admin");
  let active = 0,
    maxActive = 0;
  const openCell: typeof openRepoCell = async (cellInput) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const repoId = String(cellInput.repoId);
    started.push(repoId);
    startWaiters.get(repoId)?.();
    await new Promise<void>((resolve) => releaseByRepo.set(repoId, resolve));
    active -= 1;
    return openRepoCell(cellInput);
  };
  const waitForStart = (repoId: string): Promise<void> =>
    started.includes(repoId) ? Promise.resolve() : new Promise((resolve) => startWaiters.set(repoId, resolve));
  const host = await openSignedInHost({ daemonId: "attach-queue", userRoot, openCell });
  try {
    const firstRequest = host.run("queue-a", { kind: "task-list" }, auth);
    await Promise.all([
      waitForStart("queue-a"),
      waitForStart("queue-b"),
      waitForStart("queue-c"),
      waitForStart("queue-d"),
    ]);
    for (const repoId of ["queue-e", "queue-f"]) {
      const receipt = await host.admin({ kind: "unbind", repoId }, auth);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    }
    const demandedRequest = host.run("queue-g", { kind: "task-list" }, auth);
    releaseByRepo.get("queue-a")!();
    await waitForStart("queue-g");
    assert.deepEqual(started, ["queue-a", "queue-b", "queue-c", "queue-d", "queue-g"]);
    assert.equal(maxActive, 4);
    releaseByRepo.get("queue-b")!();
    releaseByRepo.get("queue-c")!();
    releaseByRepo.get("queue-d")!();
    releaseByRepo.get("queue-g")!();
    await Promise.all([firstRequest, demandedRequest, host.attachmentsSettled()]);
    assert.equal(maxActive, 4);
    assert.deepEqual(started, ["queue-a", "queue-b", "queue-c", "queue-d", "queue-g"]);
  } finally {
    for (const release of releaseByRepo.values()) release();
    await host.close();
    removeTempRepository(parent);
  }
});

test("daemon status exposes the writer phase and progress while a repository attaches", async (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-attach-progress-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-attach-progress");
  registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "host-attach-progress",
    userRoot,
    createConvenienceLinks: false,
  });
  let publishProgress!: () => void, releaseOpen!: () => void;
  const workerStatuses: RepoCellStatus[] = [],
    progressPublished = new Promise<void>((resolve) => {
      publishProgress = resolve;
    }),
    openReleased = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    }),
    openCell: NonNullable<DaemonHostOpenInput["openCell"]> = async (cellInput) => {
      cellInput.onStatus?.({
        repoId: cellInput.repoId,
        rootDir: cellInput.rootDir,
        mode: cellInput.mode ?? "local",
        state: "warming",
        generation: null,
        queueDepth: 0,
        lastError: null,
        causeClass: null,
        recoveryMs: null,
        materialization: null,
        attach: {
          phase: "catching-up",
          applied: 4_096,
          total: 8_192,
          watermark: 4_096,
        },
      });
      publishProgress();
      await openReleased;
      return openRepoCell({
        ...cellInput,
        onStatus: (status) => {
          workerStatuses.push(status);
          cellInput.onStatus?.(status);
        },
      });
    },
    host = await openSignedInHost({ daemonId: "host-attach-progress", userRoot, openCell }),
    attachments = host.attachmentsSettled();
  await progressPublished;
  try {
    const response = { ok: true as const, ...host.status() } satisfies DaemonStatusResult,
      row = response.repos.find((repo) => repo.repoId === "host-attach-progress");
    context.diagnostic(`ha daemon status repo row: ${JSON.stringify(row)}`);
    assert.equal(row?.state, "warming");
    assert.match(response.summary, /attaching 0\/1/u);
    assert.deepEqual(row?.attach, {
      phase: "catching-up",
      applied: 4_096,
      total: 8_192,
      watermark: 4_096,
    });
    releaseOpen();
    await attachments;
    assert.ok(
      workerStatuses.some((status) => status.attach?.phase === "catching-up"),
      "the real writer must relay its catch-up boundary through the existing status message",
    );
    const attachedRows = host.status().repos.filter((repo) => repo.repoId === "host-attach-progress");
    assert.equal(attachedRows.length, 1);
    assert.equal(attachedRows[0]?.state, "attached");
    assert.equal(attachedRows[0]?.attach, undefined);
  } finally {
    releaseOpen();
    await attachments;
    await host.close();
    removeTempRepository(parent);
  }
});

test("a failed Git follower stays observable without rejecting later SQLite writes", async (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-git-follower-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = workspaceId("host-git-follower");
  rosterRepo(rootDir, repoId);
  const prepared = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "prepare-git-follower" });
  await prepared.close();
  const bootstrapEvents = makeTaskEventReader({ repoId, rootDir }).read().events;
  assert.equal(bootstrapEvents.length, 2);
  assert.equal(bootstrapEvents[1]?.schema, "vertical-declaration-event/v1");
  assert.equal(bootstrapEvents[1]?.type, "vertical_declared");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  let failGit = true;
  const host = await openSignedInHost({
    daemonId: "host-git-follower",
    userRoot,
    openCell: (cellInput) =>
      openRepoCell({
        ...cellInput,
        killpoint: (point) => {
          if (failGit && point === "after_git_commit") throw new Error("simulated Git follower failure");
        },
      }),
  });
  await host.attachmentsSettled();
  try {
    const accepted = await host.run(
      repoId,
      { kind: "task-create", taskId: "task_git_follower_1", title: "Accepted before Git" },
      auth,
    );
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    assert.equal(accepted.status, "accepted_durable");
    assertValidWriteReceipt(accepted);
    await host.settleMaterialization(repoId, "observe injected Git follower failure");
    const failed = await waitForRepoMaterialization(host, repoId, "failed");
    context.diagnostic(`failed daemon status row: ${JSON.stringify(failed)}`);
    assert.equal(failed.materialization?.state, "failed");
    assert.equal(failed.materialization?.reason, "deterministic_failure");
    assert.match(String(failed.materialization?.lastError), /simulated Git follower failure/u);

    const acceptedWhilePending = await host.run(
      repoId,
      { kind: "task-create", taskId: "task_git_follower_2", title: "Accepted while Git is pending" },
      auth,
    );
    assert.equal(acceptedWhilePending.status, "accepted_durable", JSON.stringify(acceptedWhilePending));
    assert.notEqual(acceptedWhilePending.outcome, "op_rejected");
    assertValidWriteReceipt(acceptedWhilePending);
    const pending = await host.run(
      repoId,
      { kind: "receipt-show", opId: accepted.opId, waitFor: ["git_verified"], timeoutMs: 0 },
      auth,
    );
    assert.equal(pending.status, "accepted_durable");
    assert.equal(pending.git.state, "pending");
    assert.deepEqual(pending.wait, { state: "timed_out", unsatisfied: ["git_verified"] });

    failGit = false;
    await host.settleMaterialization(repoId, "Git follower recovery control");
    const healthy = await waitForRepoMaterialization(host, repoId, "ok");
    context.diagnostic(`recovered daemon status row: ${JSON.stringify(healthy)}`);
    assert.equal(healthy.materialization?.lastCheckpointRevision, acceptedWhilePending.acceptance?.revisionTo);
    const recovered = await host.run(
      repoId,
      {
        kind: "receipt-show",
        opId: accepted.opId,
        waitFor: ["accepted_durable", "projection_visible", "git_verified"],
        timeoutMs: 5_000,
      },
      auth,
    );
    assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
    assert.equal(recovered.wait?.state, "satisfied");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("a request parked behind a non-settling initial attachment times out as repo_warming", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-warming-timeout-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-warming-timeout");
  registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "host-warming-timeout",
    userRoot,
    createConvenienceLinks: false,
  });
  const host = await openSignedInHost({
    daemonId: "host-warming-timeout",
    userRoot,
    attachTimeoutMs: 100,
    shutdownRequested: () => true,
  });
  try {
    const started = performance.now(),
      receipt = await host.run("host-warming-timeout", { kind: "task-list" }, auth),
      elapsedMs = performance.now() - started;
    assert.equal(receipt.outcome, "op_rejected");
    assert.equal(receipt.code, "repo_warming");
    assert.ok(elapsedMs >= 75, `warming timeout returned too early: ${elapsedMs.toFixed(1)}ms`);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("a missing-root repository can be unbound through daemon-level local authority", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-unregister-warming-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-unregister-warming");
  registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "host-unregister-warming",
    userRoot,
    createConvenienceLinks: false,
  });
  removeTempRepository(rootDir);
  const host = await openSignedInHost({ daemonId: "host-unregister-warming", userRoot });
  try {
    const receipt = await host.admin({ kind: "unbind", repoId: "host-unregister-warming" }, auth);
    assert.equal(receipt.outcome, "applied");
    assert.equal(readDaemonRegistry({ userRoot }).repos.length, 0);
    await host.attachmentsSettled();
    assert.equal(
      host.status().repos.some((repo) => repo.repoId === "host-unregister-warming"),
      false,
    );
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("cache purge removes only derived local state and unbinds the repository", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-cache-purge-")),
    rootDir = path.join(parent, "repo"),
    otherRoot = path.join(parent, "other-repo"),
    userRoot = path.join(parent, "user"),
    repoId = "host-cache-purge",
    relayDispatchId = `dispatch_${randomBytes(12).toString("hex")}`,
    otherDispatchId = `dispatch_${randomBytes(12).toString("hex")}`;
  rosterRepo(rootDir, repoId);
  rosterRepo(otherRoot, "host-cache-purge-other");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  await host.settleMaterialization(repoId, "cache purge fixture ready");
  const relayRoute = {
      userRoot,
      daemonId: repoId,
      endpoint: localUserDaemonEndpoint(userRoot, repoId),
    },
    relayPath = runtimeCallbackRelaySpec(relayDispatchId, relayRoute).path,
    otherRelayPath = runtimeCallbackRelaySpec(otherDispatchId, relayRoute).path;
  for (const [root, dispatchId] of [
    [rootDir, relayDispatchId],
    [otherRoot, otherDispatchId],
  ] as const)
    openDispatchStream(root, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId: `runtime-${dispatchId}`,
      instanceId: "fixture-instance",
      startedAt: new Date(0).toISOString(),
    });
  mkdirSync(perUserSocketRoot(), { recursive: true, mode: 0o700 });
  writeFileSync(relayPath, "owned relay\n");
  writeFileSync(otherRelayPath, "other repository relay\n");
  const derived = ["cache", "adopt-claims", "runtime/dispatches", "presets"];
  for (const relative of derived) {
    const directory = path.join(rootDir, ".harness", relative);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "fixture"), "derived\n");
  }
  try {
    const receipt = await host.admin({ kind: "purge", repoId, scope: "cache" }, auth);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.deepEqual(receipt.removed, derived.map((relative) => `.harness/${relative}`).sort());
    assert.deepEqual(receipt.preserved, [
      ".harness/store",
      ".harness/wal",
      ".harness/store/imports",
      "harness",
      ".worktrees",
      ".gitignore",
    ]);
    assert.equal(readDaemonRegistry({ userRoot }).repos.length, 0);
    assert.equal(existsSync(relayPath), false, "cache purge removes this repository's relay by dispatch id");
    assert.equal(existsSync(otherRelayPath), true, "cache purge preserves another repository's relay");
    for (const relative of derived) assert.equal(existsSync(path.join(rootDir, ".harness", relative)), false);
    assert.equal(existsSync(path.join(rootDir, ".harness/store")), true);
    assert.equal(existsSync(path.join(rootDir, "harness")), true);
  } finally {
    await host.close();
    rmSync(relayPath, { force: true });
    rmSync(otherRelayPath, { force: true });
    removeTempRepository(parent);
  }
});

test("unbinding a remote-edge repository removes its node fleet-edge.json and CA", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-unbind-edge-config-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "host-unbind-edge-config";
  rosterRepo(rootDir, repoId);
  const { fleetEdgeCaPath, fleetEdgeConfigPath, writeFleetEdgeConfig } = await import(
    "../src/daemon-host/client/fleet-edge-config.ts"
  );
  writeFleetEdgeConfig(userRoot, repoId, {
    repoId,
    host: "center",
    port: 7443,
    caPath: fleetEdgeCaPath(userRoot, repoId),
    nodeId: "edge-node",
    credential: "machine-credential",
    viewRoot: "/tmp/view",
    quotaBytes: 100,
  });
  writeFileSync(fleetEdgeCaPath(userRoot, repoId), "-----BEGIN CERTIFICATE-----\n");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, mode: "remote-edge", createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  try {
    const receipt = await host.admin({ kind: "unbind", repoId }, auth);
    assert.equal(receipt.outcome, "applied");
    assert.equal(existsSync(fleetEdgeConfigPath(userRoot, repoId)), false);
    assert.equal(existsSync(fleetEdgeCaPath(userRoot, repoId)), false);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("all purge backs up and drills before deleting, then restores and rebinds without epoch rollback", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-all-purge-")),
    rootDir = path.join(parent, "repo"),
    restoredRoot = path.join(parent, "restored"),
    backupDir = path.join(parent, "backup"),
    userRoot = path.join(parent, "user"),
    repoId = "host-all-purge";
  rosterRepo(rootDir, repoId);
  writeFileSync(path.join(rootDir, "project.txt"), "project data\n");
  writeFileSync(path.join(rootDir, ".gitignore"), "/harness/\n/.harness/\nuser-rule\n");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  try {
    const created = await host.run(
      repoId,
      { kind: "task-create", taskId: "task_purge_restore", title: "Purge restore witness" },
      auth,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const fact = await host.run(
      repoId,
      {
        kind: "fact-record",
        taskId: "task_purge_restore",
        statement: "Purge restore fact witness",
        evidenceSource: "test:repo-purge-all",
        confidence: "high",
        memoryClass: "episodic",
        memoryTags: [],
      },
      auth,
    );
    assert.equal(fact.outcome, "applied", JSON.stringify(fact));
    const factsBefore = await host.run(repoId, { kind: "fact-show", factId: String(fact.factId) }, auth);
    assert.match(String(factsBefore.evidence), /Purge restore fact witness/u);
    for (const receipt of [created, fact] as const) {
      const settled = await host.run(
        repoId,
        { kind: "receipt-show", opId: receipt.opId, waitFor: ["git_verified"], timeoutMs: 5_000 },
        auth,
      );
      assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
    }
    const projectHead = spawnSync("git", ["-C", rootDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).stdout.trim();
    await assert.rejects(
      host.admin({ kind: "purge", repoId, scope: "all", confirm: repoId }, auth),
      /--backup is required/u,
    );
    await assert.rejects(
      host.admin({ kind: "purge", repoId, scope: "all", backup: backupDir, confirm: "wrong" }, auth),
      /--confirm must equal/u,
    );
    await assert.rejects(
      host.admin(
        {
          kind: "purge",
          repoId,
          scope: "all",
          backup: path.join(rootDir, ".harness", "backup"),
          confirm: repoId,
        },
        auth,
      ),
      /must not be inside/u,
    );
    symlinkSync(
      path.join(rootDir, ".harness"),
      path.join(rootDir, "linked-harness"),
      process.platform === "win32" ? "junction" : undefined,
    );
    await assert.rejects(
      host.admin(
        {
          kind: "purge",
          repoId,
          scope: "all",
          backup: path.join(rootDir, "linked-harness", "backup"),
          confirm: repoId,
        },
        auth,
      ),
      /must not be inside/u,
    );
    assert.equal(existsSync(path.join(rootDir, ".harness")), true);
    assert.equal(existsSync(path.join(rootDir, "harness")), true);
    const receipt = await host.admin({ kind: "purge", repoId, scope: "all", backup: backupDir, confirm: repoId }, auth);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal((receipt.backup as { backupDir: string }).backupDir, backupDir);
    assert.deepEqual(receipt.removed, [".harness", "harness"]);
    assert.equal(existsSync(path.join(rootDir, ".harness")), false);
    assert.equal(existsSync(path.join(rootDir, "harness")), false);
    assert.equal(readFileSync(path.join(rootDir, "project.txt"), "utf8"), "project data\n");
    assert.equal(readFileSync(path.join(rootDir, ".gitignore"), "utf8"), "user-rule\n");
    assert.equal(
      spawnSync("git", ["-C", rootDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(),
      projectHead,
    );
    assert.equal(readDaemonRegistry({ userRoot }).repos.length, 0);
    const savedEpoch = (receipt.backup as { registration: { writerEpoch: number } }).registration.writerEpoch,
      restored = restoreLedgerBackup({ backupDir, destinationRoot: restoredRoot }),
      epochAuthority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet"), holderId: "restore" });
    assert.equal(epochAuthority.current(repoId), null);
    const restoredEpoch = epochAuthority.acquire(repoId, restored.manifest.registration!.writerEpoch).epoch;
    epochAuthority.close();
    assert.ok(restoredEpoch > savedEpoch);
    const rebound = await host.admin({ kind: "register", rootDir: restoredRoot, repoId, mode: "local" }, auth);
    assert.equal(rebound.outcome, "applied", JSON.stringify(rebound));
    const shown = await host.run(repoId, { kind: "task-show", taskId: "task_purge_restore" }, auth);
    assert.equal(shown.outcome, "applied", JSON.stringify(shown));
    assert.match(String(shown.evidence), /"taskId":"task_purge_restore"/u);
    const factsAfter = await host.run(repoId, { kind: "fact-show", factId: String(fact.factId) }, auth);
    assert.equal(factsAfter.evidence, factsBefore.evidence);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("daemon backup and restore drill leave the runtime HOME and daemon user root unchanged", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-backup-runtime-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    runtimeHome = path.join(parent, "runtime-home"),
    backupDir = path.join(parent, "backup"),
    shadowParent = path.join(parent, "drills"),
    repoId = "host-backup-runtime";
  rosterRepo(rootDir, repoId);
  mkdirSync(runtimeHome);
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  const snapshot = (directory: string) =>
    readdirSync(directory, { recursive: true, encoding: "utf8" }).map(String).sort();
  try {
    const userRootBefore = snapshot(userRoot),
      runtimeHomeBefore = snapshot(runtimeHome),
      backup = await host.admin({ kind: "backup", rootDir, backupDir }, auth),
      drill = await host.admin({ kind: "restore-drill", rootDir, backupDir, shadowParent }, auth);
    assert.equal(backup.ok, true, JSON.stringify(backup));
    assert.equal(backup.exitCode, 0);
    assert.equal(drill.ok, true, JSON.stringify(drill));
    assert.equal(drill.exitCode, 0);
    assert.deepEqual(snapshot(userRoot), userRootBefore);
    assert.deepEqual(snapshot(runtimeHome), runtimeHomeBefore);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("a corrupted purge backup fails its drill without deleting source data", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-all-purge-drill-")),
    rootDir = path.join(parent, "repo"),
    backupDir = path.join(parent, "backup"),
    userRoot = path.join(parent, "user"),
    repoId = "host-all-purge-drill";
  rosterRepo(rootDir, repoId);
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  try {
    const registration = readDaemonRegistry({ userRoot }).repos[0]!,
      epochAuthority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet") }),
      writerEpoch = epochAuthority.highWatermark(repoId);
    epochAuthority.close();
    const manifest = backupRepo({ rootDir, backupDir, registration, writerEpoch });
    writeFileSync(path.join(backupDir, "payload/harness/harness.yaml"), "corrupted\n");
    await assert.rejects(drillRepoBackup({ rootDir, backupDir, manifest }), /digest differs|size differs/u);
    assert.equal(existsSync(path.join(rootDir, ".harness")), true);
    assert.equal(existsSync(path.join(rootDir, "harness/harness.yaml")), true);
    assert.equal(readDaemonRegistry({ userRoot }).repos.length, 1);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("generation-three restore drill cold-rebuilds the task projection to the accepted watermark", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-restore-drill-replay-")),
    rootDir = path.join(parent, "repo"),
    backupDir = path.join(parent, "backup"),
    userRoot = path.join(parent, "user"),
    repoId = "host-restore-drill-replay";
  rosterRepo(rootDir, repoId);
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  try {
    const registration = readDaemonRegistry({ userRoot }).repos[0]!,
      epochAuthority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet") }),
      writerEpoch = epochAuthority.highWatermark(repoId);
    epochAuthority.close();
    const manifest = backupRepo({ rootDir, backupDir, registration, writerEpoch }),
      drill = await drillRepoBackup({ rootDir, backupDir, manifest, shadowParent: path.join(parent, "drills") });
    assert.equal(manifest.sqlite.generation, 3);
    assert.deepEqual(drill.projection && { watermark: drill.projection.watermark }, {
      watermark: manifest.accepted.revision,
    });
    assert.match(drill.projection?.stateDigest ?? "", /^sha256:[0-9a-f]{64}$/u);
    assert.equal(existsSync(defaultLifecycleTaskProjectionPath(drill.shadowRoot)), true);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("unbind rejects an active task lease without changing registry or repository files", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-unbind-lease-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "host-unbind-lease";
  rosterRepo(rootDir, repoId);
  const prepared = await openRepoCell({
    repoId: workspaceId(repoId),
    rootDir: canonicalRoot(rootDir),
    ownerId: "prepare",
  });
  await prepared.close();
  const store = makeTaskEventStore({ repoId: workspaceId(repoId), rootDir });
  for (const [index, fixtureEvent] of lifecycleFixture({ taskId: "task-live", executionId: "execution-live" })
    .events.slice(0, 2)
    .entries()) {
    const event =
      fixtureEvent.type === "execution_started"
        ? {
            ...fixtureEvent,
            workspaceRevision: index + 3,
            payload: {
              ...fixtureEvent.payload,
              lease: { ...fixtureEvent.payload.lease, expiresAt: "2027-09-15T00:00:00.000Z" },
              leaseExpiresAt: "2027-09-15T00:00:00.000Z",
            },
          }
        : { ...fixtureEvent, workspaceRevision: index + 3 };
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
  }
  await store.drain();
  registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: repoId, userRoot });
  await host.attachmentsSettled();
  try {
    assert.equal(host.status().repos.find((repo) => repo.repoId === repoId)?.state, "attached");
    const projection = makeTaskProjection({
      rootDir,
      eventStore: makeTaskEventReader({ repoId: workspaceId(repoId), rootDir }),
    });
    assert.equal(projection.list().rows.find((row) => row.taskId === "task-live")?.snapshot.lease?.phase, "held");
    projection.close();
    await host.settleMaterialization(repoId, "lease guard fixture ready");
    const backupDir = path.join(parent, "blocked-backup"),
      registryBefore = readFileSync(path.join(userRoot, "registry.json")),
      ledgerBefore = readFileSync(path.join(rootDir, "harness/harness.yaml")),
      receipt = await host.admin({ kind: "purge", repoId, scope: "all", backup: backupDir, confirm: repoId }, auth);
    assert.equal(receipt.outcome, "rejected");
    assert.equal(receipt.code, "repo_in_flight");
    assert.equal(
      receipt.blockingWork?.some((item) => item.kind === "task-lease" && item.taskId === "task-live"),
      true,
    );
    assert.deepEqual(
      (receipt as { next?: readonly { command: string }[] }).next?.map((entry) => entry.command),
      ["ha task release task-live"],
    );
    assert.deepEqual(readFileSync(path.join(userRoot, "registry.json")), registryBefore);
    assert.deepEqual(readFileSync(path.join(rootDir, "harness/harness.yaml")), ledgerBefore);
    assert.equal(existsSync(backupDir), false);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("an unactivated repository is unavailable while an activated peer attaches and serves", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-unactivated-")),
    userRoot = path.join(parent, "user"),
    inactive = path.join(parent, "inactive"),
    active = path.join(parent, "active");
  rosterRepo(inactive, "inactive");
  mkdirSync(path.join(inactive, "harness/events"), { recursive: true });
  writeFileSync(path.join(inactive, "harness/events/head.json"), '{"revision":1}\n');
  rosterRepo(active, "active");
  registerProductDaemonRepo({
    canonicalRoot: inactive,
    repoId: "inactive",
    userRoot,
    createConvenienceLinks: false,
  });
  registerDaemonRepo({ canonicalRoot: active, repoId: "active", userRoot, createConvenienceLinks: false });
  const host = await openSignedInHost({ daemonId: "host-unactivated", userRoot });
  try {
    await host.attachmentsSettled();
    const inactiveStatus = host.status().repos.find((repo) => repo.repoId === "inactive")!;
    assert.equal(inactiveStatus.state, "unavailable");
    assert.match(String(inactiveStatus.lastError), /Unsupported legacy generation or incomplete generation 3 ledger/u);
    assert.equal((await host.run("inactive", { kind: "task-list" }, auth)).code, "repo_unavailable");
    assert.equal((await host.run("active", { kind: "task-list" }, auth)).outcome, "applied");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("the host-level re-probe is throttled to one attempt per interval", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-throttle-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "host-throttle");
  const root = canonicalRoot(rootDir),
    lockPath = `${root}.harness-anything-writer.lock`;
  registerDaemonRepo({ canonicalRoot: root, repoId: "host-throttle", userRoot, createConvenienceLinks: false });
  let clock = "2026-08-18T00:00:00.000Z";
  writeFileSync(lockPath, `${process.pid}\n`);
  const host = await openSignedInHost({ daemonId: "host-throttle", userRoot, now: () => clock });
  await host.attachmentsSettled();
  try {
    const rejected = await host.run("host-throttle", { kind: "task-list" }, auth); // probe 1 fails on the live lock
    assert.equal(rejected.outcome, "op_rejected");
    assert.equal(rejected.code, "repo_unavailable");
    assert.equal(host.status().repos.find((repo) => repo.repoId === "host-throttle")!.state, "unavailable");
    rmSync(lockPath);
    clock = "2026-08-18T00:00:01.000Z"; // inside the throttle window of probe 1
    const throttled = await host.run("host-throttle", { kind: "task-list" }, auth);
    assert.equal(throttled.outcome, "op_rejected");
    assert.equal(throttled.code, "repo_unavailable"); // no probe ran
    clock = "2026-08-18T00:00:06.000Z"; // past the throttle window
    const healed = await host.run("host-throttle", { kind: "task-list" }, auth);
    assert.equal(healed.outcome, "applied", JSON.stringify(healed));
    assert.equal(host.status().repos.find((repo) => repo.repoId === "host-throttle")!.state, "attached");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("repository modes close local, center-assignment, and edge command families", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-modes-")),
    userRoot = path.join(parent, "user"),
    roots = Object.fromEntries(["local", "center", "edge"].map((name) => [name, path.join(parent, name)]));
  for (const [name, rootDir] of Object.entries(roots)) {
    rosterRepo(rootDir, name);
    registerDaemonRepo({
      canonicalRoot: rootDir,
      repoId: name,
      mode: name === "center" ? "remote-center" : name === "edge" ? "remote-edge" : "local",
      userRoot,
      createConvenienceLinks: false,
    });
  }
  const host = await openSignedInHost({ daemonId: "host-modes", userRoot }),
    owners = await fleetNodeOwners({ userRoot, owners: { "node-mode": "writer" }, repoIds: ["local", "center"] });
  for (const repo of readDaemonRegistry({ userRoot }).repos)
    if (repo.canonicalRoot !== null) signInAt(userRoot, "writer", ["access-admin"], undefined, repo.canonicalRoot);
  await host.attachmentsSettled();
  const nodeAuth = (_repoId: string) => owners.auth({ nodeId: "node-mode" });
  try {
    assert.deepEqual(
      host.status().repos.map(({ repoId, mode }) => [repoId, mode]),
      [
        ["center", "remote-center"],
        ["edge", "remote-edge"],
        ["local", "local"],
      ],
    );
    const sourceCommit = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
    });
    assert.match(
      host.status().summary,
      sourceCommit.status === 0
        ? new RegExp(`repos=3 entry=(?:source|dist) commit=${sourceCommit.stdout.trim()}$`, "u")
        : /repos=3 entry=(?:source|dist) commit=unknown$/u,
    );
    const localTask = await host.run("local", { kind: "task-create", taskId: "task-local", title: "Local" }, auth);
    assert.equal(localTask.outcome, "applied", JSON.stringify(localTask));
    assert.equal(
      (
        await host.run(
          "local",
          { kind: "task-create", taskId: "task-local-remote", title: "Assignment on local" },
          nodeAuth("local"),
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await host.run("center", { kind: "task-create", taskId: "task-center-local", title: "Center local" }, auth))
        .outcome,
      "applied",
    );
    signOutAt(userRoot);
    const mismatchedLocalAuth = {
      ...auth,
      unixSocketOwnerBoundary: { ...auth.unixSocketOwnerBoundary, ownerUid: (process.getuid?.() ?? 0) + 1_000 },
    };
    assert.equal(
      (await host.run("center", { kind: "task-list" }, mismatchedLocalAuth)).code,
      "authentication_required",
    );
    assert.equal(
      (await host.run("center", { kind: "projection-rebuild" }, mismatchedLocalAuth)).code,
      "authentication_required",
    );
    signInAt(userRoot, "writer", ["access-admin"], undefined, roots.center);
    assert.equal((await host.run("center", { kind: "projection-rebuild" }, auth)).outcome, "applied");
    assert.equal(
      (await host.run("center", { kind: "task-create", taskId: "task-center", title: "Center" }, nodeAuth("center")))
        .outcome,
      "applied",
    );
    // Repository reads require a complete owner-bound replica on an edge.
    const edgeDeclarations = await host.run("edge", { kind: "relation-triples" }, auth);
    assert.equal(edgeDeclarations.code, "replica_unavailable", JSON.stringify(edgeDeclarations));
    assert.equal((await host.run("edge", { kind: "task-list" }, auth)).code, "replica_unavailable");
    assert.equal(
      (await host.run("edge", { kind: "task-create", taskId: "task-edge", title: "Edge" }, auth)).code,
      "fleet_edge_config_invalid",
    );
    assert.equal((await host.run("edge", { kind: "projection-rebuild" }, auth)).code, "repo_mode_read_only");
  } finally {
    await host.close();
    await owners.close();
    removeTempRepository(parent);
  }
});

test("registry mode is authoritative before refresh and refresh replaces a drifted Cell", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-mode-refresh-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "mode-refresh");
  registerDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "mode-refresh",
    mode: "local",
    userRoot,
    createConvenienceLinks: false,
  });
  const host = await openSignedInHost({ daemonId: "mode-refresh", userRoot });
  await host.attachmentsSettled();
  try {
    const generation = host.status().repos[0]?.generation;
    registerDaemonRepo({
      canonicalRoot: rootDir,
      repoId: "mode-refresh",
      mode: "remote-edge",
      userRoot,
      createConvenienceLinks: false,
    });
    const denied = await host.run(
      "mode-refresh",
      { kind: "task-create", taskId: "task_mode_drift", title: "Mode drift" },
      auth,
    );
    assert.equal(denied.outcome, "op_rejected");
    assert.equal(denied.code, "fleet_edge_config_invalid");
    const refresh = await host.requestControl({ kind: "refresh", authorityRepoId: "mode-refresh" }, auth);
    assert.equal(refresh.outcome, "pending");
    const settled = await waitForDurableValue(() => {
      const receipt = host.controlReceipt(refresh.operationId, auth);
      return receipt.phase === "settled" || receipt.phase === "failed" ? receipt : null;
    });
    assert.equal(settled.phase, "settled");
    const status = host.status().repos[0]!;
    assert.equal(status.mode, "remote-edge");
    assert.notEqual(status.generation, generation);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("remote-edge Cell admits local terminal writes and rejects cross-node terminal writes", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-cell-terminal-mode-")),
    rootDir = path.join(parent, "repo");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    rosterRepo(rootDir, "cell-terminal-mode");
    cell = await openRepoCell({
      repoId: workspaceId("cell-terminal-mode"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "cell-terminal-mode",
      mode: "remote-edge",
    });
    const binding = withPolicyGroup(
      { actor: { principal: { personId: "writer" }, executor: null }, source: "local" as const },
      "admin",
    );
    const nodeBinding = withPolicyGroup(
      {
        actor: { principal: { personId: "writer" }, executor: null },
        source: { kind: "node", nodeId: "other-edge" } as const,
      },
      "admin",
    );
    assert.throws(
      () => cell!.terminal.spawn({}, binding),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "invalid_terminal_request" &&
        "message" in error &&
        error.message === "idempotencyKey is required.",
    );
    assert.throws(
      () => cell!.terminal.spawn({}, nodeBinding),
      (error: unknown) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "repo_mode_read_only",
    );
    assert.throws(
      () => cell!.terminal.spawnTrusted({} as never, nodeBinding),
      (error: unknown) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "repo_mode_read_only",
    );
  } finally {
    await cell?.close();
    removeTempRepository(parent);
  }
});

test("daemon admission rejects a mismatched kernel projection schema and recovers after rebuild", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-schema-admission-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "schema-admission");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId: "schema-admission", userRoot, createConvenienceLinks: false });
  const cache = defaultLifecycleTaskProjectionPath(rootDir);
  const projection = makeTaskProjection({
    rootDir,
    eventStore: {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
  });
  projection.list();
  projection.close();
  const db = new DatabaseSync(cache);
  db.exec("UPDATE projection_meta SET schema_version = 999 WHERE singleton = 1;");
  db.close();
  let clock = "2026-08-18T00:00:00.000Z";
  const host = await openSignedInHost({ daemonId: "schema-admission", userRoot, now: () => clock });
  await host.attachmentsSettled();
  try {
    const unavailable = host.status().repos.find((repo) => repo.repoId === "schema-admission")!;
    assert.equal(unavailable.state, "unavailable");
    assert.equal(unavailable.causeClass, "data-shape");
    assert.match(String(unavailable.lastError), /kernel projection schema 999/u);
    assert.equal((await host.run("schema-admission", { kind: "task-list" }, auth)).code, "repo_unavailable");
    const repaired = new DatabaseSync(cache);
    repaired.exec("UPDATE projection_meta SET schema_version = 2 WHERE singleton = 1;");
    repaired.close();
    clock = "2026-08-18T00:00:06.000Z";
    assert.equal((await host.run("schema-admission", { kind: "task-list" }, auth)).outcome, "applied");
    assert.equal(host.status().repos.find((repo) => repo.repoId === "schema-admission")?.state, "attached");
    assert.equal(host.status().repos.find((repo) => repo.repoId === "schema-admission")?.attach, undefined);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("daemon status exposes an ahead projection cache without letting rebuild discard it", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-ahead-projection-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "ahead-projection");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId: "ahead-projection", userRoot, createConvenienceLinks: false });
  const event = { ...lifecycleFixture().events[0]!, workspaceRevision: 5 },
    headlessStore = {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
    projection = makeTaskProjection({ rootDir, eventStore: headlessStore });
  projection.apply(event, taskLifecycleWritePlan(event));
  projection.close();
  const retained = readFileSync(projection.path);
  const host = await openSignedInHost({ daemonId: "ahead-projection", userRoot });
  await host.attachmentsSettled();
  try {
    const unavailable = host.status().repos.find((repo) => repo.repoId === "ahead-projection")!;
    assert.equal(unavailable.state, "unavailable");
    assert.equal(unavailable.causeClass, "data-shape", JSON.stringify(unavailable));
    assert.match(
      String(unavailable.lastError),
      /projection cache through revision 5 cannot be discarded: event stream head is 1 and revisions 2-5 are not continuously readable/u,
    );
    const rebuild = await host.run("ahead-projection", { kind: "projection-rebuild" }, auth);
    assert.equal(rebuild.code, "repo_unavailable");
    assert.deepEqual(rebuild.diagnostic, { kind: "failure", code: "repo_unavailable" });
    assert.deepEqual(readFileSync(projection.path), retained);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("daemon attach heals a same-revision cache that pins another ledger's digest", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-host-identity-rebuild-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  rosterRepo(rootDir, "identity-rebuild");
  registerDaemonRepo({ canonicalRoot: rootDir, repoId: "identity-rebuild", userRoot, createConvenienceLinks: false });
  const cache = defaultLifecycleTaskProjectionPath(rootDir),
    cacheStore = makeTaskEventStore({ repoId: "identity-rebuild", rootDir, mutable: false }),
    scan = makeTaskProjection({ rootDir, eventStore: cacheStore });
  try {
    scan.catchUp?.();
  } finally {
    scan.close();
    await cacheStore.drain();
  }
  const databasePath = sqliteLedgerPath(rootDir, 3),
    ledger = new DatabaseSync(databasePath, { readOnly: true }),
    head = ledger.prepare("SELECT digest FROM event WHERE revision=1").get() as { readonly digest: string };
  ledger.close();
  const pinned = new DatabaseSync(cache, { readOnly: true }),
    scanned = pinned.prepare("SELECT scanned_revision, head_digest FROM projection_meta WHERE singleton=1").get() as {
      readonly scanned_revision: number;
      readonly head_digest: string;
    };
  pinned.close();
  assert.equal(scanned.scanned_revision, 1);
  assert.equal(scanned.head_digest, head.digest);
  // A restored snapshot produces a cache that pins another history's digest at the ledger's own
  // revision. The attach must not refuse this discardable shape: it rebuilds the cache and the
  // repair command named by the mismatch message stays reachable.
  const foreign = new DatabaseSync(cache);
  foreign.prepare("UPDATE projection_meta SET head_digest=? WHERE singleton=1").run(`sha256:${"aa".repeat(32)}`);
  foreign.close();
  const host = await openSignedInHost({ daemonId: "identity-rebuild", userRoot });
  await host.attachmentsSettled();
  try {
    const attached = host.status().repos.find((repo) => repo.repoId === "identity-rebuild")!;
    assert.equal(attached.state, "attached", JSON.stringify(attached));
    const healed = new DatabaseSync(cache, { readOnly: true, timeout: 5000 }),
      rePinned = healed.prepare("SELECT head_digest FROM projection_meta WHERE singleton=1").get() as {
        readonly head_digest: string;
      };
    healed.close();
    assert.equal(rePinned.head_digest, head.digest);
    const rebuild = await host.run("identity-rebuild", { kind: "projection-rebuild" }, auth);
    assert.equal(rebuild.outcome, "applied", JSON.stringify(rebuild));
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("a host-rejected action keeps its coded message as the receipt explanation", () => {
  const message = "CI receipt cannot support completion: evidence executionId is not the current execution.",
    receipt = rejectHostAction({ kind: "task-complete", taskId: "task-1" } as RepoTaskAction, "invalid_proof", message);
  assert.equal(receipt.code, "invalid_proof");
  assert.equal(receipt.rejectionExplanation, message);
  assert.deepEqual(receipt.diagnostic, { kind: "failure", code: "invalid_proof" });
});

test("a host-rejected preset run keeps its coded message as the receipt explanation", () => {
  const message = "Repository repository-a is still warming up.",
    receipt = rejectPresetRun("run-1", "repo_warming", message);
  assert.equal(receipt.code, "repo_warming");
  assert.equal(receipt.rejectionExplanation, message);
});

test("local system binding identifies the socket owner without repository authority", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-daemon-binding-fallback-"));
  try {
    const binding = localSystemBinding(rootDir),
      ownerUid = process.getuid?.() ?? 0;
    assert.equal(binding.source, "local");
    assert.equal(binding.authorizationBindingMode, undefined);
    assert.equal(binding.daemonSocketOwner, true);
    assert.equal(binding.identityAuthorization, undefined);
    assert.equal(binding.actor.principal.personId, `local-user-${ownerUid}`);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("Windows socket-owner identity does not install repository authorization", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-daemon-binding-win32-")),
    originalGetuid = Object.getOwnPropertyDescriptor(process, "getuid"),
    originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "getuid", { configurable: true, value: undefined });
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    const binding = localSystemBinding(rootDir);
    assert.equal(binding.actor.principal.personId, "local-user-0");
    assert.equal(binding.source, "local");
    assert.equal(binding.authorizationBindingMode, undefined);
    assert.equal(binding.daemonSocketOwner, true);
    assert.equal(binding.identityAuthorization, undefined);
  } finally {
    if (originalGetuid === undefined) delete process.getuid;
    else Object.defineProperty(process, "getuid", originalGetuid);
    if (originalPlatform === undefined) delete process.platform;
    else Object.defineProperty(process, "platform", originalPlatform);
    removeTempRepository(rootDir);
  }
});

function systemRow(host: Awaited<ReturnType<typeof openDaemonHost>>, repoId: string): Record<string, unknown> {
  const system = host.system(auth) as { readonly repos: readonly Record<string, unknown>[] };
  const row = system.repos.find((repo) => repo.repoId === repoId);
  assert.ok(row, `gui-system-status must list ${repoId}`);
  return row;
}
async function waitForRepoMaterialization(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  repoId: string,
  state: "ok" | "retrying" | "failed",
): Promise<RepoCellStatus> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const row = host.status().repos.find((repo) => repo.repoId === repoId);
    if (row?.materialization?.state === state) return row;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`repo ${repoId} materialization did not reach ${state}`);
}

async function openSignedInHost(input: Parameters<typeof openDaemonHost>[0]) {
  signInPolicyTestUser(
    input.userRoot!,
    "writer",
    readDaemonRegistry({ userRoot: input.userRoot }).repos.map((repo) => repo.repoId),
    "admin",
  );
  for (const repo of readDaemonRegistry({ userRoot: input.userRoot }).repos)
    if (repo.canonicalRoot !== null)
      signInAt(input.userRoot!, "writer", ["access-admin"], undefined, repo.canonicalRoot);
  return openDaemonHost(input);
}
