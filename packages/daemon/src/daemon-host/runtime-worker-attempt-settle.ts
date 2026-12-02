import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { terminateRuntimeProcess } from "../runtime-engine/runtime-process-signals.ts";
import { establishWindowsProcessGroup, observeWindowsProcessGroup } from "./runtime/windows-process-group-port.ts";

export interface AttemptSettlementController {
  /** Signal that the provider emitted its terminal turn frame (e.g. Codex turn.completed / turn.failed). */
  noteTurnTerminal(outcome: "completed" | "failed"): void;
  /** Reap the attempt's process tree (per-attempt Windows JobObject when attached, plus direct child tree). */
  reapTree(): void;
  /** Resolves on clean stdio close, or after bounded post-exit / post-turn grace reaping. */
  readonly settled: Promise<[number | null, NodeJS.Signals | null]>;
}

async function attachWindowsAttemptJob(
  pid: number,
): Promise<{ readonly ok: true; readonly containmentId: string } | { readonly ok: false }> {
  try {
    const containmentId = await establishWindowsProcessGroup({
      pid,
      baseName: `HarnessAttempt-${randomUUID()}`,
    });
    return { ok: true, containmentId };
  } catch {
    return { ok: false };
  }
}

function stopWindowsAttemptJob(containmentId: string): boolean {
  try {
    observeWindowsProcessGroup(containmentId, true);
    return true;
  } catch {
    return false;
  }
}

async function waitGraceWindow(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { ref: false, signal });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return false;
    throw error;
  }
}

/**
 * Supervises one spawned provider attempt so a lingering grandchild holding inherited stdout/stderr
 * pipes open after child exit or terminal turn completion cannot block `child.once("close")`
 * forever and hold the instance concurrency slot indefinitely.
 *
 * Normal exits that close stdio within the grace window settle untouched; post-turn disk flushes
 * complete during the post-turn grace window before any reaping runs.
 */
export function superviseProviderAttempt(
  child: ChildProcess,
  options: {
    readonly isTerminationRequested: () => boolean;
    readonly postExitDrainGraceMs?: number;
    readonly postTurnExitGraceMs?: number;
  },
): AttemptSettlementController {
  const postExitDrainGraceMs =
    options.postExitDrainGraceMs ?? daemonRuntimePolicy.defaultValue.process.terminationGraceMs;
  const postTurnExitGraceMs = options.postTurnExitGraceMs ?? daemonRuntimePolicy.defaultValue.terminal.ptyExitDrainMs;
  let settled = false,
    reaped = false,
    childExited = false,
    observedExitCode: number | null = null,
    observedExitSignal: NodeJS.Signals | null = null,
    turnTerminal: "completed" | "failed" | null = null,
    attemptContainmentId: string | null = null,
    postExitAbort: AbortController | undefined,
    postTurnAbort: AbortController | undefined,
    resolveSettled!: (value: [number | null, NodeJS.Signals | null]) => void;

  // On Windows, place the provider child in a nested per-attempt JobObject (KILL_ON_JOB_CLOSE)
  // inside the worker host's outer job. Terminating the attempt job reaps detached grandchildren
  // even after an intermediate wrapper/provider process exits, without killing the worker host.
  if (process.platform === "win32" && child.pid !== undefined && Number.isSafeInteger(child.pid) && child.pid > 1) {
    void attachWindowsAttemptJob(child.pid).then((attached) => {
      if (!attached.ok) return;
      attemptContainmentId = attached.containmentId;
      if (reaped) stopWindowsAttemptJob(attached.containmentId);
    });
  }

  const cancelGraceWaits = (): void => {
    postExitAbort?.abort();
    postExitAbort = undefined;
    postTurnAbort?.abort();
    postTurnAbort = undefined;
  };

  const reapTree = (): void => {
    reaped = true;
    if (attemptContainmentId !== null) stopWindowsAttemptJob(attemptContainmentId);
    if (!childExited) terminateRuntimeProcess(child);
  };

  const dropLingeringStdio = (): void => {
    if (child.stdout && !child.stdout.destroyed) child.stdout.destroy();
    if (child.stderr && !child.stderr.destroyed) child.stderr.destroy();
  };

  const finishAttempt = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    settled = true;
    cancelGraceWaits();
    resolveSettled([code, signal]);
  };

  const settledPromise = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    resolveSettled = resolve;
  });

  child.once("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
    finishAttempt(code, closeSignal);
  });

  child.once("exit", (code: number | null, exitSignal: NodeJS.Signals | null) => {
    childExited = true;
    observedExitCode = code;
    observedExitSignal = exitSignal;
    postTurnAbort?.abort();
    postTurnAbort = undefined;
    if (settled) return;
    const controller = new AbortController();
    postExitAbort = controller;
    void waitGraceWindow(postExitDrainGraceMs, controller.signal).then((elapsed) => {
      if (!elapsed || settled) return;
      reapTree();
      dropLingeringStdio();
      finishAttempt(observedExitCode, observedExitSignal);
    });
  });

  const noteTurnTerminal = (outcome: "completed" | "failed"): void => {
    turnTerminal = outcome;
    if (settled || childExited || postTurnAbort !== undefined) return;
    const controller = new AbortController();
    postTurnAbort = controller;
    void waitGraceWindow(postTurnExitGraceMs, controller.signal).then((elapsed) => {
      if (!elapsed || settled) return;
      reapTree();
      dropLingeringStdio();
      if (options.isTerminationRequested()) {
        finishAttempt(observedExitCode, observedExitSignal ?? "SIGTERM");
        return;
      }
      if (childExited) {
        finishAttempt(observedExitCode, observedExitSignal);
        return;
      }
      finishAttempt(turnTerminal === "failed" ? 1 : 0, null);
    });
  };

  return {
    noteTurnTerminal,
    reapTree,
    settled: settledPromise,
  };
}
