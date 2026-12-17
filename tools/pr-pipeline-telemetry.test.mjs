// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyze, collect as collectTelemetry, renderMarkdown, STAGES } from "./pr-pipeline-telemetry.mjs";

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
    const report = collectTelemetry({ runtimeDir: directory, noGh: true, windowDays: 7, prNumber: null, now });
    assert.equal(report.sources.runtime, "available");
    assert.equal(report.status, "partial");
    assert.equal(report.pullRequests.length, 1);
    assert.equal(report.pullRequests[0].number, 7);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("collectTelemetry filters PRs against explicit now rather than wall clock", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-window-"));
  const day = 86_400_000;
  try {
    writeFileSync(path.join(directory, "events.jsonl"), `${JSON.stringify(basePr(7))}\n`);
    const retained = collectTelemetry({
      runtimeDir: directory,
      noGh: true,
      windowDays: 7,
      prNumber: null,
      now: now + 6 * day,
    });
    assert.equal(retained.pullRequests.length, 1);
    assert.equal(retained.pullRequests[0].number, 7);

    const dropped = collectTelemetry({
      runtimeDir: directory,
      noGh: true,
      windowDays: 7,
      prNumber: null,
      now: now + 7 * day,
    });
    assert.equal(dropped.pullRequests.length, 0);
    assert.equal(dropped.generatedAt, new Date(now + 7 * day).toISOString());
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("absent or malformed runtime directories degrade without throwing", () => {
  const missing = collectTelemetry({
    runtimeDir: path.join(os.tmpdir(), "pr-telemetry-missing-dir"),
    noGh: true,
    windowDays: 7,
    prNumber: null,
    now,
  });
  assert.equal(missing.sources.runtime, "unavailable");
  assert.equal(missing.status, "partial");
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-bad-"));
  try {
    writeFileSync(path.join(directory, "broken.jsonl"), "{not-json}\n");
    const report = collectTelemetry({ runtimeDir: directory, noGh: true, windowDays: 7, prNumber: null, now });
    assert.notEqual(report.sources.runtime, "available");
    assert.equal(report.status, "partial");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("aggregates model effort percentiles and ranks failed CI jobs", () => {
  const span = (number, duration, checks) => ({
    number,
    createdAt: iso(-duration),
    startedAt: iso(-duration),
    mergedAt: iso(0),
    events: [{ type: "first_dispatch", at: iso(-duration) }],
    checks,
    model: "gpt-6.2-sol",
    effort: "high",
  });
  const report = analyze(
    {
      prs: [
        span(1, 10_000, [{ name: "lint", conclusion: "failure", durationMs: 100 }]),
        span(2, 40_000, [
          { name: "lint", conclusion: "failure", durationMs: 50 },
          { name: "build", conclusion: "failure", durationMs: 200 },
          { name: "unit", conclusion: "success", durationMs: 500 },
        ]),
      ],
    },
    { now },
  );
  assert.deepEqual(report.aggregations.byModelEffort, [
    { model: "gpt-6.2-sol", effort: "high", sampleCount: 2, p50Ms: 10_000, p90Ms: 40_000 },
  ]);
  assert.deepEqual(report.aggregations.failedJobs, [
    { name: "build", failures: 1, durationMs: 200 },
    { name: "lint", failures: 2, durationMs: 150 },
  ]);
});

test("joins runtime-dispatch-stream/v1 logs into GitHub PRs instead of discarding them", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-join-"));
  const taskId = "task_5d8688c6e411e63307b27daaa3";
  const minute = 60_000;
  const at = (offset) => new Date(now + offset).toISOString();
  const header = (dispatchId, overrides) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "dispatch",
    dispatchId,
    taskId,
    executionId: "exe_join",
    startedAt: at(-180 * minute),
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    kindId: "codex",
    cwd: `E:/work/${taskId}`,
    fallbackAttempt: { attemptIndex: 0 },
    ...overrides,
  });
  const terminal = (offset) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "terminal_outcome",
    occurredAt: at(offset),
    reason: "settled",
  });
  const lines = (records) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  try {
    mkdirSync(path.join(directory, "archive"));
    writeFileSync(
      path.join(directory, "worker.jsonl"),
      lines([
        header("dispatch_worker"),
        {
          schema: "runtime-dispatch-stream/v1",
          kind: "provider_event",
          occurredAt: at(-170 * minute),
          event: {
            type: "item.started",
            item: {
              id: "item_colab",
              type: "command_execution",
              command: "node dispatch-isolated-test.mjs --target colab --affected",
              status: "in_progress",
            },
          },
        },
        {
          schema: "runtime-dispatch-stream/v1",
          kind: "provider_event",
          occurredAt: at(-160 * minute),
          event: {
            type: "item.completed",
            item: {
              id: "item_colab",
              type: "command_execution",
              command: "node dispatch-isolated-test.mjs --target colab --affected",
              status: "completed",
            },
          },
        },
        {
          schema: "runtime-dispatch-stream/v1",
          kind: "attempt_outcome",
          occurredAt: at(-150 * minute),
          classification: "awaiting_ruling",
          reason: "Need an owner ruling before retrying Colab.",
          attemptIndex: 0,
        },
        terminal(-150 * minute),
      ]),
    );
    writeFileSync(
      path.join(directory, "rework.jsonl"),
      lines([
        header("dispatch_rework", {
          startedAt: at(-15 * minute),
          fallbackAttempt: { attemptIndex: 1 },
        }),
        terminal(-10 * minute),
      ]),
    );
    writeFileSync(
      path.join(directory, "archive", "reviewer.jsonl"),
      lines([
        header("dispatch_reviewer", {
          startedAt: at(-40 * minute),
          role: "reviewer",
          model: "gemini-4-hydrogen-high",
          kindId: "agy",
          reviewTarget: { kind: "task", taskId, executionId: "exe_join", digest: "sha256:abc" },
          cwd: `E:/work/.review/${taskId}/cut`,
        }),
        terminal(-20 * minute),
      ]),
    );
    const fixture = path.join(directory, "github-pr.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        prs: [
          {
            number: 5108,
            title: "join runtime",
            headRefName: `${taskId}-pr-telemetry-runtime-join`,
            createdAt: at(-60 * minute),
            mergedAt: at(0),
            checks: [
              { name: "lint", conclusion: "failure", durationMs: 4_000 },
              { name: "build", conclusion: "success", durationMs: 2_000 },
              { name: "typecheck", conclusion: "failure", durationMs: 9_000 },
            ],
          },
        ],
      }),
    );
    const report = collectTelemetry({
      runtimeDir: directory,
      fixture,
      windowDays: 30,
      prNumber: null,
      noGh: false,
      now,
    });
    assert.equal(report.status, "complete");
    assert.equal(report.runtimeJoin.dispatches, 3);
    assert.equal(report.runtimeJoin.joinedPullRequests, 1);
    const actual = report.pullRequests.find((pr) => pr.number === 5108);
    assert.ok(actual);
    assert.equal(actual.runtimeJoined, true);
    assert.equal(actual.model, "gpt-6.2-sol");
    assert.equal(actual.effort, "high");
    assert.equal(actual.stages.workerLlmFirstPassMs, 20 * minute);
    assert.equal(actual.stages.workerLlmReworkMs, 5 * minute);
    assert.equal(actual.stages.verifyColabMs, 10 * minute);
    assert.equal(actual.stages.reviewMs, 20 * minute);
    assert.equal(actual.prePrMs, 120 * minute);
    assert.equal(actual.prePrCodingMs, 20 * minute);
    assert.equal(actual.prePrTestMs, 10 * minute);
    assert.equal(actual.deadWaitBreakdown.codingReworkMs, 25 * minute);
    assert.equal(actual.deadWaitBreakdown.colabMs, 10 * minute);
    assert.equal(actual.deadWaitBreakdown.heterogeneousReviewMs, 20 * minute);
    assert.equal(actual.deadWaitBreakdown.humanPauseMs, 110 * minute);
    assert.equal(actual.deadWaitBreakdown.idleMs, 15 * minute - 15_000);
    assert.equal(actual.deadWaitBreakdown.humanPauseMs + actual.deadWaitBreakdown.idleMs, actual.stages.deadWaitMs);
    assert.equal(
      Object.values(actual.stages).reduce((sum, ms) => sum + ms, 0),
      actual.totalMs,
    );
    assert.deepEqual(report.aggregations.byModelEffort, [
      { model: "gpt-6.2-sol", effort: "high", sampleCount: 1, p50Ms: 180 * minute, p90Ms: 180 * minute },
    ]);
    assert.deepEqual(report.aggregations.failedJobs, [
      { name: "typecheck", failures: 1, durationMs: 9_000 },
      { name: "lint", failures: 1, durationMs: 4_000 },
    ]);
    const markdown = renderMarkdown(report);
    assert.match(markdown, /Model \+ effort/u);
    assert.match(markdown, /Top failed CI jobs/u);
    assert.match(markdown, /gpt-6\.2-sol/u);
    assert.match(markdown, /typecheck/u);
    const json = JSON.parse(JSON.stringify(report));
    assert.equal(json.schema, "pr-pipeline-telemetry/v1");
    assert.equal(json.pullRequests[0].runtimeJoined, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("joins the exact task token and leaves prefix ids and prompt mentions unmatched", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-token-"));
  const minute = 60_000;
  const at = (offset) => new Date(now + offset).toISOString();
  const header = (dispatchId, taskId, startedOffset, overrides = {}) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "dispatch",
    dispatchId,
    taskId,
    startedAt: at(startedOffset),
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    kindId: "codex",
    role: "worker",
    cwd: "E:/work/unrelated",
    fallbackAttempt: { attemptIndex: 0 },
    ...overrides,
  });
  const terminal = (offset) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "terminal_outcome",
    occurredAt: at(offset),
    reason: "settled",
  });
  const write = (name, records) => {
    writeFileSync(path.join(directory, name), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  };
  try {
    write("exact.jsonl", [header("dispatch_exact", "task_ab", -30 * minute), terminal(-20 * minute)]);
    write("prefix.jsonl", [header("dispatch_prefix", "task_ab1", -19 * minute), terminal(-12 * minute)]);
    write("mention.jsonl", [
      header("dispatch_mention", "task_other", -11 * minute),
      {
        schema: "runtime-dispatch-stream/v1",
        kind: "provider_event",
        occurredAt: at(-10 * minute),
        event: {
          type: "item.started",
          item: {
            id: "item_mention",
            type: "command_execution",
            command: "node dispatch-isolated-test.mjs --target colab task_ab",
            status: "in_progress",
          },
        },
      },
      {
        schema: "runtime-dispatch-stream/v1",
        kind: "provider_event",
        occurredAt: at(-9 * minute),
        event: {
          type: "item.completed",
          item: {
            id: "item_mention",
            type: "command_execution",
            command: "node dispatch-isolated-test.mjs --target colab task_ab",
            status: "completed",
          },
        },
      },
      terminal(-2 * minute),
    ]);
    write("cwd.jsonl", [
      header("dispatch_cwd", null, -50 * minute, { cwd: "E:/repo/.worktrees/task_ab/cut" }),
      terminal(-47 * minute),
    ]);
    write("branch.jsonl", [
      header("dispatch_branch", null, -46 * minute, {
        cwd: "E:/work/unrelated",
        schedule: { worktree: { branch: "task_ab-slug" } },
      }),
      terminal(-42 * minute),
    ]);
    const fixture = path.join(directory, "github-pr.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        prs: [
          {
            number: 1,
            headRefName: "task_ab-slug",
            createdAt: at(-15 * minute),
            mergedAt: at(0),
            checks: [],
          },
          {
            number: 2,
            headRefName: "task_zz-slug",
            createdAt: at(-10 * minute),
            mergedAt: at(0),
            checks: [],
          },
        ],
      }),
    );
    const report = collectTelemetry({
      runtimeDir: directory,
      fixture,
      windowDays: 30,
      prNumber: null,
      noGh: false,
      now,
    });
    assert.equal(report.runtimeJoin.dispatches, 5);
    assert.equal(report.runtimeJoin.joinedPullRequests, 1);
    const joined = report.pullRequests.find((pr) => pr.number === 1);
    const other = report.pullRequests.find((pr) => pr.number === 2);
    assert.equal(joined.runtimeJoined, true);
    assert.equal(other.runtimeJoined, false);
    assert.equal(joined.stages.workerLlmFirstPassMs + joined.stages.workerLlmReworkMs, 17 * minute);
    assert.equal(joined.stages.verifyColabMs, 0);
    assert.equal(joined.prePrCodingMs, 17 * minute);
    assert.equal(
      Object.values(joined.stages).reduce((sum, ms) => sum + ms, 0),
      joined.totalMs,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("sums each command occurrence and ignores provider timestamps past the terminal outcome", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pr-telemetry-span-"));
  const minute = 60_000;
  const day = 86_400_000;
  const at = (offset) => new Date(now + offset).toISOString();
  const command = (id, type, offset) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "provider_event",
    occurredAt: at(offset),
    event: {
      type,
      item: {
        id,
        type: "command_execution",
        command: "node dispatch-isolated-test.mjs --target colab",
        status: type === "item.completed" ? "completed" : "in_progress",
      },
    },
  });
  const header = (dispatchId, taskId, startedOffset) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "dispatch",
    dispatchId,
    taskId,
    startedAt: at(startedOffset),
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    kindId: "codex",
    role: "worker",
    cwd: `E:/work/${taskId}`,
    fallbackAttempt: { attemptIndex: 0 },
  });
  const terminal = (offset) => ({
    schema: "runtime-dispatch-stream/v1",
    kind: "terminal_outcome",
    occurredAt: at(offset),
    reason: "settled",
  });
  const write = (name, records) => {
    writeFileSync(path.join(directory, name), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  };
  try {
    write("reuse.jsonl", [
      header("dispatch_reuse", "task_reuse111", -3 * 60 * minute),
      command("item_1", "item.started", -3 * 60 * minute),
      command("item_1", "item.completed", -3 * 60 * minute + 10_000),
      command("item_1", "item.started", -2 * 60 * minute),
      command("item_1", "item.completed", -2 * 60 * minute + 5_000),
      terminal(-60 * minute),
    ]);
    write("far.jsonl", [
      header("dispatch_far", "task_far222", -4 * 60 * minute),
      command("item_far", "item.started", -4 * 60 * minute + minute),
      command("item_far", "item.completed", -4 * 60 * minute + 10 * day),
      command("item_out", "item.started", -4 * 60 * minute + 10 * day),
      command("item_out", "item.completed", -4 * 60 * minute + 10 * day + 5_000),
      terminal(-4 * 60 * minute + 30 * minute),
    ]);
    const fixture = path.join(directory, "github-pr.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        prs: [
          {
            number: 70,
            headRefName: "task_reuse111",
            createdAt: at(-3 * 60 * minute),
            mergedAt: at(-60 * minute),
            checks: [],
          },
          {
            number: 71,
            headRefName: "task_far222",
            createdAt: at(-4 * 60 * minute),
            mergedAt: at(-4 * 60 * minute + 30 * minute),
            checks: [],
          },
        ],
      }),
    );
    const report = collectTelemetry({
      runtimeDir: directory,
      fixture,
      windowDays: 30,
      prNumber: null,
      noGh: false,
      now,
    });
    const reuse = report.pullRequests.find((pr) => pr.number === 70);
    const far = report.pullRequests.find((pr) => pr.number === 71);
    assert.equal(reuse.stages.verifyColabMs, 15_000);
    assert.equal(reuse.stages.workerLlmFirstPassMs, 2 * 60 * minute - 15_000);
    assert.equal(reuse.totalMs, 2 * 60 * minute);
    assert.equal(far.stages.verifyColabMs, 29 * minute);
    assert.equal(far.stages.workerLlmFirstPassMs, minute);
    assert.equal(far.totalMs, 30 * minute);
    assert.equal(
      Object.values(far.stages).reduce((sum, ms) => sum + ms, 0),
      far.totalMs,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
