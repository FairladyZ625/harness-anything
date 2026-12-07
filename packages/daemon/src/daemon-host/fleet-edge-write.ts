import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { randomUUID } from "node:crypto";
import { exponentialBackoffMs, runDaemonRetry } from "./daemon-retry.ts";
import { timeDispatchStage } from "./dispatch-stage-clock.ts";
export { raceLifetime } from "./daemon-retry.ts";
import { isUnreachableCenterError } from "../fleet-sync/fleet/replica-retry.ts";
import { waitForFleetReplicaRevision, waitForFleetReplicaSequence } from "./fleet/replica-sync.ts";
import {
  FleetRemoteError as FleetRemoteErrorClass,
  runFleetRuntimeArchiveClient as peerRunFleetRuntimeArchiveClient,
  runFleetRuntimeEventClient as peerRunFleetRuntimeEventClient,
  runFleetScheduleCommandClient as peerRunFleetScheduleCommandClient,
  runFleetTaskCommandClient as peerRunFleetTaskCommandClient,
  runFleetUploadClient as peerRunFleetUploadClient,
  runFleetFileUploadClient as peerRunFleetFileUploadClient,
  runFleetWriteClient as peerRunFleetWriteClient,
} from "./fleet/peer.ts";
// The edge write port is the only production composition root for Fleet write
// clients. Keep this list explicit so a new peer export cannot silently bypass
// the port through a wildcard re-export.
export {
  FleetRemoteError,
  readFleetOperationalClient,
  openFleetEdgeView,
  readFleetRepositoryMetadataClient,
} from "./fleet/peer.ts";
export type {
  FleetEdgeView,
  FleetPeerOptions,
  FleetTaskCommandClientOptions,
  FleetWriteClientOptions,
  FleetWriteClientResult,
} from "./fleet/peer.ts";

export interface FleetEdgeWriteReceipt {
  readonly replicationSequence: number | null;
  readonly revision?: number | null;
}

const { edgeBackoffMinMs: BACKOFF_MIN_MS, edgeBackoffMaxMs: BACKOFF_MAX_MS } =
  daemonProtocolFleetPolicy.defaultValue.fleet;

export function fleetEdgeBackoffMs(attempt: number): number {
  return exponentialBackoffMs({ attempt, baseMs: BACKOFF_MIN_MS, maxMs: BACKOFF_MAX_MS });
}

export function retryableEdgeError(error: unknown): boolean {
  if (error instanceof FleetRemoteErrorClass) return error.retryable;
  const code =
    typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : null;
  if (
    typeof code === "string" &&
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "EPIPE",
      "ETIMEDOUT",
      "ECONNABORTED",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EAI_AGAIN",
      "ERR_TLS",
      // A center write can be durable while the resident edge stream is between
      // reconnects. The command opId is idempotent, so retry the read-after-write
      // confirmation until the stream can prove the same cut.
      "replica_stream_down",
      "replica_lag_timeout",
    ].some((v) => code.includes(v))
  )
    return true;
  return (
    error instanceof Error &&
    /Fleet response timeout|Fleet connection closed|Fleet stream ended mid-frame|session ready expected|task result expected|repository read result expected|repository metadata result expected|runtime archive result expected|daemon closed/u.test(
      error.message,
    )
  );
}

/** A rejected receipt the center can still accept on retry; any other rejection is its decision. */
export function transientFleetReceipt(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if ("receipt" in value && typeof (value as { receipt?: unknown }).receipt === "object") {
    const nested = (value as { receipt?: unknown }).receipt;
    if (nested !== null && transientFleetReceipt(nested)) return true;
  }
  return (
    "outcome" in value &&
    (value as { outcome?: unknown }).outcome === "op_rejected" &&
    ["center_closing", "client_disconnected", "lease_state_unavailable", "op_in_flight", "repo_unavailable"].includes(
      String((value as { code?: unknown }).code ?? ""),
    )
  );
}

export async function runFleetEdgeRetry<T>(options: {
  readonly timeoutMs: number;
  readonly write: () => Promise<T>;
  /** Daemon-close lifetime. Aborting stops both the in-flight attempt and the backoff sleep. */
  readonly signal?: AbortSignal;
  /** Bail out after the first unreachable-center error so callers can trigger candidate discovery. */
  readonly failFastOnUnreachable?: boolean;
}): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  return runDaemonRetry({
    run: options.write,
    ...(options.signal ? { signal: options.signal } : {}),
    retryDelay: (settled, attempt) => {
      if (options.failFastOnUnreachable && !settled.ok && isUnreachableCenterError(settled.error)) {
        return null;
      }
      const remaining = deadline - Date.now();
      const transient = settled.ok ? transientFleetReceipt(settled.value) : retryableEdgeError(settled.error);
      return transient && remaining > 0 ? Math.min(fleetEdgeBackoffMs(attempt), remaining) : null;
    },
  });
}

export async function runFleetEdgeUploadClient(
  options: Parameters<typeof peerRunFleetUploadClient>[0] & { readonly timeoutMs: number },
): Promise<readonly import("./fleet/command-protocol.ts").FleetDescriptor[]> {
  // Upload request ids default to the staged bytes (see `uploadFleetChange`), so a retry inside
  // this loop, or a restarted process retrying the same command, resumes the same claim and keeps
  // the descriptor inside the retried command's intent unchanged.
  return runFleetEdgeRetry({
    timeoutMs: options.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    write: () => peerRunFleetUploadClient(options),
  });
}

export async function runFleetEdgeFileUploadClient(
  options: Parameters<typeof peerRunFleetFileUploadClient>[0] & { readonly timeoutMs: number },
): Promise<import("./fleet/command-protocol.ts").FleetDescriptor> {
  return runFleetEdgeRetry({
    timeoutMs: options.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    write: () => peerRunFleetFileUploadClient(options),
  });
}
// implementation from `fleet/peer.ts` through a re-export.
export const runFleetWriteClient = peerRunFleetWriteClient;
export const runFleetRuntimeEventClient = peerRunFleetRuntimeEventClient;
export const runFleetScheduleCommandClient = peerRunFleetScheduleCommandClient;
export const runFleetTaskCommandClient = peerRunFleetTaskCommandClient;

export async function runFleetEdgeRuntimeArchiveClient(
  options: Parameters<typeof peerRunFleetRuntimeArchiveClient>[0] & { readonly timeoutMs?: number },
): Promise<Awaited<ReturnType<typeof peerRunFleetRuntimeArchiveClient>>> {
  const opId = options.opId ?? randomUUID(),
    timeoutMs = options.timeoutMs ?? daemonProtocolFleetPolicy.defaultValue.fleet.taskWaitTimeoutMs;
  return runFleetEdgeRetry({
    timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    write: () => peerRunFleetRuntimeArchiveClient({ ...options, opId }),
  });
}

export async function runFleetEdgeTaskCommand<T>(options: {
  readonly timeoutMs: number;
  readonly readOnly: boolean;
  readonly write: () => Promise<T>;
  readonly settle?: () => Promise<T>;
  readonly signal?: AbortSignal;
  readonly failFastOnUnreachable?: boolean;
}): Promise<T> {
  // A write retries as a whole (center write plus replica catch-up), matching one canonical attempt per opId.
  return runFleetEdgeRetry({
    timeoutMs: options.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.failFastOnUnreachable ? { failFastOnUnreachable: true } : {}),
    write: !options.readOnly && options.settle ? options.settle : options.write,
  });
}

export class FleetReplicaLagTimeoutError extends Error {
  readonly code = "replica_lag_timeout";

  constructor(sequence: number, timeoutMs: number, cause?: unknown) {
    super(
      `Edge replica did not apply sequence ${sequence} within ${timeoutMs}ms.`,
      cause === undefined ? undefined : { cause },
    );
  }
}

export async function runFleetEdgeWrite<T extends FleetEdgeWriteReceipt>(options: {
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly timeoutMs: number;
  readonly write: () => Promise<T>;
  readonly signal?: AbortSignal;
}): Promise<T> {
  const receipt = await options.write();
  if ("outcome" in receipt && receipt.outcome !== "applied" && receipt.outcome !== "no_changes") return receipt;
  const nestedRevision =
    "receipt" in receipt && typeof receipt.receipt === "object" && receipt.receipt !== null
      ? (receipt.receipt as { readonly revision?: unknown }).revision
      : undefined;
  const rawRevision = typeof receipt.revision === "number" ? receipt.revision : nestedRevision;
  const targetRevision =
    receipt.replicationSequence === null &&
    typeof rawRevision === "number" &&
    Number.isSafeInteger(rawRevision) &&
    rawRevision > 0
      ? rawRevision
      : null;
  if (receipt.replicationSequence === null && targetRevision === null) return receipt;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs),
    signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  try {
    // Every edge write of a dispatch waits here for the resident replica stream; the stage sums those waits.
    await timeDispatchStage("replica_wait", () =>
      receipt.replicationSequence !== null
        ? waitForFleetReplicaSequence(
            { viewRoot: options.viewRoot, repoId: options.repoId, nodeId: options.nodeId },
            receipt.replicationSequence,
            signal,
          )
        : waitForFleetReplicaRevision(
            { viewRoot: options.viewRoot, repoId: options.repoId, nodeId: options.nodeId },
            targetRevision!,
            signal,
          ),
    );
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    if (timeoutSignal.aborted)
      throw new FleetReplicaLagTimeoutError(receipt.replicationSequence ?? targetRevision!, options.timeoutMs, error);
    throw error;
  }
  return receipt;
}
