// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentDeclarationV1 } from "@harness-anything/kernel";
import { prepareDispatchSkillSnapshot } from "../src/daemon-host/agent-skill-snapshot.ts";
import { mergeRepositorySkills, resolveAgentSkills } from "../src/daemon-host/agent-skills.ts";
import { resolveDispatchAgent } from "../src/daemon-host/runtime-spawn-agent.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const agent = {
  schema: "agent-declaration/v1",
  id: "portable-worker",
  name: "Portable Worker",
  instructions: "Do the work.",
  runtimes: [],
} satisfies AgentDeclarationV1;

function tempRepo(skillNames: readonly string[]): string {
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-agent-skills-")));
  for (const skill of skillNames) {
    mkdirSync(path.join(rootDir, "harness", "skills", skill), { recursive: true });
    writeFileSync(path.join(rootDir, "harness", "skills", skill, "SKILL.md"), `# ${skill}\n`);
  }
  return rootDir;
}

test("repository skills mount beside a portable Agent declaration", () => {
  const rootDir = tempRepo(["test-isolation"]);
  try {
    const resolved = resolveDispatchAgent(
      {
        rootDir,
        resolveAgent: () => agent,
        readSettings: () => ({ runtime: { agentSkills: ["skills/test-isolation"] } }),
      } as never,
      {} as never,
      rootDir,
      agent.id,
      undefined,
      undefined,
    );
    assert.deepEqual(
      resolved.resolvedSkills.map(({ id, skillFile }) => ({ id, skillFile })),
      [{ id: "test-isolation", skillFile: path.join(rootDir, "harness", "skills", "test-isolation", "SKILL.md") }],
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a repository skill with the Agent's own id does not duplicate the mount", () => {
  assert.deepEqual(
    mergeRepositorySkills(
      [{ id: "test-isolation", path: "skills/test-isolation" }],
      ["skills/test-isolation", "skills/repository-only"],
    ),
    [
      { id: "test-isolation", path: "skills/test-isolation" },
      { id: "repository-only", path: "skills/repository-only" },
    ],
  );
});

test("a stale declaration's missing skill names the Agent and the repair command", () => {
  const rootDir = tempRepo([]);
  try {
    assert.throws(
      () =>
        resolveDispatchAgent(
          {
            rootDir,
            resolveAgent: () => ({ ...agent, skills: [{ id: "test-isolation", path: "skills/test-isolation" }] }),
            readSettings: () => ({ runtime: { agentSkills: [] } }),
          } as never,
          {} as never,
          rootDir,
          agent.id,
          undefined,
          undefined,
        ),
      (error: unknown) =>
        (error as { code?: string; message?: string }).code === "agent_skill_not_found" &&
        /Agent portable-worker cannot dispatch/u.test(String((error as Error).message)) &&
        /ha agent install --source/u.test(String((error as Error).message)),
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a configured repository skill that is missing still fails the dispatch", () => {
  const rootDir = tempRepo([]);
  try {
    assert.throws(
      () =>
        resolveDispatchAgent(
          {
            rootDir,
            resolveAgent: () => agent,
            readSettings: () => ({ runtime: { agentSkills: ["skills/not-there"] } }),
          } as never,
          {} as never,
          rootDir,
          agent.id,
          undefined,
          undefined,
        ),
      (error: unknown) =>
        (error as { code?: string; message?: string }).code === "agent_skill_not_found" &&
        /skills\/not-there/u.test(String((error as Error).message)),
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

// A headless center clones with --no-checkout: the repository's Git tree holds skills/ while the
// work tree holds nothing but .git. Declarations name repository-root skills relative to the
// authored root (`../skills/<name>` from `<repo>/harness`).
const fixtureGitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: fixtureGitEnv }).trim();
}

function writeFixtureFile(target: string, content: string): void {
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** A committed source repository and a `git clone --no-checkout` of it. */
function noCheckoutCenter(): { readonly base: string; readonly source: string; readonly center: string } {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-agent-skills-tree-"))),
    source = path.join(base, "source"),
    center = path.join(base, "center");
  mkdirSync(source);
  git(source, "init", "--quiet", "-b", "main");
  writeFixtureFile(path.join(source, "skills", "codex-unattended-turn", "SKILL.md"), "# Unattended turn\n");
  writeFixtureFile(path.join(source, "skills", "codex-unattended-turn", "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
  chmodSync(path.join(source, "skills", "codex-unattended-turn", "scripts", "run.sh"), 0o755);
  writeFixtureFile(path.join(source, "skills", "codex-unattended-turn", "reference", "notes.md"), "notes\n");
  writeFixtureFile(path.join(source, "skills", "no-manifest", "README.md"), "no manifest\n");
  mkdirSync(path.join(source, "skills", "linked-manifest"), { recursive: true });
  symlinkSync("../codex-unattended-turn/SKILL.md", path.join(source, "skills", "linked-manifest", "SKILL.md"));
  writeFixtureFile(path.join(source, "skills", "linked-content", "SKILL.md"), "# Linked content\n");
  symlinkSync("SKILL.md", path.join(source, "skills", "linked-content", "alias.md"));
  writeFixtureFile(path.join(source, "skills", "plain-file"), "not a directory\n");
  writeFixtureFile(path.join(source, "outside-skill", "SKILL.md"), "# Outside\n");
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "skills");
  execFileSync("git", ["clone", "--quiet", "--no-checkout", source, center], { env: fixtureGitEnv });
  return { base, source, center };
}

function errorCode(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("a --no-checkout center resolves a repository-root skill from the Git tree", () => {
  const { base, source, center } = noCheckoutCenter();
  try {
    assert.equal(existsSync(path.join(center, "skills")), false, "the clone must not check out skills/");
    const [resolved] = resolveAgentSkills({
      rootDir: center,
      skills: [{ id: "codex-unattended-turn", path: "../skills/codex-unattended-turn" }],
    });
    assert.equal(resolved?.id, "codex-unattended-turn");
    assert.equal(resolved?.skillFile, path.join(center, "skills", "codex-unattended-turn", "SKILL.md"));
    assert.equal(resolved?.gitTree?.commit, git(center, "rev-parse", "HEAD"));
    assert.equal(resolved?.gitTree?.path, "skills/codex-unattended-turn");

    // The sealed snapshot reads the same bytes the checked-out source would give, so the digest a
    // center computes equals the one an edge with a full checkout computes.
    const fromTree = prepareDispatchSkillSnapshot({
        rootDir: center,
        cwd: center,
        runtimeSessionId: "rs-tree",
        skills: [resolved!],
      }),
      fromDisk = prepareDispatchSkillSnapshot({
        rootDir: source,
        cwd: source,
        runtimeSessionId: "rs-disk",
        skills: resolveAgentSkills({
          rootDir: source,
          skills: [{ id: "codex-unattended-turn", path: "../skills/codex-unattended-turn" }],
        }),
      });
    assert.deepEqual(fromTree.units[0]?.files.map(({ relativePath }) => relativePath).sort(), [
      "SKILL.md",
      "reference/notes.md",
      "scripts/run.sh",
    ]);
    assert.equal(fromTree.skillSnapshotDigest, fromDisk.skillSnapshotDigest);
    assert.equal(fromTree.skills[0]?.skillFile, path.join(fromTree.snapshotRoot, "codex-unattended-turn", "SKILL.md"));
    assert.equal(
      fromTree.sourceToSnapshotPath.get(path.join(center, "skills", "codex-unattended-turn", "scripts", "run.sh")),
      path.join(fromTree.snapshotRoot, "codex-unattended-turn", "scripts", "run.sh"),
    );
    assert.equal(
      fromTree.files.find(({ destPath }) => destPath.endsWith("SKILL.md"))?.bytes.toString("utf8"),
      "# Unattended turn\n",
    );
  } finally {
    removeTempRepository(base);
  }
});

test("a --no-checkout center falls back to the published default branch when HEAD is unborn", () => {
  const { base, source } = noCheckoutCenter(),
    center = path.join(base, "fetched-center");
  try {
    mkdirSync(center);
    git(center, "init", "--quiet", "-b", "main");
    git(center, "fetch", "--quiet", source, "+refs/heads/main:refs/remotes/origin/main");
    const [resolved] = resolveAgentSkills({
      rootDir: center,
      skills: [{ id: "codex-unattended-turn", path: "../skills/codex-unattended-turn" }],
    });
    assert.equal(resolved?.gitTree?.commit, git(source, "rev-parse", "HEAD"));
  } finally {
    removeTempRepository(base);
  }
});

test("Git tree fallback keeps the disk error codes and never leaves the repository root", () => {
  const { base, center } = noCheckoutCenter();
  try {
    const resolve = (id: string, skillPath: string) =>
      resolveAgentSkills({ rootDir: center, skills: [{ id, path: skillPath }] });
    assert.throws(() => resolve("no-manifest", "../skills/no-manifest"), errorCode("agent_skill_manifest_missing"));
    assert.throws(
      () => resolve("linked-manifest", "../skills/linked-manifest"),
      errorCode("agent_skill_manifest_missing"),
    );
    assert.throws(() => resolve("absent", "../skills/absent"), errorCode("agent_skill_not_found"));
    assert.throws(() => resolve("plain-file", "../skills/plain-file"), errorCode("agent_skill_not_found"));
    // `outside-skill/` exists at the tree root, but this path resolves above the repository root.
    assert.throws(() => resolve("outside-skill", "../../outside-skill"), errorCode("agent_skill_not_found"));
    // An absolute declaration names a host path, never a repository tree entry.
    assert.throws(
      () => resolve("codex-unattended-turn", path.join(center, "skills", "codex-unattended-turn")),
      errorCode("agent_skill_not_found"),
    );
    const [linkedContent] = resolve("linked-content", "../skills/linked-content");
    // A file blocking the path on disk is work-tree state; the committed tree does not override it.
    writeFileSync(path.join(center, "skills"), "blocking file\n");
    assert.throws(
      () => resolve("codex-unattended-turn", "../skills/codex-unattended-turn"),
      errorCode("agent_skill_not_found"),
    );
    assert.throws(
      () =>
        prepareDispatchSkillSnapshot({
          rootDir: center,
          cwd: center,
          runtimeSessionId: "rs-link",
          skills: [linkedContent!],
        }),
      errorCode("agent_skill_snapshot_invalid"),
    );
  } finally {
    removeTempRepository(base);
  }
});

test("a checked-out skill directory keeps disk priority over the Git tree", () => {
  const { base, center } = noCheckoutCenter();
  try {
    const skillDir = path.join(center, "skills", "codex-unattended-turn");
    writeFixtureFile(path.join(skillDir, "SKILL.md"), "# Local edit\n");
    const [resolved] = resolveAgentSkills({
      rootDir: center,
      skills: [{ id: "codex-unattended-turn", path: "../skills/codex-unattended-turn" }],
    });
    assert.deepEqual(resolved, {
      id: "codex-unattended-turn",
      sourceDir: realpathSync(skillDir),
      skillFile: path.join(realpathSync(skillDir), "SKILL.md"),
    });
    // A present directory without SKILL.md is judged on disk, not rescued by the committed tree.
    mkdirSync(path.join(center, "skills", "linked-content"), { recursive: true });
    assert.throws(
      () =>
        resolveAgentSkills({ rootDir: center, skills: [{ id: "linked-content", path: "../skills/linked-content" }] }),
      errorCode("agent_skill_manifest_missing"),
    );
  } finally {
    removeTempRepository(base);
  }
});
