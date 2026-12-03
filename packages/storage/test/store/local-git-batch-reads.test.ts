// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { localGitObjectRefStore } from "../../src/store/local-version-control-system.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

/** main: base -> side-merge; branch `feature`: two commits merged with --no-ff; `stray` never merged. */
function repository(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-git-batch-reads-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  const commit = (file: string, text: string) => {
    writeFileSync(path.join(root, file), text);
    git(root, "add", "-A");
    git(root, "commit", "-qm", text);
    return git(root, "rev-parse", "HEAD");
  };
  const base = commit("a.txt", "base\n");
  git(root, "switch", "-qc", "feature");
  const first = commit("b.txt", "first\n");
  const head = commit("b.txt", "second\n");
  git(root, "switch", "-q", "main");
  commit("c.txt", "main moves\n");
  git(root, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");
  const merge = git(root, "rev-parse", "HEAD");
  git(root, "tag", "-a", "-m", "release", "v1", merge);
  git(root, "switch", "-qc", "stray", base);
  const stray = commit("d.txt", "stray\n");
  git(root, "switch", "-q", "main");
  return { root, base, first, head, merge, stray, tree: git(root, "rev-parse", `${merge}^{tree}`) };
}

test("batched commit resolution answers exactly what hasCommit answers for every revision shape", (t) => {
  const repo = repository(t),
    revisions = [
      repo.base,
      repo.merge,
      repo.stray,
      repo.tree,
      "0".repeat(40),
      repo.merge.slice(0, 12),
      "main",
      "refs/heads/main",
      "refs/heads/missing",
      "v1",
      `${repo.merge}^1`,
      `${repo.merge}^2`,
      `${repo.base}^2`,
      "HEAD~1",
    ],
    resolved = localGitObjectRefStore.resolveCommits(repo.root, revisions);
  for (const revision of revisions)
    assert.equal(
      resolved.get(revision) !== null,
      localGitObjectRefStore.hasCommit(repo.root, revision),
      `resolveCommits disagrees with hasCommit for ${revision}`,
    );
  assert.equal(resolved.get("v1"), repo.merge, "an annotated tag peels to its commit");
  assert.equal(resolved.get(`${repo.merge}^2`), repo.head);
  assert.throws(() => localGitObjectRefStore.resolveCommits(repo.root, ["main branch"]), TypeError);
  assert.equal(localGitObjectRefStore.resolveCommits(repo.root, []).size, 0);
});

test("batched ancestry and parent reads answer exactly what merge-base --is-ancestor answers", (t) => {
  const repo = repository(t),
    candidates = [repo.base, repo.first, repo.head, repo.merge, repo.stray];
  for (const descendant of ["main", repo.merge, repo.head, repo.stray]) {
    const reached = localGitObjectRefStore.ancestorsOf(repo.root, candidates, descendant);
    for (const candidate of candidates)
      assert.equal(
        reached.has(candidate),
        localGitObjectRefStore.isAncestor(repo.root, candidate, descendant),
        `ancestorsOf disagrees with isAncestor for ${candidate} -> ${descendant}`,
      );
  }
  assert.throws(
    () => localGitObjectRefStore.ancestorsOf(repo.root, ["0".repeat(40), repo.base], "main"),
    "an unknown candidate fails the batch so the caller asks pair by pair",
  );
  assert.throws(() => localGitObjectRefStore.ancestorsOf(repo.root, ["main"], repo.merge), TypeError);

  const parents = localGitObjectRefStore.commitParents(repo.root, [repo.merge, repo.base, repo.head]);
  assert.deepEqual(
    parents.get(repo.merge),
    git(repo.root, "rev-list", "--no-walk", "--parents", repo.merge).split(" ").slice(1),
  );
  assert.deepEqual(parents.get(repo.base), []);
  assert.deepEqual(parents.get(repo.head), [repo.first]);
  assert.throws(() => localGitObjectRefStore.commitParents(repo.root, ["main"]), TypeError);
});
