// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { openSqliteEventStore, type BaseBackupMetadata } from "@harness-anything/storage";
import {
  clearReplicaQuarantine,
  closeReplicaObjectGcWorkers,
  collectReplicaContentObjects,
  createReplicaObjectGcWorkerPool,
  publishStagingGeneration,
  quarantineReplicaView,
  replicaGenerationAt,
  replicaGenerationReaders,
  replicaSharedObjectRoot,
  scheduleReplicaContentObjectCollection,
  waitForScheduledReplicaObjectGc,
  type ReplicaObjectGcSweepSummary,
  type ReplicaObjectGcWorkerInbound,
  type ReplicaObjectGcWorkerLike,
  type ReplicaObjectGcWorkerOutbound,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { createDaemonHostLifecycleApi } from "../src/daemon-host/daemon-host-lifecycle-api.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const GRACE_MS = 14 * 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 5 * 60 * 1000;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeMetadata(repoId: string, ledgerGeneration = 1, sequence = 1): BaseBackupMetadata {
  return {
    schema: "fleet-basebackup/v4",
    readerProfile: null,
    repoId,
    position: { history: "hist-1", sequence, revision: sequence },
    ledgerGeneration,
    projectionSchema: 1,
  };
}

function seedReplicaView(
  viewRoot: string,
  options: { readonly repoId: string; readonly generationId: string; readonly ledgerGeneration?: number },
): { readonly generationId: string; readonly ledgerPath: string; readonly objectRoot: string } {
  const metadata = makeMetadata(options.repoId, options.ledgerGeneration ?? 1);
  const generation = replicaGenerationAt(viewRoot, options.generationId, metadata);
  mkdirSync(path.dirname(generation.ledgerPath), { recursive: true });
  const store = openSqliteEventStore({
    databasePath: generation.ledgerPath,
    repoId: options.repoId,
    generation: metadata.ledgerGeneration,
  });
  store.close();
  writeFileSync(path.join(viewRoot, "current.json"), JSON.stringify({ id: options.generationId, metadata }));
  const objectRoot = replicaSharedObjectRoot(viewRoot);
  mkdirSync(objectRoot, { recursive: true });
  return { generationId: options.generationId, ledgerPath: generation.ledgerPath, objectRoot };
}

function writeSharedObject(
  viewRoot: string,
  content: string,
  mtimeSeconds?: number,
): { sha: string; filePath: string } {
  const sha = sha256Hex(content);
  const filePath = path.join(replicaSharedObjectRoot(viewRoot), sha.slice(0, 2), sha.slice(2));
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  if (mtimeSeconds !== undefined) utimesSync(filePath, mtimeSeconds, mtimeSeconds);
  return { sha, filePath };
}

class FakeGcWorker extends EventEmitter implements ReplicaObjectGcWorkerLike {
  readonly received: ReplicaObjectGcWorkerInbound[] = [];
  refCount = 0;
  unrefCount = 0;
  referenced = true;
  closed = false;
  exited = false;
  hold = false;
  holdClose = false;
  private closeDeferred = false;
  private onClosePosted: (() => void) | null = null;
  private held: Array<Extract<ReplicaObjectGcWorkerInbound, { readonly kind: "collect" }>> = [];
  private readonly responder: (
    message: Extract<ReplicaObjectGcWorkerInbound, { readonly kind: "collect" }>,
    worker: FakeGcWorker,
  ) => void;

  constructor(
    responder?: (
      message: Extract<ReplicaObjectGcWorkerInbound, { readonly kind: "collect" }>,
      worker: FakeGcWorker,
    ) => void,
  ) {
    super();
    this.responder =
      responder ??
      ((message, self) => {
        queueMicrotask(() => {
          const result: ReplicaObjectGcSweepSummary = {
            removed: 0,
            sweepClean: false,
            nextDueAtMs: null,
            generationId: null,
            ledgerGeneration: null,
            deletingMtimeMs: null,
            quarantineMtimeMs: null,
          };
          self.emit("message", { id: message.id, kind: "result", result } satisfies ReplicaObjectGcWorkerOutbound);
        });
      });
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

  postMessage(message: ReplicaObjectGcWorkerInbound): void {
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
    if (this.hold) {
      this.held.push(message);
      return;
    }
    this.responder(message, this);
  }

  releaseNext(): void {
    const next = this.held.shift();
    if (next) this.responder(next, this);
  }
}

test("sequential collectReplicaContentObjects calls across multiple repos reuse 1 warm replica-obj-gc worker", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-pool-reuse-"));
  const spawnedGcWorkers: Worker[] = [];
  const onWorker = (worker: Worker) => {
    if (worker.threadName === "replica-obj-gc") spawnedGcWorkers.push(worker);
  };
  process.on("worker", onWorker);
  t.after(async () => {
    process.off("worker", onWorker);
    await closeReplicaObjectGcWorkers();
    removeTempRepository(root);
  });

  await closeReplicaObjectGcWorkers();
  const views: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const viewDir = path.join(root, `repo-${i}`);
    seedReplicaView(viewDir, { repoId: `repo-${i}`, generationId: `gen-${i}` });
    writeSharedObject(viewDir, `fresh-blob-${i}`);
    views.push(viewDir);
  }

  const nowMs = Date.now();
  const coldStart = performance.now();
  assert.equal(await collectReplicaContentObjects(views[0]!, { nowMs }), 0);
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  for (let i = 1; i < views.length; i += 1) {
    assert.equal(await collectReplicaContentObjects(views[i]!, { nowMs }), 0);
  }
  const warmTotalMs = performance.now() - warmStart;
  const warmAvgMs = warmTotalMs / (views.length - 1);
  t.diagnostic(
    `replica-obj-gc timing: cold=${coldMs.toFixed(1)}ms warm_5x_total=${warmTotalMs.toFixed(1)}ms warm_avg=${warmAvgMs.toFixed(1)}ms spawns=${spawnedGcWorkers.length}`,
  );

  assert.equal(
    spawnedGcWorkers.length,
    1,
    `6 sequential GC calls across 6 repos must spawn exactly 1 warm replica-obj-gc worker (got ${spawnedGcWorkers.length}; cold=${coldMs.toFixed(1)}ms, 5x warm=${warmTotalMs.toFixed(1)}ms)`,
  );

  // Clean shutdown closes the warm worker and a subsequent call spawns a fresh worker.
  await closeReplicaObjectGcWorkers();
  assert.equal(await collectReplicaContentObjects(views[0]!, { nowMs }), 0);
  assert.equal(spawnedGcWorkers.length, 2, "after closeReplicaObjectGcWorkers(), next demand respawns 1 fresh worker");
});

test("idle eviction terminates the warm replica-obj-gc worker and respawns cleanly on subsequent demand", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-pool-idle-"));
  const viewDir = path.join(root, "view");
  seedReplicaView(viewDir, { repoId: "repo-idle", generationId: "gen-1" });
  writeSharedObject(viewDir, "fresh-idle-blob");

  const spawned: Worker[] = [];
  const pool = createReplicaObjectGcWorkerPool({
    idleTimeoutMs: 40,
    createWorker: (url: URL, options: WorkerOptions) => {
      const worker = new Worker(url, options);
      spawned.push(worker);
      return worker;
    },
  });
  t.after(async () => {
    await pool.close();
    removeTempRepository(root);
  });

  const nowMs = Date.now();
  assert.equal(await pool.collect(viewDir, { nowMs }), 0);
  assert.equal(spawned.length, 1);

  // Wait deterministically on the worker's own exit event triggered by idle eviction (no arbitrary sleep).
  const [exitCode] = (await once(spawned[0]!, "exit")) as [number];
  assert.equal(exitCode, 0, "idle-evicted worker must exit cleanly with code 0");

  assert.equal(await pool.collect(viewDir, { nowMs }), 0);
  assert.equal(spawned.length, 2, "subsequent demand after idle eviction must respawn a fresh worker");
});

test("worker pool enforces concurrency 1 FIFO ordering, .ref()/.unref() transitions, crash eviction, and close drain", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-pool-unit-"));
  const viewA = path.join(root, "view-a");
  const viewB = path.join(root, "view-b");
  const viewC = path.join(root, "view-c");
  seedReplicaView(viewA, { repoId: "a", generationId: "g1" });
  seedReplicaView(viewB, { repoId: "b", generationId: "g1" });
  seedReplicaView(viewC, { repoId: "c", generationId: "g1" });
  writeSharedObject(viewA, "blob-a");
  writeSharedObject(viewB, "blob-b");
  writeSharedObject(viewC, "blob-c");

  const workers: FakeGcWorker[] = [];
  const executionOrder: string[] = [];
  const pool = createReplicaObjectGcWorkerPool({
    idleTimeoutMs: 60_000,
    createWorker: () => {
      const index = workers.length;
      const fake = new FakeGcWorker((message, self) => {
        executionOrder.push(`${index}:${path.basename(message.root)}`);
        if (index === 0 && path.basename(message.root) === "view-b") {
          // Simulate unexpected worker crash mid-sweep.
          queueMicrotask(() => {
            self.emit("error", new Error("simulated worker crash"));
            self.emit("exit", 1);
          });
          return;
        }
        if (index === 1 && path.basename(message.root) === "view-a") {
          // Simulate an application-level error returned from inside the worker.
          queueMicrotask(() => {
            self.emit("message", {
              id: message.id,
              kind: "error",
              name: "ReplicaGcFault",
              message: "simulated ledger failure",
              code: "gc_fault",
            } satisfies ReplicaObjectGcWorkerOutbound);
          });
          return;
        }
        queueMicrotask(() => {
          self.emit("message", {
            id: message.id,
            kind: "result",
            result: {
              removed: index + 1,
              sweepClean: false,
              nextDueAtMs: null,
              generationId: null,
              ledgerGeneration: null,
              deletingMtimeMs: null,
              quarantineMtimeMs: null,
            },
          } satisfies ReplicaObjectGcWorkerOutbound);
        });
      });
      if (index === 0) fake.hold = true;
      workers.push(fake);
      return fake;
    },
  });
  t.after(async () => {
    await pool.close();
    removeTempRepository(root);
  });

  // Enqueue 3 concurrent jobs: only job A is dispatched to worker 0 (concurrency 1), B and C wait in FIFO queue.
  const jobA = pool.collect(viewA);
  const jobB = pool.collect(viewB);
  const jobC = pool.collect(viewC);

  assert.equal(workers.length, 1);
  assert.equal(workers[0]!.referenced, true, "worker must be .ref()'d while busy");
  assert.equal(workers[0]!.received.length, 1, "concurrency 1 must dispatch only the head of the FIFO queue");

  // Release A -> succeeds -> B dispatches on worker 0 and crashes -> dead worker evicted -> C respawns worker 1 and succeeds.
  workers[0]!.hold = false;
  workers[0]!.releaseNext();
  assert.equal(await jobA, 1);
  await assert.rejects(jobB, /simulated worker crash/u);
  assert.equal(await jobC, 2, "queued job after worker crash must respawn a fresh worker and succeed");

  assert.equal(workers.length, 2, "crash must evict dead worker and spawn exactly 1 replacement");
  assert.deepEqual(executionOrder, ["0:view-a", "0:view-b", "1:view-c"]);
  assert.equal(workers[1]!.referenced, false, "idle worker must be .unref()'d after queue drains");

  // Application error rejects with preserved code/name without killing the healthy warm worker.
  await assert.rejects(
    pool.collect(viewA),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "ReplicaGcFault" &&
      error.message === "simulated ledger failure" &&
      (error as Error & { code?: string }).code === "gc_fault",
  );
  assert.equal(workers.length, 2, "application error must keep the warm worker alive");
  assert.equal(workers[1]!.referenced, false, "worker returns to .unref() idle after application error");

  // Verify close() drains an in-flight job, rejects queued-but-unstarted jobs, and sends { kind: "close" }.
  workers[1]!.hold = true;
  const inFlightBeforeClose = pool.collect(viewB);
  const queuedBeforeClose = pool.collect(viewC);
  const closePromise = pool.close();
  await assert.rejects(queuedBeforeClose, /closed/u);
  workers[1]!.hold = false;
  workers[1]!.releaseNext();
  assert.equal(await inFlightBeforeClose, 2);
  await closePromise;
  assert.equal(workers[1]!.closed, true, "close() must send graceful { kind: 'close' } after draining in-flight work");
});

test("scheduled O(1) idle skip suppresses steady-state sweeps without skipping orphans after generation swap or quarantine expiry", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-idle-skip-"));
  const viewDir = path.join(root, "view");
  const gen1 = seedReplicaView(viewDir, { repoId: "repo-skip", generationId: "gen-1", ledgerGeneration: 1 });

  // Advance logical GC clock past GRACE_MS relative to real wall-clock ctimeMs so files created during
  // this test are genuinely grace-expired whenever a sweep runs (matching POSIX max(mtimeMs, ctimeMs)).
  const t0 = Math.ceil(Date.now() + GRACE_MS + 10_000);

  let spawnedCount = 0;
  const onWorker = (worker: Worker) => {
    if (worker.threadName === "replica-obj-gc") spawnedCount += 1;
  };
  process.on("worker", onWorker);
  t.after(async () => {
    process.off("worker", onWorker);
    await closeReplicaObjectGcWorkers();
    removeTempRepository(root);
  });

  await closeReplicaObjectGcWorkers();

  // 1. First pass after startup sweeps the clean view and marks it clean until t0 + GRACE_MS.
  scheduleReplicaContentObjectCollection(viewDir, { generationId: "gen-1", ledgerGeneration: 1, nowMs: t0 });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(spawnedCount, 1);

  // 2. Subsequent 5-minute cooldown ticks with no generation swap are skipped in O(1):
  // an unreferenced grace-expired probe blob planted during the clean window is untouched while skipped,
  // proving the O(1) guard short-circuited without invoking the worker or scanning disk.
  const plantedDuringSteadyState = writeSharedObject(viewDir, "planted-probe-blob");
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: t0 + COOLDOWN_MS,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(plantedDuringSteadyState.filePath),
    true,
    "O(1) steady-state skip must bypass worker sweep when generation is unchanged and now < nextDueAtMs",
  );

  // 3. Negative control A: generation swap via publishStagingGeneration + collect invalidates clean state
  // so scheduled GC runs and quarantines unreferenced grace-expired objects!
  const gen2Meta = makeMetadata("repo-skip", 2, 2);
  const gen2 = replicaGenerationAt(viewDir, "gen-2", gen2Meta);
  const stagingDir = path.join(viewDir, "generations", "gen-2.staging");
  const gen2LedgerRelative = path.relative(gen2.rootDir, gen2.ledgerPath);
  const stagedLedgerPath = path.join(stagingDir, gen2LedgerRelative);
  mkdirSync(path.dirname(stagedLedgerPath), { recursive: true });
  const gen2Store = openSqliteEventStore({
    databasePath: stagedLedgerPath,
    repoId: "repo-skip",
    generation: 2,
  });
  gen2Store.close();
  publishStagingGeneration({
    root: viewDir,
    temporary: stagingDir,
    checkpointPath: path.join(stagingDir, "extract.checkpoint.json"),
    generationDir: gen2.rootDir,
    generationId: "gen-2",
    metadata: gen2Meta,
  });
  await replicaGenerationReaders(viewDir).collect();
  assert.equal(existsSync(gen1.ledgerPath), false, "superseded generation must be collected");

  const tAfterSwap = t0 + 2 * COOLDOWN_MS;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-2",
    ledgerGeneration: 2,
    nowMs: tAfterSwap,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(plantedDuringSteadyState.filePath),
    false,
    "generation swap must invalidate O(1) skip and quarantine unreferenced expired objects",
  );

  // 4. Negative control B: while a .quarantine epoch exists, scheduled GC must NOT over-skip;
  // once the quarantine grace period elapses, scheduled GC deletes the expired quarantined object.
  const quarantineRoot = path.join(viewDir, ".quarantine");
  const epochName = readdirSync(quarantineRoot).find((entry) => entry.startsWith("epoch-"));
  assert.ok(epochName, "quarantine epoch must exist for quarantined orphan");
  const quarantinedFile = path.join(
    quarantineRoot,
    epochName,
    plantedDuringSteadyState.sha.slice(0, 2),
    plantedDuringSteadyState.sha.slice(2),
  );
  assert.equal(existsSync(quarantinedFile), true);

  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-2",
    ledgerGeneration: 2,
    nowMs: tAfterSwap + GRACE_MS,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(quarantinedFile),
    false,
    "expired quarantined object must be deleted deterministically once quarantine grace period elapses",
  );
  assert.equal(spawnedCount, 1, "entire multi-phase scheduled lifecycle reused the single warm replica-obj-gc worker");
});

test("O(1) steady-state skip automatically expires at nextDueAtMs without a generation swap", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-next-due-"));
  const viewDir = path.join(root, "view");
  seedReplicaView(viewDir, { repoId: "repo-next-due", generationId: "gen-1", ledgerGeneration: 1 });
  const youngOrphan = writeSharedObject(viewDir, "ages-out-without-gen-swap");
  const youngStat = statSync(youngOrphan.filePath);
  const youngTimestampMs = Math.max(youngStat.mtimeMs, youngStat.ctimeMs);
  const t0 = Math.ceil(youngTimestampMs + 1_000);

  t.after(async () => {
    await closeReplicaObjectGcWorkers();
    removeTempRepository(root);
  });
  await closeReplicaObjectGcWorkers();

  // First sweep marks root clean until youngTimestampMs + GRACE_MS.
  scheduleReplicaContentObjectCollection(viewDir, { generationId: "gen-1", ledgerGeneration: 1, nowMs: t0 });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(existsSync(youngOrphan.filePath), true);

  // Just before grace expiry: still skipped.
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: Math.floor(youngTimestampMs + GRACE_MS - 1),
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(existsSync(youngOrphan.filePath), true);

  // At grace expiry (nextDueAtMs elapsed, NO generation swap): skip ends and orphan is quarantined.
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: Math.ceil(youngTimestampMs + GRACE_MS + 1_000),
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(youngOrphan.filePath),
    false,
    "young unreferenced object must be quarantined once nextDueAtMs elapses even without a generation swap",
  );
});

test("pool.close() waits for both an idle-evicting worker and a newly spawned worker to emit exit", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-pool-evict-race-"));
  const viewA = path.join(root, "view-a");
  const viewB = path.join(root, "view-b");
  seedReplicaView(viewA, { repoId: "a", generationId: "g1" });
  seedReplicaView(viewB, { repoId: "b", generationId: "g1" });
  writeSharedObject(viewA, "blob-a");
  writeSharedObject(viewB, "blob-b");

  const workers: FakeGcWorker[] = [];
  const pool = createReplicaObjectGcWorkerPool({
    idleTimeoutMs: 20,
    createWorker: () => {
      const fake = new FakeGcWorker();
      fake.holdClose = true;
      workers.push(fake);
      return fake;
    },
  });
  t.after(async () => {
    for (const worker of workers) {
      worker.hold = false;
      worker.holdClose = false;
      worker.releaseClose();
    }
    await pool.close();
    removeTempRepository(root);
  });

  // 1. Run job A -> worker 0 becomes idle -> idle timer sends { kind: "close" }, but exit is still pending.
  assert.equal(await pool.collect(viewA), 0);
  assert.equal(workers.length, 1);
  await workers[0]!.waitForClosePosted();
  assert.equal(workers[0]!.closed, true);
  assert.equal(workers[0]!.exited, false);

  // 2. While worker 0 is still exiting, a new demand spawns worker 1 (held in-flight).
  const inFlightB = pool.collect(viewB);
  assert.equal(workers.length, 2);
  await inFlightB;
  workers[1]!.hold = true;
  const secondInFlight = pool.collect(viewB);

  // 3. pool.close() must wait for BOTH the in-flight worker 1 AND the already-evicting worker 0 to emit exit.
  let closeResolved = false;
  const closePromise = pool.close().then(() => {
    closeResolved = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeResolved, false, "close() must not resolve while worker 1 is still in flight");

  workers[1]!.hold = false;
  workers[1]!.releaseNext();
  await secondInFlight;
  await workers[1]!.waitForClosePosted();
  workers[1]!.releaseClose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    closeResolved,
    false,
    "close() must still wait for previously idle-evicted worker 0 to emit exit even after worker 1 exits",
  );

  workers[0]!.releaseClose();
  await closePromise;
  assert.equal(closeResolved, true);
  assert.equal(workers[0]!.exited, true);
  assert.equal(workers[1]!.exited, true);
});

test("daemon lifecycle.close() drains in-flight scheduled replica-obj-gc sweeps and waits for worker exit", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-lifecycle-close-"));
  const viewDir = path.join(root, "view");
  seedReplicaView(viewDir, { repoId: "repo-close", generationId: "gen-1", ledgerGeneration: 1 });
  const expiredOrphan = writeSharedObject(viewDir, "drain-before-close-orphan");
  const t0 = Math.ceil(Date.now() + GRACE_MS + 10_000);

  const spawned: Array<{ readonly worker: Worker; exited: boolean; exitCode: number | null }> = [];
  const onWorker = (worker: Worker) => {
    if (worker.threadName !== "replica-obj-gc") return;
    const record = { worker, exited: false, exitCode: null as number | null };
    worker.once("exit", (code) => {
      record.exited = true;
      record.exitCode = code;
    });
    spawned.push(record);
  };
  process.on("worker", onWorker);
  t.after(async () => {
    process.off("worker", onWorker);
    await closeReplicaObjectGcWorkers();
    removeTempRepository(root);
  });

  await closeReplicaObjectGcWorkers();

  const lifecycle = createDaemonHostLifecycleApi({
    closing: false,
    replicaSyncControllers: new Map(),
    openings: new Map(),
    replicaSyncTasks: new Set(),
    scheduleScheduler: { close: async () => undefined },
    warming: new Map(),
    settleWarming: () => undefined,
    closeDaemonWriterEpoch: () => undefined,
    edgeRuntimeOwners: new Map(),
    remoteProxy: { close: () => undefined },
    cells: new Map(),
  } as unknown as Parameters<typeof createDaemonHostLifecycleApi>[0]);

  // Schedule a real GC sweep and immediately trigger production daemon lifecycle.close() without awaiting GC first.
  scheduleReplicaContentObjectCollection(viewDir, { generationId: "gen-1", ledgerGeneration: 1, nowMs: t0 });
  await lifecycle.close();

  assert.equal(spawned.length, 1, "expected 1 real replica-obj-gc worker to spawn");
  assert.equal(
    spawned[0]!.exited,
    true,
    "production lifecycle.close() must not return before the replica-obj-gc worker has exited",
  );
  assert.equal(spawned[0]!.exitCode, 0, "replica-obj-gc worker must exit cleanly with code 0 on lifecycle.close()");
  assert.equal(
    existsSync(expiredOrphan.filePath),
    false,
    "in-flight GC sweep must finish draining cleanly before lifecycle.close() resolves",
  );
});

test("O(1) steady-state skip handles an existing empty .deleting directory via stat mtime and invalidates on mutation or quarantine lifecycle", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-deleting-mtime-"));
  const viewDir = path.join(root, "view");
  seedReplicaView(viewDir, { repoId: "repo-del", generationId: "gen-1", ledgerGeneration: 1 });
  const deletingDir = path.join(viewDir, ".deleting");
  mkdirSync(deletingDir, { recursive: true });
  const t0 = Math.ceil(Date.now() + GRACE_MS + 10_000);

  t.after(async () => {
    await closeReplicaObjectGcWorkers();
    removeTempRepository(root);
  });
  await closeReplicaObjectGcWorkers();

  // 1. Initial sweep runs in worker, sees empty .deleting, and records clean state with deletingMtimeMs.
  scheduleReplicaContentObjectCollection(viewDir, { generationId: "gen-1", ledgerGeneration: 1, nowMs: t0 });
  await waitForScheduledReplicaObjectGc(viewDir);

  // 2. After cooldown, .deleting still exists and is unchanged -> O(1) stat probe skips with 0 main-thread readdirSync calls.
  const probeBlob = writeSharedObject(viewDir, "probe-skipped-with-empty-deleting");
  const mainThreadReaddirCalls: string[] = [];
  const origReaddirSync = fs.readdirSync;
  fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
    mainThreadReaddirCalls.push(String(args[0]));
    return origReaddirSync(...args);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    scheduleReplicaContentObjectCollection(viewDir, {
      generationId: "gen-1",
      ledgerGeneration: 1,
      nowMs: t0 + COOLDOWN_MS,
    });
  } finally {
    fs.readdirSync = origReaddirSync;
    syncBuiltinESMExports();
  }
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.deepEqual(
    mainThreadReaddirCalls,
    [],
    "steady-state O(1) skip probe must perform 0 main-thread readdirSync calls even when .deleting exists",
  );
  assert.equal(
    existsSync(probeBlob.filePath),
    true,
    "empty unchanged .deleting directory must not defeat O(1) steady-state skip",
  );

  // 3a. Mutating .deleting changes its directory mtime (no in-process invalidation call) ->
  // O(1) stat probe detects the mtime change and dispatches to the worker, which quarantines probeBlob.
  const deletingChild = path.join(deletingDir, "external-entry");
  mkdirSync(deletingChild, { recursive: true });
  const bumpedSeconds = Math.ceil(Date.now() / 1000) + 10;
  utimesSync(deletingDir, bumpedSeconds, bumpedSeconds);
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: t0 + 2 * COOLDOWN_MS,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(probeBlob.filePath),
    false,
    "external .deleting mtime change must invalidate O(1) skip and dispatch worker sweep",
  );

  // Clean up .deleting and expire/clear the quarantine epoch to re-establish clean state.
  await replicaGenerationReaders(viewDir).discardStaging();
  const tExpireFirst = t0 + 2 * COOLDOWN_MS + GRACE_MS + 1_000;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tExpireFirst,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  const tCleanBeforeDiscard = tExpireFirst + COOLDOWN_MS;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tCleanBeforeDiscard,
  });
  await waitForScheduledReplicaObjectGc(viewDir);

  // 3b. discardStaging() invalidates clean state even when .deleting did not exist before.
  const probeAfterDiscard = writeSharedObject(viewDir, "probe-after-discard-staging");
  await replicaGenerationReaders(viewDir).discardStaging();
  const tAfterDiscard = tCleanBeforeDiscard + COOLDOWN_MS;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tAfterDiscard,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(existsSync(probeAfterDiscard.filePath), false, "discardStaging() must invalidate O(1) clean state");

  // 4. Verify quarantineReplicaView + clearReplicaQuarantine invalidate clean state deterministically.
  const tAfterClean = tAfterDiscard + GRACE_MS + 1_000;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tAfterClean,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  const tClean = tAfterClean + COOLDOWN_MS;
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tClean,
  });
  await waitForScheduledReplicaObjectGc(viewDir);

  const probeAfterQuarantine = writeSharedObject(viewDir, "probe-after-quarantine-toggle");
  quarantineReplicaView(viewDir);
  clearReplicaQuarantine(viewDir);
  scheduleReplicaContentObjectCollection(viewDir, {
    generationId: "gen-1",
    ledgerGeneration: 1,
    nowMs: tClean + COOLDOWN_MS,
  });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(
    existsSync(probeAfterQuarantine.filePath),
    false,
    "quarantineReplicaView + clearReplicaQuarantine must invalidate O(1) clean state",
  );
});
