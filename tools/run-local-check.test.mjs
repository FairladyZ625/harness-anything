// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildLocalCheckPlan,
  buildSteps,
  binaryExists,
  localChangedPaths,
  parseLocalCheckArgs,
  excludedMergedGateIds,
  resolveLocalStepCommand,
  runStep,
  selectQosPrefix,
} from "./run-local-check.mjs";
import { acquireLocalCheckLocks, LocalCheckLockBusyError, parseConcurrency } from "./local-check-coordination.mjs";
import { prewarmWorkspaceBuildCache, publishWorkspaceBuildCache } from "./worktree-build-cache.mjs";

test("parseLocalCheckArgs defaults to the waiting fast tier", () => {
  assert.deepEqual(parseLocalCheckArgs([]), { full: false, wait: true, pollMs: 2000, maxConcurrency: 5 });
});

test("parseLocalCheckArgs recognizes --full, --fast and --no-wait", () => {
  assert.equal(parseLocalCheckArgs(["--full"]).full, true);
  assert.equal(parseLocalCheckArgs(["--fast"]).full, false);
  assert.equal(parseLocalCheckArgs(["--no-wait"]).wait, false);
  assert.equal(parseLocalCheckArgs(["--max-concurrency", "3"]).maxConcurrency, 3);
  assert.equal(parseLocalCheckArgs([], { HARNESS_LOCAL_CHECK_CONCURRENCY: "4" }).maxConcurrency, 4);
  // last tier flag wins
  assert.equal(parseLocalCheckArgs(["--full", "--fast"]).full, false);
});

test("parseLocalCheckArgs rejects unknown options", () => {
  assert.throws(() => parseLocalCheckArgs(["--bogus"]), /unknown run-local-check option/u);
  assert.throws(() => parseLocalCheckArgs(["--max-concurrency"]), /requires an integer/u);
  assert.throws(() => parseLocalCheckArgs(["--max-concurrency", "0"]), /integer from 1 to 256/u);
  assert.throws(() => parseConcurrency("1.5"), /integer from 1 to 256/u);
});

test(
  "local steps run Windows npm shims without sh and report the child failure",
  { skip: process.platform !== "win32" && "requires Windows cmd.exe batch semantics" },
  (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "local-check npm shim-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(
      path.join(root, "npm.cmd"),
      "@echo off\r\necho npm args %*\r\necho check diagnostic 1>&2\r\nexit /b 37\r\n",
    );
    const env = {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATH: root,
      PATHEXT: ".CMD",
    };
    assert.equal(binaryExists("sh", "win32", root), false);
    assert.deepEqual(selectQosPrefix({ platform: "win32", hasTaskpolicy: false, hasNice: true }), []);
    const source = `
      import { runStep } from ${JSON.stringify(new URL("./run-local-check.mjs", import.meta.url).href)};
      const result = runStep("fixture", ["npm", "run", "check:static"], [], { cwd: process.cwd() });
      process.exitCode = result.ok ? 0 : 1;
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stdout, /npm args run check:static/u);
    assert.match(child.stderr, /check diagnostic/u);
    assert.match(child.stderr, /failed \(exit 37\)/u);
  },
);

test("worktree locks isolate repositories, cap host concurrency, wait, and reject reentry", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "local-check-locks-"));
  const lockRoot = path.join(root, "locks");
  const worktrees = ["a", "b", "c"].map((name) => {
    const directory = path.join(root, name);
    mkdirSync(directory);
    return directory;
  });
  const children = [];
  t.after(() => {
    for (const child of children) child.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const source = `
    import { acquireLocalCheckLocks } from ${JSON.stringify(new URL("./local-check-coordination.mjs", import.meta.url).href)};
    process.stdout.write("STARTED\\n");
    const release = await acquireLocalCheckLocks({
      repoRoot: process.env.WORKTREE,
      lockRoot: process.env.LOCK_ROOT,
      maxConcurrency: 2,
      wait: process.env.WAIT === "1",
      pollMs: 10,
    });
    process.stdout.write("READY\\n");
    await new Promise((resolve) => process.stdin.once("data", resolve));
    release();
  `;
  const launch = (worktree, wait = false) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      env: { ...process.env, WORKTREE: worktree, LOCK_ROOT: lockRoot, WAIT: wait ? "1" : "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  };
  const waitForMarker = (child, marker) =>
    new Promise((resolve, reject) => {
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        if (output.includes(marker)) resolve();
      });
      child.once("exit", (code) => reject(new Error(`lock worker exited ${code}: ${output}`)));
      child.stderr.on("data", (chunk) => reject(new Error(String(chunk))));
    });
  const first = launch(worktrees[0]);
  const second = launch(worktrees[1]);
  await Promise.all([waitForMarker(first, "READY"), waitForMarker(second, "READY")]);
  await assert.rejects(
    acquireLocalCheckLocks({ repoRoot: worktrees[0], lockRoot, maxConcurrency: 2, wait: false }),
    LocalCheckLockBusyError,
  );
  await assert.rejects(
    acquireLocalCheckLocks({ repoRoot: worktrees[2], lockRoot, maxConcurrency: 2, wait: false }),
    LocalCheckLockBusyError,
  );
  const waiter = launch(worktrees[2], true);
  await waitForMarker(waiter, "STARTED");
  first.stdin.write("release\n");
  await waitForMarker(waiter, "READY");
  second.stdin.write("release\n");
  waiter.stdin.write("release\n");
  first.stdin.end();
  second.stdin.end();
  waiter.stdin.end();
  await Promise.all(
    [first, second, waiter].map(
      (child) =>
        new Promise((resolve, reject) => {
          child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
        }),
    ),
  );
});

test("stale PID locks are reclaimed", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "local-check-stale-"));
  const worktree = path.join(root, "repo");
  const lockRoot = path.join(root, "locks");
  mkdirSync(worktree);
  const lockPath = path.join(lockRoot, "worktrees", `${createHash("sha256").update(worktree).digest("hex")}.lock`);
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 2147483647, token: "dead-process" }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = await acquireLocalCheckLocks({ repoRoot: worktree, lockRoot, maxConcurrency: 1, wait: false });
  release();
});

test("build cache restores matching workspace outputs and ignores changed source and main checkouts", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "worktree-build-cache-"));
  const cacheRoot = path.join(root, "cache");
  const workspaces = [
    "kernel",
    "storage",
    "application",
    "authorization",
    "preset",
    "dsh-plugin",
    "daemon",
    "cli",
    "gui",
    "gui-fde",
  ];
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const createLinkedRepo = (repoRoot) => {
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(path.join(repoRoot, ".git"), "gitdir: ../main/.git/worktrees/test\n");
    mkdirSync(path.join(repoRoot, "node_modules/typescript"), { recursive: true });
    writeFileSync(path.join(repoRoot, "node_modules/typescript/package.json"), JSON.stringify({ version: "5.9.3" }));
    writeFileSync(path.join(repoRoot, "package-lock.json"), "{}");
    writeFileSync(path.join(repoRoot, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      path.join(repoRoot, "tsconfig.json"),
      JSON.stringify({ files: [], references: workspaces.map((workspace) => ({ path: `./packages/${workspace}` })) }),
    );
    for (const workspace of workspaces) {
      const packageRoot = path.join(repoRoot, "packages", workspace);
      mkdirSync(path.join(packageRoot, "src"), { recursive: true });
      writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: workspace, type: "module" }));
      writeFileSync(
        path.join(packageRoot, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            target: "ES2024",
            skipLibCheck: true,
            rootDir: "./src",
            outDir: "./dist",
          },
          include: ["src/**/*.ts"],
          references:
            workspace === "storage"
              ? [{ path: "../kernel" }]
              : ["gui", "gui-fde"].includes(workspace)
                ? [{ path: "./tsconfig.renderer.json" }]
                : [],
        }),
      );
      writeFileSync(path.join(packageRoot, "src/index.ts"), `export const value = "${workspace}";`);
      if (["gui", "gui-fde"].includes(workspace)) {
        writeFileSync(
          path.join(packageRoot, "tsconfig.renderer.json"),
          JSON.stringify({
            compilerOptions: {
              composite: true,
              declaration: true,
              emitDeclarationOnly: true,
              module: "ESNext",
              moduleResolution: "Bundler",
              target: "ES2024",
              skipLibCheck: true,
              rootDir: "./src/renderer",
              outDir: "./dist/renderer-types",
            },
            include: ["src/renderer/**/*.ts"],
          }),
        );
        mkdirSync(path.join(packageRoot, "src/renderer"), { recursive: true });
        writeFileSync(path.join(packageRoot, "src/renderer/index.ts"), `export const renderer = "${workspace}";`);
      }
    }
  };
  const tscPath = path.resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc");
  const build = (repoRoot, verbose = false) =>
    execFileSync(process.execPath, [tscPath, "-b", "--pretty", "false", ...(verbose ? ["--verbose"] : [])], {
      cwd: repoRoot,
      encoding: "utf8",
    });
  const repoRoot = path.join(root, "linked-worktree-a");
  createLinkedRepo(repoRoot);
  build(repoRoot);
  const initial = prewarmWorkspaceBuildCache({ repoRoot, cacheRoot });
  assert.equal(initial.enabled, true);
  assert.equal(initial.restored.length, 0);
  const published = publishWorkspaceBuildCache({ repoRoot, keys: initial.keys, cacheRoot });
  assert.equal(published.published.length, workspaces.length);
  const secondRepoRoot = path.join(root, "linked-worktree-b");
  createLinkedRepo(secondRepoRoot);
  const warmed = prewarmWorkspaceBuildCache({ repoRoot: secondRepoRoot, cacheRoot });
  assert.equal(warmed.restored.length, workspaces.length);
  assert.equal(
    readFileSync(path.join(secondRepoRoot, "packages/kernel/dist/index.d.ts"), "utf8"),
    'export declare const value = "kernel";\n',
  );
  const warmBuildOutput = build(secondRepoRoot, true);
  assert.match(warmBuildOutput, /up to date/u);
  writeFileSync(path.join(secondRepoRoot, "packages/kernel/src/index.ts"), 'export const value = "changed";');
  for (const workspace of workspaces) {
    rmSync(path.join(secondRepoRoot, "packages", workspace, "dist"), { recursive: true, force: true });
    rmSync(path.join(secondRepoRoot, "packages", workspace, "tsconfig.tsbuildinfo"), { force: true });
  }
  const changed = prewarmWorkspaceBuildCache({ repoRoot: secondRepoRoot, cacheRoot });
  assert.ok(!changed.restored.includes("kernel"));
  assert.ok(!changed.restored.includes("storage"));
  const mainRoot = path.join(root, "main-checkout");
  mkdirSync(path.join(mainRoot, ".git"), { recursive: true });
  assert.equal(prewarmWorkspaceBuildCache({ repoRoot: mainRoot, cacheRoot }).enabled, false);
  assert.deepEqual(publishWorkspaceBuildCache({ repoRoot: mainRoot, keys: warmed.keys, cacheRoot }), { published: [] });
});

test("buildSteps keeps unchanged work fast and forces all extra lanes with full", () => {
  const fastScripts = buildSteps(false).map(([, script]) => script);
  const fullScripts = buildSteps(true).map(([, script]) => script);

  assert.ok(!fastScripts.includes("test:integration"));
  assert.ok(!fastScripts.includes("test:gui"));
  assert.ok(!fastScripts.includes("test:gui:e2e"));
  assert.ok(fullScripts.includes("test:integration"));
  assert.ok(fullScripts.includes("test:gui"));
  assert.ok(fullScripts.includes("test:gui:e2e"));
  assert.equal(fullScripts.length, fastScripts.length + 3);

  // Fast tier derives the CI quick-gates + package-policy surface from the gate
  // manifest, so every deterministic PR-required checkPr gate in those jobs must be present.
  const manifest = JSON.parse(readFileSync(new URL("./gate-manifest.json", import.meta.url), "utf8"));
  const excluded = excludedMergedGateIds();
  const expectedScripts = manifest.gates
    .filter((gate) => {
      const surfaces = gate.executionSurfaces ?? {};
      const jobs = surfaces.rewriteCi?.pullRequestJobs ?? [];
      const pkg = surfaces.packageJson ?? {};
      return (
        jobs.some((job) => job === "quick-gates" || job === "package-policy") &&
        gate.tier === "pr-required" &&
        !excluded.has(gate.id) &&
        typeof pkg.script === "string" &&
        pkg.checkPr === true &&
        gate.deterministic === true
      );
    })
    .map((gate) => gate.executionSurfaces.packageJson.script);
  for (const script of expectedScripts) {
    assert.ok(fastScripts.includes(script), `missing manifest gate script: ${script}`);
  }
  assert.ok(fastScripts.includes("lint"));
  // Positive control: the gate PR #1358 slipped through on must be present.
  assert.ok(fastScripts.includes("harness:check-cli-help-contract"));
  // CI's merged-job exclusions must be honored locally too — and only those.
  assert.deepEqual([...excluded], []);
  assert.deepEqual(fastScripts.slice(-2), ["check:local:derived-contracts", "check:local:schema-closure"]);
});

test("selectQosPrefix wraps with taskpolicy on darwin when available", () => {
  assert.deepEqual(selectQosPrefix({ platform: "darwin", hasTaskpolicy: true, hasNice: true }), [
    "taskpolicy",
    "-c",
    "utility",
  ]);
});

test("selectQosPrefix falls back to nice off darwin or without taskpolicy", () => {
  assert.deepEqual(selectQosPrefix({ platform: "linux", hasTaskpolicy: false, hasNice: true }), ["nice", "-n", "10"]);
  assert.deepEqual(selectQosPrefix({ platform: "darwin", hasTaskpolicy: false, hasNice: true }), ["nice", "-n", "10"]);
});

test("selectQosPrefix runs bare when no QoS tool is available", () => {
  assert.deepEqual(selectQosPrefix({ platform: "linux", hasTaskpolicy: false, hasNice: false }), []);
});

test("binaryExists resolves Windows executable suffixes without invoking a shell", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "local-check-binaries-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "taskpolicy.exe"), "");
  const searchPath = directory;

  assert.equal(binaryExists("taskpolicy", "win32", searchPath), true);
  assert.equal(binaryExists("taskpolicy", "linux", searchPath), false);
  assert.equal(binaryExists("missing", "win32", searchPath), false);
});

for (const file of [
  "packages/cli/src/index.ts",
  "packages/storage/src/store/task-store.ts",
  "packages/daemon/src/daemon-host/runtime.ts",
]) {
  test(`default local steps include integration for ${file}`, () => {
    assert.ok(buildSteps(false, [file]).some(([, script]) => script === "test:integration"));
  });
}

test("changed test selection reads its marker, regardless of its filename", () => {
  const file = "tools/custom.test.mjs";
  const readSource = () => "// harness-test-tier: integration\n";
  assert.ok(buildSteps(false, [file], readSource).some(([, script]) => script === "test:integration"));
  assert.ok(!buildSteps(false, [file], () => "// harness-test-tier: fast\n").some(([, s]) => s === "test:integration"));
  assert.equal(buildSteps(true, [file], readSource).filter(([, s]) => s === "test:integration").length, 1);
  assert.ok(!buildSteps(false, ["README.md"]).some(([, s]) => s === "test:integration"));
});

test("local changed paths include committed, staged, unstaged, deleted and untracked files", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "local-changes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  const write = (file, text) => writeFileSync(path.join(root, file), text);
  git("init");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  for (const file of ["committed", "staged", "unstaged", "deleted"]) write(file, "base");
  git("add", ".");
  git("commit", "-m", "test: base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("committed", "changed");
  git("add", "committed");
  git("commit", "-m", "test: branch change");
  write("staged", "changed");
  git("add", "staged");
  write("unstaged", "changed");
  rmSync(path.join(root, "deleted"));
  write("untracked", "changed");
  assert.deepEqual(localChangedPaths(root).sort(), ["committed", "deleted", "staged", "unstaged", "untracked"]);
});

test("deleted tests select integration and malformed markers cannot silently omit it", () => {
  assert.ok(buildSteps(false, ["tools/deleted.test.mjs"], () => null).some(([, s]) => s === "test:integration"));
  assert.throws(() => buildSteps(false, ["tools/broken.test.mjs"], () => ""), /test tier marker missing/u);
});

test("test helpers and data fixtures select all tiers without requiring test markers", () => {
  for (const file of ["packages/cli/test/helpers.ts", "packages/kernel/test/fixtures/input.json"]) {
    assert.ok(buildSteps(false, [file], () => "{}").some(([, s]) => s === "test:integration"));
  }
});

test("resolveLocalStepCommand scopes node test runners to affected package prefixes and skips empty tiers", () => {
  const manifest = {
    fast: ["packages/cli/test/a.test.ts", "packages/daemon/test/b.test.ts", "packages/storage/test/c.test.ts"],
    contract: ["packages/cli/test/a.contract.test.ts", "packages/gui-fde/test/g.contract.test.ts"],
    integration: [
      "packages/cli/test/a.integration.test.ts",
      "packages/daemon/test/b.integration.test.ts",
      "packages/storage/test/c.integration.test.ts",
    ],
  };

  const cliPlan = buildLocalCheckPlan(false, ["packages/cli/src/index.ts"]);
  assert.deepEqual(resolveLocalStepCommand("test:fast", cliPlan.selection, manifest), {
    skip: false,
    argv: [process.execPath, "tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "packages/cli/"],
    commands: [[process.execPath, "tools/run-node-tests.mjs", "--tier", "fast", "--prefix", "packages/cli/"]],
  });
  assert.deepEqual(resolveLocalStepCommand("test:integration", cliPlan.selection, manifest), {
    skip: false,
    argv: [process.execPath, "tools/run-node-tests.mjs", "--tier", "integration", "--prefix", "packages/cli/"],
    commands: [[process.execPath, "tools/run-node-tests.mjs", "--tier", "integration", "--prefix", "packages/cli/"]],
  });

  const guiFdePlan = buildLocalCheckPlan(false, ["packages/gui-fde/src/index.ts"]);
  assert.equal(resolveLocalStepCommand("test:fast", guiFdePlan.selection, manifest).skip, true);
  assert.deepEqual(resolveLocalStepCommand("test:contract", guiFdePlan.selection, manifest), {
    skip: false,
    argv: [process.execPath, "tools/run-node-tests.mjs", "--tier", "contract", "--prefix", "packages/gui-fde/"],
    commands: [[process.execPath, "tools/run-node-tests.mjs", "--tier", "contract", "--prefix", "packages/gui-fde/"]],
  });
  assert.equal(resolveLocalStepCommand("test:integration", guiFdePlan.selection, manifest).skip, true);

  const storagePlan = buildLocalCheckPlan(false, ["packages/storage/src/store/task-store.ts"]);
  const storageExpectedArgv = [
    process.execPath,
    "tools/run-node-tests.mjs",
    "--tier",
    "integration",
    "--prefix",
    "packages/cli/",
    "--prefix",
    "packages/daemon/",
    "--prefix",
    "packages/storage/",
  ];
  assert.deepEqual(resolveLocalStepCommand("test:integration", storagePlan.selection, manifest), {
    skip: false,
    argv: storageExpectedArgv,
    commands: [storageExpectedArgv],
  });

  for (const fullTrigger of ["packages/kernel/src/domain/task.ts", "tsconfig.json", "package-lock.json"]) {
    const plan = buildLocalCheckPlan(false, [fullTrigger]);
    assert.deepEqual(resolveLocalStepCommand("test:fast", plan.selection, manifest), {
      skip: false,
      argv: ["npm", "run", "test:fast"],
      commands: [["npm", "run", "test:fast"]],
    });
    assert.deepEqual(resolveLocalStepCommand("test:integration", plan.selection, manifest), {
      skip: false,
      argv: [process.execPath, "tools/run-node-tests.mjs", "--tier", "integration"],
      commands: [[process.execPath, "tools/run-node-tests.mjs", "--tier", "integration"]],
    });
  }

  // Cross-package test imports outside testPrefixes are run via --file commands alongside --prefix.
  const crossManifest = {
    fast: ["packages/cli/test/a.test.ts"],
    contract: [
      "packages/cli/test/a.contract.test.ts",
      "packages/kernel/test/contracts/schedule-event.test.ts",
      "tools/gates/test/clean-build.test.mjs",
    ],
    integration: [
      "packages/cli/test/a.integration.test.ts",
      "packages/daemon/test/agenda.integration.test.ts",
      "packages/application/test/execution-lifecycle-integrity.integration.test.ts",
      "packages/preset/test/office-collab-gates.integration.test.ts",
    ],
  };
  const cliCrossInt = resolveLocalStepCommand("test:integration", cliPlan.selection, crossManifest);
  assert.equal(cliCrossInt.skip, false);
  assert.equal(cliCrossInt.commands.length, 2);
  assert.deepEqual(cliCrossInt.commands[0], [
    process.execPath,
    "tools/run-node-tests.mjs",
    "--tier",
    "integration",
    "--prefix",
    "packages/cli/",
  ]);
  assert.ok(cliCrossInt.commands[1].includes("packages/daemon/test/agenda.integration.test.ts"));

  const storageCrossContract = resolveLocalStepCommand("test:contract", storagePlan.selection, crossManifest);
  assert.equal(storageCrossContract.commands.length, 2);
  assert.ok(storageCrossContract.commands[1].includes("packages/kernel/test/contracts/schedule-event.test.ts"));

  const storageCrossInt = resolveLocalStepCommand("test:integration", storagePlan.selection, crossManifest);
  assert.equal(storageCrossInt.commands.length, 2);
  assert.ok(
    storageCrossInt.commands[1].includes("packages/application/test/execution-lifecycle-integrity.integration.test.ts"),
  );
  assert.ok(storageCrossInt.commands[1].includes("packages/preset/test/office-collab-gates.integration.test.ts"));

  const guiFdeCrossContract = resolveLocalStepCommand("test:contract", guiFdePlan.selection, crossManifest);
  assert.equal(guiFdeCrossContract.commands.length, 1);
  assert.deepEqual(guiFdeCrossContract.commands[0], [
    process.execPath,
    "tools/run-node-tests.mjs",
    "--tier",
    "contract",
    "--file",
    "tools/gates/test/clean-build.test.mjs",
  ]);
});
