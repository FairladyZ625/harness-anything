// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AgentRuntimeEventV1,
  RuntimeInstallation,
  RuntimeSession,
  TaskProjection,
} from "@harness-anything/kernel";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import {
  validateAgentRuntimeOverview,
  validateAgentRuntimeSession,
} from "../src/daemon-host/agent-runtime-contract.ts";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
  readDispatchProgressInfo,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { attachActiveRuntime, disposeActiveRuntimeObservations } from "../src/daemon-host/runtime-spawn-active.ts";
import { parseProviderFrame } from "../src/daemon-host/runtime-spawn-provider-frames.ts";
import { consumeProviderLine } from "../src/daemon-host/runtime-spawn-provider-stream.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { ActiveRuntime } from "../src/daemon-host/runtime-spawn-types.ts";
import { createDispatchProgressTracker } from "../src/runtime-engine/runtime-progress-signals.ts";
import {
  classifyChildProcessCommand,
  parsePosixProcessCommandRows,
  parseWindowsProcessCommandRows,
  summarizeDescendantProcesses,
} from "../src/runtime-engine/runtime-process-summary.ts";
import { active as runtimeFixture } from "./runtime-spawn-settlement.fixtures.ts";
import { lifecycleReadFor, lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function installFakeClock(startMs: number) {
  const originalNow = Date.now,
    originalSetTimeout = globalThis.setTimeout,
    originalClearTimeout = globalThis.clearTimeout,
    timers: Array<{ readonly callback: () => void; readonly unref: () => void }> = [];
  let current = startMs;
  Date.now = () => current;
  globalThis.setTimeout = ((callback: () => void) => {
    const timer = { callback, unref: () => undefined };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer) => {
    const index = timers.indexOf(timer as (typeof timers)[number]);
    if (index >= 0) timers.splice(index, 1);
  }) as typeof clearTimeout;
  return {
    timers,
    set: (value: number) => {
      current = value;
    },
    restore: () => {
      Date.now = originalNow;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}

test("progress tracker ignores heartbeats, faults, and consecutive duplicate commands until real work occurs", () => {
  const tracker = createDispatchProgressTracker("codex");
  assert.equal(tracker.observeProviderEvent({ type: "ping" }, "2026-12-09T00:00:01.000Z").substantive, false);
  assert.equal(
    tracker.observeProviderEvent({ type: "turn.failed", error: { message: "boom" } }, "2026-12-09T00:00:02.000Z")
      .substantive,
    false,
  );
  assert.equal(
    tracker.observeProviderEvent(
      {
        type: "item.completed",
        item: { id: "c1", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
      "2026-12-09T00:00:03.000Z",
    ).substantive,
    true,
  );
  // Repeating the same polling command must not refresh substantive progress.
  assert.equal(
    tracker.observeProviderEvent(
      {
        type: "item.completed",
        item: { id: "c2", type: "command_execution", command: "Get-ChildItem   .harness-test-logs" },
      },
      "2026-12-09T00:00:04.000Z",
    ).substantive,
    false,
  );
  assert.equal(
    tracker.observeProviderEvent(
      {
        type: "item.completed",
        item: { id: "c3", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
      "2026-12-09T00:00:05.000Z",
    ).substantive,
    false,
  );
  assert.equal(tracker.suspectedPollingLoop(), true);
  // A different command advances progress.
  assert.equal(
    tracker.observeProviderEvent(
      { type: "item.completed", item: { id: "c4", type: "command_execution", command: "npm test" } },
      "2026-12-09T00:00:06.000Z",
    ).substantive,
    true,
  );
  assert.equal(tracker.suspectedPollingLoop(), false);
  // A workspace change resets duplicate-command suppression so re-running the test command counts.
  tracker.noteWorkspaceActivity();
  assert.equal(
    tracker.observeProviderEvent(
      { type: "item.completed", item: { id: "c5", type: "command_execution", command: "npm test" } },
      "2026-12-09T00:00:07.000Z",
    ).substantive,
    true,
  );
  assert.deepEqual(tracker.recentCommands(), [
    { command: "npm test", repeatCount: 2, lastObservedAt: "2026-12-09T00:00:07.000Z" },
    {
      command: "Get-ChildItem .harness-test-logs",
      repeatCount: 3,
      lastObservedAt: "2026-12-09T00:00:05.000Z",
    },
  ]);
  assert.equal(tracker.suspectedPollingLoop(), false);
  const alternatingPollTracker = createDispatchProgressTracker("codex");
  assert.equal(
    alternatingPollTracker.observeProviderEvent({
      type: "item.completed",
      item: { id: "p1", type: "command_execution", command: "Get-ChildItem ." },
    }).substantive,
    true,
  );
  assert.equal(
    alternatingPollTracker.observeProviderEvent({
      type: "item.completed",
      item: { id: "p2", type: "command_execution", command: "pwd" },
    }).substantive,
    true,
  );
  assert.equal(
    alternatingPollTracker.observeProviderEvent({
      type: "item.completed",
      item: { id: "p3", type: "command_execution", command: "Get-ChildItem ." },
    }).substantive,
    false,
  );
  assert.equal(
    alternatingPollTracker.observeProviderEvent({
      type: "item.completed",
      item: { id: "p4", type: "command_execution", command: "pwd" },
    }).substantive,
    false,
  );
});

test("Pi repeated pwd does not advance watchdog progress on start or completion", () => {
  const tracker = createDispatchProgressTracker("pi");
  function runPwd(toolCallId: string, second: number) {
    const tool = { toolCallId, toolName: "bash" };
    const start = { ...tool, type: "tool_execution_start", args: { command: "pwd" } };
    const end = { ...tool, type: "tool_execution_end", isError: false };
    return [
      tracker.observeProviderEvent(start, `2026-12-09T00:00:0${second}Z`).substantive,
      tracker.observeProviderEvent(end, `2026-12-09T00:00:0${second + 1}Z`).substantive,
    ];
  }
  assert.deepEqual(runPwd("first", 0), [true, true]);
  assert.deepEqual(runPwd("repeat", 2), [false, false]);
});

test("Pi JSON events report message and tool progress while session metadata stays quiet", () => {
  const tracker = createDispatchProgressTracker("pi");
  assert.equal(
    tracker.observeProviderEvent({ type: "session", id: "session-1" }, "2026-12-09T00:00:00.000Z").substantive,
    false,
  );
  assert.equal(
    tracker.observeProviderEvent(
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Working" } },
      "2026-12-09T00:00:01.000Z",
    ).substantive,
    true,
  );
  assert.equal(
    tracker.observeProviderEvent(
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "npm test" } },
      "2026-12-09T00:00:02.000Z",
    ).substantive,
    true,
  );
});

test("dispatch-stream summary keeps lastProgressAt anchored across heartbeats and duplicate commands", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-dispatch-progress-clock-"));
  try {
    const dispatchId = "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa";
    const stream = openDispatchStream(rootDir, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId: "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
      instanceId: "instance-codex",
      kindId: "codex",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: "2026-12-09T00:00:00.000Z",
      pid: 4242,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: "2026-12-09T00:00:10.000Z",
      event: {
        type: "item.completed",
        item: { id: "cmd-1", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: "2026-12-09T00:00:20.000Z",
      event: {
        type: "item.completed",
        item: { id: "cmd-2", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: "2026-12-09T00:00:30.000Z",
      event: { type: "ping" },
    });
    const beforeEdit = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.equal(beforeEdit.lastProgressAt, "2026-12-09T00:00:10.000Z");

    stream.appendWorkspaceActivity("2026-12-09T00:00:40.000Z");
    const afterEdit = readDispatchStreamSummary(rootDir, dispatchId)!;
    assert.equal(afterEdit.lastProgressAt, "2026-12-09T00:00:40.000Z");

    const info = readDispatchProgressInfo(rootDir, dispatchId)!;
    assert.equal(info.lastObservedAt, afterEdit.lastObservedAt);
    assert.equal(info.lastWorkspaceActivityAt, "2026-12-09T00:00:40.000Z");
    assert.deepEqual(info.recentCommands, [
      {
        command: "Get-ChildItem .harness-test-logs",
        repeatCount: 2,
        lastObservedAt: "2026-12-09T00:00:20.000Z",
      },
    ]);
    assert.equal(info.suspectedPollingLoop, true);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("watchdog does not reset stall deadline on repeated polling commands or heartbeat frames", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-watchdog-low-entropy-"));
  const startMs = Date.parse("2026-12-09T01:00:00.000Z");
  const clock = installFakeClock(startMs);
  const scheduled: Array<Promise<void>> = [];
  const terminators: string[] = [];
  let runtime: ActiveRuntime | undefined;
  try {
    const dispatchId = "dispatch_bbbbbbbbbbbbbbbbbbbbbbbb",
      runtimeSessionId = "runtime_bbbbbbbbbbbbbbbbbbbbbbbb",
      stream = openDispatchStream(rootDir, {
        dispatchId,
        runtimeSessionId,
        kindId: "codex",
        startedAt: new Date(startMs).toISOString(),
      });
    runtime = runtimeFixture({
      kindId: "codex",
      runtimeSessionId,
      dispatchId,
      stream: stream as never,
      cwd: rootDir,
      lastProgressAtMs: startMs,
      lastRealProgressAtMs: startMs,
      stallTimeoutMs: 10_000,
      process: {
        pid: 4321,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
        terminateTree: async () => undefined,
        liveDescendantPids: async () => ({ available: true, pids: [] }),
      },
    });
    const context = {
      exiting: new Set<string>(),
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      input: {
        repoId: "canonical",
        rootDir,
        now: () => new Date(Date.now()).toISOString(),
        stream: { publish: () => undefined },
        remote: {
          readDispatchLifecycle: lifecycleReadFor([
            {
              runtimeSessionId,
              dispatchId,
              instanceId: runtime.instanceId,
              process: "alive",
            },
          ]),
        },
        schedule: (work: () => void | Promise<void>) => scheduled.push(Promise.resolve(work())),
      },
      parseProviderFrame,
      isStructuredSuccessResult: () => false,
      bindProvider: async () => undefined,
      markProtocolError: () => assert.fail("unexpected protocol error"),
      publishRuntimeEvent: async () => ({}),
      publishExit: async (active: ActiveRuntime) => {
        terminators.push(active.runtimeSessionId);
      },
    } as unknown as RuntimeSpawnerContext;
    attachActiveRuntime(context, runtime);

    // First command advances progress to startMs + 2_000.
    clock.set(startMs + 2_000);
    await consumeProviderLine(
      context,
      runtime,
      JSON.stringify({
        type: "item.completed",
        item: { id: "poll-1", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      }),
    );
    assert.equal(runtime.lastProgressAtMs, startMs + 2_000);

    // Repeated polling command and heartbeat at startMs + 8_000 must NOT move lastProgressAtMs.
    clock.set(startMs + 8_000);
    await consumeProviderLine(
      context,
      runtime,
      JSON.stringify({
        type: "item.completed",
        item: { id: "poll-2", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      }),
    );
    await consumeProviderLine(context, runtime, JSON.stringify({ type: "ping" }));
    assert.equal(runtime.lastProgressAtMs, startMs + 2_000);

    // At startMs + 12_000 (10_000ms after poll-1), the watchdog stalls despite poll-2 and ping at +8_000.
    clock.set(startMs + 12_000);
    const timer = clock.timers.shift();
    assert.ok(timer);
    timer.callback();
    await Promise.all(scheduled.splice(0));
    assert.equal(runtime.stalledAt, new Date(startMs + 12_000).toISOString());
    assert.deepEqual(terminators, [runtimeSessionId]);
  } finally {
    if (runtime) disposeActiveRuntimeObservations(runtime);
    clock.restore();
    removeTempRepository(rootDir);
  }
});

test("process summary classifies test vs download vs build processes and degrades safely", () => {
  assert.equal(classifyChildProcessCommand("npx vitest run packages/gui/test/foo.vitest.ts"), "test");
  assert.equal(classifyChildProcessCommand("node --test packages/daemon/test/bar.test.ts"), "test");
  assert.equal(classifyChildProcessCommand("curl -L https://example.com/electron.zip"), "download");
  assert.equal(classifyChildProcessCommand("node node_modules/electron/install.js"), "download");
  assert.equal(classifyChildProcessCommand("npx tsc --noEmit"), "build");
  assert.equal(classifyChildProcessCommand("python3 helper.py"), "other");

  const posixRows = parsePosixProcessCommandRows(
    [
      "  100     1 codex exec --json",
      "  101   100 node --test packages/daemon/test/foo.test.ts",
      "  102   101 curl -sSL https://user:secret@example.com/file?token=abc123456",
      "  200     1 unrelated-daemon",
    ].join("\n"),
  );
  const summary = summarizeDescendantProcesses(100, { available: true, rows: posixRows });
  assert.equal(summary.available, true);
  assert.deepEqual(summary.processes, [
    { pid: 101, command: "node --test packages/daemon/test/foo.test.ts", category: "test" },
    { pid: 102, command: "curl -sSL https://[REDACTED]@example.com/file?token=[REDACTED]", category: "download" },
  ]);

  const winRows = parseWindowsProcessCommandRows(
    JSON.stringify([
      { ProcessId: 500, ParentProcessId: 1, Name: "node.exe", CommandLine: "node worker.js" },
      { ProcessId: 501, ParentProcessId: 500, Name: "node.exe", CommandLine: "npx vitest run" },
    ]),
  );
  assert.deepEqual(summarizeDescendantProcesses(500, { available: true, rows: winRows }), {
    available: true,
    processes: [{ pid: 501, command: "npx vitest run", category: "test" }],
  });

  assert.deepEqual(summarizeDescendantProcesses(100, { available: false, rows: [] }), {
    available: false,
    processes: [],
  });
});

test("agent-runtime-read exposes progressSummary in overview and session reads and degrades cleanly", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-read-progress-")),
    dispatchId = "dispatch_cccccccccccccccccccccccc",
    runtimeSessionId = "runtime_cccccccccccccccccccccccc",
    startedAt = "2026-12-09T02:00:00.000Z",
    worktreeChangeAt = "2026-12-09T02:04:00.000Z",
    now = "2026-12-09T02:05:30.000Z";
  try {
    const stream = openDispatchStream(rootDir, {
      dispatchId,
      taskId: "task-progress",
      executionId: "exe-progress",
      runtimeSessionId,
      instanceId: "instance-codex",
      kindId: "codex",
      startedAt,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "process_started",
      occurredAt: startedAt,
      pid: 700,
    });
    stream.appendWorkspaceActivity(worktreeChangeAt);
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: "2026-12-09T02:04:30.000Z",
      event: {
        type: "item.completed",
        item: { id: "cmd-a", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, {
      kind: "provider_event",
      occurredAt: "2026-12-09T02:05:00.000Z",
      event: {
        type: "item.completed",
        item: { id: "cmd-b", type: "command_execution", command: "Get-ChildItem .harness-test-logs" },
      },
    });

    const sessionRow: RuntimeSession = {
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
        lastObservedAt: now,
      },
      installationRow: RuntimeInstallation = {
        installationId: "installation-codex",
        kindId: "codex",
        protocolFamily: "codex",
        hostRef: "host",
        version: "1.0.0",
        discoverySource: "hook",
        effectiveCapabilities: [],
        lastObservedAt: startedAt,
      },
      dispatchEvent = {
        schema: "agent-runtime-event/v1",
        type: "runtime_dispatch_requested",
        occurredAt: startedAt,
        payload: {
          dispatchId,
          runtimeSessionId,
          taskId: "task-progress",
          executionId: "exe-progress",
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
            providerId: "openai",
            model: "gpt-5",
            reasoningEffort: null,
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "subscription",
          },
        },
      } as unknown as Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>,
      projection = {
        readDispatchLifecycle: lifecycleReadForSync([{ runtimeSessionId, dispatchId, process: "alive" }]),
        readCut: () => ({ status: "ready", watermark: 1, sourceRevision: 1 }),
        readRuntimeSessions: () => [sessionRow],
        readRuntimeSession: () => sessionRow,
        readRuntimeDispatch: () => dispatchEvent,
        readRuntimeInstallations: () => [installationRow],
        readRuntimeInstallation: () => installationRow,
        readRuntimeSessionEventsByType: () => [],
        currentLease: () => null,
      } as unknown as TaskProjection;

    const reads = makeAgentRuntimeReadModel({
      store: { readContentBlob: () => null },
      projection,
      rootDir,
      now: () => now,
      readProcessTable: () => ({
        available: true,
        rows: [
          { pid: 700, parentPid: 1, command: "codex exec" },
          { pid: 701, parentPid: 700, command: "node --test packages/daemon/test/runtime-spawn.integration.test.ts" },
        ],
      }),
    });
    const overview = reads.overview({});
    assert.deepEqual(validateAgentRuntimeOverview(overview), []);
    assert.deepEqual(overview.sessions[0]?.progressSummary, {
      elapsedSec: 330,
      sinceLastWorktreeChangeSec: 90,
      recentCommands: [
        {
          command: "Get-ChildItem .harness-test-logs",
          repeatCount: 2,
          lastObservedAt: "2026-12-09T02:05:00.000Z",
        },
      ],
      suspectedPollingLoop: true,
      activeChildProcesses: {
        available: true,
        processes: [
          {
            pid: 701,
            command: "node --test packages/daemon/test/runtime-spawn.integration.test.ts",
            category: "test",
          },
        ],
      },
    });
    const detail = reads.session({ runtimeSessionId });
    assert.deepEqual(validateAgentRuntimeSession(detail), []);
    assert.deepEqual(detail.session.progressSummary, overview.sessions[0]?.progressSummary);

    // Safe degradation when process table reading is unavailable.
    const degradedReads = makeAgentRuntimeReadModel({
      store: { readContentBlob: () => null },
      projection,
      rootDir,
      now: () => now,
      readProcessTable: () => ({ available: false, rows: [] }),
    });
    const degraded = degradedReads.session({ runtimeSessionId });
    assert.deepEqual(validateAgentRuntimeSession(degraded), []);
    assert.deepEqual(degraded.session.progressSummary?.activeChildProcesses, {
      available: false,
      processes: [],
    });

    // Synthetic/non-canonical dispatch IDs (e.g. benchmark fixtures like "dispatch-center-bench")
    // must degrade to omitted progressSummary rather than throwing "dispatch id is invalid".
    assert.equal(readDispatchProgressInfo(rootDir, "dispatch-center-bench"), null);
    const syntheticDispatchEvent = {
      ...dispatchEvent,
      payload: { ...dispatchEvent.payload, dispatchId: "dispatch-center-bench" },
    } as unknown as Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>;
    const syntheticProjection = {
      ...projection,
      readRuntimeDispatch: () => syntheticDispatchEvent,
    } as unknown as TaskProjection;
    const syntheticReads = makeAgentRuntimeReadModel({
      store: { readContentBlob: () => null },
      projection: syntheticProjection,
      rootDir,
      now: () => now,
      readProcessTable: () => ({ available: false, rows: [] }),
    });
    const syntheticOverview = syntheticReads.overview({});
    assert.deepEqual(validateAgentRuntimeOverview(syntheticOverview), []);
    assert.equal(syntheticOverview.sessions[0]?.progressSummary, undefined);
    const syntheticDetail = syntheticReads.session({ runtimeSessionId });
    assert.deepEqual(validateAgentRuntimeSession(syntheticDetail), []);
    assert.equal(syntheticDetail.session.progressSummary, undefined);
  } finally {
    removeTempRepository(rootDir);
  }
});
