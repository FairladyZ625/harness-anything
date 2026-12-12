// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { auditWithBaseline, baselineAuthorizationInputs, replacedSourceGraph } from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const inputs = await baselineAuthorizationInputs();

const todoSource = inputs.constants.actionDeclarations
  .find((action) => action.kind === "todo-add")
  .ontology.sources.find((source) => source.role === "effect").candidateId;

// dec_7E44897ECDCAEF2B92EC66A260/CH1: the route's decision must reach the effect registered
// by ActionDeclaration, including a catalog runtime handed through a computed callback.
test("todo-add authorization reaches its registered catalog runtime source", () => {
  const result = auditWithBaseline(repoRoot, inputs, { only: ["todo-add"] });
  assert.deepEqual(result.findings, [], JSON.stringify(result.sourceRows.find((source) => source.id === todoSource)));
  assert.equal(result.sourceRows.find((source) => source.id === todoSource)?.ok, true);
});

test("removing the todo catalog callback leaves its registered effect unproven", () => {
  const file = "packages/daemon/src/daemon-host/repo-cell-action-dispatch.ts",
    callback = "{ entity: { todo: (_contract, intent, actor, opId) => runTodoAction(cell, intent, actor, opId) } },";
  const result = auditWithBaseline(repoRoot, inputs, {
    only: ["todo-add"],
    graph: replacedSourceGraph(file, callback, "{}"),
  });
  assert.equal(result.rows.find((row) => row.id === "todo-add")?.ok, true);
  assert.equal(result.sourceRows.find((source) => source.id === todoSource)?.ok, false);
  assert.ok(result.findings.some((finding) => finding.includes(todoSource)));
});

// CH1: a detached owner route cannot borrow its implementation's reachable source.
test("a missing queued owner decision leaves its declared effect unproven", () => {
  const file = "packages/daemon/src/daemon-host/repo-cell-command-run.ts",
    result = auditWithBaseline(repoRoot, inputs, {
      only: ["todo-add"],
      graph: replacedSourceGraph(
        file,
        "queuedDecision = await authorizeAtCurrentCut()!;",
        "queuedDecision = undefined!;",
      ),
    });
  assert.equal(result.rows.find((row) => row.id === "todo-add")?.ok, false);
  assert.equal(result.sourceRows.find((row) => row.id === todoSource)?.ok, false);
  assert.ok(result.findings.some((finding) => finding.includes(todoSource)));
});
