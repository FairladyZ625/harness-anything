import { AsyncResource } from "node:async_hooks";
import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";
import { Worker } from "node:worker_threads";
import { runtimeErrorCode, runtimeErrorMessage } from "./runtime-spawn-errors.ts";
import type { WorkspaceMonitorObservation } from "./runtime-workspace-monitor.ts";

export type WorkspaceMonitorHostMessage =
  | {
      readonly kind: "open";
      readonly id: number;
      readonly rootDir: string;
      readonly cwd: string;
      readonly lastActivity: SharedArrayBuffer;
    }
  | { readonly kind: "close"; readonly id: number }
  | { readonly kind: "shutdown" };

export type WorkspaceMonitorWorkerMessage =
  | { readonly kind: "ready"; readonly id: number }
  | { readonly kind: "observation"; readonly id: number; readonly record: WorkspaceMonitorObservation }
  | { readonly kind: "closed"; readonly id: number };

const mapDelete = Map.prototype.delete;

interface SharedMonitorEntry {
  readonly id: number;
  readonly append: (record: WorkspaceMonitorObservation) => void;
  readonly resolveReady: () => void;
  readonly resolveClosed: () => void;
  lastRecordedAt: number;
  terminal: boolean;
  closing: boolean;
  closedOnWorker: boolean;
}

interface SharedWorkerHost {
  readonly monitors: Map<number, SharedMonitorEntry>;
  readonly postMessage: (message: WorkspaceMonitorHostMessage) => void;
  readonly isExited: () => boolean;
  readonly shutdownPromise: () => Promise<void> | null;
  readonly forceTerminate: () => Promise<void>;
}

let sharedHost: SharedWorkerHost | null = null;
let nextMonitorId = 1;
const monitorHostAsyncScope = new AsyncResource("runtime-workspace-monitor-host");

async function waitWithGrace(promise: Promise<void>): Promise<"done" | "timeout"> {
  let graceTimer: NodeJS.Timeout | null = null;
  const grace = new Promise<"timeout">((resolve) => {
    graceTimer = setTimeout(() => resolve("timeout"), 2_000);
    graceTimer.unref();
  });
  try {
    return await Promise.race([promise.then(() => "done" as const), grace]);
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
  }
}

function createSharedWorkerHost(): SharedWorkerHost {
  const extension = import.meta.url.endsWith(".js") ? ".js" : ".ts",
    worker = new Worker(new URL(`./runtime-workspace-monitor-worker${extension}`, import.meta.url), {
      name: "workspace-monitor",
    });
  labelWorkerMemory(worker, "workspace-monitor");
  const monitors = new Map<number, SharedMonitorEntry>();
  let exited = false,
    resolveExit!: () => void,
    shutdownPromise: Promise<void> | null = null,
    terminatePromise: Promise<void> | null = null;
  const exit = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const detach = (): void => {
    if (sharedHost === host) sharedHost = null;
  };
  const forceTerminate = (): Promise<void> => {
    detach();
    if (terminatePromise) return terminatePromise;
    terminatePromise = (async () => {
      if (!exited) {
        await worker.terminate();
        await exit;
      }
    })();
    return terminatePromise;
  };
  const shutdown = (): Promise<void> => {
    detach();
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (exited) return;
      worker.postMessage({ kind: "shutdown" } satisfies WorkspaceMonitorHostMessage);
      const outcome = await waitWithGrace(exit);
      if (outcome === "timeout" && !exited) await forceTerminate();
    })();
    return shutdownPromise;
  };
  const failActiveMonitors = (record: WorkspaceMonitorObservation, includeClosing: boolean): void => {
    detach();
    const active = [...monitors.values()];
    monitors.clear();
    for (const entry of active) {
      entry.closedOnWorker = true;
      entry.resolveReady();
      entry.resolveClosed();
    }
    for (const entry of active) {
      if (entry.terminal || (!includeClosing && entry.closing)) continue;
      entry.terminal = true;
      entry.append(record);
    }
  };
  worker.on("message", (message: WorkspaceMonitorWorkerMessage) => {
    const entry = monitors.get(message.id);
    if (!entry) return;
    if (message.kind === "ready") {
      entry.resolveReady();
      return;
    }
    if (message.kind === "closed") {
      entry.closedOnWorker = true;
      mapDelete.call(monitors, message.id);
      if (monitors.size === 0) void shutdown();
      entry.resolveReady();
      entry.resolveClosed();
      return;
    }
    const { record } = message;
    if (record.kind === "workspace_activity")
      entry.lastRecordedAt = Math.max(entry.lastRecordedAt, Date.parse(record.occurredAt));
    if (record.kind === "workspace_removed" || record.kind === "workspace_observation_failed") {
      entry.terminal = true;
      entry.closedOnWorker = true;
      mapDelete.call(monitors, message.id);
      if (monitors.size === 0) void shutdown();
      entry.resolveReady();
      entry.resolveClosed();
    }
    entry.append(record);
  });
  worker.on("error", (error) => {
    failActiveMonitors(
      {
        kind: "workspace_observation_failed",
        code: runtimeErrorCode(error),
        message: runtimeErrorMessage(error),
      },
      true,
    );
    if (!exited) void forceTerminate();
  });
  worker.on("exit", (code) => {
    exited = true;
    failActiveMonitors(
      {
        kind: "workspace_observation_failed",
        code: "workspace_monitor_exit",
        message: `Workspace monitor exited with code ${String(code)}.`,
      },
      false,
    );
    resolveExit();
  });
  worker.unref();
  const host: SharedWorkerHost = {
    monitors,
    postMessage: (message) => worker.postMessage(message),
    isExited: () => exited,
    shutdownPromise: () => terminatePromise ?? shutdownPromise,
    forceTerminate,
  };
  return host;
}

/** Run recursive filesystem callbacks away from the repository writer event loop on a shared Worker. */
export function openRuntimeWorkspaceMonitor(
  rootDir: string,
  cwd: string,
  append: (record: WorkspaceMonitorObservation) => void,
): { readonly ready: Promise<void>; readonly close: () => Promise<number | null> } {
  const lastActivity = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * 2)),
    host =
      sharedHost && !sharedHost.isExited()
        ? sharedHost
        : (sharedHost = monitorHostAsyncScope.runInAsyncScope(createSharedWorkerHost)),
    id = nextMonitorId++,
    boundAppend = AsyncResource.bind(append, "runtime-workspace-monitor-observation");
  let resolveReady!: () => void,
    resolveClosed!: () => void,
    closePromise: Promise<number | null> | null = null;
  const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    }),
    closedAck = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    }),
    entry: SharedMonitorEntry = {
      id,
      append: boundAppend,
      resolveReady,
      resolveClosed,
      lastRecordedAt: -Infinity,
      terminal: false,
      closing: false,
      closedOnWorker: false,
    };
  host.monitors.set(id, entry);
  host.postMessage({ kind: "open", id, rootDir, cwd, lastActivity: lastActivity.buffer });
  return {
    ready,
    close: () => {
      if (closePromise) return closePromise;
      entry.closing = true;
      closePromise = (async () => {
        if (!entry.closedOnWorker && !host.isExited()) {
          host.postMessage({ kind: "close", id });
          const outcome = await waitWithGrace(closedAck);
          if (outcome === "timeout" && !entry.closedOnWorker && !host.isExited()) {
            await host.forceTerminate();
          }
        }
        const pendingShutdown = host.shutdownPromise();
        if (pendingShutdown) await pendingShutdown;
        const observedAt = Number(Atomics.load(lastActivity, 0));
        return Atomics.load(lastActivity, 1) === 0n && observedAt > entry.lastRecordedAt && observedAt > 0
          ? observedAt
          : null;
      })();
      return closePromise;
    },
  };
}
