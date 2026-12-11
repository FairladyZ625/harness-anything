import {
  completeDeferredActionExplanationRead,
  completeDeferredAgendaRead,
  completeDeferredTaskCompletionRead,
  completeDeferredTaskListRead,
  completeDeferredTaskShowRead,
  isDeferredDeliveryEnvelope,
  type CompletionDeliveryBasis,
  type DeferredDeliveryEnvelope,
  type DeferredDeliverySpec,
} from "@harness-anything/application/internal/queries/deferred-delivery-completion.ts";
import type {
  CompletionDeliveryStatus,
  EntityActionExplanationSetV1,
  WriteReceiptDraft,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { DaemonTaskCompletionResult } from "@harness-anything/application/internal/queries/task-completion-types.ts";
import type {
  DaemonAgendaResult,
  DaemonTaskSnapshotListResult,
} from "@harness-anything/application/internal/queries/task-query-types.ts";
import { AUTHORIZATION_EVALUATION_MISSING_CODE } from "./authorization-provider.ts";
import { runProcessExitAsync, type ProcessExitResult } from "./process-port.ts";
import { taskActionCommandUsage } from "./protocol/daemon-protocol-commands.ts";
import { isolateDaemonTaskSnapshotRows } from "./protocol/daemon-protocol.contract.ts";
import { EMPTY_TREE_SHA, type DeliveryContainment } from "./task-delivery-containment.ts";
import { MAX_GIT_PROCESSES, withBoundedGitSlot } from "./task-delivery-diff-async.ts";

export { isDeferredDeliveryEnvelope, type DeferredDeliveryEnvelope, type DeferredDeliverySpec };

// The legacy tooling shard also appears in review proofs frozen before the split.
const toolingFacetPath = /^packages\/kernel\/src\/domain\/action-source-facets\/tools(?:--[a-z0-9_-]+)?\.json$/u;

let activeReadWorkerDeferred: { spec: DeferredDeliverySpec | null } | null = null;

/** True while executing inside a DB read worker request where synchronous `git` is forbidden. */
export function isInsideReadWorkerDeliveryGuard(): boolean {
  return activeReadWorkerDeferred !== null;
}

export function recordReadWorkerDeferredDelivery(spec: DeferredDeliverySpec): void {
  if (activeReadWorkerDeferred !== null) activeReadWorkerDeferred.spec = spec;
}

export function rejectSyncGitInsideReadWorker(): void {
  if (activeReadWorkerDeferred !== null) {
    throw new Error(
      "Synchronous git probe is forbidden inside DB read workers; use deferred CompletionDeliveryBasis resolution.",
    );
  }
}

/**
 * Guards a DB read worker query so synchronous `git` subprocesses can never run inside the
 * SQLite worker thread (dec_25C40712521008951E7EBDF56B/CH2). Any read needing Git delivery
 * containment records a single-pass `DeferredDeliverySpec` during the SQLite read and wraps
 * the completed cut result once for asynchronous host resolution.
 */
export function withReadWorkerDeliveryDeferral<T>(read: () => T): T | DeferredDeliveryEnvelope {
  const previous = activeReadWorkerDeferred;
  const collector: { spec: DeferredDeliverySpec | null } = { spec: null };
  activeReadWorkerDeferred = collector;
  try {
    const value = read();
    if (collector.spec === null) return value;
    const spec = collector.spec;
    if (value instanceof Promise) {
      return value.then((resolved) => ({
        schema: "harness-deferred-delivery/v1" as const,
        result: resolved,
        spec,
      })) as unknown as T;
    }
    return { schema: "harness-deferred-delivery/v1", result: value, spec };
  } finally {
    activeReadWorkerDeferred = previous;
  }
}

function factKey(...parts: readonly (string | null)[]): string {
  return JSON.stringify(parts);
}

interface AsyncGitDeliveryCache {
  readonly hasCommit: Record<string, boolean>;
  readonly isAncestor: Record<string, boolean>;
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

async function isAncestorOrVerifiedMergeAsync(
  rootDir: string,
  ancestor: string,
  descendant: string,
  cache: AsyncGitDeliveryCache,
  signal?: AbortSignal,
): Promise<boolean> {
  const k = factKey(rootDir, ancestor, descendant);
  if (Object.hasOwn(cache.isAncestor, k)) return cache.isAncestor[k]!;
  const direct = await isRawAncestorAsync(rootDir, ancestor, descendant, signal);
  const result =
    direct || (await verifiedDeliveryMergeOnTargetAsync(rootDir, ancestor, descendant, cache.hasCommit, signal));
  cache.isAncestor[k] = result;
  return result;
}

/**
 * Resolves a single `CompletionDeliveryBasis` asynchronously on the host using the bounded
 * async Git pool and a request-scoped commit/ancestry cache, without touching SQLite again.
 */
export async function resolveCompletionDeliveryStatusAsync(
  rootDir: string,
  basis: CompletionDeliveryBasis,
  cache: AsyncGitDeliveryCache = { hasCommit: {}, isAncestor: {} },
  signal?: AbortSignal,
): Promise<CompletionDeliveryStatus> {
  let deliveryCommitSha = basis.submissionCommitSha,
    merged: boolean | null = null,
    deliveryIssue: "merge-not-on-target" | "delivery-not-contained" | "delivery-evidence-unavailable" | undefined;
  const mergeSha = basis.mergeSha;
  const targetRef = basis.resolvedTargetRef;
  if (
    basis.required &&
    mergeSha !== undefined &&
    (await hasCommitAsync(rootDir, mergeSha, cache.hasCommit, signal)) &&
    (await hasCommitAsync(rootDir, targetRef, cache.hasCommit, signal))
  ) {
    if (!(await isAncestorOrVerifiedMergeAsync(rootDir, mergeSha, targetRef, cache, signal))) {
      merged = false;
      deliveryIssue = "merge-not-on-target";
    } else {
      let verified: string | null | undefined;
      if (basis.submissionCommitSha !== undefined) {
        if (!basis.rebaseProof) {
          verified = basis.submissionCommitSha;
        } else {
          const { head, base } = basis.rebaseProof;
          const mergedHead = `${mergeSha}^2`;
          const ok =
            (await isAncestorOrVerifiedMergeAsync(rootDir, base, `${mergeSha}^1`, cache, signal)) &&
            (await isAncestorOrVerifiedMergeAsync(rootDir, head, mergedHead, cache, signal)) &&
            (await isAncestorOrVerifiedMergeAsync(rootDir, mergedHead, head, cache, signal)) &&
            (await rebaseEquivalentDeliveryAsync(
              rootDir,
              basis.frozenComparisonBase ?? "",
              basis.submissionCommitSha,
              base,
              head,
              cache.hasCommit,
              signal,
            ));
          verified = ok ? head : null;
        }
      }
      if (verified === null) {
        merged = false;
        deliveryIssue = "delivery-not-contained";
      } else if (verified === undefined || !(await hasCommitAsync(rootDir, verified, cache.hasCommit, signal))) {
        deliveryIssue = "delivery-evidence-unavailable";
      } else {
        deliveryCommitSha = verified;
        const containment = await deliveryContainmentAsync(
          rootDir,
          basis.baselineRef,
          verified,
          mergeSha,
          cache.hasCommit,
          signal,
        );
        if (containment === "unavailable") deliveryIssue = "delivery-evidence-unavailable";
        else {
          merged = containment === "contained";
          if (!merged) deliveryIssue = "delivery-not-contained";
        }
      }
    }
  }
  return {
    required: basis.required,
    merged,
    targetBranch: basis.targetBranch,
    ...(basis.targetRef !== undefined ? { targetRef: basis.targetRef } : {}),
    ...(mergeSha !== undefined ? { mergeSha } : {}),
    ...(deliveryIssue === "delivery-not-contained" && deliveryCommitSha !== undefined ? { deliveryCommitSha } : {}),
    ...(deliveryIssue !== undefined ? { deliveryIssue } : {}),
  };
}

/** Runs bounded concurrent async delivery resolution without overflowing MAX_QUEUED_GIT_READS. */
async function resolveDeliveryMapBounded<
  Item extends { readonly rootDir: string; readonly basis: CompletionDeliveryBasis },
>(
  items: readonly Item[],
  keyOf: (item: Item) => string,
  cache: AsyncGitDeliveryCache,
  signal?: AbortSignal,
): Promise<Map<string, CompletionDeliveryStatus>> {
  const resolved = new Map<string, CompletionDeliveryStatus>();
  if (items.length === 0) return resolved;
  let cursor = 0;
  const workerCount = Math.min(MAX_GIT_PROCESSES, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        signal?.throwIfAborted();
        const item = items[cursor++]!;
        resolved.set(keyOf(item), await resolveCompletionDeliveryStatusAsync(item.rootDir, item.basis, cache, signal));
      }
    }),
  );
  return resolved;
}

/**
 * Completes a single-pass `DeferredDeliveryEnvelope` on the host by resolving Git delivery
 * containment asynchronously and re-computing closeout readiness purely in memory
 * (dec_25C40712521008951E7EBDF56B/CH2 — zero SQLite re-execution).
 */
export async function completeDeferredDeliveryEnvelopeAsync(
  envelope: DeferredDeliveryEnvelope,
  signal?: AbortSignal,
): Promise<unknown> {
  const cache: AsyncGitDeliveryCache = { hasCommit: {}, isAncestor: {} };
  const spec = envelope.spec;
  switch (spec.kind) {
    case "task-list": {
      const resolved = await resolveDeliveryMapBounded(spec.pending, ({ taskId }) => taskId, cache, signal);
      return completeDeferredTaskListRead(
        envelope.result as DaemonTaskSnapshotListResult,
        spec,
        resolved,
        isolateDaemonTaskSnapshotRows,
      );
    }
    case "task-completion": {
      const delivery = await resolveCompletionDeliveryStatusAsync(spec.rootDir, spec.basis, cache, signal);
      return completeDeferredTaskCompletionRead(envelope.result as DaemonTaskCompletionResult, spec, delivery);
    }
    case "task-show": {
      const delivery = await resolveCompletionDeliveryStatusAsync(spec.rootDir, spec.basis, cache, signal);
      return completeDeferredTaskShowRead(envelope.result as WriteReceiptDraft, spec, delivery);
    }
    case "agenda": {
      const resolvedSubmitted = await resolveDeliveryMapBounded(
        spec.pendingSubmitted,
        ({ executionId }) => executionId,
        cache,
        signal,
      );
      const resolvedRestarts = await resolveDeliveryMapBounded(
        spec.pendingRestarts,
        ({ taskId }) => taskId,
        cache,
        signal,
      );
      return completeDeferredAgendaRead(
        envelope.result as DaemonAgendaResult,
        spec,
        resolvedSubmitted,
        resolvedRestarts,
      );
    }
    case "action-explanation": {
      const resolved = await resolveDeliveryMapBounded(spec.pendingSubjects, ({ ref }) => ref, cache, signal);
      return completeDeferredActionExplanationRead(envelope.result as EntityActionExplanationSetV1, spec, resolved, {
        commandUsage: taskActionCommandUsage,
        authorizationUnavailableReasonCodes: [AUTHORIZATION_EVALUATION_MISSING_CODE],
      });
    }
  }
}
