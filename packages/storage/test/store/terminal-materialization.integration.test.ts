// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applyEvent } from "../../src/projection/rebuildable-task-projection-event-application.ts";
import {
  applyCanonicalTree,
  makeTaskEventStore,
  makeTaskProjection,
  makeTaskProjectionReader,
  readNodeMaterializationDocuments,
} from "../../src/index.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { bundle, eventAt, initRepo } from "./task-event-store.fixtures.ts";
import { archivedFactUpgradeHistory, assertTerminalMaterialization } from "../terminal-materialization.fixture.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  compileDecisionWrite,
  type DecisionDocumentState,
  type DecisionEventDraftV1,
  decisionReviewContentDigest,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { resolveHarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { decisionReviewState } from "@harness-anything/kernel/internal/ports/decision-projection-model.ts";
import { actor, fact, proposal, taskCreated } from "./relation-graph-projection.fixtures.ts";
import {
  compileRelationCreatedEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import {
  deriveRelationId,
  type EntityRelationRecord,
  relationStrengthForType,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { openSqliteEventStore, sqliteLedgerPath } from "../../src/store/sqlite-event-store.ts";
import { readSqliteDirectoryClaims, readSqliteEntityDeclarations } from "../../src/store/sqlite-entity-declarations.ts";
import {
  compileEntityDeleted,
  compileEntityUpsert,
} from "@harness-anything/kernel/internal/domain/entity-event-compile.ts";
import { openEntityStore } from "../../src/store/entity-store.ts";
import { assertEntityFactory } from "../entity-factory.assertions.ts";
import { tmpdir } from "node:os";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { compileEntityDocumentRematerialization } from "@harness-anything/kernel/internal/domain/entity-document-event.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { createRelationGraphProjectionCases } from "./terminal-materialization.relation-graph.cases.ts";

test("SQLite terminal documents retain canonical holds and unlock incrementally", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId: "terminal-materialization", rootDir }),
      replayedBlobs = new Map<string, Uint8Array>(),
      projection = makeTaskProjection({
        rootDir,
        eventStore: {
          ...store,
          readContentBlob: (sha256) => replayedBlobs.get(sha256) ?? store.readContentBlob(sha256),
          readContentBlobSize: (sha256) => replayedBlobs.get(sha256)?.byteLength ?? store.readContentBlobSize(sha256),
        },
      });
    try {
      await assertTerminalMaterialization({
        append: (bundle) => {
          store.append(bundle);
          projection.apply(bundle.event, bundle.plan);
        },
        replayAcceptedDocument: (bundle) => {
          for (const blob of bundle.blobs) {
            replayedBlobs.set(blob.sha256, typeof blob.body === "string" ? Buffer.from(blob.body) : blob.body);
          }
          const db = new DatabaseSync(projection.path),
            event = bundle.event,
            readBlob = (sha256: string) => replayedBlobs.get(sha256) ?? store.readContentBlob(sha256);
          try {
            db.exec("BEGIN");
            if (event.schema === "doc-event/v1") {
              const invalid = {
                ...event,
                payload: {
                  ...event.payload,
                  changes: event.payload.changes.map((change) => ({ ...change, baseBlobSha256: "0".repeat(64) })),
                },
              };
              assert.throws(
                () => applyEvent(db, invalid, JSON.stringify(invalid), readBlob),
                /document base mismatch/u,
              );
              db.exec("ROLLBACK; BEGIN");
            }
            applyEvent(db, event, JSON.stringify(event), readBlob);
            db.exec("COMMIT");
          } finally {
            db.close();
          }
        },
        document: (path) => projection.readDocument(path).document,
        history: (path) => projection.readDocumentHistory(path).document,
        fact: (id) => projection.readFact(id).fact,
        decision: (id) => projection.readDecision(id).decision,
      });
    } finally {
      await store.drain();
      projection.close();
    }
  });
});

test("SQLite schema-38 archived Facts survive warm upgrade and match cold history", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId: "archived-fact-upgrade", rootDir });
    let projection = makeTaskProjection({ rootDir, eventStore: store });
    try {
      for (const bundle of archivedFactUpgradeHistory()) {
        store.append(bundle);
        projection.apply(bundle.event, bundle.plan);
      }
      const paths = ["facts/F-00000010.md", "facts/F-00000011.md"],
        expected = paths.map((path) => projection.readDocumentHistory(path).document),
        projectionPath = projection.path;
      projection.close();
      const db = new DatabaseSync(projectionPath);
      try {
        // Frozen pre-upgrade archive effect: no active or historical descriptor, same v38 cache.
        db.exec(
          "DELETE FROM document_history; DELETE FROM projection_maintenance WHERE key LIKE 'terminal-materialization%'",
        );
      } finally {
        db.close();
      }
      const unavailable = expected[0]!.blobSha256;
      assert.throws(
        () =>
          makeTaskProjection({
            rootDir,
            eventStore: {
              ...store,
              readContentBlob: (sha256) => (sha256 === unavailable ? null : store.readContentBlob(sha256)),
            },
          }),
        /projection document blob .* is unavailable/u,
      );
      const interrupted = new DatabaseSync(projectionPath);
      try {
        assert.equal(
          interrupted.prepare("SELECT COUNT(*) AS n FROM document_history").get()!.n,
          0,
          "partial recovery rolls back",
        );
        assert.equal(
          interrupted
            .prepare("SELECT COUNT(*) AS n FROM projection_maintenance WHERE key='terminal-materialization-history-v1'")
            .get()!.n,
          0,
          "failed recovery never commits its marker",
        );
      } finally {
        interrupted.close();
      }
      projection = makeTaskProjection({ rootDir, eventStore: store });
      assert.deepEqual(
        paths.map((path) => projection.readDocumentHistory(path).document),
        expected,
      );
      assert.ok(paths.every((path) => projection.readDocument(path).document === null));
      projection.close();
      projection = makeTaskProjection({ rootDir, eventStore: store });
      assert.deepEqual(
        paths.map((path) => projection.readDocumentHistory(path).document),
        expected,
        "reopen is idempotent",
      );
      projection.rebuild();
      assert.deepEqual(
        paths.map((path) => projection.readDocumentHistory(path).document),
        expected,
        "warm and cold histories agree",
      );
    } finally {
      await store.drain();
      projection.close();
    }
  });
});

describe("decision-directory-materialization", () => {
  // Consolidated from packages/storage/test/store/decision-directory-materialization.integration.test.ts

  // The real event follower and a later cold pass must both settle directory shells.
  test("Decision retirement prunes empty shells and preserves unindexed legacy bytes", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      let projection: ReturnType<typeof makeTaskProjection> | null = null;
      const repoId = "decision-directory-materialization",
        decisionId = "dec_DIRECTORY",
        logicalRoot = `decisions/decision-${decisionId}`,
        root = path.join(rootDir, "harness"),
        directory = path.join(root, logicalRoot),
        emptyShell = path.join(root, "decisions/decision-dec_EMPTY"),
        strayShell = path.join(root, "decisions/decision-dec_STRAY"),
        store = makeTaskEventStore({
          repoId,
          rootDir,
          readMaterializationDocuments: (forced, afterRevision, expectedRevision, previous) => {
            if (!projection) return null;
            return makeTaskProjectionReader({ rootDir, projectionPath: projection.path }).withSession((q) =>
              q.readCut().watermark !== expectedRevision
                ? null
                : readNodeMaterializationDocuments(q, "include_done", forced, afterRevision, previous),
            );
          },
        });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      try {
        const proposed = compileDecisionWrite({
          event: (() => {
            const draft = proposal(1, decisionId);
            if (draft.type !== "decision_proposed") throw new Error("expected proposal fixture");
            return { ...draft, payload: { ...draft.payload, provenance: fact(1).payload.provenance } };
          })(),
          currentDecision: null,
          currentRelations: [],
          currentDocument: null,
          decisionReviewRequirement: "off",
        });
        store.append(proposed);
        projection.apply(proposed.event, proposed.plan);
        const assertReviewCut = () => {
          const summary = projection!.listDecisions({}, "review").decisions[0]!,
            detail = projection!.readDecision(decisionId).decision!;
          assert.equal(summary.body, null);
          assert.ok(summary.listReview?.digest);
          for (const requirement of ["all", "medium_and_high", "high", "off"] as const)
            assert.deepEqual(decisionReviewState(summary, requirement), decisionReviewState(detail, requirement));
        };
        assertReviewCut();
        await store.settlePendingMaterialization?.("create Decision");
        assert.ok(existsSync(path.join(directory, "decision.md")));
        const current = reduceDecisionDocument(null, proposed.event),
          reportPath = `${logicalRoot}/artifacts/reports/review.md`,
          reportBody = "# Canonical review\n\nRetain this evidence in history.\n",
          reportClaim = {
            sha256: sha256Text(reportBody),
            size: Buffer.byteLength(reportBody),
            mediaType: "text/markdown",
          },
          reviewed = compileDecisionWrite({
            event: {
              ...proposal(2, decisionId),
              type: "decision_review_recorded",
              payload: {
                reviewId: "review-directory",
                reviewContentDigest: decisionReviewContentDigest(current, proposed.body),
                verdict: "approved",
                reason: "Reviewed directory retirement",
                findings: [],
                evidenceChecked: ["CH1"],
                reportRef: reportPath,
                carriedDocumentClaims: [
                  {
                    path: reportPath,
                    baseBlobSha256: null,
                    candidate: reportClaim,
                    policyId: "opaque-textual-whole-file/v1",
                    regionProofs: [],
                  },
                ],
              },
            },
            currentDecision: current,
            currentRelations: [],
            currentDocument: { blobSha256: proposed.event.payload.decisionDocumentClaim.sha256, body: proposed.body },
            decisionReviewRequirement: "off",
          });
        store.append({ ...reviewed, blobs: [...reviewed.blobs, { ...reportClaim, body: reportBody }] });
        projection.apply(reviewed.event, reviewed.plan);
        assertReviewCut();
        await store.settlePendingMaterialization?.("create canonical review");
        assert.equal(readFileSync(path.join(root, reportPath), "utf8"), reportBody);
        const retired = compileDecisionWrite({
          event: {
            ...proposal(3, decisionId),
            type: "decision_rejected",
            actor: { principal: { personId: "arbiter" }, executor: null },
            payload: { reason: "retire directory" },
          },
          currentDecision: reduceDecisionDocument(current, reviewed.event),
          currentRelations: [],
          currentDocument: { blobSha256: reviewed.event.payload.decisionDocumentClaim.sha256, body: reviewed.body },
          decisionReviewRequirement: "off",
        });
        store.append(retired);
        projection.apply(retired.event, retired.plan);
        assertReviewCut();
        await store.settlePendingMaterialization?.("retire Decision");
        assert.equal(existsSync(directory), false, "incremental retirement removes the empty Decision directory");
        assert.equal(projection.readDocumentHistory(reportPath).document?.body, reportBody);
        mkdirSync(emptyShell, { recursive: true });
        mkdirSync(strayShell, { recursive: true });
        writeFileSync(path.join(strayShell, "legacy-report.md"), "unindexed user bytes\n");
        store.materialize({ preview: true });
        assert.ok(existsSync(emptyShell), "preview cannot remove directories");
        store.materialize();
        assert.equal(existsSync(emptyShell), false, "cold materialize reconciles shells absent from Git's tree");
        assert.equal(readFileSync(path.join(strayShell, "legacy-report.md"), "utf8"), "unindexed user bytes\n");
      } finally {
        await store.drain();
        projection.close();
      }
    });
  });

  test("canonical tree followers prune retired report parents and cold empty shells", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const layout = resolveHarnessLayout({ rootDir, layoutOverrides: { authoredRoot: "authored" } }),
        authoredRoot = layout.authoredRoot,
        markerPath = path.join(rootDir, "marker.json"),
        logical = "decisions/decision-dec_TREE/artifacts/reports/review.md",
        body = "canonical review\n",
        input = {
          layout,
          markerPath,
          generation: 1,
          revision: 1,
          entries: new Map([[logical, { sha256: sha256Text(body) }]]),
          readContent: () => Buffer.from(body),
        };
      applyCanonicalTree(input);
      const empty = path.join(authoredRoot, "decisions/decision-dec_EMPTY"),
        stray = path.join(authoredRoot, "decisions/decision-dec_STRAY");
      mkdirSync(empty);
      mkdirSync(stray);
      writeFileSync(path.join(stray, "legacy.md"), "unindexed bytes");
      const retired = { ...input, revision: 2, entries: new Map(), changedPaths: [logical] };
      applyCanonicalTree({ ...retired, preview: true });
      assert.ok(existsSync(path.join(authoredRoot, logical)), "preview preserves canonical files");
      applyCanonicalTree(retired);
      assert.equal(existsSync(path.join(authoredRoot, "decisions/decision-dec_TREE")), false);
      assert.ok(existsSync(empty), "incremental settlement only touches retired path parents");
      applyCanonicalTree({ ...input, revision: 2, entries: new Map() });
      assert.equal(existsSync(empty), false);
      assert.equal(readFileSync(path.join(stray, "legacy.md"), "utf8"), "unindexed bytes");
    });
  });

  test("canonical tree prunes nested empty decision subdirs and deletes only verified historical copies", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const layout = resolveHarnessLayout({ rootDir, layoutOverrides: { authoredRoot: "authored" } }),
        authoredRoot = layout.authoredRoot,
        markerPath = path.join(rootDir, "marker.json"),
        retiredPath = "decisions/decision-dec_NEST/artifacts/reports/review.md",
        modifiedPath = "decisions/decision-dec_DIRTY/artifacts/reports/edited.md",
        coldMatchPath = "decisions/decision-dec_COLD/artifacts/reports/archived.md",
        coldDirtyPath = "decisions/decision-dec_COLD_DIRTY/artifacts/reports/local.md",
        unindexedPath = "decisions/decision-dec_UNINDEXED/artifacts/reports/new.md",
        nestedEmpty = path.join(authoredRoot, "decisions/decision-dec_SHELL/artifacts/empty/deep"),
        bodyA = "canonical review\n",
        bodyB = "original ingested\n",
        bodyC = "archived copy\n",
        historical = new Map([
          [coldMatchPath, { blobSha256: sha256Text(bodyC) }],
          [coldDirtyPath, { blobSha256: sha256Text(bodyB) }],
        ]);

      applyCanonicalTree({
        layout,
        markerPath,
        generation: 1,
        revision: 1,
        entries: new Map([
          [retiredPath, { sha256: sha256Text(bodyA) }],
          [modifiedPath, { sha256: sha256Text(bodyB) }],
        ]),
        readContent: (logical) => Buffer.from(logical === retiredPath ? bodyA : bodyB),
      });

      // Simulate un-pruned nested empty dir under dec_NEST plus local edit on dec_DIRTY.
      mkdirSync(path.join(authoredRoot, "decisions/decision-dec_NEST/artifacts/empty/deep"), { recursive: true });
      writeFileSync(path.join(authoredRoot, modifiedPath), "local uncommitted edit\n");

      const incremental = applyCanonicalTree({
        layout,
        markerPath,
        generation: 1,
        revision: 2,
        entries: new Map(),
        changedPaths: [retiredPath, modifiedPath],
        acceptedRetired: new Map([[modifiedPath, sha256Text(bodyB)]]),
        readContent: () => Buffer.alloc(0),
      });
      assert.equal(
        existsSync(path.join(authoredRoot, "decisions/decision-dec_NEST")),
        false,
        "incremental retirement recursively prunes nested empty artifacts subdirectories",
      );
      assert.equal(
        readFileSync(path.join(authoredRoot, modifiedPath), "utf8"),
        "local uncommitted edit\n",
        "incremental retirement never deletes locally edited files whose sha256 differs from acceptedRetired",
      );
      assert.ok(incremental.dirtyPaths.includes(modifiedPath));

      // Cold pass: nested empty shell, exact historical match, modified historical file, and unindexed local file.
      mkdirSync(nestedEmpty, { recursive: true });
      mkdirSync(path.dirname(path.join(authoredRoot, coldMatchPath)), { recursive: true });
      writeFileSync(path.join(authoredRoot, coldMatchPath), bodyC);
      mkdirSync(path.dirname(path.join(authoredRoot, coldDirtyPath)), { recursive: true });
      writeFileSync(path.join(authoredRoot, coldDirtyPath), "user modified after archive\n");
      mkdirSync(path.dirname(path.join(authoredRoot, unindexedPath)), { recursive: true });
      writeFileSync(path.join(authoredRoot, unindexedPath), "un-ingested report\n");

      const cold = applyCanonicalTree({
        layout,
        markerPath,
        generation: 1,
        revision: 2,
        entries: new Map(),
        readHistoricalDocument: (logical) => historical.get(logical) ?? null,
        readContent: () => Buffer.alloc(0),
      });
      assert.equal(
        existsSync(path.join(authoredRoot, "decisions/decision-dec_SHELL")),
        false,
        "cold pass recursively prunes nested empty decision shells bottom-up",
      );
      assert.equal(
        existsSync(path.join(authoredRoot, "decisions/decision-dec_COLD")),
        false,
        "cold pass removes stale previously-ingested files matching document_history sha256",
      );
      assert.equal(
        readFileSync(path.join(authoredRoot, coldDirtyPath), "utf8"),
        "user modified after archive\n",
        "cold pass preserves modified historical files",
      );
      assert.ok(cold.dirtyPaths.includes(coldDirtyPath));
      assert.equal(
        readFileSync(path.join(authoredRoot, unindexedPath), "utf8"),
        "un-ingested report\n",
        "cold pass never blind-deletes un-ingested local reports",
      );
    });
  });

  test("terminal-materialization-v1 upgrade converges legacy zero-hold retired Decision and artifacts to dematerialized_terminal", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      let projection: ReturnType<typeof makeTaskProjection> | null = null;
      const repoId = "legacy-v1-decision-upgrade",
        decisionId = "dec_LEGACY_V1",
        logicalRoot = `decisions/decision-${decisionId}`,
        reportPath = `${logicalRoot}/artifacts/reports/review.md`,
        reportBody = "# Legacy report\n\nNeeds archive on v1->v2 upgrade.\n",
        reportClaim = {
          sha256: sha256Text(reportBody),
          size: Buffer.byteLength(reportBody),
          mediaType: "text/markdown",
        },
        store = makeTaskEventStore({
          repoId,
          rootDir,
          readMaterializationDocuments: (forced, afterRevision, expectedRevision, previous) => {
            if (!projection) return null;
            return makeTaskProjectionReader({ rootDir, projectionPath: projection.path }).withSession((q) =>
              q.readCut().watermark !== expectedRevision
                ? null
                : readNodeMaterializationDocuments(q, "include_done", forced, afterRevision, previous),
            );
          },
        });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const projectionPath = projection.path;
      try {
        const proposed = compileDecisionWrite({
          event: (() => {
            const draft = proposal(1, decisionId);
            if (draft.type !== "decision_proposed") throw new Error("expected proposal fixture");
            return { ...draft, payload: { ...draft.payload, provenance: fact(1).payload.provenance } };
          })(),
          currentDecision: null,
          currentRelations: [],
          currentDocument: null,
          decisionReviewRequirement: "off",
        });
        store.append(proposed);
        projection.apply(proposed.event, proposed.plan);

        const current = reduceDecisionDocument(null, proposed.event),
          reviewed = compileDecisionWrite({
            event: {
              ...proposal(2, decisionId),
              type: "decision_review_recorded",
              payload: {
                reviewId: "review-legacy-v1",
                reviewContentDigest: decisionReviewContentDigest(current, proposed.body),
                verdict: "approved",
                reason: "Legacy artifact coverage",
                findings: [],
                evidenceChecked: ["CH1"],
                reportRef: reportPath,
                carriedDocumentClaims: [
                  {
                    path: reportPath,
                    baseBlobSha256: null,
                    candidate: reportClaim,
                    policyId: "opaque-textual-whole-file/v1",
                    regionProofs: [],
                  },
                ],
              },
            },
            currentDecision: current,
            currentRelations: [],
            currentDocument: { blobSha256: proposed.event.payload.decisionDocumentClaim.sha256, body: proposed.body },
            decisionReviewRequirement: "off",
          });
        store.append({ ...reviewed, blobs: [...reviewed.blobs, { ...reportClaim, body: reportBody }] });
        projection.apply(reviewed.event, reviewed.plan);

        const retired = compileDecisionWrite({
          event: {
            ...proposal(3, decisionId),
            type: "decision_rejected",
            actor: { principal: { personId: "arbiter" }, executor: null },
            payload: { reason: "retire legacy" },
          },
          currentDecision: reduceDecisionDocument(current, reviewed.event),
          currentRelations: [],
          currentDocument: { blobSha256: reviewed.event.payload.decisionDocumentClaim.sha256, body: reviewed.body },
          decisionReviewRequirement: "off",
        });
        store.append(retired);
        projection.apply(retired.event, retired.plan);
        await store.settlePendingMaterialization?.("settle before simulating legacy v1 state");

        // Re-open raw SQLite to simulate a pre-fix DB whose v1 migration marked the retired Decision
        // still materialized while leaving decision.md + artifacts in active document rows (and on disk).
        const activeDecisionDoc = projection.readDocumentHistory(`${logicalRoot}/decision.md`).document!,
          activeReportDoc = projection.readDocumentHistory(reportPath).document!;
        assert.ok(activeDecisionDoc && activeReportDoc);
        projection.close();

        const raw = new DatabaseSync(projectionPath);
        try {
          raw
            .prepare(
              `UPDATE projection_maintenance
                  SET key = 'terminal-materialization-v1'
                WHERE key = 'terminal-materialization-v2'`,
            )
            .run();
          raw
            .prepare(
              `INSERT OR REPLACE INTO document(path, workspace_revision, value_json)
               SELECT path, workspace_revision, value_json
                 FROM document_history
                WHERE path IN (?, ?)`,
            )
            .run(`${logicalRoot}/decision.md`, reportPath);
          raw
            .prepare(`DELETE FROM document_history WHERE path IN (?, ?)`)
            .run(`${logicalRoot}/decision.md`, reportPath);
        } finally {
          raw.close();
        }

        // Write stale previously-ingested files + nested empty dir on disk before cold store.materialize().
        const decisionDir = path.join(rootDir, "harness", logicalRoot);
        mkdirSync(path.join(decisionDir, "artifacts/empty/deep"), { recursive: true });
        mkdirSync(path.join(decisionDir, "artifacts/reports"), { recursive: true });
        writeFileSync(path.join(rootDir, "harness", `${logicalRoot}/decision.md`), activeDecisionDoc.body);
        writeFileSync(path.join(rootDir, "harness", reportPath), reportBody);

        projection = makeTaskProjection({ rootDir, eventStore: store });
        assert.equal(projection.readDecision(decisionId).decision?.materializationState, "dematerialized_terminal");
        assert.equal(projection.readDocument(`${logicalRoot}/decision.md`).document, null);
        assert.equal(projection.readDocument(reportPath).document, null);
        assert.equal(
          projection.readDocumentHistory(`${logicalRoot}/decision.md`).document?.body,
          activeDecisionDoc.body,
        );
        assert.equal(projection.readDocumentHistory(reportPath).document?.body, reportBody);

        store.materialize();
        assert.equal(
          existsSync(decisionDir),
          false,
          "cold materialize after v1->v2 upgrade clears legacy files & dirs",
        );
      } finally {
        await store.drain();
        projection.close();
      }
    });
  });
});

describe("ordinary-decision-auto-dematerialize", () => {
  // Consolidated from packages/storage/test/store/ordinary-decision-auto-dematerialize.test.ts

  test("ordinary Decision auto-dematerializes when all derived/implementing tasks reach terminal state and guards all boundaries", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "ordinary-convergence-test", rootDir });
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      let revision = 1;
      const decisions = new Map<string, { state: DecisionDocumentState; body: string; sha256: string }>();

      const applyDecision = (draft: DecisionEventDraftV1) => {
        const previous = decisions.get(draft.decisionId);
        const compiled = compileDecisionWrite({
          event:
            draft.type === "decision_proposed"
              ? { ...draft, payload: { ...draft.payload, provenance: fact(revision).payload.provenance } }
              : draft,
          currentDecision: previous?.state ?? null,
          currentRelations: projection.readDecision(draft.decisionId, false).decision?.relations ?? [],
          currentDocument: previous ? { blobSha256: previous.sha256, body: previous.body } : null,
          decisionReviewRequirement: "off",
        });
        store.append(compiled);
        projection.apply(compiled.event, compiled.plan);
        decisions.set(draft.decisionId, {
          state: reduceDecisionDocument(previous?.state ?? null, compiled.event),
          body: compiled.body,
          sha256: compiled.event.payload.decisionDocumentClaim.sha256,
        });
        revision += 1;
      };

      const acceptDecision = (decisionId: string, decisionClass: "ordinary" | "standing_policy" = "ordinary") => {
        const proposed = proposal(revision, decisionId);
        if (proposed.type !== "decision_proposed") throw new Error("expected proposal");
        applyDecision({
          ...proposed,
          payload: {
            ...proposed.payload,
            decisionClass,
            appliesTo:
              decisionClass === "standing_policy"
                ? { modules: ["packages/storage"], productLines: ["harness-anything"] }
                : proposed.payload.appliesTo,
          },
        });
        applyDecision({
          ...proposal(revision, decisionId),
          type: "decision_accepted",
          actor: { principal: { personId: "arbiter" }, executor: null },
          payload: {
            rationale: "Accepted for convergence test.",
            judgmentOnlyRationale: "Accepted in convergence test fixture.",
            ...(decisionClass === "standing_policy" ? { standingPolicy: true } : {}),
          },
        });
      };

      const taskSnapshots = new Map<string, Extract<TaskEventV1, { readonly type: "task_created" }>>();

      const createTask = (taskId: string) => {
        const event = taskCreated(revision, taskId);
        if (event.type !== "task_created") throw new Error("expected task_created");
        taskSnapshots.set(taskId, event);
        store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
        projection.apply(event, taskLifecycleWritePlan(event));
        revision += 1;
      };

      const setTaskStatus = (taskId: string, status: "done" | "cancelled") => {
        const created = taskSnapshots.get(taskId);
        if (!created) throw new Error(`missing task ${taskId}`);
        const event = {
          ...created,
          eventId: `event-${revision}`,
          opId: `op-task-${taskId}-${status}-${revision}`,
          workspaceRevision: revision,
          type: "task_transitioned" as const,
          payload: {
            task: {
              ...created.payload.task,
              status,
            },
            mutation: {
              command: "transition",
              reason: `Marked ${status} in convergence test.`,
              fields: ["status"],
            },
            documentClaims: [],
          },
        } as unknown as TaskEventV1;
        const plan = taskLifecycleWritePlan(event);
        store.append({ event, plan, blobs: [] });
        projection.apply(event, plan);
        revision += 1;
      };

      const relate = (source: string, target: string, type: EntityRelationRecord["type"]) => {
        const record: EntityRelationRecord = {
          relation_id: deriveRelationId({ source, target, type, direction: "directed" }),
          source,
          target,
          type,
          strength: relationStrengthForType(type),
          direction: "directed",
          origin: "declared",
          rationale: `Test ${type} relation.`,
          state: "active",
        };
        const event = compileRelationCreatedEvent({
          opId: `op-rel-${revision}`,
          record: {
            relation_id: record.relation_id,
            source: record.source,
            target: record.target,
            type: record.type,
            direction: record.direction,
            origin: record.origin,
            state: record.state,
            rationale: record.rationale,
            targetObservedVersion: null,
          },
          actor,
          source: "local",
          occurredAt: "2026-12-07T00:01:00.000Z",
          workspaceRevision: revision,
        });
        const plan = relationEventWritePlan(event);
        store.append({ event, plan, blobs: [] });
        projection.apply(event, plan);
        revision += 1;
      };

      try {
        // 1. Zero-derived-task guard: newly accepted ordinary decision stays materialized
        acceptDecision("dec_ORD_ZERO", "ordinary");
        assert.equal(projection.readDecision("dec_ORD_ZERO").decision?.materializationState, "materialized");
        assert.ok(projection.readDocument("decisions/decision-dec_ORD_ZERO/decision.md").document);

        // 2. Ordinary decision with two derived/implementing tasks: stays materialized until ALL tasks are terminal
        acceptDecision("dec_ORD_DONE", "ordinary");
        createTask("task_ord_1");
        createTask("task_ord_2");
        relate("decision/dec_ORD_DONE/CH1", "task/task_ord_1", "derives");
        relate("task/task_ord_2", "decision/dec_ORD_DONE", "implements");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");

        // First task done, second still planned -> still materialized
        setTaskStatus("task_ord_1", "done");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");
        assert.ok(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document);

        // Second task cancelled -> ALL derived/implementing tasks terminal -> auto-dematerialized!
        setTaskStatus("task_ord_2", "cancelled");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
        assert.equal(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document, null);
        assert.ok(projection.readDocumentHistory?.("decisions/decision-dec_ORD_DONE/decision.md").document);

        // Cold read via readDecision(id, true) STILL returns full decision body & metadata!
        const coldRead = projection.readDecision("dec_ORD_DONE", true).decision;
        assert.equal(coldRead?.state, "in_effect");
        assert.equal(coldRead?.materializationState, "dematerialized_terminal");
        assert.ok((coldRead?.body?.body.length ?? 0) > 0, "dematerialized ordinary decision remains cold-readable");

        // 3. Standing policy exemption: NEVER auto-dematerialized even when all derived tasks are done
        acceptDecision("dec_STANDING", "standing_policy");
        createTask("task_standing_1");
        relate("decision/dec_STANDING/CH1", "task/task_standing_1", "derives");
        setTaskStatus("task_standing_1", "done");
        assert.equal(projection.readDecision("dec_STANDING").decision?.materializationState, "materialized");
        assert.ok(projection.readDocument("decisions/decision-dec_STANDING/decision.md").document);

        // 4. Active downstream decision guard: blocks convergence even when derived task is done
        acceptDecision("dec_ORD_HELD", "ordinary");
        acceptDecision("dec_CHILD_ACTIVE", "ordinary");
        createTask("task_held_1");
        relate("decision/dec_ORD_HELD/CH1", "task/task_held_1", "derives");
        relate("decision/dec_CHILD_ACTIVE", "decision/dec_ORD_HELD", "refines");
        setTaskStatus("task_held_1", "done");
        assert.equal(projection.readDecision("dec_ORD_HELD").decision?.materializationState, "materialized");

        // Once downstream decision retires, dec_ORD_HELD converges and dematerializes!
        applyDecision({
          ...proposal(revision, "dec_CHILD_ACTIVE"),
          type: "decision_retired",
          payload: { reason: "Child retired." },
        });
        assert.equal(projection.readDecision("dec_ORD_HELD").decision?.materializationState, "dematerialized_terminal");

        // 5. Re-materialization when a new active task is later derived from a dematerialized ordinary decision
        createTask("task_ord_reopen");
        relate("decision/dec_ORD_DONE/CH1", "task/task_ord_reopen", "derives");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");
        assert.ok(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document);

        // Complete the new task -> dematerializes again, and explicit decision_retired still succeeds!
        setTaskStatus("task_ord_reopen", "done");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
        applyDecision({
          ...proposal(revision, "dec_ORD_DONE"),
          type: "decision_retired",
          payload: { reason: "Outcome met." },
        });
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.state, "outcome_retired");
        assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
      } finally {
        projection.close();
      }
    });
  });
});

describe("entity-declaration-index", () => {
  // Consolidated from packages/storage/test/store/entity-declaration-index.integration.test.ts

  test("SQLite current declarations skip tombstones and writer catch-up repairs an old index", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const repoId = "sqlite-entity-index",
        store = makeTaskEventStore({ rootDir, repoId });
      const database = new DatabaseSync(sqliteLedgerPath(rootDir));
      let reopened: ReturnType<typeof openSqliteEventStore> | undefined;
      try {
        assertEntityFactory({ store, open: () => openEntityStore(rootDir) });
        database.exec(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<100000)
          INSERT INTO entity_declaration_head(entity_kind,entity_id,state_json,live) SELECT 'agent','deleted-' || value,'{"declaration":null,"retirement":null}',0 FROM n`);
        database.exec("ANALYZE entity_declaration_head");
        const plans: unknown[] = [];
        const query = (sql: string, values: readonly (string | number | null)[] = []) => {
          if (sql.includes("SELECT state_json"))
            plans.push(database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values));
          return database.prepare(sql).all(...values);
        };
        const before = readSqliteEntityDeclarations(query, { kind: "agent" });
        assert.equal(before.length, 1);
        assert.match(JSON.stringify(plans), /entity_declaration_live/u);
        assert.deepEqual(readSqliteDirectoryClaims(query), []);
        assert.match(
          JSON.stringify(
            database
              .prepare(
                "EXPLAIN QUERY PLAN SELECT directory_json FROM entity_declaration_head INDEXED BY entity_directory_heads WHERE directory_json IS NOT NULL ORDER BY entity_kind,entity_id",
              )
              .all(),
          ),
          /entity_directory_heads/u,
        );
        process.stdout.write(`SQLITE_ENTITY_INDEX ${JSON.stringify(plans)}\n`);
        database.exec("DELETE FROM entity_declaration_head; UPDATE entity_declaration_meta SET revision=0");
        const reader = openEntityStore(rootDir);
        try {
          assert.throws(() => reader.get("agent", "factory-agent"), { code: "projection_pending" });
          store.append(bundle(eventAt(6)));
          assert.throws(() => reader.get("agent", "factory-agent"), { code: "projection_pending" });
        } finally {
          reader.close();
        }
        await store.drain();
        reopened = openSqliteEventStore({ rootInput: rootDir, repoId });
        assert.deepEqual(reopened.readEntityDeclarations({ kind: "agent" }), before);
      } finally {
        reopened?.close();
        database.close();
        await store.drain();
      }
    });
  });

  test("SQLite upgrades old declaration indexes and retains directory retirements across reopen", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const repoId = "directory-index-upgrade",
        store = makeTaskEventStore({ rootDir, repoId }),
        envelope = (revision: number) => ({
          eventId: `directory-${revision}`,
          opId: `directory-${revision}`,
          workspaceRevision: revision,
          actor: { principal: { personId: "directory-test" }, executor: null },
          source: "local" as const,
          occurredAt: "2026-11-14T00:00:00.000Z",
        }),
        created = compileEntityUpsert({
          ...envelope(1),
          entityKind: "agent",
          entity: {
            schema: "agent-declaration/v1",
            id: "directory-agent",
            name: "Directory agent",
            instructions: "Check directory recovery",
            runtimes: [{ type: "codex" }],
          },
        });
      store.append(created);
      store.append(
        compileEntityDeleted({
          ...envelope(2),
          entityKind: "agent",
          entityId: "directory-agent",
          reason: "Retire owned directory",
          baseBlobSha256: created.event.payload.declarationDocumentClaim.sha256,
          heldDirectories: ["agents/directory-agent/empty"],
        }),
      );
      for (let revision = 3; revision <= 72; revision++) store.append(bundle(eventAt(revision)));
      await store.drain();
      const database = new DatabaseSync(sqliteLedgerPath(rootDir));
      database.exec(
        "DROP INDEX entity_directory_heads; ALTER TABLE entity_declaration_head DROP COLUMN directory_json; DELETE FROM attach_migration_scan_meta WHERE migration='entity-directory-working-set/v1'; UPDATE event_query_meta SET revision=0",
      );
      database.close();
      const read = () => {
        const reopened = openSqliteEventStore({ rootInput: rootDir, repoId });
        try {
          return reopened.directoryClaims();
        } finally {
          reopened.close();
        }
      };
      const expected = [
        { ownerRef: "agent/directory-agent", directories: [], retirements: ["agents/directory-agent/empty"] },
      ];
      assert.deepEqual(read(), expected);
      const lagged = new DatabaseSync(sqliteLedgerPath(rootDir));
      lagged.exec(
        "UPDATE entity_declaration_head SET directory_json=NULL; UPDATE attach_migration_scan_meta SET revision=1 WHERE migration='entity-directory-working-set/v1'",
      );
      lagged.close();
      assert.deepEqual(read(), expected, "a previous writer's directory-index gap is caught up in bounded pages");
      assert.deepEqual(read(), expected, "reopen preserves pending retirements without an event replay in materialize");
    });
  });
});

describe("entity-document-rematerialize", () => {
  // Consolidated from packages/storage/test/store/entity-document-rematerialize.test.ts

  const repoId = "entity-document-rematerialize",
    writerFence = () => ({ repoId, holderId: "rematerialize-writer", epoch: 1 }),
    actor = { principal: { personId: "person-rematerialize" }, executor: { kind: "agent" as const, id: "codex" } },
    decisionPath = "decisions/decision-dec_REMAT/decision.md",
    factPath = "facts/F-00000001.md";

  test("rematerialized document claims land on disk, project, and survive cold replay", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-remat-store-"));
    initRepo(rootDir);
    const decisionBody = "---\nschema: decision-package/v1\n---\n\n# Current Decision\n\nprose\n",
      factBody = "# Facts\n\n- F-00000001 current statement\n",
      store = makeTaskEventStore({ repoId, rootDir, writerFence });
    try {
      const compiled = compileEntityDocumentRematerialization({
        opId: "op-rematerialize-store",
        entityRefs: ["decision/dec_REMAT", "fact/F-00000001"],
        updates: [
          {
            path: decisionPath,
            policyId: "markdown-body-replaceable/v1",
            mediaType: "text/markdown",
            body: decisionBody,
          },
          {
            path: factPath,
            policyId: "document/v1",
            mediaType: "text/markdown",
            body: factBody,
          },
        ],
        rationale: "rematerialize current documents",
        actor,
        source: "local",
        occurredAt: "2026-09-20T00:00:00.000Z",
        workspaceRevision: 1,
      });
      assert.notEqual(compiled, null);
      const first = store.append({ event: compiled!.event, plan: compiled!.plan, blobs: compiled!.blobs }),
        replay = store.append({ event: compiled!.event, plan: compiled!.plan, blobs: compiled!.blobs });
      assert.deepEqual(replay.cut, first.cut);
      assert.equal(store.read().events.length, 1, "same-op replay must not append another batch event");
      assert.deepEqual(store.readCommandOutcome(compiled!.event.opId)?.memberOpIds, [compiled!.event.opId]);
      assert.equal(store.readCommandOutcome(compiled!.event.opId)?.status, "accepted_durable");
      assert.deepEqual(
        JSON.parse(serializePersistedCanonicalEvent(compiled!.event)),
        JSON.parse(
          readFileSync(
            path.join(
              import.meta.dirname,
              "../../../kernel/fixtures/canonical-events/entity-document-event-v1/accepted.json",
            ),
            "utf8",
          ),
        ),
        "the governed fixture is captured from this isolated accepted append",
      );
      await store.settlePendingMaterialization?.("rematerialize test");
      assert.equal(readFileSync(path.join(rootDir, "harness", decisionPath), "utf8"), decisionBody);
      assert.equal(readFileSync(path.join(rootDir, "harness", factPath), "utf8"), factBody);
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.apply(compiled!.event, compiled!.plan);
      assert.equal(projection.readDocument(decisionPath).document?.body, decisionBody);
      assert.equal(projection.readDocument(factPath).document?.body, factBody);
    } finally {
      await store.drain();
    }
    // Cold replay: a fresh store and projection over the same ledger must restore the same bytes.
    const replayStore = makeTaskEventStore({ repoId, rootDir, writerFence });
    try {
      const replay = makeTaskProjection({ rootDir, eventStore: replayStore });
      assert.equal(replay.readDocument(decisionPath).document?.body, decisionBody);
      assert.equal(replay.readDocument(factPath).document?.body, factBody);
      assert.equal(replayStore.readHead()?.opId, "op-rematerialize-store");
      assert.equal(replayStore.read().events.length, 1);
      const event = replayStore.read().events[0];
      assert.equal(event?.schema, "entity-document-event/v1");
      if (event?.schema === "entity-document-event/v1")
        assert.deepEqual(event.payload.entityRefs, ["decision/dec_REMAT", "fact/F-00000001"]);
    } finally {
      await replayStore.drain();
      removeTempRepository(rootDir);
    }
  });
});

// --- Wave 15 consolidated suites ---
describe("relation-graph-projection", () => {
  const cases = createRelationGraphProjectionCases();
  test("cold Decision migration reads action bindings in inline and block scopes", cases.case0);
  test("equal legacy Fact ids in documents and events both reach deterministic migration re-keying", cases.case1);
  test("legacy relation type normalization remains in the migration reader", cases.case2);
  describe("relation-graph-projection-decision-readiness", () => {
    test("SQLite retries a rolled-back v38 Decision expansion and preserves the reviewed prose", cases.case3);
    test(
      "SQLite upgrades a pre-terminal-materialization v38 cache lacking materialization_hold and document_history in place",
      cases.case4,
    );
    test("Decision readiness is commit-bound and ignores uncommitted worktree guesses", cases.case5);
    test("Decision readiness batches canonical Git reads across the ledger", cases.case6);
    test(
      "Decision readiness preserves scope, sorted paths and Git log order with non-monotonic commit times",
      cases.case7,
    );
    test(
      "A newer clock after a complete path block still updates drift without changing the first observation",
      cases.case8,
    );
    test("Decision readiness projects 800 decisions and 60,000 history paths in under 100 ms CPU time", cases.case9);
    test(
      "Replay accepts a document today's renderer no longer reproduces, as long as its content hash matches the signed claim",
      cases.case10,
    );
    test("Decision projection requires an exact plan, consent pin, and document base", cases.case11);
    test("Decision projection preserves authored option and claim order across two-digit ids", cases.case12);
  });
  describe("relation-cycle-rebuild", () => {
    test("projection rebuild reports a typed cycle issue without changing the replayed ledger", cases.case13);
    test("projection rebuild reports no issues for an acyclic relation graph", cases.case14);
  });
  describe("relation-depends-on-freshness", () => {
    test(
      "depends-on freshness follows target presence; blocking keeps consuming it across target versions",
      cases.case15,
    );
  });
  describe("relation-derives-freshness", () => {
    test("derives freshness follows the source decision, not the target task version", cases.case16);
  });
  describe("relation-freshness-materialization", () => {
    test(
      "relation freshness is stored at the write cut and recomputed only for the changed endpoint's relations",
      cases.case17,
    );
    test(
      "a restarted writer settles freshness a previous build left missing or behind before serving reads",
      cases.case18,
    );
  });
});
