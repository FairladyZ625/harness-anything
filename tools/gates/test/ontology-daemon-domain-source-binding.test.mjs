// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { taskTransitionMutation } from "./authorization-baseline.mjs";

for (const [label, file, from, to] of [
  [
    "another action kind",
    "packages/daemon/src/daemon-host/repo-cell-command-run.ts",
    "return evaluateRepoCellAction({\n          action,\n          binding,\n          actionId,",
    'return evaluateRepoCellAction({\n          action: { ...action, kind: "settings-update" },\n          binding,\n          actionId,',
  ],
  [
    "a forged actor",
    "packages/daemon/src/daemon-host/repo-cell-command-run.ts",
    "return evaluateRepoCellAction({\n          action,\n          binding,\n          actionId,",
    'return evaluateRepoCellAction({\n          action,\n          binding: { ...binding, actor: { principal: { kind: "user", id: "forged" }, executor: null } },\n          actionId,',
  ],
  [
    "a stale canonical cut",
    "packages/daemon/src/daemon-host/repo-cell-command-run.ts",
    "const revision = context.store.readHead()?.revision ?? 0,\n          actionId = context.operationId(action, binding, context.input.repoId, revision);",
    "const revision = 0,\n          actionId = context.operationId(action, binding, context.input.repoId, revision);",
  ],
])
  test(`canonical task-transition rejects ${label}`, async () => {
    const { result, row } = await taskTransitionMutation(file, from, to);
    assert.equal(row?.ok, false, JSON.stringify(row));
    assert.ok(result.findings.length > 0);
  });
