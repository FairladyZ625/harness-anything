// harness-test-tier: fast
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { validateTaskV2, type TaskV2 } from "@harness-anything/kernel/internal/domain/task.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import { openInMemoryProjectionDatabase } from "../../src/projection/rebuildable-task-projection-database.ts";
import { readSnapshots } from "../../src/projection/rebuildable-task-projection-runtime.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { readTaskIndexRows } from "../../src/projection/task-query-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { initRepo } from "./task-event-store.fixtures.ts";

const V42_EXPRESSION_INDEX_NAMES = [
  "task_snapshot_work_kind",
  "task_snapshot_risk_tier",
  "task_snapshot_urgency",
  "entity_projection_execution_order",
] as const;

function explainDetails(
  db: DatabaseSync,
  sql: string,
  ...params: readonly (string | number | null)[]
): readonly string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as readonly { readonly detail: string }[]).map(
    ({ detail }) => detail,
  );
}

function assertIndexedV42Plans(db: DatabaseSync): void {
  const workKindPlan = explainDetails(
    db,
    "SELECT task_snapshot.task_id, task_package.package_path, task_snapshot.updated_at, task_snapshot.status AS presentation_status, task_snapshot.snapshot_json " +
      "FROM task_snapshot LEFT JOIN task_package USING(task_id) " +
      "WHERE json_extract(task_snapshot.snapshot_json, '$.task.metadata.workKind') = ? " +
      "ORDER BY task_snapshot.task_id LIMIT ?",
    "bug",
    25,
  );
  assert.ok(
    workKindPlan.some((line) => line.includes("USING INDEX task_snapshot_work_kind")),
    `expected task_snapshot_work_kind index scan, got: ${workKindPlan.join(" | ")}`,
  );
  assert.ok(
    !workKindPlan.some((line) => line.includes("USE TEMP B-TREE") || line.includes("SCAN task_snapshot")),
    `unexpected temp sort or full scan for workKind: ${workKindPlan.join(" | ")}`,
  );

  const riskTierPlan = explainDetails(
    db,
    "SELECT task_snapshot.task_id, task_package.package_path, task_snapshot.updated_at, task_snapshot.status AS presentation_status, task_snapshot.snapshot_json " +
      "FROM task_snapshot LEFT JOIN task_package USING(task_id) " +
      "WHERE json_extract(task_snapshot.snapshot_json, '$.task.metadata.riskTier') = ? " +
      "ORDER BY task_snapshot.task_id LIMIT ?",
    "high",
    25,
  );
  assert.ok(
    riskTierPlan.some((line) => line.includes("USING INDEX task_snapshot_risk_tier")),
    `expected task_snapshot_risk_tier index scan, got: ${riskTierPlan.join(" | ")}`,
  );
  assert.ok(
    !riskTierPlan.some((line) => line.includes("USE TEMP B-TREE") || line.includes("SCAN task_snapshot")),
    `unexpected temp sort or full scan for riskTier: ${riskTierPlan.join(" | ")}`,
  );

  const urgencyPlan = explainDetails(
    db,
    "SELECT task_snapshot.task_id, task_package.package_path, task_snapshot.updated_at, task_snapshot.status AS presentation_status, task_snapshot.snapshot_json " +
      "FROM task_snapshot LEFT JOIN task_package USING(task_id) " +
      "WHERE json_extract(task_snapshot.snapshot_json, '$.task.metadata.urgency') = ? " +
      "ORDER BY task_snapshot.task_id LIMIT ?",
    "high",
    25,
  );
  assert.ok(
    urgencyPlan.some((line) => line.includes("USING INDEX task_snapshot_urgency")),
    `expected task_snapshot_urgency index scan, got: ${urgencyPlan.join(" | ")}`,
  );
  assert.ok(
    !urgencyPlan.some((line) => line.includes("USE TEMP B-TREE") || line.includes("SCAN task_snapshot")),
    `unexpected temp sort or full scan for urgency: ${urgencyPlan.join(" | ")}`,
  );

  const executionOrderPlan = explainDetails(
    db,
    "SELECT task_id, value_json FROM entity_projection WHERE entity_kind = 'execution' " +
      "AND task_id IN (SELECT value FROM json_each(?)) " +
      "ORDER BY task_id, json_extract(value_json, '$.iteration'), json_extract(value_json, '$.claimedAt'), entity_id",
    JSON.stringify(["task_001", "task_002"]),
  );
  assert.ok(
    executionOrderPlan.some((line) => line.includes("USING INDEX entity_projection_execution_order")),
    `expected entity_projection_execution_order index scan, got: ${executionOrderPlan.join(" | ")}`,
  );
  assert.ok(
    !executionOrderPlan.some((line) => line.includes("USE TEMP B-TREE") || line.includes("SCAN entity_projection")),
    `unexpected temp sort or full scan for entity_projection execution order: ${executionOrderPlan.join(" | ")}`,
  );
}

test("readSnapshots and readTaskIndexRows skip per-row validateTaskV2 on persisted rows while rejecting corrupted JSON", () => {
  const db = openInMemoryProjectionDatabase();
  try {
    // Construct a persisted task row carrying a synthetic non-canonical field that strict
    // validateTaskV2(task, true) rejects, proving both read paths skip redundant per-row validation
    // (dec_25C40712521008951E7EBDF56B/CH2) while still rejecting corrupted JSON.
    const unvalidatedTask = {
      schema: "task/v2",
      taskId: "task_s3_001",
      title: "Persisted Snapshot",
      taskClass: "standard",
      status: "active",
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      pinned: false,
      createdBy: { principal: { personId: "person-s3" }, executor: null },
      completionGateIds: [],
      presetSnapshotDigest: null,
      packageDisposition: "active",
      metadata: { workKind: "bug", riskTier: "high", urgency: "high" },
      syntheticNonCanonicalField: "skip-validateTaskV2-on-read",
    } as unknown as TaskV2;
    assert.ok(
      validateTaskV2(unvalidatedTask, true).length > 0,
      "fixture must be rejected by strict validateTaskV2 so the read test proves validation is skipped",
    );

    const snapshotJson = JSON.stringify({
      revision: 1,
      task: unvalidatedTask,
      executions: [],
      reviews: [],
      consents: [],
      gateWitnesses: [],
      edgesTaken: [],
      lease: null,
    });
    db.prepare(
      "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, 1, ?, 'active', '2026-12-11T00:00:00.000Z')",
    ).run("task_s3_001", snapshotJson);

    const readMap = readSnapshots(db, ["task_s3_001"]);
    assert.equal(readMap.get("task_s3_001")?.task?.taskId, "task_s3_001");

    const indexRead = readTaskIndexRows(db, { workKind: "bug", riskTier: "high", urgency: "high" });
    assert.deepEqual(
      indexRead.rows.map(({ taskId }) => taskId),
      ["task_s3_001"],
    );

    // Corrupted JSON and corrupted schema tag must still throw projection snapshot mismatch in both readers.
    const minimalDb = new DatabaseSync(":memory:");
    try {
      minimalDb.exec(
        "CREATE TABLE task_snapshot (task_id TEXT PRIMARY KEY, status TEXT, updated_at TEXT NOT NULL, snapshot_json TEXT NOT NULL);" +
          "CREATE TABLE task_package (task_id TEXT PRIMARY KEY, package_path TEXT);" +
          "CREATE TABLE entity_projection (entity_kind TEXT, entity_id TEXT, task_id TEXT, value_json TEXT);" +
          "CREATE TABLE lease_cas (task_id TEXT PRIMARY KEY, lease_json TEXT NOT NULL);" +
          "CREATE TABLE relation_edge (relation_id TEXT PRIMARY KEY, source_ref TEXT, target_ref TEXT, relation_type TEXT, state TEXT, workspace_revision INTEGER, freshness TEXT, target_observed_version TEXT, current_target_version TEXT, owner_ref TEXT, row_json TEXT);",
      );
      minimalDb
        .prepare("INSERT INTO task_snapshot VALUES ('task_corrupt', 'active', '2026-12-11T00:00:00.000Z', '{bad json')")
        .run();
      assert.throws(
        () => readSnapshots(minimalDb, ["task_corrupt"]),
        /projection snapshot mismatch for task task_corrupt/u,
      );
      assert.throws(() => readTaskIndexRows(minimalDb), /projection snapshot mismatch for task task_corrupt/u);

      minimalDb
        .prepare("UPDATE task_snapshot SET snapshot_json = ? WHERE task_id = 'task_corrupt'")
        .run(JSON.stringify({ revision: 1, task: { ...unvalidatedTask, schema: "task/broken" } }));
      assert.throws(
        () => readSnapshots(minimalDb, ["task_corrupt"]),
        /projection snapshot mismatch for task task_corrupt/u,
      );
      assert.throws(() => readTaskIndexRows(minimalDb), /projection snapshot mismatch for task task_corrupt/u);
    } finally {
      minimalDb.close();
    }
  } finally {
    db.close();
  }
});

test("schema v42 EXPLAIN QUERY PLAN uses expression indexes for workKind, riskTier, urgency, and entity_projection execution order", () => {
  const db = openInMemoryProjectionDatabase();
  try {
    assertIndexedV42Plans(db);
  } finally {
    db.close();
  }
});

test("v41 -> v42 in-place upgrade installs expression indexes without replay and matches incremental & cold rebuild stateDigest", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ rootDir, repoId: "s3-v41-upgrade" });
    const fixture = lifecycleFixture();
    const bundles = fixture.events.map((event) => ({
      event,
      plan: taskLifecycleWritePlan(event),
      blobs: [],
    }));
    for (const bundle of bundles) eventStore.append(bundle);

    const incrementalPath = path.join(rootDir, ".harness", "cache", "incremental-v42.sqlite");
    const rebuildPath = path.join(rootDir, ".harness", "cache", "rebuild-v42.sqlite");
    const v41Path = path.join(rootDir, ".harness", "cache", "downgraded-v41.sqlite");

    // 1. Incremental apply
    const incremental = makeTaskProjection({ rootDir, projectionPath: incrementalPath, eventStore });
    for (const { event, plan } of bundles) incremental.apply(event, plan);
    const incrementalDigest = incremental.readStateDigest();
    assert.ok(incrementalDigest !== null);
    incremental.close();

    // 2. Cold rebuild — must match incremental digest (0 diff)
    const rebuilt = makeTaskProjection({ rootDir, projectionPath: rebuildPath, eventStore });
    const rebuildReceipt = rebuilt.rebuild();
    assert.equal(rebuildReceipt.stateDigest, incrementalDigest);
    rebuilt.close();

    // 3. Downgrade a copy to genuine v41 (drop the 4 v42 expression indexes and stamp schema_version = 41)
    copyFileSync(incrementalPath, v41Path);
    const legacy = new DatabaseSync(v41Path);
    try {
      for (const indexName of V42_EXPRESSION_INDEX_NAMES) legacy.exec(`DROP INDEX IF EXISTS ${indexName}`);
      legacy.prepare("UPDATE projection_meta SET schema_version = 41 WHERE singleton = 1").run();
    } finally {
      legacy.close();
    }

    // 4. Open downgraded v41 cache — must upgrade in place to v42 with zero replay
    const progressEvents: Array<{ readonly applied: number; readonly total: number }> = [];
    const logged = t.mock.method(console, "error", () => undefined);
    const upgraded = makeTaskProjection({
      rootDir,
      projectionPath: v41Path,
      eventStore,
      onValidationProgress: (progress) => progressEvents.push(progress),
    });
    try {
      assert.equal(logged.mock.callCount(), 0, "v41->v42 in-place upgrade must not discard/replay cache");
      assert.ok(progressEvents.length > 0, "v41->v42 in-place upgrade must emit validation progress");
      assert.equal(progressEvents.at(-1)!.applied, progressEvents.at(-1)!.total);
      assert.equal(
        upgraded.readStateDigest(),
        incrementalDigest,
        "v41->v42 upgraded digest must match incremental/rebuild",
      );

      const inspectDb = new DatabaseSync(v41Path, { readOnly: true });
      try {
        const meta = inspectDb.prepare("SELECT schema_version FROM projection_meta WHERE singleton = 1").get() as {
          readonly schema_version: number;
        };
        assert.equal(Number(meta.schema_version), taskProjectionSchemaVersion);
        assert.equal(taskProjectionSchemaVersion, 42);
        const presentIndexes = new Set(
          (
            inspectDb
              .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
              .all() as readonly { readonly name: string }[]
          ).map(({ name }) => name),
        );
        for (const indexName of V42_EXPRESSION_INDEX_NAMES) {
          assert.ok(presentIndexes.has(indexName), `expected v42 index ${indexName} after in-place upgrade`);
        }
        assertIndexedV42Plans(inspectDb);
      } finally {
        inspectDb.close();
      }
    } finally {
      logged.mock.restore();
      upgraded.close();
    }
    await eventStore.drain();
  });
});
