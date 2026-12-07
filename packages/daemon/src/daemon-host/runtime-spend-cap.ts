import type { TaskProjection } from "@harness-anything/kernel";
import {
  deviceSpendBudgetRefusal,
  hasDeviceSpendLimit,
  type DeviceSpendLimit,
  type DeviceSpendRefusal,
  type DeviceSpendStatus,
} from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";
import {
  executionRuntimeBudgetRefusal,
  executionRuntimeBudgetPolicy,
  type ExecutionRuntimeBudget,
} from "@harness-anything/kernel/internal/domain/task-submission-policy.ts";
import { readDeviceSpendStatus } from "@harness-anything/application/internal/queries/device-spend-read.ts";
import { modelPriceOf, usageCostUsd } from "../runtime-engine/agent-runtime-model-pricing.ts";
import type { ActiveRuntime } from "./runtime-spawn-types.ts";

/** Terminal reason code for a dispatch stopped by its declared token limit. */
export const runtimeSpendCapReasonCode = "runtime_spend_cap_exceeded";

/** The same consumption total the token usage read model reports: input already includes cache
 * reads/writes, so output is the only addition. */
export function runtimeTokenTotal(active: Pick<ActiveRuntime, "inputTokens" | "outputTokens">): number {
  return active.inputTokens + active.outputTokens;
}

/** One bounded sentence naming the observed and declared counts, used as the attempt reason and
 * the session conclusion text. */
export function runtimeSpendCapReason(
  active: Pick<ActiveRuntime, "tokenLimit" | "inputTokens" | "outputTokens">,
): string {
  return `Dispatch stopped at its token limit: ${runtimeTokenTotal(active)} tokens consumed (limit ${String(active.tokenLimit)}).`;
}

/** Mark the runtime once its provider-reported consumption passes the limit frozen at launch.
 * The flag is one-way: a later session-total replay never un-stops a runtime. */
export function observeRuntimeSpendCap(
  active: Pick<ActiveRuntime, "tokenLimit" | "inputTokens" | "outputTokens" | "spendCapExceeded">,
): void {
  if (active.spendCapExceeded || active.tokenLimit === null) return;
  if (runtimeTokenTotal(active) > active.tokenLimit) active.spendCapExceeded = true;
}

/** Center projection reads only; called again at the dispatch append, never trusted from an edge.
 * The current attempt's terminal metrics may not have been published when fallback is decided. */
export function runtimeExecutionBudgetRefusal(
  projection: TaskProjection,
  task: { readonly taskId: string; readonly executionId: string; readonly role?: string | null },
  budget: ExecutionRuntimeBudget = executionRuntimeBudgetPolicy.defaultValue,
  current?: { readonly runtimeSessionId: string; readonly inputTokens: number; readonly outputTokens: number },
) {
  // Review must remain available after implementation exhausts its spending authorization.
  if (task.role === "reviewer") return null;
  const attempts = projection
    .readRuntimeDispatchesByTaskExecution(task.taskId, task.executionId)
    .filter((row) => row.event.payload.role !== "reviewer")
    .map((row) => ({
      runtimeSessionId: row.event.payload.runtimeSessionId,
      totalTokens: row.metrics?.totalTokens ?? 0,
    }));
  if (current) attempts.push({ runtimeSessionId: current.runtimeSessionId, totalTokens: runtimeTokenTotal(current) });
  return executionRuntimeBudgetRefusal(attempts, budget);
}

/**
 * Compute cumulative token and USD spend for one edge device (`nodeId`) from the canonical
 * runtime dispatch projection using the synchronized models.dev pricing catalog.
 */
export function runtimeDeviceSpendStatus(
  projection: Pick<TaskProjection, "readRuntimeDispatchPage" | "readRuntimeSessionEventsByType">,
  nodeId: string,
  limit: DeviceSpendLimit,
  startedAtGte?: string,
): DeviceSpendStatus {
  return readDeviceSpendStatus({
    projection,
    nodeId,
    limit,
    ...(startedAtGte === undefined ? {} : { startedAtGte }),
    costOf: (model, metrics) => {
      if (metrics === null) return 0;
      const price = modelPriceOf(model);
      if (price === null) return 0;
      return usageCostUsd(price, { ...metrics, cacheWriteTokens: metrics.cacheWriteTokens ?? 0 });
    },
  });
}

/**
 * Center admission check for dec_F01770FD0DCF72683B7C4C7A47 CH8: returns a refusal once the
 * device reaches its cumulative token or USD cap; returns null immediately when no cap is set.
 */
export function runtimeDeviceSpendRefusal(
  projection: Pick<TaskProjection, "readRuntimeDispatchPage" | "readRuntimeSessionEventsByType">,
  nodeId: string,
  limit: DeviceSpendLimit,
  startedAtGte?: string,
): DeviceSpendRefusal | null {
  if (!hasDeviceSpendLimit(limit)) return null;
  return deviceSpendBudgetRefusal(runtimeDeviceSpendStatus(projection, nodeId, limit, startedAtGte));
}
