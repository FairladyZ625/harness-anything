// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Worker, WorkerOptions } from "node:worker_threads";
import { localSettings, resolveHarnessLayout, sha256Text, type TaskProjectionQueries } from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  applyFleetMirrorCut,
  closeFleetMirrorCaches,
  materializeFleetMirrorView,
  type FleetMirrorApplyResult,
  type FleetMirrorView,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  applyFleetMirrorCutInWorker,
  closeFleetMirrorMaterializationWorkers,
  createFleetMirrorMaterializationWorkerPool,
  MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS,
  type FleetMirrorMaterializationInput,
} from "../src/daemon-host/fleet-mirror-materialization-worker.ts";
import type { ReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";

class FakeMaterializationWorker extends EventEmitter {
  readonly url: string | URL;
  readonly options: WorkerOptions;
  readonly messages: unknown[] = [];
  refCount = 1;
  terminated = false;
  readonly terminatedPromise: Promise<number>;
  private resolveTerminated!: (code: number) => void;
  onPostMessage?: (message: unknown, worker: FakeMaterializationWorker) => void;

  constructor(url: string | URL, options: WorkerOptions) {
    super();
    this.url = url;
    this.options = options;
    this.terminatedPromise = new Promise<number>((resolve) => {
      this.resolveTerminated = resolve;
    });
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
    this.onPostMessage?.(message, this);
  }

  ref(): void {
    this.refCount += 1;
  }

  unref(): void {
    this.refCount = Math.max(0, this.refCount - 1);
  }

  terminate(): Promise<number> {
    if (!this.terminated) {
      this.terminated = true;
      this.resolveTerminated(0);
    }
    return this.terminatedPromise;
  }
}

const okResult = (toRevision: number): FleetMirrorApplyResult => ({
  outcome: "applied",
  fromRevision: toRevision - 1,
  toRevision,
  dirtyPaths: [],
  conflicts: [],
});

const baseInput = (repoId = "repo-a"): FleetMirrorMaterializationInput => ({
  viewRoot: "/tmp/view-root",
  repoId,
  workspaceRoot: `/tmp/workspace-${repoId}`,
  viewId: "node-1",
  changedPaths: [],
});

test("replica-confirmed mirror work reuses a warm real worker across consecutive cuts and closes cleanly", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-mirror-worker-"));
  const workerNames: string[] = [];
  const onWorker = (worker: { readonly threadName?: string }) => {
    if (typeof worker.threadName === "string") workerNames.push(worker.threadName);
  };
  await closeFleetMirrorMaterializationWorkers();
  process.on("worker", onWorker);
  t.after(async () => {
    process.off("worker", onWorker);
    await closeFleetMirrorMaterializationWorkers();
    removeTempRepository(root);
  });

  const coldStart = performance.now();
  const first = await applyFleetMirrorCutInWorker({
    viewRoot: path.join(root, "view"),
    repoId: "worker-test-repo",
    workspaceRoot: path.join(root, "workspace"),
  });
  const coldMs = performance.now() - coldStart;
  assert.equal(first.outcome, "no_view");

  const warmLatencies: number[] = [];
  for (let index = 0; index < 6; index += 1) {
    const start = performance.now();
    const next = await applyFleetMirrorCutInWorker({
      viewRoot: path.join(root, "view"),
      repoId: "worker-test-repo",
      workspaceRoot: path.join(root, "workspace"),
      trigger: index === 0 ? "pull" : "replica-confirmed",
      viewId: "node-1",
      changedPaths: [],
    });
    warmLatencies.push(performance.now() - start);
    assert.equal(next.outcome, "no_view");
  }

  const mirrorSpawns = workerNames.filter((name) => name === "fleet-mirror-mat");
  assert.equal(
    mirrorSpawns.length,
    1,
    `expected 1 warm pooled fleet-mirror-mat worker across 7 sequential calls, saw ${mirrorSpawns.length}`,
  );
  const warmAvgMs = warmLatencies.reduce((sum, value) => sum + value, 0) / warmLatencies.length;
  t.diagnostic(
    `fleet-mirror-mat worker pool: 7 cuts -> ${mirrorSpawns.length} spawn, cold=${coldMs.toFixed(2)}ms, warmAvg=${warmAvgMs.toFixed(2)}ms`,
  );
  assert.ok(
    warmAvgMs < coldMs,
    `expected warm pooled worker latency (${warmAvgMs.toFixed(2)}ms) to beat cold spawn (${coldMs.toFixed(2)}ms)`,
  );

  // Closing the pool terminates the warm worker cleanly, and a later call spawns a fresh worker.
  await closeFleetMirrorMaterializationWorkers();
  const afterClose = await applyFleetMirrorCutInWorker({
    viewRoot: path.join(root, "view"),
    repoId: "worker-test-repo",
    workspaceRoot: path.join(root, "workspace"),
    viewId: "node-1",
  });
  assert.equal(afterClose.outcome, "no_view");
  assert.equal(workerNames.filter((name) => name === "fleet-mirror-mat").length, 2);
});

test("pooled worker enforces bounded concurrency, FIFO queuing, repo-affinity reuse, and unref on idle", async () => {
  const created: FakeMaterializationWorker[] = [];
  const pending: Array<{ readonly worker: FakeMaterializationWorker; readonly repoId: string; finish: () => void }> =
    [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const waitForPendingCount = async (target: number) => {
    while (pending.length < target) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  let maxSimultaneous = 0;
  let inFlightNow = 0;

  const Spawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    created.push(worker);
    worker.onPostMessage = (message) => {
      const request = message as { readonly kind: string; readonly repoId?: string };
      if (request.kind !== "materialize") return;
      inFlightNow += 1;
      maxSimultaneous = Math.max(maxSimultaneous, inFlightNow);
      pending.push({
        worker,
        repoId: request.repoId ?? "",
        finish: () => {
          inFlightNow -= 1;
          worker.emit("message", { kind: "result", result: okResult(10) });
        },
      });
      notify();
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  const pool = createFleetMirrorMaterializationWorkerPool({
    concurrency: 2,
    idleTimeoutMs: 60_000,
    spawnWorker: Spawn,
  });

  try {
    const p1 = pool.materialize(baseInput("repo-1"));
    const p2 = pool.materialize(baseInput("repo-2"));
    const p3 = pool.materialize(baseInput("repo-3"));
    const p4 = pool.materialize(baseInput("repo-4"));

    // Only 2 workers may run concurrently; p3 and p4 wait in FIFO order.
    await waitForPendingCount(2);
    assert.equal(created.length, 2);
    assert.equal(maxSimultaneous, 2);
    assert.equal(pending.length, 2);

    pending.shift()!.finish();
    await p1;
    await waitForPendingCount(2);
    assert.equal(created.length, 2, "queued request must reuse the freed worker instead of spawning a 3rd");
    assert.equal(pending[1]!.repoId, "repo-3", "waiting queue must dispatch in FIFO order");

    pending.shift()!.finish();
    await p2;
    await waitForPendingCount(2);
    assert.equal(pending[1]!.repoId, "repo-4", "fourth queued request must dispatch next in FIFO order");

    pending.shift()!.finish();
    await p3;
    pending.shift()!.finish();
    await p4;
    assert.equal(created.length, 2);
    assert.equal(maxSimultaneous, 2);
    assert.equal(created[0]!.refCount, 0, "idle pooled worker must be unref()'d");
    assert.equal(created[1]!.refCount, 0, "idle pooled worker must be unref()'d");

    // Repo-affinity: requesting repo-3 picks the worker that last ran repo-3 and calls ref() while busy.
    const repo3Worker = created.find(
      (worker) => (worker.messages.at(-1) as { readonly repoId?: string } | undefined)?.repoId === "repo-3",
    );
    assert.ok(repo3Worker);
    const p5 = pool.materialize(baseInput("repo-3"));
    await waitForPendingCount(1);
    assert.equal(repo3Worker.refCount, 1, "re-acquired worker must be ref()'d while busy");
    assert.equal(pending[0]!.worker, repo3Worker, "repo-affinity must pick the idle worker that last ran repo-3");
    pending.shift()!.finish();
    await p5;
    assert.equal(repo3Worker.refCount, 0, "released worker must return to unref()'d idle state");
  } finally {
    await pool.close();
  }
  assert.equal(pool.size(), 0);
  assert.equal(
    created.every((worker) => worker.terminated),
    true,
  );
});

test("idle eviction terminates idle workers cleanly without leaking handles and respawns on next request", async () => {
  const created: FakeMaterializationWorker[] = [];
  const Spawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    created.push(worker);
    worker.onPostMessage = (message) => {
      if ((message as { readonly kind: string }).kind === "materialize") {
        queueMicrotask(() => worker.emit("message", { kind: "result", result: okResult(5) }));
      }
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  const pool = createFleetMirrorMaterializationWorkerPool({
    concurrency: 2,
    idleTimeoutMs: 25,
    spawnWorker: Spawn,
  });

  try {
    const first = await pool.materialize(baseInput("repo-idle"));
    assert.equal(first.outcome, "applied");
    assert.equal(created.length, 1);
    assert.equal(pool.size(), 1);

    // Event-driven wait on the worker's own terminate() promise (no blind sleep).
    await created[0]!.terminatedPromise;
    assert.equal(created[0]!.terminated, true);
    assert.equal(pool.size(), 0, "idle-evicted worker must be removed from the pool");

    // Subsequent call after idle eviction spawns a fresh worker and succeeds.
    const second = await pool.materialize(baseInput("repo-idle"));
    assert.equal(second.outcome, "applied");
    assert.equal(created.length, 2);
  } finally {
    await pool.close();
  }
  assert.equal(
    created.every((worker) => worker.terminated),
    true,
  );
});

test("worker crash (error or unexpected exit) rejects cleanly, evicts dead worker, and next request spawns a fresh worker", async () => {
  const created: FakeMaterializationWorker[] = [];
  let behavior: "error" | "exit" | "domain-error" | "ok" = "error";

  const Spawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    created.push(worker);
    worker.onPostMessage = (message) => {
      if ((message as { readonly kind: string }).kind !== "materialize") return;
      queueMicrotask(() => {
        if (behavior === "error") {
          worker.emit("error", new Error("synthetic worker crash"));
          worker.emit("exit", 1);
        } else if (behavior === "exit") {
          worker.emit("exit", 137);
        } else if (behavior === "domain-error") {
          worker.emit("message", {
            kind: "error",
            name: "FleetMirrorError",
            message: "Replica document object is missing",
            code: "replica_corrupt",
            dirtyPaths: ["tasks/task_1/plan.md"],
          });
        } else {
          worker.emit("message", { kind: "result", result: okResult(42) });
        }
      });
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  const pool = createFleetMirrorMaterializationWorkerPool({
    concurrency: 2,
    idleTimeoutMs: 60_000,
    spawnWorker: Spawn,
  });

  try {
    // 1. Worker emits error + exit -> rejects, evicts dead worker.
    await assert.rejects(() => pool.materialize(baseInput("repo-crash")), /synthetic worker crash/u);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.terminated, true);
    assert.equal(pool.size(), 0);

    // 2. Next request spawns a fresh worker and succeeds.
    behavior = "ok";
    const recovered = await pool.materialize(baseInput("repo-crash"));
    assert.equal(recovered.toRevision, 42);
    assert.equal(created.length, 2);
    assert.equal(pool.size(), 1);

    // 3. Domain error serialized over message channel preserves code/dirtyPaths without killing the healthy worker.
    behavior = "domain-error";
    await assert.rejects(
      () => pool.materialize(baseInput("repo-crash")),
      (error: Error & { code?: string; dirtyPaths?: readonly string[] }) =>
        error.name === "FleetMirrorError" &&
        error.code === "replica_corrupt" &&
        error.dirtyPaths?.length === 1 &&
        error.dirtyPaths[0] === "tasks/task_1/plan.md",
    );
    assert.equal(created.length, 2, "domain error must keep the healthy worker alive in the pool");
    assert.equal(pool.size(), 1);

    // 4. Unexpected exit without error -> rejects, evicts worker, next call spawns fresh worker #3.
    behavior = "exit";
    await assert.rejects(() => pool.materialize(baseInput("repo-crash")), /exited 137 without a result/u);
    assert.equal(created[1]!.terminated, true);
    assert.equal(pool.size(), 0);

    behavior = "ok";
    const afterExit = await pool.materialize(baseInput("repo-crash"));
    assert.equal(afterExit.toRevision, 42);
    assert.equal(created.length, 3);
  } finally {
    await pool.close();
  }
  assert.equal(pool.size(), 0);
});

test("close() drains in-flight work before terminating workers and custom spawnWorker calls stay isolated from the default pool", async () => {
  const customWorkers: FakeMaterializationWorker[] = [];
  let finishInFlight: (() => void) | null = null;
  let onPosted: (() => void) | null = null;
  const waitForPosted = async () => {
    while (finishInFlight === null) {
      await new Promise<void>((resolve) => {
        onPosted = resolve;
      });
    }
  };

  const CustomSpawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    customWorkers.push(worker);
    worker.onPostMessage = (message) => {
      if ((message as { readonly kind: string }).kind === "materialize") {
        finishInFlight = () => worker.emit("message", { kind: "result", result: okResult(7) });
        const notify = onPosted;
        onPosted = null;
        notify?.();
      }
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  // Custom spawnWorker passed directly to applyFleetMirrorCutInWorker stays isolated and terminates after the call.
  const isolatedPromise = applyFleetMirrorCutInWorker(baseInput("repo-isolated"), CustomSpawn);
  await waitForPosted();
  assert.equal(customWorkers.length, 1);
  finishInFlight!();
  finishInFlight = null;
  const isolatedResult = await isolatedPromise;
  assert.equal(isolatedResult.toRevision, 7);
  assert.equal(customWorkers[0]!.terminated, true, "custom spawnWorker call must not linger in the default pool");

  // Pool close() waits for an in-flight call to complete cleanly before retiring its worker.
  const pool = createFleetMirrorMaterializationWorkerPool({
    concurrency: 1,
    idleTimeoutMs: 60_000,
    spawnWorker: CustomSpawn,
  });
  const inFlightPromise = pool.materialize(baseInput("repo-drain"));
  await waitForPosted();
  assert.equal(customWorkers.length, 2);
  let closeSettled = false;
  const closePromise = pool.close().then(() => {
    closeSettled = true;
  });
  await Promise.resolve();
  assert.equal(closeSettled, false, "close() must drain in-flight request instead of killing it mid-flight");
  finishInFlight!();
  finishInFlight = null;
  assert.equal((await inFlightPromise).toRevision, 7);
  await closePromise;
  assert.equal(closeSettled, true);
  assert.equal(customWorkers[1]!.terminated, true);
  assert.equal(pool.size(), 0);
});

test("close() drains accepted FIFO-queued requests (including crash-respawned workers) without leaking workers past shutdown", async () => {
  const workers: FakeMaterializationWorker[] = [];
  const pending: Array<{
    readonly worker: FakeMaterializationWorker;
    readonly repoId: string;
    finish: (revision: number) => void;
    crash: (error: Error) => void;
  }> = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const waitForPendingCount = async (target: number) => {
    while (pending.length < target) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const flushTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

  const Spawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    workers.push(worker);
    worker.onPostMessage = (message) => {
      const request = message as { readonly kind: string; readonly repoId?: string };
      if (request.kind !== "materialize") return;
      pending.push({
        worker,
        repoId: request.repoId ?? "",
        finish: (revision: number) => worker.emit("message", { kind: "result", result: okResult(revision) }),
        crash: (error: Error) => {
          worker.emit("error", error);
          worker.emit("exit", 1);
        },
      });
      notify();
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  const pool = createFleetMirrorMaterializationWorkerPool({
    concurrency: 1,
    idleTimeoutMs: 60_000,
    spawnWorker: Spawn,
  });

  // Case 1: concurrency=1 with 1 active + 1 FIFO-queued request when close() is called.
  const firstPromise = pool.materialize(baseInput("repo-q1"));
  const queuedPromise = pool.materialize(baseInput("repo-q2"));
  await waitForPendingCount(1);
  assert.equal(workers.length, 1);
  assert.equal(pending[0]!.repoId, "repo-q1");

  let closeSettled = false;
  const closePromise = pool.close().then(() => {
    closeSettled = true;
  });
  await flushTurn();
  assert.equal(closeSettled, false, "close() must wait while the active request is running");

  // Completing the first request starts the queued second request; close() must NOT settle yet.
  pending.shift()!.finish(11);
  assert.equal((await firstPromise).toRevision, 11);
  await waitForPendingCount(1);
  assert.equal(pending[0]!.repoId, "repo-q2");
  assert.equal(workers.length, 1, "queued drain request should reuse the warm closing-generation worker");
  await flushTurn();
  assert.equal(closeSettled, false, "close() must not settle before accepted FIFO-queued work settles");

  pending.shift()!.finish(12);
  assert.equal((await queuedPromise).toRevision, 12);
  await closePromise;
  assert.equal(closeSettled, true);
  assert.equal(pool.size(), 0, "pool must be empty after draining queued requests on close()");
  assert.equal(
    workers.every((worker) => worker.terminated),
    true,
    "all closing-generation workers must be terminated before close() resolves",
  );

  // Case 2: active worker crashes during close(), forcing the queued request to spawn a fresh worker;
  // that respawned worker must still belong to the closing generation and terminate before close() settles.
  const thirdPromise = pool.materialize(baseInput("repo-q3"));
  const fourthPromise = pool.materialize(baseInput("repo-q4"));
  await waitForPendingCount(1);
  assert.equal(workers.length, 2);
  assert.equal(pending[0]!.repoId, "repo-q3");

  let secondCloseSettled = false;
  const secondClosePromise = pool.close().then(() => {
    secondCloseSettled = true;
  });
  await flushTurn();
  assert.equal(secondCloseSettled, false);

  pending.shift()!.crash(new Error("crash during close drain"));
  await assert.rejects(() => thirdPromise, /crash during close drain/u);
  await waitForPendingCount(1);
  assert.equal(pending[0]!.repoId, "repo-q4");
  assert.equal(workers.length, 3, "queued request must spawn a replacement worker after active worker crash");
  await flushTurn();
  assert.equal(secondCloseSettled, false, "close() must still wait for crash-respawned queued request");

  pending.shift()!.finish(14);
  assert.equal((await fourthPromise).toRevision, 14);
  await secondClosePromise;
  assert.equal(secondCloseSettled, true);
  assert.equal(pool.size(), 0, "respawned closing-generation worker must not escape into the post-close pool");
  assert.equal(
    workers.every((worker) => worker.terminated),
    true,
    "every worker spawned during close drain must be terminated",
  );
});

test("empty changedPaths fast path skips projection scans and marker rewrites for non-materializing events while preserving task revoke, dirty-path, policy-change, marker-tamper, and rollback semantics", (t) => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "ha-mirror-empty-fastpath-"));
  const workspaceRoot = path.join(tmpRoot, "workspace");
  const viewRoot = path.join(tmpRoot, "views");
  const viewDir = path.join(viewRoot, "repos", "repo-fast", "views", "node-1");
  const layout = resolveHarnessLayout(workspaceRoot);
  mkdirSync(layout.authoredRoot, { recursive: true });
  mkdirSync(layout.localRoot, { recursive: true });
  mkdirSync(viewDir, { recursive: true });
  t.after(() => {
    closeFleetMirrorCaches(viewDir);
    removeTempRepository(tmpRoot);
  });

  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "in_flight" })),
  );

  const taskPath = "tasks/task_000001/plan.md";
  const initialBody = "# Plan v1\n";
  const initialSha = sha256Text(initialBody);
  const writeBlob = (body: string) => {
    const sha = sha256Text(body);
    const objectFile = path.join(
      viewDir,
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      "1",
      "objects",
      "sha256",
      sha.slice(0, 2),
      sha.slice(2),
    );
    mkdirSync(path.dirname(objectFile), { recursive: true });
    writeFileSync(objectFile, Buffer.from(body));
    return { sha, size: Buffer.byteLength(body) };
  };
  writeBlob(initialBody);

  let revision = 100;
  let taskStatus = "active";
  let docBody = initialBody;
  let docSha = initialSha;
  let readDocumentsCalls = 0;
  let readTaskIndexCalls = 0;
  const eventLog: Array<{ readonly workspaceRevision: number; readonly schema: string; readonly type: string }> = [];

  const projection = {
    readDocuments: (prefix: string, opts?: { excludeTaskPackages?: boolean }) => {
      readDocumentsCalls += 1;
      if (opts?.excludeTaskPackages) {
        return {
          status: "ready",
          watermark: revision,
          sourceRevision: revision,
          documents: [],
          page: { nextPath: null },
        };
      }
      const docs =
        prefix === "tasks/task_000001/"
          ? [
              {
                path: taskPath,
                blobSha256: docSha,
                size: Buffer.byteLength(docBody),
                mediaType: "text/markdown",
                policyId: null,
              },
            ]
          : [];
      return {
        status: "ready",
        watermark: revision,
        sourceRevision: revision,
        documents: docs,
        page: { nextPath: null },
      };
    },
    readTaskIndex: (filter?: { status?: string; taskIds?: readonly string[] }) => {
      readTaskIndexCalls += 1;
      const row = {
        taskId: "task_000001",
        status: taskStatus,
        packagePath: "tasks/task_000001",
        packageDisposition: "active",
      };
      const match =
        (filter?.status === undefined || filter.status === row.status) &&
        (filter?.taskIds === undefined || filter.taskIds.includes(row.taskId));
      return { rows: match ? [row] : [] };
    },
    readTaskRelationsBySources: () => ({ rows: [] }),
    readTaskRelationsByTargets: () => ({ rows: [] }),
    taskIdForDocumentPath: (logical: string) => (logical.startsWith("tasks/task_000001/") ? "task_000001" : null),
    readDocument: (logical: string) => ({
      document:
        logical === taskPath
          ? {
              path: taskPath,
              blobSha256: docSha,
              size: Buffer.byteLength(docBody),
              mediaType: "text/markdown",
              policyId: null,
            }
          : null,
    }),
    readEventSummaries: (afterRevision: number, limit: number) => ({
      status: "ready" as const,
      watermark: revision,
      sourceRevision: revision,
      events: eventLog
        .filter((event) => event.workspaceRevision > afterRevision)
        .slice(0, limit)
        .map((event) => ({
          eventId: `evt-${event.workspaceRevision}`,
          schema: event.schema,
          type: event.type,
          occurredAt: "2026-12-16T00:00:00.000Z",
          workspaceRevision: event.workspaceRevision,
          payload: {},
        })),
    }),
  } as unknown as TaskProjectionQueries;

  const makeView = (rev: number): FleetMirrorView => ({
    repoId: "repo-fast",
    viewId: "node-1",
    viewDir,
    revision: rev,
    schemaGeneration: 1,
    headDigest: "",
    manifestDigest: `sha256:h1:${rev}`,
    ledgerGeneration: 1,
    readerProfile: null,
    authorizationShapeDigest: "",
    entries: new Map(),
  });
  const generation = {
    id: "gen-1",
    rootDir: viewDir,
    projectionPath: path.join(viewDir, "projection.sqlite"),
    ledgerPath: path.join(viewDir, "ledger.sqlite"),
    metadata: { ledgerGeneration: 1, projectionSchema: 1, position: { history: "h1", sequence: 100, revision: 100 } },
  } as unknown as ReplicaGeneration;

  // 1. Cold cut establishes verified baseline and materializes the active task file.
  const cold = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
    changedPaths: [],
  });
  assert.deepEqual(cold.dirtyPaths, []);
  assert.equal(readFileSync(path.join(layout.authoredRoot, taskPath), "utf8"), initialBody);
  const markerPath = path.join(layout.localRoot, "fleet-materialized.json");
  const markerStatBefore = lstatSync(markerPath, { bigint: true });

  // 2. Five consecutive runtime_session_liveness_changed events (changedPaths=[]) hit the O(1) fast path:
  //    0 readDocuments calls, 0 readTaskIndex calls, 0 fleet-materialized.json rewrites!
  readDocumentsCalls = 0;
  readTaskIndexCalls = 0;
  for (let step = 0; step < 5; step += 1) {
    revision += 1;
    eventLog.push({
      workspaceRevision: revision,
      schema: "agent-runtime-event/v1",
      type: "runtime_session_liveness_changed",
    });
    const fast = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
      changedPaths: [],
    });
    assert.deepEqual(fast.dirtyPaths, []);
    assert.deepEqual(fast.settlements, []);
    assert.equal(fast.toRevision, revision);
  }
  assert.equal(readDocumentsCalls, 0, "non-materializing changedPaths=[] must perform 0 readDocuments scans");
  assert.equal(readTaskIndexCalls, 0, "non-materializing changedPaths=[] must perform 0 readTaskIndex scans");
  const markerStatAfter = lstatSync(markerPath, { bigint: true });
  assert.equal(markerStatAfter.ino, markerStatBefore.ino, "marker file must not be rewritten on non-doc events");
  assert.equal(markerStatAfter.mtimeNs, markerStatBefore.mtimeNs);

  // 3. Negative control: task-event/v2 transitions task to done with changedPaths=[] -> MUST bypass fast path and revoke!
  taskStatus = "done";
  revision += 1;
  eventLog.push({ workspaceRevision: revision, schema: "task-event/v2", type: "task_completed" });
  const revoked = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
    changedPaths: [],
  });
  assert.deepEqual(revoked.dirtyPaths, []);
  assert.ok(readTaskIndexCalls > 0, "task-event/v2 must bypass the non-materializing fast path");
  assert.equal(existsSync(path.join(layout.authoredRoot, taskPath)), false, "done task file must be revoked");

  // 4. Negative control: mirrorMode change (in_flight -> include_done) with changedPaths=[] -> MUST bypass fast path and restore!
  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "include_done" })),
  );
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  const policyChanged = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
    changedPaths: [],
  });
  assert.deepEqual(policyChanged.dirtyPaths, []);
  assert.equal(
    readFileSync(path.join(layout.authoredRoot, taskPath), "utf8"),
    initialBody,
    "mirrorMode change must bypass fast path and restore done task file",
  );

  // 5. Negative control: local edit + center document update -> MUST detect dirtyPaths and preserve local edit!
  writeFileSync(path.join(layout.authoredRoot, taskPath), "# Local edit\n");
  docBody = "# Center edit v2\n";
  docSha = writeBlob(docBody).sha;
  revision += 1;
  eventLog.push({ workspaceRevision: revision, schema: "doc-event/v1", type: "documents_synced" });
  const dirty = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
    changedPaths: [],
  });
  assert.deepEqual(dirty.dirtyPaths, [taskPath], "dirty local file must still be detected");
  assert.equal(readFileSync(path.join(layout.authoredRoot, taskPath), "utf8"), "# Local edit\n");

  // 6. Negative control: generationId / history change -> MUST bypass fast path even on non-doc event.
  // First clear the local dirty edit and confirm a clean baseline hits the fast path (proving non-vacuous controls).
  writeFileSync(path.join(layout.authoredRoot, taskPath), docBody);
  const reestablished = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, {
    changedPaths: [],
  });
  assert.deepEqual(reestablished.dirtyPaths, []);
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, generation, { changedPaths: [] });
  assert.equal(readDocumentsCalls, 0, "clean baseline must hit fast path before generationId negative control");

  const rebasedGen = {
    ...generation,
    id: "gen-2",
  } as unknown as ReplicaGeneration;
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  const rebased = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, rebasedGen, {
    changedPaths: [],
  });
  assert.deepEqual(rebased.dirtyPaths, []);
  assert.ok(readDocumentsCalls > 0, "generationId change must bypass fast path");

  // Confirm rebasedGen established a new clean baseline before testing history fork.
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, rebasedGen, { changedPaths: [] });
  assert.equal(readDocumentsCalls, 0, "rebasedGen baseline must hit fast path before history negative control");

  const forkedHistoryGen = {
    ...rebasedGen,
    metadata: { ...rebasedGen.metadata, position: { ...rebasedGen.metadata.position, history: "h2" } },
  } as unknown as ReplicaGeneration;
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  const forked = materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, forkedHistoryGen, {
    changedPaths: [],
  });
  assert.deepEqual(forked.dirtyPaths, []);
  assert.ok(readDocumentsCalls > 0, "history fork must bypass fast path");

  // 7. Negative control: external marker removal -> MUST bypass fast path even on non-doc event.
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, forkedHistoryGen, { changedPaths: [] });
  assert.equal(readDocumentsCalls, 0, "forkedHistoryGen baseline must hit fast path before marker removal control");
  unlinkSync(markerPath);
  readDocumentsCalls = 0;
  revision += 1;
  eventLog.push({
    workspaceRevision: revision,
    schema: "agent-runtime-event/v1",
    type: "runtime_session_liveness_changed",
  });
  materializeFleetMirrorView(workspaceRoot, makeView(revision), projection, forkedHistoryGen, { changedPaths: [] });
  assert.ok(readDocumentsCalls > 0, "missing marker must bypass fast path");

  // 8. Direct viewId lookup returns no_view cleanly when no replica generation exists.
  const noView = applyFleetMirrorCut(viewRoot, "repo-fast", workspaceRoot, "replica-confirmed", { viewId: "node-1" });
  assert.equal(noView.outcome, "no_view");
});

test("default pool uses mirrorMaterializationIdleTimeoutMs (300s), reuses warm worker across 90s gaps, evicts at 300s, and terminates immediately on close()", async (t) => {
  assert.equal(
    MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS,
    daemonRuntimePolicy.defaultValue.daemon.mirrorMaterializationIdleTimeoutMs,
  );
  assert.equal(MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS, 300_000);
  assert.ok(
    MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS > daemonRuntimePolicy.defaultValue.daemon.shutdownDeadlineMs,
    "idle retention TTL must not be conflated with daemon shutdownDeadlineMs",
  );

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created: FakeMaterializationWorker[] = [];
  const Spawn = function (this: unknown, url: string | URL, options: WorkerOptions) {
    const worker = new FakeMaterializationWorker(url, options);
    created.push(worker);
    worker.onPostMessage = (message) => {
      if ((message as { readonly kind: string }).kind === "materialize") {
        queueMicrotask(() => worker.emit("message", { kind: "result", result: okResult(99) }));
      }
    };
    return worker as unknown as Worker;
  } as unknown as new (url: string | URL, options: WorkerOptions) => Worker;

  const pool = createFleetMirrorMaterializationWorkerPool({ spawnWorker: Spawn });
  try {
    await pool.materialize(baseInput("canonical"));
    assert.equal(created.length, 1);
    assert.equal(pool.size(), 1);

    // 90s gap (3x old 30s shutdownDeadlineMs) keeps the warm worker alive -> 0 respawns!
    t.mock.timers.tick(90_000);
    await pool.materialize(baseInput("canonical"));
    assert.equal(created.length, 1, "active cuts 90s apart must reuse the warm pooled worker");
    assert.equal(created[0]!.terminated, false);

    // After a full 300s of true inactivity, the idle worker retires cleanly to 0 RAM.
    t.mock.timers.tick(MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS);
    await created[0]!.terminatedPromise;
    assert.equal(pool.size(), 0);

    // Subsequent cut spawns a fresh worker, and close() terminates it immediately before the 300s TTL.
    await pool.materialize(baseInput("canonical"));
    assert.equal(created.length, 2);
    assert.equal(pool.size(), 1);
    await pool.close();
    assert.equal(created[1]!.terminated, true, "close() must terminate idle workers immediately");
    assert.equal(pool.size(), 0);
  } finally {
    await pool.close();
  }
});
