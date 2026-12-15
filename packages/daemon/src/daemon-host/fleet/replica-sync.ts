import { randomUUID } from "node:crypto";
import { consumeKnownError } from "@harness-anything/kernel";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { CenterMovedDetails } from "@harness-anything/storage";
import { runDaemonRetry } from "../daemon-retry.ts";
import {
  createReplicaConfirmRoundProgress,
  deterministicReplicaConfirmFailure,
  type ReplicaConfirmRoundProgress,
} from "../runtime-recovery-watch.ts";
import { runFleetReplicaStream, type FleetReplicaStreamOptions } from "./peer.ts";
import { readReplicaGeneration, replicaQuarantinePresent } from "../../fleet-sync/fleet/replica-generation.ts";
import { recordReplicaHealth, replicaFailure } from "../../fleet-sync/fleet/replica-health.ts";
import {
  isDeterministicReplicaFailure,
  isUnreachableCenterError,
  replicaRetryDelay,
  stagedRepointRefusalCode,
} from "../../fleet-sync/fleet/replica-retry.ts";
const DEFAULT_CONFIRM_TIMEOUT_MS = daemonProtocolFleetPolicy.defaultValue.fleet.replicationIdleTimeoutMs;
export interface ReplicaSyncOptions extends Omit<FleetReplicaStreamOptions, "onApplied" | "resumeOnly"> {
  readonly resumeOnly?: boolean | (() => boolean | undefined);
  /** True only while validating a staged repoint target before committing fleet-edge.json. */
  readonly stagedRepointProbe?: boolean | (() => boolean);
  readonly signal?: AbortSignal;
  /** Daemon lifetime ends confirmation work even when an edge stream is being drained. */
  readonly shutdownSignal?: AbortSignal;
  /**
   * Runs after acknowledged positions, outside the receiver: confirmations coalesce into at most one
   * run in flight plus one queued. The receiver never waits for it, so work that itself waits for a
   * later replicated commit cannot block the stream that applies that commit.
   * Stopping the sync joins the active confirmation after withdrawing its sequence waiters.
   */
  readonly onConfirmed?: (
    changedPaths?: readonly string[],
    signal?: AbortSignal,
    meta?: {
      readonly heartbeatOnly: boolean;
      readonly samePosition?: boolean;
      readonly progress?: ReplicaConfirmRoundProgress;
    },
  ) => void | Promise<void>;
  readonly onConfirmedFailure?: (error: unknown) => void;
  readonly onFailure?: (error: unknown) => void;
  readonly onCenterMoved?: (details: CenterMovedDetails) => void;
  readonly onCenterUnreachable?: (error: unknown, consecutiveFailures: number) => void | Promise<unknown>;
  readonly onReplicaHealthChange?: () => void;
  readonly confirmTimeoutMs?: number;
}
type Waiter = { readonly sequence: number; readonly resolve: () => void; readonly reject: (error: unknown) => void };
type RevisionWaiter = {
  readonly revision: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};
type ReadyWaiter = { readonly resolve: (ready: boolean) => void; readonly reject: (error: unknown) => void };
const waiters = new Map<string, Set<Waiter>>();
const revisionWaiters = new Map<string, Set<RevisionWaiter>>();
const readyWaiters = new Map<string, Set<ReadyWaiter>>();
/** Running streams by key; `down` holds the last failure until the next connection attempt. */
type StreamState = {
  down: unknown;
  handedOff: boolean;
  connection: AbortController;
  superseded: AbortController;
  wakeBackoff: (() => void) | null;
  nudgedSequence: number;
  nudgedRevision: number;
};
const streams = new Map<string, StreamState>();
const syncKey = (options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">): string =>
  `${options.viewRoot}\u0000${options.repoId}\u0000${options.nodeId}`;

/** Wakes resident streams parked in reconnect backoff after explicit re-login or edge sync admission. */
export function wakeFleetReplicaSync(options?: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">): void {
  if (options) {
    const stream = streams.get(syncKey(options));
    if (stream && !stream.handedOff) {
      stream.down = null;
      stream.nudgedSequence = -1;
      stream.nudgedRevision = -1;
      stream.wakeBackoff?.();
    }
    return;
  }
  for (const stream of streams.values()) {
    if (!stream.handedOff && stream.wakeBackoff !== null) {
      stream.down = null;
      stream.nudgedSequence = -1;
      stream.nudgedRevision = -1;
      stream.wakeBackoff();
    }
  }
}

function nudgeSleepingStreamForSequence(stream: StreamState, sequence: number): void {
  if (stream.wakeBackoff !== null && sequence > stream.nudgedSequence) {
    stream.nudgedSequence = sequence;
    stream.down = null;
    stream.wakeBackoff();
  }
}

function nudgeSleepingStreamForRevision(stream: StreamState, revision: number): void {
  if (stream.wakeBackoff !== null && revision > stream.nudgedRevision) {
    stream.nudgedRevision = revision;
    stream.down = null;
    stream.wakeBackoff();
  }
}

/** Withdrawal also ends the connection holding the withdrawn generation. */
export function failFleetReplicaSync(
  options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">,
  error: Error,
): void {
  const key = syncKey(options),
    stream = streams.get(key);
  if (!stream) return;
  stream.down = error;
  if (stream.handedOff) {
    streams.delete(key);
    settleReady(key, false);
  }
  settle(key, null, null, streamDown(error));
  stream.connection.abort(error);
}

/** Marks an active stream as handed off to a fenced repoint/discovery transition so aborting it keeps waiters alive. */
export function handoffFleetReplicaSync(options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">): void {
  const stream = streams.get(syncKey(options));
  if (stream) stream.handedOff = true;
}
export class FleetReplicaStreamDownError extends Error {
  readonly code = "replica_stream_down";
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
  }
}
class ReplicaConfirmTimeoutError extends Error {
  readonly code = "replica_confirm_timeout";
  constructor(confirmTimeoutMs: number) {
    super(`replica confirmation timed out after ${confirmTimeoutMs}ms`);
  }
}
const streamDown = (cause: unknown): FleetReplicaStreamDownError =>
  new FleetReplicaStreamDownError(
    `replica stream is down: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  );
const claimUnnudgedWaiter = (key: string, stream: StreamState): boolean => {
  let maxSequence = -1,
    maxRevision = -1;
  const pending = waiters.get(key);
  if (pending) for (const waiter of pending) if (waiter.sequence > maxSequence) maxSequence = waiter.sequence;
  const pendingRevisions = revisionWaiters.get(key);
  if (pendingRevisions)
    for (const waiter of pendingRevisions) if (waiter.revision > maxRevision) maxRevision = waiter.revision;
  if (maxSequence <= stream.nudgedSequence && maxRevision <= stream.nudgedRevision) return false;
  if (maxSequence > stream.nudgedSequence) stream.nudgedSequence = maxSequence;
  if (maxRevision > stream.nudgedRevision) stream.nudgedRevision = maxRevision;
  return true;
};
const settle = (key: string, sequence: number | null, revision: number | null, failure?: unknown): void => {
  const pending = waiters.get(key);
  if (pending) {
    for (const waiter of [...pending])
      if (failure !== undefined) {
        pending.delete(waiter);
        waiter.reject(failure);
      } else if (sequence !== null && sequence >= waiter.sequence) {
        pending.delete(waiter);
        waiter.resolve();
      }
    if (pending.size === 0) waiters.delete(key);
  }
  const pendingRevisions = revisionWaiters.get(key);
  if (pendingRevisions) {
    for (const waiter of [...pendingRevisions])
      if (failure !== undefined) {
        pendingRevisions.delete(waiter);
        waiter.reject(failure);
      } else if (revision !== null && revision >= waiter.revision) {
        pendingRevisions.delete(waiter);
        waiter.resolve();
      }
    if (pendingRevisions.size === 0) revisionWaiters.delete(key);
  }
};
const settleReady = (key: string, ready: boolean): void => {
  const pending = readyWaiters.get(key);
  if (!pending) return;
  readyWaiters.delete(key);
  for (const waiter of pending) waiter.resolve(ready);
};
/**
 * Write-then-read: resolves once the resident stream applied the center commit sequence of a write.
 * It waits across resident stream reconnects; the caller's signal owns the wait budget.
 */
export function waitForFleetReplicaSequence(
  options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId"> & {
    readonly requireStreamConfirmation?: true;
  },
  sequence: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const key = syncKey(options),
    stream = streams.get(key);
  if (!stream) return Promise.reject(new FleetReplicaStreamDownError("replica stream is not running"));
  if (!options.requireStreamConfirmation) {
    const viewDir = `${options.viewRoot}/repos/${options.repoId}/views/${options.nodeId}`;
    const current = replicaQuarantinePresent(viewDir) ? null : readReplicaGeneration(viewDir);
    if (current && current.metadata.position.sequence >= sequence) return Promise.resolve();
  }
  nudgeSleepingStreamForSequence(stream, sequence);
  return new Promise<void>((resolve, reject) => {
    const pending = waiters.get(key) ?? new Set<Waiter>();
    const waiter: Waiter = {
      sequence,
      resolve: () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      pending.delete(waiter);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.add(waiter);
    waiters.set(key, pending);
  });
}
/**
 * Write-then-read for idempotent `no_changes` replays (dec_66CE6F92/CH1): the wire frame keeps
 * `replicationSequence: null`, yet the local replica may still lag behind the originally persisted
 * workspace revision. Resolves once the resident stream has applied at least `revision`.
 */
export function waitForFleetReplicaRevision(
  options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">,
  revision: number,
  signal?: AbortSignal,
): Promise<void> {
  const viewDir = `${options.viewRoot}/repos/${options.repoId}/views/${options.nodeId}`;
  const current = replicaQuarantinePresent(viewDir) ? null : readReplicaGeneration(viewDir);
  if (signal?.aborted) return Promise.reject(signal.reason);
  const key = syncKey(options),
    stream = streams.get(key);
  if (!stream) return Promise.reject(new FleetReplicaStreamDownError("replica stream is not running"));
  if (current && current.metadata.position.revision >= revision) return Promise.resolve();
  nudgeSleepingStreamForRevision(stream, revision);
  return new Promise<void>((resolve, reject) => {
    const pending = revisionWaiters.get(key) ?? new Set<RevisionWaiter>();
    const waiter: RevisionWaiter = {
      revision,
      resolve: () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      pending.delete(waiter);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.add(waiter);
    revisionWaiters.set(key, pending);
  });
}
/**
 * Resolves when the resident stream has durably applied its first position and published a generation.
 * A missing stream is an immediate negative result so callers preserve the unavailable-replica contract;
 * an in-flight stream is the only state that waits.
 */
export function waitForFleetReplicaReady(
  options: Pick<ReplicaSyncOptions, "viewRoot" | "repoId" | "nodeId">,
  signal?: AbortSignal,
): Promise<boolean> {
  const viewDir = `${options.viewRoot}/repos/${options.repoId}/views/${options.nodeId}`;
  if (!replicaQuarantinePresent(viewDir) && readReplicaGeneration(viewDir)) return Promise.resolve(true);
  if (signal?.aborted) return Promise.reject(signal.reason);
  const key = syncKey(options),
    stream = streams.get(key);
  if (!stream || stream.down !== null) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    const pending = readyWaiters.get(key) ?? new Set<ReadyWaiter>();
    const waiter: ReadyWaiter = {
      resolve: (ready) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(ready);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      pending.delete(waiter);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.add(waiter);
    readyWaiters.set(key, pending);
  });
}
/** One long-lived stream per node and repository; it reconnects with backoff only after a failure. */
export async function runFleetReplicaSync(options: ReplicaSyncOptions): Promise<void> {
  const daemonInstanceId = options.daemonInstanceId ?? randomUUID();
  const key = syncKey(options),
    previous = streams.get(key),
    stream: StreamState = {
      down: null as unknown,
      handedOff: false,
      connection: new AbortController(),
      superseded: new AbortController(),
      wakeBackoff: null,
      nudgedSequence: -1,
      nudgedRevision: -1,
    },
    stopSignal = options.signal
      ? AbortSignal.any([options.signal, stream.superseded.signal])
      : stream.superseded.signal,
    viewDir = `${options.viewRoot}/repos/${options.repoId}/views/${options.nodeId}`;
  const observe = (syncFailure: { readonly code: string; readonly message: string } | null): void =>
    recordReplicaHealth(viewDir, {
      syncFailure,
      syncProgress: null,
      // Every ACK, keepalive progress included, proves the stream alive; edge doctor ages it.
      ...(syncFailure === null ? { lastHeartbeatAt: new Date().toISOString() } : {}),
    });
  streams.set(key, stream);
  previous?.superseded.abort(new Error("replica stream superseded"));
  previous?.connection.abort(new Error("replica stream superseded"));
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  let failures = 0,
    deterministicFailures = 0,
    lastPosition: string | undefined,
    attemptedConfirmPosition: string | undefined,
    unconfirmedCut = true,
    latchedConfirmFailureKey: string | null = null,
    confirming = false,
    confirmAgain = false,
    confirmation: Promise<void> | undefined,
    activeConfirmController: AbortController | null = null,
    activeConfirmAbort: ((error: unknown) => void) | null = null,
    // null: the mirror must compare the whole cut. A new process cannot know what an earlier one
    // applied without materializing, and a failed or base-backup batch loses its path list.
    pendingChangedPaths: Set<string> | null = null;
  const abortActiveConfirmation = (error: unknown, dropQueued: boolean): void => {
    if (dropQueued) confirmAgain = false;
    activeConfirmController?.abort(error);
    activeConfirmAbort?.(error);
  };
  const confirm = (): void => {
    if (!options.onConfirmed || options.signal?.aborted || options.shutdownSignal?.aborted) return;
    if (confirming) {
      confirmAgain = true;
      return;
    }
    confirming = true;
    confirmation = (async () => {
      try {
        do {
          confirmAgain = false;
          const confirmController = new AbortController(),
            roundController = new AbortController();
          activeConfirmController = confirmController;
          let timer: ReturnType<typeof setTimeout> | undefined,
            onShutdown: (() => void) | undefined,
            onStreamStop: (() => void) | undefined,
            inCallback = false,
            confirmSucceeded = false,
            stoppedBetweenRuns = false,
            lastFailure: unknown;
          try {
            // An empty set is a durable eventless ACK; the mirror can advance its marker without rescanning.
            const rawChangedPaths = pendingChangedPaths,
              heartbeatOnly =
                lastPosition !== undefined &&
                lastPosition === attemptedConfirmPosition &&
                rawChangedPaths !== null &&
                rawChangedPaths.size === 0;
            attemptedConfirmPosition = lastPosition;
            pendingChangedPaths = new Set();
            const roundChangedPaths = unconfirmedCut
              ? heartbeatOnly && latchedConfirmFailureKey !== null
                ? []
                : undefined
              : rawChangedPaths
                ? [...rawChangedPaths]
                : undefined;
            const aborted = new Promise<never>((_resolve, reject) => {
              const abortRound = (reason: unknown) => {
                confirmController.abort(reason);
                roundController.abort(reason);
                reject(reason);
              };
              activeConfirmAbort = abortRound;
              onShutdown = () => {
                abortRound(options.shutdownSignal?.reason ?? new Error("daemon closed"));
              };
              if (options.shutdownSignal?.aborted) onShutdown();
              else options.shutdownSignal?.addEventListener("abort", onShutdown, { once: true });
              if (Number.isFinite(confirmTimeoutMs)) {
                const timeoutError = new ReplicaConfirmTimeoutError(confirmTimeoutMs);
                timer = setTimeout(() => abortRound(timeoutError), Math.max(1, confirmTimeoutMs));
                timer.unref?.();
              }
            });
            aborted.catch(consumeKnownError);
            onStreamStop = () => {
              if (!inCallback && !confirmSucceeded) {
                stoppedBetweenRuns = true;
                roundController.abort(options.signal?.reason ?? new Error("replica stream stopped"));
              }
            };
            options.signal?.addEventListener("abort", onStreamStop, { once: true });
            const roundHeartbeatOnly = heartbeatOnly && !unconfirmedCut,
              roundProgress = createReplicaConfirmRoundProgress();
            const run = runDaemonRetry({
              signal: roundController.signal,
              run: async () => {
                inCallback = true;
                try {
                  await options.onConfirmed!(roundChangedPaths, confirmController.signal, {
                    heartbeatOnly: roundHeartbeatOnly,
                    samePosition: heartbeatOnly,
                    progress: roundProgress,
                  });
                  confirmSucceeded = true;
                } finally {
                  inCallback = false;
                }
              },
              retryDelay: (settled, failuresSoFar) => {
                if (settled.ok) return null;
                if (stoppedBetweenRuns && settled.error === roundController.signal.reason) return null;
                lastFailure = settled.error;
                const code =
                  typeof settled.error === "object" && settled.error !== null && "code" in settled.error
                    ? String((settled.error as { readonly code?: unknown }).code)
                    : "";
                if (
                  failuresSoFar >= 2 ||
                  options.signal?.aborted ||
                  options.shutdownSignal?.aborted ||
                  confirmController.signal.aborted ||
                  code === "replica_stream_down" ||
                  code === "replica_confirm_timeout" ||
                  deterministicReplicaConfirmFailure(settled.error) !== null
                )
                  return null;
                return replicaRetryDelay(settled.error, failuresSoFar);
              },
            });
            run.catch(consumeKnownError);
            await Promise.race([run, aborted]);
            unconfirmedCut = false;
            latchedConfirmFailureKey = null;
          } catch (error) {
            consumeKnownError(error);
            unconfirmedCut = true;
            const reported = stoppedBetweenRuns && lastFailure !== undefined ? lastFailure : error;
            if (!options.shutdownSignal?.aborted && !(stoppedBetweenRuns && lastFailure === undefined)) {
              const deterministic = deterministicReplicaConfirmFailure(reported);
              if (deterministic === null) {
                latchedConfirmFailureKey = null;
                (
                  options.onConfirmedFailure ?? ((cause) => console.error("[fleet-replica] confirmation failed", cause))
                )(reported);
              } else {
                const failureKey = `${deterministic.code}\u0000${deterministic.message}`;
                if (latchedConfirmFailureKey !== failureKey) {
                  latchedConfirmFailureKey = failureKey;
                  (
                    options.onConfirmedFailure ??
                    ((cause) => console.error("[fleet-replica] confirmation failed", cause))
                  )(reported);
                }
              }
            }
          } finally {
            if (timer) clearTimeout(timer);
            if (onShutdown) options.shutdownSignal?.removeEventListener("abort", onShutdown);
            if (onStreamStop) options.signal?.removeEventListener("abort", onStreamStop);
            if (activeConfirmController === confirmController) {
              activeConfirmController = null;
              activeConfirmAbort = null;
            }
          }
        } while (confirmAgain && !options.signal?.aborted && !options.shutdownSignal?.aborted);
      } finally {
        confirming = false;
      }
    })();
  };
  try {
    while (!stopSignal.aborted) {
      stream.down = null;
      stream.connection = new AbortController();
      const resumeOnly = typeof options.resumeOnly === "function" ? options.resumeOnly() : options.resumeOnly,
        attempt = await runSyncAttempt({
          ...options,
          daemonInstanceId,
          resumeOnly,
          signal: AbortSignal.any([stopSignal, stream.connection.signal]),
          onApplied: async (position, changedPaths) => {
            if (streams.get(key) !== stream || stopSignal.aborted) return;
            if (`${position.history}:${position.sequence}` !== lastPosition) {
              failures = 0;
              deterministicFailures = 0;
              stream.nudgedSequence = -1;
              stream.nudgedRevision = -1;
            }
            lastPosition = `${position.history}:${position.sequence}`;
            if (!changedPaths) pendingChangedPaths = null;
            else if (pendingChangedPaths) for (const changed of changedPaths) pendingChangedPaths.add(changed);
            observe(null);
            options.onReplicaHealthChange?.();
            settle(key, position.sequence, position.revision);
            settleReady(key, true);
            confirm();
          },
        });
      if (stopSignal.aborted) return;
      const error = attempt.failed ? attempt.error : null;
      // Release any hung confirmation tied to the dropped connection so reconnects can re-confirm.
      abortActiveConfirmation(streamDown(error ?? new Error("replication stream ended")), true);
      const isStagedProbe =
          typeof options.stagedRepointProbe === "function"
            ? options.stagedRepointProbe()
            : options.stagedRepointProbe === true,
        refusalCode = attempt.failed ? stagedRepointRefusalCode(isStagedProbe, attempt.error) : null;
      if (attempt.failed && refusalCode !== null) {
        stream.down = attempt.error;
        settleReady(key, false);
        observe(replicaFailure(attempt.error, refusalCode));
        options.onReplicaHealthChange?.();
        options.onFailure?.(attempt.error);
        return;
      }
      const centerMoved = attempt.failed ? centerMovedFromSyncError(attempt.error) : null;
      if (attempt.failed && centerMoved !== null && options.onCenterMoved) {
        stream.down = attempt.error;
        stream.handedOff = true;
        settleReady(key, false);
        observe(replicaFailure(attempt.error, "CENTER_MOVED"));
        options.onReplicaHealthChange?.();
        options.onFailure?.(attempt.error);
        options.onCenterMoved(centerMoved);
        return;
      }
      const deterministicFailure = isDeterministicReplicaFailure(error),
        retryDelay = replicaRetryDelay(error, deterministicFailure ? deterministicFailures++ : failures++);
      if (attempt.failed) {
        if (retryDelay === null && attempt.error instanceof Error)
          attempt.error.message +=
            "; automatic retry budget exhausted after 3 deterministic failures; reconfigure or restart to retry";
        stream.down = attempt.error;
        settleReady(key, false);
        observe(replicaFailure(attempt.error, "replica_sync_failed"));
        options.onReplicaHealthChange?.();
        options.onFailure?.(attempt.error);
        if (!stopSignal.aborted && options.onCenterUnreachable && isUnreachableCenterError(attempt.error)) {
          void Promise.resolve(options.onCenterUnreachable(attempt.error, failures)).catch(consumeKnownError);
        }
      }
      // Preserve the health failure. Reconfiguration or daemon restart grants a new budget.
      if (retryDelay === null) return;
      if (!deterministicFailure && claimUnnudgedWaiter(key, stream)) continue;
      await new Promise<void>((resolve) => {
        const settleSleep = (clearTimerFirst: boolean) => {
            if (clearTimerFirst) clearTimeout(timer);
            stream.wakeBackoff = null;
            stopSignal.removeEventListener("abort", onAbort);
            resolve();
          },
          done = () => {
            stream.nudgedSequence = -1;
            stream.nudgedRevision = -1;
            settleSleep(false);
          },
          timer = setTimeout(done, retryDelay),
          onAbort = () => settleSleep(true);
        if (!deterministicFailure) stream.wakeBackoff = () => settleSleep(true);
        stopSignal.addEventListener("abort", onAbort, { once: true });
      });
    }
  } finally {
    // A restarted stream or an active CENTER_MOVED auto-repoint handoff owns the key and its waiters.
    if (streams.get(key) === stream && !stream.handedOff) {
      streams.delete(key);
      settle(key, null, null, new FleetReplicaStreamDownError("replica stream stopped"));
      settleReady(key, false);
    }
    // Confirmations may themselves await a later replicated sequence. Withdraw those waiters
    // before joining the callback, and keep ownership until its writes/reconcile have finished.
    await confirmation;
  }
}

/** A failed session is an explicit result for the resident owner's reconnect loop. */
async function runSyncAttempt(
  options: FleetReplicaStreamOptions,
): Promise<{ readonly failed: false } | { readonly failed: true; readonly error: unknown }> {
  try {
    await runFleetReplicaStream(options);
    return { failed: false };
  } catch (error) {
    return { failed: true, error };
  }
}

function centerMovedFromSyncError(error: unknown): CenterMovedDetails | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as { readonly code?: unknown; readonly centerMoved?: unknown };
  if (candidate.code !== "CENTER_MOVED") return null;
  const details = candidate.centerMoved as Partial<CenterMovedDetails> | undefined;
  if (
    !details ||
    typeof details !== "object" ||
    typeof details.newExternalUrl !== "string" ||
    typeof details.newLoginUrl !== "string" ||
    typeof details.newEpoch !== "number" ||
    !Number.isSafeInteger(details.newEpoch) ||
    typeof details.spkiSha256 !== "string"
  )
    return null;
  return {
    newExternalUrl: details.newExternalUrl,
    newLoginUrl: details.newLoginUrl,
    newEpoch: details.newEpoch,
    spkiSha256: details.spkiSha256,
  };
}
