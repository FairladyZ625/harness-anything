import { runProcessExitAsync } from "./process-port.ts";
import type { ExecutionV1 } from "@harness-anything/kernel";
import type { ReviewReverifyRoute } from "@harness-anything/kernel";
import { reviewPromptData } from "./review-path-matching.ts";

export type ReviewMode = "full" | "incremental_diff";
export type ReviewModeFallbackReason =
  | "no_previous_full_review"
  | "missing_baseline"
  | "high_risk_or_path"
  | "baseline_unavailable"
  | "scope_too_large"
  | "diff_unavailable";

export interface ReviewModeContext {
  readonly reviewMode: ReviewMode;
  readonly fallbackReason?: ReviewModeFallbackReason;
  readonly baselineCommitSha?: string;
  readonly diff?: string;
}

const maxIncrementalFiles = 10,
  maxIncrementalLines = 200,
  maxDiffCharacters = 60_000;

type GitResult = Awaited<ReturnType<typeof runProcessExitAsync>>;
type GitOutcome = { readonly ok: true; readonly result: GitResult } | { readonly ok: false; readonly error: unknown };

function runGit(rootDir: string, args: readonly string[], maxBuffer = 128_000) {
  return runProcessExitAsync("git", ["-C", rootDir, ...args], undefined, undefined, undefined, undefined, {
    timeoutMs: 10_000,
    maxBuffer,
  }).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function successful(outcome: GitOutcome): outcome is Extract<GitOutcome, { readonly ok: true }> {
  return outcome.ok && outcome.result.exitCode === 0;
}

export async function resolveReviewMode(input: {
  readonly rootDir: string;
  readonly execution: ExecutionV1;
  readonly reverify: ReviewReverifyRoute;
}): Promise<ReviewModeContext> {
  const full = (fallbackReason: ReviewModeFallbackReason): ReviewModeContext => ({
    reviewMode: "full",
    fallbackReason,
  });
  if (
    input.reverify.kind !== "re-review" ||
    input.reverify.pending.length === 0 ||
    !input.reverify.reviews.some(
      (review) =>
        review.iteration < input.execution.iteration &&
        review.verdict === "changes_requested" &&
        review.reviewMode !== "incremental_diff" &&
        Array.isArray(review.findings),
    )
  )
    return full("no_previous_full_review");
  const submission = input.execution.submission,
    baselineCommitSha = input.reverify.sinceCommit,
    headCommitSha = submission?.commitSha,
    assessment = submission?.riskTierAssessment;
  if (
    !submission ||
    !baselineCommitSha ||
    !/^[0-9a-f]{40}$/u.test(baselineCommitSha) ||
    !headCommitSha ||
    !/^[0-9a-f]{40}$/u.test(headCommitSha)
  )
    return full("missing_baseline");
  if (
    !assessment ||
    assessment.effectiveTier !== "low" ||
    !Array.isArray(assessment.matchedPathReviewers) ||
    assessment.matchedPathReviewers.length > 0
  )
    return full("high_risk_or_path");

  const baseline = await runGit(input.rootDir, ["cat-file", "-e", `${baselineCommitSha}^{commit}`]),
    head = await runGit(input.rootDir, ["cat-file", "-e", `${headCommitSha}^{commit}`]);
  if (!successful(baseline) || !successful(head)) return full("baseline_unavailable");
  const ancestry = await runGit(input.rootDir, ["merge-base", "--is-ancestor", baselineCommitSha, headCommitSha]);
  if (!successful(ancestry)) return full("baseline_unavailable");
  const stat = await runGit(input.rootDir, [
    "diff",
    "--numstat",
    "--no-ext-diff",
    baselineCommitSha,
    headCommitSha,
    "--",
  ]);
  if (!successful(stat)) return full("diff_unavailable");
  const rows = stat.result.stdout.trim() ? stat.result.stdout.trimEnd().split(/\r?\n/u) : [];
  let changedLines = 0;
  for (const row of rows) {
    const columns = row.split("\t");
    if (columns.length !== 3) return full("diff_unavailable");
    const additions = columns[0] === "-" ? 1 : Number(columns[0]),
      deletions = columns[1] === "-" ? 1 : Number(columns[1]);
    if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) return full("diff_unavailable");
    changedLines += additions + deletions;
  }
  if (rows.length === 0 || rows.length > maxIncrementalFiles || changedLines > maxIncrementalLines)
    return full("scope_too_large");
  const diff = await runGit(
    input.rootDir,
    ["diff", "--no-ext-diff", "--no-color", "--unified=3", baselineCommitSha, headCommitSha, "--"],
    maxDiffCharacters + 1,
  );
  if (!successful(diff)) return full("diff_unavailable");
  if (diff.result.stdout.length > maxDiffCharacters) return full("scope_too_large");
  return { reviewMode: "incremental_diff", baselineCommitSha, diff: diff.result.stdout };
}

export function reviewModePrompt(context: ReviewModeContext): string {
  if (context.reviewMode !== "incremental_diff")
    return (
      `Review mode: full. Incremental re-review fallback reason: ${context.fallbackReason ?? "unspecified"}. ` +
      `Write packet fields reviewMode=full and reviewModeReason=${context.fallbackReason ?? "unspecified"}.`
    );
  return [
    `Review mode: incremental_diff. Previous full-review baseline: ${context.baselineCommitSha}.`,
    "The following is the bounded Git diff from that baseline to the current submitted HEAD. Verify every pending finding against it.",
    "A cross-module invariant or newly discovered security/data-integrity risk requires full review. State that upgrade in the report and inspect the full delivery. If you upgrade, record reviewMode=full and reviewModeReason=reviewer_escalation.",
    reviewPromptData("incremental-diff-data", context.diff ?? ""),
    "Write the packet fields reviewMode=incremental_diff and omit reviewModeReason.",
  ].join("\n");
}
