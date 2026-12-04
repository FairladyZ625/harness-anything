// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { DispatchLifecycleRead, TaskV2 } from "@harness-anything/kernel";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  checkoutTaskWorktree,
  reclaimReviewWorktree,
  reconcileClosedTaskWorktrees,
} from "../src/daemon-host/task-worktree.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repositoryDiff = () => ({ profile: { outputShape: "repository-diff" } }),
  bindingOf = (id: string) => ({ branch: id, path: `.worktrees/${id}` }),
  streamBinding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "codex" } },
      source: "local" as const,
    },
    "contributor",
  );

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

test("reconcileClosedTaskWorktrees reclaims done, cancelled, orphan, and empty .review entries while preserving open tasks", async (t) => {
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

  const rows = await reconcileClosedTaskWorktrees(
    {
      rootDir: fixture.root,
      readTask: (id) => tasks.get(id) ?? null,
      readPresetSnapshot: repositoryDiff,
      readWorktree: noWorktreeSetup,
    },
    [doneId],
  );

  assert.deepEqual(rows.map((row) => [row.taskId, row.named, row.result.outcome]).sort(), [
    [cancelledId, false, "removed"],
    [doneId, true, "removed"],
    [orphanId, false, "removed"],
  ]);
  assert.equal(existsSync(doneReview.cwd), false);
  assert.equal(existsSync(cancelledReview.cwd), false);
  assert.equal(existsSync(orphanReview.cwd), false);
  assert.equal(existsSync(emptyBucket), false, "empty .review/<taskId> shell directory is pruned");
  assert.equal(existsSync(openReview.cwd), true, "open in_review task's review checkout stays intact");
  const worktrees = git(fixture.root, "worktree", "list", "--porcelain");
  assert.equal(worktrees.includes(doneId), false);
  assert.equal(worktrees.includes(cancelledId), false);
  assert.equal(worktrees.includes(orphanId), false);
  assert.equal(worktrees.includes(openId), true);
});

test("reconcileClosedTaskWorktrees protects active review dispatches across canonical lifecycle, pending projection, and local live streams", async (t) => {
  const fixture = repositoryFixture(t),
    lifecycleTaskId = "task_active_lifecycle_review",
    streamTaskId = "task_active_stream_review";

  const lifecycleReview = (await checkoutTaskWorktree(
      fixture.root,
      lifecycleTaskId,
      bindingOf(lifecycleTaskId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!,
    streamReview = (await checkoutTaskWorktree(
      fixture.root,
      streamTaskId,
      bindingOf(streamTaskId),
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: fixture.commitA },
    ))!;

  const tasks = new Map<string, TaskV2>([
    [lifecycleTaskId, makeTask(lifecycleTaskId, "cancelled")],
    [streamTaskId, makeTask(streamTaskId, "done")],
  ]);

  // 1. Fail-closed when dispatch lifecycle projection is pending.
  const pendingRows = await reconcileClosedTaskWorktrees({
    rootDir: fixture.root,
    readTask: (id) => tasks.get(id) ?? null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
    readDispatchLifecycle: (): DispatchLifecycleRead => ({ status: "pending", watermark: 1, sourceRevision: 2 }),
  });
  assert.equal(pendingRows.length, 2);
  assert.ok(pendingRows.every((row) => row.result.outcome === "retained"));
  assert.equal(existsSync(lifecycleReview.cwd), true);
  assert.equal(existsSync(streamReview.cwd), true);

  // 2. Canonical active DispatchLifecycleView + local live stream with alive PID protect their respective checkouts.
  const lifecycleSession = "runtime_717171717171717171717171",
    lifecycleDispatch = "dispatch_717171717171717171717171",
    streamDispatch = "dispatch_727272727272727272727272",
    streamSession = "runtime_727272727272727272727272",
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

  openDispatchStream(fixture.root, {
    dispatchId: streamDispatch,
    runtimeSessionId: streamSession,
    taskId: streamTaskId,
    executionId: "exe_stream",
    instanceId: "reviewer-instance",
    startedAt: "2026-12-04T00:00:00.000Z",
    binding: streamBinding,
    role: "reviewer",
    cwd: streamReview.cwd,
  });
  appendRuntimeWorkerRecord(fixture.root, streamDispatch, {
    kind: "process_started",
    pid: process.pid,
    occurredAt: "2026-12-04T00:00:01.000Z",
  });

  const guardedRows = await reconcileClosedTaskWorktrees(
    {
      rootDir: fixture.root,
      readTask: (id) => tasks.get(id) ?? null,
      readPresetSnapshot: repositoryDiff,
      readWorktree: noWorktreeSetup,
      readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
    },
    [lifecycleTaskId],
  );
  assert.deepEqual(guardedRows.map((row) => [row.taskId, row.named, row.result.outcome]).sort(), [
    [lifecycleTaskId, true, "retained"],
    [streamTaskId, false, "retained"],
  ]);
  assert.equal(existsSync(lifecycleReview.cwd), true);
  assert.equal(existsSync(streamReview.cwd), true);

  // 3. Once both dispatches settle, reconciliation removes both checkouts and prunes .worktrees/.review.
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
  appendRuntimeWorkerRecord(fixture.root, streamDispatch, {
    kind: "process_exit",
    exitCode: 0,
    signal: null,
    occurredAt: "2026-12-04T00:00:02.000Z",
  });

  const settledRows = await reconcileClosedTaskWorktrees({
    rootDir: fixture.root,
    readTask: (id) => tasks.get(id) ?? null,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
    readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
  });
  assert.deepEqual(settledRows.map((row) => [row.taskId, row.result.outcome]).sort(), [
    [lifecycleTaskId, "removed"],
    [streamTaskId, "removed"],
  ]);
  assert.equal(existsSync(lifecycleReview.cwd), false);
  assert.equal(existsSync(streamReview.cwd), false);
  assert.equal(existsSync(path.join(fixture.root, ".worktrees", ".review")), false);
});
