// harness-test-tier: integration
import { after } from "node:test";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import assert from "node:assert/strict";

import { execFileSync, spawnSync } from "node:child_process";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";

import path from "node:path";

import { readDaemonPid } from "@harness-anything/daemon/internal/daemon-singleton";
import { sha256Bytes } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";

import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";

import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedTaskPlan as realizedPlan } from "../../../tools/fixtures/task-plan.mjs";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { daemonStopEvidence, waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

const realm = await spawnKeycloak();
after(() => realm.close());
for (const personId of ["owner", "reviewer"]) {
  await realm.control({ op: "account", personId });
  for (const resource of [
    "release-acc-chain",
    "release-acc-rework",
    "release-acc-artifacts",
    "release-acc-artifact-source",
    "release-acc-entity",
    "browser-e2e",
    "browser-write-first",
    "browser-write-second",
  ])
    await realm.control({
      op: "permit",
      personId,
      resource,
      actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), personId === "owner" ? "admin" : "maintainer"),
    });
}

/** Grant a runtime-created kind's four CRUD scopes to the fixture principals after acceptance. */
export async function grantArtifactKindScopes(resource: string, kindRef: string): Promise<void> {
  for (const personId of ["owner", "reviewer"])
    await realm.control({
      op: "permit",
      personId,
      resource,
      actions: ["import", "update", "archive", "delete"].map((action) => `${kindRef}/${action}`),
    });
}

const cli = path.resolve("packages/cli/src/index.ts"),
  daemonId = "release-acc-e2e";

/**
 * Release CLI black-box acceptance: every write goes through the real thin CLI against an isolated
 * daemon, with distinct authenticated principals (owner person, agent:release-worker executor,
 * agent:release-reviewer reviewer). Ledger reads only assert what the CLI already accepted.
 */

function initialize(root: string): void {
  cloneGoldenGitRepo(root, { variant: "basic" });
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n");
  git(root, "add", "harness/harness.yaml");
  git(root, "commit", "--quiet", "-m", "release acceptance fixture");
}

function git(root: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function gitBytes(root: string, ref: string): Buffer {
  return execFileSync("git", ["-C", root, "cat-file", "-p", ref], { maxBuffer: 64 * 1024 * 1024 });
}

function gitHasPath(root: string, ref: string): boolean {
  return spawnSync("git", ["-C", root, "cat-file", "-e", ref]).status === 0;
}

function environment(root: string, userRoot: string, actor?: string): NodeJS.ProcessEnv {
  const {
    HARNESS_ACTOR: _actor,
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repo,
    ...base
  } = process.env;
  return {
    ...base,
    HOME: path.join(root, ".home"),
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_DAEMON_USER_ROOT: userRoot,
    HARNESS_DAEMON_ID: daemonId,
    ...(actor ? { HARNESS_ACTOR: actor } : {}),
  };
}

async function startDaemon(root: string, userRoot: string): Promise<void> {
  const started = await runMaybe(root, userRoot, ["daemon", "start", "--service"]);
  if (started.status === 0) return;
  let receipt: Record<string, unknown>;
  try {
    receipt = JSON.parse(started.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(started.stderr || started.stdout);
  }
  if (receipt.code !== "daemon_starting") throw new Error(started.stderr || started.stdout);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if ((await runMaybe(root, userRoot, ["daemon", "status"])).status === 0) return;
  }
  throw new Error(String(receipt.nextAction));
}

async function run(
  root: string,
  userRoot: string,
  args: readonly string[],
  actor?: string,
): Promise<Record<string, unknown>> {
  const result = await runMaybe(root, userRoot, args, actor);
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function runMaybe(
  root: string,
  userRoot: string,
  args: readonly string[],
  actor?: string,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  realm.bind(userRoot);
  signInAt(userRoot, actor === "agent:release-reviewer" ? "reviewer" : "owner");
  const result = await runCliInProcessWithOptions({
    argv: ["--root", root, "--json", ...args],
    env: environment(root, userRoot, actor),
    replaceEnv: true,
  });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/**
 * Offline storage commands (backup/restore/events) parse the leading token positionally, so they run
 * with the repository as cwd instead of a --root flag.
 */
async function runOffline(root: string, userRoot: string, args: readonly string[]): Promise<Record<string, unknown>> {
  const result = await runCliInProcessWithOptions({
    argv: args,
    cwd: root,
    env: environment(root, userRoot),
    replaceEnv: true,
  });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function settle(root: string, userRoot: string, opId: string, actor?: string): Promise<Record<string, unknown>> {
  return run(
    root,
    userRoot,
    ["receipt", "show", opId, "--wait", "git_verified,worktree_visible", "--timeout-ms", "20000"],
    actor,
  );
}

function writeCloseout(root: string, packagePath: string, summary: string, risk = "None for the fixture."): void {
  const body =
      `# Closeout\n\n## Summary\n\n${summary}\n\n## Verification\n\nVerified through the real CLI.\n\n` +
      `## Residual Risk\n\n${risk}\n\n## Same Mechanism Elsewhere\n\nNot applicable to the release acceptance fixture.\n`,
    worktreesRoot = path.join(root, ".worktrees"),
    worktree = existsSync(worktreesRoot)
      ? readdirSync(worktreesRoot)
          .map((name) => path.join(worktreesRoot, name))
          .find((candidate) => existsSync(path.join(candidate, packagePath)))
      : undefined,
    closeoutRoots = [root, ...(worktree ? [worktree] : [])];
  for (const closeoutRoot of closeoutRoots) {
    const closeout = path.join(closeoutRoot, packagePath, "closeout.md");
    mkdirSync(path.dirname(closeout), { recursive: true });
    writeFileSync(closeout, body);
  }
}

function docStatusRows(receipt: Record<string, unknown>): ReadonlyArray<Record<string, unknown>> {
  const evidence = String(receipt.evidence ?? "");
  assert.ok(evidence.startsWith("doc-scan:"), `doc status must report its scan, saw ${evidence.slice(0, 120)}`);
  const scan = JSON.parse(evidence.slice("doc-scan:".length)) as {
    rows: ReadonlyArray<Record<string, unknown>>;
  };
  return scan.rows;
}

async function stopDaemon(root: string, userRoot: string): Promise<void> {
  if (!existsSync(userRoot)) return;
  const pid = readDaemonPid(userRoot, daemonId);
  if (pid === null) return;
  const stopped = await runMaybe(root, userRoot, ["daemon", "stop", "--daemon-id", daemonId]);
  await waitForDaemonProcessExit(pid, undefined, () => daemonStopEvidence(pid, userRoot, daemonId, stopped));
}

export {
  assert,
  execFileSync,
  spawnSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  removeTempRepository,
  statSync,
  writeFileSync,
  tmpdir,
  path,
  makeTaskEventReader,
  sha256Bytes,
  seedSettingsEvent,
  realizedPlan,
  cli,
  daemonId,
  initialize,
  git,
  gitBytes,
  gitHasPath,
  environment,
  startDaemon,
  stopDaemon,
  run,
  runMaybe,
  runOffline,
  settle,
  writeCloseout,
  docStatusRows,
};
