import { cli, git } from "./cli-process.fixture.mjs";
export { cli, builtCli, git, gitLedgerWriter } from "./cli-process.fixture.mjs";
import type { TestContext } from "node:test";
import { after } from "node:test";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes, readDaemonRegistry } from "@harness-anything/kernel";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { requestLocalDaemonJsonRpc } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { makeTaskEventReader, openPersistentWriterEpoch } from "@harness-anything/storage";
import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";
import { readDaemonPid } from "@harness-anything/daemon/internal/runtime";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { ownDaemonFixture, waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

const realm = await spawnKeycloak();
after(() => realm.close());
const scopes = effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin");
await realm.control({ op: "account", personId: "owner" });

async function authorize(userRoot: string, repoIds: readonly string[]): Promise<void> {
  realm.bind(userRoot);
  signInAt(userRoot, "owner");
  for (const resource of repoIds) await realm.control({ op: "permit", personId: "owner", resource, actions: scopes });
}

export async function setup(
  t: TestContext,
  sharedUserRoot?: string,
): Promise<{
  root: string;
  userRoot: string;
  alpha: string;
  beta: string;
}> {
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-w3-"));
  t.after(() => removeTempRepository(root));
  const alpha = path.join(root, "alpha"),
    beta = path.join(root, "beta"),
    userRoot = sharedUserRoot ?? path.join(root, "user");
  for (const repo of [alpha, beta]) initialize(repo);
  await authorize(userRoot, ["alpha", "beta"]);
  return { root, userRoot, alpha, beta };
}
export async function setupEmpty(
  t: TestContext,
  _repoId = "fresh",
  sharedUserRoot?: string,
): Promise<{ root: string; userRoot: string; repo: string }> {
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-w3-init-"));
  t.after(() => removeTempRepository(root));
  const repo = path.join(root, "repo"),
    userRoot = sharedUserRoot ?? path.join(root, "user");
  mkdirSync(repo);
  await authorize(userRoot, []);
  return { root, userRoot, repo };
}
/** Share only the resident service; every scenario still owns fresh repositories. */
export function residentCliFixture() {
  const parent = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-w3-resident-")),
    userRoot = path.join(parent, "user"),
    { HARNESS_ACTOR: _actor, ...env } = process.env;
  let pid: number | null = null;
  let scenario = 0;
  ownDaemonFixture({
    parent,
    userRoot,
    daemonId: "default",
    env: { ...env, HOME: path.join(parent, ".home"), HARNESS_DAEMON_USER_ROOT: userRoot },
  });
  const start = async () => {
    if (pid === null) {
      // Keep the daemon's cwd/HOME alive after individual repository roots are removed.
      assert.equal((await run(parent, userRoot, ["daemon", "start", "--service"])).ok, true);
      pid = readDaemonPid(userRoot, "default");
      assert.ok(pid, "the resident fixture must publish its pid");
    }
    assert.equal(readDaemonPid(userRoot, "default"), pid, "the resident fixture must keep its daemon");
  };
  return {
    setup: async (t: TestContext) => {
      const fixture = await setup(t, userRoot),
        repoId = `resident-${++scenario}`;
      await authorize(userRoot, [repoId]);
      await start();
      return { ...fixture, repoId };
    },
    setupEmpty: async (t: TestContext, repoId = "fresh") => {
      const fixture = await setupEmpty(t, repoId, userRoot);
      await start();
      return fixture;
    },
    release: async (root: string) => {
      const registry = readDaemonRegistry({ userRoot });
      for (const repo of [...registry.repos, ...registry.invalidRepos]) {
        if (repo.canonicalRoot === null || !isPathInside(root, repo.canonicalRoot)) continue;
        // The real unbind waits for closeCell before removing the registration. Its receipt
        // therefore precedes Windows directory removal, including reader-handle release.
        assert.equal((await run(repo.canonicalRoot, userRoot, ["repo", "unbind", repo.repoId])).ok, true);
      }
      assert.equal(readDaemonPid(userRoot, "default"), pid, "unbinding a scenario must preserve the service");
    },
  };
}

function isPathInside(root: string, candidate: string): boolean {
  const normalize = (value: string): string => {
    const resolved = existsSync(value) ? realpathSync.native(value) : path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const relative = path.relative(normalize(root), normalize(candidate));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function makeCanary(
  root: string,
  script = 'const { title } = JSON.parse(process.env.HA_PRESET_INPUT); console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [{ capabilityId: "policy:task-create/v1", payload: { taskId: "task-canary", title } }] }));\n',
  produces: readonly Record<string, string>[] = [{ id: "policy:task-create/v1", kind: "command", version: "1" }],
): string {
  const source = path.join(root, "user-canary");
  mkdirSync(path.join(source, "scripts"), { recursive: true });
  writeFileSync(
    path.join(source, "PRESET.md"),
    "---\nschema: preset-document/v1\ndescription: Daemon canary\nwhenToUse: Verify the typed process route.\n---\n# Canary\n",
  );
  writeFileSync(
    path.join(source, "preset.json"),
    JSON.stringify({
      schema: "preset-manifest/v3",
      id: "user-canary",
      title: "User Canary",
      vertical: "software/coding",
      version: "3.0.0",
      kind: "process-action",
      outputShape: "repository-diff",
      kernelVersionRange: { min: "1.0.0" },
      capabilityImports: [],
      entrypoints: {
        create: {
          type: "script",
          intent: "Create one task",
          inputs: [{ name: "title", type: "string", required: true }],
          requires: [],
          produces,
          sideEffects: [],
          command: "scripts/create.mjs",
        },
      },
      profiles: [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [],
        },
      ],
      defaultProfile: "baseline",
    }),
  );
  writeFileSync(path.join(source, "scripts/create.mjs"), script);
  return source;
}
export async function waitForRun(root: string, userRoot: string, runId: string, phase: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await requestLocalDaemonJsonRpc(
      root,
      "repo.preset.run.status",
      { repo: { repoId: "alpha" }, payload: { runId } },
      1_000,
      { userRoot },
    );
    if (status.phase === phase) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run ${runId} did not reach ${phase}`);
}
export function initialize(root: string): void {
  cloneGoldenGitRepo(root, { variant: "basic" });
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, ".gitignore"), ".home/\n", "utf8");
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `schema: harness-people/v1\npeople:\n  - personId: owner\n    displayName: Owner\n    primaryEmail: owner@example.test\n    roles: [owner]\n    credentials:\n      - kind: unix-socket-owner-boundary\n        issuer: host:${hostname()}\n        subject: ${process.getuid?.() ?? 0}\nroles:\n  - roleId: owner\n    commandClasses: [admin, repo-write, repo-read, arbiter]\n`,
    "utf8",
  );
  git(root, "add", ".gitignore", "harness/harness.yaml", "harness/people.yaml");
  git(root, "commit", "--quiet", "-m", "fixture");
}
export function median(values: readonly number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length / 2)]!;
}

export async function register(root: string, userRoot: string, repoId: string, entry = cli): Promise<void> {
  await authorize(userRoot, [repoId]);
  const stateRoot = path.join(userRoot, "fleet"),
    authority = openPersistentWriterEpoch({ stateRoot, holderId: "cli-fixture" });
  // The seed store holds this process's ledger connection open until drained; Windows teardown
  // cannot remove the temporary repository while it is open (nightly EPERM).
  let seeded: ReturnType<typeof seedSettingsEvent>;
  try {
    const lease = authority.acquire(repoId);
    seeded = seedSettingsEvent({
      rootDir: root,
      repoId,
      keepOpen: true,
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot,
        repoId,
        holderId: lease.holderId,
        epoch: lease.epoch,
      },
    });
  } finally {
    authority.close();
  }
  await seeded?.drain();

  assert.equal(
    (await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"], entry))
      .ok,
    true,
  );
}
export async function run(
  root: string,
  userRoot: string,
  args: readonly string[],
  entry = cli,
): Promise<Record<string, unknown>> {
  const result = await runMaybe(root, userRoot, args, entry);
  if (result.status !== 0) assert.fail(`${result.stderr}\n${JSON.stringify(result.receipt)}${daemonLogTail(userRoot)}`);
  return result.receipt;
}
// The human face of the same CLI: no --json, so the assertions read exactly what a person reads.
export async function runText(root: string, userRoot: string, args: readonly string[]): Promise<string> {
  const { HARNESS_ACTOR: _actor, ...baseEnv } = process.env;
  const result = await runCliInProcessWithOptions({
    argv: ["--root", root, ...args],
    env: {
      ...baseEnv,
      HOME: path.join(root, ".home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
    },
    replaceEnv: true,
  });
  assert.equal(result.status, 0, `${result.stderr}${daemonLogTail(userRoot)}`);
  return result.stdout;
}
// A failed command names the daemon log, and every test removes its fixture root on the way out.
function daemonLogTail(userRoot: string): string {
  const log = path.join(userRoot, "logs/daemon-default.log");
  if (!existsSync(log)) return "";
  return `\n${log} (last lines):\n${readFileSync(log, "utf8").trimEnd().split("\n").slice(-20).join("\n")}`;
}
// Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
export async function settleFollower(
  root: string,
  userRoot: string,
  receipt: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const settled = await run(root, userRoot, [
    "receipt",
    "show",
    String(receipt.opId),
    "--wait",
    "git_verified,worktree_visible",
    "--timeout-ms",
    "5000",
  ]);
  assert.equal((settled.wait as { state: string }).state, "satisfied", JSON.stringify(settled));
  assert.equal((settled.git as { state: string }).state, "verified");
  assert.equal((settled.worktree as { state: string }).state, "verified");
  return settled;
}
export async function runMaybe(
  root: string,
  userRoot: string,
  args: readonly string[],
  entry = cli,
): Promise<{ status: number | null; receipt: Record<string, unknown>; stderr: string }> {
  const { HARNESS_ACTOR: _actor, ...baseEnv } = process.env;
  const env = {
    ...baseEnv,
    HOME: path.join(root, ".home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_DAEMON_USER_ROOT: userRoot,
  };
  if (entry === cli) {
    const result = await runCliInProcessWithOptions({
      argv: ["--root", root, "--json", ...args],
      env,
      replaceEnv: true,
    });
    return {
      status: result.status,
      receipt: JSON.parse(result.stdout) as Record<string, unknown>,
      stderr: result.stderr,
    };
  }
  const result = spawnSync(process.execPath, [entry, "--root", root, "--json", ...args], {
    encoding: "utf8",
    env,
  });
  return {
    status: result.status,
    receipt: JSON.parse(result.stdout) as Record<string, unknown>,
    stderr: result.stderr,
  };
}
export function runNoop(root: string, userRoot: string, entry: string): { status: number | null } {
  const { HARNESS_ACTOR: _actor, ...baseEnv } = process.env;
  const result = spawnSync(process.execPath, [entry, "--root", root, "--help"], {
    stdio: "ignore",
    env: {
      ...baseEnv,
      HOME: path.join(root, ".home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
    },
  });
  return { status: result.status };
}
export function trackLedgerReaders() {
  const readers: Array<ReturnType<typeof makeTaskEventReader>> = [];
  return {
    open: (rootDir: string, repoId: string) => {
      const reader = makeTaskEventReader({ rootDir, repoId });
      readers.push(reader);
      return reader;
    },
    drain: async () => {
      await Promise.all(readers.map((reader) => reader.drain()));
    },
  };
}

export async function stop(root: string, userRoot: string, entry = cli): Promise<void> {
  const pid = readDaemonPid(userRoot, "default");
  if (pid === null) return;
  if (entry === cli) {
    await runCliInProcessWithOptions({
      argv: ["--root", root, "--json", "daemon", "stop", "--daemon-id", "default"],
      env: { ...process.env, HARNESS_DAEMON_USER_ROOT: userRoot },
      replaceEnv: true,
    });
  } else {
    spawnSync(process.execPath, [entry, "--root", root, "--json", "daemon", "stop", "--daemon-id", "default"], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_DAEMON_USER_ROOT: userRoot },
    });
  }
  await waitForDaemonProcessExit(pid);
}
