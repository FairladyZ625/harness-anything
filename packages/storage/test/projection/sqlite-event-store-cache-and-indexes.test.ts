// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("sqlite-event-store adds Expand-Only VIRTUAL scalar columns & indexes without mutating event_json", () => {
  const dir = makeTempDir("ha-sqlite-scalar-idx-");
  try {
    const dbPath = path.join(dir, "ledger.sqlite");
    const repoId = "repo-scalar-idx";
    const store = openSqliteEventStore({ databasePath: dbPath, repoId, generation: 3 });
    const fence = { repoId, holder: "worker-test", epoch: 1 };
    store.claimWriter(fence);

    const fixture = lifecycleFixture({
      taskId: "task_scalar_1",
      executionId: "exec_scalar_1",
      reviewId: "rev_scalar_1",
      complete: true,
    });
    const expectedRaw: { revision: number; eventJson: string; digest: string }[] = [];
    for (const [idx, event] of fixture.events.entries()) {
      const revision = idx + 1;
      const persisted = { ...event, workspaceRevision: revision };
      const eventJson = serializePersistedCanonicalEvent(persisted);
      expectedRaw.push({ revision, eventJson, digest: `sha256:${sha256Text(eventJson)}` });
      store.appendCommand({
        fence,
        intent: {
          opId: persisted.opId,
          intentDigest: `sha256:${sha256Text(eventJson)}`,
          summary: persisted.type,
        },
        events: [persisted],
      });
    }

    // Exercise hot cached lookup paths repeatedly (statement cache hit path).
    const firstEvent = fixture.events[0]!;
    for (let i = 0; i < 20; i += 1) {
      const byId = store.eventById(firstEvent.eventId);
      assert.equal(byId?.eventId, firstEvent.eventId);
      const byType = store.queryEvents({ type: firstEvent.type, limit: 10 });
      assert.ok(byType.length >= 1);
      const byActor = store.queryEvents({ actor: firstEvent.actor.principal.personId, limit: 10 });
      assert.ok(byActor.length >= 1);
    }
    store.close();

    // Inspect schema, indexes, EXPLAIN QUERY PLAN, and raw event_json bytes directly.
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const xinfo = rawDb.prepare("PRAGMA table_xinfo(event)").all() as readonly {
        readonly name: string;
        readonly hidden: number;
      }[];
      const byName = new Map(xinfo.map((c) => [c.name, c.hidden]));
      for (const col of ["event_id", "event_type", "actor_person_id", "actor_executor_id"]) {
        // hidden === 2 indicates a VIRTUAL generated column in SQLite.
        assert.equal(byName.get(col), 2, `expected ${col} to be a VIRTUAL generated column`);
      }

      const planEventId = rawDb
        .prepare("EXPLAIN QUERY PLAN SELECT event_json FROM event WHERE event_id = ? ORDER BY revision LIMIT 1")
        .all(firstEvent.eventId)
        .map((r) => String((r as { detail?: unknown }).detail ?? ""))
        .join(" | ");
      assert.match(planEventId, /event_scalar_event_id/u);

      const planType = rawDb
        .prepare("EXPLAIN QUERY PLAN SELECT event_json FROM event WHERE event_type = ? ORDER BY revision DESC LIMIT 10")
        .all(firstEvent.type)
        .map((r) => String((r as { detail?: unknown }).detail ?? ""))
        .join(" | ");
      assert.match(planType, /event_scalar_type/u);

      const planActor = rawDb
        .prepare(
          "EXPLAIN QUERY PLAN SELECT event_json FROM event WHERE actor_person_id = ? ORDER BY revision DESC LIMIT 10",
        )
        .all(firstEvent.actor.principal.personId)
        .map((r) => String((r as { detail?: unknown }).detail ?? ""))
        .join(" | ");
      assert.match(planActor, /event_scalar_actor_person/u);

      // Verify ZERO mutation of historical event_json and digest bytes (CH1 redline).
      const storedRows = rawDb
        .prepare("SELECT revision, event_json, digest FROM event ORDER BY revision")
        .all() as readonly { readonly revision: number; readonly event_json: string; readonly digest: string }[];
      assert.equal(storedRows.length, expectedRaw.length);
      for (let i = 0; i < expectedRaw.length; i += 1) {
        assert.equal(storedRows[i]!.revision, expectedRaw[i]!.revision);
        assert.equal(storedRows[i]!.event_json, expectedRaw[i]!.eventJson);
        assert.equal(storedRows[i]!.digest, expectedRaw[i]!.digest);
      }
    } finally {
      rawDb.close();
    }
  } finally {
    removeTempRepository(dir);
  }
});

test("sqlite-event-store supports read-only un-upgraded legacy ledgers and non-destructive writable upgrade", () => {
  const dir = makeTempDir("ha-sqlite-legacy-ro-");
  try {
    const dbPath = path.join(dir, "legacy-ledger.sqlite");
    const repoId = "repo-legacy-ro";
    const fixture = lifecycleFixture({
      taskId: "task_legacy_1",
      executionId: "exec_legacy_1",
      reviewId: "rev_legacy_1",
      complete: false,
    });
    const ev1 = { ...fixture.events[0]!, workspaceRevision: 1 };
    const ev1Json = serializePersistedCanonicalEvent(ev1);
    const ev1Digest = `sha256:${sha256Text(ev1Json)}`;

    // Hand-craft a legacy ledger.sqlite WITHOUT the 4 virtual generated columns.
    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(`
        CREATE TABLE ledger_meta (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), repo_id TEXT NOT NULL UNIQUE,
          generation INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0)
        ) STRICT;
        CREATE TABLE event (
          revision INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, event_json TEXT NOT NULL,
          digest TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE event_query_entity (
          revision INTEGER NOT NULL REFERENCES event(revision), ref TEXT NOT NULL, entity_id TEXT NOT NULL,
          PRIMARY KEY(revision, ref)
        ) STRICT;
        CREATE TABLE event_query_meta (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL CHECK(revision>=0)
        ) STRICT;
        CREATE TABLE document_head (
          path TEXT PRIMARY KEY, sha256 TEXT, size INTEGER, node_kind TEXT, revision INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE document_head_meta (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL CHECK(revision>=0)
        ) STRICT;
        CREATE TABLE attach_migration_scan_meta (
          migration TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>=0)
        ) STRICT;
        CREATE TABLE command_outcome (
          op_id TEXT PRIMARY KEY, status TEXT NOT NULL, first_revision INTEGER, last_revision INTEGER,
          intent_digest TEXT NOT NULL, intent_summary TEXT NOT NULL, rejection_code TEXT, recorded_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE writer_lease (
          repo_id TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0)
        ) STRICT;
        CREATE TABLE lease_cas (task_id TEXT PRIMARY KEY, lease_json TEXT NOT NULL) STRICT;
        CREATE TABLE lease_interval (
          task_id TEXT NOT NULL, execution_id TEXT NOT NULL, acquired_revision INTEGER NOT NULL,
          released_revision INTEGER, holder_json TEXT NOT NULL, previous_holder_json TEXT,
          lease_expires_at TEXT NOT NULL, reason TEXT NOT NULL,
          PRIMARY KEY(task_id, execution_id, acquired_revision)
        ) STRICT;
      `);
      seed.prepare("INSERT INTO ledger_meta(singleton, repo_id, generation, revision) VALUES (1, ?, 3, 1)").run(repoId);
      seed
        .prepare(
          "INSERT INTO event(revision, op_id, event_json, digest, occurred_at, recorded_at) VALUES (1, ?, ?, ?, ?, ?)",
        )
        .run(ev1.opId, ev1Json, ev1Digest, ev1.occurredAt, ev1.occurredAt);
    } finally {
      seed.close();
    }

    // 1. Read-only open on un-upgraded legacy ledger MUST fall back cleanly to json_extract without throwing.
    const roStore = openSqliteEventStore({ databasePath: dbPath, repoId, generation: 3, readOnly: true });
    try {
      assert.equal(roStore.eventById(ev1.eventId)?.eventId, ev1.eventId);
      const queried = roStore.queryEvents({
        type: ev1.type,
        actor: ev1.actor.principal.personId,
        limit: 5,
      });
      assert.equal(queried.length, 1);
      assert.equal(queried[0]!.eventId, ev1.eventId);
    } finally {
      roStore.close();
    }

    // 2. Subsequent writable open on a pre-populated legacy ledger MUST NOT block building
    // redundant event_scalar_* indexes over existing multi-GB rows, and keeps event_json intact.
    const rwStore = openSqliteEventStore({ databasePath: dbPath, repoId, generation: 3 });
    try {
      assert.equal(rwStore.eventById(ev1.eventId)?.eventId, ev1.eventId);
      const queried = rwStore.queryEvents({
        type: ev1.type,
        actor: ev1.actor.principal.personId,
        limit: 5,
      });
      assert.equal(queried.length, 1);
      assert.equal(queried[0]!.eventId, ev1.eventId);
      const rows = rwStore.eventRows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.eventJson, ev1Json);
      assert.equal(rows[0]!.digest, ev1Digest);
    } finally {
      rwStore.close();
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const indexNames = new Set(
        (
          verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='event'").all() as readonly {
            readonly name?: unknown;
          }[]
        ).map((row) => String(row.name ?? "")),
      );
      assert.equal(indexNames.has("event_scalar_event_id"), false);
      assert.equal(indexNames.has("event_event_id"), true);
    } finally {
      verifyDb.close();
    }
  } finally {
    removeTempRepository(dir);
  }
});
