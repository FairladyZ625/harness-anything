// harness-test-tier: integration
// The resident sync owner (runFleetReplicaSync) against a real center: a login completed between
// retries is used on the next attempt without restarting the sync, and the owner then follows
// center commits with no read request, notifying onConfirmed. The old file's transfer machinery
// (session pool, ack store, snapshot/delta framing) retired with the cut stack (dec_9284BD61);
// resume, takeover and stop semantics live in fleet-replica-resident-stream.integration.test.ts.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import test, { type TestContext } from "node:test";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import {
  readFleetReceiptClient,
  readFleetRepositoryMetadataClient,
  runFleetReplicaStream,
  runFleetRuntimeEventClient,
} from "../src/daemon-host/fleet/peer.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { runFleetReplicaSync, wakeFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { createConfirmedMirrorCutCache } from "../src/daemon-host/fleet-edge-mirror.ts";
import { openRuntimeRecoveryWatch, runReplicaConfirmedRound } from "../src/daemon-host/runtime-recovery-watch.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForState } from "./fleet-replication.fixture.ts";
import { writeCachedLocalhostTlsCert } from "./fleet-store.fixture.ts";

const nodeId = "node-one",
  repoId = "lease-repo",
  uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

test("resident replica sync and runtime request correlation share one center", { timeout: 180_000 }, async (suite) => {
  const f = await fleetNodeClaimFixture(suite);

  await suite.test(
    "a login completed before the next retry is used without restarting, then commits follow",
    { timeout: 120_000 },
    async (t) => {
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

  await suite.test(
    "P13.1: authentication_required stops immediate confirm retries at 0, same-cut short-circuits repeat materialization, auth recovery completes without re-materializing, new commits re-materialize, and transient reconcile retry skips materialization",
    { timeout: 120_000 },
    async (t) => {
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
      assert.equal(
        authMaterializeCalls,
        recoveredBeforeCommit,
        "auth recovery on same cut skips repeat materialization",
      );
      assert.ok(authReconcileCalls > reconcileBeforeRecovery, "auth recovery runs reconcile");
      assert.ok(authTriggerCalls > triggersBeforeRecovery, "auth recovery runs triggers");
      assert.equal(watch.confirmFailure(repoId), null, "auth recovery clears confirmFailure");

      // Now advance the center to a new revision -> must invalidate short-circuit and re-materialize!
      const created = await f.command(nodeId, {
        kind: "task-create",
        taskId: "task-p13-advance",
        title: "Advance cut",
      });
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
              if (retryConfirmedCuts.matchesCut({ ...cutTarget, changedPaths, samePosition: meta?.samePosition }))
                return;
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

  await suite.test(
    "a runtime retry returning no_changes preserves the earlier committed receipt",
    { timeout: 60_000 },
    async () => {
      const dispatchKey = "f3-runtime-retry",
        hash = createHash("sha256").update(`lease-repo\0${dispatchKey}`).digest("hex"),
        dispatchId = `dispatch_${hash.slice(0, 24)}`,
        runtimeSessionId = `runtime_${hash.slice(24, 48)}`,
        instanceId = "runtime-instance-f3",
        installationId = "runtime-installation-f3",
        kindId = "codex",
        definitionSnapshot = {
          schema: "agent-definition-snapshot/v1",
          configVersion: 1,
          instanceId,
          installationId,
          kindId,
          providerId: "openai",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription",
        },
        dispatch = await runFleetRuntimeEventClient({
          ...f.peer("node-one"),
          opId: randomUUID(),
          eventType: "runtime_dispatch_requested",
          payload: {
            dispatchId,
            runtimeSessionId,
            instanceId,
            installationId,
            kindId,
            dispatchKey,
            definitionSnapshotRef: "artifact:runtime-definition/f3",
            definitionSnapshot,
          },
          dispatchContext: { role: null, taskId: null, executionId: null },
        });
      assert.equal(dispatch.receipt.outcome, "applied", JSON.stringify(dispatch));

      const frameOpId = randomUUID(),
        payload = {
          runtimeSessionId,
          instanceId,
          installationId,
          kindId,
          definitionSnapshotRef: "artifact:runtime-definition/f3",
          launchGeneration: 1,
          attachable: true,
        },
        options = {
          ...f.peer("node-one"),
          opId: frameOpId,
          eventType: "runtime_session_started",
        } as const;

      const first = await runFleetRuntimeEventClient({ ...options, payload });
      assert.equal(first.receipt.outcome, "applied", JSON.stringify(first));
      const committedOpId = String(first.event?.opId);
      assert.match(committedOpId, uuid);

      // The caller lost the first response and retries the same frame/payload. The reducer returns
      // no_changes with a fresh center id; that id was never appended. The listener must not
      // overwrite the recoverable committed target with it (review F3).
      const retry = await runFleetRuntimeEventClient({ ...options, payload });
      assert.equal(retry.receipt.outcome, "no_changes", JSON.stringify(retry));
      assert.equal(retry.event, null);

      const recovered = await readFleetReceiptClient({ ...f.peer("node-one"), opId: frameOpId });
      assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
      assert.equal(recovered.opId, committedOpId, "the request id still resolves to the committed event");
    },
  );

  // Run last in the shared suite because it overrides f.host.runtimeIngress.
  await suite.test(
    "runtime-event frame opId stays correlation; stored event identity is center-minted per request",
    { timeout: 60_000 },
    async () => {
      const ingressOpIds: string[] = [];
      // Observe the listener -> runtime ingress boundary. A reused frame opId must not become the
      // stored event/command key, or the second event would hit storage dedup/op_conflict before the
      // RuntimeSession reducer can decide its transition.
      Object.defineProperty(f.host, "runtimeIngress", {
        configurable: true,
        value: async (
          _repoId: string,
          action: { readonly opId: string; readonly type: string; readonly payload: JsonObject },
        ) => {
          ingressOpIds.push(action.opId);
          return {
            outcome: "applied",
            opId: action.opId,
            event: { schema: "agent-runtime-event/v1", opId: action.opId, type: action.type, payload: action.payload },
            replicationSequence: null,
          } satisfies JsonObject;
        },
      });
      const frameOpId = randomUUID(),
        payload = { runtimeSessionId: "runtime_correlation", liveness: "live", occurredAt: "2026-11-05T00:00:00.000Z" },
        options = {
          ...f.peer("node-one"),
          opId: frameOpId,
          eventType: "runtime_session_liveness_changed",
        } as const;

      const first = await runFleetRuntimeEventClient({ ...options, payload }),
        second = await runFleetRuntimeEventClient({
          ...options,
          payload: { ...payload, liveness: "stale" },
        });

      assert.equal(ingressOpIds.length, 2);
      assert.deepEqual(ingressOpIds, [String(first.event?.opId), String(second.event?.opId)]);
      assert.notEqual(ingressOpIds[0], ingressOpIds[1], "each ingress request gets a new stored identity");
      for (const opId of ingressOpIds) {
        assert.match(opId, uuid, "the center-minted event identity is a random UUID");
        assert.notEqual(opId, frameOpId, "the caller's frame opId never becomes the stored event identity");
      }
    },
  );
});

test("a replica stopped during token resolution never enters the session handshake", async (t) => {
  await cancellationAt(t, "token");
});

test("a replica stopped while awaiting session.ready releases its connection", { timeout: 10_000 }, async (t) => {
  await cancellationAt(t, "handshake");
});

async function cancellationAt(t: TestContext, phase: "token" | "handshake"): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-replica-handshake-")),
    keyFile = path.join(root, "key.pem"),
    certFile = path.join(root, "cert.pem");
  t.after(() => removeTempRepository(root));
  const { key, cert } = writeCachedLocalhostTlsCert(keyFile, certFile);
  const hello = Promise.withResolvers<"hello">(),
    sockets = new Set<TLSSocket>(),
    server = createServer({ key, cert }, (socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.once("close", () => sockets.delete(socket));
      // Deliberately no session.ready: cancellation must end the stream before this wait.
      socket.once("data", () => hello.resolve("hello"));
    });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let tokenReads = 0;
  let terminalError: unknown;
  const controller = new AbortController(),
    stopped = new Error("fixture replica replaced"),
    running = runFleetReplicaStream({
      hostname: "127.0.0.1",
      port: address.port,
      ca: cert,
      servername: "localhost",
      nodeId: "edge-one",
      credential: "fixture-secret",
      repoId: "handshake-repo",
      viewRoot: path.join(root, "view"),
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      readAccessToken: async () => {
        tokenReads++;
        if (phase === "token") controller.abort(stopped);
        return "fixture-token";
      },
    }).then(
      () => "completed" as const,
      (error: unknown) => {
        terminalError = error;
        return "stopped" as const;
      },
    );
  t.after(async () => {
    controller.abort(stopped);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await running;
  });
  if (phase === "handshake") {
    await hello.promise;
    controller.abort(stopped);
    assert.equal(await running, "stopped");
  } else {
    assert.equal(await Promise.race([running, hello.promise]), "stopped");
  }
  assert.equal(tokenReads, 1, "the stream reached the asynchronous token boundary");
  assert.equal(terminalError, stopped, "cancellation preserves its original reason");
}
