// harness-test-tier: contract
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, it } from "node:test";
import {
  buildQuickStaticGatePlan,
  quickStaticGates,
  runQuickStatic,
  selectChangedFiles,
} from "./check-quick-static.mjs";

afterEach(() => {
  console.error = originalConsoleError;
  console.log = originalConsoleLog;
});

const originalConsoleError = console.error;
const originalConsoleLog = console.log;

it("keeps all four required gates in the quick check plan", () => {
  assert.deepEqual(
    quickStaticGates.map(({ name }) => name),
    ["verify-ontology", "check-architecture-deps", "check-dead-exports", "check-poll-spin-boundary"],
  );
});

it("resolves each required gate from the manifest and pins verify-ontology to the base", () => {
  const plan = buildQuickStaticGatePlan("abc123", ["tools/with spaces.test.mjs", "removed.ts"]);
  assert.deepEqual(
    plan.map(({ id }) => id),
    quickStaticGates.map(({ name }) => name),
  );
  assert.match(plan.find(({ id }) => id === "verify-ontology").command, /-- --base abc123/u);
  const pollSpin = plan.find(({ id }) => id === "check-poll-spin-boundary");
  assert.match(pollSpin.command, / -- --changed$/u);
  assert.equal(pollSpin.input, "tools/with spaces.test.mjs\0removed.ts\0");
});

it("selects existing changed files once for ESLint and Prettier", () => {
  const files = selectChangedFiles(
    ["src\\changed.ts", "src/changed.ts", "docs/guide.md", "skills/example.toml", "removed.ts", "image.png"],
    {
      exists: (file) => file !== "removed.ts",
    },
  );

  assert.deepEqual(files.eslint, ["src/changed.ts"]);
  assert.deepEqual(files.prettier, ["docs/guide.md", "src/changed.ts"]);
});

it("reports every failed check and returns non-zero", async () => {
  const invoked = [];
  const errors = [];
  console.error = (message) => errors.push(message);
  const exitCode = await runQuickStatic({
    rootDir: "/repo",
    base: "abc123",
    changedPaths: [],
    exists: () => true,
    runGates: async (plan) => {
      invoked.push(...plan.map(({ id }) => id));
      return {
        results: [{ id: "check-architecture-deps", ok: false, detail: "exit 2" }],
        failedGateIds: ["check-architecture-deps"],
      };
    },
  });

  assert.equal(exitCode, 1);
  assert.equal(invoked.length, 4);
  assert.ok(errors.some((message) => message.includes("FAILED check-architecture-deps (exit 2)")));
});

it("applies poll-spin to each changed lane and rescans when its shared inputs change", (context) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "quick-static-poll-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const allowlist = "tools/gate-allowlists/check-poll-spin-boundary.json";
  const production = "packages/example/src/short wait.mjs";
  const integration = "tools/clock.spec.mjs";
  const hiddenTest = "tools/.hidden.spec.mjs";
  for (const file of [allowlist, production, integration, hiddenTest]) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  }
  writeFileSync(path.join(cwd, allowlist), '{"entries":{"exceptions":[]}}');
  writeFileSync(path.join(cwd, production), "await new Promise((resolve) => setTimeout(resolve, 10));\n");
  writeFileSync(
    path.join(cwd, hiddenTest),
    "// harness-test-tier: integration\nsetInterval(() => child.send('probe'), 5);\n",
  );
  writeFileSync(
    path.join(cwd, integration),
    "// harness-test-tier: integration\nsetInterval(() => child.send('probe'), 5);\n",
  );
  const script = fileURLToPath(new URL("./check-poll-spin-boundary.mjs", import.meta.url));
  const check = (...files) =>
    spawnSync(process.execPath, [script, "--changed"], { cwd, encoding: "utf8", input: `${files.join("\0")}\0` });

  assert.equal(check("tools/removed.test.mjs").status, 0);
  const productionResult = check(production);
  assert.equal(productionResult.status, 1);
  assert.match(productionResult.stderr, /unlisted: .*short wait\.mjs/u);
  assert.doesNotMatch(productionResult.stderr, /clock\.spec\.mjs/u);
  const hiddenResult = check(hiddenTest);
  assert.equal(hiddenResult.status, 1);
  assert.match(hiddenResult.stderr, /unlisted: .*hidden\.spec\.mjs/u);
  const integrationResult = check(integration);
  assert.equal(integrationResult.status, 1);
  assert.match(integrationResult.stderr, /unlisted: tools\/clock\.spec\.mjs#<module>#scheduled-timer/u);
  const sharedInputResult = check("tools/test-tier-manifest.mjs");
  assert.equal(sharedInputResult.status, 1);
  assert.match(sharedInputResult.stderr, /unlisted: tools\/clock\.spec\.mjs#<module>#scheduled-timer/u);
});

it("pre-push leaves room in the managed Git output buffer and rejects failed checks", (context) => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "quick-static-hook-"));
  context.after(() => rmSync(fixture, { recursive: true, force: true }));
  const checkout = path.join(fixture, "checkout");
  const remote = path.join(fixture, "remote.git");
  mkdirSync(path.join(checkout, ".githooks"), { recursive: true });
  mkdirSync(path.join(checkout, "tools"));
  copyFileSync(new URL("../.githooks/pre-push", import.meta.url), path.join(checkout, ".githooks/pre-push"));
  chmodSync(path.join(checkout, ".githooks/pre-push"), 0o755);
  const runGit = (args, options) => spawnSync("git", args, { cwd: checkout, encoding: "utf8", ...options });
  const git = (...args) => {
    const result = runGit(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "task");
  git("init", "--bare", remote);
  git("config", "core.hooksPath", ".githooks");
  git("config", "user.name", "Quick static fixture");
  git("config", "user.email", "quick-static@example.invalid");
  const script = path.join(checkout, "tools/check-quick-static.mjs");
  const commit = (status) => {
    writeFileSync(
      script,
      `console.log("x".repeat(4096)); console.error("FAILED fixture"); process.exitCode = ${status};\n`,
    );
    git("add", ".");
    git("update-index", "--chmod=+x", ".githooks/pre-push");
    git("commit", "-m", `fixture ${status}`);
    return git("rev-parse", "HEAD");
  };
  const push = (sha) => runGit(["push", remote, `${sha}:refs/heads/task`], { maxBuffer: 1024, timeout: 60_000 });
  const passingSha = commit(0);
  const passing = push(passingSha);
  assert.equal(passing.error, undefined);
  assert.equal(passing.status, 0, passing.stderr);

  const failing = push(commit(2));
  assert.equal(failing.error, undefined);
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /Quick static checks failed \(exit 2\)/u);
  assert.match(failing.stderr, /FAILED fixture/u);
  assert.match(git("ls-remote", remote, "refs/heads/task"), new RegExp(`^${passingSha}\\s`, "u"));
});
