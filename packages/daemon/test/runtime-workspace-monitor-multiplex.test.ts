// harness-test-tier: fast
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs, { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import workerThreads, { type Worker, type WorkerOptions } from "node:worker_threads";
import { openRuntimeWorkspaceMonitor } from "../src/runtime-engine/runtime-workspace-monitor-thread.ts";
import type { WorkspaceMonitorObservation } from "../src/runtime-engine/runtime-workspace-monitor.ts";
import { openDaemonMemoryLedger } from "../src/writer-cell/daemon-diagnostics-memory.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

async function withDeadline<T>(
  promise: Promise<T>,
  stage: string,
  scheduleTimeout: typeof setTimeout = setTimeout,
  cancelTimeout: typeof clearTimeout = clearTimeout,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = scheduleTimeout(() => reject(new Error(`Timed out waiting for ${stage}`)), 20_000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) cancelTimeout(timeout);
  }
}

function waitForFile(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      watcher.close();
      reject(new Error(`Timed out waiting for ${file}`));
    }, 20_000);
    const watcher = fs.watch(path.dirname(file), () => {
      if (fs.existsSync(file)) {
        watcher.close();
        clearTimeout(timeout);
        resolve();
      }
    });
    if (fs.existsSync(file)) {
      watcher.close();
      clearTimeout(timeout);
      resolve();
    }
  });
}

function captureSpawnedWorkers(
  t: test.TestContext,
  extraExecArgv?: (spawnIndex: number) => readonly string[],
  onSpawn?: (worker: Worker, spawnIndex: number) => void,
): {
  readonly workers: Worker[];
  readonly exitCodes: Map<Worker, number>;
} {
  const workers: Worker[] = [],
    exitCodes = new Map<Worker, number>(),
    OriginalWorker = workerThreads.Worker;
  t.mock.method(
    workerThreads,
    "Worker",
    class extends OriginalWorker {
      constructor(filename: string | URL, options: WorkerOptions = {}) {
        const index = workers.length,
          addedArgv = extraExecArgv?.(index) ?? [];
        super(
          filename,
          addedArgv.length > 0 ? { ...options, execArgv: [...(options.execArgv ?? []), ...addedArgv] } : options,
        );
        workers.push(this);
        this.once("exit", (code) => {
          exitCodes.set(this, code);
        });
        onSpawn?.(this, index);
      }
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { workers, exitCodes };
}

test(
  "concurrent workspace monitors share one Worker thread, isolate events, and shut down cleanly at refcount 0",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-shared-")),
      captured = captureSpawnedWorkers(t),
      ledger = openDaemonMemoryLedger(),
      count = 6,
      dirs = Array.from({ length: count }, (_, index) => {
        const dir = path.join(parent, `ws-${index}`);
        mkdirSync(dir);
        return dir;
      }),
      recordsByMonitor: WorkspaceMonitorObservation[][] = Array.from({ length: count }, () => []),
      firstActivity = Array.from({ length: count }, () => Promise.withResolvers<WorkspaceMonitorObservation>()),
      monitors = dirs.map((dir, index) =>
        openRuntimeWorkspaceMonitor(dir, dir, (record) => {
          recordsByMonitor[index]!.push(record);
          if (record.kind === "workspace_activity") firstActivity[index]!.resolve(record);
        }),
      );
    try {
      await withDeadline(Promise.all(monitors.map((monitor) => monitor.ready)), "all monitors ready");
      assert.equal(captured.workers.length, 1, "all concurrent monitors must share a single Worker");
      assert.equal(captured.exitCodes.size, 0, "shared Worker must remain alive while monitors are active");
      const sharedWorker = captured.workers[0]!;
      assert.ok(sharedWorker.threadId > 0);
      assert.deepEqual(ledger.churnSnapshot().byRole["workspace-monitor"], {
        spawnCount: 1,
        exitCount: 0,
        activeCount: 1,
      });

      // Activity on monitor 1 and monitor 4 must be routed independently without bleeding to monitor 2.
      writeFileSync(path.join(dirs[1]!, "change-1.txt"), "one");
      writeFileSync(path.join(dirs[4]!, "change-4.txt"), "four");
      const [act1, act4] = await withDeadline(
        Promise.all([firstActivity[1]!.promise, firstActivity[4]!.promise]),
        "independent activity on monitors 1 and 4",
      );
      assert.equal(act1.kind, "workspace_activity");
      assert.equal(act4.kind, "workspace_activity");
      assert.equal(recordsByMonitor[2]!.length, 0);

      // Closing monitor 0 must not tear down the shared worker or disturb monitor 5.
      assert.equal(await monitors[0]!.close(), null);
      assert.equal(captured.exitCodes.has(sharedWorker), false);
      assert.deepEqual(ledger.churnSnapshot().byRole["workspace-monitor"], {
        spawnCount: 1,
        exitCount: 0,
        activeCount: 1,
      });

      writeFileSync(path.join(dirs[5]!, "change-5.txt"), "five");
      const act5 = await withDeadline(firstActivity[5]!.promise, "activity on monitor 5 after monitor 0 closed");
      assert.equal(act5.kind, "workspace_activity");

      // Closing all remaining monitors must cleanly shut down the shared Worker with exit code 0.
      await Promise.all(monitors.slice(1).map((monitor) => monitor.close()));
      assert.equal(captured.workers.length, 1);
      assert.equal(captured.exitCodes.get(sharedWorker), 0);
      assert.deepEqual(ledger.churnSnapshot().byRole["workspace-monitor"], {
        spawnCount: 1,
        exitCount: 1,
        activeCount: 0,
      });
    } finally {
      await Promise.allSettled(monitors.map((monitor) => monitor.close()));
      ledger.close();
      removeTempRepository(parent);
    }
  },
);

test(
  "single-monitor startup error and workspace_removed do not disturb sibling monitors on the shared Worker",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-isolation-")),
      dirA = path.join(parent, "ws-a"),
      dirB = path.join(parent, "ws-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    const captured = captureSpawnedWorkers(t),
      recordsA: WorkspaceMonitorObservation[] = [],
      recordsB: WorkspaceMonitorObservation[] = [],
      recordsInvalid: WorkspaceMonitorObservation[] = [],
      removedA = Promise.withResolvers<WorkspaceMonitorObservation>(),
      activityB = Promise.withResolvers<WorkspaceMonitorObservation>(),
      monitorA = openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
        recordsA.push(record);
        if (record.kind === "workspace_removed") removedA.resolve(record);
      }),
      monitorB = openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
        recordsB.push(record);
        if (record.kind === "workspace_activity") activityB.resolve(record);
      }),
      monitorInvalid = openRuntimeWorkspaceMonitor(parent, path.join(parent, "invalid\u0000workspace"), (record) => {
        recordsInvalid.push(record);
      });
    try {
      await withDeadline(Promise.all([monitorA.ready, monitorB.ready, monitorInvalid.ready]), "monitors settled");
      assert.equal(captured.workers.length, 1);
      assert.equal(recordsInvalid[0]?.kind, "workspace_observation_failed");
      assert.equal(recordsInvalid[0]?.code, "ERR_INVALID_ARG_VALUE");
      assert.equal(await monitorInvalid.close(), null);
      assert.equal(captured.exitCodes.size, 0, "startup error on one monitor must not kill the shared Worker");

      // Removing monitor A's workspace closes only monitor A; monitor B remains alive on the same Worker.
      removeTempRepository(dirA);
      const terminalA = await withDeadline(removedA.promise, "workspace_removed for monitor A");
      assert.deepEqual(terminalA, { kind: "workspace_removed" });
      assert.equal(await monitorA.close(), null);
      assert.equal(captured.exitCodes.size, 0, "workspace_removed on monitor A must not stop monitor B");

      writeFileSync(path.join(dirB, "alive.txt"), "still watching");
      const actB = await withDeadline(activityB.promise, "activity on monitor B after A removed");
      assert.equal(actB.kind, "workspace_activity");
      assert.deepEqual(
        recordsB.filter((record) => record.kind !== "workspace_activity"),
        [],
      );
      await monitorB.close();
      assert.equal(captured.exitCodes.get(captured.workers[0]!), 0);
    } finally {
      await Promise.allSettled([monitorInvalid.close(), monitorA.close(), monitorB.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "concurrent open racing with refcount-0 close and detached worker shutdown neither fails nor drops events",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-race-")),
      dir1 = path.join(parent, "ws-1"),
      dir2 = path.join(parent, "ws-2"),
      dir3 = path.join(parent, "ws-3");
    mkdirSync(dir1);
    mkdirSync(dir2);
    mkdirSync(dir3);
    const captured = captureSpawnedWorkers(t);
    let monitor1: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitor2: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitor3: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null;
    try {
      // Race 1: open monitor2 synchronously while monitor1's refcount-0 close is still awaiting worker ack.
      monitor1 = openRuntimeWorkspaceMonitor(dir1, dir1, () => undefined);
      await withDeadline(monitor1.ready, "monitor1 ready");
      const firstWorker = captured.workers[0]!,
        close1 = monitor1.close(),
        activity2 = Promise.withResolvers<WorkspaceMonitorObservation>();
      monitor2 = openRuntimeWorkspaceMonitor(dir2, dir2, (record) => {
        if (record.kind === "workspace_activity") activity2.resolve(record);
      });
      await withDeadline(Promise.all([close1, monitor2.ready]), "race 1 close1 + monitor2 ready");
      assert.equal(captured.workers.length, 1, "open before close ack reuses the live shared Worker");
      assert.equal(captured.exitCodes.has(firstWorker), false);
      writeFileSync(path.join(dir2, "race1.txt"), "ok");
      assert.equal((await withDeadline(activity2.promise, "race 1 monitor2 activity")).kind, "workspace_activity");

      // Race 2: open monitor3 synchronously right as monitor2's closed ack triggers detached shutdown.
      const activity3 = Promise.withResolvers<WorkspaceMonitorObservation>();
      firstWorker.on("message", (message: { readonly kind?: string }) => {
        if (message.kind === "closed" && !monitor3) {
          monitor3 = openRuntimeWorkspaceMonitor(dir3, dir3, (record) => {
            if (record.kind === "workspace_activity") activity3.resolve(record);
          });
        }
      });
      await withDeadline(monitor2.close(), "race 2 monitor2 close");
      assert.ok(monitor3, "monitor3 must be opened during firstWorker shutdown");
      await withDeadline(monitor3.ready, "race 2 monitor3 ready");
      assert.equal(captured.workers.length, 2, "open after detached shutdown spawns a fresh shared Worker");
      assert.equal(captured.exitCodes.get(firstWorker), 0);
      writeFileSync(path.join(dir3, "race2.txt"), "ok");
      assert.equal((await withDeadline(activity3.promise, "race 2 monitor3 activity")).kind, "workspace_activity");
      await monitor3.close();
      assert.equal(captured.exitCodes.get(captured.workers[1]!), 0);
    } finally {
      await Promise.allSettled([monitor1?.close(), monitor2?.close(), monitor3?.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "single-monitor close timeout detaches only that monitor without terminating the shared Worker for sibling monitors",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-close-timeout-")),
      dirA = path.join(parent, "ws-a"),
      dirB = path.join(parent, "ws-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    let monitorAId: number | null = null,
      delayedCloseTimer: NodeJS.Timeout | null = null;
    const lateCloseForwarded = Promise.withResolvers<void>(),
      captured = captureSpawnedWorkers(t, undefined, (worker) => {
        const originalPostMessage = worker.postMessage.bind(worker);
        worker.postMessage = ((message: { readonly kind?: string; readonly id?: number; readonly cwd?: string }) => {
          if (message.kind === "open" && message.cwd === dirA) monitorAId = message.id ?? null;
          if (message.kind === "close" && monitorAId !== null && message.id === monitorAId) {
            // Simulate a worker stalled beyond the 2_000ms close grace before processing A's close message.
            delayedCloseTimer = setTimeout(() => {
              delayedCloseTimer = null;
              originalPostMessage(message);
              lateCloseForwarded.resolve();
            }, 2_500);
            delayedCloseTimer.unref();
            return;
          }
          originalPostMessage(message);
        }) as typeof worker.postMessage;
      }),
      recordsA: WorkspaceMonitorObservation[] = [],
      recordsB: WorkspaceMonitorObservation[] = [],
      activityB = Promise.withResolvers<WorkspaceMonitorObservation>(),
      monitorA = openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
        recordsA.push(record);
      }),
      monitorB = openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
        recordsB.push(record);
        if (record.kind === "workspace_activity") activityB.resolve(record);
      });
    try {
      await withDeadline(Promise.all([monitorA.ready, monitorB.ready]), "monitors A and B ready");
      assert.equal(captured.workers.length, 1);
      const sharedWorker = captured.workers[0]!;

      // Monitor A's close times out after grace; it must return cleanly without killing the shared Worker.
      assert.equal(await withDeadline(monitorA.close(), "monitor A close after grace timeout"), null);
      assert.equal(captured.workers.length, 1, "close timeout must not spawn a replacement Worker");
      assert.equal(
        captured.exitCodes.has(sharedWorker),
        false,
        "close timeout on monitor A must never forceTerminate the shared Worker while monitor B is active",
      );

      // Monitor B continues receiving activity with zero errors, even after A's late close ack arrives.
      writeFileSync(path.join(dirB, "still-alive.txt"), "ok");
      const actB = await withDeadline(activityB.promise, "activity on monitor B after A close timeout");
      assert.equal(actB.kind, "workspace_activity");
      await withDeadline(lateCloseForwarded.promise, "delayed close forwarded to Worker");
      assert.deepEqual(
        recordsB.filter((record) => record.kind !== "workspace_activity"),
        [],
      );
      assert.deepEqual(recordsA, []);

      // Closing the last active monitor B still shuts down the shared Worker cleanly with exit code 0.
      assert.equal(await withDeadline(monitorB.close(), "monitor B close"), null);
      assert.equal(captured.exitCodes.get(sharedWorker), 0);
    } finally {
      if (delayedCloseTimer) clearTimeout(delayedCloseTimer);
      await Promise.allSettled([monitorA.close(), monitorB.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "unexpected shared Worker termination transparently rebuilds the Worker, reattaches active monitors with ALS and SAB intact, and never emits fatal workspace_monitor_exit",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-rebuild-")),
      dirUnflushed = path.join(parent, "ws-unflushed"),
      dirA = path.join(parent, "ws-a"),
      dirB = path.join(parent, "ws-b"),
      seenSecond = path.join(parent, "second-seen"),
      at = Date.now();
    mkdirSync(dirUnflushed);
    mkdirSync(dirA);
    mkdirSync(dirB);
    const preload = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const nativeWatch = fs.watch;
const nativeTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => nativeTimeout(callback, delay <= 1000 ? 60000 : delay, ...args);
let now = ${String(at)};
Date.now = () => now;
fs.watch = function(target, options, listener) {
  if (String(target) !== ${JSON.stringify(dirUnflushed)} || (!options?.recursive && process.platform !== "linux"))
    return nativeWatch.call(this, target, options, listener);
  return nativeWatch.call(this, target, options, (event, filename) => {
    if (String(filename) === "second.txt") now = ${String(at + 250)};
    listener(event, filename);
    if (String(filename) === "second.txt") fs.writeFileSync(${JSON.stringify(seenSecond)}, "seen");
  });
};
syncBuiltinESMExports();
`;
    const rebuiltReady = Promise.withResolvers<Worker>(),
      reattachedReady = new Set<number>(),
      allReattached = Promise.withResolvers<void>(),
      captured = captureSpawnedWorkers(
        t,
        (spawnIndex) => (spawnIndex === 0 ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : []),
        (worker, spawnIndex) => {
          if (spawnIndex === 1) {
            rebuiltReady.resolve(worker);
            worker.on("message", (message: { readonly kind?: string; readonly id?: number }) => {
              if (message.kind === "ready" && typeof message.id === "number") {
                reattachedReady.add(message.id);
                if (reattachedReady.size >= 3) allReattached.resolve();
              }
            });
          }
        },
      ),
      als = new AsyncLocalStorage<string>(),
      firstUnflushed = Promise.withResolvers<void>(),
      activityA = Promise.withResolvers<string | undefined>(),
      activityB = Promise.withResolvers<string | undefined>(),
      errors: WorkspaceMonitorObservation[] = [],
      monitorUnflushed = openRuntimeWorkspaceMonitor(dirUnflushed, dirUnflushed, (record) => {
        if (record.kind === "workspace_activity") firstUnflushed.resolve();
        if (record.kind === "workspace_observation_failed") errors.push(record);
      }),
      monitorA = als.run("repo-a", () =>
        openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
          if (record.kind === "workspace_activity") activityA.resolve(als.getStore());
          if (record.kind === "workspace_observation_failed") errors.push(record);
        }),
      ),
      monitorB = als.run("repo-b", () =>
        openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
          if (record.kind === "workspace_activity") activityB.resolve(als.getStore());
          if (record.kind === "workspace_observation_failed") errors.push(record);
        }),
      );
    try {
      await withDeadline(
        Promise.all([monitorUnflushed.ready, monitorA.ready, monitorB.ready]),
        "initial monitors ready",
      );
      assert.equal(captured.workers.length, 1);

      // Record first activity and a throttled second activity into monitorUnflushed's SAB before crashing Worker #1.
      writeFileSync(path.join(dirUnflushed, "first.txt"), "first");
      await withDeadline(firstUnflushed.promise, "first activity on monitorUnflushed");
      writeFileSync(path.join(dirUnflushed, "second.txt"), "second");
      await waitForFile(seenSecond);

      // Forcefully terminate Worker #1 while all 3 monitors are active.
      await captured.workers[0]!.terminate();
      const replacementWorker = await withDeadline(rebuiltReady.promise, "replacement Worker spawned");
      await withDeadline(allReattached.promise, "all active monitors reattached on replacement Worker");
      assert.equal(captured.workers.length, 2);
      assert.deepEqual(errors, [], "unexpected shared Worker exit must not emit fatal workspace_observation_failed");

      // Unflushed SAB timestamp survives transparent Worker rebuild intact.
      assert.equal(await withDeadline(monitorUnflushed.close(), "close monitorUnflushed after rebuild"), at + 250);

      // Active monitors A and B continue receiving workspace_activity in their original AsyncLocalStorage contexts.
      writeFileSync(path.join(dirA, "after-rebuild-a.txt"), "a");
      writeFileSync(path.join(dirB, "after-rebuild-b.txt"), "b");
      const [storeA, storeB] = await withDeadline(
        Promise.all([activityA.promise, activityB.promise]),
        "post-rebuild activity on A and B",
      );
      assert.equal(storeA, "repo-a");
      assert.equal(storeB, "repo-b");
      assert.deepEqual(errors, []);

      await Promise.all([monitorA.close(), monitorB.close()]);
      assert.equal(captured.exitCodes.get(replacementWorker), 0);
    } finally {
      await Promise.allSettled([monitorUnflushed.close(), monitorA.close(), monitorB.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "repeated shared Worker crashes exhaust bounded rebuild budget and degrade observation without killing active monitors",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-degrade-")),
      dirA = path.join(parent, "ws-a"),
      dirB = path.join(parent, "ws-b"),
      dirC = path.join(parent, "ws-c");
    mkdirSync(dirA);
    mkdirSync(dirB);
    mkdirSync(dirC);
    const spawnedResolvers = Array.from({ length: 4 }, () => Promise.withResolvers<Worker>()),
      warnings: Error[] = [],
      degradedWarning = Promise.withResolvers<Error>(),
      onWarning = (warning: Error & { readonly code?: string }) => {
        if (warning.code === "WORKSPACE_MONITOR_DEGRADED") {
          warnings.push(warning);
          degradedWarning.resolve(warning);
        }
      };
    process.on("warning", onWarning);
    t.after(() => {
      process.off("warning", onWarning);
    });
    const captured = captureSpawnedWorkers(t, undefined, (worker, spawnIndex) => {
        spawnedResolvers[spawnIndex]?.resolve(worker);
      }),
      errors: WorkspaceMonitorObservation[] = [],
      monitorA = openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
        if (record.kind === "workspace_observation_failed") errors.push(record);
      }),
      monitorB = openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
        if (record.kind === "workspace_observation_failed") errors.push(record);
      });
    let monitorC: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null;
    try {
      await withDeadline(Promise.all([monitorA.ready, monitorB.ready]), "monitors A and B ready");
      assert.equal(captured.workers.length, 1);

      // Crash initial Worker + all 3 bounded rebuilds consecutively.
      for (let index = 0; index < 4; index++) {
        const worker = await withDeadline(spawnedResolvers[index]!.promise, `worker #${String(index + 1)} spawned`);
        await worker.terminate();
      }

      const warning = await withDeadline(degradedWarning.promise, "WORKSPACE_MONITOR_DEGRADED warning");
      assert.match(warning.message, /degraded/iu);
      // Confirm rebuild loop has stopped (no 5th worker spawned after exceeding max backoff).
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(captured.workers.length, 4, "must stop rebuilding once retry budget is exhausted");
      assert.equal(warnings.length, 1);
      assert.deepEqual(
        errors,
        [],
        "exhausting Worker rebuild budget must degrade observation instead of failing active monitors",
      );

      // Closing degraded monitors succeeds cleanly and resets recovery state once idle.
      assert.equal(await withDeadline(monitorA.close(), "close degraded monitor A"), null);
      assert.equal(await withDeadline(monitorB.close(), "close degraded monitor B"), null);

      // Once all degraded monitors have closed, a new monitor opens a fresh healthy Worker normally.
      const activityC = Promise.withResolvers<WorkspaceMonitorObservation>();
      monitorC = openRuntimeWorkspaceMonitor(dirC, dirC, (record) => {
        if (record.kind === "workspace_activity") activityC.resolve(record);
      });
      await withDeadline(monitorC.ready, "monitor C ready after degraded monitors closed");
      assert.equal(captured.workers.length, 5);
      writeFileSync(path.join(dirC, "recovered.txt"), "ok");
      assert.equal((await withDeadline(activityC.promise, "monitor C activity")).kind, "workspace_activity");
      assert.equal(await withDeadline(monitorC.close(), "monitor C close"), null);
      assert.equal(captured.exitCodes.get(captured.workers[4]!), 0);
    } finally {
      await Promise.allSettled([monitorA.close(), monitorB.close(), monitorC?.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "degraded mode preserves per-monitor cwd validation and workspace_removed without disturbing healthy siblings",
  { timeout: 30_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-degraded-validation-")),
      dirA = path.join(parent, "ws-a"),
      dirDeleted = path.join(parent, "ws-deleted"),
      invalidPath = path.join(parent, "invalid\u0000workspace");
    mkdirSync(dirA);
    mkdirSync(dirDeleted);
    removeTempRepository(dirDeleted);
    const spawnedResolvers = Array.from({ length: 4 }, () => Promise.withResolvers<Worker>()),
      degradedWarning = Promise.withResolvers<Error>(),
      onWarning = (warning: Error & { readonly code?: string }) => {
        if (warning.code === "WORKSPACE_MONITOR_DEGRADED") degradedWarning.resolve(warning);
      };
    process.on("warning", onWarning);
    t.after(() => {
      process.off("warning", onWarning);
    });
    const captured = captureSpawnedWorkers(t, undefined, (worker, spawnIndex) => {
        spawnedResolvers[spawnIndex]?.resolve(worker);
      }),
      recordsA: WorkspaceMonitorObservation[] = [],
      recordsDeleted: WorkspaceMonitorObservation[] = [],
      recordsInvalid: WorkspaceMonitorObservation[] = [],
      monitorA = openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
        recordsA.push(record);
      });
    let monitorDeleted: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitorInvalid: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null;
    try {
      await withDeadline(monitorA.ready, "monitor A ready");
      for (let index = 0; index < 4; index++) {
        const worker = await withDeadline(spawnedResolvers[index]!.promise, `worker #${String(index + 1)} spawned`);
        await worker.terminate();
      }
      await withDeadline(degradedWarning.promise, "WORKSPACE_MONITOR_DEGRADED warning");
      assert.equal(captured.workers.length, 4);

      monitorDeleted = openRuntimeWorkspaceMonitor(parent, dirDeleted, (record) => {
        recordsDeleted.push(record);
      });
      monitorInvalid = openRuntimeWorkspaceMonitor(parent, invalidPath, (record) => {
        recordsInvalid.push(record);
      });
      await withDeadline(Promise.all([monitorDeleted.ready, monitorInvalid.ready]), "degraded invalid monitors ready");

      assert.deepEqual(recordsDeleted, [{ kind: "workspace_removed" }]);
      assert.equal(recordsInvalid.length, 1);
      assert.equal(recordsInvalid[0]?.kind, "workspace_observation_failed");
      assert.equal(recordsInvalid[0]?.code, "ERR_INVALID_ARG_VALUE");
      assert.deepEqual(recordsA, [], "per-monitor validation failures in degraded mode must not affect healthy A");
      assert.equal(captured.workers.length, 4);

      assert.equal(await withDeadline(monitorDeleted.close(), "close deleted monitor"), null);
      assert.equal(await withDeadline(monitorInvalid.close(), "close invalid monitor"), null);
      assert.equal(await withDeadline(monitorA.close(), "close healthy degraded monitor A"), null);
    } finally {
      await Promise.allSettled([monitorDeleted?.close(), monitorInvalid?.close(), monitorA.close()]);
      removeTempRepository(parent);
    }
  },
);

test(
  "degraded cooldown deadline stays fixed across opens and performs bounded recovery for all still-active monitors",
  { timeout: 30_000 },
  async (t) => {
    const realSetTimeout = globalThis.setTimeout,
      realClearTimeout = globalThis.clearTimeout,
      parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-mux-cooldown-recovery-")),
      dirA = path.join(parent, "ws-a"),
      dirB = path.join(parent, "ws-b"),
      dirClosed = path.join(parent, "ws-closed"),
      dirC = path.join(parent, "ws-c"),
      dirD = path.join(parent, "ws-d");
    mkdirSync(dirA);
    mkdirSync(dirB);
    mkdirSync(dirClosed);
    mkdirSync(dirC);
    mkdirSync(dirD);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-12-26T10:00:00.000Z") });
    const spawnedResolvers = Array.from({ length: 6 }, () => Promise.withResolvers<Worker>()),
      readyOnWorker5 = new Set<number>(),
      allReadyWorker5 = Promise.withResolvers<void>(),
      readyOnWorker6 = new Set<number>(),
      allReadyWorker6 = Promise.withResolvers<void>(),
      openedCwdsOnWorker5: string[] = [],
      openedCwdsOnWorker6: string[] = [],
      degradedWarnings = [Promise.withResolvers<Error>(), Promise.withResolvers<Error>()];
    let warningCount = 0;
    const onWarning = (warning: Error & { readonly code?: string }) => {
      if (warning.code === "WORKSPACE_MONITOR_DEGRADED") {
        degradedWarnings[warningCount]?.resolve(warning);
        warningCount += 1;
      }
    };
    process.on("warning", onWarning);
    t.after(() => {
      process.off("warning", onWarning);
    });
    const captured = captureSpawnedWorkers(t, undefined, (worker, spawnIndex) => {
        spawnedResolvers[spawnIndex]?.resolve(worker);
        if (spawnIndex === 4 || spawnIndex === 5) {
          const originalPostMessage = worker.postMessage.bind(worker),
            openedCwds = spawnIndex === 4 ? openedCwdsOnWorker5 : openedCwdsOnWorker6,
            readySet = spawnIndex === 4 ? readyOnWorker5 : readyOnWorker6,
            allReady = spawnIndex === 4 ? allReadyWorker5 : allReadyWorker6;
          worker.postMessage = ((message: { readonly kind?: string; readonly cwd?: string }) => {
            if (message.kind === "open" && typeof message.cwd === "string") openedCwds.push(message.cwd);
            originalPostMessage(message);
          }) as typeof worker.postMessage;
          worker.on("message", (message: { readonly kind?: string; readonly id?: number }) => {
            if (message.kind === "ready" && typeof message.id === "number") {
              readySet.add(message.id);
              if (readySet.size >= 3) allReady.resolve();
            }
          });
        }
      }),
      errors: WorkspaceMonitorObservation[] = [],
      recordsClosed: WorkspaceMonitorObservation[] = [],
      activityA = Promise.withResolvers<WorkspaceMonitorObservation>(),
      activityB = Promise.withResolvers<WorkspaceMonitorObservation>(),
      activityC = Promise.withResolvers<WorkspaceMonitorObservation>(),
      activityD = Promise.withResolvers<WorkspaceMonitorObservation>(),
      monitorA = openRuntimeWorkspaceMonitor(dirA, dirA, (record) => {
        if (record.kind === "workspace_activity") activityA.resolve(record);
        if (record.kind === "workspace_observation_failed") errors.push(record);
      });
    let monitorB: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitorClosed: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitorC: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null,
      monitorD: ReturnType<typeof openRuntimeWorkspaceMonitor> | null = null;
    try {
      await withDeadline(monitorA.ready, "monitor A ready", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 1);

      // Exhaust initial Worker + 3 backoff rebuilds (10, 50, 150ms) to enter degraded mode at fixed deadline t0 + 60s.
      const backoffs = [10, 50, 150];
      for (let index = 0; index < 4; index++) {
        const worker = await withDeadline(
          spawnedResolvers[index]!.promise,
          `worker #${String(index + 1)} spawned`,
          realSetTimeout,
          realClearTimeout,
        );
        await worker.terminate();
        const nextDelay = backoffs[index];
        if (nextDelay !== undefined) t.mock.timers.tick(nextDelay);
      }
      await withDeadline(degradedWarnings[0]!.promise, "first degraded warning", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 4);

      // Opening new monitors at +30s and +45s must not push the fixed 60s cooldown deadline forward.
      t.mock.timers.tick(30_000);
      assert.equal(captured.workers.length, 4);
      monitorB = openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
        if (record.kind === "workspace_activity") activityB.resolve(record);
        if (record.kind === "workspace_observation_failed") errors.push(record);
      });
      monitorClosed = openRuntimeWorkspaceMonitor(dirClosed, dirClosed, (record) => {
        recordsClosed.push(record);
      });
      await withDeadline(
        Promise.all([monitorB.ready, monitorClosed.ready]),
        "monitors B and closed ready during cooldown",
        realSetTimeout,
        realClearTimeout,
      );
      assert.equal(captured.workers.length, 4);

      t.mock.timers.tick(15_000);
      assert.equal(
        await withDeadline(monitorClosed.close(), "close monitorClosed mid-cooldown", realSetTimeout, realClearTimeout),
        null,
      );
      monitorC = openRuntimeWorkspaceMonitor(dirC, dirC, (record) => {
        if (record.kind === "workspace_activity") activityC.resolve(record);
        if (record.kind === "workspace_observation_failed") errors.push(record);
      });
      await withDeadline(monitorC.ready, "monitor C ready during cooldown", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 4);

      // 1ms before the original 60s deadline: still degraded.
      t.mock.timers.tick(14_999);
      assert.equal(captured.workers.length, 4);

      // At exact fixed deadline (t0 + 60s): bounded recovery spawns worker #5 and reattaches A, B, C (excluding closed).
      t.mock.timers.tick(1);
      const worker5 = await withDeadline(
        spawnedResolvers[4]!.promise,
        "worker #5 recovery probe",
        realSetTimeout,
        realClearTimeout,
      );
      await withDeadline(allReadyWorker5.promise, "A, B, C reattached on worker #5", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 5);
      assert.deepEqual([...openedCwdsOnWorker5].sort(), [dirA, dirB, dirC].sort());

      // If the recovery probe crashes immediately, it must re-enter a bounded 60s cooldown without burst retries.
      await worker5.terminate();
      await withDeadline(degradedWarnings[1]!.promise, "second degraded warning", realSetTimeout, realClearTimeout);
      t.mock.timers.tick(59_999);
      assert.equal(captured.workers.length, 5, "failed cooldown probe must stay bounded for full next cooldown");

      // Second cooldown expires -> worker #6 recovers A, B, C and serves subsequent new monitor D as well.
      t.mock.timers.tick(1);
      const worker6 = await withDeadline(
        spawnedResolvers[5]!.promise,
        "worker #6 second recovery",
        realSetTimeout,
        realClearTimeout,
      );
      await withDeadline(allReadyWorker6.promise, "A, B, C reattached on worker #6", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 6);
      assert.deepEqual([...openedCwdsOnWorker6].sort(), [dirA, dirB, dirC].sort());

      monitorD = openRuntimeWorkspaceMonitor(dirD, dirD, (record) => {
        if (record.kind === "workspace_activity") activityD.resolve(record);
        if (record.kind === "workspace_observation_failed") errors.push(record);
      });
      await withDeadline(monitorD.ready, "monitor D ready on recovered worker #6", realSetTimeout, realClearTimeout);
      assert.equal(captured.workers.length, 6, "new monitor D must reuse recovered shared Worker #6");

      // Writes to old degraded directories (A, B, C) and newly opened directory (D) all emit workspace_activity.
      writeFileSync(path.join(dirA, "after-cooldown-a.txt"), "a");
      writeFileSync(path.join(dirB, "after-cooldown-b.txt"), "b");
      writeFileSync(path.join(dirC, "after-cooldown-c.txt"), "c");
      writeFileSync(path.join(dirD, "after-cooldown-d.txt"), "d");
      writeFileSync(path.join(dirClosed, "ignored-closed.txt"), "closed");
      const [actA, actB, actC, actD] = await withDeadline(
        Promise.all([activityA.promise, activityB.promise, activityC.promise, activityD.promise]),
        "post-recovery activity on old and new directories",
        realSetTimeout,
        realClearTimeout,
      );
      assert.equal(actA.kind, "workspace_activity");
      assert.equal(actB.kind, "workspace_activity");
      assert.equal(actC.kind, "workspace_activity");
      assert.equal(actD.kind, "workspace_activity");
      assert.deepEqual(recordsClosed, [], "mid-cooldown closed monitor must never be reattached or emit events");
      assert.deepEqual(errors, []);

      // Closing all recovered monitors waits for Worker close acks and shuts down Worker #6 cleanly with exit code 0.
      await withDeadline(
        Promise.all([monitorA.close(), monitorB.close(), monitorC.close(), monitorD.close()]),
        "close all recovered monitors",
        realSetTimeout,
        realClearTimeout,
      );
      assert.equal(captured.exitCodes.get(worker6), 0);
    } finally {
      t.mock.timers.reset();
      await Promise.allSettled([
        monitorA.close(),
        monitorB?.close(),
        monitorClosed?.close(),
        monitorC?.close(),
        monitorD?.close(),
      ]);
      removeTempRepository(parent);
    }
  },
);

test("shared workspace monitor isolates AsyncLocalStorage contexts across concurrent monitors", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-monitor-als-")),
    dirA = path.join(parent, "a"),
    dirB = path.join(parent, "b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const als = new AsyncLocalStorage<string>(),
    observedB = Promise.withResolvers<string | undefined>();
  const monitorA = als.run("repo-a", () => openRuntimeWorkspaceMonitor(dirA, dirA, () => undefined));
  const monitorB = als.run("repo-b", () =>
    openRuntimeWorkspaceMonitor(dirB, dirB, (record) => {
      if (record.kind === "workspace_activity") observedB.resolve(als.getStore());
    }),
  );
  try {
    await withDeadline(Promise.all([monitorA.ready, monitorB.ready]), "monitors A and B ready");
    // Close A while B remains open so A's creator context is dead if sharedHost leaked it.
    await withDeadline(monitorA.close(), "monitor A closed");
    writeFileSync(path.join(dirB, "activity.txt"), "ok");
    assert.equal(
      await withDeadline(observedB.promise, "monitor B activity after A close"),
      "repo-b",
      "shared monitor must invoke monitor B's callback in B's own AsyncLocalStorage context, never A's",
    );
  } finally {
    await Promise.allSettled([monitorA.close(), monitorB.close()]);
    removeTempRepository(parent);
  }
});
