// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { daemonOntologyPolicies } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS,
  checkoutTaskWorktree,
  pinnedReviewWorktreeDefect,
  reclaimReviewWorktree,
  verifyReviewCheckout,
} from "../src/daemon-host/task-worktree.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const bindingOf = (id: string) => ({ branch: id, path: `.worktrees/${id}` });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "core.longpaths=true", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function repositoryFixture(t: TestContext): {
  readonly base: string;
  readonly root: string;
  readonly commitA: string;
  readonly commitB: string;
} {
  const base = mkdtempSync(path.join(tmpdir(), "ha-review-wt-lock-")),
    remote = path.join(base, "remote.git"),
    root = path.join(base, "canonical");
  t.after(() => removeTempRepository(base));
  git(base, "init", "--bare", "-q", remote);
  git(base, "init", "-q", "-b", "main", root);
  git(root, "config", "user.name", "Review Lock Test");
  git(root, "config", "user.email", "review-lock@example.invalid");
  writeFileSync(path.join(root, "README.md"), "base\n", "utf8");
  writeFileSync(path.join(root, "tracked.txt"), "v1\n", "utf8");
  writeFileSync(path.join(root, ".gitignore"), "node_modules/\n.worktrees\n.harness\n", "utf8");
  git(root, "add", "README.md", "tracked.txt", ".gitignore");
  git(root, "commit", "-qm", "commit A");
  const commitA = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "main");

  git(root, "checkout", "-qb", "task_delivery_branch");
  writeFileSync(path.join(root, "tracked.txt"), "v2-frozen\n", "utf8");
  writeFileSync(path.join(root, "delivery-only.txt"), "frozen-cut\n", "utf8");
  git(root, "add", "tracked.txt", "delivery-only.txt");
  git(root, "commit", "-qm", "commit B");
  const commitB = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "main");
  return { base, root, commitA, commitB };
}

function porcelainWorktreeEntries(rootDir: string): readonly {
  readonly worktree: string;
  readonly locked: boolean;
}[] {
  const raw = execFileSync(
    "git",
    ["-C", rootDir, "-c", "core.longpaths=true", "worktree", "list", "--porcelain", "-z"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return raw
    .split("\0\0")
    .map((stanza) => stanza.split("\0").filter(Boolean))
    .filter((records) => records[0]?.startsWith("worktree "))
    .map((records) => ({
      worktree: records[0]!.slice("worktree ".length),
      locked: records.some((record) => record === "locked" || record.startsWith("locked ")),
    }));
}

test("detached review worktree checkout declares a 180s I/O timeout budget registered in ontology policy", () => {
  assert.equal(DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS, 180_000);
  const declared = daemonOntologyPolicies.find((policy) => policy.id === "daemon-review-worktree-checkout-timeout");
  assert.ok(declared, "daemonOntologyPolicies must declare daemon-review-worktree-checkout-timeout");
  assert.equal(declared.defaultValue, DEFAULT_REVIEW_WORKTREE_CHECKOUT_TIMEOUT_MS);
});

test("pinned review checkout self-heals missing-but-locked review worktrees without touching worker or sibling locked worktrees", async (t) => {
  const fixture = repositoryFixture(t),
    targetTaskId = "task_locked_missing_review",
    siblingReviewTaskId = "task_sibling_active_review",
    otherLockedPath = path.join(fixture.root, ".worktrees", "task_other_missing_locked");

  // 1. Active mutable worker checkout with uncommitted changes must stay untouched.
  const workerCheckout = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
  ))!;
  writeFileSync(path.join(workerCheckout.cwd, "worker-uncommitted.txt"), "keep-worker\n", "utf8");

  // 2. Sibling open review worktree at commitA must stay untouched.
  const siblingReview = (await checkoutTaskWorktree(
    fixture.root,
    siblingReviewTaskId,
    bindingOf(siblingReviewTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitA },
  ))!;

  // 3. Unrelated missing-but-locked worktree outside target path must retain its lock and never be pruned.
  git(fixture.root, "worktree", "add", "-b", "branch_other_locked", otherLockedPath, fixture.commitA);
  git(fixture.root, "worktree", "lock", "--reason", "held-by-other-task", otherLockedPath);
  removeTempRepository(otherLockedPath);

  // 4. Subcase A: target .review/<taskId>/<commitB> is locked ("initializing") and leaf directory is missing.
  const initialReview = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitB },
  ))!;
  git(fixture.root, "worktree", "lock", "--reason", "initializing", initialReview.cwd);
  removeTempRepository(initialReview.cwd);

  const recoveredLeaf = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitB },
  ))!;
  assert.equal(recoveredLeaf.cwd, initialReview.cwd);
  assert.equal(recoveredLeaf.baseRef, fixture.commitB);
  assert.equal(git(recoveredLeaf.cwd, "rev-parse", "HEAD"), fixture.commitB);
  await verifyReviewCheckout(recoveredLeaf.cwd, fixture.commitB);
  assert.equal(await pinnedReviewWorktreeDefect(fixture.root, recoveredLeaf.cwd, fixture.commitB), null);

  // 5. Subcase B: target .review/<taskId>/<commitB> is locked AND ancestor .review/<taskId> bucket was also removed.
  git(fixture.root, "worktree", "lock", "--reason", "initializing", recoveredLeaf.cwd);
  removeTempRepository(path.dirname(recoveredLeaf.cwd));

  const recoveredBucket = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitB },
  ))!;
  assert.equal(recoveredBucket.cwd, initialReview.cwd);
  assert.equal(git(recoveredBucket.cwd, "rev-parse", "HEAD"), fixture.commitB);
  await verifyReviewCheckout(recoveredBucket.cwd, fixture.commitB);

  // Verify worker checkout, sibling review checkout, and unrelated locked worktree were all preserved.
  assert.equal(existsSync(path.join(workerCheckout.cwd, "worker-uncommitted.txt")), true);
  assert.equal(existsSync(siblingReview.cwd), true);
  assert.equal(git(siblingReview.cwd, "rev-parse", "HEAD"), fixture.commitA);
  const entries = porcelainWorktreeEntries(fixture.root);
  assert.equal(
    entries.some((entry) => entry.worktree.endsWith("task_other_missing_locked") && entry.locked),
    true,
    "unrelated missing-but-locked worktree must remain locked and unpruned",
  );
  assert.equal(
    entries.filter((entry) => entry.worktree.includes(targetTaskId) && entry.worktree.includes(".review")).length,
    1,
    "target review worktree must have exactly one clean registration",
  );
});

test("partial locked review directory self-heals on retry and reclaimReviewWorktree unlocks before pruning", async (t) => {
  const fixture = repositoryFixture(t),
    targetTaskId = "task_partial_locked_review";

  const review = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitB },
  ))!;

  // Simulate an interrupted `git worktree add` killed mid-checkout: `.git/worktrees/<id>/locked` exists
  // while tracked files are missing from the half-materialized directory.
  git(fixture.root, "worktree", "lock", "--reason", "initializing", review.cwd);
  unlinkSync(path.join(review.cwd, "delivery-only.txt"));
  assert.notEqual(await pinnedReviewWorktreeDefect(fixture.root, review.cwd, fixture.commitB), null);

  const healed = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: fixture.commitB },
  ))!;
  assert.equal(healed.cwd, review.cwd);
  assert.equal(existsSync(path.join(healed.cwd, "delivery-only.txt")), true);
  assert.equal(git(healed.cwd, "rev-parse", "HEAD"), fixture.commitB);
  assert.equal(await pinnedReviewWorktreeDefect(fixture.root, healed.cwd, fixture.commitB), null);

  // Reclaiming a locked review directory must also unlock + remove cleanly without leaving a missing-but-locked zombie.
  git(fixture.root, "worktree", "lock", "--reason", "initializing", healed.cwd);
  assert.equal(await reclaimReviewWorktree(fixture.root, healed.cwd), null);
  assert.equal(existsSync(healed.cwd), false);
  assert.equal(
    porcelainWorktreeEntries(fixture.root).some((entry) => entry.worktree.includes(targetTaskId)),
    false,
    "reclaimReviewWorktree must not leave behind a locked administrative entry",
  );

  // Frozen commit mismatch guard remains fail-closed.
  mkdirSync(healed.cwd, { recursive: true });
  await assert.rejects(verifyReviewCheckout(healed.cwd, fixture.commitA), {
    code: "review_checkout_commit_mismatch",
  });
});

test("a timed-out git worktree add cleans up its initializing lock so the next review dispatch succeeds", async (t) => {
  const fixture = repositoryFixture(t),
    targetTaskId = "task_timeout_mid_checkout";

  git(fixture.root, "checkout", "-qb", "task_stalled_smudge");
  writeFileSync(path.join(fixture.root, ".gitattributes"), "stalled.txt filter=stall\n", "utf8");
  writeFileSync(path.join(fixture.root, "stalled.txt"), "payload\n", "utf8");
  git(fixture.root, "add", ".gitattributes", "stalled.txt");
  git(fixture.root, "commit", "-qm", "commit with smudge filter");
  const stalledCommit = git(fixture.root, "rev-parse", "HEAD");
  git(fixture.root, "checkout", "-q", "main");

  const blockForever = `${JSON.stringify(process.execPath)} -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"`;
  git(fixture.root, "config", "filter.stall.smudge", blockForever);
  git(fixture.root, "config", "filter.stall.required", "true");

  await assert.rejects(
    checkoutTaskWorktree(fixture.root, targetTaskId, bindingOf(targetTaskId), noWorktreeSetup(), undefined, undefined, {
      pinnedCommit: stalledCommit,
      reviewCheckoutTimeoutMs: 250,
    }),
    (error: Error & { readonly killed?: boolean }) => {
      assert.equal(error.killed, true);
      return true;
    },
  );

  const expectedReviewCwd = path.join(fixture.root, ".worktrees", ".review", targetTaskId, stalledCommit);
  assert.equal(existsSync(expectedReviewCwd), false);
  assert.equal(
    porcelainWorktreeEntries(fixture.root).some((entry) => entry.worktree.includes(targetTaskId)),
    false,
    "failed timed-out checkout must leave no locked or missing worktree registration behind",
  );

  git(fixture.root, "config", "--unset", "filter.stall.smudge");
  git(fixture.root, "config", "--unset", "filter.stall.required");

  const retried = (await checkoutTaskWorktree(
    fixture.root,
    targetTaskId,
    bindingOf(targetTaskId),
    noWorktreeSetup(),
    undefined,
    undefined,
    { pinnedCommit: stalledCommit },
  ))!;
  assert.equal(retried.cwd, expectedReviewCwd);
  assert.equal(git(retried.cwd, "rev-parse", "HEAD"), stalledCommit);
  await verifyReviewCheckout(retried.cwd, stalledCommit);
});
