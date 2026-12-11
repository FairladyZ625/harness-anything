// harness-test-tier: contract
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { repositoryEventQueries } from "../../src/projection/repository-event-queries.ts";
import { readSqliteEventWindow } from "../../src/store/sqlite-event-window.ts";
import { TASK_INDEX_TABLES_SQL } from "../../src/projection/projection-tables.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import {
  closeQueryOnlyReader,
  withDatabase,
  withQueryOnlyDatabaseSession,
} from "../../src/projection/rebuildable-task-projection-database.ts";
import { readTaskDocumentOwner } from "../../src/projection/task-document-owner-query.ts";
import { EVENT_INDEX_TABLE_SQL, prepareQuery } from "../../src/projection/rebuildable-task-projection-sql.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const EXCEEDS_SQLITE_MAX_VARS = 35_000;

test("readScheduleOutputEvents handles >32,766 runtimeSessionIds without exceeding SQLite variable limits", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(EVENT_INDEX_TABLE_SQL);
    db.prepare(
      "INSERT INTO event_index(op_id, workspace_revision, task_id, event_schema, event_type, actor_executor_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("op-1", 7, "task-1", "task-event/v1", "task_created", "runtime-session:sess_target");

    const queries = repositoryEventQueries(
      (read) => read(db, { status: "ready", watermark: 7, sourceRevision: 7 }),
      (revisions) =>
        new Map(
          revisions.map((revision) => [
            revision,
            {
              schema: "task-event/v1",
              type: "task_created",
              workspaceRevision: revision,
            } as never,
          ]),
        ),
      (read) => read(db),
    );

    const sessionIds = Array.from({ length: EXCEEDS_SQLITE_MAX_VARS }, (_, i) =>
      i === EXCEEDS_SQLITE_MAX_VARS - 1 ? "sess_target" : `sess_${i}`,
    );
    const events = queries.readScheduleOutputEvents(sessionIds);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.workspaceRevision, 7);
  } finally {
    db.close();
  }
});

test("readSqliteEventWindow handles >32,766 matched revisions without exceeding SQLite variable limits", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE event (revision INTEGER PRIMARY KEY, digest TEXT, occurred_at TEXT, event_json TEXT)");
    const ins = db.prepare("INSERT INTO event(revision, digest, occurred_at, event_json) VALUES (?, ?, ?, ?)");
    const occurredAt = "2026-11-28T00:00:00.000Z";
    db.exec("BEGIN");
    for (let rev = 1; rev <= EXCEEDS_SQLITE_MAX_VARS; rev += 1) {
      ins.run(
        rev,
        `digest-${rev}`,
        occurredAt,
        JSON.stringify({ schema: "task-event/v1", type: "task_created", workspaceRevision: rev, occurredAt }),
      );
    }
    db.exec("COMMIT");

    const result = readSqliteEventWindow(
      "mem://unbounded-window",
      EXCEEDS_SQLITE_MAX_VARS,
      (sql, values) => db.prepare(sql).all(...values) as Record<string, never>[],
      (sql, values) => db.prepare(sql).iterate(...values) as Iterable<Record<string, never>>,
      {
        afterRevision: 0,
        after: "2026-11-27T00:00:00.000Z",
        before: "2026-11-29T00:00:00.000Z",
        limit: EXCEEDS_SQLITE_MAX_VARS,
      },
    );
    assert.equal(result.events.length, EXCEEDS_SQLITE_MAX_VARS);
    assert.equal(result.done, true);
  } finally {
    db.close();
  }
});

test("withDatabase inside an active query-only session skips redundant realpathSync across 2,000 owner lookups", () => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "ha-session-fastpath-"));
  const dbPath = path.join(tmpRoot, "cache", "task.sqlite");
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec(
      "CREATE TABLE projection_meta (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), schema_version INTEGER NOT NULL, watermark INTEGER NOT NULL, scanned_revision INTEGER NOT NULL, head_digest TEXT)",
    );
    seed.exec(TASK_INDEX_TABLES_SQL);
    seed
      .prepare(
        "INSERT INTO projection_meta(singleton, schema_version, watermark, scanned_revision, head_digest) VALUES (1, ?, 1, 1, 'd1')",
      )
      .run(taskProjectionSchemaVersion);
    const ins = seed.prepare("INSERT INTO task_package(task_id, package_path) VALUES (?, ?)");
    seed.exec("BEGIN");
    for (let i = 0; i < 2_000; i += 1) {
      const id = `task_${String(i).padStart(6, "0")}`;
      ins.run(id, `tasks/${id}-slug`);
    }
    seed.exec("COMMIT");
  } finally {
    seed.close();
  }

  const readHead = () => ({ revision: 1, eventDigest: "d1" });
  const originalRealpathNative = fs.realpathSync.native;
  let realpathCallsInsideSession = 0;
  try {
    withQueryOnlyDatabaseSession(dbPath, readHead, () => {
      fs.realpathSync.native = function countedRealpathNative(...args: Parameters<typeof fs.realpathSync.native>) {
        realpathCallsInsideSession += 1;
        return originalRealpathNative.apply(this, args);
      } as typeof fs.realpathSync.native;
      syncBuiltinESMExports();
      try {
        for (let i = 0; i < 2_000; i += 1) {
          const id = `task_${String(i).padStart(6, "0")}`;
          const owner = withDatabase(dbPath, readHead, (db) =>
            readTaskDocumentOwner(`tasks/${id}-slug/task_plan.md`, (sql) => prepareQuery(db, sql)),
          );
          assert.equal(owner, id);
        }
        assert.equal(
          realpathCallsInsideSession,
          0,
          `withDatabase must not re-run realpathSync.native inside an active query-only session (got ${realpathCallsInsideSession})`,
        );
        // Positive control: prove the spy intercepts localEventFileSystem.realpath -> realpathSync.native.
        const unnormalizedPath = `${path.dirname(dbPath)}${path.sep}.${path.sep}${path.basename(dbPath)}`;
        assert.notEqual(unnormalizedPath, dbPath);
        assert.equal(
          withDatabase(unnormalizedPath, readHead, (db) =>
            readTaskDocumentOwner("tasks/task_000000-slug/task_plan.md", (sql) => prepareQuery(db, sql)),
          ),
          "task_000000",
        );
        assert.ok(realpathCallsInsideSession >= 1, "positive control must confirm realpathSync.native spy is active");
      } finally {
        fs.realpathSync.native = originalRealpathNative;
        syncBuiltinESMExports();
      }
    });
  } finally {
    closeQueryOnlyReader(dbPath);
    removeTempRepository(tmpRoot);
  }
});
