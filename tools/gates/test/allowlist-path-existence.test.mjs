// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { allowlistJsonPolicies, auditAllowlistRefReachability, main } from "../allowlist-path-existence.mjs";
import { EVIDENCE_INDEX } from "../evidence-index.mjs";
import { captureGate, writeRepoFile } from "./helpers.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("ontology closure candidates are live source paths with the accepted CH1 citation", () => {
  assert.deepEqual(allowlistJsonPolicies["ontology-closure.json"], {
    pathSections: { candidates: "path" },
    nonPathSections: [],
  });
  assert.ok(EVIDENCE_INDEX.decisions.includes("dec_7E44897ECDCAEF2B92EC66A260"));
});

test("B13 ratchet accepts live paths and rejects an allowlist row for a missing file", (t) => {
  const repository = captureGate(() => main(["--root", repoRoot, "--mode", "ratchet"]));
  assert.equal(repository.code, 0, repository.stderr || repository.stdout);
  assert.match(repository.stdout, /checked path-accounting entries \([1-9]\d*\)/u);
  assert.match(repository.stdout, /checked ref-accounting entries \([1-9]\d*\)/u);
  assert.match(repository.stdout, /findings \(0\)/u);

  const fixturePath = path.join(import.meta.dirname, "fixtures/allowlist-path-existence-missing.json");

  const positive = captureGate(() => main(["--root", repoRoot, "--fixture", fixturePath, "--mode", "ratchet"]));
  assert.equal(positive.code, 1);
  assert.match(positive.stdout, /findings \(1\)/u);
  assert.match(positive.stdout, /packages\/allowlist-positive-control-does-not-exist\.ts does not exist/u);
  assert.doesNotMatch(positive.stdout, /packages does not exist/u);

  const unclassifiedRoot = mkdtempSync(path.join(tmpdir(), "allowlist-path-unclassified-"));
  t.after(() => rmSync(unclassifiedRoot, { recursive: true, force: true }));
  writeRepoFile(
    unclassifiedRoot,
    "tools/gate-allowlists/new-governance-list.json",
    '{"schema":"harness-anything/gate-allowlist/v1","gateId":"new-governance-list","entries":{}}\n',
  );
  const unclassified = captureGate(() => main(["--root", unclassifiedRoot, "--mode", "ratchet"]));
  assert.equal(unclassified.code, 1);
  assert.match(unclassified.stderr, /unclassified JSON allowlist\(s\): new-governance-list\.json/u);
});

test("B13 ref audit accepts reachable citations and blocks dangling or malformed segments", () => {
  const index = {
    tasks: ["task_aceaabaedfedcf9cb062ccf883"],
    decisions: ["dec_B1F5FF7648436C985F38F14226"],
    adrs: { "ADR-0022": ["D3", "D6"] },
    documents: ["harness/contracts/41-port-discipline-contracts.md#1"],
  };

  const reachable = auditAllowlistRefReachability(index, [
    { source: "f:entries.paths[0].ref", ref: "task_aceaabaedfedcf9cb062ccf883" },
    { source: "f:entries.paths[1].ref", ref: "dec_B1F5FF7648436C985F38F14226; task_aceaabaedfedcf9cb062ccf883" },
    { source: "f:entries.paths[2].ref", ref: "ADR-0022" },
    { source: "f:entries.paths[3].ref", ref: "ADR-0022#D6; harness/contracts/41-port-discipline-contracts.md#1" },
    { source: "f:entries.paths[4].ref", ref: "ADR-0022;" },
  ]);
  assert.equal(reachable.checked, 5);
  assert.deepEqual(reachable.findings, []);

  const blocked = auditAllowlistRefReachability(index, [
    { source: "f[0].ref", ref: "task_00000000000000000000000000" },
    { source: "f[1].ref", ref: "dec_B284A85A" },
    { source: "f[2].ref", ref: "ADR-9999" },
    { source: "f[3].ref", ref: "ADR-0022#D9" },
    { source: "f[4].ref", ref: "harness/contracts/missing-ledger-doc.md#1" },
    { source: "f[5].ref", ref: "PR-1234" },
    { source: "f[6].ref", ref: "ADR-0022#D6; dec_DOES_NOT_EXIST" },
  ]);
  assert.equal(blocked.checked, 7);
  assert.deepEqual(
    blocked.findings.map((finding) => finding.replace(/^f\[\d\]\.ref: /u, "")),
    [
      '"task_00000000000000000000000000" is not reachable in the evidence index',
      '"dec_B284A85A" is not reachable in the evidence index',
      '"ADR-9999" is not reachable in the evidence index',
      '"ADR-0022#D9" is not reachable in the evidence index',
      '"harness/contracts/missing-ledger-doc.md#1" is not reachable in the evidence index',
      '"PR-1234" is not a task, decision, ADR, or ledger document citation',
      '"dec_DOES_NOT_EXIST" is not reachable in the evidence index',
    ],
  );
});

test("B13 ratchet audits fixture refs against the evidence index end to end", () => {
  const fixturePath = path.join(import.meta.dirname, "fixtures/allowlist-ref-reachability-missing.json");
  const result = captureGate(() => main(["--root", repoRoot, "--fixture", fixturePath, "--mode", "ratchet"]));
  assert.equal(result.code, 1);
  assert.match(result.stdout, /checked ref-accounting entries \(2\)/u);
  assert.match(result.stdout, /task_00000000000000000000000000" is not reachable in the evidence index/u);
  assert.doesNotMatch(result.stdout, /ADR-0022/u);
});

test("B13 accepts the action-catalog null allowlist and its decision citations resolve", () => {
  // The live audit above fails closed when a JSON allowlist is unclassified; this pins the
  // file's non-path classification and the evidence-index row that makes its refs reachable.
  const allowlist = JSON.parse(
    readFileSync(path.join(repoRoot, "tools/gate-allowlists/action-catalog-null.json"), "utf8"),
  );
  const refs = allowlist.entries.catalogNulls.map((entry, index) => ({
    source: `action-catalog-null.json:entries.catalogNulls[${index}].ref`,
    ref: entry.ref,
  }));
  // dec_2446BC2F8C68630F71AE3E3BD7 CH4 binds the four dynamic artifact CRUD rows, so the
  // allowlist is now empty. dec_2BF45FF7 CH1 keeps repo-read out of the gate set because it is a
  // read-only admission; the remaining rows only ever leave.
  assert.equal(refs.length, 0);
  assert.equal(
    allowlist.entries.catalogNulls.some(({ value }) => value === "repository-read"),
    false,
    "repository-read is a read-only admission outside the action-catalog-null gate set",
  );
  assert.deepEqual(auditAllowlistRefReachability(EVIDENCE_INDEX, refs).findings, []);
});

test("B13 audits integration over-budget exceptions as live test paths", () => {
  // The live audit above covers these rows only while this classification holds: an exception
  // naming a deleted or renamed test file must turn the ratchet red instead of lingering.
  assert.deepEqual(allowlistJsonPolicies["check-integration-test-shards.json"], {
    pathSections: { overBudgetFiles: "value" },
    nonPathSections: ["intentionalTestDeletions"],
  });
  const allowlist = JSON.parse(
    readFileSync(path.join(repoRoot, "tools/gate-allowlists/check-integration-test-shards.json"), "utf8"),
  );
  const refs = allowlist.entries.overBudgetFiles.map((entry, index) => ({
    source: `check-integration-test-shards.json:entries.overBudgetFiles[${index}].ref`,
    ref: entry.ref,
  }));
  // dec_193D3BD6C59FCA1ECE4C820415/CH1 (task_4297bfe9135d522c2052857df3) brings every integration
  // file within the 180s per-file budget, so overBudgetFiles is now empty.
  assert.equal(refs.length, 0);
  assert.deepEqual(auditAllowlistRefReachability(EVIDENCE_INDEX, refs).findings, []);

  // G2-Pilot (dec_D4E17008698EDF708A9FB1CFF7/CH1, task_ac22e12694a9c5b10949c86d0d) intentional
  // consolidation deletions resolve cleanly against the evidence index.
  assert.ok(EVIDENCE_INDEX.tasks.includes("task_ac22e12694a9c5b10949c86d0d"));
  assert.ok(EVIDENCE_INDEX.decisions.includes("dec_D4E17008698EDF708A9FB1CFF7"));
  const pilotDeletions = allowlist.entries.intentionalTestDeletions
    .filter((entry) => entry.ref === "task_ac22e12694a9c5b10949c86d0d")
    .map((entry, index) => ({
      source: `check-integration-test-shards.json:entries.intentionalTestDeletions[pilot:${index}].ref`,
      ref: entry.ref,
    }));
  assert.equal(pilotDeletions.length, 19);
  assert.deepEqual(auditAllowlistRefReachability(EVIDENCE_INDEX, pilotDeletions).findings, []);

  const fleetTask = "task_18f7ee700014db132d99a4bd91";
  assert.ok(EVIDENCE_INDEX.tasks.includes(fleetTask));
  const fleetDeletions = allowlist.entries.intentionalTestDeletions.filter((entry) => entry.ref === fleetTask);
  assert.deepEqual(
    fleetDeletions.map((entry) => entry.value),
    [
      "packages/daemon/test/fleet-canonical-event-subscription.integration.test.ts",
      "packages/daemon/test/fleet-doc-show-budget.integration.test.ts",
      "packages/daemon/test/fleet-doc-sync-concurrency.integration.test.ts",
      "packages/daemon/test/fleet-task-escalation.integration.test.ts",
    ],
  );
  for (const entry of fleetDeletions) {
    assert.equal(entry.taskId, fleetTask);
    assert.equal(entry.decisionId, "dec_D4E17008698EDF708A9FB1CFF7");
    assert.ok(entry.reason.includes(`${entry.decisionId}/CH1`));
  }

  const cliDeletions = allowlist.entries.intentionalTestDeletions.filter(
    (entry) => entry.ref === "task_8920a2cf10ee74315bd236d47e",
  );
  assert.deepEqual(
    cliDeletions.map((entry) => entry.value),
    [
      "packages/cli/test/task-assignment.integration.test.ts",
      "packages/cli/test/task-create-plan-guidance.integration.test.ts",
      "packages/cli/test/task-mission-write-path.integration.test.ts",
      "packages/cli/test/daemon-fleet-status.integration.test.ts",
      "packages/cli/test/runtime-cli-lifecycle.integration.test.ts",
    ],
  );
  assert.ok(cliDeletions.every((entry) => entry.reason.includes("dec_D4E17008698EDF708A9FB1CFF7/CH1")));
  const cliRefs = cliDeletions.map((entry) => ({ source: entry.value, ref: entry.ref }));
  assert.deepEqual(auditAllowlistRefReachability(EVIDENCE_INDEX, cliRefs).findings, []);
});

test("B13 audits check-windows-portability frozen baseline paths and task citation", () => {
  assert.deepEqual(allowlistJsonPolicies["check-windows-portability.json"], {
    pathSections: {
      hardcodedTmpSock: "path",
      unguardedCmdSpawn: "path",
      unguardedPosixModeAssertion: "path",
      unguardedPosixShellExec: "path",
      unguardedSigkillSignalAssertion: "path",
      forbiddenPowershellCimProbe: "path",
    },
    nonPathSections: [],
  });
  assert.ok(EVIDENCE_INDEX.tasks.includes("task_60653ee4139523060fac49b667"));
  assert.ok(EVIDENCE_INDEX.tasks.includes("task_8dcc04f9af4d409c083fda162b"));
  assert.ok(EVIDENCE_INDEX.decisions.includes("dec_24E62D650F4905663399CB335A"));
  const allowlist = JSON.parse(
    readFileSync(path.join(repoRoot, "tools/gate-allowlists/check-windows-portability.json"), "utf8"),
  );
  const refs = Object.entries(allowlist.entries).flatMap(([section, entries]) =>
    entries.map((entry, index) => ({
      source: `check-windows-portability.json:entries.${section}[${index}].ref`,
      ref: entry.ref,
    })),
  );
  assert.ok(refs.length > 0);
  assert.deepEqual(auditAllowlistRefReachability(EVIDENCE_INDEX, refs).findings, []);
});
