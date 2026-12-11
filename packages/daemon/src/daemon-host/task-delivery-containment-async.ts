import type { TaskGitProbe } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { runProcessExitAsync, type ProcessExitResult } from "./process-port.ts";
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
 * Non-throwing counterpart to `withGitReadFacts` for async host preparation paths: collects missing
 * Git facts without throwing so callers can resolve them asynchronously via `resolveGitQuestionsAsync`.
 */
export function tryWithGitReadFacts<T>(
  facts: SerializedGitFacts | undefined,
  read: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly questions: SerializedGitQuestions } {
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
  const lookup = <V, Q>(table: Readonly<Record<string, V>>, missing: Map<string, Q>, key: string, q: Q, miss: V): V => {
    if (Object.hasOwn(table, key)) return table[key]!;
    missing.set(key, q);
    return miss;
  };
  const probe: ReadWorkerGitProbe = {
    hasCommit: (rootDir, sha) =>
      lookup(hasCommitFacts, missingHasCommit, factKey(rootDir, sha), { rootDir, sha }, false),
    isAncestor: (rootDir, ancestor, descendant) =>
      lookup(
        isAncestorFacts,
        missingIsAncestor,
        factKey(rootDir, ancestor, descendant),
        { rootDir, ancestor, descendant },
        false,
      ),
    rebaseEquivalentDelivery: (rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead) =>
      lookup(
        rebaseFacts,
        missingRebase,
        factKey(rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead),
        { rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead },
        false,
      ),
    deliveryContainment: (rootDir, baseline, deliveryCommit, mergeCommit) =>
      lookup(
        containmentFacts,
        missingContainment,
        factKey(rootDir, baseline, deliveryCommit, mergeCommit),
        { rootDir, baseline, deliveryCommit, mergeCommit },
        "unavailable",
      ),
    collectQuestions: (judgments) => {
      for (const judgment of judgments) judgment(probe);
    },
  };
  const previous = activeReadGitProbe;
  activeReadGitProbe = probe;
  let value: T;
  try {
    value = read();
  } finally {
    activeReadGitProbe = previous;
  }
  if (
    missingHasCommit.size > 0 ||
    missingIsAncestor.size > 0 ||
    missingRebase.size > 0 ||
    missingContainment.size > 0
  ) {
    return {
      ok: false,
      questions: {
        hasCommit: [...missingHasCommit.values()],
        isAncestor: [...missingIsAncestor.values()],
        rebaseEquivalentDelivery: [...missingRebase.values()],
        deliveryContainment: [...missingContainment.values()],
      },
    };
  }
  return { ok: true, value };
}

/**
 * Runs a DB read worker query with a pure in-memory TaskGitProbe.
 * Never spawns synchronous `git` subprocesses inside the DB read worker thread;
 * any missing git fact throws MissingGitFactsError so the worker releases its DB
 * transaction and lets the async host resolve the questions via the bounded Git pool.
 */
export function withGitReadFacts<T>(facts: SerializedGitFacts | undefined, read: () => T): T {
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

  let collecting = false;

  const snapshotMissing = (): SerializedGitQuestions => ({
    hasCommit: [...missingHasCommit.values()],
    isAncestor: [...missingIsAncestor.values()],
    rebaseEquivalentDelivery: [...missingRebase.values()],
    deliveryContainment: [...missingContainment.values()],
  });

  const hasMissing = () =>
    missingHasCommit.size > 0 || missingIsAncestor.size > 0 || missingRebase.size > 0 || missingContainment.size > 0;

  const lookupFact = <V, Q>(
    table: Readonly<Record<string, V>>,
    missing: Map<string, Q>,
    key: string,
    question: Q,
    fallback: V,
  ): V => {
    if (Object.hasOwn(table, key)) return table[key]!;
    missing.set(key, question);
    if (collecting) return fallback;
    throw new MissingGitFactsError(snapshotMissing());
  };

  const probe: ReadWorkerGitProbe = {
    hasCommit: (rootDir, sha) =>
      lookupFact(hasCommitFacts, missingHasCommit, factKey(rootDir, sha), { rootDir, sha }, false),
    isAncestor: (rootDir, ancestor, descendant) =>
      lookupFact(
        isAncestorFacts,
        missingIsAncestor,
        factKey(rootDir, ancestor, descendant),
        { rootDir, ancestor, descendant },
        false,
      ),
    rebaseEquivalentDelivery: (rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead) =>
      lookupFact(
        rebaseFacts,
        missingRebase,
        factKey(rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead),
        { rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead },
        false,
      ),
    deliveryContainment: (rootDir, baseline, deliveryCommit, mergeCommit) =>
      lookupFact(
        containmentFacts,
        missingContainment,
        factKey(rootDir, baseline, deliveryCommit, mergeCommit),
        { rootDir, baseline, deliveryCommit, mergeCommit },
        "unavailable",
      ),
    collectQuestions: (judgments) => {
      collecting = true;
      try {
        for (const judgment of judgments) {
          judgment(probe);
        }
      } finally {
        collecting = false;
      }
      if (hasMissing()) throw new MissingGitFactsError(snapshotMissing());
    },
  };

  const previous = activeReadGitProbe;
  activeReadGitProbe = probe;
  try {
    return read();
  } finally {
    activeReadGitProbe = previous;
  }
}

async function runGitOutcomeBounded(
  rootDir: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<ProcessExitResult> {
  return await withBoundedGitSlot(
    () =>
      runProcessExitAsync("git", args, rootDir, undefined, undefined, signal, {
        timeoutMs: storageReadPolicy.defaultValue.deadlines.query,
        maxBuffer: 2 * 1024 * 1024,
      }),
    signal,
    "Git containment queue is full.",
  );
}

async function hasCommitAsync(
  rootDir: string,
  sha: string,
  cache: Record<string, boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  const k = factKey(rootDir, sha);
  if (Object.hasOwn(cache, k)) return cache[k]!;
  const outcome = await runGitOutcomeBounded(rootDir, ["cat-file", "-e", `${sha}^{commit}`], signal);
  const present = outcome.exitCode === 0;
  cache[k] = present;
  return present;
}

async function isRawAncestorAsync(
  rootDir: string,
  ancestor: string,
  descendant: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const outcome = await runGitOutcomeBounded(rootDir, ["merge-base", "--is-ancestor", ancestor, descendant], signal);
  return outcome.exitCode === 0;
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
  const listedOutcome = await runGitOutcomeBounded(
    rootDir,
    ["for-each-ref", "--format=%(refname) %(objectname)", mergeRef],
    signal,
  );
  if (listedOutcome.exitCode !== 0 || listedOutcome.stdout.trim() !== `${mergeRef} ${mergeSha}`) return false;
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
  const outcome = await runGitOutcomeBounded(rootDir, ["ls-tree", "-z", tree, "--", target], signal);
  if (outcome.exitCode !== 0) return false;
  const entry = outcome.stdout.trim();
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
  const diffOutcome = await runGitOutcomeBounded(
    rootDir,
    ["diff", "--ignore-submodules=none", "--no-renames", "--name-only", "-z", replayedTree, headTree, "--"],
    signal,
  );
  if (diffOutcome.exitCode !== 0) return false;
  const differingPaths = diffOutcome.stdout.split("\0").filter((target) => target.length > 0);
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
  let comparisonBase = frozenBase;
  if (!comparisonBase) {
    const mergeBaseOutcome = await runGitOutcomeBounded(
      rootDir,
      ["merge-base", "--all", frozenCommit, rebasedBase],
      signal,
    );
    if (mergeBaseOutcome.exitCode !== 0) return false;
    comparisonBase = mergeBaseOutcome.stdout.trim();
  }
  if (
    !/^[0-9a-f]{40}$/u.test(comparisonBase) ||
    !(await hasCommitAsync(rootDir, comparisonBase, hasCommitCache, signal))
  )
    return false;
  const replayedOutcome = await runGitOutcomeBounded(
    rootDir,
    ["merge-tree", "--write-tree", "--merge-base", comparisonBase, rebasedBase, frozenCommit],
    signal,
  );
  if (replayedOutcome.exitCode !== 0) return false;
  const headOutcome = await runGitOutcomeBounded(rootDir, ["rev-parse", `${rebasedHead}^{tree}`], signal);
  if (headOutcome.exitCode !== 0) return false;
  return await rebaseEquivalentTreesAllowedAsync(
    rootDir,
    replayedOutcome.stdout.trim(),
    headOutcome.stdout.trim(),
    signal,
  );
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
    const outcome = await runGitOutcomeBounded(
      rootDir,
      ["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-renames", left, right, "--", ...batch],
      signal,
    );
    return outcome.exitCode === 0;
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
  const diffOutcome = await runGitOutcomeBounded(
    rootDir,
    ["diff", "--no-renames", "--name-only", "-z", baseline, deliveryCommit, "--"],
    signal,
  );
  if (diffOutcome.exitCode !== 0) return "missing";
  const changedPaths = diffOutcome.stdout.split("\0").filter((target) => target.length > 0);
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
