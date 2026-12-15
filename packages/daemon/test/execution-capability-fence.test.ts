// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { submissionDigest } from "@harness-anything/kernel";
import { advancePersistentWriterEpochFloor } from "@harness-anything/storage";
import { openDaemonWriterEpochs } from "../src/daemon-host/daemon-host-writer-epoch.ts";
import {
  createCenterNodePrincipals,
  openCenterRelocationEpochs,
} from "../src/daemon-host/fleet/center-listener-relocation.ts";
import { activeTaskClaimFence, requireCurrentExecutionScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { executionLifecycle, principal } from "./runtime-execution-credential.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("write commit boundary rejects unexpired fenced capability tokens after claimFence preemption, writerEpoch advance, or policyEpoch revocation", () => {
  const actor = {
    principal: { personId: "person-worker" },
    executor: { kind: "agent" as const, id: "runtime-session:runtime-worker" },
  };
  let leaseExecutionId = "execution-worker";
  const boundFence = activeTaskClaimFence({ phase: "held", executionId: leaseExecutionId, actor })!;
  const fencedPrincipal = {
    ...principal(),
    claimFence: boundFence,
    writerEpoch: 11,
    policyEpoch: 3,
  };
  const projection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "live",
      outcome: null,
      taskBindings: [{ taskId: fencedPrincipal.taskId, executionId: fencedPrincipal.executionId }],
    }),
    readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: fencedPrincipal.dispatchId } }),
    currentLease: () => ({ phase: "held", actor, executionId: leaseExecutionId, source: "local" }),
  } as never;
  const baseInput = {
    action: { kind: "task-progress-append", taskId: fencedPrincipal.taskId },
    binding: { executionPrincipal: fencedPrincipal, actor, source: "local" as const, writerEpoch: 11 },
    projection,
    now: new Date().toISOString(),
    currentPolicyEpoch: 3,
  };

  // Matching fences succeed.
  assert.doesNotThrow(() => requireCurrentExecutionScope(baseInput));

  // Lease preempted by another execution/worker -> immediate fence-mismatch rejection.
  leaseExecutionId = "execution-preempted";
  assert.throws(
    () => requireCurrentExecutionScope(baseInput),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );
  leaseExecutionId = "execution-worker";

  // Writer epoch advanced -> immediate fence-mismatch rejection.
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, binding: { ...baseInput.binding, writerEpoch: 12 } }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    },
  );

  // Revocation/policy epoch advanced -> immediate revoked rejection.
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, currentPolicyEpoch: 4 }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "revoked");
      return true;
    },
  );

  // Terminal dispatch (canWrite=false) with released lease (null) rejects with dispatch scope,
  // preserving terminal scope refusal ahead of active-lease fence mismatch.
  const terminalProjection = {
    ...projection,
    readDispatchLifecycle() {
      return {
        status: "ready" as const,
        rows: [
          {
            attempt: { phase: "closed", outcome: "succeeded" },
            policy: { canWrite: false, canPublish: false, attemptSettled: true },
          },
        ],
      };
    },
    currentLease: () => null,
  } as never;
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, projection: terminalProjection }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "scope");
      assert.match(err.message, /^Execution request is outside its dispatch scope\./u);
      return true;
    },
  );
});

test("same-center writerEpoch continuity floor admits in-flight active tokens while rejecting switchover, future, invalid, and other fence violations", () => {
  const actor = {
    principal: { personId: "person-worker" },
    executor: { kind: "agent" as const, id: "runtime-session:runtime-worker" },
  };
  let leaseExecutionId = "execution-worker";
  const boundFence = activeTaskClaimFence({ phase: "held", executionId: leaseExecutionId, actor })!;
  const inFlightPrincipal = {
    ...principal(),
    claimFence: boundFence,
    writerEpoch: 95,
    policyEpoch: 3,
  };
  const projection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "live",
      outcome: null,
      taskBindings: [{ taskId: inFlightPrincipal.taskId, executionId: inFlightPrincipal.executionId }],
    }),
    readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: inFlightPrincipal.dispatchId } }),
    currentLease: () => ({ phase: "held", actor, executionId: leaseExecutionId, source: "local" }),
  } as never;
  const sameCenterFence = {
    schema: "harness-writer-epoch-fence/v1" as const,
    stateRoot: "/tmp/state",
    repoId: "repo-1",
    epoch: 96,
    holderId: "local-daemon:default:96",
    continuityFloorEpoch: 1,
  };
  const now = new Date().toISOString();
  const baseInput = {
    action: { kind: "task-progress-append", taskId: inFlightPrincipal.taskId },
    binding: {
      executionPrincipal: inFlightPrincipal,
      actor,
      source: "local" as const,
      writerEpoch: 96,
      writerEpochFence: sameCenterFence,
    },
    projection,
    now,
    currentPolicyEpoch: 3,
  };

  // Same-center hot upgrade restart (95 -> 96, continuityFloorEpoch = 1): in-flight active token succeeds.
  assert.doesNotThrow(() => requireCurrentExecutionScope(baseInput));

  // Multiple same-center restarts (95 -> 98, continuityFloorEpoch = 95) and fence-only binding also succeed.
  assert.doesNotThrow(() =>
    requireCurrentExecutionScope({
      ...baseInput,
      binding: {
        executionPrincipal: inFlightPrincipal,
        actor,
        source: "local" as const,
        writerEpochFence: { ...sameCenterFence, epoch: 98, continuityFloorEpoch: 95 },
      },
    }),
  );

  const assertFenceMismatch = (run: () => void) =>
    assert.throws(run, (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    });

  // Negative 1: Center switchover / retireCurrent / advancePersistentWriterEpochFloor advances floor to 96 -> 95 rejected.
  assertFenceMismatch(() =>
    requireCurrentExecutionScope({
      ...baseInput,
      binding: {
        ...baseInput.binding,
        writerEpochFence: { ...sameCenterFence, continuityFloorEpoch: 96 },
      },
    }),
  );

  // Negative 2: Future epoch (97 > 96) rejected even within continuity mode.
  assertFenceMismatch(() =>
    requireCurrentExecutionScope({
      ...baseInput,
      binding: {
        ...baseInput.binding,
        executionPrincipal: { ...inFlightPrincipal, writerEpoch: 97 },
      },
    }),
  );

  // Negative 3: Invalid continuityFloorEpoch (> epoch, 0, negative, non-integer) rejected fail-closed.
  for (const invalidFloor of [97, 0, -1, 1.5, Number.NaN]) {
    assertFenceMismatch(() =>
      requireCurrentExecutionScope({
        ...baseInput,
        binding: {
          ...baseInput.binding,
          writerEpochFence: { ...sameCenterFence, continuityFloorEpoch: invalidFloor },
        },
      }),
    );
  }

  // Negative 4a: Missing continuityFloorEpoch keeps strict equality (95 !== 96 -> fence-mismatch).
  assertFenceMismatch(() =>
    requireCurrentExecutionScope({
      ...baseInput,
      binding: {
        ...baseInput.binding,
        writerEpochFence: {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot: "/tmp/state",
          repoId: "repo-1",
          epoch: 96,
          holderId: "local-daemon:default:96",
        },
      },
    }),
  );

  // Negative 4b: Explicit currentWriterEpoch override keeps strict equality even when continuityFloorEpoch is present.
  assertFenceMismatch(() =>
    requireCurrentExecutionScope({
      ...baseInput,
      currentWriterEpoch: 96,
    }),
  );

  // Negative 5a: claimFence preemption still rejected after same-center restart.
  leaseExecutionId = "execution-preempted";
  assertFenceMismatch(() => requireCurrentExecutionScope(baseInput));
  leaseExecutionId = "execution-worker";

  // Negative 5b: policyEpoch revocation still rejected after same-center restart.
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, currentPolicyEpoch: 4 }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "revoked");
      return true;
    },
  );

  // Negative 5c: expired token still rejected after same-center restart.
  assert.throws(
    () =>
      requireCurrentExecutionScope({
        ...baseInput,
        now: new Date(Date.parse(inFlightPrincipal.expiresAt) + 1_000).toISOString(),
      }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "expired");
      return true;
    },
  );

  // Negative 5d: terminal dispatch (canWrite === false) still rejected after same-center restart.
  const terminalProjection = {
    ...projection,
    readDispatchLifecycle() {
      return {
        status: "ready" as const,
        rows: [
          {
            attempt: { phase: "closed", outcome: "succeeded" },
            policy: { canWrite: false, canPublish: false, attemptSettled: true },
          },
        ],
      };
    },
    currentLease: () => null,
  } as never;
  assert.throws(
    () => requireCurrentExecutionScope({ ...baseInput, projection: terminalProjection }),
    (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "scope");
      return true;
    },
  );
});

test("local daemon and Fleet TLS writerAuth propagate continuityFloorEpoch for in-flight reviewer registration across same-center restart and reject after switchover", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-continuity-dual-channel-")),
    stateRoot = path.join(userRoot, "fleet"),
    repoId = "repo-dual";
  t.after(() => removeTempRepository(userRoot));

  const submission = {} as Parameters<typeof submissionDigest>[0],
    packagePath = "tasks/task-review-continuity",
    reviewerSource = { kind: "node" as const, nodeId: "edge-macbook" },
    reviewerActor = {
      principal: { personId: "person-reviewer" },
      executor: { kind: "agent" as const, id: "runtime-session:runtime-reviewer" },
    },
    reviewerAction = {
      kind: "task-review-execution",
      taskId: "task-review-1",
      executionId: "exe-review-1",
      reviewId: "review-dispatch-reviewer",
      fromFile: path.resolve("harness", `${packagePath}/artifacts/reports/dispatch-reviewer.json`),
    },
    reviewerProjection = {
      readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
        return executionLifecycle(this, query);
      },
      read: () => ({ packagePath, snapshot: { executions: [{ executionId: "exe-review-1", submission }] } }),
      readRuntimeSession: () => ({
        liveness: "live",
        outcome: null,
        taskBindings: [{ taskId: "task-review-1", executionId: "exe-review-1" }],
      }),
      readRuntimeDispatch: () => ({
        actor: reviewerActor,
        source: reviewerSource,
        payload: {
          dispatchId: "dispatch-reviewer",
          role: "reviewer",
          reviewTarget: {
            kind: "task",
            taskId: "task-review-1",
            executionId: "exe-review-1",
            digest: submissionDigest(submission),
          },
        },
      }),
      currentLease: () => null,
    } as never,
    now = new Date().toISOString();

  // 1. Pre-restart daemon acquires epoch 1 (simulating dispatch issuance before hot upgrade).
  const firstDaemon = openDaemonWriterEpochs({ userRoot, daemonId: "default", now: () => now });
  const initialFence = firstDaemon.writerEpochFence(repoId);
  assert.equal(initialFence.epoch, 1);
  assert.equal(initialFence.continuityFloorEpoch, 1);
  firstDaemon.closeDaemonWriterEpoch();

  const reviewerPrincipal = {
    ...principal(),
    personId: "person-reviewer",
    repoId,
    runtimeSessionId: "runtime-reviewer",
    dispatchId: "dispatch-reviewer",
    taskId: "task-review-1",
    executionId: "exe-review-1",
    role: "reviewer" as const,
    source: reviewerSource,
    writerEpoch: initialFence.epoch,
  };

  // 2. Local Unix socket channel: same-center restart acquires epoch 2 with continuityFloorEpoch = 1.
  const restartedDaemon = openDaemonWriterEpochs({ userRoot, daemonId: "default", now: () => now });
  try {
    const restartedFence = restartedDaemon.writerEpochFence(repoId);
    assert.equal(restartedFence.epoch, 2);
    assert.equal(restartedFence.continuityFloorEpoch, 1);
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({
        action: reviewerAction,
        binding: {
          executionPrincipal: reviewerPrincipal,
          actor: reviewerActor,
          source: reviewerSource,
          writerEpoch: restartedFence.epoch,
          writerEpochFence: restartedFence,
        },
        projection: reviewerProjection,
        now,
      }),
    );
  } finally {
    restartedDaemon.closeDaemonWriterEpoch();
  }

  // 3. Remote Edge Fleet TLS channel: center restart acquires epoch 3 with continuityFloorEpoch = 1.
  const centerOptions = {
    stateRoot,
    writerEpochStateRoot: stateRoot,
    writerId: "center-tls-3",
    nodeOwner: async () => "person-reviewer",
    verifyHuman: async () => ({
      transportKind: "fleet-tls" as const,
      oidcPrincipal: {
        authority: "https://id.invalid",
        provider: "builtin" as const,
        personId: "person-reviewer",
        accessToken: "tok",
        expiresAt: Date.now() + 60_000,
      },
    }),
    authenticateExecutionPrincipal: async () => reviewerPrincipal,
    host: { status: () => ({ repos: [] }), settleMaterialization: async () => undefined },
  } as never;
  const centerEpochs = openCenterRelocationEpochs(centerOptions, null, () => now);
  try {
    const principals = createCenterNodePrincipals({
      options: centerOptions,
      nodeGate: { assertOpen: () => undefined } as never,
      writerEpoch: centerEpochs.writerEpoch,
      ownedEpochFor: centerEpochs.ownedEpochFor,
    });
    const fleetAuth = await principals.writerAuth(
      { nodeId: "edge-macbook", repoId, accessToken: "tok" },
      "tok",
      "exec-cred",
    );
    assert.equal(fleetAuth.writerEpoch, 3);
    assert.equal(fleetAuth.writerEpochFence.continuityFloorEpoch, 1);
    assert.doesNotThrow(() =>
      requireCurrentExecutionScope({
        action: reviewerAction,
        binding: {
          executionPrincipal: fleetAuth.executionPrincipal,
          actor: reviewerActor,
          source: reviewerSource,
          writerEpoch: fleetAuth.writerEpoch,
          writerEpochFence: fleetAuth.writerEpochFence,
        },
        projection: reviewerProjection,
        now,
      }),
    );
  } finally {
    await centerEpochs.drainAndCloseWriterEpochs();
  }

  // 4. Center switchover floor advance: Fleet TLS writerAuth gets floor === epoch -> pre-switchover epoch 1 rejected.
  advancePersistentWriterEpochFloor({ stateRoot, repoId, minimumEpoch: 10, now: () => now });
  const switchedEpochs = openCenterRelocationEpochs(
    { ...centerOptions, writerId: "center-tls-switched" } as never,
    null,
    () => now,
  );
  try {
    const principals = createCenterNodePrincipals({
      options: { ...centerOptions, writerId: "center-tls-switched" } as never,
      nodeGate: { assertOpen: () => undefined } as never,
      writerEpoch: switchedEpochs.writerEpoch,
      ownedEpochFor: switchedEpochs.ownedEpochFor,
    });
    const switchedAuth = await principals.writerAuth(
      { nodeId: "edge-macbook", repoId, accessToken: "tok" },
      "tok",
      "exec-cred",
    );
    assert.equal(switchedAuth.writerEpoch, 11);
    assert.equal(switchedAuth.writerEpochFence.continuityFloorEpoch, 11);
    assert.throws(
      () =>
        requireCurrentExecutionScope({
          action: reviewerAction,
          binding: {
            executionPrincipal: switchedAuth.executionPrincipal,
            actor: reviewerActor,
            source: reviewerSource,
            writerEpoch: switchedAuth.writerEpoch,
            writerEpochFence: switchedAuth.writerEpochFence,
          },
          projection: reviewerProjection,
          now,
        }),
      (error: unknown) => {
        const err = error as Error & { code?: string; executionRejectionReason?: string };
        assert.equal(err.code, "execution_credential_rejected");
        assert.equal(err.executionRejectionReason, "fence-mismatch");
        return true;
      },
    );
  } finally {
    await switchedEpochs.drainAndCloseWriterEpochs();
  }
});

test("mixed-version N <-> N-1 boundaries reject pre-boundary credentials with fence-mismatch while preserving first-upgrade active epoch continuity", (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-continuity-mixed-scope-")),
    dbDir = path.join(userRoot, "fleet", "writer-epochs"),
    repoId = "repo-mixed-scope",
    dbPath = path.join(dbDir, `${repoId}.sqlite`);
  t.after(() => removeTempRepository(userRoot));

  const actor = {
    principal: { personId: "person-worker" },
    executor: { kind: "agent" as const, id: "runtime-session:runtime-worker" },
  };
  const boundFence = activeTaskClaimFence({ phase: "held", executionId: "execution-worker", actor })!;
  const projection = {
    readDispatchLifecycle(query: Parameters<typeof executionLifecycle>[1]) {
      return executionLifecycle(this, query);
    },
    readRuntimeSession: () => ({
      liveness: "live",
      outcome: null,
      taskBindings: [{ taskId: "task-1", executionId: "execution-worker" }],
    }),
    readRuntimeDispatch: () => ({ actor, source: "local", payload: { dispatchId: "dispatch-1" } }),
    currentLease: () => ({ phase: "held", actor, executionId: "execution-worker", source: "local" }),
  } as never;
  const now = new Date().toISOString();
  const checkEpoch = (
    fence: ReturnType<ReturnType<typeof openDaemonWriterEpochs>["writerEpochFence"]>,
    epoch: number,
  ) =>
    requireCurrentExecutionScope({
      action: { kind: "task-progress-append", taskId: "task-1" },
      binding: {
        executionPrincipal: {
          ...principal(),
          taskId: "task-1",
          executionId: "execution-worker",
          dispatchId: "dispatch-1",
          claimFence: boundFence,
          writerEpoch: epoch,
          policyEpoch: 3,
        },
        actor,
        source: "local" as const,
        writerEpoch: fence.epoch,
        writerEpochFence: fence,
      },
      projection,
      now,
      currentPolicyEpoch: 3,
    });
  const assertFenceMismatch = (run: () => void) =>
    assert.throws(run, (error: unknown) => {
      const err = error as Error & { code?: string; executionRejectionReason?: string };
      assert.equal(err.code, "execution_credential_rejected");
      assert.equal(err.executionRejectionReason, "fence-mismatch");
      return true;
    });

  // 1. Pre-upgrade N-1 SQLite DB at epoch 96 (no continuity columns): first N upgrade 96 -> 97.
  mkdirSync(dbDir, { recursive: true });
  const preUpgrade = new DatabaseSync(dbPath);
  try {
    preUpgrade.exec(`
      CREATE TABLE writer_epoch_history (
        repo_id TEXT NOT NULL,
        epoch INTEGER NOT NULL CHECK(epoch > 0),
        PRIMARY KEY(repo_id, epoch)
      ) STRICT;
      CREATE TABLE writer_epochs (
        repo_id TEXT PRIMARY KEY,
        holder_id TEXT NOT NULL CHECK(length(holder_id) > 0),
        epoch INTEGER NOT NULL CHECK(epoch > 0),
        version INTEGER NOT NULL CHECK(version > 0),
        issued_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO writer_epoch_history(repo_id, epoch) VALUES ('repo-mixed-scope', 96);
      INSERT INTO writer_epochs(repo_id, holder_id, epoch, version, issued_at)
        VALUES ('repo-mixed-scope', 'n-minus-1-96', 96, 96, '2026-12-15T10:00:00.000Z');
    `);
  } finally {
    preUpgrade.close();
  }

  const firstN = openDaemonWriterEpochs({ userRoot, daemonId: "default", now: () => now });
  const fence97 = firstN.writerEpochFence(repoId);
  assert.equal(fence97.epoch, 97);
  assert.equal(fence97.continuityFloorEpoch, 96);
  assert.doesNotThrow(() => checkEpoch(fence97, 96));
  assertFenceMismatch(() => checkEpoch(fence97, 95));
  firstN.closeDaemonWriterEpoch();

  // 2. Roll back to N-1: N-1 acquires higher observed epoch (120 -> 121) without updating continuity columns.
  const legacyDb = new DatabaseSync(dbPath);
  try {
    legacyDb.prepare("INSERT INTO writer_epoch_history(repo_id, epoch) VALUES (?, ?)").run(repoId, 121);
    legacyDb
      .prepare(
        "INSERT INTO writer_epochs(repo_id, holder_id, epoch, version, issued_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(repo_id) DO UPDATE SET holder_id=excluded.holder_id, epoch=excluded.epoch, " +
          "version=excluded.version, issued_at=excluded.issued_at",
      )
      .run(repoId, "n-minus-1-121", 121, 98, "2026-12-15T11:00:00.000Z");
  } finally {
    legacyDb.close();
  }

  // 3. Upgrade back to N (121 -> 122): pre-boundary epochs (96, 97, 120) MUST get fence-mismatch; 121 passes.
  const secondN = openDaemonWriterEpochs({ userRoot, daemonId: "default", now: () => now });
  try {
    const fence122 = secondN.writerEpochFence(repoId);
    assert.equal(fence122.epoch, 122);
    assert.equal(fence122.continuityFloorEpoch, 121);
    assertFenceMismatch(() => checkEpoch(fence122, 96));
    assertFenceMismatch(() => checkEpoch(fence122, 97));
    assertFenceMismatch(() => checkEpoch(fence122, 120));
    assert.doesNotThrow(() => checkEpoch(fence122, 121));
  } finally {
    secondN.closeDaemonWriterEpoch();
  }

  // 4. Roll back to N-1: N-1 retireCurrent (DELETE) + N-1 acquire (INSERT without continuity columns) -> epoch 123.
  const legacyDb2 = new DatabaseSync(dbPath);
  try {
    legacyDb2.prepare("DELETE FROM writer_epochs WHERE repo_id=?").run(repoId);
    legacyDb2.prepare("INSERT INTO writer_epoch_history(repo_id, epoch) VALUES (?, ?)").run(repoId, 123);
    legacyDb2
      .prepare("INSERT INTO writer_epochs(repo_id, holder_id, epoch, version, issued_at) VALUES (?, ?, ?, ?, ?)")
      .run(repoId, "n-minus-1-123", 123, 123, "2026-12-15T11:05:00.000Z");
  } finally {
    legacyDb2.close();
  }

  // 5. Upgrade back to N (123 -> 124): pre-retire epoch 122 gets fence-mismatch; post-retire 123 passes.
  const thirdN = openDaemonWriterEpochs({ userRoot, daemonId: "default", now: () => now });
  try {
    const fence124 = thirdN.writerEpochFence(repoId);
    assert.equal(fence124.epoch, 124);
    assert.equal(fence124.continuityFloorEpoch, 123);
    assertFenceMismatch(() => checkEpoch(fence124, 122));
    assert.doesNotThrow(() => checkEpoch(fence124, 123));
  } finally {
    thirdN.closeDaemonWriterEpoch();
  }
});
