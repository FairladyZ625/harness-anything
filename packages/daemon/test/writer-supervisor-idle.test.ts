// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import {
  openWriterSupervisor,
  WRITER_IDLE_TIMEOUT_MS,
  WRITER_READY_WATCHDOG_MS,
} from "../src/daemon-host/writer-supervisor.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoWriterControlV1, RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";

const input = { repoId: workspaceId("idle-writer"), rootDir: canonicalRoot(process.cwd()), ownerId: "idle-test" };
const turn = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};
class Writer extends EventEmitter {
  controls: RepoWriterControlV1[] = [];
  writes: RepoWriterRequestV1[] = [];
  terminated = 0;
  readonly exit = Promise.withResolvers<number>();
  holdTermination = false;
  holdWrites = false;
  hibernate: boolean | "hold" = true;
  postMessage(message: RepoWriterControlV1 | RepoWriterRequestV1) {
    if (message.schema === "harness-repo-writer-control/v1") {
      this.controls.push(message);
      if (message.command === "hibernate" && this.hibernate === "hold") return;
      this.receipt(message.requestId, message.command === "hibernate" ? this.hibernate : null);
    } else {
      this.writes.push(message);
      if (!this.holdWrites) this.receipt(message.requestId, message.payload);
    }
  }
  receipt(requestId: string, value: unknown) {
    this.emit("message", { schema: "harness-repo-writer-receipt/v1", requestId, outcome: "ok", value });
  }
  ready(generation: number) {
    this.emit("message", {
      schema: "harness-repo-writer-status/v1",
      kind: "ready",
      status: { ...input, state: "attached", generation, queueDepth: 0 },
    });
  }
  terminate() {
    this.terminated++;
    if (!this.holdTermination) this.finish();
    return this.exit.promise;
  }
  finish() {
    this.emit("exit", 0);
    this.exit.resolve(0);
  }
}
async function open(first: Writer, more: Writer[] = []) {
  const created: Writer[] = [],
    available = [first, ...more];
  const opening = openWriterSupervisor(input, {
    createWorker: () => {
      const writer = available.shift()!;
      assert.ok(writer, "unexpected overlapping/redundant writer");
      created.push(writer);
      if (created.length > 1) queueMicrotask(() => writer.ready(created.length));
      return writer as unknown as Worker;
    },
  });
  first.ready(1);
  return { supervisor: await opening, created };
}

test("idle retirement fences twenty concurrent writes until the old isolate exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer();
  old.holdTermination = true;
  const { supervisor, created } = await open(old, [next]);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(old.terminated, 1);
  const writes = Array.from({ length: 20 }, (_, index) => supervisor.request("run", index));
  await turn();
  assert.equal(created.length, 1, "the closing writer still owns the slot");
  old.finish();
  assert.deepEqual(
    await Promise.all(writes),
    Array.from({ length: 20 }, (_, index) => index),
  );
  assert.equal(created.length, 2);
  assert.equal(next.writes.length, 20, "zero lost or duplicated requests");
  assert.equal(new Set(next.writes.map((request) => request.requestId)).size, 20);
  assert.equal(old.writes.length, 0);
  assert.equal(supervisor.status().generation, 2);
  // Late messages from the retired generation cannot overwrite status or reject the new queue.
  old.ready(0);
  old.emit("error", new Error("late old error"));
  assert.equal(supervisor.status().generation, 2);
  await supervisor.close();
});

test("admission before the timeout cancels retirement even before posting the write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writer = new Writer();
  writer.holdWrites = true;
  const { supervisor } = await open(writer);
  const write = supervisor.request("run", "one");
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS * 2);
  await turn();
  assert.equal(writer.controls.length, 0);
  writer.receipt(writer.writes[0]!.requestId, "one");
  assert.equal(await write, "one");
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(writer.terminated, 1);
  assert.equal(supervisor.status().state, "attached", "idle readers retain the completed cut");
  await supervisor.close();
});

test("a busy background owner vetoes hibernation and remains usable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writer = new Writer();
  writer.hibernate = false;
  const { supervisor } = await open(writer);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(writer.terminated, 0);
  assert.equal(await supervisor.request("run", "live"), "live");
  writer.hibernate = true;
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(writer.terminated, 1);
  await supervisor.close();
});

test("close during idle drain rejects waiting writes without starting a successor", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writer = new Writer();
  writer.hibernate = "hold";
  const { supervisor, created } = await open(writer);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  const write = assert.rejects(supervisor.request("run", "late"), /closed/u);
  const closing = supervisor.close();
  writer.receipt(writer.controls[0]!.requestId, true);
  await Promise.all([write, closing]);
  assert.equal(created.length, 1);
});

test("a missing idle drain acknowledgement force-terminates the wedged worker and recovers cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer();
  old.hibernate = "hold";
  const { supervisor, created } = await open(old, [next]);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  const request = supervisor.request("run", "recovered");
  t.mock.timers.tick(WRITER_READY_WATCHDOG_MS);
  assert.equal(await request, "recovered");
  assert.equal(old.terminated, 1, "wedged writer must be force-terminated on hibernate timeout");
  assert.equal(old.writes.length, 0, "wedged writer must never receive writes after hibernate timeout");
  assert.equal(created.length, 2, "next write must cold-start a fresh replacement worker");
  assert.equal(next.writes.length, 1);
  assert.equal(supervisor.status().state, "attached");
  assert.equal(supervisor.status().queueDepth, 0);
  await supervisor.close();
  assert.equal(next.terminated, 1);
});

test("replacement generations increase even when the wall clock steps backwards", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const old = new Writer(),
    next = new Writer(),
    generations: number[] = [];
  const opening = openWriterSupervisor(input, {
    createWorker: (_url, options) => {
      const writer = generations.length === 0 ? old : next;
      generations.push(options.workerData.config.writerGeneration!);
      if (writer === next) queueMicrotask(() => writer.ready(generations.at(-1)!));
      return writer as unknown as Worker;
    },
  });
  old.ready(generations[0]!);
  const supervisor = await opening;
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  t.mock.timers.setTime(1);
  assert.equal(await supervisor.request("run", "after-clock-step"), "after-clock-step");
  assert.ok(generations[1]! > generations[0]!);
  assert.equal(supervisor.status().generation, generations[1]);
  await supervisor.close();
});

test("waking a parked isolate retains the attached repository cut while startup progresses", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer(),
    published: string[] = [];
  let created = 0;
  const opening = openWriterSupervisor(input, {
    createWorker: () => (++created === 1 ? old : next) as unknown as Worker,
    onPublishedStatus: (status) => published.push(status.state),
  });
  old.ready(1);
  const supervisor = await opening;
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  const write = supervisor.request("run", "wake");
  await turn();
  next.emit("message", {
    schema: "harness-repo-writer-status/v1",
    kind: "attach-progress",
    status: { ...input, state: "warming", generation: null, queueDepth: 0 },
  });
  assert.equal(supervisor.status().state, "attached");
  assert.equal(supervisor.status().generation, 1);
  assert.equal(published.at(-1), "attached", "cold writer startup does not revoke the host's readable repository");
  next.ready(2);
  assert.equal(await write, "wake");
  await supervisor.close();
});

test("a failed idle drain force-terminates the old worker and cold-starts cleanly on next write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer();
  old.hibernate = "hold";
  const { supervisor, created } = await open(old, [next]);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  old.emit("message", {
    schema: "harness-repo-writer-receipt/v1",
    requestId: old.controls[0]!.requestId,
    outcome: "error",
    error: { name: "Error", message: "drain failed after close", code: "writer_drain_failed" },
  });
  await turn();
  assert.equal(old.terminated, 1, "partially closed worker must be terminated instead of reused");
  assert.equal(supervisor.status().state, "attached");
  assert.equal(supervisor.status().queueDepth, 0);
  assert.match(supervisor.status().lastError ?? "", /drain failed after close/u);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS * 2);
  await turn();
  assert.equal(old.controls.length, 1, "a terminated worker cannot be re-probed for idle retirement");
  assert.equal(await supervisor.request("run", "fresh"), "fresh");
  assert.equal(old.writes.length, 0, "work must never re-admit onto the failed worker");
  assert.equal(created.length, 2);
  assert.equal(next.writes.length, 1);
  await supervisor.close();
  assert.equal(next.terminated, 1);
});

test("hasBuiltinExecutor probe on a hibernated writer returns false without waking a new worker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer();
  const { supervisor, created } = await open(old, [next]);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(old.terminated, 1);
  assert.equal(created.length, 1);

  // Read-only probe against a hibernated writer must short-circuit without spawning a successor.
  assert.equal(await supervisor.request("hasBuiltinExecutor", { claimFence: "stale-claim" }), false);
  assert.equal(created.length, 1, "hasBuiltinExecutor must not cold-start a hibernated writer");
  assert.equal(old.writes.length, 0);
  assert.equal(supervisor.status().generation, 1);

  // A subsequent real write must still wake the writer on demand and preserve generation/queue semantics.
  assert.equal(await supervisor.request("run", "real-write"), "real-write");
  assert.equal(created.length, 2);
  assert.equal(next.writes.length, 1);
  assert.equal(supervisor.status().generation, 2);
  await supervisor.close();
});

test("hasBuiltinExecutor waits for an in-flight hibernation barrier and queries a live vetoing writer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writer = new Writer();
  writer.hibernate = "hold";
  const { supervisor, created } = await open(writer);

  // Vetoed hibernation (e.g. active builtinRuns inside writer): probe must forward to the live worker.
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  const liveProbe = supervisor.request("hasBuiltinExecutor", { claimFence: "live-claim" });
  await turn();
  assert.equal(writer.controls.length, 1);
  writer.receipt(writer.controls[0]!.requestId, false);
  await turn();
  assert.equal(writer.writes.length, 1);
  assert.equal(writer.writes[0]!.method, "hasBuiltinExecutor");
  assert.deepEqual(await liveProbe, { claimFence: "live-claim" });
  assert.equal(created.length, 1);

  // Completed hibernation during in-flight drain: probe waits for retirement and returns false without spawning.
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  const retiredProbe = supervisor.request("hasBuiltinExecutor", { claimFence: "retired-claim" });
  await turn();
  assert.equal(writer.controls.length, 2);
  writer.receipt(writer.controls[1]!.requestId, true);
  assert.equal(await retiredProbe, false);
  assert.equal(writer.terminated, 1);
  assert.equal(created.length, 1);
  await supervisor.close();
});

test("hibernating writer ignores late closed status during drain and retains attached cut", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = new Writer(),
    next = new Writer();
  old.hibernate = "hold";
  const { supervisor, created } = await open(old, [next]);
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(old.controls.length, 1);
  // A background health/queue callback during close() inside hibernate must not flip attached -> closed.
  old.emit("message", {
    schema: "harness-repo-writer-status/v1",
    kind: "status",
    status: { ...input, state: "closed", generation: 1, queueDepth: 0 },
  });
  old.receipt(old.controls[0]!.requestId, true);
  await turn();
  assert.equal(old.terminated, 1);
  assert.equal(supervisor.status().state, "attached");
  assert.equal(await supervisor.request("hasBuiltinExecutor", { claimFence: "hibernated" }), false);
  assert.equal(created.length, 1, "retained attached cut must satisfy hasBuiltinExecutor without spawning");
  assert.equal(await supervisor.request("run", "wake"), "wake");
  assert.equal(created.length, 2);
  await supervisor.close();
});

test("settlePendingMaterialization skips cold-starting a cleanly hibernated writer, but still wakes when degraded or live", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = new Writer(),
    second = new Writer();
  const { supervisor, created } = await open(first, [second]);

  // 1. Live writer forwards settlePendingMaterialization normally.
  assert.equal(await supervisor.request("settlePendingMaterialization", "live-check"), "live-check");
  assert.equal(first.writes.length, 1);
  assert.equal(first.writes[0]!.method, "settlePendingMaterialization");

  // Publish clean materialization health and let writer hibernate.
  first.emit("message", {
    schema: "harness-repo-writer-status/v1",
    kind: "status",
    status: { ...input, state: "attached", generation: 1, queueDepth: 0, materialization: { state: "ok" } },
  });
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(first.terminated, 1);
  assert.equal(created.length, 1);

  // 2. Cleanly hibernated writer answers settlePendingMaterialization as a no-op without spawning.
  assert.equal(await supervisor.request("settlePendingMaterialization", "fleet center close"), undefined);
  assert.equal(created.length, 1, "clean hibernated writer must not cold-start for settlePendingMaterialization");

  // 3. Negative control: degraded materialization health on a hibernated writer MUST still wake a fresh writer.
  const degradedOld = new Writer(),
    degradedNext = new Writer();
  const degraded = await open(degradedOld, [degradedNext]);
  degradedOld.emit("message", {
    schema: "harness-repo-writer-status/v1",
    kind: "status",
    status: {
      ...input,
      state: "attached",
      generation: 1,
      queueDepth: 0,
      materialization: { state: "degraded", pendingCount: 1 },
    },
  });
  t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
  await turn();
  assert.equal(degradedOld.terminated, 1);
  assert.equal(
    await degraded.supervisor.request("settlePendingMaterialization", "recover-degraded"),
    "recover-degraded",
  );
  assert.equal(degraded.created.length, 2, "degraded materialization must wake a writer to settle");
  assert.equal(degradedNext.writes.length, 1);
  assert.equal(degradedNext.writes[0]!.method, "settlePendingMaterialization");

  await supervisor.close();
  await degraded.supervisor.close();
});
