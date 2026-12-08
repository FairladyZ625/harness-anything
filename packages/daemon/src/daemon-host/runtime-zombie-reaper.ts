import { DEFAULT_RUNTIME_STALL_TIMEOUT_MS } from "@harness-anything/kernel/internal/domain/settings-field-declarations.ts";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  type DispatchLifecycleView,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { judgeRuntimeZombieReap } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import type { RepoCell, RepoCellBinding } from "./repo-cell-types.ts";
import { readDispatchStreamHeader } from "./dispatch-stream.ts";

export function zombieReapThresholds(): {
  readonly stalledAfterMs: number;
} {
  return {
    stalledAfterMs: DEFAULT_RUNTIME_STALL_TIMEOUT_MS,
  };
}

export function openRuntimeZombieReaper(input: {
  readonly signal?: AbortSignal;
  readonly intervalMs: number;
  readonly reap: () => Promise<void>;
}): { readonly close: () => Promise<void> } {
  const scan = (): void => {
    if (input.signal?.aborted) return;
    void input.reap().catch((error: unknown) => {
      process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
        code: "RUNTIME_ZOMBIE_REAP_FAILED",
      });
    });
  };
  const timer = setInterval(scan, input.intervalMs);
  timer.unref();
  const close = (): Promise<void> => {
    clearInterval(timer);
    return Promise.resolve();
  };
  input.signal?.addEventListener("abort", close, { once: true });
  return { close };
}

/**
 * Retry only explicit cancellations owned by this node. Runtime stall supervision is performed
 * by the process owner, where provider/workspace progress and child-process activity are visible.
 */
export async function reapLocalZombieSessions(
  cell: Pick<RepoCell, "readDispatchLifecycle" | "cancelRuntime" | "status">,
  binding: RepoCellBinding,
  nowIso: string,
): Promise<readonly string[]> {
  const thresholds = zombieReapThresholds(),
    nowMs = Date.parse(nowIso),
    reaped: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await cell.readDispatchLifecycle({
      by: "active",
      limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.status !== "ready") throw new ProjectionPendingError();
    for (const row of page.rows) {
      const sessionId = await reapOne(cell, binding, row, nowMs, thresholds);
      if (sessionId !== null) reaped.push(sessionId);
    }
    if (page.nextCursor === null) return reaped;
    cursor = page.nextCursor;
  }
}

async function reapOne(
  cell: Pick<RepoCell, "readDispatchLifecycle" | "cancelRuntime" | "status">,
  binding: RepoCellBinding,
  row: DispatchLifecycleView,
  nowMs: number,
  thresholds: ReturnType<typeof zombieReapThresholds>,
): Promise<string | null> {
  const current = row.attempt;
  if (current.outcome !== null || current.executionTarget !== undefined || current.admittedAt === undefined)
    return null;
  if (current.fence.owner !== runtimeOwnerForSource(binding.source)) return null;
  const header = readDispatchStreamHeader(cell.status().rootDir, current.dispatchId),
    stalledAfterMs = header?.stallTimeoutMs ?? thresholds.stalledAfterMs,
    verdict = judgeRuntimeZombieReap({
      nowMs,
      cancelRequestedAtMs: current.cancelRequestedAt === undefined ? null : Date.parse(current.cancelRequestedAt),
      stalledAfterMs,
    });
  if (verdict === null) return null;
  await cell.cancelRuntime({ runtimeSessionId: current.runtimeSessionId }, binding);
  return current.runtimeSessionId;
}

function runtimeOwnerForSource(source: RepoCellBinding["source"]): string | null {
  if (source === "local") return "local";
  if (typeof source === "object" && source.kind === "node") return `node:${source.nodeId}`;
  return null;
}

class ProjectionPendingError extends Error {
  readonly code = "projection_pending";
  constructor() {
    super("Active dispatch lifecycle is not ready for zombie reap.");
    this.name = "ProjectionPendingError";
  }
}
