// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { assertPerformanceBudget, performanceBudgetsEnabled } from "./fixtures/performance-budget.ts";

test("performance budgets run on nightly and manual lanes with explicit local opt-in", () => {
  for (const event of ["pull_request", "pull_request_target", "merge_group", "push", ""]) {
    assert.equal(performanceBudgetsEnabled({ GITHUB_EVENT_NAME: event }), false);
  }
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.equal(performanceBudgetsEnabled({ GITHUB_EVENT_NAME: event }), true);
  }
  assert.equal(performanceBudgetsEnabled({ HA_ENFORCE_PERF_TIMING: "1" }), true);
  for (const event of ["pull_request", "pull_request_target", "merge_group"]) {
    assert.equal(performanceBudgetsEnabled({ GITHUB_EVENT_NAME: event, HA_ENFORCE_PERF_TIMING: "1" }), false);
  }
});

test("the original strict and inclusive budgets reject regressions", () => {
  assert.throws(() => assertPerformanceBudget(2, 2, "CPU regression", false, true), /CPU regression/u);
  assertPerformanceBudget(2, 2, "inclusive", true, true);
  assert.throws(() => assertPerformanceBudget(3, 2, "latency regression", true, true), /latency regression/u);
});
