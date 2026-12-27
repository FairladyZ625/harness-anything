import type { ActiveRuntime, CloudRuntimeProcess, RuntimeBinding, RuntimeProcess } from "./runtime-spawn-types.ts";
import { runtimeHandleActivity } from "./runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "./runtime-spawn-context.ts";
import { randomUUID } from "node:crypto";

export function scheduleRuntimeLiveness(
  input: RuntimeSpawnerContext["input"],
  runtimeProcess: RuntimeProcess | CloudRuntimeProcess,
  runtimeSessionId: string,
  binding: RuntimeBinding,
  scheduleBinding: RuntimeBinding,
  publishRuntimeEvent: RuntimeSpawnerContext["publishRuntimeEvent"],
): void {
  if (runtimeProcess.cloud) return;
  const run = async () => {
    await publishRuntimeEvent(
      "runtime_session_liveness_changed",
      {
        runtimeSessionId,
        liveness: "live",
        ...(runtimeProcess.pid !== globalThis.process.pid &&
        Number.isSafeInteger(runtimeProcess.pid) &&
        runtimeProcess.pid > 1
          ? { processGroupPid: runtimeProcess.pid }
          : {}),
      },
      randomUUID(),
      binding,
    );
  };
  if (input.runSettlement) input.runSettlement(run, scheduleBinding);
  else input.schedule(run, scheduleBinding);
}

export function activeRuntimeQueries(activeRuntimeHandles: Map<string, ActiveRuntime>) {
  return {
    activeRuntimeSessionIds: (): readonly string[] => [...activeRuntimeHandles.keys()],
    activeRuntimeCount: (): number => activeRuntimeHandles.size,
    isRuntimeActive: (runtimeSessionId: string) => activeRuntimeHandles.has(runtimeSessionId),
    runtimeHandleActivity: (runtimeSessionId: string) =>
      runtimeHandleActivity(activeRuntimeHandles.get(runtimeSessionId)),
    activeDispatchId: (runtimeSessionId: string): string | null =>
      activeRuntimeHandles.get(runtimeSessionId)?.dispatchId ?? null,
    activeRuntimeForSelector: (
      selector: { readonly dispatchId: string } | { readonly runtimeSessionId: string },
    ): { readonly runtimeSessionId: string; readonly dispatchId: string } | null => {
      if ("runtimeSessionId" in selector) {
        const active = activeRuntimeHandles.get(selector.runtimeSessionId);
        return active ? { runtimeSessionId: active.runtimeSessionId, dispatchId: active.dispatchId } : null;
      }
      for (const active of activeRuntimeHandles.values()) {
        if (active.dispatchId === selector.dispatchId)
          return { runtimeSessionId: active.runtimeSessionId, dispatchId: active.dispatchId };
      }
      return null;
    },
  };
}

export function pendingSteerReceiptFlusher(
  context: RuntimeSpawnerContext,
  activeRuntimeHandles: Map<string, ActiveRuntime>,
) {
  return async (defaultBinding?: RuntimeBinding): Promise<void> => {
    const { flushAllPendingSteerReceipts } = await import("./runtime-spawn-active.ts");
    await flushAllPendingSteerReceipts(context, (id) => activeRuntimeHandles.get(id)?.binding, defaultBinding);
  };
}

export function runtimeSpawnerCloser<CloseResult>(input: {
  readonly abort: AbortController;
  readonly closeTaskThreads: () => Promise<void> | undefined;
  readonly closeModelSlotQueue: () => void;
  readonly closeRuntimes: () => Promise<CloseResult>;
  readonly markClosed: () => void;
  readonly unregisterTaskThreadObserver?: () => void;
}): () => Promise<CloseResult> {
  return async () => {
    input.markClosed();
    input.abort.abort(new DOMException("Runtime spawner closed.", "AbortError"));
    input.unregisterTaskThreadObserver?.();
    await input.closeTaskThreads();
    input.closeModelSlotQueue();
    return input.closeRuntimes();
  };
}
