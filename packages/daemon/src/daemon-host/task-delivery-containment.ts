import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { localGitObjectRefStore } from "@harness-anything/storage";
import { runProcessText } from "./process-port.ts";

const gitQueryTimeoutMs = () => storageReadPolicy.defaultValue.deadlines.query;

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// The legacy tooling shard also appears in review proofs frozen before the split.
const toolingFacetPath = /^packages\/kernel\/src\/domain\/action-source-facets\/tools(?:--[a-z0-9_-]+)?\.json$/u;

function regularFileOrAbsent(rootDir: string, tree: string, target: string): boolean {
  const entry = runProcessText(
    "git",
    ["ls-tree", "-z", tree, "--", target],
    rootDir,
    undefined,
    gitQueryTimeoutMs(),
  ).trim();
  if (entry.length === 0) return true;
  const metadata = entry.split("\0", 1)[0]?.split("\t", 1)[0]?.split(" ");
  return metadata?.[1] === "blob" && metadata[0] === "100644";
}

function rebaseEquivalentTreesAllowed(rootDir: string, replayedTree: string, headTree: string): boolean {
  if (replayedTree === headTree) return true;
  const differingPaths = runProcessText(
    "git",
    ["diff", "--ignore-submodules=none", "--no-renames", "--name-only", "-z", replayedTree, headTree, "--"],
    rootDir,
    undefined,
    gitQueryTimeoutMs(),
  )
    .split("\0")
    .filter((target) => target.length > 0);
  return (
    differingPaths.length > 0 &&
    differingPaths.every(
      (target) =>
        (target === "package-lock.json" || toolingFacetPath.test(target)) &&
        regularFileOrAbsent(rootDir, replayedTree, target) &&
        regularFileOrAbsent(rootDir, headTree, target),
    )
  );
}

export type DeliveryContainment = "contained" | "missing" | "unavailable";

/** The commit facts a delivery judgment asks. Live Git by default; a read may answer from batched facts. */
export interface DeliveryCommitFacts {
  readonly hasCommit: (rootDir: string, revision: string) => boolean;
  readonly isAncestor: (rootDir: string, ancestor: string, descendant: string) => boolean;
}
const liveCommitFacts: DeliveryCommitFacts = localGitObjectRefStore;

/** A merge recorded by the delivery tool may sit on the target through its first parent only. */
export function verifiedDeliveryMergeOnTarget(
  rootDir: string,
  mergeSha: string,
  targetRef: string,
  facts: DeliveryCommitFacts = liveCommitFacts,
): boolean {
  if (!targetRef.startsWith("refs/") || !/^[0-9a-f]{40}$/u.test(mergeSha)) return false;
  const mergeRef = `refs/harness/delivery/merge/${mergeSha}`;
  const listed = localGitObjectRefStore.listRefs(rootDir, [mergeRef]).trim();
  if (listed !== `${mergeRef} ${mergeSha}`) return false;
  if (
    !facts.hasCommit(rootDir, `${mergeSha}^1`) ||
    !facts.hasCommit(rootDir, `${mergeSha}^2`) ||
    !facts.hasCommit(rootDir, targetRef)
  )
    return false;
  return (
    facts.isAncestor(rootDir, targetRef, `${mergeSha}^1`) &&
    !facts.isAncestor(rootDir, `${mergeSha}^2`, `${mergeSha}^1`)
  );
}

/** Prove that the frozen patch replay matches the annotated head except at explicit generated paths. */
export function rebaseEquivalentDelivery(
  rootDir: string,
  frozenBase: string,
  frozenCommit: string,
  rebasedBase: string,
  rebasedHead: string,
  facts: DeliveryCommitFacts = liveCommitFacts,
): boolean {
  if (
    !/^[0-9a-f]{40}$/u.test(frozenCommit) ||
    !/^[0-9a-f]{40}$/u.test(rebasedBase) ||
    !/^[0-9a-f]{40}$/u.test(rebasedHead) ||
    !facts.hasCommit(rootDir, frozenCommit) ||
    !facts.hasCommit(rootDir, rebasedBase) ||
    !facts.hasCommit(rootDir, rebasedHead) ||
    !facts.isAncestor(rootDir, rebasedBase, rebasedHead)
  )
    return false;
  try {
    // The proved target base is immutable. Comparing against it keeps older cuts reproducible
    // even if the target moves again between preflight and completion.
    const comparisonBase =
      frozenBase ||
      runProcessText(
        "git",
        ["merge-base", "--all", frozenCommit, rebasedBase],
        rootDir,
        undefined,
        gitQueryTimeoutMs(),
      ).trim();
    if (!/^[0-9a-f]{40}$/u.test(comparisonBase) || !facts.hasCommit(rootDir, comparisonBase)) return false;
    const replayedTree = runProcessText(
        "git",
        ["merge-tree", "--write-tree", "--merge-base", comparisonBase, rebasedBase, frozenCommit],
        rootDir,
        undefined,
        gitQueryTimeoutMs(),
      ).trim(),
      headTree = runProcessText(
        "git",
        ["rev-parse", `${rebasedHead}^{tree}`],
        rootDir,
        undefined,
        gitQueryTimeoutMs(),
      ).trim();
    return rebaseEquivalentTreesAllowed(rootDir, replayedTree, headTree);
  } catch {
    return false;
  }
}

/** Prove the submitted diff is present in the annotated commit without requiring shared ancestry. */
export function deliveryContainment(
  rootDir: string,
  baseline: string | null,
  deliveryCommit: string,
  mergeCommit: string,
  facts: DeliveryCommitFacts = liveCommitFacts,
): DeliveryContainment {
  if (facts.isAncestor(rootDir, deliveryCommit, mergeCommit)) return "contained";
  // The canonical empty tree is a valid `git diff` endpoint, but it is a tree object rather than
  // a commit, so `hasCommit` must not reject the baseline frozen for an unborn repository.
  if (baseline === null || (baseline !== EMPTY_TREE_SHA && !facts.hasCommit(rootDir, baseline))) return "unavailable";

  const changedPaths = runProcessText(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", baseline, deliveryCommit, "--"],
    rootDir,
    undefined,
    gitQueryTimeoutMs(),
  )
    .split("\0")
    .filter((target) => target.length > 0);
  // A pathless commit proves no delivered content; only the exact commit ancestry proves this cut.
  if (changedPaths.length === 0) return "missing";
  return localGitObjectRefStore.pathsMatch(rootDir, deliveryCommit, mergeCommit, changedPaths)
    ? "contained"
    : "missing";
}
