// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createIncrementalGitBundle, GitBundleError, unbundleGitBundleToRef } from "../../src/store/index.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const gitConfigNull = process.platform === "win32" ? "NUL" : "/dev/null";

function initGitRepo(root: string, name: string) {
  const repo = path.join(root, name);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
    delete env[key];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", env }).trim();
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Bundle Test");
  git(repo, "config", "user.email", "bundle-test@example.invalid");
  writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "add", "base.txt");
  git(repo, "commit", "-qm", "base");
  return { repo, git, env };
}

test("createIncrementalGitBundle and unbundleGitBundleToRef enforce ref isolation, SHA, baseline, and size limits", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-git-bundle-unit-"));
  t.after(() => removeTempRepository(root));
  const { repo: edge, git, env } = initGitRepo(root, "edge");
  const baseSha = git(edge, "rev-parse", "HEAD");
  const center = path.join(root, "center");
  git(root, "clone", "--no-local", edge, center);
  git(center, "config", "user.name", "Center Test");
  git(center, "config", "user.email", "center-test@example.invalid");

  git(edge, "checkout", "-b", "feature");
  writeFileSync(path.join(edge, "feature.txt"), "feature content\n");
  git(edge, "add", "feature.txt");
  git(edge, "commit", "-qm", "feat: add feature");
  const headSha = git(edge, "rev-parse", "HEAD");

  const bundlePath = path.join(root, "delivery.bundle");
  const created = await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: headSha,
    outputPath: bundlePath,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  assert.ok(created.sizeBytes > 0);
  assert.deepEqual(created.baseCommits, [baseSha]);

  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath,
      expectedCommitSha: headSha,
      targetRef: "refs/heads/main",
      maxBytes: 1024 * 1024,
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "invalid_bundle_input",
  );
  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath,
      expectedCommitSha: baseSha,
      targetRef: "refs/harness/delivery/submit/task_1",
      maxBytes: 1024 * 1024,
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "bundle_sha_mismatch",
  );
  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath,
      expectedCommitSha: headSha,
      targetRef: "refs/harness/delivery/submit/task_1",
      maxBytes: Math.max(1, created.sizeBytes - 1),
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "bundle_too_large",
  );

  const truncatedPath = path.join(root, "truncated.bundle");
  const rawBytes = readFileSync(bundlePath);
  writeFileSync(truncatedPath, rawBytes.subarray(0, Math.floor(rawBytes.byteLength / 2)));
  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath: truncatedPath,
      expectedCommitSha: headSha,
      targetRef: "refs/harness/delivery/submit/task_1",
      maxBytes: 1024 * 1024,
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "invalid_bundle",
  );

  await unbundleGitBundleToRef({
    repoRoot: center,
    bundlePath,
    expectedCommitSha: headSha,
    targetRef: "refs/harness/delivery/submit/task_1",
    maxBytes: 1024 * 1024,
    deliveryBaselineSha: baseSha,
  });
  assert.equal(git(center, "rev-parse", "refs/harness/delivery/submit/task_1"), headSha);
  assert.equal(git(center, "rev-parse", "refs/heads/main"), baseSha);

  const oversizeOut = path.join(root, "oversize.bundle");
  await assert.rejects(
    createIncrementalGitBundle({
      repoRoot: edge,
      headCommit: headSha,
      outputPath: oversizeOut,
      maxBytes: 16,
      excludeCommits: [baseSha],
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "bundle_too_large",
  );
  assert.equal(existsSync(oversizeOut), false);

  // Merge commit verification rejects 1-parent commits and back-merges, and accepts real 2-parent main merges.
  const singleParentMergeBundle = path.join(root, "single-parent.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: headSha,
    outputPath: singleParentMergeBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath: singleParentMergeBundle,
      expectedCommitSha: headSha,
      targetRef: `refs/harness/delivery/merge/${headSha}`,
      maxBytes: 1024 * 1024,
      requireMergeCommit: true,
      targetBaseRef: "refs/heads/main",
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "bundle_ancestry_invalid",
  );

  // Back-merge (feature <- main) must be rejected.
  git(edge, "checkout", "feature");
  execFileSync("git", ["-C", edge, "merge", "--no-ff", "-m", "back-merge", "main"], { env, stdio: "pipe" });
  const backMergeSha = git(edge, "rev-parse", "HEAD");
  const backMergeBundle = path.join(root, "back-merge.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: backMergeSha,
    outputPath: backMergeBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  await assert.rejects(
    unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath: backMergeBundle,
      expectedCommitSha: backMergeSha,
      targetRef: `refs/harness/delivery/merge/${backMergeSha}`,
      maxBytes: 1024 * 1024,
      requireMergeCommit: true,
      targetBaseRef: "refs/heads/main",
    }),
    (error: unknown) => error instanceof GitBundleError && error.code === "bundle_ancestry_invalid",
  );

  // Real merge into main (main <- feature) succeeds.
  git(edge, "checkout", "main");
  execFileSync("git", ["-C", edge, "merge", "--no-ff", "-m", "Merge feature", "feature"], { env, stdio: "pipe" });
  const mergeSha = git(edge, "rev-parse", "HEAD");
  const mergeBundle = path.join(root, "merge.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: mergeSha,
    outputPath: mergeBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  await unbundleGitBundleToRef({
    repoRoot: center,
    bundlePath: mergeBundle,
    expectedCommitSha: mergeSha,
    targetRef: `refs/harness/delivery/merge/${mergeSha}`,
    maxBytes: 1024 * 1024,
    deliveryBaselineSha: baseSha,
    requireMergeCommit: true,
    targetBaseRef: "refs/heads/main",
  });
  assert.equal(git(center, "rev-parse", `refs/harness/delivery/merge/${mergeSha}`), mergeSha);
  assert.equal(git(center, "rev-parse", "refs/heads/main"), baseSha);
});

test("merge bundle accepts an already-landed mainline merge and rejects a side-branch back-merge", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-git-bundle-mainline-"));
  t.after(() => removeTempRepository(root));
  const { repo: edge, git, env } = initGitRepo(root, "edge");
  const baseSha = git(edge, "rev-parse", "HEAD");
  const center = path.join(root, "center");
  git(root, "clone", "--no-local", edge, center);
  git(center, "config", "user.name", "Center Test");
  git(center, "config", "user.email", "center-test@example.invalid");

  git(edge, "checkout", "-b", "feature");
  writeFileSync(path.join(edge, "feature.txt"), "feature content\n");
  git(edge, "add", "feature.txt");
  git(edge, "commit", "-qm", "feature change");
  const featureSha = git(edge, "rev-parse", "HEAD");
  git(edge, "checkout", "main");
  writeFileSync(path.join(edge, "main.txt"), "mainline change\n");
  git(edge, "add", "main.txt");
  git(edge, "commit", "-qm", "mainline change");
  const mainlineSha = git(edge, "rev-parse", "HEAD");

  git(edge, "checkout", "feature");
  execFileSync("git", ["-C", edge, "merge", "--no-ff", "-m", "side-branch back-merge", "main"], {
    env,
    stdio: "pipe",
  });
  const backMergeSha = git(edge, "rev-parse", "HEAD");

  git(edge, "checkout", "main");
  execFileSync("git", ["-C", edge, "merge", "--no-ff", "-m", "Merge feature", "feature"], {
    env,
    stdio: "pipe",
  });
  const mergeSha = git(edge, "rev-parse", "HEAD");
  const mergeBundle = path.join(root, "merge.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: mergeSha,
    outputPath: mergeBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });

  await unbundleGitBundleToRef({
    repoRoot: center,
    bundlePath: mergeBundle,
    expectedCommitSha: mergeSha,
    targetRef: `refs/harness/delivery/merge/${mergeSha}`,
    maxBytes: 1024 * 1024,
    deliveryBaselineSha: baseSha,
  });
  git(center, "update-ref", "refs/heads/main-at-merge", mergeSha);
  await t.test("targetBaseRef equal to expected merge is accepted", async () => {
    await unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath: mergeBundle,
      expectedCommitSha: mergeSha,
      targetRef: `refs/harness/delivery/merge-equal/${mergeSha}`,
      maxBytes: 1024 * 1024,
      deliveryBaselineSha: baseSha,
      requireMergeCommit: true,
      targetBaseRef: "refs/heads/main-at-merge",
    });
  });

  git(edge, "checkout", "main");
  writeFileSync(path.join(edge, "follow-up.txt"), "later mainline commit\n");
  git(edge, "add", "follow-up.txt");
  git(edge, "commit", "-qm", "follow-up mainline commit");
  const aheadSha = git(edge, "rev-parse", "HEAD");
  const aheadBundle = path.join(root, "ahead.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: aheadSha,
    outputPath: aheadBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  await unbundleGitBundleToRef({
    repoRoot: center,
    bundlePath: aheadBundle,
    expectedCommitSha: aheadSha,
    targetRef: "refs/harness/delivery/ahead-object",
    maxBytes: 1024 * 1024,
    deliveryBaselineSha: baseSha,
  });
  git(center, "update-ref", "refs/heads/main-ahead", aheadSha);
  await t.test("targetBaseRef ahead of expected merge on first parent is accepted", async () => {
    await unbundleGitBundleToRef({
      repoRoot: center,
      bundlePath: mergeBundle,
      expectedCommitSha: mergeSha,
      targetRef: `refs/harness/delivery/merge-ahead/${mergeSha}`,
      maxBytes: 1024 * 1024,
      deliveryBaselineSha: baseSha,
      requireMergeCommit: true,
      targetBaseRef: "refs/heads/main-ahead",
    });
  });

  const backMergeBundle = path.join(root, "side-back-merge.bundle");
  await createIncrementalGitBundle({
    repoRoot: edge,
    headCommit: backMergeSha,
    outputPath: backMergeBundle,
    maxBytes: 1024 * 1024,
    excludeCommits: [baseSha],
  });
  await t.test("side-branch back-merge reachable only through second parent is rejected", async () => {
    assert.equal(git(edge, "merge-base", "--is-ancestor", backMergeSha, aheadSha), "");
    assert.equal(
      git(edge, "rev-list", "--first-parent", `${featureSha}..${aheadSha}`).split(/\r?\n/u).includes(backMergeSha),
      false,
    );
    await assert.rejects(
      unbundleGitBundleToRef({
        repoRoot: center,
        bundlePath: backMergeBundle,
        expectedCommitSha: backMergeSha,
        targetRef: `refs/harness/delivery/side-back-merge/${backMergeSha}`,
        maxBytes: 1024 * 1024,
        deliveryBaselineSha: baseSha,
        requireMergeCommit: true,
        targetBaseRef: "refs/heads/main-ahead",
      }),
      (error: unknown) => error instanceof GitBundleError && error.code === "bundle_ancestry_invalid",
    );
  });

  assert.equal(git(edge, "rev-parse", `${mergeSha}^1`), mainlineSha);
  assert.equal(git(center, "rev-parse", "refs/heads/main-at-merge"), mergeSha);
  assert.equal(git(center, "rev-parse", "refs/heads/main-ahead"), aheadSha);
});
