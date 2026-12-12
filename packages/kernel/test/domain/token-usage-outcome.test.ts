// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { resolveTokenUsageOutcome } from "../../src/domain/token-usage-outcome.ts";

test("resolveTokenUsageOutcome preserves succeeded, cancelled, and running even with truncation evidence", () => {
  const cappedEvidence = { reasonCode: "runtime_spend_cap_exceeded", spendCapExceeded: true };
  const timedOutEvidence = { reasonCode: "dispatch_stalled", stalledAt: "2026-12-12T00:00:00.000Z" };

  assert.equal(resolveTokenUsageOutcome("succeeded", cappedEvidence), "succeeded");
  assert.equal(resolveTokenUsageOutcome("cancelled", timedOutEvidence), "cancelled");
  assert.equal(resolveTokenUsageOutcome("running", timedOutEvidence), "running");
  assert.equal(resolveTokenUsageOutcome("capped"), "capped");
  assert.equal(resolveTokenUsageOutcome("timed_out"), "timed_out");
});

test("resolveTokenUsageOutcome separates capped and timed_out from failed, stopped, and unknown", () => {
  assert.equal(resolveTokenUsageOutcome("failed", { spendCapExceeded: true }), "capped");
  assert.equal(resolveTokenUsageOutcome("stopped", { reasonCode: "max_attempts_exceeded" }), "capped");
  assert.equal(
    resolveTokenUsageOutcome("unknown", { lossReason: "Runtime session lost: exceeded token limit" }),
    "capped",
  );
  assert.equal(resolveTokenUsageOutcome("failed", { reason: "Dispatch stopped at its token limit: 50000" }), "capped");

  assert.equal(resolveTokenUsageOutcome("failed", { stalledAt: "2026-12-12T00:00:00.000Z" }), "timed_out");
  assert.equal(resolveTokenUsageOutcome("stopped", { classification: "dispatch_stalled" }), "timed_out");
  assert.equal(resolveTokenUsageOutcome("unknown", { reasonCode: "print_timeout" }), "timed_out");
  assert.equal(resolveTokenUsageOutcome("failed", { reason: "agy print_timeout: timed out after 30s" }), "timed_out");
  assert.equal(resolveTokenUsageOutcome("failed", { lossReason: "Dispatch stalled after 90000 ms" }), "timed_out");

  // Capped takes precedence when both signals appear in the same evidence record.
  assert.equal(
    resolveTokenUsageOutcome("failed", {
      reasonCode: "runtime_spend_cap_exceeded",
      stalledAt: "2026-12-12T00:00:00.000Z",
    }),
    "capped",
  );

  assert.equal(resolveTokenUsageOutcome("failed", { reasonCode: "nonzero_exit" }), "failed");
  assert.equal(resolveTokenUsageOutcome("stopped", {}), "stopped");
  assert.equal(resolveTokenUsageOutcome("unexpected_status"), "unknown");
});
