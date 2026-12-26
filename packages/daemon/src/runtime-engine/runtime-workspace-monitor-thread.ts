import { AsyncResource } from "node:async_hooks";
import { Worker } from "node:worker_threads";
import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";
import { runtimeErrorMessage } from "./runtime-spawn-errors.ts";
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
const setDelete = Set.prototype.delete;
const REBUILD_BACKOFF_MS = [10, 50, 150] as const;
const WORKER_STABLE_RESET_MS = 30_000;
const DEGRADED_COOLDOWN_MS = 60_000;

interface SharedMonitorEntry {
  readonly id: number;
  readonly rootDir: string;
  readonly cwd: string;
  readonly lastActivityBuffer: SharedArrayBuffer;
  readonly append: (record: WorkspaceMonitorObservation) => void;
  readonly resolveReady: () => void;
  readonly resolveClosed: () => void;
  lastRecordedAt: number;
  terminal: boolean;
  closing: boolean;
  closedOnWorker: boolean;
  degraded: boolean;
  host: SharedWorkerHost | null;
}

interface SharedWorkerHost {
  readonly monitors: Map<number, SharedMonitorEntry>;
  readonly postMessage: (message: WorkspaceMonitorHostMessage) => void;
  readonly isExited: () => boolean;
  readonly shutdownPromise: () => Promise<void> | null;
  readonly detachTimedOutMonitor: (entry: SharedMonitorEntry) => void;
}

interface PendingRecovery {
  readonly entries: Map<number, SharedMonitorEntry>;
  timer: NodeJS.Timeout | null;
}

let sharedHost: SharedWorkerHost | null = null;
let pendingRecovery: PendingRecovery | null = null;
const degradedMonitors = new Set<SharedMonitorEntry>();
let consecutiveCrashes = 0;
let degradedUntilMs = 0;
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

function resetRecoveryStateIfIdle(): void {
  if (sharedHost === null && pendingRecovery === null && degradedMonitors.size === 0) {
    consecutiveCrashes = 0;
    degradedUntilMs = 0;
  }
}

function attachEntryToHost(host: SharedWorkerHost, entry: SharedMonitorEntry): void {
  entry.host = host;
  entry.closedOnWorker = false;
  entry.degraded = false;
  host.monitors.set(entry.id, entry);
  host.postMessage({
    kind: "open",
    id: entry.id,
    rootDir: entry.rootDir,
    cwd: entry.cwd,
    lastActivity: entry.lastActivityBuffer,
  });
}

function degradeEntries(entries: readonly SharedMonitorEntry[], detail: string, warn: boolean): void {
  const active = entries.filter((entry) => !entry.closing && !entry.terminal);
  if (active.length === 0) {
    resetRecoveryStateIfIdle();
    return;
  }
  degradedUntilMs = Date.now() + DEGRADED_COOLDOWN_MS;
  for (const entry of active) {
    entry.degraded = true;
    entry.closedOnWorker = true;
    entry.host = null;
    degradedMonitors.add(entry);
    entry.resolveReady();
    entry.resolveClosed();
  }
  if (warn) {
    process.emitWarning(
      `Shared workspace monitor degraded after ${String(consecutiveCrashes)} consecutive Worker failures (${detail}); keeping ${String(active.length)} active runtime(s) alive without workspace observation.`,
      { code: "WORKSPACE_MONITOR_DEGRADED" },
    );
  }
}

function spawnSharedHost():
  | { readonly ok: true; readonly host: SharedWorkerHost }
  | { readonly ok: false; readonly error: unknown } {
  try {
    const host = monitorHostAsyncScope.runInAsyncScope(createSharedWorkerHost);
    sharedHost = host;
    return { ok: true, host };
  } catch (error) {
    return { ok: false, error };
  }
}

function scheduleRecovery(entries: readonly SharedMonitorEntry[], detail: string): void {
  const active = entries.filter((entry) => !entry.closing && !entry.terminal);
  if (active.length === 0) {
    resetRecoveryStateIfIdle();
    return;
  }
  consecutiveCrashes += 1;
  if (consecutiveCrashes > REBUILD_BACKOFF_MS.length) {
    const all = pendingRecovery ? [...pendingRecovery.entries.values(), ...active] : active;
    if (pendingRecovery) {
      if (pendingRecovery.timer) clearTimeout(pendingRecovery.timer);
      pendingRecovery = null;
    }
    degradeEntries(all, detail, true);
    return;
  }
  const delayMs = REBUILD_BACKOFF_MS[consecutiveCrashes - 1]!;
  if (!pendingRecovery) {
    pendingRecovery = { entries: new Map(), timer: null };
  }
  for (const entry of active) {
    entry.host = null;
    pendingRecovery.entries.set(entry.id, entry);
  }
  if (pendingRecovery.timer) clearTimeout(pendingRecovery.timer);
  const recovery = pendingRecovery;
  recovery.timer = setTimeout(() => {
    if (pendingRecovery !== recovery) return;
    pendingRecovery = null;
    recovery.timer = null;
    const toAttach = [...recovery.entries.values()].filter((entry) => !entry.closing && !entry.terminal);
    recovery.entries.clear();
    if (toAttach.length === 0) {
      resetRecoveryStateIfIdle();
      return;
    }
    const hostResult =
      sharedHost && !sharedHost.isExited() ? { ok: true as const, host: sharedHost } : spawnSharedHost();
    if (!hostResult.ok) {
      scheduleRecovery(toAttach, runtimeErrorMessage(hostResult.error));
      return;
    }
    for (const entry of toAttach) attachEntryToHost(hostResult.host, entry);
  }, delayMs);
  recovery.timer.unref();
}

function createSharedWorkerHost(): SharedWorkerHost {
  const extension = import.meta.url.endsWith(".js") ? ".js" : ".ts",
    worker = new Worker(new URL(`./runtime-workspace-monitor-worker${extension}`, import.meta.url), {
      name: "workspace-monitor",
    });
  labelWorkerMemory(worker, "workspace-monitor");
  const monitors = new Map<number, SharedMonitorEntry>();
  let exited = false,
    expectedShutdown = false,
    handledFailure = false,
    resolveExit!: () => void,
    shutdownPromise: Promise<void> | null = null,
    terminatePromise: Promise<void> | null = null,
    stableTimer: NodeJS.Timeout | null =
      consecutiveCrashes > 0
        ? setTimeout(() => {
            stableTimer = null;
            if (!exited && !handledFailure && !expectedShutdown) {
              consecutiveCrashes = 0;
              degradedUntilMs = 0;
            }
          }, WORKER_STABLE_RESET_MS)
        : null;
  stableTimer?.unref();
  const clearStableTimer = (): void => {
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }
  };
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
    expectedShutdown = true;
    clearStableTimer();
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
  const detachTimedOutMonitor = (entry: SharedMonitorEntry): void => {
    if (entry.closedOnWorker) return;
    entry.closedOnWorker = true;
    mapDelete.call(monitors, entry.id);
    entry.resolveReady();
    entry.resolveClosed();
    if (monitors.size === 0) void shutdown();
  };
  const handleUnexpectedFailure = (detail: string): void => {
    if (handledFailure) return;
    handledFailure = true;
    clearStableTimer();
    detach();
    const drained = [...monitors.values()];
    monitors.clear();
    const activeToRecover: SharedMonitorEntry[] = [];
    for (const entry of drained) {
      entry.host = null;
      if (entry.closing || entry.terminal) {
        entry.closedOnWorker = true;
        entry.resolveReady();
        entry.resolveClosed();
      } else {
        activeToRecover.push(entry);
      }
    }
    if (activeToRecover.length > 0) scheduleRecovery(activeToRecover, detail);
    else resetRecoveryStateIfIdle();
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
    handleUnexpectedFailure(runtimeErrorMessage(error));
    if (!exited) void forceTerminate();
  });
  worker.on("exit", (code) => {
    exited = true;
    clearStableTimer();
    if (!expectedShutdown) {
      handleUnexpectedFailure(`Workspace monitor exited with code ${String(code)}.`);
    } else if (code === 0) {
      resetRecoveryStateIfIdle();
    }
    resolveExit();
  });
  worker.unref();
  const host: SharedWorkerHost = {
    monitors,
    postMessage: (message) => worker.postMessage(message),
    isExited: () => exited,
    shutdownPromise: () => shutdownPromise,
    detachTimedOutMonitor,
  };
  return host;
}

/** Run recursive filesystem callbacks away from the repository writer event loop on a shared Worker. */
export function openRuntimeWorkspaceMonitor(
  rootDir: string,
  cwd: string,
  append: (record: WorkspaceMonitorObservation) => void,
): { readonly ready: Promise<void>; readonly close: () => Promise<number | null> } {
  const lastActivityBuffer = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * 2),
    lastActivity = new BigInt64Array(lastActivityBuffer),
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
      rootDir,
      cwd,
      lastActivityBuffer,
      append: boundAppend,
      resolveReady,
      resolveClosed,
      lastRecordedAt: -Infinity,
      terminal: false,
      closing: false,
      closedOnWorker: false,
      degraded: false,
      host: null,
    };
  if (degradedMonitors.size > 0 && Date.now() < degradedUntilMs) {
    degradeEntries([entry], "shared workspace monitor is degraded", false);
  } else if (pendingRecovery) {
    pendingRecovery.entries.set(id, entry);
  } else {
    if (degradedMonitors.size === 0 && degradedUntilMs > 0 && Date.now() >= degradedUntilMs) {
      consecutiveCrashes = 0;
      degradedUntilMs = 0;
    }
    const hostResult =
      sharedHost && !sharedHost.isExited() ? { ok: true as const, host: sharedHost } : spawnSharedHost();
    if (hostResult.ok) attachEntryToHost(hostResult.host, entry);
    else scheduleRecovery([entry], runtimeErrorMessage(hostResult.error));
  }
  return {
    ready,
    close: () => {
      if (closePromise) return closePromise;
      entry.closing = true;
      closePromise = (async () => {
        if (entry.degraded) {
          setDelete.call(degradedMonitors, entry);
          resetRecoveryStateIfIdle();
        } else if (pendingRecovery && pendingRecovery.entries.has(id)) {
          mapDelete.call(pendingRecovery.entries, id);
          entry.closedOnWorker = true;
          entry.resolveReady();
          entry.resolveClosed();
          if (pendingRecovery.entries.size === 0) {
            if (pendingRecovery.timer) clearTimeout(pendingRecovery.timer);
            pendingRecovery = null;
            resetRecoveryStateIfIdle();
          }
        } else {
          const currentHost = entry.host;
          if (!entry.closedOnWorker && currentHost && !currentHost.isExited()) {
            currentHost.postMessage({ kind: "close", id });
            const outcome = await waitWithGrace(closedAck);
            if (
              outcome === "timeout" &&
              !entry.closedOnWorker &&
              entry.host === currentHost &&
              !currentHost.isExited()
            ) {
              currentHost.detachTimedOutMonitor(entry);
            }
          }
          const pendingShutdown = currentHost?.shutdownPromise();
          if (pendingShutdown) await pendingShutdown;
        }
        const observedAt = Number(Atomics.load(lastActivity, 0));
        return Atomics.load(lastActivity, 1) === 0n && observedAt > entry.lastRecordedAt && observedAt > 0
          ? observedAt
          : null;
      })();
      return closePromise;
    },
  };
}
