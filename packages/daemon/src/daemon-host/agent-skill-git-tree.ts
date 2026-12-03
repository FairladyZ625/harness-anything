import { realpathSync } from "node:fs";
import path from "node:path";
import { localGitObjectRefStore, localGitText } from "@harness-anything/storage";
import { makeGitReadinessSource } from "./process-port.ts";
import { remoteDefaultBranch } from "./schedule-occurrence-workspace.ts";

/**
 * A repository-owned skill directory read from the repository's Git tree. A headless center clones
 * with --no-checkout, so its work tree has no skills/ even though the commit it serves holds them.
 */
export interface AgentSkillGitTree {
  readonly repoRoot: string;
  readonly commit: string;
  /** POSIX path of the skill directory relative to repoRoot. */
  readonly path: string;
  /** Object id of the skill directory tree at that commit. */
  readonly tree: string;
}

interface AgentSkillGitTreeFile {
  /** POSIX path relative to the skill directory. */
  readonly relativePath: string;
  readonly bytes: Buffer;
}

type TreeEntry = { readonly mode: string; readonly type: string; readonly oid: string; readonly size: string };

const gitReadiness = makeGitReadinessSource();
const regularBlobModes = new Set(["100644", "100755"]);

type AgentSkillGitTreeLookup =
  | { readonly kind: "absent" }
  | { readonly kind: "manifest_missing"; readonly gitTree: AgentSkillGitTree }
  | { readonly kind: "found"; readonly gitTree: AgentSkillGitTree };

/**
 * Looks up a skill directory that the work tree does not hold. Only a directory inside repoRoot
 * qualifies: a candidate that resolves above the root, or a repository whose Git top level is not
 * repoRoot, is absent. A SKILL.md that is a symlink or any non-regular blob does not count.
 */
export function lookupAgentSkillGitTree(repoRoot: string, candidate: string): AgentSkillGitTreeLookup {
  const relative = path.relative(repoRoot, candidate);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
    return { kind: "absent" };
  const commit = servedCommit(repoRoot);
  if (commit === null) return { kind: "absent" };
  const treePath = relative.split(path.sep).join(path.posix.sep),
    directory = treeEntry(repoRoot, commit, treePath);
  if (directory?.type !== "tree") return { kind: "absent" };
  const gitTree = { repoRoot, commit, path: treePath, tree: directory.oid },
    manifest = treeEntry(repoRoot, directory.oid, "SKILL.md");
  return manifest?.type === "blob" && regularBlobModes.has(manifest.mode)
    ? { kind: "found", gitTree }
    : { kind: "manifest_missing", gitTree };
}

/**
 * Every file below a Git tree skill directory. A symlink or submodule entry is rejected rather than
 * followed: the tree cannot prove where it points, and the disk snapshot only admits contained targets.
 */
export function readAgentSkillGitTreeFiles(
  gitTree: AgentSkillGitTree,
  rejectEntry: (relativePath: string) => Error,
): readonly AgentSkillGitTreeFile[] {
  const entries = listTree(gitTree.repoRoot, gitTree.tree, { recursive: true }).map(({ name, entry }) => {
      if (entry.type !== "blob" || !regularBlobModes.has(entry.mode)) throw rejectEntry(name);
      return { target: name, oid: entry.oid, size: Number(entry.size) };
    }),
    bytesByTarget = localGitObjectRefStore.readPaths(gitTree.repoRoot, gitTree.tree, entries);
  return entries.map(({ target }) => ({ relativePath: target, bytes: bytesByTarget.get(target)! }));
}

// HEAD is the commit the center serves; an unborn HEAD falls back to the published default branch.
function servedCommit(repoRoot: string): string | null {
  const topLevel = gitRead(repoRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === null || realpathSync(topLevel) !== repoRoot) return null;
  const head = gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head) return head;
  const published = remoteDefaultBranch(repoRoot);
  return published && gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", `${published}^{commit}`]);
}

function treeEntry(repoRoot: string, treeish: string, target: string): TreeEntry | null {
  return listTree(repoRoot, treeish, { target }).find(({ name }) => name === target)?.entry ?? null;
}

function listTree(
  repoRoot: string,
  treeish: string,
  scope: { readonly recursive: true } | { readonly target: string },
): readonly { readonly name: string; readonly entry: TreeEntry }[] {
  const args = "target" in scope ? [treeish, "--", scope.target] : ["-r", treeish];
  return localGitText(repoRoot, "--literal-pathspecs", "ls-tree", "-l", "-z", ...args)
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t"),
        [mode = "", type = "", oid = "", size = ""] = record.slice(0, tab).trim().split(/\s+/u);
      return { name: record.slice(tab + 1), entry: { mode, type, oid, size } };
    });
}

function gitRead(repoRoot: string, args: readonly string[]): string | null {
  const result = gitReadiness.run(repoRoot, args);
  return result.ok && result.stdout ? result.stdout : null;
}
