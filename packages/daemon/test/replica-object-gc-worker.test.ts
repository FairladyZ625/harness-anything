// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { openSqliteEventStore, type BaseBackupMetadata } from "@harness-anything/storage";
import {
  closeReplicaObjectGcWorkers,
  collectReplicaContentObjects,
  createReplicaObjectGcWorkerPool,
  publishStagingGeneration,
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
  hold = false;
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
            cleanEligible: false,
            nextDueAtMs: null,
            generationId: null,
            ledgerGeneration: null,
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

  postMessage(message: ReplicaObjectGcWorkerInbound): void {
    this.received.push(message);
    if (message.kind === "close") {
      this.closed = true;
      queueMicrotask(() => this.emit("exit", 0));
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
              cleanEligible: false,
              nextDueAtMs: null,
              generationId: null,
              ledgerGeneration: null,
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

test("scheduled O(1) idle skip suppresses steady-state sweeps without skipping orphans after generation swap, within-grace expiry, or quarantine expiry", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gc-idle-skip-"));
  const viewDir = path.join(root, "view");
  const gen1 = seedReplicaView(viewDir, { repoId: "repo-skip", generationId: "gen-1", ledgerGeneration: 1 });

  // Plant a fresh unreferenced object whose mtime/ctime is `now`.
  const youngOrphan = writeSharedObject(viewDir, "young-unreferenced-blob");
  const youngStat = statSync(youngOrphan.filePath);
  const youngTimestampMs = Math.max(youngStat.mtimeMs, youngStat.ctimeMs);
  const t0 = Math.ceil(youngTimestampMs + 1_000);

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

  // 1. First pass after startup sweeps the view and marks it clean until youngTimestampMs + GRACE_MS.
  scheduleReplicaContentObjectCollection(viewDir, { generationId: "gen-1", ledgerGeneration: 1, nowMs: t0 });
  await waitForScheduledReplicaObjectGc(viewDir);
  assert.equal(spawnedCount, 1);
  assert.equal(existsSync(youngOrphan.filePath), true, "young blob stays live while within grace period");

  // 2. Subsequent 5-minute cooldown ticks with no generation swap are skipped in O(1).
  // Prove skip by verifying that closing the pool after a clean sweep does NOT re-spawn any worker on steady-state ticks!
  // Wait: closeReplicaObjectGcWorkers resets clean state, so instead verify using a clean second pass + deleting ledger
  // would never be touched, AND verify a real negative control when advancing past nextDueAtMs!
  // Wait: even stronger — test that an externally-planted grace-expired blob is NOT touched during the skipped window
  // (proving O(1) skip actually short-circuited without scanning disk), and IS immediately collected as soon as
  // generation changes or nextDueAtMs elapses!
  const plantedDuringSteadyState = writeSharedObject(viewDir, "planted-probe-blob", 1_500_000_000);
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

  // 5. Negative control C: youngOrphan has now aged past GRACE_MS (tAfterSwap + GRACE_MS > youngTimestampMs + GRACE_MS),
  // so it must ALSO be quarantined (not skipped)!
  assert.equal(
    existsSync(youngOrphan.filePath),
    false,
    "previously within-grace unreferenced object must be quarantined once nextDueAtMs elapses",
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
