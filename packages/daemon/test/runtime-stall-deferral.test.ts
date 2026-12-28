// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
  type DispatchStallEvidence,
} from "../src/daemon-host/dispatch-stream.ts";
import {
  adoptNativeProcess,
  descendantProcessRows,
  liveDescendantPidsOf,
  parseWindowsProcessRows,
} from "../src/daemon-host/runtime-spawn-process.ts";
import { createFleetEdgeRuntimeWorkQueue } from "../src/daemon-host/fleet-edge-runtime-read.ts";
import { attachActiveRuntime, disposeActiveRuntimeObservations } from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { ActiveRuntime } from "../src/daemon-host/runtime-spawn-types.ts";
import { active as runtimeFixture } from "./runtime-spawn-settlement.fixtures.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

/** Fake clock + timer queue: the watchdog test must decide deadline behavior without wall time. */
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

function watchdogFixture(options: {
  readonly rootDir: string;
  readonly nowMs: number;
  readonly liveChildPids: readonly number[] | null;
  readonly captured: Array<{ readonly occurredAt: string; readonly evidence: DispatchStallEvidence | undefined }>;
}) {
  const dispatchId = "dispatch_0000000000000000000000aa",
    runtimeSessionId = "runtime_0000000000000000000000aa",
    baseStream = openDispatchStream(options.rootDir, {
      dispatchId,
      runtimeSessionId,
      startedAt: "2026-10-28T00:00:00.000Z",
    }),
    stream = {
      ...baseStream,
      appendStalled: (occurredAt: string, evidence?: DispatchStallEvidence) => {
        options.captured.push({ occurredAt, evidence });
        baseStream.appendStalled(occurredAt, evidence);
      },
    },
    runtime = runtimeFixture({
      process: {
        pid: 4321,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
        terminateTree: async () => undefined,
        liveDescendantPids: async () =>
          options.liveChildPids === null ? { available: false } : { available: true, pids: options.liveChildPids },
      },
      runtimeSessionId,
      dispatchId,
      stream: stream as never,
      cwd: options.rootDir,
      lastProgressAtMs: options.nowMs,
      stallTimeoutMs: 10_000,
    });
  return runtime;
}

function watchdogContext(
  runtime: ActiveRuntime,
  rootDir: string,
  scheduled: Array<Promise<void>>,
  terminators: string[],
): RuntimeSpawnerContext {
  return {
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
            runtimeSessionId: runtime.runtimeSessionId,
            dispatchId: runtime.dispatchId,
            instanceId: runtime.instanceId,
            process: "alive",
          },
        ]),
      },
      schedule: (work: () => void | Promise<void>) => scheduled.push(Promise.resolve(work())),
    },
    resultMediaType: "text/plain; charset=utf-8",
    runtimeResultText: () => "",
    markProtocolError: () => undefined,
    publishRuntimeEvent: async () => ({}),
    publishExit: async (active: ActiveRuntime) => {
      terminators.push(active.runtimeSessionId);
    },
  } as unknown as RuntimeSpawnerContext;
}

async function fireNextTimer(
  clock: ReturnType<typeof installFakeClock>,
  scheduled: Array<Promise<void>>,
): Promise<void> {
  const timer = clock.timers.shift();
  assert.ok(timer, "the watchdog must have an armed timer");
  timer.callback();
  await Promise.all(scheduled.splice(0));
}

test("live descendants defer the stall regardless of provider frame activity", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stall-deferral-")),
    nowMs = 1_000_000,
    clock = installFakeClock(nowMs);
  const captured: Array<{ occurredAt: string; evidence: DispatchStallEvidence | undefined }> = [],
    scheduled: Array<Promise<void>> = [],
    terminators: string[] = [];
  try {
    const runtime = watchdogFixture({ rootDir, nowMs, liveChildPids: [5555, 6666], captured }),
      context = watchdogContext(runtime, rootDir, scheduled, terminators);
    attachActiveRuntime(context, runtime);
    assert.equal(clock.timers.length, 1);

    clock.set(nowMs + 10_000);
    await fireNextTimer(clock, scheduled);
    assert.equal(runtime.stalledAt, null, "a running tool with live children is not a stall");
    assert.deepEqual(terminators, []);
    assert.equal(clock.timers.length, 1, "the watchdog re-arms instead of cancelling");

    // The watchdog keeps observing the live subtree instead of inventing a provider timeout.
    clock.set(nowMs + 20_000);
    await fireNextTimer(clock, scheduled);
    assert.equal(runtime.stalledAt, null, "a command still running in the child process is not a stall");
    assert.deepEqual(terminators, []);
    disposeActiveRuntimeObservations(runtime);
  } finally {
    clock.restore();
    removeTempRepository(rootDir);
  }
});

test("a provider frame is not required to keep an active child command alive", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stall-renewal-")),
    nowMs = 2_000_000,
    clock = installFakeClock(nowMs);
  const captured: Array<{ occurredAt: string; evidence: DispatchStallEvidence | undefined }> = [],
    scheduled: Array<Promise<void>> = [],
    terminators: string[] = [];
  try {
    const runtime = watchdogFixture({ rootDir, nowMs, liveChildPids: [7777], captured }),
      context = watchdogContext(runtime, rootDir, scheduled, terminators);
    attachActiveRuntime(context, runtime);

    clock.set(nowMs + 10_000);
    await fireNextTimer(clock, scheduled);
    assert.equal(runtime.stalledAt, null);

    clock.set(nowMs + 20_000);
    await fireNextTimer(clock, scheduled);
    assert.equal(runtime.stalledAt, null);
    assert.equal(terminators.length, 0);
    disposeActiveRuntimeObservations(runtime);
  } finally {
    clock.restore();
    removeTempRepository(rootDir);
  }
});

for (const exitDuring of ["edge backlog", "lifecycle read"] as const)
  test(
    `a queued stall check yields to durable output and process_exit during ${exitDuring}`,
    { timeout: 10_000 },
    async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stall-exit-")),
        nowMs = 2_000_000,
        clock = installFakeClock(nowMs),
        runtime = watchdogFixture({ rootDir, nowMs, liveChildPids: [], captured: [] }),
        reader = adoptNativeProcess(rootDir, runtime.dispatchId, process.pid),
        received: string[] = [],
        settled = Promise.withResolvers<number | null>(),
        blocked = Promise.withResolvers<void>(),
        queue = createFleetEdgeRuntimeWorkQueue((error) => settled.reject(error));
      const live = {
        ...runtime,
        process: {
          ...reader,
          terminateTree: async () => assert.fail("cannot kill an exited worker"),
          liveDescendantPids: async () => ({ available: true as const, pids: [] }),
        },
      };
      const base = watchdogContext(live, rootDir, [], []);
      const event = { type: "turn.completed" };
      const finish = () => {
        live.stream.appendProviderEvent(event, base.input.now());
        appendRuntimeWorkerRecord(rootDir, live.dispatchId, {
          kind: "process_exit",
          exitCode: 0,
          occurredAt: base.input.now(),
        });
      };
      const remote = base.input.remote!;
      const context = {
        ...base,
        input: {
          ...base.input,
          schedule: queue.schedule,
          remote: {
            ...remote,
            readDispatchLifecycle: async (query) => {
              if (exitDuring === "lifecycle read") finish();
              return remote.readDispatchLifecycle(query);
            },
          },
        },
        consumeChunk: async (_active, chunk) => {
          if (chunk) received.push(chunk.trim());
        },
        consumeLine: async (_active, line) => {
          received.push(line);
        },
        publishExit: async (_active, code) => {
          settled.resolve(code);
        },
      } satisfies RuntimeSpawnerContext;
      try {
        void queue.schedule(() => blocked.promise);
        attachActiveRuntime(context, live);
        clock.set(nowMs + live.stallTimeoutMs);
        clock.timers.shift()!.callback();
        if (exitDuring === "edge backlog") finish();
        clock.restore();
        blocked.resolve();
        assert.equal(await settled.promise, 0);
        assert.equal(live.stalledAt, null);
        assert.deepEqual(received, [JSON.stringify(event)]);
      } finally {
        clock.restore();
        blocked.resolve();
        queue.close();
        reader.release?.();
        await disposeActiveRuntimeObservations(live);
        removeTempRepository(rootDir);
      }
    },
  );

test("no live child process still triggers the stall at the base deadline", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-stall-negative-")),
    nowMs = 3_000_000,
    clock = installFakeClock(nowMs);
  const captured: Array<{ occurredAt: string; evidence: DispatchStallEvidence | undefined }> = [],
    scheduled: Array<Promise<void>> = [],
    terminators: string[] = [];
  try {
    const fixture = watchdogFixture({ rootDir, nowMs, liveChildPids: [], captured }),
      reader = adoptNativeProcess(rootDir, fixture.dispatchId, process.pid),
      runtime = {
        ...fixture,
        process: {
          ...reader,
          liveDescendantPids: async () => ({ available: true as const, pids: [] }),
          terminateTree: async () => undefined,
        },
      },
      context = watchdogContext(runtime, rootDir, scheduled, terminators);
    t.after(() => reader.release?.());
    attachActiveRuntime(context, runtime);

    clock.set(nowMs + 10_000);
    await fireNextTimer(clock, scheduled);
    await Promise.all(scheduled);
    assert.equal(runtime.stalledAt, new Date(nowMs + 10_000).toISOString());
    assert.deepEqual(terminators, [runtime.runtimeSessionId]);
    assert.deepEqual(captured[0]?.evidence?.liveProcessPids, []);
    disposeActiveRuntimeObservations(runtime);
  } finally {
    clock.restore();
    removeTempRepository(rootDir);
  }
});

test("Windows process rows parse and traverse a multi-level descendant tree", () => {
  const rows = parseWindowsProcessRows(
    JSON.stringify([
      { ProcessId: 100, ParentProcessId: 1 },
      { ProcessId: 101, ParentProcessId: 100 },
      { ProcessId: 102, ParentProcessId: 101 },
      { ProcessId: 103, ParentProcessId: 999 },
      { ProcessId: "invalid", ParentProcessId: 100 },
    ]),
  );
  assert.deepEqual(rows, [
    { pid: 100, parentPid: 1, processGroupId: 0 },
    { pid: 101, parentPid: 100, processGroupId: 0 },
    { pid: 102, parentPid: 101, processGroupId: 0 },
    { pid: 103, parentPid: 999, processGroupId: 0 },
  ]);
  assert.deepEqual(
    descendantProcessRows(rows, 100).map(({ pid }) => pid),
    [100, 101, 102],
  );
  assert.deepEqual(parseWindowsProcessRows(JSON.stringify({ ProcessId: 103, ParentProcessId: 100 })), [
    { pid: 103, parentPid: 100, processGroupId: 0 },
  ]);
});

test("Windows process rows produce no descendants for an unrelated root", () => {
  const rows = parseWindowsProcessRows(JSON.stringify([{ ProcessId: 200, ParentProcessId: 1 }]));
  assert.deepEqual(descendantProcessRows(rows, 999), []);
});

test(
  "Windows live descendant probe observes a real child process",
  { skip: process.platform === "win32" ? false : "requires Windows Win32 process table semantics" },
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      await once(child, "spawn");
      const probe = await liveDescendantPidsOf(process.pid);
      assert.equal(probe.available, true);
      if (probe.available) assert.ok(probe.pids.includes(child.pid ?? -1));
    } finally {
      child.kill();
      await once(child, "close").catch(() => undefined);
    }
  },
);
