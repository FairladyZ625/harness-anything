// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  readAgentRuntimeTokenUsage,
  readAgentRuntimeTokenUsageDetail,
  validateAgentRuntimeTokenUsage,
  validateAgentRuntimeTokenUsageDetail,
} from "../src/daemon-host/agent-runtime-token-usage.ts";
import { lifecycleReadForSync } from "./dispatch-lifecycle-read.fixtures.ts";
import { tokenUsageProjection } from "./token-usage-lifecycle.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { TaskProjection } from "@harness-anything/kernel";
import { modelPriceOf, modelPricingVersion, usageCostUsd } from "../src/runtime-engine/agent-runtime-model-pricing.ts";
import { createModelPricingCatalog } from "../src/runtime-engine/model-pricing-catalog.ts";
import { hostEnvironmentFilePath } from "../src/daemon-host/host-environment-io.ts";
import {
  initializeModelPricingCatalog,
  MODEL_PRICING_REFRESH_INTERVAL_MS,
  refreshModelPricingCatalog,
  startModelPricingRefresh,
} from "../src/daemon-host/model-pricing-refresh.ts";

test("usage outcomes and pending receipts follow canonical lifecycle despite contradictory local evidence", (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-usage-canonical-")),
    dispatchId = "dispatch_abcdefabcdefabcdefabcdef",
    runtimeSessionId = "runtime-usage",
    now = "2026-11-12T00:00:00.000Z";
  t.after(() => removeTempRepository(rootDir));
  openDispatchStream(rootDir, {
    dispatchId,
    runtimeSessionId,
    instanceId: "worker",
    taskId: null,
    executionId: null,
    startedAt: now,
    agentId: "worker",
  });
  appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: 2147483647 });
  let pending = false,
    settled = true;
  const projection = {
      readRuntimeDispatchPage: () => ({
        rows: [
          {
            event: {
              schema: "agent-runtime-event/v1" as const,
              eventId: dispatchId,
              workspaceRevision: 1,
              opId: dispatchId,
              actor: { principal: { personId: "fixture" }, executor: null },
              source: "local" as const,
              occurredAt: now,
              type: "runtime_dispatch_requested" as const,
              payload: {
                dispatchId,
                runtimeSessionId,
                instanceId: "worker",
                installationId: "installation-fixture",
                kindId: "codex",
                dispatchKey: dispatchId,
                definitionSnapshotRef: "artifact:runtime-definition/fixture",
                startedAt: now,
                agentId: "worker",
                definitionSnapshot: {
                  schema: "agent-definition-snapshot/v1" as const,
                  configVersion: 1,
                  instanceId: "worker",
                  installationId: "installation-fixture",
                  kindId: "codex",
                  providerId: "openai",
                  model: "gpt-test",
                  reasoningEffort: null,
                  endpointKind: "official" as const,
                  baseUrlHash: null,
                  authMode: "subscription" as const,
                },
              },
            },
            metrics: null,
            endedAt: null,
            outcome: null,
          },
        ],
        nextCursor: null,
        done: true,
      }),
      readDispatchLifecycle: (query: Parameters<ReturnType<typeof lifecycleReadForSync>>[0]) =>
        pending
          ? { status: "pending" as const, watermark: 2, sourceRevision: 3 }
          : lifecycleReadForSync([
              {
                dispatchId,
                runtimeSessionId,
                attemptSettled: settled,
                process: settled ? "exited" : "alive",
                outcome: settled ? "succeeded" : null,
              },
            ])(query),
    },
    input = {
      rootDir,
      now,
      range: "today" as const,
      projection,
      entityLabel: () => null,
      cut: { status: "ready" as const, watermark: 3, sourceRevision: 3 },
    },
    detail = () => readAgentRuntimeTokenUsageDetail({ ...input, member: { kind: "agent", agentId: "worker" } }),
    aggregate = () => readAgentRuntimeTokenUsage({ ...input, taskOf: () => undefined });
  assert.equal(detail().sessions[0]?.outcome, "succeeded");
  assert.equal(detail().sessions[0]?.usage, "unavailable");
  assert.equal(aggregate().outcomes.find((row) => row.outcome === "succeeded")?.sessionCount, 1);
  settled = false;
  appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_exit", exitCode: 1, signal: null });
  assert.equal(detail().sessions[0]?.outcome, "running");
  assert.equal(detail().sessions[0]?.usage, "pending");
  assert.equal(aggregate().outcomes.find((row) => row.outcome === "running")?.sessionCount, 1);
  pending = true;
  assert.equal(detail().status, "pending");
  assert.equal(detail().sessions[0]?.outcome, "unknown");
  assert.equal(aggregate().status, "pending");
});

test("decouples capped and timed_out terminations from failed across aggregate, detail, and legacy records", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-token-usage-capped-timeout-"));
  const now = "2026-09-14T12:00:00.000Z";
  const startedAt = "2026-09-14T11:30:00.000Z";
  const endedAt = "2026-09-14T11:35:00.000Z";
  try {
    // 1. Spend-cap truncation via canonical reasonCode + worker_stop classification -> capped
    const cappedDispatchId = "dispatch_00000000000000000000ca01";
    openDispatchStream(rootDir, {
      dispatchId: cappedDispatchId,
      taskId: "task-a",
      executionId: "exe-cap",
      runtimeSessionId: "runtime-capped",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, cappedDispatchId, { kind: "process_started", pid: 501 });
    appendRuntimeWorkerRecord(rootDir, cappedDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 1_500,
      cacheReadTokens: 0,
      outputTokens: 500,
      totalTokens: 2_000,
      toolCallCount: 4,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, cappedDispatchId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: 1,
      signal: null,
    });
    appendRuntimeWorkerRecord(rootDir, cappedDispatchId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-capped",
        outcome: "failed",
        exitCode: 1,
        reasonCode: "runtime_spend_cap_exceeded",
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: cappedDispatchId,
        endedAt,
        attempt: {
          classification: "worker_stop",
          reason: "Dispatch stopped at its token limit: 2000 tokens consumed (limit 1500).",
        },
      },
      body: "token limit reached",
      reason: "Dispatch stopped at its token limit: 2000 tokens consumed (limit 1500).",
    });

    // 2. Stall timeout via dispatch_stalled stream record & attempt classification -> timed_out
    const timedOutDispatchId = "dispatch_00000000000000000000ca02";
    openDispatchStream(rootDir, {
      dispatchId: timedOutDispatchId,
      taskId: "task-a",
      executionId: "exe-stall",
      runtimeSessionId: "runtime-timed-out",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, timedOutDispatchId, { kind: "process_started", pid: 502 });
    appendRuntimeWorkerRecord(rootDir, timedOutDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 2_200,
      cacheReadTokens: 0,
      outputTokens: 800,
      totalTokens: 3_000,
      toolCallCount: 2,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, timedOutDispatchId, {
      kind: "dispatch_stalled",
      occurredAt: endedAt,
      idleMs: 300_000,
    });
    appendRuntimeWorkerRecord(rootDir, timedOutDispatchId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: null,
      signal: "SIGTERM",
    });
    appendRuntimeWorkerRecord(rootDir, timedOutDispatchId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-timed-out",
        outcome: "failed",
        exitCode: null,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: timedOutDispatchId,
        endedAt,
        attempt: {
          classification: "dispatch_stalled",
          reason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
        },
      },
      body: "stalled",
      reason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
    });

    // 3. Normal failure -> stays failed
    const failedDispatchId = "dispatch_00000000000000000000ca03";
    openDispatchStream(rootDir, {
      dispatchId: failedDispatchId,
      taskId: "task-a",
      executionId: "exe-fail",
      runtimeSessionId: "runtime-failed-normal",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, failedDispatchId, { kind: "process_started", pid: 503 });
    appendRuntimeWorkerRecord(rootDir, failedDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 800,
      cacheReadTokens: 0,
      outputTokens: 200,
      totalTokens: 1_000,
      toolCallCount: 3,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, failedDispatchId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: 1,
      signal: null,
    });
    appendRuntimeWorkerRecord(rootDir, failedDispatchId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-failed-normal",
        outcome: "failed",
        exitCode: 1,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: failedDispatchId,
        endedAt,
        attempt: { classification: "gate_red", reason: "Tests failed with exit code 1." },
      },
      body: "failed",
      reason: "Tests failed with exit code 1.",
    });

    // 4. Normal success -> stays succeeded
    const succeededDispatchId = "dispatch_00000000000000000000ca04";
    openDispatchStream(rootDir, {
      dispatchId: succeededDispatchId,
      taskId: "task-a",
      executionId: "exe-ok",
      runtimeSessionId: "runtime-succeeded",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, succeededDispatchId, { kind: "process_started", pid: 504 });
    appendRuntimeWorkerRecord(rootDir, succeededDispatchId, {
      kind: "runtime_metrics",
      inputTokens: 3_500,
      cacheReadTokens: 0,
      outputTokens: 500,
      totalTokens: 4_000,
      toolCallCount: 6,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, succeededDispatchId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: 0,
      signal: null,
    });
    appendRuntimeWorkerRecord(rootDir, succeededDispatchId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-succeeded",
        outcome: "succeeded",
        exitCode: 0,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: succeededDispatchId,
        endedAt,
      },
      body: "ok",
      reason: "completed",
    });

    // 5. Post-submit stall that delivered -> stays succeeded (does not downgrade to timed_out)
    const deliveredStallId = "dispatch_00000000000000000000ca05";
    openDispatchStream(rootDir, {
      dispatchId: deliveredStallId,
      taskId: "task-a",
      executionId: "exe-delivered-stall",
      runtimeSessionId: "runtime-delivered-stall",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, deliveredStallId, {
      kind: "runtime_metrics",
      inputTokens: 900,
      cacheReadTokens: 0,
      outputTokens: 100,
      totalTokens: 1_000,
      toolCallCount: 1,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, deliveredStallId, {
      kind: "dispatch_stalled",
      occurredAt: endedAt,
      idleMs: 300_000,
    });
    appendRuntimeWorkerRecord(rootDir, deliveredStallId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: null,
      signal: "SIGTERM",
    });
    appendRuntimeWorkerRecord(rootDir, deliveredStallId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-delivered-stall",
        outcome: "succeeded",
        exitCode: null,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: deliveredStallId,
        endedAt,
        attempt: {
          classification: "dispatch_stalled",
          reason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
        },
      },
      body: "accepted submission",
      reason: "Dispatch stalled after 300000 ms without provider or workspace progress.",
    });

    // 6. Legacy stream with stalledAt record (no process_exit/endedAt yet, no explicit terminal_outcome) -> timed_out
    const legacyStallId = "dispatch_00000000000000000000ca06";
    openDispatchStream(rootDir, {
      dispatchId: legacyStallId,
      taskId: "task-a",
      executionId: "exe-legacy-stall",
      runtimeSessionId: "runtime-legacy-stall",
      instanceId: "instance-codex",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-test",
    });
    appendRuntimeWorkerRecord(rootDir, legacyStallId, { kind: "process_started", pid: 506 });
    appendRuntimeWorkerRecord(rootDir, legacyStallId, {
      kind: "runtime_metrics",
      inputTokens: 400,
      cacheReadTokens: 0,
      outputTokens: 100,
      totalTokens: 500,
      toolCallCount: 1,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, legacyStallId, {
      kind: "dispatch_stalled",
      occurredAt: endedAt,
      idleMs: 60_000,
    });

    // 7. Print timeout (agy print_timeout) -> timed_out
    const printTimeoutId = "dispatch_00000000000000000000ca07";
    openDispatchStream(rootDir, {
      dispatchId: printTimeoutId,
      taskId: "task-a",
      executionId: "exe-print-timeout",
      runtimeSessionId: "runtime-print-timeout",
      instanceId: "instance-agy",
      startedAt,
      agentId: "terra",
      agentName: "Terra",
      model: "gemini-test",
    });
    appendRuntimeWorkerRecord(rootDir, printTimeoutId, {
      kind: "runtime_metrics",
      inputTokens: 600,
      cacheReadTokens: 0,
      outputTokens: 150,
      totalTokens: 750,
      toolCallCount: 1,
      compacted: false,
      raw: {},
    });
    appendRuntimeWorkerRecord(rootDir, printTimeoutId, {
      kind: "process_exit",
      occurredAt: endedAt,
      exitCode: 1,
      signal: null,
    });
    appendRuntimeWorkerRecord(rootDir, printTimeoutId, {
      kind: "terminal_outcome",
      occurredAt: endedAt,
      payload: {
        runtimeSessionId: "runtime-print-timeout",
        outcome: "failed",
        exitCode: 1,
        resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
        result: { sha256: "a".repeat(64), size: 0, mediaType: "text/plain" },
        dispatchId: printTimeoutId,
        endedAt,
        attempt: {
          classification: "gate_red",
          reason: "agy print_timeout: turn exceeded its print deadline.",
        },
      },
      body: "print timeout",
      reason: "agy print_timeout: turn exceeded its print deadline.",
    });

    const input = {
      rootDir,
      now,
      range: "today" as const,
      entityLabel: () => null,
      cut: { status: "ready" as const, watermark: 7, sourceRevision: 7 },
      projection: tokenUsageProjection(rootDir),
    };
    const aggregate = readAgentRuntimeTokenUsage({ ...input, taskOf: () => undefined });
    assert.deepEqual(validateAgentRuntimeTokenUsage(aggregate), []);

    const bucketSessions = aggregate.outcomes.reduce((sum, row) => sum + row.sessionCount, 0);
    const bucketTokens = aggregate.outcomes.reduce((sum, row) => sum + row.totalTokens, 0);
    assert.equal(bucketSessions, aggregate.totals.sessionCount);
    assert.equal(bucketTokens, aggregate.totals.totalTokens);
    assert.deepEqual(
      aggregate.outcomes.map(({ outcome, sessionCount, totalTokens }) => [outcome, sessionCount, totalTokens]),
      [
        ["succeeded", 2, 5_000],
        ["failed", 1, 1_000],
        ["cancelled", 0, 0],
        ["stopped", 0, 0],
        ["capped", 1, 2_000],
        ["timed_out", 3, 4_250],
        ["running", 0, 0],
        ["unknown", 0, 0],
      ],
    );

    const terra = aggregate.agents.find((row) => row.agentId === "terra")!;
    assert.equal(terra.succeededSessions, 2);
    assert.equal(terra.failedSessions, 1, "capped and timed_out sessions must not inflate failedSessions");
    assert.equal(terra.cancelledSessions, 0);

    const detail = readAgentRuntimeTokenUsageDetail({
      ...input,
      member: { kind: "agent", agentId: "terra" },
    });
    assert.deepEqual(validateAgentRuntimeTokenUsageDetail(detail), []);
    const bySession = new Map(detail.sessions.map((row) => [row.runtimeSessionId, row.outcome]));
    assert.equal(bySession.get("runtime-capped"), "capped");
    assert.equal(bySession.get("runtime-timed-out"), "timed_out");
    assert.equal(bySession.get("runtime-failed-normal"), "failed");
    assert.equal(bySession.get("runtime-succeeded"), "succeeded");
    assert.equal(bySession.get("runtime-delivered-stall"), "succeeded");
    assert.equal(bySession.get("runtime-legacy-stall"), "timed_out");
    assert.equal(bySession.get("runtime-print-timeout"), "timed_out");
  } finally {
    removeTempRepository(rootDir);
  }
});

describe("agent-runtime-token-usage-undefined-guard", () => {
  const NOW = "2026-09-14T12:00:00.000Z";
  const CUT = { status: "ready" as const, watermark: 7, sourceRevision: 7 };

  test("settled rows with undefined metrics fall back to stream summary and never crash cacheWriteProvenanceOf", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-token-usage-undef-metrics-"));
    try {
      const withStreamId = "dispatch_00000000000000000000ef01";
      const missingStreamId = "dispatch_00000000000000000000ef02";
      openDispatchStream(rootDir, {
        dispatchId: withStreamId,
        runtimeSessionId: "runtime-undef-1",
        instanceId: "instance-codex",
        startedAt: NOW,
        taskId: null,
        executionId: null,
        agentId: "terra",
        agentName: "Terra",
        model: "gpt-test",
      });
      appendRuntimeWorkerRecord(rootDir, withStreamId, {
        kind: "runtime_metrics",
        inputTokens: 120,
        cacheReadTokens: 10,
        outputTokens: 20,
        totalTokens: 150,
        toolCallCount: 3,
        compacted: false,
        raw: { input_tokens: 120, output_tokens: 20 },
      });
      appendRuntimeWorkerRecord(rootDir, withStreamId, { kind: "process_exit", exitCode: 0, signal: null });

      const base = tokenUsageProjection(rootDir);
      const makePartialRow = (dispatchId: string, runtimeSessionId: string, endedAt?: string) =>
        ({
          event: {
            occurredAt: NOW,
            actor: { principal: { personId: "person-local" }, executor: null },
            payload: {
              dispatchId,
              runtimeSessionId,
              instanceId: "instance-codex",
              startedAt: NOW,
              agentId: "terra",
              agentName: "Terra",
              definitionSnapshot: { model: "gpt-test" },
            },
          },
          ...(endedAt === undefined ? {} : { endedAt }),
        }) as unknown as ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"][number];

      const rows = [
        makePartialRow(withStreamId, "runtime-undef-1", "2026-09-14T12:00:05.000Z"),
        makePartialRow(missingStreamId, "runtime-undef-2"),
      ];
      const readDispatchLifecycle = lifecycleReadForSync([
        { dispatchId: withStreamId, runtimeSessionId: "runtime-undef-1", attemptSettled: true, outcome: "succeeded" },
        {
          dispatchId: missingStreamId,
          runtimeSessionId: "runtime-undef-2",
          attemptSettled: true,
          outcome: "succeeded",
        },
      ]);
      const projection = {
        ...base,
        readRuntimeDispatchPage: () => ({ rows, done: true, nextCursor: null }),
        readDispatchLifecycle,
      };

      const aggregate = readAgentRuntimeTokenUsage({
        rootDir,
        now: NOW,
        range: "today",
        entityLabel: () => null,
        taskOf: () => undefined,
        cut: CUT,
        projection,
      });
      assert.deepEqual(validateAgentRuntimeTokenUsage(aggregate), []);
      assert.equal(aggregate.totals.totalTokens, 150);
      assert.equal(aggregate.totals.usageReportedDispatches, 1);
      assert.equal(aggregate.totals.usageUnavailableDispatches, 1);
      assert.equal(aggregate.totals.cacheWriteUnreportedDispatches, 1);

      const detail = readAgentRuntimeTokenUsageDetail({
        rootDir,
        now: NOW,
        range: "today",
        member: { kind: "agent", agentId: "terra" },
        entityLabel: () => null,
        cut: CUT,
        projection,
      });
      assert.deepEqual(validateAgentRuntimeTokenUsageDetail(detail), []);
      assert.equal(detail.sessions.length, 2);
      const missingRow = detail.sessions.find((s) => s.dispatchId === missingStreamId);
      assert.equal(missingRow?.usage, "unavailable");
      assert.equal(missingRow?.endedAt, null);
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("agent-runtime-model-pricing", () => {
  /** 价格模块与读面金额累加的定向测试:四段计价(新输入/缓存读/缓存写/输出)、无价格模型不按
   * 0 计、缓存写缺字段的历史记录按 0 计、金额出现在每个聚合维度、校验器接受新形状。 */

  const NOW = "2026-10-09T12:00:00.000Z",
    CUT = { status: "ready" as const, watermark: 3, sourceRevision: 3 };

  test("the price table resolves exact, case-folded and missing ids", () => {
    const glm = modelPriceOf("GLM-5.3");
    assert.deepEqual(glm, {
      inputPerMillion: 1.4,
      cacheReadPerMillion: 0.26,
      cacheWritePerMillion: 1.4,
      outputPerMillion: 4.4,
    });
    // 同一模型的大小写漂移也要能命中:查价先精确后折叠。
    assert.deepEqual(modelPriceOf("glm-5.3"), glm);
    assert.deepEqual(modelPriceOf("opus"), modelPriceOf("claude-opus-5-5"));
    // 官方页口径:OpenAI 与 Anthropic 的缓存写价是输入价的 1.25 倍。
    for (const model of ["gpt-5.6-sol", "opus", "fable", "sonnet"]) {
      const price = modelPriceOf(model)!;
      assert.ok(Math.abs(price.cacheWritePerMillion - price.inputPerMillion * 1.25) < 1e-9, model);
    }
    assert.equal(modelPriceOf("swe2"), null);
    assert.equal(modelPriceOf(null), null);
    assert.equal(modelPriceOf(""), null);
    for (const model of ["toString", "constructor", "__proto__"]) assert.equal(modelPriceOf(model), null, model);
    assert.match(modelPricingVersion, /^\d{4}-\d{2}-\d{2}$/u);
  });

  test("observed dispatch model IDs resolve to their public base rates", () => {
    const cases = [
      [
        ["gpt-6.2-sol", "openai/gpt-6.2-sol"],
        [2, 0.1, 2.5, 10],
      ],
      [["gpt-6.1-terra"], [1, 0.05, 1.25, 5]],
      [
        ["gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh"],
        [1.5, 0.075, 1.5, 7.5],
      ],
      [["gemini-4-carbon-high"], [2, 0.1, 2, 10]],
      [["gemini-3.8-flash-medium"], [0.75, 0.075, 0.75, 3.75]],
      [
        [
          "Deepseek-V4.1-Flash",
          "deepseek-v4.1-flash-1017",
          '["deepseek-official","Deepseek-V4.1-Flash"]',
          '["deepseek-account","deepseek-flash"]',
        ],
        [0.15, 0.003, 0.15, 0.6],
      ],
      [
        ["claude-opus-5-5-high", "anthropic/claude-opus-5-5-20261017-max[1m]"],
        [4, 0.2, 5, 20],
      ],
      [
        ["GLM-5.3[1m]", "GLM-5.3-20261017"],
        [1.4, 0.26, 1.4, 4.4],
      ],
      [
        ["GLM-5.3-Flash[1m]", "GLM-5.3-Flash-low-2026-10-17"],
        [0.15, 0.03, 0.15, 0.5],
      ],
    ] as const;
    for (const [models, [inputPerMillion, cacheReadPerMillion, cacheWritePerMillion, outputPerMillion]] of cases) {
      for (const model of models) {
        assert.deepEqual(
          modelPriceOf(model),
          { inputPerMillion, cacheReadPerMillion, cacheWritePerMillion, outputPerMillion },
          model,
        );
      }
    }
    for (const model of [
      "swe2",
      "custom/gpt-unknown-high",
      '["account","toString"]',
      '["gpt-6.2-sol"]',
      '["account",42]',
    ]) {
      assert.equal(modelPriceOf(model), null, model);
    }
  });

  test("models.dev catalog generation preserves free cache reads and bills zero or missing cache writes at input", () => {
    const catalog = createModelPricingCatalog({
      modelsDev: {
        zai: {
          models: {
            "glm-5.3": { cost: { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 } },
            "glm-5.3-flash": { cost: { input: 0.15, output: 0.5, cache_read: 0.03 } },
            "glm-5.3-preview": { cost: { input: 0, output: 0 } },
          },
        },
      },
      version: "2026-11-21",
      source: "https://models.dev/api.json",
    });
    assert.deepEqual(catalog.models, [
      {
        id: "glm-5.3",
        provider: "zai",
        inputPerMillion: 1.4,
        cacheReadPerMillion: 0.26,
        cacheWritePerMillion: 1.4,
        outputPerMillion: 4.4,
      },
      {
        id: "glm-5.3-flash",
        provider: "zai",
        inputPerMillion: 0.15,
        cacheReadPerMillion: 0.03,
        cacheWritePerMillion: 0.15,
        outputPerMillion: 0.5,
      },
    ]);
  });

  test("background price refresh installs a validated catalog without making real requests", async () => {
    let installed: unknown;
    const fetched = await refreshModelPricingCatalog({
      fetcher: async (url, options) => {
        assert.equal(url, "https://models.dev/api.json");
        assert.ok(options?.signal);
        return new Response(
          JSON.stringify({ openai: { models: { "gpt-6.2-sol": { cost: { input: 2, output: 10 } } } } }),
          { status: 200 },
        );
      },
      install: (catalog) => (installed = catalog),
      now: () => new Date("2026-11-21T12:00:00.000Z"),
    });
    assert.equal(fetched, true);
    assert.equal((installed as { version: string }).version, "2026-11-21");
    assert.deepEqual((installed as { models: unknown[] }).models, [
      {
        id: "gpt-6.2-sol",
        provider: "openai",
        inputPerMillion: 2,
        cacheReadPerMillion: 2,
        cacheWritePerMillion: 2,
        outputPerMillion: 10,
      },
    ]);
  });

  test("stopping background price refresh aborts an in-flight network request", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-model-pricing-abort-"));
    let observedSignal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    try {
      const stop = startModelPricingRefresh({
        userRoot,
        fetcher: async (_url, options) => {
          observedSignal = options?.signal ?? undefined;
          started.resolve();
          await new Promise((_resolve, reject) => {
            observedSignal?.addEventListener("abort", () => reject(observedSignal?.reason), { once: true });
          });
          throw new Error("unreachable");
        },
      });
      await started.promise;
      assert.ok(observedSignal);
      assert.equal(observedSignal.aborted, false);
      stop();
      assert.equal(observedSignal.aborted, true);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("startup installs a fresh disk cache without requesting the network", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-model-pricing-cache-fresh-")),
      catalog = createModelPricingCatalog({
        modelsDev: { openai: { models: { "gpt-6.2-sol": { cost: { input: 2, output: 10 } } } } },
        version: "2026-11-21",
        source: "https://models.dev/api.json",
      });
    try {
      writeFileSync(
        hostEnvironmentFilePath("modelPricingCache", userRoot),
        JSON.stringify({ schema: "model-pricing-cache/v1", fetchedAt: "2026-11-21T11:00:00.000Z", catalog }),
      );
      let installed: unknown;
      const nextRefresh = await initializeModelPricingCatalog({
        userRoot,
        install: (value) => (installed = value),
        now: () => new Date("2026-11-21T12:00:00.000Z"),
        fetcher: async () => {
          assert.fail("fresh cache must not fetch");
        },
      });
      assert.deepEqual(installed, catalog);
      assert.equal(nextRefresh, MODEL_PRICING_REFRESH_INTERVAL_MS - 60 * 60 * 1_000);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("startup refreshes a stale disk cache and atomically persists the validated catalog", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-model-pricing-cache-stale-")),
      oldCatalog = createModelPricingCatalog({
        modelsDev: { openai: { models: { "gpt-6.2-sol": { cost: { input: 1, output: 5 } } } } },
        version: "2026-11-20",
        source: "https://models.dev/api.json",
      });
    try {
      writeFileSync(
        hostEnvironmentFilePath("modelPricingCache", userRoot),
        JSON.stringify({
          schema: "model-pricing-cache/v1",
          fetchedAt: "2026-11-20T10:00:00.000Z",
          catalog: oldCatalog,
        }),
      );
      let installed: unknown;
      const nextRefresh = await initializeModelPricingCatalog({
        userRoot,
        install: (value) => (installed = value),
        now: () => new Date("2026-11-21T12:00:00.000Z"),
        fetcher: async (url, options) => {
          assert.equal(url, "https://models.dev/api.json");
          assert.ok(options?.signal);
          return new Response(
            JSON.stringify({ openai: { models: { "gpt-6.2-sol": { cost: { input: 2, output: 10 } } } } }),
            { status: 200 },
          );
        },
      });
      const cache = JSON.parse(readFileSync(hostEnvironmentFilePath("modelPricingCache", userRoot), "utf8")) as {
        schema: string;
        fetchedAt: string;
        catalog: { version: string; models: { inputPerMillion: number }[] };
      };
      assert.equal(nextRefresh, MODEL_PRICING_REFRESH_INTERVAL_MS);
      assert.equal(cache.schema, "model-pricing-cache/v1");
      assert.equal(cache.fetchedAt, "2026-11-21T12:00:00.000Z");
      assert.equal(cache.catalog.version, "2026-11-21");
      assert.equal(cache.catalog.models[0]?.inputPerMillion, 2);
      assert.deepEqual(installed, cache.catalog);
      assert.deepEqual(readdirSync(userRoot), ["model-pricing-cache.json"]);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("a stale disk cache is not installed when the refresh fails", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-model-pricing-cache-offline-")),
      staleCatalog = createModelPricingCatalog({
        modelsDev: { openai: { models: { "gpt-6.2-sol": { cost: { input: 1, output: 5 } } } } },
        version: "2026-11-20",
        source: "https://models.dev/api.json",
      });
    try {
      writeFileSync(
        hostEnvironmentFilePath("modelPricingCache", userRoot),
        JSON.stringify({
          schema: "model-pricing-cache/v1",
          fetchedAt: "2026-11-20T10:00:00.000Z",
          catalog: staleCatalog,
        }),
      );
      let installs = 0;
      await initializeModelPricingCatalog({
        userRoot,
        install: () => (installs += 1),
        now: () => new Date("2026-11-21T12:00:00.000Z"),
        fetcher: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(installs, 0);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("invalid cache and failed refresh leave the in-memory catalog unchanged", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-model-pricing-cache-invalid-"));
    try {
      let installs = 0;
      for (const contents of [
        "not json",
        JSON.stringify({
          schema: "model-pricing-cache/v1",
          fetchedAt: "2026-11-21T11:00:00.000Z",
          catalog: { schema: "wrong" },
        }),
      ]) {
        writeFileSync(hostEnvironmentFilePath("modelPricingCache", userRoot), contents);
        const nextRefresh = await initializeModelPricingCatalog({
          userRoot,
          install: () => (installs += 1),
          now: () => new Date("2026-11-21T12:00:00.000Z"),
          fetcher: async () => new Response("unavailable", { status: 503 }),
        });
        assert.equal(nextRefresh, MODEL_PRICING_REFRESH_INTERVAL_MS);
      }
      assert.equal(installs, 0);
      assert.deepEqual(modelPriceOf("gpt-6.2-sol"), {
        inputPerMillion: 2,
        cacheReadPerMillion: 0.1,
        cacheWritePerMillion: 2.5,
        outputPerMillion: 10,
      });
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("usageCostUsd prices the four token kinds separately", () => {
    const price = { inputPerMillion: 4, cacheReadPerMillion: 0.4, cacheWritePerMillion: 5, outputPerMillion: 20 };
    // inputTokens 含缓存读与缓存写:新输入 800K、缓存读 7.65M、缓存写 300K、输出 4.37M。
    const counters = {
      inputTokens: 8_750_000,
      cacheReadTokens: 7_650_000,
      cacheWriteTokens: 300_000,
      outputTokens: 4_370_000,
    };
    assert.ok(Math.abs(usageCostUsd(price, counters) - (0.8 * 4 + 7.65 * 0.4 + 0.3 * 5 + 4.37 * 20)) < 1e-9);
    // 缓存写价是输入价的 1.25 倍:把缓存写错按输入价计,恰好少算 300K×($5−$4)。
    const correct = usageCostUsd(price, counters),
      atInputRate = usageCostUsd({ ...price, cacheWritePerMillion: 4 }, counters);
    assert.ok(
      Math.abs(correct - atInputRate - 0.3 * (5 - 4)) < 1e-9,
      "pricing cache writes at the input rate must change the amount",
    );
    // cacheReadTokens + cacheWriteTokens 超过 inputTokens 时逐段截断:新输入不为负。
    assert.ok(
      usageCostUsd(price, { inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 500, outputTokens: 0 }) >= 0,
    );
  });

  /** metrics 的生产口径:inputTokens 含缓存读与缓存写,totalTokens = input + output(settlement 写入
   * 同构)。cacheWrite 省略时是 2026-10-10 之前的历史记录形状:读侧按写入 0 计。 */
  function metrics(input: number, cache: number, output: number, cacheWrite?: number) {
    return {
      kind: "runtime_metrics",
      inputTokens: input,
      cacheReadTokens: cache,
      ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
      outputTokens: output,
      totalTokens: input + output,
      toolCallCount: 1,
      compacted: false,
      raw: { input_tokens: input, output_tokens: output },
    };
  }

  function seed(rootDir: string): void {
    openDispatchStream(rootDir, {
      dispatchId: "dispatch_00000000000000000000bb01",
      taskId: "task-cost",
      executionId: "execution-1",
      runtimeSessionId: "runtime-priced",
      instanceId: "instance-openai",
      startedAt: NOW,
      agentId: "terra",
      agentName: "Terra",
      model: "gpt-5.6-sol",
    });
    appendRuntimeWorkerRecord(
      rootDir,
      "dispatch_00000000000000000000bb01",
      metrics(3_000_000, 1_900_000, 500_000, 600_000),
    );
    openDispatchStream(rootDir, {
      dispatchId: "dispatch_00000000000000000000bb02",
      taskId: "task-cost",
      executionId: "execution-2",
      runtimeSessionId: "runtime-unpriced",
      instanceId: "instance-relay",
      startedAt: NOW,
      agentId: "terra",
      agentName: "Terra",
      model: "swe2",
    });
    // 无公开价的模型:金额不计,token 计入未计价;同时它是缺 cacheWriteTokens 字段的历史形状。
    appendRuntimeWorkerRecord(rootDir, "dispatch_00000000000000000000bb02", metrics(300_000, 0, 100_000));
  }

  function read(rootDir: string, now = NOW) {
    return readAgentRuntimeTokenUsage({
      rootDir,
      now,
      range: "today",
      entityLabel: () => null,
      taskOf: (taskId) => ({ taskId, title: taskId, taskClass: "task", parentTaskId: null }),
      cut: CUT,
      projection: tokenUsageProjection(rootDir),
    });
  }

  test("the aggregate converts priced models and counts unpriced tokens per dimension", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-token-pricing-"));
    try {
      seed(rootDir);
      const result = read(rootDir);
      assert.deepEqual(validateAgentRuntimeTokenUsage(result), []);
      assert.equal(result.pricing.version, modelPricingVersion);
      // 定价派工:新输入 500K×$4 + 缓存读 1.9M×$0.4 + 缓存写 600K×$5 + 输出 500K×$20(每 1M)。
      const expected = 0.5 * 4 + 1.9 * 0.4 + 0.6 * 5 + 0.5 * 20;
      assert.ok(Math.abs(result.totals.costUsd - expected) < 1e-9);
      assert.equal(result.totals.unpricedTokens, 400_000);
      // 缓存写计数独立出现在聚合与桶里;历史形状(缺字段)的派工贡献 0。
      assert.equal(result.totals.cacheWriteTokens, 600_000);
      const spent = result.buckets.filter((bucket) => bucket.totalTokens > 0);
      assert.equal(spent.length, 1);
      assert.equal(spent[0]!.cacheWriteTokens, 600_000);
      assert.ok(Math.abs(spent[0]!.costUsd - expected) < 1e-9);
      // 成员行与模型行带同一金额;无价格模型的行金额为 0、全部 token 未计价。
      const terra = result.agents.find(({ agentId }) => agentId === "terra")!;
      assert.ok(Math.abs(terra.costUsd - expected) < 1e-9);
      assert.equal(terra.unpricedTokens, 400_000);
      assert.equal(terra.cacheWriteTokens, 600_000);
      const priced = result.models.find(({ model }) => model === "gpt-5.6-sol")!,
        unpriced = result.models.find(({ model }) => model === "swe2")!;
      assert.ok(Math.abs(priced.costUsd - expected) < 1e-9);
      assert.equal(priced.unpricedTokens, 0);
      assert.equal(unpriced.costUsd, 0);
      assert.equal(unpriced.unpricedTokens, unpriced.totalTokens);
      assert.equal(unpriced.cacheWriteTokens, 0);
      // 任务行带金额(两条派工同一任务)。
      assert.equal(result.tasks.length, 1);
      assert.ok(Math.abs(result.tasks[0]!.costUsd - expected) < 1e-9);
      // 环比周期也带金额与未计价(token 计入,只是价格不编)。
      assert.equal(result.previous.totals.unpricedTokens, 0);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("the member detail carries cost totals computed from each session's model", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-token-pricing-detail-"));
    try {
      seed(rootDir);
      const detail = readAgentRuntimeTokenUsageDetail({
        rootDir,
        now: NOW,
        range: "today",
        member: { kind: "agent", agentId: "terra" },
        entityLabel: () => null,
        cut: CUT,
        projection: tokenUsageProjection(rootDir),
      });
      assert.deepEqual(validateAgentRuntimeTokenUsageDetail(detail), []);
      assert.equal(detail.pricing.version, modelPricingVersion);
      const expected = 0.5 * 4 + 1.9 * 0.4 + 0.6 * 5 + 0.5 * 20;
      assert.ok(Math.abs(detail.totals.costUsd - expected) < 1e-9);
      assert.equal(detail.totals.unpricedTokens, 400_000);
      assert.equal(detail.totals.cacheWriteTokens, 600_000);
      // 会话行:定价派工带独立缓存写计数,历史形状的行按 0。
      const priced = detail.sessions.find(({ model }) => model === "gpt-5.6-sol")!,
        legacy = detail.sessions.find(({ model }) => model === "swe2")!;
      assert.equal(priced.cacheWriteTokens, 600_000);
      assert.equal(legacy.cacheWriteTokens, 0);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("the validators reject results whose cost fields are absent or negative", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-token-pricing-invalid-"));
    try {
      seed(rootDir);
      const result = read(rootDir) as unknown as Record<string, unknown>;
      assert.deepEqual(validateAgentRuntimeTokenUsage(result), []);
      const totals = result.totals as Record<string, unknown>;
      assert.notEqual(
        validateAgentRuntimeTokenUsage({ ...result, totals: { ...totals, costUsd: -1 } }),
        [],
        "negative cost must be rejected",
      );
      const { costUsd: _dropped, ...withoutCost } = totals;
      assert.notEqual(
        validateAgentRuntimeTokenUsage({ ...result, totals: withoutCost }),
        [],
        "missing cost field must be rejected",
      );
      const { cacheWriteTokens: _write, ...withoutWrite } = totals;
      assert.notEqual(
        validateAgentRuntimeTokenUsage({ ...result, totals: withoutWrite }),
        [],
        "missing cache-write counter must be rejected",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });
});
