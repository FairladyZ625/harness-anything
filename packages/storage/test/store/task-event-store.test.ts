// harness-test-tier: integration
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { attachReceiptAcceptance } from "@harness-anything/kernel/internal/composition/receipt-acceptance.ts";
import { compileDecisionWrite } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import {
  type CanonicalEventV1,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { localContentObjectFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  localGitObjectRefStore,
  localGitProcessCount,
  localGitWorktreeSettlement,
} from "../../src/store/local-version-control-system.ts";
import { captureGitBaseline, followerEventsAfter } from "../../src/store/sqlite-task-event-publication.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteContentObjectPath,
  type SqliteWriterFence,
} from "../../src/store/sqlite-event-store.ts";
import { makeTaskEventStore, readCertifiedGitFollower } from "../../src/store/task-event-store.ts";
import { assertAuthorizedReplacements } from "../../src/store/task-event-store-replacement-authorization.ts";
import { openPersistentWriterEpoch } from "../../src/writer-epoch.ts";
import { decisionProposal, docBundle, eventAt, git, initRepo } from "./task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { prepareCommit } from "../../src/store/task-event-store-git-refs.ts";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { makeTaskProjection } from "../../src/index.ts";
import { defaultLifecycleTaskProjectionPath } from "../../src/projection/index.ts";
import {
  REPLAY_TASK_GRAPH,
  type TaskBootstrapBlob,
  type TaskBootstrapEventV1,
  taskBootstrapWritePlan,
} from "@harness-anything/kernel";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { memoryEventStore, reviewEvents } from "./task-owned-entity-projection.fixtures.ts";
import { createSqliteEventStoreCases } from "./task-event-store.sqlite.cases.ts";

const repoId = "sqlite-canonical-contract";
const writerFence = () => ({ repoId, holderId: "contract-writer", epoch: 1 });
const replacementRepoId = "replacement-authorization-delta";
const replacementFence: SqliteWriterFence = { repoId: replacementRepoId, holder: "writer-a", epoch: 1 };

test("follower event reads page the pending suffix and reject an incomplete page", () => {
  const events = Array.from({ length: 8_193 }, (_, index) => ({
      workspaceRevision: index + 1,
    })) as unknown as CanonicalEventV1[],
    limits: number[] = [],
    readEvents = (after: number, limit: number) => {
      limits.push(limit);
      return events.filter((event) => event.workspaceRevision > after).slice(0, limit);
    },
    actual = [...followerEventsAfter(readEvents, 0, events.length)];
  assert.deepEqual(limits, [4_096, 4_096, 1]);
  assert.equal(actual.length, events.length);
  assert.throws(
    () => [...followerEventsAfter(() => [], 0, 1)],
    (error: { code?: string }) => error.code === "publication_indeterminate",
  );
});

test(
  "Git baseline preserves symlink mode and reports an absent target as missing",
  { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false },
  (t) => {
    const rootDir = fixture("baseline-symlink", t);
    initRepo(rootDir);
    symlinkSync("destination.md", path.join(rootDir, "linked.md"));
    git(rootDir, "add", "linked.md");
    git(rootDir, "commit", "-qm", "seed symbolic link");
    const baseline = captureGitBaseline(rootDir, "HEAD", [
      { target: "linked.md", mode: "120000", body: "destination.md" },
      { delete: "absent.md" },
    ]).worktree;
    assert.match(baseline.get("linked.md")!, /^120000:/u);
    assert.equal(baseline.get("absent.md"), "missing");
  },
);

test("ten thousand tree targets use one Git process", (t) => {
  const rootDir = fixture("baseline-process-count", t);
  initRepo(rootDir);
  const targets = Array.from({ length: 10_000 }, (_, index) => `missing/${index}.json`),
    before = localGitObjectRefStore.processCount();
  assert.deepEqual(localGitObjectRefStore.listTree(rootDir, "HEAD", targets), []);
  assert.equal(localGitObjectRefStore.processCount() - before, 1);
});

test("tree scopes preserve exact files, directory prefixes and absent paths", (t) => {
  const rootDir = fixture("baseline-scopes", t);
  initRepo(rootDir);
  const names = [
    "root.md",
    "tasks/selected/INDEX.md",
    "tasks/selected/artifacts/说明 note.md",
    "tasks/selected-extra/INDEX.md",
    "tasks/unrelated/INDEX.md",
  ];
  for (const name of names) {
    mkdirSync(path.dirname(path.join(rootDir, name)), { recursive: true });
    writeFileSync(path.join(rootDir, name), name);
  }
  git(rootDir, "add", ".");
  git(rootDir, "commit", "-qm", "seed scoped tree");
  const targets = localGitObjectRefStore
    .listTree(rootDir, "HEAD", ["tasks/selected", "tasks/selected/INDEX.md", "root.md", "absent/file.md"])
    .map((entry) => entry.target)
    .sort();
  assert.deepEqual(targets, ["root.md", "tasks/selected/INDEX.md", "tasks/selected/artifacts/说明 note.md"].sort());
  const before = localGitObjectRefStore.processCount();
  assert.deepEqual(localGitObjectRefStore.listTree(rootDir, "HEAD", []), []);
  assert.equal(localGitObjectRefStore.processCount(), before);
});

test("large distinct tree scopes are batched without dropping or duplicating entries", (t) => {
  const rootDir = fixture("baseline-many-scopes", t);
  initRepo(rootDir);
  const targets = Array.from(
    { length: 600 },
    (_, index) => `tasks/distinct-long-directory-${String(index).padStart(5, "0")}/INDEX.md`,
  );
  for (const target of targets) {
    mkdirSync(path.dirname(path.join(rootDir, target)), { recursive: true });
    writeFileSync(path.join(rootDir, target), "scoped baseline");
  }
  git(rootDir, "add", ".");
  git(rootDir, "commit", "-qm", "seed many scopes");
  const before = localGitObjectRefStore.processCount(),
    entries = localGitObjectRefStore.listTree(rootDir, "HEAD", targets);
  assert.deepEqual(entries.map((entry) => entry.target).sort(), [...targets].sort());
  assert.ok(localGitObjectRefStore.processCount() - before > 1, "distinct argv scopes exceed one bounded batch");
  assert.ok(entries.every((entry) => entry.mode === "100644" && entry.size === 15));
});

test("before_event_write and after_event_write bound one atomic SQLite acceptance", async (t) => {
  const rootDir = fixture("atomic", t);
  initRepo(rootDir);
  const observed: string[] = [],
    event = eventAt(1),
    store = makeTaskEventStore({ repoId, rootDir, writerFence, killpoint: (point) => observed.push(point) });
  try {
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    assert.ok(observed.indexOf("before_event_write") < observed.indexOf("after_event_write"));
    assert.ok(observed.indexOf("after_event_write") < observed.indexOf("after_store_commit"));
    assert.equal(store.readCommandOutcome(event.opId)?.status, "accepted_durable");
  } finally {
    await store.drain();
  }
});

test(
  "a failed SQLite Git publication retries its durable cut without another append",
  { timeout: 5_000 },
  async (t) => {
    const rootDir = fixture("durable-follower-retry", t);
    initRepo(rootDir);
    let rejectFirstPublication = true,
      reportFailure!: () => void,
      reportRecovery!: () => void;
    const failureReported = new Promise<void>((resolve) => {
        reportFailure = resolve;
      }),
      recoveryReported = new Promise<void>((resolve) => {
        reportRecovery = resolve;
      }),
      store = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence,
        killpoint: (point) => {
          if (rejectFirstPublication && point === "after_git_commit") {
            rejectFirstPublication = false;
            throw new Error("injected first Git ref publication failure");
          }
        },
        onMaterializationHealthChange: (health) => {
          if (health.state === "failed") reportFailure();
          else if (health.state === "ok" && health.lastCheckpointRevision === 1) reportRecovery();
        },
      });
    try {
      const event = eventAt(1);
      store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      await failureReported;
      assert.equal(store.readHead()?.revision, 1);
      assert.equal(store.materializationHealth().state, "failed");

      await recoveryReported;
      assert.equal(store.currentCut().revision, 1, "the consumer recovered without a later append");
      assert.equal(store.followerStatus().git.status, "verified");
      assert.equal(store.followerStatus().git.cut?.revision, 1);
      assert.equal(git(rootDir, "show", "HEAD:harness/events/segments/manifest.json").includes('"revision":1'), true);
      assert.equal(store.materializationHealth().state, "ok");
    } finally {
      await store.drain();
    }
  },
);

for (const named of [false, true])
  test(`a stale SQLite owner cannot restore ${named ? "a named path" : "an already certified cut"}`, async (t) => {
    const rootDir = fixture(`stale-restore-${named}`, t),
      stateRoot = path.join(rootDir, ".epoch-state");
    initRepo(rootDir);
    const first = openPersistentWriterEpoch({ stateRoot, holderId: "old" }),
      second = openPersistentWriterEpoch({ stateRoot, holderId: "new" }),
      lease = first.acquire(repoId),
      store = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence: () => lease,
        withAppendFence: (operation) => first.withAppendFence(repoId, lease.epoch, lease.holderId, operation),
        withFollowerFence: (operation) => first.withFollowerFence(repoId, lease.epoch, lease.holderId, operation),
      });
    try {
      store.append(docBundle(store, "canonical", 1, "stale-restore", "context/stale.md"));
      store.materialize();
      second.acquire(repoId);
      const target = path.join(rootDir, "harness/context/stale.md");
      writeFileSync(target, "operator bytes");
      assert.throws(
        () => store.materialize(named ? { paths: ["context/stale.md"] } : undefined),
        (error: { code?: string }) => error.code === "writer_epoch_stale",
      );
      assert.equal(readFileSync(target, "utf8"), "operator bytes");
    } finally {
      await store.drain();
      first.close();
      second.close();
    }
  });

test("takeover between worktree renames keeps the successor's content, index and checkpoint", async (t) => {
  const rootDir = fixture("worktree-takeover", t),
    stateRoot = path.join(rootDir, ".epoch-state");
  initRepo(rootDir);
  const first = openPersistentWriterEpoch({ stateRoot, holderId: "old" }),
    second = openPersistentWriterEpoch({ stateRoot, holderId: "new" }),
    lease = first.acquire(repoId);
  let armed = false,
    successor: ReturnType<typeof makeTaskEventStore> | undefined;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence: () => lease,
    withAppendFence: (operation) => first.withAppendFence(repoId, lease.epoch, lease.holderId, operation),
    withFollowerFence: (operation) => first.withFollowerFence(repoId, lease.epoch, lease.holderId, operation),
    killpoint: (point) => {
      if (point !== "after_worktree_rename" || !armed) return;
      armed = false;
      const next = second.acquire(repoId);
      successor = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence: () => next,
        withAppendFence: (operation) => second.withAppendFence(repoId, next.epoch, next.holderId, operation),
        withFollowerFence: (operation) => second.withFollowerFence(repoId, next.epoch, next.holderId, operation),
      });
      successor.append(docBundle(successor, "new cut", 2, "new-cut", "context/epoch.md"));
      successor.materialize();
    },
  });
  try {
    store.append(docBundle(store, "old cut", 1, "old-cut", "context/epoch.md"));
    armed = true;
    assert.throws(
      () => store.materialize(),
      (error: { code?: string }) => error.code === "writer_epoch_stale",
    );
    assert.equal(armed, false);
    assert.equal(readFileSync(path.join(rootDir, "harness/context/epoch.md"), "utf8"), "new cut");
    assert.equal(git(rootDir, "show", ":harness/context/epoch.md"), "new cut");
    assert.equal(
      JSON.parse(readFileSync(path.join(rootDir, "harness/events/segments/manifest.json"), "utf8")).cut.revision,
      2,
    );
  } finally {
    await store.drain();
    await successor?.drain();
    first.close();
    second.close();
  }
});

test("takeover during Git preparation leaves the stale publisher unable to advance the checkpoint", async (t) => {
  const rootDir = fixture("publication-takeover", t),
    stateRoot = path.join(rootDir, ".epoch-state");
  initRepo(rootDir);
  const initialHead = git(rootDir, "rev-parse", "HEAD"),
    first = openPersistentWriterEpoch({ stateRoot, holderId: "publisher-a" }),
    second = openPersistentWriterEpoch({ stateRoot, holderId: "publisher-b" }),
    lease = first.acquire(repoId);
  let takenOver = false;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence: () => lease,
    withAppendFence: (operation) => first.withAppendFence(repoId, lease.epoch, lease.holderId, operation),
    withFollowerFence: (operation) => first.withFollowerFence(repoId, lease.epoch, lease.holderId, operation),
    killpoint: (point) => {
      if (point === "after_git_commit" && !takenOver) {
        second.acquire(repoId);
        takenOver = true;
      }
    },
  });
  try {
    const event = eventAt(1);
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    assert.throws(
      () => store.materialize(),
      (error: { code?: string }) => error.code === "writer_epoch_stale",
    );
    assert.equal(takenOver, true, "object preparation must not hold the epoch write transaction");
    assert.equal(git(rootDir, "rev-parse", "HEAD"), initialHead);
    assert.equal(store.readHead()?.revision, 1);
    assert.equal(store.readCommandOutcome(event.opId)?.status, "accepted_durable");
    await store.drain();

    const successorLease = second.current(repoId)!,
      successor = makeTaskEventStore({
        repoId,
        rootDir,
        writerFence: () => successorLease,
        withAppendFence: (operation) =>
          second.withAppendFence(repoId, successorLease.epoch, successorLease.holderId, operation),
        withFollowerFence: (operation) =>
          second.withFollowerFence(repoId, successorLease.epoch, successorLease.holderId, operation),
      });
    try {
      await successor.settlePendingMaterialization?.("recover the accepted cut under its new owner");
      assert.equal(successor.currentCut().revision, 1);
      assert.equal(successor.followerStatus().git.cut?.revision, 1);
      assert.equal(successor.followerStatus().git.status, "verified");
    } finally {
      await successor.drain();
    }
  } finally {
    await store.drain();
    first.close();
    second.close();
  }
});

test("same canonical event values replay despite a different object key order", async (t) => {
  const rootDir = fixture("canonical-replay", t);
  initRepo(rootDir);
  const event = eventAt(1),
    store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    const first = store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] }),
      reordered = {
        payload: event.payload,
        occurredAt: event.occurredAt,
        source: event.source,
        actor: event.actor,
        type: event.type,
        taskId: event.taskId,
        opId: event.opId,
        workspaceRevision: event.workspaceRevision,
        eventId: event.eventId,
        schema: event.schema,
      } as typeof event,
      replay = store.append({ event: reordered, plan: taskLifecycleWritePlan(reordered), blobs: [] });
    assert.deepEqual(replay.cut, first.cut);
    assert.equal(store.currentCut().revision, 1);
    assert.deepEqual(store.readCommandOutcome(event.opId)?.memberOpIds, [event.opId]);
  } finally {
    await store.drain();
  }
});

test("after_head_write and after_git_commit are absent from the SQLite accept transaction", async (t) => {
  const rootDir = fixture("retired-killpoints", t);
  initRepo(rootDir);
  const observed: string[] = [],
    event = eventAt(1),
    store = makeTaskEventStore({ repoId, rootDir, writerFence, killpoint: (point) => observed.push(point) });
  try {
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    assert.equal(observed.includes("after_head_write"), false);
    assert.equal(observed.includes("after_git_commit"), false);
    assert.equal(store.currentCut().revision, 1);
  } finally {
    await store.drain();
  }
});

// harness-contract: store.git-follower-preserves-unrelated-worktree
test("Git follower preserves unrelated index and worktree bytes while leaving canonical ref unchanged", async (t) => {
  const rootDir = fixture("separate-facets", t);
  initRepo(rootDir);
  mkdirSync(path.join(rootDir, "notes"));
  writeFileSync(path.join(rootDir, "notes/prose.md"), "committed prose\n");
  writeFileSync(path.join(rootDir, "notes/staged.txt"), "committed index\n");
  git(rootDir, "add", "notes");
  git(rootDir, "commit", "-qm", "seed unrelated files");
  writeFileSync(path.join(rootDir, "notes/prose.md"), "dirty prose bytes\n");
  chmodSync(path.join(rootDir, "notes/prose.md"), 0o755);
  writeFileSync(path.join(rootDir, "notes/staged.txt"), "staged bytes\n");
  git(rootDir, "add", "notes/staged.txt");
  writeFileSync(path.join(rootDir, "notes/staged.txt"), "unstaged bytes after staged bytes\n");
  writeFileSync(path.join(rootDir, "notes/untracked.txt"), "untracked bytes\n");
  const beforeHead = git(rootDir, "rev-parse", "HEAD"),
    beforeCanonical = git(rootDir, "for-each-ref", "--format=%(objectname)", "refs/ha/canonical"),
    beforeUnrelatedIndex = git(rootDir, "ls-files", "--stage", "--", "notes"),
    beforeBytes = new Map(
      ["notes/prose.md", "notes/staged.txt", "notes/untracked.txt"].map((relative) => [
        relative,
        readFileSync(path.join(rootDir, relative)),
      ]),
    ),
    beforeMode = statSync(path.join(rootDir, "notes/prose.md")).mode & 0o777,
    store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    const receipt = store.append(docBundle(store, "# Git readback\n", 1, "contract-doc", "context/contract.md"));
    assert.equal(receipt.commitSha, null);
    assert.equal(store.canonicalRef, "sqlite:generation-3");
    assert.equal(store.followerStatus().git.status, "pending");
    assert.equal(git(rootDir, "rev-parse", "HEAD"), beforeHead);
    assert.equal(git(rootDir, "for-each-ref", "--format=%(objectname)", "refs/ha/canonical"), beforeCanonical);
    await store.settlePendingMaterialization?.("contract test");
    assert.equal(store.followerStatus().git.status, "verified");
    assert.equal(git(rootDir, "for-each-ref", "--format=%(objectname)", "refs/ha/canonical"), beforeCanonical);
    assert.equal(git(rootDir, "ls-files", "--stage", "--", "notes"), beforeUnrelatedIndex);
    for (const managed of ["harness/context/contract.md", "harness/events/segments/manifest.json"])
      assert.match(
        git(rootDir, "ls-files", "--stage", "--", managed),
        new RegExp(git(rootDir, "rev-parse", `HEAD:${managed}`), "u"),
      );
    for (const [relative, bytes] of beforeBytes)
      assert.deepEqual(readFileSync(path.join(rootDir, relative)), bytes, `${relative} bytes changed`);
    assert.equal(statSync(path.join(rootDir, "notes/prose.md")).mode & 0o777, beforeMode);
    const sqlite = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3, readOnly: true });
    try {
      const certified = readCertifiedGitFollower({ rootInput: rootDir, repoId, store: sqlite }),
        document = certified.documents.find((candidate) => candidate.path.endsWith("context/contract.md"));
      assert.ok(document);
      assert.equal(git(rootDir, "show", `${certified.commitSha}:harness/${document.path}`), "# Git readback");
      assert.equal(document.mode, "100644");
    } finally {
      sqlite.close();
    }
  } finally {
    await store.drain();
  }
});

// harness-contract: store.history-independent-subprocess-cost
test("acceptance subprocess cost is independent of 100 versus 10,000-event history", async (t) => {
  const rootDir = fixture("history-independent", t);
  initRepo(rootDir);
  const store = makeTaskEventStore({ repoId, rootDir, writerFence }),
    before = localGitObjectRefStore.processCount();
  try {
    for (let revision = 1; revision <= 10_000; revision += 1) {
      const event = eventAt(revision);
      store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      if (revision === 100) assert.equal(localGitObjectRefStore.processCount(), before);
    }
    const atTenThousand = localGitObjectRefStore.processCount();
    assert.equal(atTenThousand, before);
  } finally {
    await store.drain();
  }
});

test("each settlement renders and settles only its own events while a concurrent edit keeps its bytes", async (t) => {
  const rootDir = fixture("incremental-follower", t),
    edited = path.join(rootDir, "harness/context/edited.md");
  initRepo(rootDir);
  mkdirSync(path.dirname(edited), { recursive: true });
  writeFileSync(edited, "user edit\n");
  let settledFiles = 0;
  const contentReads = t.mock.method(localContentObjectFileSystem, "readBytes"),
    options = {
      repoId,
      rootDir,
      writerFence,
      killpoint: (point: string) => {
        if (point === "before_worktree_rename") settledFiles += 1;
      },
    },
    measure = async (store: ReturnType<typeof makeTaskEventStore>, context: string) => {
      contentReads.mock.resetCalls();
      settledFiles = 0;
      await store.settlePendingMaterialization!(context);
      return { contentReads: contentReads.mock.callCount(), settledFiles };
    };
  const store = makeTaskEventStore(options),
    perCut: Awaited<ReturnType<typeof measure>>[] = [];
  try {
    store.append(docBundle(store, "accepted\n", 1, "incremental-edited", "context/edited.md"));
    await store.settlePendingMaterialization!("cut claiming the edited document");
    for (let revision = 2; revision <= 6; revision += 1) {
      const logical = `context/later-${revision}.md`;
      store.append(docBundle(store, `accepted ${revision}\n`, revision, `incremental-${revision}`, logical));
      perCut.push(await measure(store, `cut ${revision}`));
      assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), `accepted ${revision}\n`);
    }
    // One content object, and its document plus the manifest, per cut: never the history behind it.
    assert.deepEqual(
      perCut,
      perCut.map(() => ({ contentReads: 1, settledFiles: 2 })),
    );
    assert.equal(readFileSync(edited, "utf8"), "user edit\n");
    const head = store.currentCut(),
      physical = JSON.parse(readFileSync(path.join(rootDir, "harness/events/segments/manifest.json"), "utf8"));
    assert.deepEqual(store.followerStatus().git.cut, head);
    assert.deepEqual(store.followerStatus().worktree.cut, head);
    assert.deepEqual(physical.cut, head);
    assert.equal(store.followerStatus().worktree.status, "pending");
    assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/edited.md"]);
  } finally {
    await store.drain();
  }
  // The worktree's own manifest says where it stands, so a reopen settles nothing and leaves the edit alone.
  const reopened = makeTaskEventStore(options);
  try {
    assert.deepEqual(await measure(reopened, "reopen at the settled cut"), { contentReads: 0, settledFiles: 0 });
    assert.equal(reopened.followerStatus().git.status, "verified");
    assert.equal(readFileSync(edited, "utf8"), "user edit\n");
  } finally {
    await reopened.drain();
  }
});

test("repeated settlement preserves concurrent edits to a claimed document until materialization restores it", async (t) => {
  const rootDir = fixture("claimed-edit", t),
    target = path.join(rootDir, "harness/context/owned.md");
  initRepo(rootDir);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "user edit\n");
  let store = makeTaskEventStore({ repoId, rootDir, writerFence });
  store.append(docBundle(store, "accepted content\n", 1, "claimed-edit", "context/owned.md"));
  await store.settlePendingMaterialization!("first attempt");
  await store.settlePendingMaterialization!("retry must not bless user bytes");
  assert.equal(store.followerStatus().git.status, "verified");
  assert.equal(store.followerStatus().worktree.status, "pending");
  assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/owned.md"]);
  assert.equal(readFileSync(target, "utf8"), "user edit\n");
  await store.drain();
  assert.equal(readFileSync(target, "utf8"), "user edit\n");
  rmSync(target);
  store = makeTaskEventStore({ repoId, rootDir, writerFence });
  await store.settlePendingMaterialization!("a reported path is not retried on its own");
  assert.equal(existsSync(target), false);
  store.materialize();
  assert.equal(store.followerStatus().worktree.status, "verified");
  assert.equal(readFileSync(target, "utf8"), "accepted content\n");
  await store.drain();
});

test("a caller edit at the rename boundary is preserved as a pending worktree conflict", async (t) => {
  const rootDir = fixture("rename-boundary-edit", t),
    target = path.join(rootDir, "harness/context/boundary.md");
  initRepo(rootDir);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "accepted content\r\n");
  let injectEdit = true;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence,
    killpoint: (point) => {
      if (injectEdit && point === "before_worktree_rename") {
        injectEdit = false;
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, "caller edit at settlement boundary\n");
      }
    },
  });
  try {
    store.append(docBundle(store, "accepted content\n", 1, "boundary-edit", "context/boundary.md"));
    await store.settlePendingMaterialization!("inject boundary edit");
    assert.equal(store.followerStatus().git.status, "verified");
    assert.equal(store.followerStatus().worktree.status, "pending");
    assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/boundary.md"]);
    assert.equal(readFileSync(target, "utf8"), "caller edit at settlement boundary\n");
    rmSync(target);
    store.materialize();
    assert.equal(store.followerStatus().worktree.status, "verified");
    assert.equal(readFileSync(target, "utf8"), "accepted content\n");
  } finally {
    await store.drain();
  }
});

test("an authored ref moved after the follower's atomic update is followed, not fought, by the next run", async (t) => {
  const rootDir = fixture("authored-ref-readback", t);
  initRepo(rootDir);
  const branch = git(rootDir, "symbolic-ref", "--short", "HEAD"),
    parent = git(rootDir, "rev-parse", "HEAD");
  let resetRef = true;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence,
    killpoint: (point) => {
      if (resetRef && point === "after_git_ref_update") {
        resetRef = false;
        git(rootDir, "update-ref", `refs/heads/${branch}`, parent);
      }
    },
  });
  try {
    store.append(docBundle(store, "accepted content\n", 1, "ref-moved", "context/ref-moved.md"));
    await store.settlePendingMaterialization!("move authored ref after update");
    assert.equal(git(rootDir, "rev-parse", "HEAD"), parent);
    await store.settlePendingMaterialization!("publish on top of the moved ref");
    const head = git(rootDir, "rev-parse", "HEAD");
    assert.notEqual(head, parent);
    assert.equal(git(rootDir, "rev-parse", "HEAD^"), parent);
    assert.equal(git(rootDir, "show", "HEAD:harness/context/ref-moved.md"), "accepted content");
    assert.equal(store.followerStatus().git.status, "verified");
    assert.equal(store.followerStatus().git.commitSha, head);
  } finally {
    await store.drain();
  }
});

test("worktree failure preserves an independently verified Git facet", async (t) => {
  const rootDir = fixture("worktree-failure", t);
  initRepo(rootDir);
  let fail = true;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence,
    killpoint: (point) => {
      if (fail && point === "before_worktree_rename") throw new Error("worktree unavailable");
    },
  });
  try {
    store.append(docBundle(store, "accepted\n", 1, "worktree-failure", "context/accepted.md"));
    await store.settlePendingMaterialization!("injected worktree failure");
    assert.equal(store.readCommandOutcome("worktree-failure")?.status, "accepted_durable");
    assert.equal(store.followerStatus().git.status, "verified");
    assert.equal(store.followerStatus().worktree.status, "pending");
    fail = false;
    await store.settlePendingMaterialization!("worktree recovered");
    assert.equal(store.followerStatus().worktree.status, "verified");
  } finally {
    fail = false;
    await store.drain();
  }
});

test("successive Git cuts settle managed files while leaving the caller index untouched", async (t) => {
  const rootDir = fixture("successive-cuts", t);
  initRepo(rootDir);
  const beforeUnrelatedIndex = git(rootDir, "ls-files", "--stage", "--", "harness/.gitattributes"),
    store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    for (let revision = 1; revision <= 3; revision += 1) {
      const body = `accepted revision ${revision}\n`;
      store.append(docBundle(store, body, revision, `successive-${revision}`, "context/managed.md"));
      await store.settlePendingMaterialization!("successive publication");
      assert.equal(store.followerStatus().worktree.status, "verified");
      assert.equal(readFileSync(path.join(rootDir, "harness/context/managed.md"), "utf8"), body);
      assert.equal(git(rootDir, "ls-files", "--stage", "--", "harness/.gitattributes"), beforeUnrelatedIndex);
      for (const managed of ["harness/context/managed.md", "harness/events/segments/manifest.json"])
        assert.match(
          git(rootDir, "ls-files", "--stage", "--", managed),
          new RegExp(git(rootDir, "rev-parse", `HEAD:${managed}`), "u"),
        );
    }
  } finally {
    await store.drain();
  }
});

test("materializing the whole closure again leaves an already-settled file untouched", async (t) => {
  const rootDir = fixture("materialize-no-rewrite", t);
  initRepo(rootDir);
  const store = makeTaskEventStore({ repoId, rootDir, writerFence }),
    target = path.join(rootDir, "harness/context/steady.md");
  try {
    store.append(docBundle(store, "steady content\n", 1, "materialize-steady", "context/steady.md"));
    await store.settlePendingMaterialization!("initial publication");
    const before = statSync(target);

    // materialize() forces restoreMissing, so it re-settles the whole closure, not just the delta:
    // a file that already holds its accepted bytes must not be rewritten a second time.
    store.materialize();

    const after = statSync(target);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(readFileSync(target, "utf8"), "steady content\n");
  } finally {
    await store.drain();
  }
});

test("new cuts cannot certify worktree visibility over an older unresolved document conflict", async (t) => {
  const rootDir = fixture("older-conflict", t);
  initRepo(rootDir);
  const target = path.join(rootDir, "harness/context/conflicted.md");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "user edit\n");
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    store.append(docBundle(store, "accepted\n", 1, "older-conflict", "context/conflicted.md"));
    await store.settlePendingMaterialization!("first conflict");
    store.append(docBundle(store, "next document\n", 2, "newer-cut", "context/next.md"));
    await store.settlePendingMaterialization!("new cut with prior conflict");
    assert.equal(store.followerStatus().git.status, "verified");
    assert.equal(store.followerStatus().worktree.status, "pending");
    assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/conflicted.md"]);
    assert.equal(readFileSync(target, "utf8"), "user edit\n");
    assert.equal(readFileSync(path.join(rootDir, "harness/context/next.md"), "utf8"), "next document\n");
    // Once the worktree holds the accepted bytes the conflict is gone, so a later cut can certify visibility.
    writeFileSync(target, "accepted\n");
    store.append(docBundle(store, "third document\n", 3, "third-cut", "context/third.md"));
    await store.settlePendingMaterialization!("conflict resolved to the accepted bytes");
    assert.equal(store.followerStatus().worktree.status, "verified");
    assert.deepEqual(store.followerStatus().worktree.conflicts, []);
  } finally {
    await store.drain();
  }
});

test("corrupt accepted content cannot be certified by publishing the same corrupt bytes to Git", async (t) => {
  const rootDir = fixture("corrupt-content", t);
  initRepo(rootDir);
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    const bundle = docBundle(store, "accepted\n", 1, "corrupt-content", "context/accepted.md");
    store.append(bundle);
    writeFileSync(
      sqliteContentObjectPath(rootDir, bundle.blobs[0]!.sha256, store.ledgerMetadata().generation),
      "corrupted\n",
    );
    await store.settlePendingMaterialization!("detect corrupt content");
    assert.equal(store.readCommandOutcome("corrupt-content")?.status, "accepted_durable");
    assert.equal(store.followerStatus().git.status, "pending");
    assert.match(store.followerStatus().git.reason!, /corrupt/u);
  } finally {
    await store.drain();
  }
});

function fixture(name: string, t?: TestContext): string {
  const root = mkdtempSync(path.join(tmpdir(), `ha-sqlite-${name}-`));
  t?.after(() => removeTempRepository(root));
  return root;
}

test("later acceptance retains the verified prefix without certifying the newer receipt", async (t) => {
  const rootDir = fixture("verified-prefix", t);
  initRepo(rootDir);
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  const first = eventAt(1),
    second = eventAt(2);
  const projection = { readCut: () => ({ watermark: store.currentCut().revision }) } as never;
  const receipt = (opId: string) => attachReceiptAcceptance({ outcome: "applied", opId }, store, projection);
  try {
    store.append({ event: first, plan: taskLifecycleWritePlan(first), blobs: [] });
    store.materialize();
    assert.equal(receipt(first.opId).git.state, "verified");
    const appended = store.append({ event: second, plan: taskLifecycleWritePlan(second), blobs: [] });
    assert.equal(receipt(first.opId).git.state, "verified", "new acceptance must not erase verified history");
    assert.equal(receipt(first.opId).worktree.state, "verified");
    assert.equal(receipt(second.opId).git.state, "pending");
    assert.equal(receipt(second.opId).worktree.state, "pending");
    assert.equal(receipt(second.opId).git.commitSha, null);
    assert.equal(appended.commitSha, null);
    assert.equal(store.materializationHealth().lastCheckpointRevision, 1);
    assert.equal(store.materializationHealth().pendingWalEvents, 1);
    assert.equal(store.materializationHealth().state, "retrying");
    store.materialize();
    assert.equal(receipt(second.opId).git.state, "verified");
    assert.equal(receipt(second.opId).worktree.state, "verified");
  } finally {
    await store.drain();
  }
});

test("a preview materialization reports the whole-closure plan without changing any file", async (t) => {
  const rootDir = fixture("materialize-preview", t);
  initRepo(rootDir);
  const older = path.join(rootDir, "harness/context/older.md"),
    missing = path.join(rootDir, "harness/context/missing.md");
  mkdirSync(path.dirname(older), { recursive: true });
  writeFileSync(older, "older accepted bytes\n");
  writeFileSync(missing, "missing doc bytes\n");
  let blockWorktree = false;
  const store = makeTaskEventStore({
    repoId,
    rootDir,
    writerFence,
    killpoint: (point) => {
      if (blockWorktree && point === "before_worktree_rename") throw new Error("worktree unavailable");
    },
  });
  try {
    store.append(docBundle(store, "older accepted bytes\n", 1, "preview-older", "context/older.md"));
    store.append(docBundle(store, "missing doc bytes\n", 2, "preview-missing", "context/missing.md"));
    await store.settlePendingMaterialization!("settle the initial cut");
    // The other node's cut: canonical moves to newer bytes while this worktree keeps the older ones,
    // and one settled document disappears locally — the two shapes a whole-closure restore would touch.
    blockWorktree = true;
    store.append(docBundle(store, "newer canonical bytes\n", 3, "preview-newer", "context/older.md"));
    await store.settlePendingMaterialization!("git follows, worktree does not");
    blockWorktree = false;
    rmSync(missing);

    const preview = store.materialize({ preview: true });

    assert.equal(preview.status, "planned");
    assert.deepEqual(
      preview.settlements.map(({ path: settledPath, action }) => [settledPath, action]).sort(),
      [
        ["context/missing.md", "restore"],
        ["context/older.md", "overwrite"],
      ],
      JSON.stringify(preview.settlements),
    );
    assert.equal(readFileSync(older, "utf8"), "older accepted bytes\n", "preview must not overwrite");
    assert.equal(existsSync(missing), false, "preview must not restore a missing file");
    assert.equal(store.followerStatus().worktree.status, "pending", "preview must not settle the follower");
  } finally {
    blockWorktree = false;
    await store.drain();
  }
});

test("a path-scoped materialization restores the named document and keeps its local bytes as a copy", async (t) => {
  const rootDir = fixture("materialize-paths", t);
  initRepo(rootDir);
  const named = path.join(rootDir, "harness/context/named.md"),
    untouched = path.join(rootDir, "harness/context/untouched.md");
  mkdirSync(path.dirname(named), { recursive: true });
  writeFileSync(named, "named canonical\n");
  writeFileSync(untouched, "untouched canonical\n");
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    store.append(docBundle(store, "named canonical\n", 1, "paths-named", "context/named.md"));
    store.append(docBundle(store, "untouched canonical\n", 2, "paths-untouched", "context/untouched.md"));
    await store.settlePendingMaterialization!("settle the initial cut");
    writeFileSync(named, "operator draft\n");
    rmSync(untouched);

    const restored = store.materialize({ paths: ["context/named.md"] });

    assert.equal(restored.status, "visible");
    assert.deepEqual(
      restored.settlements.map(({ path: settledPath, action, copy }) => [settledPath, action, copy !== null]),
      [["context/named.md", "overwrite", true]],
      JSON.stringify(restored.settlements),
    );
    assert.equal(readFileSync(named, "utf8"), "named canonical\n");
    const copy = restored.settlements[0]!.copy!;
    assert.equal(readFileSync(path.join(rootDir, copy), "utf8"), "operator draft\n");
    assert.match(copy, /^\.harness\/conflicts\/doc-sync\/doc-[0-9a-f]{64}\/local$/u);
    assert.equal(existsSync(untouched), false, "a named restore must not touch other documents");
  } finally {
    await store.drain();
  }
});

test("a named restore clears its resolved conflict at the existing cut", async (t) => {
  const rootDir = fixture("materialize-paths-clears-conflict", t),
    target = path.join(rootDir, "harness/context/named.md");
  initRepo(rootDir);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "operator draft\n");
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    store.append(docBundle(store, "named canonical\n", 1, "paths-clears-conflict", "context/named.md"));
    await store.settlePendingMaterialization!("publish canonical document");
    assert.equal(store.followerStatus().worktree.status, "pending");
    assert.deepEqual(store.followerStatus().worktree.conflicts, ["harness/context/named.md"]);

    store.materialize({ paths: ["context/named.md"] });
    assert.equal(readFileSync(target, "utf8"), "named canonical\n");

    assert.equal(store.followerStatus().worktree.status, "verified");
    assert.deepEqual(store.followerStatus().worktree.conflicts, []);
  } finally {
    await store.drain();
  }
});

test("a path-scoped materialization refuses a path the canonical cut cannot restore", async (t) => {
  const rootDir = fixture("materialize-paths-unknown", t);
  initRepo(rootDir);
  const store = makeTaskEventStore({ repoId, rootDir, writerFence });
  try {
    store.append(docBundle(store, "present\n", 1, "paths-unknown", "context/present.md"));
    await store.settlePendingMaterialization!("settle the initial cut");
    assert.throws(() => store.materialize({ paths: ["context/never-existed.md"] }), /no restorable document/u);
    assert.throws(() => store.materialize({ paths: [".gitignore"] }), /no restorable document/u);
  } finally {
    await store.drain();
  }
});

test("a decision write on a still-unclaimed path uses the durable document-head index", (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-replacement-authorization-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  activateEmptyCanonicalGeneration({ repoId: replacementRepoId, rootInput: rootDir });
  const store = openSqliteEventStore({ repoId: replacementRepoId, rootInput: rootDir });
  const state = {
    eventExists: (opId: string) => store.event(opId) !== null,
    documentHead: (target: string) => store.documentHead(target),
    readContentObject: store.readContentObject,
    local: (target: string) => {
      const node = localGitWorktreeSettlement.readNode(path.join(rootDir, "harness", target));
      return node && { ...node, nodeKind: node.mode === "120000" ? ("symbolic-link" as const) : ("file" as const) };
    },
  };
  try {
    store.claimWriter(replacementFence);
    for (let revision = 1; revision <= 2_000; revision += 1) store.appendCommand(replacementCommand(revision));
    assertAuthorizedReplacements(state, [decisionBundle("op-decision-a")]);
    for (let revision = 2_001; revision <= 2_050; revision += 1) store.appendCommand(replacementCommand(revision));

    const eventsAfter = t.mock.method(store, "eventsAfter"),
      documentHead = t.mock.method(store, "documentHead");
    assertAuthorizedReplacements(state, [decisionBundle("op-decision-b")]);
    assert.equal(eventsAfter.mock.calls.length, 0);
    assert.equal(documentHead.mock.calls.length, 1);
  } finally {
    store.close();
  }
});

function replacementCommand(revision: number) {
  const event = eventAt(revision);
  return {
    fence: replacementFence,
    intent: {
      opId: event.opId,
      intentDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
      summary: event.type,
    },
    events: [event],
  } as const;
}

function decisionBundle(opId: string): ReturnType<typeof compileDecisionWrite> {
  const proposal = { ...decisionProposal(), opId, eventId: `event-${opId}` };
  return compileDecisionWrite({
    decisionReviewRequirement: "off",
    event: proposal,
    currentDecision: null,
    currentRelations: [],
    currentDocument: null,
  });
}

describe("task-event-store-large-outbox", () => {
  // Consolidated from packages/storage/test/store/task-event-store-large-outbox.integration.test.ts

  test(
    "Git outbox publishes a greater-than-600MB batch without constructing one JavaScript payload",
    { timeout: 900_000 },
    () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "harness-large-outbox-"));
      try {
        initRepo(rootDir);
        writeFileSync(path.join(rootDir, "caller-index.txt"), "index before publication\n");
        git(rootDir, "add", "caller-index.txt");
        const beforeIndex = git(rootDir, "ls-files", "--stage"),
          parent = git(rootDir, "rev-parse", "HEAD"),
          bytesPerBlob = 61 * 1024 * 1024,
          files = Array.from({ length: 10 }, (_value, index) => ({
            mode: "100644" as const,
            target: `harness/large/blob-${index}.bin`,
            body: `${String.fromCharCode(65 + index).repeat(bytesPerBlob - 1)}\n`,
          }));
        const aggregateBytes = files.reduce((total, file) => total + Buffer.byteLength(file.body), 0);
        assert.ok(aggregateBytes > 600 * 1024 * 1024);
        assert.ok(aggregateBytes > bufferConstants.MAX_STRING_LENGTH);
        const beforePublicationProcesses = localGitProcessCount(),
          commit = prepareCommit(
            rootDir,
            "refs/ha/tmp/large-outbox",
            parent,
            files,
            "large-outbox",
            "2026-09-06T00:00:00.000Z",
          );
        assert.equal(localGitProcessCount() - beforePublicationProcesses, 1);
        // The git stdin spool is process scratch in the OS temporary directory: publishing must not
        // create the default local root at all, because the repository may have renamed it.
        assert.equal(existsSync(path.join(rootDir, ".harness")), false);
        assert.match(commit, /^[0-9a-f]{40}$/u);
        for (const file of files) {
          const readback = localGitObjectRefStore.readPath(rootDir, commit, file.target);
          assert.ok(readback);
          assert.equal(readback.byteLength, Buffer.byteLength(file.body));
          assert.equal(
            createHash("sha256").update(readback).digest("hex"),
            createHash("sha256").update(file.body).digest("hex"),
          );
        }
        assert.equal(git(rootDir, "ls-files", "--stage"), beforeIndex);
      } finally {
        removeTempRepository(rootDir);
      }
    },
  );

  test("Git outbox removes its fast-import file when publication fails", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "harness-failed-outbox-"));
    try {
      initRepo(rootDir);
      assert.throws(() =>
        prepareCommit(
          rootDir,
          "refs/ha/tmp/failed-outbox",
          "missing-parent",
          [{ mode: "100644", target: "harness/failed.txt", body: "not published\n" }],
          "failed-outbox",
          "2026-09-06T00:00:00.000Z",
        ),
      );
      assert.equal(existsSync(path.join(rootDir, ".harness")), false);
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("task-bootstrap-store", () => {
  // Consolidated from packages/storage/test/store/task-bootstrap-store.test.ts

  test("task bootstrap publishes and rebuilds one exact Task, snapshot, and document cut", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-bootstrap-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Bootstrap Test");
      git(rootDir, "config", "user.email", "bootstrap@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const snapshotValue = { schema: "preset-snapshot/v1", id: "standard-task" },
        digest = `sha256:${sha256Text(stableStringify(snapshotValue))}` as const,
        snapshotBody = `${stableStringify({ ...snapshotValue, digest })}\n`,
        documentBody = "# Plan\n",
        snapshotSha = sha256Text(snapshotBody),
        documentSha = sha256Text(documentBody);
      const event: TaskBootstrapEventV1 = {
        schema: "task-bootstrap-event/v1",
        eventId: "event-bootstrap",
        workspaceRevision: 1,
        opId: "op-bootstrap",
        taskId: "task-bootstrap",
        type: "task_bootstrapped",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-08-13T00:00:00.000Z",
        payload: {
          task: {
            schema: "task/v2",
            taskId: "task-bootstrap",
            title: "Bootstrap",
            taskClass: "standard",
            status: "planned",
            graph: REPLAY_TASK_GRAPH,
            currentNode: "implementation",
            iteration: 0,
            createdBy: { principal: { personId: "person-1" }, executor: null },
            completionGateIds: ["ci"],
            presetSnapshotDigest: digest,
            pinned: false,
          },
          presetSnapshotClaim: {
            digest,
            sha256: snapshotSha,
            size: Buffer.byteLength(snapshotBody),
            mediaType: "application/json",
          },
          initialDocumentClaims: [
            {
              path: "tasks/task-bootstrap-bootstrap/task_plan.md",
              sha256: documentSha,
              size: Buffer.byteLength(documentBody),
              mediaType: "text/markdown",
              owner: "doc-sync",
              policyId: "markdown-body-replaceable/v1",
            },
          ],
        },
      };
      const blobs: readonly TaskBootstrapBlob[] = [
          { ...event.payload.presetSnapshotClaim, body: snapshotBody },
          { ...event.payload.initialDocumentClaims[0]!, body: documentBody },
        ],
        store = makeTaskEventStore({ repoId: "bootstrap", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const before = store.currentCommit();
      // A claim with neither a blob nor a stored object is still refused; since content is verified once at the
      // store boundary, the rejection now comes from the object store rather than the bundle's blob/claim shape.
      assert.throws(
        () =>
          store.append({
            event,
            plan: taskBootstrapWritePlan(event),
            blobs: blobs.slice(1),
          }),
        /event content object .* is missing/u,
      );
      assert.deepEqual(store.currentCommit(), before);
      assert.equal(store.read().revision, 0);
      const plan = taskBootstrapWritePlan(event);
      assert.equal(
        plan.targets.some(
          (target) => target.kind === "authored_file" && target.path === "tasks/task-bootstrap-bootstrap/task_plan.md",
        ),
        true,
      );
      const receipt = store.append({ event, plan, blobs });
      assert.equal(receipt.revision, 1);
      assert.equal(receipt.commitSha, null);
      await store.settlePendingMaterialization();
      assert.equal(
        readFileSync(path.join(rootDir, "harness/tasks/task-bootstrap-bootstrap/task_plan.md"), "utf8"),
        documentBody,
      );
      const follower = store.followerStatus();
      assert.equal(follower.git.status, "verified");
      assert.equal(follower.worktree.status, "verified");
      assert.equal(git(rootDir, "rev-parse", "HEAD"), follower.git.commitSha);
      const manifest = JSON.parse(git(rootDir, "show", "HEAD:harness/events/segments/manifest.json"));
      assert.deepEqual(manifest.cut, store.currentCut());
      assert.equal(
        git(rootDir, "show", "HEAD:harness/tasks/task-bootstrap-bootstrap/task_plan.md"),
        documentBody.trim(),
      );
      assert.equal(projection.apply(event, plan).metrics.reducedItems, 1);
      assert.deepEqual(projection.read("task-bootstrap").snapshot.task, event.payload.task);
      assert.equal(projection.read("task-bootstrap").packagePath, "tasks/task-bootstrap-bootstrap");
      assert.deepEqual(projection.readPresetSnapshot(digest).snapshot, JSON.parse(snapshotBody));
      assert.equal(projection.readDocument("tasks/task-bootstrap-bootstrap/task_plan.md").document?.body, documentBody);
      projection.rebuild();
      assert.deepEqual(projection.read("task-bootstrap").snapshot.task, event.payload.task);
      assert.equal(projection.list().rows[0]?.packagePath, "tasks/task-bootstrap-bootstrap");
      assert.equal(projection.list().rows[0]?.createdAt, event.occurredAt);
      assert.deepEqual(projection.readPresetSnapshot(digest).snapshot, JSON.parse(snapshotBody));
      assert.equal(projection.readDocument("tasks/task-bootstrap-bootstrap/task_plan.md").document?.body, documentBody);
      await store.drain();
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a preset snapshot row an older build stored compares in today's normalized form (2026-10-20)", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-bootstrap-normalized-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Bootstrap Test");
      git(rootDir, "config", "user.email", "bootstrap@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      // Edges stalled replaying past e08dd0ccc: the stored row kept the retired hosted CI source.
      const snapshotValue = {
          schema: "preset-snapshot/v1",
          id: "standard-task",
          completion: {
            sources: { ci: { kind: "github-actions" }, lifecycle: { kind: "lifecycle" } },
            gates: { ci: { source: "ci" }, lifecycle: { source: "lifecycle" } },
          },
        },
        digest = `sha256:${sha256Text(stableStringify(snapshotValue))}` as const,
        snapshotBody = `${stableStringify({ ...snapshotValue, digest })}\n`,
        store = makeTaskEventStore({ repoId: "bootstrap", rootDir }),
        append = (n: number) => {
          const event = bootstrapEvent(n, digest, snapshotBody),
            plan = taskBootstrapWritePlan(event);
          store.append({
            event,
            plan,
            blobs: [
              { ...event.payload.presetSnapshotClaim, body: snapshotBody },
              { ...event.payload.initialDocumentClaims[0]!, body: "# Plan\n" },
            ],
          });
          return { event, plan };
        },
        storedRow = () => {
          const db = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir));
          try {
            const row = db.prepare("SELECT value_json FROM preset_snapshot WHERE digest = ?").get(digest) as {
              value_json: string;
            };
            return JSON.parse(row.value_json) as unknown;
          } finally {
            db.close();
          }
        },
        storeRow = (valueJson: string) => {
          const db = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir));
          try {
            db.prepare("UPDATE preset_snapshot SET value_json = ? WHERE digest = ?").run(valueJson, digest);
          } finally {
            db.close();
          }
        };
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const first = append(1);
      projection.apply(first.event, first.plan);
      const normalized = projection.readPresetSnapshot(digest).snapshot as { completion: { sources: object } };
      assert.deepEqual(Object.keys(normalized.completion.sources), ["lifecycle"]);

      storeRow(stableStringify(JSON.parse(snapshotBody)));
      const second = append(2);
      assert.equal(projection.apply(second.event, second.plan).metrics.reducedItems, 1);
      assert.deepEqual(projection.readPresetSnapshot(digest).snapshot, normalized);
      // Reads normalize on their own; the row itself must be rewritten so state digests agree across nodes.
      assert.deepEqual(storedRow(), normalized);

      storeRow(stableStringify({ ...JSON.parse(snapshotBody), id: "other-preset" }));
      const third = append(3);
      assert.throws(() => projection!.apply(third.event, third.plan), /names different bytes/u);
      await store.drain();
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  });

  function bootstrapEvent(n: number, digest: `sha256:${string}`, snapshotBody: string): TaskBootstrapEventV1 {
    const taskId = `task-bootstrap-${n}`,
      documentBody = "# Plan\n";
    return {
      schema: "task-bootstrap-event/v1",
      eventId: `event-bootstrap-${n}`,
      workspaceRevision: n,
      opId: `op-bootstrap-${n}`,
      taskId,
      type: "task_bootstrapped",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-10-20T00:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId,
          title: "Bootstrap",
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: { principal: { personId: "person-1" }, executor: null },
          completionGateIds: ["lifecycle"],
          presetSnapshotDigest: digest,
          pinned: false,
        },
        presetSnapshotClaim: {
          digest,
          sha256: sha256Text(snapshotBody),
          size: Buffer.byteLength(snapshotBody),
          mediaType: "application/json",
        },
        initialDocumentClaims: [
          {
            path: `tasks/${taskId}-bootstrap/task_plan.md`,
            sha256: sha256Text(documentBody),
            size: Buffer.byteLength(documentBody),
            mediaType: "text/markdown",
            owner: "doc-sync",
            policyId: "markdown-body-replaceable/v1",
          },
        ],
      },
    };
  }

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
    }).trim();
  }
});

describe("task-snapshot-normalization", () => {
  // Consolidated from packages/storage/test/store/task-snapshot-normalization.test.ts

  function initRepo(rootDir: string): void {
    for (const args of [
      ["init", "--quiet"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["commit", "--quiet", "--allow-empty", "-m", "seed"],
      ["update-ref", "refs/ha/canonical", "HEAD"],
    ])
      execFileSync("git", args, { cwd: rootDir });
  }

  // Regression for the 2026-08-31 GUI outage: lifecycle event payloads may embed
  // legacy hosted fields on payload.task (relations as replay input for the
  // Relation aggregate, metadata.longRunning from older generations). The stored
  // snapshot must be normalized through currentTaskForWrite, or every GUI task
  // read is rejected by the protocol validator (`snapshot.task is invalid`).
  test("projected snapshot.task never hosts legacy relations or longRunning fields", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const canonicalEventStore = makeTaskEventStore({ repoId: "normalize-repo", rootDir });
      let eventStreamHead: ReturnType<typeof canonicalEventStore.readHead> = null;
      const eventStore = { ...canonicalEventStore, readHead: () => eventStreamHead },
        projection = makeTaskProjection({ rootDir, eventStore }),
        created = lifecycleFixture().events[0]!,
        relationIdentity = {
          source: "task/task-1",
          target: "task/task-2",
          type: "depends-on",
          direction: "directed",
        } as const,
        legacyRelation = {
          relation_id: deriveRelationId(relationIdentity),
          ...relationIdentity,
          strength: "strong",
          origin: "declared",
          state: "active",
          rationale: "legacy hosted relation embedded in the event payload",
        };
      const event = {
        ...created,
        payload: {
          ...created.payload,
          task: {
            ...(created as { payload: { task: object } }).payload.task,
            relations: [legacyRelation],
            metadata: {
              idempotencyKey: null,
              parentTaskId: null,
              workKind: null,
              riskTier: null,
              urgency: null,
              verticalId: "software/coding",
              presetId: "standard-task",
              profileId: "baseline",
              moduleKey: null,
              slug: "fixture",
              surfaces: [],
              fromLegacyId: null,
              longRunning: true,
            },
          },
        },
      } as unknown as TaskEventV1;
      const plan = taskLifecycleWritePlan(event);
      eventStreamHead = {
        revision: event.workspaceRevision,
        opId: event.opId,
        eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
      };
      projection.apply(event, plan);
      const rows = projection.list().rows;
      assert.equal(rows.length, 1);
      const task = rows[0]!.snapshot.task as Record<string, unknown> | null;
      assert.ok(task, "snapshot.task must be materialized");
      assert.ok(!Object.hasOwn(task, "relations"), "snapshot.task must not host a relations field");
      const metadata = task.metadata as Record<string, unknown>;
      assert.ok(!Object.hasOwn(metadata, "longRunning"), "snapshot.task.metadata must not host longRunning");
      assert.equal(task.taskId, "task-1");
      projection.close();
    });
  });
});

describe("task-owned-entity-projection", () => {
  // Consolidated from packages/storage/test/store/task-owned-entity-projection.integration.test.ts

  test("task-owned reviews with the same local id remain visible in both task snapshots", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const events = reviewEvents("review-shared", "execution-shared"),
        projection = makeTaskProjection({ rootDir, eventStore: memoryEventStore(events) });
      projection.catchUp();

      assert.equal(projection.readTaskOperation(events[3]!.opId)?.event.type, "review_recorded");
      assert.equal(projection.readTaskOperation(events[8]!.opId)?.event.type, "review_recorded");
      assert.deepEqual(
        projection.read("task-first").snapshot.reviews.map(({ reviewId }) => reviewId),
        ["review-shared"],
      );
      assert.deepEqual(
        projection.read("task-second").snapshot.reviews.map(({ reviewId }) => reviewId),
        ["review-shared"],
      );
      assert.deepEqual(
        projection
          .listEntities("review")
          .filter(({ id }) => id === "review-shared")
          .map(({ ownerId }) => ownerId)
          .sort(),
        ["task-first", "task-second"],
      );
      assert.deepEqual(
        projection
          .listEntities("execution")
          .filter(({ id }) => id === "execution-shared")
          .map(({ ownerId }) => ownerId)
          .sort(),
        ["task-first", "task-second"],
      );
      projection.close();

      const stale = new DatabaseSync(projection.path);
      stale.prepare("DELETE FROM entity_projection WHERE entity_kind = 'review' AND task_id = ?").run("task-first");
      // Schema 19 first scoped review rows by owner. A schema-18 cache must replay.
      stale.prepare("UPDATE projection_meta SET schema_version = ? WHERE singleton = 1").run(18);
      stale.close();

      const rebuilt = makeTaskProjection({ rootDir, eventStore: memoryEventStore(events) });
      rebuilt.catchUp();
      assert.deepEqual(
        rebuilt.read("task-first").snapshot.reviews.map(({ reviewId }) => reviewId),
        ["review-shared"],
      );
      assert.deepEqual(
        rebuilt.read("task-second").snapshot.reviews.map(({ reviewId }) => reviewId),
        ["review-shared"],
      );
      rebuilt.close();
    });
  });
});

// --- Wave 15 consolidated suites ---
describe("sqlite-event-store", () => {
  const cases = createSqliteEventStoreCases();
  test("mutable SQLite ledger opening requires an explicit repository identity", cases.case0);
  test("SQLite ledger opening rejects another repository or generation", cases.case1);
  test("attach migration scan watermarks persist locally without changing the event stream", cases.case2);
  test("canonical adapter accepts in SQLite before independently verifying the Git follower", cases.case3);
  test("canonical killpoint between events and outcome rolls back the accepting transaction", cases.case4);
  test("Git can verify an accepted document while a concurrently edited worktree remains pending", cases.case5);
  test("certified reopen resumes from the worktree's own manifest without overwriting later user edits", cases.case6);
  test("certified reopen settles machine-owned snapshots from multiple accepted cuts without new events", cases.case7);
  test("reopen generated-file reads remain bounded as accepted task history grows", cases.case8);
  test(
    "SQLite content admission reuses exact objects after reopen and rejects missing objects atomically",
    cases.case9,
  );
  test("certified Git follower rejects document tampering even when its manifest is intact", cases.case10);
  test("SQLite Decision append refuses a stale canonical document base before recording an outcome", cases.case11);
  test("SQLite migration replacement refuses a destination edited after classification", cases.case12);
  test("SQLite retirement keeps a concurrent local edit while Git verifies the canonical deletion", cases.case13);
  test("SQLite document admission rejects extra and missing frozen plan targets before acceptance", cases.case14);
  test("single writer serializes revision allocation and rejects a competing revision", cases.case15);
  test("a stale holder rolls back before SQLite records an event or outcome", cases.case16);
  test("opening waits for a concurrent writer lock instead of failing with database is locked", cases.case17);
  test("SIGKILL after acceptance preserves exact event bytes and the same op_id outcome", cases.case18);
  test("event, writer takeover, ledger head, and outcome roll back atomically", cases.case19);
  test("one canonical bundle appends preceding events and its terminal event in one command", cases.case20);
  test("SIGKILL recovery discards an uncommitted event and writer takeover", cases.case21);
  test("generation migration is byte-exact, idempotent, and reports a bounded throughput sample", cases.case22);
  test("generation paths coexist beneath the local store root", cases.case23);
  test(
    "certified reopen retires stale legacy index entries without changing unrelated staged or worktree bytes",
    cases.case24,
  );
  test("50k bootstrap is incremental and subsequent canonical bundles append one command each", cases.case25);
  test("duplicate historical event ids remain readable with earliest-revision semantics", cases.case26);
  test("document head backfill rejects a ledger whose declared tail event is missing", cases.case27);
  test("ledger open reports progress while rebuilding historical indexes", cases.case28);
  test("indexed event queries find sparse matches without decoding unrelated rows", cases.case29);
  describe("content-blob-range", () => {
    test("SQLite content blob storage fulfills the shared range-read contract", cases.case30);
  });
  describe("replication-primitives", () => {
    test(
      "a restored replica recycles backup log rows to its configured retention window without waiting for another commit",
      cases.case31,
    );
    test(
      "online backup preserves pinned ledger and projection snapshots while another connection commits",
      cases.case32,
    );
    test(
      "a rejected eventless commit advances replication and reaches a restored replica without changing event revision",
      cases.case33,
    );
    test("replication pages obey a byte budget while one oversized commit remains indivisible", cases.case34);
    test("streamed replica rows roll back the complete transaction on a late interval failure", cases.case35);
  });
});
