import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { fleetVersionWarningMessages } from "@harness-anything/application/internal/queries/fleet-version-warning-read.ts";
import { validDispatchLifecycleQuery } from "../runtime-dispatch-admission.ts";
import { previousDispatchLifecycleReadResult } from "../protocol/json-rpc-dispatch-support.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  beginDaemonOperation,
  bindDaemonOperationPhase,
  markDaemonOperationPhase,
  observeDaemonOperation,
} from "../daemon-operation.ts";
import { parseDaemonRpcParams, validateTaskDispatchesPayload } from "../protocol/daemon-protocol-rpc-validation.ts";
import {
  actionForDaemonMethod,
  commandClassForAction,
  commandDescriptorForAction,
  makeDaemonCommandReceipt,
} from "../protocol/daemon-protocol.contract.ts";
import { parseDaemonActionResult } from "../protocol/daemon-result-validation.ts";
import { createFleetDeliveryDrain } from "../../fleet-sync/fleet/center-delivery-drain.ts";
import { createResourceBudget, DOC_SHOW_BUDGET_LIMITS, ResourceBudgetExceeded } from "./resource-budget.ts";
import { fetchWorkerDelivery } from "../runtime-worker-push.ts";
import { hostEnvironmentFilePath, writeHostEnvironmentFile } from "../host-environment-io.ts";
import { assertFleetDeliveryHolder, type FleetDeliveryTask } from "../fleet-task-delivery.ts";
import type { JsonObject } from "../protocol/json-rpc-types.ts";
import { isSquadControlResult } from "../squad-control-result.ts";
import { resolveTaskReadTargetFromMethod } from "../host-action-authorization.ts";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  cursorSecretBytesOrNull,
  finalizeFleetTokenUsageDetailResult,
  fleetTokenUsageDetailCursorKey,
  unwrapFleetTokenUsageDetailCursor,
} from "@harness-anything/application/internal/queries/token-usage-detail-read.ts";
import { createServer, type Server, type TLSSocket } from "node:tls";
import {
  consumeKnownError,
  resolveHarnessLayout,
  sha256Bytes,
  TASK_EVENT_SHAPE_COMPAT_VERSION,
} from "@harness-anything/kernel";
import { daemonBuildStamp } from "../build-identity.ts";
import { readFileWindow, syncDirectory, syncFile, type BaseBackupArchive } from "@harness-anything/storage";
import { runtimeErrorCode, runtimeErrorMessage } from "../../runtime-engine/runtime-spawn-errors.ts";
import {
  claimGeneration,
  discardOwnedClaims as discardOwnedClaimsImpl,
  discardSubmittedClaims,
  findOwnedClaim as findOwnedClaimImpl,
  markClaimStaged,
  readOwnedRuntimeResultClaim,
  reclaimConsumedClaims,
  sameFleetBlob,
  uploadWindow,
  verifyTaskCommandClaims,
} from "./center-lease-claims.ts";
import {
  digestId,
  immediate,
  loadState,
  mid,
  ownedUpload,
  serve,
  withFleetRequestMetrics,
  writeCenterDurableJson,
} from "./center-transport.ts";
import { createHelloRateLimiter } from "./center-hello-guard.ts";
import { dispatchCenterRuntimeControl, runtimeEventStorageOpId } from "./center-runtime-control.ts";
import {
  closeableCenterReplicationSlots,
  createCenterNodePrincipals,
  centerMovedFleetFault,
  openCenterRelocationEpochs,
  readListenerCenterRelocated,
} from "./center-listener-relocation.ts";
import type { Delivery, FleetCenterOptions, FleetTlsCenter, SessionWindow } from "./center-types.ts";
import { FleetFault } from "./center-types.ts";
import { fleetBusinessOperationalReadMethods, type FleetFrameV1 } from "./command-protocol.ts";
import type { FleetOverviewResult } from "./fleet-overview-read.ts";
import { openFleetStorage, hasDaemonGitFollower } from "@harness-anything/storage";
import {
  BASEBACKUP_V4_CAPABILITY,
  CENTER_MOVED_DETAILS_CAPABILITY,
  OBJECT_MANIFEST_TOTALS_CAPABILITY,
  REPLICA_TOKEN_REFRESH_CAPABILITY,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
} from "../../fleet-sync/fleet/protocol.ts";
import {
  backupCacheReuseAction,
  buildCachedBackupFromPin,
  buildSnapshotPinRecord,
  cachedBackupPosition,
  DEFAULT_SNAPSHOT_SEGMENT_BOUNDARY_REVISIONS,
  parseSnapshotPinRecord,
  pinCachedBackupRetention,
  retireableIdleBackup,
  segmentBoundaryForRevision,
  selectIdlePinsForEviction,
  snapshotCacheKey,
  walSuffixStatus,
  type CachedBackupEntry,
} from "./snapshot-segments.ts";
import { readReplicationPage } from "./repoint-lineage.ts";
import { runWalSender } from "./walsender.ts";
import { createReplicationRetention, openReplicationSlots, replicationSlotKey } from "@harness-anything/storage";
import { createNodeRetirementAdmission } from "./node-retirement.ts";
import { createNodeSessionStatus } from "./node-session-status.ts";
import { createReplicaStatusTracker } from "./replica-status.ts";
import { readFleetCenterGitMetadata } from "../fleet-edge-git-preflight.ts";
import { acquireBaseBackupForRepo, createBaseBackupQueue } from "../../fleet-sync/fleet/basebackup-queue.ts";
import { forwardingIntentForAction, forwardingIntentIssue } from "./forwarding-intent.ts";
import {
  fleetErrorCode,
  sendCenterMovedReplicaFailure,
  sendCenterMovedReplicaReject,
} from "./center-listener-errors.ts";
import { readCenterRepointLineage } from "./center-listener-repoint.ts";
import { centerSqliteBaseBackupCacheDirectory } from "./center-sqlite-basebackup-cache.ts";
import { awaitWithSignal, bindTlsServer, closeFleetListenerResources, delay } from "./center-listener-async.ts";
import { fleetFrameBusinessOutcome } from "./frame-business-outcome.ts";
import { handleSwitchoverFleetFrame, resolveListenerSwitchoverControl } from "./center-switchover-transport.ts";
import { handleFleetBlobGetFrame } from "./blob-fetch.ts";
/** The replication head poll interval: commit-to-edge latency floor versus idle reads. */
const REPLICATION_HEAD_POLL_MS = 50;
/** Edges treat three missed keepalives as a dead connection (peer.ts). */
export const REPLICATION_KEEPALIVE_MS = 15_000;
/** Active (unfinished) uploads one node may hold across all of its sessions. */
const FLEET_NODE_ACTIVE_UPLOADS = 16;
const FLEET_BUSINESS_READ_METHODS = new Set<string>(fleetBusinessOperationalReadMethods);
const FLEET_READ_FAULT_CODES = new Set<string>([
  "cursor_secret_unconfigured",
  "entity_not_found",
  "execution_scope_mismatch",
  "human_confirmation_required",
  "ingress_binding_forbidden",
  "invalid_command",
  "invalid_cursor",
  "invalid_field",
  "invalid_request",
  "runtime_session_not_found",
  "unsupported_command",
]);
const FLEET_TASK_READ_DENIAL_CODES = new Set<string>([
  "authentication_required",
  "authorization_denied",
  "execution_scope_mismatch",
  "human_confirmation_required",
  "ingress_binding_forbidden",
  "repo_mode_read_only",
]);
export async function listenFleetTls(options: FleetCenterOptions): Promise<FleetTlsCenter> {
  /* @gate-identity non-state/environment-io.f4d8382218704581 */ mkdirSync(options.stateRoot, { recursive: true });
  const closing = new AbortController(),
    centerRelocated = readListenerCenterRelocated(options);
  const nodeAdmission = createNodeRetirementAdmission();
  const deliveries = createFleetDeliveryDrain(options.onDeliverySettled);
  const resourceBudget = options.commandResourceBudget ?? createResourceBudget(DOC_SHOW_BUDGET_LIMITS);
  const reserveDocShowBudget = (nodeId: string, repoId: string, sessionId: string) => {
    try {
      return resourceBudget.reserve({ nodeId, repoId, sessionId }, { bulkTransfers: 1 });
    } catch (error) {
      if (error instanceof ResourceBudgetExceeded) throw new FleetFault("busy", error.message, true);
      throw error;
    }
  };
  const deliverWithReservation = (
    frame: FleetFrameV1,
    reservation: { readonly release: () => void } | null,
  ): Delivery =>
    reservation
      ? {
          key: null,
          bulkTransferReserved: true,
          onComplete: () => reservation.release(),
          onFailure: () => reservation.release(),
          frames: (async function* () {
            yield frame;
          })(),
        }
      : immediate(frame);
  const stateFile = path.join(options.stateRoot, "state.json"),
    state = loadState(stateFile),
    now = options.now ?? (() => new Date().toISOString()),
    { writerEpoch, ownedEpochFor, currentEpochFor, clearOwnedEpoch, drainAndCloseWriterEpochs } =
      openCenterRelocationEpochs(options, centerRelocated, now),
    { readerAuth, writerAuth, repoAdmission, replicaAdmission, switchoverAdminAdmission } = createCenterNodePrincipals({
      options,
      nodeGate: nodeAdmission,
      writerEpoch,
      ownedEpochFor,
    }),
    switchoverControl = resolveListenerSwitchoverControl(options);
  const claimGenerations: Record<string, number> = {};
  const extracted = {
    claimGenerations,
    get state() {
      return state;
    },
    get persist() {
      return persist;
    },
    get FleetFault() {
      return FleetFault;
    },
    get safeLocal() {
      return safeLocal;
    },
    get uploadPath() {
      return uploadPath;
    },
  };
  const replicationSlots = closeableCenterReplicationSlots(
    openReplicationSlots(path.join(options.stateRoot, "replication-slots.sqlite"), options.storage),
  );
  // The cap only bounds a slot that never returns: log rows are a few columns, while a slot past the cap
  // costs a full base backup. A busy center writes thousands of commits a day; keep months of them.
  const retentionWindowCommits = options.replicationRetentionWindowCommits ?? 1_000_000;
  const retentions = new Map<string, ReturnType<typeof createReplicationRetention>>();
  // Slots hold the log back to their slowest ACK, capped by the window; pruning is a write, so it
  // runs on the repository's single writer, never on a replication reader's read-only connection.
  const retentionFor = (repoId: string) => {
    let retention = retentions.get(repoId);
    if (!retention)
      retentions.set(
        repoId,
        (retention = createReplicationRetention({
          windowCommits: retentionWindowCommits,
          slotFloor: (head) => replicationSlots.minimumAck(repoId, head.history),
          prune: (beforeSequence) => options.host.pruneReplicationLog(repoId, beforeSequence),
        })),
      );
    return retention;
  };
  const repoRoot = (repoId: string) => {
    const found = options.host.status().repos.find((repo) => repo.repoId === repoId && repo.state === "attached");
    if (!found) throw new FleetFault("repo_unavailable", `Repo ${repoId} is unavailable.`, true);
    return found.rootDir;
  };
  const readReplicationHead = (repoId: string) => {
    const rootDir = repoRoot(repoId),
      store = openFleetStorage({ rootDir, repoId, storage: options.storage?.[repoId] });
    try {
      return store.replicationPosition();
    } finally {
      store.close();
    }
  };
  const replicationHead = (repoId: string): number => readReplicationHead(repoId).sequence;
  // The only center write entry for transport frames. The writer callback is
  // deliberately private to this listener; callers must supply the frame so
  // the gate can prove every write branch crosses this boundary.
  const runFleetCenterWrite = async <T>(frame: FleetFrameV1, execute: () => T | Promise<T>): Promise<T> => {
    if (!frame.schema.startsWith("fleet.") || frame.schema.endsWith(".result/v1"))
      throw new FleetFault("invalid_write_frame", "Center write entry requires a Fleet request frame.");
    return execute();
  };
  const runCenterWriter = (...args: Parameters<typeof options.host.run>) => options.host.run(...args);
  const observedRunCenterWriter = async (
    repoId: string,
    action: Parameters<typeof options.host.run>[1],
    auth: Parameters<typeof options.host.run>[2],
  ) => {
    markDaemonOperationPhase("repository-admission");
    markDaemonOperationPhase(commandClassForAction(action.kind) === "repo-read" ? "projection-read" : "write-queue");
    return runCenterWriter(repoId, action, auth);
  };
  const writeReplicationSequence = (repoId: string, receipt: unknown): number | null =>
    typeof receipt === "object" && receipt !== null && "outcome" in receipt && receipt.outcome === "applied"
      ? replicationHead(repoId)
      : null;
  // A Fleet request opId is correlation, not the stored command id. Keep a bounded, process-local
  // request -> canonical-op mapping so a caller that lost the response can recover the committed
  // receipt by its request id. Losing this map on restart only drops the correlation; the write
  // itself stays authoritative (dec_3E49EDAB CH1).
  const requestReceiptTargets = new Map<string, string>(),
    REQUEST_RECEIPT_LIMIT = daemonProtocolFleetPolicy.defaultValue.fleet.requestReceiptLimit,
    requestReceiptKey = (repoId: string, requestOpId: string) => `${repoId}\0${requestOpId}`,
    rememberRequestReceipt = (repoId: string, requestOpId: string, canonicalOpId: unknown): void => {
      if (typeof canonicalOpId !== "string" || canonicalOpId.length === 0) return;
      const key = requestReceiptKey(repoId, requestOpId);
      requestReceiptTargets.delete(key);
      requestReceiptTargets.set(key, canonicalOpId);
      while (requestReceiptTargets.size > REQUEST_RECEIPT_LIMIT) {
        const oldest = requestReceiptTargets.keys().next().value;
        if (oldest === undefined) break;
        requestReceiptTargets.delete(oldest);
      }
    },
    resolveRequestReceipt = (repoId: string, requestOpId: string): string =>
      requestReceiptTargets.get(requestReceiptKey(repoId, requestOpId)) ?? requestOpId,
    // A no_changes or rejection receipt may name an id that was never appended. Remember only a
    // target receipt-show can actually resolve, so a legal retry cannot overwrite an earlier
    // committed mapping with an unpublished id (review F3).
    isRecoverableReceipt = (receipt: unknown): boolean => {
      if (typeof receipt !== "object" || receipt === null) return false;
      const value = receipt as { readonly outcome?: unknown; readonly event?: unknown };
      return value.outcome === "applied" || (value.event !== null && value.event !== undefined);
    };
  const backupBuildQueue = createBaseBackupQueue(options.replicationBaseBackupConcurrency ?? 2);
  const snapshotPinTtlMs = options.replicationSnapshotPinTtlMs ?? 24 * 60 * 60 * 1000;
  const snapshotMaxPins = options.replicationSnapshotMaxPins ?? 16;
  const snapshotMaxBytes = options.replicationSnapshotMaxBytes ?? 16 * 1024 * 1024 * 1024;
  const segmentBoundaryRevisions =
    options.replicationSnapshotSegmentBoundaryRevisions ?? DEFAULT_SNAPSHOT_SEGMENT_BOUNDARY_REVISIONS;
  type CachedBackup = CachedBackupEntry;
  const backupCache = new Map<string, CachedBackup>();
  const pinnedSnapshots = new Map<string, CachedBackup>();
  // Each built snapshot owns <backupsRoot>/<repoId>/<snapshotId>/ with pin.json so valid pins
  // survive center restarts for byte-range resume and immutable segment reuse.
  const backupsRoot = path.join(options.stateRoot, "replication-backups");
  const attachedReplicationHead = (repoId: string) =>
    options.host.status().repos.some((repo) => repo.repoId === repoId && repo.state === "attached")
      ? readReplicationHead(repoId)
      : null;
  const removeEmptyRepoBackupDir = (repoDir: string): void => {
    if (existsSync(repoDir) && readdirSync(repoDir).length === 0) {
      /* @gate-identity non-state/environment-io.1f2e3d4c5b6a7980 */ rmSync(repoDir, {
        recursive: true,
        force: true,
      });
    }
  };
  const retireBackup = (cached: CachedBackup): void => {
    if (cached.retired) return;
    cached.retired = true;
    const cacheKey = snapshotCacheKey(cached.repoId, cached.format, cached.mode, cached.segmentRevision ?? undefined);
    if (backupCache.get(cacheKey) === cached) backupCache.delete(cacheKey);
    pinnedSnapshots.delete(cached.snapshotId);
    if (cached.building) cached.controller.abort();
    const cleanup = () => {
      cached.releaseRetention();
      /* @gate-identity non-state/environment-io.39e0ae0592525fc2 */ rmSync(cached.directory, {
        recursive: true,
        force: true,
      });
      removeEmptyRepoBackupDir(path.dirname(cached.directory));
    };
    if (cached.building) void cached.archive.then(cleanup, cleanup);
    else cleanup();
  };
  const pinBackupRetention = (
    cached: CachedBackup,
    position: import("@harness-anything/storage").ReplicationPosition,
  ): void => pinCachedBackupRetention(cached, (pos) => retentionFor(cached.repoId).pin(pos), position);
  const readCachedBackupWalStatus = (
    cached: CachedBackup,
    activeStore?: ReturnType<typeof openFleetStorage>,
  ): "available" | "pruned" => {
    const targetStore =
      activeStore ??
      (options.host.status().repos.some((repo) => repo.repoId === cached.repoId && repo.state === "attached")
        ? openFleetStorage({
            rootDir: repoRoot(cached.repoId),
            repoId: cached.repoId,
            storage: options.storage?.[cached.repoId],
          })
        : null);
    if (!targetStore) return "available";
    try {
      return walSuffixStatus(
        cached,
        (pos) => readReplicationPage({ read: (after) => targetStore.replicationCommits(after, 1) }, pos).page,
      );
    } finally {
      if (!activeStore) targetStore.close();
    }
  };
  const retireIdleBackupIfStale = (
    cached: CachedBackup,
    nowMs: number,
    activeRepoId?: string,
    activeStore?: ReturnType<typeof openFleetStorage>,
  ): void => {
    if (cached.users !== 0) return;
    const isV4Segment = cached.format === "v4" && cached.segmentRevision !== null;
    const matchingStore = activeRepoId === cached.repoId ? activeStore : undefined;
    const shouldRetire = retireableIdleBackup({
      candidate: cached,
      currentHead: isV4Segment
        ? (matchingStore?.replicationPosition() ?? attachedReplicationHead(cached.repoId))
        : null,
      walSuffixAvailable: isV4Segment ? readCachedBackupWalStatus(cached, matchingStore) === "available" : undefined,
      boundaryRevisions: segmentBoundaryRevisions,
      retentionWindowCommits,
      nowMs,
    });
    if (shouldRetire) retireBackup(cached);
  };
  const evictSnapshotsIfNeeded = (activeRepoId?: string, activeStore?: ReturnType<typeof openFleetStorage>): void => {
    const nowMs = Date.now();
    for (const cached of [...pinnedSnapshots.values()]) {
      retireIdleBackupIfStale(cached, nowMs, activeRepoId, activeStore);
    }
    for (const victim of selectIdlePinsForEviction(pinnedSnapshots, snapshotMaxPins, snapshotMaxBytes)) {
      retireBackup(victim);
    }
  };
  // Reload valid, non-expired pinned snapshots on center boot; remove corrupt/expired/unpinned dirs.
  if (existsSync(backupsRoot)) {
    const nowMs = Date.now();
    for (const repoEntry of readdirSync(backupsRoot, { withFileTypes: true })) {
      const repoPath = path.join(backupsRoot, repoEntry.name);
      if (!repoEntry.isDirectory()) {
        /* @gate-identity non-state/environment-io.22ed4ffe787ceb39 */ rmSync(repoPath, {
          recursive: true,
          force: true,
        });
        continue;
      }
      const repoId = repoEntry.name;
      for (const snapEntry of readdirSync(repoPath, { withFileTypes: true })) {
        const snapshotDir = path.join(repoPath, snapEntry.name);
        let loaded = false;
        if (snapEntry.isDirectory()) {
          try {
            const raw = readFileSync(hostEnvironmentFilePath("fleetSnapshotPin", snapshotDir), "utf8");
            const validated = parseSnapshotPinRecord(raw, snapEntry.name, repoId, nowMs);
            if (validated) {
              const archivePath = path.join(snapshotDir, validated.pin.archiveFile);
              if (existsSync(archivePath) && statSync(archivePath).size === validated.pin.size) {
                const cached = buildCachedBackupFromPin({
                  validated,
                  repoId,
                  snapshotDir,
                  archivePath,
                  unpin: validated.format === "v4" ? () => undefined : retentionFor(repoId).pin(validated.pin.position),
                });
                pinnedSnapshots.set(validated.pin.snapshotId, cached);
                if (validated.format === "v4" && validated.segmentRevision !== null) {
                  backupCache.set(
                    snapshotCacheKey(repoId, validated.format, validated.mode, validated.segmentRevision),
                    cached,
                  );
                }
                loaded = true;
              }
            }
          } catch (error) {
            consumeKnownError(error);
            loaded = false;
          }
        }
        if (!loaded) {
          /* @gate-identity non-state/environment-io.5c6d7e8f90123456 */ rmSync(snapshotDir, {
            recursive: true,
            force: true,
          });
        }
      }
      removeEmptyRepoBackupDir(repoPath);
    }
    evictSnapshotsIfNeeded();
  }
  const releaseBackupUser = (cached: CachedBackup, nodeId: string): void => {
    cached.queueListeners.delete(nodeId);
    if (cached.users > 0) cached.users -= 1;
    if (cached.users === 0 && !cached.building) {
      if (cached.format === "v4") cached.releaseRetention();
      retireIdleBackupIfStale(cached, Date.now());
    }
  };
  const listenForBackupQueue = (cached: CachedBackup, nodeId: string, repoId: string): void => {
    cached.queueListeners.set(nodeId, (status) =>
      replicaStatus.recordActivity(
        { nodeId, repoId },
        status ? "backup_queued" : "building_backup",
        status ?? undefined,
      ),
    );
    if (cached.queueStatus) cached.queueListeners.get(nodeId)!(cached.queueStatus);
  };
  const reportBackupQueue = (
    cached: CachedBackup,
    status: import("../../fleet-sync/fleet/basebackup-queue.ts").BaseBackupQueueStatus | null,
  ): void => {
    cached.queueStatus = status;
    for (const listener of cached.queueListeners.values()) listener(status);
  };
  const onReplicationStart = async (
    nodeId: string,
    accessToken: string | undefined,
    frame: import("../../fleet-sync/fleet/protocol.ts").ReplicationFrame & { readonly type: "replica.start" },
    peer: import("../../fleet-sync/fleet/protocol.ts").ReplicationPeer,
    signal: AbortSignal,
  ) => {
    const replicaKeyForNode = { nodeId, repoId: frame.repoId },
      supportsCenterMovedDetails = frame.capabilities?.includes(CENTER_MOVED_DETAILS_CAPABILITY) ?? false;
    replicaStatus.recordActivity(replicaKeyForNode, "authorizing");
    let readerProfile: { personId: string; nodeId: string };
    try {
      ({ readerProfile } = await admitReplica(nodeId, frame.repoId, accessToken));
      signal.throwIfAborted();
      nodeAdmission.assertOpen(nodeId);
    } catch (error) {
      if (error instanceof FleetFault && error.code === "authorization_denied") {
        await peer.send({ type: "replica.resync", reason: "authorization_denied" });
        throw error;
      }
      await sendCenterMovedReplicaReject({
        peer,
        error,
        centerBuildCommit: daemonBuildStamp().commit,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        includeCenterMovedDetails: supportsCenterMovedDetails,
      });
      throw error;
    }
    const centerBuildCommit = daemonBuildStamp().commit;
    replicaStatus.recordActivity(replicaKeyForNode, "preparing_replica");
    if ((frame.taskEventShapeVersion ?? 0) < TASK_EVENT_SHAPE_COMPAT_VERSION) {
      const failure = {
        code: "edge_upgrade_required",
        message: `Edge must upgrade to center build ${centerBuildCommit?.slice(0, 7) ?? "unknown"} before applying task event shape ${TASK_EVENT_SHAPE_COMPAT_VERSION}.`,
      };
      await peer.send({
        type: "replica.reject",
        ...failure,
        centerBuildCommit,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      });
      throw new FleetFault(failure.code, failure.message);
    }
    let currentAccessToken = accessToken;
    const acceptedCapabilities = [
      ...(frame.capabilities?.includes(SNAPSHOT_RESUME_CAPABILITY) ? [SNAPSHOT_RESUME_CAPABILITY] : []),
      ...(frame.capabilities?.includes(SNAPSHOT_BINARY_WIRE_CAPABILITY) ? [SNAPSHOT_BINARY_WIRE_CAPABILITY] : []),
      ...(frame.capabilities?.includes(SNAPSHOT_OBJECT_PACK_CAPABILITY) ? [SNAPSHOT_OBJECT_PACK_CAPABILITY] : []),
      ...(frame.capabilities?.includes(BASEBACKUP_V4_CAPABILITY) ? [BASEBACKUP_V4_CAPABILITY] : []),
      ...(supportsCenterMovedDetails ? [CENTER_MOVED_DETAILS_CAPABILITY] : []),
      ...(frame.capabilities?.includes(OBJECT_MANIFEST_TOTALS_CAPABILITY) ? [OBJECT_MANIFEST_TOTALS_CAPABILITY] : []),
      ...(frame.capabilities?.includes(REPLICA_TOKEN_REFRESH_CAPABILITY) ? [REPLICA_TOKEN_REFRESH_CAPABILITY] : []),
    ];
    await peer.send({
      type: "replica.accept",
      centerBuildCommit,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      ...(acceptedCapabilities.length > 0 ? { capabilities: acceptedCapabilities } : {}),
    });
    const rootDir = repoRoot(frame.repoId);
    const store = openFleetStorage({ rootDir, repoId: frame.repoId, storage: options.storage?.[frame.repoId] });
    const slots = replicationSlots;
    nodeAdmission.assertOpen(nodeId);
    const owned = ownedEpochFor(frame.repoId),
      lease = writerEpoch.withAppendFence(frame.repoId, owned.epoch, owned.holderId, () =>
        slots.claim({ repoId: frame.repoId, nodeId }, store.replicationPosition().history),
      );
    const retention = retentionFor(frame.repoId);
    let activeBackup: CachedBackup | null = null;
    const attachBackupUser = (cached: CachedBackup, archive: BaseBackupArchive, resumeOffset: number) => {
      activeBackup = cached;
      let releasedAt: number | undefined;
      return {
        ...archive,
        snapshotId: cached.snapshotId,
        resumeOffset,
        metadata: { ...archive.metadata, readerProfile },
        release: async () => {
          if (releasedAt !== undefined) return;
          releasedAt = Date.now();
          releaseBackupUser(cached, nodeId);
        },
      };
    };
    const source = {
      updateAccessToken: (nextAccessToken: string) => {
        currentAccessToken = nextAccessToken;
      },
      authorize: async () => {
        try {
          writerEpoch.assert(frame.repoId, owned.epoch, owned.holderId);
          await admitReplica(nodeId, frame.repoId, currentAccessToken);
        } catch (error) {
          if (error instanceof FleetFault && error.code === "authorization_denied")
            await peer.send({ type: "replica.resync", reason: "authorization_denied" });
          await sendCenterMovedReplicaFailure({ peer, error, includeCenterMovedDetails: supportsCenterMovedDetails });
          throw error;
        }
      },
      read: (after: import("@harness-anything/storage").ReplicationPosition) => {
        const head = store.replicationPosition();
        // A slot beyond the retention cap has lost its suffix (max_slot_wal_keep_size): resync.
        if (head.sequence - after.sequence > retentionWindowCommits) return null;
        return store.replicationCommits(after, 64);
      },
      acknowledged: async (ackSeq?: number) => {
        await retention.advance(store.replicationPosition());
        if (
          activeBackup &&
          ackSeq !== undefined &&
          activeBackup.positionSequence !== null &&
          ackSeq >= activeBackup.positionSequence
        ) {
          activeBackup.acked = true;
        }
        evictSnapshotsIfNeeded(frame.repoId, store);
      },
      // Commits land in the repo writer process, so this process polls the head on a short timer; an
      // idle stream costs one indexed read per interval, never a spinning event loop.
      // Returning without a new commit makes the sender emit `replica.progress`: the idle keepalive.
      wait: async (after: import("@harness-anything/storage").ReplicationPosition, waitSignal: AbortSignal) => {
        const until = AbortSignal.any([
          waitSignal,
          AbortSignal.timeout(options.replicationKeepaliveMs ?? REPLICATION_KEEPALIVE_MS),
        ]);
        while (!until.aborted && store.replicationPosition().sequence <= after.sequence)
          await delay(REPLICATION_HEAD_POLL_MS, until);
      },
      backup: async (
        backupSignal: AbortSignal,
        resumeSnapshot?: { readonly snapshotId: string; readonly offset: number },
        backupOptions?: { readonly mode?: "monolithic" | "split"; readonly format?: "v3" | "v4" },
      ) => {
        const mode: "monolithic" | "split" = backupOptions?.mode === "split" ? "split" : "monolithic";
        const format: "v3" | "v4" = backupOptions?.format === "v4" ? "v4" : "v3";
        const currentHead = store.replicationPosition();
        const segmentRevision =
          format === "v4" ? segmentBoundaryForRevision(currentHead.revision, segmentBoundaryRevisions) : null;
        const cacheKey = snapshotCacheKey(frame.repoId, format, mode, segmentRevision ?? undefined);
        evictSnapshotsIfNeeded();
        if (format === "v3" && resumeSnapshot && resumeSnapshot.offset > 0) {
          const pinned = pinnedSnapshots.get(resumeSnapshot.snapshotId);
          if (
            pinned &&
            pinned.repoId === frame.repoId &&
            pinned.mode === mode &&
            pinned.format === format &&
            !pinned.retired &&
            Date.now() < pinned.expiresAtMs
          ) {
            if (pinned.positionHistory !== null && pinned.positionHistory !== lease.history) {
              if (!pinned.building && pinned.users === 0) retireBackup(pinned);
            } else {
              replicaStatus.recordActivity(replicaKeyForNode, "waiting_shared_backup");
              pinned.users += 1;
              listenForBackupQueue(pinned, nodeId, frame.repoId);
              try {
                const archive = await awaitWithSignal(pinned.archive, backupSignal);
                if (resumeSnapshot.offset <= archive.size) {
                  return attachBackupUser(pinned, archive, resumeSnapshot.offset);
                }
                releaseBackupUser(pinned, nodeId);
              } catch (error) {
                releaseBackupUser(pinned, nodeId);
                throw error;
              }
            }
          }
        }
        const cached = backupCache.get(cacheKey);
        const walAvailable =
          cached && !cached.building && format === "v4"
            ? readCachedBackupWalStatus(cached, store) === "available"
            : true;
        if (cached && format === "v4" && !cached.building && !walAvailable && cached.users === 0) retireBackup(cached);
        const reuseDecision = backupCacheReuseAction({
          cached,
          format,
          currentHead,
          priorSlotAck: slots.cursor({ repoId: frame.repoId, nodeId }),
          history: lease.history,
          walAvailable,
          boundaryRevisions: segmentBoundaryRevisions,
          retentionWindowCommits,
          nowMs: Date.now(),
        });
        if (cached && reuseDecision === "reuse") {
          if (cached.positionHistory !== null && cached.positionHistory !== lease.history) {
            if (!cached.building && cached.users === 0) retireBackup(cached);
          } else {
            replicaStatus.recordActivity(replicaKeyForNode, "waiting_shared_backup");
            if (cached.format === "v4" && !cached.building && cached.users === 0) {
              const cachedPos = cachedBackupPosition(cached);
              if (cachedPos) pinBackupRetention(cached, cachedPos);
            }
            cached.users += 1;
            listenForBackupQueue(cached, nodeId, frame.repoId);
            try {
              const archive = await awaitWithSignal(cached.archive, backupSignal);
              return attachBackupUser(cached, archive, 0);
            } catch (error) {
              releaseBackupUser(cached, nodeId);
              throw error;
            }
          }
        }
        let resolveArchive!: (archive: BaseBackupArchive) => void, rejectArchive!: (error: unknown) => void;
        const snapshotId = randomUUID();
        const archive = new Promise<BaseBackupArchive>((resolve, reject) => {
            resolveArchive = resolve;
            rejectArchive = reject;
          }),
          directory = path.join(backupsRoot, frame.repoId, snapshotId),
          cachedArchive: CachedBackup = {
            snapshotId,
            repoId: frame.repoId,
            mode,
            format,
            segmentRevision,
            archive,
            directory,
            controller: new AbortController(),
            queueListeners: new Map(),
            users: 1,
            building: true,
            retired: false,
            acked: false,
            createdAtMs: Date.now(),
            expiresAtMs: Date.now() + snapshotPinTtlMs,
            size: 0,
            positionHistory: lease.history,
            positionSequence: null,
            positionRevision: null,
            queueStatus: null,
            releaseRetention: () => undefined,
          };
        listenForBackupQueue(cachedArchive, nodeId, frame.repoId);
        backupCache.set(cacheKey, cachedArchive);
        let releaseBuild: ((completed?: boolean) => void) | undefined,
          completed = false;
        void (async () => {
          const buildSignal = AbortSignal.any([closing.signal, cachedArchive.controller.signal]);
          releaseBuild = await acquireBaseBackupForRepo(backupBuildQueue, frame.repoId, buildSignal, (status) =>
            reportBackupQueue(cachedArchive, status),
          );
          buildSignal.throwIfAborted();
          reportBackupQueue(cachedArchive, null);
          pinBackupRetention(cachedArchive, store.replicationPosition());
          return options.host.replica(frame.repoId).backup(
            {
              directory,
              mode,
              format,
              ...(options.replicationHotSetThresholdBytes !== undefined
                ? { hotSetThresholdBytes: options.replicationHotSetThresholdBytes }
                : {}),
              writerEpochFence: {
                schema: "harness-writer-epoch-fence/v1",
                stateRoot: options.writerEpochStateRoot ?? options.stateRoot,
                repoId: frame.repoId,
                epoch: owned.epoch,
                holderId: owned.holderId,
              },
              sqliteBaseBackupCacheDirectory: centerSqliteBaseBackupCacheDirectory(options.stateRoot, frame.repoId),
              deferSqliteBaseBackupCachePublish: true,
            },
            buildSignal,
          );
        })()
          .then(async (built) => {
            const createdAtMs = Date.now();
            const expiresAtMs = createdAtMs + snapshotPinTtlMs;
            const builtWithSegment: BaseBackupArchive =
              segmentRevision !== null ? { ...built, segmentRevision } : built;
            cachedArchive.size = builtWithSegment.size;
            cachedArchive.positionHistory = builtWithSegment.metadata.position.history;
            cachedArchive.positionSequence = builtWithSegment.metadata.position.sequence;
            cachedArchive.positionRevision = builtWithSegment.metadata.position.revision;
            cachedArchive.createdAtMs = createdAtMs;
            cachedArchive.expiresAtMs = expiresAtMs;
            const pinRecord = buildSnapshotPinRecord({
              snapshotId,
              repoId: frame.repoId,
              mode,
              format,
              segmentRevision,
              built: builtWithSegment,
              createdAtMs,
              expiresAtMs,
            });
            await writeHostEnvironmentFile("fleetSnapshotPin", directory, JSON.stringify(pinRecord));
            completed = true;
            pinnedSnapshots.set(snapshotId, cachedArchive);
            resolveArchive(builtWithSegment);
            evictSnapshotsIfNeeded();
          })
          .catch((error: unknown) => {
            rejectArchive(error);
            retireBackup(cachedArchive);
          })
          .finally(() => {
            cachedArchive.building = false;
            releaseBuild?.(completed);
            if (cachedArchive.users === 0) {
              if (cachedArchive.format === "v4") cachedArchive.releaseRetention();
              if (!completed) retireBackup(cachedArchive);
              else retireIdleBackupIfStale(cachedArchive, Date.now());
            }
          });
        try {
          const built = await awaitWithSignal(cachedArchive.archive, backupSignal);
          return attachBackupUser(cachedArchive, built, 0);
        } catch (error) {
          releaseBackupUser(cachedArchive, nodeId);
          throw error;
        }
      },
      object: async function* (sha256: string) {
        const bytes = store.readContentObject(sha256);
        if (bytes === null) throw new Error(`replication content object missing: ${sha256}`);
        yield bytes;
      },
    };
    try {
      await runWalSender({
        peer,
        source,
        slots,
        lease,
        signal,
        onActivity: (phase, transfer) => {
          if (!signal.aborted) replicaStatus.recordActivity(replicaKeyForNode, phase, transfer);
        },
        onAcknowledged: () => replicaStatus.clearFailure(replicaKeyForNode),
      });
    } finally {
      store.close();
    }
  };
  const findOwnedClaim = (nodeId: string, repoId: string, descriptor: Parameters<typeof findOwnedClaimImpl>[3]) =>
      findOwnedClaimImpl(extracted, nodeId, repoId, descriptor),
    discardOwnedClaims = (
      nodeId: string,
      repoId: string,
      changes: readonly { readonly candidate: { readonly ref: string } }[],
      expectedGenerations?: ReadonlyMap<string, number>,
    ) => discardOwnedClaimsImpl(extracted, nodeId, repoId, changes, expectedGenerations);
  const persist = () => writeCenterDurableJson(stateFile, state),
    auth = writerAuth;
  const versionWarnings = new Map<string, string>();
  // Every frame after the hello belongs to one TLS session, and that session's hello named the
  // interactive client Keycloak minted its human token under. Carrying it here means each branch
  // inherits the session's client instead of re-deriving one per frame (the center audits `azp`).
  const nodeContext = async (nodeId: string, repoId: string, accessToken?: string) => {
    const node = { nodeId, repoId, accessToken };
    repoRoot(repoId);
    return node;
  };
  const assertFrameEpoch = (repoId: string, provided: number): void => {
    const current = currentEpochFor(repoId);
    if (provided !== current.epoch)
      throw new FleetFault(
        "writer_epoch_stale",
        [
          "writer epoch ",
          `${provided}`,
          " is stale for ",
          `${repoId}`,
          "; current epoch is ",
          `${current.epoch}`,
          ". Query the receipt or reacquire admission before retrying.",
        ].join(""),
      );
  };
  const safeLocal = (repoId: string, child: string) => {
      const local = resolveHarnessLayout(repoRoot(repoId)).localRoot,
        target = path.join(local, child);
      if (
        (existsSync(local) && lstatSync(local).isSymbolicLink()) ||
        (existsSync(target) && lstatSync(target).isSymbolicLink())
      )
        throw new FleetFault("unsafe_staging", "Fleet staging cannot traverse a symbolic link.");
      return target;
    },
    uploadPath = (uploadId: string, upload = state.uploads[uploadId]) => {
      if (!upload) throw new FleetFault("upload_unknown", "Upload metadata is missing.");
      return path.join(safeLocal(upload.repoId, "fleet-uploads"), `${uploadId}.part`);
    };
  for (const repo of options.host.status().repos)
    if (repo.state === "attached") reclaimConsumedClaims(extracted, repo.repoId);
  const admitReplica = async (nodeId: string, repoId: string, accessToken?: string) => {
    const moved = readListenerCenterRelocated(options, repoId);
    if (moved) throw centerMovedFleetFault(moved);
    if (!Number.isSafeInteger(options.replicaDiskQuotaBytes) || options.replicaDiskQuotaBytes! <= 0)
      throw new FleetFault("replica_quota_required", "Replica admission requires an explicit persistent disk quota.");
    const a = await nodeContext(nodeId, repoId, accessToken);
    // The request user's repository-read authority admits this node's replica (CH1).
    const principal = await replicaAdmission(a),
      replica = options.host.replica(a.repoId);
    return {
      a,
      replica,
      readerProfile: {
        personId: principal.fleetReplicaPrincipal?.personId ?? principal.oidcPrincipal!.personId,
        nodeId,
      },
    };
  };
  const handle = async (
    nodeId: string,
    frame: FleetFrameV1,
    window: SessionWindow,
    _clientGone: () => boolean = () => false,
    connectionSignal: AbortSignal,
    _progress: (frame: FleetFrameV1) => Promise<void>,
  ): Promise<Delivery> => {
    const requestSignal = connectionSignal ? AbortSignal.any([connectionSignal, closing.signal]) : closing.signal;
    if (frame.schema === "fleet.device.sessions.revoke/v1") {
      if (!(await options.nodeOwner(nodeId)))
        throw new FleetFault("node_owner_unregistered", `Node ${nodeId} is not active.`);
      if (!options.revokeDeviceSessions)
        throw new FleetFault("device_login_unavailable", "Device session revocation is unavailable.");
      await options.revokeDeviceSessions(nodeId);
      return immediate({
        schema: "fleet.device.sessions.revoked/v1",
        messageId: mid(frame.messageId, "device"),
        inReplyTo: frame.messageId,
      });
    }
    if (frame.schema === "fleet.device.login/v1") {
      const personId = await options.nodeOwner(nodeId);
      if (!personId) throw new FleetFault("node_owner_unregistered", `Node ${nodeId} has no registered owner.`);
      if (!options.deviceLoginNotice)
        throw new FleetFault("device_login_unavailable", "Device login notices are unavailable.");
      options.deviceLoginNotice(nodeId, personId, frame);
      return immediate({
        schema: "fleet.device.login.result/v1",
        messageId: mid(frame.messageId, "device"),
        inReplyTo: frame.messageId,
      });
    }
    if (frame.schema === "fleet.repo.metadata.get/v1") {
      const a = await nodeContext(nodeId, frame.repoId, frame.accessToken),
        replicaReadAdmission = frame.actionKind === "repository-read",
        // Machine tokens are accepted only through node-bound replica admission for this read action.
        principal = replicaReadAdmission ? await replicaAdmission(a) : await readerAuth(a),
        baseLedgerSha = options.host.replica(a.repoId).ledgerCut(),
        actionAllowed =
          frame.actionKind === undefined
            ? null
            : replicaReadAdmission
              ? true
              : (
                  await options.host.authorize(
                    a.repoId,
                    frame.actionKind,
                    {
                      ...principal,
                      ...(frame.executionCredential ? { executionCredential: frame.executionCredential } : {}),
                    },
                    frame.taskId ? { taskId: frame.taskId } : undefined,
                  )
                ).outcome === "allowed";
      if (
        actionAllowed === true &&
        frame.actionKind === "task-submit" &&
        frame.taskId !== undefined &&
        frame.executionId !== undefined
      ) {
        const submitAuth = await writerAuth(a, frame.accessToken, frame.executionCredential, requestSignal),
          shown = await observedRunCenterWriter(a.repoId, { kind: "task-show", taskId: frame.taskId }, submitAuth);
        if (shown.outcome !== "applied" || typeof shown.evidence !== "string")
          throw new FleetFault("task_read_failed", "Cannot read the delivery task at the center.");
        const snapshot = JSON.parse(shown.evidence) as FleetDeliveryTask;
        try {
          assertFleetDeliveryHolder(snapshot, {
            nodeId,
            personId: principal.oidcPrincipal!.personId,
            ...(frame.executionId !== null ? { executionId: frame.executionId } : {}),
          });
        } catch (error) {
          throw new FleetFault("lease_holder_mismatch", runtimeErrorMessage(error));
        }
      }
      if (!baseLedgerSha) throw new FleetFault("projection_pending", "Current ledger cut is unavailable.", true);
      if (frame.resumePosition && !replicaReadAdmission)
        throw new FleetFault("authorization_denied", "Lineage preflight requires repository-read admission.");
      const centerGit = frame.includeGitMetadata
        ? await readFleetCenterGitMetadata(
            options.host.status().repos.find((repo) => repo.repoId === a.repoId)?.rootDir ?? "",
            hasDaemonGitFollower(options.storage?.[a.repoId]),
          )
        : { originUrl: null, originAddress: null, originPushUrls: [], defaultBranch: null, defaultBranchCommit: null };
      const owned = ownedEpochFor(a.repoId),
        lineage = await readCenterRepointLineage({
          rootDir: repoRoot(a.repoId),
          repoId: a.repoId,
          storage: options.storage?.[a.repoId],
          position: frame.resumePosition,
          retentionWindowCommits,
          ownedEpoch: owned,
          assertWriterEpoch: (repoId, epoch, holderId) => writerEpoch.assert(repoId, epoch, holderId),
        });
      return immediate({
        schema: "fleet.repo.metadata.result/v1",
        personId: principal.fleetReplicaPrincipal?.personId ?? principal.oidcPrincipal!.personId,
        actionAllowed,
        messageId: mid(frame.messageId, "metadata"),
        inReplyTo: frame.messageId,
        repoId: a.repoId,
        baseLedgerSha,
        writerEpoch: owned.epoch,
        replicationSequence: lineage?.replicationSequence ?? replicationHead(a.repoId),
        originUrl: centerGit.originUrl,
        ...(centerGit.originAddress === undefined ? {} : { originAddress: centerGit.originAddress }),
        originPushUrls: centerGit.originPushUrls,
        defaultBranch: centerGit.defaultBranch,
        defaultBranchCommit: centerGit.defaultBranchCommit,
        ...(lineage ? { lineage: lineage.witness } : {}),
      });
    }
    if (frame.schema === "fleet.receipt.get/v1") {
      const a = await nodeContext(nodeId, frame.repoId, frame.accessToken),
        canonicalOpId = resolveRequestReceipt(a.repoId, frame.opId),
        receipt = await observedRunCenterWriter(
          a.repoId,
          { kind: "receipt-show", opId: canonicalOpId },
          await readerAuth(a, false, requestSignal),
        );
      return immediate({
        schema: "fleet.receipt.result/v1",
        messageId: mid(frame.messageId, "receipt"),
        inReplyTo: frame.messageId,
        opId: frame.opId,
        receipt: receipt as unknown as Record<string, unknown>,
      });
    }
    if (frame.schema === "fleet.blob.get/v1") {
      return handleFleetBlobGetFrame({
        nodeId,
        frame,
        nodeContext,
        admitReplicaRead: (node) => replicaAdmission(node),
        repoRoot,
        storage: options.storage,
      });
    }
    if (frame.schema === "fleet.upload.begin/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken),
          // The caller's request id belongs to the upload identity. Two logically distinct
          // publishes that happen to produce the same bytes (a repeated runtime failure body is
          // the common case) are two claims, so one publish consuming its claim can never
          // invalidate the other's. A retry that lost the ready frame resends the same opId and
          // therefore still resumes the same durable prefix instead of staging a second copy.
          uploadId = digestId(
            nodeId,
            a.repoId,
            frame.opId,
            frame.content.sha256,
            String(frame.content.size),
            frame.content.mediaType,
          );
        await repoAdmission(a);
        reclaimConsumedClaims(extracted, a.repoId);
        for (const id of window.uploads) if (state.uploads[id]?.descriptor !== null) window.uploads.delete(id);
        let upload = state.uploads[uploadId];
        if (upload && !sameFleetBlob(upload.content, frame.content))
          throw new FleetFault("upload_conflict", "Upload identity conflicts with persisted metadata.");
        const occupancy = uploadWindow(state),
          node = occupancy.nodes.find((entry) => entry.nodeId === nodeId),
          detail = `receiving=${occupancy.receiving}, staged=${occupancy.staged}, limit=${occupancy.limit}`;
        if (!upload && occupancy.receiving >= occupancy.limit)
          throw new FleetFault("busy", `Upload recovery window is full (${detail}).`, true);
        if (!upload && (node?.receiving ?? 0) >= FLEET_NODE_ACTIVE_UPLOADS)
          throw new FleetFault(
            "busy",
            `Node already has ${FLEET_NODE_ACTIVE_UPLOADS} active uploads (node staged=${node?.staged ?? 0}; ${detail}).`,
            true,
          );
        if (!upload?.descriptor && !window.uploads.has(uploadId) && window.uploads.size >= 8) {
          const file = upload ? uploadPath(uploadId, upload) : null;
          throw new FleetFault(
            "busy",
            `Session upload window is full (receiving=${window.uploads.size}, limit=8; global ${detail}).`,
            true,
            file && existsSync(file) ? statSync(file).size : 0,
          );
        }
        if (!upload)
          upload = state.uploads[uploadId] = {
            nodeId,
            repoId: a.repoId,
            content: frame.content,
            descriptor: null,
          };
        const file = uploadPath(uploadId, upload);
        if (!upload.descriptor) {
          /* @gate-identity state-store/document.fleet-upload-staging */ mkdirSync(path.dirname(file), {
            recursive: true,
          });
          if (!existsSync(file)) /* @gate-identity state-store/document.fleet-upload-staging */ writeFileSync(file, "");
        }
        if (!upload.descriptor) window.uploads.add(uploadId);
        else markClaimStaged(extracted, uploadId);
        persist();
        return immediate({
          schema: "fleet.upload.ready/v1",
          messageId: mid(frame.messageId, "ready"),
          inReplyTo: frame.messageId,
          uploadId,
          resumeOffset: upload.descriptor ? upload.content.size : existsSync(file) ? statSync(file).size : 0,
          status: upload.descriptor ? "already_staged" : "receiving",
          replicationSequence: null,
        });
      });
    }
    if (frame.schema === "fleet.upload.chunk/v1") {
      return runFleetCenterWrite(frame, async () => {
        const initial = ownedUpload(state, nodeId, frame.uploadId);
        await repoAdmission({ nodeId, repoId: initial.repoId, accessToken: frame.accessToken });
        const upload = ownedUpload(state, nodeId, frame.uploadId),
          file = uploadPath(frame.uploadId, upload),
          bytes = Buffer.from(frame.dataBase64, "base64");
        if (frame.offset + bytes.length > upload.content.size)
          throw new FleetFault(
            "upload_oversize",
            "Chunk extends past the declared upload size.",
            false,
            upload.content.size,
          );
        const length = existsSync(file) ? statSync(file).size : 0;
        if (frame.offset > length)
          throw new FleetFault("upload_gap", "Chunk offset is beyond the durable prefix.", true, length);
        if (frame.offset < length) {
          // Replay comparison reads only the contested window; the durable
          // prefix can be far larger than the chunk being retried.
          if (!readFileWindow(file, frame.offset, bytes.length).equals(bytes))
            throw new FleetFault("upload_replay_mismatch", "Replayed chunk differs from durable bytes.");
        } else {
          /* @gate-identity state-store/document.fleet-upload-staging */ appendFileSync(file, bytes);
          syncFile(file);
        }
        return immediate({
          schema: "fleet.upload.ready/v1",
          messageId: mid(frame.messageId, "chunk"),
          inReplyTo: frame.messageId,
          uploadId: frame.uploadId,
          resumeOffset: statSync(file).size,
          status: "receiving",
          replicationSequence: null,
        });
      });
    }
    if (frame.schema === "fleet.upload.finish/v1") {
      return runFleetCenterWrite(frame, async () => {
        const initial = state.uploads[frame.uploadId];
        if (!initial || initial.nodeId !== nodeId)
          throw new FleetFault("upload_unknown", "Upload is unknown or belongs to another node.");
        await readerAuth({ nodeId, repoId: initial.repoId, accessToken: frame.accessToken });
        const a = await nodeContext(nodeId, initial.repoId, frame.accessToken),
          upload = state.uploads[frame.uploadId];
        if (!upload || upload.nodeId !== nodeId || upload.repoId !== a.repoId)
          throw new FleetFault("upload_unknown", "Upload is unknown or belongs to another node.", true);
        const wasStaged = upload.descriptor !== null,
          file = uploadPath(frame.uploadId, upload),
          descriptor = upload.descriptor ?? { ref: `doc-sync-claims/${frame.uploadId}`, ...upload.content },
          target = path.join(safeLocal(a.repoId, "doc-sync-claims"), frame.uploadId);
        if (!upload.descriptor) {
          const source = existsSync(file) ? file : target;
          if (!existsSync(source)) throw new FleetFault("upload_missing", "Durable upload prefix is missing.", true, 0);
          const bytes = readFileSync(source);
          if (bytes.byteLength !== upload.content.size || sha256Bytes(bytes) !== upload.content.sha256)
            throw new FleetFault(
              "content_claim_mismatch",
              "Upload size or digest does not match the declaration.",
              true,
              bytes.byteLength,
            );
          /* @gate-identity state-store/document.fleet-upload-staging */ mkdirSync(path.dirname(target), {
            recursive: true,
          });
          if (source !== target) {
            /* @gate-identity state-store/document.fleet-upload-staging */ renameSync(source, target);
            syncDirectory(path.dirname(source));
          }
          syncDirectory(path.dirname(target));
          upload.descriptor = descriptor;
          persist();
        } else if (!existsSync(target)) {
          delete state.uploads[frame.uploadId];
          delete claimGenerations[frame.uploadId];
          persist();
          throw new FleetFault("upload_missing", "Durable upload prefix is missing.", true, 0);
        }
        markClaimStaged(extracted, frame.uploadId);
        window.uploads.delete(frame.uploadId);
        return immediate({
          schema: "fleet.upload.result/v1",
          messageId: mid(frame.messageId, "result"),
          inReplyTo: frame.messageId,
          status: wasStaged ? "already_staged" : "staged",
          descriptor,
          replicationSequence: null,
        });
      });
    }
    if (frame.schema === "fleet.doc.submit/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
        assertFrameEpoch(a.repoId, frame.writerEpoch);
        const completed: [string, number][] = [];
        for (const change of frame.changes) {
          const owned = findOwnedClaim(nodeId, a.repoId, change.candidate);
          if (!owned) throw new FleetFault("claim_not_owned", "Descriptor was not issued to this node.");
          completed.push([owned[0], claimGeneration(extracted, owned[0])]);
        }
        // The submit names its execution channel itself: shared-surface prose
        // rides the repository channel (null) while task-context pushes name the
        // leased execution — decideDocWrite then arbitrates the holder against
        // the node's registered owner, never against a client claim.
        let executionId = frame.executionId;
        if (executionId === null && frame.taskId) {
          const shown = await observedRunCenterWriter(
            a.repoId,
            { kind: "task-show", taskId: frame.taskId },
            await auth(a, undefined, frame.executionCredential, requestSignal),
          );
          if (shown.outcome !== "applied" || typeof shown.evidence !== "string")
            throw new FleetFault("task_read_failed", "Cannot read the document task at the center.");
          const snapshot = JSON.parse(shown.evidence) as { readonly lease?: { readonly executionId?: unknown } | null };
          executionId = typeof snapshot.lease?.executionId === "string" ? snapshot.lease.executionId : null;
        }
        const receipt = await observedRunCenterWriter(
          a.repoId,
          {
            kind: "doc-submit",
            ...(frame.taskId ? { taskId: frame.taskId } : {}),
            executionId,
            baseLedgerSha: frame.baseLedgerSha,
            changes: frame.changes,
          },
          await auth(a, undefined, frame.executionCredential, requestSignal),
        );
        if (isSquadControlResult(receipt))
          throw new FleetFault(
            "execution_scope_mismatch",
            "Fleet document writes cannot return runtime control results.",
          );
        if (receipt.outcome === "applied") discardSubmittedClaims(extracted, completed);
        return immediate({
          schema: "fleet.doc.result/v1",
          messageId: mid(frame.messageId, "doc"),
          inReplyTo: frame.messageId,
          outcome: receipt.outcome,
          opId: receipt.opId,
          revision: receipt.revision ?? null,
          replicationSequence: writeReplicationSequence(a.repoId, receipt),
          code: receipt.code ?? null,
          receipt: {
            ...(receipt as unknown as Readonly<Record<string, unknown>>),
            ...(frame.taskId ? { taskId: frame.taskId } : {}),
          },
        });
      });
    }
    if (frame.schema === "fleet.task.command/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
        try {
          assertFrameEpoch(a.repoId, frame.writerEpoch);
        } catch (error) {
          if (error instanceof FleetFault && error.code === "writer_epoch_stale" && frame.docChanges !== null)
            discardOwnedClaims(nodeId, a.repoId, frame.docChanges);
          throw error;
        }
        const intent = forwardingIntentForAction(commandDescriptorForAction(frame.action.kind).method, frame.action),
          intentIssue = forwardingIntentIssue(intent);
        if (intentIssue) throw new FleetFault("invalid_field", intentIssue);
        const verifiedClaims = verifyTaskCommandClaims(
          extracted,
          nodeId,
          a.repoId,
          frame,
          intent.inputs as typeof frame.action,
        );
        let command = verifiedClaims.command;
        try {
          if (command.kind === "task-submit" && typeof command.taskId === "string") {
            const submitAuth = await writerAuth(a, frame.accessToken, frame.executionCredential, requestSignal);
            const admission = await options.host.authorize(a.repoId, command.kind, submitAuth, {
              taskId: command.taskId,
            });
            if (admission.outcome !== "allowed")
              throw new FleetFault("authorization_denied", "Task delivery is not authorized.");
            const shown = await observedRunCenterWriter(
              a.repoId,
              { kind: "task-show", taskId: command.taskId },
              submitAuth,
            );
            if (shown.outcome !== "applied" || typeof shown.evidence !== "string")
              throw new FleetFault("task_read_failed", "Cannot read the delivery task.");
            const snapshot = JSON.parse(shown.evidence) as FleetDeliveryTask;
            if (snapshot.workspace?.kind === "worktree" && snapshot.lease) {
              const executionId = assertFleetDeliveryHolder(snapshot, {
                nodeId,
                personId: (await readerAuth(a)).oidcPrincipal!.personId,
                ...(typeof command.executionId === "string" ? { executionId: command.executionId } : {}),
              });
              const commitSha = await fetchWorkerDelivery(
                repoRoot(a.repoId),
                command.taskId,
                typeof command.commitSha === "string" ? command.commitSha : undefined,
              ).catch((error: unknown) => {
                throw new FleetFault("delivery_fetch_failed", runtimeErrorMessage(error));
              });
              command = { ...command, executionId, commitSha };
            }
          }
        } catch (error) {
          const code = runtimeErrorCode(error);
          if (code && ["lease_holder_mismatch", "delivery_fetch_failed"].includes(code))
            throw new FleetFault(code, runtimeErrorMessage(error));
          throw error;
        }
        const action = {
          ...command,
          ...(frame.docChanges === null ? {} : { docChanges: frame.docChanges }),
          ...(frame.mirrorBaseCut === null ? {} : { mirrorBaseCut: frame.mirrorBaseCut }),
        };
        const commandAuth = await writerAuth(a, frame.accessToken, frame.executionCredential, requestSignal);
        const reservation =
          command.kind === "doc-show" ? reserveDocShowBudget(nodeId, a.repoId, window.holderId) : null;
        try {
          let receipt: Awaited<ReturnType<typeof observedRunCenterWriter>>;
          if (command.kind === "runtime-cancel" || command.kind === "runtime-steer") {
            const { kind: controlKind, ...controlPayload } = command;
            receipt = (await dispatchCenterRuntimeControl(
              options,
              a.repoId,
              controlKind,
              controlPayload,
              frame.opId,
              commandAuth,
            )) as unknown as Awaited<ReturnType<typeof observedRunCenterWriter>>;
          } else {
            receipt = await observedRunCenterWriter(a.repoId, action, commandAuth);
          }
          if (isRecoverableReceipt(receipt)) rememberRequestReceipt(a.repoId, frame.opId, receipt.opId);
          if (reservation) connectionSignal.throwIfAborted();
          const applied = receipt.outcome !== "op_rejected" && receipt.outcome !== "indeterminate";
          const appliedCut = applied ? (receipt.cut ?? options.host.replica(a.repoId).ledgerCut()) : null;
          const result = {
            outcome: applied ? ("applied" as const) : ("op_rejected" as const),
            // The frame opId is the caller's request identity for this round trip. The receipt's
            // opId remains the canonical command identity (content + revision); receipt-show
            // resolves either the request id (through the correlation map) or that canonical id.
            opId: frame.opId,
            revision: receipt.revision ?? null,
            replicationSequence: writeReplicationSequence(a.repoId, receipt),
            ...(appliedCut && typeof appliedCut.revision === "number" && typeof appliedCut.headDigest === "string"
              ? {
                  appliedCut: {
                    revision: appliedCut.revision,
                    headDigest: appliedCut.headDigest,
                    schemaGeneration: 0,
                  },
                }
              : {}),
            code: receipt.code ?? null,
            receipt: receipt as unknown as Readonly<Record<string, unknown>>,
          };
          if (receipt.outcome === "applied" && frame.docChanges)
            discardOwnedClaims(nodeId, a.repoId, frame.docChanges, verifiedClaims.docGenerations);
          if (command.kind === "runtime-handoff-export" && command.candidate)
            discardOwnedClaims(
              nodeId,
              a.repoId,
              [{ candidate: command.candidate as import("./command-protocol.ts").FleetDescriptor }],
              verifiedClaims.handoffGenerations,
            );
          if (receipt.outcome === "applied" && frame.artifact)
            discardOwnedClaims(nodeId, a.repoId, [{ candidate: frame.artifact }], verifiedClaims.artifactGenerations);
          const response: Extract<FleetFrameV1, { schema: "fleet.task.result/v1" }> = {
            schema: "fleet.task.result/v1",
            messageId: mid(frame.messageId, "task"),
            inReplyTo: frame.messageId,
            ...result,
          };
          return deliverWithReservation(response, reservation);
        } catch (error) {
          reservation?.release();
          throw error;
        }
      });
    }
    if (frame.schema === "fleet.schedule.command/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
        if (frame.scheduleId !== frame.action.scheduleId)
          throw new FleetFault("schedule_scope_mismatch", "Schedule command IDs must match.");
        // A schedule write carries its own business idempotency key (the occurrence key). The
        // transport request id is correlation only; a frame that names its business key never has
        // the request id substituted for it.
        //
        // Tolerant reader for the previous fleet protocol shape (dec_659E15CF): before the business
        // key moved into the action, an edge sent it as frame.opId. A schedule write without the
        // field keeps that old dedup source instead of being rejected. A frame cannot name its
        // protocol version here, so current-build frames without the field take the same branch
        // during the window; the strict invalid_field check returns with the branch's deletion.
        // 兼容分支：已部署边缘全部升级到带 idempotencyKey 的构建后删除，最迟 2026-12-05。
        const action =
          commandClassForAction(frame.action.kind) !== "repo-read" &&
          (typeof frame.action.idempotencyKey !== "string" || frame.action.idempotencyKey.trim() === "")
            ? { ...frame.action, idempotencyKey: frame.opId }
            : frame.action;
        assertFrameEpoch(a.repoId, frame.writerEpoch);
        const ingressAuth = await auth(a, undefined, undefined, requestSignal),
          receipt = await observedRunCenterWriter(a.repoId, action, ingressAuth);
        if (isRecoverableReceipt(receipt)) rememberRequestReceipt(a.repoId, frame.opId, receipt.opId);
        if (isSquadControlResult(receipt))
          throw new FleetFault(
            "execution_scope_mismatch",
            "Fleet schedule writes cannot return runtime control results.",
          );
        return immediate({
          schema: "fleet.schedule.result/v1",
          messageId: mid(frame.messageId, "schedule"),
          inReplyTo: frame.messageId,
          opId: frame.opId,
          outcome: receipt.outcome,
          revision: receipt.revision ?? null,
          replicationSequence: writeReplicationSequence(a.repoId, receipt),
          code: receipt.code ?? null,
          receipt: receipt as unknown as Readonly<Record<string, unknown>>,
        });
      });
    }
    if (frame.schema === "fleet.runtime.event/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
        if (frame.repoId !== a.repoId)
          throw new FleetFault(
            "execution_scope_mismatch",
            "Runtime event repository must match the authenticated node request.",
          );
        assertFrameEpoch(a.repoId, frame.writerEpoch);
        if ((frame.eventType === "runtime_dispatch_requested") !== (frame.dispatchContext !== null))
          throw new FleetFault(
            "invalid_runtime_event",
            "Only a runtime dispatch carries its center admission context, and every remote dispatch must carry it.",
          );
        const runtimeResultClaim = frame.result
            ? readOwnedRuntimeResultClaim(extracted, nodeId, a.repoId, frame.result)
            : undefined,
          uploadId = runtimeResultClaim?.uploadId;
        let receipt: Awaited<ReturnType<typeof options.host.runtimeIngress>>;
        const runtimeEventOpId = runtimeEventStorageOpId(a.repoId, frame.eventType, frame.payload);
        try {
          receipt = await options.host.runtimeIngress(
            a.repoId,
            {
              kind: "event",
              type: frame.eventType as import("@harness-anything/kernel").AgentRuntimeEventV1["type"],
              payload: frame.payload,
              opId: runtimeEventOpId,
              ...(runtimeResultClaim === undefined ? {} : { resultBody: runtimeResultClaim.resultBody }),
              ...(frame.dispatchContext === null ? {} : { dispatchContext: frame.dispatchContext }),
            },
            await auth(a, undefined, undefined, requestSignal),
          );
          if (isRecoverableReceipt(receipt))
            rememberRequestReceipt(a.repoId, frame.opId, receipt.opId ?? runtimeEventOpId);
        } catch (error) {
          const code = runtimeErrorCode(error);
          if (code) throw new FleetFault(code, runtimeErrorMessage(error));
          throw error;
        }
        if (uploadId && receipt.outcome === "applied") {
          discardOwnedClaims(
            nodeId,
            a.repoId,
            [{ candidate: frame.result! }],
            new Map([[uploadId, runtimeResultClaim!.generation]]),
          );
        }
        if (receipt.outcome === "op_rejected" && typeof receipt.code === "string")
          throw new FleetFault(receipt.code, String(receipt.rejectionExplanation ?? receipt.code));
        const event = receipt.event;
        if (!event && receipt.outcome === "no_changes")
          return immediate({
            schema: "fleet.runtime.event.result/v1",
            messageId: mid(frame.messageId, "runtime-event"),
            inReplyTo: frame.messageId,
            replicationSequence: writeReplicationSequence(a.repoId, receipt),
            event: null,
            receipt,
          });
        if (!event || typeof event !== "object" || Array.isArray(event))
          throw new FleetFault(
            "runtime_event_missing",
            "Center runtime ingress did not return its authoritative event.",
          );
        return immediate({
          schema: "fleet.runtime.event.result/v1",
          messageId: mid(frame.messageId, "runtime-event"),
          inReplyTo: frame.messageId,
          replicationSequence: writeReplicationSequence(a.repoId, receipt),
          event: event as Readonly<Record<string, unknown>>,
          receipt,
        });
      });
    }
    if (frame.schema === "fleet.runtime.archive/v1") {
      return runFleetCenterWrite(frame, async () => {
        const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
        if (frame.repoId !== a.repoId)
          throw new FleetFault(
            "execution_scope_mismatch",
            "Runtime archive repository must match the authenticated node request.",
          );
        assertFrameEpoch(a.repoId, frame.writerEpoch);
        let receipt;
        try {
          receipt = await options.host.runtimeIngress(
            a.repoId,
            {
              kind: "archive",
              archive: frame.archive as unknown as import("../doc-sync-actions.ts").RuntimeDispatchArchive,
            },
            await auth(a, undefined, undefined, requestSignal),
          );
        } catch (error) {
          const code = runtimeErrorCode(error);
          if (code) throw new FleetFault(code, runtimeErrorMessage(error));
          throw error;
        }
        return immediate({
          schema: "fleet.runtime.archive.result/v1",
          messageId: mid(frame.messageId, "runtime-archive"),
          inReplyTo: frame.messageId,
          replicationSequence: writeReplicationSequence(a.repoId, receipt),
          receipt,
        });
      });
    }
    if (frame.schema === "fleet.node.unregister/v1") {
      const { oidcPrincipal } = await repoAdmission(await nodeContext(nodeId, frame.repoId, frame.accessToken));
      if (!oidcPrincipal) throw new FleetFault("authentication_required", "Sign in before retiring a node.");
      if (!options.host.unregisterFleetNode)
        throw new FleetFault("node_retirement_unavailable", "Node retirement is unavailable.");
      const result = await options.host.unregisterFleetNode(
        frame.request,
        oidcPrincipal,
        () => {
          connectionSignal.throwIfAborted();
          nodeAdmission.assertOpen(nodeId);
        },
        frame.request.nodeId === nodeId ? () => window.retainRetirementReply(frame) : undefined,
      );
      return immediate({
        schema: "fleet.node.unregister.result/v1",
        messageId: mid(frame.messageId, "node-retirement"),
        inReplyTo: frame.messageId,
        result,
      });
    }
    if (frame.schema === "fleet.edge.link.create/v1") {
      const principal = await repoAdmission(await nodeContext(nodeId, frame.repoId, frame.accessToken));
      if (!options.createMemberEdgeJoin || !principal.oidcPrincipal)
        throw new FleetFault("edge_join_unavailable", "Member device links are unavailable.");
      const result = await options.createMemberEdgeJoin(
        frame.repoIds,
        principal.oidcPrincipal.personId,
        principal.oidcPrincipal.accessToken,
      );
      return immediate({
        schema: "fleet.edge.link.created/v1",
        messageId: mid(frame.messageId, "member-link"),
        inReplyTo: frame.messageId,
        result,
      });
    }
    const switchoverDelivery = await handleSwitchoverFleetFrame({
      nodeId,
      frame,
      control: switchoverControl,
      admit: (node, forSwitchoverControl) => replicaAdmission(node, undefined, forSwitchoverControl),
      admitSwitchoverAdmin: (node) => switchoverAdminAdmission(node),
      onActivated: clearOwnedEpoch,
    });
    if (switchoverDelivery !== null) return switchoverDelivery;
    if (frame.schema === "fleet.operational.read/v1") {
      const a = await nodeContext(nodeId, frame.repoId, frame.accessToken);
      if (frame.repoId !== a.repoId)
        throw new FleetFault(
          "execution_scope_mismatch",
          "Runtime read repository must match the authenticated node request.",
        );
      const businessRead = FLEET_BUSINESS_READ_METHODS.has(frame.method);
      const readTarget = resolveTaskReadTargetFromMethod(frame.method, frame.payload) ?? undefined;
      const binding = {
        ...(await (businessRead
          ? replicaAdmission(a, readTarget)
          : frame.method === "repo.access.members.read"
            ? repoAdmission(a)
            : auth(a))),
        connectionSignal: requestSignal,
      };
      markDaemonOperationPhase("repository-admission");
      let result,
        reservation: { readonly release: () => void } | null = null;
      try {
        if (businessRead) {
          const parsed = parseDaemonRpcParams(frame.method, {
            repo: { repoId: a.repoId },
            payload: frame.payload,
          });
          if (!parsed.ok) throw new FleetFault("invalid_field", parsed.errors.join("; "));
          if (frame.method === "observe.tail" && frame.payload.kind !== "events")
            throw new FleetFault(
              "execution_scope_mismatch",
              `observe.tail kind ${String(frame.payload.kind)} is runtime-local and cannot be read through a repository-scoped Fleet read.`,
            );
        }
        if (frame.method === "repo.access.members.read") {
          if (Object.keys(frame.payload).length > 0)
            throw new FleetFault("invalid_field", "The repository directory read takes no payload.");
          if (!options.host.readRepositoryMembers)
            throw new FleetFault("repository_members_unavailable", "The repository directory is unavailable.");
          result = await options.host.readRepositoryMembers(a.repoId, binding);
        } else if (frame.method === "repo.agentRuntime.lifecycle.read") {
          const query = frame.payload as unknown as import("@harness-anything/kernel").DispatchLifecycleQuery;
          if (!validDispatchLifecycleQuery(query))
            throw new FleetFault("invalid_field", "Invalid dispatch lifecycle query.");
          result = await options.host.readDispatchLifecycle(a.repoId, query, binding);
        } else if (frame.method === "repo.agentRuntime.sessions.await") {
          markDaemonOperationPhase("projection-read");
          result = await options.host.awaitRuntimeSessions(a.repoId, frame.payload as JsonObject, binding);
        } else if (frame.method === "repo.tasks.autoClaimCandidates") {
          markDaemonOperationPhase("projection-read");
          result = await options.host.readNodeAutoClaimCandidates(a.repoId, binding);
        } else if (frame.method === "repo.tasks.autoDispatchCandidates") {
          markDaemonOperationPhase("projection-read");
          result = await options.host.readNodeAutoDispatchCandidates(a.repoId, binding);
        } else if (frame.method === "repo.task.show" || frame.method === "repo.task.read") {
          const action = actionForDaemonMethod(frame.method, frame.payload as JsonObject),
            descriptor = commandDescriptorForAction(action.kind),
            edgeMode = descriptor.admission["remote-edge"];
          if (
            descriptor.commandClass !== "repo-read" ||
            !("repoCellExecution" in descriptor) ||
            descriptor.repoCellExecution !== "query-only" ||
            edgeMode !== "edge-replica"
          )
            throw new FleetFault(
              "unsupported_command",
              `${action.kind} is not an allowed remote repository read command.`,
            );
          if (action.kind === "doc-show") reservation = reserveDocShowBudget(nodeId, a.repoId, window.holderId);
          const receipt = await observedRunCenterWriter(a.repoId, action, binding);
          if (reservation) connectionSignal.throwIfAborted();
          if (
            "outcome" in receipt &&
            receipt.outcome === "op_rejected" &&
            "code" in receipt &&
            typeof receipt.code === "string" &&
            FLEET_TASK_READ_DENIAL_CODES.has(receipt.code)
          ) {
            throw new FleetFault(
              receipt.code,
              "rejectionExplanation" in receipt && typeof receipt.rejectionExplanation === "string"
                ? receipt.rejectionExplanation
                : receipt.code,
            );
          }
          const commandReceipt = makeDaemonCommandReceipt(action.kind, receipt);
          result =
            frame.method === "repo.task.show"
              ? parseDaemonActionResult("repo.task.show", commandReceipt)
              : commandReceipt;
        } else {
          markDaemonOperationPhase("projection-read");
          if (frame.method === "repo.task.dispatches") {
            const errors = validateTaskDispatchesPayload(frame.payload);
            if (errors.length) throw new FleetFault("invalid_field", errors.join("; "));
          }
          let readPayload = frame.payload as JsonObject;
          const isDetailRead = frame.method === "repo.agentRuntime.tokenUsageDetail",
            isPaginatedDetailRead =
              isDetailRead && (frame.payload.limit !== undefined || frame.payload.cursor !== undefined),
            outerDetailCursor = isDetailRead && typeof frame.payload.cursor === "string" ? frame.payload.cursor : null;
          let detailCursorKey: Buffer | null = null;
          if (isPaginatedDetailRead) {
            const secretBytes = cursorSecretBytesOrNull(options.cursorSecret);
            if (secretBytes === null)
              throw new FleetFault(
                "cursor_secret_unconfigured",
                "Fleet token usage detail pagination requires a configured cursorSecret.",
              );
            detailCursorKey = fleetTokenUsageDetailCursorKey(a.repoId, secretBytes);
            if (outerDetailCursor !== null) {
              const innerCursor = unwrapFleetTokenUsageDetailCursor(detailCursorKey, a.repoId, outerDetailCursor);
              if (innerCursor === null) throw new FleetFault("invalid_cursor", "Token usage detail cursor is invalid.");
              readPayload = { ...readPayload, cursor: innerCursor };
            }
          }
          result = await options.host.read(a.repoId, frame.method, readPayload, binding);
          if (isDetailRead)
            result = finalizeFleetTokenUsageDetailResult(detailCursorKey, a.repoId, outerDetailCursor, result);
          if (frame.method === "repo.fleet.overview.read") {
            const warning = versionWarnings.get(nodeId);
            if (warning !== undefined) {
              const overview = result as unknown as FleetOverviewResult;
              result = { ...overview, warnings: [...new Set([...overview.warnings, warning])] };
            }
          }
        }
      } catch (error) {
        reservation?.release();
        if (error instanceof FleetFault) throw error;
        const code = runtimeErrorCode(error);
        if (code === "resource_exhausted") throw new FleetFault(code, runtimeErrorMessage(error), true);
        if (
          code &&
          ["authentication_required", "authorization_denied", "keycloak_unavailable", "projection_pending"].includes(
            code,
          )
        )
          throw new FleetFault(code, runtimeErrorMessage(error));
        if (code && FLEET_READ_FAULT_CODES.has(code)) throw new FleetFault(code, runtimeErrorMessage(error));
        throw error;
      }
      return deliverWithReservation(
        {
          schema: "fleet.operational.read.result/v1",
          messageId: mid(frame.messageId, "runtime-read"),
          inReplyTo: frame.messageId,
          result: previousDispatchLifecycleReadResult(frame.method, result) as Readonly<Record<string, unknown>>,
          ...(versionWarnings.has(nodeId) ? { versionWarning: versionWarnings.get(nodeId) } : {}),
        },
        reservation,
      );
    }
    throw new FleetFault("unexpected_direction", `Frame ${frame.schema} is not accepted by the center.`);
  };
  // One row per node for every TLS session it holds, from the moment its hello is dispatched.
  // Unregistration settles in the access-admin queue; this table is how that cut reaches sockets.
  const sessions = new Map<string, Set<TLSSocket>>();
  // Every accepted TCP socket, from `connection` until `close`. `sessions` only holds sockets whose
  // hello was dispatched, so it cannot be the close() cut: a peer that completes the handshake and
  // stalls before its hello — or one still in the handshake — is owned by this listener and by no
  // session row, and `server.close()` waits for it indefinitely.
  const connections = new Set<TLSSocket>(),
    replicationOwners = new Map<string, TLSSocket>(),
    { stateRoot, host } = options,
    nodeSessions = createNodeSessionStatus({ file: path.join(stateRoot, "node-sessions.json"), now, host });
  // Slot ACKs against each repository's log head; a slot on another history must base-backup again.
  const replicaStatus = createReplicaStatusTracker({
    slots: replicationSlots,
    attachedRepositories: () =>
      new Set(
        options.host
          .status()
          .repos.filter((repo) => repo.state === "attached")
          .map((repo) => repo.repoId),
      ),
    head: readReplicationHead,
    isConnected: (key) => replicationOwners.has(replicationSlotKey(key)),
    diskQuotaBytes: options.replicaDiskQuotaBytes ?? null,
    now,
  });
  // One limiter for every connection: the failure budget lives per connection source across
  // sessions, not per socket and not per claimed node id. Each unauthenticated socket holds a
  // session slot and a credential check it may still trigger; the limiter bounds the credential
  // cost of a source that keeps failing its hello.
  const guardedAuthenticate = createHelloRateLimiter(async (nodeId, credential, source) => {
    if (!nodeAdmission.isOpen(nodeId)) return false;
    return (await options.authenticate(nodeId, credential, source)) && nodeAdmission.isOpen(nodeId);
  });
  // Bind once at the daemon composition boundary. TLS/frame queues need not inherit ALS.
  const observedAuthenticate = AsyncLocalStorage.bind((nodeId: string, credential: string, source: string) =>
    observeDaemonOperation({ method: "fleet.hello", actor: null, nodeId, phase: "authentication" }, () =>
      guardedAuthenticate(nodeId, credential, source),
    ),
  );
  const observedReplicationStart = AsyncLocalStorage.bind((...args: Parameters<typeof onReplicationStart>) =>
    observeDaemonOperation(
      {
        method: "replica.start",
        repoId: args[2].repoId,
        actor: `node:${args[0]}`,
        nodeId: args[0],
        phase: "replication-stream",
      },
      () => onReplicationStart(...args),
    ),
  );
  const observedHandle = AsyncLocalStorage.bind((...args: Parameters<Parameters<typeof serve>[2]>) => {
    const [nodeId, frame, window, clientGone, signal, progress, errorReply] = args,
      // The identity writer serializes retirement independently of repository writer drains.
      runHandle = () =>
        frame.schema === "fleet.node.unregister/v1"
          ? handle(nodeId, frame, window, clientGone, signal, progress)
          : nodeAdmission.run(nodeId, () => handle(nodeId, frame, window, clientGone, signal, progress)),
      scope = beginDaemonOperation({
        method: "method" in frame ? String(frame.method) : frame.schema,
        repoId: "repoId" in frame ? String(frame.repoId) : null,
        actor: `node:${nodeId}`,
        nodeId,
        phase: "authentication",
        requestBytes: Buffer.byteLength(JSON.stringify(frame), "utf8"),
      });
    if (!scope) return runHandle();
    const startedAt = Date.now(),
      method = "method" in frame ? String(frame.method) : frame.schema,
      repoId = "repoId" in frame ? String(frame.repoId) : null;
    let recorded = false,
      replyBytes = 0,
      businessOk = true,
      businessCode: string | null = null;
    const recordTraffic = (ok: boolean, code: string | null): void => {
      if (recorded || !options.recordTraffic) return;
      recorded = true;
      const trace = scope.handle.trace(),
        repliedAt = Date.now();
      options.recordTraffic({
        conn: `fleet:${nodeId}`,
        transport: "fleet-tls",
        method,
        repoId,
        actor: `node:${nodeId}`,
        nodeId,
        frameReceivedAt: startedAt,
        handlerStartedAt: startedAt,
        repliedAt,
        startedAt,
        dispatchDelayMs: 0,
        serviceMs: Math.max(0, repliedAt - startedAt),
        durationMs: Math.max(0, repliedAt - startedAt),
        requestBytes: trace.requestBytes,
        replyBytes,
        traceId: trace.traceId,
        spanId: trace.spanId,
        phases: trace.phases,
        ok,
        code,
        detail: null,
      });
    };
    return scope.run(async () => {
      const mark = bindDaemonOperationPhase();
      markDaemonOperationPhase("authorization");
      const delivery = await runHandle().catch(errorReply);
      return {
        ...delivery,
        frames: (async function* () {
          for await (const out of delivery.frames) {
            const result = fleetFrameBusinessOutcome(out);
            if (!result.ok) {
              businessOk = false;
              businessCode = result.code;
            }
            mark("serialization");
            yield out;
          }
        })(),
        beforeSend: () => {
          mark("reply");
          delivery.beforeSend?.();
        },
        onSent: (bytes: number) => {
          replyBytes += bytes;
          delivery.onSent?.(bytes);
          scope.handle.update({ replyBytes });
        },
        onComplete: () => {
          scope.handle.update({ outcome: businessOk ? "ok" : "error" });
          recordTraffic(businessOk, businessCode);
          scope.end();
          delivery.onComplete?.();
        },
        onFailure: (error: unknown) => {
          scope.handle.update({ outcome: "error" });
          recordTraffic(false, fleetErrorCode(error));
          scope.end();
          delivery.onFailure?.(error);
        },
      };
    });
  });
  const trackedHandle = withFleetRequestMetrics(options, observedHandle);
  const server: Server = createServer({ key: options.key, cert: options.cert }, (socket) =>
    serve(
      socket,
      {
        ...options,
        ...(centerRelocated === null ? {} : { centerRelocated }),
        commandResourceBudget: resourceBudget,
        authenticate: observedAuthenticate,
        onReplicationStart: observedReplicationStart,
        onVersionWarning: (nodeId, warning) => {
          if (warning === null) versionWarnings.delete(nodeId);
          else versionWarnings.set(nodeId, warning);
          options.onVersionWarning?.(nodeId, warning);
        },
      },
      trackedHandle,
      sessions,
      replicationOwners,
      nodeSessions,
      replicaStatus,
    ),
  );
  server.on("connection", (socket: TLSSocket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  const closeResources = () =>
    closeFleetListenerResources({
      server,
      closing,
      backupBuildQueue,
      connections,
      sessions,
      drainAndCloseWriterEpochs,
      replicationSlots,
    });
  let address: Awaited<ReturnType<typeof bindTlsServer>>;
  try {
    address = await bindTlsServer(server, options.port ?? 0, options.hostname ?? "127.0.0.1");
  } catch (error) {
    await closeResources();
    throw error;
  }
  let closed = false;
  return {
    port: address.port,
    pendingDeliveries: deliveries.pending,
    connectionMetrics: () => ({
      activeConnections: connections.size,
      authenticatedNodes: sessions.size,
      replicationStreams: replicationOwners.size,
      pendingDeliveries: deliveries.pending(),
    }),
    inspectNode: (nodeId) => ({
      online: (sessions.get(nodeId)?.size ?? 0) > 0,
      inFlight: nodeAdmission.inFlight(nodeId),
      slots: replicationSlots.list().filter((slot) => slot.nodeId === nodeId),
    }),
    drainNode: nodeAdmission.drain,
    fenceNode: nodeAdmission.fence,
    removeNode: (nodeId) => {
      nodeAdmission.remove(nodeId);
      versionWarnings.delete(nodeId);
      for (const socket of sessions.get(nodeId) ?? []) socket.destroy();
      sessions.delete(nodeId);
      options.onNodeDisconnected?.(nodeId);
      replicationSlots.removeNode(nodeId);
      replicaStatus.removeNode(nodeId);
      nodeSessions.removeNode(nodeId);
    },
    disconnectNode: (nodeId: string) => {
      const live = sessions.get(nodeId);
      if (!live) return;
      sessions.delete(nodeId);
      for (const socket of live) socket.destroy();
      options.onNodeDisconnected?.(nodeId);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      nodeSessions.close();
      await closeResources();
    },
    replicaReceipt: () => {
      throw new Error("replica receipt is retired");
    },
    status: () => {
      const replicas = replicaStatus.snapshot();
      const connectedNodes = new Set(
        [...replicationOwners].flatMap(([key, socket]) => (socket.destroyed ? [] : [key.split("\0", 1)[0]!])),
      );
      return {
        replicas,
        nodeSessions: nodeSessions.snapshot(
          replicas.map((row) => row.nodeId),
          connectedNodes,
        ),
        uploads: uploadWindow(state),
        versionWarnings: readVersionWarnings(),
      };
    },
    versionWarnings: readVersionWarnings,
  };

  function readVersionWarnings(repoId?: string): readonly string[] {
    return fleetVersionWarningMessages({
      warnings: [...versionWarnings].map(([nodeId, message]) => ({ nodeId, message })),
      sessions: nodeSessions.snapshot([], new Set()),
      replicas: replicationSlots.list(),
      ...(repoId === undefined ? {} : { repoId }),
    });
  }
}
