import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { removeFileDurably } from "../durable-file.ts";
import { localGitObjectRefStoreAsync, runVcsBundleGitCommand } from "./local-version-control-system.ts";

const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/u;
const CONTROLLED_DELIVERY_REF = /^refs\/harness\/delivery\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const DEFAULT_BUNDLE_GIT_WAIT_MS = 60_000;

export type GitBundleErrorCode =
  | "invalid_bundle_input"
  | "bundle_too_large"
  | "empty_bundle"
  | "invalid_bundle"
  | "bundle_sha_mismatch"
  | "bundle_ancestry_invalid"
  | "bundle_command_failed";

export class GitBundleError extends Error {
  readonly code: GitBundleErrorCode;
  constructor(code: GitBundleErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GitBundleError";
    this.code = code;
  }
}

export interface GitBundleHead {
  readonly sha: string;
  readonly ref: string;
}

export interface CreateIncrementalGitBundleInput {
  readonly repoRoot: string;
  readonly headCommit: string;
  readonly outputPath: string;
  readonly maxBytes: number;
  readonly excludeCommits?: readonly string[];
  readonly timeoutMs?: number;
}

export interface CreateIncrementalGitBundleResult {
  readonly bundlePath: string;
  readonly sizeBytes: number;
  readonly headCommit: string;
  readonly baseCommits: readonly string[];
}

export interface UnbundleGitBundleToRefInput {
  readonly repoRoot: string;
  readonly bundlePath: string;
  readonly expectedCommitSha: string;
  readonly targetRef: string;
  readonly maxBytes: number;
  readonly deliveryBaselineSha?: string;
  readonly requireMergeCommit?: boolean;
  readonly targetBaseRef?: string;
  readonly extraVerify?: () => void | Promise<void>;
  readonly timeoutMs?: number;
}

function enforceCommitSha(value: string, label: string): void {
  if (!GIT_COMMIT_SHA.test(value))
    throw new GitBundleError("invalid_bundle_input", `${label} must be a 40-character lowercase SHA.`);
}

function enforceControlledDeliveryRef(ref: string): void {
  if (
    !CONTROLLED_DELIVERY_REF.test(ref) ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.endsWith(".") ||
    ref.endsWith("/")
  )
    throw new GitBundleError(
      "invalid_bundle_input",
      `Target ref ${ref} must stay inside refs/harness/delivery/ without traversal.`,
    );
}

function enforceByteCap(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
    throw new GitBundleError("invalid_bundle_input", "Bundle size limit must be a positive integer.");
}

function deleteBundleFileIfPresent(filePath: string): void {
  if (existsSync(filePath)) removeFileDurably(filePath);
}

async function runGitBundleCommand(
  repoRoot: string,
  args: readonly string[],
  waitMs = DEFAULT_BUNDLE_GIT_WAIT_MS,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runVcsBundleGitCommand(repoRoot, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new GitBundleError("bundle_command_failed", `git ${args[0] ?? "bundle"} timed out after ${waitMs}ms.`),
          );
        }, waitMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function hasCommitAsync(repoRoot: string, revision: string): Promise<boolean> {
  return localGitObjectRefStoreAsync.hasCommit(repoRoot, revision);
}

async function gitMergeBaseHolds(
  repoRoot: string,
  ancestor: string,
  descendant: string,
  waitMs?: number,
): Promise<boolean> {
  const result = await runGitBundleCommand(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant], waitMs);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new GitBundleError("bundle_command_failed", result.stderr || `merge-base failed (${result.exitCode}).`);
}

function parseBundleHeads(output: string): readonly GitBundleHead[] {
  const heads: GitBundleHead[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40})\s+(\S+)$/u.exec(line);
    if (!match) throw new GitBundleError("invalid_bundle", `Malformed bundle head entry: ${line}`);
    heads.push({ sha: match[1]!, ref: match[2]! });
  }
  return heads;
}

/** Creates a bounded incremental git bundle for `headCommit` above any locally present exclude commits. */
export async function createIncrementalGitBundle(
  input: CreateIncrementalGitBundleInput,
): Promise<CreateIncrementalGitBundleResult> {
  enforceCommitSha(input.headCommit, "headCommit");
  enforceByteCap(input.maxBytes);
  const waitMs = input.timeoutMs ?? DEFAULT_BUNDLE_GIT_WAIT_MS;
  if (!(await hasCommitAsync(input.repoRoot, input.headCommit)))
    throw new GitBundleError("invalid_bundle_input", `Commit ${input.headCommit} does not exist in ${input.repoRoot}.`);

  const validExcludes: string[] = [];
  for (const candidate of new Set(input.excludeCommits ?? [])) {
    if (!GIT_COMMIT_SHA.test(candidate) || candidate === input.headCommit) continue;
    if (await hasCommitAsync(input.repoRoot, candidate)) validExcludes.push(candidate);
  }

  let effectiveExcludes: string[] = [];
  if (validExcludes.length > 0) {
    const count = await runGitBundleCommand(
      input.repoRoot,
      ["rev-list", "--count", input.headCommit, "--not", ...validExcludes],
      waitMs,
    );
    if (count.exitCode === 0 && Number.parseInt(count.stdout, 10) > 0) {
      effectiveExcludes = validExcludes;
    } else {
      for (const candidate of validExcludes) {
        if (await gitMergeBaseHolds(input.repoRoot, candidate, input.headCommit, waitMs))
          effectiveExcludes.push(candidate);
      }
      if (effectiveExcludes.length > 0) {
        const narrowed = await runGitBundleCommand(
          input.repoRoot,
          ["rev-list", "--count", input.headCommit, "--not", ...effectiveExcludes],
          waitMs,
        );
        if (narrowed.exitCode !== 0 || Number.parseInt(narrowed.stdout, 10) <= 0) effectiveExcludes = [];
      }
    }
  }

  localRuntimeStateFileSystem.mkdirp(path.dirname(input.outputPath));
  deleteBundleFileIfPresent(input.outputPath);
  const sourceRef = `refs/harness/bundle-src/${randomUUID()}`;
  const refCreated = await runGitBundleCommand(input.repoRoot, ["update-ref", sourceRef, input.headCommit], waitMs);
  if (refCreated.exitCode !== 0)
    throw new GitBundleError("bundle_command_failed", refCreated.stderr || "Failed to stage bundle source ref.");

  try {
    const created = await runGitBundleCommand(
      input.repoRoot,
      ["bundle", "create", input.outputPath, sourceRef, ...effectiveExcludes.map((sha) => `^${sha}`)],
      waitMs,
    );
    if (created.exitCode !== 0) {
      deleteBundleFileIfPresent(input.outputPath);
      throw new GitBundleError("bundle_command_failed", created.stderr || "git bundle create failed.");
    }
    const sizeBytes = localRuntimeStateFileSystem.fileSize(input.outputPath);
    if (sizeBytes === null || sizeBytes <= 0) {
      deleteBundleFileIfPresent(input.outputPath);
      throw new GitBundleError("empty_bundle", "Generated git bundle is empty or missing.");
    }
    if (sizeBytes > input.maxBytes) {
      deleteBundleFileIfPresent(input.outputPath);
      throw new GitBundleError(
        "bundle_too_large",
        `Incremental git bundle size ${sizeBytes} exceeds maxBytes ${input.maxBytes}.`,
      );
    }
    return {
      bundlePath: input.outputPath,
      sizeBytes,
      headCommit: input.headCommit,
      baseCommits: effectiveExcludes,
    };
  } finally {
    await runGitBundleCommand(input.repoRoot, ["update-ref", "-d", sourceRef], waitMs);
  }
}

/** Verifies bundle integrity, SHA, ancestry, and size before unbundling into a controlled delivery ref. */
export async function unbundleGitBundleToRef(input: UnbundleGitBundleToRefInput): Promise<string> {
  enforceCommitSha(input.expectedCommitSha, "expectedCommitSha");
  enforceControlledDeliveryRef(input.targetRef);
  enforceByteCap(input.maxBytes);
  if (input.deliveryBaselineSha !== undefined) enforceCommitSha(input.deliveryBaselineSha, "deliveryBaselineSha");
  const waitMs = input.timeoutMs ?? DEFAULT_BUNDLE_GIT_WAIT_MS;
  const sizeBytes = localRuntimeStateFileSystem.fileSize(input.bundlePath);
  if (sizeBytes === null || sizeBytes <= 0)
    throw new GitBundleError("invalid_bundle", "Delivery git bundle file is missing or empty.");
  if (sizeBytes > input.maxBytes)
    throw new GitBundleError(
      "bundle_too_large",
      `Delivery git bundle size ${sizeBytes} exceeds maxBytes ${input.maxBytes}.`,
    );

  const listed = await runGitBundleCommand(input.repoRoot, ["bundle", "list-heads", input.bundlePath], waitMs);
  if (listed.exitCode !== 0)
    throw new GitBundleError("invalid_bundle", listed.stderr || "Failed to list git bundle heads.");
  const heads = parseBundleHeads(listed.stdout);
  if (heads.length !== 1 || heads[0]!.sha !== input.expectedCommitSha)
    throw new GitBundleError(
      "bundle_sha_mismatch",
      `Delivery bundle must carry one head at ${input.expectedCommitSha}; found ${heads.length} head(s).`,
    );

  const verified = await runGitBundleCommand(input.repoRoot, ["bundle", "verify", input.bundlePath], waitMs);
  if (verified.exitCode !== 0)
    throw new GitBundleError("invalid_bundle", verified.stderr || "git bundle verify failed.");

  const unbundled = await runGitBundleCommand(input.repoRoot, ["bundle", "unbundle", input.bundlePath], waitMs);
  if (unbundled.exitCode !== 0)
    throw new GitBundleError("invalid_bundle", unbundled.stderr || "git bundle unbundle failed.");

  if (!(await hasCommitAsync(input.repoRoot, input.expectedCommitSha)))
    throw new GitBundleError("bundle_sha_mismatch", `Unbundled commit ${input.expectedCommitSha} is not readable.`);

  if (
    input.deliveryBaselineSha !== undefined &&
    !(await gitMergeBaseHolds(input.repoRoot, input.deliveryBaselineSha, input.expectedCommitSha, waitMs))
  )
    throw new GitBundleError(
      "bundle_ancestry_invalid",
      `Unbundled commit ${input.expectedCommitSha} does not descend from frozen baseline ${input.deliveryBaselineSha}.`,
    );

  if (input.requireMergeCommit) {
    const firstParent = `${input.expectedCommitSha}^1`;
    const secondParent = `${input.expectedCommitSha}^2`;
    if (!(await hasCommitAsync(input.repoRoot, firstParent)) || !(await hasCommitAsync(input.repoRoot, secondParent)))
      throw new GitBundleError(
        "bundle_ancestry_invalid",
        `Merge commit ${input.expectedCommitSha} must carry at least two parent commits.`,
      );
    if (input.targetBaseRef !== undefined) {
      if (!(await hasCommitAsync(input.repoRoot, input.targetBaseRef)))
        throw new GitBundleError(
          "bundle_ancestry_invalid",
          `Target ref ${input.targetBaseRef} is not readable in ${input.repoRoot}.`,
        );
      let targetBaseHasExpectedParent = await gitMergeBaseHolds(
        input.repoRoot,
        input.targetBaseRef,
        firstParent,
        waitMs,
      );
      if (
        !targetBaseHasExpectedParent &&
        (await gitMergeBaseHolds(input.repoRoot, input.expectedCommitSha, input.targetBaseRef, waitMs))
      ) {
        const firstParentCommits = await runGitBundleCommand(
          input.repoRoot,
          ["rev-list", "--first-parent", `${firstParent}..${input.targetBaseRef}`],
          waitMs,
        );
        if (firstParentCommits.exitCode !== 0)
          throw new GitBundleError(
            "bundle_command_failed",
            firstParentCommits.stderr || "Failed to inspect target ref first-parent history.",
          );
        targetBaseHasExpectedParent = firstParentCommits.stdout.split(/\r?\n/u).includes(input.expectedCommitSha);
      }
      if (!targetBaseHasExpectedParent)
        throw new GitBundleError(
          "bundle_ancestry_invalid",
          `Merge commit ${input.expectedCommitSha}^1 does not descend from ${input.targetBaseRef}.`,
        );
    }
    if (await gitMergeBaseHolds(input.repoRoot, secondParent, firstParent, waitMs))
      throw new GitBundleError(
        "bundle_ancestry_invalid",
        `Merge commit ${input.expectedCommitSha}^2 is already an ancestor of ^1 (back-merge rejected).`,
      );
  }

  if (input.extraVerify) await input.extraVerify();

  const updated = await runGitBundleCommand(
    input.repoRoot,
    ["update-ref", input.targetRef, input.expectedCommitSha],
    waitMs,
  );
  if (updated.exitCode !== 0)
    throw new GitBundleError("bundle_command_failed", updated.stderr || `Failed to update ${input.targetRef}.`);
  return input.expectedCommitSha;
}
