import { parentPort } from "node:worker_threads";
import { runtimeErrorCode, runtimeErrorMessage } from "./runtime-spawn-errors.ts";
import { observeRuntimeWorkspace, type WorkspaceMonitorObservation } from "./runtime-workspace-monitor.ts";
import type { WorkspaceMonitorHostMessage, WorkspaceMonitorWorkerMessage } from "./runtime-workspace-monitor-thread.ts";

const mapDelete = Map.prototype.delete;
const port = parentPort!;
const monitors = new Map<number, () => void>();

// Individual watchers are unrefed; the port owns this shared thread until host-directed shutdown.
port.ref();

function post(message: WorkspaceMonitorWorkerMessage): void {
  port.postMessage(message);
}

function startObservation(
  rootDir: string,
  cwd: string,
  onRecord: (record: WorkspaceMonitorObservation) => void,
  onActivity: (occurredAt: number) => void,
): { readonly ok: true; readonly handle: { close: () => void } } | { readonly ok: false; readonly error: unknown } {
  try {
    return { ok: true, handle: observeRuntimeWorkspace(rootDir, cwd, onRecord, onActivity) };
  } catch (error) {
    return { ok: false, error };
  }
}

port.on("message", (message: WorkspaceMonitorHostMessage) => {
  if (message.kind === "shutdown") {
    for (const closeMonitor of monitors.values()) closeMonitor();
    monitors.clear();
    port.close();
    return;
  }
  if (message.kind === "close") {
    const closeMonitor = monitors.get(message.id);
    if (closeMonitor) {
      mapDelete.call(monitors, message.id);
      closeMonitor();
    }
    post({ kind: "closed", id: message.id });
    return;
  }
  if (message.kind !== "open") return;
  const lastActivity = new BigInt64Array(message.lastActivity);
  let terminal = false;
  const opened = startObservation(
    message.rootDir,
    message.cwd,
    (record) => {
      if (terminal) return;
      if (record.kind === "workspace_removed" || record.kind === "workspace_observation_failed") {
        terminal = true;
        Atomics.store(lastActivity, 1, 1n);
        mapDelete.call(monitors, message.id);
      }
      post({ kind: "observation", id: message.id, record });
    },
    (occurredAt) => {
      if (terminal) return;
      const next = BigInt(occurredAt);
      let current = Atomics.load(lastActivity, 0);
      while (next > current) {
        const observed = Atomics.compareExchange(lastActivity, 0, current, next);
        if (observed === current) break;
        current = observed;
      }
    },
  );
  if (!opened.ok) {
    if (!terminal) {
      terminal = true;
      Atomics.store(lastActivity, 1, 1n);
      post({
        kind: "observation",
        id: message.id,
        record: {
          kind: "workspace_observation_failed",
          code: runtimeErrorCode(opened.error),
          message: runtimeErrorMessage(opened.error),
        },
      });
    }
    return;
  }
  if (!terminal) {
    monitors.set(message.id, () => {
      try {
        opened.handle.close();
      } finally {
        terminal = true;
      }
    });
    post({ kind: "ready", id: message.id });
  }
});
