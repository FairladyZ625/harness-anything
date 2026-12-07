// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { readDeviceSpendStatus } from "../src/queries/device-spend-read.ts";
import { submissionCircuitBreakerAwaitAction } from "../src/commands/submission-circuit-breaker.ts";

function dispatchRow(input: {
  readonly dispatchId: string;
  readonly runtimeSessionId: string;
  readonly nodeId: string | null;
  readonly totalTokens: number;
  readonly model?: string;
  readonly startedAt: string;
}) {
  return {
    event: {
      source: input.nodeId === null ? "local" : { kind: "node", nodeId: input.nodeId },
      occurredAt: input.startedAt,
      payload: {
        dispatchId: input.dispatchId,
        runtimeSessionId: input.runtimeSessionId,
        startedAt: input.startedAt,
        definitionSnapshot: { model: input.model ?? "fixture-model" },
      },
    },
    metrics: {
      inputTokens: input.totalTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: input.totalTokens,
    },
  };
}

test("readDeviceSpendStatus paginates to done, isolates nodeId, deduplicates sessions, and preserves overage", () => {
  const page1 = {
      rows: [
        dispatchRow({
          dispatchId: "d1",
          runtimeSessionId: "s1",
          nodeId: "node-weak",
          totalTokens: 600,
          startedAt: "2026-12-07T01:00:00.000Z",
        }),
        dispatchRow({
          dispatchId: "d2",
          runtimeSessionId: "s-other",
          nodeId: "node-trusted",
          totalTokens: 99_999,
          startedAt: "2026-12-07T01:05:00.000Z",
        }),
      ],
      done: false,
      nextCursor: { startedAt: "2026-12-07T01:05:00.000Z", dispatchId: "d2" },
    },
    page2 = {
      rows: [
        // Duplicate settlement for s1 should count max once, not double-count.
        dispatchRow({
          dispatchId: "d1-dup",
          runtimeSessionId: "s1",
          nodeId: "node-weak",
          totalTokens: 600,
          startedAt: "2026-12-07T01:10:00.000Z",
        }),
        // Single external CLI overshoot on s2 pushes node-weak to 1,300 / 1,000 tokens.
        dispatchRow({
          dispatchId: "d3",
          runtimeSessionId: "s2",
          nodeId: "node-weak",
          totalTokens: 700,
          startedAt: "2026-12-07T01:20:00.000Z",
        }),
      ],
      done: true,
      nextCursor: { startedAt: "2026-12-07T01:20:00.000Z", dispatchId: "d3" },
    };
  let calls = 0;
  const projection = {
    readRuntimeDispatchPage: (query: { readonly cursor?: unknown }) => {
      calls += 1;
      return query.cursor ? page2 : page1;
    },
    readRuntimeSessionEventsByType: () => [],
  } as never;

  const status = readDeviceSpendStatus({
    projection,
    nodeId: "node-weak",
    limit: { maxTokens: 1_000, maxCostUsd: 1.0 },
    costOf: (_model, metrics) => (metrics ? metrics.totalTokens * 0.001 : 0),
  });
  assert.equal(calls, 2);
  assert.equal(status.nodeId, "node-weak");
  assert.equal(status.usedTokens, 1_300);
  assert.equal(status.overageTokens, 300);
  assert.equal(status.usedCostUsd, 1.3);
  assert.equal(status.overageCostUsd, 0.3);
  assert.equal(status.exceeded, true);
  assert.deepEqual(status.exceededBy, ["tokens", "cost_usd"]);
});

test("readDeviceSpendStatus terminates cleanly on an empty dispatch stream", () => {
  const projection = {
    readRuntimeDispatchPage: () => ({ rows: [], done: true, nextCursor: null }),
    readRuntimeSessionEventsByType: () => [],
  } as never;
  const status = readDeviceSpendStatus({
    projection,
    nodeId: "node-empty",
    limit: { maxTokens: 1_000, maxCostUsd: null },
    costOf: () => 0,
  });
  assert.equal(status.usedTokens, 0);
  assert.equal(status.exceeded, false);
});

test("submissionCircuitBreakerAwaitAction emits idempotent awaits relation only when tripped", () => {
  const tripped = {
    tripped: true,
    reason: "return_budget_exhausted" as const,
    returnedCount: 3,
    returnBudget: 2,
    recentReturnedCount: 3,
    windowMaxReturns: 0,
    windowMs: 3_600_000,
    message: "tripped",
  };
  const missingEdge = submissionCircuitBreakerAwaitAction({
    projection: { readRelationEdge: () => null },
    taskId: "task_abc",
    ownerPersonId: "person_owner",
    evaluation: tripped,
  });
  assert.equal(missingEdge?.kind, "relation-relate");
  assert.equal(missingEdge?.sourceRef, "task/task_abc");
  assert.equal(missingEdge?.targetRef, "person/person_owner");
  assert.equal(missingEdge?.relationType, "awaits");
  assert.equal(missingEdge?.expectedVersion, 0);

  const alreadyActive = submissionCircuitBreakerAwaitAction({
    projection: { readRelationEdge: () => ({ state: "active", workspaceRevision: 42 }) as never },
    taskId: "task_abc",
    ownerPersonId: "person_owner",
    evaluation: tripped,
  });
  assert.equal(alreadyActive, null);

  const notTripped = submissionCircuitBreakerAwaitAction({
    projection: { readRelationEdge: () => null },
    taskId: "task_abc",
    ownerPersonId: "person_owner",
    evaluation: { ...tripped, tripped: false, reason: null, message: null },
  });
  assert.equal(notTripped, null);
});
