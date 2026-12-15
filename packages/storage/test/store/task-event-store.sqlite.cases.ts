// Consolidated test case bodies from packages/storage/test/store/sqlite-event-store.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs, { mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { type TestContext } from "node:test";
import {
  type DocEventV1,
  docSyncWritePlan,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Bytes, sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  activateEmptyCanonicalGeneration,
  migrateEventsToSqlite,
  openSqliteEventStore,
  type SqliteCommandIntent,
  sqliteContentObjectPath,
  type SqliteEventStore,
  sqliteLedgerPath,
  type SqliteWriterFence,
} from "../../src/store/sqlite-event-store.ts";
import {
  bundle,
  decisionProposal,
  docBundle,
  eventAt,
  git,
  initRepo,
  repoFileBundle,
} from "./task-event-store.fixtures.ts";
import {
  compileTaskLifecycleWrite,
  taskLifecycleWritePlan,
} from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { makeTaskEventStore, readCertifiedGitFollower } from "../../src/store/task-event-store-factory.ts";
import {
  compileDecisionWrite,
  type DecisionDocumentState,
  type DecisionEventDraftV1,
  decisionWritePlan,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { freezeDeclaredWritePlan } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import { objectPath } from "../../src/store/content-objects.ts";
import { assertContentBlobRangeContract } from "../content-blob-range.assertions.ts";
import { openReplicaStore } from "../../src/store/replica-store.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createSqliteEventStoreCases() {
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
  let case21!: Wave15CaseFn;
  let case22!: Wave15CaseFn;
  let case23!: Wave15CaseFn;
  let case24!: Wave15CaseFn;
  let case25!: Wave15CaseFn;
  let case26!: Wave15CaseFn;
  let case27!: Wave15CaseFn;
  let case28!: Wave15CaseFn;
  let case29!: Wave15CaseFn;
  let case30!: Wave15CaseFn;
  let case31!: Wave15CaseFn;
  let case32!: Wave15CaseFn;
  let case33!: Wave15CaseFn;
  let case34!: Wave15CaseFn;
  let case35!: Wave15CaseFn;

  const repoId = "sqlite-generation-test";
  const fence: SqliteWriterFence = { repoId, holder: "writer-a", epoch: 1 };

  case0 = (t) => {
    assert.throws(
      () => openSqliteEventStore({ databasePath: scratch("missing-repo", t) }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "repo_mismatch" &&
        /requires repoId/u.test(error.message),
    );
  };

  case1 = (t) => {
    const databasePath = scratch("metadata-identity", t),
      store = openSqliteEventStore({ repoId, databasePath, generation: 1 });
    store.close();

    assert.throws(
      () => openSqliteEventStore({ repoId: "another-repository", databasePath, generation: 1 }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "repo_mismatch",
    );
    assert.throws(
      () => openSqliteEventStore({ repoId, databasePath, generation: 2, readOnly: true }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "repo_mismatch",
    );
  };

  case2 = (t) => {
    const databasePath = scratch("attach-migration-meta", t),
      store = openSqliteEventStore({ repoId, databasePath, generation: 1 });
    store.recordAttachMigrationScanWatermarks([
      { migration: "closeout-overrides.codeDoc", revision: 0 },
      { migration: "settings.ci", revision: 0 },
    ]);
    assert.deepEqual(
      [...store.attachMigrationScanWatermarks()],
      [
        ["entity-directory-working-set/v1", 0],
        ["closeout-overrides.codeDoc", 0],
        ["settings.ci", 0],
      ],
    );
    assert.equal(store.revision(), 0);
    assert.deepEqual(store.events(), []);
    const position = store.replicationPosition();
    store.close();

    const reopened = openSqliteEventStore({ repoId, databasePath, generation: 1 });
    try {
      assert.deepEqual(
        [...reopened.attachMigrationScanWatermarks()],
        [
          ["entity-directory-working-set/v1", 0],
          ["closeout-overrides.codeDoc", 0],
          ["settings.ci", 0],
        ],
      );
      assert.deepEqual(reopened.replicationPosition(), position);
      assert.equal(reopened.revision(), 0);
      assert.deepEqual(reopened.events(), []);
    } finally {
      reopened.close();
    }
  };

  case3 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-canonical-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const event = eventAt(1),
      store = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence: () => ({ repoId, holderId: fence.holder, epoch: fence.epoch }),
      });
    try {
      const unportable = { ...event, opId: "runtime-spawn-abcdef:installation" };
      assert.throws(
        () => store.append({ event: unportable, plan: taskLifecycleWritePlan(unportable), blobs: [] }),
        /cannot be a filename/u,
      );
      assert.equal(store.readEvent(unportable.opId), null);
      assert.equal(store.readCommandOutcome(unportable.opId), null);
      assert.equal(store.currentCut().revision, 0);
      const receipt = store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      await store.settlePendingMaterialization?.("test");
      assert.equal(receipt.status, "applied");
      assert.equal(store.ledgerMetadata().revision, 1);
      assert.deepEqual(store.readEventById?.(event.eventId), event);
      assert.equal(store.readEventById?.("event-missing"), null);
      assert.deepEqual(store.readCommandOutcome(event.opId)?.memberOpIds, [event.opId]);
      assert.equal(store.followerStatus().git.status, "verified");
      assert.equal(store.followerStatus().worktree.status, "verified");
      assert.equal(git(rootDir, "status", "--short", "--untracked-files=all", "--", "harness"), "");
    } finally {
      await store.drain();
    }
  };

  case4 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-atomic-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const event = eventAt(1),
      store = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence: () => ({ repoId, holderId: fence.holder, epoch: fence.epoch }),
        killpoint: (point) => {
          if (point === "after_event_write") throw new Error("transaction killpoint");
        },
      });
    try {
      assert.throws(() => store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] }), /killpoint/u);
      assert.equal(store.readEvent(event.opId), null);
      assert.equal(store.readCommandOutcome(event.opId), null);
      assert.equal(store.currentCut().revision, 0);
    } finally {
      await store.drain();
    }
  };

  case5 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-worktree-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    mkdirSync(path.join(rootDir, "harness/context"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/context/published.md"), "local edit\n");
    const store = makeTaskEventStore({
      repoId,
      rootDir,
      writerFence: () => ({ repoId, holderId: fence.holder, epoch: fence.epoch }),
    });
    try {
      store.append(docBundle(store, "# Published\n", 1, "doc-one", "context/published.md"));
      await store.settlePendingMaterialization?.("test");
      assert.equal(store.followerStatus().git.status, "verified");
      assert.equal(store.followerStatus().worktree.status, "pending");
      assert.equal(readFileSync(path.join(rootDir, "harness/context/published.md"), "utf8"), "local edit\n");
      assert.equal(
        git(rootDir, "status", "--short", "--", "harness/context/published.md"),
        "M harness/context/published.md",
      );
      assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/published.md"]);
      unlinkSync(path.join(rootDir, "harness/context/published.md"));
      store.materialize();
      assert.equal(store.followerStatus().worktree.status, "verified");
      assert.equal(readFileSync(path.join(rootDir, "harness/context/published.md"), "utf8"), "# Published\n");
    } finally {
      await store.drain();
    }
  };

  case6 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-worktree-reopen-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const collision = path.join(rootDir, "harness/context/collision.md"),
      later = path.join(rootDir, "harness/context/later.md");
    const seeded = makeTaskEventStore({ repoId, rootDir });
    seeded.append(docBundle(seeded, "# Physical baseline\n", 1, "reopen-base", "context/base.md"));
    await seeded.settlePendingMaterialization?.("physical baseline");
    await seeded.drain();
    mkdirSync(path.dirname(collision), { recursive: true });
    writeFileSync(collision, "local collision\n");
    const first = makeTaskEventStore({ repoId, rootDir });
    first.append(docBundle(first, "# Canonical collision\n", 2, "reopen-collision", "context/collision.md"));
    await first.settlePendingMaterialization?.("blocked first cut");
    first.append(docBundle(first, "# Canonical later\n", 3, "reopen-later", "context/later.md"));
    await first.settlePendingMaterialization?.("blocked second cut");
    assert.equal(first.followerStatus().worktree.status, "pending");
    assert.deepEqual(first.followerStatus().worktree.conflicts, ["harness/context/collision.md"]);
    assert.equal(readFileSync(collision, "utf8"), "local collision\n");
    await first.drain();

    unlinkSync(collision);
    const reopened = makeTaskEventStore({ repoId, rootDir });
    try {
      // The reported path is not retried on its own: the reopen resumes at the settled cut, and materializing restores.
      await reopened.settlePendingMaterialization?.("resume physical cut");
      assert.throws(() => readFileSync(collision), { code: "ENOENT" });
      assert.equal(readFileSync(later, "utf8"), "# Canonical later\n");
      reopened.materialize();
      assert.equal(reopened.followerStatus().worktree.status, "verified");
      assert.equal(readFileSync(collision, "utf8"), "# Canonical collision\n");
    } finally {
      await reopened.drain();
    }

    writeFileSync(later, "real user edit\n");
    const editedReopen = makeTaskEventStore({ repoId, rootDir });
    try {
      await editedReopen.settlePendingMaterialization?.("preserve edit after reopen");
      assert.equal(readFileSync(later, "utf8"), "real user edit\n");
    } finally {
      await editedReopen.drain();
    }
    unlinkSync(later);
    const deletedReopen = makeTaskEventStore({ repoId, rootDir });
    try {
      await deletedReopen.settlePendingMaterialization?.("preserve local deletion");
      assert.throws(() => readFileSync(later), { code: "ENOENT" });
      const acceptedRevision = deletedReopen.currentCut().revision;
      deletedReopen.materialize();
      assert.equal(deletedReopen.currentCut().revision, acceptedRevision);
      assert.equal(deletedReopen.followerStatus().worktree.status, "verified");
      assert.equal(readFileSync(later, "utf8"), "# Canonical later\n");
    } finally {
      await deletedReopen.drain();
    }
  };

  case7 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-worktree-partial-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const packagePath = "tasks/task-partial-generated",
      indexPath = path.join(rootDir, "harness", packagePath, "INDEX.md"),
      contractPath = path.join(rootDir, "harness", packagePath, "task-contract.json"),
      manifestPath = path.join(rootDir, "harness/events/segments/manifest.json"),
      userPath = path.join(rootDir, "harness/context/user.md"),
      store = makeTaskEventStore({ repoId, rootDir });
    store.append(bundle(eventAt(1)));
    await store.settlePendingMaterialization?.("physical cut");
    const physicalManifest = readFileSync(manifestPath, "utf8");
    const first = generatedTaskAmendment(store, packagePath, 2, "first generated cut", []);
    store.append(first);
    await store.settlePendingMaterialization?.("first generated cut");
    const firstIndex = readFileSync(indexPath, "utf8");
    const second = generatedTaskAmendment(store, packagePath, 3, "second generated cut", first.blobs);
    store.append(second);
    await store.settlePendingMaterialization?.("second generated cut");
    const latestIndex = readFileSync(indexPath, "utf8"),
      latestContract = readFileSync(contractPath, "utf8");
    store.append(docBundle(store, "# Canonical user document\n", 4, "partial-user-doc", "context/user.md"));
    await store.settlePendingMaterialization?.("user document cut");
    await store.drain();

    writeFileSync(manifestPath, physicalManifest);
    writeFileSync(indexPath, firstIndex);
    writeFileSync(contractPath, latestContract);
    writeFileSync(userPath, "real user edit\n");
    const reopened = makeTaskEventStore({ repoId, rootDir });
    try {
      const revisionBeforeRecovery = reopened.currentCut().revision;
      await reopened.settlePendingMaterialization?.("partial generated recovery");
      assert.equal(reopened.currentCut().revision, revisionBeforeRecovery);
      assert.equal(reopened.followerStatus().worktree.status, "pending");
      assert.equal(readFileSync(indexPath, "utf8"), latestIndex);
      assert.equal(readFileSync(contractPath, "utf8"), latestContract);
      assert.equal(readFileSync(userPath, "utf8"), "real user edit\n");
    } finally {
      await reopened.drain();
    }
  };

  case8 = async (t) => {
    const counts: number[] = [];
    for (const amendments of [2, 12]) {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-history-reads-"));
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      const packagePath = "tasks/task-history-reads",
        indexPath = path.join(rootDir, "harness", packagePath, "INDEX.md"),
        manifestPath = path.join(rootDir, "harness/events/segments/manifest.json"),
        store = makeTaskEventStore({ repoId, rootDir });
      store.append(bundle(eventAt(1)));
      await store.settlePendingMaterialization?.("initial cut");
      const physicalManifest = readFileSync(manifestPath, "utf8");
      let previous: ReturnType<typeof generatedTaskAmendment>["blobs"] = [],
        firstIndex = "";
      for (let at = 0; at < amendments; at++) {
        const next = generatedTaskAmendment(store, packagePath, at + 2, `amendment ${at}`, previous);
        store.append(next);
        await store.settlePendingMaterialization?.("generated cut");
        if (at === 0) firstIndex = readFileSync(indexPath, "utf8");
        previous = next.blobs;
      }
      const latestIndex = readFileSync(indexPath, "utf8");
      await store.drain();
      writeFileSync(manifestPath, physicalManifest);
      writeFileSync(indexPath, firstIndex);
      let reads = 0;
      const normalizedIndexPath = path.resolve(indexPath),
        original = fs.readFileSync,
        spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
          const candidate = path.resolve(String(args[0]));
          if (
            process.platform === "win32"
              ? candidate.toLowerCase() === normalizedIndexPath.toLowerCase()
              : candidate === normalizedIndexPath
          )
            reads++;
          return original(...args);
        });
      syncBuiltinESMExports();
      const reopened = makeTaskEventStore({ repoId, rootDir });
      try {
        await reopened.settlePendingMaterialization?.("bounded history reads");
        counts.push(reads);
        assert.equal(reopened.followerStatus().worktree.status, "verified");
        assert.equal(readFileSync(indexPath, "utf8"), latestIndex);
      } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
        await reopened.drain();
      }
    }
    assert.ok(counts[0]! > 0, "negative control must observe the physical generated-file reads");
    assert.equal(counts[1], counts[0], "historical amendments must not multiply physical generated-file reads");
  };

  function generatedTaskAmendment(
    store: ReturnType<typeof makeTaskEventStore>,
    packagePath: string,
    revision: number,
    title: string,
    previous: readonly { readonly sha256: string; readonly body: string }[],
  ) {
    const task = { ...eventAt(1).payload.task, title, status: "active" as const },
      event = {
        ...eventAt(revision),
        taskId: task.taskId,
        type: "task_amended",
        payload: { task, mutation: { command: "amend", reason: title, fields: ["title"] }, documentClaims: [] },
      } as unknown as TaskEventV1,
      currentDocuments = previous.map((blob) => {
        const body = blob.body,
          path = body.startsWith("{") ? `${packagePath}/task-contract.json` : `${packagePath}/INDEX.md`;
        return { path, body, blobSha256: blob.sha256 };
      }),
      snapshot = {
        revision,
        task,
        executions: [],
        reviews: [],
        consents: [],
        gateWitnesses: [],
        edgesTaken: [],
        lease: null,
      } as never;
    return compileTaskLifecycleWrite({ event, snapshot, packagePath, currentDocuments });
  }

  case9 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-content-admission-")),
      body = "# Shared content\n",
      hash = sha256Text(body),
      options = { repoId, rootDir, writerFence: () => ({ repoId, holderId: fence.holder, epoch: fence.epoch }) };
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const first = makeTaskEventStore(options);
    try {
      first.append(docBundle(first, body, 1, "content-first", "context/first.md"));
    } finally {
      await first.drain();
    }
    const reopened = makeTaskEventStore(options),
      objectPath = sqliteContentObjectPath(rootDir, hash, 3);
    try {
      const beforeReuse = statSync(objectPath),
        reused = docBundle(reopened, body, 2, "content-reused", "context/reused.md");
      reopened.append(reused);
      await reopened.settlePendingMaterialization?.("content reuse");
      const afterReuse = statSync(objectPath);
      assert.equal(afterReuse.ino, beforeReuse.ino);
      assert.equal(afterReuse.mtimeMs, beforeReuse.mtimeMs);
      assert.deepEqual(reopened.readContentBlob(hash), Buffer.from(body));
      assert.ok(reopened.readCommandOutcome(reused.event.opId));

      const missingBody = "# Missing input\n",
        missing = docBundle(reopened, missingBody, 3, "content-missing", "context/missing.md");
      // Content is verified once at the store boundary: a claim with neither a blob nor a stored object is
      // refused by the object store, not by a second blob/claim shape check in bundle validation.
      assert.throws(() => reopened.append({ ...missing, blobs: [] }), /event content object .* is missing/u);
      assert.equal(reopened.readEvent(missing.event.opId), null);
      assert.equal(reopened.readCommandOutcome(missing.event.opId), null);
      assert.equal(reopened.readContentBlob(sha256Text(missingBody)), null);
      assert.equal(reopened.currentCut().revision, 2);
    } finally {
      await reopened.drain();
    }
  };

  case10 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-git-tamper-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const store = makeTaskEventStore({
      repoId,
      rootDir,
      writerFence: () => ({ repoId, holderId: fence.holder, epoch: fence.epoch }),
    });
    try {
      store.append(docBundle(store, "# Canonical\n", 1, "doc-tamper", "context/canonical.md"));
      await store.settlePendingMaterialization?.("test");
      git(rootDir, "reset", "--mixed", "HEAD");
      writeFileSync(path.join(rootDir, "harness/context/canonical.md"), "tampered\n");
      git(rootDir, "add", "harness/context/canonical.md");
      git(rootDir, "commit", "-qm", "tamper authored follower only");
      const sqlite = openSqliteEventStore({ repoId, rootInput: rootDir, readOnly: true });
      try {
        assert.throws(
          () => readCertifiedGitFollower({ rootInput: rootDir, repoId, store: sqlite }),
          /Git follower document differs at context\/canonical\.md/u,
        );
      } finally {
        sqlite.close();
      }
    } finally {
      await store.drain();
    }
  };

  case11 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-decision-base-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId, rootDir }),
      proposal = decisionProposal(),
      compiled = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: proposal,
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      });
    try {
      store.append(compiled);
      const current: Omit<DecisionDocumentState, "relations"> = {
          decisionId: proposal.decisionId,
          state: "proposed",
          title: proposal.payload.title,
          question: proposal.payload.question,
          riskTier: proposal.payload.riskTier,
          urgency: proposal.payload.urgency,
          vertical: proposal.payload.vertical,
          preset: proposal.payload.preset,
          decisionClass: proposal.payload.decisionClass,
          appliesTo: proposal.payload.appliesTo,
          proposer: proposal.actor,
          arbiter: null,
          proposedAt: proposal.occurredAt,
          decidedAt: null,
          workspaceRevision: 1,
          chosen: proposal.payload.chosen,
          rejected: proposal.payload.rejected,
          claims: [],
          provenance: proposal.payload.provenance,
          judgmentConsents: [],
          reviews: [],
          reviewResponses: [],
          reviewOverrides: [],
        },
        acceptedDraft: DecisionEventDraftV1 = {
          ...proposal,
          eventId: "event-decision-store-2",
          workspaceRevision: 2,
          opId: "op-decision-store-2",
          type: "decision_accepted",
          actor: { principal: { personId: "person-arbiter" }, executor: null },
          occurredAt: "2026-08-14T00:00:01.000Z",
          payload: {
            rationale: "Independent approval.",
            judgmentOnlyRationale: "Explicit judgment-only approval.",
          },
        },
        accepted = compileDecisionWrite({
          decisionReviewRequirement: "off",
          event: acceptedDraft,
          currentDecision: current,
          currentRelations: [],
          currentDocument: {
            blobSha256: compiled.event.payload.decisionDocumentClaim.sha256,
            body: compiled.body,
          },
        }),
        stale = {
          ...accepted.event,
          payload: {
            ...accepted.event.payload,
            baseDocumentSha256: "0".repeat(64),
          },
        };
      assert.throws(
        () => store.append({ ...accepted, event: stale, plan: decisionWritePlan(stale) }),
        /document base changed/u,
      );
      assert.equal(store.currentCut().revision, 1);
      assert.equal(store.readEvent(stale.opId), null);
      assert.equal(store.readCommandOutcome(stale.opId), null);
      store.append(accepted);
      assert.equal(store.currentCut().revision, 2);
      assert.ok(store.readCommandOutcome(accepted.event.opId));
      await store.settlePendingMaterialization!("decision base");
      assert.equal(readFileSync(path.join(rootDir, "harness", accepted.path), "utf8"), accepted.body);
    } finally {
      await store.drain();
    }
  };

  case12 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-preimage-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const target = path.join(rootDir, "harness/context/notes.md"),
      expected = "# Initialized\n",
      edited = "# Edited after dry-run\n";
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, expected);
    git(rootDir, "add", "harness/context/notes.md");
    git(rootDir, "commit", "-qm", "initialized document");
    const store = makeTaskEventStore({ repoId, rootDir }),
      candidate = repoFileBundle("context/notes.md", "# Imported\n", expected);
    try {
      writeFileSync(target, edited);
      assert.throws(() => store.append(candidate), /destination changed.*dry-run/iu);
      assert.equal(store.currentCut().revision, 0);
      assert.equal(store.readEvent(candidate.event.opId), null);
      assert.equal(store.readCommandOutcome(candidate.event.opId), null);
      assert.equal(readFileSync(target, "utf8"), edited);
    } finally {
      await store.drain();
    }
  };

  case13 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-retirement-race-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId, rootDir }),
      logical = "context/temporary.md",
      target = path.join(rootDir, "harness", logical),
      canonical = "# Temporary\n",
      edited = "# Concurrent local edit\n",
      first = docBundle(store, canonical, 1, "retirement-base", logical);
    try {
      store.append(first);
      await store.settlePendingMaterialization!("retirement base");
      writeFileSync(target, edited);
      const event = first.event as DocEventV1,
        retired: DocEventV1 = {
          ...event,
          eventId: "retirement-delete",
          opId: "retirement-delete",
          workspaceRevision: 2,
          payload: {
            ...event.payload,
            baseLedgerSha: store.currentCut(),
            retirementReason: "superseded temporary evidence",
            executionId: null,
            changes: [
              {
                path: logical,
                baseBlobSha256: sha256Text(canonical),
                candidate: null,
                policyId: event.payload.changes[0]!.policyId,
                regionProofs: [],
              },
            ],
          },
        };
      store.append({ event: retired, plan: docSyncWritePlan(retired), blobs: [] });
      await store.settlePendingMaterialization!("retirement race");
      assert.ok(store.readCommandOutcome(retired.opId));
      assert.equal(store.followerStatus().git.status, "verified");
      assert.equal(store.followerStatus().worktree.status, "pending");
      assert.equal(readFileSync(target, "utf8"), edited);
      assert.equal(git(rootDir, "ls-tree", "--name-only", "HEAD", `harness/${logical}`), "");
      assert.equal(git(rootDir, "status", "--short", "--", `harness/${logical}`), `?? harness/${logical}`);
    } finally {
      await store.drain();
    }
  };

  case14 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-document-plan-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId, rootDir }),
      candidate = docBundle(store, "# Plan\n", 1, "document-plan", "context/plan.md"),
      plan = candidate.plan;
    try {
      const extra = freezeDeclaredWritePlan(
          {
            commandType: plan.commandType,
            targets: [
              ...plan.targets,
              {
                kind: "content_blob",
                sha256: "f".repeat(64),
                size: 1,
                mediaType: "text/plain",
              },
            ],
          },
          [plan.commandType],
        ),
        missing = freezeDeclaredWritePlan(
          {
            commandType: plan.commandType,
            targets: plan.targets.filter((target) => target.kind !== "content_blob"),
          },
          [plan.commandType],
        );
      for (const invalid of [extra, missing]) {
        assert.throws(() => store.append({ ...candidate, plan: invalid }), /write plan/iu);
        assert.equal(store.currentCut().revision, 0);
        assert.equal(store.readEvent(candidate.event.opId), null);
        assert.equal(store.readCommandOutcome(candidate.event.opId), null);
      }
      assert.throws(() => (plan.targets as unknown as unknown[]).push(extra.targets.at(-1)));
      store.append(candidate);
      assert.equal(store.currentCut().revision, 1);
      assert.ok(store.readCommandOutcome(candidate.event.opId));
    } finally {
      await store.drain();
    }
  };

  case15 = (t) => {
    const databasePath = scratch("concurrent", t),
      first = openSqliteEventStore({ repoId, databasePath }),
      second = openSqliteEventStore({ repoId, databasePath });
    try {
      first.claimWriter(fence);
      assert.equal(first.headIdentity(), null);
      assert.equal(first.appendCommand(command(first, 1)).lastRevision, 1);
      assert.deepEqual(second.headIdentity(), first.eventIdentityAtRevision(1));
      assert.throws(() => second.appendCommand(command(second, 1, "second-op")), /allocated revision 2/u);
      assert.equal(first.headIdentity()?.revision, 1);
      assert.equal(second.appendCommand(command(second, 2, "second-op")).lastRevision, 2);
      assert.deepEqual(first.headIdentity(), second.eventIdentityAtRevision(2));
      assert.deepEqual(
        second.events().map((event) => event.workspaceRevision),
        [1, 2],
      );
    } finally {
      first.close();
      second.close();
    }
  };

  case16 = (t) => {
    const databasePath = scratch("stale-holder", t),
      stale = openSqliteEventStore({ repoId, databasePath }),
      successor = openSqliteEventStore({ repoId, databasePath });
    try {
      stale.claimWriter(fence);
      successor.claimWriter({ repoId, holder: "writer-b", epoch: 2 });
      assert.throws(
        () => stale.appendCommand(command(stale, 1)),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "revision_conflict" &&
          /stale/u.test(error.message),
      );
      assert.equal(stale.revision(), 0);
      assert.equal(stale.headIdentity(), null);
      assert.deepEqual(stale.events(), []);
      assert.equal(stale.outcome(eventAt(1).opId), null);
    } finally {
      successor.close();
      stale.close();
    }
  };

  case17 = async (t) => {
    const databasePath = scratch("open-under-lock", t),
      holdMs = 400,
      holder = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        [
          'import { DatabaseSync } from "node:sqlite";',
          `const db = new DatabaseSync(${JSON.stringify(databasePath)});`,
          'db.exec("BEGIN IMMEDIATE; CREATE TABLE lock_holder(x INTEGER)");',
          'process.stdout.write("locked\\n");',
          `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});`,
          'db.exec("COMMIT");',
          "db.close();",
        ].join("\n"),
      ]);
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", (code) => reject(new Error(`lock holder exited early with ${code}`)));
      });
      const startedAt = Date.now(),
        store = openSqliteEventStore({ repoId, databasePath });
      try {
        assert.ok(Date.now() - startedAt >= holdMs / 4, "open must have waited on the busy handler");
        assert.equal(store.revision(), 0);
      } finally {
        store.close();
      }
    } finally {
      holder.kill("SIGKILL");
    }
  };

  function assertAbruptKill(result: ReturnType<typeof spawnSync>): void {
    if (process.platform === "win32") {
      assert.equal(result.signal, null, String(result.stderr));
      assert.notEqual(result.status, 0, String(result.stderr));
      return;
    }
    assert.equal(result.signal, "SIGKILL", String(result.stderr));
  }

  case18 = (t) => {
    const databasePath = scratch("reopen", t),
      fixture = fileURLToPath(new URL("./sqlite-event-store-kill.fixture.mjs", import.meta.url)),
      killed = spawnSync(process.execPath, [fixture, databasePath, repoId, "after-commit"], { encoding: "utf8" });
    assertAbruptKill(killed);
    const accepted = JSON.parse(killed.stdout),
      store = openSqliteEventStore({ repoId, databasePath }),
      retry = { ...command(store, 1), fence: { repoId, holder: "replacement-writer", epoch: 2 } };
    try {
      assert.equal(accepted.status, "accepted_durable");
      assert.deepEqual(store.events(), [eventAt(1)]);
      assert.deepEqual(store.readCommandOutcome(eventAt(1).opId), accepted);
      assert.deepEqual(store.appendCommand(retry), accepted);
      assert.throws(
        () =>
          store.appendCommand({
            ...retry,
            intent: { ...intent(1), intentDigest: `sha256:${"f".repeat(64)}` },
          }),
        /another command intent/u,
      );
    } finally {
      store.close();
    }
  };

  case19 = (t) => {
    const databasePath = scratch("rollback", t),
      store = openSqliteEventStore({ repoId, databasePath });
    try {
      store.claimWriter(fence);
      assert.throws(
        () =>
          store.appendCommand({
            ...command(store, 1),
            fence: { repoId, holder: "writer-b", epoch: 2 },
            beforeOutcome: () => {
              throw new Error("transaction killpoint");
            },
          }),
        /transaction killpoint/u,
      );
      assert.equal(store.events().length, 0);
      assert.equal(store.outcome(eventAt(1).opId), null);
      assert.equal(store.appendCommand(command(store, 1)).lastRevision, 1);
    } finally {
      store.close();
    }
  };

  case20 = (t) => {
    const databasePath = scratch("bundle", t),
      store = openSqliteEventStore({ repoId, databasePath }),
      events = [eventAt(1), eventAt(2), eventAt(3)],
      eventBytes = events.map(serializePersistedCanonicalEvent),
      outcome = store.appendCommand({
        fence,
        intent: {
          opId: events.at(-1)!.opId,
          intentDigest: `sha256:${sha256Text(JSON.stringify(eventBytes))}`,
          summary: events.at(-1)!.type,
        },
        events,
      });
    try {
      assert.deepEqual(
        { firstRevision: outcome.firstRevision, lastRevision: outcome.lastRevision },
        { firstRevision: 1, lastRevision: 3 },
      );
      assert.deepEqual(store.events(), events);
      assert.deepEqual(store.readCommandOutcome(events[0]!.opId), outcome);
      assert.deepEqual(store.readCommandOutcome(events[1]!.opId), outcome);
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const plan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT op_id FROM command_outcome WHERE first_revision<=? AND last_revision>=? ORDER BY last_revision LIMIT 1",
          )
          .all(2, 2)
          .map((row) => String(row.detail))
          .join("\n");
        assert.match(plan, /SEARCH command_outcome USING INDEX command_outcome_revision/u);
        assert.doesNotMatch(plan, /USE TEMP B-TREE/u);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  };

  case21 = (t) => {
    const databasePath = scratch("sigkill", t),
      store = openSqliteEventStore({ repoId, databasePath });
    store.claimWriter(fence);
    store.close();
    const fixture = fileURLToPath(new URL("./sqlite-event-store-kill.fixture.mjs", import.meta.url)),
      killed = spawnSync(process.execPath, [fixture, databasePath, repoId], { encoding: "utf8" });
    assertAbruptKill(killed);
    const reopened = openSqliteEventStore({ repoId, databasePath });
    try {
      assert.equal(reopened.events().length, 0);
      assert.equal(reopened.appendCommand(command(reopened, 1)).lastRevision, 1);
    } finally {
      reopened.close();
    }
  };

  case22 = (t) => {
    const databasePath = scratch("migration", t),
      store = openSqliteEventStore({ repoId, databasePath }),
      events = Array.from({ length: 1_000 }, (_, index) => eventAt(index + 1)),
      started = performance.now();
    try {
      const first = migrateEventsToSqlite({ store, repoId, events, holder: fence.holder, epoch: fence.epoch }),
        elapsedMs = performance.now() - started,
        second = migrateEventsToSqlite({ store, repoId, events, holder: fence.holder, epoch: fence.epoch });
      assert.deepEqual(first, { migrated: 1_000, revision: 1_000 });
      assert.deepEqual(second, { migrated: 0, revision: 1_000 });
      t.diagnostic(
        JSON.stringify({
          events: events.length,
          elapsedMs,
          eventsPerSecond: Math.round(events.length / (elapsedMs / 1_000)),
        }),
      );
    } finally {
      store.close();
    }
  };

  case23 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-path-"));
    t.after(() => removeTempRepository(rootDir));
    assert.equal(sqliteLedgerPath(rootDir, 1), path.join(rootDir, ".harness/store/generations/1/ledger.sqlite"));
    assert.equal(sqliteLedgerPath(rootDir, 2), path.join(rootDir, ".harness/store/generations/2/ledger.sqlite"));
  };

  case24 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-stale-index-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    mkdirSync(path.join(rootDir, "harness/events"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/events/legacy.json"), "legacy event\n");
    git(rootDir, "add", "harness/events/legacy.json");
    git(rootDir, "commit", "-qm", "legacy generation");
    const legacyOid = git(rootDir, "rev-parse", "HEAD:harness/events/legacy.json");
    git(rootDir, "rm", "-q", "harness/events/legacy.json");
    git(rootDir, "commit", "-qm", "retire legacy event file");
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const seeded = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      migrateEventsToSqlite({ store: seeded, repoId, events: [eventAt(1)] });
    } finally {
      seeded.close();
    }
    const publisher = makeTaskEventStore({ repoId, rootDir });
    await publisher.settlePendingMaterialization?.("publish new-generation baseline");
    await publisher.drain();

    git(rootDir, "update-index", "--add", "--cacheinfo", `100644,${legacyOid},harness/events/legacy.json`);
    mkdirSync(path.join(rootDir, "harness/context"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/context/draft.md"), "staged draft\n");
    git(rootDir, "add", "harness/context/draft.md");
    const draftIndexBefore = git(rootDir, "ls-files", "--stage", "harness/context/draft.md");
    writeFileSync(path.join(rootDir, "harness/context/draft.md"), "worktree draft\n");
    writeFileSync(path.join(rootDir, "harness/.gitattributes"), "* -text\n# worktree edit\n");
    const statusBefore = execFileSync(
      "git",
      ["-C", rootDir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "harness"],
      { encoding: "utf8" },
    );
    assert.ok(statusBefore.split("\0").includes("AD harness/events/legacy.json"), JSON.stringify(statusBefore));
    assert.ok(statusBefore.split("\0").includes("AM harness/context/draft.md"), JSON.stringify(statusBefore));
    assert.ok(statusBefore.split("\0").includes(" M harness/.gitattributes"), JSON.stringify(statusBefore));

    const reopened = makeTaskEventStore({ repoId, rootDir });
    try {
      await reopened.settlePendingMaterialization?.("repair stale legacy index");
      assert.equal(git(rootDir, "ls-files", "--stage", "harness/events/legacy.json"), "");
      assert.equal(git(rootDir, "ls-files", "--stage", "harness/context/draft.md"), draftIndexBefore);
      assert.equal(readFileSync(path.join(rootDir, "harness/context/draft.md"), "utf8"), "worktree draft\n");
      const statusAfter = execFileSync(
        "git",
        ["-C", rootDir, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "harness"],
        { encoding: "utf8" },
      );
      assert.ok(statusAfter.split("\0").includes("AM harness/context/draft.md"), JSON.stringify(statusAfter));
      assert.ok(statusAfter.split("\0").includes(" M harness/.gitattributes"), JSON.stringify(statusAfter));
    } finally {
      await reopened.drain();
    }
    unlinkSync(path.join(rootDir, "harness/events/segments/manifest.json"));
    git(rootDir, "update-index", "--add", "--cacheinfo", `100644,${legacyOid},harness/events/legacy.json`);
    const withoutPhysicalMarker = makeTaskEventStore({ repoId, rootDir });
    try {
      await withoutPhysicalMarker.settlePendingMaterialization?.("index settles independently of physical recovery");
      assert.equal(withoutPhysicalMarker.followerStatus().git.status, "verified");
      assert.equal(withoutPhysicalMarker.followerStatus().worktree.status, "verified");
      assert.equal(
        readFileSync(path.join(rootDir, "harness/events/segments/manifest.json"), "utf8").trim(),
        git(rootDir, "show", "HEAD:harness/events/segments/manifest.json"),
      );
      assert.equal(git(rootDir, "ls-files", "--stage", "harness/events/legacy.json"), "");
      assert.equal(git(rootDir, "ls-files", "--stage", "harness/context/draft.md"), draftIndexBefore);
      assert.equal(readFileSync(path.join(rootDir, "harness/context/draft.md"), "utf8"), "worktree draft\n");
    } finally {
      await withoutPhysicalMarker.drain();
    }
  };

  case25 = (t) => {
    const store = openSqliteEventStore({ repoId, databasePath: scratch("canonical-cost", t) }),
      sourceEvents = Array.from({ length: 50_000 }, (_, index) => eventAt(index + 1)),
      bootstrapStarted = performance.now();
    try {
      const bootstrapped = migrateEventsToSqlite({
          store,
          repoId,
          events: sourceEvents,
          holder: fence.holder,
          epoch: fence.epoch,
          verifyExact: false,
        }),
        bootstrapMs = performance.now() - bootstrapStarted,
        incremental = migrateEventsToSqlite({
          store,
          repoId,
          events: sourceEvents,
          holder: fence.holder,
          epoch: fence.epoch,
          verifyExact: false,
        }),
        samplesMs: number[] = [],
        appended: ReturnType<typeof eventAt>[] = [];
      assert.deepEqual(bootstrapped, { migrated: 50_000, revision: 50_000 });
      assert.deepEqual(incremental, { migrated: 0, revision: 50_000 });
      for (let revision = 50_001; revision <= 50_100; revision += 1) {
        const event = eventAt(revision),
          eventBytes = [serializePersistedCanonicalEvent(event)],
          started = performance.now();
        store.appendCommand({
          fence,
          intent: {
            opId: event.opId,
            intentDigest: `sha256:${sha256Text(JSON.stringify(eventBytes))}`,
            summary: event.type,
          },
          events: [event],
        });
        samplesMs.push(performance.now() - started);
        appended.push(event);
      }
      samplesMs.sort((left, right) => left - right);
      const p50Ms = percentile(samplesMs, 0.5),
        p99Ms = percentile(samplesMs, 0.99),
        afterAppends = migrateEventsToSqlite({
          store,
          repoId,
          events: [...sourceEvents, ...appended],
          holder: fence.holder,
          epoch: fence.epoch,
          verifyExact: false,
        });
      // Each shadow bundle advances the store by exactly its own events and never re-imports the
      // history; the timings are reported, not asserted (CI runners have no wall-clock budget).
      assert.equal(store.revision(), 50_100);
      assert.deepEqual(afterAppends, { migrated: 0, revision: 50_100 });
      t.diagnostic(JSON.stringify({ sourceEvents: sourceEvents.length, bootstrapMs, p50Ms, p99Ms }));
    } finally {
      store.close();
    }
  };

  case26 = (t) => {
    const databasePath = scratch("duplicate-event-id", t),
      first = eventAt(1),
      second = { ...eventAt(2), eventId: first.eventId };
    let store = openSqliteEventStore({ repoId, databasePath });
    store.appendCommand({ fence, intent: intentFor(first), events: [first] });
    store.appendCommand({ fence, intent: intentFor(second), events: [second] });
    store.close();
    store = openSqliteEventStore({ repoId, databasePath });
    try {
      assert.equal(store.eventById(first.eventId)?.workspaceRevision, 1);
    } finally {
      store.close();
    }
  };

  case27 = (t) => {
    const databasePath = scratch("missing-tail", t),
      store = openSqliteEventStore({ repoId, databasePath });
    store.appendCommand({ fence, intent: intent(1), events: [eventAt(1)] });
    store.close();
    const db = new DatabaseSync(databasePath);
    db.exec("DELETE FROM document_head_meta; DELETE FROM document_head");
    db.prepare("UPDATE ledger_meta SET revision=2 WHERE singleton=1").run();
    db.close();
    assert.throws(
      () => openSqliteEventStore({ repoId, databasePath }),
      /document head backfill ended at revision 1, expected 2/u,
    );
  };

  case28 = (t) => {
    const databasePath = scratch("backfill-progress", t),
      store = openSqliteEventStore({ repoId, databasePath });
    for (let revision = 1; revision <= 512; revision += 1) {
      const event = eventAt(revision);
      store.appendCommand({ fence, intent: intentFor(event), events: [event] });
    }
    store.close();
    const db = new DatabaseSync(databasePath);
    db.exec(
      "DELETE FROM document_head_meta; DELETE FROM document_head; DELETE FROM event_query_meta; DELETE FROM event_query_entity",
    );
    db.close();
    const progress: { applied: number; total: number }[] = [],
      reopened = openSqliteEventStore({ repoId, databasePath, onOpenProgress: (value) => progress.push(value) });
    try {
      assert.ok(progress.length >= 2);
      assert.ok(progress.some(({ applied }) => applied >= 256));
    } finally {
      reopened.close();
    }
  };

  case29 = (t) => {
    const store = openSqliteEventStore({ repoId, databasePath: scratch("event-query", t) });
    try {
      for (let revision = 1; revision <= 20; revision += 1) {
        const event = eventAt(revision);
        store.appendCommand({ fence, intent: intentFor(event), events: [event] });
      }
      assert.deepEqual(store.queryEvents({ entity: "task/missing", limit: 2 }), []);
      assert.deepEqual(
        store.queryEvents({ entity: "task/task-00001", limit: 2 }).map(({ workspaceRevision }) => workspaceRevision),
        [1],
      );
    } finally {
      store.close();
    }
  };

  function command(_store: SqliteEventStore, revision: number, opId = eventAt(revision).opId) {
    const event = { ...eventAt(revision), opId };
    return { fence, intent: intentFor(event), events: [event] } as const;
  }

  function intent(revision: number): SqliteCommandIntent {
    return intentFor(eventAt(revision));
  }

  function intentFor(event: ReturnType<typeof eventAt>): SqliteCommandIntent {
    return {
      opId: event.opId,
      intentDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
      summary: event.type,
    };
  }

  function scratch(name: string, t?: TestContext): string {
    const root = mkdtempSync(path.join(tmpdir(), `ha-sqlite-${name}-`));
    t?.after(() => removeTempRepository(root));
    return path.join(root, "ledger.sqlite");
  }

  function percentile(sorted: readonly number[], quantile: number): number {
    return sorted[Math.ceil(sorted.length * quantile) - 1]!;
  }

  {
    // Consolidated from packages/storage/test/store/content-blob-range.integration.test.ts

    case30 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-sqlite-content-range-")),
        body = Buffer.from("range reads stay bounded across storage backends"),
        sha256 = sha256Bytes(body),
        databasePath = sqliteLedgerPath(rootDir, 3),
        objectRoot = path.join(path.dirname(databasePath), "objects", "sha256"),
        target = objectPath(objectRoot, sha256),
        store = (() => {
          initRepo(rootDir);
          const value = makeTaskEventStore({ repoId: "content-range-contract", rootDir });
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, body);
          return value;
        })();
      try {
        await assertContentBlobRangeContract(
          t,
          {
            readContentBlobRange: store.readContentBlobRange,
            readContentBlobSize: store.readContentBlobSize,
          },
          sha256,
          body,
        );
      } finally {
        store.drain();
        removeTempRepository(rootDir);
      }
    };
  }

  {
    // Consolidated from packages/storage/test/store/replication-primitives.integration.test.ts

    case31 = async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-replication-restored-"));
      t.after(() => removeTempRepository(root));
      const repoId = "replication-test",
        databasePath = path.join(root, "center.sqlite"),
        replicaPath = path.join(root, "replica.sqlite"),
        windowReplicaPath = path.join(root, "replica-window.sqlite"),
        fence = { repoId, holder: "center", epoch: 1 },
        center = openSqliteEventStore({ repoId, databasePath });
      try {
        center.claimWriter(fence);
        for (let index = 0; index < 7; index += 1)
          center.appendCommand({
            fence,
            events: [],
            rejectionCode: "test_rejected",
            intent: {
              opId: `rejected-${index}`,
              intentDigest: `sha256:${"a".repeat(64)}`,
              summary: "retained outcome",
            },
          });
        const position = center.replicationPosition(),
          source = new DatabaseSync(databasePath, { readOnly: true });
        try {
          await backup(source, replicaPath);
          await backup(source, windowReplicaPath);
        } finally {
          source.close();
        }
        // Bounded window (dec_AAEC26DBB6F23BDF80876ABB2C CH2): retains [sequence - window .. sequence] and recycles older rows.
        const windowedReplica = openReplicaStore({
            repoId,
            databasePath: windowReplicaPath,
            retentionWindowCommits: 3,
          }),
          windowedDb = new DatabaseSync(windowReplicaPath, { readOnly: true });
        try {
          assert.deepEqual(windowedReplica.position(), position);
          const sequences = (
            windowedDb.prepare("SELECT sequence FROM replication_log ORDER BY sequence").all() as readonly {
              readonly sequence: unknown;
            }[]
          ).map((row) => Number(row.sequence));
          assert.deepEqual(sequences, [
            position.sequence - 3,
            position.sequence - 2,
            position.sequence - 1,
            position.sequence,
          ]);
        } finally {
          windowedDb.close();
          windowedReplica.close();
        }
        // Explicit retentionWindowCommits: 0 recycles down to the single applied anchor immediately on open.
        center.pruneReplicationLog(position.sequence);
        const replica = openReplicaStore({ repoId, databasePath: replicaPath, retentionWindowCommits: 0 }),
          restored = new DatabaseSync(replicaPath, { readOnly: true }),
          current = new DatabaseSync(databasePath, { readOnly: true });
        try {
          assert.deepEqual(replica.position(), position);
          assert.deepEqual(
            restored.prepare("SELECT * FROM replication_log ORDER BY sequence").all(),
            current.prepare("SELECT * FROM replication_log ORDER BY sequence").all(),
            "restored log with retentionWindowCommits=0 keeps only its applied anchor, even without a subsequent commit",
          );
          assert.deepEqual(
            restored.prepare("SELECT * FROM command_outcome ORDER BY op_id").all(),
            current.prepare("SELECT * FROM command_outcome ORDER BY op_id").all(),
            "recycling transport rows preserves every canonical outcome",
          );
        } finally {
          restored.close();
          current.close();
          replica.close();
        }
      } finally {
        center.close();
      }
    };

    case32 = async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-replication-primitives-"));
      t.after(() => removeTempRepository(root));
      const writers: DatabaseSync[] = [],
        readers: DatabaseSync[] = [];
      try {
        for (const name of ["ledger", "projection"]) {
          const file = path.join(root, `${name}.sqlite`),
            writer = new DatabaseSync(file);
          writers.push(writer);
          writer.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE position(n INTEGER, s INTEGER); INSERT INTO position VALUES(3,4); CREATE TABLE payload(id INTEGER PRIMARY KEY, value BLOB)",
          );
          writer.prepare("INSERT INTO payload VALUES(1, zeroblob(?))").run(1024 * 1024);
          const reader = new DatabaseSync(file, { readOnly: true });
          readers.push(reader);
          reader.exec("BEGIN");
          assert.deepEqual({ ...reader.prepare("SELECT * FROM position").get() }, { n: 3, s: 4 });
        }
        let wroteDuringBackup = false;
        for (const [index, reader] of readers.entries()) {
          const destination = path.join(root, `backup-${index}.sqlite`);
          await backup(reader, destination, {
            rate: 1,
            progress: () => {
              if (wroteDuringBackup) return;
              for (const writer of writers) writer.exec("UPDATE position SET n=5,s=7");
              wroteDuringBackup = true;
            },
          });
          const copied = new DatabaseSync(destination, { readOnly: true });
          try {
            assert.deepEqual({ ...copied.prepare("SELECT * FROM position").get() }, { n: 3, s: 4 });
            assert.equal(copied.prepare("SELECT length(value) AS size FROM payload").get()!.size, 1024 * 1024);
          } finally {
            copied.close();
          }
        }
        assert.equal(wroteDuringBackup, true);
        for (const writer of writers)
          assert.deepEqual({ ...writer.prepare("SELECT * FROM position").get() }, { n: 5, s: 7 });
      } finally {
        for (const reader of readers) reader.close();
        for (const writer of writers) writer.close();
      }
    };

    case33 = async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-replication-outcome-"));
      t.after(() => removeTempRepository(root));
      const repoId = "replication-test",
        databasePath = path.join(root, "center.sqlite"),
        replicaPath = path.join(root, "replica.sqlite"),
        fence = { repoId, holder: "center", epoch: 1 },
        center = openSqliteEventStore({ repoId, databasePath });
      try {
        center.claimWriter(fence);
        const base = center.replicationPosition();
        const source = new DatabaseSync(databasePath, { readOnly: true });
        try {
          await backup(source, replicaPath);
        } finally {
          source.close();
        }
        const replica = openReplicaStore({ repoId, databasePath: replicaPath });
        try {
          const result = center.appendCommand({
            fence,
            events: [],
            rejectionCode: "test_rejected",
            intent: {
              opId: "rejected-command",
              intentDigest: `sha256:${"a".repeat(64)}`,
              summary: "eventless rejection",
            },
          });
          assert.equal(center.revision(), base.revision);
          assert.equal(center.replicationPosition().sequence, base.sequence + 1);
          const page = center.replicationCommits(base, 10);
          assert.equal(page.done, true);
          assert.equal(page.commits.length, 1);
          assert.deepEqual(page.commits[0]!.events, []);
          assert.deepEqual(page.commits[0]!.outcome, result);
          replica.apply(page.commits[0]!, []);
          assert.deepEqual(replica.position(), center.replicationPosition());
          const view = openSqliteEventStore({ repoId, databasePath: replicaPath, readOnly: true });
          try {
            assert.deepEqual(view.readCommandOutcome(result.opId), result);
            assert.equal(view.revision(), base.revision);
          } finally {
            view.close();
          }
          assert.deepEqual(replica.apply(page.commits[0]!, []), page.head);
          assert.throws(
            () =>
              replica.apply({ ...page.commits[0]!, position: { ...page.head, sequence: page.head.sequence + 2 } }, []),
            /sequence gap/u,
          );
          const beforeFailure = center.replicationPosition();
          assert.throws(
            () =>
              center.appendCommand({
                fence,
                events: [],
                rejectionCode: "test_rejected",
                intent: { opId: "rolled-back", intentDigest: `sha256:${"b".repeat(64)}`, summary: "rollback" },
                beforeOutcome: () => {
                  throw new Error("interrupted commit");
                },
              }),
            /interrupted commit/u,
          );
          assert.deepEqual(center.replicationPosition(), beforeFailure);
          assert.equal(center.outcome("rolled-back"), null);
          center.pruneReplicationLog(page.head.sequence);
          assert.throws(() => center.replicationCommits(base, 10), /snapshot_required/u);
          assert.equal(center.replicationCommits(page.head, 10).done, true);
          assert.throws(
            () => center.replicationCommits({ ...page.head, revision: page.head.revision + 1 }, 10),
            /snapshot_required/u,
          );
        } finally {
          replica.close();
        }
      } finally {
        center.close();
      }
    };

    case34 = (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-replication-byte-page-"));
      t.after(() => removeTempRepository(root));
      const repoId = "page-budget",
        center = openSqliteEventStore({ repoId, databasePath: path.join(root, "ledger.sqlite") }),
        fence = { repoId, holder: "center", epoch: 1 };
      try {
        center.claimWriter(fence);
        const base = center.replicationPosition();
        for (const [i, megabytes] of [9, 9, 20, 1].entries())
          center.appendCommand({
            fence,
            events: [],
            rejectionCode: "test",
            intent: {
              opId: `page-${i}`,
              intentDigest: `sha256:${"a".repeat(64)}`,
              summary: "x".repeat(megabytes * 1024 * 1024),
            },
          });
        let cursor = base;
        for (const expected of [1, 1, 1, 1]) {
          const page = center.replicationCommits(cursor, 100);
          assert.equal(page.commits.length, expected);
          assert.equal(page.commits[0]!.position.sequence, cursor.sequence + 1);
          cursor = page.commits.at(-1)!.position;
          assert.equal(page.done, cursor.sequence === center.replicationPosition().sequence);
        }
        assert.equal(center.replicationCommits(cursor, 100).done, true);
      } finally {
        center.close();
      }
    };

    case35 = async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-replication-rollback-"));
      t.after(() => removeTempRepository(root));
      const repoId = "rollback",
        center = openSqliteEventStore({ repoId, databasePath: path.join(root, "center.sqlite") }),
        fence = { repoId, holder: "center", epoch: 1 };
      try {
        center.claimWriter(fence);
        const base = center.replicationPosition(),
          source = new DatabaseSync(center.databasePath, { readOnly: true });
        try {
          await backup(source, path.join(root, "replica.sqlite"));
        } finally {
          source.close();
        }
        const replica = openReplicaStore({ repoId, databasePath: path.join(root, "replica.sqlite") });
        try {
          const { eventAt } = await import("./task-event-store.fixtures.ts");
          center.appendCommand({
            fence,
            events: [eventAt(1), eventAt(2)],
            intent: { opId: "streamed", intentDigest: `sha256:${"b".repeat(64)}`, summary: "two rows" },
          });
          const commit = center.replicationCommits(base, 10).commits[0]!;
          const invalid = {
            ...commit,
            events: {
              *[Symbol.iterator]() {
                yield commit.events[0]!;
                yield { ...commit.events[1]!, revision: 4 };
              },
            },
          };
          assert.throws(() => replica.apply(invalid, []), /revision gap/u);
          assert.deepEqual(replica.position(), base);
          let suppliedKeysRead = 0;
          const blobs = ["a", "b"].map((letter) => ({
            get sha256() {
              suppliedKeysRead++;
              return letter.repeat(64);
            },
            size: 1,
            body: "x",
          }));
          replica.apply(
            {
              ...commit,
              events: {
                *[Symbol.iterator]() {
                  yield* commit.events;
                },
              },
            },
            blobs,
          );
          assert.equal(
            suppliedKeysRead,
            blobs.length,
            "supplied blobs are indexed once per transaction, not once per event",
          );
          assert.deepEqual(replica.position(), center.replicationPosition());
        } finally {
          replica.close();
        }
      } finally {
        center.close();
      }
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
    case21,
    case22,
    case23,
    case24,
    case25,
    case26,
    case27,
    case28,
    case29,
    case30,
    case31,
    case32,
    case33,
    case34,
    case35,
  };
}
