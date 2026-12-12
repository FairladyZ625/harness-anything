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

test("pull request events suppress explicit performance-budget opt-in", () => {
  const originalEvent = process.env.GITHUB_EVENT_NAME;
  const originalOptIn = process.env.HA_ENFORCE_PERF_TIMING;
  try {
    process.env.GITHUB_EVENT_NAME = "pull_request";
    process.env.HA_ENFORCE_PERF_TIMING = "1";
    assert.doesNotThrow(() => assertPerformanceBudget(2, 1, "PR performance regression", false, true));
  } finally {
    if (originalEvent === undefined) delete process.env.GITHUB_EVENT_NAME;
    else process.env.GITHUB_EVENT_NAME = originalEvent;
    if (originalOptIn === undefined) delete process.env.HA_ENFORCE_PERF_TIMING;
    else process.env.HA_ENFORCE_PERF_TIMING = originalOptIn;
  }
});

test("the original strict and inclusive budgets reject regressions", () => {
  const originalEvent = process.env.GITHUB_EVENT_NAME;
  try {
    process.env.GITHUB_EVENT_NAME = "push";
    assert.throws(() => assertPerformanceBudget(2, 2, "CPU regression", false, true), /CPU regression/u);
    assertPerformanceBudget(2, 2, "inclusive", true, true);
    assert.throws(() => assertPerformanceBudget(3, 2, "latency regression", true, true), /latency regression/u);
  } finally {
    if (originalEvent === undefined) delete process.env.GITHUB_EVENT_NAME;
    else process.env.GITHUB_EVENT_NAME = originalEvent;
  }
});
