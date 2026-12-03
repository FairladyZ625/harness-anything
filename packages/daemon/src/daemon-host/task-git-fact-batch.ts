import { localGitObjectRefStore } from "@harness-anything/storage";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import type { TaskGitProbe } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import {
  deliveryContainment,
  rebaseEquivalentDelivery,
  verifiedDeliveryMergeOnTarget,
  type DeliveryCommitFacts,
} from "./task-delivery-containment.ts";

/**
 * One read's Git facts. A task page used to ask Git one process per commit check per row
 * (thousands of synchronous processes for a 500-row page); this asks the same questions in
 * rounds and answers every round with one batched process per question shape.
 *
 * The facts live only as long as the read that built them, so they describe the repository as
 * that read saw it and never outlive it. A question the batch did not answer is asked live,
 * exactly as before, so batching changes the process count and never an answer.
 */
export interface RequestGitFacts {
  /** The read's probe: batched answers first, live Git for anything not yet known. */
  readonly probe: TaskGitProbe;
  /** Runs each judgment against the facts, batching every round of questions they ask. */
  readonly prefetch: (judgments: readonly ((probe: TaskGitProbe) => unknown)[]) => void;
}

/** A judgment's dependency chain is short (commit checks, then ancestry, then containment). */
const MAX_PREFETCH_ROUNDS = 8;
const FULL_COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/u;

class UnknownGitFact extends Error {
  constructor() {
    super("Git fact not yet known to this read.");
  }
}
type Questions = {
  readonly commits: Map<string, { readonly rootDir: string; readonly revision: string }>;
  readonly ancestry: Map<string, { readonly rootDir: string; readonly ancestor: string; readonly descendant: string }>;
};

export function requestGitFacts(): RequestGitFacts {
  const commits = new Map<string, boolean>(),
    ancestry = new Map<string, boolean>(),
    composite = new Map<string, unknown>(),
    key = (...parts: readonly (string | null)[]) => JSON.stringify(parts);
  const live: DeliveryCommitFacts = {
    hasCommit: (rootDir, revision) =>
      remember(commits, key(rootDir, revision), () => localGitObjectRefStore.hasCommit(rootDir, revision)),
    isAncestor: (rootDir, ancestor, descendant) =>
      remember(ancestry, key(rootDir, ancestor, descendant), () =>
        localGitObjectRefStore.isAncestor(rootDir, ancestor, descendant),
      ),
  };
  const asking = (questions: Questions): DeliveryCommitFacts => ({
    hasCommit: (rootDir, revision) => {
      const known = commits.get(key(rootDir, revision));
      if (known !== undefined) return known;
      questions.commits.set(key(rootDir, revision), { rootDir, revision });
      throw new UnknownGitFact();
    },
    isAncestor: (rootDir, ancestor, descendant) => {
      const known = ancestry.get(key(rootDir, ancestor, descendant));
      if (known !== undefined) return known;
      questions.ancestry.set(key(rootDir, ancestor, descendant), { rootDir, ancestor, descendant });
      throw new UnknownGitFact();
    },
  });
  // The port's composite answers are the same live implementations over the chosen facts; a
  // finished composite is kept for the rest of the read, an interrupted one is simply rerun.
  const probeOver = (facts: DeliveryCommitFacts): TaskGitProbe => ({
    hasCommit: facts.hasCommit,
    isAncestor: (rootDir, ancestor, descendant) =>
      remember(composite, key("isAncestor", rootDir, ancestor, descendant), () =>
        facts.isAncestor(rootDir, ancestor, descendant)
          ? true
          : verifiedDeliveryMergeOnTarget(rootDir, ancestor, descendant, facts),
      ),
    rebaseEquivalentDelivery: (rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead) =>
      remember(
        composite,
        key("rebaseEquivalentDelivery", rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead),
        () => rebaseEquivalentDelivery(rootDir, frozenBase, frozenCommit, rebasedBase, rebasedHead, facts),
      ),
    deliveryContainment: (rootDir, baseline, deliveryCommit, mergeCommit) =>
      remember(composite, key("deliveryContainment", rootDir, baseline, deliveryCommit, mergeCommit), () =>
        deliveryContainment(rootDir, baseline, deliveryCommit, mergeCommit, facts),
      ),
  });
  const answer = (questions: Questions) => {
    for (const [rootDir, entries] of groupBy([...questions.commits.entries()], ([, { rootDir }]) => rootDir)) {
      const batchable = entries.filter(([, { revision }]) => /^[^\s\p{Cc}]+$/u.test(revision)),
        resolved = localGitObjectRefStore.resolveCommits(
          rootDir,
          batchable.map(([, { revision }]) => revision),
        );
      for (const [entryKey, { revision }] of entries)
        commits.set(
          entryKey,
          resolved.has(revision)
            ? resolved.get(revision) !== null
            : localGitObjectRefStore.hasCommit(rootDir, revision),
        );
    }
    // A commit is its own ancestor and its parents are ancestors: one parent read settles the
    // common delivery shape (the delivered head is the merge commit or one of its parents).
    for (const [rootDir, entries] of groupBy([...questions.ancestry.entries()], ([, { rootDir }]) => rootDir)) {
      const direct = entries.filter(
          ([, { ancestor, descendant }]) =>
            FULL_COMMIT_ID.test(ancestor) &&
            FULL_COMMIT_ID.test(descendant) &&
            commits.get(key(rootDir, ancestor)) === true &&
            commits.get(key(rootDir, descendant)) === true,
        ),
        parents = localGitObjectRefStore.commitParents(
          rootDir,
          direct.map(([, { descendant }]) => descendant),
        );
      for (const [entryKey, { ancestor, descendant }] of direct) {
        const read = parents.get(descendant);
        if (read !== undefined && (ancestor === descendant || read.includes(ancestor))) {
          ancestry.set(entryKey, true);
        }
      }
    }
    const unresolvedAncestry = [...questions.ancestry.entries()].filter(([entryKey]) => !ancestry.has(entryKey));
    for (const [, entries] of groupBy(unresolvedAncestry, ([, { rootDir, descendant }]) => key(rootDir, descendant))) {
      const { rootDir, descendant } = entries[0]![1],
        batchable = entries.filter(
          ([, { ancestor }]) => FULL_COMMIT_ID.test(ancestor) && commits.get(key(rootDir, ancestor)) === true,
        ),
        candidates = batchable.map(([, { ancestor }]) => ancestor),
        reached =
          batchable.length > 1 && commits.get(key(rootDir, descendant)) === true
            ? localGitObjectRefStore.ancestorsOf(rootDir, candidates, descendant)
            : null;
      for (const [entryKey, { ancestor }] of entries)
        ancestry.set(
          entryKey,
          reached && commits.get(key(rootDir, ancestor)) === true
            ? reached.has(ancestor)
            : localGitObjectRefStore.isAncestor(rootDir, ancestor, descendant),
        );
    }
  };
  return {
    probe: probeOver(live),
    prefetch: (judgments) => {
      let pending = judgments;
      for (let round = 0; round < MAX_PREFETCH_ROUNDS && pending.length > 0; round += 1) {
        const questions: Questions = { commits: new Map(), ancestry: new Map() },
          probe = probeOver(asking(questions)),
          unfinished: ((probe: TaskGitProbe) => unknown)[] = [];
        for (const judgment of pending)
          try {
            judgment(probe);
          } catch (error) {
            if (!(error instanceof UnknownGitFact)) throw error;
            consumeKnownError(error);
            unfinished.push(judgment);
          }
        if (questions.commits.size === 0 && questions.ancestry.size === 0) return;
        answer(questions);
        pending = unfinished;
      }
    },
  };
}

function remember<T>(facts: Map<string, unknown>, factKey: string, read: () => T): T {
  if (facts.has(factKey)) return facts.get(factKey) as T;
  const value = read();
  facts.set(factKey, value);
  return value;
}

function groupBy<T>(values: readonly T[], keyOf: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const group = groups.get(keyOf(value));
    if (group) group.push(value);
    else groups.set(keyOf(value), [value]);
  }
  return groups;
}
