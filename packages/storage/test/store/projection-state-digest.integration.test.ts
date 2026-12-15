// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import {
  canonicalJson,
  hashCanonicalJsonTextFieldChunks,
  hashCanonicalJsonTextFieldChunksAsync,
  prepareQuery,
  readStateDigest,
  withProjectionSqlHeartbeat,
} from "../../src/projection/rebuildable-task-projection-sql.ts";
import { makeTaskProjection, makeTaskProjectionReader } from "../../src/projection/rebuildable-task-projection.ts";
import { canonicalEventWritePlan, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { initRepo } from "./task-event-store.fixtures.ts";
import { withTempStoreAsync } from "./helpers.ts";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { runtimeEventContentClaims } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  closeTaskProjectionsUnder,
  countQueryOnlyProjectionOpens,
} from "../../src/projection/rebuildable-task-projection-database.ts";
import { compileSettingsChangedEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import { eventShapeMigrationWritePlan } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";
import { applyAttachMigrations } from "../../src/store/attach-migrations.ts";
import { warmProjectionFixture } from "./event-shape-warm-projection.fixtures.ts";
import { ensureArtifactTimelineBackfill } from "../../src/projection/artifact-timeline-projection.ts";
import { projectionFixture } from "./relation-graph-projection.fixtures.ts";

test("streamed JSON text-field hashing preserves the previous canonical bytes", async () => {
  const previousDigest = "f".repeat(64),
    value = 'quotes" slash/ nul\0 newline\n snow 雪 emoji 😀',
    row = { path: "tasks/one.md", value_json: value, workspace_revision: 3 },
    expected = sha256Text(`${previousDigest}\n${canonicalJson(row)}`),
    bytes = Buffer.from(value),
    chunks = [bytes.subarray(0, 24), bytes.subarray(24, 29), bytes.subarray(29)];
  assert.equal(
    hashCanonicalJsonTextFieldChunks(
      previousDigest,
      { path: row.path, value_json: "", workspace_revision: row.workspace_revision },
      "value_json",
      chunks,
    ),
    expected,
  );
  async function* asyncChunks(): AsyncIterable<Uint8Array> {
    for (const chunk of chunks) yield chunk;
  }
  assert.equal(
    await hashCanonicalJsonTextFieldChunksAsync(
      previousDigest,
      { path: row.path, value_json: "", workspace_revision: row.workspace_revision },
      "value_json",
      asyncChunks(),
    ),
    expected,
  );
});

test("SQLite state digest reads a document larger than the probe's V8 heap in bounded chunks", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "state-digest-stream", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      initialized = projection.catchUp(),
      db = new DatabaseSync(projection.path);
    assert.equal(initialized.watermark, 0);
    db.prepare(
      `INSERT INTO document(path, workspace_revision, value_json)
       VALUES (?, 0, '{"body":"' || replace(hex(zeroblob(?)), '00', 'xxxx') || '"}')`,
    ).run("tasks/large/artifacts/evidence/heap-probe.bin", 40 * 1024 * 1024);
    db.close();
    projection.close();

    const moduleUrl = new URL("../../src/projection/rebuildable-task-projection-sql.ts", import.meta.url).href,
      source = `
        import { DatabaseSync } from "node:sqlite";
        import { readStateDigest } from ${JSON.stringify(moduleUrl)};
        const db = new DatabaseSync(process.argv[1], { readOnly: true });
        try {
          const digest = readStateDigest(db, 0);
          if (digest === null) throw new Error("source-complete projection did not return a digest");
          console.log(digest);
        } finally { db.close(); }
      `,
      result = spawnSync(
        process.execPath,
        ["--max-old-space-size=128", "--input-type=module", "--eval", source, projection.path],
        { cwd: process.cwd(), encoding: "utf8" },
      );
    assert.equal(
      result.status,
      0,
      `state digest child failed (status=${result.status}, signal=${result.signal}): ${result.stderr.slice(0, 800)}`,
    );
    assert.match(result.stdout.trim(), /^sha256:[a-f0-9]{64}$/u);
  });
});

describe("projection-document-digest", () => {
  // Consolidated from packages/storage/test/store/projection-document-digest.integration.test.ts

  const legacyStateDigestTables = [
    ["event_index", "op_id"],
    ["event_summary", "workspace_revision"],
    ["artifact_entity_state", "entity_kind, entity_id"],
    ["document", "path"],
    ["document_history", "path"],
    ["materialization_hold", "owner_ref, relation_id"],
    ["preset_snapshot", "digest"],
    ["runtime_installation", "installation_id"],
    ["runtime_session", "runtime_session_id"],
    ["task_snapshot", "task_id"],
    ["task_package", "task_id"],
    ["task_generation", "task_id"],
    ["task_relation", "relation_id"],
    ["task_progress", "workspace_revision"],
    ["entity_projection", "entity_kind, task_id, entity_id"],
    ["archived_entity", "entity_kind, entity_id"],
    ["edge", "task_id, edge_id, iteration"],
    ["lease_cas", "task_id"],
    ["lease_interval", "task_id, execution_id, acquired_revision"],
    ["fact", "fact_id"],
    ["relation_edge", "relation_id"],
    ["decision", "decision_id"],
    ["decision_option", "decision_id, kind, option_id"],
    ["decision_claim", "decision_id, claim_id"],
    ["decision_judgment_consent", "consent_id"],
    ["decision_amendment", "amendment_id"],
    ["decision_content_pin", "pin_id"],
    ["decision_review_event", "event_id"],
    ["dispatch_lifecycle_group", "attempt_group_id"],
    ["dispatch_lifecycle_attempt", "runtime_session_id"],
    ["dispatch_lifecycle_task_lease", "task_id"],
    ["inbox_item", "inbox_id, item_id"],
    ["peer_request", "request_id"],
    ["kb_document", "doc_id"],
  ] as const;

  const chunkBytes = 1024 * 1024;

  test("overlapping projection opens cannot feed another repository's watchdog", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const first = new BigInt64Array(new SharedArrayBuffer(8)),
        second = new BigInt64Array(new SharedArrayBuffer(8)),
        resume = Promise.withResolvers<void>(),
        detached = Promise.withResolvers<void>(),
        query = () => prepareQuery(db, "SELECT 1").get();
      let delayedQuery: Promise<unknown> | undefined;
      const opening = withProjectionSqlHeartbeat(first.buffer as SharedArrayBuffer, async () => {
        await resume.promise;
        query();
        delayedQuery = detached.promise.then(query);
      });
      await withProjectionSqlHeartbeat(second.buffer as SharedArrayBuffer, query);
      const secondProgress = Atomics.load(second, 0);
      assert.ok(secondProgress > 0n);
      assert.equal(Atomics.load(first, 0), 0n);
      resume.resolve();
      await opening;
      const firstProgress = Atomics.load(first, 0);
      assert.ok(firstProgress > 0n);
      assert.equal(Atomics.load(second, 0), secondProgress);
      detached.resolve();
      await delayedQuery;
      assert.equal(Atomics.load(first, 0), firstProgress);
    } finally {
      db.close();
    }
  });

  test("SQLite state digest hashes canonical document metadata + blobSha256 with one ordered cursor per document table", async (context) => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "state-digest-equivalence", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore }),
        initialized = projection.catchUp(),
        db = new DatabaseSync(projection.path),
        escaped = 'quotes" slash/ nul\0 newline\n snow 雪',
        largeBody = `${"x".repeat(chunkBytes - 10)}😀${escaped}${"y".repeat(chunkBytes)}`,
        smallMeta = {
          blobSha256: "a".repeat(64),
          mediaType: "text/markdown",
          path: "tasks/z-small.md",
          policyId: "opaque-textual-artifact/v1",
          size: 32,
          workspaceRevision: 3,
        },
        largeMeta = {
          blobSha256: "b".repeat(64),
          mediaType: "text/markdown",
          path: "tasks/a-large.md",
          policyId: "opaque-textual-artifact/v1",
          size: Buffer.byteLength(largeBody),
          workspaceRevision: 4,
        };
      try {
        assert.equal(initialized.watermark, 0);
        for (const table of ["document", "document_history"]) {
          const insert = db.prepare(`INSERT INTO ${table}(path, workspace_revision, value_json) VALUES (?, ?, ?)`);
          // Seed one row with a legacy inline body and one slim row to verify body-independence.
          insert.run("tasks/z-small.md", 3, JSON.stringify({ ...smallMeta, body: escaped }));
          insert.run("tasks/a-large.md", 4, JSON.stringify(largeMeta));
        }
        const prepared = context.mock.method(db, "prepare");
        const actual = readStateDigest(db, 0);
        const documentQueries = prepared.mock.calls
          .map(({ arguments: [sql] }) => sql)
          .filter((sql) => /\bFROM document(?:_history)?\b/iu.test(sql));
        prepared.mock.restore();
        assert.equal(documentQueries.length, 2, documentQueries.join("\n"));
        assert.match(documentQueries[0]!, /FROM document ORDER BY path$/u);
        assert.match(documentQueries[1]!, /FROM document_history ORDER BY path$/u);
        assert.ok(documentQueries.every((sql) => !/\bsubstr\s*\(/iu.test(sql)));
        assert.notEqual(actual, null);

        // Compute expected digest from canonical metadata + blobSha256 (excluding inline body).
        let expected = sha256Text("task-projection-state/v1");
        for (const [table, order] of legacyStateDigestTables) {
          expected = sha256Text(`${expected}\n${table}`);
          if (table === "document" || table === "document_history") {
            for (const row of [
              { path: "tasks/a-large.md", workspace_revision: 4, value_json: canonicalJson(largeMeta) },
              { path: "tasks/z-small.md", workspace_revision: 3, value_json: canonicalJson(smallMeta) },
            ]) {
              expected = sha256Text(`${expected}\n${canonicalJson(row)}`);
            }
          } else {
            for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate())
              expected = sha256Text(`${expected}\n${canonicalJson(row)}`);
          }
        }
        assert.equal(actual, `sha256:${expected}`);

        // Stripping legacy inline body preserves the exact digest, while changing blobSha256 changes it.
        db.exec("UPDATE document SET value_json = json_remove(value_json, '$.body')");
        db.exec("UPDATE document_history SET value_json = json_remove(value_json, '$.body')");
        assert.equal(readStateDigest(db, 0), actual);

        db.prepare("UPDATE document SET value_json = json_set(value_json, '$.blobSha256', ?) WHERE path = ?").run(
          "c".repeat(64),
          "tasks/a-large.md",
        );
        assert.notEqual(readStateDigest(db, 0), actual);
      } finally {
        db.close();
        projection.close();
      }
    });
  });
});

describe("projection-reader-close-contention", () => {
  // Consolidated from packages/storage/test/store/projection-reader-close-contention.integration.test.ts

  interface WorkerResult {
    readonly ok: boolean;
    readonly role: "reader" | "rebuilder" | "writer";
    readonly samples?: number;
    readonly staleHandleClosed?: boolean;
    readonly rebuiltDigest?: string;
    readonly coldDigest?: string;
    readonly reopenedSameHandle?: boolean;
    readonly markerPresent?: boolean;
    readonly reopenedDigest?: string | null;
    readonly error?: {
      readonly code: string | null;
      readonly errcode: number | null;
      readonly errstr: string | null;
      readonly message: string;
    };
  }

  test("a persistent writer owner keeps query-only readers on the completed cut after a large commit", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const eventStore = {
          readHead: () => null,
          readBatch: () => ({
            sourceRevision: 0,
            events: [],
            cursor: null,
            done: true,
            accessedItems: 0,
            prefetchContent: () => new Map(),
          }),
          readContentBlob: () => null,
        },
        projection = makeTaskProjection({ rootDir, eventStore }),
        start = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        readerStop = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        writerClose = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        common = {
          rootDir,
          projectionPath: projection.path,
          start,
          readerStop,
          writerClose,
          rows: 1024,
          payloadBytes: 1024 * 1024,
        };
      projection.catchUp();
      projection.close();

      const readers = Array.from({ length: 3 }, () => startWorker({ ...common, role: "reader" })),
        writer = startWorker({ ...common, role: "writer" });
      await Promise.all([...readers.map(({ ready }) => ready), writer.ready]);
      await writer.closing;
      Atomics.store(new Int32Array(start), 0, 1);
      Atomics.notify(new Int32Array(start), 0);
      await Promise.all([writer.written, ...readers.map(({ firstSettled }) => firstSettled)]);
      Atomics.store(new Int32Array(readerStop), 0, 1);
      Atomics.notify(new Int32Array(readerStop), 0);
      const readerResults = await Promise.all(readers.map(({ result }) => result));
      Atomics.store(new Int32Array(writerClose), 0, 1);
      Atomics.notify(new Int32Array(writerClose), 0);
      const writerResult = await writer.result;
      assert.equal(writerResult.ok, true, JSON.stringify(writerResult));
      assert.ok(
        readerResults.every(({ samples }) => (samples ?? 0) > 0),
        JSON.stringify(readerResults),
      );
      assert.deepEqual(
        readerResults.filter(({ ok }) => !ok),
        [],
        `query-only reader failures: ${JSON.stringify(readerResults)}`,
      );
    });
  });

  test("a warm writer owner cannot starve rebuild and reopens after the database identity changes", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const result = await startWorker({
        role: "rebuilder",
        rootDir,
        projectionPath: path.join(rootDir, ".harness/cache/task.sqlite"),
        start: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        readerStop: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        writerClose: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        rows: 0,
        payloadBytes: 0,
      }).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.staleHandleClosed, true, "rebuild must close every warm owner before discard");
      assert.equal(result.rebuiltDigest, result.coldDigest, "warm-owner rebuild must match a cold rebuild");
      assert.equal(result.reopenedSameHandle, false, "file replacement must initialize a new DatabaseSync handle");
      assert.equal(result.markerPresent, false, "the reopened owner must not read the unlinked database");
      assert.equal(result.reopenedDigest, result.rebuiltDigest);
    });
  });

  function startWorker(input: object): {
    readonly ready: Promise<void>;
    readonly closing: Promise<void>;
    readonly written: Promise<void>;
    readonly firstSettled: Promise<void>;
    readonly result: Promise<WorkerResult>;
  } {
    const worker = new Worker(new URL("./projection-reader-close-contention.fixture.ts", import.meta.url), {
      execArgv: process.execArgv.filter(
        (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
      ),
      workerData: input,
    });
    let signalReady!: () => void,
      signalClosing!: () => void,
      signalWritten!: () => void,
      signalFirstSettled!: () => void,
      accept!: (result: WorkerResult) => void,
      reject!: (error: Error) => void;
    const ready = new Promise<void>((resolve) => {
        signalReady = resolve;
      }),
      result = new Promise<WorkerResult>((resolve, rejectResult) => {
        accept = resolve;
        reject = rejectResult;
      }),
      closing = new Promise<void>((resolve) => {
        signalClosing = resolve;
      }),
      written = new Promise<void>((resolve) => {
        signalWritten = resolve;
      }),
      firstSettled = new Promise<void>((resolve) => {
        signalFirstSettled = resolve;
      });
    worker.on("message", (message: unknown) => {
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const record = message as Record<string, unknown>;
      if (record.ready === true) signalReady();
      if (record.closing === true) signalClosing();
      if (record.written === true) signalWritten();
      if (record.sampled === true) signalFirstSettled();
      if (typeof record.ok === "boolean") {
        signalReady();
        signalClosing();
        signalWritten();
        signalFirstSettled();
        accept(record as unknown as WorkerResult);
      }
    });
    const fail = (error: Error) => {
      signalReady();
      signalClosing();
      signalWritten();
      signalFirstSettled();
      reject(error);
    };
    worker.once("error", fail);
    worker.once("exit", (code) => {
      if (code !== 0) fail(new Error(`projection contention worker exited ${code}`));
    });
    return { ready, closing, written, firstSettled, result };
  }
});

describe("query-only-session-reuse", () => {
  // Consolidated from packages/storage/test/store/query-only-session-reuse.test.ts

  // The daemon answers every repository read with one query-only projection session, so the
  // per-session connection open (schema parse included) is per-request work on the host thread.
  // These tests pin the reuse contract: one connection across sessions, snapshot semantics per
  // session, reopen when the file's identity changes, and teardown closing the cached connection.
  const actor = { principal: { personId: "person-reuse" }, executor: null } as const;

  function appendSessionEvent(
    store: ReturnType<typeof makeTaskEventStore>,
    index: number,
    type: "runtime_session_started" | "runtime_session_liveness_changed",
  ): void {
    const event = {
      schema: "agent-runtime-event/v1",
      eventId: `event-reuse-${index}`,
      workspaceRevision: index,
      opId: `op-reuse-${index}`,
      actor,
      source: "local",
      occurredAt: `2026-10-21T00:00:0${index % 10}.000Z`,
      type,
      payload:
        type === "runtime_session_started"
          ? {
              runtimeSessionId: "runtime-session-reuse",
              instanceId: "reuse-fixture",
              installationId: "installation-reuse",
              kindId: "reuse",
              definitionSnapshotRef: "artifact:runtime-definitions/reuse/v1",
              launchGeneration: 1,
              attachable: false,
            }
          : { runtimeSessionId: "runtime-session-reuse", liveness: "live" },
    } as const;
    store.append({
      event,
      plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
      blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "fixture result" })),
    });
  }

  test("sequential query-only sessions reuse one connection and follow new commits and teardown", async () => {
    await withTempStoreAsync(async (rootDir) => {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Reuse Test");
      git(rootDir, "config", "user.email", "reuse@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      appendSessionEvent(store, 1, "runtime_session_started");
      appendSessionEvent(store, 2, "runtime_session_liveness_changed");
      projection.catchUp();
      const reader = makeTaskProjectionReader({ rootDir }),
        before = countQueryOnlyProjectionOpens();
      reader.withSession((queries) => queries.readCut());
      reader.withSession((queries) => queries.readRuntimeSessions());
      reader.withSession((queries) => queries.readCut());
      assert.equal(countQueryOnlyProjectionOpens(), before + 1, "three sessions opened more than one connection");

      // The reused connection must see newly committed rows: each session takes its own BEGIN/COMMIT,
      // so a WAL reader follows later commits without reopening the file.
      appendSessionEvent(store, 3, "runtime_session_liveness_changed");
      projection.catchUp();
      assert.equal(reader.withSession((queries) => queries.readCut()).sourceRevision, 3);
      assert.equal(countQueryOnlyProjectionOpens(), before + 1, "a same-file commit forced a reopen");

      // A bounded worker switches repositories by closing its reader. A no-op close leaves
      // every previously visited repository's SQLite handle in the module cache.
      reader.close();
      const replacement = makeTaskProjectionReader({ rootDir });
      assert.equal(replacement.withSession((queries) => queries.readCut()).sourceRevision, 3);
      assert.equal(countQueryOnlyProjectionOpens(), before + 2, "reader.close did not release its cached connection");

      closeTaskProjectionsUnder(rootDir);
      assert.equal(reader.withSession((queries) => queries.readCut()).sourceRevision, 3);
      assert.equal(countQueryOnlyProjectionOpens(), before + 3, "teardown did not close the cached connection");
      replacement.close();
      await store.drain();
    });
  });

  test("a query-only session reopens when the projection file is rebuilt", async () => {
    await withTempStoreAsync(async (rootDir) => {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Reuse Test");
      git(rootDir, "config", "user.email", "reuse@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      appendSessionEvent(store, 1, "runtime_session_started");
      appendSessionEvent(store, 2, "runtime_session_liveness_changed");
      projection.catchUp();
      const reader = makeTaskProjectionReader({ rootDir }),
        before = countQueryOnlyProjectionOpens();
      assert.equal(reader.withSession((queries) => queries.readCut()).sourceRevision, 2);
      assert.equal(countQueryOnlyProjectionOpens(), before + 1);

      // rebuild() discards and recreates the file; the cached connection follows the new identity
      // instead of reading the detached old inode. The rebuild's own discard pass opens a coverage
      // session, so the reopen is measured from after the rebuild.
      projection.rebuild();
      const afterRebuild = countQueryOnlyProjectionOpens();
      assert.equal(reader.withSession((queries) => queries.readCut()).sourceRevision, 2);
      assert.equal(countQueryOnlyProjectionOpens(), afterRebuild + 1, "a replaced projection file did not reopen");
      await store.drain();
    });
  });

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});

describe("event-shape-warm-projection", () => {
  // Consolidated from packages/storage/test/store/event-shape-warm-projection.integration.test.ts

  for (const mode of ["catchUp", "catchUpAsync", "apply", "reopen"] as const) {
    test(`SQLite ${mode} replays a warm historical projection when attach migrates its shape`, async () => {
      await withTempStoreAsync(async (rootDir) => {
        const fixture = warmProjectionFixture(),
          options = { rootDir, eventStore: fixture.eventStore, catchUpLimit: 1 },
          old = makeTaskProjection(options);
        old.catchUp();
        old.close();
        // The previous binary reduced this real historical event before retiring Settings.ci.
        const db = new DatabaseSync(old.path);
        db.prepare(
          "UPDATE entity_projection SET value_json=? WHERE entity_kind='settings' AND entity_id='repository'",
        ).run(JSON.stringify(fixture.oldSettings));
        db.close();
        let warm = makeTaskProjection(options);
        assert.deepEqual(warm.getEntity("settings", "repository")?.value, fixture.oldSettings);
        assert.deepEqual(applyAttachMigrations({ store: fixture.migrationStore }).applied, ["settings.ci"]);
        if (mode === "reopen") {
          warm.close();
          warm = makeTaskProjection(options);
        }
        fixture.scanned.length = 0;
        const migration = fixture.events.at(-1)!;
        if (mode === "apply")
          warm.apply(
            migration,
            eventShapeMigrationWritePlan(migration as Parameters<typeof eventShapeMigrationWritePlan>[0]),
          );
        else if (mode === "reopen") warm.catchUp();
        else await warm[mode]();
        assert.deepEqual(
          warm.getEntity("settings", "repository")?.value,
          fixture.expected,
          "retired Settings.ci must disappear from the stored reduction",
        );
        assert.ok(fixture.scanned.includes(1), "migration must replay the old canonical event");
        assert.equal(warm.readCut().watermark, fixture.events.length);
        assert.equal(warm.readDocument("harness.yaml").document?.body, fixture.body);
        const cold = makeTaskProjection({ ...options, projectionPath: path.join(rootDir, "cold.sqlite") });
        cold.catchUp();
        assert.equal(warm.readStateDigest(), cold.readStateDigest());
        cold.close();
        warm.close();
        fixture.scanned.length = 0;
        const reopened = makeTaskProjection(options);
        assert.equal(reopened.catchUp().metrics.reducedItems, 0);
        assert.deepEqual(fixture.scanned, [], "already-applied migrations must not rebuild on reopen");
        reopened.close();
      });
    });
  }

  test("SQLite warm open without a pending migration performs no replay", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = warmProjectionFixture(),
        options = { rootDir, eventStore: fixture.eventStore },
        old = makeTaskProjection(options);
      old.catchUp();
      old.close();
      fixture.scanned.length = 0;
      const warm = makeTaskProjection(options);
      assert.equal(warm.catchUp().metrics.reducedItems, 0);
      assert.deepEqual(fixture.scanned, []);
      assert.deepEqual(warm.getEntity("settings", "repository")?.value, fixture.expected);
      const next = compileSettingsChangedEvent({
        ...fixture.bundle.event,
        settings: fixture.expected,
        baseDocumentBody: fixture.body,
        candidateDocumentBody: fixture.body,
        eventId: "event-current-settings",
        opId: "current-settings",
        workspaceRevision: 2,
      });
      fixture.events.push(next.event);
      assert.equal(warm.catchUp().metrics.reducedItems, 1);
      assert.deepEqual(fixture.scanned, [2], "ordinary delta must not replay the warm prefix");
      warm.close();
    });
  });
});

describe("artifact-timeline", () => {
  // Consolidated from packages/storage/test/store/artifact-timeline.integration.test.ts

  /** The shared contract order: Unicode code points, matching SQLite BINARY and PostgreSQL COLLATE C. */
  const byCodePoint = (left: string, right: string): number => {
    const leftPoints = [...left],
      rightPoints = [...right];
    for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
      const leftPoint = leftPoints[index]!.codePointAt(0)!,
        rightPoint = rightPoints[index]!.codePointAt(0)!;
      if (leftPoint !== rightPoint) return leftPoint - rightPoint;
    }
    return leftPoints.length - rightPoints.length;
  };

  function addEvent(db: DatabaseSync, revision: number, occurredAt: string): void {
    db.prepare("INSERT INTO event_index(op_id, workspace_revision, task_id, occurred_at) VALUES (?, ?, NULL, ?)").run(
      `op-${revision}`,
      revision,
      occurredAt,
    );
  }

  function addDocument(
    db: DatabaseSync,
    input: {
      readonly revision: number;
      readonly path: string;
      readonly mediaType: string;
      readonly policyId: string;
      readonly size?: number;
    },
  ): void {
    db.prepare("INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)").run(
      input.path,
      input.revision,
      JSON.stringify({
        path: input.path,
        workspaceRevision: input.revision,
        blobSha256: "sha256:fixture",
        size: input.size ?? 7,
        mediaType: input.mediaType,
        policyId: input.policyId,
      }),
    );
  }

  function addTask(db: DatabaseSync, taskId: string, packageDir: string, title: string): void {
    db.prepare("INSERT INTO task_package(task_id, package_path) VALUES (?, ?)").run(taskId, `tasks/${packageDir}`);
    db.prepare(
      "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, 1, ?, 'done', '2026-08-01T00:00:00.000Z')",
    ).run(taskId, JSON.stringify({ task: { title, pinned: false } }));
  }

  test("the artifact timeline pages by ledger time and package-relative path without reading history", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { projection } = projectionFixture(rootDir);
      projection.readCut(); // materialize the projection file before the seed connection opens it
      const db = new DatabaseSync(projection.path);
      try {
        db.exec("BEGIN");
        addTask(db, "task_a", "pkg-a", "Package A");
        addEvent(db, 1, "2026-08-01T00:00:00.000Z");
        addDocument(db, {
          revision: 1,
          path: "tasks/pkg-b/artifacts/a.html",
          mediaType: "text/html",
          policyId: "opaque-textual-whole-file/v1",
        });
        addDocument(db, {
          revision: 1,
          path: "tasks/pkg-a/artifacts/z.html",
          mediaType: "text/html",
          policyId: "opaque-textual-whole-file/v1",
        });
        addEvent(db, 2, "2026-07-01T00:00:00.000Z");
        addDocument(db, {
          revision: 2,
          path: "tasks/pkg-a/artifacts/a.html",
          mediaType: "text/html",
          policyId: "opaque-textual-whole-file/v1",
        });
        addDocument(db, {
          revision: 2,
          path: "tasks/pkg-a/artifacts/notes.md",
          mediaType: "text/markdown",
          policyId: "markdown-body-replaceable/v1",
        });
        addDocument(db, {
          revision: 2,
          path: "tasks/pkg-a/artifacts/dossier.pdf",
          mediaType: "application/octet-stream",
          policyId: "raw-artifact-bytes/v1",
          size: 13,
        });
        // Non-timeline documents: package prose and a textual-named file the raw facet excludes.
        addDocument(db, {
          revision: 2,
          path: "tasks/pkg-a/task_plan.md",
          mediaType: "text/markdown",
          policyId: "markdown-body-replaceable/v1",
        });
        addDocument(db, {
          revision: 2,
          path: "tasks/pkg-a/artifacts/data.txt",
          mediaType: "text/plain",
          policyId: "opaque-textual-whole-file/v1",
        });
        db.exec("COMMIT");

        const first = projection.readArtifactTimelinePage({ kind: "html", limit: 2 });
        assert.equal(first.status, "ready");
        assert.deepEqual(
          first.rows.map(({ packageDir, relative }) => `${packageDir}/${relative}`),
          ["pkg-b/artifacts/a.html", "pkg-a/artifacts/z.html"],
          "same-time rows order by relative path then package directory",
        );
        assert.equal(first.hasMore, true);
        assert.deepEqual(first.counts, { html: 3, md: 1, raw: 1 });
        assert.equal(
          first.rows.every(({ occurredAt }) => occurredAt === "2026-08-01T00:00:00.000Z"),
          true,
        );
        const attributed = first.rows.find(({ packageDir }) => packageDir === "pkg-a")!;
        assert.equal(attributed.taskId, "task_a");
        assert.equal(attributed.taskTitle, "Package A");
        assert.equal(attributed.packagePath, "tasks/pkg-a");
        const unattributed = first.rows.find(({ packageDir }) => packageDir === "pkg-b")!;
        assert.equal(unattributed.taskId, null);
        assert.equal(unattributed.packagePath, null);

        // The cursor is the last row's (time, relative, packageDir): the second page excludes it and
        // ends with hasMore=false, so a driver loop terminates on the reader's own signal.
        const last = first.rows.at(-1)!,
          second = projection.readArtifactTimelinePage({
            kind: "html",
            limit: 2,
            after: {
              occurredAt: last.occurredAt,
              relative: last.relative,
              packageDir: last.packageDir,
            },
          });
        assert.deepEqual(
          second.rows.map(({ relative }) => relative),
          ["artifacts/a.html"],
        );
        assert.equal(second.hasMore, false);
        assert.deepEqual(second.counts, first.counts, "counts describe the whole facet, not the page");

        // An overwrite moves the row to its new ledger time without changing the total.
        addEvent(db, 3, "2026-09-01T00:00:00.000Z");
        db.prepare("UPDATE document SET workspace_revision = 3, value_json = ? WHERE path = ?").run(
          JSON.stringify({
            path: "tasks/pkg-a/artifacts/a.html",
            workspaceRevision: 3,
            blobSha256: "sha256:fixture",
            size: 7,
            mediaType: "text/html",
            policyId: "opaque-textual-whole-file/v1",
          }),
          "tasks/pkg-a/artifacts/a.html",
        );
        const moved = projection.readArtifactTimelinePage({ kind: "html", limit: 1 });
        assert.equal(moved.rows[0]!.occurredAt, "2026-09-01T00:00:00.000Z");
        assert.deepEqual(moved.counts, { html: 3, md: 1, raw: 1 });

        // A retirement removes exactly one row and one count.
        db.prepare("DELETE FROM document WHERE path = ?").run("tasks/pkg-a/artifacts/z.html");
        const retired = projection.readArtifactTimelinePage({ kind: "html", limit: 500 });
        assert.deepEqual(retired.counts, { html: 2, md: 1, raw: 1 });
        assert.equal(
          retired.rows.some(({ relative }) => relative === "artifacts/z.html"),
          false,
        );

        const markdown = projection.readArtifactTimelinePage({ kind: "md", limit: 500 });
        assert.deepEqual(
          markdown.rows.map(({ relative }) => relative),
          ["artifacts/notes.md"],
          "textual-named non-Markdown artifacts are not part of the markdown facet",
        );
        assert.equal(markdown.counts.md, 1);
        const raw = projection.readArtifactTimelinePage({ kind: "raw", limit: 500 });
        assert.deepEqual(
          raw.rows.map(({ relative, sizeBytes }) => [relative, sizeBytes]),
          [["artifacts/dossier.pdf", 13]],
        );
        assert.equal(raw.rows[0]!.taskId, "task_a");

        assert.throws(() => projection.readArtifactTimelinePage({ kind: "html", limit: 0 }), /limit/u);
        assert.throws(() => projection.readArtifactTimelinePage({ kind: "html", limit: 501 }), /limit/u);
        assert.throws(
          () =>
            projection.readArtifactTimelinePage({
              kind: "html",
              limit: 1,
              after: { occurredAt: "not-a-time", relative: "artifacts/a.html", packageDir: "pkg-a" },
            }),
          /cursor time/u,
        );
      } finally {
        db.close();
        projection.close();
      }
    });
  });

  test("a cache written before the artifact index backfills once from projected documents", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { projection } = projectionFixture(rootDir);
      projection.readCut(); // materialize the projection file before the seed connection opens it
      const db = new DatabaseSync(projection.path);
      try {
        db.exec("BEGIN");
        addEvent(db, 1, "2026-08-01T00:00:00.000Z");
        addDocument(db, {
          revision: 1,
          path: "tasks/pkg-a/artifacts/one.html",
          mediaType: "text/html",
          policyId: "opaque-textual-whole-file/v1",
        });
        addDocument(db, {
          revision: 1,
          path: "tasks/pkg-a/artifacts/two.md",
          mediaType: "text/markdown",
          policyId: "markdown-body-replaceable/v1",
        });
        db.exec("COMMIT");
        // Simulate a legacy cache: the documents exist, the index and its marker do not.
        db.exec(
          "DELETE FROM artifact_document; DELETE FROM artifact_count; DELETE FROM projection_maintenance WHERE key = 'artifact-timeline-v1'",
        );
        ensureArtifactTimelineBackfill(db);
        const page = projection.readArtifactTimelinePage({ kind: "html", limit: 1 });
        assert.deepEqual(
          page.rows.map(({ relative }) => relative),
          ["artifacts/one.html"],
        );
        assert.deepEqual(page.counts, { html: 1, md: 1, raw: 0 });
        // The marker makes a second open a no-op even if a row is added outside the live trigger set.
        db.exec("DELETE FROM artifact_document WHERE path = 'tasks/pkg-a/artifacts/one.html'");
        ensureArtifactTimelineBackfill(db);
        assert.equal(projection.readArtifactTimelinePage({ kind: "html", limit: 1 }).rows.length, 0);
      } finally {
        db.close();
        projection.close();
      }
    });
  });

  test("case and accent paths keep binary order across keyset pages", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { projection } = projectionFixture(rootDir);
      projection.readCut();
      const db = new DatabaseSync(projection.path);
      const names = ["Z.html", "a.html", "Ä.html", "ä.html", "A.html", "z.html"];
      try {
        db.exec("BEGIN");
        addTask(db, "task_a", "pkg-a", "Package A");
        addEvent(db, 1, "2026-08-01T00:00:00.000Z");
        for (const name of names)
          addDocument(db, {
            revision: 1,
            path: `tasks/pkg-a/artifacts/${name}`,
            mediaType: "text/html",
            policyId: "opaque-textual-whole-file/v1",
          });
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      const seen: string[] = [];
      let after: { occurredAt: string; relative: string; packageDir: string } | undefined;
      for (let page = 0; page < names.length + 1; page += 1) {
        const read = projection.readArtifactTimelinePage({ kind: "html", limit: 2, ...(after ? { after } : {}) });
        seen.push(...read.rows.map(({ relative }) => relative));
        if (!read.hasMore) break;
        const last = read.rows.at(-1)!;
        after = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
      }
      const expected = names.map((name) => `artifacts/${name}`).sort(byCodePoint);
      assert.deepEqual(seen, expected);
      assert.equal(new Set(seen).size, seen.length);
    });
  });
  test("prefix-related relative and package paths page without gaps or reordering", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { projection } = projectionFixture(rootDir);
      projection.readCut();
      const db = new DatabaseSync(projection.path);
      const paths = [
        "tasks/pkg-a/artifacts/a.html",
        "tasks/pkg-a/artifacts/a.html/x.html",
        "tasks/pkg-a-long/artifacts/a.html",
      ];
      try {
        db.exec("BEGIN");
        addEvent(db, 1, "2026-08-01T00:00:00.000Z");
        for (const path of paths)
          addDocument(db, {
            revision: 1,
            path,
            mediaType: "text/html",
            policyId: "opaque-textual-whole-file/v1",
          });
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      const seen: [string, string][] = [];
      let after: { occurredAt: string; relative: string; packageDir: string } | undefined;
      for (let page = 0; page < paths.length; page += 1) {
        const read = projection.readArtifactTimelinePage({ kind: "html", limit: 1, ...(after ? { after } : {}) });
        seen.push(...read.rows.map(({ packageDir, relative }) => [packageDir, relative]));
        if (!read.hasMore) break;
        const last = read.rows.at(-1)!;
        after = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
      }
      assert.deepEqual(seen, [
        ["pkg-a", "artifacts/a.html"],
        ["pkg-a-long", "artifacts/a.html"],
        ["pkg-a", "artifacts/a.html/x.html"],
      ]);
    });
  });
  test("non-BMP paths page in code-point order, not UTF-16 code-unit order", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const { projection } = projectionFixture(rootDir);
      projection.readCut();
      const db = new DatabaseSync(projection.path);
      const names = ["a.html", "\uE000.html", "\uFFFF.html", "\u{10000}.html"];
      try {
        db.exec("BEGIN");
        addEvent(db, 1, "2026-08-01T00:00:00.000Z");
        for (const name of names)
          addDocument(db, {
            revision: 1,
            path: `tasks/pkg-a/artifacts/${name}`,
            mediaType: "text/html",
            policyId: "opaque-textual-whole-file/v1",
          });
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      const seen: string[] = [];
      let after: { occurredAt: string; relative: string; packageDir: string } | undefined;
      for (let page = 0; page < names.length; page += 1) {
        const read = projection.readArtifactTimelinePage({ kind: "html", limit: 1, ...(after ? { after } : {}) });
        seen.push(...read.rows.map(({ relative }) => relative));
        if (!read.hasMore) break;
        const last = read.rows.at(-1)!;
        after = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
      }
      assert.deepEqual(
        seen,
        names.map((name) => `artifacts/${name}`).sort(byCodePoint),
        "SQLite BINARY order and the shared code-point comparator agree for non-BMP names",
      );
    });
  });
});
