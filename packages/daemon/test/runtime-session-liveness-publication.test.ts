// harness-test-tier: fast
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import workerThreads from "node:worker_threads";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  attachActiveRuntime,
  createActiveRuntime,
  disposeActiveRuntimeObservations,
} from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { ActiveRuntime, RuntimeProcessObservation } from "../src/daemon-host/runtime-spawn-types.ts";
import { tasklessSettlementRuntime } from "./runtime-spawn-settlement.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const startAt = Date.parse("2026-12-05T12:00:00.000Z"),
  debounceMs = 15_000,
  heartbeatMs = Math.floor(daemonRuntimePolicy.defaultValue.runtime.recoveryStuckAfterMs / 2);

function livenessFixture(t: TestContext, cloud = true, attemptSettled = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startAt });
  const root = mkdtempSync(path.join(tmpdir(), "runtime-liveness-publication-")),
    worker = Object.assign(new EventEmitter(), {
      unref: () => undefined,
      postMessage: (message: { readonly kind?: string; readonly id?: number }) => {
        if (message.kind === "close") queueMicrotask(() => worker.emit("message", { kind: "closed", id: message.id }));
        else if (message.kind === "shutdown") queueMicrotask(() => worker.emit("exit", 0));
      },
      terminate: async () => 1,
    });
  t.mock.method(workerThreads, "Worker", function FakeWorker() {
    return worker;
  } as never);
  syncBuiltinESMExports();
  const base = tasklessSettlementRuntime(root, null);
  let observeLiveness: ((live: boolean) => void | Promise<void>) | undefined,
    observeOutput: ((chunk: string) => void | Promise<void>) | undefined,
    observeExit:
      | ((code: number | null, lossReason?: string, observation?: RuntimeProcessObservation) => void)
      | undefined;
  const process = {
    onOutput: (listener: (chunk: string) => void | Promise<void>) => {
      observeOutput = listener;
    },
    onErrorOutput: () => undefined,
    onExit: (listener: (code: number | null, lossReason?: string, observation?: RuntimeProcessObservation) => void) => {
      observeExit = listener;
    },
    ...(cloud
      ? {
          cloud: {
            stop: async () => true,
            hasStopProof: () => false,
            onLiveness: (listener: (live: boolean) => void | Promise<void>) => {
              observeLiveness = listener;
            },
            steer: () => undefined,
          },
        }
      : { pid: 12_345, terminate: () => undefined }),
  };
  let lifecycleReadCount = 0,
    lifecycleRow = {
      attempt: { runtimeSessionId: base.runtimeSessionId, process: "alive" },
      policy: { attemptSettled },
    };
  const runtime = createActiveRuntime({
      ...base,
      lastProgressAtMs: startAt,
      lastRealProgressAtMs: startAt,
      lastCanonicalActivityAtMs: startAt,
      process,
    } as never) as ActiveRuntime,
    events: Array<{ type: string; payload: Record<string, unknown>; opId: string }> = [],
    scheduled: Array<() => void | Promise<void>> = [],
    context = {
      input: {
        rootDir: root,
        now: () => new Date().toISOString(),
        remote: {
          readDispatchLifecycle: async () => {
            lifecycleReadCount += 1;
            return {
              status: "ready",
              watermark: 0,
              sourceRevision: 0,
              rows: [lifecycleRow],
            };
          },
        },
        schedule: (work: () => void | Promise<void>) => scheduled.push(work),
      },
      processes: new Map([[runtime.runtimeSessionId, runtime]]),
      exiting: new Set<string>(),
      consumeChunk: async () => undefined,
      publishRuntimeEvent: async (type: string, payload: Record<string, unknown>, opId: string) => {
        events.push({ type, payload, opId });
        lifecycleRow = {
          ...lifecycleRow,
          attempt: {
            ...lifecycleRow.attempt,
            process: payload.liveness === "live" ? "alive" : "unknown",
          },
        };
        return {};
      },
      publishExit: async () => undefined,
    } as unknown as RuntimeSpawnerContext;
  attachActiveRuntime(context, runtime);
  if (cloud) assert.ok(observeLiveness);
  const drain = async () => {
    while (scheduled.length > 0) await scheduled.shift()!();
  };
  t.after(async () => {
    await disposeActiveRuntimeObservations(runtime);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    removeTempRepository(root);
  });
  return {
    events,
    get lifecycleReadCount() {
      return lifecycleReadCount;
    },
    observe: async (live: boolean) => {
      observeLiveness!(live);
      await drain();
    },
    progress: () => runtime.recordProviderProgress!(true),
    emitOutput: async () => {
      observeOutput!("provider output");
      await drain();
    },
    cancel: () => {
      runtime.cancelRequested = true;
    },
    unCancel: () => {
      runtime.cancelRequested = false;
    },
    stall: () => {
      runtime.stalledAt = new Date(startAt).toISOString();
    },
    emitExitObservation: async () => {
      observeExit!(null, "runtime process exited", {
        runtimeSessionId: runtime.runtimeSessionId,
        liveness: "unknown",
      });
      await drain();
    },
    drain,
  };
}

test("stable liveness does not republish until the heartbeat cooling window", async (t) => {
  const fixture = livenessFixture(t);
  await fixture.emitOutput();
  assert.equal(fixture.events.length, 0);
  assert.equal(fixture.lifecycleReadCount, 0);

  t.mock.timers.tick(heartbeatMs - 1);
  await fixture.emitOutput();
  assert.equal(fixture.events.length, 0);

  t.mock.timers.tick(1);
  await fixture.emitOutput();
  assert.deepEqual(
    fixture.events.map(({ payload, opId }) => ({ liveness: payload.liveness, opId })),
    [
      {
        liveness: "live",
        opId: `runtime-activity-runtime-taskless-missing-${Math.floor((startAt + heartbeatMs) / heartbeatMs)}`,
      },
    ],
  );

  await fixture.emitOutput();
  assert.equal(fixture.events.length, 1);
  assert.equal(fixture.lifecycleReadCount, 0);
});

test("a transient liveness flip that returns inside the debounce window is suppressed", async (t) => {
  const fixture = livenessFixture(t);
  await fixture.observe(false);
  t.mock.timers.tick(debounceMs - 1);
  await fixture.observe(true);
  t.mock.timers.tick(1);
  await fixture.drain();

  assert.deepEqual(fixture.events, []);
});

test("a sustained liveness flip is published after the debounce window", async (t) => {
  const fixture = livenessFixture(t);
  await fixture.observe(false);
  t.mock.timers.tick(debounceMs - 1);
  await fixture.drain();
  assert.deepEqual(fixture.events, []);

  t.mock.timers.tick(1);
  await fixture.drain();
  assert.deepEqual(
    fixture.events.map(({ payload }) => payload.liveness),
    ["unknown"],
  );
  assert.equal(fixture.lifecycleReadCount, 1);
});

test("repeated identical liveness candidates do not restart the debounce timer", async (t) => {
  const fixture = livenessFixture(t);
  await fixture.observe(false);
  t.mock.timers.tick(Math.floor(debounceMs / 2));
  await fixture.observe(false);
  t.mock.timers.tick(debounceMs - Math.floor(debounceMs / 2));
  await fixture.drain();

  assert.deepEqual(
    fixture.events.map(({ payload }) => payload.liveness),
    ["unknown"],
  );
  assert.equal(fixture.lifecycleReadCount, 1);
});

test("activity heartbeats retain cancellation and stall guards", async (t) => {
  const fixture = livenessFixture(t, false);
  t.mock.timers.tick(heartbeatMs);
  await fixture.cancel();
  await fixture.emitOutput();
  assert.equal(fixture.events.length, 0);

  await fixture.unCancel();
  await fixture.stall();
  await fixture.emitOutput();
  assert.equal(fixture.events.length, 0);
});

test("a process exit observation publishes immediately without waiting for the cloud debounce", async (t) => {
  const fixture = livenessFixture(t, false, true);
  await fixture.emitExitObservation();

  assert.deepEqual(
    fixture.events.map(({ payload }) => payload.liveness),
    ["unknown"],
  );
});

test("live checkpoints coalesce across output and cloud while stable process flips remain durable", async (t) => {
  const fixture = livenessFixture(t);
  for (let minute = 1; minute <= 15; minute++) {
    t.mock.timers.tick(60_000 - debounceMs);
    await fixture.observe(true);
    t.mock.timers.tick(debounceMs);
    await fixture.drain();
    await fixture.progress();
    await fixture.emitOutput();
  }
  assert.deepEqual(
    fixture.events.map(({ payload }) => payload.liveness),
    ["live", "live", "live"],
  );
  for (const live of [false, true]) {
    await fixture.observe(live);
    t.mock.timers.tick(debounceMs);
    await fixture.drain();
  }
  assert.deepEqual(
    fixture.events.slice(3).map(({ payload }) => payload.liveness),
    ["unknown", "live"],
  );
});

test("new progress after a confirmed unknown process is durable within the same heartbeat bucket", async (t) => {
  const fixture = livenessFixture(t);
  t.mock.timers.tick(heartbeatMs);
  await fixture.progress();
  await fixture.observe(false);
  t.mock.timers.tick(debounceMs);
  await fixture.drain();
  await fixture.progress();
  assert.deepEqual(
    fixture.events.map(({ payload }) => payload.liveness),
    ["live", "unknown", "live"],
  );
  assert.equal(new Set(fixture.events.map(({ opId }) => opId)).size, 3);
});
