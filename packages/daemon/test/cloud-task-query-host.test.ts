// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import test from "node:test";
import type { Pool } from "pg";
import {
  createPostgresPool,
  withPgProjectionReadSession,
  type PgProjectionReadSession,
} from "@harness-anything/storage/pg/read-only";
import { createCloudQueryHost } from "../src/fleet-sync/cloud-query-host.ts";

test("twenty concurrent aborts settle promptly and release all in-flight admission slots", async () => {
  let started = 0;
  let abortedObserved = 0;
  const host = createCloudQueryHost({
    pool: {} as never,
    authorizer: {
      authorizeRepositoryRead: async () => ({ outcome: "allowed", personId: "person_owner" }),
    },
    repositories: new Map(
      Array.from({ length: 10 }, (_, index) => [
        `repo-${index}`,
        { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 },
      ]),
    ),
    runReadSession: ({ signal }) => {
      started++;
      return new Promise((_resolve, reject) => {
        if (signal.aborted) {
          abortedObserved++;
          reject(signal.reason);
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            abortedObserved++;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
    maxInFlight: 20,
    timeoutMs: 15_000,
  });
  try {
    const controllers = Array.from({ length: 20 }, () => new AbortController());
    const pending = controllers.map((controller, index) =>
      host(
        new Request(`http://cloud.local/v1/repositories/repo-${index % 10}/task-list`, {
          headers: { authorization: "Bearer token" },
          signal: controller.signal,
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(started, 20);
    controllers.forEach((controller) => controller.abort());
    const responses = await Promise.all(pending);
    assert.ok(responses.every((res) => res.status === 499));
    assert.equal(abortedObserved, 20);
  } finally {
    await host.close();
  }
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
  "native async cloud routes do not block the main event loop and honor timeout/abort",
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

    const pool = createPostgresPool(connectionString, { max: 4, connectionTimeoutMillis: 15_000 });
    const shortPool = createPostgresPool(connectionString, { max: 4, connectionTimeoutMillis: 250 });
    const repositories = new Map([["repo", { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 }]]);
    const authorizer = {
      authorizeRepositoryRead: async () => ({ outcome: "allowed" as const, personId: "person_owner" }),
    };

    const host = createCloudQueryHost({
      pool,
      authorizer,
      repositories,
      maxInFlight: 4,
      timeoutMs: 15_000,
    });
    const shortTimeoutHost = createCloudQueryHost({
      pool: shortPool,
      authorizer,
      repositories,
      maxInFlight: 4,
      timeoutMs: 250,
    });

    try {
      // 1. Slow task-list blocked on a stalled PG TCP socket must not freeze main-thread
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
      assert.ok(accepted >= 1, "main-thread TCP server must accept native pg.Pool connection while query is in flight");

      let timerFiredWhileInFlight = false;
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          timerFiredWhileInFlight = !taskListSettled;
          resolve();
        }, 15),
      );
      assert.equal(timerFiredWhileInFlight, true, "main-thread setTimeout must fire while task-list is blocked");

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

      // 2. AbortSignal.timeout(timeoutMs) on doc-list must fire promptly and return 504.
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
      assert.equal(docTimerFired, true, "main-thread setTimeout must fire while doc-list is in flight");
      const timedOut = await slowDocList;
      assert.equal(timedOut.status, 504);
      assert.deepEqual(await timedOut.json(), { error: { code: "query_timeout" } });
    } finally {
      await host.close();
      await shortTimeoutHost.close();
      for (const socket of sockets) socket.destroy();
      await pool.end().catch(() => undefined);
      await shortPool.end().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test("cloud query host sheds overload at maxInFlight and rejects requests after close()", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const scope = { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 };

  const host = createCloudQueryHost({
    pool: {} as never,
    authorizer: {
      authorizeRepositoryRead: async () => ({ outcome: "allowed", personId: "person_owner" }),
    },
    repositories: new Map([["repo-a", scope]]),
    runReadSession: async (_input, read) => {
      entered.resolve();
      await release.promise;
      return read({
        getEntity: async () => null,
        readTaskIndex: async () => ({ status: "ready", rows: [], warnings: [], watermark: 1, sourceRevision: 1 }),
        readTaskChildCounts: async () => ({}),
      } as unknown as PgProjectionReadSession);
    },
    maxInFlight: 1,
  });

  const getList = () =>
    host(
      new Request("http://cloud.local/v1/repositories/repo-a/task-list", {
        headers: { authorization: "Bearer token" },
      }),
    );

  const first = getList();
  await entered.promise;

  const overloaded = await getList();
  assert.equal(overloaded.status, 429);
  assert.equal(overloaded.headers.get("retry-after"), "1");
  assert.deepEqual(await overloaded.json(), { error: { code: "query_overloaded" } });

  release.resolve();
  assert.equal((await first).status, 200);

  await host.close();
  const afterClose = await getList();
  assert.equal(afterClose.status, 503);
  assert.deepEqual(await afterClose.json(), { error: { code: "query_store_unavailable" } });
});

test("withPgProjectionReadSession cooperative abort rolls back the read transaction before subsequent queries", async () => {
  const sqlEvents: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      sqlEvents.push(sql.trim());
      return { rows: [], rowCount: 0 };
    },
    release() {},
  });
  const pool = { connect: async () => client } as unknown as Pool;
  const controller = new AbortController();

  await assert.rejects(
    withPgProjectionReadSession(
      pool,
      {
        scope: { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: [] },
        repoId: "repo-coop",
        signal: controller.signal,
        deadlineAt: Date.now() + 5_000,
      },
      async (projection) => {
        await projection.getEntity("settings", "repository");
        controller.abort(Object.assign(new Error("aborted"), { code: "57014" }));
        // Subsequent query must abort before issuing SQL and trigger ROLLBACK of the repeatable-read transaction.
        await projection.readTaskChildCounts(["task-1"]);
      },
    ),
    { code: "57014" },
  );

  assert.ok(sqlEvents.some((sql) => sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")));
  assert.equal(sqlEvents.at(-1), "ROLLBACK", "aborted read session must ROLLBACK its repeatable-read transaction");
  assert.equal(sqlEvents.filter((sql) => sql === "COMMIT").length, 0, "aborted read session must never COMMIT");
});

test("ranged doc-show uses readDocumentWithoutBody and bounded content-range/content-size without loading full body", async () => {
  const fullBody = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  const blobSha = createHash("sha256").update(fullBody).digest("hex");
  const rangeCalls: Array<{ sha256: string; offset: number; maxBytes: number }> = [];
  let readDocumentFullCalls = 0;
  let readDocumentWithoutBodyCalls = 0;

  const host = createCloudQueryHost({
    pool: {} as never,
    authorizer: {
      authorizeRepositoryRead: async () => ({ outcome: "allowed", personId: "owner" }),
    },
    repositories: new Map([["repo-doc", { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 }]]),
    runReadSession: (_input, read) =>
      read({
        path: "memory:ranged-doc",
        readCanonicalHead: async () => ({
          revision: 5,
          opId: "op_5",
          eventDigest: `sha256:${"f".repeat(64)}` as const,
        }),
        readDocument: async () => {
          readDocumentFullCalls++;
          throw new Error("ranged doc-show must not call full readDocument");
        },
        readDocumentWithoutBody: async (_logicalPath: string) => {
          readDocumentWithoutBodyCalls++;
          return {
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
          };
        },
        readDocumentHistory: async () => ({
          status: "ready" as const,
          watermark: 5,
          sourceRevision: 5,
          document: null,
        }),
        readContentBlobRange: async (sha256: string, offset: number, maxBytes: number) => {
          rangeCalls.push({ sha256, offset, maxBytes });
          return fullBody.subarray(offset, offset + maxBytes);
        },
        readContentBlobSize: async (sha256: string) => (sha256 === blobSha ? fullBody.byteLength : null),
      } as unknown as PgProjectionReadSession),
    maxInFlight: 2,
  });

  try {
    const response = await host(
      new Request("http://cloud.local/v1/repositories/repo-doc/doc-show?path=docs/large.md&offset=10&length=6", {
        headers: { authorization: "Bearer token" },
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(readDocumentFullCalls, 0);
    assert.equal(readDocumentWithoutBodyCalls, 1);
    assert.ok(
      rangeCalls.some((call) => call.sha256 === blobSha && call.offset === 10 && call.maxBytes === 6),
      `expected bounded range call (offset=10, maxBytes=6), got ${JSON.stringify(rangeCalls)}`,
    );
    const value = (await response.json()) as {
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
  } finally {
    await host.close();
  }
});
