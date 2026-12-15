// Consolidated test case bodies from packages/storage/test/store/projection-ddl-rebuild.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext, TestOptions } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, StatementSync } from "node:sqlite";
import {
  compileFactWrite,
  type FactEventDraftV1,
  factWritePlan,
} from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { listDecisionRowsPage } from "../../src/projection/decision-event-projection.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import {
  defaultLifecycleTaskProjectionPath,
  makeTaskProjection,
} from "../../src/projection/rebuildable-task-projection.ts";
import { taskCreatedAtSql } from "../../src/projection/task-query-projection.ts";
import { type CanonicalEventStore, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync-types.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import { eventAt, initRepo as initRepo__fixtureImport } from "./task-event-store.fixtures.ts";
import {
  DOC_CODEC_ID,
  DOC_POLICY_ID,
  type DocEventV1,
  docSyncWritePlan,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { memoryEventStore } from "./task-owned-entity-projection.fixtures.ts";
import { tmpdir } from "node:os";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import {
  closeQueryOnlyReader,
  pruneObsoleteVersionedProjections,
  withQueryOnlyDatabaseSession,
} from "../../src/projection/rebuildable-task-projection-database.ts";
import { legacySqliteProjectionPath, sqliteProjectionPath } from "../../src/store/sqlite-ledger-layout.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createProjectionDdlRebuildCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  let case18!: Wave15CaseFn;
  let case19!: Wave15CaseFn;
  let case20!: Wave15CaseFn;
  let meta0!: TestOptions;

  const previousProjectionSchemaVersion = 13;

  case0 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { eventStore } = tasklessFactLedger(rootDir, "workspace-census-mount", "F-CE5E0001");
      const projection = makeTaskProjection({ rootDir, eventStore });
      try {
        assert.deepEqual(projection.readWorkspaceSummary().summary.tasks, {
          lastChangedAt: null,
          total: 0,
          byStatus: {
            planned: 0,
            active: 0,
            submitted: 0,
            blocked: 0,
            in_review: 0,
            done: 0,
            cancelled: 0,
            unknown: 0,
          },
        });
      } finally {
        projection.close();
      }
    });
  };

  case1 = async (t) => {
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
  };

  case2 = async (t) => {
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
  };

  case3 = async () => {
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
        assert.equal(
          db.prepare("SELECT package_disposition FROM task_snapshot").get()?.package_disposition,
          "archived",
        );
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
  };

  // A pure index needs no replay: every owner runs CREATE INDEX IF NOT EXISTS when it opens, so a
  // current-version cache written before the index existed gains it in place.
  case4 = async () => {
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
  };

  case5 = async (t) => {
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
  };

  case6 = async () => {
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
        assert.match(
          JSON.stringify(plan),
          /SEARCH event_index USING (?:COVERING )?INDEX event_index_submission_lookup/u,
        );
        assert.doesNotMatch(JSON.stringify(plan), /SCAN |TEMP B-TREE/u);
      } finally {
        db.close();
      }
    });
  };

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
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='fact_filter'").get(),
        undefined,
      );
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

  {
    // Consolidated from packages/storage/test/store/projection-cache-continuity.test.ts

    const initRepo = initRepo__fixtureImport;

    // Schema 38 can upgrade in place. These fixtures exercise the cache discard path.
    const rebuildRequiredSchemaVersion = 37;

    case7 = async (t) => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const writer = makeTaskEventStore({ repoId: "cache-continuity", rootDir }),
          events = lifecycleFixture().events.slice(0, 3);
        let readable: CanonicalEventStore = writer;
        const eventStore: EventStreamPort = {
            readHead: () => readable.readHead(),
            readBatch: (cursor, maxItems) => readable.readBatch(cursor, maxItems),
            readContentBlob: (sha256) => readable.readContentBlob(sha256),
          },
          projection = makeTaskProjection({ rootDir, eventStore });
        for (const event of events) {
          writer.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
          projection.apply(event, taskLifecycleWritePlan(event));
        }
        projection.close();
        const schema = new DatabaseSync(projection.path);
        schema
          .prepare("UPDATE projection_meta SET schema_version = ? WHERE singleton = 1")
          .run(rebuildRequiredSchemaVersion);
        schema.close();
        const retained = readFileSync(projection.path),
          missingEvent = events[1]!;
        await writer.drain();
        const ledgerPath = sqliteLedgerPath(rootDir, 3),
          ledger = new DatabaseSync(ledgerPath);
        try {
          // The entity-ref index rows reference the event row, so the simulated corruption removes them first.
          ledger.prepare("DELETE FROM event_query_entity WHERE revision = ?").run(missingEvent.workspaceRevision);
          assert.equal(
            ledger.prepare("DELETE FROM event WHERE revision = ?").run(missingEvent.workspaceRevision).changes,
            1,
          );
        } finally {
          ledger.close();
        }
        readable = makeTaskEventStore({ repoId: "cache-continuity", rootDir, mutable: false });
        t.after(() => readable.drain());
        const logged = t.mock.method(console, "error", () => undefined);

        const rejectsGap = (error: unknown): boolean => {
          assert.equal(error instanceof Error, true);
          assert.equal((error as Error & { code?: string }).code, "invalid_store");
          assert.deepEqual(
            {
              cacheWatermark: (error as { cacheWatermark?: number }).cacheWatermark,
              cacheScannedRevision: (error as { cacheScannedRevision?: number }).cacheScannedRevision,
              eventStreamHead: (error as { eventStreamHead?: number | null }).eventStreamHead,
              missingRange: (error as { missingRange?: unknown }).missingRange,
            },
            { cacheWatermark: 3, cacheScannedRevision: 3, eventStreamHead: 3, missingRange: { from: 2, to: 2 } },
          );
          return true;
        };
        assert.throws(() => projection.rebuild(), rejectsGap);
        assert.deepEqual(readFileSync(projection.path), retained);
        assert.throws(() => makeTaskProjection({ rootDir, eventStore }), rejectsGap);
        assert.deepEqual(readFileSync(projection.path), retained);
        assert.equal(logged.mock.callCount(), 0, "a refused discard must not report that deletion started");
        t.diagnostic(
          JSON.stringify({
            case: "sqlite-event-gap",
            ledgerPath,
            removedRevision: missingEvent.workspaceRevision,
            cacheWatermark: 3,
            eventStreamHead: 3,
            missingRange: { from: 2, to: 2 },
            cacheBytesRetained: retained.byteLength,
          }),
        );
      });
    };

    case8 = async (t) => {
      t.mock.method(console, "error", () => undefined);
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const emptyStore: EventStreamPort = {
            readHead: () => null,
            readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
            readContentBlob: () => null,
          },
          oldProjection = makeTaskProjection({ rootDir, eventStore: emptyStore });
        oldProjection.catchUp();
        oldProjection.close();

        const schema = new DatabaseSync(oldProjection.path);
        schema
          .prepare(
            "UPDATE projection_meta SET schema_version = ?, watermark = ?, scanned_revision = ? WHERE singleton = 1",
          )
          .run(rebuildRequiredSchemaVersion, 513, 513);
        schema.close();

        const rows = Array.from({ length: 513 }, (_, index) => ({ workspaceRevision: index + 1 })),
          eventStore: EventStreamPort = {
            readHead: () => ({ revision: rows.length }),
            readBatch: (cursor, maxItems) => {
              const start = cursor === null ? 0 : Number(cursor),
                events = rows.slice(start, start + maxItems),
                next = start + events.length;
              return {
                sourceRevision: rows.length,
                events: events as unknown as readonly PersistedCanonicalEventV1[],
                cursor: String(next),
                done: next >= rows.length,
                accessedItems: events.length,
              };
            },
            readContentBlob: () => null,
          },
          progress: Array<{ readonly applied: number; readonly total: number }> = [];

        const currentProjection = makeTaskProjection({
          rootDir,
          eventStore,
          onValidationProgress: (value) => progress.push(value),
        });
        assert.deepEqual(progress, [
          { applied: 256, total: 513 },
          { applied: 512, total: 513 },
          { applied: 513, total: 513 },
        ]);
        currentProjection.close();
      });
    };

    meta0 = { skip: process.platform !== "win32" ? "Windows EPERM/EBUSY retry semantics" : false };
    case9 = async (t) => {
      t.mock.method(console, "error", () => undefined);
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const eventStore: EventStreamPort = {
            readHead: () => null,
            readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
            readContentBlob: () => null,
          },
          projection = makeTaskProjection({ rootDir, eventStore });
        projection.catchUp();
        const originalRemove = localRuntimeStateFileSystem.remove;
        let attempts = 0;
        t.mock.method(localRuntimeStateFileSystem, "remove", (target: string) => {
          attempts += 1;
          if (attempts === 1) throw Object.assign(new Error("transient EPERM"), { code: "EPERM" });
          if (attempts === 2) throw Object.assign(new Error("transient EBUSY"), { code: "EBUSY" });
          return originalRemove(target);
        });
        try {
          const rebuilt = projection.rebuild();
          assert.equal(rebuilt.watermark, 0);
          assert.equal(attempts, 3);
        } finally {
          projection.close();
        }
      });
    };
  }

  {
    // Consolidated from packages/storage/test/store/projection-identity-binding.test.ts

    // Two ledgers at the same revision with different content is exactly the shape a genesis replay
    // produces: the whole ledger is rewritten while the head revision stays put. A projection cache
    // scanned from one ledger must not be able to impersonate the other's cache. Opening a cache
    // against a same-revision ledger with a different head eventDigest must fail closed until an
    // explicit rebuild discards it and replays the source ledger.
    case10 = async () => {
      await withTempStoreAsync(async (rootA) => {
        await withTempStoreAsync(async (rootB) => {
          const bodyA = "# Notes\n\nLedger A generation prose.\n",
            bodyB = "# Notes\n\nLedger B generation prose.\n";
          const storeA = seedLedger(rootA, "ledger-a", bodyA),
            storeB = seedLedger(rootB, "ledger-b", bodyB);
          const projectionA = makeTaskProjection({ rootDir: rootA, eventStore: storeA });
          // Serving reads answer at the persisted cut and never write; the owner warms explicitly
          // (production does this at repo-cell open) before the first read is expected ready.
          projectionA.rebuild();
          const warmed = projectionA.readDocument("context/notes.md");
          assert.equal(warmed.status, "ready");
          assert.equal(warmed.document?.body, bodyA);
          projectionA.close();

          // Reuse ledger A's warmed cache file for ledger B: same revision (1), different content.
          const projectionBOnStaleCache = makeTaskProjection({
            rootDir: rootB,
            eventStore: storeB,
            projectionPath: projectionA.path,
          });
          assert.throws(
            () => projectionBOnStaleCache.readDocument("context/notes.md"),
            /projection cache ledger identity mismatch/iu,
          );
          const rebuiltB = projectionBOnStaleCache.rebuild();
          assert.equal(rebuiltB.watermark, 1);
          const readB = projectionBOnStaleCache.readDocument("context/notes.md");
          assert.equal(readB.status, "ready");
          assert.equal(readB.document?.body, bodyB);
          assert.equal(readB.sourceRevision, 1);
          projectionBOnStaleCache.close();

          // Swap back: the cache now carries ledger B's identity, so ledger A must rebuild it again.
          const projectionAOnStaleCache = makeTaskProjection({
            rootDir: rootA,
            eventStore: storeA,
            projectionPath: projectionA.path,
          });
          assert.throws(
            () => projectionAOnStaleCache.readDocument("context/notes.md"),
            /projection cache ledger identity mismatch/iu,
          );
          projectionAOnStaleCache.rebuild();
          const readA = projectionAOnStaleCache.readDocument("context/notes.md");
          assert.equal(readA.status, "ready");
          assert.equal(readA.document?.body, bodyA);
          assert.equal(readA.sourceRevision, 1);
        });
      });
    };

    case11 = async () => {
      await withTempStoreAsync(async (rootA) => {
        await withTempStoreAsync(async (rootB) => {
          const storeA = seedFactLedger(rootA),
            storeB = seedLedger(rootB, "relation-empty", "# Notes\n\nEmpty ledger.\n"),
            projectionA = makeTaskProjection({ rootDir: rootA, eventStore: storeA });
          projectionA.rebuild();
          assert.deepEqual(
            projectionA.readFactGraph().factAnchors.map(({ factRef }) => factRef),
            ["fact/F-12345678"],
          );
          projectionA.close();
          const projectionB = makeTaskProjection({
            rootDir: rootB,
            eventStore: storeB,
            projectionPath: projectionA.path,
          });
          assert.throws(() => projectionB.readFactGraph(), /projection cache ledger identity mismatch/iu);
          projectionB.rebuild();
          const rebuilt = projectionB.readFactGraph();
          assert.deepEqual([rebuilt.factAnchors, rebuilt.edges, rebuilt.facts], [[], [], []]);
        });
      });
    };

    case12 = async () => {
      await withTempStoreAsync(async (rootA) => {
        await withTempStoreAsync(async (rootB) => {
          const storeA = seedTaskLedger(rootA, "history-a", 6),
            storeB = seedTaskLedger(rootB, "history-b", 2),
            projectionA = makeTaskProjection({ rootDir: rootA, eventStore: storeA });
          projectionA.rebuild();
          assert.equal(projectionA.read("task-1").watermark, 6);
          projectionA.close();
          const retained = readFileSync(projectionA.path);
          assert.throws(
            () => makeTaskProjection({ rootDir: rootB, eventStore: storeB, projectionPath: projectionA.path }),
            (error: unknown) => {
              assert.equal((error as Error & { code?: string }).code, "invalid_store");
              assert.deepEqual(
                {
                  cacheWatermark: (error as { cacheWatermark?: number }).cacheWatermark,
                  eventStreamHead: (error as { eventStreamHead?: number | null }).eventStreamHead,
                  missingRange: (error as { missingRange?: unknown }).missingRange,
                },
                { cacheWatermark: 6, eventStreamHead: 2, missingRange: { from: 3, to: 6 } },
              );
              return true;
            },
          );
          assert.deepEqual(readFileSync(projectionA.path), retained);
        });
      });
    };

    // A file identity carries one schema version, so the owner verifies it when a connection opens.
    // The ledger identity follows the live source head and is still verified on every operation.
    case13 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const projection = makeTaskProjection({
          rootDir,
          eventStore: memoryEventStore(lifecycleFixture().events.slice(0, 2)),
        });
        projection.catchUp();
        const executed: string[] = [],
          { get, all } = StatementSync.prototype;
        StatementSync.prototype.get = function (this: StatementSync, ...values: SQLInputValue[]) {
          executed.push(this.sourceSQL);
          return get.apply(this, values);
        };
        StatementSync.prototype.all = function (this: StatementSync, ...values: SQLInputValue[]) {
          executed.push(this.sourceSQL);
          return all.apply(this, values);
        };
        try {
          for (let read = 0; read < 3; read += 1) assert.equal(projection.readDocument("missing.md").document, null);
        } finally {
          StatementSync.prototype.get = get;
          StatementSync.prototype.all = all;
          projection.close();
        }
        assert.equal(executed.filter((sql) => sql.includes("table_info(projection_meta)")).length, 0);
        assert.equal(executed.filter((sql) => sql.includes("head_digest FROM projection_meta")).length, 3);
      });
    };

    function seedLedger(rootDir: string, name: string, body: string): CanonicalEventStore {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Identity Test");
      git(rootDir, "config", "user.email", "identity-test@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
      const eventStore = makeTaskEventStore({ repoId: name, rootDir });
      const hash = sha256Text(body),
        base = eventStore.currentCut();
      const event: DocEventV1 = {
        schema: "doc-event/v1",
        eventId: `event-${name}`,
        workspaceRevision: 1,
        opId: `op-${name}`,
        type: "documents_written",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-08-18T00:00:00.000Z",
        payload: {
          executionId: null,
          baseLedgerSha: base,
          changes: [
            {
              path: "context/notes.md",
              baseBlobSha256: null,
              candidate: { sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown" },
              policyId: DOC_POLICY_ID,
              regionProofs: [
                {
                  regionId: "heading/notes",
                  policyId: DOC_POLICY_ID,
                  codecId: DOC_CODEC_ID,
                  baseSha256: sha256Text(""),
                  candidateSha256: hash,
                  insertBytes: Buffer.byteLength(body),
                },
              ],
            },
          ],
        },
      };
      eventStore.append({
        event,
        plan: docSyncWritePlan(event),
        blobs: [{ sha256: hash, size: Buffer.byteLength(body), mediaType: "text/markdown", body }],
      });
      return eventStore;
    }

    function seedFactLedger(rootDir: string): CanonicalEventStore {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Identity Test");
      git(rootDir, "config", "user.email", "identity-test@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
      const eventStore = makeTaskEventStore({ repoId: "relation-source", rootDir }),
        event: FactEventDraftV1 = {
          schema: "fact-event/v1",
          eventId: "event-relation-source",
          workspaceRevision: 1,
          opId: "op-relation-source",
          taskId: "task-identity",
          factId: "F-12345678",
          type: "fact_recorded",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          occurredAt: "2026-08-18T00:00:00.000Z",
          payload: {
            statement: "Identity-bound fact",
            evidenceSource: "fixture",
            observedAt: "2026-08-18T00:00:00.000Z",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
            provenance: [
              {
                runtime: "unavailable",
                sessionId: null,
                transcriptReachability: "unavailable",
                boundAt: "2026-08-18T00:00:00.000Z",
              },
            ],
          },
        },
        compiled = compileFactWrite({ event, packagePath: "tasks/task-identity-identity", currentFacts: [] });
      eventStore.append(compiled);
      return eventStore;
    }

    function seedTaskLedger(rootDir: string, name: string, count: number): CanonicalEventStore {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Identity Test");
      git(rootDir, "config", "user.email", "identity-test@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
      const store = makeTaskEventStore({ repoId: name, rootDir });
      for (const event of lifecycleFixture().events.slice(0, count))
        store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      return store;
    }

    function git(rootDir: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
  }

  {
    // Consolidated from packages/storage/test/store/projection-rebuild-progress.test.ts

    // A full rebuild used to run silent: the writer supervisor's 30s stall watchdog could not tell a
    // working-but-slow rebuild apart from a wedged worker, so large projections (ai-mbse, 37s) were
    // killed mid-rebuild. Rebuild must report per-round progress exactly like incremental catch-up.
    case14 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const { eventStore } = threeFactLedger(rootDir, "rebuild-progress");
        const bulkProgress: Array<{ readonly applied: number; readonly total: number; readonly watermark: number }> =
            [],
          bulkProjection = makeTaskProjection({
            rootDir,
            eventStore,
            catchUpLimit: 1,
            onProgress: (round) => bulkProgress.push({ ...round, total: round.total ?? -1 }),
          });
        // Offline rebuild overrides small online catchUpLimit values to bulk 4096 batches.
        const bulkReceipt = bulkProjection.rebuild();
        assert.equal(bulkReceipt.watermark, 3);
        assert.deepEqual(bulkProgress, [{ applied: 3, total: 3, watermark: 3 }]);
        bulkProjection.close();

        // When a source returns multiple batches during rebuild, progress is still emitted per round.
        const chunkedStore: EventStreamPort = {
            readHead: () => eventStore.readHead(),
            readBatch: (cursor, _maxItems) => eventStore.readBatch(cursor, 1),
            readContentBlob: (sha256) => eventStore.readContentBlob(sha256),
            verifyRevisionContinuity: (throughRevision) => eventStore.verifyRevisionContinuity(throughRevision),
          },
          progress: Array<{ readonly applied: number; readonly total: number; readonly watermark: number }> = [],
          projection = makeTaskProjection({
            rootDir,
            eventStore: chunkedStore,
            catchUpLimit: 1,
            onProgress: (round) => progress.push({ ...round, total: round.total ?? -1 }),
          });
        const receipt = projection.rebuild();
        assert.equal(receipt.watermark, 3);
        assert.deepEqual(progress, [
          { applied: 1, total: 3, watermark: 1 },
          { applied: 2, total: 3, watermark: 2 },
          { applied: 3, total: 3, watermark: 3 },
        ]);
        projection.close();
      });
    };

    case15 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const { eventStore } = threeFactLedger(rootDir, "rebuild-quiet");
        const projection = makeTaskProjection({ rootDir, eventStore, catchUpLimit: 1 });
        assert.equal(projection.rebuild().watermark, 3);
        projection.close();
      });
    };

    case16 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const template = lifecycleFixture().events[0]!;
        if (template.type !== "task_created") throw new Error("lifecycle fixture must begin with task_created");
        const count = 130,
          events: PersistedCanonicalEventV1[] = Array.from({ length: count }, (_, index) => {
            const revision = index + 1,
              taskId = `equivalent-catch-up-${revision}`;
            return {
              ...template,
              eventId: `equivalent-event-${revision}`,
              opId: `equivalent-op-${revision}`,
              taskId,
              workspaceRevision: revision,
              payload: { ...template.payload, task: { ...template.payload.task, taskId, pinned: revision === 1 } },
            };
          }),
          fact = compileFactWrite({
            event: {
              schema: "fact-event/v1",
              eventId: "equivalent-fact-event",
              workspaceRevision: count + 1,
              opId: "equivalent-fact-op",
              taskId: "equivalent-catch-up-1",
              factId: "F-11223344",
              type: "fact_recorded",
              actor: { principal: { personId: "projection-rebuild-test" }, executor: null },
              source: "local",
              occurredAt: "2026-08-28T00:00:00.000Z",
              payload: {
                statement: "A fact replay keeps its persisted bytes.",
                evidenceSource: "projection replay equivalence fixture",
                observedAt: "2026-08-28T00:00:00.000Z",
                confidence: "high",
                memoryClass: "semantic",
                memoryTags: [],
                provenance: [
                  {
                    runtime: "codex",
                    sessionId: "projection-rebuild-progress",
                    transcriptReachability: "by_session_id",
                    boundAt: "2026-08-28T00:00:00.000Z",
                  },
                ],
              },
            },
          }),
          blobBySha = new Map(fact.blobs.map((blob) => [blob.sha256, new TextEncoder().encode(blob.body)]));
        events.push(fact.event);
        const amendedTaskId = "equivalent-catch-up-1",
          amendedTask = { ...template.payload.task, taskId: amendedTaskId, pinned: true };
        for (let index = 0; index < 70; index += 1) {
          const revision = events.length + 1;
          if (index === 35) {
            const interruptTaskId = "equivalent-interrupt-task";
            events.push({
              ...template,
              eventId: `equivalent-interrupt-event-${revision}`,
              opId: `equivalent-interrupt-op-${revision}`,
              taskId: interruptTaskId,
              workspaceRevision: revision,
              payload: { ...template.payload, task: { ...template.payload.task, taskId: interruptTaskId } },
            });
            continue;
          }
          const title = `Equivalent title revision ${revision}`;
          events.push({
            ...template,
            eventId: `equivalent-amend-event-${revision}`,
            opId: `equivalent-amend-op-${revision}`,
            taskId: amendedTaskId,
            workspaceRevision: revision,
            type: "task_amended",
            occurredAt: new Date(Date.UTC(2026, 7, 28, 0, index)).toISOString(),
            payload: {
              task: { ...amendedTask, title },
              mutation: { command: "amend", reason: title, fields: ["title"] },
              documentClaims: [],
            },
          } as PersistedCanonicalEventV1);
        }
        const eventCount = events.length,
          eventStore: EventStreamPort = {
            readHead: () => ({ revision: eventCount, eventDigest: `sha256:${"b".repeat(64)}` }),
            readBatch: (cursor, maxItems) => {
              const start = cursor === null ? 0 : Number(cursor),
                batch = events.slice(start, start + maxItems),
                end = start + batch.length;
              return {
                sourceRevision: eventCount,
                events: batch,
                cursor: end >= eventCount ? null : String(end),
                done: end >= eventCount,
                accessedItems: batch.length,
                prefetchContent: (replay) =>
                  new Map(
                    replay.flatMap((event) => {
                      const sha256 = event.schema === "fact-event/v1" ? event.payload.factsDocumentClaim?.sha256 : null,
                        bytes = sha256 === null || sha256 === undefined ? undefined : blobBySha.get(sha256);
                      return sha256 !== null && sha256 !== undefined && bytes !== undefined
                        ? [[sha256, bytes] as const]
                        : [];
                    }),
                  ),
              };
            },
            readContentBlob: (sha256) => blobBySha.get(sha256) ?? null,
          },
          batched = makeTaskProjection({ rootDir, eventStore, catchUpLimit: 32 }),
          eventAtATime = makeTaskProjection({
            rootDir,
            eventStore,
            projectionPath: path.join(rootDir, ".harness/cache/event-at-a-time.sqlite"),
          });

        const receipt = batched.catchUp!();
        for (const event of events)
          eventAtATime.apply(
            event,
            event.schema === "fact-event/v1" ? factWritePlan(event) : taskLifecycleWritePlan(event as never),
          );
        eventAtATime.catchUp!();
        assert.equal(receipt.watermark, eventCount);
        assert.equal(receipt.metrics.maxBatchItems, 32);
        assert.equal(batched.readStateDigest(), eventAtATime.readStateDigest());
        assert.deepEqual(batched.listPinnedEntities(), eventAtATime.listPinnedEntities());
        assert.ok(batched.listPinnedEntities().some((row) => row.entityRef === `task/${amendedTaskId}`));
        assert.equal(JSON.stringify(batched.searchFacts({})), JSON.stringify(eventAtATime.searchFacts({})));
        batched.close();
        eventAtATime.close();
      });
    };

    function threeFactLedger(rootDir: string, repoId: string) {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId, rootDir });
      (["F-A1B2C3D4", "F-11223344", "F-DEADBEEF"] as const).forEach((factId, index) => {
        const event: FactEventDraftV1 = {
          schema: "fact-event/v1",
          eventId: `event-${factId}`,
          workspaceRevision: index + 1,
          opId: `op-${factId}`,
          factId,
          type: "fact_recorded",
          actor: { principal: { personId: "projection-rebuild-test" }, executor: null },
          source: "local",
          occurredAt: "2026-08-28T00:00:00.000Z",
          payload: {
            statement: `Rebuild progress fixture fact ${index + 1}.`,
            evidenceSource: "projection rebuild progress fixture",
            observedAt: "2026-08-28T00:00:00.000Z",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
            provenance: [
              {
                runtime: "codex",
                sessionId: "projection-rebuild-progress",
                transcriptReachability: "by_session_id",
                boundAt: "2026-08-28T00:00:00.000Z",
              },
            ],
          },
        };
        eventStore.append(compileFactWrite({ event }));
      });
      return {
        projectionPath: path.join(rootDir, ".harness/cache/task.sqlite"),
        eventStore,
      };
    }

    function initRepo(rootDir: string): void {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Projection Rebuild Test");
      git(rootDir, "config", "user.email", "projection-rebuild@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
    }

    function git(rootDir: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
  }

  {
    // Consolidated from packages/storage/test/store/versioned-projection-rollback.integration.test.ts

    const initRepo = initRepo__fixtureImport;

    const repoId = "versioned-projection-rollback";
    const fence = { repoId, holder: "writer", epoch: 1 };

    function appendEvents(rootDir: string, fromRevision: number, toRevision: number): void {
      const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
      try {
        for (let revision = fromRevision; revision <= toRevision; revision += 1) {
          const event = eventAt(revision),
            eventJson = serializePersistedCanonicalEvent(event);
          store.appendCommand({
            fence,
            intent: {
              opId: event.opId,
              intentDigest: `sha256:${sha256Text(eventJson)}`,
              summary: event.type,
            },
            events: [event],
          });
        }
      } finally {
        store.close();
      }
    }

    function readLedgerCutAndCount(rootDir: string): {
      readonly eventCount: number;
      readonly revision: number;
      readonly headDigest: string;
    } {
      const db = new DatabaseSync(sqliteLedgerPath(rootDir, 3), { readOnly: true });
      try {
        const revision = Number(
          (db.prepare("SELECT revision FROM ledger_meta WHERE singleton=1").get() as { readonly revision: number })
            .revision,
        );
        const eventCount = Number(
          (db.prepare("SELECT COUNT(*) AS count FROM event").get() as { readonly count: number }).count,
        );
        const headRow =
          revision === 0
            ? undefined
            : (db.prepare("SELECT revision, op_id, digest FROM event WHERE revision=?").get(revision) as {
                readonly revision: number;
                readonly op_id: string;
                readonly digest: string;
              });
        const cut = canonicalLedgerCut(
          repoId,
          headRow
            ? {
                revision: Number(headRow.revision),
                opId: String(headRow.op_id),
                eventDigest: String(headRow.digest) as `sha256:${string}`,
              }
            : null,
        );
        return { eventCount, revision: cut.revision, headDigest: cut.headDigest };
      } finally {
        db.close();
      }
    }

    case17 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-legacy-projection-seed-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
      appendEvents(rootDir, 1, 5);

      const legacyPath = legacySqliteProjectionPath(rootDir),
        versionedPath = defaultLifecycleTaskProjectionPath(rootDir);
      assert.equal(versionedPath, sqliteProjectionPath(rootDir, taskProjectionSchemaVersion));

      // Build an existing unversioned legacy cache/task.sqlite at the current schema version.
      const seedStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        legacyProjection = makeTaskProjection({ rootDir, projectionPath: legacyPath, eventStore: seedStore });
      try {
        assert.equal(legacyProjection.catchUp?.().watermark, 5);
      } finally {
        legacyProjection.close();
        await seedStore.drain();
      }
      assert.equal(existsSync(legacyPath), true);
      assert.equal(existsSync(versionedPath), false);

      // Opening default versioned projection smoothly clones legacy task.sqlite without replaying from 0.
      const store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        versionedProjection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        assert.equal(versionedProjection.path, versionedPath);
        assert.equal(existsSync(versionedPath), true);
        assert.equal(
          existsSync(legacyPath),
          true,
          "legacy task.sqlite must remain untouched on disk for rollback safety",
        );
        const caught = versionedProjection.catchUp?.();
        assert.equal(caught?.watermark, 5);
        assert.equal(
          caught?.metrics.reducedItems,
          0,
          "seeded versioned projection must not replay already-indexed events",
        );
      } finally {
        versionedProjection.close();
        await store.drain();
      }
    };

    case18 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-rollback-coexisting-vnext-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
      appendEvents(rootDir, 1, 10);

      const vNPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion),
        vNextPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion + 1);

      // Step 1: vN binary materializes cache/task.vN.sqlite through revision 10.
      const initialStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        initialProjection = makeTaskProjection({ rootDir, eventStore: initialStore });
      try {
        assert.equal(initialProjection.catchUp?.().watermark, 10);
      } finally {
        initialProjection.close();
        await initialStore.drain();
      }

      // Step 2: Simulate upgrade to v(N+1): append 20 events (revisions 11..30) and create task.v(N+1).sqlite.
      appendEvents(rootDir, 11, 30);
      const expectedCut = readLedgerCutAndCount(rootDir);
      assert.equal(expectedCut.eventCount, 30);
      assert.equal(expectedCut.revision, 30);

      copyFileSync(vNPath, vNextPath);
      const vNextDb = new DatabaseSync(vNextPath);
      try {
        vNextDb
          .prepare("UPDATE projection_meta SET schema_version=?, watermark=30, scanned_revision=30 WHERE singleton=1")
          .run(taskProjectionSchemaVersion + 1);
      } finally {
        vNextDb.close();
      }

      // Step 3: Roll back to vN binary while v(N+1) projection coexists on disk.
      const ledgerStore = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
      try {
        assert.equal(ledgerStore.revision(), 30);
      } finally {
        ledgerStore.close();
      }

      const rollbackStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        rollbackProjection = makeTaskProjection({ rootDir, eventStore: rollbackStore });
      try {
        assert.equal(rollbackProjection.path, vNPath);
        const caught = rollbackProjection.catchUp?.();
        assert.equal(caught?.watermark, 30);
        assert.equal(caught?.metrics.reducedItems, 20, "vN must incrementally catch up only the 20 new L1 events");
      } finally {
        rollbackProjection.close();
        await rollbackStore.drain();
      }

      // Verify v(N+1) was preserved untouched and L1 cut & event count are 100% invariant.
      assert.equal(existsSync(vNextPath), true, "v(N+1) projection must stay intact for re-upgrade or inspection");
      const vNextAfter = new DatabaseSync(vNextPath, { readOnly: true });
      try {
        const schemaRow = vNextAfter.prepare("SELECT schema_version FROM projection_meta WHERE singleton=1").get() as {
          readonly schema_version: number;
        };
        assert.equal(Number(schemaRow.schema_version), taskProjectionSchemaVersion + 1);
      } finally {
        vNextAfter.close();
      }
      const actualCut = readLedgerCutAndCount(rootDir);
      assert.deepEqual(actualCut, expectedCut, "L1 event count and canonicalLedgerCut must remain 100% unchanged");
    };

    case19 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-rollback-truncated-l1-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
      appendEvents(rootDir, 1, 5);

      const ledgerPath = sqliteLedgerPath(rootDir, 3),
        savedRev5Ledger = path.join(rootDir, "rev5-ledger.sqlite");
      copyFileSync(ledgerPath, savedRev5Ledger);

      const vNPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion),
        vNextPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion + 1),
        store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        assert.equal(projection.catchUp?.().watermark, 5);
      } finally {
        projection.close();
        await store.drain();
      }

      // v(N+1) recorded coverage through revision 12, but L1 is truncated back to revision 5.
      copyFileSync(vNPath, vNextPath);
      const vNextDb = new DatabaseSync(vNextPath);
      try {
        vNextDb
          .prepare("UPDATE projection_meta SET schema_version=?, watermark=12, scanned_revision=12 WHERE singleton=1")
          .run(taskProjectionSchemaVersion + 1);
      } finally {
        vNextDb.close();
      }
      for (const sidecar of [`${ledgerPath}-wal`, `${ledgerPath}-shm`]) if (existsSync(sidecar)) unlinkSync(sidecar);
      copyFileSync(savedRev5Ledger, ledgerPath);

      assert.throws(
        () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_store" &&
          /revisions 6-12 are not continuously readable/u.test(error.message),
        "v(N+1) sibling proving missing L1 revisions must still fail closed with invalid_store",
      );
    };

    case20 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-versioned-projection-retention-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
      appendEvents(rootDir, 1, 3);

      const vN = taskProjectionSchemaVersion,
        vNPath = sqliteProjectionPath(rootDir, vN),
        vPrevPath = sqliteProjectionPath(rootDir, vN - 1),
        vNextPath = sqliteProjectionPath(rootDir, vN + 1),
        vOldFreePath = sqliteProjectionPath(rootDir, vN - 2),
        vOldHeldPath = sqliteProjectionPath(rootDir, vN - 3),
        legacyPath = legacySqliteProjectionPath(rootDir);

      const store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        assert.equal(projection.catchUp?.().watermark, 3);
      } finally {
        projection.close();
        await store.drain();
      }

      for (const target of [vPrevPath, vNextPath, vOldFreePath, vOldHeldPath, legacyPath]) {
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(vNPath, target);
      }

      // Open an in-process read-only session cache on v(N-3) to simulate an active reader handle.
      withQueryOnlyDatabaseSession(
        vOldHeldPath,
        () => null,
        (db) => {
          db.prepare("SELECT 1").get();
        },
      );

      const firstPrune = pruneObsoleteVersionedProjections(vNPath);
      assert.deepEqual(firstPrune, [vOldFreePath]);
      assert.equal(existsSync(vOldFreePath), false, "unlocked <= N-2 projection must be pruned");
      assert.equal(existsSync(vOldHeldPath), true, "projection with open handle must be skipped without EBUSY/EPERM");
      assert.equal(existsSync(vNPath), true, "current version N must be retained");
      assert.equal(existsSync(vPrevPath), true, "previous version N-1 must be retained");
      assert.equal(existsSync(vNextPath), true, "future version N+1 must be retained");
      assert.equal(existsSync(legacyPath), true, "legacy task.sqlite must be retained");

      // Once the handle is closed, pruning safely reclaims v(N-3).
      closeQueryOnlyReader(vOldHeldPath);
      const secondPrune = pruneObsoleteVersionedProjections(vNPath);
      assert.deepEqual(secondPrune, [vOldHeldPath]);
      assert.equal(existsSync(vOldHeldPath), false);
    };
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
    case19,
    case20,
    meta0,
  };
}
