// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { auditWithBaseline, baselineAuthorizationInputs, replacedSourceGraph } from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const inputs = await baselineAuthorizationInputs();

// dec_7E44897ECDCAEF2B92EC66A260/CH1: the collector supplies its own publisher.
// Its unreachable ambient fallback cannot challenge the queued witness source.
const witnessSource = inputs.constants.actionDeclarations
  .find((action) => action.kind === "task-witness-rerun")
  .ontology.sources.find((source) => source.role === "effect").candidateId;
test("the witness collector supplied port preserves its registered queued authority", () => {
  const result = auditWithBaseline(repoRoot, inputs, { only: ["task-witness-rerun"] });
  assert.deepEqual(result.findings, [], JSON.stringify(result.sourceRows));
  assert.equal(result.sourceRows.find((source) => source.id === witnessSource)?.ok, true);
});
test("a detached witness catalog callback cannot borrow the collector publisher", () => {
  const file = "packages/daemon/src/daemon-host/repo-cell-action-dispatch.ts",
    result = auditWithBaseline(repoRoot, inputs, {
      only: ["task-witness-rerun"],
      graph: replacedSourceGraph(
        file,
        "return runTaskWitnessAction(cell, catalogAction, catalogBinding);",
        'return {outcome: "no_changes", opId: "detached-witness"};',
      ),
    });
  assert.equal(result.rows.find((row) => row.id === "task-witness-rerun")?.ok, true);
  assert.equal(result.sourceRows.find((source) => source.id === witnessSource)?.ok, false);
  assert.ok(result.findings.some((finding) => finding.includes(witnessSource)));
});

test("manual task review reaches the authorized launch after preparing outside the writer", () => {
  const result = auditWithBaseline(repoRoot, inputs, { only: ["task-dispatch-review"] });
  assert.deepEqual(result.findings, []);
  assert.equal(result.rows.find(({ id }) => id === "task-dispatch-review")?.ok, true);
  assert.equal(result.sourceRows.find(({ kind }) => kind === "task-dispatch-review")?.ok, true);
});
