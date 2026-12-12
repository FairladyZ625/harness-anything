// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { taskTransitionMutation } from "./authorization-baseline.mjs";

// dec_7E44897ECDCAEF2B92EC66A260/CH1, CEO Route 1: task-transition's own
// AuthorizationPort decision must survive the real actor/cut/enforcer/service chain.
for (const [label, file, from, to] of [
  [
    "a replaced own Port",
    "packages/daemon/src/daemon-host/repo-cell-command-run.ts",
    "return evaluateRepoCellAction({\n          action,\n          binding,\n          actionId,",
    'return (async () => ({ outcome: "allowed" }))({\n          action,\n          binding,\n          actionId,',
  ],
  [
    "a bypassed allowed-decision enforcer",
    "packages/daemon/src/daemon-host/repo-cell-proof.ts",
    'if (!binding.authorizationDecision || binding.authorizationDecision.outcome !== "allowed")',
    "if (false)",
  ],
])
  test(`canonical task-transition rejects ${label}`, async () => {
    const { result, row } = await taskTransitionMutation(file, from, to);
    assert.equal(row?.ok, false, JSON.stringify(row));
    assert.ok(result.findings.length > 0);
  });
