// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, getEventListeners } from "node:events";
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
  type RepoReadPayload,
  type RepoWriterRequestV1,
  serializeWriterError,
} from "../src/daemon-host/repo-writer-protocol.ts";
import { assignmentRationale, INITIAL_SETTINGS_V1, type TaskProjectionReader } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";

{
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
      queueMicrotask(() =>
        this.emit("message", { requestId: request.requestId, outcome: "ok", value: request.payload }),
      );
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
      client = openRepoReadClient(
        { repoId: "readiness" as never, rootDir: "/unused" as never, ownerId: "test" },
        () => {
          const worker = new Reader();
          worker.hold = workers.length > 0;
          workers.push(worker);
          return worker as unknown as Worker;
        },
      ),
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
      await assert.rejects(client.request("already-aborted", [], undefined, controller.signal), {
        code: "read_aborted",
      });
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
      first = openRepoReadClient(
        { repoId: "old-error" as never, rootDir: "/unused" as never, ownerId: "test" },
        factory,
      ),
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
      assert.equal(
        isDeferredDeliveryEnvelope(deferred),
        true,
        "deferred delivery spec must wrap the single-pass result",
      );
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
          queueMicrotask(() =>
            worker.emit("message", { requestId: request.requestId, outcome: "ok", value: undefined }),
          );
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
    const makeSqliteRequest = (
      repoId: string,
      method = "read",
      readerId = `reader-${repoId}`,
    ): RepoWriterRequestV1 => ({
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
      assert.equal(
        slotsWithRepo0After,
        0,
        "close() must broadcast closeReader to every touched slot (zero handle leak)",
      );
      const remainingCached = states.reduce((sum, s) => sum + s.lru.size, 0);
      assert.equal(remainingCached, 11, "closing pool-repo-0 must leave all 11 other repos warm");
    } finally {
      states.forEach((s) => s.worker.release());
      await Promise.all(clients.map((client) => client.close()));
      states.forEach((s) => s.worker.emit("exit", 0));
    }
  });
}

// --- Consolidated from repo-read-reader-recovery.test.ts ---
{
  type LedgerReader = ReturnType<typeof makeTaskEventReader>;
  type ProjectionBehavior =
    | "healthy"
    | "timeout"
    | "exited"
    | "protocol"
    | "closed-message"
    | "born-closed"
    | "close-after"
    | "benign";

  interface ProjectionRecord {
    readonly id: number;
    closeCalls: number;
    closed: boolean;
    sessions: number;
  }

  function poison(code: string): Error {
    return Object.assign(new Error("PostgreSQL task query worker timed out"), { code });
  }

  function projectionOpener(behavior: ProjectionBehavior): {
    readonly open: () => TaskProjectionReader;
    readonly opened: ProjectionRecord[];
  } {
    const opened: ProjectionRecord[] = [];
    const open = (): TaskProjectionReader => {
      const record: ProjectionRecord = {
        id: opened.length + 1,
        closeCalls: 0,
        closed: behavior === "born-closed" && opened.length === 0,
        sessions: 0,
      };
      opened.push(record);
      const queries = {
        readRuntimeSession: (runtimeSessionId: string) => ({ runtimeSessionId, reader: record.id }),
        readDispatchLifecycle: () => ({ reader: record.id, status: "ready" }),
        taskIdForDocumentPath: (logicalPath: string) => `${record.id}:${logicalPath}`,
      };
      return {
        path: `memory:${record.id}`,
        isClosed: () => record.closed,
        close: () => {
          record.closed = true;
          record.closeCalls += 1;
        },
        withSession: (read) => {
          record.sessions += 1;
          if (record.closed) throw new Error("PostgreSQL task query reader is closed");
          if (record.id === 1 && behavior === "timeout") {
            record.closed = true;
            throw poison("pg_query_worker_timeout");
          }
          if (record.id === 1 && behavior === "exited") {
            record.closed = true;
            throw poison("pg_query_worker_exited");
          }
          if (record.id === 1 && behavior === "protocol") {
            record.closed = true;
            throw poison("pg_query_worker_protocol_error");
          }
          if (record.id === 1 && behavior === "closed-message") {
            record.closed = true;
            throw new Error("PostgreSQL task query reader is closed");
          }
          if (record.id === 1 && behavior === "benign" && record.sessions === 1) throw new Error("projection_pending");
          const value = read(queries as never);
          if (record.id === 1 && behavior === "close-after") record.closed = true;
          return value;
        },
      };
    };
    return { open, opened };
  }

  function runtimeFor(behavior: ProjectionBehavior, openLedgerReader?: () => LedgerReader) {
    const projection = projectionOpener(behavior);
    const runtime = makeRepoReadRuntime({
      repoId: "repo" as never,
      rootDir: "/unused" as never,
      openProjectionReader: projection.open,
      ...(openLedgerReader ? { openLedgerReader } : {}),
    });
    return { ...projection, runtime };
  }

  interface LedgerRecord {
    readonly id: number;
    closeCalls: number;
    closed: boolean;
    reads: number;
  }

  function ledgerOpener(behavior: "timeout" | "close-after"): {
    readonly open: () => LedgerReader;
    readonly opened: LedgerRecord[];
  } {
    const opened: LedgerRecord[] = [];
    const open = (): LedgerReader => {
      const record: LedgerRecord = { id: opened.length + 1, closeCalls: 0, closed: false, reads: 0 };
      opened.push(record);
      return {
        isClosed: () => record.closed,
        drain: async () => {
          record.closed = true;
          record.closeCalls += 1;
        },
        readBatch: () => {
          record.reads += 1;
          if (record.id === 1 && behavior === "timeout") {
            record.closed = true;
            throw poison("pg_query_worker_timeout");
          }
          if (record.id === 1 && behavior === "close-after") record.closed = true;
          return { events: [], sourceRevision: record.id, done: true };
        },
      } as unknown as LedgerReader;
    };
    return { open, opened };
  }

  test("a timed-out projection query closes the reader and the next query uses a new one", async () => {
    for (const behavior of ["timeout", "exited", "protocol", "closed-message"] as const) {
      const { runtime, opened } = runtimeFor(behavior);
      try {
        assert.throws(
          () => runtime.taskIdForDocumentPath("docs/a.md"),
          (error: unknown) => {
            assert.equal(error instanceof Error, true);
            return true;
          },
        );
        assert.equal(runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
        assert.equal(opened.length, 2);
        assert.equal(opened[0]!.closeCalls, 1);
        assert.equal(opened[0]!.sessions, 1);
        assert.equal(opened[1]!.sessions, 1);
      } finally {
        await runtime.close();
      }
    }
  });

  test("readSession and readSettlementSession recover through the same reader guard", async () => {
    const { runtime, opened } = runtimeFor("timeout");
    try {
      assert.throws(
        () => runtime.readSession("session-1"),
        (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
      );
      assert.deepEqual(runtime.readSession("session-1"), { runtimeSessionId: "session-1", reader: 2 });
      await runtime.close();
    } finally {
      await runtime.close();
    }

    const settlement = runtimeFor("timeout");
    try {
      assert.throws(
        () => settlement.runtime.readSettlementSession("session-1"),
        (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
      );
      assert.deepEqual(settlement.runtime.readSettlementSession("session-1"), { reader: 2, status: "ready" });
      assert.equal(settlement.opened[0]!.closeCalls, 1);
      assert.equal(opened[0]!.closeCalls, 1);
    } finally {
      await settlement.runtime.close();
    }
  });

  test("a reader that is already closed is replaced before the next session", async () => {
    const born = runtimeFor("born-closed");
    try {
      assert.equal(born.opened.length, 1);
      assert.equal(born.runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
      assert.equal(born.opened[0]!.sessions, 0);
      assert.equal(born.opened[0]!.closeCalls, 1);
      assert.equal(born.opened[1]!.sessions, 1);
    } finally {
      await born.runtime.close();
    }

    const after = runtimeFor("close-after");
    try {
      assert.equal(after.runtime.taskIdForDocumentPath("docs/a.md"), "1:docs/a.md");
      assert.equal(after.runtime.taskIdForDocumentPath("docs/a.md"), "2:docs/a.md");
      assert.equal(after.opened[0]!.closeCalls, 1);
      assert.equal(after.opened.length, 2);
    } finally {
      await after.runtime.close();
    }
  });

  test("an ordinary projection error keeps the same reader", async () => {
    const { runtime, opened } = runtimeFor("benign");
    try {
      assert.throws(() => runtime.taskIdForDocumentPath("docs/a.md"), /projection_pending/);
      assert.equal(runtime.taskIdForDocumentPath("docs/a.md"), "1:docs/a.md");
      assert.equal(opened.length, 1);
      assert.equal(opened[0]!.closeCalls, 0);
      assert.equal(opened[0]!.sessions, 2);
    } finally {
      await runtime.close();
    }
  });

  test("a poisoned ledger reader is drained and the next event page uses a new store", async () => {
    const ledger = ledgerOpener("timeout");
    const { runtime } = runtimeFor("healthy", ledger.open);
    try {
      assert.throws(
        () => runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }),
        (error: unknown) => (error as { code?: string }).code === "pg_query_worker_timeout",
      );
      const page = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
      assert.equal(page.headRevision, 2);
      assert.equal(ledger.opened.length, 2);
      assert.equal(ledger.opened[0]!.closeCalls, 1);
      assert.equal(ledger.opened[0]!.reads, 1);
      assert.equal(ledger.opened[1]!.reads, 1);
    } finally {
      await runtime.close();
    }
  });

  test("a ledger store that closes after a successful read is replaced before the next page", async () => {
    const ledger = ledgerOpener("close-after");
    const { runtime } = runtimeFor("healthy", ledger.open);
    try {
      const first = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
      const second = runtime.read("repo.events.read", { afterRevision: 0, limit: 1 }) as { headRevision: number };
      assert.equal(first.headRevision, 1);
      assert.equal(second.headRevision, 2);
      assert.equal(ledger.opened[0]!.closeCalls, 1);
      assert.equal(ledger.opened.length, 2);
    } finally {
      await runtime.close();
    }
  });

  function readRequest(method: string, args: readonly unknown[] = []): RepoWriterRequestV1 {
    return {
      schema: "harness-repo-writer-request/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      requestId: method,
      method: "read",
      payload: {
        readerId: "reader-recovery",
        config: { repoId: "repo" as never, rootDir: "/unused" as never },
        method,
        args,
      },
      writerEpoch: null,
    };
  }

  test("a poisoned error escaping the worker drops the cached runtime", async () => {
    const closed: number[] = [];
    let builds = 0;
    const createRuntime = () => {
      const id = ++builds;
      return {
        async close() {
          closed.push(id);
        },
        readSession() {
          if (id === 1) throw poison("pg_query_worker_timeout");
          return { reader: id };
        },
      } as unknown as ReturnType<typeof makeRepoReadRuntime>;
    };
    await executeRepoReadRequest(readRequest("close"), createRuntime);
    await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
      code: "pg_query_worker_timeout",
    });
    assert.deepEqual(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
      reader: 2,
    });
    assert.deepEqual(closed, [1]);
    assert.equal(builds, 2);
    await executeRepoReadRequest(readRequest("close"), createRuntime);
    assert.deepEqual(closed, [1, 2]);
  });

  test("the worker keeps its runtime when the read error is not a poisoned reader", async () => {
    const closed: number[] = [];
    let builds = 0;
    const createRuntime = () => {
      const id = ++builds;
      let calls = 0;
      return {
        async close() {
          closed.push(id);
        },
        readSession() {
          calls += 1;
          if (calls === 1) throw new Error("projection_pending");
          return { reader: id, calls };
        },
      } as unknown as ReturnType<typeof makeRepoReadRuntime>;
    };
    await executeRepoReadRequest(readRequest("close"), createRuntime);
    await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
      message: "projection_pending",
    });
    assert.deepEqual(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
      reader: 1,
      calls: 2,
    });
    assert.equal(builds, 1);
    assert.deepEqual(closed, []);
    await executeRepoReadRequest(readRequest("close"), createRuntime);
    assert.deepEqual(closed, [1]);
  });

  test("a closed-reader message escaping the worker drops the cached runtime", async () => {
    let builds = 0;
    const createRuntime = () => {
      const id = ++builds;
      return {
        async close() {
          return undefined;
        },
        readSession() {
          if (id === 1) throw new Error("PostgreSQL task query reader is closed");
          return id;
        },
      } as unknown as ReturnType<typeof makeRepoReadRuntime>;
    };
    await executeRepoReadRequest(readRequest("close"), createRuntime);
    await assert.rejects(executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), {
      message: "PostgreSQL task query reader is closed",
    });
    assert.equal(await executeRepoReadRequest(readRequest("readSession", ["session-1"]), createRuntime), 2);
    assert.equal(builds, 2);
    await executeRepoReadRequest(readRequest("close"), createRuntime);
  });
}

// --- Consolidated from repo-read-runtime-auto-poll-cache.test.ts ---
{
  function binding(personId: string, nodeId: string): RepoCellBinding {
    return {
      actor: { principal: { personId }, executor: null },
      source: { kind: "node", nodeId },
      sourceNodeId: nodeId,
    } as RepoCellBinding;
  }

  function assignedEdge(taskId: string, revision: number) {
    return {
      relationId: `rel_${taskId}_${revision}`,
      sourceRef: `task/${taskId}`,
      targetRef: "node/node-a",
      relationType: "assigned-to" as const,
      direction: "directed" as const,
      strength: "strong" as const,
      origin: "declared" as const,
      state: "active" as const,
      targetObservedVersion: null,
      currentTargetVersion: null,
      freshness: "current" as const,
      rationale: assignmentRationale("2027-01-01T00:00:00.000Z"),
      ownerRef: `task/${taskId}`,
      sourcePath: `tasks/${taskId}/INDEX.md`,
      recordIndex: 0,
      workspaceRevision: revision,
    };
  }

  test("readNodeAutoClaimAssignments caches by sourceRevision + binding/scope, reuses bounded immutable witness actors, and clears on recycle/close", async () => {
    let status: "ready" | "loading" = "ready";
    let sourceRevision = 10;
    let watermark = 10;
    let relationQueries = 0;
    const witnessCalls: number[] = [];
    let edges = [assignedEdge("task_1", 4), assignedEdge("task_2", 7), assignedEdge("task_3", 9)];
    let poisonNext = false;

    const openProjectionReader = (): TaskProjectionReader => {
      const projection = {
        readCut: () => ({ status, sourceRevision, watermark }),
        getEntity: () => ({ value: INITIAL_SETTINGS_V1 }),
        readDispatchLifecycle: () => ({ status: "ready", rows: [], nextCursor: null }),
        readRelationQuery: () => {
          relationQueries += 1;
          return {
            status,
            sourceRevision,
            watermark,
            rows: edges,
            page: { limit: 500, cursor: null, nextCursor: null },
          };
        },
        readEventWitness: (rev: number) => {
          witnessCalls.push(rev);
          return { actor: { principal: { personId: `person_${rev}` }, executor: null } };
        },
      };
      return {
        path: "memory:assignments",
        withSession: <A>(read: (queries: never) => A) => {
          if (poisonNext) {
            poisonNext = false;
            throw Object.assign(new Error("PostgreSQL task query worker timed out"), {
              code: "pg_query_worker_timeout",
            });
          }
          return read(projection as never);
        },
        close: () => undefined,
      };
    };

    const bindingA = binding("person_alice", "node-a");
    const bindingB = binding("person_bob", "node-b");
    const runtime = makeRepoReadRuntime({
      repoId: "repo-cache" as never,
      rootDir: process.cwd() as never,
      mode: "local",
      now: () => "2026-12-15T00:00:00.000Z",
      storage: { backend: "sqlite", scope: { tenantId: "t1", projectId: "p1", policyEpoch: 1, readers: ["r1"] } },
      openProjectionReader,
    });

    try {
      // 1. Cold read populates assignments + witness caches.
      const first = runtime.readNodeAutoClaimAssignments(bindingA);
      assert.equal(first.length, 3);
      assert.deepEqual(
        first.map((row) => row.assignedByPersonId),
        ["person_4", "person_7", "person_9"],
      );
      assert.equal(relationQueries, 1);
      assert.deepEqual(witnessCalls, [4, 7, 9]);

      // 2. Repeated poll at same sourceRevision + binding is a hit for both the graph and witnesses.
      const second = runtime.readNodeAutoClaimAssignments(bindingA);
      assert.deepEqual(second, first);
      assert.equal(relationQueries, 1);
      assert.deepEqual(witnessCalls, [4, 7, 9]);

      // 3. Distinct binding at same sourceRevision isolates assignments cache, while reusing immutable witness actors.
      const otherBinding = runtime.readNodeAutoClaimAssignments(bindingB);
      assert.equal(otherBinding.length, 3);
      assert.equal(relationQueries, 2);
      assert.deepEqual(witnessCalls, [4, 7, 9]);

      // 4. Advancing sourceRevision invalidates assignments cache, but previously seen edge revisions incur 0 readEventWitness queries.
      sourceRevision = 11;
      watermark = 11;
      edges = [...edges, assignedEdge("task_4", 11)];
      const advanced = runtime.readNodeAutoClaimAssignments(bindingA);
      assert.equal(advanced.length, 4);
      assert.equal(advanced[3]!.assignedByPersonId, "person_11");
      assert.equal(relationQueries, 3);
      assert.deepEqual(witnessCalls, [4, 7, 9, 11]);

      // 5. Non-ready cut bypasses both caches completely.
      status = "loading";
      const loadingRead = runtime.readNodeAutoClaimAssignments(bindingA);
      assert.equal(loadingRead.length, 4);
      assert.equal(relationQueries, 4);
      assert.deepEqual(witnessCalls, [4, 7, 9, 11, 4, 7, 9, 11]);

      // 6. Reader recycle clears caches so next ready read re-queries both relationGraph and witnesses.
      status = "ready";
      poisonNext = true;
      assert.throws(() => runtime.readNodeAutoClaimAssignments(bindingA), { code: "pg_query_worker_timeout" });
      witnessCalls.length = 0;
      const afterRecycle = runtime.readNodeAutoClaimAssignments(bindingA);
      assert.equal(afterRecycle.length, 4);
      assert.equal(relationQueries, 5);
      assert.deepEqual(witnessCalls, [4, 7, 9, 11]);

      // 7. Witness cache is bounded to 512 entries: inserting 520 fresh revisions evicts the oldest revision.
      witnessCalls.length = 0;
      sourceRevision = 1000;
      watermark = 1000;
      edges = Array.from({ length: 520 }, (_, i) => assignedEdge(`task_cap_${i + 100}`, i + 100));
      runtime.readNodeAutoClaimAssignments(bindingA);
      assert.equal(witnessCalls.length, 520);
      // Advance revision and query rev 100 (evicted) + rev 619 (retained): only rev 100 should re-query readEventWitness.
      witnessCalls.length = 0;
      sourceRevision = 1001;
      watermark = 1001;
      edges = [assignedEdge("task_cap_100", 100), assignedEdge("task_cap_619", 619)];
      runtime.readNodeAutoClaimAssignments(bindingA);
      assert.deepEqual(witnessCalls, [100]);
    } finally {
      await runtime.close();
    }
  });

  test("readNodeAutoClaimTaskBasis caches by sourceRevision + nodeId + candidateTaskIds and bypasses on deviceSpendLimit, non-ready cut, or lease expiry", async () => {
    let status: "ready" | "loading" = "ready";
    let sourceRevision = 20;
    let watermark = 20;
    let currentNow = "2026-12-13T00:00:00.000Z";
    let listCalls = 0;
    const slotExpiry = "2026-12-13T00:06:00.000Z";

    const projection = {
      readCut: () => ({ status, sourceRevision, watermark }),
      list: (query: { readonly taskIds?: readonly string[]; readonly leaseOnly?: boolean }) => {
        listCalls += 1;
        if (query.leaseOnly) {
          const rows =
            currentNow < slotExpiry
              ? [
                  {
                    taskId: "other",
                    snapshot: {
                      lease: { phase: "held", expiresAt: slotExpiry, source: { kind: "node", nodeId: "node-a" } },
                    },
                  },
                ]
              : [];
          return { status, sourceRevision, watermark, rows, warnings: [], page: { nextCursor: null } };
        }
        return {
          status,
          sourceRevision,
          watermark,
          warnings: [],
          rows: (query.taskIds ?? []).map((taskId) => ({
            taskId,
            snapshot: {
              task: { taskId, status: "active", iteration: 0 },
              executions: [],
              lease:
                taskId === "task_expiring"
                  ? { phase: "held", expiresAt: "2026-12-13T00:05:00.000Z", source: { kind: "node", nodeId: "node-a" } }
                  : null,
            },
          })),
        };
      },
      readRuntimeDispatchPage: () => ({ rows: [], done: true, nextCursor: null }),
      readRuntimeSessionEventsByType: () => [],
    };

    const reader: TaskProjectionReader = {
      path: "memory:basis",
      withSession: <A>(read: (queries: never) => A) => read(projection as never),
      close: () => undefined,
    };

    const runtime = makeRepoReadRuntime({
      repoId: "repo-basis" as never,
      rootDir: process.cwd() as never,
      mode: "local",
      now: () => currentNow,
      openProjectionReader: () => reader,
    });

    try {
      // 1. Cold read calls projection.list twice (candidate point-set + leaseOnly).
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
      assert.equal(listCalls, 2);

      // 2. Identical query at same sourceRevision is a cache hit (0 projection.list calls).
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
      assert.equal(listCalls, 2);

      // 3. Different nodeId misses cache.
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-b", candidateTaskIds: ["task_1"] });
      assert.equal(listCalls, 4);

      // 4. Different candidateTaskIds misses cache.
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_2"] });
      assert.equal(listCalls, 6);

      // 5. Advancing sourceRevision invalidates cache.
      sourceRevision = 21;
      watermark = 21;
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
      assert.equal(listCalls, 8);

      // 6. Active deviceSpendLimit ALWAYS bypasses cache even at identical sourceRevision.
      runtime.readNodeAutoClaimTaskBasis({
        repoId: "repo-basis",
        nodeId: "node-a",
        candidateTaskIds: ["task_1"],
        deviceSpendLimit: { maxTokens: null, maxCostUsd: 25 },
      });
      assert.equal(listCalls, 10);
      runtime.readNodeAutoClaimTaskBasis({
        repoId: "repo-basis",
        nodeId: "node-a",
        candidateTaskIds: ["task_1"],
        deviceSpendLimit: { maxTokens: null, maxCostUsd: 25 },
      });
      assert.equal(listCalls, 12);

      // 7. Non-ready cut bypasses cache.
      status = "loading";
      runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
      assert.equal(listCalls, 13);
      status = "ready";

      // 8. Candidate lease expiry invalidates cached basis once now reaches expiresAt.
      runtime.readNodeAutoClaimTaskBasis({
        repoId: "repo-basis",
        nodeId: "node-a",
        candidateTaskIds: ["task_expiring"],
      });
      assert.equal(listCalls, 15);
      currentNow = "2026-12-13T00:04:59.000Z";
      runtime.readNodeAutoClaimTaskBasis({
        repoId: "repo-basis",
        nodeId: "node-a",
        candidateTaskIds: ["task_expiring"],
      });
      assert.equal(listCalls, 15);
      currentNow = "2026-12-13T00:05:00.000Z";
      runtime.readNodeAutoClaimTaskBasis({
        repoId: "repo-basis",
        nodeId: "node-a",
        candidateTaskIds: ["task_expiring"],
      });
      assert.equal(listCalls, 17);
      const readSlots = () =>
        runtime.readNodeAutoClaimTaskBasis({
          repoId: "repo-basis",
          nodeId: "node-a",
          candidateTaskIds: ["task_other"],
        }).heldTaskIds;
      assert.deepEqual(readSlots(), ["other"]);
      currentNow = "2026-12-13T00:05:59.999Z";
      assert.deepEqual(readSlots(), ["other"]);
      assert.equal(listCalls, 19);
      currentNow = slotExpiry;
      assert.deepEqual(readSlots(), []);
      assert.equal(listCalls, 21);
    } finally {
      await runtime.close();
    }
  });

  test("dispatch workers report only complete cuts and the earliest deadline including suppressed rows", async () => {
    const start = Date.parse("2026-12-13T00:00:00Z");
    let now = start;
    let listCalls = 0;
    let watermark = 30;
    let pending = false;
    let mixed = false;
    const projection = {
      readCut: () => assert.fail("list already carries the projection cut"),
      getEntity: () => ({
        value: {
          ...INITIAL_SETTINGS_V1,
          review: { ...INITIAL_SETTINGS_V1.review, circuitBreakerMaxReturns: 1, circuitBreakerWindowMinutes: 1 },
        },
      }),
      list: ({ status }: { status: string }) => {
        listCalls++;
        const snapshot = {
          task: null,
          lease: { expiresAt: new Date(start + 21_000).toISOString() },
          executions: [],
          reviews: [{ verdict: "changes_requested", reviewedAt: new Date(start - 48_000).toISOString() }],
        };
        return {
          status: pending && status === "active" ? "loading" : "ready",
          sourceRevision: mixed && status === "active" ? 31 : 30,
          watermark: mixed && status === "active" ? 31 : watermark,
          rows: status === "in_review" ? [{ taskId: "task_review", snapshot }] : [],
          page: { nextCursor: null },
        };
      },
    };
    const runtime = makeRepoReadRuntime({
      repoId: "repo-dispatch",
      rootDir: process.cwd(),
      mode: "local",
      now: () => new Date(now).toISOString(),
      openProjectionReader: () => ({
        path: "memory:dispatch",
        withSession: <A>(read: (queries: never) => A) => read(projection as never),
        close: () => undefined,
      }),
    });
    try {
      const read = () => runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" });
      assert.deepEqual(read(), { candidates: [], revision: 30, expiresAtMs: start + 12_001 });
      now += 12_000;
      assert.equal(read().expiresAtMs, start + 12_001, "review stays in the inclusive breaker window");
      now++;
      assert.equal(read().expiresAtMs, start + 21_000, "the lease is the next deadline");
      assert.equal(listCalls, 6, "no second cache in a private reader");
      pending = true;
      assert.equal(read().revision, null);
      assert.equal(runtime.readNodeAutoDispatchCandidates({ kind: "center-review-fallback" }).revision, 30);
      pending = false;
      mixed = true;
      assert.equal(read().revision, null);
      mixed = false;
      watermark--;
      assert.equal(read().revision, null);
    } finally {
      await runtime.close();
    }
  });

  test("an empty assignment poll preserves occupied slots and hydrates only active task IDs", async () => {
    const calls: string[][] = [];
    const projection = {
      readCut: () => ({ status: "ready", sourceRevision: 7, watermark: 7 }),
      getEntity: () => ({ value: INITIAL_SETTINGS_V1 }),
      readRelationQuery: () => ({ status: "ready", sourceRevision: 7, watermark: 7, rows: [] }),
      readDispatchLifecycle: () => ({
        status: "ready",
        nextCursor: null,
        rows: ["own", "own", "foreign", "released"].map((taskId) => ({
          attempt: { task: { taskId } },
          policy: { capacity: taskId === "released" ? "released" : "held" },
        })),
      }),
      list: ({ taskIds }: { taskIds: string[] }) => {
        calls.push(taskIds);
        return {
          status: "ready",
          rows: taskIds.map((taskId) => ({
            taskId,
            snapshot: {
              lease: {
                phase: "held",
                expiresAt: "2026-12-13T00:05:00Z",
                source: { kind: "node", nodeId: taskId === "own" ? "a" : "b" },
              },
            },
          })),
        };
      },
    };
    const runtime = makeRepoReadRuntime({
      repoId: "repo-active",
      rootDir: process.cwd(),
      mode: "local",
      openProjectionReader: () => ({
        path: "memory:active",
        withSession: <A>(read: (queries: never) => A) => read(projection as never),
        close: () => undefined,
      }),
    });
    try {
      const assignments = structuredClone(runtime.readNodeAutoClaimAssignments(binding("person", "a")));
      assert.equal(assignments.length, 0);
      assert.equal(assignments.poll?.revision, 7);
      assert.equal(assignments.poll?.leaseExpiresAtMs, Date.parse("2026-12-13T00:05:00Z"));
      assert.deepEqual(assignments.poll?.settings, INITIAL_SETTINGS_V1);
      assert.deepEqual(
        assignments.poll?.heldAttempts.map((row) => row.attempt.task.taskId),
        ["own", "own"],
      );
      assert.deepEqual(calls, [["own", "foreign", "released"]]);
    } finally {
      await runtime.close();
    }
  });
}
