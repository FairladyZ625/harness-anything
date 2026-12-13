// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { openDaemonMemoryLedger, labelWorkerMemory } from "../src/writer-cell/daemon-diagnostics-memory.ts";

test("memory ledger sums isolate heaps and external without adding its arrayBuffers subset", async () => {
  const ledger = openDaemonMemoryLedger(),
    child = new EventEmitter() as EventEmitter & {
      threadId: number;
      threadName: string;
      getHeapStatistics: () => Promise<unknown>;
    };
  Object.assign(child, {
    threadId: 42,
    threadName: "native-name",
    getHeapStatistics: async () => ({ total_heap_size: 50, used_heap_size: 30, external_memory: 11 }),
  });
  const main = { rss: 500, heapTotal: 100, heapUsed: 60, external: 20, arrayBuffers: 15 };
  try {
    labelWorkerMemory(child as unknown as Worker, "repo-writer");
    process.emit("worker", child as unknown as Worker);
    await Promise.resolve();
    const snapshot = ledger.snapshot(main);
    assert.equal(snapshot.rss, 500, "RSS belongs to the process and is never summed across workers");
    assert.deepEqual(snapshot.allThreads, { heapTotal: 150, heapUsed: 90, external: 31 });
    assert.equal(snapshot.workers.active, 1);
    assert.equal(snapshot.workers.sampled, 1);
    assert.equal(snapshot.workers.byRole["repo-writer"]!.heapTotal, 50);
    assert.equal(snapshot.mainThread.arrayBuffers, 15, "arrayBuffers remains informational");
    child.emit("exit", 0);
    assert.equal(ledger.snapshot(main).workers.active, 0, "retired isolates leave the live inventory");
  } finally {
    ledger.close();
  }
});

test("an unresponsive isolate is counted without fabricating a zero heap sample", () => {
  const ledger = openDaemonMemoryLedger(),
    child = new EventEmitter();
  Object.assign(child, { threadId: 43, threadName: "blocked", getHeapStatistics: () => new Promise(() => {}) });
  try {
    process.emit("worker", child as unknown as Worker);
    const snapshot = ledger.snapshot({ rss: 1, heapTotal: 1, heapUsed: 1, external: 0, arrayBuffers: 0 });
    assert.equal(snapshot.workers.active, 1);
    assert.equal(snapshot.workers.sampled, 0);
    assert.equal(snapshot.workers.isolates[0]!.sampledAt, null);
    assert.equal(snapshot.workers.isolates[0]!.heap, null);
  } finally {
    child.emit("exit", 0);
    ledger.close();
  }
});

function fakeWorker(threadId: number, threadName = "WorkerThread") {
  const child = new EventEmitter() as EventEmitter & {
    threadId: number;
    threadName: string;
    getHeapStatistics: () => Promise<unknown>;
  };
  Object.assign(child, {
    threadId,
    threadName,
    getHeapStatistics: async () => ({ total_heap_size: 10, used_heap_size: 5, external_memory: 1 }),
  });
  return child;
}

test("workerChurn tracks per-role spawn, exit and active counts with bounded role buckets", () => {
  const ledger = openDaemonMemoryLedger();
  try {
    const w1 = fakeWorker(101, "repo-writer");
    const w2 = fakeWorker(102, "WorkerThread");
    const w3 = fakeWorker(103, "replica-obj-gc");
    const w4 = fakeWorker(104, "repo-orchestration-2");
    process.emit("worker", w1 as unknown as Worker);
    process.emit("worker", w2 as unknown as Worker);
    // Late synchronous labelWorkerMemory call after `new Worker(...)` must reattribute from unknown.
    labelWorkerMemory(w2 as unknown as Worker, "fleet-mirror-mat");
    process.emit("worker", w3 as unknown as Worker);
    process.emit("worker", w4 as unknown as Worker);

    const mid = ledger.churnSnapshot();
    assert.deepEqual(mid.byRole["repo-writer"], { spawnCount: 1, exitCount: 0, activeCount: 1 });
    assert.deepEqual(mid.byRole["fleet-mirror-mat"], { spawnCount: 1, exitCount: 0, activeCount: 1 });
    assert.deepEqual(mid.byRole["replica-obj-gc"], { spawnCount: 1, exitCount: 0, activeCount: 1 });
    assert.deepEqual(mid.byRole["repo-orchestration"], { spawnCount: 1, exitCount: 0, activeCount: 1 });
    assert.equal(mid.byRole.unknown, undefined);

    w1.emit("exit", 0);
    w2.emit("exit", 0);
    const w1Again = fakeWorker(105, "repo-writer");
    process.emit("worker", w1Again as unknown as Worker);
    w1Again.emit("exit", 0);
    w3.emit("exit", 0);
    w4.emit("exit", 0);

    // Flood with 80 distinct threadIds and dynamic role names; buckets must stay bounded and never grow by threadId.
    for (let index = 0; index < 80; index += 1) {
      const transient = fakeWorker(1_000 + index, `dynamic-role-${index}`);
      process.emit("worker", transient as unknown as Worker);
      transient.emit("exit", 0);
    }

    const final = ledger.churnSnapshot();
    assert.deepEqual(final.byRole["repo-writer"], { spawnCount: 2, exitCount: 2, activeCount: 0 });
    assert.deepEqual(final.byRole["fleet-mirror-mat"], { spawnCount: 1, exitCount: 1, activeCount: 0 });
    assert.deepEqual(final.byRole["replica-obj-gc"], { spawnCount: 1, exitCount: 1, activeCount: 0 });
    assert.deepEqual(final.byRole["repo-orchestration"], { spawnCount: 1, exitCount: 1, activeCount: 0 });
    assert.equal(final.activeCount, 0);
    assert.equal(final.spawnCount, 85);
    assert.equal(final.exitCount, 85);
    assert.ok(Object.keys(final.byRole).length <= 48, `unbounded role map: ${Object.keys(final.byRole).length}`);
    assert.ok((final.byRole.other?.spawnCount ?? 0) > 0, "overflow dynamic roles must fold into 'other'");
  } finally {
    ledger.close();
  }
});
