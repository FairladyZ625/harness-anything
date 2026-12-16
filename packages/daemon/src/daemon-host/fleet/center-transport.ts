import { runtimeErrorCode } from "../../runtime-engine/runtime-spawn-errors.ts";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { createReplicaStatusTracker, ReplicaSyncPhase } from "./replica-status.ts";
import type { createNodeSessionStatus } from "./node-session-status.ts";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import { existsSync, readFileSync } from "node:fs";
import { type TLSSocket } from "node:tls";
import { consumeKnownError, TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { daemonBuildStamp } from "../build-identity.ts";
import { writeFileDurably, writeFileDurablyAsync } from "@harness-anything/storage";
import type { Delivery, FleetCenterOptions, SessionWindow, State, Upload } from "./center-types.ts";
import { FleetFault } from "./center-types.ts";
import {
  centerMigratingFleetFault,
  centerMovedFleetFault,
  readListenerCenterMigrating,
  readListenerCenterRelocated,
} from "./center-listener-relocation.ts";
import { ResourceBudgetExceeded } from "./resource-budget.ts";
import { replicationSlotKey } from "@harness-anything/storage";
import {
  FLEET_CHUNK_BYTES,
  FLEET_FRAME_BYTES,
  FLEET_HELLO_TIMEOUT_MS,
  FLEET_KEY_SEND_WINDOW_BYTES,
  FLEET_SESSION_SEND_WINDOW_BYTES,
  FLEET_SESSION_CAPABILITY,
  currentFleetProtocolVersion,
  isFleetProtocolVersionCompatible,
  FleetUtf8LineDecoder,
  FleetContractError,
  parseFleetFrame,
  type FleetCut,
  type FleetFrameV1,
  type FleetLoginAuthority,
} from "./command-protocol.ts";
import { encodeFleetFrames, FleetTransferAssembler, FleetTransferError } from "./command-transfer.ts";
import {
  parseReplicationFrame,
  REPLICATION_MANIFEST_FRAME_BYTES,
  ReplicationDecoder,
  serializeReplicationFrame,
  serializeReplicationWireFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../../fleet-sync/fleet/protocol.ts";

// A write to a peer that already hung up fails with a socket errno before the close event that
// aborts `disconnected` lands. That is the session ending, not a center fault: reporting it would
// bury real handler failures under one entry per disconnected edge.
const PEER_GONE_CODES = [
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ERR_STREAM_DESTROYED",
  "ERR_SOCKET_CLOSED",
  "connection_closed",
];
function peerDisconnected(socket: TLSSocket, error: unknown): boolean {
  if (socket.destroyed || socket.writableEnded) return true;
  const code =
    typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && PEER_GONE_CODES.includes(code);
}
function loginAuthorityForSession(
  authority: FleetLoginAuthority | null,
  capabilities: readonly string[] | undefined,
): FleetLoginAuthority | null {
  if (!authority || capabilities?.includes(FLEET_SESSION_CAPABILITY.extendedLoginAuthority)) return authority;
  const { servername: _servername, browserUrl: _browserUrl, ...legacyAuthority } = authority;
  return legacyAuthority;
}
function reserveFleetTransfer(
  options: FleetCenterOptions,
  nodeId: string,
  sessionId: string,
  repoId: string,
  bytes: number,
  chargeBulkTransfer = true,
) {
  const scope = { nodeId, repoId, sessionId };
  try {
    return (
      options.commandResourceBudget?.reserve(
        scope,
        chargeBulkTransfer ? { memoryBytes: bytes, bulkTransfers: 1 } : { memoryBytes: bytes },
      ) ?? {
        release: () => undefined,
      }
    );
  } catch (error) {
    if (!(error instanceof ResourceBudgetExceeded)) throw error;
    throw new FleetFault(
      "resource_exhausted",
      `Fleet transfer refused (actualBytes=${bytes}, used=${error.used}, limit=${error.limit}, available=${error.available}, scope=${error.scope}, resource=${error.resource}, required=${error.required}); recommendation=retry after an active transfer finishes or request a smaller result.`,
      true,
    );
  }
}

/** Tracks requests until delivery completes or fails, including streamed replies. */
export function withFleetRequestMetrics(
  options: Pick<FleetCenterOptions, "onRequestStarted" | "onRequestSettled">,
  handle: Parameters<typeof serve>[2],
): Parameters<typeof serve>[2] {
  if (!options.onRequestStarted && !options.onRequestSettled) return handle;
  return (...args) => {
    let settled = false;
    const settleRequest = (): void => {
      if (settled) return;
      settled = true;
      options.onRequestSettled?.();
    };
    options.onRequestStarted?.();
    return handle(...args).then(
      (delivery) => ({
        ...delivery,
        onComplete: () => {
          settleRequest();
          delivery.onComplete?.();
        },
        onFailure: (error: unknown) => {
          settleRequest();
          delivery.onFailure?.(error);
        },
      }),
      (error: unknown) => {
        settleRequest();
        throw error;
      },
    );
  };
}

export interface ReplicationSessionControl {
  readonly setPhase: (phase: ReplicaSyncPhase) => void;
  readonly registerWakeWait: (wake: () => void) => () => void;
  readonly sendRetirementNotice?: (message?: string) => void;
}

export interface ReplicationOwnerEntry {
  readonly socket: TLSSocket;
  readonly daemonInstanceId?: string;
  readonly evict: (reason: string) => void;
  readonly sendRetirementNotice: () => void;
  readonly probeLiveness: (timeoutMs: number) => Promise<boolean>;
}

export function isReplicationOwnerConnected(
  owners: ReadonlyMap<string, ReplicationOwnerEntry>,
  slotKey: string,
): boolean {
  const owner = owners.get(slotKey);
  return owner !== undefined && !owner.socket.destroyed;
}

export function connectedReplicationNodeIds(owners: ReadonlyMap<string, ReplicationOwnerEntry>): Set<string> {
  return new Set([...owners].flatMap(([key, owner]) => (owner.socket.destroyed ? [] : [key.split("\0", 1)[0]!])));
}

async function awaitProbeForIncoming(
  previous: ReplicationOwnerEntry,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.probeLiveness(timeoutMs).then(
      (alive) => {
        signal.removeEventListener("abort", onAbort);
        resolve(alive);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      },
    );
  });
}

export async function serve(
  socket: TLSSocket,
  options: FleetCenterOptions,
  handle: (
    nodeId: string,
    frame: FleetFrameV1,
    window: SessionWindow,
    clientGone: () => boolean,
    connectionSignal: AbortSignal,
    progress: (frame: FleetFrameV1) => Promise<void>,
    errorReply: (error: unknown) => Delivery,
  ) => Promise<Delivery>,
  sessions: Map<string, Set<TLSSocket>>,
  replicationOwners: Map<string, ReplicationOwnerEntry>,
  nodeSessions: Pick<ReturnType<typeof createNodeSessionStatus>, "hello" | "online" | "failure">,
  replicaStatus: Pick<
    ReturnType<typeof createReplicaStatusTracker>,
    "recordActivity" | "clearActivity" | "recordFailure"
  >,
): Promise<void> {
  const disconnected = new AbortController();
  // The hello-failure budget is charged to this pre-authentication source, which the hello frame
  // cannot choose. Normalizing the v4-mapped form keeps one host from holding two budgets on a
  // dual-stack listener.
  const connectionSource = socket.remoteAddress?.replace(/^::ffff:/u, "") ?? "unknown";
  // Kernel probes find a peer that vanished without a FIN (sleep, NAT reset, suspended VM).
  socket.setKeepAlive(true, 15_000);
  // The hello window bounds what an unauthenticated socket can hold: a session slot and the
  // credential check it may still trigger. Authentication clears it; every later frame rides an
  // admitted session that idles legitimately (a replica stream waits between pulls).
  const helloTimer = setTimeout(() => socket.destroy(), options.helloTimeoutMs ?? FLEET_HELLO_TIMEOUT_MS),
    helloAdmitted = () => clearTimeout(helloTimer);
  socket.once("close", () => {
    helloAdmitted();
    disconnected.abort();
    transfers.reset();
    pendingReplicationChunks.length = 0;
  });
  let nodeId: string | null = null,
    accessToken: string | undefined,
    retirementRequest: FleetFrameV1 | null = null,
    retirementReply: Delivery | null = null,
    pumping = false;
  let onTransferTimeout: (transfer: {
    readonly correlationId: string;
    readonly direction: "request" | "response";
    readonly repoId: string;
    readonly totalBytes: number;
  }) => void = () => undefined;
  let pendingReplicationStart: Extract<ReplicationFrame, { readonly type: "replica.start" }> | null = null;
  const pendingReplicationChunks: Buffer[] = [];
  let pendingReplicationBytes = 0;
  let replicationMode = false,
    replicationStarted = false,
    replicationSuperseded = false,
    sessionFailure = false,
    peerDisconnectSuppressed = false;
  let replicationPhase: ReplicaSyncPhase | null = null;
  let wakeReplicationWait: (() => void) | null = null;
  let activeReplicationProbe: Promise<boolean> | null = null;
  let inboundActivityWaiters: Array<() => void> = [];
  let drainActivityWaiters: Array<() => void> = [];
  const notifyInboundActivity = (): void => {
    const pending = inboundActivityWaiters;
    inboundActivityWaiters = [];
    for (const notify of pending) notify();
  };
  const notifyDrainActivity = (): void => {
    const pending = drainActivityWaiters;
    drainActivityWaiters = [];
    for (const notify of pending) notify();
  };
  socket.on("drain", notifyDrainActivity);
  const untrackSocket = (node: string) => {
    const live = sessions.get(node);
    if (!live) return;
    live.delete(socket);
    if (live.size === 0) {
      sessions.delete(node);
      if (nodeId === node) options.onNodeDisconnected?.(node);
    }
  };
  let replicationRepoId: string | null = null;
  const recordFailure = (error: unknown, fallback: string): void => {
    if (nodeId === null) return; // An unauthenticated hello cannot attribute facts to another node.
    const code =
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : fallback;
    const message = error instanceof Error ? error.message : String(error);
    const summary = `${message}; peer=${JSON.stringify({ nodeId, repoId: replicationRepoId, remoteAddress: socket.remoteAddress, remotePort: socket.remotePort })}`;
    nodeSessions.failure(nodeId, code, summary);
    if (replicationRepoId !== null)
      replicaStatus.recordFailure({ nodeId, repoId: replicationRepoId }, { code, message: summary });
    sessionFailure = true;
  };
  socket.on("error", (error) => {
    if (!replicationSuperseded && !sessionFailure && !peerDisconnectSuppressed)
      recordFailure(error, "connection_error");
  });
  socket.once("close", () => {
    if (!replicationStarted || nodeId === null || replicationSuperseded) return;
    nodeSessions.online(nodeId);
    if (!sessionFailure && !peerDisconnectSuppressed)
      recordFailure(new Error("Replication TLS connection closed without a reported cause"), "connection_closed");
  });
  const replicationFrames: ReplicationFrame[] = [];
  const replicationWaiters: ((frame: ReplicationFrame) => void)[] = [];
  const handleReplicationFrame = (frame: ReplicationFrame): void => {
    if (frame.type === "replica.failure")
      recordFailure(Object.assign(new Error(frame.message), { code: frame.code }), frame.code);
    notifyInboundActivity();
    const waiter = replicationWaiters.shift();
    if (waiter) waiter(frame);
    else replicationFrames.push(frame);
  };
  const sessionCapabilities = new Set<string>();
  const reader = new FleetUtf8LineDecoder(),
    replicationDecoder = new ReplicationDecoder(),
    transfers = new FleetTransferAssembler({
      direction: "request",
      reserve: (repoId, bytes) => {
        if (!nodeId) throw new FleetFault("authentication_required", "Authenticate before starting a Fleet transfer.");
        return reserveFleetTransfer(options, nodeId, window.holderId, repoId, bytes);
      },
      onTimeout: (transfer) => onTransferTimeout(transfer),
    }),
    window: SessionWindow = {
      holderId: randomUUID(),
      capabilities: sessionCapabilities,
      // bytesWritten includes queued writes; subtract the bytes still held by the writable.
      drainedBytes: () => socket.bytesWritten - socket.writableLength,
      requestRepos: new Map(),
      retainRetirementReply: (request) => {
        if (nodeId === null || replicationMode) return;
        // Retirement still cuts all other connections. This command socket can deliver its receipt.
        untrackSocket(nodeId);
        retirementRequest = request;
      },
      uploads: new Set(),
      keys: new Set(),
      offers: new Map(),
    },
    jobs: Array<{
      delivery: Delivery;
      iterator: AsyncIterator<FleetFrameV1>;
      resolve: () => void;
      reject: (error: unknown) => void;
    }> = [],
    send = async (frame: FleetFrameV1, delivery?: Delivery) => {
      // A session the center cut is never answered, not even from a delivery already in flight.
      if (socket.destroyed) {
        if (delivery?.key === null) return;
        throw new FleetFault("connection_closed", "Replica connection closed", true);
      }
      const signal = delivery?.signal ?? disconnected.signal;
      signal.throwIfAborted();
      for await (const encoded of encodeFleetFrames(
        frame,
        "response",
        "repoId" in frame && typeof frame.repoId === "string"
          ? frame.repoId
          : "inReplyTo" in frame
            ? (window.requestRepos.get(frame.inReplyTo) ?? "transport")
            : "transport",
        (repoId, bytes) => {
          if (!nodeId) throw new FleetFault("authentication_required", "Authenticate before sending a Fleet transfer.");
          return reserveFleetTransfer(
            options,
            nodeId,
            window.holderId,
            repoId,
            bytes,
            delivery?.bulkTransferReserved !== true,
          );
        },
      )) {
        const line = `${JSON.stringify(encoded)}\n`,
          bytes = Buffer.byteLength(line);
        if (bytes > FLEET_KEY_SEND_WINDOW_BYTES)
          throw new FleetFault(
            "busy",
            `Per-key send window is full (frameBytes=${bytes}, bufferedBytes=${socket.writableLength}, limit=${FLEET_KEY_SEND_WINDOW_BYTES}).`,
            true,
          );
        delivery?.beforeSend?.();
        if (socket.writableLength + bytes > FLEET_SESSION_SEND_WINDOW_BYTES)
          await untilAborted(() => once(socket, "drain", { signal }), signal);
        if (retirementRequest && delivery !== retirementReply) return;
        const sent = socket.write(line);
        delivery?.onSent?.(bytes);
        if (!sent) await untilAborted(() => once(socket, "drain", { signal }), signal);
      }
    },
    enqueue = (delivery: Delivery, request?: FleetFrameV1) => {
      if (retirementRequest === request) retirementReply = delivery;
      return new Promise<void>((resolve, reject) => {
        jobs.push({
          delivery,
          iterator: delivery.frames[Symbol.asyncIterator](),
          resolve,
          reject,
        });
        void pump();
      });
    },
    pump = async () => {
      if (pumping) return;
      pumping = true;
      try {
        while (jobs.length) {
          const job = jobs.shift()!;
          try {
            const next = await job.iterator.next();
            if (next.done) {
              job.delivery.onComplete?.();
              job.resolve();
            } else {
              await send(next.value, job.delivery);
              jobs.push(job);
            }
          } catch (error) {
            consumeKnownError(error);
            job.delivery.onFailure?.(error);
            job.reject(error);
          }
        }
      } finally {
        pumping = false;
      }
    };
  const replicationPeer: ReplicationPeer = {
    send: async (frame) => {
      if (disconnected.signal.aborted || socket.destroyed || socket.writableEnded || replicationSuperseded) {
        throw disconnected.signal.reason instanceof Error
          ? disconnected.signal.reason
          : new FleetFault("connection_closed", "Replica connection closed", true);
      }
      const line = serializeReplicationWireFrame(frame);
      if (!socket.write(line)) {
        if (nodeId !== null && replicationRepoId !== null)
          replicaStatus.recordActivity({ nodeId, repoId: replicationRepoId }, "waiting_socket_drain");
        replicationPhase = "waiting_socket_drain";
        const writeTimeoutMs =
          options.replicationWriteTimeoutMs ?? daemonProtocolFleetPolicy.defaultValue.fleet.replicationIdleTimeoutMs;
        const drainSignal = Number.isFinite(writeTimeoutMs)
          ? AbortSignal.any([disconnected.signal, AbortSignal.timeout(Math.max(1, writeTimeoutMs))])
          : disconnected.signal;
        try {
          await untilAborted(() => once(socket, "drain", { signal: drainSignal }), drainSignal);
        } catch (error) {
          if (drainSignal.aborted && !disconnected.signal.aborted)
            throw new FleetFault("replica_write_timeout", "Replication socket write drain timed out.", true);
          throw error;
        }
      }
    },
    receive: async (signal) => {
      signal?.throwIfAborted();
      if (replicationFrames.length) return replicationFrames.shift()!;
      return await new Promise<ReplicationFrame>((resolve, reject) => {
        const abort = () => reject(signal?.reason ?? new Error("replication aborted"));
        signal?.addEventListener("abort", abort, { once: true });
        replicationWaiters.push((frame) => {
          signal?.removeEventListener("abort", abort);
          resolve(frame);
        });
      });
    },
  };
  onTransferTimeout = (transfer) => {
    if (transfer.direction !== "request" || socket.destroyed) return;
    void enqueue(
      immediate({
        schema: "fleet.error/v1",
        messageId: mid(transfer.correlationId, "transfer-timeout"),
        inReplyTo: transfer.correlationId,
        code: "transfer_timeout",
        message: `Fleet request transfer timed out (actualBytes=${transfer.totalBytes}); retry the same operation.`,
        retryable: daemonProtocolFleetPolicy.defaultValue.fleet.timeoutRetryable,
        resumeOffset: null,
      }),
    ).catch((error) => consumeKnownError(error));
  };
  const probeOwnerLiveness = async (timeoutMs: number): Promise<boolean> => {
    if (socket.destroyed || replicationSuperseded || disconnected.signal.aborted) return false;
    if (
      replicationPhase === null ||
      replicationPhase === "authorizing" ||
      replicationPhase === "waiting_backup" ||
      replicationPhase === "waiting_shared_backup" ||
      replicationPhase === "installing_backup"
    ) {
      return true;
    }
    const bytesAtProbeStart = socket.bytesWritten;
    wakeReplicationWait?.();
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (alive: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inboundActivityWaiters = inboundActivityWaiters.filter((fn) => fn !== onAlive);
        drainActivityWaiters = drainActivityWaiters.filter((fn) => fn !== onDrainAlive);
        socket.off("close", onDead);
        disconnected.signal.removeEventListener("abort", onDead);
        resolve(alive);
      };
      const onAlive = () => finish(true);
      const onDrainAlive = () => finish(true);
      const onDead = () => finish(false);
      inboundActivityWaiters.push(onAlive);
      if (
        replicationPhase === "waiting_socket_drain" ||
        replicationPhase === "sending_backup" ||
        replicationPhase === "sending_objects" ||
        replicationPhase === "sending_commits"
      ) {
        drainActivityWaiters.push(onDrainAlive);
      }
      socket.once("close", onDead);
      disconnected.signal.addEventListener("abort", onDead, { once: true });
      const timer = setTimeout(
        () => {
          if (
            replicationPhase === "waiting_backup" ||
            replicationPhase === "waiting_shared_backup" ||
            replicationPhase === "installing_backup" ||
            ((replicationPhase === "sending_backup" || replicationPhase === "sending_commits") &&
              !socket.writableNeedDrain &&
              socket.bytesWritten > bytesAtProbeStart)
          ) {
            finish(true);
            return;
          }
          finish(false);
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
    });
  };
  // Same-instance reconnects evict stale half-open sockets immediately; distinct or legacy instances
  // run a bounded keepalive probe first so live owners stay protected against duplicate ping-pong.
  const startReplication = async (
    node: string,
    frame: Extract<ReplicationFrame, { readonly type: "replica.start" }>,
  ): Promise<void> => {
    replicationMode = true;
    const key = replicationSlotKey({ nodeId: node, repoId: frame.repoId });
    const probeTimeoutMs =
      options.replicationProbeTimeoutMs ?? daemonProtocolFleetPolicy.defaultValue.transport.connectTimeoutMs;
    for (;;) {
      const previous = replicationOwners.get(key);
      if (!previous || previous.socket === socket || previous.socket.destroyed) break;
      if (frame.daemonInstanceId !== undefined && previous.daemonInstanceId === frame.daemonInstanceId) {
        previous.evict("Superseded by reconnecting replication stream from the same daemon instance.");
        break;
      }
      const alive = await awaitProbeForIncoming(previous, probeTimeoutMs, disconnected.signal);
      if (disconnected.signal.aborted || socket.destroyed) return;
      if (alive) {
        if (replicationOwners.get(key) === previous && !previous.socket.destroyed) {
          recordFailure(
            new FleetFault(
              "replica_duplicate_connection",
              "This node already has a live replication connection for this repository",
            ),
            "replica_duplicate_connection",
          );
          socket.end(
            serializeReplicationFrame({
              type: "replica.reject",
              code: "replica_duplicate_connection",
              message:
                "replica_duplicate_connection: This node already has a live replication connection for this repository; stop the other daemon before retrying.",
              centerBuildCommit: daemonBuildStamp().commit,
              taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
            }),
          );
          return;
        }
      } else if (replicationOwners.get(key) === previous) {
        previous.evict("Evicted unresponsive half-open replication connection after keepalive probe timeout.");
      }
    }
    if (disconnected.signal.aborted || socket.destroyed) return;
    const sendRetirementNotice = (message = "Node admission was revoked.") => {
      if (socket.destroyed || socket.writableEnded || replicationSuperseded) return;
      replicationSuperseded = true;
      const normalized = message.length > 0 ? message.slice(0, 512) : "Node admission was revoked.";
      const error = new FleetFault("node_retired", normalized);
      const terminal = serializeReplicationFrame({
        type: "replica.failure",
        code: error.code,
        message: error.message,
      });
      socket.end(terminal);
      disconnected.abort(error);
    };
    const owner: ReplicationOwnerEntry = {
      socket,
      ...(frame.daemonInstanceId === undefined ? {} : { daemonInstanceId: frame.daemonInstanceId }),
      evict: (reason) => {
        if (replicationSuperseded) return;
        replicationSuperseded = true;
        sessionFailure = true;
        if (replicationOwners.get(key) === owner) replicaStatus.clearActivity({ nodeId: node, repoId: frame.repoId });
        const err = new FleetFault("replica_connection_evicted", reason, true);
        disconnected.abort(err);
        socket.destroy(err);
      },
      sendRetirementNotice: () => sendRetirementNotice(),
      probeLiveness: (timeoutMs) => {
        if (activeReplicationProbe) return activeReplicationProbe;
        activeReplicationProbe = probeOwnerLiveness(timeoutMs).finally(() => {
          activeReplicationProbe = null;
        });
        return activeReplicationProbe;
      },
    };
    replicationOwners.set(key, owner);
    replicationRepoId = frame.repoId;
    replicationStarted = true;
    nodeSessions.online(node, frame.repoId);
    socket.once("close", () => {
      if (replicationOwners.get(key) === owner) {
        replicationOwners.delete(key);
        replicaStatus.clearActivity({ nodeId: node, repoId: frame.repoId });
        if (!connectedReplicationNodeIds(replicationOwners).has(node)) options.onNodeDisconnected?.(node);
      }
    });
    replicationFrames.unshift(frame);
    if (pendingReplicationChunks.length > 0) {
      const queued = pendingReplicationChunks.splice(0);
      pendingReplicationBytes = 0;
      for (const buffered of queued) {
        for (const bufferedFrame of replicationDecoder.push(buffered)) handleReplicationFrame(bufferedFrame);
      }
    }
    if (!options.onReplicationStart) {
      socket.destroy(new FleetFault("replication_unavailable", "Replication is unavailable."));
      return;
    }
    const control: ReplicationSessionControl = {
      setPhase: (phase) => {
        replicationPhase = phase;
      },
      registerWakeWait: (wake) => {
        wakeReplicationWait = wake;
        return () => {
          if (wakeReplicationWait === wake) wakeReplicationWait = null;
        };
      },
      sendRetirementNotice,
    };
    void options
      .onReplicationStart(node, accessToken, frame, replicationPeer, disconnected.signal, control)
      .catch((error) => {
        if (replicationSuperseded) return;
        if (error instanceof FleetFault && error.code === "node_retired") {
          sendRetirementNotice(error.message);
          return;
        }
        // A definite admission fault must survive a peer closing while its authority check resolves.
        const peerGone = disconnected.signal.aborted || peerDisconnected(socket, error);
        if ((error instanceof FleetFault && error.code !== "connection_closed") || (!sessionFailure && !peerGone))
          recordFailure(error, "replication_failed");
        else if (peerGone) peerDisconnectSuppressed = true;
        // A peer that went away aborts its stream; any other end is a center failure worth reporting.
        if (!peerGone)
          (options.onError ?? ((entry) => console.error("[fleet-center] replication failed", entry)))({
            nodeId: node,
            messageId: null,
            error,
          });
        if (error instanceof FleetFault && error.code === "CENTER_MOVED") socket.end();
        else socket.destroy(peerGone ? undefined : error instanceof Error ? error : new Error(String(error)));
      });
  };
  socket.on("data", (chunk) => {
    // A cut session stops processing: lines still buffered on it never reach a handler.
    if (socket.destroyed || retirementRequest) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (replicationMode) {
          for (const frame of replicationDecoder.push(chunk.subarray(offset))) handleReplicationFrame(frame);
          return;
        }
        if (pendingReplicationStart !== null) {
          const tail = Buffer.from(chunk.subarray(offset));
          pendingReplicationBytes += tail.byteLength;
          if (pendingReplicationBytes > REPLICATION_MANIFEST_FRAME_BYTES)
            throw new Error(`replication pending frame exceeds capacity; frameBytes=${pendingReplicationBytes}`);
          pendingReplicationChunks.push(tail);
          return;
        }
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline < 0 ? chunk.length : newline + 1;
        const slice = chunk.subarray(offset, end);
        offset = end;
        for (const line of reader.push(slice)) {
          let looksReplication = false;
          try {
            const candidate = JSON.parse(line) as { type?: unknown; repoId?: unknown };
            looksReplication = candidate.type === "replica.start" && typeof candidate.repoId === "string";
          } catch (error) {
            consumeKnownError(error);
            looksReplication = false;
          }
          if (looksReplication) {
            const frame = parseReplicationFrame(line);
            if (frame.type === "replica.start") {
              if (nodeId === null) {
                // The Fleet hello and replication start may arrive in one TCP
                // chunk. Hold the start until hello authentication completes;
                // runWalSender consumes it from the peer queue after admission.
                pendingReplicationStart = frame;
                continue;
              }
              void startReplication(nodeId, frame).catch((error) => {
                if (!replicationSuperseded) recordFailure(error, "replication_failed");
                socket.destroy(error instanceof Error ? error : new Error(String(error)));
              });
            }
          } else {
            let parsed: FleetFrameV1;
            try {
              parsed = parseFleetFrame(line);
            } catch (error) {
              recordFailure(error, "invalid_frame");
              let messageId = "invalid";
              try {
                const candidate = JSON.parse(line) as { messageId?: unknown };
                if (typeof candidate.messageId === "string") messageId = candidate.messageId;
              } catch (parseError) {
                consumeKnownError(parseError);
              }
              void enqueue(
                immediate({
                  schema: "fleet.error/v1",
                  messageId: mid(messageId, "invalid-frame"),
                  inReplyTo: messageId,
                  code: "invalid_frame",
                  message: error instanceof Error ? error.message : String(error),
                  retryable: daemonProtocolFleetPolicy.defaultValue.fleet.invalidFrameRetryable,
                  resumeOffset: null,
                }),
              ).catch((enqueueError) => consumeKnownError(enqueueError));
              continue;
            }
            let frame: FleetFrameV1 | null;
            try {
              frame = transfers.push(parsed);
            } catch (error) {
              if (!(error instanceof FleetTransferError)) {
                consumeKnownError(error);
                throw error;
              }
              void enqueue(
                immediate({
                  schema: "fleet.error/v1",
                  messageId: mid(error.correlationId, "transfer-error"),
                  inReplyTo: error.correlationId,
                  code: error.code,
                  message: error.message,
                  retryable: error.retryable,
                  resumeOffset: null,
                }),
              ).catch((enqueueError) => {
                consumeKnownError(enqueueError);
              });
              continue;
            }
            if (frame !== null)
              void dispatch(frame).catch((error: unknown) => {
                // dispatch is fire-and-forget; a peer closing during an error reply is a normal session end.
                if (!peerDisconnected(socket, error))
                  (options.onError ?? ((entry) => console.error("[fleet-center] dispatch failed", entry)))({
                    nodeId,
                    // A failed error reply belongs to the session, not to the handled request.
                    messageId: null,
                    error,
                  });
              });
          }
        }
      }
    } catch (error) {
      consumeKnownError(error);
      recordFailure(error, "invalid_frame");
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on("end", () => {
    try {
      if (replicationMode) replicationDecoder.finish();
      else reader.finish();
    } catch (error) {
      consumeKnownError(error);
      recordFailure(error, "invalid_frame");
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  // The request owns this delivery, including its observation callbacks. No correlation table
  // is needed: a transport error goes through the same pump as a successful result.
  const errorReply = (error: unknown, frame: FleetFrameV1): Delivery => {
    const contractError = error instanceof FleetContractError;
    const fault =
      error instanceof FleetFault
        ? error
        : new FleetFault(
            contractError ? "invalid_frame" : (runtimeErrorCode(error) ?? "handler_failed"),
            error instanceof Error ? error.message : String(error),
          );
    if (frame.schema === "fleet.session.hello/v1" || contractError) recordFailure(fault, fault.code);
    if (
      fault.code === "replica_delivery_fenced" ||
      fault.code === "replica_delivery_stalled" ||
      (!contractError && !(error instanceof FleetFault))
    )
      (options.onError ?? ((entry) => console.error("[fleet-center] transport handler failed", entry)))({
        nodeId,
        messageId: frame.messageId,
        error,
      });
    return {
      ...immediate({
        schema: "fleet.error/v1",
        messageId: mid(frame.messageId, "error"),
        inReplyTo: frame.messageId,
        code: fault.code,
        message: fault.message,
        retryable: fault.retryable,
        resumeOffset: fault.resumeOffset,
        ...(fault.centerMoved === undefined ? {} : { centerMoved: fault.centerMoved }),
      }),
      onComplete: () => {
        if (fault.code === "authentication_failed") socket.end();
      },
    };
  };
  const dispatch = async (frame: FleetFrameV1) => {
    try {
      const frameRepoId = "repoId" in frame && typeof frame.repoId === "string" ? frame.repoId : undefined;
      const isSwitchoverTargetControl =
        frame.schema === "fleet.switchover.status/v1" ||
        frame.schema === "fleet.switchover.slots.stage/v1" ||
        frame.schema === "fleet.switchover.activate/v1" ||
        frame.schema === "fleet.switchover.invalidate/v1";
      if (frameRepoId !== undefined) {
        const moved = readListenerCenterRelocated(options, frameRepoId, isSwitchoverTargetControl);
        if (moved) throw centerMovedFleetFault(moved);
        const writeSchema =
          frame.schema === "fleet.doc.submit/v1" ||
          frame.schema === "fleet.task.command/v1" ||
          frame.schema === "fleet.schedule.command/v1" ||
          frame.schema === "fleet.runtime.event/v1" ||
          frame.schema === "fleet.runtime.archive/v1" ||
          frame.schema.startsWith("fleet.upload.");
        if (writeSchema && readListenerCenterMigrating(options, frameRepoId))
          throw centerMigratingFleetFault(frameRepoId);
      } else if (options.centerRelocated) {
        const hasAttachedSibling = options.host
          ? options.host
              .status()
              .repos.some(
                (repo) => repo.state === "attached" && readListenerCenterRelocated(options, repo.repoId) === null,
              )
          : false;
        if (!hasAttachedSibling) throw centerMovedFleetFault(options.centerRelocated);
      }
      if (nodeId === null) {
        if (frame.schema === "fleet.edge.join.status/v1") {
          if (!options.edgeJoinStatus)
            throw new FleetFault("edge_join_unavailable", "Edge join status is unavailable.");
          const status = await options.edgeJoinStatus({ joinId: frame.joinId, accessToken: frame.accessToken });
          helloAdmitted();
          await enqueue(
            immediate({
              schema: "fleet.edge.join.status.result/v1",
              messageId: mid(frame.messageId, "status"),
              inReplyTo: frame.messageId,
              ...status,
            }),
          );
          socket.end();
          return;
        }
        if (frame.schema === "fleet.edge.join/v1") {
          if (!options.edgeJoin) throw new FleetFault("edge_join_unavailable", "Edge join is unavailable.");
          const admitted = await options.edgeJoin({
            joinId: frame.joinId,
            inviteToken: frame.inviteToken,
            ...(frame.recovery ? { recovery: frame.recovery } : {}),
            accessToken: frame.accessToken,
          });
          helloAdmitted();
          await enqueue(
            immediate({
              schema: "fleet.edge.join.result/v1",
              messageId: mid(frame.messageId, "edge-join"),
              inReplyTo: frame.messageId,
              ...admitted,
            }),
          );
          socket.end();
          return;
        }
        if (frame.schema !== "fleet.session.hello/v1")
          throw new FleetFault("authentication_failed", "Machine credential was rejected.");
        // The connection joins its node's session set before authentication resolves, so an
        // unregistration landing mid-handshake cuts this socket instead of letting a stale
        // authenticate verdict revive the connection afterwards.
        const helloNodeId = frame.nodeId,
          live = sessions.get(helloNodeId) ?? new Set<TLSSocket>();
        sessions.set(helloNodeId, live.add(socket));
        socket.once("close", () => untrackSocket(helloNodeId));
        if (!(await options.authenticate(frame.nodeId, frame.credential, connectionSource)))
          throw new FleetFault("authentication_failed", "Machine credential was rejected.");
        if (socket.destroyed) return;
        helloAdmitted();
        nodeId = frame.nodeId;
        for (const capability of frame.capabilities ?? []) sessionCapabilities.add(capability);
        nodeSessions.hello(nodeId, frame.buildCommit ?? null, frame.runtimeInstances);
        if (!isFleetProtocolVersionCompatible(frame.protocolVersion))
          throw new FleetFault(
            "protocol_version_unsupported",
            `Fleet protocol ${frame.protocolVersion} is incompatible with center ${currentFleetProtocolVersion}; ` +
              `node ${nodeId} build=${frame.buildCommit ?? "unknown"}, center build=${daemonBuildStamp().commit ?? "unknown"}. ` +
              "Run ha edge upgrade on the edge node (and update the center if behind) before retrying.",
          );
        accessToken = frame.accessToken;
        const queuedReplicationStart = pendingReplicationStart;
        pendingReplicationStart = null;
        const centerBuildCommit = daemonBuildStamp().commit,
          loginAuthority = (await options.loginAuthority?.(nodeId)) ?? null,
          versionWarning =
            frame.buildCommit !== undefined &&
            frame.buildCommit !== null &&
            centerBuildCommit !== null &&
            frame.buildCommit !== centerBuildCommit
              ? `Fleet build differs (center=${centerBuildCommit.slice(0, 12)}, edge=${frame.buildCommit.slice(0, 12)}); upgrade with ha edge upgrade.`
              : undefined;
        options.onVersionWarning?.(nodeId, versionWarning ?? null);
        await enqueue(
          immediate({
            schema: "fleet.session.ready/v1",
            messageId: mid(frame.messageId, "session"),
            inReplyTo: frame.messageId,
            sessionId: digestId(nodeId, String(Date.now())),
            maxFrameBytes: FLEET_FRAME_BYTES,
            chunkBytes: FLEET_CHUNK_BYTES,
            centerBuildCommit,
            ...(versionWarning === undefined ? {} : { versionWarning }),
            loginAuthority: loginAuthorityForSession(loginAuthority, frame.capabilities),
          }),
        );
        if (queuedReplicationStart && !socket.destroyed && !disconnected.signal.aborted) {
          void startReplication(nodeId, queuedReplicationStart).catch((error) => {
            if (!replicationSuperseded) recordFailure(error, "replication_failed");
            socket.destroy(error instanceof Error ? error : new Error(String(error)));
          });
        }
        return;
      }
      if (frame.schema === "fleet.session.hello/v1")
        throw new FleetFault("hello_replayed", "Session hello is only valid as the first frame.");
      if ("repoId" in frame && typeof frame.repoId === "string") window.requestRepos.set(frame.messageId, frame.repoId);
      await enqueue(
        await handle(
          nodeId,
          frame,
          window,
          () => socket.destroyed,
          disconnected.signal,
          (progress) => enqueue(immediate(progress)),
          (error) => errorReply(error, frame),
        ),
        frame,
      );
    } catch (error) {
      consumeKnownError(error);
      await enqueue(errorReply(error, frame), frame).catch((deliveryError: unknown) => {
        if (peerDisconnected(socket, deliveryError)) return;
        throw deliveryError;
      });
    } finally {
      window.requestRepos.delete(frame.messageId);
      if (retirementRequest === frame) socket.end();
    }
  };
}

export function immediate(frame: FleetFrameV1): Delivery {
  return {
    key: null,
    frames: (async function* () {
      yield frame;
    })(),
  };
}

export function loadState(file: string): State {
  if (!existsSync(file)) return { uploads: {} };
  const value = JSON.parse(readFileSync(file, "utf8")) as State & Record<string, unknown>;
  if (!value.uploads || "transfers" in value || "cursors" in value)
    throw new Error("Fleet durable state contains retired delivery state");
  return { uploads: value.uploads };
}

export function writeCenterDurableJson(file: string, value: unknown): void {
  writeFileDurably(file, `${JSON.stringify(value)}\n`);
}

/** Same bytes as {@link writeCenterDurableJson}, flushed off the main thread. */
export function writeCenterDurableJsonAsync(file: string, value: unknown): Promise<void> {
  return writeFileDurablyAsync(file, `${JSON.stringify(value)}\n`);
}

export function ownedUpload(state: State, nodeId: string, uploadId: string): Upload {
  const upload = state.uploads[uploadId];
  if (!upload || upload.nodeId !== nodeId || upload.descriptor)
    throw new FleetFault("upload_unknown", "Upload is unknown, completed, or belongs to another node.");
  return upload;
}

export function wireCut(cut: { readonly revision: number; readonly headDigest: string }): FleetCut {
  return { revision: cut.revision, headDigest: cut.headDigest, schemaGeneration: 0 };
}

async function untilAborted<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return await operation();
}

export function digestId(...parts: string[]): string {
  return nonCryptoHex(parts.join("\0"), 32);
}

export function mid(seed: string, suffix: string): string {
  return `${seed.slice(0, 64)}_${suffix}`.slice(0, 96);
}
