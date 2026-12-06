// harness-test-tier: contract
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { evaluateEvidenceEvent, validateEvidenceBody } from "../evidence-contract.mjs";
import { commitAll, makeRepo, writeRepoFile } from "./helpers.mjs";

const common = [
  "Run-URL: https://github.com/example/repo/actions/runs/123456",
  "Commit-SHA: 0123456789abcdef0123456789abcdef01234567",
  "Failed-Test: packages/cli/test/help.test.ts",
  "Scope: cli/help",
  "Owner: rebuild-ci",
];

test("G17 accepts complete CI and paired performance evidence", () => {
  const body = [
    "Evidence-Type: ci",
    ...common,
    "",
    "Evidence-Type: performance",
    ...common,
    "Fixture: cli-help-cold-start-v1",
    "Phase: cold-start",
    "Baseline: 89abcdef0123456789abcdef0123456789abcdef",
  ].join("\n");
  assert.deepEqual(validateEvidenceBody(body).errors, []);
  assert.equal(evaluateEvidenceEvent({ issue: { body } }).status, "verified");
});

test("G18 reports unknown when required attribution fields are absent", () => {
  const result = evaluateEvidenceEvent({ pull_request: { body: "CI-Attribution: flaky test\nScope: cli" } });
  assert.equal(result.status, "unknown");
  assert.match(result.errors.join("\n"), /missing run-url.*missing commit-sha.*missing failed-test.*missing owner/su);
});

test("G18 rejects absolute thresholds and performance evidence without a comparison", () => {
  const noComparison = [
    "Performance-Claim: cold start <= 200ms",
    ...common,
    "Fixture: cli-help-cold-start-v1",
    "Phase: cold-start",
    "Baseline: absolute",
  ].join("\n");
  assert.equal(validateEvidenceBody(noComparison).status, "unknown");
  assert.match(validateEvidenceBody(noComparison).errors.join("\n"), /paired SHA or evidence URL/u);

  const absoluteOnly = "Performance-Claim: finishes under 200ms";
  assert.match(
    validateEvidenceBody(absoluteOnly).errors.join("\n"),
    /missing fixture.*missing phase.*missing baseline/su,
  );
});

test("G17 returns N/A when an event makes no CI or performance claim", () => {
  const result = evaluateEvidenceEvent({ pull_request: { body: "Documentation only." } });
  assert.equal(result.status, "N/A");
  assert.deepEqual(result.claims, []);
  assert.deepEqual(result.errors, []);
  assert.deepEqual([result.e2eEvidence.level, result.e2eEvidence.source, result.warnings], [0, "none", []]);
});

test("G17 reports the direct-store warning from the PR diff and preserves success", () => {
  const { rootDir, base } = makeRepo({ "README.md": "base" });
  writeRepoFile(rootDir, "packages/gui/src/renderer/views/TaskDetailView.tsx", "export const title = 'Task';");
  const head = commitAll(rootDir);
  const body = "## Verification\n\n- Unit test asserted a row inserted directly into SQLite.\n";
  writeRepoFile(
    rootDir,
    "event.json",
    JSON.stringify({ pull_request: { body, base: { sha: base }, head: { sha: head } } }),
  );

  const entry = path.resolve(import.meta.dirname, "../evidence-contract.mjs");
  const result = spawnSync(process.execPath, [entry, "--event", "event.json"], {
    cwd: rootDir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "true" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^e2e-evidence: L1 direct-db-or-store-only$/mu);
  assert.match(result.stdout, /^::warning title=direct_db_only_e2e_warning::/mu);
  const warning = result.stdout.split(/\r?\n/u).find((line) => line.startsWith("{"));
  assert.equal(JSON.parse(warning).code, "direct_db_only_e2e_warning");
});
