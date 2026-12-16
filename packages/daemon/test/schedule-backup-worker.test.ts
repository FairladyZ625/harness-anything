// harness-test-tier: fast
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import workerThreads, { MessageChannel, type Worker, type WorkerOptions } from "node:worker_threads";
import { DEFAULT_BACKUP_EXECUTION_LIMIT_MS } from "@harness-anything/kernel";
import { createDaemonHostLifecycleApi } from "../src/daemon-host/daemon-host-lifecycle-api.ts";
import {
  attachScheduleBackupHostBridge,
  closeScheduleBackupWorkers,
  createScheduleBackupBridgeRunner,
  createScheduleBackupWorkerPool,
  finishLedgerBackup,
  installScheduleBackupWorkerBridge,
  type BackupVerification,
  type BackupVerificationResult,
  type BackupWorkerInbound,
  type BackupWorkerMessage,
  type ScheduleBackupWorkerLike,
} from "../src/daemon-host/schedule-backup-worker.ts";

const limitMs = DEFAULT_BACKUP_EXECUTION_LIMIT_MS;
const input = {
  rootDir: "/tmp/backup-lifetime-fixture",
  backupDir: "/tmp/backup-lifetime-fixture/snapshot",
  backupRoot: "/tmp/backup-lifetime-fixture",
  now: "2026-10-09T00:00:00Z",
  policy: { keepDays: 3, keepMonthly: true },
};

function makeInput(repoIndex: number): BackupVerification {
  return {
    rootDir: `/tmp/backup-repo-${repoIndex}`,
    backupDir: `/tmp/backup-repo-${repoIndex}/snapshot`,
    backupRoot: `/tmp/backup-repo-${repoIndex}`,
    now: "2026-12-16T03:17:00Z",
    policy: { keepDays: 3, keepMonthly: true },
  };
}

function makeResult(bytes: number): BackupVerificationResult {
  return {
    reusedSnapshot: false,
    bytes,
    backupMs: 5,
    captureMs: 1,
    captureCopiedFiles: 0,
    drillMs: 2,
    cleanupMs: 1,
    retention: { removed: [], retained: [], skipped: [], warnings: [] },
  };
}

class FakePooledBackupWorker extends EventEmitter implements ScheduleBackupWorkerLike {
  readonly received: BackupWorkerInbound[] = [];
  refCount = 0;
  unrefCount = 0;
  referenced = true;
  closed = false;
  exited = false;
  terminated = 0;
  holdClose = false;
  holdCapture = false;
  holdTerminate = false;
  private closeDeferred = false;
  private terminateDeferred = false;
  private onClosePosted: (() => void) | null = null;
  private onTerminateCalled: (() => void) | null = null;
  private onCapturePosted: (() => void) | null = null;
  private readonly onRun?: (
    message: Extract<BackupWorkerInbound, { readonly kind: "run" }>,
    worker: FakePooledBackupWorker,
  ) => void;
  private readonly onCapture?: (
    message: Extract<BackupWorkerInbound, { readonly kind: "capture" }>,
    worker: FakePooledBackupWorker,
  ) => void;
  private readonly onAbort?: (
    message: Extract<BackupWorkerInbound, { readonly kind: "abort" }>,
    worker: FakePooledBackupWorker,
  ) => void;
  private pendingCapture: Extract<BackupWorkerInbound, { readonly kind: "capture" }> | null = null;

  constructor(handlers?: {
    readonly onRun?: (
      message: Extract<BackupWorkerInbound, { readonly kind: "run" }>,
      worker: FakePooledBackupWorker,
    ) => void;
    readonly onCapture?: (
      message: Extract<BackupWorkerInbound, { readonly kind: "capture" }>,
      worker: FakePooledBackupWorker,
    ) => void;
    readonly onAbort?: (
      message: Extract<BackupWorkerInbound, { readonly kind: "abort" }>,
      worker: FakePooledBackupWorker,
    ) => void;
  }) {
    super();
    this.onRun = handlers?.onRun;
    this.onCapture = handlers?.onCapture;
    this.onAbort = handlers?.onAbort;
  }

  ref(): void {
    this.referenced = true;
    this.refCount += 1;
  }

  unref(): void {
    this.referenced = false;
    this.unrefCount += 1;
  }

  waitForClosePosted(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.onClosePosted = resolve;
    });
  }

  releaseClose(): void {
    if (!this.closeDeferred || this.exited) return;
    this.closeDeferred = false;
    this.exited = true;
    this.emit("exit", 0);
  }

  waitForTerminateCalled(): Promise<void> {
    if (this.terminated > 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.onTerminateCalled = resolve;
    });
  }

  releaseTerminate(): void {
    if (!this.terminateDeferred || this.exited) return;
    this.terminateDeferred = false;
    this.exited = true;
    this.emit("exit", 1);
  }

  waitForCapturePosted(): Promise<void> {
    if (this.pendingCapture !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.onCapturePosted = resolve;
    });
  }

  releaseCapture(bytes = 100): void {
    const capture = this.pendingCapture;
    if (!capture) return;
    this.pendingCapture = null;
    this.emit("message", { id: capture.id, kind: "captured" } satisfies BackupWorkerMessage);
    queueMicrotask(() => {
      this.emit("message", { id: capture.id, kind: "result", result: makeResult(bytes) } satisfies BackupWorkerMessage);
    });
  }

  terminate(): Promise<number> {
    this.terminated += 1;
    this.onTerminateCalled?.();
    this.onTerminateCalled = null;
    if (this.holdTerminate) {
      this.terminateDeferred = true;
      return Promise.resolve(1);
    }
    queueMicrotask(() => {
      if (this.exited) return;
      this.exited = true;
      this.emit("exit", 1);
    });
    return Promise.resolve(1);
  }

  postMessage(raw: unknown): void {
    const message = raw as BackupWorkerInbound;
    this.received.push(message);
    if (message.kind === "close") {
      this.closed = true;
      this.onClosePosted?.();
      this.onClosePosted = null;
      if (this.holdClose) {
        this.closeDeferred = true;
        return;
      }
      queueMicrotask(() => {
        if (this.exited) return;
        this.exited = true;
        this.emit("exit", 0);
      });
      return;
    }
    if (message.kind === "run") {
      if (this.onRun) {
        this.onRun(message, this);
        return;
      }
      queueMicrotask(() => {
        this.emit("message", { id: message.id, kind: "prepared" } satisfies BackupWorkerMessage);
      });
      return;
    }
    if (message.kind === "capture") {
      if (this.onCapture) {
        this.onCapture(message, this);
        return;
      }
      if (this.holdCapture) {
        this.pendingCapture = message;
        this.onCapturePosted?.();
        this.onCapturePosted = null;
        return;
      }
      queueMicrotask(() => {
        this.emit("message", { id: message.id, kind: "captured" } satisfies BackupWorkerMessage);
        this.emit("message", {
          id: message.id,
          kind: "result",
          result: makeResult(message.id * 100),
        } satisfies BackupWorkerMessage);
      });
      return;
    }
    if (message.kind === "abort") {
      if (this.onAbort) {
        this.onAbort(message, this);
        return;
      }
      queueMicrotask(() => {
        this.emit("message", { id: message.id, kind: "aborted" } satisfies BackupWorkerMessage);
      });
    }
  }
}

for (const phase of ["prepare", "capture", "verification"] as const) {
  test(`a frozen backup ${phase} terminates before capture release and completion`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stopped = Promise.withResolvers<number>();
    class FrozenWorker extends EventEmitter {
      static instances: FrozenWorker[] = [];
      terminates = 0;
      readonly options: WorkerOptions;
      constructor(_url: string | URL, options: WorkerOptions) {
        super();
        this.options = options;
        FrozenWorker.instances.push(this);
      }
      postMessage() {}
      terminate() {
        this.terminates++;
        return stopped.promise;
      }
    }
    let captureFinished = false;
    const pending = finishLedgerBackup(
      input,
      async (work) => {
        try {
          return await work();
        } finally {
          captureFinished = true;
        }
      },
      FrozenWorker as unknown as typeof Worker,
    );
    const worker = FrozenWorker.instances[0]!;
    assert.equal(worker.options.name, "schedule-backup");
    const result = pending.then(
      () => null,
      (error) => error as Error,
    );
    if (phase !== "prepare") worker!.emit("message", { kind: "prepared" });
    await Promise.resolve();
    if (phase === "verification") worker!.emit("message", { kind: "captured" });
    await Promise.resolve();
    try {
      t.mock.timers.tick(limitMs);
      assert.equal(worker!.terminates, 1, "deadline must terminate the live worker");
      if (phase === "capture")
        assert.equal(captureFinished, false, "capture must still hold the writer before worker exit");
    } finally {
      worker!.emit("exit", 1);
      stopped.resolve(1);
    }
    assert.match((await result)!.message, /backup worker exceeded 1800000ms/);
  });
}

test("the execution limit is the caller's Settings value, not a constant: a raised budget outlives the default deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = Promise.withResolvers<number>();
  class FrozenWorker extends EventEmitter {
    static instances: FrozenWorker[] = [];
    terminates = 0;
    constructor() {
      super();
      FrozenWorker.instances.push(this);
    }
    postMessage() {}
    terminate() {
      this.terminates++;
      return stopped.promise;
    }
  }
  const pending = finishLedgerBackup(input, (work) => work(), FrozenWorker as unknown as typeof Worker, 3_600_000);
  const worker = FrozenWorker.instances[0]!;
  const result = pending.then(
    () => null,
    (error) => error as Error,
  );
  t.mock.timers.tick(DEFAULT_BACKUP_EXECUTION_LIMIT_MS);
  assert.equal(worker.terminates, 0, "the default deadline no longer stops a run with a raised limit");
  t.mock.timers.tick(3_600_000 - DEFAULT_BACKUP_EXECUTION_LIMIT_MS);
  assert.equal(worker.terminates, 1, "the configured limit terminates the run");
  worker.emit("exit", 1);
  stopped.resolve(1);
  assert.match((await result)!.message, /backup worker exceeded 3600000ms/);
});

test("concurrency-1 warm pool serializes 8 concurrent repo backups in FIFO order on 1 reused worker", async () => {
  let activeJobs = 0;
  let maxConcurrentActive = 0;
  const startedOrder: string[] = [];
  const completedOrder: number[] = [];
  const spawned: FakePooledBackupWorker[] = [];

  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: (_url, workerOptions) => {
      assert.equal(workerOptions.name, "schedule-backup");
      const worker = new FakePooledBackupWorker({
        onRun: (message, self) => {
          activeJobs += 1;
          maxConcurrentActive = Math.max(maxConcurrentActive, activeJobs);
          startedOrder.push(message.input.rootDir);
          queueMicrotask(() => {
            self.emit("message", { id: message.id, kind: "prepared" } satisfies BackupWorkerMessage);
          });
        },
        onCapture: (message, self) => {
          queueMicrotask(() => {
            self.emit("message", { id: message.id, kind: "captured" } satisfies BackupWorkerMessage);
            activeJobs -= 1;
            self.emit("message", {
              id: message.id,
              kind: "result",
              result: makeResult(message.id * 10),
            } satisfies BackupWorkerMessage);
          });
        },
      });
      spawned.push(worker);
      return worker;
    },
  });

  const jobs = Array.from({ length: 8 }, (_, index) =>
    pool
      .executeBackup(makeInput(index), (work) => work())
      .then((result) => {
        completedOrder.push(index);
        return result;
      }),
  );

  const results = await Promise.all(jobs);
  assert.equal(maxConcurrentActive, 1, "at most 1 schedule-backup job may execute concurrently");
  assert.equal(spawned.length, 1, "all 8 backups must reuse 1 warm schedule-backup worker");
  assert.deepEqual(
    startedOrder,
    Array.from({ length: 8 }, (_, index) => `/tmp/backup-repo-${index}`),
    "queued backups must execute in strict FIFO order",
  );
  assert.deepEqual(completedOrder, [0, 1, 2, 3, 4, 5, 6, 7], "all 8 backups must complete cleanly in FIFO order");
  assert.deepEqual(
    results.map((entry) => entry.bytes),
    [10, 20, 30, 40, 50, 60, 70, 80],
  );
  assert.equal(spawned[0]!.referenced, false, "idle warm worker must be .unref()'d after queue drains");
  assert.ok(spawned[0]!.refCount >= 8, "worker must be .ref()'d for each active job");
  await pool.close();
  assert.equal(spawned[0]!.exited, true);
});

test("pool idle eviction unrefs, closes after idleTimeoutMs, and close() waits for both in-flight and idle-evicting workers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spawned: FakePooledBackupWorker[] = [];
  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 5_000,
    createWorker: () => {
      const worker = new FakePooledBackupWorker();
      worker.holdClose = true;
      spawned.push(worker);
      return worker;
    },
  });

  const first = await pool.executeBackup(makeInput(0), (work) => work());
  assert.equal(first.bytes, 100);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.referenced, false, "idle worker must unref immediately when queue empties");
  assert.equal(spawned[0]!.closed, false);

  // Trigger idle eviction while holding worker exit to prove close() tracks liveWorkerExits.
  t.mock.timers.tick(5_000);
  await spawned[0]!.waitForClosePosted();
  assert.equal(spawned[0]!.closed, true);
  assert.equal(spawned[0]!.exited, false);

  let closeSettled = false;
  const closing = pool.close().then(() => {
    closeSettled = true;
  });
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.equal(closeSettled, false, "close() must wait for an already-evicting worker to emit exit");

  spawned[0]!.releaseClose();
  await closing;
  assert.equal(closeSettled, true);
  assert.equal(spawned[0]!.exited, true);

  // Subsequent demand after close() respawns a fresh worker and close() waits for in-flight work + rejects queued work.
  const secondRun = pool.executeBackup(makeInput(1), (work) => work());
  const secondWorker = spawned[1]!;
  assert.ok(secondWorker);
  secondWorker.holdCapture = true;
  const queuedRun = pool.executeBackup(makeInput(2), (work) => work());

  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  let secondCloseSettled = false;
  const secondClosing = pool.close().then(() => {
    secondCloseSettled = true;
  });
  await assert.rejects(queuedRun, { code: "schedule_backup_pool_closed" });
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.equal(secondCloseSettled, false, "close() must wait for in-flight backup before resolving");

  secondWorker.releaseCapture(222);
  assert.equal((await secondRun).bytes, 222);
  await secondWorker.waitForClosePosted();
  assert.equal(secondCloseSettled, false, "close() must wait for in-flight worker exit");
  secondWorker.releaseClose();
  await secondClosing;
  assert.equal(secondCloseSettled, true);
});

test("failure isolation: worker app error, snapshot abort, crash, and deadline timeout never wedge queued repos", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spawned: FakePooledBackupWorker[] = [];
  let workerIndex = 0;

  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: () => {
      const currentIndex = workerIndex++;
      const worker = new FakePooledBackupWorker({
        onRun: (message, self) => {
          const root = message.input.rootDir;
          if (root.endsWith("repo-app-error")) {
            queueMicrotask(() => {
              self.emit("message", {
                id: message.id,
                kind: "error",
                name: "Error",
                message: "ledger-backup drill failed: corrupted manifest",
                code: "backup_corrupt",
              } satisfies BackupWorkerMessage);
            });
            return;
          }
          if (root.endsWith("repo-crash")) {
            queueMicrotask(() => {
              self.exited = true;
              self.emit("exit", 137);
            });
            return;
          }
          if (root.endsWith("repo-timeout")) {
            // Freeze in prepare phase until executionLimitMs fires.
            return;
          }
          queueMicrotask(() => {
            self.emit("message", { id: message.id, kind: "prepared" } satisfies BackupWorkerMessage);
          });
        },
      });
      spawned.push(worker);
      assert.equal(spawned.length, currentIndex + 1);
      return worker;
    },
  });

  // 1) App error + 2) snapshot failure abort reuse worker #0 without respawning.
  const appErrJob = pool.executeBackup({ ...makeInput(0), rootDir: "/tmp/repo-app-error" }, (work) => work());
  const snapshotAbortJob = pool.executeBackup({ ...makeInput(1), rootDir: "/tmp/repo-snapshot-abort" }, async () => {
    throw Object.assign(new Error("claim stale"), { code: "schedule_claim_stale" });
  });
  const okAfterSoftFailures = pool.executeBackup(makeInput(2), (work) => work());

  await assert.rejects(appErrJob, { message: /corrupted manifest/, code: "backup_corrupt" });
  await assert.rejects(snapshotAbortJob, { code: "schedule_claim_stale" });
  assert.equal((await okAfterSoftFailures).bytes, 300);
  assert.equal(spawned.length, 1, "application error and snapshot abort must keep warm worker alive");
  assert.ok(
    spawned[0]!.received.some((msg) => msg.kind === "abort"),
    "snapshot rejection must abort the worker's capture gate cleanly",
  );

  // 3) Unexpected worker crash (exit 137) rejects only that repo and respawns fresh worker #1 for queued repo.
  const crashJob = pool.executeBackup({ ...makeInput(3), rootDir: "/tmp/repo-crash" }, (work) => work());
  const okAfterCrash = pool.executeBackup(makeInput(4), (work) => work());
  await assert.rejects(crashJob, /backup worker exited 137 without a result/);
  assert.equal((await okAfterCrash).bytes, 500);
  assert.equal(spawned.length, 2, "worker crash must spawn 1 fresh replacement worker for queued backups");

  // 4) Deadline timeout terminates worker #1 and spawns fresh worker #2 for queued repo.
  const timeoutJob = pool.executeBackup({ ...makeInput(5), rootDir: "/tmp/repo-timeout" }, (work) => work(), 2_000);
  const okAfterTimeout = pool.executeBackup(makeInput(6), (work) => work());
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  t.mock.timers.tick(2_000);
  await assert.rejects(timeoutJob, /backup worker exceeded 2000ms execution limit/);
  assert.equal((await okAfterTimeout).bytes, 700);
  assert.equal(spawned[1]!.terminated, 1);
  assert.equal(spawned.length, 3, "deadline timeout must terminate stuck worker and spawn replacement for queue");

  await pool.close();
});

test("cross-thread orchestration bridge routes 4 shards (8 concurrent repos) through 1 main-thread concurrency-1 pool", async () => {
  let activeJobs = 0;
  let maxConcurrentActive = 0;
  const spawned: FakePooledBackupWorker[] = [];
  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: () => {
      const worker = new FakePooledBackupWorker({
        onRun: (message, self) => {
          activeJobs += 1;
          maxConcurrentActive = Math.max(maxConcurrentActive, activeJobs);
          queueMicrotask(() => {
            self.emit("message", { id: message.id, kind: "prepared" } satisfies BackupWorkerMessage);
          });
        },
        onCapture: (message, self) => {
          queueMicrotask(() => {
            self.emit("message", { id: message.id, kind: "captured" } satisfies BackupWorkerMessage);
            activeJobs -= 1;
            self.emit("message", {
              id: message.id,
              kind: "result",
              result: makeResult(message.id * 100),
            } satisfies BackupWorkerMessage);
          });
        },
      });
      spawned.push(worker);
      return worker;
    },
  });

  // Simulate 4 independent SQLite orchestration shards bridged to 1 shared main-thread pool.
  const channels = Array.from({ length: 4 }, () => new MessageChannel());
  const snapshotsExecuted: number[] = [];
  const runners: Array<ReturnType<typeof createScheduleBackupBridgeRunner>> = [];
  try {
    for (const channel of channels) {
      attachScheduleBackupHostBridge(channel.port1 as unknown as Worker, pool);
      runners.push(createScheduleBackupBridgeRunner(channel.port2));
    }

    const jobs = Array.from({ length: 8 }, (_, index) =>
      runners[index % 4]!.executeBackup(makeInput(index), async (work) => {
        snapshotsExecuted.push(index);
        return work();
      }),
    );

    const results = await Promise.all(jobs);
    assert.equal(results.length, 8);
    assert.equal(maxConcurrentActive, 1, "4 concurrent shards must serialize through 1 main-thread backup worker");
    assert.equal(spawned.length, 1, "all 4 shards must reuse the single warm backup worker");
    assert.deepEqual(
      snapshotsExecuted.slice().sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 5, 6, 7],
      "every shard's runSnapshot callback must execute in its originating shard",
    );

    // Verify snapshot-error over the bridge aborts cleanly and subsequent shard backup still succeeds.
    await assert.rejects(
      runners[0]!.executeBackup(makeInput(99), async () => {
        throw Object.assign(new Error("stale claim over bridge"), { code: "schedule_claim_stale" });
      }),
      { code: "schedule_claim_stale" },
    );
    const afterAbort = await runners[1]!.executeBackup(makeInput(100), (work) => work());
    assert.ok(afterAbort.bytes > 0);
    assert.equal(spawned.length, 1, "bridged snapshot abort must keep the warm worker reusable");

    // Verify installScheduleBackupWorkerBridge routes default finishLedgerBackup through the bridge.
    const uninstall = installScheduleBackupWorkerBridge(channels[2]!.port2);
    try {
      const viaFinish = await finishLedgerBackup(makeInput(101), (work) => work());
      assert.ok(viaFinish.bytes > 0);
      assert.equal(spawned.length, 1);
    } finally {
      uninstall();
    }
  } finally {
    for (const runner of runners) runner.close();
    for (const channel of channels) {
      channel.port1.close();
      channel.port2.close();
    }
    await pool.close();
  }
});

test("daemon-host-lifecycle-api close() drains an active/idle pooled schedule-backup worker", async (t) => {
  await closeScheduleBackupWorkers();
  const spawned: FakePooledBackupWorker[] = [];
  const workerMock = t.mock.method(workerThreads, "Worker", function () {
    const worker = new FakePooledBackupWorker();
    worker.holdClose = true;
    spawned.push(worker);
    return worker as unknown as Worker;
  });
  syncBuiltinESMExports();
  try {
    const first = await finishLedgerBackup(makeInput(0), (work) => work());
    assert.equal(first.bytes, 100);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.referenced, false, "warm worker must be unref'd while idle");
    assert.equal(spawned[0]!.exited, false);

    const lifecycle = createDaemonHostLifecycleApi({
      input: { daemonId: "test-daemon", userRoot: "/tmp/nonexistent-test-root" },
      startedAt: "2026-12-16T00:00:00.000Z",
      closing: false,
      cells: new Map(),
      warming: new Map(),
      unavailable: new Map(),
      openings: new Map(),
      replicaSyncControllers: new Map(),
      replicaSyncTasks: new Set(),
      edgeRuntimeOwners: new Map(),
      fleetVersionWarnings: new Map(),
      buildObserver: {
        status: () => ({ entry: "test", drifted: false, loadedBuildId: null, diskBuildId: null, commit: null }),
      },
      scheduleScheduler: { close: async () => undefined },
      remoteProxy: { close: () => undefined },
      settleWarming: () => undefined,
      closeDaemonWriterEpoch: () => undefined,
      startInitialAttachments: async () => undefined,
    } as unknown as Parameters<typeof createDaemonHostLifecycleApi>[0]);

    let closed = false;
    const closing = lifecycle.close().then(() => {
      closed = true;
    });
    await spawned[0]!.waitForClosePosted();
    assert.equal(closed, false, "daemon close() must wait for warm schedule-backup worker exit");
    spawned[0]!.releaseClose();
    await closing;
    assert.equal(closed, true);
    assert.equal(spawned[0]!.exited, true);
  } finally {
    workerMock.mock.restore();
    syncBuiltinESMExports();
    await closeScheduleBackupWorkers();
  }
});

test("queued backup enforces end-to-end executionLimitMs from enqueue: expires before A completes without sending run, and dequeued B gets only remaining budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spawned: FakePooledBackupWorker[] = [];
  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: () => {
      const worker = new FakePooledBackupWorker();
      worker.holdCapture = true;
      spawned.push(worker);
      return worker;
    },
  });

  // Case 1: Repo A holds the slot for 90s while Repo B has a 60s end-to-end limit.
  const repoA = pool.executeBackup(makeInput(0), (work) => work(), 90_000);
  const repoB = pool.executeBackup(makeInput(1), (work) => work(), 60_000);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.equal(spawned.length, 1);

  t.mock.timers.tick(60_000);
  await assert.rejects(repoB, /backup worker exceeded 60000ms execution limit/);
  assert.equal(spawned[0]!.terminated, 0, "expiring queued repo B must not terminate active repo A worker");

  t.mock.timers.tick(20_000);
  spawned[0]!.releaseCapture(111);
  assert.equal((await repoA).bytes, 111);
  const runRootsCase1 = spawned[0]!.received
    .filter((msg): msg is Extract<BackupWorkerInbound, { readonly kind: "run" }> => msg.kind === "run")
    .map((msg) => msg.input.rootDir);
  assert.deepEqual(runRootsCase1, ["/tmp/backup-repo-0"], "expired queued repo B must never send run to worker");

  // Case 2: Repo C runs for 40s while Repo D (60s limit) waits in queue; once dequeued, Repo D has only 20s left.
  const repoC = pool.executeBackup(makeInput(2), (work) => work(), 90_000);
  const repoD = pool.executeBackup(makeInput(3), (work) => work(), 60_000);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  t.mock.timers.tick(40_000);
  spawned[0]!.releaseCapture(222);
  assert.equal((await repoC).bytes, 222);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  t.mock.timers.tick(19_999);
  assert.equal(spawned[0]!.terminated, 0, "repo D must still be alive just before its remaining 20s budget expires");
  t.mock.timers.tick(1);
  await assert.rejects(repoD, /backup worker exceeded 60000ms execution limit/);
  assert.equal(spawned[0]!.terminated, 1, "repo D must time out at 60s end-to-end (20s after dequeue)");

  await pool.close();
});

test("stalled MessageChannel capture grant cancels on timeout/crash without wedging queued repos, late capture messages, or pool close()", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spawned: FakePooledBackupWorker[] = [];
  const pool = createScheduleBackupWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: () => {
      const worker = new FakePooledBackupWorker();
      spawned.push(worker);
      return worker;
    },
  });

  const channel1 = new MessageChannel();
  const channel2 = new MessageChannel();
  const observedHostMessages: Array<{ readonly kind?: string; readonly jobId?: string }> = [];
  channel1.port2.on("message", (raw: unknown) => {
    if (raw && typeof raw === "object") {
      observedHostMessages.push(raw as { readonly kind?: string; readonly jobId?: string });
    }
  });
  attachScheduleBackupHostBridge(channel1.port1 as unknown as Worker, pool);
  attachScheduleBackupHostBridge(channel2.port1 as unknown as Worker, pool);
  const runner1 = createScheduleBackupBridgeRunner(channel1.port2);
  const runner2 = createScheduleBackupBridgeRunner(channel2.port2);

  try {
    // 1) Timeout while repo 1's orchestration thread is blocked before granting capture.
    const repo1GrantBlocked = Promise.withResolvers<void>();
    const repo1SnapshotEntered = Promise.withResolvers<void>();
    const repo1SnapshotDone = Promise.withResolvers<void>();
    let repo1SnapshotSettled = false;
    const repo1 = runner1.executeBackup(
      makeInput(0),
      async (work) => {
        repo1SnapshotEntered.resolve();
        await repo1GrantBlocked.promise;
        try {
          return await work();
        } finally {
          repo1SnapshotSettled = true;
          repo1SnapshotDone.resolve();
        }
      },
      2_000,
    );

    await repo1SnapshotEntered.promise;
    const repo2 = runner2.executeBackup(makeInput(1), (work) => work(), 60_000);
    const repo1Prepared = observedHostMessages.find((msg) => msg.kind === "prepared");
    assert.ok(repo1Prepared?.jobId, "repo 1 must have received prepared over MessageChannel");

    t.mock.timers.tick(2_000);
    await assert.rejects(repo1, /backup worker exceeded 2000ms execution limit/);
    assert.equal(spawned[0]!.terminated, 1);
    assert.equal(
      spawned[0]!.received.some((msg) => msg.kind === "capture"),
      false,
      "timed-out ungranted backup must never send capture to the worker",
    );

    // Repo 2 must proceed cleanly on a fresh worker without wedging on repo 1's stalled grant.
    const repo2Result = await repo2;
    assert.ok(repo2Result.bytes > 0);
    assert.equal(spawned.length, 2);

    // Unblock repo 1's stalled snapshot AND inject a raw late capture grant for repo 1's old jobId.
    const lateCaptureDelivered = new Promise<void>((resolve) => {
      const onMsg = (raw: unknown) => {
        if (
          raw &&
          typeof raw === "object" &&
          (raw as { kind?: unknown; jobId?: unknown }).kind === "capture" &&
          (raw as { jobId?: unknown }).jobId === repo1Prepared.jobId
        ) {
          channel1.port1.off("message", onMsg);
          resolve();
        }
      };
      channel1.port1.on("message", onMsg);
    });
    repo1GrantBlocked.resolve();
    channel1.port2.postMessage({
      schema: "harness-schedule-backup-bridge/v1",
      kind: "capture",
      jobId: repo1Prepared.jobId,
    });
    await Promise.all([repo1SnapshotDone.promise, lateCaptureDelivered]);
    assert.equal(repo1SnapshotSettled, true, "unblocked repo 1 snapshot must exit cleanly without hanging write queue");

    // Subsequent repo 3 backup still succeeds cleanly on the warm replacement worker.
    const repo3Result = await runner2.executeBackup(makeInput(2), (work) => work(), 60_000);
    assert.ok(repo3Result.bytes > 0);
    assert.equal(spawned.length, 2);

    // 2) Worker crash while capture grant is stalled also unblocks queued repo 4.
    const crashGrantBlocked = Promise.withResolvers<void>();
    const crashSnapshotEntered = Promise.withResolvers<void>();
    const repoCrash = runner1.executeBackup(
      makeInput(3),
      async (work) => {
        crashSnapshotEntered.resolve();
        await crashGrantBlocked.promise;
        return work();
      },
      60_000,
    );
    await crashSnapshotEntered.promise;
    const repo4 = runner2.executeBackup(makeInput(4), (work) => work(), 60_000);
    spawned[1]!.exited = true;
    spawned[1]!.emit("exit", 137);
    await assert.rejects(repoCrash, /backup worker exited 137 without a result/);
    assert.ok((await repo4).bytes > 0);
    assert.equal(spawned.length, 3);
    crashGrantBlocked.resolve();

    // 3) Already-started capture over bridge still holds writer lock until physical worker exit on timeout.
    spawned[2]!.holdCapture = true;
    spawned[2]!.holdTerminate = true;
    let writerLockReleased = false;
    const repoActiveCapture = runner1.executeBackup(
      makeInput(5),
      async (work) => {
        try {
          return await work();
        } finally {
          writerLockReleased = true;
        }
      },
      2_000,
    );
    await spawned[2]!.waitForCapturePosted();
    const repo5 = runner2.executeBackup(makeInput(6), (work) => work(), 60_000);
    assert.equal(
      spawned[2]!.received.some((msg) => msg.kind === "capture"),
      true,
      "repo active capture must have sent capture to worker before deadline",
    );

    t.mock.timers.tick(2_000);
    await spawned[2]!.waitForTerminateCalled();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    assert.equal(
      writerLockReleased,
      false,
      "already-started capture must keep holding the writer lock until physical worker exit",
    );

    spawned[2]!.releaseTerminate();
    await assert.rejects(repoActiveCapture, /backup worker exceeded 2000ms execution limit/);
    assert.equal(writerLockReleased, true, "writer lock must release once the terminated worker physically exits");
    assert.ok((await repo5).bytes > 0);

    await pool.close();
  } finally {
    runner1.close();
    runner2.close();
    channel1.port1.close();
    channel1.port2.close();
    channel2.port1.close();
    channel2.port2.close();
    await pool.close();
  }
});
