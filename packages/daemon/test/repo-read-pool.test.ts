// harness-test-tier: fast
import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { openRepoReadClient, REPO_READ_WORKERS } from "../src/daemon-host/repo-read-pool.ts";
import type { PgProjectionReadSession } from "@harness-anything/storage/pg/read-only";
import {
  closeAllRepoReadRuntimes,
  executeRepoReadRequest,
  SQLITE_READ_RUNTIME_CACHE_CAPACITY,
} from "../src/daemon-host/repo-read-worker.ts";
import { daemonTaskCoreQueryPorts } from "../src/daemon-host/task-core-query-ports.ts";
import { isDeferredDeliveryEnvelope } from "../src/daemon-host/task-delivery-containment-async.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  serializeWriterError,
  type RepoReadPayload,
  type RepoWriterRequestV1,
} from "../src/daemon-host/repo-writer-protocol.ts";

class Reader extends EventEmitter {
  readonly received: RepoWriterRequestV1[] = [];
  readonly held: RepoWriterRequestV1[] = [];
  hold = false;
  stopped = false;
  referenced = true;
  ref() {
    this.referenced = true;
  }
  unref() {
    this.referenced = false;
  }
  ready() {
    this.emit("message", {
      schema: "harness-repo-writer-status/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      kind: "attach-progress",
    });
  }
  postMessage(request: RepoWriterRequestV1) {
    this.received.push(request);
    if (this.hold) this.held.push(request);
    else this.reply(request);
  }
  reply(request: RepoWriterRequestV1) {
    queueMicrotask(() => this.emit("message", { requestId: request.requestId, outcome: "ok", value: request.payload }));
  }
  release() {
    this.hold = false;
    this.held.splice(0).forEach((request) => this.reply(request));
  }
  async terminate() {
    this.stopped = true;
    return 0;
  }
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("PostgreSQL workspace summary uses the host async projection session without creating a reader worker", async () => {
  let workerCreations = 0,
    sessionInput:
      | { readonly repoId: string; readonly scope: { readonly tenantId: string; readonly projectId: string } }
      | undefined;
  const client = openRepoReadClient(
    {
      repoId: "direct-summary" as never,
      rootDir: "/unused" as never,
      ownerId: "test",
      storage: {
        backend: "postgres",
        connectionString: "postgres://fixture",
        scope: { tenantId: "tenant", projectId: "direct-summary", policyEpoch: 1 },
      },
    },
    () => {
      workerCreations++;
      throw new Error("PG workspace summary must not create repo-reader-worker");
    },
    async (input, read) => {
      sessionInput = input;
      return read({
        readWorkspaceSummary: async () => ({
          status: "ready",
          summary: { tasks: {}, decisions: {} },
          watermark: 7,
          sourceRevision: 9,
        }),
      } as unknown as PgProjectionReadSession);
    },
  );
  try {
    const result = await client.request("read", ["repo.workspace.summary.read"]);
    assert.equal(workerCreations, 0);
    assert.equal(sessionInput?.repoId, "direct-summary");
    assert.deepEqual(sessionInput?.scope, {
      tenantId: "tenant",
      projectId: "direct-summary",
      policyEpoch: 1,
      readers: [],
    });
    assert.deepEqual(result, {
      schema: "daemon.workspace-summary/v1",
      ok: true,
      status: "ready",
      tasks: {},
      decisions: {},
      watermark: 7,
      sourceRevision: 9,
      warnings: [],
    });
  } finally {
    await client.close();
  }
});

test("one reader handles repeated switches among ten PostgreSQL repositories", async () => {
  const workers: Reader[] = [];
  const factory = () => {
    const worker = new Reader();
    workers.push(worker);
    queueMicrotask(() => worker.ready());
    return worker as unknown as Worker;
  };
  const clients = Array.from({ length: 10 }, (_, index) =>
    openRepoReadClient(
      {
        repoId: `repo-${index}` as never,
        rootDir: "/unused" as never,
        ownerId: "test",
        storage: {
          backend: "postgres",
          connectionString: "postgres://fixture",
          scope: { tenantId: "tenant", projectId: `repo-${index}` },
        },
      },
      factory,
    ),
  );
  try {
    for (const client of [...clients, ...clients]) await client.request("probe", []);
    assert.equal(workers.length, 1);
    assert.equal(workers[0]!.stopped, false);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    workers.forEach((worker) => worker.emit("exit", 0));
  }
});

test("a free ready reader serves queued work while another reader is still starting", async () => {
  const workers: Reader[] = [],
    client = openRepoReadClient({ repoId: "readiness" as never, rootDir: "/unused" as never, ownerId: "test" }, () => {
      const worker = new Reader();
      worker.hold = workers.length > 0;
      workers.push(worker);
      return worker as unknown as Worker;
    }),
    pending: Promise<unknown>[] = [];
  try {
    const initial = client.request("initial", []);
    pending.push(initial);
    await turn();
    workers[0]!.ready();
    await initial;

    workers[0]!.hold = true;
    const busy = client.request("busy", []);
    pending.push(busy);
    await turn();
    const queued = client.request("queued", []);
    pending.push(queued);
    await turn();
    assert.equal(workers.length, 2);
    workers[1]!.hold = true; // Its module initialization has not reached the readiness event.
    workers[0]!.release();
    await busy;
    await turn();

    assert.equal(workers[1]!.received.length, 0, "an unready worker must not own a request");
    assert.equal(workers[0]!.received.length, 3, "the ready worker must take the queued request immediately");
    await queued;
  } finally {
    workers.forEach((worker) => {
      worker.release();
      worker.ready();
    });
    await Promise.allSettled(pending);
    await client.close();
  }
});

test("closing a client before worker creation prevents a detached reader from starting", async () => {
  let created = 0;
  const client = openRepoReadClient(
    { repoId: "close-before-start" as never, rootDir: "/unused" as never, ownerId: "test" },
    () => {
      created++;
      return new Reader() as unknown as Worker;
    },
  );
  const pending = client.request("read", []);
  const closing = client.close();
  const rejected = assert.rejects(pending, { code: "repo_unavailable" });
  await Promise.all([closing, rejected]);
  await turn();
  assert.equal(created, 0);
});

test("abort rejects a queued read and detaches its listener before any worker can start", async () => {
  const workers: Reader[] = [],
    client = openRepoReadClient({ repoId: "abort" as never, rootDir: "/unused" as never, ownerId: "test" }, () => {
      const worker = new Reader();
      workers.push(worker);
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    }),
    controller = new AbortController();
  try {
    const queued = client.request("queued", [], undefined, controller.signal);
    const cancelled = assert.rejects(queued, { code: "read_aborted" });
    controller.abort();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await cancelled;
    await assert.rejects(client.request("already-aborted", [], undefined, controller.signal), { code: "read_aborted" });
    assert.equal(workers.length, 0);

    await client.request("warm", []);
    const worker = workers[0]!;
    worker.hold = true;
    const active = new AbortController(),
      read = client.request("active", [], undefined, active.signal);
    assert.equal(getEventListeners(active.signal, "abort").length, 0, "assignment ends queue cancellation");
    active.abort();
    await turn();
    assert.equal(worker.held.length, 1);
    worker.release();
    assert.deepEqual(await read, worker.received.at(-1)?.payload);
    assert.equal(worker.stopped, false);
  } finally {
    workers.forEach((worker) => worker.release());
    await client.close();
  }
});

test("close awaits handle release and reuses the unreferenced worker for the same repository", async () => {
  const workers: Reader[] = [],
    input = { repoId: "release" as never, rootDir: "/unused" as never, ownerId: "test" },
    factory = () => {
      const worker = new Reader();
      workers.push(worker);
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    },
    first = openRepoReadClient(input, factory);
  try {
    await first.request("probe", []);
    const worker = workers[0]!;
    worker.hold = true;
    let closed = false;
    const closing = first.close().then(() => {
      closed = true;
    });
    await turn();
    assert.equal(closed, false, "close must wait for the worker's handle-release receipt");
    assert.equal(worker.stopped, false, "releasing handles must retain the warm isolate");
    assert.equal(worker.referenced, true, "pending release must keep the process alive");
    worker.release();
    await closing;
    assert.equal(worker.referenced, false, "an idle warm worker must not prevent process exit");
    await assert.rejects(first.request("probe", []), { code: "repo_unavailable" });
    const second = openRepoReadClient(input, factory);
    try {
      await second.request("probe", []);
      assert.equal(workers.length, 1, "reopening must reuse the existing isolate");
    } finally {
      await second.close();
    }
  } finally {
    workers.forEach((worker) => {
      worker.release();
      worker.emit("exit", 0);
    });
    await first.close();
  }
});

test("a release failure terminates the reader and rejects close with its own error", async () => {
  let worker!: Reader;
  const client = openRepoReadClient(
    { repoId: "release-error" as never, rootDir: "/unused" as never, ownerId: "test" },
    () => {
      worker = new Reader();
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    },
  );
  await client.request("probe", []);
  worker.hold = true;
  const closing = client.close(),
    rejected = assert.rejects(closing, { code: "release_failed" });
  await turn();
  const release = worker.held[0]!;
  worker.emit("message", {
    requestId: release.requestId,
    outcome: "error",
    error: { code: "release_failed", message: "Native handle did not close." },
  });
  await rejected;
  assert.equal(worker.stopped, true, "a failed release cannot leave native handles in the reusable pool");
  assert.equal(client.close(), closing, "repeated close returns the same failure");
});

test("close drains an active read and reserves its worker until release is acknowledged", async () => {
  const workers: Reader[] = [],
    factory = () => {
      const worker = new Reader();
      workers.push(worker);
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    },
    input = { repoId: "drain" as never, rootDir: "/unused" as never, ownerId: "test" },
    client = openRepoReadClient(input, factory);
  try {
    await client.request("probe", []);
    const worker = workers[0]!;
    worker.hold = true;
    const read = client.request("busy", []);
    await turn();
    const closing = client.close();
    assert.equal(client.close(), closing);
    await turn();
    assert.equal(worker.held.length, 1, "no release may overlap the active read");
    worker.reply(worker.held.shift()!);
    await read;
    await turn();
    assert.equal((worker.held[0]!.payload as RepoReadPayload).method, "closeReader");
    assert.ok((worker.held[0]!.payload as RepoReadPayload).readerId, "closeReader must target the closing readerId");
    worker.release();
    await closing;
    assert.equal(worker.stopped, false);
  } finally {
    workers.forEach((worker) => {
      worker.release();
      worker.emit("exit", 0);
    });
    await client.close();
  }
});

test("the previous owner waits for an in-flight repository handoff before close resolves", async () => {
  let worker!: Reader;
  const factory = () => {
      worker = new Reader();
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    },
    first = openRepoReadClient({ repoId: "before" as never, rootDir: "/unused" as never, ownerId: "test" }, factory),
    second = openRepoReadClient({ repoId: "after" as never, rootDir: "/unused" as never, ownerId: "test" }, factory);
  try {
    await first.request("probe", []);
    worker.hold = true;
    const next = second.request("probe", []);
    await turn();
    let closed = false;
    const closing = first.close().then(() => {
      closed = true;
    });
    await turn();
    assert.equal(closed, false, "ownership assignment alone does not prove old handles were released");
    worker.release();
    await Promise.all([next, closing]);
  } finally {
    worker.release();
    await Promise.all([first.close(), second.close()]);
    worker.emit("exit", 0);
  }
});

test("an eviction close failure quarantines the reader until termination releases leaked handles", async () => {
  let worker!: Reader;
  const terminated = Promise.withResolvers<number>(),
    factory = () => {
      worker = new Reader();
      queueMicrotask(() => worker.ready());
      return worker as unknown as Worker;
    },
    first = openRepoReadClient({ repoId: "old-error" as never, rootDir: "/unused" as never, ownerId: "test" }, factory),
    second = openRepoReadClient(
      { repoId: "new-error" as never, rootDir: "/unused" as never, ownerId: "test" },
      factory,
    );
  try {
    await first.request("probe", []);
    worker.hold = true;
    worker.terminate = async () => {
      worker.stopped = true;
      return terminated.promise;
    };
    const next = second.request("probe", []),
      rejected = assert.rejects(next, { code: "eviction_close_failed" });
    await turn();
    let closed = false;
    const closing = first.close().then(() => {
      closed = true;
    });
    worker.emit("message", {
      requestId: worker.held[0]!.requestId,
      outcome: "error",
      error: {
        code: "eviction_close_failed",
        message: "Evicted query runtime did not close.",
        data: { evictionCloseFailed: true },
      },
    });
    await rejected;
    await turn();
    assert.equal(worker.stopped, true, "an eviction close failure must quarantine the worker");
    assert.equal(closed, false, "the previous owner must wait for worker termination");
    terminated.resolve(0);
    await closing;
  } finally {
    terminated.resolve(0);
    worker.release();
    await Promise.all([first.close(), second.close()]);
    worker.emit("exit", 0);
  }
});

test("executeRepoReadRequest caches PostgreSQL runtimes across >4 repos with zero teardown/respawn cycles", async () => {
  const created: string[] = [];
  const closed: string[] = [];
  const createRuntime = (input: { readonly repoId: string }) => {
    created.push(input.repoId);
    return {
      read: (method: string) => ({ repoId: input.repoId, method }),
      close: async () => {
        closed.push(input.repoId);
      },
    } as never;
  };
  const makeRequest = (repoId: string, method = "read"): RepoWriterRequestV1 => ({
    schema: "harness-repo-writer-request/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    requestId: `req-${repoId}-${method}`,
    method: "read",
    payload: {
      readerId: `reader-${repoId}`,
      config: {
        repoId: repoId as never,
        rootDir: "/unused" as never,
        storage: {
          backend: "postgres",
          connectionString: "postgres://fixture",
          scope: { tenantId: "tenant", projectId: repoId },
        },
      },
      method,
      args: ["repo.tasks.list", {}],
    },
    writerEpoch: null,
  });

  try {
    const repoIds = Array.from({ length: 8 }, (_, index) => `pg-repo-${index}`);
    for (const round of [1, 2, 3]) {
      for (const repoId of repoIds) {
        const result = (await executeRepoReadRequest(makeRequest(repoId), createRuntime)) as {
          repoId: string;
          method: string;
        };
        assert.deepEqual(result, { repoId, method: "repo.tasks.list" }, `round ${round} mismatch for ${repoId}`);
      }
    }
    assert.equal(created.length, 8, "each distinct PG repo should be created exactly once");
    assert.equal(closed.length, 0, "switching across 8 PG repos must trigger 0 teardown/respawn cycles");

    // LRU eviction when maxPgRuntimes is exceeded closes only the least-recently-used PG runtime.
    await executeRepoReadRequest(makeRequest("pg-repo-extra"), createRuntime, 8);
    assert.equal(created.length, 9);
    assert.deepEqual(closed, ["pg-repo-0"], "LRU eviction must close the oldest PG runtime");

    // Closing the worker cleanly closes all remaining cached PG runtimes.
    await executeRepoReadRequest(makeRequest("pg-repo-extra", "close"), createRuntime);
    assert.equal(closed.length, 9, "close must tear down every cached PG runtime");
  } finally {
    await closeAllRepoReadRuntimes();
  }
});

test("executeRepoReadRequest forbids synchronous git probes inside DB read workers and wraps deferred delivery specs once", async () => {
  const syncProbeRuntime = () =>
    ({
      read: () => {
        const present = daemonTaskCoreQueryPorts.git!.hasCommit("/nonexistent-git-root", "0".repeat(40));
        return { present };
      },
      close: async () => {},
    }) as never;
  const deferredRuntime = () =>
    ({
      read: () => {
        daemonTaskCoreQueryPorts.deferDelivery?.({
          kind: "task-list",
          attestationOnly: false,
          pending: [],
        });
        return { ok: true, rows: [] };
      },
      close: async () => {},
    }) as never;
  const baseRequest: RepoWriterRequestV1 = {
    schema: "harness-repo-writer-request/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    requestId: "req-git-guard",
    method: "read",
    payload: {
      readerId: "reader-git-guard",
      config: {
        repoId: "repo-git-guard" as never,
        rootDir: "/nonexistent-git-root" as never,
        storage: {
          backend: "postgres",
          connectionString: "postgres://fixture",
          scope: { tenantId: "tenant", projectId: "repo-git-guard" },
        },
      },
      method: "read",
      args: ["repo.tasks.list", {}],
    },
    writerEpoch: null,
  };
  try {
    await assert.rejects(
      () => executeRepoReadRequest(baseRequest, syncProbeRuntime),
      /Synchronous git probe is forbidden inside DB read workers/u,
      "direct synchronous git probes must fail closed inside DB read workers",
    );
    await closeAllRepoReadRuntimes();
    const deferred = await executeRepoReadRequest(baseRequest, deferredRuntime);
    assert.equal(isDeferredDeliveryEnvelope(deferred), true, "deferred delivery spec must wrap the single-pass result");
    if (isDeferredDeliveryEnvelope(deferred)) {
      assert.equal(deferred.spec.kind, "task-list");
      assert.deepEqual(deferred.result, { ok: true, rows: [] });
    }
  } finally {
    await closeAllRepoReadRuntimes();
  }
});

test("client.close awaits in-flight async deliveryDiff git completion before resolving", async () => {
  let worker!: Reader;
  const factory = () => {
    worker = new Reader();
    worker.reply = (request: RepoWriterRequestV1) => {
      const payload = request.payload as { method: string; args: readonly unknown[] };
      if (payload.method === "close" || payload.method === "closeReader") {
        queueMicrotask(() => worker.emit("message", { requestId: request.requestId, outcome: "ok", value: undefined }));
        return;
      }
      queueMicrotask(() =>
        worker.emit("message", {
          requestId: request.requestId,
          outcome: "ok",
          value: {
            ok: true,
            status: "ready",
            taskId: "task-1",
            baseline: "a".repeat(40),
            commitSha: "b".repeat(40),
            files: [],
            truncated: false,
            watermark: 1,
            sourceRevision: 1,
          },
        }),
      );
    };
    queueMicrotask(() => worker.ready());
    return worker as unknown as Worker;
  };
  const client = openRepoReadClient(
    { repoId: "delivery-diff-close" as never, rootDir: "/nonexistent-repo-root" as never, ownerId: "test" },
    factory,
  );
  try {
    let diffSettled = false;
    const readPromise = client
      .request("read", ["repo.tasks.deliveryDiff.read", { taskId: "task-1" }])
      .catch(() => {})
      .finally(() => {
        diffSettled = true;
      });
    await turn();
    const closePromise = client.close();
    await closePromise;
    assert.equal(diffSettled, true, "client.close() must await in-flight completeTaskDeliveryDiff before returning");
    await readPromise;
  } finally {
    await client.close();
    worker?.emit("exit", 0);
  }
});

// Regression suite for S1 bounded SQLite multi-repo LRU, repo-affinity scheduling,
// and leak-free targeted closeReader (dec_25C40712521008951E7EBDF56B/CH1).
test("executeRepoReadRequest caches 8 SQLite repos across 200 interleaved reads with >=95% warm hit rate", async () => {
  assert.equal(SQLITE_READ_RUNTIME_CACHE_CAPACITY, 8);
  assert.equal(SQLITE_READ_RUNTIME_CACHE_CAPACITY * REPO_READ_WORKERS, 32);
  const created: string[] = [];
  const closed: string[] = [];
  const createRuntime = (input: { readonly repoId: string }) => {
    created.push(input.repoId);
    return {
      read: (method: string) => ({ repoId: input.repoId, method }),
      close: async () => {
        closed.push(input.repoId);
      },
    } as never;
  };
  const makeSqliteRequest = (repoId: string, method = "read", readerId = `reader-${repoId}`): RepoWriterRequestV1 => ({
    schema: "harness-repo-writer-request/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    requestId: `req-${repoId}-${method}`,
    method: "read",
    payload: {
      readerId,
      config: { repoId: repoId as never, rootDir: `/repos/${repoId}` as never },
      method,
      args: ["repo.tasks.list", {}],
    },
    writerEpoch: null,
  });

  await closeAllRepoReadRuntimes();
  try {
    const repoIds = Array.from({ length: 8 }, (_, index) => `sqlite-repo-${index}`);
    const totalReads = 200;
    for (let i = 0; i < totalReads; i++) {
      const repoId = repoIds[i % repoIds.length]!;
      const result = (await executeRepoReadRequest(makeSqliteRequest(repoId), createRuntime)) as {
        repoId: string;
        method: string;
      };
      assert.deepEqual(result, { repoId, method: "repo.tasks.list" });
    }
    assert.equal(created.length, 8, "each of 8 SQLite repos must open its runtime exactly once across 200 reads");
    assert.equal(closed.length, 0, "interleaving 8 SQLite repos must not trigger eviction or reopen thrashing");
    const hitRate = (totalReads - created.length) / totalReads;
    assert.ok(hitRate >= 0.95, `expected warm LRU hit rate >= 95%, observed ${(hitRate * 100).toFixed(1)}%`);

    // Touch sqlite-repo-0 so it moves to MRU; sqlite-repo-1 becomes LRU.
    await executeRepoReadRequest(makeSqliteRequest("sqlite-repo-0"), createRuntime);
    assert.equal(created.length, 8);

    // Exceeding per-worker SQLite LRU capacity (9th repo) must deterministically evict and close sqlite-repo-1.
    await executeRepoReadRequest(makeSqliteRequest("sqlite-repo-8"), createRuntime);
    assert.equal(created.length, 9);
    assert.deepEqual(closed, ["sqlite-repo-1"], "exceeding 8 SQLite repos must evict LRU and call close()");

    // Targeted closeReader closes ONLY the requested readerId without wiping other warm repos.
    await executeRepoReadRequest(makeSqliteRequest("sqlite-repo-2", "closeReader"), createRuntime);
    assert.deepEqual(closed, ["sqlite-repo-1", "sqlite-repo-2"]);
    await executeRepoReadRequest(makeSqliteRequest("sqlite-repo-0"), createRuntime);
    assert.equal(created.length, 9, "closeReader(repo-2) must leave repo-0 warm in the LRU");

    // Full worker shutdown closes all remaining cached SQLite runtimes.
    await executeRepoReadRequest(makeSqliteRequest("sqlite-repo-8", "close"), createRuntime);
    assert.equal(closed.length, 9, "shutdown close must drain every remaining SQLite runtime");
  } finally {
    await closeAllRepoReadRuntimes();
  }
});

test("Slot 0 A -> B -> A.close() closes A with zero handle leak while B stays warm, and B error does not wipe A", async () => {
  await closeAllRepoReadRuntimes();
  const created: string[] = [];
  const closed: string[] = [];
  let failRepoB = false;
  const createRuntime = (input: { readonly repoId: string }) => {
    created.push(input.repoId);
    return {
      read: (method: string) => {
        if (input.repoId === "repo-b" && failRepoB) {
          throw Object.assign(new Error("projection_pending"), { code: "projection_pending" });
        }
        return { repoId: input.repoId, method };
      },
      close: async () => {
        closed.push(input.repoId);
      },
    } as never;
  };
  const workers: Reader[] = [];
  const factory = () => {
    const worker = new Reader();
    worker.reply = (request: RepoWriterRequestV1) => {
      void executeRepoReadRequest(request, createRuntime).then(
        (value) => worker.emit("message", { requestId: request.requestId, outcome: "ok", value }),
        (error) =>
          worker.emit("message", {
            requestId: request.requestId,
            outcome: "error",
            error: serializeWriterError(error),
          }),
      );
    };
    workers.push(worker);
    queueMicrotask(() => worker.ready());
    return worker as unknown as Worker;
  };

  const clientA = openRepoReadClient(
    { repoId: "repo-a" as never, rootDir: "/repos/a" as never, ownerId: "test" },
    factory,
  );
  const clientB = openRepoReadClient(
    { repoId: "repo-b" as never, rootDir: "/repos/b" as never, ownerId: "test" },
    factory,
  );
  try {
    // Repo A runs on Slot 0.
    assert.deepEqual(await clientA.request("read", ["repo.tasks.list", {}]), {
      repoId: "repo-a",
      method: "repo.tasks.list",
    });
    assert.equal(workers.length, 1);

    // Repo B runs on Slot 0 and throws a normal query error.
    failRepoB = true;
    await assert.rejects(clientB.request("read", ["repo.tasks.list", {}]), { code: "projection_pending" });
    assert.equal(workers[0]!.stopped, false, "a normal query error on Repo B must NOT kill the worker");
    assert.deepEqual(closed, [], "a normal query error on Repo B must NOT close Repo A's cached runtime");

    // Repo A still hits its warm cached runtime (zero reopens!).
    assert.deepEqual(await clientA.request("read", ["repo.tasks.list", {}]), {
      repoId: "repo-a",
      method: "repo.tasks.list",
    });
    assert.deepEqual(created, ["repo-a", "repo-b"], "Repo A must stay warm after Repo B query error");

    // Repo B succeeds on Slot 0 (making Slot 0's last owner = clientB).
    failRepoB = false;
    assert.deepEqual(await clientB.request("read", ["repo.tasks.list", {}]), {
      repoId: "repo-b",
      method: "repo.tasks.list",
    });
    assert.deepEqual(created, ["repo-a", "repo-b"]);

    // Repo A calls close(): targeted closeReader(readerA) MUST run on Slot 0 even though Slot 0's last owner was B.
    await clientA.close();
    assert.deepEqual(closed, ["repo-a"], "Repo A's runtime must be closed on Slot 0 with zero handle leak");
    assert.equal(workers[0]!.stopped, false, "closing Repo A must keep Slot 0 alive for Repo B");

    // Repo B remains warm and serves its next read without reopening.
    assert.deepEqual(await clientB.request("read", ["repo.tasks.list", {}]), {
      repoId: "repo-b",
      method: "repo.tasks.list",
    });
    assert.deepEqual(created, ["repo-a", "repo-b"], "Repo B must stay warm after Repo A closes");

    await clientB.close();
    assert.deepEqual(closed, ["repo-a", "repo-b"], "closing Repo B drains its runtime cleanly");
  } finally {
    await Promise.all([clientA.close(), clientB.close()]);
    workers.forEach((worker) => worker.emit("exit", 0));
    await closeAllRepoReadRuntimes();
  }
});

test("host pool routes by repo affinity across 4 workers, avoids busy-slot starvation, and broadcasts closeReader to all touched slots", async () => {
  type MockWorkerState = {
    readonly worker: Reader;
    readonly lru: Map<string, string>;
    opens: number;
    closes: string[];
    hits: number;
    misses: number;
  };
  const states: MockWorkerState[] = [];
  const factory = () => {
    const worker = new Reader();
    const state: MockWorkerState = { worker, lru: new Map(), opens: 0, closes: [], hits: 0, misses: 0 };
    worker.reply = (request: RepoWriterRequestV1) => {
      const payload = request.payload as RepoReadPayload;
      if (payload.method === "closeReader" && payload.readerId) {
        if (state.lru.delete(payload.readerId)) state.closes.push(payload.config.repoId);
      } else if (payload.method === "close") {
        for (const repoId of state.lru.values()) state.closes.push(repoId);
        state.lru.clear();
      } else if (payload.readerId) {
        if (state.lru.has(payload.readerId)) {
          const repoId = state.lru.get(payload.readerId)!;
          state.lru.delete(payload.readerId);
          state.lru.set(payload.readerId, repoId);
          state.hits += 1;
        } else {
          state.misses += 1;
          while (state.lru.size >= SQLITE_READ_RUNTIME_CACHE_CAPACITY) {
            const oldestKey = state.lru.keys().next().value!;
            state.closes.push(state.lru.get(oldestKey)!);
            state.lru.delete(oldestKey);
          }
          state.lru.set(payload.readerId, payload.config.repoId);
          state.opens += 1;
        }
      }
      queueMicrotask(() =>
        worker.emit("message", { requestId: request.requestId, outcome: "ok", value: payload.config.repoId }),
      );
    };
    states.push(state);
    queueMicrotask(() => worker.ready());
    return worker as unknown as Worker;
  };

  // Create 12 SQLite repos across 4 workers (3 repos/worker < 8 per-worker LRU limit).
  const clients = Array.from({ length: 12 }, (_, index) =>
    openRepoReadClient(
      { repoId: `pool-repo-${index}` as never, rootDir: `/pool/${index}` as never, ownerId: "test" },
      factory,
    ),
  );
  try {
    // Boot all 4 workers concurrently with 4 simultaneous reads.
    await Promise.all(clients.slice(0, 4).map((client) => client.request("read", ["repo.tasks.list", {}])));
    assert.equal(states.length, REPO_READ_WORKERS, "4 concurrent reads boot all 4 reader workers");

    // Interleave 240 sequential reads across all 12 repos; affinity + fewest-warm placement
    // should spread the 12 repos across the 4 workers and keep hit rate >= 95% (<= 1 open per repo).
    const totalReads = 240;
    for (let i = 0; i < totalReads; i++) {
      await clients[i % clients.length]!.request("read", ["repo.tasks.list", {}]);
    }
    const totalOpens = states.reduce((sum, s) => sum + s.opens, 0);
    const totalHits = states.reduce((sum, s) => sum + s.hits, 0);
    const totalMisses = states.reduce((sum, s) => sum + s.misses, 0);
    assert.equal(
      totalOpens,
      12,
      "each of 12 repos must open exactly once across 4 workers (affinity keeps handles warm)",
    );
    assert.ok(
      totalHits / (totalHits + totalMisses) >= 0.95,
      `expected pool-wide warm hit rate >= 95%, got ${totalHits}/${totalHits + totalMisses}`,
    );

    // No-starvation check: hold the warm slot for client[0], issue a read for client[0] ->
    // must immediately run on another idle slot instead of blocking on the busy warm slot!
    const warmState = states.find((s) => [...s.lru.values()].includes("pool-repo-0"))!;
    warmState.worker.hold = true;
    const blocker = clients[0]!.request("read", ["repo.tasks.list", {}]);
    await turn();
    assert.equal(warmState.worker.held.length, 1, "first read routes to warm slot");

    const nonStarved = await clients[0]!.request("read", ["repo.tasks.list", {}]);
    assert.equal(nonStarved, "pool-repo-0", "second concurrent read must run on an idle slot instead of starving");
    warmState.worker.release();
    await blocker;

    // client[0] has now touched 2 different slots; closing client[0] must broadcast closeReader
    // to EVERY slot it touched, draining all handles for pool-repo-0 while leaving other repos warm.
    const slotsWithRepo0Before = states.filter((s) => [...s.lru.values()].includes("pool-repo-0")).length;
    assert.equal(slotsWithRepo0Before, 2, "pool-repo-0 should be cached on 2 slots after concurrent overflow");
    await clients[0]!.close();
    const slotsWithRepo0After = states.filter((s) => [...s.lru.values()].includes("pool-repo-0")).length;
    assert.equal(slotsWithRepo0After, 0, "close() must broadcast closeReader to every touched slot (zero handle leak)");
    const remainingCached = states.reduce((sum, s) => sum + s.lru.size, 0);
    assert.equal(remainingCached, 11, "closing pool-repo-0 must leave all 11 other repos warm");
  } finally {
    states.forEach((s) => s.worker.release());
    await Promise.all(clients.map((client) => client.close()));
    states.forEach((s) => s.worker.emit("exit", 0));
  }
});
