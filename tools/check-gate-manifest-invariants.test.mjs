// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkerPath = path.join(repoRoot, "tools/check-gate-manifest-invariants.mjs");

test("accepts a consistent deterministic gate on local, PR, and main-full surfaces", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
    });

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gate manifest invariants passed/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("positive control rejects a deterministic gate without a CI execution surface", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local"],
      pullRequestJobs: [],
      nonPullRequestJobs: [],
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate is deterministic but executionSurfaces\.classes omits pr, main, main-full, and nightly/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accepts a deterministic gate on the nightly surface", () => {
  // dec_F5B2CBF8B45042B6DA2824A7FA/CH3 moved two deterministic advisory gates to the
  // nightly schedule: a deterministic gate stays CI-visible through the nightly class,
  // so the invariant accepts "pr or nightly" instead of "pr" alone.
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      tier: "nightly-only",
      deterministic: true,
      surfaceClasses: ["nightly"],
      pullRequestJobs: [],
      nonPullRequestJobs: [],
      scheduleOnly: true,
      packageJsonSurface: { check: false, checkPr: false, script: null },
    });

    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gate manifest invariants passed/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects manifest workflow execution surfaces that drift from the actual job steps", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      workflowRun: "echo manifest runner was removed",
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate declares PR workflow job boundaries, but its command is absent from that job/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a required manifest runner step that continues on error", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      workflowContinueOnError: true,
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate declares PR workflow job boundaries, but its command is absent from that job/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an actual PR gate job that is absent from the manifest workflow inventory", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      workflowExtra: [
        "  extra-gate:",
        "    if: github.event_name == 'pull_request'",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: npm run harness:extra-gate",
      ],
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /workflow PR gate jobs contains unmanifested job extra-gate/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a main-full declaration when the full-check aggregate step drifts", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      fullCheckRun: "echo full check was removed",
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate declares non-PR workflow job full-check, but its command is absent from that job/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects canonical PR surface labels without a declared PR workflow job", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: false,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: [],
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /example-gate executionSurfaces\.classes pr does not match its PR workflow jobs/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a workflow command absent from the shared infrastructure list", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      workflowRun: "npm run harness:unmanifested",
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /workflow job boundaries runs unmanifested command "npm run harness:unmanifested"/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects protected surfaces that match no tracked files", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      protectedSurfaces: [
        "tools/example-gate.mjs",
        "packages/gui/e2e",
        "packages/kernel/fixtures/canonical-events/",
        "decision:dec_example",
      ],
      trackedFiles: [
        "tools/example-gate.mjs",
        "packages/gui/e2e/example.e2e.mjs",
        "packages/kernel/fixtures/canonical-events/example.json",
      ],
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /failed with 3 finding\(s\)/u);
    assert.match(result.stderr, /packages\/gui\/e2e/u);
    assert.match(result.stderr, /packages\/kernel\/fixtures\/canonical-events\//u);
    assert.match(result.stderr, /decision:dec_example/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects covered positiveControl evidence or repo authoritySource paths that do not exist", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      positiveControlEvidence: ["tools/nonexistent.test.mjs"],
      authoritySource: ["packages/gui/e2e/nonexistent.e2e.mjs"],
      createEvidenceFile: false,
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate positiveControl\.evidence path "tools\/nonexistent\.test\.mjs" does not exist/u,
    );
    assert.match(
      result.stderr,
      /example-gate has positiveControl\.status "covered" but positiveControl\.evidence names no existing test or fixture path/u,
    );
    assert.match(
      result.stderr,
      /example-gate authoritySource path "packages\/gui\/e2e\/nonexistent\.e2e\.mjs" does not exist/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects covered positiveControl evidence that contains only prose with no tracked path", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      positiveControlEvidence: ["Prose description without a concrete test file path."],
      createEvidenceFile: false,
    });

    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /example-gate has positiveControl\.status "covered" but positiveControl\.evidence names no existing test or fixture path/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validates optional retirement triple when declared on a gate", () => {
  const root = makeFixtureRoot();
  try {
    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      retirement: { replacesOrReplacedBy: [], unlockCondition: "", replayTest: "tools/example-gate.test.mjs" },
    });

    const invalid = runChecker(root);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /example-gate retirement must declare replacesOrReplacedBy/u);

    writeFixture(root, {
      deterministic: true,
      surfaceClasses: ["local", "pr", "main-full"],
      pullRequestJobs: ["boundaries"],
      retirement: {
        replacesOrReplacedBy: ["w03-preset-retirement"],
        unlockCondition: "Retired after resolver contract coverage.",
        replayTest: "tools/example-gate.test.mjs",
      },
    });
    const valid = runChecker(root);
    assert.equal(valid.status, 0, valid.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeFixtureRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gate-invariants-"));
  mkdirSync(path.join(root, "tools"), { recursive: true });
  mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  return root;
}

function writeFixture(
  root,
  {
    tier = "pr-required",
    deterministic,
    surfaceClasses,
    pullRequestJobs,
    nonPullRequestJobs = ["full-check"],
    scheduleOnly = false,
    packageJsonSurface = { check: true, checkPr: true, script: "harness:example-gate" },
    workflowRun = "node tools/run-manifest-gates.mjs --workflow-job boundaries",
    workflowContinueOnError = false,
    workflowExtra = [],
    fullCheckRun = "npm run check",
    protectedSurfaces = [],
    trackedFiles = [],
    positiveControlEvidence = ["tools/example-gate.test.mjs"],
    authoritySource = undefined,
    retirement = undefined,
    createEvidenceFile = true,
  },
) {
  const manifest = {
    schema: "harness-anything/gate-manifest/v2",
    surfaces: {
      rewriteCi: {
        pullRequestGateJobs: ["boundaries"],
        helperJobsNotRegisteredAsGates: [],
        nonPullRequestGateJobs: ["full-check"],
      },
    },
    gates: [
      {
        id: "aggregate-full-check",
        aggregate: true,
        command: "npm run check",
        deterministic: false,
        positiveControl: {
          status: "not-applicable",
          evidence: ["Composite runner; leaf gates own positive controls."],
        },
        executionSurfaces: {
          classes: ["local", "main-full"],
          packageJson: { check: true, checkPr: false, script: "check" },
          rewriteCi: { pullRequestJobs: [], nonPullRequestJobs: ["full-check"] },
          branchProtection: { required: false, contexts: [] },
        },
      },
      {
        id: "example-gate",
        command: "npm run harness:example-gate",
        tier,
        deterministic,
        ...(protectedSurfaces.length > 0
          ? {
              changeControl: {
                requiresGovernanceEvidence: true,
                protectedSurfaces,
              },
            }
          : {}),
        positiveControl: {
          status: "covered",
          evidence: positiveControlEvidence,
        },
        ...(authoritySource ? { authoritySource } : {}),
        ...(retirement ? { retirement } : {}),
        executionSurfaces: {
          classes: surfaceClasses,
          packageJson: packageJsonSurface,
          rewriteCi: { pullRequestJobs, nonPullRequestJobs, scheduleOnly },
          branchProtection: { required: true, contexts: ["boundaries"] },
        },
      },
    ],
  };
  const workflow = [
    "name: rewrite-ci",
    "on: [pull_request, push]",
    "jobs:",
    "  full-check:",
    "    if: github.event_name != 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    `      - run: ${fullCheckRun}`,
    "  boundaries:",
    "    if: github.event_name == 'pull_request'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    `      - run: ${workflowRun}`,
    ...(workflowContinueOnError ? ["        continue-on-error: true"] : []),
    ...workflowExtra,
    "",
  ].join("\n");

  writeFileSync(path.join(root, "tools/gate-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(path.join(root, ".github/workflows/rewrite-ci.yml"), workflow, "utf8");
  writeFileSync(path.join(root, ".github/workflows/pr-body.yml"), "name: pr-body\non: pull_request\njobs:\n", "utf8");
  if (createEvidenceFile) {
    const evidenceFile = path.join(root, "tools/example-gate.test.mjs");
    mkdirSync(path.dirname(evidenceFile), { recursive: true });
    writeFileSync(evidenceFile, "// fixture test\n", "utf8");
  }
  if (protectedSurfaces.length > 0) {
    for (const file of trackedFiles) {
      const absolute = path.join(root, file);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, `${file}\n`, "utf8");
    }
    runGit(root, ["init", "-q"]);
    runGit(root, ["add", "--all"]);
  }
}

function runGit(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
}

function runChecker(root) {
  return spawnSync(process.execPath, [checkerPath, "--root", root], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
}
