// harness-test-tier: fast
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import type {
  AgentRuntimeEventV1,
  RuntimeInstallation,
  RuntimeProviderUnreachable,
  RuntimeSession,
  TaskProjection,
} from "@harness-anything/kernel";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import { readEdgeRuntimeSessions } from "../src/daemon-host/fleet-edge-runtime.ts";
import { validateAgentRuntimeOverview } from "../src/daemon-host/agent-runtime-contract.ts";
import { readTaskDispatches } from "../src/daemon-host/dispatch-read.ts";
import { withLocalDispatchStreamEvidence } from "../src/daemon-host/dispatch-activity-read.ts";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { noteProviderProgress, noteProviderReconnect } from "../src/daemon-host/runtime-provider-connectivity.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawner.ts";
import { isStructuredSuccessResult, parseProviderFrame } from "../src/daemon-host/runtime-spawn-provider-frames.ts";
import { consumeProviderLine } from "../src/daemon-host/runtime-spawn-provider-stream.ts";
import { lifecycleReadFor, lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { ActiveRuntime } from "../src/daemon-host/runtime-spawn-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const dispatchId = "dispatch_0123456789abcdef01234567",
  runtimeSessionId = "runtime-provider-stalled",
  taskId = "task-provider-stalled",
  reconnectError = "Reconnecting... 5/5 (failed to connect to websocket: IO error: tls handshake eof)";

type Dispatch = Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>;

function session(startedAt: string, providerUnreachable: RuntimeProviderUnreachable | null = null): RuntimeSession {
  return {
    runtimeSessionId,
    instanceId: "instance-codex",
    installationId: "installation-codex",
    kindId: "codex",
    definitionSnapshotRef: "artifact:runtime-definition/test",
    providerSessionId: null,
    transcriptRef: null,
    launchGeneration: 1,
    liveness: "live",
    attachable: false,
    taskBindings: [],
    outcome: null,
    exitCode: null,
    resultRef: null,
    lastObservedAt: startedAt,
    ...(providerUnreachable === null ? {} : { providerUnreachable }),
  };
}

function installation(startedAt: string): RuntimeInstallation {
  return {
    installationId: "installation-codex",
    kindId: "codex",
    protocolFamily: "codex",
    hostRef: "host",
    version: "1.0.0",
    discoverySource: "hook",
    effectiveCapabilities: [],
    lastObservedAt: startedAt,
  };
}

function dispatchEvent(startedAt: string): Dispatch {
  return {
    schema: "agent-runtime-event/v1",
    type: "runtime_dispatch_requested",
    occurredAt: startedAt,
    payload: {
      dispatchId,
      runtimeSessionId,
      taskId,
      executionId: "execution-provider-stalled",
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      definitionSnapshotRef: "artifact:runtime-definition/test",
      attemptGroupId: dispatchId,
      attemptIndex: 0,
      role: "implementation",
      definitionSnapshot: {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "instance-codex",
        installationId: "installation-codex",
        kindId: "codex",
        providerId: "provider-codex",
        model: "gpt-5",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
    },
  } as unknown as Dispatch;
}

function projection(startedAt: string, providerUnreachable: RuntimeProviderUnreachable | null = null): TaskProjection {
  const current = session(startedAt, providerUnreachable),
    event = dispatchEvent(startedAt),
    installationRow = installation(startedAt);
  return {
    readDispatchLifecycle: lifecycleReadForSync([{ runtimeSessionId, dispatchId, process: "alive" }]),
    readCut: () => ({ status: "ready", watermark: 1, sourceRevision: 1 }),
    readTaskIndex(this: TaskProjection, query: { readonly taskIds?: readonly string[] } = {}) {
      return {
        rows: (query.taskIds ?? []).flatMap((id) => {
          const read = this.read(id);
          return read.snapshot.task ? [{ ...read.snapshot.task, packagePath: read.packagePath }] : [];
        }),
      };
    },
    read: () => ({
      watermark: 1,
      sourceRevision: 1,
      packagePath: "tasks/task-provider-stalled",
      snapshot: { task: { taskId, title: "provider stalled" } },
    }),
    readTaskRuntimeBatch: () => ({
      status: "ready",
      taskIds: [taskId],
      rows: [{ taskId, packagePath: "tasks/task-provider-stalled", sessions: [current], title: "provider stalled" }],
      watermark: 1,
      sourceRevision: 1,
    }),
    readRuntimeSessions: () => [current],
    readRuntimeSession: () => current,
    readRuntimeDispatchesByTaskIds: () => [event],
    readRuntimeDispatch: () => event,
    readRuntimeDispatchByResumeSource: () => null,
    readRuntimeDispatchesByAttemptGroup: () => [],
    readRuntimeDispatchesBySession: () => [],
    readRuntimeInstallations: () => [installationRow],
    readRuntimeInstallation: () => installationRow,
    readRuntimeSessionEvents: () => {
      throw new Error("bounded session reads must use readRuntimeSessionEventsByType");
    },
    readRuntimeSessionEventsByType: () => [],
    readRuntimeDispatchEventsBySession: () => [],
    currentLease: () => null,
    readDocument: () => ({ document: null }),
    readTaskRelationsBySources: () => ({ rows: [] }),
    readLeaseIntervals: () => [],
    readCanonicalEvents: () => ({ events: [] }),
    readEventWitness: () => null,
  } as unknown as TaskProjection;
}

/** The executing-node activity surface joins its stream onto a canonical lifecycle row. */
function localDispatchActivity(rootDir: string, startedAt: string, nowMs: number) {
  return withLocalDispatchStreamEvidence(readTaskDispatches({ projection: projection(startedAt), taskId }).dispatches, {
    rootDir,
    nowMs,
  })[0]!;
}

test("provider reconnect frames surface as stalled, keep last progress and the raw error, and clear on recovery", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-unreachable-")),
    worker = fixtureRuntimeProcess(t),
    now = Date.now(),
    startedAt = new Date(now - 30 * 60_000).toISOString(),
    progressAt = new Date(now - 20 * 60_000).toISOString(),
    reconnectAt = new Date(now - 19 * 60_000).toISOString(),
    reads = () =>
      makeAgentRuntimeReadModel({
        store: { readContentBlob: () => null },
        projection: projection(startedAt),
        rootDir,
        now: () => new Date(now + 1_000).toISOString(),
      });
  try {
    openDispatchStream(rootDir, {
      dispatchId,
      taskId,
      executionId: "execution-provider-stalled",
      runtimeSessionId,
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      startedAt,
      stallTimeoutMs: 5 * 60_000,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: worker.pid,
    });
    // A real turn starts, then the provider reports a failed connection. The reconnect must not
    // move the progress clock: that bug is what kept the runtime looking "thinking" for 2h16m.
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: progressAt,
      event: { type: "turn.started" },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: reconnectAt,
      event: { type: "error", message: reconnectError },
    });

    const overview = reads().overview({});
    const unreachable = {
      state: "provider_unreachable",
      lastProgressAt: progressAt,
      lastErrorAt: reconnectAt,
      lastError: reconnectError,
    };
    assert.equal(overview.sessions[0]?.liveness, "live");
    assert.equal(
      overview.sessions[0]?.activity.providerUnreachable,
      undefined,
      "the center never infers connectivity from a local stream",
    );
    assert.deepEqual(validateAgentRuntimeOverview(overview), []);

    const dispatch = localDispatchActivity(rootDir, startedAt, now + 1_000);
    assert.equal(dispatch.activityStatus, "stalled");
    assert.equal(dispatch.activityObservedAt, progressAt);
    assert.deepEqual(dispatch.providerUnreachable, unreachable);

    // The provider comes back and the same turn makes progress: the classification must disappear
    // even though the historical reconnect record is still in the stream.
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: new Date(now).toISOString(),
      event: { type: "item.completed", item: { type: "agent_message", text: "resumed" } },
    });
    assert.equal(reads().overview({}).sessions[0]?.activity.providerUnreachable, undefined);
    assert.equal(localDispatchActivity(rootDir, startedAt, now + 1_000).activityStatus, "thinking");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("bounded summary keeps the exact last real progress when reconnect frames overflow the tail window", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-long-stream-")),
    worker = fixtureRuntimeProcess(t),
    now = Date.now(),
    startedAt = new Date(now - 60 * 60_000).toISOString(),
    recentProgressAt = new Date(now - 60_000).toISOString(),
    padding = "x".repeat(10_000);
  try {
    openDispatchStream(rootDir, {
      dispatchId,
      taskId,
      executionId: "execution-provider-stalled",
      runtimeSessionId,
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      startedAt,
      stallTimeoutMs: 5 * 60_000,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: worker.pid,
    });
    // Push the recent real progress beyond the 16KB head window without adding a newer event.
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: new Date(now - 30 * 60_000).toISOString(),
      event: { type: "item.completed", item: { type: "agent_message", text: padding } },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: recentProgressAt,
      event: { type: "item.completed", item: { type: "agent_message", text: "recent progress" } },
    });
    // More than 128KB of reconnect diagnostics follows: the recent progress is now in the gap
    // between the head windows and the tail window. Each frame carries the progress clock it saw.
    let lastReconnectAt = "";
    for (let index = 0; index < 20; index += 1) {
      lastReconnectAt = new Date(now - 50_000 + index * 2_000).toISOString();
      appendRuntimeWorkerRecord(rootDir, dispatchId, {
        kind: "provider_event",
        occurredAt: lastReconnectAt,
        lastProgressAt: recentProgressAt,
        event: { type: "error", message: `${reconnectError} ${padding}` },
      });
    }
    const summary = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.equal(summary.lastProgressAt, recentProgressAt);

    const reads = (at: number) => localDispatchActivity(rootDir, startedAt, at);
    // The true stall is one minute: the classification must not fire merely because the progress
    // record fell outside the tail window.
    assert.equal(reads(now).providerUnreachable, undefined);
    assert.deepEqual(reads(now + 5 * 60_000).providerUnreachable, {
      state: "provider_unreachable",
      lastProgressAt: recentProgressAt,
      lastErrorAt: lastReconnectAt,
      lastError: `${reconnectError} ${padding}`,
    });
  } finally {
    removeTempRepository(rootDir);
  }
});

test("legacy reconnect tails without a progress stamp use a conservative bound and do not fire early", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-legacy-stream-")),
    worker = fixtureRuntimeProcess(t),
    now = Date.now(),
    startedAt = new Date(now - 60 * 60_000).toISOString(),
    recentProgressAt = new Date(now - 60_000).toISOString(),
    padding = "y".repeat(10_000);
  try {
    openDispatchStream(rootDir, {
      dispatchId,
      taskId,
      executionId: "execution-provider-stalled",
      runtimeSessionId,
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      startedAt,
      stallTimeoutMs: 5 * 60_000,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: worker.pid,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: new Date(now - 30 * 60_000).toISOString(),
      event: { type: "item.completed", item: { type: "agent_message", text: padding } },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: recentProgressAt,
      event: { type: "item.completed", item: { type: "agent_message", text: "recent progress" } },
    });
    // Streams written before the stamp existed cannot locate the gap progress in O(1). The
    // conservative bound is the first complete tail record, which is later than that progress.
    for (let index = 0; index < 20; index += 1) {
      appendRuntimeWorkerRecord(rootDir, dispatchId, {
        kind: "provider_event",
        occurredAt: new Date(now - 50_000 + index * 2_000).toISOString(),
        event: { type: "error", message: `${reconnectError} ${padding}` },
      });
    }
    const summary = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.ok(Date.parse(summary.lastProgressAt) >= Date.parse(recentProgressAt));
    assert.equal(localDispatchActivity(rootDir, startedAt, now).providerUnreachable, undefined);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("the center serves the classification reported by the executing node without a local stream", () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-center-")),
    now = Date.now(),
    startedAt = new Date(now - 60_000).toISOString(),
    reported = {
      state: "provider_unreachable",
      lastProgressAt: new Date(now - 20 * 60_000).toISOString(),
      lastErrorAt: new Date(now - 19 * 60_000).toISOString(),
      lastError: reconnectError,
    } as const,
    reads = (reportedValue: RuntimeProviderUnreachable | null) =>
      makeAgentRuntimeReadModel({
        store: { readContentBlob: () => null },
        projection: projection(startedAt, reportedValue),
        rootDir,
        now: () => new Date(now).toISOString(),
      });
  try {
    const overview = reads(reported).overview({});
    assert.deepEqual(overview.sessions[0]?.activity.providerUnreachable, reported);
    assert.deepEqual(validateAgentRuntimeOverview(overview), []);
    const dispatch = readTaskDispatches({
      projection: projection(startedAt, reported),
      taskId,
      rootDir,
    }).dispatches[0]!;
    assert.equal(dispatch.activityStatus, "stalled");
    assert.deepEqual(dispatch.providerUnreachable, reported);

    // A recovery report clears the center view; no center-side network probe or re-derivation.
    assert.equal(reads(null).overview({}).sessions[0]?.activity.providerUnreachable, undefined);
    const cleared = readTaskDispatches({ projection: projection(startedAt), taskId, rootDir }).dispatches[0]!;
    assert.equal(cleared.activityStatus, "thinking");
    assert.equal(cleared.providerUnreachable, undefined);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("the executing node reports the classification and its recovery once each", async () => {
  const now = Date.now(),
    published: { readonly type: string; readonly payload: Record<string, unknown> }[] = [],
    context = {
      exiting: new Set<string>(),
      publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
        published.push({ type, payload });
        return {};
      },
    } as unknown as RuntimeSpawnerContext,
    active = {
      runtimeSessionId,
      stallTimeoutMs: 5 * 60_000,
      binding: {},
      stalledAt: null,
      stallTimeoutMs: 5 * 60_000,
      lastRealProgressAtMs: now - 6 * 60_000,
      providerUnreachable: null,
    } as unknown as ActiveRuntime;
  await noteProviderReconnect(context, active, { attempt: 5, limit: 5, diagnostic: reconnectError }, now);
  assert.equal(published.length, 1);
  assert.equal(published[0]?.type, "runtime_session_liveness_changed");
  assert.deepEqual(published[0]?.payload.providerUnreachable, {
    state: "provider_unreachable",
    lastProgressAt: new Date(now - 6 * 60_000).toISOString(),
    lastErrorAt: new Date(now).toISOString(),
    lastError: reconnectError,
  });

  // Repeating the same failure text is not a new state and must not publish a heartbeat.
  await noteProviderReconnect(context, active, { attempt: 5, limit: 5, diagnostic: reconnectError }, now + 1_000);
  assert.equal(published.length, 1);

  await noteProviderProgress(context, active, now + 2_000);
  assert.equal(published.length, 2);
  assert.equal(published[1]?.payload.providerUnreachable, null);
  assert.equal(active.providerUnreachable, null);

  // Below the threshold a reconnect stays an ordinary observation.
  const calmPublished: unknown[] = [],
    calmContext = {
      exiting: new Set<string>(),
      publishRuntimeEvent: async (_type: string, payload: Record<string, unknown>) => {
        calmPublished.push(payload);
        return {};
      },
    } as unknown as RuntimeSpawnerContext,
    calm = {
      runtimeSessionId,
      stallTimeoutMs: 5 * 60_000,
      binding: {},
      stalledAt: null,
      lastRealProgressAtMs: now - 60_000,
      providerUnreachable: null,
    } as unknown as ActiveRuntime;
  await noteProviderReconnect(calmContext, calm, { attempt: 5, limit: 5, diagnostic: reconnectError }, now);
  assert.deepEqual(calmPublished, []);
});

test("provider reconnect diagnostics are rate-limited while reachability transitions publish immediately", async () => {
  const published: { readonly payload: Record<string, unknown> }[] = [],
    now = Date.parse("2026-12-05T00:00:00.000Z"),
    context = {
      exiting: new Set(),
      publishRuntimeEvent: async (_type: string, payload: Record<string, unknown>) => {
        published.push({ payload });
        return {};
      },
    } as unknown as RuntimeSpawnerContext,
    active = {
      runtimeSessionId,
      dispatchId,
      kindId: "codex",
      stallTimeoutMs: 5 * 60_000,
      binding: {},
      stalledAt: null,
      lastRealProgressAtMs: now - 6 * 60_000,
      providerUnreachable: null,
    } as unknown as ActiveRuntime;

  await noteProviderReconnect(context, active, { attempt: 1, limit: 5, diagnostic: "socket reset" }, now);
  await noteProviderReconnect(context, active, { attempt: 2, limit: 5, diagnostic: "socket reset" }, now + 59_999);
  assert.equal(published.length, 1, "the same unreachable state is not emitted inside the cooldown");
  assert.equal((active.providerUnreachable as RuntimeProviderUnreachable).lastError, "socket reset");

  await noteProviderReconnect(context, active, { attempt: 3, limit: 5, diagnostic: "socket reset 2" }, now + 60_000);
  assert.equal(published.length, 2, "the unreachable state is reported again when the cooldown expires");
  assert.equal(
    published[1]?.payload.providerUnreachable &&
      (published[1].payload.providerUnreachable as RuntimeProviderUnreachable).lastError,
    "socket reset 2",
  );

  await noteProviderProgress(context, active, now + 61_000);
  assert.equal(published.length, 3, "recovery state changes are never delayed by the diagnostic cooldown");
  assert.equal(published[2]?.payload.providerUnreachable, null);
});

test("the live persisted worker-host path reports and clears without sliding the progress clock", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-persisted-")),
    now = Date.now(),
    startedAt = new Date(now - 30 * 60_000).toISOString(),
    progressAt = new Date(now - 10 * 60_000).toISOString(),
    padding = "z".repeat(10_000),
    stream = openDispatchStream(rootDir, {
      dispatchId,
      taskId,
      executionId: "execution-provider-stalled",
      runtimeSessionId,
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      startedAt,
      stallTimeoutMs: 5 * 60_000,
    }),
    active = {
      runtimeSessionId,
      kindId: "codex",
      stream,
      durableOutputCount: 0,
      lastRealProgressAtMs: Date.parse(startedAt),
      providerUnreachable: null,
      lossReason: null,
      cancelRequested: false,
      stalledAt: null,
      stallTimeoutMs: 5 * 60_000,
      binding: {},
    } as unknown as ActiveRuntime;
  let clock = Date.parse(progressAt);
  const published: { readonly type: string; readonly payload: Record<string, unknown> }[] = [];
  const context = {
    input: {
      now: () => new Date(clock).toISOString(),
      stream: { publish: () => undefined },
    },
    parseProviderFrame,
    isStructuredSuccessResult,
    bindProvider: async () => undefined,
    markProtocolError: () => assert.fail("valid persisted provider output was rejected"),
    publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
      published.push({ type, payload });
      return {};
    },
    exiting: new Set<string>(),
  } as unknown as RuntimeSpawnerContext;
  const consumePersisted = async (event: Record<string, unknown>, occurredAt: string): Promise<void> => {
    // The worker host writes first; the daemon tails the same record with persisted=true.
    appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "provider_event", occurredAt, event });
    clock = Date.parse(occurredAt);
    await consumeProviderLine(context, active, JSON.stringify(event), true);
  };
  try {
    await consumePersisted({ type: "turn.started" }, progressAt);
    assert.equal(active.lastRealProgressAtMs, Date.parse(progressAt));
    // A reconnect flood larger than the 128KB tail window: every persisted frame must still be
    // observed live, and every frame carries a stable marker for the true progress clock.
    let lastReconnectAt = "",
      firstReconnectAt = "";
    for (let index = 0; index < 20; index += 1) {
      lastReconnectAt = new Date(now - 2 * 60_000 + index * 1_000).toISOString();
      if (index === 0) firstReconnectAt = lastReconnectAt;
      await consumePersisted({ type: "error", message: `${reconnectError} ${padding}` }, lastReconnectAt);
    }
    assert.equal(published.length, 1);
    assert.deepEqual(published[0]?.payload.providerUnreachable, {
      state: "provider_unreachable",
      lastProgressAt: progressAt,
      lastErrorAt: firstReconnectAt,
      lastError: `${reconnectError} ${padding}`,
    });
    const summary = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.equal(summary.lastProgressAt, progressAt);

    // Recovery through the same persisted path clears the report.
    const recoveryAt = new Date(Date.parse(lastReconnectAt) + 1_000).toISOString();
    await consumePersisted({ type: "item.completed", item: { type: "agent_message", text: "resumed" } }, recoveryAt);
    assert.equal(published.length, 2);
    assert.equal(published[1]?.payload.providerUnreachable, null);
    assert.equal(readDispatchStreamSummary(rootDir, dispatchId)!.lastProgressAt, recoveryAt);

    // Adoption replay uses publishSignals=false: it must neither report nor re-stamp.
    const replayActive = { ...active, lastRealProgressAtMs: Date.parse(recoveryAt) } as ActiveRuntime;
    await consumeProviderLine(
      context,
      replayActive,
      JSON.stringify({ type: "error", message: `${reconnectError} ${padding}` }),
      true,
      false,
    );
    assert.equal(published.length, 2);
    assert.equal(readDispatchStreamSummary(rootDir, dispatchId)!.lastProgressAt, recoveryAt);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("remote fleet adoption reads the replica unsettled set and clears the reported fault only on real progress", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-fleet-adoption-")),
    // The edge root owns the adopted stream; the replica projection below is the only carrier of
    // the center-published classification, so a dropped field cannot be masked by local evidence.
    now = Date.now(),
    startedAt = new Date(now - 30 * 60_000).toISOString(),
    progressAt = new Date(now - 10 * 60_000).toISOString(),
    lastErrorAt = new Date(now - 9 * 60_000).toISOString(),
    evidence: RuntimeProviderUnreachable = {
      state: "provider_unreachable",
      lastProgressAt: progressAt,
      lastErrorAt,
      lastError: reconnectError,
    },
    published: { readonly type: string; readonly payload: Record<string, unknown> }[] = [],
    cleared = Promise.withResolvers<Record<string, unknown>>();
  const readQueries: unknown[] = [];
  let runtime: ReturnType<typeof makeRuntimeSpawner> | undefined,
    mappedProviderUnreachable: RuntimeProviderUnreachable | null | undefined;
  try {
    // A live edge stream already carries a real progress frame. The center has published the
    // executing node's unreachable classification, so this session is adopted while unhealthy.
    openDispatchStream(rootDir, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId,
      instanceId: "instance-codex",
      startedAt,
      dispatchOpId: "fleet-adoption-dispatch",
      kindId: "codex",
      permissionMode: "read-only",
      binding: {
        actor: { principal: { personId: "fleet-adoption" }, executor: null },
        source: { kind: "node", nodeId: "edge-node" },
      },
      cwd: rootDir,
      prompt: "fleet adoption replay",
      model: "gpt-5",
      reasoningEffort: null,
      stallTimeoutMs: 5 * 60_000,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: process.pid,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: progressAt,
      event: { type: "turn.started" },
    });

    runtime = makeRuntimeSpawner({
      repoId: "fleet-adoption-replay",
      rootDir,
      daemonGeneration: 1,
      runtimeNode: { nodeId: "edge-node" },
      now: () => new Date().toISOString(),
      stream: { publish: () => undefined },
      prepareLaunch: async () => {
        throw new Error("adoption must not relaunch");
      },
      schedule: async (work) => {
        await work();
      },
      remote: {
        // Adoption reads the replica's canonical active lifecycle page.
        readDispatchLifecycle: async (query) => {
          readQueries.push(query);
          return lifecycleReadFor([
            {
              runtimeSessionId,
              dispatchId,
              instanceId: "instance-codex",
              owner: "node:edge-node",
              process: "alive",
            },
          ])(query);
        },
        readRuntimeSession: async () => {
          const mapped = readEdgeRuntimeSessions(projection(startedAt, evidence));
          mappedProviderUnreachable = mapped[0]?.providerUnreachable;
          return mapped[0] ?? null;
        },
        readRuntimeDispatch: async () =>
          ({
            payload: { dispatchId },
            source: { kind: "node", nodeId: "edge-node" },
          }) as never,
        publish: async (draft) => {
          published.push({ type: draft.type, payload: draft.payload });
          if (draft.type === "runtime_session_liveness_changed" && draft.payload.providerUnreachable === null)
            cleared.resolve(draft.payload);
          return {
            event: {
              schema: "agent-runtime-event/v1",
              type: draft.type,
              occurredAt: new Date().toISOString(),
              payload: draft.payload,
            } as AgentRuntimeEventV1,
            receipt: { outcome: "applied" },
          };
        },
      } as never,
    });

    const recovery = await runtime.adopt();
    assert.equal(recovery[0]?.outcome, "ready");
    assert.equal((readQueries[0] as { readonly by?: string })?.by, "active");
    assert.ok(readQueries.some((query) => (query as { readonly by?: string }).by === "dispatch"));
    // The replica read is the only source of the persisted classification.
    assert.deepEqual(mappedProviderUnreachable, evidence);
    // Adoption may republish the liveness the center could not observe, but replaying durable
    // history must not clear the fault; only the next real frame does.
    assert.equal(
      published.some(
        (entry) => entry.type === "runtime_session_liveness_changed" && entry.payload.providerUnreachable === null,
      ),
      false,
    );

    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: new Date().toISOString(),
      event: { type: "item.completed", item: { type: "agent_message", text: "network restored" } },
    });
    const deadline = setTimeout(
      () => cleared.reject(new Error("adopted runtime never published the clearing event")),
      5_000,
    );
    try {
      assert.equal((await cleared.promise).providerUnreachable, null);
    } finally {
      clearTimeout(deadline);
    }
    // Only the first real progress frame clears the adopted fault; later progress stays silent.
    assert.equal(
      published.filter(
        (entry) => entry.type === "runtime_session_liveness_changed" && entry.payload.providerUnreachable === null,
      ).length,
      1,
    );
  } finally {
    runtime?.close();
    removeTempRepository(rootDir);
  }
});

test("an old head marker does not mask a newer tail progress stamp", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ha-provider-marker-order-")),
    worker = fixtureRuntimeProcess(t),
    now = Date.now(),
    startedAt = new Date(now - 60 * 60_000).toISOString(),
    oldMarkerAt = new Date(now - 40 * 60_000).toISOString(),
    newerProgressAt = new Date(now - 2 * 60_000).toISOString(),
    padding = "m".repeat(10_000);
  try {
    openDispatchStream(rootDir, {
      dispatchId,
      taskId,
      executionId: "execution-provider-stalled",
      runtimeSessionId,
      instanceId: "instance-codex",
      installationId: "installation-codex",
      kindId: "codex",
      startedAt,
      stallTimeoutMs: 5 * 60_000,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: worker.pid,
    });
    // An old daemon marker sits in the head window.
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_progress",
      occurredAt: oldMarkerAt,
      lastProgressAt: oldMarkerAt,
    });
    // Real progress P2 lands in the middle gap, after the head window.
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: oldMarkerAt,
      event: { type: "item.completed", item: { type: "agent_message", text: padding } },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: newerProgressAt,
      event: { type: "item.completed", item: { type: "agent_message", text: "newer progress" } },
    });
    // No daemon marker follows; the worker host stamps every reconnect with P2 instead.
    for (let index = 0; index < 20; index += 1) {
      appendRuntimeWorkerRecord(rootDir, dispatchId, {
        kind: "provider_event",
        occurredAt: new Date(now - 90_000 + index * 1_000).toISOString(),
        lastProgressAt: newerProgressAt,
        event: { type: "error", message: `${reconnectError} ${padding}` },
      });
    }
    const summary = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.equal(summary.lastProgressAt, newerProgressAt);

    const reads = (at: number) => localDispatchActivity(rootDir, startedAt, at);
    // P2 is only two minutes old: the old P1 marker must not trigger the classification.
    assert.equal(reads(now).providerUnreachable, undefined);
    assert.deepEqual(reads(now + 4 * 60_000).providerUnreachable, {
      state: "provider_unreachable",
      lastProgressAt: newerProgressAt,
      lastErrorAt: new Date(now - 90_000 + 19 * 1_000).toISOString(),
      lastError: `${reconnectError} ${padding}`,
    });
  } finally {
    removeTempRepository(rootDir);
  }
});
