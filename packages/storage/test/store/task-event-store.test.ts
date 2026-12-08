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
import test, { type TestContext } from "node:test";
import { attachReceiptAcceptance } from "@harness-anything/kernel/internal/composition/receipt-acceptance.ts";
import { compileDecisionWrite } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { localContentObjectFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { localGitObjectRefStore, localGitWorktreeSettlement } from "../../src/store/local-version-control-system.ts";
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

test("settlement clears a pending worktree after named materialization resolves its last conflict", async (t) => {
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
    assert.equal(store.followerStatus().worktree.status, "pending");

    await store.settlePendingMaterialization!("settle after named conflict restoration");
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
