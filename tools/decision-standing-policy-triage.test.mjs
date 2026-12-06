// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./decision-standing-policy-triage.mjs", import.meta.url));
const empty = { modules: [], productLines: [] };
const moduleScope = (modules) => ({ ...empty, modules });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "decision-triage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const decisions = join(root, "decisions");
  const manifest = join(root, "manifest.json");
  const entries = [
    [
      "dec_A",
      "standing_policy",
      moduleScope(["daemon", "tools"]),
      "repair_scope",
      moduleScope(["packages/daemon", "tools"]),
    ],
    ["dec_B", "standing_policy", empty, "repair_scope", { ...empty, actions: ["task-submit"] }],
    ["dec_C", "ordinary", empty, "promote_standing_policy", { ...empty, productLines: ["software/coding"] }],
    ["dec_D", "ordinary", empty, "retire", empty],
    ["dec_E", "ordinary", empty, "keep_ordinary", empty],
    [
      "dec_F",
      "standing_policy",
      moduleScope(["packages/kernel"]),
      "keep_standing_policy",
      moduleScope(["packages/kernel"]),
    ],
  ].map(([decisionId, decisionClass, currentAppliesTo, classification, targetAppliesTo]) => ({
    decisionId,
    decisionClass,
    proposer: decisionId === "dec_B" ? "person_other" : "person_owner",
    workspaceRevision: 7,
    classification,
    currentAppliesTo,
    targetAppliesTo,
    reason: "Owner's reviewed scope",
  }));
  for (const entry of [...entries, { ...entries[0], decisionId: "dec_retired" }]) {
    const dir = join(decisions, entry.decisionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "decision.md"),
      [
        "---",
        "schema: decision-package/v1",
        "decision_id: " + entry.decisionId,
        "state: " + (entry.decisionId === "dec_retired" ? "outcome_retired" : "in_effect"),
        "decisionClass: " + entry.decisionClass,
        "workspaceRevision: " + entry.workspaceRevision,
        "proposer: " + JSON.stringify({ principal: { personId: entry.proposer } }),
        "applies_to: " + JSON.stringify(entry.currentAppliesTo),
        "---",
        "",
      ].join("\r\n"),
    );
  }
  function write(rows = entries) {
    writeFileSync(manifest, JSON.stringify({ schema: "decision-standing-policy-triage/v1", entries: rows }));
  }
  function run(...args) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, "--root", decisions, ...args], {
      encoding: "utf8",
    });
    return { status, stdout, stderr };
  }
  write();
  return { entries, manifest, run, write };
}

test("audit separates unbound, invalid legacy names, and real single-segment repository paths", (t) => {
  const { run } = fixture(t);
  const result = run("--audit");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(run("--audit").stdout, result.stdout);
  const audit = JSON.parse(result.stdout);
  assert.equal(audit.packagesScanned, 7);
  assert.equal(audit.inEffect, 6);
  assert.equal(audit.standingPolicy, 3);
  assert.equal(audit.ordinaryUnscoped, 3);
  assert.equal(audit.standingPolicyUnscoped, 1);
  assert.equal(audit.standingPolicyOnlySingleSegmentModules, 1);
  assert.equal(audit.standingPolicyWithBareModules, 1);
  assert.equal(audit.standingPolicyBareModuleValues, 1);
  assert.equal(audit.standingPolicyWithRepositoryPaths, 2);
  assert.equal(audit.byProposer.person_other.standingPolicyUnscoped, 1);
});

test("validator checks full coverage and rejects duplicates, missing rows, and invalid target paths", (t) => {
  const { entries, manifest, run, write } = fixture(t);
  const valid = run("--validate-manifest", manifest);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout).errors, []);
  write(entries.map((entry) => (entry.decisionId === "dec_A" ? { ...entry, workspaceRevision: 6 } : entry)));
  const staleUnchangedScope = run("--validate-manifest", manifest);
  assert.equal(staleUnchangedScope.status, 0, staleUnchangedScope.stderr);
  assert.deepEqual(JSON.parse(staleUnchangedScope.stdout).errors, []);
  const [legacy, unbound, promoted, retired, historical, retained] = entries;
  write([
    { ...legacy, targetAppliesTo: moduleScope(["daemon"]) },
    { ...unbound, targetAppliesTo: moduleScope(["packages/no-such-module"]) },
    { ...promoted, targetAppliesTo: moduleScope(["packages/../tools"]) },
    { ...retired, workspaceRevision: 8 },
    { ...historical, targetAppliesTo: moduleScope(["C:/tools"]) },
    retained,
    retained,
  ]);
  const invalid = run("--validate-manifest", manifest);
  assert.equal(invalid.status, 1, invalid.stderr);
  const errors = JSON.parse(invalid.stdout).errors;
  for (const expected of [
    "daemon",
    "packages/no-such-module",
    "packages/../tools",
    "revision",
    "C:/tools",
    "duplicate",
  ])
    assert.ok(
      errors.some((error) => error.includes(expected)),
      expected,
    );
  write(entries.slice(1));
  const missing = run("--emit-commands", manifest, "--proposer", "person_owner");
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /Missing in_effect Decision: dec_A/u);
  assert.doesNotMatch(missing.stdout, /ha decision/u);
});

test("emitter quotes arguments and includes only actionable rows for the selected proposer", (t) => {
  const { entries, manifest, run, write } = fixture(t);
  const script = run("--emit-commands", manifest, "--proposer", "person_owner");
  assert.equal(script.status, 0, script.stderr);
  assert.match(script.stdout, /'amend' 'dec_A' '--reason' 'Owner'"'"'s reviewed scope'/u);
  assert.match(script.stdout, /'amend' 'dec_C'.*'--standing-policy'.*applies_to:/u);
  assert.match(script.stdout, /'transition' 'outcome_retired' 'dec_D'/u);
  assert.doesNotMatch(script.stdout, /dec_B|dec_E|dec_F/u);
  assert.match(script.stdout, /ha decision show "\$id" --json/u);
  assert.match(script.stdout, /Decision class or scope changed since review/u);
  assert.match(script.stdout, /scope\[key\].*expected\[key\]/u);
  assert.match(script.stdout, /--consent-by "\$proposer"/u);
  assert.match(script.stdout, /authorizationDecision\?\.actor\?\.principal\?\.personId !== proposer/u);
  assert.match(script.stdout, /receipt\.proof\?\.durable !== true/u);
  assert.match(script.stdout, /run_batch --dry-run\nif .*run_batch --apply/u);
  assert.equal(run("--emit-commands", manifest, "--proposer", "missing").status, 1);
  write(entries.map((row) => (row.decisionId === "dec_E" ? { ...row, targetAppliesTo: moduleScope(["tools"]) } : row)));
  const repairedOrdinary = run("--emit-commands", manifest, "--proposer", "person_owner");
  assert.equal(repairedOrdinary.status, 0, repairedOrdinary.stderr);
  assert.match(repairedOrdinary.stdout, /'amend' 'dec_E'.*applies_to:/u);
  assert.doesNotMatch(repairedOrdinary.stdout, /'amend' 'dec_E'.*--standing-policy/u);
});
