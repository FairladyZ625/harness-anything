import type { TaskGitProbe } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { runProcessExitAsync, runProcessTextAsync } from "./process-port.ts";
import { EMPTY_TREE_SHA, type DeliveryContainment } from "./task-delivery-containment.ts";
import { withBoundedGitSlot } from "./task-delivery-diff-async.ts";

// The legacy tooling shard also appears in review proofs frozen before the split.
const toolingFacetPath = /^packages\/kernel\/src\/domain\/action-source-facets\/tools(?:--[a-z0-9_-]+)?\.json$/u;

export interface SerializedGitQuestions {
  readonly hasCommit: readonly { readonly rootDir: string; readonly sha: string }[];
  readonly isAncestor: readonly { readonly rootDir: string; readonly ancestor: string; readonly descendant: string }[];
  readonly rebaseEquivalentDelivery: readonly {
    readonly rootDir: string;
    readonly frozenBase: string;
    readonly frozenCommit: string;
    readonly rebasedBase: string;
    readonly rebasedHead: string;
  }[];
  readonly deliveryContainment: readonly {
    readonly rootDir: string;
    readonly baseline: string | null;
    readonly deliveryCommit: string;
    readonly mergeCommit: string;
  }[];
}

export interface SerializedGitFacts {
  readonly hasCommit?: Readonly<Record<string, boolean>>;
  readonly isAncestor?: Readonly<Record<string, boolean>>;
  readonly rebaseEquivalentDelivery?: Readonly<Record<string, boolean>>;
  readonly deliveryContainment?: Readonly<Record<string, DeliveryContainment>>;
}

export interface MutableSerializedGitFacts {
  hasCommit: Record<string, boolean>;
  isAncestor: Record<string, boolean>;
  rebaseEquivalentDelivery: Record<string, boolean>;
  deliveryContainment: Record<string, DeliveryContainment>;
}

export interface GitFactsNeededSentinel {
  readonly schema: "harness-git-facts-needed/v1";
  readonly questions: SerializedGitQuestions;
}

export function isGitFactsNeeded(value: unknown): value is GitFactsNeededSentinel {
  return (
    typeof value === "object" &&
    value !== null &&
    "schema" in value &&
    (value as { schema?: unknown }).schema === "harness-git-facts-needed/v1"
  );
}

export class MissingGitFactsError extends Error {
  readonly questions: SerializedGitQuestions;
  constructor(questions: SerializedGitQuestions) {
    super("Git facts must be resolved asynchronously outside the DB read worker.");
    this.name = "MissingGitFactsError";
    this.questions = questions;
  }
}

export interface ReadWorkerGitProbe extends TaskGitProbe {
  readonly collectQuestions: (judgments: readonly ((probe: TaskGitProbe) => unknown)[]) => void;
}

let activeReadGitProbe: ReadWorkerGitProbe | null = null;

export function currentReadGitProbe(): ReadWorkerGitProbe | null {
  return activeReadGitProbe;
}

function factKey(...parts: readonly (string | null)[]): string {
  return JSON.stringify(parts);
}

export function createEmptyMutableGitFacts(): MutableSerializedGitFacts {
  return {
    hasCommit: {},
    isAncestor: {},
    rebaseEquivalentDelivery: {},
    deliveryContainment: {},
  };
}

/**
 * Runs a DB read worker query with a pure in-memory TaskGitProbe.
 * Never spawns synchronous `git` subprocesses inside the DB read worker thread;
 * any missing git fact throws MissingGitFactsError so the worker releases its DB
 * transaction and lets the async host resolve the questions via the bounded Git pool.
 */
export function withGitReadFacts<T>(facts: SerializedGitFacts | undefined, run: () => T): T {
  const hasCommitFacts = facts?.hasCommit ?? {};
  const isAncestorFacts = facts?.isAncestor ?? {};
  const rebaseFacts = facts?.rebaseEquivalentDelivery ?? {};
  const containmentFacts = facts?.deliveryContainment ?? {};

  const missingHasCommit = new Map<string, { readonly rootDir: string; readonly sha: string }>();
  const missingIsAncestor = new Map<
    string,
    { readonly rootDir: string; readonly ancestor: string; readonly descendant: string }
  >();
  const missingRebase = new Map<
    string,
    {
      readonly rootDir: string;
      readonly frozenBase: string;
      readonly frozenCommit: string;
      readonly rebasedBase: string;
      readonly rebasedHead: string;
    }
  >();
  const missingContainment = new Map<
    string,
    {
      readonly rootDir: string;
      readonly baseline: string | null;
      readonly deliveryCommit: string;
      readonly mergeCommit: string;
    }
  >();

  const snapshotMissing = (): SerializedGitQuestions => ({
    hasCommit: [...missingHasCommit.values()],
    isAncestor: [...missingIsAncestor.values()],
    rebaseEquivalentDelivery: [...missingRebase.values()],
    deliveryContainment: [...missingContainment.values()],
  });

  const hasMissing = () =>
    missingHasCommit.size > 0 || missingIsAncestor.size > 0 || missingRebase.size > 0 || missingContainment.size > 0;

  const probe: ReadWorkerGitProbe = {
    hasCommit: (rootDir, sha) => {
      const k = factKey(rootDir, sha);
      if (Object.hasOwn(hasCommitFacts, k)) return hasCommitFacts[k]!;
      missingHasCommit.set(k, { rootDir, sha });
      throw new MissingGitFactsError(snapshotMissing());
    },
    isAncestor: (rootDir, ancestor, descendant) => {
      const k = factKey(rootDir, ancestor, descendant);
      if (Object.hasOwn(isAncestorFacts, k)) return isAncestorFacts[k]!;
      missingIsAncestor.set(k, { rootDir, ancestor, descendant });
      throw new MissingGitFactsError(snapshotMissing());
    },
    rebaseEquivalentDelivery: (rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead) => {
      const k = factKey(rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead);
      if (Object.hasOwn(rebaseFacts, k)) return rebaseFacts[k]!;
      missingRebase.set(k, { rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead });
      throw new MissingGitFactsError(snapshotMissing());
    },
    deliveryContainment: (rootDir, baseline, deliveryCommit, mergeCommit) => {
      const k = factKey(rootDir, baseline, deliveryCommit, mergeCommit);
      if (Object.hasOwn(containmentFacts, k)) return containmentFacts[k]!;
      missingContainment.set(k, { rootDir, baseline, deliveryCommit, mergeCommit });
      throw new MissingGitFactsError(snapshotMissing());
    },
    collectQuestions: (judgments) => {
      for (const judgment of judgments) {
        try {
          judgment(probe);
        } catch (error) {
          if (!(error instanceof MissingGitFactsError)) throw error;
          consumeKnownError(error);
        }
      }
      if (hasMissing()) throw new MissingGitFactsError(snapshotMissing());
    },
  };

  const previous = activeReadGitProbe;
  activeReadGitProbe = probe;
  try {
    return run();
  } finally {
    activeReadGitProbe = previous;
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === "AbortError" || (error as { code?: unknown }).code === "ABORT_ERR");
}

async function runGitTextBounded(rootDir: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return await withBoundedGitSlot(
    () =>
      runProcessTextAsync("git", args, rootDir, undefined, undefined, signal, {
        timeoutMs: storageReadPolicy.defaultValue.deadlines.query,
        maxBuffer: 2 * 1024 * 1024,
      }),
    signal,
    "Git containment queue is full.",
  );
}

async function runGitExitBounded(rootDir: string, args: readonly string[], signal?: AbortSignal): Promise<number> {
  const result = await withBoundedGitSlot(
    () =>
      runProcessExitAsync("git", args, rootDir, undefined, undefined, signal, {
        timeoutMs: storageReadPolicy.defaultValue.deadlines.query,
        maxBuffer: 2 * 1024 * 1024,
      }),
    signal,
    "Git containment queue is full.",
  );
  return result.exitCode;
}

async function hasCommitAsync(
  rootDir: string,
  sha: string,
  cache: Record<string, boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  const k = factKey(rootDir, sha);
  if (Object.hasOwn(cache, k)) return cache[k]!;
  let result = false;
  try {
    result = (await runGitExitBounded(rootDir, ["cat-file", "-e", `${sha}^{commit}`], signal)) === 0;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    consumeKnownError(error);
    result = false;
  }
  cache[k] = result;
  return result;
}

async function isRawAncestorAsync(
  rootDir: string,
  ancestor: string,
  descendant: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    return (await runGitExitBounded(rootDir, ["merge-base", "--is-ancestor", ancestor, descendant], signal)) === 0;
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    consumeKnownError(error);
    return false;
  }
}

async function verifiedDeliveryMergeOnTargetAsync(
  rootDir: string,
  mergeSha: string,
  targetRef: string,
  hasCommitCache: Record<string, boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!targetRef.startsWith("refs/") || !/^[0-9a-f]{40}$/u.test(mergeSha)) return false;
  const mergeRef = `refs/harness/delivery/merge/${mergeSha}`;
  let listed: string;
  try {
    listed = (
      await runGitTextBounded(rootDir, ["for-each-ref", "--format=%(refname) %(objectname)", mergeRef], signal)
    ).trim();
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    consumeKnownError(error);
    return false;
  }
  if (listed !== `${mergeRef} ${mergeSha}`) return false;
  if (
    !(await hasCommitAsync(rootDir, `${mergeSha}^1`, hasCommitCache, signal)) ||
    !(await hasCommitAsync(rootDir, `${mergeSha}^2`, hasCommitCache, signal)) ||
    !(await hasCommitAsync(rootDir, targetRef, hasCommitCache, signal))
  )
    return false;
  return (
    (await isRawAncestorAsync(rootDir, targetRef, `${mergeSha}^1`, signal)) &&
    !(await isRawAncestorAsync(rootDir, `${mergeSha}^2`, `${mergeSha}^1`, signal))
  );
}

async function regularFileOrAbsentAsync(
  rootDir: string,
  tree: string,
  target: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const entry = (await runGitTextBounded(rootDir, ["ls-tree", "-z", tree, "--", target], signal)).trim();
  if (entry.length === 0) return true;
  const metadata = entry.split("\0", 1)[0]?.split("\t", 1)[0]?.split(" ");
  return metadata?.[1] === "blob" && metadata[0] === "100644";
}

async function rebaseEquivalentTreesAllowedAsync(
  rootDir: string,
  replayedTree: string,
  headTree: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (replayedTree === headTree) return true;
  const differingPaths = (
    await runGitTextBounded(
      rootDir,
      ["diff", "--ignore-submodules=none", "--no-renames", "--name-only", "-z", replayedTree, headTree, "--"],
      signal,
    )
  )
    .split("\0")
    .filter((target) => target.length > 0);
  if (differingPaths.length === 0) return false;
  for (const target of differingPaths) {
    if (target !== "package-lock.json" && !toolingFacetPath.test(target)) return false;
    if (!(await regularFileOrAbsentAsync(rootDir, replayedTree, target, signal))) return false;
    if (!(await regularFileOrAbsentAsync(rootDir, headTree, target, signal))) return false;
  }
  return true;
}

async function rebaseEquivalentDeliveryAsync(
  rootDir: string,
  frozenBase: string,
  frozenCommit: string,
  rebasedBase: string,
  rebasedHead: string,
  hasCommitCache: Record<string, boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (
    !/^[0-9a-f]{40}$/u.test(frozenCommit) ||
    !/^[0-9a-f]{40}$/u.test(rebasedBase) ||
    !/^[0-9a-f]{40}$/u.test(rebasedHead) ||
    !(await hasCommitAsync(rootDir, frozenCommit, hasCommitCache, signal)) ||
    !(await hasCommitAsync(rootDir, rebasedBase, hasCommitCache, signal)) ||
    !(await hasCommitAsync(rootDir, rebasedHead, hasCommitCache, signal)) ||
    !(await isRawAncestorAsync(rootDir, rebasedBase, rebasedHead, signal))
  )
    return false;
  try {
    const comparisonBase =
      frozenBase ||
      (await runGitTextBounded(rootDir, ["merge-base", "--all", frozenCommit, rebasedBase], signal)).trim();
    if (
      !/^[0-9a-f]{40}$/u.test(comparisonBase) ||
      !(await hasCommitAsync(rootDir, comparisonBase, hasCommitCache, signal))
    )
      return false;
    const replayedTree = (
      await runGitTextBounded(
        rootDir,
        ["merge-tree", "--write-tree", "--merge-base", comparisonBase, rebasedBase, frozenCommit],
        signal,
      )
    ).trim();
    const headTree = (await runGitTextBounded(rootDir, ["rev-parse", `${rebasedHead}^{tree}`], signal)).trim();
    return await rebaseEquivalentTreesAllowedAsync(rootDir, replayedTree, headTree, signal);
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    consumeKnownError(error);
    return false;
  }
}

async function pathsMatchAsync(
  rootDir: string,
  left: string,
  right: string,
  targets: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  let batch: string[] = [];
  let bytes = 0;
  const compare = async (): Promise<boolean> => {
    if (batch.length === 0) return true;
    try {
      const code = await runGitExitBounded(
        rootDir,
        ["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-renames", left, right, "--", ...batch],
        signal,
      );
      return code === 0;
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      consumeKnownError(error);
      return false;
    }
  };
  for (const target of targets) {
    const size = Buffer.byteLength(target) + 1;
    if (batch.length > 0 && bytes + size > 16_384) {
      if (!(await compare())) return false;
      batch = [];
      bytes = 0;
    }
    batch.push(target);
    bytes += size;
  }
  return await compare();
}

async function deliveryContainmentAsync(
  rootDir: string,
  baseline: string | null,
  deliveryCommit: string,
  mergeCommit: string,
  hasCommitCache: Record<string, boolean>,
  signal?: AbortSignal,
): Promise<DeliveryContainment> {
  if (await isRawAncestorAsync(rootDir, deliveryCommit, mergeCommit, signal)) return "contained";
  if (
    baseline === null ||
    (baseline !== EMPTY_TREE_SHA && !(await hasCommitAsync(rootDir, baseline, hasCommitCache, signal)))
  )
    return "unavailable";
  const changedPaths = (
    await runGitTextBounded(
      rootDir,
      ["diff", "--no-renames", "--name-only", "-z", baseline, deliveryCommit, "--"],
      signal,
    )
  )
    .split("\0")
    .filter((target) => target.length > 0);
  if (changedPaths.length === 0) return "missing";
  return (await pathsMatchAsync(rootDir, deliveryCommit, mergeCommit, changedPaths, signal)) ? "contained" : "missing";
}

/**
 * Resolves all missing Git containment questions asynchronously on the host outside the DB read
 * worker, using the shared bounded async Git pool with timeout and AbortSignal cancellation.
 */
export async function resolveGitQuestionsAsync(
  questions: SerializedGitQuestions,
  into: MutableSerializedGitFacts,
  signal?: AbortSignal,
): Promise<void> {
  for (const q of questions.hasCommit) {
    await hasCommitAsync(q.rootDir, q.sha, into.hasCommit, signal);
  }
  for (const q of questions.isAncestor) {
    const k = factKey(q.rootDir, q.ancestor, q.descendant);
    if (Object.hasOwn(into.isAncestor, k)) continue;
    const direct = await isRawAncestorAsync(q.rootDir, q.ancestor, q.descendant, signal);
    into.isAncestor[k] =
      direct || (await verifiedDeliveryMergeOnTargetAsync(q.rootDir, q.ancestor, q.descendant, into.hasCommit, signal));
  }
  for (const q of questions.rebaseEquivalentDelivery) {
    const k = factKey(q.rootDir, q.frozenBase, q.frozenCommit, q.rebasedBase, q.rebasedHead);
    if (Object.hasOwn(into.rebaseEquivalentDelivery, k)) continue;
    into.rebaseEquivalentDelivery[k] = await rebaseEquivalentDeliveryAsync(
      q.rootDir,
      q.frozenBase,
      q.frozenCommit,
      q.rebasedBase,
      q.rebasedHead,
      into.hasCommit,
      signal,
    );
  }
  for (const q of questions.deliveryContainment) {
    const k = factKey(q.rootDir, q.baseline, q.deliveryCommit, q.mergeCommit);
    if (Object.hasOwn(into.deliveryContainment, k)) continue;
    into.deliveryContainment[k] = await deliveryContainmentAsync(
      q.rootDir,
      q.baseline,
      q.deliveryCommit,
      q.mergeCommit,
      into.hasCommit,
      signal,
    );
  }
}
