// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { createCloudQueryHost } from "../src/fleet-sync/cloud-query-host.ts";
import { createCloudQueryWorkerPool } from "../src/fleet-sync/cloud-query-worker-pool.ts";
import { createCloudQueryWorkerHandler, type CloudQueryWorkerRequest } from "../src/fleet-sync/cloud-query-worker.ts";
import type { PgTaskQueryReader } from "../../storage/src/pg/pg-task-query-reader.ts";

test("twenty concurrent aborts do not respawn the occupied cloud worker", async () => {
  let starts = 0,
    terminations = 0;
  const worker = new EventEmitter();
  const sent = Promise.withResolvers<Extract<CloudQueryWorkerRequest, { op: "query" }>>();
  Object.assign(worker, {
    ref() {},
    unref() {},
    postMessage(request: CloudQueryWorkerRequest) {
      if (request.op === "close") worker.emit("exit", 0);
      else sent.resolve(request);
    },
    async terminate() {
      terminations++;
      worker.emit("exit", 0);
      return 0;
    },
  });
  const pool = createCloudQueryWorkerPool({
    maxWorkers: 1,
    maxReadersPerWorker: 2,
    idleTimeoutMs: 60_000,
    makeFault: (_status, code) => new Error(code),
    createWorker: () => {
      starts++;
      return worker as unknown as Worker;
    },
  });
  try {
    const dispatch = {
      routeName: "task-list",
      repoId: "repo",
      scope: { tenantId: "tenant", projectId: "project", policyEpoch: 0 },
      connectionString: "postgres://fixture",
      search: "",
      personId: "owner",
      statelessRoot: "/unused",
      timeoutMs: 500,
    };
    const controllers = Array.from({ length: 20 }, () => new AbortController());
    const pending = controllers.map((controller, index) =>
      pool.query({ ...dispatch, repoId: `repo-${index % 10}` }, controller.signal),
    );
    const request = await sent.promise;
    controllers.forEach((controller) => controller.abort());
    assert.equal(Atomics.load(request.cancelled, 0), 1);
    assert.equal(starts, 1);
    assert.equal(terminations, 0);
    worker.emit("message", { id: request.id, ok: true, value: null });
    const results = await Promise.allSettled(pending);
    assert.ok(
      results.every(
        (result) =>
          result.status === "rejected" && result.reason instanceof Error && result.reason.name === "AbortError",
      ),
    );
  } finally {
    await pool.close();
  }
  assert.equal(starts, 1);
  assert.equal(terminations, 0);
});

test("task claimable fails closed when task-start authority is absent", async () => {
  const host = createCloudQueryHost({
    pool: {} as never,
    authorizer: {
      authorizeRepositoryRead: async () => ({ outcome: "allowed", personId: "person_owner" }),
    },
    repositories: new Map([["repo", { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 }]]),
    maxInFlight: 2,
  });
  try {
    const response = await host(
      new Request("http://cloud.local/v1/repositories/repo/task-claimable", {
        headers: { authorization: "Bearer token" },
      }),
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "claim_authorization_unavailable" } });
  } finally {
    await host.close();
  }
});

test(
  "syncRoutes and readerRoutes do not block the main event loop and honor timeout/abort",
  { timeout: 20_000 },
  async () => {
    const sockets = new Set<net.Socket>();
    let accepted = 0;
    let resolveFirstConnection!: () => void;
    const firstConnection = new Promise<void>((resolve) => {
      resolveFirstConnection = resolve;
    });
    const server = net.createServer((socket) => {
      accepted++;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      resolveFirstConnection();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const connectionString = `postgres://user:pass@127.0.0.1:${address.port}/cloud`;

    const repositories = new Map([["repo", { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 }]]);
    const authorizer = {
      authorizeRepositoryRead: async () => ({ outcome: "allowed" as const, personId: "person_owner" }),
    };

    const host = createCloudQueryHost({
      pool: { options: { connectionString } } as never,
      authorizer,
      repositories,
      maxInFlight: 4,
      timeoutMs: 15_000,
    });
    const shortTimeoutHost = createCloudQueryHost({
      pool: { options: { connectionString } } as never,
      authorizer,
      repositories,
      maxInFlight: 4,
      timeoutMs: 250,
    });

    try {
      // 1. Slow task-list (syncRoute) blocked on a stalled PG TCP socket must not freeze main-thread
      //    TCP accept, timers, concurrent requests, or AbortController cancellation.
      const controller = new AbortController();
      let taskListSettled = false;
      const slowTaskList = host(
        new Request("http://cloud.local/v1/repositories/repo/task-list", {
          headers: { authorization: "Bearer token" },
          signal: controller.signal,
        }),
      ).then((res) => {
        taskListSettled = true;
        return res;
      });

      await firstConnection;
      assert.ok(accepted >= 1, "main-thread TCP server must accept worker connection while query is in flight");

      let timerFiredWhileInFlight = false;
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          timerFiredWhileInFlight = !taskListSettled;
          resolve();
        }, 15),
      );
      assert.equal(timerFiredWhileInFlight, true, "main-thread setTimeout must fire while syncRoute is blocked");

      const concurrent = await host(
        new Request("http://cloud.local/v1/repositories/repo/task-claimable", {
          headers: { authorization: "Bearer token" },
        }),
      );
      assert.equal(concurrent.status, 503);
      assert.equal(taskListSettled, false, "concurrent request must finish while slow task-list is still blocked");

      controller.abort();
      const cancelled = await slowTaskList;
      assert.equal(cancelled.status, 499);
      assert.deepEqual(await cancelled.json(), { error: { code: "request_cancelled" } });

      // 2. AbortSignal.timeout(timeoutMs) on doc-list (readerRoute) must fire promptly and return 504.
      let docListSettled = false;
      const slowDocList = shortTimeoutHost(
        new Request("http://cloud.local/v1/repositories/repo/doc-list", {
          headers: { authorization: "Bearer token" },
        }),
      ).then((res) => {
        docListSettled = true;
        return res;
      });
      let docTimerFired = false;
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          docTimerFired = !docListSettled;
          resolve();
        }, 15),
      );
      assert.equal(docTimerFired, true, "main-thread setTimeout must fire while readerRoute is in flight");
      const timedOut = await slowDocList;
      assert.equal(timedOut.status, 504);
      assert.deepEqual(await timedOut.json(), { error: { code: "query_timeout" } });
    } finally {
      await host.close();
      await shortTimeoutHost.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test("cloud query host evicts poisoned/closed readers, enforces LRU maxReaders, and closes cleanly", async () => {
  interface FakeReaderRecord {
    readonly repoId: string;
    closed: boolean;
    closeCalls: number;
    readonly reader: PgTaskQueryReader;
  }
  const opened: FakeReaderRecord[] = [];
  let failFirstRepoA = true;

  const makeFakeReader = (repoId: string): FakeReaderRecord => {
    const record: FakeReaderRecord = {
      repoId,
      closed: false,
      closeCalls: 0,
      reader: null as unknown as PgTaskQueryReader,
    };
    const queries = {
      readTaskIndex: () => {
        if (repoId === "repo-a" && failFirstRepoA) {
          failFirstRepoA = false;
          record.closed = true;
          throw Object.assign(new Error("PostgreSQL task query worker timed out"), {
            code: "pg_query_worker_timeout",
          });
        }
        return { status: "ready" as const, rows: [], warnings: [], watermark: 1, sourceRevision: 1 };
      },
      readTaskChildCounts: () => ({}),
      getEntity: () => null,
    };
    const reader = {
      path: `memory:${repoId}`,
      isClosed: () => record.closed,
      close: () => {
        record.closed = true;
        record.closeCalls++;
      },
      withSession: <A>(read: (q: never) => A): A => {
        if (record.closed) throw new Error("PostgreSQL task query reader is closed");
        return read(queries as never);
      },
    } as unknown as PgTaskQueryReader;
    (record as { reader: PgTaskQueryReader }).reader = reader;
    opened.push(record);
    return record;
  };

  const scope = { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 };
  const host = createCloudQueryHost({
    pool: {} as never,
    authorizer: {
      authorizeRepositoryRead: async () => ({ outcome: "allowed", personId: "person_owner" }),
    },
    repositories: new Map([
      ["repo-a", scope],
      ["repo-b", scope],
      ["repo-c", scope],
    ]),
    openQueryReader: ({ repoId }) => makeFakeReader(repoId).reader,
    maxInFlight: 4,
    maxReaders: 2,
  });

  const getList = (repoId: string) =>
    host(
      new Request(`http://cloud.local/v1/repositories/${repoId}/task-list`, {
        headers: { authorization: "Bearer token" },
      }),
    );

  // 1. First request poisons reader #1 via timeout -> must be evicted automatically.
  const firstRes = await getList("repo-a");
  assert.equal(firstRes.status, 504);
  assert.deepEqual(await firstRes.json(), { error: { code: "query_timeout" } });
  assert.equal(opened.length, 1);

  // 2. Second request for repo-a must open a fresh reader #2 and succeed with 200.
  const secondRes = await getList("repo-a");
  assert.equal(secondRes.status, 200);
  assert.equal(opened.length, 2);

  // 3. Externally marking reader #2 closed must trigger eviction before reuse -> reader #3 opens.
  opened[1]!.closed = true;
  const thirdRes = await getList("repo-a");
  assert.equal(thirdRes.status, 200);
  assert.equal(opened.length, 3);
  const repoAReader = opened[2]!;

  // 4. LRU cap (maxReaders: 2): open repo-b, touch repo-a (refresh LRU), then open repo-c -> evicts repo-b.
  assert.equal((await getList("repo-b")).status, 200);
  const repoBReader = opened[3]!;
  assert.equal((await getList("repo-a")).status, 200);
  assert.equal(opened.length, 4, "repo-a should hit LRU cache without reopening");
  assert.equal((await getList("repo-c")).status, 200);
  const repoCReader = opened[4]!;
  assert.equal(repoBReader.closeCalls, 1, "LRU eviction must close repo-b reader");
  assert.equal(repoAReader.closeCalls, 0, "recently used repo-a reader must stay warm");

  // 5. host.close() closes all remaining cached readers and rejects subsequent requests with 503.
  await host.close();
  assert.equal(repoAReader.closeCalls, 1);
  assert.equal(repoCReader.closeCalls, 1);

  const afterClose = await getList("repo-a");
  assert.equal(afterClose.status, 503);
  assert.deepEqual(await afterClose.json(), { error: { code: "query_store_unavailable" } });
});

test("real cloud-query-worker cooperative abort rolls back the read session and retains the warm reader", () => {
  const sessionEvents: string[] = [];
  let openedReaders = 0;
  let closedReaders = 0;
  const cancelled = new Int32Array(new SharedArrayBuffer(4));

  const handler = createCloudQueryWorkerHandler({
    maxReaders: 4,
    createReader: () => {
      openedReaders++;
      let closed = false;
      const queries = {
        readTaskIndex: () => {
          sessionEvents.push("readTaskIndex");
          // Simulate host setting the cooperative abort flag mid-session before the next query call.
          Atomics.store(cancelled, 0, 1);
          return {
            status: "ready" as const,
            rows: [
              {
                taskId: "task-1",
                parentTaskId: null,
                title: "t",
                status: "todo",
                owner: null,
                priority: "p2",
                taskClass: "task",
                labels: [],
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
              },
            ],
            warnings: [],
            watermark: 1,
            sourceRevision: 1,
          };
        },
        readTaskChildCounts: () => {
          sessionEvents.push("readTaskChildCounts");
          return {};
        },
        getEntity: () => {
          sessionEvents.push("getEntity");
          return null;
        },
      };
      return {
        path: "memory:coop-abort",
        isClosed: () => closed,
        close: () => {
          closed = true;
          closedReaders++;
        },
        withSession: <A>(read: (q: never) => A): A => {
          sessionEvents.push("BEGIN");
          try {
            const value = read(queries as never);
            sessionEvents.push("COMMIT");
            return value;
          } catch (error) {
            sessionEvents.push("ROLLBACK");
            throw error;
          }
        },
      } as unknown as PgTaskQueryReader;
    },
  });

  try {
    const baseRequest = {
      op: "query" as const,
      routeName: "task-list",
      repoId: "repo-coop",
      scope: { tenantId: "tenant", projectId: "project", policyEpoch: 0 },
      connectionString: "postgres://fixture",
      search: "",
      personId: "owner",
      statelessRoot: "/unused",
      timeoutMs: 500,
    };

    const aborted = handler.handleRequest({ ...baseRequest, id: 1, cancelled });
    assert.equal(aborted.ok, false);
    if (!aborted.ok) {
      assert.equal(
        aborted.error.code,
        "57014",
        "cooperative cancellation must surface PostgreSQL query_canceled 57014",
      );
    }
    assert.deepEqual(
      sessionEvents,
      ["BEGIN", "getEntity", "readTaskIndex", "ROLLBACK"],
      "cooperative cancellation must abort before subsequent session queries and ROLLBACK the transaction",
    );
    assert.equal(openedReaders, 1);
    assert.equal(closedReaders, 0, "cooperative cancellation must keep the healthy reader warm");

    // Subsequent uncancelled request reuses the exact same warm reader without respawning.
    const freshCancelled = new Int32Array(new SharedArrayBuffer(4));
    const resumed = handler.handleRequest({ ...baseRequest, id: 2, cancelled: freshCancelled });
    assert.equal(resumed.ok, true);
    assert.equal(openedReaders, 1, "warm reader must be reused after cooperative abort rollback");
  } finally {
    handler.closeAllReaders();
  }
  assert.equal(closedReaders, 1);
});

test("ranged doc-show uses omitDocumentBody and bounded content-range/content-size without loading full body", () => {
  const observedSessionOptions: Array<{ omitDocumentBody?: boolean } | undefined> = [];
  const fullBody = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  const blobSha = createHash("sha256").update(fullBody).digest("hex");
  const rangeCalls: Array<{ sha256: string; offset: number; maxBytes: number }> = [];
  let sizeCalls = 0;

  const handler = createCloudQueryWorkerHandler({
    maxReaders: 2,
    createReader: () => {
      let closed = false;
      const queries = {
        readCut: () => ({ watermark: 5, sourceRevision: 5 }),
        readDocument: (_logicalPath: string) => ({
          status: "ready" as const,
          watermark: 5,
          sourceRevision: 5,
          document: {
            path: "docs/large.md",
            body: "",
            blobSha256: blobSha,
            size: fullBody.byteLength,
            mediaType: "text/markdown",
            policyId: "document/v1",
            workspaceRevision: 5,
            sourceRevision: 5,
          },
        }),
        readDocumentHistory: () => ({ watermark: 5, sourceRevision: 5, document: null }),
      };
      return {
        path: "memory:ranged-doc",
        isClosed: () => closed,
        close: () => {
          closed = true;
        },
        executeCanonical: (op: { operation: string }) => {
          if (op.operation === "head") return { revision: 5, opId: "op_5", eventDigest: `sha256:${"f".repeat(64)}` };
          return null;
        },
        readContentBlobRange: (sha256: string, offset: number, maxBytes: number) => {
          rangeCalls.push({ sha256, offset, maxBytes });
          return fullBody.subarray(offset, offset + maxBytes);
        },
        readContentBlobSize: (sha256: string) => {
          sizeCalls++;
          return sha256 === blobSha ? fullBody.byteLength : null;
        },
        withSession: <A>(read: (q: never) => A, options?: { omitDocumentBody?: boolean }): A => {
          observedSessionOptions.push(options);
          return read(queries as never);
        },
      } as unknown as PgTaskQueryReader;
    },
  });

  try {
    const response = handler.handleRequest({
      id: 1,
      op: "query",
      routeName: "doc-show",
      repoId: "repo-doc",
      scope: { tenantId: "tenant", projectId: "project", policyEpoch: 0 },
      connectionString: "postgres://fixture",
      search: "path=docs/large.md&offset=10&length=6",
      personId: "owner",
      statelessRoot: "/unused",
      timeoutMs: 500,
      cancelled: new Int32Array(new SharedArrayBuffer(4)),
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.deepEqual(observedSessionOptions, [{ omitDocumentBody: true }]);
    assert.ok(
      rangeCalls.some((call) => call.sha256 === blobSha && call.offset === 10 && call.maxBytes === 6),
      `expected bounded range call (offset=10, maxBytes=6), got ${JSON.stringify(rangeCalls)}`,
    );
    if (response.ok) {
      const value = response.value as {
        outcome?: string;
        evidence?: string;
        evidenceEncoding?: string;
        evidenceOffset?: number;
        evidenceSize?: number;
        evidenceDone?: boolean;
      };
      assert.equal(value.outcome, "applied");
      assert.equal(value.evidenceEncoding, "base64");
      assert.equal(Buffer.from(value.evidence ?? "", "base64").toString("utf8"), "ABCDEF");
      assert.equal(value.evidenceOffset, 10);
      assert.equal(value.evidenceSize, fullBody.byteLength);
      assert.equal(value.evidenceDone, false);
    }
  } finally {
    handler.closeAllReaders();
  }
});
