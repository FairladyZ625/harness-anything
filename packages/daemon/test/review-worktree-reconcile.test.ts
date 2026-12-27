// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { DispatchLifecycleRead, TaskV2, WriteReceiptDraft } from "@harness-anything/kernel";
import {
  applyTaskWorktreeLifecycle,
  checkoutTaskWorktree,
  inWorktreeTurn,
  reclaimReviewWorktree,
} from "../src/daemon-host/task-worktree.ts";
import { sweepClosedWorktrees } from "./fixtures/closed-worktree-sweep.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repositoryDiff = () => ({ profile: { outputShape: "repository-diff" } }),
  bindingOf = (id: string) => ({ branch: id, path: `.worktrees/${id}` });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repositoryFixture(t: TestContext): { readonly base: string; readonly root: string; readonly commitA: string } {
  const base = mkdtempSync(path.join(tmpdir(), "ha-review-reconcile-")),
    remote = path.join(base, "remote.git"),
    root = path.join(base, "canonical");
  t.after(() => removeTempRepository(base));
  git(base, "init", "--bare", "-q", remote);
  git(base, "init", "-q", "-b", "main", root);
  git(root, "config", "user.name", "Review Reconcile Test");
  git(root, "config", "user.email", "review-reconcile@example.invalid");
  writeFileSync(path.join(root, "README.md"), "base\n");
  writeFileSync(path.join(root, ".gitignore"), "node_modules/\n.worktrees\n.harness\n");
  git(root, "add", "README.md", ".gitignore");
  git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "main");
  const commitA = git(root, "rev-parse", "HEAD");
  return { base, root, commitA };
}

function makeTask(
  taskId: string,
  status: TaskV2["status"],
  packageDisposition?: string,
): TaskV2 & {
  readonly packageDisposition?: string;
} {
  return {
    schema: "task/v2",
    taskId,
    title: `Task ${taskId}`,
    taskClass: "standard",
    status,
    ...(packageDisposition ? { packageDisposition } : {}),
    graph: {} as TaskV2["graph"],
    currentNode: "implementation",
    iteration: 0,
    createdBy: { principal: { personId: "person-1" }, executor: null },
    completionGateIds: [],
    presetSnapshotDigest: `sha256:${"0".repeat(64)}`,
    pinned: false,
    metadata: {
      idempotencyKey: null,
      parentTaskId: null,
      workKind: null,
      riskTier: null,
      urgency: null,
      verticalId: "coding",
      presetId: "standard-task",
      profileId: "default",
      moduleKey: null,
      slug: "reconcile",
      surfaces: [],
      fromLegacyId: null,
    },
  };
}

test("reclaimReviewWorktree prunes empty <taskId> and .review directories on normal settlement", async (t) => {
  const fixture = repositoryFixture(t),
    taskId = "task_done_settlement";
  const review = await checkoutTaskWorktree(
    fixture.root,
    taskId,
    bindingOf(taskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitA },
  );
  assert.ok(review);
  assert.equal(existsSync(review.cwd), true);
  assert.equal(await reclaimReviewWorktree(fixture.root, review.cwd), null);
  assert.equal(existsSync(review.cwd), false);
  assert.equal(existsSync(path.join(fixture.root, ".worktrees", ".review", taskId)), false);
  assert.equal(existsSync(path.join(fixture.root, ".worktrees", ".review")), false);
  assert.equal(git(fixture.root, "worktree", "list", "--porcelain").includes(".review"), false);
});

test("the closed-worktree sweep reclaims closed review entries and preserves open or unknown tasks", async (t) => {
  const fixture = repositoryFixture(t),
    doneId = "task_closed_done",
    cancelledId = "task_closed_cancelled",
    orphanId = "task_orphan_missing",
    openId = "task_still_in_review",
    emptyBucket = path.join(fixture.root, ".worktrees", ".review", "task_empty_shell");

  const doneReview = (await checkoutTaskWorktree(
      fixture.root,
      doneId,
      bindingOf(doneId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!,
    cancelledReview = (await checkoutTaskWorktree(
      fixture.root,
      cancelledId,
      bindingOf(cancelledId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!,
    orphanReview = (await checkoutTaskWorktree(
      fixture.root,
      orphanId,
      bindingOf(orphanId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!,
    openReview = (await checkoutTaskWorktree(
      fixture.root,
      openId,
      bindingOf(openId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!;
  mkdirSync(emptyBucket, { recursive: true });

  const tasks = new Map<string, TaskV2>([
    [doneId, makeTask(doneId, "done")],
    [cancelledId, makeTask(cancelledId, "cancelled")],
    [openId, makeTask(openId, "in_review")],
  ]);

  const rows = await sweepClosedWorktrees({
    rootDir: fixture.root,
    readTask: (id) => tasks.get(id) ?? null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
  });

  assert.deepEqual(rows.map((row) => [row.taskId, row.result.outcome]).sort(), [
    [cancelledId, "removed"],
    [doneId, "removed"],
  ]);
  assert.equal(existsSync(doneReview.cwd), false);
  assert.equal(existsSync(cancelledReview.cwd), false);
  assert.equal(
    existsSync(orphanReview.cwd),
    true,
    "missing task projection does not authorize review checkout removal",
  );
  assert.equal(existsSync(emptyBucket), false, "empty .review/<taskId> shell directory is pruned");
  assert.equal(existsSync(openReview.cwd), true, "open in_review task's review checkout stays intact");
  const worktrees = git(fixture.root, "worktree", "list", "--porcelain");
  assert.equal(worktrees.includes(doneId), false);
  assert.equal(worktrees.includes(cancelledId), false);
  assert.equal(worktrees.includes(orphanId), true);
  assert.equal(worktrees.includes(openId), true);
});

test("the closed-worktree sweep preserves review worktrees while task projection is unavailable", async (t) => {
  const fixture = repositoryFixture(t),
    taskId = "task_projection_pending_review",
    review = (await checkoutTaskWorktree(
      fixture.root,
      taskId,
      bindingOf(taskId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!;

  const rows = await sweepClosedWorktrees({
    rootDir: fixture.root,
    readTask: () => null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
    readDispatchLifecycle: () => ({ status: "ready", rows: [] }),
  });

  assert.equal(rows.length, 0);
  assert.equal(existsSync(review.cwd), true, "unknown task must not authorize review worktree reclamation");
});

test("the closed-worktree sweep protects active review dispatches across canonical lifecycle, pending projection, and concurrent turns", async (t) => {
  const fixture = repositoryFixture(t),
    lifecycleTaskId = "task_active_lifecycle_review",
    turnTaskId = "task_active_turn_review";

  const lifecycleReview = (await checkoutTaskWorktree(
      fixture.root,
      lifecycleTaskId,
      bindingOf(lifecycleTaskId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!,
    turnReview = (await checkoutTaskWorktree(
      fixture.root,
      turnTaskId,
      bindingOf(turnTaskId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!;

  const tasks = new Map<string, TaskV2>([
    [lifecycleTaskId, makeTask(lifecycleTaskId, "cancelled")],
    [turnTaskId, makeTask(turnTaskId, "done")],
  ]);

  // 1. Fail-closed when dispatch lifecycle projection is pending.
  const pendingRows = await sweepClosedWorktrees({
    rootDir: fixture.root,
    readTask: (id) => tasks.get(id) ?? null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
    readDispatchLifecycle: (): DispatchLifecycleRead => ({ status: "pending", watermark: 1, sourceRevision: 2 }),
  });
  assert.equal(pendingRows.length, 2);
  assert.ok(pendingRows.every((row) => row.result.outcome === "retained"));
  assert.equal(existsSync(lifecycleReview.cwd), true);
  assert.equal(existsSync(turnReview.cwd), true);

  // 2. Canonical active DispatchLifecycleView + in-process worktree turn protect their respective checkouts.
  const lifecycleSession = "runtime_717171717171717171717171",
    lifecycleDispatch = "dispatch_717171717171717171717171",
    events = [
      lifecycleEvent("R", lifecycleSession, {
        dispatchId: lifecycleDispatch,
        instanceId: "reviewer-instance",
        source: "local",
        taskId: lifecycleTaskId,
        role: "reviewer",
        cwd: lifecycleReview.cwd,
      }),
      lifecycleEvent("S", lifecycleSession, {
        dispatchId: lifecycleDispatch,
        instanceId: "reviewer-instance",
        source: "local",
      }),
    ];

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    }),
    heldTurn = inWorktreeTurn(turnReview.cwd, () => turnGate);

  try {
    const guardedRows = await sweepClosedWorktrees({
      rootDir: fixture.root,
      readTask: (id) => tasks.get(id) ?? null,
      readPresetSnapshot: repositoryDiff,
      readWorktree: noWorktreeSetup,
      readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
    });
    assert.deepEqual(guardedRows.map((row) => [row.taskId, row.result.outcome]).sort(), [
      [lifecycleTaskId, "retained"],
      [turnTaskId, "retained"],
    ]);
    assert.equal(existsSync(lifecycleReview.cwd), true);
    assert.equal(existsSync(turnReview.cwd), true);
  } finally {
    releaseTurn();
    await heldTurn;
  }

  // 3. Once both the canonical dispatch and in-process turn settle, reconciliation removes both checkouts.
  events.push(
    lifecycleEvent("X", lifecycleSession, {
      dispatchId: lifecycleDispatch,
      instanceId: "reviewer-instance",
      source: "local",
    }),
    lifecycleEvent("O", lifecycleSession, {
      dispatchId: lifecycleDispatch,
      instanceId: "reviewer-instance",
      source: "local",
    }),
  );

  const settledRows = await sweepClosedWorktrees({
    rootDir: fixture.root,
    readTask: (id) => tasks.get(id) ?? null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
    readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
  });
  assert.deepEqual(settledRows.map((row) => [row.taskId, row.result.outcome]).sort(), [
    [lifecycleTaskId, "removed"],
    [turnTaskId, "removed"],
  ]);
  assert.equal(existsSync(lifecycleReview.cwd), false);
  assert.equal(existsSync(turnReview.cwd), false);
  assert.equal(existsSync(path.join(fixture.root, ".worktrees", ".review")), false);
});

test("a close reads only its own review checkouts, and a sweep removes the others one write turn each", async (t) => {
  const fixture = repositoryFixture(t),
    ids = ["task_named", "task_other_a", "task_other_b"] as const,
    review = async (id: string) =>
      (await checkoutTaskWorktree(fixture.root, id, bindingOf(id), noWorktreeSetup(), undefined, undefined, {
        pinnedCommit: fixture.commitA,
      }))!.cwd,
    named = await review(ids[0]),
    others = [await review(ids[1]), await review(ids[2])],
    emptyBucket = path.join(fixture.root, ".worktrees", ".review", "task_empty_shell"),
    tasks = new Map<string, TaskV2>(ids.map((id) => [id, makeTask(id, "done")])),
    input = {
      rootDir: fixture.root,
      readTask: (id: string) => tasks.get(id) ?? null,
      readPresetSnapshot: repositoryDiff,
      readWorktree: noWorktreeSetup,
    };
  mkdirSync(emptyBucket);
  await applyTaskWorktreeLifecycle(input, { kind: "task-complete", taskId: ids[0] }, "local", () =>
    Promise.resolve({ outcome: "applied" } as WriteReceiptDraft),
  );
  assert.equal(existsSync(named), false);
  assert.deepEqual(others.map(existsSync), [true, true]);
  assert.equal(existsSync(emptyBucket), true, "a close leaves another task's directory alone");

  const heldAtTurn: number[] = [];
  await sweepClosedWorktrees(input, {
    kept: new Set(),
    write: (work) => {
      heldAtTurn.push(others.filter(existsSync).length);
      return work();
    },
  });
  assert.deepEqual(heldAtTurn, [2, 1], "each checkout is removed in a write turn of its own");
  assert.equal(existsSync(path.join(fixture.root, ".worktrees", ".review")), false);
});
