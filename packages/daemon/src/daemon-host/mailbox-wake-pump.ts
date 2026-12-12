import { setTimeout as delay } from "node:timers/promises";
import { consumeKnownError } from "@harness-anything/kernel";

export interface MailboxWakePumpEntry {
  readonly key: string;
  readonly inboxId: string;
  readonly startedAt: string;
  readonly controller: AbortController;
  state: "starting" | "active" | "retrying";
  lastCheckedAt: string | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  readonly nudge: (options?: { readonly resetCursor?: boolean }) => void;
}

export interface MailboxWakeIterationContext {
  readonly signal: AbortSignal;
  readonly entry: MailboxWakePumpEntry;
  readonly consumeResetCursor: () => boolean;
  readonly sleepInterruptible: (ms: number) => Promise<"elapsed" | "nudged">;
  readonly waitUntilInFlightDrained: () => Promise<void>;
  readonly registerEventAbort: (controller: AbortController | null) => void;
}

export type MailboxWakeIterationResult = "continue" | "stop";

/**
 * Generalized Mailbox Wake Pump shared by both `person:<personId>` (Resident CEO)
 * and `task:<taskId>` (Task-Scoped Persistent Commander Thread).
 *
 * Enforces the core invariants:
 * - At most 1 active wake/turn per mailbox key (`runSingleFlight` + `waitForInFlight`).
 * - Event-driven interruptible wakeups (`nudge`) with clean retry backoff and abort lifecycle.
 * - Zero busy polling when parked on an event wait or bounded TTL timer.
 */
export function createMailboxWakePump(options: {
  readonly closeSignal: AbortSignal;
  readonly isClosing?: () => boolean;
  readonly now: () => string;
  readonly retryDelayMs?: number;
  readonly errorCode?: (error: unknown) => string;
  readonly errorMessage?: (error: unknown) => string;
}) {
  const retryDelayMs = Math.max(10, options.retryDelayMs ?? 5_000);
  const watchers = new Map<string, MailboxWakePumpEntry>();
  const inFlightCounts = new Map<string, number>();
  const inFlightWaiters = new Map<string, (() => void)[]>();
  let trackedTasks: Promise<void>[] = [];

  const trackTask = (task: Promise<void>): void => {
    trackedTasks.push(task);
    const clear = () => {
      trackedTasks = trackedTasks.filter((candidate) => candidate !== task);
    };
    void task.then(clear, clear);
  };

  const isClosed = (): boolean => options.closeSignal.aborted || options.isClosing?.() === true;

  options.closeSignal.addEventListener(
    "abort",
    () => {
      for (const watcher of watchers.values()) watcher.controller.abort();
      watchers.clear();
    },
    { once: true },
  );

  const inFlightCount = (key: string): number => inFlightCounts.get(key) ?? 0;

  const waitForInFlight = (key: string): Promise<void> => {
    if (inFlightCount(key) === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = inFlightWaiters.get(key) ?? [];
      list.push(resolve);
      inFlightWaiters.set(key, list);
    });
  };

  const runSingleFlight = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    inFlightCounts.set(key, inFlightCount(key) + 1);
    try {
      return await work();
    } finally {
      const remaining = Math.max(0, inFlightCount(key) - 1);
      if (remaining === 0) {
        inFlightCounts.delete(key);
        const waiters = inFlightWaiters.get(key);
        if (waiters && waiters.length > 0) {
          inFlightWaiters.delete(key);
          for (const resolve of waiters) resolve();
        }
      } else {
        inFlightCounts.set(key, remaining);
      }
    }
  };

  const startWatcher = (input: {
    readonly key: string;
    readonly inboxId: string;
    readonly onIteration: (ctx: MailboxWakeIterationContext) => Promise<MailboxWakeIterationResult>;
    readonly onRetryReset?: () => void;
    readonly onStopped?: () => void;
  }): MailboxWakePumpEntry | null => {
    watchers.get(input.key)?.controller.abort();
    if (isClosed()) return null;
    const controller = new AbortController();
    const { signal } = controller;
    let activeSleepWake: AbortController | null = null;
    let activeEventWaitWake: AbortController | null = null;
    let pendingNudge = false;
    let resetCursorRequested = false;

    const entry: MailboxWakePumpEntry = {
      key: input.key,
      inboxId: input.inboxId,
      startedAt: options.now(),
      controller,
      state: "starting",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastErrorAt: null,
      nudge: (nudgeOptions) => {
        if (signal.aborted) return;
        pendingNudge = true;
        if (nudgeOptions?.resetCursor) resetCursorRequested = true;
        activeSleepWake?.abort();
        if (nudgeOptions?.resetCursor) activeEventWaitWake?.abort();
      },
    };
    watchers.set(input.key, entry);

    const sleepInterruptible = async (ms: number): Promise<"elapsed" | "nudged"> => {
      if (signal.aborted) signal.throwIfAborted();
      if (pendingNudge) {
        pendingNudge = false;
        return "nudged";
      }
      const wake = new AbortController();
      activeSleepWake = wake;
      const combined = AbortSignal.any([signal, wake.signal]);
      const [settled] = await Promise.allSettled([delay(Math.max(1, ms), undefined, { signal: combined, ref: false })]);
      if (activeSleepWake === wake) activeSleepWake = null;
      if (settled.status === "fulfilled") return "elapsed";
      if (signal.aborted) throw settled.reason;
      if (wake.signal.aborted) {
        pendingNudge = false;
        return "nudged";
      }
      throw settled.reason;
    };

    const iterationContext: MailboxWakeIterationContext = {
      signal,
      entry,
      consumeResetCursor: () => {
        const value = resetCursorRequested;
        resetCursorRequested = false;
        return value;
      },
      sleepInterruptible,
      waitUntilInFlightDrained: async () => {
        if (inFlightCount(input.key) === 0) return;
        await Promise.race([
          waitForInFlight(input.key),
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
      },
      registerEventAbort: (eventController) => {
        activeEventWaitWake = eventController;
      },
    };

    const runLoop = async (): Promise<void> => {
      while (!signal.aborted && !isClosed()) {
        pendingNudge = false;
        const [settled] = await Promise.allSettled([input.onIteration(iterationContext)]);
        if (settled.status === "fulfilled") {
          if (settled.value === "stop") return;
          continue;
        }
        if (signal.aborted || isClosed()) return;
        input.onRetryReset?.();
        entry.state = "retrying";
        entry.consecutiveFailures += 1;
        entry.lastErrorCode = options.errorCode?.(settled.reason) || "mailbox_wake_pump_error";
        entry.lastErrorMessage =
          options.errorMessage?.(settled.reason) ??
          (settled.reason instanceof Error ? settled.reason.message : String(settled.reason));
        entry.lastErrorAt = options.now();
        const [slept] = await Promise.allSettled([sleepInterruptible(retryDelayMs)]);
        if (slept.status === "rejected") {
          if (signal.aborted || isClosed()) return;
          throw slept.reason;
        }
      }
    };

    trackTask(
      runLoop()
        .catch(consumeKnownError)
        .finally(() => {
          if (watchers.get(input.key) === entry) watchers.delete(input.key);
          input.onStopped?.();
        }),
    );

    return entry;
  };

  const stopWatcher = (key: string): void => {
    const entry = watchers.get(key);
    if (!entry) return;
    entry.controller.abort();
    watchers.delete(key);
  };

  const nudgeWatcher = (key: string, nudgeOptions?: { readonly resetCursor?: boolean }): boolean => {
    const entry = watchers.get(key);
    if (!entry || entry.controller.signal.aborted) return false;
    entry.nudge(nudgeOptions);
    return true;
  };

  const getWatcher = (key: string): MailboxWakePumpEntry | undefined => watchers.get(key);

  const listWatchers = (): readonly MailboxWakePumpEntry[] => [...watchers.values()];

  const hasWatchers = (): boolean => watchers.size > 0;

  const closeAll = async (): Promise<void> => {
    for (const watcher of watchers.values()) watcher.controller.abort();
    watchers.clear();
    while (trackedTasks.length > 0) {
      await Promise.allSettled([...trackedTasks]);
    }
  };

  return {
    startWatcher,
    stopWatcher,
    nudgeWatcher,
    getWatcher,
    listWatchers,
    hasWatchers,
    inFlightCount,
    waitForInFlight,
    runSingleFlight,
    trackTask,
    closeAll,
  };
}

export type MailboxWakePump = ReturnType<typeof createMailboxWakePump>;
