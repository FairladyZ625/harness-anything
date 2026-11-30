// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import {
  PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES,
  PgProjectionValueBuffer,
  attachPgProjectionValueBuffer,
  detachPgProjectionValueBuffer,
  getActivePgProjectionValueBuffer,
  isBufferedProjectionValueModel,
} from "../../src/pg/pg-projection-value-buffer.ts";
import { PgRebuildMaterializationTracker } from "../../src/pg/pg-query-model-materialize.ts";

test("isBufferedProjectionValueModel allows high-churn non-document models and strictly excludes document models", () => {
  for (const model of [
    "runtime-session",
    "entity:agent",
    "entity:runtime-session",
    "dispatch-lifecycle-group",
    "dispatch-lifecycle-session",
    "dispatch-lifecycle-dispatch",
    "dispatch-lifecycle-active",
    "dispatch-lifecycle-execution",
    "dispatch-lifecycle-task",
    "dispatch-lifecycle-task-lease",
    "inbox-item",
    "inbox-dedupe",
    "inbox-queue",
    "inbox-history",
    "peer-request",
    "peer-request-list",
    "kb-document",
    "lease-interval",
    "runtime-installation",
    "squad-run",
    "pin",
    "artifact:agent",
    "preset",
    "runtime-dispatch-key",
    "relation-write",
  ]) {
    assert.equal(isBufferedProjectionValueModel(model), true, `expected ${model} to be buffered`);
  }
  for (const excluded of ["document", "document-history", "materialization-hold", "materialization-index"]) {
    assert.equal(isBufferedProjectionValueModel(excluded), false, `expected ${excluded} to be excluded`);
  }
  assert.equal(PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES, 50_000);
});

test("PgProjectionValueBuffer coalesces puts/deletes, respects revision fence and readers, and merges DB after flush", async () => {
  const scope = { tenantId: "t1", projectId: "p1", policyEpoch: 0 },
    queries: { readonly sql: string; readonly params: unknown[] }[] = [],
    dbRows = new Map<
      string,
      {
        readonly model: string;
        readonly owner_id: string;
        readonly entity_id: string;
        readonly readers: string[];
        readonly value: string;
      }
    >(),
    client = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("INSERT INTO ha_projection_values")) {
          // Params: [tenant, project, epoch, ...chunk(readers, model, entity_id, owner_id, revision, value)]
          for (let i = 3; i < params.length; i += 6) {
            const readers = params[i] as string[],
              model = params[i + 1] as string,
              entity_id = params[i + 2] as string,
              owner_id = params[i + 3] as string,
              value = params[i + 5] as string;
            dbRows.set(`${model}|${owner_id}|${entity_id}`, { model, owner_id, entity_id, readers, value });
          }
          return { rows: [] };
        }
        if (sql.includes("DELETE FROM ha_projection_values")) {
          for (let i = 3; i < params.length; i += 3) {
            dbRows.delete(`${params[i] as string}|${params[i + 1] as string}|${params[i + 2] as string}`);
          }
          return { rows: [] };
        }
        if (sql.includes("SELECT owner_id, entity_id FROM ha_projection_values")) {
          const model = params[3] as string,
            owners = new Set(params[4] as string[]);
          return {
            rows: [...dbRows.values()]
              .filter((r) => r.model === model && owners.has(r.owner_id))
              .map((r) => ({ owner_id: r.owner_id, entity_id: r.entity_id })),
          };
        }
        if (sql.includes("SELECT entity_id, value FROM ha_projection_values")) {
          const owner = params[3] as string,
            executionId = params[4] as string,
            readers = params[5] as string[];
          return {
            rows: [...dbRows.values()]
              .filter((r) => {
                if (r.model !== "lease-interval" || r.owner_id !== owner) return false;
                if (readers.length > 0 && !readers.some((k) => r.readers.includes(k))) return false;
                const parsed = JSON.parse(r.value) as { executionId: string; releasedRevision: number | null };
                return parsed.executionId === executionId && parsed.releasedRevision === null;
              })
              .map((r) => ({ entity_id: r.entity_id, value: r.value })),
          };
        }
        if (sql.includes("SELECT entity_id, owner_id, value FROM ha_projection_values")) {
          const model = params[3] as string,
            ids = new Set(params[4] as string[]),
            readers = params[5] as string[];
          return {
            rows: [...dbRows.values()]
              .filter(
                (r) =>
                  r.model === model &&
                  ids.has(r.entity_id) &&
                  (readers.length === 0 || readers.some((k) => r.readers.includes(k))),
              )
              .map((r) => ({ entity_id: r.entity_id, owner_id: r.owner_id, value: r.value })),
          };
        }
        return { rows: [] };
      },
    } as unknown as PoolClient;

  const buffer = new PgProjectionValueBuffer(scope, 4);
  attachPgProjectionValueBuffer(client, buffer);
  try {
    assert.equal(getActivePgProjectionValueBuffer(client, scope), buffer);
    assert.equal(getActivePgProjectionValueBuffer(client, { ...scope, tenantId: "other" }), null);

    // Put + revision fence + reader filtering
    buffer.put({ ...scope, readers: ["alice"] }, "runtime-session", "s1", "", 5, { step: 5 });
    buffer.put({ ...scope, readers: ["bob"] }, "runtime-session", "s1", "", 3, { step: 3 });
    assert.deepEqual(buffer.getExact("runtime-session", "s1", "", ["alice"]), { resolved: true, value: { step: 5 } });
    assert.deepEqual(buffer.getExact("runtime-session", "s1", "", ["bob"]), { resolved: true, value: null });
    assert.deepEqual(buffer.getExact("runtime-session", "s1", "", []), { resolved: true, value: { step: 5 } });

    // Pre-flush delete removes transient entry with zero DB writes
    buffer.put(scope, "dispatch-lifecycle-task", "g1", "task_1", 6, "g1");
    assert.deepEqual(await buffer.listOwnerEntityIds(client, scope, "dispatch-lifecycle-task", ["task_1"]), ["g1"]);
    buffer.erase("dispatch-lifecycle-task", "g1", "task_1");
    assert.deepEqual(await buffer.listOwnerEntityIds(client, scope, "dispatch-lifecycle-task", ["task_1"]), []);
    assert.equal(queries.length, 0);

    // Pre-flush lease-interval + entity:* + auto-flush at maxEntries
    buffer.put(scope, "lease-interval", "10", "task_1", 10, {
      taskId: "task_1",
      executionId: "exec_1",
      acquiredRevision: 10,
      releasedRevision: null,
    });
    buffer.put(scope, "entity:agent", "codex", "", 11, {
      kind: "agent",
      id: "codex",
      freshness: "current",
      currentVersion: 11,
    });
    buffer.put(scope, "dispatch-lifecycle-task", "g2", "task_1", 12, "g2");
    assert.equal(buffer.size, 4);
    await buffer.flushIfNeeded(client);
    assert.equal(buffer.hasFlushed, true);
    assert.equal(buffer.size, 0);

    // Post-flush mutation + tombstone merges cleanly over flushed DB rows
    buffer.put(scope, "lease-interval", "10", "task_1", 15, {
      taskId: "task_1",
      executionId: "exec_1",
      acquiredRevision: 10,
      releasedRevision: 15,
    });
    buffer.put(scope, "lease-interval", "16", "task_1", 16, {
      taskId: "task_1",
      executionId: "exec_1",
      acquiredRevision: 16,
      releasedRevision: null,
    });
    const open = await buffer.listOpenLeaseIntervals(client, scope, "task_1", "exec_1");
    assert.deepEqual(
      open.map((i) => i.acquiredRevision),
      [16],
    );

    buffer.erase("dispatch-lifecycle-task", "g2", "task_1");
    buffer.put(scope, "dispatch-lifecycle-task", "g3", "task_1", 17, "g3");
    assert.deepEqual(await buffer.listOwnerEntityIds(client, scope, "dispatch-lifecycle-task", ["task_1"]), ["g3"]);

    buffer.put(scope, "entity:agent", "codex", "", 18, {
      kind: "agent",
      id: "codex",
      freshness: "current",
      currentVersion: 18,
    });
    const projected = await buffer.readEntityProjections<{ currentVersion: number }>(
      client,
      scope,
      [],
      "entity:agent",
      ["codex"],
    );
    assert.equal(projected.get("codex")?.currentVersion, 18);

    await buffer.flush(client);
    assert.equal(dbRows.has("dispatch-lifecycle-task|task_1|g2"), false);
    assert.equal(dbRows.has("dispatch-lifecycle-task|task_1|g3"), true);
  } finally {
    detachPgProjectionValueBuffer(client);
    assert.equal(getActivePgProjectionValueBuffer(client, scope), null);
  }
});

test("PgRebuildMaterializationTracker tracks document-history prefixes and materialization holds accurately", () => {
  const tracker = new PgRebuildMaterializationTracker();
  assert.equal(tracker.hasAnyDocumentHistory(), false);
  assert.equal(tracker.matchesDocumentHistoryPrefix("tasks/task_1-demo/", true), false);

  tracker.addDocumentHistoryPath("facts/F-00000001.md");
  tracker.addDocumentHistoryPath("decisions/decision-dec_1/decision.md");
  tracker.addDocumentHistoryPath("tasks/task_1-demo/artifacts/report.md");

  assert.equal(tracker.hasAnyDocumentHistory(), true);
  assert.equal(tracker.matchesDocumentHistoryPrefix("facts/F-00000001.md", false), true);
  assert.equal(tracker.matchesDocumentHistoryPrefix("facts/F-00000002.md", false), false);
  assert.equal(tracker.matchesDocumentHistoryPrefix("decisions/decision-dec_1/", true), true);
  assert.equal(tracker.matchesDocumentHistoryPrefix("decisions/decision-dec_2/", true), false);
  assert.equal(tracker.matchesDocumentHistoryPrefix("tasks/task_1-demo/", true), true);
  assert.equal(tracker.matchesDocumentHistoryPrefix("tasks/task_1-demo-other/", true), false);

  tracker.deleteDocumentHistoryPath("tasks/task_1-demo/artifacts/report.md");
  assert.equal(tracker.matchesDocumentHistoryPrefix("tasks/task_1-demo/", true), false);

  assert.equal(tracker.hasHoldForRelation("rel_1"), false);
  assert.equal(tracker.hasHoldForOwner("fact/F-00000001"), false);
  tracker.addRelationHold("rel_1", "fact/F-00000001");
  tracker.addRelationHold("rel_2", "fact/F-00000001");
  assert.equal(tracker.hasHoldForRelation("rel_1"), true);
  assert.equal(tracker.hasHoldForOwner("fact/F-00000001"), true);
  tracker.clearRelationHolds("rel_1");
  assert.equal(tracker.hasHoldForRelation("rel_1"), false);
  assert.equal(tracker.hasHoldForOwner("fact/F-00000001"), true);
  tracker.clearRelationHolds("rel_2");
  assert.equal(tracker.hasHoldForOwner("fact/F-00000001"), false);
});
