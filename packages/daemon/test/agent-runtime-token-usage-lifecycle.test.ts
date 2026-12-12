// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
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
