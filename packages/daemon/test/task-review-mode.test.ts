// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExecutionV1, ReviewReverifyRoute, ReviewV1 } from "@harness-anything/kernel";
import { resolveReviewMode } from "../src/daemon-host/task-review-mode.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

function repository() {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-review-mode-"));
  mkdirSync(path.join(rootDir, "packages", "daemon", "src"), { recursive: true });
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "Harness Test");
  git(rootDir, "config", "user.email", "harness-test@example.invalid");
  writeFileSync(path.join(rootDir, "packages", "daemon", "src", "target.ts"), "export const value = 1;\n");
  git(rootDir, "add", ".");
  git(rootDir, "commit", "--quiet", "-m", "baseline");
  const baselineCommitSha = git(rootDir, "rev-parse", "HEAD");
  writeFileSync(path.join(rootDir, "packages", "daemon", "src", "target.ts"), "export const value = 2;\n");
  git(rootDir, "add", ".");
  git(rootDir, "commit", "--quiet", "-m", "fix");
  return { rootDir, baselineCommitSha, headCommitSha: git(rootDir, "rev-parse", "HEAD") };
}

function fixture(
  input: ReturnType<typeof repository>,
  options: {
    readonly effectiveTier?: "low" | "medium" | "high";
    readonly matchedPathReviewers?: readonly { readonly agentId: string; readonly paths: readonly string[] }[];
  } = {},
) {
  const review: ReviewV1 = {
      schema: "review/v1",
      reviewId: "review-initial",
      taskId: "task_review_mode",
      executionId: "exe_initial",
      verdict: "changes_requested",
      actor: { principal: { personId: "person_reviewer" }, executor: null },
      capabilityRef: "execution-review@v1",
      reason: "Fix the issue.",
      evidenceChecked: [],
      commitSha: input.baselineCommitSha,
      iteration: 0,
      contentDigest: `sha256:${"a".repeat(64)}`,
      submissionDigest: `sha256:${"b".repeat(64)}`,
      reviewedAt: "2026-12-01T00:00:00.000Z",
      findings: [{ findingId: "F1", blocking: true, text: "Correct the value." }],
      resolutions: [],
    },
    reverify: ReviewReverifyRoute = {
      kind: "re-review",
      reviews: [review],
      findings: [{ reviewId: review.reviewId, finding: review.findings![0]!, reverify: "re-review", adopted: true }],
      pending: [{ reviewId: review.reviewId, finding: review.findings![0]!, reverify: "re-review", adopted: true }],
      sinceCommit: input.baselineCommitSha,
    },
    execution = {
      schema: "execution/v1",
      executionId: "exe_current",
      taskId: "task_review_mode",
      iteration: 1,
      submission: {
        commitSha: input.headCommitSha,
        riskTierAssessment: {
          schema: "task-risk-tier-assessment/v1",
          declaredTier: "low",
          effectiveTier: options.effectiveTier ?? "low",
          deliveryBaseSha: input.baselineCommitSha,
          deliveryHeadSha: input.headCommitSha,
          matchedPathReviewers: options.matchedPathReviewers ?? [],
          reasons: [],
        },
      },
    } as unknown as ExecutionV1;
  return { execution, reverify, reviews: [review] };
}

test("small low-risk diff after a full review is dispatched as incremental_diff", async (t) => {
  const repo = repository();
  t.after(() => removeTempRepository(repo.rootDir));
  const context = await resolveReviewMode({ rootDir: repo.rootDir, ...fixture(repo) });
  t.diagnostic(JSON.stringify({ reviewMode: context.reviewMode, fallbackReason: context.fallbackReason ?? null }));
  assert.equal(context.reviewMode, "incremental_diff");
  assert.equal(context.baselineCommitSha, repo.baselineCommitSha);
  assert.match(context.diff ?? "", /export const value = 2/u);
});

test("high risk and missing prior full review fail closed to full", async (t) => {
  const repo = repository();
  t.after(() => removeTempRepository(repo.rootDir));
  const highRisk = fixture(repo, { effectiveTier: "high" });
  t.diagnostic(
    JSON.stringify({
      reviewMode: "full",
      fallbackReason: (await resolveReviewMode({ rootDir: repo.rootDir, ...highRisk })).fallbackReason,
    }),
  );
  assert.deepEqual(await resolveReviewMode({ rootDir: repo.rootDir, ...highRisk }), {
    reviewMode: "full",
    fallbackReason: "high_risk_or_path",
  });
  const protectedPath = fixture(repo, {
    matchedPathReviewers: [{ agentId: "security-reviewer", paths: ["packages/kernel/src/domain/**"] }],
  });
  assert.deepEqual(await resolveReviewMode({ rootDir: repo.rootDir, ...protectedPath }), {
    reviewMode: "full",
    fallbackReason: "high_risk_or_path",
  });
  assert.deepEqual(
    await resolveReviewMode({
      rootDir: repo.rootDir,
      ...fixture(repo),
      reverify: { kind: "full" },
    }),
    { reviewMode: "full", fallbackReason: "no_previous_full_review" },
  );
});

test("oversized incremental diff and unavailable baseline fail closed to full", async (t) => {
  const repo = repository();
  t.after(() => removeTempRepository(repo.rootDir));
  const target = path.join(repo.rootDir, "packages", "daemon", "src", "target.ts");
  writeFileSync(target, `${"export const extra = 1;\n".repeat(220)}`);
  git(repo.rootDir, "add", ".");
  git(repo.rootDir, "commit", "--quiet", "-m", "large fix");
  const oversizedHead = git(repo.rootDir, "rev-parse", "HEAD"),
    oversized = fixture({ ...repo, headCommitSha: oversizedHead });
  assert.deepEqual(await resolveReviewMode({ rootDir: repo.rootDir, ...oversized }), {
    reviewMode: "full",
    fallbackReason: "scope_too_large",
  });
  const missingBaseline = {
    ...fixture(repo),
    reverify: {
      ...fixture(repo).reverify,
      sinceCommit: "f".repeat(40),
    } as ReviewReverifyRoute,
  };
  assert.deepEqual(await resolveReviewMode({ rootDir: repo.rootDir, ...missingBaseline }), {
    reviewMode: "full",
    fallbackReason: "baseline_unavailable",
  });
});
