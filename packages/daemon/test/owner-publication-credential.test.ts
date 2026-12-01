// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readBeforeWriteQueue } from "../src/daemon-host/write-queue-external-reads.ts";
import type { RepoCellApiContext, RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const ownerBinding = {
  actor: { principal: { personId: "person-owner" }, executor: null },
  source: "local",
} satisfies RepoCellBinding;

test("an owner push publishes the pull request with the repository-bound credential", async (context) => {
  const fixture = ownerRepository(context, "owner-bound");
  const probed: string[] = [];
  let authorization = "";
  context.mock.method(globalThis, "fetch", async (_url: string | URL, options: RequestInit = {}) => {
    authorization = (options.headers as Record<string, string>).Authorization ?? "";
    const method = options.method ?? "GET";
    if (method === "GET" && !String(_url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if (method === "GET") return Response.json([]);
    return Response.json({
      number: 7,
      html_url: "https://github.com/acme/repo/pull/7",
      head: { sha: fixture.head },
    });
  });
  await withoutOperatorLogin(fixture.root, async () => {
    const publication = await readBeforeWriteQueue(
      ownerCell(fixture, {
        runtimeInstances: () => [
          { instanceId: "zeta-bound", enabled: true, hostingCredentialState: "configured" as const },
          { instanceId: "alpha-bound", enabled: true, hostingCredentialState: "configured" as const },
        ],
        prepareDaemonGitEnvironment: async (instanceId) => {
          probed.push(instanceId);
          return instanceId === "alpha-bound" ? { GH_TOKEN: "bound-publication-token" } : null;
        },
      }),
      { kind: "task-push", taskId: fixture.taskId },
      ownerBinding,
    );
    assert.ok(publication);
    const receipt = (await publication({ kind: "task-push", taskId: fixture.taskId }, ownerBinding)) as {
      readonly evidence: string;
    };
    assert.match(receipt.evidence, /Pull request: https:\/\/github.com\/acme\/repo\/pull\/7/u);
    assert.doesNotMatch(receipt.evidence, /bound-publication-token/u);
  });
  assert.deepEqual(probed, ["alpha-bound"]);
  assert.equal(authorization, "Bearer bound-publication-token");
});

test("an owner push without a daemon credential names the configuration command", async (context) => {
  const fixture = ownerRepository(context, "owner-missing");
  let called = false;
  context.mock.method(globalThis, "fetch", async () => {
    called = true;
    return Response.json({ default_branch: "main" });
  });
  await withoutOperatorLogin(fixture.root, async () => {
    const publication = await readBeforeWriteQueue(
      ownerCell(fixture, {}),
      { kind: "task-push", taskId: fixture.taskId },
      ownerBinding,
    );
    assert.ok(publication);
    await assert.rejects(
      () => publication({ kind: "task-push", taskId: fixture.taskId }, ownerBinding),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "runtime_credential_unavailable");
        assert.match(
          (error as Error).message,
          /ha runtime instance hosting-credential set <instance-id> --repo-id repo-owner --provider github/u,
        );
        return true;
      },
    );
  });
  assert.equal(called, false);
});

function ownerRepository(context: test.TestContext, slug: string) {
  const root = mkdtempSync(path.join(tmpdir(), `ha-${slug}-`)),
    bare = path.join(root, "remote.git"),
    canonical = path.join(root, "project"),
    taskId = "task_owner_push";
  context.after(() => removeTempRepository(root));
  git(root, "init", "--bare", bare);
  git(root, "init", "-q", "project");
  git(canonical, "config", "user.email", "push-test@example.invalid");
  git(canonical, "config", "user.name", "Push Test");
  writeFileSync(path.join(canonical, "README.md"), "fixture\n");
  git(canonical, "add", "README.md");
  git(canonical, "commit", "--quiet", "-m", "fixture");
  git(canonical, "remote", "add", "origin", bare);
  git(canonical, "push", "--quiet", "origin", "HEAD:main");
  git(canonical, "remote", "set-url", "origin", "https://github.com/acme/repo.git");
  git(canonical, "remote", "set-url", "--push", "origin", bare);
  const worktree = path.join(canonical, ".worktrees", taskId);
  git(canonical, "worktree", "add", "--quiet", worktree, "-b", taskId);
  writeFileSync(path.join(worktree, "change.txt"), "owner\n");
  git(worktree, "add", "change.txt");
  git(worktree, "commit", "--quiet", "-m", "feat: owner publication");
  return { root, canonical, taskId, head: git(worktree, "rev-parse", "HEAD").trim() };
}

function ownerCell(fixture: ReturnType<typeof ownerRepository>, input: object): RepoCellApiContext {
  const submission = {
    commitSha: fixture.head,
    completionClaim: "Owner publication.",
    verificationNotes: ["Targeted tests passed."],
    residualRisks: [],
    knownGaps: [],
    deliverables: [],
    outputs: [],
    changedFiles: ["change.txt"],
    completionContract: {},
  };
  return {
    rootDir: fixture.canonical,
    projection: {
      read: () => ({
        snapshot: {
          task: {
            taskId: fixture.taskId,
            iteration: 0,
            taskClass: "standard",
            presetSnapshotDigest: "digest",
            title: "Owner publication",
          },
          executions: [
            { schema: "execution/v1", executionId: "execution-owner", iteration: 0, state: "submitted", submission },
          ],
        },
      }),
      readPresetSnapshot: () => ({ snapshot: { profile: { outputShape: "repository-diff" } } }),
    },
    store: { readHead: () => ({ revision: 7 }) },
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
    withHumanSummary: (receipt: unknown) => receipt,
    input: { repoId: "repo-owner", ...input },
  } as unknown as RepoCellApiContext;
}

async function withoutOperatorLogin(root: string, run: () => Promise<void>): Promise<void> {
  const bin = path.join(root, "signed-out-gh");
  mkdirSync(bin);
  if (process.platform === "win32") writeFileSync(path.join(bin, "gh.cmd"), "@echo off\r\nexit /b 1\r\n");
  else writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const saved = {
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    PATH: process.env.PATH,
  };
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ""}`;
  try {
    await run();
  } finally {
    restoreEnv("GH_TOKEN", saved.GH_TOKEN);
    restoreEnv("GITHUB_TOKEN", saved.GITHUB_TOKEN);
    restoreEnv("PATH", saved.PATH);
  }
}

function restoreEnv(name: "GH_TOKEN" | "GITHUB_TOKEN" | "PATH", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}
