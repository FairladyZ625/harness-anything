// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyze, renderMarkdown, STAGES } from "./pr-pipeline-telemetry.mjs";

const now = Date.parse("2026-12-10T00:00:00Z");
const iso = (offset) => new Date(now + offset).toISOString();
const basePr = (number, overrides = {}) => ({
  number,
  createdAt: iso(-3_600_000),
  startedAt: iso(-3_600_000),
  mergedAt: iso(0),
  events: [
    { type: "first_dispatch", at: iso(-3_590_000) },
    { type: "submitted", at: iso(-1_000) },
    { type: "pushed", at: iso(-900) },
    { type: "review_started", at: iso(-800) },
    { type: "review_completed", at: iso(-700) },
  ],
  checks: [{ name: "build", conclusion: "success", durationMs: 200 }],
  ...overrides,
});

test("attributes eleven stages, subtracts verification subprocess time and conserves total", () => {
  const pr = basePr(1, {
    workerLlmFirstPassMs: 2_000,
    workerLlmReworkMs: 300,
    events: [
      { type: "first_dispatch", at: iso(-3_590_000) },
      { type: "submitted", at: iso(-1_000) },
      { type: "pushed", at: iso(-900) },
      { kind: "verification-subprocess", durationMs: 250 },
      { kind: "colab-pool", durationMs: 2_000 },
      { kind: "old-data-copy-evidence", durationMs: 500 },
      { kind: "quick-gates", durationMs: 400 },
      { type: "review_started", at: iso(-800) },
      { type: "review_completed", at: iso(-700) },
    ],
    checks: [
      { name: "build", conclusion: "success", durationMs: 200 },
      { name: "lint", conclusion: "failure", durationMs: 100 },
    ],
  });
  const report = analyze({ prs: [pr] }, { now, runtimeStatus: "available", ghStatus: "available" });
  const actual = report.pullRequests[0];
  assert.deepEqual(Object.keys(actual.stages), [...STAGES]);
  assert.equal(actual.stages.workerLlmFirstPassMs, 1_750);
  assert.equal(actual.stages.verifyColabMs, 2_000);
  assert.equal(actual.stages.verifyOldDataCopyMs, 500);
  assert.equal(actual.stages.verifyLocalGatesMs, 400);
  assert.equal(
    Object.values(actual.stages).reduce((sum, ms) => sum + ms, 0),
    actual.totalMs,
  );
  assert.ok(actual.anomalies.some((anomaly) => anomaly.code === "PREVENTABLE_CI_REWORK"));
});

test("uses nearest-rank rolling baselines, excludes the selected PR and handles empty/single samples", () => {
  const empty = analyze({ prs: [] }, { now });
  assert.equal(empty.baselines.ciPassMs.p50Ms, null);
  const single = analyze({ prs: [basePr(1)] }, { now, prNumber: 1 });
  assert.equal(single.baselines.ciPassMs.p50Ms, null);
  const report = analyze({ prs: [basePr(1), basePr(2), basePr(3)] }, { now, prNumber: 1 });
  assert.equal(report.baselines.ciPassMs.sampleCount, 2);
  assert.equal(report.baselines.ciPassMs.p50Ms, 200);
  assert.equal(report.baselines.ciPassMs.p90Ms, 200);
});

test("detects each anomaly with peer baselines and leaves healthy PRs clean", () => {
  const healthy = basePr(1, { workerLlmFirstPassMs: 10, reviewMs: 10 });
  const outlier = basePr(2, {
    workerLlmFirstPassMs: 10_000_000,
    events: [
      { type: "first_dispatch", at: iso(-3_590_000) },
      { type: "submitted", at: iso(-100_000) },
      { type: "pushed", at: iso(-1_000) },
      { type: "review_started", at: iso(-1_800_000) },
      { type: "review_completed", at: iso(-100_000) },
      { kind: "colab-pool", durationMs: 2_000_000 },
      { kind: "old-data-copy-evidence", durationMs: 10 },
      { kind: "old-data-copy-evidence", durationMs: 10 },
      { code: "execution_credential_rejected" },
      { type: "reconnect" },
      { type: "reconnect" },
    ],
    checks: [{ name: "quick-gates", conclusion: "failure", durationMs: 1_000 }],
  });
  const healthyReport = analyze({ prs: [healthy, basePr(3)] }, { now });
  assert.deepEqual(healthyReport.pullRequests[0].anomalies, []);
  const report = analyze({ prs: [healthy, basePr(3), outlier] }, { now, prNumber: 2 });
  const codes = report.pullRequests[0].anomalies.map((item) => item.code).sort();
  assert.deepEqual(
    codes,
    [
      "COLAB_BOTTLENECK",
      "HANDOFF_DEAD_WAIT",
      "MODEL_SPIN_OR_RECONNECT",
      "ODC_REPEAT_TAX",
      "PREVENTABLE_CI_REWORK",
      "REVIEWER_SLOW_OUTLIER",
    ].sort(),
  );
  for (const anomaly of report.pullRequests[0].anomalies) {
    assert.equal(typeof anomaly.actualMs, "number");
    assert.ok("evidence" in anomaly && "ratioToP50" in anomaly);
  }
});

test("renders markdown and tolerates missing runtime data", () => {
  const report = analyze({ prs: [basePr(9)] }, { now, runtimeStatus: "unavailable", ghStatus: "available" });
  assert.equal(report.status, "partial");
  assert.match(renderMarkdown(report), /PR pipeline telemetry/u);
});

test("runtime directory accepts JSON/JSONL and malformed or absent directories degrade", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-"));
  try {
    mkdirSync(path.join(directory, "nested"));
    writeFileSync(path.join(directory, "events.jsonl"), `${JSON.stringify(basePr(7))}\n`);
    writeFileSync(path.join(directory, "runtime-metadata.json"), JSON.stringify({ events: [] }));
    const report = collectTelemetry({ runtimeDir: directory, noGh: true, windowDays: 7, prNumber: null });
    assert.equal(report.sources.runtime, "available");
    assert.equal(report.status, "partial");
    assert.equal(report.pullRequests.length, 1);
    assert.equal(report.pullRequests[0].number, 7);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

import { collect as collectTelemetry } from "./pr-pipeline-telemetry.mjs";
