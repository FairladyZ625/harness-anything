// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  auditWithBaseline as auditDurableActionAuthorization,
  domainSourceInputs,
  replacedSourceGraph,
} from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const { inputs, effects } = await domainSourceInputs();

for (const [kind, file, from, to] of [
  [
    "settings-update",
    "packages/daemon/src/daemon-host/repo-cell-action-dispatch.ts",
    "settings: makeSettingsActionRuntime(cell, cell.settings)",
    'settings: () => { throw new Error("detached settings runtime"); }',
  ],
  [
    "task-transition",
    "packages/daemon/src/daemon-host/repo-cell-action-dispatch.ts",
    "task: async (contract, catalogAction, catalogBinding) => {",
    'task: async () => { throw new Error("detached task catalog runtime"); }, detachedTask: async (contract, catalogAction, catalogBinding) => {',
  ],
])
  test(`detaching ${kind} keeps owner authority but rejects its unreachable source`, () => {
    const result = auditDurableActionAuthorization(repoRoot, inputs, {
        only: [kind],
        graph: replacedSourceGraph(file, from, to),
      }),
      source = effects.find((entry) => entry.route === kind),
      row = result.sourceRows.find((entry) => entry.id === source.candidateId);
    assert.equal(result.rows.find((entry) => entry.id === kind)?.ok, true);
    assert.equal(row?.ok, false, JSON.stringify(row));
    assert.ok(result.findings.some((finding) => finding.includes(source.candidateId)));
  });
