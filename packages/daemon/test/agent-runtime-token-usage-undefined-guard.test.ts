// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { TaskProjection } from "@harness-anything/kernel";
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
      { dispatchId: missingStreamId, runtimeSessionId: "runtime-undef-2", attemptSettled: true, outcome: "succeeded" },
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
