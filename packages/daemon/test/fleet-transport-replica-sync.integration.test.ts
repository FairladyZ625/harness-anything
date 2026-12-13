// harness-test-tier: integration
// The resident sync owner (runFleetReplicaSync) against a real center: a login completed between
// retries is used on the next attempt without restarting the sync, and the owner then follows
// center commits with no read request, notifying onConfirmed. The old file's transfer machinery
// (session pool, ack store, snapshot/delta framing) retired with the cut stack (dec_9284BD61);
// resume, takeover and stop semantics live in fleet-replica-resident-stream.integration.test.ts.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { readFleetRepositoryMetadataClient } from "../src/daemon-host/fleet/peer.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { runFleetReplicaSync, wakeFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { createConfirmedMirrorCutCache } from "../src/daemon-host/fleet-edge-mirror.ts";
import { openRuntimeRecoveryWatch, runReplicaConfirmedRound } from "../src/daemon-host/runtime-recovery-watch.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForState } from "./fleet-replication.fixture.ts";

const nodeId = "node-one",
  repoId = "lease-repo";

test(
  "a login completed before the next retry is used without restarting, then commits follow",
  { timeout: 120_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t);
    t.after(() => f.close());
    const viewRoot = path.join(f.root, "retry-view"),
      viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId),
      applied = () => readReplicaGeneration(viewDir)?.metadata.position.sequence ?? -1,
      controller = new AbortController(),
      failures: unknown[] = [];
    let attempts = 0,
      confirmations = 0;
    // The token resolves per attempt, so a session approved after the first failed attempt rides
    // the retry loop without tearing the resident sync down.
    const readAccessToken = async (): Promise<string | undefined> => {
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error("authentication_required"), { code: "authentication_required" });
      return await f.owners.readAccessToken(nodeId)();
    };
    const running = runFleetReplicaSync({
      ...f.peer(nodeId),
      readAccessToken,
      viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onConfirmed: () => {
        confirmations += 1;
      },
      onFailure: (error) => failures.push(error),
    });
    t.after(async () => {
      controller.abort();
      await running;
    });
    const head = async () => (await readFleetRepositoryMetadataClient(f.peer(nodeId))).replicationSequence;
    const initial = await head();
    await waitForState(() => applied() >= initial, "the retried attempt to install the replica", 60_000);
    assert.equal(failures.length, 1, "exactly the first attempt failed");
    assert.match(String(failures[0]), /authentication_required/u);
    const created = await f.command(nodeId, { kind: "task-create", taskId: "task-login-retry", title: "Retry" });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const next = await head();
    assert.ok(next > initial, "the command moved the center head");
    await waitForState(() => applied() >= next, "the resident sync to follow the commit", 60_000);
    await waitForState(() => confirmations > 0, "onConfirmed after applied commits");
    assert.equal(attempts, 2, "one retry, then one resident session for every later commit");
  },
);

test(
  "P13.1: authentication_required stops immediate confirm retries at 0, same-cut short-circuits repeat materialization, auth recovery completes without re-materializing, new commits re-materialize, and transient reconcile retry skips materialization",
  { timeout: 120_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t);
    t.after(() => f.close());

    // Case 1-4: real center stream + confirmed-mirror-cut short-circuit + auth failure -> repeat same cut -> auth recovery -> new commit.
    const authViewRoot = path.join(f.root, "auth-confirm-view"),
      authWorkspaceRoot = path.join(f.root, "auth-confirm-workspace"),
      authController = new AbortController(),
      authFailures: unknown[] = [],
      confirmedCuts = createConfirmedMirrorCutCache(),
      watch = openRuntimeRecoveryWatch();
    mkdirSync(authWorkspaceRoot, { recursive: true });
    let authLoggedIn = false,
      authMaterializeCalls = 0,
      authReconcileCalls = 0,
      authTriggerCalls = 0,
      authConfirmedSuccesses = 0;
    const authRunning = runFleetReplicaSync({
      ...f.peer(nodeId),
      readAccessToken: f.owners.readAccessToken(nodeId),
      viewRoot: authViewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: authController.signal,
      onConfirmed: async (changedPaths, _signal, meta) => {
        const cutTarget = { repoId, viewRoot: authViewRoot, workspaceRoot: authWorkspaceRoot, viewId: nodeId };
        await runReplicaConfirmedRound({
          progress: meta?.progress,
          materialize: async () => {
            const latched = watch.confirmFailure(repoId),
              latchedMirror =
                latched !== null && (latched.stage === undefined || latched.stage === "materialize") ? latched : null;
            if (
              latchedMirror === null &&
              confirmedCuts.matchesCut({ ...cutTarget, changedPaths, samePosition: meta?.samePosition })
            )
              return;
            const before = confirmedCuts.snapshot(cutTarget);
            authMaterializeCalls += 1;
            const after = confirmedCuts.snapshot(cutTarget);
            confirmedCuts.recordApplied(repoId, before, after, {
              outcome: "applied",
              toRevision: after?.revision ?? 0,
              dirtyPaths: [],
            });
          },
          observeConfirm: (failure) => watch.observeConfirm(repoId, failure, "2026-12-13T10:00:00.000Z"),
          reconcile: async () => {
            authReconcileCalls += 1;
            if (!authLoggedIn) throw Object.assign(new Error("Sign in first."), { code: "authentication_required" });
          },
          observeRecovery: () => undefined,
          triggers:
            meta?.heartbeatOnly === true
              ? []
              : [
                  async () => {
                    authTriggerCalls += 1;
                  },
                ],
        });
        authConfirmedSuccesses += 1;
      },
      onConfirmedFailure: (error) => authFailures.push(error),
    });
    t.after(async () => {
      authController.abort();
      await authRunning;
    });
    await waitForState(() => authFailures.length >= 1, "authentication_required confirm failure reported", 60_000);
    assert.equal(
      authMaterializeCalls,
      1,
      "materialize must run once, never 3x on authentication_required or same-cut repeat",
    );
    assert.equal(
      authReconcileCalls <= 2,
      true,
      `authentication_required must execute 0 immediate retries per round (saw ${authReconcileCalls} across initial+progress)`,
    );
    assert.equal(
      authFailures.length,
      1,
      "authentication_required must surface once and stay deduplicated, not success ACK",
    );
    assert.equal((authFailures[0] as { code?: string }).code, "authentication_required");
    assert.equal(authConfirmedSuccesses, 0, "authentication_required must never masquerade as confirmed success");
    assert.equal(watch.confirmFailure(repoId)?.stage, "reconcile");

    // Auth recovers while cut stays fixed, then a new commit advances the cut -> confirm succeeds and new cut re-materializes.
    const reconcileBeforeRecovery = authReconcileCalls,
      triggersBeforeRecovery = authTriggerCalls;
    authLoggedIn = true;
    // Wait for either the next keepalive on the same cut or trigger a real commit after verifying same-cut recovery.
    // First verify same-cut short-circuit directly while still at the exact same revision:
    assert.equal(
      confirmedCuts.matchesCut({
        repoId,
        viewRoot: authViewRoot,
        workspaceRoot: authWorkspaceRoot,
        viewId: nodeId,
        changedPaths: [],
        samePosition: true,
      }),
      true,
      "same cut remains short-circuited before auth recovery or new commits",
    );
    // Re-run a confirmation round at the same cut after auth recovers (simulating keepalive recovery):
    const recoveredBeforeCommit = authMaterializeCalls;
    await runReplicaConfirmedRound({
      materialize: async () => {
        const cutTarget = { repoId, viewRoot: authViewRoot, workspaceRoot: authWorkspaceRoot, viewId: nodeId };
        if (confirmedCuts.matchesCut({ ...cutTarget, changedPaths: [], samePosition: true })) return;
        authMaterializeCalls += 1;
      },
      observeConfirm: (failure) => watch.observeConfirm(repoId, failure, "2026-12-13T10:01:00.000Z"),
      reconcile: async () => {
        authReconcileCalls += 1;
      },
      observeRecovery: () => undefined,
      triggers: [
        async () => {
          authTriggerCalls += 1;
        },
      ],
    });
    assert.equal(authMaterializeCalls, recoveredBeforeCommit, "auth recovery on same cut skips repeat materialization");
    assert.ok(authReconcileCalls > reconcileBeforeRecovery, "auth recovery runs reconcile");
    assert.ok(authTriggerCalls > triggersBeforeRecovery, "auth recovery runs triggers");
    assert.equal(watch.confirmFailure(repoId), null, "auth recovery clears confirmFailure");

    // Now advance the center to a new revision -> must invalidate short-circuit and re-materialize!
    const created = await f.command(nodeId, { kind: "task-create", taskId: "task-p13-advance", title: "Advance cut" });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForState(
      () => authConfirmedSuccesses >= 1 && authMaterializeCalls >= 2,
      "new revision re-materializes and confirms",
      60_000,
    );
    assert.equal(authMaterializeCalls, 2, "new revision must re-materialize exactly once");
    wakeFleetReplicaSync({ viewRoot: authViewRoot, repoId, nodeId });
    authController.abort();
    await authRunning;

    // Case 5: materialize succeeds, reconcile throws transient ECONNRESET once then recovers -> retry skips materialize.
    const retryViewRoot = path.join(f.root, "transient-confirm-view"),
      retryWorkspaceRoot = path.join(f.root, "transient-confirm-workspace"),
      retryController = new AbortController(),
      retryFailures: unknown[] = [],
      retryConfirmedCuts = createConfirmedMirrorCutCache();
    mkdirSync(retryWorkspaceRoot, { recursive: true });
    let retryMaterializeCalls = 0,
      retryReconcileCalls = 0,
      reconcileAtFirstConfirm = 0,
      retryTriggerCalls = 0,
      retrySucceeded = false;
    const retryRunning = runFleetReplicaSync({
      ...f.peer(nodeId),
      readAccessToken: f.owners.readAccessToken(nodeId),
      viewRoot: retryViewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: retryController.signal,
      onConfirmed: async (changedPaths, _signal, meta) => {
        const cutTarget = { repoId, viewRoot: retryViewRoot, workspaceRoot: retryWorkspaceRoot, viewId: nodeId };
        await runReplicaConfirmedRound({
          progress: meta?.progress,
          materialize: async () => {
            if (retryConfirmedCuts.matchesCut({ ...cutTarget, changedPaths, samePosition: meta?.samePosition })) return;
            const before = retryConfirmedCuts.snapshot(cutTarget);
            retryMaterializeCalls += 1;
            const after = retryConfirmedCuts.snapshot(cutTarget);
            retryConfirmedCuts.recordApplied(repoId, before, after, {
              outcome: "applied",
              toRevision: after?.revision ?? 0,
              dirtyPaths: [],
            });
          },
          reconcile: async () => {
            retryReconcileCalls += 1;
            if (retryReconcileCalls === 1) throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
          },
          observeRecovery: () => undefined,
          triggers:
            meta?.heartbeatOnly === true
              ? []
              : [
                  async () => {
                    retryTriggerCalls += 1;
                  },
                ],
        });
        if (!retrySucceeded) {
          reconcileAtFirstConfirm = retryReconcileCalls;
          retrySucceeded = true;
        }
      },
      onConfirmedFailure: (error) => retryFailures.push(error),
    });
    t.after(async () => {
      retryController.abort();
      await retryRunning;
    });
    await waitForState(() => retrySucceeded, "transient reconcile failure recovers on retry", 60_000);
    retryController.abort();
    await retryRunning;
    assert.equal(retryMaterializeCalls, 1, "transient retry must NOT replay already-succeeded materialization");
    assert.equal(reconcileAtFirstConfirm, 2, "transient reconcile error must retry the unfinished reconcile stage");
    assert.equal(retryTriggerCalls, 1, "already-succeeded trigger must not replay on reconcile retry");
    assert.deepEqual(retryFailures, [], "recovered transient retry must confirm cleanly");
  },
);
