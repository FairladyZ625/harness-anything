// harness-test-tier: integration
// A persisted doc claim is only evidence when the bytes are the real ones.
// `fixtures/historical-doc-claims/` freezes a cut of the canonical ledger — revisions 134383 and
// 134508, copied byte-for-byte from the live `event.event_json` column, plus every content object
// those events claim. Revision 134508 wrote `.../ceo-format-preview/test.pdf` under
// `opaque-textual-whole-file/v1`, which is precisely the historical shape today's byte classifier
// answers `raw-artifact` for. The checks below run the production reducer over those bytes: the
// persisted row must still read back under the policy it was written under, and its bytes must stay
// writable under that same policy. The companion `projection-row.json` is the row the live projection
// cache served for it, captured before this change.
//
// A complete cold rebuild of *this cut* is not attempted here: the cut begins at revision 134383 and
// the production rebuild resumes deferred events inside a `catchUpLimit` window from the watermark, so
// a history whose first revision is far beyond that window has no continuous prefix to replay. The
// cold-rebuild proof runs against a byte-for-byte copy of the whole live ledger (contiguous from
// revision 1); its raw output is recorded in the task package's `artifacts/evidence/`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync-types.ts";
import { docSyncWritePlan } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { decideDocWrite } from "@harness-anything/kernel/internal/domain/doc-sync-writer.ts";
import { parseDocWriteIntent } from "@harness-anything/kernel/internal/domain/doc-sync-codec.ts";
import {
  classifyDocCandidate,
  OPAQUE_TEXTUAL_POLICY_ID,
} from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { sha256Bytes, sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { DatabaseSync } from "node:sqlite";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteContentObjectPath,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import { makeTaskEventReader, makeTaskEventStore } from "../../src/store/task-event-store-factory.ts";
import {
  parseCanonicalEvent,
  serializeCanonicalEventUnchecked,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { taskBootstrapWritePlan } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { initRepo } from "./task-event-store.fixtures.ts";
import {
  canonicalDocumentClaims,
  canonicalDocumentRetirements,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { admissionSettingsBase, assertDocumentAdmission } from "./document-admission.assertions.ts";
import { applyDecision, projectionFixture, proposal } from "./relation-graph-projection.fixtures.ts";
import { performance } from "node:perf_hooks";
import { withTempStoreAsync } from "./helpers.ts";
import { assertPerformanceBudget } from "../../../../tools/fixtures/performance-budget.ts";
import {
  createDecisionProjectionTables,
  decisionIdSortKey,
  listDecisionRowsPage,
} from "../../src/projection/decision-event-projection.ts";
import {
  createFactProjectionTables,
  type FactProjectionRow,
  readFactGraphRows,
  searchFactRowsPage,
} from "../../src/projection/fact-event-projection.ts";
import { createRelationGraphProjectionTables } from "../../src/projection/relation-graph-projection.ts";
import { createGitOutboxIndexCases } from "./historical-doc-claims.git-outbox.cases.ts";

const fixtureRoot = path.resolve(import.meta.dirname, "../../../kernel/fixtures/historical-doc-claims"),
  pdfPath =
    "tasks/task_b13be1ea63c151501a626eaa24-document-viewer-scroll-and-formats/artifacts/ceo-format-preview/test.pdf",
  pdfSha256 = "a581e4b6ba94d86374be3e295be7b718e732d958575dd4264b9378af7f1cd0a1";

type FrozenEvent = Readonly<{ revision: number; opId: string; eventId: string; path: string; ledgerDigest: string }>;

const manifest = JSON.parse(readFileSync(path.join(fixtureRoot, "manifest.json"), "utf8")) as readonly FrozenEvent[],
  frozenRow = JSON.parse(readFileSync(path.join(fixtureRoot, "projection-row.json"), "utf8")) as {
    readonly path: string;
    readonly row: {
      readonly blobSha256: string;
      readonly body: string;
      readonly size: number;
      readonly mediaType: string;
      readonly policyId: string;
      readonly workspaceRevision: number;
    };
  };

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The fixture's object store: the same content lookup the SQLite ledger performs, over copied bytes. */
function readContentBlob(sha: string): Uint8Array | null {
  const stem = path.join(fixtureRoot, "objects/sha256", sha.slice(0, 2), sha.slice(2));
  try {
    return readFileSync(stem);
  } catch {
    try {
      return Buffer.from(readFileSync(`${stem}.base64`, "utf8").trim(), "base64");
    } catch {
      return null;
    }
  }
}

function frozenEvents(): readonly PersistedCanonicalEventV1[] {
  return manifest.map((entry) => {
    const body = readFileSync(entry.path, "utf8");
    // Each file is the ledger's own event_json value, so its digest is the digest the ledger recorded.
    assert.equal(`sha256:${digest(Buffer.from(body))}`, entry.ledgerDigest, `${entry.revision}: frozen bytes changed`);
    return JSON.parse(body) as PersistedCanonicalEventV1;
  });
}

/**
 * The cut as an event stream. It deliberately serves no `readBatch`: a projection opened on it must
 * read the persisted claim the ledger already wrote, not start from a stream scan.
 */
function cutStore(events: readonly PersistedCanonicalEventV1[]): EventStreamPort {
  const head = events.at(-1)!,
    headDigest = manifest.find((entry) => entry.revision === head.workspaceRevision)!
      .ledgerDigest as `sha256:${string}`;
  return {
    readHead: () => ({ revision: head.workspaceRevision, opId: head.opId, eventDigest: headDigest }),
    readBatch: () => {
      throw new Error("this cut is read through its persisted claims, not a stream scan");
    },
    readContentBlob,
  };
}

function claimsOf(event: PersistedCanonicalEventV1): readonly {
  readonly path: string;
  readonly candidate: { readonly sha256: string; readonly size: number; readonly mediaType: string };
  readonly policyId: string;
}[] {
  return (
    event as unknown as {
      readonly payload: {
        readonly changes: readonly {
          readonly path: string;
          readonly candidate: { readonly sha256: string; readonly size: number; readonly mediaType: string };
          readonly policyId: string;
        }[];
      };
    }
  ).payload.changes;
}

test("the frozen cut is the canonical ledger's own bytes, and its PDF claim is still opaque", () => {
  const events = frozenEvents(),
    pdf = claimsOf(events.at(-1)!).find((change) => change.path === pdfPath);
  assert.deepEqual(
    events.map((event) => [event.workspaceRevision, event.opId]),
    manifest.map((entry) => [entry.revision, entry.opId]),
  );
  assert.ok(pdf, "the frozen cut must carry the PDF claim");
  assert.deepEqual(
    [pdf.policyId, pdf.candidate.mediaType, pdf.candidate.sha256, pdf.candidate.size],
    [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", pdfSha256, 873],
  );
  // The tension this fixture pins: today's byte judgment calls this name/byte pair raw, while the row
  // the ledger wrote and still serves is opaque text. Both statements are true at once; nothing about
  // the persisted claim changed, so no field needs rewriting.
  assert.equal(classifyDocCandidate(pdfPath, readContentBlob(pdfSha256))?.kind, "raw-artifact");
  assert.deepEqual(
    [frozenRow.row.policyId, frozenRow.row.mediaType, frozenRow.row.size, frozenRow.row.blobSha256],
    [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", 873, pdfSha256],
  );
  assert.equal(digest(Buffer.from(frozenRow.row.body)), frozenRow.row.blobSha256);
});

test("the real cut's persisted PDF claim reads back unchanged through the production reducer", () => {
  const events = frozenEvents(),
    rootDir = mkdtempSync(path.join(tmpdir(), "historical-doc-direct-"));
  try {
    const projection = makeTaskProjection({ rootDir, eventStore: cutStore(events) });
    try {
      for (const event of events) projection.apply(event, docSyncWritePlan(event));
      const read = projection.readDocument(pdfPath).document;
      assert.ok(read, "the persisted PDF row must be readable");
      assert.deepEqual(
        [read.policyId, read.mediaType, read.size, read.blobSha256],
        [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", 873, pdfSha256],
      );
      assert.equal(digest(Buffer.from(read.body)), read.blobSha256);
      assert.deepEqual(
        [read.policyId, read.mediaType, read.size, read.blobSha256],
        [frozenRow.row.policyId, frozenRow.row.mediaType, frozenRow.row.size, frozenRow.row.blobSha256],
        "the replayed row must equal the row the pre-change cache served",
      );
    } finally {
      projection.close();
    }
  } finally {
    removeTempRepository(rootDir);
  }
});

test("an edit of the real persisted PDF claim keeps its written policy and stays writable", () => {
  const events = frozenEvents(),
    claimed = claimsOf(events.at(-1)!).find((change) => change.path === pdfPath)!,
    original = readContentBlob(claimed.candidate.sha256)!,
    edited = Buffer.concat([Buffer.from(original), Buffer.from("% reviewed\n")]),
    editedSha = sha256Bytes(edited),
    cut = { repoId: "canonical", revision: 134508, headDigest: `sha256:${"0".repeat(64)}` } as const,
    decision = decideDocWrite({
      intent: parseDocWriteIntent(
        {
          schema: "doc-write-intent/v1",
          executionId: null,
          baseLedgerSha: cut,
          changes: [
            {
              path: pdfPath,
              baseBlobSha256: claimed.candidate.sha256,
              policyId: OPAQUE_TEXTUAL_POLICY_ID,
              candidate: {
                ref: `doc-sync-claims/${editedSha}`,
                sha256: editedSha,
                size: edited.byteLength,
                mediaType: "text/x-harness-opaque",
              },
            },
          ],
        },
        "canonical",
      ),
      opId: "op_historical_claim_edit",
      eventId: "event-historical-claim-edit",
      workspaceRevision: 134509,
      actor: { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } },
      source: "local",
      occurredAt: "2026-10-22T00:00:00.000Z",
      currentLedgerSha: cut,
      lease: null,
      authorizationDecision: null,
      documents: [
        {
          path: pdfPath,
          blobSha256: claimed.candidate.sha256,
          size: claimed.candidate.size,
          mediaType: claimed.candidate.mediaType,
          policyId: claimed.policyId,
          body: Buffer.from(original).toString("utf8"),
          workspaceRevision: 134508,
        },
      ],
      claims: [edited],
    });
  assert.equal(decision.accepted, true, JSON.stringify(decision));
  if (!decision.accepted) return;
  const written = decision.event.payload.changes[0]!;
  // The old row is not re-stamped: one entry writes it under the policy it already has.
  assert.deepEqual(
    [written.policyId, written.candidate.mediaType, written.candidate.sha256],
    [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", editedSha],
  );
  assert.equal("policyUpgrade" in written, false);
});

describe("historical-write-source", () => {
  // Consolidated from packages/storage/test/store/historical-write-source.integration.test.ts

  function fixture(schema: string, name = "accepted.json") {
    return JSON.parse(
      readFileSync(new URL(`../../../kernel/fixtures/canonical-events/${schema}/${name}`, import.meta.url), "utf8"),
    );
  }

  test("cold generation3 replay preserves historical bootstrap, execution, documents and relation bytes", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-historical-source-"));
    const source = { kind: "assignment", assignmentId: "fixture-assignment", nodeId: "fixture-node" };
    const bootstrap = fixture("task-bootstrap-event-v1");
    const started = fixture("task-event-v1", "accepted-execution-started-79f70e21711f.json");
    const relation = fixture("relation-event-v1");
    const snapshotValue = { schema: "preset-snapshot/v1", id: "fixture-preset" };
    const digest = `sha256:${sha256Text(stableStringify(snapshotValue))}`;
    const snapshotBody = stableStringify({ ...snapshotValue, digest }) + "\n";
    const documentBody = "# Preserved historical plan\n";
    const packagePath = `tasks/${bootstrap.taskId}-fixture`;
    bootstrap.payload.task.presetSnapshotDigest = digest;
    bootstrap.payload.presetSnapshotClaim = {
      digest,
      sha256: sha256Text(snapshotBody),
      size: Buffer.byteLength(snapshotBody),
      mediaType: "application/json",
    };
    bootstrap.payload.initialDocumentClaims = [
      {
        path: `${packagePath}/task_plan.md`,
        sha256: sha256Text(documentBody),
        size: Buffer.byteLength(documentBody),
        mediaType: "text/markdown",
        owner: "doc-sync",
        policyId: "markdown-body-replaceable/v1",
      },
    ];
    started.taskId = bootstrap.taskId;
    started.payload.task = { ...bootstrap.payload.task, status: "active" };
    started.payload.execution.taskId = bootstrap.taskId;
    started.payload.execution.gateRuns = [];
    started.payload.lease.taskId = bootstrap.taskId;
    started.payload.lease.source = source;
    started.payload.previousHolder.taskId = bootstrap.taskId;
    started.payload.previousHolder.source = source;
    // Document bodies are represented by the bootstrap claims for this isolated replay fixture.
    started.payload.documentClaims = [];
    const record = relation.payload.relation;
    record.source = `execution/${started.payload.execution.executionId}`;
    record.target = `task/${bootstrap.taskId}`;
    record.type = "relates";
    record.targetObservedVersion = 2;
    record.relation_id = deriveRelationId(record);
    relation.relationId = record.relation_id;
    const events = [bootstrap, started, relation].map((event, index) => ({
      ...event,
      source,
      workspaceRevision: index + 1,
    }));
    let reader: ReturnType<typeof makeTaskEventReader> | undefined;
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      initRepo(rootDir);
      activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId: "historical-fixture" });
      const databasePath = sqliteLedgerPath(rootDir, 3);
      // Build a stopped, sanitized historical fixture. No live writer or production ledger is used.
      const empty = openSqliteEventStore({ rootInput: rootDir, repoId: "historical-fixture", generation: 3 });
      empty.close();
      const db = new DatabaseSync(databasePath);
      try {
        const insert = db.prepare(
          "INSERT INTO event(revision, op_id, event_json, digest, occurred_at, recorded_at) VALUES(?,?,?,?,?,?)",
        );
        for (const event of events) {
          const body = serializeCanonicalEventUnchecked(event);
          insert.run(
            event.workspaceRevision,
            event.opId,
            body,
            `sha256:${sha256Text(body)}`,
            event.occurredAt,
            event.occurredAt,
          );
        }
        db.prepare("UPDATE ledger_meta SET revision=? WHERE singleton=1").run(events.length);
      } finally {
        db.close();
      }
      for (const body of [snapshotBody, documentBody]) {
        const objectPath = sqliteContentObjectPath(rootDir, sha256Text(body), 3);
        mkdirSync(path.dirname(objectPath), { recursive: true });
        writeFileSync(objectPath, body);
      }
      const before = readFileSync(databasePath);
      const bodies = events.map(serializeCanonicalEventUnchecked);
      reader = makeTaskEventReader({ rootDir, repoId: "historical-fixture", generation: 3 });
      assert.equal(reader.read().revision, 3);
      for (const event of reader.read().events)
        assert.deepEqual(parseCanonicalEvent(bodies[event.workspaceRevision - 1]!), event);
      projection = makeTaskProjection({ rootDir, eventStore: reader });
      projection.rebuild();
      const state = projection.read(bootstrap.taskId);
      assert.deepEqual(state.snapshot.task, started.payload.task);
      assert.deepEqual(state.snapshot.executions[0], started.payload.execution);
      assert.deepEqual(state.snapshot.lease?.source, source);
      assert.equal(state.packagePath, packagePath);
      assert.equal(projection.readDocument(`${packagePath}/task_plan.md`).document?.body, documentBody);
      assert.deepEqual(projection.readPresetSnapshot(digest as `sha256:${string}`).snapshot, JSON.parse(snapshotBody));
      const edge = projection.readRelationEdge(record.relation_id);
      assert.equal(edge?.sourceRef, record.source);
      assert.equal(edge?.targetRef, record.target);
      assert.equal(edge?.relationType, "relates");
      assert.deepEqual(edge?.entity.provenance.source, source);
      projection.close();
      projection = undefined;
      await reader.drain();
      reader = undefined;
      assert.deepEqual(readFileSync(databasePath), before, "read-only replay must preserve the entire ledger");
      // A mutable reopen may rebuild query indexes; event bytes and digests must still remain exact.
      const writer = makeTaskEventStore({
        rootDir,
        repoId: "historical-fixture",
        generation: 3,
        activationPreflight: () => {},
      });
      try {
        assert.throws(
          () => writer.append({ event: events[0], plan: taskBootstrapWritePlan(events[0]), blobs: [] }),
          /current event shape/u,
        );
      } finally {
        await writer.drain();
      }
      const reopened = openSqliteEventStore({
        databasePath,
        repoId: "historical-fixture",
        generation: 3,
        readOnly: true,
      });
      try {
        assert.deepEqual(
          reopened.eventRows().map((row) => row.eventJson),
          bodies,
        );
        assert.deepEqual(
          reopened.eventRows().map((row) => row.digest),
          bodies.map((body) => `sha256:${sha256Text(body)}`),
        );
      } finally {
        reopened.close();
      }
    } finally {
      projection?.close();
      await reader?.drain();
      removeTempRepository(rootDir);
    }
  });
});

describe("document-admission", () => {
  // Consolidated from packages/storage/test/store/document-admission.integration.test.ts

  test("SQLite document admission: stateful replacement, preceding heads, rollback and exact replay", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-document-admission-"));
    initRepo(rootDir);
    writeFileSync(path.join(rootDir, "harness/harness.yaml"), admissionSettingsBase);
    const repoId = "document-admission",
      store = makeTaskEventStore({ rootDir, repoId });
    try {
      await assertDocumentAdmission({
        rootDir,
        docStore: store,
        append: store.append,
        snapshot: () => {
          const reader = openSqliteEventStore({ repoId, rootInput: rootDir, readOnly: true });
          try {
            return {
              head: store.currentCut(),
              events: reader.eventRows(),
              outcomes: reader.outcomes(),
              position: reader.replicationPosition(),
              blobs: reader.contentObjectDigests(),
              documents: reader
                .events()
                .flatMap((event) =>
                  [...canonicalDocumentClaims(event), ...canonicalDocumentRetirements(event)].map((claim) => [
                    claim.path,
                    reader.documentHead(claim.path),
                  ]),
                ),
            };
          } finally {
            reader.close();
          }
        },
      });
    } finally {
      await store.drain();
      removeTempRepository(rootDir);
    }
  });
});

describe("document-metadata", () => {
  // Consolidated from packages/storage/test/store/document-metadata.integration.test.ts

  test("document lists and revision reads do not fetch or parse inline document bodies", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = projectionFixture(rootDir);
      applyDecision(fixture, proposal(1, "dec_METADATA"));
      const { projection } = fixture;
      const db = new DatabaseSync(projection.path),
        path = "tasks/task-large/artifacts/report.md";
      const insert = db.prepare(
        "INSERT OR REPLACE INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)",
      );
      const bodySizes = [128, 32 * 1024 * 1024];
      const timings: number[] = [];
      try {
        for (const size of bodySizes) {
          insert.run(
            path,
            7,
            JSON.stringify({
              path,
              workspaceRevision: 7,
              body: "x".repeat(size),
              blobSha256: "sha256:fixture",
              size,
              mediaType: "text/markdown",
              policyId: "fixture",
            }),
          );
          insert.run(
            "decisions/decision-dec_METADATA/decision.md",
            7,
            JSON.stringify({
              path: "decisions/decision-dec_METADATA/decision.md",
              workspaceRevision: 7,
              body: "x".repeat(size),
              blobSha256: "sha256:fixture",
              size,
              mediaType: "text/markdown",
              policyId: "fixture",
            }),
          );
          const parse = JSON.parse;
          const guard = t.mock.method(JSON, "parse", (text: string, ...args: unknown[]) => {
            assert.ok(text.length < 1024 * 1024, "metadata read parsed a document body");
            return Reflect.apply(parse, JSON, [text, ...args]);
          });
          const start = performance.now();
          for (let sample = 0; sample < 50; sample++) {
            assert.deepEqual(projection.readDocumentMetadata(path).document, { path, workspaceRevision: 7 });
            assert.equal(projection.readDecisions(["dec_METADATA"], false).decisions[0]?.body, null);
            assert.equal(projection.readDecision("dec_METADATA", false).decision?.body, null);
            const documents = projection.readDocuments("tasks/").documents;
            assert.deepEqual(documents, [
              { path, blobSha256: "sha256:fixture", size, mediaType: "text/markdown", policyId: "fixture" },
            ]);
          }
          timings.push(performance.now() - start);
          guard.mock.restore();
        }
        assert.ok(timings[1]! < Math.max(100, timings[0]! * 5), JSON.stringify({ bodySizes, timings }));
        assert.equal(projection.readDocument(path).document?.body.length, bodySizes[1]);
        assert.equal(projection.readDocumentMetadata("missing").document, null);
        t.diagnostic(`metadata-body-size-comparison=${JSON.stringify({ bodySizes, timings, samples: 50 })}`);
      } finally {
        db.close();
        projection.close();
      }
    });
  });

  test("SQLite document prefix pages use the path index and terminate after the final page", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = projectionFixture(rootDir);
      applyDecision(fixture, proposal(1, "dec_DOCUMENT_PAGES"));
      const { projection } = fixture,
        db = new DatabaseSync(projection.path);
      try {
        const insert = db.prepare("INSERT INTO document(path,workspace_revision,value_json) VALUES(?,1,?)");
        db.exec("BEGIN");
        for (let n = 0; n < 100000; n++) {
          const path = `history/${String(n).padStart(6, "0")}`;
          insert.run(path, JSON.stringify({ path, blobSha256: "digest", size: 1, mediaType: "text/plain" }));
        }
        for (const path of ["target/%_/a", "target/%_/b", "target/%_/深😀", "target/other"])
          insert.run(path, JSON.stringify({ path, blobSha256: "digest", size: 1, mediaType: "text/plain" }));
        db.exec("COMMIT");
        const plans: unknown[] = [],
          prepare = DatabaseSync.prototype.prepare;
        const guard = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
          const statement = Reflect.apply(prepare, this, [sql]);
          if (!sql.includes("FROM document WHERE path")) return statement;
          const explain = (query: string) => Reflect.apply(prepare, this, [query]);
          return new Proxy(statement, {
            get(target, key) {
              if (key === "all")
                return (...values: unknown[]) => {
                  const explained = explain(`EXPLAIN QUERY PLAN ${sql}`);
                  plans.push(Reflect.apply(explained.all, explained, values));
                  return Reflect.apply(target.all, target, values);
                };
              const value: unknown = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        });
        try {
          const first = projection.readDocuments("target/%_/", { limit: 2 });
          assert.deepEqual(
            first.documents.map((row) => row.path),
            ["target/%_/a", "target/%_/b"],
          );
          assert.equal(first.page!.nextPath, "target/%_/b");
          const last = projection.readDocuments("target/%_/", { limit: 2, afterPath: first.page!.nextPath! });
          assert.deepEqual(
            last.documents.map((row) => row.path),
            ["target/%_/深😀"],
          );
          assert.equal(last.page!.nextPath, null);
          assert.deepEqual(
            projection.readDocuments("target/%_/", { limit: 2, afterPath: "target/%_/深😀" }).documents,
            [],
          );
          const changed = {
            path: "target/changed",
            blobSha256: "digest",
            size: 1,
            mediaType: "text/plain",
            policyId: "fixture",
          };
          db.prepare("INSERT INTO document(path,workspace_revision,value_json) VALUES(?,2,?)").run(
            changed.path,
            JSON.stringify(changed),
          );
          db.prepare("INSERT INTO document_history(path,workspace_revision,value_json) VALUES(?,3,?)").run(
            "target/retired",
            JSON.stringify({ ...changed, path: "target/retired" }),
          );
          assert.deepEqual(
            projection.readDocuments("", { limit: 2, afterRevision: 1, includeHistory: true }).documents,
            [
              { ...changed, retired: false },
              { ...changed, path: "target/retired", retired: true },
            ],
          );
          assert.ok(plans.length >= 2);
          for (const rows of plans as { detail: string }[][])
            for (const row of rows)
              assert.match(row.detail, /SEARCH document USING (?:COVERING )?INDEX .*\(path>\? AND path<\?\)/u);
          t.diagnostic(`SQLITE_DOCUMENT_INDEX ${JSON.stringify(plans)}`);
        } finally {
          guard.mock.restore();
        }
      } finally {
        db.close();
        projection.close();
      }
    });
  });
});

describe("fact-fts-performance", () => {
  // Consolidated from packages/storage/test/store/fact-fts-performance.test.ts

  test("100k Fact FTS exact searches stay indexed with p95 below 10ms", (context) => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      createFactProjectionTables(db);
      createDecisionProjectionTables(db);
      db.exec(
        "CREATE TABLE document (path TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, value_json TEXT NOT NULL)",
      );
      const insertFact = db.prepare(
        "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare("INSERT INTO fact_fts(fact_id, statement, evidence_source) VALUES (?, ?, ?)");
      db.exec("BEGIN");
      for (let index = 0; index < 100_000; index += 1) {
        const taskId = `task-${index % 100}`,
          factId = `F-${String(index).padStart(8, "0")}`,
          statement = `Indexed observation token${index}`;
        const row: Omit<FactProjectionRow, "state"> = {
          schema: "fact-row/v1",
          ref: `fact/${factId}`,
          taskId,
          factId,
          statement,
          evidenceSource: "performance fixture",
          observedAt: "2026-08-13T00:00:00.000Z",
          confidence: "high",
          memoryClass: "semantic",
          memoryTags: [],
          provenance: [{ runtime: "human", sessionId: "performance", boundAt: "2026-08-13T00:00:00.000Z" }],
          actor: { principal: { personId: "performance" }, executor: null },
          source: "local",
          occurredAt: "2026-08-13T00:00:00.000Z",
          workspaceRevision: index + 1,
        };
        insertFact.run(
          taskId,
          factId,
          row.ref,
          statement,
          row.evidenceSource,
          row.observedAt,
          row.confidence,
          row.memoryClass,
          `op-${index}`,
          index + 1,
          JSON.stringify(row),
        );
        insertFts.run(factId, statement, row.evidenceSource);
      }
      db.exec("COMMIT");

      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT rowid FROM fact_fts WHERE fact_fts MATCH ?")
        .all('"token99999"') as unknown as readonly { readonly detail: string }[];
      assert.equal(
        plan.some(({ detail }) => /VIRTUAL TABLE INDEX/u.test(detail)),
        true,
        JSON.stringify(plan),
      );
      searchFactRowsPage(db, { query: "token99999", taskId: "task-99" });
      const samples: number[] = [];
      for (let index = 0; index < 200; index += 1) {
        const target = 99_800 + index,
          startedAt = performance.now();
        const rows = searchFactRowsPage(db, { query: `token${target}`, taskId: `task-${target % 100}` }).rows;
        samples.push(performance.now() - startedAt);
        assert.equal(rows[0]?.factId, `F-${String(target).padStart(8, "0")}`);
      }
      samples.sort((left, right) => left - right);
      const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
      context.diagnostic(`fact-fts rows=100000 samples=200 p95=${p95.toFixed(3)}ms`);
      assertPerformanceBudget(p95, 10, `100k Fact FTS p95 ${p95.toFixed(3)}ms exceeded 10ms`);
      assert.equal(
        readFactGraphRows(db).facts.length,
        100_000,
        "triadic Fact rows must not inherit the 100-result search limit",
      );
      assert.equal(
        searchFactRowsPage(db, { taskId: "task-0" }).rows.length,
        1_000,
        "fact search must return every match instead of silently truncating",
      );
    } finally {
      db.close();
    }
  });

  test("10k Decision FTS searches stay indexed after refresh with p95 below 10ms", (context) => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      createFactProjectionTables(db);
      createDecisionProjectionTables(db);
      db.exec(
        "CREATE TABLE document(path TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, value_json TEXT NOT NULL)",
      );
      const insert = db.prepare(
        "INSERT INTO decision(decision_id,decision_sort_key,state,title,question,risk_tier,urgency,vertical,preset,decision_class,applies_json,proposer_json,arbiter_json,proposed_at,decided_at,workspace_revision) VALUES (?, ?, 'proposed', ?, ?, 'high', 'medium', 'performance', 'default', 'ordinary', ?, ?, NULL, ?, NULL, ?)",
      );
      const insertFts = db.prepare(
          "INSERT INTO decision_fts(decision_id,title,question,option_text,claim_text,body) VALUES (?, ?, ?, '', '', '')",
        ),
        applies = JSON.stringify({ modules: ["kernel"], productLines: [] }),
        proposer = JSON.stringify({ principal: { personId: "performance" }, executor: null });
      db.exec("BEGIN");
      for (let index = 0; index < 10_000; index += 1) {
        const id = `dec_PERF_${String(index).padStart(5, "0")}`,
          title = `Indexed Decision token${index}`,
          question = `Should token${index} ship?`;
        insert.run(
          id,
          decisionIdSortKey(id),
          title,
          question,
          applies,
          proposer,
          "2026-08-13T00:00:00.000Z",
          index + 1,
        );
        insertFts.run(id, title, question);
      }
      db.exec("COMMIT");
      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT decision_id FROM decision_fts WHERE decision_fts MATCH ?")
        .all('"token9999"') as unknown as readonly { readonly detail: string }[];
      assert.equal(
        plan.some(({ detail }) => /VIRTUAL TABLE INDEX/u.test(detail)),
        true,
        JSON.stringify(plan),
      );
      db.prepare("DELETE FROM decision_fts WHERE decision_id='dec_PERF_00000'").run();
      db.prepare(
        "INSERT INTO decision_fts VALUES ('dec_PERF_00000','Refreshed token0','Should token0 ship?','','','')",
      ).run();
      assert.equal(listDecisionRowsPage(db, { search: "token0" }).rows[0]?.decisionId, "dec_PERF_00000");
      assert.equal(
        listDecisionRowsPage(db, {}).rows.length,
        10_000,
        "decision list must return every row instead of silently truncating",
      );
      const samples: number[] = [];
      for (let index = 0; index < 200; index += 1) {
        const target = 9_800 + index,
          startedAt = performance.now(),
          rows = listDecisionRowsPage(db, { search: `token${target}` }).rows;
        samples.push(performance.now() - startedAt);
        assert.equal(rows[0]?.decisionId, `dec_PERF_${String(target).padStart(5, "0")}`);
      }
      samples.sort((left, right) => left - right);
      const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
      context.diagnostic(`decision-fts rows=10000 samples=200 p95=${p95.toFixed(3)}ms`);
      assertPerformanceBudget(p95, 10, `10k Decision FTS p95 ${p95.toFixed(3)}ms exceeded 10ms`);
    } finally {
      db.close();
    }
  });

  test("fact liveness lookup stays stable as unrelated active edges grow", (context) => {
    const measure = (edgeCount: number): number => {
      const db = new DatabaseSync(":memory:");
      try {
        createRelationGraphProjectionTables(db);
        createFactProjectionTables(db);
        db.exec(
          "CREATE TABLE document (path TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, value_json TEXT NOT NULL)",
        );
        db.prepare(
          "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          "task-0",
          "F-00000000",
          "fact/F-00000000",
          "liveness target",
          "performance fixture",
          "2026-08-13T00:00:00.000Z",
          "high",
          "semantic",
          "op-0",
          1,
          JSON.stringify({
            schema: "fact-row/v1",
            ref: "fact/F-00000000",
            taskId: "task-0",
            factId: "F-00000000",
            statement: "liveness target",
            evidenceSource: "performance fixture",
            observedAt: "2026-08-13T00:00:00.000Z",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
            provenance: [],
            actor: { principal: { personId: "performance" }, executor: null },
            source: "local",
            occurredAt: "2026-08-13T00:00:00.000Z",
            workspaceRevision: 1,
          }),
        );
        const insert = db.prepare(
          "INSERT INTO relation_edge VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, 'current', NULL)",
        );
        db.exec("BEGIN");
        for (let index = 0; index < edgeCount; index += 1)
          insert.run(
            `rel-${index}`,
            `fact/source-${index}`,
            `fact/other-${index}`,
            "evidenced-by",
            "fact/source",
            index + 1,
            "2026-08-13T00:00:00.000Z",
            "{}",
          );
        db.exec("COMMIT");
        searchFactRowsPage(db, { refs: ["fact/F-00000000"] });
        const samples: number[] = [];
        for (let index = 0; index < 20; index += 1) {
          const startedAt = performance.now();
          searchFactRowsPage(db, { refs: ["fact/F-00000000"] });
          samples.push(performance.now() - startedAt);
        }
        samples.sort((left, right) => left - right);
        return samples[Math.ceil(samples.length * 0.95) - 1]!;
      } finally {
        db.close();
      }
    };
    const p95_10k = measure(10_000),
      p95_100k = measure(100_000);
    context.diagnostic(`fact liveness p95: 10k=${p95_10k.toFixed(3)}ms 100k=${p95_100k.toFixed(3)}ms`);
    assert.ok(p95_100k <= p95_10k * 2 + 1, "liveness cost grew with unrelated active edges");
  });
});

// --- Wave 15 consolidated suites ---
describe("git-outbox-index", () => {
  const cases = createGitOutboxIndexCases();
  test("Git outbox keeps a certified checkout clean through selective removal, repair and later appends", cases.case0);
  test("attach repairs the index after the ref advances and the publisher exits before indexing", cases.case1);
  test("attach recovers a retirement already in Git while its preimage is still on disk", cases.case2);
  test("a warm outbox cut uses the same Git operations with thousands of unrelated index entries", cases.case3);
  test(
    "attach settles a relocated symlinked ledger repo whose stale published_commit_sha is absent",
    cases.meta0,
    cases.case4,
  );
  test(
    "attach recovers a relocated root-commit ledger when disk lags behind Git without parent^",
    cases.meta1,
    cases.case5,
  );
  describe("host-git-outbox", () => {
    test("SQLite acceptance spawns no Git and host recovery publishes the durable outbox exactly once", cases.case6);
    test("an old writer epoch cannot publish or acknowledge a pending Git outbox", cases.case7);
    test("host publication resumes after the accepting process exits without draining", cases.case8);
    test("delegated acceptance rejects an unfrozen write plan before sending it to the Writer", cases.case9);
    test("delegated acceptance validates corrupted content at the authoritative storage boundary", cases.case10);
    test("acknowledging an older Git cut retains newer canonical outbox baselines", cases.case11);
  });
  describe("git-path-admission", () => {
    test("Git's real index agrees with the portable Git metadata restrictions", cases.case12);
    test("invalid preceding document rejects the whole bundle before event, blob or outcome writes", cases.case13);
  });
  describe("local-version-control-settlement", () => {
    test("visible reclaims dead markers of both families in the directory it writes", cases.case14);
    test("a rejected owner cannot replace, delete, create directories or regress the index", cases.case15);
    test("changesFingerprint reads the worktree without rewriting the Git index", cases.case16);
  });
  describe("canonical-factory", () => {
    test("SQLite synchronous factories satisfy the shared canonical lifecycle contract", cases.case17);
    test("SQLite writer epoch factories preserve append fencing", cases.case18);
    test(
      "SQLite readEventWindow handles sub-ms truncation, ±23:59 offsets, equal endpoints, sparse gaps, and readTaskImportedEvent",
      cases.case19,
    );
    test(
      "SQLite readEventWindow sparse date-window pagination skips intervening non-matching revisions in O(matching page)",
      cases.case20,
    );
    test(
      "SQLite readEventWindow handles narrow intra-day, >32-day wide windows, and non-monotonic timestamps in revision ASC order",
      cases.case21,
    );
  });
});
