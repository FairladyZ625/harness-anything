// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentDeclarationV1,
  computeSkillSnapshotDigest,
  isSha256Digest,
  sha256Bytes,
  DEFAULT_AGENT_HOST_ACCESS,
  resolveAgentHostAccess,
} from "@harness-anything/kernel";
import {
  prepareDispatchSkillSnapshot,
  listLocalSkillSnapshotSessionIds,
  materializeDispatchSkillSnapshot,
  reclaimSessionSkillSnapshot,
} from "../src/daemon-host/agent-skill-snapshot.ts";
import { mergeRepositorySkills, resolveAgentSkills, readAgentSkillsGui } from "../src/daemon-host/agent-skills.ts";
import { resolveDispatchAgent } from "../src/daemon-host/runtime-spawn-agent.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { BuiltinPolicyAdapter } from "@harness-anything/authorization/builtin";
import { createRepoCellApi, repoCellSynchronousRead } from "../src/daemon-host/repo-cell-api.ts";
import { daemonReadRoutes } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  authenticateRuntimeExecutionCredential,
  issueRuntimeExecutionCredential,
  runtimeExecutionLifetimeMs,
} from "../src/daemon-host/runtime-execution-credential.ts";
import { requireExecutionRequestScope } from "../src/daemon-host/runtime-execution-scope.ts";
import {
  parseDaemonReadResponse,
  parseDaemonReadResult,
} from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { serializeAgentEntityCatalog } from "../src/daemon-host/protocol/agent-entity-contract.ts";
import { agentRolePrompt } from "../src/daemon-host/agent-role-prompts.ts";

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

describe("agent-skills-execution-scope", () => {
  const principal = () => ({
      personId: "person-skills",
      repoId: "repo-skills",
      runtimeSessionId: "runtime-skills",
      dispatchId: "dispatch-skills",
      taskId: "task-skills",
      executionId: "execution-skills",
      role: "implementation" as const,
      source: "local" as const,
      expiresAt: new Date(Date.now() + runtimeExecutionLifetimeMs - 1000).toISOString(),
    }),
    readOnlyPrincipal = () => ({ ...principal(), role: "read-only" as const, taskId: null, executionId: null }),
    repositoryParams = (p: ReturnType<typeof principal>, repoId = p.repoId) => ({
      repo: { repoId },
      payload: {},
    });

  test("a repository execution principal reads the skill catalog", () => {
    const p = principal();
    for (const role of ["implementation", "reviewer", "session"] as const)
      assert.doesNotThrow(
        () => requireExecutionRequestScope({ ...p, role }, "repo.agent.skills.list", repositoryParams(p)),
        role,
      );
  });

  test("the skill catalog stays scoped to the credential's repository", () => {
    const p = principal();
    assert.throws(() => requireExecutionRequestScope(p, "repo.agent.skills.list", repositoryParams(p, "repo-other")), {
      code: "execution_credential_rejected",
    });
  });

  test("a read-only dispatch cannot read the skill catalog", () => {
    const p = readOnlyPrincipal();
    assert.throws(() => requireExecutionRequestScope(p, "repo.agent.skills.list", repositoryParams(p)), {
      code: "execution_credential_rejected",
      message: /allowlisted ledger queries/u,
    });
  });

  test("opening one GUI read does not open the GUI read family", () => {
    const p = principal(),
      admitted = daemonReadRoutes
        .filter(({ method }) => {
          try {
            requireExecutionRequestScope(p, method, repositoryParams(p));
            return true;
          } catch {
            return false;
          }
        })
        .map(({ method }) => method);
    // The already-open repository reads are retained deliberately (including V2 dossier reads
    // promoted into daemonReadRoutes for the Living Dossier GUI tab, and task_c5938d66941e48971d1d112178's
    // task-artifact-read CLI repo-read route repo.tasks.submissionArtifacts.read); the skills catalog is the
    // only execution-scope addition. A new GUI read entering this list is a policy change, not an accident.
    assert.deepEqual(admitted.sort(), [
      "repo.agenda.read",
      "repo.agent.skills.list",
      "repo.agentRuntime.overview",
      "repo.dossier.context.read",
      "repo.dossier.read",
      "repo.dossier.status",
      "repo.entity.actions.explain",
      "repo.settings.read",
      "repo.task.dispatches",
      "repo.tasks.submissionArtifacts.read",
    ]);
  });

  test("a revoked execution credential is rejected before the skill catalog read", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-skill-execution-revoked-"));
    try {
      const provider = new BuiltinPolicyAdapter({ userRoot });
      provider.addUser({
        username: "owner",
        personId: "person-skills",
        email: "owner@example.invalid",
        displayName: "Owner",
        password: "fixture-password",
      });
      const localCenter = {
          provider,
          url: "builtin://local",
          realm: "local",
          clientId: "harness-center",
          accessToken: provider.issueCenterToken(),
        },
        p = principal(),
        noNetwork: typeof fetch = async () => {
          throw new Error("built-in execution credentials never call the network");
        },
        credential = await issueRuntimeExecutionCredential(localCenter, p, noNetwork);
      provider.removeSession(credential);
      let reachedCatalog = false;
      await assert.rejects(
        (async () => {
          const authenticated = await authenticateRuntimeExecutionCredential(localCenter, credential, noNetwork);
          reachedCatalog = true;
          requireExecutionRequestScope(authenticated, "repo.agent.skills.list", repositoryParams(authenticated));
        })(),
        { code: "execution_credential_rejected" },
      );
      assert.equal(reachedCatalog, false);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("the execution catalog keeps only project skills with repository-relative paths", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-skill-execution-catalog-")),
      rootDir = path.join(parent, "repo"),
      userHome = path.join(parent, "home"),
      userSkill = path.join(userHome, ".claude", "skills", "user-review"),
      projectSkill = path.join(rootDir, "harness", "skills", "repo-review");
    try {
      for (const skillDir of [userSkill, projectSkill]) {
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(path.join(skillDir, "SKILL.md"), `# ${path.basename(skillDir)}\n`);
      }
      const gui = readAgentSkillsGui(rootDir, { userHome }),
        execution = readAgentSkillsGui(rootDir, { userHome, projection: "execution" });
      assert.deepEqual(
        gui.skills.map(({ id, path: skillPath, source }) => ({ id, path: skillPath, source })),
        [
          { id: "repo-review", path: realpathSync(projectSkill), source: "project" },
          { id: "user-review", path: realpathSync(userSkill), source: "user" },
        ].sort((left, right) => left.id.localeCompare(right.id) || left.path.localeCompare(right.path)),
      );
      assert.deepEqual(execution.skills, [
        { id: "repo-review", path: "harness/skills/repo-review", source: "project" },
      ]);
      assert.equal(
        execution.skills.every(({ path: skillPath }) => !path.isAbsolute(skillPath)),
        true,
        "an execution catalog never carries a host path",
      );
    } finally {
      removeTempRepository(parent);
    }
  });

  test(
    "a linked project skill outside the repository is omitted from the execution catalog",
    { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false },
    () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-skill-execution-linked-")),
        rootDir = path.join(parent, "repo"),
        userHome = path.join(parent, "home"),
        outsideSkill = path.join(parent, "outside-skill"),
        outsideLink = path.join(rootDir, ".agents", "skills", "outside-skill");
      try {
        mkdirSync(outsideSkill, { recursive: true });
        writeFileSync(path.join(outsideSkill, "SKILL.md"), "# outside\n");
        mkdirSync(path.dirname(outsideLink), { recursive: true });
        symlinkSync(outsideSkill, outsideLink, "dir");
        const gui = readAgentSkillsGui(rootDir, { userHome }),
          execution = readAgentSkillsGui(rootDir, { userHome, projection: "execution" });
        assert.deepEqual(
          gui.skills.map(({ id, path: skillPath, source }) => ({ id, path: skillPath, source })),
          [{ id: "outside-skill", path: realpathSync(outsideSkill), source: "project" }],
        );
        assert.deepEqual(execution.skills, []);
      } finally {
        removeTempRepository(parent);
      }
    },
  );

  test("the repo cell applies the execution projection from the read binding", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-skill-execution-cell-")),
      skillDir = path.join(rootDir, "skills", "repo-review");
    try {
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(path.join(skillDir, "SKILL.md"), "# repo-review\n");
      const api = createRepoCellApi({
          state: "attached",
          rootDir,
          input: { repoId: "repo-skills" },
          extracted: {},
          dispatchRead: (
            handlers: Readonly<Record<string, (payload: unknown, binding?: unknown) => unknown>>,
            method: string,
            payload: unknown,
            binding?: unknown,
          ) => handlers[method]!(payload, binding),
        } as never),
        binding = { actor: { principal: { personId: "person-skills" }, executor: null }, source: "local" as const },
        gui = api[repoCellSynchronousRead]("repo.agent.skills.list", {}, binding),
        execution = api[repoCellSynchronousRead](
          "repo.agent.skills.list",
          {},
          {
            ...binding,
            executionPrincipal: principal(),
          },
        );
      assert.equal(gui.skills[0]?.path, realpathSync(skillDir));
      assert.deepEqual(execution.skills, [{ id: "repo-review", path: "skills/repo-review", source: "project" }]);
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("agent-skill-snapshot", () => {
  function scaffoldRepo(root: string): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: snapshot-unit\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
  }

  test("prepareDispatchSkillSnapshot reads only referenced skills and ignores unreferenced poison directories", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-skill-snapshot-unit-")),
      root = path.join(parent, "repo"),
      selectedDir = path.join(root, "harness", "skills", "selected"),
      unreferencedDir = path.join(parent, "external-home-skills", "broken-external");
    try {
      scaffoldRepo(root);
      mkdirSync(path.join(selectedDir, "scripts"), { recursive: true });
      writeFileSync(path.join(selectedDir, "SKILL.md"), "# Selected Skill\n");
      writeFileSync(path.join(selectedDir, "scripts", "helper.mjs"), "export const ok = true;\n");

      // An unreferenced directory with a broken symlink must never be scanned.
      mkdirSync(unreferencedDir, { recursive: true });
      symlinkSync(path.join(unreferencedDir, "does-not-exist"), path.join(unreferencedDir, "SKILL.md"));

      const prepared = prepareDispatchSkillSnapshot({
        rootDir: root,
        cwd: root,
        runtimeSessionId: "runtime_unit_1",
        skills: [{ id: "selected", sourceDir: selectedDir, skillFile: path.join(selectedDir, "SKILL.md") }],
      });
      assert.ok(isSha256Digest(prepared.skillSnapshotDigest));
      assert.equal(existsSync(prepared.snapshotRoot), false, "prepare step must not write to disk before fence check");

      materializeDispatchSkillSnapshot(prepared);
      assert.equal(existsSync(prepared.skills[0]!.skillFile), true);
      assert.equal(readFileSync(prepared.skills[0]!.skillFile, "utf8"), "# Selected Skill\n");
      assert.equal(
        readFileSync(path.join(prepared.skills[0]!.sourceDir, "scripts", "helper.mjs"), "utf8"),
        "export const ok = true;\n",
      );
      const manifest = JSON.parse(readFileSync(path.join(prepared.snapshotRoot, "manifest.json"), "utf8"));
      assert.equal(manifest.skillSnapshotDigest, prepared.skillSnapshotDigest);
      assert.equal(computeSkillSnapshotDigest(manifest.skills), manifest.skillSnapshotDigest);
      assert.deepEqual(manifest.skills[0].files[0], {
        relativePath: "SKILL.md",
        sha256: sha256Bytes(readFileSync(prepared.skills[0]!.skillFile)),
        byteLength: Buffer.byteLength("# Selected Skill\n"),
      });
      assert.deepEqual(listLocalSkillSnapshotSessionIds(root), ["runtime_unit_1"]);

      reclaimSessionSkillSnapshot(root, "runtime_unit_1", root);
      assert.equal(existsSync(prepared.snapshotRoot), false);
      assert.deepEqual(listLocalSkillSnapshotSessionIds(root), []);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("prepareDispatchSkillSnapshot fails closed on broken symlinks and directory symlink cycles", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-skill-snapshot-cycles-")),
      brokenDir = path.join(root, "harness", "skills", "broken"),
      cycleDir = path.join(root, "harness", "skills", "cycle");
    try {
      scaffoldRepo(root);
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(path.join(brokenDir, "SKILL.md"), "# Broken\n");
      symlinkSync("./missing-target.txt", path.join(brokenDir, "dangling.txt"));

      assert.throws(
        () =>
          prepareDispatchSkillSnapshot({
            rootDir: root,
            cwd: root,
            runtimeSessionId: "runtime_broken",
            skills: [{ id: "broken", sourceDir: brokenDir, skillFile: path.join(brokenDir, "SKILL.md") }],
          }),
        (error: unknown) => (error as { code?: string }).code === "agent_skill_snapshot_invalid",
      );

      mkdirSync(path.join(cycleDir, "nested"), { recursive: true });
      writeFileSync(path.join(cycleDir, "SKILL.md"), "# Cycle\n");
      symlinkSync("..", path.join(cycleDir, "nested", "loop"));

      assert.throws(
        () =>
          prepareDispatchSkillSnapshot({
            rootDir: root,
            cwd: root,
            runtimeSessionId: "runtime_cycle",
            skills: [{ id: "cycle", sourceDir: cycleDir, skillFile: path.join(cycleDir, "SKILL.md") }],
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "agent_skill_snapshot_invalid" &&
          /cycle/iu.test((error as Error).message),
      );
      assert.deepEqual(listLocalSkillSnapshotSessionIds(root), []);
    } finally {
      removeTempRepository(root);
    }
  });

  test("prepareDispatchSkillSnapshot limits links to the selected skill directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-skill-snapshot-contained-")),
      skillDir = path.join(root, "harness", "skills", "selected");
    try {
      scaffoldRepo(root);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(path.join(skillDir, "SKILL.md"), "# Selected Skill\n");
      writeFileSync(path.join(skillDir, "..", "reference.txt"), "fixture reference\n");
      symlinkSync("../reference.txt", path.join(skillDir, "reference.txt"));

      assert.throws(
        () =>
          prepareDispatchSkillSnapshot({
            rootDir: root,
            cwd: root,
            runtimeSessionId: "runtime_contained",
            skills: [{ id: "selected", sourceDir: skillDir, skillFile: path.join(skillDir, "SKILL.md") }],
          }),
        { code: "agent_skill_snapshot_invalid", message: /outside its directory/u },
      );
    } finally {
      removeTempRepository(root);
    }
  });

  test("linked worktree snapshots materialize inside worktree localRoot and prune empty runtime dirs on reclaim", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-skill-snapshot-wt-")),
      worktree = path.join(root, ".worktrees", "task_1"),
      skillDir = path.join(root, "harness", "skills", "wt-skill");
    try {
      scaffoldRepo(root);
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/task_1\n");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(path.join(skillDir, "SKILL.md"), "# Worktree Skill\n");

      const prepared = prepareDispatchSkillSnapshot({
        rootDir: root,
        cwd: worktree,
        runtimeSessionId: "runtime_wt_1",
        skills: [{ id: "wt-skill", sourceDir: skillDir, skillFile: path.join(skillDir, "SKILL.md") }],
      });
      assert.equal(
        prepared.skills[0]!.skillFile,
        path.join(worktree, ".harness", "runtime", "sealed-skills", "runtime_wt_1", "wt-skill", "SKILL.md"),
      );
      materializeDispatchSkillSnapshot(prepared);
      assert.equal(existsSync(prepared.skills[0]!.skillFile), true);

      reclaimSessionSkillSnapshot(root, "runtime_wt_1", worktree);
      assert.equal(existsSync(path.join(worktree, ".harness", "runtime")), false);
    } finally {
      removeTempRepository(root);
    }
  });
});

describe("agent-entity-read-forward-compat", () => {
  // The daemon added `hostAccess` / `hostAccessSource` in 9737f8f784. An already-running GUI
  // bundle carries the previous field list: the client-inbound read must ignore the additive
  // fields inside the current/previous protocol window, while the daemon exit and the write
  // serializer keep the exact shape.
  const futureAgentRow = {
    id: "terra",
    name: "Terra",
    runtimes: [{ type: "codex" }],
    instance: null,
    permissionMode: null,
    mcpPolicy: null,
    hostAccess: "operator",
    hostAccessSource: "default",
    role: "worker",
    layer: "user",
    retirement: null,
    futureOptionalField: { enabled: true },
  };
  const futureCatalog = { schema: "agent-entity-catalog/v1", ok: true, agents: [futureAgentRow] };

  test("client inbound ignores an additive Agent read field and logs it once", (t) => {
    const warn = t.mock.method(console, "warn", () => undefined),
      multiRowCatalog = {
        ...futureCatalog,
        agents: [futureAgentRow, { ...futureAgentRow, id: "luna", name: "Luna" }],
      },
      first = parseDaemonReadResponse("repo.agent.entities.list", multiRowCatalog),
      second = parseDaemonReadResponse("repo.agent.entities.list", multiRowCatalog);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(warn.mock.calls.length, 1, "the same ignored field is reported once, not on every poll");
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /futureOptionalField/u);
  });

  test("the daemon exit and the write serializer keep the closed Agent shape", () => {
    assert.throws(() => parseDaemonReadResult("repo.agent.entities.list", futureCatalog), /unknown; remove it/u);
    assert.throws(() => serializeAgentEntityCatalog(futureCatalog), /unknown; remove it/u);
  });

  test("client inbound still rejects a missing required Agent field", () => {
    const { name: _name, ...missingName } = futureAgentRow;
    assert.throws(
      () =>
        parseDaemonReadResponse("repo.agent.entities.list", {
          ...futureCatalog,
          agents: [missingName],
        }),
      /missing required field "name"/u,
    );
  });

  test("client inbound ignores unknown nested retirement fields within the same window", (t) => {
    t.mock.method(console, "warn", () => undefined);
    const parsed = parseDaemonReadResponse("repo.agent.entities.list", {
      ...futureCatalog,
      agents: [
        {
          ...futureAgentRow,
          retirement: { retiredAt: "2026-11-08T00:00:00.000Z", reason: "superseded", futureRetirementField: 1 },
        },
      ],
    });
    assert.equal(parsed.ok, true);
  });

  test("an additive secret-shaped field stays fatal even when its name is unknown", (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    assert.throws(
      () =>
        parseDaemonReadResponse("repo.agent.entities.list", {
          ...futureCatalog,
          agents: [{ ...futureAgentRow, access_token: "opaque" }],
        }),
      /forbidden credential-shaped key/u,
    );
    assert.equal(warn.mock.calls.length, 0, "a read that still fails must not claim the field was ignored");
  });

  test("the same client-inbound tolerance covers every read shape, not only Agent rows", (t) => {
    t.mock.method(console, "warn", () => undefined);
    const systemStatus = {
      schema: "gui-system-status/v1",
      ok: true,
      observedAt: "2026-11-08T00:00:00.000Z",
      daemon: {
        daemonId: "daemon-a",
        pid: 7,
        startedAt: "2026-11-08T00:00:00.000Z",
        protocolVersion: { major: 1, minor: 0 },
        uptimeMs: 1,
        endpoint: "/tmp/socket",
        build: { version: "0.1.0", commitSha: "c3a714be2e" },
        activeControl: null,
      },
      repos: [],
      futureOptionalField: true,
    };
    assert.throws(() => parseDaemonReadResult("daemon.gui.system.read", systemStatus), /futureOptionalField/u);
    assert.equal(parseDaemonReadResponse("daemon.gui.system.read", systemStatus).ok, true);
  });

  test("client inbound accepts previous-daemon Agent list and detail payloads without mcpPolicy while rejecting invalid values", (t) => {
    const warn = t.mock.method(console, "warn", () => undefined),
      { mcpPolicy: _omitRow, futureOptionalField: _omitRowFuture, ...previousAgentRow } = futureAgentRow,
      previousCatalog = { schema: "agent-entity-catalog/v1", ok: true, agents: [previousAgentRow] },
      previousDetail = {
        schema: "agent-entity-detail/v1",
        ok: true,
        agent: {
          id: "terra",
          name: "Terra",
          runtimes: [{ type: "codex" }],
          instance: null,
          permissionMode: null,
          hostAccess: "operator",
          hostAccessSource: "default",
          role: "worker",
          instructions: "Execute carefully.",
          skills: [],
          prompts: [],
          preset: null,
          revision: 1,
          retirement: null,
        },
      };

    assert.equal(parseDaemonReadResponse("repo.agent.entities.list", previousCatalog).ok, true);
    assert.equal(parseDaemonReadResponse("repo.agent.entity.read", previousDetail).ok, true);
    assert.equal(warn.mock.calls.length, 0);

    assert.throws(
      () =>
        parseDaemonReadResponse("repo.agent.entities.list", {
          ...previousCatalog,
          agents: [{ ...previousAgentRow, mcpPolicy: "always" }],
        }),
      /mcpPolicy must be null, disabled, or inherit/u,
    );
    assert.throws(
      () =>
        parseDaemonReadResponse("repo.agent.entity.read", {
          ...previousDetail,
          agent: { ...previousDetail.agent, mcpPolicy: 123 },
        }),
      /mcpPolicy must be null, disabled, or inherit/u,
    );
  });
});

describe("agent-host-access-default-source", () => {
  test("the undeclared hostAccess default resolves from the single Kernel constant", () => {
    assert.equal(DEFAULT_AGENT_HOST_ACCESS, "operator");
    assert.deepEqual(resolveAgentHostAccess(undefined), {
      hostAccess: "operator",
      hostAccessSource: "default",
    });
    for (const hostAccess of ["isolated", "operator", "bypass"] as const) {
      assert.deepEqual(resolveAgentHostAccess(hostAccess), { hostAccess, hostAccessSource: "declared" });
    }
    assert.match(agentRolePrompt(undefined), /Host access: operator/u);
  });
});
