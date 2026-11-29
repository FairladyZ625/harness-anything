// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { TaskProjectionQueries } from "@harness-anything/kernel";
import { readDocumentRows } from "../../src/projection/repository-event-queries.ts";
import { readNodeMaterializationDocuments, requireTaskMaterializationMetadata } from "../../src/storage-backend.ts";

const ordinary = [
  "tasks/_pending-issue-triage-20260818/report.md",
  "tasks/task/notes.md",
  "tasks/task`/notes.md",
  "tasks0/notes.md",
];
const taskPath = "tasks/task_example/task_plan.md";

test("SQLite task exclusion uses the exact task_ prefix and preserves paged free documents", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE document (path TEXT PRIMARY KEY, value_json TEXT, workspace_revision INTEGER)");
    const put = db.prepare("INSERT INTO document VALUES (?, ?, 1)");
    for (const path of [...ordinary, taskPath])
      put.run(path, JSON.stringify({ blobSha256: "digest", size: 4, mediaType: "text/markdown" }));
    let afterPath: string | undefined;
    const paths: string[] = [];
    for (;;) {
      const rows = readDocumentRows(db, "", { limit: 1, afterPath, excludeTaskPackages: true });
      if (!rows.length) break;
      paths.push(rows[0]!.path);
      afterPath = rows[0]!.path;
    }
    assert.deepEqual(paths, [...ordinary].sort());
    assert.deepEqual(readDocumentRows(db, "tasks/task_", { limit: 10, excludeTaskPackages: true }), []);
  } finally {
    db.close();
  }
});

test("free task-directory documents need no Task metadata for full or incremental materialization", () => {
  const documents = ordinary.map((path) => ({
    path,
    blobSha256: "digest",
    size: 4,
    mediaType: "text/markdown",
    policyId: null,
  }));
  const q = {
    readDocuments: () => ({ status: "ready", watermark: 2, sourceRevision: 2, documents, page: { nextPath: null } }),
    taskIdForDocumentPath: () => null,
    readTaskIndex: () => ({ rows: [] }),
  } as unknown as TaskProjectionQueries;
  assert.doesNotThrow(() => requireTaskMaterializationMetadata(q, ordinary));
  assert.throws(
    () => requireTaskMaterializationMetadata(q, [taskPath]),
    /Task materialization metadata is unavailable/u,
  );
  assert.deepEqual(readNodeMaterializationDocuments(q, "in_flight", [], undefined, ordinary), documents);
  assert.deepEqual(
    readNodeMaterializationDocuments(q, "in_flight", [], 1),
    documents.map((doc) => ({ ...doc, retired: false })),
  );
  const incomplete = {
    ...q,
    readDocuments: () => ({
      status: "ready",
      watermark: 2,
      sourceRevision: 2,
      documents: [{ ...documents[0]!, path: taskPath }],
      page: { nextPath: null },
    }),
  } as unknown as TaskProjectionQueries;
  assert.throws(
    () => readNodeMaterializationDocuments(incomplete, "in_flight", [], 1),
    /Task materialization metadata is unavailable/u,
  );
});

test("requireTaskMaterializationMetadata batches 2,100+ task roots without decoding full task snapshots", () => {
  const rootCount = 2_100;
  const knownIds = new Set<string>();
  const paths: string[] = [];
  for (let i = 0; i < rootCount; i += 1) {
    const id = `task_${String(i).padStart(6, "0")}`;
    knownIds.add(id);
    paths.push(`tasks/${id}-slug/task_plan.md`, `tasks/${id}-slug/closeout.md`, `tasks/${id}-slug/INDEX.md`);
  }
  const statusBatchSizes: number[] = [];
  let indexReadCalls = 0;
  let ownerCalls = 0;
  const q = {
    taskIdForDocumentPath: (logical: string) => {
      ownerCalls += 1;
      const folder = logical.split("/")[1] ?? "";
      return folder.split("-")[0] ?? null;
    },
    readTaskStatuses: (taskIds?: readonly string[]) => {
      const requested = taskIds ?? [];
      statusBatchSizes.push(requested.length);
      return {
        status: "ready",
        watermark: 10,
        sourceRevision: 10,
        rows: requested.filter((id) => knownIds.has(id)).map((taskId) => ({ taskId, status: "done" })),
      };
    },
    readTaskIndex: (filter?: { readonly taskIds?: readonly string[] }) => {
      indexReadCalls += 1;
      const requested = filter?.taskIds ?? [];
      return {
        rows: requested
          .filter((id) => knownIds.has(id))
          .map((taskId) => ({ taskId, packagePath: `tasks/${taskId}-slug` })),
      };
    },
  } as unknown as TaskProjectionQueries;

  assert.doesNotThrow(() => requireTaskMaterializationMetadata(q, paths));
  assert.equal(ownerCalls, rootCount, "must resolve each unique task root exactly once");
  assert.equal(indexReadCalls, 0, "must use lightweight readTaskStatuses instead of decoding full task snapshots");
  assert.ok(statusBatchSizes.length >= 5, `expected chunked batches, got ${JSON.stringify(statusBatchSizes)}`);
  assert.ok(
    statusBatchSizes.every((size) => size > 0 && size <= 500),
    `every metadata batch must stay <= 500, got ${JSON.stringify(statusBatchSizes)}`,
  );

  // Missing task in a later batch (>1,500) must still fail closed with publication_indeterminate.
  knownIds.delete("task_001750");
  assert.throws(
    () => requireTaskMaterializationMetadata(q, paths),
    /Task materialization metadata is unavailable for tasks\/task_001750-slug/u,
  );
});

test("readNodeMaterializationDocuments chunks incremental task and relation lookups above 1,500 roots", () => {
  const rootCount = 1_600;
  const documents = Array.from({ length: rootCount }, (_, i) => ({
    path: `tasks/task_${String(i).padStart(6, "0")}/task_plan.md`,
    blobSha256: "digest",
    size: 4,
    mediaType: "text/markdown",
    policyId: null,
    retired: false,
  }));
  const indexBatchSizes: number[] = [];
  const relationBatchSizes: number[] = [];
  const q = {
    readDocuments: () => ({ status: "ready", watermark: 20, sourceRevision: 20, documents, page: { nextPath: null } }),
    taskIdForDocumentPath: (logical: string) => logical.split("/")[1] ?? null,
    readTaskIndex: (filter?: { readonly taskIds?: readonly string[] }) => {
      const requested = filter?.taskIds ?? [];
      indexBatchSizes.push(requested.length);
      return {
        rows: requested.map((taskId) => ({
          taskId,
          status: "done",
          packageDisposition: "active",
          packagePath: `tasks/${taskId}`,
        })),
      };
    },
    readTaskRelationsByTargets: (targets: readonly string[]) => {
      relationBatchSizes.push(targets.length);
      return { rows: [] };
    },
  } as unknown as TaskProjectionQueries;

  const result = readNodeMaterializationDocuments(q, "in_flight", [], 1);
  assert.equal(result.length, rootCount);
  assert.ok(result.every((doc) => doc.retired === true));
  assert.ok(
    indexBatchSizes.length >= 4 && indexBatchSizes.every((size) => size > 0 && size <= 500),
    `expected chunked readTaskIndex batches <= 500, got ${JSON.stringify(indexBatchSizes)}`,
  );
  assert.ok(
    relationBatchSizes.length >= 4 && relationBatchSizes.every((size) => size > 0 && size <= 500),
    `expected chunked readTaskRelationsByTargets batches <= 500, got ${JSON.stringify(relationBatchSizes)}`,
  );
});
