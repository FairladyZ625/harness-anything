// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { compileFactWrite, type FactEventDraftV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { listDecisionRowsPage } from "../../src/projection/decision-event-projection.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import {
  defaultLifecycleTaskProjectionPath,
  makeTaskProjection,
} from "../../src/projection/rebuildable-task-projection.ts";
import { taskCreatedAtSql } from "../../src/projection/task-query-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { withTempStoreAsync } from "./helpers.ts";

const previousProjectionSchemaVersion = 13;

test("ordinary projection mount installs the workspace census before summary reads", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const { eventStore } = tasklessFactLedger(rootDir, "workspace-census-mount", "F-CE5E0001");
    const projection = makeTaskProjection({ rootDir, eventStore });
    try {
      assert.deepEqual(projection.readWorkspaceSummary().summary.tasks, {
        lastChangedAt: null,
        total: 0,
        byStatus: { planned: 0, active: 0, submitted: 0, blocked: 0, in_review: 0, done: 0, cancelled: 0, unknown: 0 },
      });
    } finally {
      projection.close();
    }
  });
});

test("a projection schema bump discards pre-first-class Fact DDL before replay", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    const { projectionPath, eventStore } = tasklessFactLedger(rootDir, "automatic-ddl-rebuild", "F-ABE050B5");
    writeLegacyFactProjection(projectionPath, previousProjectionSchemaVersion);
    const logged = t.mock.method(console, "error", (line: string) => {
      assert.equal(existsSync(projectionPath), true, "report the old cache before removing it");
      return JSON.parse(line);
    });

    const projection = makeTaskProjection({ rootDir, eventStore });
    assert.equal(logged.mock.callCount(), 1);
    assert.deepEqual(logged.mock.calls[0]!.result, {
      event: "projection_discard_started",
      reason: "schema_mismatch",
      projectionPath,
      schemaVersion: previousProjectionSchemaVersion,
      supportedSchemaVersion: taskProjectionSchemaVersion,
      watermark: 0,
      scannedRevision: 0,
      eventStreamHead: 1,
    });
    projection.catchUp();
    assert.equal(projection.searchFacts({ query: "standalone" }).facts[0]?.factId, "F-ABE050B5");
    projection.close();
    assertCurrentFactSchema(projectionPath);
  });
});

test("explicit projection rebuild replaces stale DDL even when its version claims to be current", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    const { projectionPath, eventStore } = tasklessFactLedger(rootDir, "explicit-ddl-rebuild", "F-C01DB01D");
    writeLegacyFactProjection(projectionPath, taskProjectionSchemaVersion);

    const projection = makeTaskProjection({ rootDir, eventStore });
    const logged = t.mock.method(console, "error", (line: string) => {
      assert.equal(existsSync(projectionPath), true, "report the old cache before removing it");
      return JSON.parse(line);
    });
    const rebuilt = projection.rebuild();
    assert.equal(logged.mock.callCount(), 1);
    assert.deepEqual(logged.mock.calls[0]!.result, {
      event: "projection_discard_started",
      reason: "explicit_rebuild",
      projectionPath,
      schemaVersion: taskProjectionSchemaVersion,
      supportedSchemaVersion: taskProjectionSchemaVersion,
      watermark: 0,
      scannedRevision: 0,
      eventStreamHead: 1,
    });
    assert.equal(rebuilt.watermark, 1);
    assert.equal(projection.searchFacts({ query: "standalone" }).facts[0]?.factId, "F-C01DB01D");
    projection.rebuild();
    assert.equal(logged.mock.callCount(), 2);
    assert.deepEqual(logged.mock.calls[1]!.result, {
      ...logged.mock.calls[0]!.result,
      watermark: 1,
      scannedRevision: 1,
    });
    projection.close();
    assertCurrentFactSchema(projectionPath);
  });
});

test("previous projection DDL is replaced on reopen and hot reads use their indexes", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const { projectionPath, eventStore } = tasklessFactLedger(rootDir, "hot-index-rebuild", "F-0123ABCD");
    const original = makeTaskProjection({ rootDir, eventStore });
    original.catchUp();
    original.close();
    const stale = new DatabaseSync(projectionPath);
    stale.exec(`DROP INDEX lease_cas_execution;
      DROP INDEX task_snapshot_active_status;
      DROP INDEX task_snapshot_active_package;
      DROP INDEX task_snapshot_active_latest;
      DROP TRIGGER workspace_census_insert;
      DROP TRIGGER workspace_census_delete;
      DROP TRIGGER workspace_census_update_remove;
      DROP TRIGGER workspace_census_update_add;
      DROP INDEX legacy_block;
      DROP INDEX plain_block;
      DROP INDEX decision_state_legacy_page;
      DROP INDEX decision_state_plain_page;
      ALTER TABLE lease_cas DROP COLUMN execution_id;
      ALTER TABLE task_snapshot DROP COLUMN package_disposition;
      ALTER TABLE decision DROP COLUMN decision_sort_key;
      UPDATE projection_meta SET schema_version = ${taskProjectionSchemaVersion - 1}`);
    stale.close();
    const projection = makeTaskProjection({ rootDir, eventStore });
    projection.catchUp();
    assert.equal(projection.searchFacts({ query: "standalone" }).facts[0]?.factId, "F-0123ABCD");
    const statements: string[] = [],
      prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql: string) {
      statements.push(sql);
      return prepare.call(this, sql);
    };
    try {
      assert.equal(projection.currentLeaseForExecution("missing"), null);
      assert.equal(projection.readRuntimeDispatch("missing"), null);
      assert.deepEqual(projection.readRuntimeDispatchesBySession("missing"), []);
      assert.deepEqual(projection.readRuntimeSessionEvents("missing", 0, 10), []);
      assert.deepEqual(projection.readScheduleEvents("missing").events, []);
      assert.deepEqual(projection.readScheduleEvents().events, []);
      assert.deepEqual(projection.readScheduleOutputEvents(["missing"]), []);
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      projection.close();
    }
    const db = new DatabaseSync(projectionPath);
    try {
      const decisionColumns = db.prepare("PRAGMA table_info(decision)").all() as unknown as readonly {
          readonly name: string;
          readonly type: string;
        }[],
        legacyNumber = decisionColumns.find(({ name }) => name === "legacy_number"),
        decisionSortKey = decisionColumns.find(({ name }) => name === "decision_sort_key");
      assert.equal(legacyNumber?.type, "INTEGER");
      assert.equal(decisionSortKey?.type, "TEXT");
      const decisionIndexes = db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type='index' AND name IN ('legacy_block', 'plain_block') ORDER BY name",
        )
        .all() as unknown as readonly { readonly name: string; readonly sql: string }[];
      assert.deepEqual(
        decisionIndexes.map(({ name }) => name),
        ["legacy_block", "plain_block"],
      );
      assert.match(decisionIndexes[0]!.sql, /legacy_number, decision_sort_key, decision_id/u);
      assert.match(decisionIndexes[1]!.sql, /decision_sort_key, decision_id/u);
      assert.match(decisionIndexes[0]!.sql, /WHERE legacy_number IS NOT NULL/u);
      assert.match(decisionIndexes[1]!.sql, /WHERE legacy_number IS NULL/u);
      for (const [part, args, expected] of [
        ["FROM lease_cas WHERE execution_id", ["missing"], "lease_cas_execution"],
        [
          "event_type = 'runtime_dispatch_requested' AND runtime_session_id",
          ["missing"],
          "event_index_runtime_session",
        ],
        ["WHERE workspace_revision > ? AND event_schema", [0, "missing", 10], "event_index_runtime_session"],
        ["'schedule-event/v1' AND entity_id", ["missing"], "event_index_schedule_entity"],
        ["'schedule-event/v1' ORDER BY", [], "event_index_schedule_events"],
        ["actor_executor_id", ["runtime-session:missing"], "event_index_actor_executor"],
      ] as const) {
        const sql = statements.find((statement) => statement.includes(part));
        assert.ok(sql, part);
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...args)
          .map((row) => String(row.detail))
          .join("\n");
        assert.ok(plan.includes(expected), plan);
        assert.doesNotMatch(plan, /USE TEMP B-TREE|SCAN event_index(?:\n|$)|SCAN lease_cas(?:\n|$)/u);
      }
      db.prepare("INSERT INTO lease_cas(task_id, lease_json) VALUES (?, ?)").run(
        "task-fixture",
        JSON.stringify({ executionId: "first" }),
      );
      db.prepare("UPDATE lease_cas SET lease_json = ? WHERE task_id = ?").run(
        JSON.stringify({ executionId: "second" }),
        "task-fixture",
      );
      assert.equal(db.prepare("SELECT execution_id FROM lease_cas").get()?.execution_id, "second");
      db.prepare("INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json) VALUES (?, ?, ?)").run(
        "task-fixture",
        1,
        JSON.stringify({ task: { packageDisposition: "archived", pinned: false } }),
      );
      assert.equal(db.prepare("SELECT package_disposition FROM task_snapshot").get()?.package_disposition, "archived");
    } finally {
      db.close();
    }
    const rebuiltDb = new DatabaseSync(projectionPath, { readOnly: true });
    try {
      assert.deepEqual(listDecisionRowsPage(rebuiltDb, { limit: 1 }).rows, []);
    } finally {
      rebuiltDb.close();
    }
  });
});

// A pure index needs no replay: every owner runs CREATE INDEX IF NOT EXISTS when it opens, so a
// current-version cache written before the index existed gains it in place.
test("an owner adds the relation owner index to a current-version cache in place", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const { projectionPath, eventStore } = tasklessFactLedger(rootDir, "owner-index", "F-0A1B2C3D");
    const projection = makeTaskProjection({ rootDir, eventStore });
    projection.catchUp();
    projection.close();
    const indexed = (db: DatabaseSync) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='relation_edge_owner'").get() !== undefined;
    const stale = new DatabaseSync(projectionPath);
    try {
      stale.exec("DROP INDEX relation_edge_owner");
      assert.equal(indexed(stale), false);
    } finally {
      stale.close();
    }
    const reopened = makeTaskProjection({ rootDir, eventStore });
    assert.equal(reopened.searchFacts({ query: "standalone" }).facts[0]?.factId, "F-0A1B2C3D");
    reopened.close();
    const current = new DatabaseSync(projectionPath, { readOnly: true });
    try {
      assert.equal(indexed(current), true);
    } finally {
      current.close();
    }
  });
});

test("a cache built before the task-list event indexes gains them in place without a replay", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "task-list-index", rootDir }),
      events = lifecycleFixture().events,
      projection = makeTaskProjection({ rootDir, eventStore });
    for (const event of events) {
      const plan = taskLifecycleWritePlan(event);
      eventStore.append({ event, plan, blobs: [] });
      projection.apply(event, plan);
    }
    projection.close();
    const indexed = (db: DatabaseSync, name: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;
    // A cache written before this change carries neither index. Dropping them models that cache;
    // the schema version stays current, so reopening must not discard or replay anything.
    const stale = new DatabaseSync(projection.path);
    try {
      stale.exec("DROP INDEX IF EXISTS event_index_task_created; DROP INDEX IF EXISTS event_index_task_completed");
      assert.equal(indexed(stale, "event_index_task_created"), false);
      assert.equal(indexed(stale, "event_index_task_completed"), false);
    } finally {
      stale.close();
    }
    const logged = t.mock.method(console, "error", () => undefined),
      reopened = makeTaskProjection({ rootDir, eventStore });
    try {
      reopened.catchUp();
      assert.equal(reopened.list({ limit: 5 }).rows.length > 0, true);
      assert.equal(logged.mock.callCount(), 0, "an index-only addition must not discard and replay the cache");
    } finally {
      reopened.close();
    }
    const current = new DatabaseSync(projection.path, { readOnly: true });
    try {
      assert.equal(indexed(current, "event_index_task_created"), true);
      assert.equal(indexed(current, "event_index_task_completed"), true);
      // The derive-time reads must ride the revision-ordered indexes, not sort a task's history.
      const plan = current
        .prepare(`EXPLAIN QUERY PLAN SELECT ${taskCreatedAtSql("task_snapshot.task_id")} FROM task_snapshot`)
        .all()
        .map((row) => (row as { readonly detail: string }).detail)
        .join("\n");
      assert.match(plan, /USING (?:COVERING )?INDEX event_index_task_created/u);
      assert.doesNotMatch(plan, /USE TEMP B-TREE/u);
    } finally {
      current.close();
    }
  });
});

test("submission lookup survives later lifecycle events and adds its point-read index to an existing cache", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "submission-index", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      events = lifecycleFixture().events;
    for (const event of events) {
      const plan = taskLifecycleWritePlan(event);
      eventStore.append({ event, plan, blobs: [] });
      projection.apply(event, plan);
    }
    const submitted = events.find((event) => event.type === "execution_submitted")!;
    assert.equal(projection.readTaskSubmissionOperation("task-1", "execution-1"), submitted.opId);
    assert.equal(projection.readTaskSubmissionOperation("task-1", "missing"), null);
    assert.equal(projection.readTaskSubmissionOperation("missing", "execution-1"), null);
    projection.close();
    const stale = new DatabaseSync(projection.path);
    stale.exec("DROP INDEX event_index_submission_lookup");
    stale.close();
    const reopened = makeTaskProjection({ rootDir, eventStore });
    let lookupSql = "";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql: string) {
      if (sql.startsWith("SELECT op_id FROM event_index")) lookupSql = sql;
      return prepare.call(this, sql);
    };
    try {
      assert.equal(reopened.readTaskSubmissionOperation("task-1", "execution-1"), submitted.opId);
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      reopened.close();
    }
    assert.ok(lookupSql, "capture the actual production lookup");
    const db = new DatabaseSync(projection.path, { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${lookupSql}`).all("task-1", "execution-1");
      assert.match(JSON.stringify(plan), /SEARCH event_index USING (?:COVERING )?INDEX event_index_submission_lookup/u);
      assert.doesNotMatch(JSON.stringify(plan), /SCAN |TEMP B-TREE/u);
    } finally {
      db.close();
    }
  });
});

function tasklessFactLedger(rootDir: string, repoId: string, factId: string) {
  initRepo(rootDir);
  const eventStore = makeTaskEventStore({ repoId, rootDir }),
    event: FactEventDraftV1 = {
      schema: "fact-event/v1",
      eventId: `event-${factId}`,
      workspaceRevision: 1,
      opId: `op-${factId}`,
      factId,
      type: "fact_recorded",
      actor: { principal: { personId: "projection-ddl-test" }, executor: null },
      source: "local",
      occurredAt: "2026-08-28T00:00:00.000Z",
      payload: {
        statement: "A standalone observation exercises the current Fact schema.",
        evidenceSource: "projection DDL regression fixture",
        observedAt: "2026-08-28T00:00:00.000Z",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: [],
        provenance: [
          {
            runtime: "codex",
            sessionId: "projection-ddl-rebuild",
            transcriptReachability: "by_session_id",
            boundAt: "2026-08-28T00:00:00.000Z",
          },
        ],
      },
    };
  eventStore.append(compileFactWrite({ event }));
  return { eventStore, projectionPath: defaultLifecycleTaskProjectionPath(rootDir) };
}

function writeLegacyFactProjection(projectionPath: string, schemaVersion: number): void {
  mkdirSync(path.dirname(projectionPath), { recursive: true });
  const db = new DatabaseSync(projectionPath);
  try {
    db.exec(`
      CREATE TABLE projection_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL,
        watermark INTEGER NOT NULL, scan_cursor TEXT, scanned_revision INTEGER NOT NULL,
        head_digest TEXT, state_digest TEXT, squad_run_ready INTEGER NOT NULL CHECK(squad_run_ready IN (0, 1))
      );
      INSERT INTO projection_meta VALUES (1, ${schemaVersion}, 0, NULL, 0, NULL, NULL, 0);
      CREATE TABLE fact (
        task_id TEXT NOT NULL, fact_id TEXT NOT NULL, ref TEXT NOT NULL UNIQUE,
        statement TEXT NOT NULL, evidence_source TEXT NOT NULL, observed_at TEXT NOT NULL,
        confidence TEXT NOT NULL, memory_class TEXT NOT NULL, op_id TEXT NOT NULL UNIQUE,
        workspace_revision INTEGER NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY(task_id, fact_id)
      );
      CREATE VIRTUAL TABLE fact_fts USING fts5(
        task_id UNINDEXED, fact_id UNINDEXED, statement, evidence_source,
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE INDEX fact_filter ON fact(task_id, confidence, memory_class, observed_at);
    `);
  } finally {
    db.close();
  }
}

function assertCurrentFactSchema(projectionPath: string): void {
  const db = new DatabaseSync(projectionPath, { readOnly: true });
  try {
    const factColumns = db.prepare("PRAGMA table_info(fact)").all() as unknown as readonly {
        readonly name: string;
        readonly notnull: number;
        readonly pk: number;
      }[],
      ftsColumns = db.prepare("PRAGMA table_info(fact_fts)").all() as unknown as readonly {
        readonly name: string;
      }[];
    assert.deepEqual(
      factColumns
        .filter(({ name }) => name === "task_id" || name === "fact_id")
        .map(({ name, notnull, pk }) => ({
          name,
          notnull,
          pk,
        })),
      [
        { name: "task_id", notnull: 0, pk: 0 },
        { name: "fact_id", notnull: 1, pk: 1 },
      ],
    );
    assert.deepEqual(
      ftsColumns.map(({ name }) => name),
      ["fact_id", "statement", "evidence_source"],
    );
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='fact_filter'").get(), undefined);
  } finally {
    db.close();
  }
}

function initRepo(rootDir: string): void {
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "Projection DDL Test");
  git(rootDir, "config", "user.email", "projection-ddl@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
}

function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
