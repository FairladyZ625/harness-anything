// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildLocalCheckPlan,
  buildSteps,
  localChangedPaths,
  parseLocalCheckArgs,
  excludedMergedGateIds,
  resolveLocalStepCommand,
  selectQosPrefix,
} from "./run-local-check.mjs";

test("parseLocalCheckArgs defaults to the waiting fast tier", () => {
  assert.deepEqual(parseLocalCheckArgs([]), { full: false, wait: true, pollMs: 2000 });
});

test("parseLocalCheckArgs recognizes --full, --fast and --no-wait", () => {
  assert.equal(parseLocalCheckArgs(["--full"]).full, true);
  assert.equal(parseLocalCheckArgs(["--fast"]).full, false);
  assert.equal(parseLocalCheckArgs(["--no-wait"]).wait, false);
  // last tier flag wins
  assert.equal(parseLocalCheckArgs(["--full", "--fast"]).full, false);
});

test("parseLocalCheckArgs rejects unknown options", () => {
  assert.throws(() => parseLocalCheckArgs(["--bogus"]), /unknown run-local-check option/u);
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
