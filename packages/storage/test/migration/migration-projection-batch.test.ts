// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { readMigrationProjection } from "../../src/migration/projection.ts";

const documentPaths = Array.from({ length: 150 }, (_, index) => `docs/${String(index).padStart(3, "0")}.md`),
  missing = new Set(["docs/007.md", "docs/100.md"]),
  refs = [
    ...Array.from({ length: 1_200 }, (_, index) => `task/t${String(index).padStart(4, "0")}`),
    "fact/f1",
    "decision/d1",
    "relation/r1#anchor",
    "execution/e1",
    "agent/ghost",
  ];

function counters() {
  return { readDocument: 0, readDocumentBatch: 0, readEntityVersionWitness: 0, readEntityVersionWitnessBatch: 0 };
}

const documentFor = (path: string) =>
    missing.has(path) ? null : { path, body: `body of ${path}`, blobSha256: path, size: 10 },
  witnessFor = (ref: string) =>
    ref === "agent/ghost"
      ? { entityRef: ref, freshness: "unknown", currentVersion: null }
      : { entityRef: ref, freshness: "current", currentVersion: ref.length };

function fakeProjection(batched: boolean, calls: ReturnType<typeof counters>) {
  const events = refs.map((ref, index) => {
    const [kind, id] = ref.split("/") as [string, string];
    return {
      workspaceRevision: index + 1,
      payload: kind === "task" ? { taskId: id } : { entityKind: kind, entityId: id },
    };
  });
  const methods: Record<string, (...args: unknown[]) => unknown> = {
    readTaskStatuses: () => ({ rows: [{ taskId: "t0000" }] }),
    searchFacts: () => ({ facts: [] }),
    readReplicaBasis: () => ({ documents: documentPaths.map((path) => ({ path, size: 10 })) }),
    readCanonicalEvents: (after, limit) => {
      const page = events.filter((event) => event.workspaceRevision > (after as number)).slice(0, limit as number);
      return { events: page, sourceRevision: events.length };
    },
    readDocument: (path) => {
      calls.readDocument++;
      return { status: "ready", document: documentFor(path as string), watermark: 1, sourceRevision: 1 };
    },
    readEntityVersionWitness: (ref) => {
      calls.readEntityVersionWitness++;
      return witnessFor(ref as string);
    },
    listEntities: (kind) => [kind],
    read: (taskId) => ({ taskId, catchUp: { ignored: true } }),
  };
  if (batched) {
    methods.readDocumentBatch = (paths) => {
      calls.readDocumentBatch++;
      return (paths as string[]).map((path) => ({
        status: "ready",
        document: documentFor(path),
        watermark: 1,
        sourceRevision: 1,
      }));
    };
    methods.readEntityVersionWitnessBatch = (batch) => {
      calls.readEntityVersionWitnessBatch++;
      return (batch as string[]).map(witnessFor);
    };
  }
  return new Proxy({} as object, {
    get: (_target, key: string) => methods[key] ?? (key.endsWith("Batch") ? undefined : () => null),
  });
}

test("batched projection read is byte-identical to the per-item fallback and cuts call count to O(N/B)", async () => {
  const serialCalls = counters(),
    batchCalls = counters(),
    serial = await readMigrationProjection(fakeProjection(false, serialCalls)),
    batched = await readMigrationProjection(fakeProjection(true, batchCalls));
  assert.deepStrictEqual(batched, serial);
  assert.equal(serialCalls.readDocument, documentPaths.length);
  assert.equal(serialCalls.readEntityVersionWitness, refs.length);
  assert.equal(serialCalls.readDocumentBatch + serialCalls.readEntityVersionWitnessBatch, 0);
  assert.equal(batchCalls.readDocument, 0);
  assert.equal(batchCalls.readEntityVersionWitness, 0);
  assert.equal(batchCalls.readDocumentBatch, Math.ceil(documentPaths.length / 64));
  assert.equal(batchCalls.readEntityVersionWitnessBatch, Math.ceil(refs.length / 500));
});
