// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cloneGoldenGitRepo } from "./fixtures/golden-ledger.ts";
import { reviewDigest, submissionDigest } from "@harness-anything/kernel";

const helper = fileURLToPath(new URL("./pr-merge.mjs", import.meta.url));

function run(command, args, { cwd, env, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    ...(process.platform === "win32" && command === "gh" ? { shell: true } : {}),
  });
  if (!allowFailure && result.status !== 0) {
    assert.fail(`${command} ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
  }
  return result;
}

function git(cwd, ...args) {
  // The task-bound git wrapper on a worker's PATH refuses the fixture's pushes to main.
  return run("git", args, { cwd, env: { ...process.env, HARNESS_TASK_BOUND: "" } }).stdout.trim();
}

function makeFakeGh(root) {
  const bin = path.join(root, "bin"),
    gh = path.join(bin, "gh"),
    script = `import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
const args = process.argv.slice(2);
const statePath = process.env.PR_STATE_PATH;
const store = JSON.parse(readFileSync(statePath, "utf8"));
const dataFor = (number) => store.prs ? store.prs[String(number)] : store;
const save = () => writeFileSync(statePath, JSON.stringify(store));
if (process.env.EVENT_LOG_PATH && (args[0] === "pr" && args[1] !== "view")) {
  appendFileSync(process.env.EVENT_LOG_PATH, JSON.stringify(["gh", ...args]) + "\\n");
}
if (args[0] === "pr" && args[1] === "view") {
  const data = dataFor(args[2]);
  // GitHub answers UNKNOWN while it computes mergeability; later reads settle.
  if (Array.isArray(data.mergeableSequence) && data.mergeableSequence.length) {
    data.mergeable = data.mergeableSequence.shift();
    save();
  }
  if (Array.isArray(data.stateSequence) && data.stateSequence.length) {
    data.state = data.stateSequence.shift();
    save();
  }
  process.stdout.write(JSON.stringify(data));
} else if (args[0] === "pr" && args[1] === "checks") {
  dataFor(args[2]);
  if (!args.includes("--required")) process.exit(3);
  process.stdout.write("required-checks pass\\n");
} else if (args[0] === "pr" && args[1] === "edit") {
  const data = dataFor(args[2]);
  if (data.failEdit || process.env.GH_FAIL_EDIT_PR === String(data.number)) {
    process.stderr.write("simulated gh pr edit failure\\n");
    process.exit(1);
  }
  const baseIdx = args.indexOf("--base");
  if (baseIdx === -1 || !args[baseIdx + 1]) process.exit(5);
  data.baseRefName = args[baseIdx + 1];
  if (Array.isArray(data.postEditMergeableSequence)) {
    data.mergeableSequence = [...data.postEditMergeableSequence];
  }
  save();
  process.stdout.write(\`Edited PR #\${data.number} base to \${data.baseRefName}\\n\`);
} else if (args[0] === "pr" && args[1] === "merge") {
  const data = dataFor(args[2]);
  const expected = ["--auto", "--merge", "--match-head-commit", data.headRefOid];
  if (!expected.every((token) => args.includes(token))) process.exit(4);
  const willMerge = !(Array.isArray(data.stateSequence) && data.stateSequence.length > 0);
  data.state = willMerge ? "MERGED" : "OPEN";
  if (willMerge && data.mergeIntoRemote) {
    const tmp = mkdtempSync(path.join(tmpdir(), "fake-gh-merge-"));
    try {
      const gitEnv = { ...process.env, HARNESS_TASK_BOUND: "" };
      const runGit = (cwd, gitArgs) => {
        const res = spawnSync(process.env.REAL_GIT || "git", gitArgs, { cwd, env: gitEnv, encoding: "utf8" });
        if (res.status !== 0) throw new Error(res.stderr || res.stdout);
        return res.stdout.trim();
      };
      runGit(tmp, ["clone", "--branch", data.baseRefName, data.mergeIntoRemote, "repo"]);
      const repo = path.join(tmp, "repo");
      runGit(repo, ["config", "user.name", "Fake GitHub"]);
      runGit(repo, ["config", "user.email", "fake-gh@example.test"]);
      runGit(repo, ["fetch", "origin", data.headRefName]);
      runGit(repo, ["merge", "--no-ff", "-m", \`Merge PR #\${data.number}\`, data.headRefOid]);
      const oid = runGit(repo, ["rev-parse", "HEAD"]);
      runGit(repo, ["push", "origin", data.baseRefName]);
      data.mergeCommit = { oid };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    data.mergeCommit = data.mergeCommit ?? { oid: "b".repeat(40) };
  }
  save();
  process.stdout.write("queued by fake gh\\n");
} else {
  process.stderr.write(\`unexpected gh args: \${args.join(" ")}\\n\`);
  process.exit(2);
}
`;
  mkdirSync(bin);
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "gh.mjs"), script, "utf8");
    writeFileSync(
      path.join(bin, "gh.cmd"),
      `@echo off\r\n"${process.execPath}" "%~dp0gh.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      "utf8",
    );
    return bin;
  }
  writeFileSync(gh, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(gh, 0o755);
  return bin;
}

function makeFakeHa(bin) {
  const script = `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "task" && args[1] === "annotate") {
  if (process.env.HA_ANNOTATE_LOG_PATH) {
    appendFileSync(process.env.HA_ANNOTATE_LOG_PATH, JSON.stringify(args) + "\\n");
  }
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}
const state = JSON.parse(readFileSync(process.env.HA_STATE_PATH, "utf8"));
if (args[0] !== "task" || args[1] !== "show" || !args[2] || args[3] !== "--json") {
  process.stderr.write(\`unexpected ha args: \${args.join(" ")}\\n\`);
  process.exit(2);
}

const showLog = process.env.HA_SHOW_LOG_PATH;
if (showLog) {
  appendFileSync(showLog, args.join(" ") + "\\n");
  const shown = readFileSync(showLog, "utf8").trim().split("\\n").length;
  const failFrom = Number(process.env.HA_FAIL_SHOW_FROM ?? "0");
  if (failFrom > 0 && shown >= failFrom) {
    process.stderr.write("Error: daemon is starting; waited 21s (repo 5/23: canonical)\\n");
    process.exit(1);
  }
}

if (state.fail) {
  process.stderr.write("Error: daemon socket not found; is the harness daemon running?\\n");
  process.exit(1);
}

const receipt = state.receipts ? state.receipts[args[2]] : state.receipt;
if (!receipt) {
  process.stderr.write(\`Error: task \${args[2]} not found in fake ha state\\n\`);
  process.exit(1);
}

process.stdout.write(
  JSON.stringify({
    schema: "command-receipt/v2",
    ok: true,
    command: "task-show",
    outcome: "applied",
    opId: \`read:\${args[2]}\`,
    evidence: JSON.stringify(receipt),
  }),
);
`;
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "ha.mjs"), script, "utf8");
    writeFileSync(
      path.join(bin, "ha.cmd"),
      `@echo off\r\n"${process.execPath}" "%~dp0ha.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      "utf8",
    );
    return;
  }
  const ha = path.join(bin, "ha");
  writeFileSync(ha, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(ha, 0o755);
}

function makeFakeNpm(bin) {
  const script = `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const packageName = args.at(-1);
appendFileSync(process.env.BUILD_LOG_PATH, packageName + "\\n");
if (packageName === process.env.BUILD_FAIL_PACKAGE) {
  process.stderr.write("simulated build failure\\n");
  process.exit(1);
}
`;
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "npm.mjs"), script, "utf8");
    writeFileSync(
      path.join(bin, "npm.cmd"),
      `@echo off\r\n"${process.execPath}" "%~dp0npm.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      "utf8",
    );
    return;
  }
  const npm = path.join(bin, "npm");
  writeFileSync(npm, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(npm, 0o755);
}

// A git shim that refuses `pull`: the helper must synchronize through the remote-tracking ref
// instead of the repository-wide .git/FETCH_HEAD that a concurrent fetch rewrites (#4048).
function makeFakeGit(bin, { rejectPull = false } = {}) {
  const script = `import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (${rejectPull ? "true" : "false"} && args[0] === "pull") {
  process.stderr.write("git pull must not be used: .git/FETCH_HEAD is shared\\n");
  process.exit(9);
}
if (process.env.EVENT_LOG_PATH && args[0] === "push" && args.includes("--delete")) {
  appendFileSync(process.env.EVENT_LOG_PATH, JSON.stringify(["git", ...args]) + "\\n");
}
const result = spawnSync(process.env.REAL_GIT, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`;
  if (process.platform === "win32") {
    writeFileSync(path.join(bin, "git.mjs"), script, "utf8");
    writeFileSync(
      path.join(bin, "git.cmd"),
      `@echo off\r\n"${process.execPath}" "%~dp0git.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      "utf8",
    );
    return;
  }
  const gitPath = path.join(bin, "git");
  writeFileSync(gitPath, `#!/usr/bin/env node\n${script}`, "utf8");
  chmodSync(gitPath, 0o755);
}

// Resolve the real binary behind any PATH shim, so the fixture's git shim can delegate to it
// instead of resolving `git` through a PATH that still contains the shim's own directory.
function resolveRealGit() {
  const execPath = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
  return path.join(execPath, process.platform === "win32" ? "git.exe" : "git");
}

// haState shapes the fake `ha` fixture: { fail: true } answers every task-show with an
// unreachable-daemon exit, { receipt: <task-show evidence payload> } answers with that payload.
// A fake ha always shadows any real one so tests never reach the production daemon.
const defaultPrMergeTemplate = (() => {
  let cached = null;
  return () => {
    if (cached) return cached;
    const tplRoot = mkdtempSync(path.join(tmpdir(), "pr-merge-tpl-"));
    process.once("exit", () => rmSync(tplRoot, { recursive: true, force: true }));
    const remote = path.join(tplRoot, "origin.git"),
      seed = path.join(tplRoot, "seed"),
      main = path.join(tplRoot, "main"),
      branch = "codex/pr-123";
    git(tplRoot, "init", "--bare", "--initial-branch=main", remote);
    cloneGoldenGitRepo(seed, { variant: "basic" });
    writeFileSync(path.join(seed, "base.txt"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "base");
    const baseSha = git(seed, "rev-parse", "HEAD");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-u", "origin", "main");
    git(tplRoot, "clone", remote, main);
    git(main, "config", "user.name", "PR Merge Test");
    git(main, "config", "user.email", "pr-merge@example.test");
    git(seed, "checkout", "-b", branch);
    writeFileSync(path.join(seed, "feature.txt"), "feature\n");
    git(seed, "add", "feature.txt");
    git(seed, "commit", "-m", "feature");
    const headRefOid = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-u", "origin", branch);
    git(seed, "checkout", "main");
    writeFileSync(path.join(seed, "base.txt"), "base\nupstream\n");
    git(seed, "add", "base.txt");
    git(seed, "commit", "-m", "upstream");
    const upstreamHead = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "origin", "main");
    git(main, "fetch", "origin", branch);
    git(main, "branch", branch, `origin/${branch}`);
    cached = { tplRoot, baseSha, headRefOid, upstreamHead };
    return cached;
  };
})();

function fixture(
  t,
  {
    branch = "codex/pr-123",
    haState = { fail: true },
    rejectPull = false,
    logGit = false,
    duplicateBlocks = false,
    nearbyContextChange = false,
    workspaceLinks = false,
    featureContent = "feature\n",
  } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "pr-merge-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const main = path.join(root, "main");
  const prWorktree = path.join(root, "pr-worktree");
  const statePath = path.join(root, "pr-state.json");
  const haStatePath = path.join(root, "ha-state.json");
  const buildLogPath = path.join(root, "build.log");

  let baseSha, headRefOid, upstreamHead;
  const isDefaultTemplate =
    branch === "codex/pr-123" &&
    !duplicateBlocks &&
    !nearbyContextChange &&
    !workspaceLinks &&
    featureContent === "feature\n";
  if (isDefaultTemplate) {
    const tpl = defaultPrMergeTemplate();
    cpSync(path.join(tpl.tplRoot, "origin.git"), remote, { recursive: true });
    cpSync(path.join(tpl.tplRoot, "seed"), seed, { recursive: true });
    cpSync(path.join(tpl.tplRoot, "main"), main, { recursive: true });
    git(seed, "remote", "set-url", "origin", remote);
    git(main, "remote", "set-url", "origin", remote);
    ({ baseSha, headRefOid, upstreamHead } = tpl);
  } else {
    git(root, "init", "--bare", "--initial-branch=main", remote);
    cloneGoldenGitRepo(seed, { variant: "basic" });
    writeFileSync(path.join(seed, "base.txt"), "base\n");
    if (nearbyContextChange)
      writeFileSync(path.join(seed, "shared.txt"), Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join(""));
    if (workspaceLinks) {
      writeFileSync(path.join(seed, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
      for (const packageName of ["daemon", "cli"]) {
        mkdirSync(path.join(seed, "packages", packageName), { recursive: true });
        writeFileSync(
          path.join(seed, "packages", packageName, "package.json"),
          JSON.stringify({ name: `@harness-anything/${packageName}` }),
        );
      }
    }
    if (duplicateBlocks) {
      const block = [
        "// repeated policy block",
        ...Array.from({ length: 8 }, (_, index) => `// padding ${index}`),
        "enabled: false;",
        ...Array.from({ length: 4 }, (_, index) => `// tail ${index}`),
        "// end repeated policy block",
      ].join("\n");
      writeFileSync(path.join(seed, "policy.js"), `${block}\n\n${block}\n`);
    }
    git(seed, "add", ".");
    git(seed, "commit", "-m", "base");
    baseSha = git(seed, "rev-parse", "HEAD");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-u", "origin", "main");
    git(root, "clone", remote, main);
    git(main, "config", "user.name", "PR Merge Test");
    git(main, "config", "user.email", "pr-merge@example.test");

    git(seed, "checkout", "-b", branch);
    if (duplicateBlocks) {
      const policyPath = path.join(seed, "policy.js"),
        policy = readFileSync(policyPath, "utf8");
      writeFileSync(policyPath, policy.replace("enabled: false;", "enabled: true;"));
      git(seed, "add", "policy.js");
    } else if (nearbyContextChange) {
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
      lines[10] = "reviewed change\n";
      writeFileSync(path.join(seed, "shared.txt"), lines.join(""));
      git(seed, "add", "shared.txt");
    } else {
      writeFileSync(path.join(seed, "feature.txt"), featureContent);
      git(seed, "add", "feature.txt");
    }
    git(seed, "commit", "-m", "feature");
    headRefOid = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-u", "origin", branch);
    git(seed, "checkout", "main");
    writeFileSync(path.join(seed, "base.txt"), "base\nupstream\n");
    if (nearbyContextChange) {
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
      lines[12] = "independent main change\n";
      writeFileSync(path.join(seed, "shared.txt"), lines.join(""));
      git(seed, "add", "shared.txt");
    }
    git(seed, "add", "base.txt");
    git(seed, "commit", "-m", "upstream");
    upstreamHead = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "origin", "main");

    git(main, "fetch", "origin", branch);
    git(main, "branch", branch, `origin/${branch}`);
  }
  git(main, "worktree", "add", prWorktree, branch);
  writeFileSync(
    statePath,
    JSON.stringify({
      number: 123,
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefName: branch,
      headRefOid,
      isCrossRepository: false,
      mergeable: "MERGEABLE",
      url: "https://example.test/pull/123",
    }),
  );
  // A factory receives the fixture's PR head: the frozen delivery commit of a task PR normally *is*
  // that head, and a receipt whose commitSha differs models a branch that moved after submit.
  writeFileSync(haStatePath, JSON.stringify(typeof haState === "function" ? haState(headRefOid) : haState));

  const fakeBin = makeFakeGh(root);
  makeFakeHa(fakeBin);
  makeFakeNpm(fakeBin);
  if (rejectPull || logGit) makeFakeGit(fakeBin, { rejectPull });
  const env = {
    ...process.env,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    PR_STATE_PATH: statePath,
    HA_STATE_PATH: haStatePath,
    HA_SHOW_LOG_PATH: path.join(root, "show.log"),
    BUILD_LOG_PATH: buildLogPath,
    HA_ANNOTATE_LOG_PATH: path.join(root, "annotate.log"),
    ...(logGit ? { EVENT_LOG_PATH: path.join(root, "event.log") } : {}),
    REAL_GIT: resolveRealGit(),
    HARNESS_TASK_BOUND: "",
    HARNESS_ACTOR: "",
    HARNESS_CANONICAL_ROOT: "",
  };
  return {
    env,
    headRefOid,
    main,
    prWorktree,
    remote,
    seed,
    statePath,
    baseSha,
    upstreamHead,
    buildLogPath,
    annotateLogPath: path.join(root, "annotate.log"),
    eventLogPath: path.join(root, "event.log"),
  };
}

function addSecondPr(setup) {
  git(setup.seed, "checkout", "-b", "codex/pr-124", setup.upstreamHead);
  writeFileSync(path.join(setup.seed, "second-feature.txt"), "second feature\n");
  git(setup.seed, "add", "second-feature.txt");
  git(setup.seed, "commit", "-m", "second feature");
  const secondHead = git(setup.seed, "rev-parse", "HEAD");
  git(setup.seed, "push", "-u", "origin", "codex/pr-124");
  git(setup.main, "fetch", "origin", "codex/pr-124");
  git(setup.main, "branch", "codex/pr-124", "origin/codex/pr-124");
  const secondPrWorktree = path.join(path.dirname(setup.prWorktree), "pr-worktree-124");
  git(setup.main, "worktree", "add", secondPrWorktree, "codex/pr-124");
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(
    setup.statePath,
    JSON.stringify({
      prs: {
        123: state,
        124: {
          number: 124,
          state: "OPEN",
          isDraft: false,
          baseRefName: "main",
          headRefName: "codex/pr-124",
          headRefOid: secondHead,
          isCrossRepository: false,
          mergeable: "MERGEABLE",
          url: "https://example.test/pull/124",
        },
      },
    }),
  );
  return secondPrWorktree;
}

test("merges, cleans the PR branch and worktree, and fast-forwards local main", (t) => {
  const setup = fixture(t);
  const initialHead = git(setup.main, "rev-parse", "HEAD");
  assert.notEqual(initialHead, setup.upstreamHead);

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(result.stdout, /required-checks pass/u);
  assert.match(result.stdout, /Local main synchronized/u);
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
  assert.equal(git(setup.main, "branch", "--show-current"), "main");
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(git(setup.main, "branch", "--list", "codex/pr-123"), "");
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", "refs/heads/codex/pr-123"), "");
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.deepEqual(readFileSync(setup.buildLogPath, "utf8").trim().split("\n"), [
    "@harness-anything/daemon",
    "@harness-anything/cli",
  ]);
});

test("checks workspace links before rebuilding runtime packages", (t) => {
  if (process.platform === "win32") t.skip("requires POSIX file-symbolic-link semantics");
  const setup = fixture(t, { workspaceLinks: true }),
    external = mkdtempSync(path.join(tmpdir(), "pr-merge-external-workspace-"));
  mkdirSync(path.join(setup.main, "node_modules", "@harness-anything"), { recursive: true });
  symlinkSync(external, path.join(setup.main, "node_modules", "@harness-anything", "daemon"));
  t.after(() => rmSync(external, { recursive: true, force: true }));

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /workspace link for @harness-anything\/daemon points outside the repository/u);
  assert.match(result.stderr, /ln -sfn .*packages\/daemon/u);
  assert.equal(existsSync(setup.buildLogPath), false, "runtime builds must not start after the integrity failure");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("enqueues the PR and waits for the queue to report a merge", (t) => {
  const setup = fixture(t);
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  // Preflight reads once; the first post-enqueue read remains OPEN and the second reaches MERGED.
  state.stateSequence = ["OPEN", "OPEN", "MERGED"];
  writeFileSync(setup.statePath, JSON.stringify(state));
  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: { ...setup.env, PR_MERGE_WAIT_MS: "1", PR_MERGE_MAX_POLLS: "3" },
  });

  assert.match(result.stdout, /queued by fake gh/u);
  assert.match(result.stdout, /Waiting for PR #123 to merge/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
});

test("enqueues every requested PR before waiting for the first merge", (t) => {
  const setup = fixture(t),
    secondPrWorktree = addSecondPr(setup);

  const result = run(process.execPath, [helper, "123", "124"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  const firstQueued = result.stdout.indexOf("PR #123 was added to the GitHub merge queue"),
    secondQueued = result.stdout.indexOf("PR #124 was added to the GitHub merge queue"),
    firstFinalized = result.stdout.indexOf("Finalizing PR #123");
  assert.ok(firstQueued >= 0);
  assert.ok(secondQueued > firstQueued);
  assert.ok(firstFinalized > secondQueued, "all PRs must be enqueued before post-merge cleanup begins");
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  assert.equal(state.prs[123].state, "MERGED");
  assert.equal(state.prs[124].state, "MERGED");
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(existsSync(secondPrWorktree), false);
});

test("continues later PR bookkeeping when an earlier queue entry leaves the queue", (t) => {
  const setup = fixture(t),
    secondPrWorktree = addSecondPr(setup),
    state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  // The first read is the preflight snapshot; the queue then reports CLOSED on its first wait.
  state.prs[123].stateSequence = ["OPEN", "CLOSED"];
  writeFileSync(setup.statePath, JSON.stringify(state));

  const result = run(process.execPath, [helper, "123", "124"], {
    cwd: setup.main,
    env: { ...setup.env, PR_MERGE_WAIT_MS: "1", PR_MERGE_MAX_POLLS: "1" },
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /PR #123 was not merged/u);
  assert.match(result.stderr, /left the merge queue with state=CLOSED/u);
  assert.match(result.stdout, /Finalizing PR #124/u);
  const finalState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  assert.equal(finalState.prs[123].state, "CLOSED");
  assert.equal(finalState.prs[124].state, "MERGED");
  assert.equal(existsSync(secondPrWorktree), false);
  assert.equal(git(setup.main, "branch", "--list", "codex/pr-124"), "");
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", "refs/heads/codex/pr-124"), "");
});

test("synchronizes local main without git pull's shared FETCH_HEAD", (t) => {
  // #4048: `git pull` reads .git/FETCH_HEAD after its own fetch, and any concurrent fetch in the
  // repository rewrites that shared file. The helper must fetch into the remote-tracking ref and
  // merge that ref instead.
  const setup = fixture(t, { rejectPull: true });

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Local main synchronized/u);
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("reports which runtime package failed after local main synchronization", (t) => {
  const setup = fixture(t);
  setup.env.BUILD_FAIL_PACKAGE = "@harness-anything/cli";

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Building @harness-anything\/cli after synchronizing local main failed/u);
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
  assert.deepEqual(readFileSync(setup.buildLogPath, "utf8").trim().split("\n"), [
    "@harness-anything/daemon",
    "@harness-anything/cli",
  ]);
});

test("waits while GitHub is still computing mergeability, then merges", (t) => {
  const setup = fixture(t);
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...state, mergeableSequence: ["UNKNOWN", "MERGEABLE"] }));

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
});

test("refuses a dirty main before merge or cleanup", (t) => {
  const setup = fixture(t);
  writeFileSync(path.join(setup.main, "base.txt"), "do not discard\n");
  const initialHead = git(setup.main, "rev-parse", "HEAD");

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /main worktree is dirty/u);
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.prWorktree), true);
  assert.notEqual(git(setup.main, "ls-remote", "--heads", "origin", "refs/heads/codex/pr-123"), "");
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
});

test("untracked files in main do not block merge or fast-forward", (t) => {
  const setup = fixture(t);
  writeFileSync(path.join(setup.main, "untracked.txt"), "keep me\n");
  const initialHead = git(setup.main, "rev-parse", "HEAD");
  assert.notEqual(initialHead, setup.upstreamHead);

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(result.stdout, /Local main synchronized/u);
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
  assert.equal(readFileSync(path.join(setup.main, "untracked.txt"), "utf8"), "keep me\n");
  assert.equal(existsSync(setup.prWorktree), false);
});

test("untracked files in the PR worktree pass preflight; the worktree removal is reported unfinished", (t) => {
  const setup = fixture(t);
  writeFileSync(path.join(setup.prWorktree, "scratch.txt"), "keep me\n");

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  // The merge already happened, so the independent cleanup steps still run; only the worktree and
  // its checked-out branch stay, and the report names them with the command that finishes them.
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PR #123 is MERGED; 1 post-merge step\(s\) did not finish/u);
  assert.match(result.stderr, /remove the local worktree and branch for codex\/pr-123/u);
  assert.match(result.stderr, /finish with: git worktree remove .*pr-worktree/u);
  assert.doesNotMatch(result.stderr, /refusing to merge/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(existsSync(setup.prWorktree), true);
  assert.equal(readFileSync(path.join(setup.prWorktree, "scratch.txt"), "utf8"), "keep me\n");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", "refs/heads/codex/pr-123"), "");
});

test("the main synchronization refuses when an incoming commit collides with an untracked file", (t) => {
  const setup = fixture(t);
  writeFileSync(path.join(setup.seed, "colliding.txt"), "from upstream\n");
  git(setup.seed, "add", "colliding.txt");
  git(setup.seed, "commit", "-m", "add colliding.txt");
  const collisionHead = git(setup.seed, "rev-parse", "HEAD");
  git(setup.seed, "push", "origin", "main");
  writeFileSync(path.join(setup.main, "colliding.txt"), "keep me\n");

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /colliding\.txt/u);
  assert.match(result.stderr, /synchronize local main/u);
  assert.match(result.stderr, /rebuild the runtime packages: skipped/u);
  assert.doesNotMatch(result.stderr, /refusing to merge/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(readFileSync(path.join(setup.main, "colliding.txt"), "utf8"), "keep me\n");
  assert.notEqual(git(setup.main, "rev-parse", "HEAD"), collisionHead);
  assert.equal(existsSync(setup.buildLogPath), false, "a stale main is never rebuilt");
});

test("a remote deletion failure is reported while the independent cleanup and sync still run", async (t) => {
  for (const absent of [true, false]) {
    await t.test(absent ? "branch disappears after probe" : "remote deletion fails", (t) => {
      const setup = fixture(t);
      const receiver = path.join(path.dirname(setup.remote), "receive.mjs");
      const receiveScript = absent
        ? `const deletion = spawnSync("git", ["--git-dir", remote, "update-ref", "-d", "refs/heads/codex/pr-123"]);
if (deletion.status !== 0) process.exit(deletion.status ?? 1);
const result = spawnSync("git", ["receive-pack", remote], { stdio: "inherit" });
process.exit(result.status ?? 1);`
        : `process.stderr.write("remote deletion denied\\n");
process.exit(1);`;
      // Change the ref when receive-pack starts, after ls-remote has advertised it.
      writeFileSync(
        receiver,
        `import { spawnSync } from "node:child_process";
const remote = process.argv[2];
${receiveScript}
`,
      );
      git(setup.main, "config", "remote.origin.receivepack", `"${process.execPath}" "${receiver}"`);
      const result = run(process.execPath, [helper, "123"], {
        cwd: setup.main,
        env: setup.env,
        allowFailure: true,
      });
      assert.equal(result.status, absent ? 0 : 1, result.stderr);
      assert.equal(existsSync(setup.prWorktree), false);
      assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
      assert.equal(git(setup.main, "branch", "--list", "codex/pr-123"), "");
      assert.match(result.stdout, /Local main synchronized/u);
      if (absent) assert.doesNotMatch(result.stderr, /remote branch/u);
      else {
        assert.match(result.stderr, /PR #123 is MERGED; 1 post-merge step\(s\) did not finish/u);
        assert.match(result.stderr, /delete remote branch origin\/codex\/pr-123: git push origin --delete/u);
        assert.match(result.stderr, /remote deletion denied/u);
      }
    });
  }
});

const TASK_BRANCH = "task_9c0333244c936a312f0c6d4713";

// The task-show evidence always carries the whole lifecycle snapshot (taskShowFromProjection spreads
// read.snapshot into the payload); fixtures mirror that shape so the guard sees realistic receipts.
function snapshotArrays(extra = {}) {
  return {
    executions: [],
    reviews: [],
    consents: [],
    gateWitnesses: [],
    ...extra,
  };
}

function consentMissingHaState() {
  return {
    receipt: {
      revision: 1,
      task: { status: "in_review", taskId: TASK_BRANCH, iteration: 0, completionGateIds: [] },
      ...snapshotArrays(),
      completionBlocker: { code: "consent_missing", gate: "consent" },
      completionNext: {
        action: `ha task review-consent ${TASK_BRANCH} --execution-id exe_test --review-id review_test`,
        reason: "The owner's verdict accepts the latest approved review, pinned to its reviewed content.",
        authority: "person_zeyu",
        readCut: { revision: 1, iteration: 0, executionId: "exe_test" },
      },
    },
  };
}

// A historical task-show receipt retains the retired CI gate in its frozen declaration. Its
// completion judgment is delivery_missing until merge: the ledger decides review and consent, and
// the merge gate only reads that `completionBlocker` (never the arrays below). The digests use the
// kernel helpers so the fixture matches the facts production consumes.
function reviewChainWithDeliveryBlockerHaState({
  taskId = TASK_BRANCH,
  consented = true,
  closeoutOverrides,
  commitSha = `5a1f${"0".repeat(36)}`,
  productionBaseSha,
} = {}) {
  const submission = {
      commitSha,
      completionClaim: "Delivered the guarded merge path.",
      deliverables: ["tools/pr-merge.mjs"],
      outputs: [],
      verificationNotes: ["node --test tools/pr-merge.test.mjs"],
      knownGaps: [],
      residualRisks: [],
      ...(productionBaseSha
        ? {
            productionDelta: {
              baseSha: productionBaseSha,
              added: 1,
              deleted: 0,
              changed: [],
              unclassified: [],
            },
          }
        : {}),
      completionContract: {
        gates: [
          {
            gateId: "ci",
            appliesTo: "code",
            witness: {
              adapterId: "github-actions",
              adapterOptions: {
                workflows: ["rewrite-ci"],
                branch: "main",
                event: "push",
                coverage: "exact",
                selection: "newest",
              },
            },
          },
        ],
      },
    },
    execution = {
      schema: "execution/v1",
      executionId: "exe_cut",
      taskId,
      nodeId: "implementation",
      iteration: 0,
      state: "submitted",
      actor: { principal: { personId: "person_zeyu" }, executor: null },
      claimedAt: "2026-10-05T08:00:00.000Z",
      submittedAt: "2026-10-05T09:00:00.000Z",
      closedAt: null,
      submission,
    },
    review = {
      schema: "review/v1",
      reviewId: "rev_approved",
      taskId,
      executionId: "exe_cut",
      verdict: "approved",
      actor: { principal: { personId: "person_reviewer" }, executor: { id: "agent_reviewer" } },
      capabilityRef: "task.review",
      reason: "Delivery verified against the task contract.",
      evidenceChecked: ["closeout.md"],
      commitSha: submission.commitSha,
      iteration: 0,
      contentDigest: `sha256:${"ab".repeat(32)}`,
      submissionDigest: submissionDigest(submission),
      reviewedAt: "2026-10-05T10:00:00.000Z",
    },
    consent = {
      schema: "review-consent/v1",
      consentId: "consent_owner",
      taskId,
      executionId: "exe_cut",
      reviewId: "rev_approved",
      reviewDigest: reviewDigest(review),
      contentDigest: review.contentDigest,
      // A stale pin names a superseded cut: the owner consented, then the worker re-submitted.
      submissionDigest: submissionDigest(submission),
      actor: { principal: { personId: "person_zeyu" }, executor: null },
      source: { channel: "cli" },
      consentedAt: "2026-10-05T11:00:00.000Z",
    };
  return {
    receipt: {
      revision: 7,
      task: {
        taskId,
        status: "in_review",
        currentNode: "review",
        iteration: 0,
        completionGateIds: ["ci"],
        ...(closeoutOverrides ? { closeoutOverrides } : {}),
      },
      ...snapshotArrays({
        executions: [execution],
        reviews: closeoutOverrides?.review === false ? [] : [review],
        consents: consented ? [consent] : [],
      }),
      completionBlocker: { code: "delivery_missing", gate: "delivery" },
      completionNext: {
        action: "ha task complete task",
        reason: "Confirm the delivery is merged to the configured target branch.",
        authority: "person_zeyu",
        readCut: { revision: 7, iteration: 0, executionId: "exe_cut" },
      },
    },
  };
}

test("refuses a task PR the ledger's completion judgment places on consent", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH, haState: consentMissingHaState() });
  const initialHead = git(setup.main, "rev-parse", "HEAD");

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  // The gate prints the ledger's remediation verbatim; it derives no command of its own.
  assert.match(result.stderr, new RegExp(`ha task review-consent ${TASK_BRANCH}`, "u"));
  assert.match(result.stderr, /blocked from completion by consent_missing \(gate=consent\)/u);
  assert.match(result.stderr, /refusing to merge/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.notEqual(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${TASK_BRANCH}`), "");
  assert.equal(existsSync(setup.prWorktree), true);
});

test("merges a consented task PR with a historical CI gate declaration and delivery_missing blocker", (t) => {
  // CH4 keeps frozen CI gates readable as retired history; completion now waits for merge evidence.
  // The merge command reads the ledger's delivery blocker before it creates that evidence.
  // The frozen delivery commit is the PR head, so the merge commit will contain it by ancestry.
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: (head) => reviewChainWithDeliveryBlockerHaState({ commitSha: head }),
  });

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(
    result.stdout,
    new RegExp(`Task ${TASK_BRANCH} passed the completion check .*blocker=delivery_missing`, "u"),
  );
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
  assert.equal(existsSync(setup.prWorktree), false);
});

test("merges a delivery-only task PR whose projected submission digest drifted from the review pin", (t) => {
  // #4412: the projection re-derives a submission digest that no longer matches the digest the
  // review and consent pinned, so a local review/consent re-derivation filtered every review out
  // and refused an already approved + consented cut. The ledger's own completionBlocker says only
  // delivery is missing; that single judgment is what the merge gate must follow.
  const setup = fixture(t, {
      branch: TASK_BRANCH,
      haState: (head) => {
        const state = reviewChainWithDeliveryBlockerHaState({ commitSha: head }),
          receipt = state.receipt,
          execution = receipt.executions[0],
          pinnedDigest = submissionDigest(execution.submission);
        execution.submission.artifacts = [
          {
            path: "harness/tasks/task/evidence.md",
            revision: 2,
            blobSha256: "a".repeat(64),
          },
        ];
        assert.notEqual(
          submissionDigest(execution.submission),
          pinnedDigest,
          "the projection must re-derive a digest that disagrees with the review pin",
        );
        assert.notEqual(receipt.reviews[0].submissionDigest, submissionDigest(execution.submission));
        assert.equal(receipt.completionBlocker.gate, "delivery");
        return state;
      },
    }),
    result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Task ${TASK_BRANCH} passed the completion check`, "u"));
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
});

test("refuses a task PR whose rebased head is not the frozen delivery commit", (t) => {
  // #4127: the owner consented a cut frozen at ae7ba2d5, then the branch was rebased to 242617be.
  // The gate judged only the ledger's consent, merged the new head, and completion then found the
  // merge commit could not contain the frozen cut (delivery_missing) after the merge was final.
  // The head is the merge commit's second parent, so merging it must be the frozen cut itself.
  const reviewedCommit = `ae7ba2d5${"0".repeat(32)}`;
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: () => reviewChainWithDeliveryBlockerHaState({ commitSha: reviewedCommit }),
  });
  const initialHead = git(setup.main, "rev-parse", "HEAD");
  assert.notEqual(setup.headRefOid, reviewedCommit);

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`froze its delivery at ${reviewedCommit}`, "u"));
  assert.match(result.stderr, new RegExp(`PR #123 head is ${setup.headRefOid}`, "u"));
  assert.match(result.stderr, new RegExp(`ha task submit ${TASK_BRANCH} --amend`, "u"));
  assert.match(result.stderr, /--as-owner/u);
  assert.match(result.stderr, /Refusing to merge\./u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.prWorktree), true);
  assert.notEqual(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${TASK_BRANCH}`), "");
});

for (const scenario of [
  { name: "independent main changes", options: {} },
  { name: "main changes inside patch context", options: { nearbyContextChange: true } },
  { name: "meaningful trailing whitespace", options: { featureContent: "a markdown hard break  \n" } },
]) {
  test(`merges and records an equivalent rebase with ${scenario.name}`, (t) => {
    const setup = fixture(t, { branch: TASK_BRANCH, ...scenario.options }),
      reviewedCommit = setup.headRefOid;
    git(setup.prWorktree, "fetch", "origin");
    git(setup.prWorktree, "rebase", "origin/main");
    const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
    git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
    const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
    writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
    writeFileSync(
      setup.env.HA_STATE_PATH,
      JSON.stringify(
        reviewChainWithDeliveryBlockerHaState({
          commitSha: reviewedCommit,
          productionBaseSha: setup.baseSha,
        }),
      ),
    );

    const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /accepted a rebase-equivalent delivery patch/u);
    const annotations = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n");
    assert.equal(annotations.length, 2);
    assert.match(
      annotations[0],
      new RegExp(`rebase-equivalent:${reviewedCommit}->${rebasedHead}:base=${setup.upstreamHead}`, "u"),
    );
    assert.match(annotations[1], /merge_commit_sha:b{40}/u);
    assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  });
}

test("refuses a rebased task PR when whitespace changes reviewed content", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  // Stable patch-id strips this whitespace, although it changes the delivered text.
  writeFileSync(path.join(setup.prWorktree, "feature.txt"), "fea ture\n");
  git(setup.prWorktree, "add", "feature.txt");
  git(setup.prWorktree, "commit", "--amend", "--no-edit");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );
  const initialHead = git(setup.main, "rev-parse", "HEAD"),
    result = run(process.execPath, [helper, "123"], {
      cwd: setup.main,
      env: setup.env,
      allowFailure: true,
    });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`froze its delivery at ${reviewedCommit}`, "u"));
  assert.match(result.stderr, /Re-freeze the cut at the PR head/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.annotateLogPath), false);
});

test("merges a rebase with whitelisted lockfile and tooling facet differences", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  writeFileSync(path.join(setup.prWorktree, "package-lock.json"), '{"lockfileVersion":3}\n');
  const facetPath = path.join(setup.prWorktree, "packages/kernel/src/domain/action-source-facets/tools--pr-merge.json");
  mkdirSync(path.dirname(facetPath), { recursive: true });
  writeFileSync(facetPath, '{"sources":{}}\n');
  git(
    setup.prWorktree,
    "add",
    "package-lock.json",
    "packages/kernel/src/domain/action-source-facets/tools--pr-merge.json",
  );
  git(setup.prWorktree, "commit", "--amend", "--no-edit");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /accepted a rebase-equivalent delivery patch/u);
  const annotation = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n")[0];
  assert.match(
    annotation,
    new RegExp(`rebase-equivalent:${reviewedCommit}->${rebasedHead}:base=${setup.upstreamHead}`, "u"),
  );
});

test("proves a merge-main synchronization against the PR target base", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  writeFileSync(path.join(setup.seed, "upstream.txt"), "main advanced\n");
  git(setup.seed, "add", "upstream.txt");
  git(setup.seed, "commit", "-m", "advance main");
  git(setup.seed, "push", "origin", "main");
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "merge", "--no-ff", "-m", "merge main into delivery", "origin/main");
  const mergedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: mergedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /accepted a rebase-equivalent delivery patch/u);
  const annotations = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n");
  assert.match(annotations[0], new RegExp(`rebase-equivalent:${reviewedCommit}->${mergedHead}:base=`, "u"));
});

test("refuses a rebased task PR with a code edit even when a whitelisted lockfile also differs", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  writeFileSync(path.join(setup.prWorktree, "package-lock.json"), '{"lockfileVersion":3}\n');
  const hiddenTestPath = path.join(setup.prWorktree, "tools", "hidden-change.test.mjs");
  mkdirSync(path.dirname(hiddenTestPath), { recursive: true });
  writeFileSync(hiddenTestPath, "test('hidden change', () => {});\n");
  git(setup.prWorktree, "add", "package-lock.json", "tools/hidden-change.test.mjs");
  git(setup.prWorktree, "commit", "--amend", "--no-edit");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );
  const originalMain = git(setup.main, "rev-parse", "HEAD"),
    result = run(process.execPath, [helper, "123"], {
      cwd: setup.main,
      env: setup.env,
      allowFailure: true,
    });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Refusing to merge/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), originalMain);
  assert.equal(existsSync(setup.annotateLogPath), false);
});

test("derives the frozen comparison base for a legacy cut without baseline metadata", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
      }),
    ),
  );

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /accepted a rebase-equivalent delivery patch/u);
});

test("refuses a rebased task PR when a duplicate code block changed instead", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH, duplicateBlocks: true }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  const policyPath = path.join(setup.prWorktree, "policy.js"),
    lines = readFileSync(policyPath, "utf8").split("\n"),
    enabledLines = lines.flatMap((line, index) => (line.startsWith("enabled: ") ? [index] : []));
  assert.equal(enabledLines.length, 2);
  lines[enabledLines[0]] = "enabled: false;";
  lines[enabledLines[1]] = "enabled: true;";
  writeFileSync(policyPath, lines.join("\n"));
  git(setup.prWorktree, "add", "policy.js");
  git(setup.prWorktree, "commit", "--amend", "--no-edit");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );
  const initialHead = git(setup.main, "rev-parse", "HEAD"),
    result = run(process.execPath, [helper, "123"], {
      cwd: setup.main,
      env: setup.env,
      allowFailure: true,
    });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`froze its delivery at ${reviewedCommit}`, "u"));
  assert.match(result.stderr, /Re-freeze the cut at the PR head/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.annotateLogPath), false);
});

test("refuses a rebased task PR when conflict resolution changes the reviewed patch", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH }),
    reviewedCommit = setup.headRefOid;
  git(setup.prWorktree, "fetch", "origin");
  git(setup.prWorktree, "rebase", "origin/main");
  writeFileSync(path.join(setup.prWorktree, "feature.txt"), "feature resolved differently\n");
  git(setup.prWorktree, "add", "feature.txt");
  git(setup.prWorktree, "commit", "-m", "resolve conflict differently");
  const rebasedHead = git(setup.prWorktree, "rev-parse", "HEAD");
  git(setup.prWorktree, "push", "--force", "origin", TASK_BRANCH);
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, headRefOid: rebasedHead }));
  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify(
      reviewChainWithDeliveryBlockerHaState({
        commitSha: reviewedCommit,
        productionBaseSha: setup.baseSha,
      }),
    ),
  );
  const initialHead = git(setup.main, "rev-parse", "HEAD"),
    result = run(process.execPath, [helper, "123"], {
      cwd: setup.main,
      env: setup.env,
      allowFailure: true,
    });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`froze its delivery at ${reviewedCommit}`, "u"));
  assert.match(result.stderr, /Re-freeze the cut at the PR head/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.prWorktree), true);
  assert.equal(existsSync(setup.annotateLogPath), false);
});

test("merges a task PR whose receipt exceeds the spawnSync default maxBuffer", (t) => {
  // PR #3502's failure: a long-lived task's task-show receipt grew to 2.2 MiB, past spawnSync's
  // 1 MiB default maxBuffer, so reading it died with ENOBUFS and the merge failed closed. The
  // lifecycle progress log is what grows with task age, so pad it past the old default on top of
  // an otherwise consented receipt and require the judgment to still be read and the merge to run.
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: (head) => {
      const haState = reviewChainWithDeliveryBlockerHaState({ commitSha: head });
      haState.receipt.progress = [{ schema: "task-progress/v1", statement: "p".repeat(3 * 1024 * 1024) }];
      return haState;
    },
  });

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(result.stdout, new RegExp(`Task ${TASK_BRANCH} passed the completion check`, "u"));
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

// Negative control: the projection arrays still hold an approved review and the owner's consent,
// but the ledger's single completion judgment says the cut is not ready. The merge gate must follow
// that judgment (and print its remediation), never a locally re-derived review/consent verdict.
test("refuses a task PR the ledger's completion judgment blocks, even when the projections look satisfied", async (t) => {
  const cases = [
    {
      label: "consent gate",
      blocker: { code: "consent_missing", gate: "consent" },
      action: `ha task review-consent ${TASK_BRANCH} --execution-id exe_cut --review-id rev_approved`,
    },
    {
      label: "review gate",
      blocker: { code: "review_pending", gate: "review" },
      action: `ha task dispatch-review ${TASK_BRANCH}`,
    },
  ];
  for (const { label, blocker, action } of cases) {
    await t.test(label, (t) => {
      const setup = fixture(t, {
        branch: TASK_BRANCH,
        haState: (head) => {
          const state = reviewChainWithDeliveryBlockerHaState({ commitSha: head });
          state.receipt.completionBlocker = blocker;
          state.receipt.completionNext = {
            action,
            reason: "The ledger's own remediation.",
            authority: "person_zeyu",
            readCut: { revision: 7, iteration: 0, executionId: "exe_cut" },
          };
          return state;
        },
      });
      const initialHead = git(setup.main, "rev-parse", "HEAD");

      const result = run(process.execPath, [helper, "123"], {
        cwd: setup.main,
        env: setup.env,
        allowFailure: true,
      });

      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /refusing to merge/u);
      assert.match(
        result.stderr,
        new RegExp(`blocked from completion by ${blocker.code} \\(gate=${blocker.gate}\\)`, "u"),
      );
      assert.ok(
        result.stderr.includes(`Next: ${action}`),
        `the ledger's remediation is printed verbatim:\n${result.stderr}`,
      );
      assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
      assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
      assert.equal(existsSync(setup.prWorktree), true);
    });
  }
});

test("fails closed when the receipt carries no completion judgment", (t) => {
  // Without completionBlocker the gate has no server judgment to read; it must not fall back to
  // re-deriving review or consent from the projection arrays.
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: (head) => {
      const state = reviewChainWithDeliveryBlockerHaState({ commitSha: head });
      delete state.receipt.completionBlocker;
      return state;
    },
  });

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /returned no completion judgment/u);
  assert.match(result.stderr, /fail closed/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
});

// F1: a task PR always owes the frozen-cut comparison. The completion protocol permits a null
// blocker with completionNext: null (a completed task) and a readCut whose executionId is null, so
// the gate must refuse instead of reading "no cut" as permission to skip the head guard.
test("refuses a task PR whose completion judgment names no submitted delivery cut", async (t) => {
  const cases = [
    {
      label: "no blocker and no remediation",
      apply: (receipt) => {
        receipt.task.status = "done";
        receipt.completionBlocker = null;
        receipt.completionNext = null;
      },
    },
    {
      label: "no blocker and a null readCut execution",
      apply: (receipt) => {
        receipt.completionBlocker = null;
        receipt.completionNext.readCut.executionId = null;
      },
    },
    {
      label: "delivery blocker and a null readCut execution",
      apply: (receipt) => {
        receipt.completionNext.readCut.executionId = null;
      },
    },
  ];
  for (const { label, apply } of cases) {
    await t.test(label, (t) => {
      const setup = fixture(t, {
        branch: TASK_BRANCH,
        haState: (head) => {
          const state = reviewChainWithDeliveryBlockerHaState({ commitSha: head });
          apply(state.receipt);
          return state;
        },
      });

      const result = run(process.execPath, [helper, "123"], {
        cwd: setup.main,
        env: setup.env,
        allowFailure: true,
      });

      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /named no submitted delivery cut/u);
      assert.match(result.stderr, /refusing to merge \(fail closed\)/u);
      assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
      assert.equal(existsSync(setup.annotateLogPath), false);
    });
  }
});

test("merges a lightweight task PR whose review and consent gates were lifted at declaration", (t) => {
  // A lightweight profile owes no review or consent ever; requiring one here would deadlock the
  // very class of low-risk PRs the short path exists for.
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: (head) =>
      reviewChainWithDeliveryBlockerHaState({
        commitSha: head,
        consented: false,
        closeoutOverrides: { review: false, consent: false },
      }),
  });

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(result.stdout, new RegExp(`Task ${TASK_BRANCH} passed the completion check`, "u"));
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("merges a non-task branch with an explanatory note", (t) => {
  const setup = fixture(t);

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.match(result.stdout, /codex\/pr-123 is not a task branch; merging without a completion check/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("fails closed when the harness ledger is unreachable for a task PR", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH });
  const initialHead = git(setup.main, "rev-parse", "HEAD");

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /fail closed/u);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "OPEN");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
  assert.equal(existsSync(setup.prWorktree), true);
});

test("a daemon restart between merge and annotation does not skip the post-merge steps", (t) => {
  // #4045/#4047: the merge succeeded, then the daemon restarting into a new build made the second
  // `ha task show` fail. The merge-sha annotation reuses the pre-merge snapshot, so the daemon
  // becoming unreachable after the merge must not abort the branch/worktree/main cleanup.
  const setup = fixture(t, {
    branch: TASK_BRANCH,
    haState: (head) => reviewChainWithDeliveryBlockerHaState({ commitSha: head }),
  });
  setup.env.HA_FAIL_SHOW_FROM = "2";

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(setup.env.HA_SHOW_LOG_PATH, "utf8").trim().split("\n").length, 1);
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).state, "MERGED");
  assert.equal(existsSync(setup.annotateLogPath), true);
  assert.match(readFileSync(setup.annotateLogPath, "utf8"), /merge_commit_sha:b{40}/u);
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(git(setup.main, "branch", "--list", TASK_BRANCH), "");
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${TASK_BRANCH}`), "");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("an already merged PR with an unreachable ledger reports the annotation unfinished and finishes cleanup", (t) => {
  const setup = fixture(t, { branch: TASK_BRANCH });
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(setup.statePath, JSON.stringify({ ...prState, state: "MERGED", mergeCommit: { oid: "a".repeat(40) } }));

  const result = run(process.execPath, [helper, "123"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  // Nothing was merged in this run, so the failure is bookkeeping: it is named as an unfinished
  // post-merge step with a runnable remedy, and every independent git step still completes.
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PR #123 is MERGED; 1 post-merge step\(s\) did not finish/u);
  assert.match(result.stderr, /annotate the current execution with merge_commit_sha/u);
  assert.match(result.stderr, /finish with: node tools\/pr-merge\.mjs 123/u);
  assert.doesNotMatch(result.stderr, /refusing to merge/u);
  assert.equal(existsSync(setup.annotateLogPath), false);
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(git(setup.main, "branch", "--list", TASK_BRANCH), "");
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${TASK_BRANCH}`), "");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), setup.upstreamHead);
});

test("annotates the current execution with merge_commit_sha when a task PR is already merged", (t) => {
  const mergeSha = "a".repeat(40);
  const haState = reviewChainWithDeliveryBlockerHaState();
  const setup = fixture(t, { branch: TASK_BRANCH, haState });
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(
    setup.statePath,
    JSON.stringify({
      ...prState,
      state: "MERGED",
      mergeCommit: { oid: mergeSha },
    }),
  );

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /is already merged; continuing with cleanup/u);
  assert.equal(existsSync(setup.annotateLogPath), true);
  const annotateLines = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n");
  assert.equal(annotateLines.length, 1);
  const annotateArgs = JSON.parse(annotateLines[0]);
  assert.deepEqual(annotateArgs, [
    "task",
    "annotate",
    TASK_BRANCH,
    "--execution-id",
    "exe_cut",
    "--kind",
    "correction",
    "--note",
    `merge_commit_sha:${mergeSha}`,
  ]);
});

test("does not duplicate merge_commit_sha annotation when the current execution already carries it", (t) => {
  const mergeSha = "a".repeat(40);
  const haState = reviewChainWithDeliveryBlockerHaState();
  haState.receipt.executions[0].annotations = [
    {
      kind: "correction",
      note: `merge_commit_sha:${mergeSha}`,
      actor: { principal: { personId: "person_zeyu" } },
      annotatedAt: "2026-10-05T12:00:00.000Z",
    },
  ];
  const setup = fixture(t, { branch: TASK_BRANCH, haState });
  const prState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(
    setup.statePath,
    JSON.stringify({
      ...prState,
      state: "MERGED",
      mergeCommit: { oid: mergeSha },
    }),
  );

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /is already merged; continuing with cleanup/u);
  assert.equal(existsSync(setup.annotateLogPath), false);
});

test("cleans inactive .worktrees/.review/<taskId> checkouts and prunes empty directories on task PR merge", (t) => {
  const setup = fixture(t, {
      branch: TASK_BRANCH,
      haState: (head) => reviewChainWithDeliveryBlockerHaState({ commitSha: head }),
    }),
    baseSha = git(setup.main, "rev-parse", "HEAD"),
    reviewA = path.join(setup.main, ".worktrees", ".review", TASK_BRANCH, setup.headRefOid),
    reviewB = path.join(setup.main, ".worktrees", ".review", TASK_BRANCH, baseSha),
    otherTaskReview = path.join(setup.main, ".worktrees", ".review", "task_99999999999999999999999999", baseSha);
  for (const target of [reviewA, reviewB, otherTaskReview]) {
    mkdirSync(path.dirname(target), { recursive: true });
    git(setup.main, "worktree", "add", "--detach", target, target === reviewA ? setup.headRefOid : baseSha);
  }

  const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(existsSync(reviewA), false);
  assert.equal(existsSync(reviewB), false);
  assert.equal(existsSync(path.join(setup.main, ".worktrees", ".review", TASK_BRANCH)), false);
  assert.equal(existsSync(otherTaskReview), true, "another task's review checkout must not be touched");
  const worktrees = git(setup.main, "worktree", "list", "--porcelain");
  assert.equal(worktrees.includes(`.review/${TASK_BRANCH}`), false);
});

test("preserves active .worktrees/.review/<taskId>/<commit> checkouts during task PR merge cleanup", async (t) => {
  const setup = fixture(t, {
      branch: TASK_BRANCH,
      haState: (head) => reviewChainWithDeliveryBlockerHaState({ commitSha: head }),
    }),
    baseSha = git(setup.main, "rev-parse", "HEAD"),
    activeByProcessCwd = path.join(setup.main, ".worktrees", ".review", TASK_BRANCH, setup.headRefOid),
    inactiveReview = path.join(setup.main, ".worktrees", ".review", TASK_BRANCH, baseSha);
  for (const [target, sha] of [
    [activeByProcessCwd, setup.headRefOid],
    [inactiveReview, baseSha],
  ]) {
    mkdirSync(path.dirname(target), { recursive: true });
    git(setup.main, "worktree", "add", "--detach", target, sha);
  }

  // Also register a live local dispatch stream record so both OS cwd and stream-pid guards are exercised.
  const dispatchId = "dispatch_919191919191919191919191",
    streamDir = path.join(setup.main, ".harness", "runtime", "dispatches");
  mkdirSync(streamDir, { recursive: true });
  writeFileSync(
    path.join(streamDir, `${dispatchId}.jsonl`),
    [
      JSON.stringify({
        schema: "runtime-dispatch-stream/v1",
        kind: "dispatch",
        dispatchId,
        runtimeSessionId: "runtime_919191919191919191919191",
        taskId: TASK_BRANCH,
        executionId: "exe_cut",
        instanceId: "reviewer",
        startedAt: "2026-12-04T00:00:00.000Z",
        eventStreamRef: `.harness/runtime/dispatches/${dispatchId}.jsonl`,
        role: "reviewer",
        cwd: activeByProcessCwd,
      }),
      JSON.stringify({
        kind: "process_started",
        pid: process.pid,
        occurredAt: "2026-12-04T00:00:01.000Z",
      }),
    ].join("\n") + "\n",
  );

  const holder = spawn(process.execPath, ["-e", "process.stdout.write('READY\\n'); setInterval(() => {}, 60_000);"], {
    cwd: activeByProcessCwd,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  try {
    await new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.stdout.once("data", () => resolve());
    });
    const result = run(process.execPath, [helper, "123"], { cwd: setup.main, env: setup.env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Skipped active review worktree/u);
    assert.equal(existsSync(inactiveReview), false, "inactive sibling review checkout is removed");
    assert.equal(existsSync(activeByProcessCwd), true, "active review checkout must be preserved");
    assert.equal(existsSync(path.join(activeByProcessCwd, "feature.txt")), true);
  } finally {
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("close", resolve));
  }
});

const STACK_TASK_A = "task_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const STACK_TASK_B = "task_bbbbbbbbbbbbbbbbbbbbbbbbbb";

function stackedFixture(t, { rebaseChildOntoParentFollowup = false } = {}) {
  const setup = fixture(t, { branch: STACK_TASK_A, logGit: true });
  const parentHead = setup.headRefOid;

  git(setup.seed, "checkout", "-b", STACK_TASK_B, parentHead);
  writeFileSync(path.join(setup.seed, "stacked-child.txt"), "child feature\n");
  git(setup.seed, "add", "stacked-child.txt");
  git(setup.seed, "commit", "-m", "stacked child feature");
  const childFrozenHead = git(setup.seed, "rev-parse", "HEAD");
  git(setup.seed, "push", "-u", "origin", STACK_TASK_B);
  // Fetch the frozen child commit into main before a subsequent rebase force-pushes over it,
  // matching a real worker worktree whose submitted commit remains in the repo object store.
  git(setup.main, "fetch", "origin", STACK_TASK_B);

  let parentMergeHead = parentHead;
  let childHead = childFrozenHead;
  if (rebaseChildOntoParentFollowup) {
    git(setup.seed, "checkout", STACK_TASK_A);
    writeFileSync(path.join(setup.seed, "parent-followup.txt"), "parent followup\n");
    git(setup.seed, "add", "parent-followup.txt");
    git(setup.seed, "commit", "-m", "parent followup");
    parentMergeHead = git(setup.seed, "rev-parse", "HEAD");
    git(setup.seed, "push", "origin", STACK_TASK_A);

    git(setup.seed, "checkout", STACK_TASK_B);
    git(setup.seed, "rebase", STACK_TASK_A);
    childHead = git(setup.seed, "rev-parse", "HEAD");
    git(setup.seed, "push", "--force", "origin", STACK_TASK_B);

    git(setup.prWorktree, "fetch", "origin", STACK_TASK_A);
    git(setup.prWorktree, "reset", "--hard", `origin/${STACK_TASK_A}`);
  }

  git(setup.main, "fetch", "origin", STACK_TASK_B);
  git(setup.main, "branch", STACK_TASK_B, `origin/${STACK_TASK_B}`);
  const childWorktree = path.join(path.dirname(setup.prWorktree), "pr-worktree-child");
  git(setup.main, "worktree", "add", childWorktree, STACK_TASK_B);

  const parentPr = JSON.parse(readFileSync(setup.statePath, "utf8"));
  writeFileSync(
    setup.statePath,
    JSON.stringify({
      prs: {
        123: {
          ...parentPr,
          headRefOid: parentMergeHead,
          mergeIntoRemote: setup.remote,
        },
        124: {
          number: 124,
          state: "OPEN",
          isDraft: false,
          baseRefName: STACK_TASK_A,
          headRefName: STACK_TASK_B,
          headRefOid: childHead,
          isCrossRepository: false,
          mergeable: "MERGEABLE",
          url: "https://example.test/pull/124",
          mergeIntoRemote: setup.remote,
        },
      },
    }),
  );

  writeFileSync(
    setup.env.HA_STATE_PATH,
    JSON.stringify({
      receipts: {
        [STACK_TASK_A]: reviewChainWithDeliveryBlockerHaState({
          taskId: STACK_TASK_A,
          commitSha: parentMergeHead,
          productionBaseSha: setup.baseSha,
        }).receipt,
        [STACK_TASK_B]: reviewChainWithDeliveryBlockerHaState({
          taskId: STACK_TASK_B,
          commitSha: childFrozenHead,
          productionBaseSha: parentHead,
        }).receipt,
      },
    }),
  );

  return {
    ...setup,
    childWorktree,
    parentMergeHead,
    childFrozenHead,
    childHead,
  };
}

test("merges a 2-layer stacked PR pair in order, retargeting child before deleting parent branch", (t) => {
  const setup = stackedFixture(t);

  const result = run(process.execPath, [helper, "123", "124"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  const events = readFileSync(setup.eventLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const idxMergeA = events.findIndex(
    (args) => args[0] === "gh" && args[1] === "pr" && args[2] === "merge" && args[3] === "123",
  );
  const idxEditB = events.findIndex(
    (args) => args[0] === "gh" && args[1] === "pr" && args[2] === "edit" && args[3] === "124" && args.includes("main"),
  );
  const idxDelA = events.findIndex(
    (args) => args[0] === "git" && args[1] === "push" && args.includes("--delete") && args.includes(STACK_TASK_A),
  );
  const idxChecksB = events.findIndex(
    (args) => args[0] === "gh" && args[1] === "pr" && args[2] === "checks" && args[3] === "124",
  );
  const idxMergeB = events.findIndex(
    (args) => args[0] === "gh" && args[1] === "pr" && args[2] === "merge" && args[3] === "124",
  );
  const idxDelB = events.findIndex(
    (args) => args[0] === "git" && args[1] === "push" && args.includes("--delete") && args.includes(STACK_TASK_B),
  );
  assert.ok(idxMergeA >= 0, "PR #123 must merge");
  assert.ok(idxEditB > idxMergeA, "child PR #124 must be retargeted after PR #123 merges");
  assert.ok(idxDelA > idxEditB, "parent remote branch must be deleted only after child PR retargets to main");
  assert.ok(idxChecksB > idxDelA, "child PR #124 must run checks/gate after parent cleanup");
  assert.ok(idxMergeB > idxChecksB, "child PR #124 must merge after checks");
  assert.ok(idxDelB > idxMergeB, "child remote branch must be deleted after merge");

  const finalState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  assert.equal(finalState.prs[123].state, "MERGED");
  assert.equal(finalState.prs[124].state, "MERGED");
  assert.equal(finalState.prs[124].baseRefName, "main");
  assert.equal(existsSync(setup.prWorktree), false);
  assert.equal(existsSync(setup.childWorktree), false);
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${STACK_TASK_A}`), "");
  assert.equal(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${STACK_TASK_B}`), "");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), finalState.prs[124].mergeCommit.oid);

  const annotations = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n");
  assert.equal(annotations.length, 2);
  assert.ok(
    annotations.some((line) => line.includes(STACK_TASK_A) && line.includes(finalState.prs[123].mergeCommit.oid)),
  );
  assert.ok(
    annotations.some((line) => line.includes(STACK_TASK_B) && line.includes(finalState.prs[124].mergeCommit.oid)),
  );
});

test("merges stacked PRs passed in reverse order and proves rebase-equivalent child cut", (t) => {
  const setup = stackedFixture(t, { rebaseChildOntoParentFollowup: true });

  const result = run(process.execPath, [helper, "124", "123"], { cwd: setup.main, env: setup.env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Task ${STACK_TASK_B} accepted a rebase-equivalent delivery patch`, "u"));
  const finalState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  assert.equal(finalState.prs[123].state, "MERGED");
  assert.equal(finalState.prs[124].state, "MERGED");
  const annotations = readFileSync(setup.annotateLogPath, "utf8").trim().split("\n");
  assert.ok(
    annotations.some((line) =>
      line.includes(`rebase-equivalent:${setup.childFrozenHead}->${setup.childHead}:base=${setup.parentMergeHead}`),
    ),
  );
  assert.ok(
    annotations.some((line) => line.includes(STACK_TASK_B) && line.includes(finalState.prs[124].mergeCommit.oid)),
  );
});

test("refuses a PR targeting an unknown non-main branch during preflight", (t) => {
  const setup = stackedFixture(t);
  const initialHead = git(setup.main, "rev-parse", "HEAD");

  const result = run(process.execPath, [helper, "124"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, new RegExp(`PR #124 targets ${STACK_TASK_A}`, "u"));
  assert.equal(existsSync(setup.eventLogPath), false, "preflight refusal must not invoke gh checks/edit/merge");
  assert.equal(git(setup.main, "rev-parse", "HEAD"), initialHead);
});

test("refuses a stacked PR batch with a cyclic dependency during preflight", (t) => {
  const setup = stackedFixture(t);
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  state.prs[123].baseRefName = STACK_TASK_B;
  writeFileSync(setup.statePath, JSON.stringify(state));

  const result = run(process.execPath, [helper, "123", "124"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /cycl/iu);
  assert.equal(existsSync(setup.eventLogPath), false, "cycle refusal must fail before gh checks/edit/merge");
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).prs[123].state, "OPEN");
  assert.equal(JSON.parse(readFileSync(setup.statePath, "utf8")).prs[124].state, "OPEN");
});

test("preserves parent remote branch and stops child merge when gh pr edit --base main fails", (t) => {
  const setup = stackedFixture(t);
  setup.env.GH_FAIL_EDIT_PR = "124";

  const result = run(process.execPath, [helper, "123", "124"], {
    cwd: setup.main,
    env: setup.env,
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /retarget stacked PR #124/u);
  assert.match(result.stderr, /delete remote branch origin\/task_a{26}/u);
  assert.notEqual(
    git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${STACK_TASK_A}`),
    "",
    "parent remote branch must stay alive when child retargeting fails",
  );
  const finalState = JSON.parse(readFileSync(setup.statePath, "utf8"));
  assert.equal(finalState.prs[123].state, "MERGED");
  assert.equal(finalState.prs[124].state, "OPEN");
  assert.equal(finalState.prs[124].baseRefName, STACK_TASK_A);
});

test("preserves parent remote branch and skips child retarget when parent leaves the merge queue", (t) => {
  const setup = stackedFixture(t);
  const state = JSON.parse(readFileSync(setup.statePath, "utf8"));
  state.prs[123].stateSequence = ["OPEN", "CLOSED"];
  writeFileSync(setup.statePath, JSON.stringify(state));

  const result = run(process.execPath, [helper, "123", "124"], {
    cwd: setup.main,
    env: { ...setup.env, PR_MERGE_WAIT_MS: "1", PR_MERGE_MAX_POLLS: "1" },
    allowFailure: true,
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /PR #123 was not merged/u);
  const events = readFileSync(setup.eventLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    events.some((args) => args[0] === "gh" && args[1] === "pr" && args[2] === "edit"),
    false,
    "child PR must not be retargeted if parent did not merge",
  );
  assert.equal(
    events.some((args) => args[0] === "gh" && args[1] === "pr" && args[2] === "merge" && args[3] === "124"),
    false,
    "child PR must not be enqueued if parent did not merge",
  );
  assert.notEqual(git(setup.main, "ls-remote", "--heads", "origin", `refs/heads/${STACK_TASK_A}`), "");
});
