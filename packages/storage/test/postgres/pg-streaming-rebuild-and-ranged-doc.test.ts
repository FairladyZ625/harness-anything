// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";
import type { CanonicalEventV1 } from "@harness-anything/kernel";
import type { Pool } from "pg";
import { startPgQuerySession } from "../../src/pg/pg-task-query-worker.ts";
import { rebuildPgProjection, rebuildPgProjectionStream } from "../../src/pg/pg-task-event-materialize.ts";
import type { PgQueryable } from "../../src/postgres/client.ts";

function makeSyntheticEvents(count: number): CanonicalEventV1[] {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const taskId = `task_${String(n).padStart(6, "0")}`;
    return {
      schema: "canonical-event/v1",
      opId: `op_${n}`,
      workspaceRevision: n,
      ts: "2026-01-01T00:00:00.000Z",
      actor: { principal: { personId: "person_test" }, executor: null },
      kind: "task.created",
      taskId,
      payload: {
        task: {
          schema: "task/v1",
          taskId,
          title: `Task ${n}`,
          status: "todo",
          priority: "p2",
          taskClass: "task",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        packagePath: `harness/tasks/${taskId}`,
      },
    } as unknown as CanonicalEventV1;
  });
}

function makeRecordingPgClient() {
  const writes: Array<{ sql: string; values: readonly unknown[] }> = [];
  const client: PgQueryable = {
    async query(sql: string, values: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/gu, " ").trim();
      if (normalized.startsWith("SELECT backfill_cursor,backfill_complete FROM ha_relation_cycle_count")) {
        return { rows: [{ backfill_cursor: null, backfill_complete: true }], rowCount: 1 };
      }
      if (/^(?:INSERT|UPDATE|DELETE)\b/u.test(normalized)) {
        writes.push({ sql: normalized, values });
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, writes };
}

test("rebuildPgProjectionStream produces identical state and digest parity with single-batch rebuildPgProjection", async () => {
  const scope = { tenantId: "tenant-parity", projectId: "project-parity", policyEpoch: 1 };
  const events = makeSyntheticEvents(25);
  const readEventReaders = () => ["reader-a"];

  const single = makeRecordingPgClient();
  const singleReceipt = await rebuildPgProjection(single.client as never, scope, {
    events,
    sourceRevision: events.length,
    readEventReaders,
  });

  const streamed = makeRecordingPgClient();
  async function* chunkedBatches() {
    for (let offset = 0; offset < events.length; offset += 7) {
      yield { events: events.slice(offset, offset + 7), readEventReaders };
    }
  }
  const streamedReceipt = await rebuildPgProjectionStream(streamed.client as never, scope, {
    batches: chunkedBatches(),
    sourceRevision: events.length,
  });

  const normalizeWrites = (writes: typeof single.writes) =>
    writes
      .filter((entry) => entry.sql.includes("ha_projection_meta") || entry.sql.includes("ha_task_snapshots"))
      .flatMap((entry) => entry.values.map((v) => String(v)))
      .sort();
  const digest = (values: readonly string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

  assert.deepEqual(
    streamedReceipt,
    singleReceipt,
    "streamed rebuild receipt (watermark/sourceRevision/stateDigest) must match single-batch rebuild",
  );
  assert.equal(
    digest(normalizeWrites(streamed.writes)),
    digest(normalizeWrites(single.writes)),
    "streamed rebuild projection rows and digest must match single-batch rebuild",
  );
});

test("pg-task-query-worker rebuild keyset-paginates ha_events in pages of 5000", { timeout: 15_000 }, async () => {
  const scope = { tenantId: "tenant-rebuild", projectId: "project-rebuild", policyEpoch: 1 };
  const totalEvents = 5005;
  const allEvents = makeSyntheticEvents(totalEvents);
  const pageRequests: Array<{ after: string; limit: number }> = [];

  const client = Object.assign(new EventEmitter(), {
    async query(sql: string, values: readonly unknown[] = []) {
      if (sql === "SHOW synchronous_commit") return { rows: [{ synchronous_commit: "on" }], rowCount: 1 };
      if (sql === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "off" }], rowCount: 1 };
      if (sql.includes("SELECT backfill_cursor,backfill_complete FROM ha_relation_cycle_count")) {
        return { rows: [{ backfill_cursor: null, backfill_complete: true }], rowCount: 1 };
      }
      if (sql.includes("SELECT revision FROM ha_repo_heads")) {
        return { rows: [{ revision: String(totalEvents) }], rowCount: 1 };
      }
      if (sql.includes("SELECT revision,event_json,readers FROM ha_events")) {
        const after = Number(values[3] ?? 0);
        const limit = Number(values[4] ?? 5000);
        pageRequests.push({ after: String(values[3]), limit });
        const slice = allEvents.slice(after, after + limit);
        return {
          rows: slice.map((event) => ({
            revision: String(event.workspaceRevision),
            event_json: JSON.stringify(event),
            readers: [],
          })),
          rowCount: slice.length,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  });
  const pool = { connect: async () => client } as unknown as Pool;
  const { port1, port2 } = new MessageChannel();
  const startup = once(port1, "message");
  const session = startPgQuerySession(
    {
      repoId: "repo-rebuild",
      path: "test",
      scope,
      ready: new Int32Array(new SharedArrayBuffer(12)),
      state: new Int32Array(new SharedArrayBuffer(12)),
      requestPort: port2,
      responsePort: port2,
    },
    pool,
    null,
    { ownsPools: false },
  );

  try {
    const [ready] = await startup;
    assert.equal(ready.error, undefined);
    const replyPromise = once(port1, "message");
    port1.postMessage({ id: 1, op: "rebuild" });
    const [reply] = await replyPromise;
    assert.equal(reply.error, undefined);
    assert.deepEqual(pageRequests, [
      { after: "0", limit: 5000 },
      { after: "5000", limit: 5000 },
    ]);
  } finally {
    await session.close();
    port1.close();
    port2.close();
  }
});

test(
  "pg-task-query-worker serves omitDocumentBody metadata and content-range/content-size inside a read session",
  { timeout: 10_000 },
  async () => {
    const scope = { tenantId: "tenant-doc", projectId: "project-doc", policyEpoch: 1 };
    const blobBytes = Buffer.from("abcdefghijklmnopqrstuvwxyz0123456789");
    const blobSha = "b".repeat(64);
    const metadataQueries: string[] = [];

    const client = Object.assign(new EventEmitter(), {
      async query(sql: string, values: readonly unknown[] = []) {
        if (sql === "SHOW synchronous_commit") return { rows: [{ synchronous_commit: "on" }], rowCount: 1 };
        if (sql === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "off" }], rowCount: 1 };
        if (sql.includes("SELECT backfill_cursor,backfill_complete FROM ha_relation_cycle_count")) {
          return { rows: [{ backfill_cursor: null, backfill_complete: true }], rowCount: 1 };
        }
        if (sql.includes("COALESCE(document_metadata, ha_document_metadata_from_value(value))")) {
          metadataQueries.push(sql);
          return {
            rows: [
              {
                document_metadata: JSON.stringify({
                  path: values[4],
                  blobSha256: blobSha,
                  size: blobBytes.byteLength,
                  mediaType: "text/markdown",
                  policyId: "document/v1",
                  workspaceRevision: 3,
                }),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("ha_content_blobs") && sql.includes("body IS NULL AS external")) {
          return { rows: [{ size: String(blobBytes.byteLength), external: false, readers: [] }], rowCount: 1 };
        }
        if (sql.includes("ha_content_blobs") && sql.includes("substring")) {
          const offset = Number(values[3] ?? 0);
          const length = Number(values[4] ?? 0);
          return {
            rows: [
              {
                size: String(blobBytes.byteLength),
                storage_backend: "pg",
                body_is_null: false,
                body: blobBytes.subarray(offset, offset + length),
                readers: [],
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    });
    const pool = { connect: async () => client } as unknown as Pool;
    const { port1, port2 } = new MessageChannel();
    const startup = once(port1, "message");
    const session = startPgQuerySession(
      {
        repoId: "repo-doc",
        path: "test",
        scope,
        ready: new Int32Array(new SharedArrayBuffer(12)),
        state: new Int32Array(new SharedArrayBuffer(12)),
        requestPort: port2,
        responsePort: port2,
      },
      pool,
      null,
      { ownsPools: false },
    );

    try {
      const [ready] = await startup;
      assert.equal(ready.error, undefined);

      const beginPromise = once(port1, "message");
      port1.postMessage({ id: 1, op: "begin" });
      await beginPromise;

      const docPromise = once(port1, "message");
      port1.postMessage({ id: 2, op: "query", method: "readDocument", args: ["docs/large.md", true] });
      const [docReply] = await docPromise;
      assert.equal(docReply.error, undefined);
      assert.equal(metadataQueries.length, 1);
      assert.equal(docReply.result.document.path, "docs/large.md");
      assert.equal(docReply.result.document.body, "", "omitDocumentBody must not load document body");
      assert.equal(docReply.result.document.blobSha256, blobSha);
      assert.equal(docReply.result.document.size, blobBytes.byteLength);

      const sizePromise = once(port1, "message");
      port1.postMessage({ id: 3, op: "canonical", args: [{ operation: "content-size", sha256: blobSha }] });
      const [sizeReply] = await sizePromise;
      assert.equal(sizeReply.error, undefined);
      assert.equal(sizeReply.result, blobBytes.byteLength);

      const rangePromise = once(port1, "message");
      port1.postMessage({
        id: 4,
        op: "canonical",
        args: [{ operation: "content-range", sha256: blobSha, offset: 5, maxBytes: 8 }],
      });
      const [rangeReply] = await rangePromise;
      assert.equal(rangeReply.error, undefined);
      assert.equal(Buffer.from(rangeReply.result).toString("utf8"), "fghijklm");

      const endPromise = once(port1, "message");
      port1.postMessage({ id: 5, op: "end", method: "commit" });
      await endPromise;
    } finally {
      await session.close();
      port1.close();
      port2.close();
    }
  },
);
