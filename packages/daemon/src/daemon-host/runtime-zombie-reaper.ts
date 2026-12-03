import { hash } from "node:crypto";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  type DispatchLifecycleView,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { judgeRuntimeZombieReap, nativePrintSpanMs } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import type { RepoCell, RepoCellBinding } from "./repo-cell-types.ts";

export function zombieReapThresholds(): {
  readonly hardLimitMs: number;
  readonly heartbeatStaleMs: number;
  readonly cancelUnackedMs: number;
} {
  return {
    hardLimitMs: nativePrintSpanMs(daemonRuntimePolicy.defaultValue.runtime.nativePrintTimeout),
    heartbeatStaleMs: daemonRuntimePolicy.defaultValue.runtime.recoveryStuckAfterMs,
    cancelUnackedMs: daemonRuntimePolicy.defaultValue.runtime.recoveryStuckAfterMs,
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
 * Release provider slots the edge has stopped reporting. The published outcome is an abandonment:
 * it does not claim the process group was proven stopped. A fresh canonical observation, flowing
 * output, or a process this daemon still holds is not a hard-limit reap.
 */
export async function reapLocalZombieSessions(
  cell: Pick<RepoCell, "read" | "readDispatchLifecycle" | "runtimeIngress">,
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
      const sessionId = await reapOne(cell, binding, row, nowIso, nowMs, thresholds, liveRuntime);
      if (sessionId !== null) reaped.push(sessionId);
    }
    if (page.nextCursor === null) return reaped;
    cursor = page.nextCursor;
  }
}

async function reapOne(
  cell: Pick<RepoCell, "read" | "runtimeIngress">,
  binding: RepoCellBinding,
  row: DispatchLifecycleView,
  nowIso: string,
  nowMs: number,
  thresholds: ReturnType<typeof zombieReapThresholds>,
  liveRuntime: (runtimeSessionId: string) => LiveRuntimeHold | null,
): Promise<string | null> {
  const current = row.attempt;
  if (current.outcome !== null || current.executionTarget !== undefined || current.admittedAt === undefined)
    return null;
  const session = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId: current.runtimeSessionId }),
    lastObservedAt = session.session.activity.lastObservedAt,
    live = liveRuntime(current.runtimeSessionId),
    held = live !== null && live.processAlive,
    liveOutputAtMs = live !== null && live.processAlive && Number.isFinite(live.outputAtMs) ? live.outputAtMs : null,
    verdict = judgeRuntimeZombieReap({
      nowMs,
      admittedAtMs: Date.parse(current.admittedAt),
      lastObservedAtMs: Date.parse(lastObservedAt),
      cancelRequestedAtMs: current.cancelRequestedAt === undefined ? null : Date.parse(current.cancelRequestedAt),
      ...(liveOutputAtMs === null ? {} : { liveOutputAtMs }),
      ...(held ? { locallyHeldLive: true } : {}),
      ...thresholds,
    });
  if (verdict === null) return null;
  const body = `Center reaped runtime ${current.runtimeSessionId} (${verdict}) after its heartbeat stopped.`,
    sha256 = hash("sha256", body, "hex"),
    workerStop = { classification: "worker_stop" as const, reason: verdict };
  await cell.runtimeIngress(
    {
      kind: "event",
      type: "runtime_session_outcome_observed",
      opId: `runtime-zombie-reap-${current.runtimeSessionId}`,
      resultBody: body,
      payload: {
        runtimeSessionId: current.runtimeSessionId,
        outcome: "cancelled",
        exitCode: null,
        reasonCode: verdict,
        dispatchId: current.dispatchId,
        endedAt: nowIso,
        resultRef: `artifact:runtime-result/sha256/${sha256}`,
        result: { sha256, size: Buffer.byteLength(body), mediaType: "text/plain; charset=utf-8" },
        attempt: workerStop,
      },
    },
    binding,
  );
  return current.runtimeSessionId;
}

class ProjectionPendingError extends Error {
  readonly code = "projection_pending";
  constructor() {
    super("Active dispatch lifecycle is not ready for zombie reap.");
    this.name = "ProjectionPendingError";
  }
}
