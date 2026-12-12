// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { taskTransitionMutation } from "./authorization-baseline.mjs";

for (const [label, file, from, to] of [
  [
    "a detached decision at proofFor",
    "packages/daemon/src/daemon-host/task-action-catalog-runtime.ts",
    "authorityProof = await cell.proofFor(command, current.snapshot, binding, cell.projection);",
    "authorityProof = await cell.proofFor(command, current.snapshot, { ...binding, authorizationDecision: undefined }, cell.projection);",
  ],
  [
    "a detached service proof",
    "packages/daemon/src/daemon-host/task-action-catalog-runtime.ts",
    ": await cell.service.execute(command, authorityProof);",
    ": await cell.service.execute(command, {});",
  ],
])
  test(`canonical task-transition rejects ${label}`, async () => {
    const { result, row } = await taskTransitionMutation(file, from, to);
    assert.equal(row?.ok, false, JSON.stringify(row));
    assert.ok(result.findings.length > 0);
  });
