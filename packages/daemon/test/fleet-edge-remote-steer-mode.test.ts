// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  validateCurrentAgentRuntimeEvent,
  type RuntimeSession,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  serializeSchema,
  validateDaemonGuiCommandReceipt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { steerRuntime } from "../src/daemon-host/runtime-spawn-control.ts";
import { createActiveRuntime } from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { readRuntimeSteerVersion } from "../src/daemon-host/runtime-steer-target.ts";
import {
  consumeRemoteQueuedSteersOnEdge,
  discoverStoppedEdgeQueuedSteerTriggers,
} from "../src/daemon-host/runtime-remote-queued-steer.ts";
import {
  createFleetEdgeRuntimeControlConsumer,
  extractRemoteControlRequest,
  type RemoteRuntimeControlEvent,
} from "../src/daemon-host/fleet-edge-runtime-control.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-owner" }, executor: null } as const;

function baseSession(runtimeSessionId = "runtime_aaaaaaaaaaaaaaaaaaaaaaaa"): RuntimeSession {
  return {
    runtimeSessionId,
    instanceId: "instance-1",
    installationId: "install-1",
    kindId: "codex",
    definitionSnapshotRef: "artifact:runtime-definition/sha256/" + "a".repeat(64),
    providerSessionId: "thread-1",
    transcriptRef: "provider:codex/thread-1",
    launchGeneration: 1,
    liveness: "live",
    attachable: true,
    taskBindings: [],
    outcome: null,
    exitCode: null,
    resultRef: null,
    lastObservedAt: "2026-11-21T02:00:00.000Z",
  };
}

function livenessSteerControlEvent(overrides: {
  readonly runtimeSessionId?: string;
  readonly dispatchId?: string;
  readonly controlRequestId?: string;
  readonly opId?: string;
  readonly targetNodeId?: string;
  readonly prompt?: string;
  readonly workspaceRevision?: number;
  readonly expected?: { readonly dispatchId?: string; readonly version?: number };
}): Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> {
  const runtimeSessionId = overrides.runtimeSessionId ?? "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
    controlRequestId = overrides.controlRequestId ?? "ctrl-steer-1",
    opId = overrides.opId ?? `op-steer-${runtimeSessionId}-${controlRequestId}`;
  return {
    schema: "agent-runtime-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: overrides.workspaceRevision ?? 11,
    opId,
    type: "runtime_session_liveness_changed",
    actor,
    source: "local",
    occurredAt: "2026-11-21T02:01:00.000Z",
    payload: {
      runtimeSessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId,
        targetNodeId: overrides.targetNodeId ?? "node-a",
        dispatchId: overrides.dispatchId ?? "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: overrides.prompt ?? "Pivot to verification.",
        ...(overrides.expected !== undefined ? { expected: overrides.expected } : {}),
      },
    },
  };
}

function makePagedReader(events: readonly RemoteRuntimeControlEvent[]) {
  const calls: Array<{ readonly sessionId: string; readonly afterRevision: number; readonly limit: number }> = [];
  const readControlEventsPage = async (
    runtimeSessionId: string,
    afterRevision: number,
    limit: number,
  ): Promise<readonly RemoteRuntimeControlEvent[]> => {
    calls.push({ sessionId: runtimeSessionId, afterRevision, limit });
    return events
      .filter((event) => event.payload.runtimeSessionId === runtimeSessionId && event.workspaceRevision > afterRevision)
      .sort((left, right) => left.workspaceRevision - right.workspaceRevision)
      .slice(0, limit);
  };
  return { calls, readControlEventsPage };
}

test("F-7C2A9E41: task-target steer on remote/edge dispatch never enqueues or spawns locally on center and forwards optional mode", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-f7c2a9e41-"));
  t.after(() => removeTempRepository(rootDir));

  const taskId = "task_a10000000000000000000001",
    codexDispatchId = "dispatch_a10000000000000000000001",
    codexSessionId = "runtime_a10000000000000000000001",
    agyDispatchId = "dispatch_a20000000000000000000002",
    agySessionId = "runtime_a20000000000000000000002",
    exitedDispatchId = "dispatch_a30000000000000000000003",
    exitedSessionId = "runtime_a30000000000000000000003";

  const makeRemoteDispatchEvent = (input: {
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId: "codex" | "agy";
  }) => ({
    schema: "agent-runtime-event/v1" as const,
    eventId: `evt-${input.dispatchId}`,
    workspaceRevision: 10,
    opId: `op-${input.dispatchId}`,
    type: "runtime_dispatch_requested" as const,
    actor,
    source: { kind: "node" as const, nodeId: "node-edge-1" },
    occurredAt: "2026-11-27T00:00:00.000Z",
    payload: {
      dispatchId: input.dispatchId,
      runtimeSessionId: input.runtimeSessionId,
      taskId,
      instanceId: `inst-${input.kindId}`,
      installationId: `install-${input.kindId}`,
      kindId: input.kindId,
      dispatchKey: `key-${input.dispatchId}`,
      definitionSnapshotRef: "artifact:runtime-definition/sha256/" + "a".repeat(64),
      definitionSnapshot: {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1,
        instanceId: `inst-${input.kindId}`,
        installationId: `install-${input.kindId}`,
        kindId: input.kindId,
        providerId: input.kindId === "codex" ? "openai" : "google",
        model: input.kindId === "codex" ? "gpt-5.6-sol" : "gemini-4-neon",
        reasoningEffort: "high",
        endpointKind: "official" as const,
        baseUrlHash: null,
        authMode: "subscription" as const,
      },
      agentId: "sol-worker",
      role: "worker",
    },
  });

  const dispatches = new Map([
    [
      codexDispatchId,
      makeRemoteDispatchEvent({ dispatchId: codexDispatchId, runtimeSessionId: codexSessionId, kindId: "codex" }),
    ],
    [
      agyDispatchId,
      makeRemoteDispatchEvent({ dispatchId: agyDispatchId, runtimeSessionId: agySessionId, kindId: "agy" }),
    ],
    [
      exitedDispatchId,
      makeRemoteDispatchEvent({ dispatchId: exitedDispatchId, runtimeSessionId: exitedSessionId, kindId: "codex" }),
    ],
  ]);

  let latestDispatchId = codexDispatchId;
  let replayRemoteSteerEvent = false;
  const publishedEvents: Array<{ readonly type: string; readonly payload: Record<string, unknown> }> = [];
  const storeAppends: unknown[] = [];
  const scheduledCallbacks: unknown[] = [];
  const localContinuationSpawns: unknown[] = [];

  const inboxItems: Array<Record<string, unknown>> = [];
  const projection = {
    read: (id: string) => ({
      status: "ready" as const,
      watermark: 20,
      sourceRevision: 20,
      snapshot: {
        task: id === taskId ? { taskId, status: "active", taskClass: "task", metadata: {} } : null,
      },
    }),
    readInbox: () => ({ status: "ready" as const, watermark: 20, sourceRevision: 20, items: [], nextCursor: null }),
    apply: (event: { readonly type?: string; readonly payload?: Record<string, unknown> }) => {
      if (event.type === "inbox_item_enqueued" && event.payload) inboxItems.push(event.payload);
    },
    readLatestRuntimeDispatchesByTaskIds: (ids: readonly string[]) =>
      ids.includes(taskId) ? [dispatches.get(latestDispatchId)!] : [],
    readTaskExists: (id: string) => id === taskId,
    readRuntimeDispatchById: (dispatchId: string) => {
      const event = dispatches.get(dispatchId);
      return event ? { event } : null;
    },
    readRuntimeDispatch: (sessionId: string) =>
      [...dispatches.values()].find((event) => event.payload.runtimeSessionId === sessionId) ?? null,
    readRuntimeSession: (sessionId: string) => {
      if (sessionId === codexSessionId) return baseSession(codexSessionId);
      if (sessionId === agySessionId) return { ...baseSession(agySessionId), kindId: "agy" as const };
      if (sessionId === exitedSessionId)
        return { ...baseSession(exitedSessionId), liveness: "exited" as const, outcome: "succeeded" as const };
      return null;
    },
    readDispatchLifecycle: (query: { readonly runtimeSessionId?: string }) => {
      const sessionId = query.runtimeSessionId ?? codexSessionId;
      const isExited = sessionId === exitedSessionId;
      const dispatch = [...dispatches.values()].find((event) => event.payload.runtimeSessionId === sessionId)!;
      return {
        status: "ready" as const,
        watermark: 20,
        sourceRevision: 20,
        rows: [
          {
            attempt: {
              dispatchId: dispatch.payload.dispatchId,
              runtimeSessionId: sessionId,
              kindId: dispatch.payload.kindId,
              phase: isExited ? "settled" : "running",
              process: isExited ? "exited" : "alive",
              stopProof: isExited ? "proven_stopped" : "none",
              outcome: isExited ? "succeeded" : null,
              fence: { verified: true, owner: "node:node-edge-1" },
            },
            policy: {
              processAlive: !isExited,
              canSteer: !isExited,
              attemptSettled: isExited,
              groupSettled: isExited,
            },
            controlLeafDispatchId: dispatch.payload.dispatchId,
          },
        ],
      };
    },
    readRuntimeSessionEventsByType: () => [],
  };

  const centerContext = {
    input: {
      repoId: "repo-remote-steer",
      rootDir,
      now: () => "2026-11-27T00:05:00.000Z",
      schedule: (work: () => void | Promise<void>) => {
        scheduledCallbacks.push(work);
      },
      store: () => ({
        readHead: () => ({ revision: 20 }),
        readEvent: () => null,
        append: (entry: unknown) => {
          storeAppends.push(entry);
          return { revision: 21 };
        },
      }),
      commitRuntimeInboxBundles: async (bundles: readonly unknown[]) => {
        storeAppends.push(...bundles);
        return { revision: 21 + storeAppends.length };
      },
      projection: () => projection,
    },
    processes: new Map(),
    requiredRuntimeProjection: () => projection,
    requiredRuntimeStore: () => ({
      readHead: () => ({ revision: 20 }),
      readEvent: () => (replayRemoteSteerEvent ? { workspaceRevision: 21 } : null),
      append: (entry: unknown) => {
        storeAppends.push(entry);
        return { revision: 21 };
      },
    }),
    publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
      publishedEvents.push({ type, payload });
      return { receipt: { outcome: "applied", revision: 21 } };
    },
    spawnQueuedSteerTurn: async (payload: unknown) => {
      localContinuationSpawns.push(payload);
      return { dispatchId: "dispatch_should_never_spawn" };
    },
    runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RuntimeSpawnerContext;

  // 1. Running remote codex task with --mode auto forwards to owning edge with mode="auto" (0 center inbox/spawn).
  const autoReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "Focus on remote package A." },
    { actor, source: "local" },
  );
  assert.equal(autoReceipt.ok, true);
  assert.equal(autoReceipt.detail, "steer_requested");
  assert.equal(autoReceipt.targetNodeId, "node-edge-1");
  assert.equal(storeAppends.length, 0, "must never enqueue into center inbox for a remote edge dispatch");
  assert.equal(scheduledCallbacks.length, 0, "must never schedule center-local continuation consumer");
  assert.equal(localContinuationSpawns.length, 0);
  assert.equal(publishedEvents.length, 1);
  assert.equal(publishedEvents[0]!.type, "runtime_session_liveness_changed");
  const autoControl = publishedEvents[0]!.payload.controlRequest as Record<string, unknown>;
  assert.equal(autoControl.action, "steer");
  assert.equal(autoControl.targetNodeId, "node-edge-1");
  assert.equal(autoControl.dispatchId, codexDispatchId);
  assert.equal(autoControl.mode, "auto");

  // 2. Running remote codex task with --mode interrupt forwards mode="interrupt".
  const interruptReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "interrupt", prompt: "Abort current sub-step." },
    { actor, source: "local" },
  );
  assert.equal(interruptReceipt.detail, "steer_requested");
  assert.equal((publishedEvents[1]!.payload.controlRequest as Record<string, unknown>).mode, "interrupt");

  // 3. Running remote codex task with --mode queue writes Center task:<id> Inbox + Fleet control frame with targetNodeId (zero local spawn on Center!).
  const remoteQueueReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "queue", prompt: "Queue on remote." },
    { actor, source: "local" },
  );
  assert.equal(remoteQueueReceipt.ok, true);
  assert.equal(remoteQueueReceipt.outcome, "queued");
  assert.equal(remoteQueueReceipt.mode, "queue");
  assert.equal(remoteQueueReceipt.targetNodeId, "node-edge-1");
  assert.equal(remoteQueueReceipt.inboxId, `task:${taskId}`);
  assert.equal(storeAppends.length, 1, "Center must persist queued steer into task:<id> Inbox");
  assert.equal(publishedEvents.length, 3, "Center must emit Fleet control notification for owning targetNodeId");
  assert.equal((publishedEvents[2]!.payload.controlRequest as Record<string, unknown>).mode, "queue");
  assert.equal((publishedEvents[2]!.payload.controlRequest as Record<string, unknown>).targetNodeId, "node-edge-1");
  assert.equal(
    scheduledCallbacks.length,
    0,
    "Center must never schedule center-local continuation consumer for remote edge",
  );
  assert.equal(localContinuationSpawns.length, 0);

  // 4. Running remote agy task with --mode auto|queue queues durably into Center Inbox + notifies owning Edge (zero Center spawn).
  latestDispatchId = agyDispatchId;
  for (const mode of ["auto", "queue"] as const) {
    const agyReceipt = await steerRuntime(
      centerContext,
      { taskId, mode, prompt: `Steer remote agy (${mode}).` },
      { actor, source: "local" },
    );
    assert.equal(agyReceipt.ok, true);
    assert.equal(agyReceipt.outcome, "queued");
    assert.equal(agyReceipt.targetNodeId, "node-edge-1");
  }
  assert.equal(scheduledCallbacks.length, 0);
  assert.equal(localContinuationSpawns.length, 0);

  // 5. Exited remote codex task with --mode auto queues into Center Inbox + notifies Edge (never spawns duplicate local turn on center).
  latestDispatchId = exitedDispatchId;
  const exitedAutoReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "After remote exit." },
    { actor, source: "local" },
  );
  assert.equal(exitedAutoReceipt.ok, true);
  assert.equal(exitedAutoReceipt.outcome, "queued");
  assert.equal(exitedAutoReceipt.targetNodeId, "node-edge-1");
  assert.equal(scheduledCallbacks.length, 0);
  assert.equal(localContinuationSpawns.length, 0);

  // 6. Exited remote codex task with explicit --mode interrupt still fails closed (cannot interrupt stopped process).
  await assert.rejects(
    () =>
      steerRuntime(
        centerContext,
        { taskId, mode: "interrupt", prompt: "Cannot interrupt exited." },
        { actor, source: "local" },
      ),
    { code: "runtime_steer_unavailable" },
  );

  replayRemoteSteerEvent = true;
  const replayReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "Replay the recorded remote request.", idempotencyKey: "ctrl-recorded" },
    { actor, source: "local" },
  );
  assert.equal(replayReceipt.outcome, "no_changes");
  assert.equal(replayReceipt.acceptance, null);
  assert.equal(replayReceipt.status, "settled_no_write");
  assert.doesNotThrow(
    () => serializeSchema(replayReceipt, validateDaemonGuiCommandReceipt),
    "a replayed center receipt for an edge runtime must satisfy command-receipt/v2",
  );
});

test("F-7C2A9E41: edge control consumer preserves optional mode and accepts each steer mode with a valid receipt", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-f7c2a9e41-edge-"));
  t.after(() => removeTempRepository(rootDir));

  const sessionId = "runtime_b10000000000000000000001",
    dispatchId = "dispatch_b10000000000000000000001";
  const legacyNoMode = livenessSteerControlEvent({
    runtimeSessionId: sessionId,
    dispatchId,
    controlRequestId: "ctrl-no-mode",
    opId: "op-no-mode",
    targetNodeId: "node-a",
    prompt: "Legacy frame without mode.",
    workspaceRevision: 11,
  });
  const withAutoMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...livenessSteerControlEvent({
      runtimeSessionId: sessionId,
      dispatchId,
      controlRequestId: "ctrl-auto-mode",
      opId: "op-auto-mode",
      targetNodeId: "node-a",
      prompt: "Frame with explicit auto mode.",
      workspaceRevision: 12,
    }),
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-auto-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with explicit auto mode.",
        mode: "auto",
      },
    },
  };
  const withQueueMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...withAutoMode,
    eventId: "event-op-queue-mode",
    opId: "op-queue-mode",
    workspaceRevision: 13,
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-queue-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with queue mode.",
        mode: "queue",
      },
    },
  };
  const withInterruptMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...withAutoMode,
    eventId: "event-op-interrupt-mode",
    opId: "op-interrupt-mode",
    workspaceRevision: 14,
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-interrupt-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with interrupt mode.",
        mode: "interrupt",
      },
    },
  };

  assert.deepEqual(validateCurrentAgentRuntimeEvent(legacyNoMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withAutoMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withQueueMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withInterruptMode), []);
  assert.equal(extractRemoteControlRequest(legacyNoMode)?.kind, "steer");
  assert.equal((extractRemoteControlRequest(legacyNoMode) as { mode?: string }).mode, undefined);
  assert.equal((extractRemoteControlRequest(withAutoMode) as { mode?: string }).mode, "auto");
  assert.equal((extractRemoteControlRequest(withQueueMode) as { mode?: string }).mode, "queue");
  assert.equal((extractRemoteControlRequest(withInterruptMode) as { mode?: string }).mode, "interrupt");

  openDispatchStream(rootDir, {
    dispatchId,
    runtimeSessionId: sessionId,
    taskId: "task_b10000000000000000000001",
    executionId: "exe_b10000000000000000000001",
    instanceId: "inst-codex",
    kindId: "codex",
    model: "gpt-5.6-sol",
    cwd: rootDir,
    startedAt: "2026-11-27T00:00:00.000Z",
    binding: { actor, source: { kind: "node", nodeId: "node-a" } },
  });
  const active = createActiveRuntime({
    process: {
      pid: 99998,
      onOutput: () => undefined,
      onErrorOutput: () => undefined,
      onExit: () => undefined,
      terminate: () => undefined,
    },
    dispatchId,
    runtimeSessionId: sessionId,
    dispatchOpId: "op-disp-edge-mode",
    instanceId: "inst-codex",
    kindId: "codex",
    resolvedProviderDirectory: null,
    permissionMode: null,
    agent: null,
    role: "worker",
    delegatedBy: null,
    squadId: null,
    publicationOwner: "runtime",
    parentRuntimeSessionId: null,
    binding: { actor, source: { kind: "node", nodeId: "node-a" } },
    task: { taskId: "task_b10000000000000000000001", executionId: "exe_b10000000000000000000001", leaseVersion: 1 },
    decisionReviewTarget: null,
    schedule: null,
    cwd: rootDir,
    prompt: "edge codex worker",
    onExitCommand: null,
    model: "gpt-5.6-sol",
    reasoningEffort: null,
    fast: false,
    tokenLimit: null,
    stallTimeoutMs: 60_000,
    lastProgressAtMs: Date.now(),
    steerReceiptCapable: true,
    startedAt: "2026-11-27T00:00:00.000Z",
    stream: {} as never,
    resumeProviderSessionId: null,
    providerSessionId: "thread-edge-mode-1",
  });
  const edgeContext = {
    input: {
      repoId: "repo-edge-mode",
      rootDir,
      runtimeNode: { nodeId: "node-a" },
      now: () => "2026-11-27T00:05:00.000Z",
      remote: {
        readDispatchLifecycle: async () => ({
          status: "ready",
          watermark: 20,
          sourceRevision: 20,
          rows: [
            {
              attempt: {
                dispatchId,
                runtimeSessionId: sessionId,
                kindId: "codex",
                phase: "running",
                process: "alive",
                stopProof: "none",
                outcome: null,
                fence: { verified: true, owner: "node:node-a" },
              },
              policy: { processAlive: true, canSteer: true, attemptSettled: false, groupSettled: false },
              controlLeafDispatchId: dispatchId,
            },
          ],
        }),
      },
    },
    processes: new Map([[sessionId, active]]),
    runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RuntimeSpawnerContext;

  const observedModes: Array<string | undefined> = [];
  const edgeSteerReceipts: Array<{ readonly mode: string | undefined; readonly receipt: Record<string, unknown> }> = [];
  const rejections: Array<{ readonly controlRequestId: string; readonly code: string }> = [];
  const consumer = createFleetEdgeRuntimeControlConsumer({
    nodeId: () => "node-a",
    activeRuntimeSessionIds: () => [sessionId],
    isRuntimeActive: (id) => id === sessionId,
    readControlEventsPage: makePagedReader([legacyNoMode, withAutoMode, withQueueMode, withInterruptMode])
      .readControlEventsPage,
    executeCancel: async () => undefined,
    executeSteer: async (req) => {
      observedModes.push(req.mode);
      const receipt = await steerRuntime(
        edgeContext,
        {
          runtimeSessionId: req.runtimeSessionId,
          prompt: req.prompt,
          ...(req.mode !== undefined ? { mode: req.mode } : {}),
        },
        { actor, source: { kind: "node", nodeId: "node-a" } },
        { remoteControlRequestId: req.controlRequestId, remoteControlOpId: req.opId },
      );
      edgeSteerReceipts.push({ mode: req.mode, receipt });
    },
    reportSteerRejection: (req, rejection) => {
      rejections.push({ controlRequestId: req.controlRequestId, code: rejection.code });
    },
    schedule: async (work) => {
      await work();
    },
  });

  await consumer.drain();
  assert.deepEqual(observedModes, [undefined, "auto", "queue", "interrupt"]);
  assert.equal(
    readRuntimeSteerVersion(rootDir, dispatchId),
    3,
    "no-mode, auto, and interrupt append live steers; queue must acknowledge without interrupting",
  );
  assert.deepEqual(rejections, [], "queue steer on consumable edge runtime must acknowledge cleanly without rejection");
  assert.equal(edgeSteerReceipts.length, 4);
  for (const { mode, receipt } of edgeSteerReceipts) {
    assert.equal(
      receipt.outcome,
      mode === "queue" ? "queued" : "applied",
      `edge ${mode ?? "default auto"} acknowledgement preserves its delivery outcome`,
    );
    assert.equal(receipt.status, "settled_no_write");
    assert.equal(receipt.acceptance, null);
    assert.equal(receipt.visibility, mode === "queue" ? "edge" : "center");
    if (mode === "queue") assert.equal(receipt.origin, "runtime-steer");
    assert.doesNotThrow(
      () => serializeSchema(receipt, validateDaemonGuiCommandReceipt),
      `edge ${mode ?? "default auto"} steer receipt must satisfy command-receipt/v2`,
    );
  }
  const replayReceipt = await steerRuntime(
    edgeContext,
    { runtimeSessionId: sessionId, prompt: "Frame with explicit auto mode.", mode: "auto" },
    { actor, source: { kind: "node", nodeId: "node-a" } },
    { remoteControlRequestId: "ctrl-auto-mode", remoteControlOpId: "op-auto-mode" },
  );
  assert.equal(replayReceipt.outcome, "no_changes", "a repeated edge steer reuses the original dispatch record");
  assert.equal(replayReceipt.acceptance, null);
  assert.doesNotThrow(
    () => serializeSchema(replayReceipt, validateDaemonGuiCommandReceipt),
    "a replayed edge steer receipt must satisfy command-receipt/v2",
  );
});

test("PR2 Constraint 3: owning Edge consumes Center-written task:<id> queued steers on turn settlement and wrong node refuses", async () => {
  const taskId = "task_edge_queue_1",
    dispatchId = "dispatch_edge_q1",
    sessionId = "runtime_edge_q1";

  const inboxItem = {
    inboxId: `task:${taskId}`,
    itemId: "steer_remote_1",
    source: "runtime_steer" as const,
    sourceRef: `dispatch/${dispatchId}`,
    sourceEpoch: 30,
    dedupeKey: "runtime-steer:remote-1",
    taskId,
    agentId: "sol-worker",
    senderPersonId: "person-owner",
    workId: "task_work_1",
    lane: "steer",
    correlationId: dispatchId,
    minRevision: 30,
    requiredBlobSha256s: [],
    consumerKind: "unattended_dispatch" as const,
    summary: "Remote edge follow-up instruction",
    status: "pending" as const,
    enqueuedAt: "2026-12-03T00:00:00.000Z",
    enqueuedRevision: 30,
    claimId: null,
    claimCount: 0,
    claimedAt: null,
    leaseUntil: null,
    settledAt: null,
    settlementReason: null,
    completedByDispatchId: null,
    observedSourceEpoch: null,
    revision: 30,
  };

  const mockProjection = {
    read: () => ({
      status: "ready" as const,
      watermark: 30,
      sourceRevision: 30,
      snapshot: {
        task: { taskId, status: "active", iteration: 1, title: "Edge task", metadata: {} },
        executions: [],
      },
    }),
    readInbox: () => ({
      status: "ready" as const,
      watermark: 30,
      sourceRevision: 30,
      items: [inboxItem],
      nextCursor: null,
    }),
    readLatestRuntimeDispatchesByTaskIds: () => [
      {
        source: { kind: "node" as const, nodeId: "node-edge-1" },
        payload: {
          dispatchId,
          runtimeSessionId: sessionId,
          taskId,
          kindId: "agy",
          agentId: "sol-worker",
          role: "worker",
          instanceId: "agy-edge",
          definitionSnapshot: { model: "gemini-4-neon", mcpPolicy: "disabled" },
          launchedPermissionMode: "workspace-write",
        },
      },
    ],
    readRuntimeDispatchesByTaskIds: () => [],
    readRuntimeDispatchById: () => null,
    readRuntimeSession: () => ({ runtimeSessionId: sessionId, outcome: "succeeded", providerSessionId: "prov-edge-1" }),
  };

  const trigger = {
    taskId,
    previousDispatchId: dispatchId,
    previousRuntimeSessionId: sessionId,
    previousKindId: "agy",
    previousProviderSessionId: "prov-edge-1",
    previousAgentId: "sol-worker",
    previousRole: "worker",
    previousInstanceId: "agy-edge",
    previousModel: "gemini-4-neon",
    previousPermissionMode: "workspace-write",
    previousMcpPolicy: "disabled",
    previousFinalText: "Turn 1 complete on edge.",
  };

  // Wrong node (`node-edge-2`) must NOT consume or spawn for `node-edge-1`'s task.
  const wrongNodeEvents: string[] = [];
  const wrongResult = await consumeRemoteQueuedSteersOnEdge({
    nodeId: "node-edge-2",
    now: () => "2026-12-03T00:01:00.000Z",
    inFlight: new Set(),
    isTaskActiveLocally: () => false,
    readProjection: (fn) => fn(mockProjection as never),
    publisher: {
      publishInboxEvent: async (type) => {
        wrongNodeEvents.push(type);
      },
    },
    spawnLocalContinuation: async () => ({ dispatchId: "should-not-spawn" }),
    trigger,
  });
  assert.equal(wrongResult, null);
  assert.deepEqual(wrongNodeEvents, []);

  // Owning node (`node-edge-1`) claims, spawns locally, and completes inbox item on Center.
  const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const spawnedPayloads: Array<Record<string, unknown>> = [];
  const edgeResult = await consumeRemoteQueuedSteersOnEdge({
    nodeId: "node-edge-1",
    now: () => "2026-12-03T00:01:00.000Z",
    inFlight: new Set(),
    isTaskActiveLocally: () => false,
    readProjection: (fn) => fn(mockProjection as never),
    publisher: {
      publishInboxEvent: async (type, payload) => {
        published.push({ type, payload: payload as Record<string, unknown> });
      },
    },
    spawnLocalContinuation: async (payload) => {
      spawnedPayloads.push(payload as Record<string, unknown>);
      return { dispatchId: "dispatch_edge_q2" };
    },
    trigger,
  });
  assert.ok(edgeResult);
  assert.equal(edgeResult.targetNodeId, "node-edge-1");
  assert.equal(edgeResult.spawnedDispatchId, "dispatch_edge_q2");
  assert.deepEqual(edgeResult.consumedItemIds, ["steer_remote_1"]);
  assert.deepEqual(
    published.map((e) => e.type),
    ["inbox_item_claimed", "inbox_item_completed"],
  );
  assert.equal(spawnedPayloads.length, 1);
  assert.match(String(spawnedPayloads[0]!.prompt), /Remote edge follow-up instruction/u);

  // Stopped-edge discovery finds pending steers strictly for the owning nodeId.
  const discoveredOwner = discoverStoppedEdgeQueuedSteerTriggers(mockProjection as never, "node-edge-1", () => false);
  assert.equal(discoveredOwner.length, 1);
  assert.equal(discoveredOwner[0]!.taskId, taskId);
  const discoveredOther = discoverStoppedEdgeQueuedSteerTriggers(mockProjection as never, "node-edge-2", () => false);
  assert.equal(discoveredOther.length, 0);
});
