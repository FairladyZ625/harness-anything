// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceSpendBudgetRefusal,
  deviceSpendLimitFromSettings,
  evaluateDeviceSpendStatus,
  evaluateSubmissionCircuitBreaker,
  hasDeviceSpendLimit,
  submissionCircuitBreakerAwaitRationale,
  submissionCircuitBreakerWindowFromSettings,
} from "../../src/domain/device-spend-policy.ts";

test("deviceSpendLimitFromSettings treats 0 and missing values as unlimited", () => {
  const disabled = deviceSpendLimitFromSettings({ deviceUsageLimit: 0, deviceSpendLimitCents: 0 });
  assert.deepEqual(disabled, { maxTokens: null, maxCostUsd: null });
  assert.equal(hasDeviceSpendLimit(disabled), false);

  const configured = deviceSpendLimitFromSettings({ deviceUsageLimit: 50_000, deviceSpendLimitCents: 250 });
  assert.deepEqual(configured, { maxTokens: 50_000, maxCostUsd: 2.5 });
  assert.equal(hasDeviceSpendLimit(configured), true);
});

test("evaluateDeviceSpendStatus honestly records external CLI overage and refuses subsequent calls", () => {
  const limit = { maxTokens: 1_000, maxCostUsd: 1.0 };

  const below = evaluateDeviceSpendStatus(
    "edge-weak-1",
    { totalTokens: 999, costUsd: 0.99, dispatches: 2, usageReportedDispatches: 2 },
    limit,
  );
  assert.equal(below.exceeded, false);
  assert.equal(below.overageTokens, 0);
  assert.equal(below.overageCostUsd, 0);
  assert.equal(deviceSpendBudgetRefusal(below), null);

  const exact = evaluateDeviceSpendStatus(
    "edge-weak-1",
    { totalTokens: 1_000, costUsd: 0.5, dispatches: 3, usageReportedDispatches: 3 },
    limit,
  );
  assert.equal(exact.exceeded, true);
  assert.deepEqual(exact.exceededBy, ["tokens"]);
  assert.equal(exact.overageTokens, 0);
  assert.equal(deviceSpendBudgetRefusal(exact)?.code, "device_spend_cap_exceeded");

  // Single uninterruptible external CLI run overshoots both token and USD limits.
  const overshot = evaluateDeviceSpendStatus(
    "edge-weak-1",
    { totalTokens: 1_250, costUsd: 1.35, dispatches: 3, usageReportedDispatches: 3 },
    limit,
  );
  assert.equal(overshot.exceeded, true);
  assert.deepEqual(overshot.exceededBy, ["tokens", "cost_usd"]);
  assert.equal(overshot.overageTokens, 250);
  assert.equal(overshot.overageCostUsd, 0.35);
  const refusal = deviceSpendBudgetRefusal(overshot);
  assert.equal(refusal?.code, "device_spend_cap_exceeded");
  assert.match(refusal?.message ?? "", /overage \+250 tokens/u);
  assert.match(refusal?.message ?? "", /overage \+\$0\.35/u);
});

test("evaluateSubmissionCircuitBreaker allows normal rework within budget and trips at exhaustion", () => {
  const baseInput = {
    taskId: "task_breaker_1",
    returnBudget: 2,
    nowIso: "2026-12-07T06:30:00.000Z",
    window: submissionCircuitBreakerWindowFromSettings({ circuitBreakerMaxReturns: 0 }),
  };

  // Two returned cuts closed, third cut newly submitted without a changes_requested review yet.
  const withinBudget = evaluateSubmissionCircuitBreaker({
    ...baseInput,
    executions: [
      { executionId: "exe_0", state: "changes_requested" },
      { executionId: "exe_1", state: "changes_requested" },
      { executionId: "exe_2", state: "submitted" },
    ],
    reviews: [
      { executionId: "exe_0", verdict: "changes_requested", reviewedAt: "2026-12-07T05:00:00.000Z" },
      { executionId: "exe_1", verdict: "changes_requested", reviewedAt: "2026-12-07T05:30:00.000Z" },
    ],
    currentSubmittedExecutionId: "exe_2",
  });
  assert.equal(withinBudget.tripped, false);

  // Third cut receives changes_requested at exhausted budget -> trips circuit breaker.
  const exhausted = evaluateSubmissionCircuitBreaker({
    ...baseInput,
    executions: [
      { executionId: "exe_0", state: "changes_requested" },
      { executionId: "exe_1", state: "changes_requested" },
      { executionId: "exe_2", state: "submitted" },
    ],
    reviews: [
      { executionId: "exe_0", verdict: "changes_requested", reviewedAt: "2026-12-07T05:00:00.000Z" },
      { executionId: "exe_1", verdict: "changes_requested", reviewedAt: "2026-12-07T05:30:00.000Z" },
      { executionId: "exe_2", verdict: "changes_requested", reviewedAt: "2026-12-07T06:25:00.000Z" },
    ],
    currentSubmittedExecutionId: "exe_2",
  });
  assert.equal(exhausted.tripped, true);
  assert.equal(exhausted.reason, "return_budget_exhausted");
  assert.match(submissionCircuitBreakerAwaitRationale("task_breaker_1", exhausted), /rework return budget exhausted/u);
});

test("evaluateSubmissionCircuitBreaker trips on high-frequency changes_requested within sliding window", () => {
  const window = submissionCircuitBreakerWindowFromSettings({
    circuitBreakerMaxReturns: 2,
    circuitBreakerWindowMinutes: 30,
  });

  // Only one review inside the 30m window; older one is outside.
  const spreadOut = evaluateSubmissionCircuitBreaker({
    taskId: "task_freq_1",
    executions: [
      { executionId: "exe_0", state: "changes_requested" },
      { executionId: "exe_1", state: "changes_requested" },
      { executionId: "exe_2", state: "submitted" },
    ],
    reviews: [
      { executionId: "exe_0", verdict: "changes_requested", reviewedAt: "2026-12-07T05:00:00.000Z" },
      { executionId: "exe_1", verdict: "changes_requested", reviewedAt: "2026-12-07T06:20:00.000Z" },
    ],
    returnBudget: 5,
    currentSubmittedExecutionId: "exe_2",
    nowIso: "2026-12-07T06:30:00.000Z",
    window,
  });
  assert.equal(spreadOut.tripped, false);
  assert.equal(spreadOut.recentReturnedCount, 1);

  // Two changes_requested reviews inside 30m -> trips even before returnBudget (5) is exhausted.
  const burst = evaluateSubmissionCircuitBreaker({
    taskId: "task_freq_1",
    executions: [
      { executionId: "exe_0", state: "changes_requested" },
      { executionId: "exe_1", state: "changes_requested" },
      { executionId: "exe_2", state: "submitted" },
    ],
    reviews: [
      { executionId: "exe_0", verdict: "changes_requested", reviewedAt: "2026-12-07T06:10:00.000Z" },
      { executionId: "exe_1", verdict: "changes_requested", reviewedAt: "2026-12-07T06:25:00.000Z" },
    ],
    returnBudget: 5,
    currentSubmittedExecutionId: "exe_2",
    nowIso: "2026-12-07T06:30:00.000Z",
    window,
  });
  assert.equal(burst.tripped, true);
  assert.equal(burst.reason, "high_frequency_returns");
  assert.equal(burst.recentReturnedCount, 2);
  assert.match(submissionCircuitBreakerAwaitRationale("task_freq_1", burst), /2\/2 changes_requested reviews/u);
});
