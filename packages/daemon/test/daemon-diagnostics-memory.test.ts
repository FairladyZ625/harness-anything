// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { BroadcastChannel, getEnvironmentData, Worker } from "node:worker_threads";
import {
  openDaemonMemoryLedger,
  observeWorkerMemory,
  labelWorkerMemory,
} from "../src/writer-cell/daemon-diagnostics-memory.ts";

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

async function until<T>(read: () => Promise<T | null>): Promise<T> {
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test(
  "non-root workers sharing BroadcastChannel do not echo churnDelta across sample rounds",
  { timeout: 10_000 },
  async () => {
    const ledger = openDaemonMemoryLedger();
    const channelName = getEnvironmentData("harness-daemon-memory-ledger") as string;
    const seenExits = new Set<number>();
    const seenSampleReplies = new Set<number>();
    const probeChannel = new BroadcastChannel(channelName);
    probeChannel.onmessage = ({ data }: { data: { parent?: number; isolates?: unknown[] } | "sample" }) => {
      if (typeof data === "object" && data !== null && typeof data.parent === "number") {
        seenSampleReplies.add(data.parent);
        if (Array.isArray(data.isolates) && data.isolates.length === 0) {
          seenExits.add(data.parent);
        }
      }
    };
    const moduleUrl = new URL("../src/writer-cell/daemon-diagnostics-memory.ts", import.meta.url).href;
    const workerScript = `
    const { EventEmitter } = require("node:events");
    const { parentPort, threadId, workerData } = require("node:worker_threads");
    import(workerData.moduleUrl).then(({ observeWorkerMemory }) => {
      observeWorkerMemory();
      parentPort.on("message", (msg) => {
        if (msg.type === "spawn-exit") {
          const child = new EventEmitter();
          Object.assign(child, {
            threadId: msg.childThreadId,
            threadName: msg.role,
            getHeapStatistics: async () => ({ total_heap_size: 10, used_heap_size: 5, external_memory: 1 }),
          });
          process.emit("worker", child);
          child.emit("exit", 0);
          parentPort.postMessage({ type: "spawned", threadId });
        }
      });
      parentPort.postMessage({ type: "ready", threadId });
    }, (error) => {
      setImmediate(() => { throw error; });
    });
  `;
    const observerA = new Worker(workerScript, {
      eval: true,
      name: "repo-orchestration",
      workerData: { moduleUrl },
    });
    const observerB = new Worker(workerScript, {
      eval: true,
      name: "diagnostics",
      workerData: { moduleUrl },
    });
    const readyA = once(observerA, "message");
    const readyB = once(observerB, "message");
    try {
      const [[{ threadId: tidA }], [{ threadId: tidB }]] = (await Promise.all([readyA, readyB])) as [
        [{ threadId: number }],
        [{ threadId: number }],
      ];

      // Attach observerB first so it listens on the shared BroadcastChannel before observerA reports churn.
      const spawnedB = once(observerB, "message");
      observerB.postMessage({ type: "spawn-exit", childThreadId: 9001, role: "stack-collector" });
      await spawnedB;
      await until(async () =>
        seenExits.has(tidB) && ledger.churnSnapshot().byRole["stack-collector"]?.exitCount === 1 ? true : null,
      );

      const spawnedA = once(observerA, "message");
      observerA.postMessage({ type: "spawn-exit", childThreadId: 9002, role: "workspace-monitor" });
      await spawnedA;
      await until(async () =>
        seenExits.has(tidA) && ledger.churnSnapshot().byRole["workspace-monitor"]?.exitCount === 1 ? true : null,
      );

      for (let round = 1; round <= 3; round += 1) {
        seenSampleReplies.clear();
        ledger.sample();
        await until(async () => (seenSampleReplies.has(tidA) && seenSampleReplies.has(tidB) ? true : null));
        await new Promise<void>((resolve) => setImmediate(resolve));
        const churn = ledger.churnSnapshot();
        assert.deepEqual(
          churn.byRole["workspace-monitor"],
          { spawnCount: 1, exitCount: 1, activeCount: 0 },
          `round ${round}: non-root observers must not echo workspace-monitor churnDelta`,
        );
        assert.deepEqual(
          churn.byRole["stack-collector"],
          { spawnCount: 1, exitCount: 1, activeCount: 0 },
          `round ${round}: non-root observers must not echo stack-collector churnDelta`,
        );
      }
    } finally {
      probeChannel.close();
      await observerA.terminate();
      await observerB.terminate();
      ledger.close();
    }
  },
);

test("closing memory ledger or worker observer makes subsequent sample() a safe no-op", async () => {
  const ledger = openDaemonMemoryLedger();
  const channelName = getEnvironmentData("harness-daemon-memory-ledger") as string;
  const remote = new BroadcastChannel(channelName);
  const parentChild = fakeWorker(99_999, "repo-writer");
  const main = { rss: 1, heapTotal: 1, heapUsed: 1, external: 0, arrayBuffers: 0 };
  try {
    process.emit("worker", parentChild as unknown as Worker);
    remote.postMessage({
      parent: 99_999,
      isolates: [{ threadId: 99_997, role: "nested-memory", sampledAt: null, heap: null, sampleError: null }],
    });
    await until(async () => (ledger.snapshot(main).workers.active === 2 ? true : null));
  } finally {
    parentChild.emit("exit", 0);
    remote.close();
    ledger.close();
  }
  assert.doesNotThrow(() => ledger.sample());

  const nonRoot = observeWorkerMemory(channelName);
  const child = fakeWorker(99_998, "repo-writer");
  process.emit("worker", child as unknown as Worker);
  child.emit("exit", 0);
  nonRoot.close();
  assert.doesNotThrow(() => nonRoot.sample());
});

interface CollectorResult {
  readonly reply: { readonly status: string; readonly stack: readonly unknown[] };
  readonly code: number;
}

function startCollectorRun(
  stackWorkerUrl: URL,
  workerStderr: string[],
  label: string,
): {
  readonly collector: Worker;
  readonly done: Promise<CollectorResult>;
  readonly isSettled: () => boolean;
} {
  const collector = new Worker(stackWorkerUrl, { name: "stack-collector", stderr: true });
  collector.stderr.setEncoding("utf8");
  collector.stderr.on("data", (chunk: string) => {
    workerStderr.push(chunk);
  });
  let settled = false;
  let reply: { readonly status: string; readonly stack: readonly unknown[] } | undefined;
  let workerError: unknown = null;
  const done = new Promise<CollectorResult>((resolve, reject) => {
    collector.on("message", (msg: { readonly status: string; readonly stack: readonly unknown[] }) => {
      reply = msg;
      // Cross one main-thread turn so V8 RequestInterrupt drains session.disconnect()'s async
      // DeleteRequest before the collector worker exits (Node.js #67079).
      setImmediate(() => {
        if (!settled) collector.postMessage({ type: "exit" });
      });
    });
    collector.on("error", (err) => {
      workerError = err;
    });
    collector.once("exit", (code) => {
      settled = true;
      if (workerError !== null) {
        reject(workerError);
        return;
      }
      if (reply === undefined) {
        reject(new Error(`${label} exited with code=${code} before posting reply; stderr=${workerStderr.join("")}`));
        return;
      }
      resolve({ reply, code });
    });
  });
  return { collector, done, isSettled: () => settled };
}

test("stack-collector disconnects Inspector session and exits cleanly without terminate() on capture and cancel", async () => {
  const stackWorkerUrl = new URL("../src/daemon-host/daemon-stack-worker.ts", import.meta.url);
  const warnings: string[] = [];
  const onWarning = (warning: Error) => {
    warnings.push(`${warning.name}:${(warning as NodeJS.ErrnoException).code ?? ""}:${warning.message}`);
  };
  process.on("warning", onWarning);
  try {
    const workerStderr: string[] = [];
    for (const mode of ["capture", "cancel"] as const) {
      const { collector, done, isSettled } = startCollectorRun(stackWorkerUrl, workerStderr, `${mode} mode`);
      if (mode === "cancel") {
        collector.postMessage({ type: "cancel" });
      } else {
        // Keep lightweight JS turns active until Debugger.pause interrupts the main thread.
        while (!isSettled()) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      const { reply, code } = await done;
      assert.equal(code, 0, `${mode} mode expected clean exit code 0, got code=${code}`);
      if (mode === "cancel") {
        assert.equal(reply.status, "unavailable_before_deadline");
      } else {
        assert.ok(reply.status === "captured" || reply.status.startsWith("unavailable:"), reply.status);
      }
    }

    // Exercise the in-flight race where cancel arrives while Debugger.enable/Debugger.pause is active:
    // the worker must never call session.post() after session.disconnect() (ERR_INSPECTOR_NOT_CONNECTED).
    let spin = true;
    const pump = () => {
      if (spin) setImmediate(pump);
    };
    pump();
    try {
      for (const delayMs of [0, 1, 3, 5, 8, 12, 16, 20, 25, 35, 45, 0, 1, 3, 5]) {
        const { collector, done } = startCollectorRun(stackWorkerUrl, workerStderr, `delay=${delayMs}ms`);
        const timer = setTimeout(() => {
          collector.postMessage({ type: "cancel" });
        }, delayMs);
        let reply: CollectorResult["reply"];
        let code: number;
        try {
          ({ reply, code } = await done);
        } finally {
          clearTimeout(timer);
        }
        assert.equal(code, 0, `delay=${delayMs}ms expected clean exit code 0, got code=${code}`);
        assert.ok(
          reply.status === "unavailable_before_deadline" ||
            reply.status === "captured" ||
            reply.status.startsWith("unavailable:"),
          `unexpected reply status at delay=${delayMs}ms: ${reply.status}`,
        );
      }
      const stderrText = workerStderr.join("");
      assert.equal(
        stderrText.includes("ERR_INSPECTOR_NOT_CONNECTED"),
        false,
        `expected zero ERR_INSPECTOR_NOT_CONNECTED warnings from worker, got stderr:\n${stderrText}`,
      );
    } finally {
      spin = false;
    }

    assert.deepEqual(
      warnings.filter((entry) => entry.includes("ERR_INSPECTOR_NOT_CONNECTED")),
      [],
      `expected zero ERR_INSPECTOR_NOT_CONNECTED warnings, got: ${warnings.join("; ")}`,
    );
  } finally {
    process.off("warning", onWarning);
  }
});
