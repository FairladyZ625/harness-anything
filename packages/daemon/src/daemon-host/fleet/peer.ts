import { CANONICAL_EVENT_WAIT_MAX_MS } from "@harness-anything/kernel/internal/ports/canonical-event-page.ts";
// dec_9284BD6119D453EEECEED62450: authenticated command transport; replication uses its own stream.
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { uploadFleetChange, uploadFleetFile } from "./upload-client.ts";
import { encodeFleetFrames, FleetTransferAssembler } from "./command-transfer.ts";
import { createFleetConnectionPool, type FleetConnectionPool } from "./fleet-connection-pool.ts";
import { tlsPeerIdentityOptions } from "../tls-ca-certificate.ts";
import { checkServerIdentity, connect, type TLSSocket } from "node:tls";
import { createHash, hash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  CENTER_MOVED_DETAILS_CAPABILITY,
  ReplicationDecoder,
  ReplicationError,
  serializeReplicationFrame,
  serializeReplicationWireFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../../fleet-sync/fleet/protocol.ts";
import { openWalReceiverGeneration, runWalReceiver } from "./walreceiver.ts";
import {
  installReplicaGeneration,
  scheduleReplicaContentObjectCollection,
  readReplicaGeneration,
  clearReplicaQuarantine,
  collectExpiredQuarantinedReplica,
  quarantineReplicaView,
  removeStagingDirectory,
  replicaQuarantinePresent,
  replicaSharedObjectRoot,
  replicaGenerationReaders,
  revokeReplicaView,
  updateReplicaGenerationPosition,
} from "../../fleet-sync/fleet/replica-generation.ts";
import type { BaseBackupMetadata } from "@harness-anything/storage";
import {
  consumeKnownError,
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  dispatchLifecycleSummary,
  TASK_EVENT_SHAPE_COMPAT_VERSION,
  type DispatchLifecycleRead,
  type LedgerCutIdentity,
} from "@harness-anything/kernel";
import type { DaemonTaskDispatchesResult } from "../protocol/daemon-protocol.contract.ts";
import {
  FleetUtf8LineDecoder,
  currentFleetProtocolVersion,
  FLEET_SESSION_CAPABILITY,
  parseFleetFrame,
  serializeFleetFrame,
  type FleetDeviceLoginNotice,
  type FleetDescriptor,
  type FleetFrameV1,
  type FleetLoginAuthority,
  type FleetRuntimeInstanceSummary,
  type FleetTaskAction,
} from "./command-protocol.ts";
import { toAgentRuntimeInstanceView } from "../agent-entities.ts";
import { daemonBuildStamp } from "../build-identity.ts";
import type { ResourceBudget } from "./resource-budget.ts";
import { createResourceBudget, DOC_SHOW_BUDGET_LIMITS } from "./resource-budget.ts";
const edgeCommandResourceBudget = createResourceBudget(DOC_SHOW_BUDGET_LIMITS);
export interface FleetEdgeChange {
  readonly path: string;
  readonly body: string | Buffer;
  readonly baseBlobSha256?: string | null;
  readonly policyId?: string;
  readonly mediaType?: string;
}
export interface FleetPeerOptions {
  readonly readAccessToken?: (rejectedAccessToken?: string) => Promise<string | undefined>;
  readonly sessionCapabilities?: readonly string[];
  readonly executionCredential?: string;
  readonly runtimeInstances?: readonly FleetRuntimeInstanceSummary[] | (() => readonly FleetRuntimeInstanceSummary[]);
  readonly hostname?: string;
  readonly port: number;
  readonly ca: string | Buffer;
  readonly servername?: string;
  readonly spkiSha256?: string;
  /** Verify peer identity by pre-provisioned leaf SPKI pin, validity window, and SAN without requiring a local root CA. */
  readonly spkiPinOnly?: boolean;
  readonly nodeId: string;
  readonly credential: string;
  readonly repoId: string;
  readonly timeoutMs?: number;
  readonly onFrame?: (frame: FleetFrameV1) => void;
  readonly signal?: AbortSignal;
  /** Shared edge-side admission ledger for inbound and outbound bulk transfers. */
  readonly commandResourceBudget?: ResourceBudget;
  /** Protocol fixture override; normal callers use this daemon's build stamp. */
  readonly buildCommit?: string | null;
  /**
   * When set, RPCs reuse one post-hello TLS session instead of handshaking per call.
   * Replication sockets stay on `openDedicatedPeer` and must not use this pool.
   */
  readonly connectionPool?: FleetConnectionPool;
}
export interface FleetWriteClientOptions extends FleetPeerOptions {
  readonly taskId?: string;
  readonly changes: readonly FleetEdgeChange[];
  readonly baseLedgerSha?: LedgerCutIdentity;
  readonly onAssigned?: (assigned: Extract<FleetFrameV1, { schema: "fleet.repo.metadata.result/v1" }>) => void;
  readonly executionId?: string | null;
  readonly channel: "collaborator" | "replica";
}
export interface FleetWriteClientResult {
  readonly descriptors: readonly FleetDescriptor[];
  readonly center: Extract<FleetFrameV1, { schema: "fleet.doc.result/v1" }>;
}
export class FleetRemoteError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly resumeOffset: number | null;
  readonly centerMoved?: {
    readonly newExternalUrl: string;
    readonly newLoginUrl: string;
    readonly newEpoch: number;
    readonly spkiSha256: string;
  };
  constructor(frame: Extract<FleetFrameV1, { schema: "fleet.error/v1" }>, versionWarning?: string | null) {
    super(`${frame.code}: ${frame.message}${versionWarning ? ` ${versionWarning}` : ""}`);
    this.name = "FleetRemoteError";
    this.code = frame.code;
    this.retryable = frame.retryable;
    this.resumeOffset = frame.resumeOffset;
    this.centerMoved = frame.centerMoved;
  }
}

export type FleetPeer = Awaited<ReturnType<typeof openDedicatedPeer>>;
type FleetRequestContext = Pick<FleetPeerOptions, "readAccessToken" | "onFrame" | "signal" | "commandResourceBudget">;

/** Three missed center keepalives (REPLICATION_KEEPALIVE_MS, center-listener.ts). */
const REPLICATION_IDLE_TIMEOUT_MS = daemonProtocolFleetPolicy.defaultValue.fleet.replicationIdleTimeoutMs;

export interface FleetReplicaStreamOptions extends FleetPeerOptions {
  readonly daemonInstanceId?: string;
  readonly resumeOnly?: boolean;
  readonly onRevoked?: () => void;
  readonly viewRoot: string;
  readonly diskQuotaBytes: number;
  /**
   * A streaming replica that hears nothing for this long treats the connection as dead and fails the
   * session, so the owner reconnects. The center sends `replica.progress` every keepalive interval
   * (15 s); the default allows three to go missing. Not applied while a base backup is awaited.
   */
  readonly idleTimeoutMs?: number;
  /** Called with each position the replica acknowledged as durably applied and queryable. */
  readonly onApplied?: (
    position: import("@harness-anything/storage").ReplicationPosition,
    changedPaths?: readonly string[],
  ) => void | Promise<void>;
  readonly onVersionWarning?: (warning: FleetVersionWarning | null) => void;
  readonly onCenterBuildCommit?: (centerBuildCommit: string | null) => void;
}
export interface FleetVersionWarning {
  readonly centerBuildCommit: string;
  readonly localBuildCommit: string;
  readonly upgradeCommand: "ha edge upgrade";
  readonly message: string;
}
export interface FleetEdgeView {
  readonly current: (repoId: string, viewId: string) => Readonly<Record<string, unknown>> | null;
  readonly close: () => void;
}
export function openFleetEdgeView(rootDir: string, _quotaBytes: number): FleetEdgeView {
  return {
    current: (repoId, viewId) => {
      const generation = readReplicaGeneration(path.join(rootDir, "repos", repoId, "views", viewId));
      return generation
        ? {
            cut: {
              revision: generation.metadata.position.revision,
              headDigest: `sha256:${generation.metadata.position.history}:${generation.metadata.position.sequence}`,
            },
            manifestDigest: "",
            viewId,
          }
        : null;
    },
    close: () => undefined,
  };
}
export function fleetReplicaDiskUsage(root: string): number {
  if (!existsSync(root)) return 0;
  const visit = (file: string): number => {
    const info = statSync(file);
    return info.isFile()
      ? info.size
      : info.isDirectory()
        ? readdirSync(file).reduce((n, name) => n + visit(path.join(file, name)), 0)
        : 0;
  };
  return visit(root);
}
/** Received frames/bytes held before the stream stops reading; 16 MiB high / 4 MiB low. */
const queuedFramesHigh = 256,
  queuedFramesLow = 64,
  queuedBytesHigh = 16 * 1024 * 1024,
  queuedBytesLow = 4 * 1024 * 1024;
const queuedFrameBytes = (frame: ReplicationFrame): number =>
  frame.type === "replica.data.bin"
    ? frame.data.byteLength
    : frame.type === "replica.data"
      ? Buffer.byteLength(frame.data, "base64")
      : 1024;
/** Local scheduling hint only: checks JWT exp/iat to refresh before the center's authorize check sees an expired token. */
function jwtAccessTokenNeedsRefresh(token: string | undefined, nowMs = Date.now()): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return false;
  let claims: Record<string, unknown>;
  try {
    const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown;
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return false;
    claims = decoded as Record<string, unknown>;
  } catch {
    return false;
  }
  const exp = claims.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return false;
  const expiresAtMs = exp * 1_000,
    iat = claims.iat,
    lifespanMs = typeof iat === "number" && Number.isFinite(iat) && exp > iat ? (exp - iat) * 1_000 : 300_000,
    marginMs = Math.min(60_000, Math.max(15_000, Math.floor(lifespanMs / 3)));
  return nowMs >= expiresAtMs - marginMs;
}
function helloRuntimeInstances(
  source: FleetPeerOptions["runtimeInstances"],
): readonly FleetRuntimeInstanceSummary[] | undefined {
  if (source === undefined) return undefined;
  const instances = typeof source === "function" ? source() : source;
  return instances.map(toAgentRuntimeInstanceView);
}
function decodeSynchronousChunk<T>(
  decode: () => readonly T[],
): { readonly failed: false; readonly items: readonly T[] } | { readonly failed: true; readonly error: unknown } {
  try {
    return { failed: false, items: decode() };
  } catch (error) {
    return { failed: true, error };
  }
}
/**
 * One resident replication stream for this node and repository: base backup when needed, then
 * ordered commits until the connection fails or the signal aborts. It never returns normally;
 * the caller owns reconnecting.
 */
export async function runFleetReplicaStream(options: FleetReplicaStreamOptions): Promise<never> {
  const viewRoot = path.join(options.viewRoot, "repos", options.repoId, "views", options.nodeId),
    generations = replicaGenerationReaders(viewRoot),
    signal = options.signal ?? new AbortController().signal;
  await collectExpiredQuarantinedReplica(viewRoot);
  const quarantine = () => {
    quarantineReplicaView(viewRoot);
    options.onRevoked?.();
  };
  const socket = await peerSocket(options),
    decoder = new ReplicationDecoder(),
    queue: ReplicationFrame[] = [],
    waiters: { readonly resolve: (frame: ReplicationFrame) => void; readonly reject: (error: Error) => void }[] = [];
  let closed: Error | null = null,
    queuedBytes = 0,
    replicationAdmitted = false,
    failureReport: Promise<void> | undefined;
  socket.on("error", (error) => {
    closed ??= error;
  });
  socket.once("close", () => {
    closed ??= new Error("replication connection closed");
    for (const waiter of waiters.splice(0)) waiter.reject(closed);
  });
  const abortConnection = () => socket.destroy(signal.reason);
  signal.addEventListener("abort", abortConnection, { once: true });
  const failReplicationSession = (error: unknown): void => {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (!("code" in failure)) (failure as Error & { code: string }).code = "invalid_frame";
    if (!closed) {
      // The existing replica health/lifecycle path persists this message after the socket is gone.
      failure.message += `; peer=${JSON.stringify({
        host: options.hostname ?? "127.0.0.1",
        port: options.port,
        servername: options.servername ?? "localhost",
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
        repoId: options.repoId,
        localNodeId: options.nodeId,
      })}`;
      closed = failure;
      if (replicationAdmitted && !socket.destroyed && socket.writable) {
        // Decoder failures cannot reach the receiver's apply-failure path. Flush the existing
        // failure frame before closing so the center can retain the reason, including v2 rejects.
        failureReport = new Promise<void>((resolve) => {
          socket.once("close", resolve);
          const code = "code" in failure && typeof failure.code === "string" ? failure.code : "invalid_frame";
          socket.end(
            serializeReplicationFrame({ type: "replica.failure", code, message: failure.message.slice(0, 512) }),
            resolve,
          );
        });
      }
    }
    for (const waiter of waiters.splice(0)) waiter.reject(closed);
    if (!failureReport) socket.destroy();
  };
  let opened: ReturnType<typeof openWalReceiverGeneration> | null = null;
  // null: this batch installed a base backup, so its changed paths are unknown.
  let pendingChangedPaths: Set<string> | null = new Set<string>();
  try {
    // The center admits a replica on the node owner's signed-in session; the hello is the only
    // frame of this conversation that can carry it. When the old login authority is already down
    // during a center switchover, still send the hello and probe replica.start so a relocated
    // center can return CENTER_MOVED before falling back to the original token error.
    const tokenOutcome:
      | { readonly failed: false; readonly token: string | undefined }
      | { readonly failed: true; readonly error: unknown } = await (async () => {
      try {
        return { failed: false as const, token: await options.readAccessToken?.() };
      } catch (error) {
        return { failed: true as const, error };
      }
    })();
    const accessToken = tokenOutcome.failed ? undefined : tokenOutcome.token;
    let activeAccessToken = accessToken;
    signal.throwIfAborted();
    if (closed) throw closed;
    try {
      await new Promise<void>((resolve, reject) => {
        const commandDecoder = new FleetUtf8LineDecoder();
        const onData = (chunk: Buffer) => {
          // Decode synchronously inside the socket "data" handler: Promise microtasks run AFTER
          // Node's process.nextTick("close"), which otherwise turns socket.end(replica.failure)
          // into a generic "replication connection closed" before the terminal frame is decoded.
          const outcome = decodeSynchronousChunk(() => {
            for (const line of commandDecoder.push(chunk)) {
              const frame = parseFleetFrame(line);
              if (frame.schema === "fleet.error/v1") throw new FleetRemoteError(frame);
              if (frame.schema === "fleet.session.ready/v1") return [frame] as const;
            }
            return [] as const;
          });
          if (outcome.failed) {
            socket.off("data", onData);
            socket.off("close", onClose);
            failReplicationSession(outcome.error);
            reject(closed ?? outcome.error);
            return;
          }
          const frame = outcome.items[0];
          if (!frame) return;
          const localBuildCommit = daemonBuildStamp().commit;
          const centerBuildCommit =
            typeof frame.centerBuildCommit === "string" && frame.centerBuildCommit.trim().length > 0
              ? frame.centerBuildCommit.trim().toLowerCase()
              : null;
          options.onCenterBuildCommit?.(centerBuildCommit);
          options.onVersionWarning?.(
            frame.versionWarning && frame.centerBuildCommit && localBuildCommit
              ? {
                  centerBuildCommit: frame.centerBuildCommit,
                  localBuildCommit,
                  upgradeCommand: "ha edge upgrade",
                  message: frame.versionWarning,
                }
              : null,
          );
          replicationAdmitted = true;
          socket.off("data", onData);
          socket.off("close", onClose);
          socket.on("data", (data: Buffer) => {
            const batch = decodeSynchronousChunk(() => decoder.push(data));
            if (batch.failed) {
              failReplicationSession(batch.error);
              return;
            }
            for (const replicated of batch.items) {
              const waiter = waiters.shift();
              if (waiter) waiter.resolve(replicated);
              else {
                queue.push(replicated);
                queuedBytes += queuedFrameBytes(replicated);
              }
            }
            // Stop reading while frames wait: the unread TCP window is what makes the center's
            // drain wait, so a base backup flows at the speed this node writes it.
            if (queue.length >= queuedFramesHigh || queuedBytes >= queuedBytesHigh) socket.pause();
          });
          resolve();
        };
        const onClose = () => reject(closed ?? new Error("replication session was not authenticated"));
        socket.on("data", onData);
        socket.once("close", onClose);
        const helloInstances = helloRuntimeInstances(options.runtimeInstances);
        socket.write(
          serializeFleetFrame({
            schema: "fleet.session.hello/v1",
            messageId: "replication-hello",
            protocolVersion: currentFleetProtocolVersion,
            nodeId: options.nodeId,
            credential: options.credential,
            buildCommit: daemonBuildStamp().commit,
            ...(helloInstances === undefined ? {} : { runtimeInstances: helloInstances }),
            ...(accessToken ? { accessToken } : {}),
          }),
        );
      });
    } catch (helloError) {
      if (helloError instanceof FleetRemoteError && helloError.code === "authorization_denied") {
        quarantine();
        throw helloError;
      }
      if (tokenOutcome.failed && !(helloError instanceof FleetRemoteError && helloError.code === "CENTER_MOVED"))
        throw tokenOutcome.error;
      throw helloError;
    }
    // A crash mid-install leaves staging behind, and one between an install and its collection
    // leaves superseded generations behind.
    await generations.discardStaging();
    await generations.collect();
    const current = generations.retainedGeneration();
    opened = current ? openWalReceiverGeneration(current) : null;
    const target = {
      generationsDir: path.join(viewRoot, "generations"),
      position: () => opened?.position() ?? null,
      install: async (
        archive: string,
        metadata: BaseBackupMetadata,
        size: number,
        sha256: string,
        installOptions?: { readonly stagedObjectsDir?: string; readonly preunpackedDir?: string },
      ) => {
        const installed = await installReplicaGeneration({
          root: viewRoot,
          archive,
          metadata,
          size,
          sha256,
          quotaBytes: options.diskQuotaBytes,
          ...(installOptions?.stagedObjectsDir ? { stagedObjectsDir: installOptions.stagedObjectsDir } : {}),
          ...(installOptions?.preunpackedDir ? { preunpackedDir: installOptions.preunpackedDir } : {}),
        });
        scheduleReplicaContentObjectCollection(viewRoot);
        pendingChangedPaths = null;
        const prior = opened;
        opened = openWalReceiverGeneration(installed);
        if (prior) await prior.close();
        // Superseded generations go now unless a read still pins one; its release collects it.
        await generations.collect();
      },
      apply: (
        commit: import("@harness-anything/storage").ReplicationCommit<
          Iterable<import("@harness-anything/storage").SqliteEventRow>
        >,
      ) => {
        if (!opened) throw new Error("replica generation is unavailable");
        opened.apply(commit);
      },
      installObject: async (sha256: string, file: string) => {
        if (!opened) throw new Error("replica generation is unavailable");
        await opened.installObject(sha256, file);
      },
      project: async (_position: import("@harness-anything/storage").ReplicationPosition) => {
        if (!opened) throw new Error("replica generation is unavailable");
        await opened.project(_position);
      },
      updatePosition: (position: import("@harness-anything/storage").ReplicationPosition) =>
        updateReplicaGenerationPosition(viewRoot, position),
      changedPaths: (paths: readonly string[]) => {
        if (pendingChangedPaths) for (const changed of paths) pendingChangedPaths.add(changed);
      },
      reset: async () => {
        const prior = opened;
        opened = null;
        await prior?.close();
        // A center-requested basebackup can be retried after a transport cut.
        // Keep the latest complete split-object staging directory for that reconnect.
        await generations.discardStaging();
      },
      quarantine,
      restore: () => {
        if (replicaQuarantinePresent(viewRoot)) {
          clearReplicaQuarantine(viewRoot);
          pendingChangedPaths = null;
        }
      },
      revoke: async () => {
        revokeReplicaView(viewRoot);
        clearReplicaQuarantine(viewRoot);
        options.onRevoked?.();
        const prior = opened;
        opened = null;
        await prior?.close();
        await generations.discardStaging({ preserveResumable: false });
        await generations.collect();
        if (!generations.hasPins()) await removeStagingDirectory(replicaSharedObjectRoot(viewRoot));
      },
    };
    const replicationPeer: ReplicationPeer = {
      send: async (frame) => {
        // Allow the receiver loop to consume an already-buffered terminal failure/reject frame
        // (such as node_retired) instead of masking it with a generic close error on ACK/write.
        if (queue.some((queued) => queued.type === "replica.failure" || queued.type === "replica.reject")) return;
        if (closed) throw closed;
        if (socket.destroyed || socket.writableEnded) throw new Error("replication connection closed");
        const flushed = socket.write(serializeReplicationWireFrame(frame));
        if (frame.type === "replica.ack") {
          const changedPaths = pendingChangedPaths;
          pendingChangedPaths = new Set();
          await options.onApplied?.(frame.applied, changedPaths ? [...changedPaths] : undefined);
        }
        if (!flushed) {
          await new Promise<void>((resolve) => {
            if (socket.closed || socket.destroyed) return resolve();
            const cleanup = (): void => {
              socket.removeListener("drain", done);
              socket.removeListener("error", done);
              socket.removeListener("close", done);
            };
            const done = (): void => {
              cleanup();
              resolve();
            };
            socket.once("drain", done);
            socket.once("error", done);
            socket.once("close", done);
          });
          if (queue.some((queued) => queued.type === "replica.failure" || queued.type === "replica.reject")) return;
          if (closed) throw closed;
        }
      },
      receive: async (receiveSignal) => {
        receiveSignal?.throwIfAborted();
        const queued = queue.shift();
        if (queued) queuedBytes = Math.max(0, queuedBytes - queuedFrameBytes(queued));
        if (socket.isPaused() && queue.length <= queuedFramesLow && queuedBytes <= queuedBytesLow) socket.resume();
        if (queued) return queued;
        if (closed) throw closed;
        return new Promise<ReplicationFrame>((resolve, reject) => {
          const abort = () => reject(receiveSignal?.reason ?? new Error("replication aborted"));
          receiveSignal?.addEventListener("abort", abort, { once: true });
          const settle = () => {
            clearTimeout(idle);
            receiveSignal?.removeEventListener("abort", abort);
          };
          const waiter = {
            resolve: (frame: ReplicationFrame) => {
              settle();
              resolve(frame);
            },
            reject: (error: Error) => {
              settle();
              reject(error);
            },
          };
          // Silence past the keepalive budget is a dead connection (sleep, NAT reset, suspended VM),
          // which TCP may never report. Only a streaming replica expects keepalives; a center still
          // building a base backup sends nothing until the package.
          const idle =
            target.position() === null
              ? undefined
              : setTimeout(() => {
                  const at = waiters.indexOf(waiter);
                  if (at >= 0) waiters.splice(at, 1);
                  socket.destroy();
                  waiter.reject(
                    Object.assign(new Error("replication keepalive missed: the center connection is silent"), {
                      code: "replica_keepalive_missed",
                    }),
                  );
                }, options.idleTimeoutMs ?? REPLICATION_IDLE_TIMEOUT_MS);
          waiters.push(waiter);
        });
      },
    };
    if (tokenOutcome.failed) {
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 5_000)]);
      try {
        await replicationPeer.send({
          type: "replica.start",
          repoId: options.repoId,
          position: null,
          edgeBuildCommit: daemonBuildStamp().commit,
          taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
          capabilities: [CENTER_MOVED_DETAILS_CAPABILITY],
        });
        const frame = await replicationPeer.receive(probeSignal);
        if ((frame.type === "replica.reject" || frame.type === "replica.failure") && frame.code === "CENTER_MOVED")
          throw new ReplicationError(frame.message, frame.code, frame.centerMoved);
      } catch (probeError) {
        if (probeError instanceof ReplicationError && probeError.code === "CENTER_MOVED") throw probeError;
        throw tokenOutcome.error;
      }
      throw tokenOutcome.error;
    }
    await runWalReceiver({
      peer: replicationPeer,
      resumeOnly: options.resumeOnly,
      repoId: options.repoId,
      daemonInstanceId: options.daemonInstanceId ?? randomUUID(),
      target,
      directory: path.join(viewRoot, "staging"),
      quotaBytes: options.diskQuotaBytes,
      // Parser scratch only; the commit envelope and objects stream to staging files.
      maxBufferedBytes: 16 * 1024 * 1024,
      signal,
      ...(options.readAccessToken
        ? {
            refreshAccessToken: async () => {
              if (!jwtAccessTokenNeedsRefresh(activeAccessToken)) return undefined;
              const next = await options.readAccessToken?.(activeAccessToken);
              if (!next || next === activeAccessToken) return undefined;
              activeAccessToken = next;
              return next;
            },
          }
        : {}),
    });
    throw new Error("replication stream ended");
  } finally {
    signal.removeEventListener("abort", abortConnection);
    await opened?.close();
    await failureReport;
    socket.destroy();
    await generations.collect();
  }
}
export async function runFleetWriteClient(options: FleetWriteClientOptions): Promise<FleetWriteClientResult> {
  const session = await openPeer(options),
    staged: Array<{ input: FleetEdgeChange; descriptor: FleetDescriptor }> = [];
  try {
    const assigned = await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
    });
    if (assigned.schema !== "fleet.repo.metadata.result/v1" || options.changes.length === 0)
      throw new Error("repository metadata and changes expected");
    options.onAssigned?.(assigned);
    for (const input of options.changes)
      staged.push({ input, descriptor: await uploadFleetChange(session, options.repoId, input) });
    // Task writes name the current execution; shared prose uses a null
    // repository channel. The center proves canonical holder actor and node.
    const executionId = options.executionId ?? null;
    const center = await session.request({
      schema: "fleet.doc.submit/v1",
      opId: randomUUID(),
      ...(options.executionCredential ? { executionCredential: options.executionCredential } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
      messageId: session.messageId(),
      repoId: options.repoId,
      executionId,
      writerEpoch: assigned.writerEpoch,
      baseLedgerSha: options.baseLedgerSha ?? assigned.baseLedgerSha,
      changes: staged.map(({ input, descriptor }) => ({
        path: input.path,
        baseBlobSha256: input.baseBlobSha256 ?? null,
        policyId: input.policyId ?? "markdown-body-replaceable/v1",
        candidate: descriptor,
      })),
    });
    if (center.schema !== "fleet.doc.result/v1") throw new Error("doc result expected");
    return { descriptors: staged.map(({ descriptor }) => descriptor), center };
  } finally {
    session.close();
  }
}
// Stage claim bytes for a task transition bundle without submitting: the
// descriptors ride the fleet task command frame instead of a doc submit.
export async function runFleetUploadClient(
  options: FleetPeerOptions & {
    readonly changes: readonly FleetEdgeChange[];
    readonly operationIds?: readonly string[];
  },
): Promise<readonly FleetDescriptor[]> {
  const session = await openPeer(options);
  try {
    await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
    });
    const descriptors: FleetDescriptor[] = [];
    for (const [index, input] of options.changes.entries())
      descriptors.push(await uploadFleetChange(session, options.repoId, input, options.operationIds?.[index]));
    return descriptors;
  } finally {
    session.close();
  }
}
export async function runFleetFileUploadClient(
  options: FleetPeerOptions & {
    readonly filePath: string;
    readonly mediaType: string;
    readonly opId?: string;
    readonly maxBytes?: number;
  },
): Promise<FleetDescriptor> {
  const session = await openPeer(options);
  try {
    await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
    });
    return await uploadFleetFile(session, options.repoId, {
      filePath: options.filePath,
      mediaType: options.mediaType,
      ...(options.opId ? { opId: options.opId } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
  } finally {
    session.close();
  }
}
export async function readFleetRepositoryMetadataClient(
  options: FleetPeerOptions & {
    readonly actionKind?: string;
    readonly includeGitMetadata?: boolean;
    readonly resumePosition?: import("@harness-anything/storage").ReplicationPosition;
    readonly readRepointToken?: (authority: FleetLoginAuthority | null | undefined) => Promise<string | undefined>;
    readonly executionId?: string | null;
    readonly taskId?: string;
  },
): Promise<
  Extract<FleetFrameV1, { schema: "fleet.repo.metadata.result/v1" }> & {
    readonly loginAuthority?: FleetLoginAuthority | null;
  }
> {
  let repointToken: string | undefined;
  const session = await openPeer({
    ...options,
    ...(options.readRepointToken
      ? {
          readAccessToken: async () => repointToken,
          sessionCapabilities: [
            ...new Set([...(options.sessionCapabilities ?? []), FLEET_SESSION_CAPABILITY.extendedLoginAuthority]),
          ],
        }
      : {}),
  });
  try {
    if (options.readRepointToken) repointToken = await options.readRepointToken(session.loginAuthority);
    const result = await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
      ...(options.executionCredential ? { executionCredential: options.executionCredential } : {}),
      ...(options.executionId !== undefined ? { executionId: options.executionId } : {}),
      ...(options.includeGitMetadata ? { includeGitMetadata: true } : {}),
      ...(options.resumePosition === undefined ? {} : { resumePosition: options.resumePosition }),
      ...(options.actionKind ? { actionKind: options.actionKind } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {}),
    });
    if (result.schema !== "fleet.repo.metadata.result/v1") throw new Error("repository metadata result expected");
    return { ...result, loginAuthority: session.loginAuthority };
  } finally {
    session.close();
  }
}
export async function readFleetReceiptClient(
  options: FleetPeerOptions & { readonly opId: string },
): Promise<Readonly<Record<string, unknown>>> {
  const session = await openPeer(options);
  try {
    const result = await session.request({
      schema: "fleet.receipt.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
      opId: options.opId,
    });
    if (result.schema !== "fleet.receipt.result/v1") throw new Error("receipt result expected");
    return result.receipt;
  } finally {
    session.close();
  }
}
export async function runFleetRuntimeEventClient(
  options: FleetPeerOptions & {
    readonly repoId: string;
    readonly opId: string;
    readonly eventType: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly resultBody?: string;
    readonly dispatchContext?: import("./command-protocol.ts").FleetRuntimeDispatchContext;
  },
): Promise<Extract<FleetFrameV1, { schema: "fleet.runtime.event.result/v1" }>> {
  const session = await openPeer(options);
  try {
    const assigned = await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
    });
    if (assigned.schema !== "fleet.repo.metadata.result/v1") throw new Error("repository metadata result expected");
    for (const finalPass of [false, false, true]) {
      const result =
        options.resultBody === undefined
          ? null
          : await uploadFleetChange(
              session,
              options.repoId,
              {
                path: "runtime-result.txt",
                body: options.resultBody,
                mediaType: "text/plain; charset=utf-8",
              },
              // A runtime result is attempt-scoped, not command-scoped: two dispatches can publish
              // the same failure body, and each publish must own its claim. The event request id is
              // that identity, and a retry of the same event reuses this claim.
              options.opId,
            );
      try {
        const response = await session.request({
          schema: "fleet.runtime.event/v1",
          messageId: session.messageId(),
          writerEpoch: assigned.writerEpoch,
          repoId: options.repoId,
          opId: options.opId,
          eventType: options.eventType,
          payload: options.payload,
          result,
          dispatchContext: options.dispatchContext ?? null,
        });
        if (response.schema !== "fleet.runtime.event.result/v1") throw new Error("runtime event result expected");
        return response;
      } catch (error) {
        if (
          !finalPass &&
          options.resultBody !== undefined &&
          error instanceof FleetRemoteError &&
          error.code === "claim_not_owned"
        )
          continue;
        throw error;
      }
    }
    throw new Error("runtime event pass exhausted");
  } finally {
    session.close();
  }
}
export async function runFleetRuntimeArchiveClient(
  options: FleetPeerOptions & {
    readonly repoId: string;
    readonly archive: Readonly<Record<string, unknown>>;
    readonly opId?: string;
  },
): Promise<Extract<FleetFrameV1, { schema: "fleet.runtime.archive.result/v1" }>> {
  const session = await openPeer(options);
  try {
    const assigned = await session.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: session.messageId(),
      repoId: options.repoId,
    });
    if (assigned.schema !== "fleet.repo.metadata.result/v1") throw new Error("repository metadata result expected");
    const response = await session.request({
      schema: "fleet.runtime.archive/v1",
      messageId: session.messageId(),
      writerEpoch: assigned.writerEpoch,
      repoId: options.repoId,
      opId: options.opId ?? randomUUID(),
      archive: options.archive,
    });
    if (response.schema !== "fleet.runtime.archive.result/v1") throw new Error("runtime archive result expected");
    return response;
  } finally {
    session.close();
  }
}
export async function readFleetOperationalClient(
  options: FleetPeerOptions & {
    readonly repoId: string;
    readonly method: Extract<FleetFrameV1, { schema: "fleet.operational.read/v1" }>["method"];
    readonly connectionSignal?: AbortSignal;
    readonly payload: Readonly<Record<string, unknown>>;
  },
): Promise<Readonly<Record<string, unknown>>> {
  const signal =
    options.signal && options.connectionSignal
      ? AbortSignal.any([options.signal, options.connectionSignal])
      : (options.signal ?? options.connectionSignal);
  signal?.throwIfAborted();
  const session = await openPeer({ ...options, ...(signal ? { signal } : {}) });
  const close = () => session.close();
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    // The idle subscription budget is separate from the time allowed for I/O.
    const waitMs = options.method === "repo.events.read" ? options.payload.waitMs : undefined;
    const responseTimeoutMs =
      (options.timeoutMs ?? 5_000) +
      (typeof waitMs === "number" && Number.isSafeInteger(waitMs)
        ? Math.max(0, Math.min(waitMs, CANONICAL_EVENT_WAIT_MAX_MS))
        : 0);
    const response = await session.request(
      {
        schema: "fleet.operational.read/v1",
        messageId: session.messageId(),
        repoId: options.repoId,
        method: options.method,
        payload: options.payload,
      },
      options.method === "repo.agentRuntime.sessions.await" ? null : responseTimeoutMs,
    );
    if (response.schema !== "fleet.operational.read.result/v1") throw new Error("repository read result expected");
    // The previous edge's closed dispatch decoder cannot accept nested extensions. Fleet keeps
    // that wire shape; current edges join the already deployed central lifecycle read port.
    if (options.method !== "repo.task.dispatches") return response.result;
    const result = response.result as unknown as DaemonTaskDispatchesResult,
      dispatches = [...result.dispatches];
    for (let offset = 0; offset < dispatches.length; offset += DISPATCH_LIFECYCLE_PAGE_LIMIT) {
      const batch = dispatches.slice(offset, offset + DISPATCH_LIFECYCLE_PAGE_LIMIT),
        reply = await session.request({
          schema: "fleet.operational.read/v1",
          messageId: session.messageId(),
          repoId: options.repoId,
          method: "repo.agentRuntime.lifecycle.read",
          payload: { by: "dispatch", dispatchIds: batch.map((row) => row.dispatchId) },
        });
      if (reply.schema !== "fleet.operational.read.result/v1") throw new Error("lifecycle read result expected");
      const read = reply.result as unknown as DispatchLifecycleRead,
        views = new Map(read.status === "ready" ? read.rows.map((view) => [view.attempt.dispatchId, view]) : []);
      batch.forEach((row, index) => {
        const view = views.get(row.dispatchId),
          lifecycle = dispatchLifecycleSummary(
            read.status === "pending" ? read : { ...read, rows: view ? [view] : [] },
          );
        dispatches[offset + index] = {
          ...row,
          effectivePermissionMode: row.effectivePermissionMode ?? lifecycle.effectivePermissionMode,
          requestedPermissionMode:
            row.requestedPermissionMode !== undefined ? row.requestedPermissionMode : lifecycle.requestedPermissionMode,
          permissionModeSource: row.permissionModeSource ?? lifecycle.permissionModeSource,
          lifecycle,
          status: lifecycle.displayStatus,
        };
      });
    }
    return {
      ...result,
      dispatches,
      status:
        result.status === "pending" || dispatches.some((row) => row.lifecycle?.status === "pending")
          ? "pending"
          : "ready",
    } as unknown as Readonly<Record<string, unknown>>;
  } finally {
    signal?.removeEventListener("abort", close);
    session.close();
  }
}
export interface FleetTaskCommandClientOptions extends FleetPeerOptions {
  readonly privatePayload?: Uint8Array;
  readonly artifact?: FleetDescriptor;
  readonly deliveryBundle?: FleetDescriptor;
  readonly accessToken?: string;
  readonly opId: string;
  readonly repoId: string;
  readonly taskId: string | null;
  readonly action: FleetTaskAction;
  readonly waitMs: number;
  readonly writerEpoch?: number;
  readonly docChanges?: readonly {
    path: string;
    baseBlobSha256: string | null;
    policyId: string;
    candidate: FleetDescriptor;
  }[];
  readonly mirrorBaseCut?: { readonly revision: number; readonly headDigest: string } | null;
}
function withFleetVersionWarning(
  receipt: Readonly<Record<string, unknown>> | null,
  session: { readonly versionWarning: string | null; readonly centerBuildCommit: string | null },
): Readonly<Record<string, unknown>> {
  if (!receipt || !session.versionWarning || !session.centerBuildCommit || !daemonBuildStamp().commit)
    return receipt ?? {};
  return {
    ...receipt,
    versionWarning: {
      centerBuildCommit: session.centerBuildCommit,
      localBuildCommit: daemonBuildStamp().commit,
      upgradeCommand: "ha edge upgrade",
    },
  };
}
// Task conflicts return immediately; this timeout covers one canonical command round trip.
export async function runFleetTaskCommandClient(
  options: FleetTaskCommandClientOptions,
): Promise<Extract<FleetFrameV1, { schema: "fleet.task.result/v1" }>> {
  const session = await openPeer({ ...options, timeoutMs: options.timeoutMs ?? options.waitMs + 10_000 });
  try {
    const assigned =
      options.writerEpoch === undefined
        ? await session.request({
            schema: "fleet.repo.metadata.get/v1",
            messageId: session.messageId(),
            repoId: options.repoId,
          })
        : null;
    if (assigned !== null && assigned.schema !== "fleet.repo.metadata.result/v1")
      throw new Error("repository metadata result expected");
    const writerEpoch =
      options.writerEpoch ??
      (assigned as Extract<FleetFrameV1, { schema: "fleet.repo.metadata.result/v1" }>).writerEpoch;
    const candidate = options.privatePayload
      ? await uploadFleetChange(session, options.repoId, {
          path: "rollout.jsonl",
          body: Buffer.from(options.privatePayload),
          mediaType: "application/x-ndjson",
        })
      : null;
    let result: FleetFrameV1;
    try {
      result = await session.request({
        schema: "fleet.task.command/v1",
        ...(options.executionCredential ? { executionCredential: options.executionCredential } : {}),
        messageId: session.messageId(),
        writerEpoch,
        opId: options.opId,
        repoId: options.repoId,
        taskId: options.taskId,
        action: { ...options.action, ...(candidate ? { candidate } : {}) },
        ...(options.artifact ? { artifact: options.artifact } : {}),
        ...(options.deliveryBundle ? { deliveryBundle: options.deliveryBundle } : {}),
        docChanges: options.docChanges ?? null,
        mirrorBaseCut: options.mirrorBaseCut ?? null,
        ...(options.accessToken ? { accessToken: options.accessToken } : {}),
      });
    } catch (error) {
      if (error instanceof FleetRemoteError && error.code === "writer_epoch_stale") {
        const queried = await session.request({
          schema: "fleet.receipt.get/v1",
          messageId: session.messageId(),
          repoId: options.repoId,
          opId: options.opId,
        });
        if (queried.schema !== "fleet.receipt.result/v1") throw new Error("receipt result expected");
        return {
          schema: "fleet.task.result/v1",
          messageId: session.messageId(),
          inReplyTo: "writer-epoch",
          outcome: "op_rejected",
          opId: options.opId,
          revision: null,
          replicationSequence: assigned?.schema === "fleet.repo.metadata.result/v1" ? assigned.replicationSequence : 0,
          code: error.code,
          receipt: withFleetVersionWarning(queried.receipt, session),
        };
      }
      throw error;
    }
    if (result.schema !== "fleet.task.result/v1") throw new Error("task result expected");
    return {
      ...result,
      receipt: withFleetVersionWarning(result.receipt, session),
    };
  } finally {
    session.close();
  }
}
export async function runFleetScheduleCommandClient(
  options: FleetPeerOptions & {
    readonly opId: string;
    readonly repoId: string;
    readonly scheduleId: string;
    readonly action: Readonly<Record<string, unknown>> & { readonly kind: string };
    readonly writerEpoch?: number;
  },
): Promise<Extract<FleetFrameV1, { schema: "fleet.schedule.result/v1" }>> {
  const session = await openPeer(options);
  try {
    const assigned =
      options.writerEpoch === undefined
        ? await session.request({
            schema: "fleet.repo.metadata.get/v1",
            messageId: session.messageId(),
            repoId: options.repoId,
          })
        : null;
    if (assigned !== null && assigned.schema !== "fleet.repo.metadata.result/v1")
      throw new Error("repository metadata result expected");
    const writerEpoch =
      options.writerEpoch ??
      (assigned as Extract<FleetFrameV1, { schema: "fleet.repo.metadata.result/v1" }>).writerEpoch;
    try {
      const result = await session.request({
        schema: "fleet.schedule.command/v1",
        messageId: session.messageId(),
        writerEpoch,
        opId: options.opId,
        repoId: options.repoId,
        scheduleId: options.scheduleId,
        action: options.action,
      });
      if (result.schema !== "fleet.schedule.result/v1") throw new Error("schedule result expected");
      return result;
    } catch (error) {
      if (!(error instanceof FleetRemoteError) || error.code !== "writer_epoch_stale") throw error;
      const queried = await session.request({
        schema: "fleet.receipt.get/v1",
        messageId: session.messageId(),
        repoId: options.repoId,
        opId: options.opId,
      });
      if (queried.schema !== "fleet.receipt.result/v1") throw new Error("receipt result expected");
      return {
        schema: "fleet.schedule.result/v1",
        messageId: session.messageId(),
        inReplyTo: "writer-epoch",
        opId: options.opId,
        outcome: "op_rejected",
        revision: null,
        replicationSequence: assigned?.schema === "fleet.repo.metadata.result/v1" ? assigned.replicationSequence : 0,
        code: error.code,
        receipt: queried.receipt,
      };
    }
  } finally {
    session.close();
  }
}
let sharedPool: FleetConnectionPool | undefined;

/** Process-wide edge RPC pool. Replication and one-shot admission probes do not use it. */
export function sharedFleetConnectionPool(): FleetConnectionPool {
  sharedPool ??= createFleetConnectionPool((options) => openDedicatedPeer(options));
  return sharedPool;
}

export async function openPeer(options: Omit<FleetPeerOptions, "repoId">): Promise<FleetPeer> {
  if (options.connectionPool) return options.connectionPool.acquire(options);
  return openDedicatedPeer(options);
}

let peerSessionSeq = 0;

export async function openDedicatedPeer(options: Omit<FleetPeerOptions, "repoId">) {
  const socket = await peerSocket(options),
    budget = options.commandResourceBudget ?? edgeCommandResourceBudget,
    prefix = `${options.nodeId}_${Date.now().toString(36)}_${++peerSessionSeq}`;
  const peer = peerFor(socket, options.timeoutMs ?? 5_000, {
    commandResourceBudget: budget,
    nodeId: options.nodeId,
    sessionId: prefix,
  });
  let sequence = 0;
  let versionWarning: string | null = null;
  const messageId = () => `${prefix}_${sequence++}`,
    next = async (responseTimeoutMs?: number | null, signal?: AbortSignal, context: FleetRequestContext = options) => {
      const frame = await peer.next(responseTimeoutMs, signal);
      context.onFrame?.(frame);
      if (frame.schema === "fleet.session.ready/v1") versionWarning = frame.versionWarning ?? null;
      if (frame.schema === "fleet.error/v1") throw new FleetRemoteError(frame, versionWarning);
      return frame;
    },
    resolveAccessToken = async (
      frame: FleetFrameV1,
      rejectedAccessToken?: string,
      context: FleetRequestContext = options,
    ) =>
      frame.schema === "fleet.session.hello/v1" ||
      frame.schema === "fleet.device.login/v1" ||
      frame.schema === "fleet.device.sessions.revoke/v1"
        ? undefined
        : await context.readAccessToken?.(rejectedAccessToken),
    send = async (
      frame: FleetFrameV1,
      signal?: AbortSignal,
      rejectedAccessToken?: string,
      context: FleetRequestContext = options,
      resolvedToken?: string,
    ) => {
      const token =
        resolvedToken !== undefined ? resolvedToken : await resolveAccessToken(frame, rejectedAccessToken, context);
      for await (const encoded of encodeFleetFrames(
        { ...frame, ...(token ? { accessToken: token } : {}) },
        "request",
        "repoId" in frame && typeof frame.repoId === "string" ? frame.repoId : "transport",
        (repoId, bytes) =>
          (context.commandResourceBudget ?? budget).acquire(
            { nodeId: options.nodeId, sessionId: prefix, repoId },
            { memoryBytes: bytes, bulkTransfers: 1 },
            signal ?? context.signal,
          ),
      )) {
        if (!socket.write(`${JSON.stringify(encoded)}\n`)) await waitForSocketDrain(socket, signal ?? context.signal);
      }
      return token;
    },
    request = async (
      frame: FleetFrameV1,
      responseTimeoutMs?: number | null,
      context: FleetRequestContext = options,
    ) => {
      const timeout = responseTimeoutMs === undefined ? (options.timeoutMs ?? 5_000) : responseTimeoutMs,
        controller = new AbortController(),
        startedAt = Date.now(),
        timer =
          timeout === null
            ? undefined
            : setTimeout(() => controller.abort(new Error("Fleet response timeout")), timeout);
      try {
        const signal = context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
        signal.throwIfAborted();
        const token = await send(frame, signal, undefined, context),
          remaining = () => (timeout === null ? null : Math.max(1, timeout - (Date.now() - startedAt)));
        try {
          return await next(remaining(), signal, context);
        } catch (error) {
          if (
            !(error instanceof FleetRemoteError) ||
            (error.code !== "human_confirmation_required" && error.code !== "authentication_required") ||
            token === undefined
          )
            throw error;
          const refreshed = await resolveAccessToken(frame, token, context);
          if (!refreshed || refreshed === token) throw error;
          await send(frame, signal, token, context, refreshed);
          return await next(remaining(), signal, context);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
  const helloInstances = helloRuntimeInstances(options.runtimeInstances);
  try {
    const ready = await request({
      schema: "fleet.session.hello/v1",
      messageId: messageId(),
      protocolVersion: currentFleetProtocolVersion,
      nodeId: options.nodeId,
      credential: options.credential,
      buildCommit: options.buildCommit === undefined ? daemonBuildStamp().commit : options.buildCommit,
      ...(helloInstances === undefined ? {} : { runtimeInstances: helloInstances }),
      ...(options.sessionCapabilities?.length ? { capabilities: options.sessionCapabilities } : {}),
    });
    if (ready.schema !== "fleet.session.ready/v1") throw new Error("session ready expected");
    const peerCert = socket.getPeerCertificate(true);
    const peerCertificatePem = peerCert.raw ? new X509Certificate(peerCert.raw).toString() : null;
    return {
      messageId,
      next,
      send,
      request,
      loginAuthority: ready.loginAuthority,
      centerBuildCommit: ready.centerBuildCommit ?? null,
      versionWarning,
      peerCertificatePem,
      ref: () => {
        socket.ref();
      },
      unref: () => {
        socket.unref();
      },
      close: peer.close,
    };
  } catch (error) {
    peer.close();
    throw error;
  }
}

interface EdgeJoinPinnedAddress {
  readonly hostname: string;
  readonly port: number;
  readonly servername?: string;
  readonly spkiSha256: string;
  readonly timeoutMs?: number;
}

function edgeJoinServername(hostname: string, override?: string): { servername?: string } {
  const servername = override || hostname;
  return isIP(servername.replace(/^\[|\]$/gu, "")) === 0 ? { servername } : {};
}

/** Status uses the same pinned, pre-session channel as admission, and never carries a credential. */
export function requestFleetEdgeJoinStatusPinned(
  options: EdgeJoinPinnedAddress & { readonly joinId: string; readonly accessToken: string },
) {
  return requestEdgeJoinPinned(
    options,
    {
      schema: "fleet.edge.join.status/v1",
      messageId: `${options.joinId}_status`,
      joinId: options.joinId,
      accessToken: options.accessToken,
    },
    "fleet.edge.join.status.result/v1",
  );
}

/** Admission and recovery deliver credentials only to the joining daemon over the pinned channel. */
export function requestFleetEdgeJoinPinned(
  options: EdgeJoinPinnedAddress & {
    readonly joinId: string;
    readonly inviteToken?: string;
    readonly accessToken: string;
    readonly recovery?: import("./edge-join-admission.ts").EdgeJoinRecovery;
  },
) {
  return requestEdgeJoinPinned(
    options,
    {
      schema: "fleet.edge.join/v1",
      messageId: `${options.joinId}_join`,
      joinId: options.joinId,
      ...(options.inviteToken === undefined ? {} : { inviteToken: options.inviteToken }),
      ...(options.recovery ? { recovery: options.recovery } : {}),
      accessToken: options.accessToken,
    },
    "fleet.edge.join.result/v1",
  );
}

async function requestEdgeJoinPinned<S extends "fleet.edge.join.result/v1" | "fleet.edge.join.status.result/v1">(
  options: EdgeJoinPinnedAddress,
  request: FleetFrameV1,
  schema: S,
): Promise<Extract<FleetFrameV1, { schema: S }> & { readonly certificate: string }> {
  const hostname = options.hostname.replace(/^\[|\]$/gu, "");
  const socket = await new Promise<TLSSocket>((resolve, reject) => {
    const candidate = connect(
      {
        host: hostname,
        port: options.port,
        ...edgeJoinServername(hostname, options.servername),
        rejectUnauthorized: false,
      },
      () => resolve(candidate),
    );
    candidate.once("error", reject);
  });
  try {
    const peer = socket.getPeerCertificate(true);
    if (!peer.raw)
      throw Object.assign(new Error("The center did not present a certificate."), { code: "pin_mismatch" });
    const pin = createHash("sha256")
      .update(new X509Certificate(peer.raw).publicKey.export({ type: "spki", format: "der" }))
      .digest("hex");
    if (pin !== options.spkiSha256)
      throw Object.assign(new Error("The center certificate fingerprint does not match the invitation."), {
        code: "pin_mismatch",
      });
    const peerState = peerFor(socket, options.timeoutMs ?? 10_000);
    socket.write(serializeFleetFrame(request));
    const frame = await peerState.next(options.timeoutMs ?? 10_000);
    if (frame.schema === "fleet.error/v1") throw new FleetRemoteError(frame);
    if (frame.schema !== schema) throw new Error(`Expected ${schema}.`);
    return {
      ...(frame as Extract<FleetFrameV1, { schema: S }>),
      certificate: new X509Certificate(peer.raw).raw.toString("base64"),
    };
  } finally {
    socket.destroy();
  }
}

/** Checks the invitation's center endpoint and SPKI before asking the member to sign in. */
export async function probeFleetEdgeCenterAddress(options: {
  readonly hostname: string;
  readonly port: number;
  readonly servername?: string;
  readonly spkiSha256: string;
  readonly timeoutMs?: number;
  readonly socket?: TLSSocket;
}): Promise<void> {
  const hostname = options.hostname.replace(/^\[|\]$/gu, "");
  const socket =
    options.socket ??
    (await new Promise<TLSSocket>((resolve, reject) => {
      const candidate = connect({
        host: hostname,
        port: options.port,
        ...edgeJoinServername(hostname, options.servername),
        rejectUnauthorized: false,
      });
      const unreachable = (cause?: unknown) =>
        Object.assign(
          new Error(
            `Center address https://${options.hostname}:${options.port} is unreachable; check its DNS, routing, firewall, and port mapping.`,
          ),
          { code: "center_address_unreachable", ...(cause === undefined ? {} : { cause }) },
        );
      const timer = setTimeout(() => {
        candidate.destroy();
        reject(unreachable());
      }, options.timeoutMs ?? 5_000);
      candidate.once("secureConnect", () => {
        clearTimeout(timer);
        resolve(candidate);
      });
      candidate.once("error", (error) => {
        clearTimeout(timer);
        reject(unreachable(error));
      });
    }));
  try {
    const peer = socket.getPeerCertificate(true);
    if (!peer.raw)
      throw Object.assign(new Error("The center did not present a certificate."), { code: "pin_mismatch" });
    const pin = createHash("sha256")
      .update(new X509Certificate(peer.raw).publicKey.export({ type: "spki", format: "der" }))
      .digest("hex");
    if (pin !== options.spkiSha256)
      throw Object.assign(new Error("The center certificate fingerprint does not match the invitation."), {
        code: "pin_mismatch",
      });
  } finally {
    if (!options.socket) socket.destroy();
  }
}
export async function createFleetMemberDeviceLink(options: FleetPeerOptions, repoIds: readonly string[]) {
  const peer = await openPeer(options);
  try {
    const reply = await peer.request({
      schema: "fleet.edge.link.create/v1",
      messageId: peer.messageId(),
      repoId: options.repoId,
      repoIds,
    });
    if (reply.schema !== "fleet.edge.link.created/v1") throw new Error("Member device link expected.");
    return reply.result;
  } finally {
    peer.close();
  }
}

export async function unregisterFleetNodeClient(
  options: FleetPeerOptions,
  request: Extract<FleetFrameV1, { schema: "fleet.node.unregister/v1" }>["request"],
) {
  const peer = await openPeer(options);
  try {
    const reply = await peer.request({
      schema: "fleet.node.unregister/v1",
      messageId: peer.messageId(),
      repoId: options.repoId,
      request,
    });
    if (reply.schema !== "fleet.node.unregister.result/v1") throw new Error("Node retirement result expected.");
    return reply.result;
  } finally {
    peer.close();
  }
}

export async function reportFleetDeviceLogin(
  options: Omit<FleetPeerOptions, "repoId">,
  notice: FleetDeviceLoginNotice,
): Promise<void> {
  const peer = await openPeer(options);
  try {
    const reply = await peer.request({ schema: "fleet.device.login/v1", messageId: peer.messageId(), ...notice });
    if (reply.schema !== "fleet.device.login.result/v1")
      throw new Error("Device login notice acknowledgement expected.");
  } finally {
    peer.close();
  }
}

export async function readFleetLoginAuthorityClient(
  options: Omit<FleetPeerOptions, "repoId"> & {
    readonly resetSession?: boolean;
    readonly authorityClientField: keyof import("./command-protocol.ts").FleetLoginAuthority;
  },
) {
  const peer = await openPeer(options);
  try {
    if (
      !peer.loginAuthority ||
      new URL(peer.loginAuthority.url).protocol !== "https:" ||
      peer.loginAuthority[options.authorityClientField] !== `harness-node-${options.nodeId}`
    )
      throw Object.assign(
        new Error("The center has no external HTTPS identity-service login authority for this node."),
        {
          code: "oidc_listener_required",
        },
      );
    if (options.resetSession) {
      const reply = await peer.request({ schema: "fleet.device.sessions.revoke/v1", messageId: peer.messageId() });
      if (reply.schema !== "fleet.device.sessions.revoked/v1")
        throw new Error("Device session revocation acknowledgement expected.");
    }
    return peer.loginAuthority;
  } finally {
    peer.close();
  }
}
class FleetPinError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function verifyPinnedPeerIdentity(socket: TLSSocket, expectedServername: string, expectedSpkiSha256: string): void {
  const peer = socket.getPeerCertificate(true);
  if (!peer.raw) throw new FleetPinError("pin_mismatch", "The center did not present a certificate.");
  const leaf = new X509Certificate(peer.raw),
    pin = hash("sha256", leaf.publicKey.export({ type: "spki", format: "der" }), "hex");
  if (pin !== expectedSpkiSha256)
    throw new FleetPinError(
      "pin_mismatch",
      "The center certificate fingerprint does not match the pre-provisioned SPKI pin.",
    );
  const now = Date.now(),
    validFrom = Date.parse(leaf.validFrom),
    validTo = Date.parse(leaf.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo)
    throw new FleetPinError("CERT_HAS_EXPIRED", "The center certificate is expired or not yet valid.");
  const target = expectedServername.replace(/^\[|\]$/gu, ""),
    identityError = checkServerIdentity(target, peer);
  if (identityError) throw identityError;
}

function peerSocket(options: Omit<FleetPeerOptions, "repoId">): Promise<TLSSocket> {
  if (options.signal?.aborted)
    return Promise.reject(
      options.signal.reason instanceof Error ? options.signal.reason : new Error("Fleet connection cancelled"),
    );
  if (options.spkiPinOnly === true && (!options.spkiSha256 || !/^[a-f0-9]{64}$/u.test(options.spkiSha256)))
    return Promise.reject(
      new FleetPinError("pin_mismatch", "SPKI-pin-only transport requires a valid lowercase SHA-256 spkiSha256 pin."),
    );
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.timeoutMs ?? daemonProtocolFleetPolicy.defaultValue.fleet.helloTimeoutMs,
      spkiPinOnly = options.spkiPinOnly === true,
      expectedServername = options.servername ?? "localhost";
    const socket = connect(
      {
        host: options.hostname ?? "127.0.0.1",
        port: options.port,
        ...(spkiPinOnly ? {} : { ca: options.ca }),
        ...tlsPeerIdentityOptions(expectedServername),
        rejectUnauthorized: !spkiPinOnly,
      },
      () => {
        const pinned = spkiPinOnly
          ? Promise.resolve().then(() => verifyPinnedPeerIdentity(socket, expectedServername, options.spkiSha256!))
          : options.spkiSha256
            ? probeFleetEdgeCenterAddress({
                hostname: options.hostname ?? "127.0.0.1",
                port: options.port,
                ...(options.servername ? { servername: options.servername } : {}),
                spkiSha256: options.spkiSha256,
                socket,
              })
            : Promise.resolve();
        void pinned.then(
          () =>
            finish(() => {
              socket.setKeepAlive(true, 15_000);
              resolve(socket);
            }),
          onError,
        );
      },
    );
    const onError = (error: Error) => {
      finish(() => {
        socket.destroy();
        reject(error);
      });
    };
    const onAbort = () => {
      const reason =
        options.signal?.reason instanceof Error ? options.signal.reason : new Error("Fleet connection cancelled");
      finish(() => {
        socket.destroy();
        reject(reason);
      });
    };
    const timer = Number.isFinite(timeoutMs)
      ? setTimeout(
          () => {
            const error = new Error("Fleet connection timeout");
            finish(() => {
              socket.destroy();
              reject(error);
            });
          },
          Math.max(1, timeoutMs),
        )
      : undefined;
    timer?.unref?.();
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.removeListener("error", onError);
      options.signal?.removeEventListener("abort", onAbort);
      done();
    };
    socket.once("error", onError);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function waitForSocketDrain(socket: TLSSocket, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.removeListener("drain", onDrain);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: Error): void => {
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onDrain = (): void => finish();
    const onError = (error: Error): void => finish(error);
    const onClose = (): void => finish(new Error("Fleet connection closed while waiting for socket drain"));
    const onAbort = (): void =>
      finish(signal?.reason instanceof Error ? signal.reason : new Error("Fleet send cancelled"));
    if (signal?.aborted) return onAbort();
    if (socket.closed || socket.destroyed) return onClose();
    socket.once("drain", onDrain);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function peerFor(
  socket: TLSSocket,
  timeoutMs: number,
  options: Partial<Pick<FleetPeerOptions, "commandResourceBudget" | "nodeId">> & { readonly sessionId?: string } = {},
) {
  let closed: Error | null = socket.closed || socket.destroyed ? new Error("Fleet connection closed") : null;
  const reader = new FleetUtf8LineDecoder(),
    queue: FleetFrameV1[] = [],
    waiting: Array<{
      readonly resolve: (value: FleetFrameV1) => void;
      readonly reject: (error: Error) => void;
      readonly timer: NodeJS.Timeout | undefined;
      readonly signal?: AbortSignal;
      readonly abort?: () => void;
    }> = [],
    deliver = (frame: FleetFrameV1): void => {
      const waiter = waiting.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
        waiter.resolve(frame);
      } else queue.push(frame);
    },
    transfers = new FleetTransferAssembler({
      direction: "response",
      reserve:
        options.commandResourceBudget && options.nodeId
          ? (repoId, bytes) =>
              options.commandResourceBudget!.reserve(
                {
                  nodeId: options.nodeId!,
                  sessionId: options.sessionId ?? `peer_${socket.remotePort ?? "unknown"}`,
                  repoId,
                },
                { memoryBytes: bytes, bulkTransfers: 1 },
              )
          : undefined,
      onTimeout: (transfer) => {
        deliver({
          schema: "fleet.error/v1",
          messageId: `transfer_timeout_${Date.now()}`,
          inReplyTo: transfer.correlationId,
          code: "transfer_timeout",
          message: `Fleet response transfer timed out (actualBytes=${transfer.totalBytes}).`,
          retryable: daemonProtocolFleetPolicy.defaultValue.fleet.timeoutRetryable,
          resumeOffset: null,
        });
      },
    }),
    settleWaiters = (error: Error): void => {
      for (const waiter of waiting.splice(0)) {
        clearTimeout(waiter.timer);
        if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
        waiter.reject(error);
      }
    };
  const failSession = (error: Error): void => {
    transfers.reset();
    settleWaiters(error);
    if (!socket.destroyed) socket.destroy(error);
  };
  socket.on("data", (chunk) => {
    try {
      for (const line of reader.push(chunk)) {
        const frame = transfers.push(parseFleetFrame(line));
        if (frame === null) continue;
        deliver(frame);
      }
    } catch (error) {
      consumeKnownError(error);
      failSession(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on("end", () => {
    try {
      reader.finish();
    } catch (error) {
      consumeKnownError(error);
      failSession(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on("error", (error) => {
    closed = error;
    failSession(error);
  }); // A parked server-hold request must fail fast when the connection drops, so
  // the retry loop can reconnect with the same opId instead of waiting out the
  // response timeout (adversarial F4).
  socket.on("close", () => {
    const error = closed ?? new Error("Fleet connection closed");
    closed = error;
    transfers.reset();
    settleWaiters(error);
  });
  return {
    next: (responseTimeoutMs: number | null = timeoutMs, signal?: AbortSignal) => {
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.reject(closed);
      if (signal?.aborted)
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Fleet request cancelled"));
      return new Promise<FleetFrameV1>((resolve, reject) => {
        const timer =
          responseTimeoutMs === null
            ? undefined
            : setTimeout(() => {
                const at = waiting.findIndex((waiter) => waiter.timer === timer);
                if (at >= 0) waiting.splice(at, 1);
                if (abort && signal) signal.removeEventListener("abort", abort);
                reject(new Error("Fleet response timeout"));
              }, responseTimeoutMs);
        const abortSignal = signal;
        const abort = abortSignal
          ? () => {
              const at = waiting.findIndex((waiter) => waiter.abort === abort);
              if (at >= 0) waiting.splice(at, 1);
              clearTimeout(timer);
              abortSignal.removeEventListener("abort", abort!);
              reject(abortSignal.reason instanceof Error ? abortSignal.reason : new Error("Fleet request cancelled"));
            }
          : undefined;
        waiting.push({ resolve, reject, timer, ...(signal ? { signal } : {}), ...(abort ? { abort } : {}) });
        if (abort && signal) signal.addEventListener("abort", abort, { once: true });
      });
    },
    close: () => {
      transfers.reset();
      socket.destroy();
    },
  };
}
