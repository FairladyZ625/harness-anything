import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  type DispatchLifecycleView,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { judgeRuntimeZombieReap } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import type { RepoCell, RepoCellBinding } from "./repo-cell-types.ts";

export function zombieReapThresholds(): {
  readonly silentAfterMs: number;
} {
  return {
    silentAfterMs: daemonRuntimePolicy.defaultValue.runtime.recoveryStuckAfterMs,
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

export interface LiveRuntimeHold {
  readonly processAlive: boolean;
  /** Wall time of the latest stdout, provider frame, or workspace progress on this daemon. */
  readonly outputAtMs: number;
}

/**
 * Reap only attempts owned by this node. Activity silence alone cannot transfer ownership from a
 * remote node, and local cancellation must prove the process group stopped before releasing its slot.
 */
export async function reapLocalZombieSessions(
  cell: Pick<RepoCell, "read" | "readDispatchLifecycle" | "cancelRuntime">,
  binding: RepoCellBinding,
  nowIso: string,
  liveRuntime: (runtimeSessionId: string) => LiveRuntimeHold | null = () => null,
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
      const sessionId = await reapOne(cell, binding, row, nowMs, thresholds, liveRuntime);
      if (sessionId !== null) reaped.push(sessionId);
    }
    if (page.nextCursor === null) return reaped;
    cursor = page.nextCursor;
  }
}

async function reapOne(
  cell: Pick<RepoCell, "read" | "cancelRuntime">,
  binding: RepoCellBinding,
  row: DispatchLifecycleView,
  nowMs: number,
  thresholds: ReturnType<typeof zombieReapThresholds>,
  liveRuntime: (runtimeSessionId: string) => LiveRuntimeHold | null,
): Promise<string | null> {
  const current = row.attempt;
  if (current.outcome !== null || current.executionTarget !== undefined || current.admittedAt === undefined)
    return null;
  if (current.fence.owner !== runtimeOwnerForSource(binding.source)) return null;
  const session = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId: current.runtimeSessionId }),
    lastObservedAt = session.session.activity.lastObservedAt,
    live = liveRuntime(current.runtimeSessionId),
    held = live !== null && live.processAlive,
    liveOutputAtMs = live !== null && live.processAlive && Number.isFinite(live.outputAtMs) ? live.outputAtMs : null,
    verdict = judgeRuntimeZombieReap({
      nowMs,
      lastObservedAtMs: Date.parse(lastObservedAt),
      cancelRequestedAtMs: current.cancelRequestedAt === undefined ? null : Date.parse(current.cancelRequestedAt),
      ...(liveOutputAtMs === null ? {} : { liveOutputAtMs }),
      ...(held ? { locallyHeldLive: true } : {}),
      ...thresholds,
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
