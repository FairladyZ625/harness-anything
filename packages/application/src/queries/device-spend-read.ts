import type { TaskProjection } from "@harness-anything/kernel";
import {
  evaluateDeviceSpendStatus,
  type DeviceSpendLimit,
  type DeviceSpendStatus,
} from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";
import { compareRuntimeDispatchPageKeys } from "@harness-anything/kernel/internal/domain/runtime-public-query.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { sourceNodeReader } from "./runtime-attribution.ts";

interface DeviceSpendMetrics {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly usageUnavailable?: boolean;
}

type DeviceSpendCostResolver = (model: string | null, metrics: DeviceSpendMetrics | null) => number;

/**
 * Aggregate cumulative token and USD spend for one edge device (`nodeId`) directly from the
 * canonical runtime dispatch projection (no parallel usage ledger).
 */
export function readDeviceSpendStatus(input: {
  readonly projection: Pick<TaskProjection, "readRuntimeDispatchPage" | "readRuntimeSessionEventsByType">;
  readonly nodeId: string;
  readonly limit: DeviceSpendLimit;
  readonly costOf: DeviceSpendCostResolver;
  readonly startedAtGte?: string;
}): DeviceSpendStatus {
  const sourceNode = sourceNodeReader(input.projection),
    sessionTotals = new Map<string, { tokens: number; costUsd: number; reported: boolean }>();
  let dispatches = 0;
  let cursor: NonNullable<ReturnType<TaskProjection["readRuntimeDispatchPage"]>["nextCursor"]> | undefined;
  // Terminates strictly on `page.done` with monotonic cursor advancement.
  const startedAtGte = input.startedAtGte ?? "1970-01-01T00:00:00.000Z";
  for (;;) {
    const page = input.projection.readRuntimeDispatchPage({
      startedAtGte,
      limit: storageReadPolicy.defaultValue.pageSizes.standard,
      ...(cursor ? { cursor } : {}),
    });
    for (const { event, metrics } of page.rows) {
      if (sourceNode(event.source) !== input.nodeId) continue;
      dispatches += 1;
      const sessionId = event.payload.runtimeSessionId,
        previous = sessionTotals.get(sessionId) ?? { tokens: 0, costUsd: 0, reported: false };
      if (metrics !== null && !metrics.usageUnavailable) {
        const model = event.payload.definitionSnapshot?.model ?? null,
          costUsd = Math.max(0, input.costOf(model, metrics));
        sessionTotals.set(sessionId, {
          tokens: Math.max(previous.tokens, metrics.totalTokens),
          costUsd: Math.max(previous.costUsd, costUsd),
          reported: true,
        });
      } else if (!sessionTotals.has(sessionId)) {
        sessionTotals.set(sessionId, previous);
      }
    }
    if (page.done) break;
    const next = page.nextCursor;
    if (next === null || (cursor !== undefined && compareRuntimeDispatchPageKeys(next, cursor) <= 0))
      throw new Error("Device spend dispatch page cursor did not advance.");
    cursor = next;
  }
  let totalTokens = 0,
    costUsd = 0,
    usageReportedDispatches = 0;
  for (const session of sessionTotals.values()) {
    totalTokens += session.tokens;
    costUsd += session.costUsd;
    if (session.reported) usageReportedDispatches += 1;
  }
  return evaluateDeviceSpendStatus(
    input.nodeId,
    { totalTokens, costUsd, dispatches, usageReportedDispatches },
    input.limit,
  );
}
