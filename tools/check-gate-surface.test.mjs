// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkerPath = path.join(repoRoot, "tools/check-gate-surface.mjs");

test("every fast-contract matrix job is declared in branch protection", () => {
  const { jobs } = parse(readWorkflow(".github/workflows/rewrite-ci.yml"));
  const job = jobs["fast-contract"];
  const emitted = job.strategy.matrix.partition.map((index) => job.name.replace("${{ matrix.partition }}", index));
  const documented = [...readWorkflow(".github/branch-protection.md").matchAll(/^- (fast-contract \(\d+\))$/gmu)].map(
    ([, context]) => context,
  );
  assert.equal(emitted.length, 8);
  assert.deepEqual(documented, emitted);
});

// The crlf-checkout lane checks the tree out with core.autocrlf=true, so a workflow read must
// normalize before newline-anchored assertions; an LF checkout passes through unchanged.
function readWorkflow(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8").replaceAll("\r\n", "\n");
}

test("rewrite CI runs the integration tier on every PR and merges the boundary gates into quick-gates", () => {
  const workflow = readWorkflow(".github/workflows/rewrite-ci.yml");
  const sectionFor = (source, job) => {
    const start = source.indexOf(`  ${job}:`);
    assert.notEqual(start, -1, `${job} must exist`);
    const remainder = source.slice(start + job.length + 3),
      next = remainder.search(/\n  [A-Za-z0-9_-]+:/u);
    return source.slice(start, next === -1 ? source.length : start + job.length + 3 + next);
  };
  // Every required check must also report on the merge queue's temporary merge ref, or the queue
  // waits forever for a context that its merge_group event never starts.
  assert.match(workflow, /\n  merge_group:\n    types: \[checks_requested\]/u);
  for (const job of [
    "quick-gates",
    "fast-contract",
    "integration-shard",
    "package-policy",
    "gui-build",
    "crlf-checkout",
  ]) {
    assert.match(sectionFor(workflow, job), /github\.event_name == 'merge_group'/u, `${job} must run for merge groups`);
  }
  // The integration shards once skipped rebuild-base PRs on the claim that they
  // only exercised retired 07-11 machinery. 66 tier-marked files falsified it,
  // so the tier runs on every PR again; nothing may re-scope it by base branch.
  const integrationBlock = workflow.slice(
    workflow.indexOf("  integration-shard:"),
    workflow.indexOf("  linux-arm64-smoke:"),
  );
  assert.doesNotMatch(integrationBlock, /base_ref/u);

  // The boundary gates used to run in their own lane, then were excluded from it and run from a
  // second step the baseline lane never took. dec_127E3F9C47D2842DA7AB86E0F4/CH2 folds them into
  // quick-gates: one lane, one manifest-runner step. task_1520e155e64d4d5261d87ab16b keeps it one
  // required context but moves typecheck to its own step (it writes package dist) and runs the
  // other 59 gates through a four-worker pool. Re-splitting the job, excluding another gate, or
  // dropping the pool has to be a deliberate edit here.
  const mergedCommands = [...workflow.matchAll(/--workflow-job quick-gates(?:\s+([^\n]+))?/gu)];
  assert.equal(mergedCommands.length, 1, "quick-gates must run one gate set for every base branch");
  assert.match(mergedCommands[0][1] ?? "", /--parallel 4/u, "the remaining gates run in a four-worker pool");
  assert.match(mergedCommands[0][1] ?? "", /--exclude typecheck/u, "typecheck runs alone before the pool");
  const quickGatesSection = sectionFor(workflow, "quick-gates");
  assert.match(quickGatesSection, /- name: Typecheck before the parallel gate pool\n\s+run: npm run typecheck/u);
  assert.ok(
    quickGatesSection.indexOf("npm run typecheck") < quickGatesSection.indexOf("--workflow-job quick-gates"),
    "typecheck must finish before the parallel pool starts",
  );
  assert.equal(workflow.includes("\n  boundaries:"), false, "the separate boundaries lane is retiered");

  for (const job of ["quick-gates", "fast-contract", "integration-shard", "package-policy", "gui-build"]) {
    assert.match(workflow, new RegExp(`^  ${job}:`, "mu"), `${job} must remain a general PR lane`);
  }
  const prBodyWorkflow = readWorkflow(".github/workflows/pr-body.yml");
  assert.match(prBodyWorkflow, /\n  merge_group:\n    types: \[checks_requested\]/u);
  for (const job of ["pr-body-lint", "pr-body-advisory"]) {
    assert.match(
      sectionFor(prBodyWorkflow, job),
      /github\.event_name == 'merge_group'/u,
      `${job} must run for merge groups`,
    );
  }
  // Two aggregate jobs keep the existing enforcement: the required body/governance checks block,
  // while the advisory checks stay non-blocking. Both run their full manifest plan before failing,
  // so a run reports every check without letting an earlier failure hide the rest.
  assert.match(prBodyWorkflow, /^  pr-body-lint:/mu, "the required aggregate PR-body job must remain");
  assert.match(prBodyWorkflow, /^  pr-body-advisory:/mu, "the advisory aggregate PR-body job must remain");
  assert.match(prBodyWorkflow, /run: node tools\/run-manifest-gates\.mjs --workflow-job pr-body-lint/u);
  assert.match(prBodyWorkflow, /run: node tools\/run-manifest-gates\.mjs --workflow-job pr-body-advisory/u);
  assert.doesNotMatch(
    prBodyWorkflow,
    /^  (?:production-delta|evidence-contract|dependency-policy-declaration):/mu,
    "body checks run inside the aggregate jobs, not as separate jobs",
  );
});

test("rewrite CI dependency artifact includes the daemon output built by npm ci", () => {
  const workflow = readWorkflow(".github/workflows/rewrite-ci.yml");
  const installBlock = workflow.slice(workflow.indexOf("  install:"), workflow.indexOf("  # Push to main"));

  assert.match(
    installBlock,
    /run: npm ci[\s\S]*run: tar -cf "\$RUNNER_TEMP\/node-modules\.tar" node_modules packages\/daemon\/dist/u,
  );
  assert.match(installBlock, /name: node-modules-\$\{\{ hashFiles\('package-lock\.json'\) \}\}/u);
  assert.match(
    workflow,
    /run: tar -xf "\$RUNNER_TEMP\/node-modules\.tar" && touch packages\/daemon\/dist\/build-id\.txt/u,
  );
});

test("gate surface check accepts a consistent minimal manifest", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root);

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gate surface check passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects package aggregate commands missing from the manifest", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      packageJson(packageJson) {
        packageJson.scripts.check = `${packageJson.scripts.check} && npm run harness:unregistered-gate`;
        packageJson.scripts["harness:unregistered-gate"] = "node tools/unregistered-gate.mjs";
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /scripts\.check contains "npm run harness:unregistered-gate"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects a PR workflow lane that no longer runs a required manifest gate", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      workflow(workflow) {
        return workflow.replace("      - run: npm run harness:check-gate-surface\n", "");
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /check-gate-surface expects boundaries to run "npm run harness:check-gate-surface"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects a workflow command absent from the shared infrastructure list", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      workflow(workflow) {
        return workflow.replace(
          "      - run: npm run harness:check-import-boundaries\n",
          "      - run: npm run harness:check-import-boundaries\n      - run: npm run harness:unmanifested\n",
        );
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /boundaries runs "npm run harness:unmanifested" but no manifest gate declares that command/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check accepts a GUI E2E manifest runner wrapped by xvfb and tee", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      manifest(manifest) {
        manifest.surfaces.rewriteCi.pullRequestGateJobs.push("gui-e2e");
        manifest.surfaces.branchProtection.requiredContexts.push("gui-e2e");
        manifest.gates.push({
          id: "test-gui-e2e",
          command: "npm run test:gui:e2e",
          category: "smoke",
          tier: "pr-required",
          authoritySource: ["packages/gui/e2e/electron-smoke.e2e.mjs"],
          consumerScope: ["Electron shell smoke through Playwright for Electron"],
          githubContext: {
            requiredContexts: ["gui-e2e"],
            workflowJobs: ["gui-e2e"],
            nodeVersions: [24],
          },
          allowlistPolicy: { allowed: false },
          bypassFixtureRequired: false,
          executionSurfaces: {
            packageJson: { check: false, checkPr: false, script: null },
            rewriteCi: { pullRequestJobs: ["gui-e2e"], nonPullRequestJobs: [] },
            branchProtection: { required: true, contexts: ["gui-e2e"] },
          },
        });
      },
      workflow(workflow) {
        return workflow.replace(
          "  boundaries:\n",
          [
            "  gui-e2e:",
            "    if: github.event_name == 'pull_request'",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: npm ci",
            "      - run: mkdir -p artifacts/gui-e2e",
            "      - run: xvfb-run --auto-servernum node tools/run-manifest-gates.mjs --workflow-job gui-e2e 2>&1 | tee artifacts/gui-e2e/gui-e2e.log",
            "  boundaries:",
            "",
          ].join("\n"),
        );
      },
      branchProtection(branchProtection) {
        return branchProtection.replace("- boundaries\n", "- boundaries\n- gui-e2e\n");
      },
    });

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gate surface check passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects branch-protection document drift from required contexts", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      branchProtection(branchProtection) {
        return branchProtection.replace("- boundaries\n", "");
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /required contexts is missing manifest entry boundaries/);
    assert.match(result.stderr, /check-gate-surface requires context boundaries/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects a required gate step that continues on error", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      workflow(workflow) {
        return workflow.replace(
          "      - run: npm run harness:check-gate-surface\n",
          "      - run: npm run harness:check-gate-surface\n        continue-on-error: true\n",
        );
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /check-gate-surface expects boundaries to run/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects non-PR gates without a tier reason", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      manifest(manifest) {
        manifest.gates.find((gate) => gate.id === "aggregate-full-check").tierReason = "";
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /aggregate-full-check is main-only but has an empty tierReason/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check includes a bypass fixture for missing boundary bypass coverage", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      manifest(manifest) {
        manifest.gates.find((gate) => gate.id === "check-import-boundaries").bypassFixtureRequired = false;
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /check-import-boundaries is boundary but bypassFixtureRequired is not true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check rejects boundary allowlists embedded in the checker file", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      manifest(manifest) {
        manifest.gates.find((gate) => gate.id === "check-import-boundaries").allowlistPolicy = {
          allowed: true,
          location: "tools/check-import-boundaries.mjs",
          adrOrDecisionRequired: true,
        };
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /check-import-boundaries allowlistPolicy\.location must be outside the checker file tools\/check-import-boundaries\.mjs/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check exempts helper jobs from both event inventories", () => {
  // dec_F5B2CBF8B45042B6DA2824A7FA/CH4 added the install helper job, which runs on
  // pull_request and push but is not a gate. Helper jobs are exempt from the pull-request
  // AND non-pull-request gate-job inventories here, matching check-gate-manifest-invariants;
  // before this alignment the two checkers demanded opposite listings for the same job.
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      manifest(manifest) {
        manifest.surfaces.rewriteCi.helperJobsNotRegisteredAsGates.push("install");
      },
      workflow(workflow) {
        return workflow.replace(
          "  full-check:\n",
          [
            "  install:",
            "    if: github.event_name == 'pull_request' || github.event_name == 'push'",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: npm ci",
            '      - run: tar -cf "$RUNNER_TEMP/node-modules.tar" node_modules',
            "  full-check:",
            "",
          ].join("\n"),
        );
      },
    });

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gate surface check passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate surface check still requires non-helper non-PR jobs in the non-PR inventory", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      workflow(workflow) {
        return workflow.replace(
          "  full-check:\n",
          [
            "  nightly-extra:",
            "    if: github.event_name != 'pull_request' && github.event_name != 'push'",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: npm ci",
            "  full-check:",
            "",
          ].join("\n"),
        );
      },
    });

    const result = runChecker(root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /contains unmanifested entry nightly-extra/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeFixtureRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gate-surface-"));
  mkdirSync(path.join(root, "tools"), { recursive: true });
  mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  return root;
}

function writeFixture(root, overrides = {}) {
  const manifest = makeManifest();
  const packageJson = makePackageJson();
  let workflow = makeWorkflow();
  let branchProtection = makeBranchProtection();

  overrides.manifest?.(manifest);
  overrides.packageJson?.(packageJson);
  workflow = overrides.workflow?.(workflow) ?? workflow;
  branchProtection = overrides.branchProtection?.(branchProtection) ?? branchProtection;

  writeFileSync(path.join(root, "tools/gate-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(path.join(root, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");
  writeFileSync(path.join(root, ".github/workflows/rewrite-ci.yml"), workflow, "utf8");
  writeFileSync(path.join(root, ".github/workflows/pr-body.yml"), "name: pr-body\non: pull_request\njobs:\n", "utf8");
  writeFileSync(path.join(root, ".github/branch-protection.md"), branchProtection, "utf8");
}

function makeManifest() {
  return {
    schema: "harness-anything/gate-manifest/v1",
    surfaces: {
      packageJson: {
        check: ["typecheck", "check-gate-surface", "check-import-boundaries"],
        checkPr: ["typecheck", "check-gate-surface", "check-import-boundaries"],
      },
      rewriteCi: {
        pullRequestGateJobs: ["typecheck", "boundaries"],
        helperJobsNotRegisteredAsGates: [],
        nonPullRequestGateJobs: ["full-check"],
      },
      branchProtection: {
        requiredContexts: ["typecheck (24)", "boundaries"],
        enforceAdmins: false,
      },
    },
    gates: [
      {
        id: "aggregate-full-check",
        aggregate: true,
        command: "npm run check",
        category: "meta-governance",
        tier: "main-only",
        tierReason: "Full aggregate check runs outside pull_request.",
        authoritySource: ["package.json:scripts.check"],
        consumerScope: ["full gate suite"],
        githubContext: {
          requiredContexts: [],
          workflowJobs: ["full-check"],
          nodeVersions: [24],
        },
        allowlistPolicy: { allowed: false },
        bypassFixtureRequired: false,
        executionSurfaces: {
          packageJson: { check: false, checkPr: false, script: "check" },
          rewriteCi: { pullRequestJobs: [], nonPullRequestJobs: ["full-check"] },
          branchProtection: { required: false, contexts: [] },
        },
      },
      {
        id: "typecheck",
        command: "npm run typecheck",
        category: "local-consistency",
        tier: "pr-required",
        authoritySource: ["tsconfig.json"],
        consumerScope: ["TypeScript project references"],
        githubContext: {
          requiredContexts: ["typecheck (24)"],
          workflowJobs: ["typecheck"],
          nodeVersions: [24],
        },
        allowlistPolicy: { allowed: false },
        bypassFixtureRequired: false,
        executionSurfaces: {
          packageJson: { check: true, checkPr: true, script: "typecheck" },
          rewriteCi: { pullRequestJobs: ["typecheck"], nonPullRequestJobs: [] },
          branchProtection: { required: true, contexts: ["typecheck (24)"] },
        },
      },
      {
        id: "check-gate-surface",
        command: "npm run harness:check-gate-surface",
        category: "meta-governance",
        tier: "pr-required",
        authoritySource: ["tools/gate-manifest.json"],
        consumerScope: ["gate execution surfaces"],
        githubContext: {
          requiredContexts: ["boundaries"],
          workflowJobs: ["boundaries"],
          nodeVersions: [24],
        },
        allowlistPolicy: { allowed: false },
        bypassFixtureRequired: false,
        executionSurfaces: {
          packageJson: { check: true, checkPr: true, script: "harness:check-gate-surface" },
          rewriteCi: { pullRequestJobs: ["boundaries"], nonPullRequestJobs: [] },
          branchProtection: { required: true, contexts: ["boundaries"] },
        },
      },
      {
        id: "check-import-boundaries",
        command: "npm run harness:check-import-boundaries",
        category: "boundary",
        tier: "pr-required",
        authoritySource: ["package.json:workspaces"],
        consumerScope: ["cross-package import graph"],
        githubContext: {
          requiredContexts: ["boundaries"],
          workflowJobs: ["boundaries"],
          nodeVersions: [24],
        },
        allowlistPolicy: { allowed: false },
        bypassFixtureRequired: true,
        executionSurfaces: {
          packageJson: { check: true, checkPr: true, script: "harness:check-import-boundaries" },
          rewriteCi: { pullRequestJobs: ["boundaries"], nonPullRequestJobs: [] },
          branchProtection: { required: true, contexts: ["boundaries"] },
        },
      },
    ],
  };
}

function makePackageJson() {
  return {
    type: "module",
    scripts: {
      check: "npm run typecheck && npm run harness:check-gate-surface && npm run harness:check-import-boundaries",
      "check:pr": "npm run typecheck && npm run harness:check-gate-surface && npm run harness:check-import-boundaries",
      typecheck: "tsc -b --pretty false",
      "harness:check-gate-surface": "node tools/check-gate-surface.mjs",
      "harness:check-import-boundaries": "node tools/check-import-boundaries.mjs",
    },
  };
}

function makeWorkflow() {
  return [
    "name: rewrite-ci",
    "on:",
    "  pull_request:",
    "  push:",
    "    branches:",
    "      - main",
    "jobs:",
    "  full-check:",
    "    if: github.event_name != 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm ci",
    "      - run: git diff --check",
    "      - run: npm run check",
    "  typecheck:",
    "    if: github.event_name == 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm ci",
    "      - run: npm run typecheck",
    "  boundaries:",
    "    if: github.event_name == 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm ci",
    "      - run: npm run harness:check-gate-surface",
    "      - run: npm run harness:check-import-boundaries",
    "",
  ].join("\n");
}

function makeBranchProtection() {
  return [
    "# Branch Protection Policy",
    "",
    "The current GitHub branch-protection configuration for `main` has administrator",
    "enforcement disabled and requires these status contexts:",
    "",
    "- typecheck (24)",
    "- boundaries",
    "",
    "## Admin Bypass",
    "",
    "Bypass must be recorded.",
    "",
  ].join("\n");
}

function runChecker(cwd) {
  return spawnSync(process.execPath, [checkerPath], {
    cwd,
    encoding: "utf8",
  });
}
