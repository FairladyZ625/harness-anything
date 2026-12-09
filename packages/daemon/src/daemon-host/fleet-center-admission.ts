import {
  AUTHORITY_CLIENT_ID_FIELD,
  AUTHORITY_CLIENT_SECRET_FIELD,
  AUTHORITY_REALM_FIELD,
} from "./authorization-provider.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { lookup } from "node:dns/promises";
import { createSecureContext } from "node:tls";
import { readDaemonRegistry } from "@harness-anything/kernel";
import { listenFleetTls, type FleetTlsCenter } from "./fleet/center.ts";
import type { EdgeJoinAdmission, FleetCenterOptions } from "./fleet/center-types.ts";
import type { IdentityCenterAuthority } from "./transport/auth-context.ts";
import {
  readReplicaGeneration,
  replicaObjectRoots,
  revokeReplicaView,
  updateReplicaGenerationPosition,
  type ReplicaGeneration,
} from "../fleet-sync/fleet/replica-generation.ts";
import { FLEET_SESSION_CAPABILITY } from "./fleet/command-protocol.ts";
import { prefetchReplicaBlobs } from "./fleet/blob-fetch.ts";
import { healMissingReplicaDocumentHeadBlobs } from "./fleet/replica-document-heal.ts";
import { FleetRemoteError, readFleetLoginAuthorityClient, readFleetRepositoryMetadataClient } from "./fleet/peer.ts";
import {
  failFleetReplicaSync,
  FleetReplicaStreamDownError,
  waitForFleetReplicaReady,
  waitForFleetReplicaSequence,
} from "./fleet/replica-sync.ts";
import { readReplicaHealth } from "../fleet-sync/fleet/replica-health.ts";
import { revokeFleetMirrorTree, withFleetMirrorLock } from "./fleet-edge-mirror.ts";
import { applyFleetMirrorCutInWorker } from "./fleet-mirror-materialization-worker.ts";
import { reclaimEdgeTaskWorktrees } from "./fleet-edge-worktree-reclaim.ts";
import type { ReplicationPosition, WriterEpochLease } from "@harness-anything/storage";
import { readDaemonHarnessConfig } from "@harness-anything/storage";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import {
  buildCandidateTrustAnchors,
  FleetEdgeConfigError,
  fleetEdgeConfigDir,
  knownCentersEqual,
  mergeFleetEdgeKnownCenters,
  normalizeFleetEdgeCenterCandidates,
  readFleetEdgeConfig,
  readFleetEdgePendingRepoint,
  removeFleetEdgePendingRepoint,
  writeFleetEdgeConfig,
  writeFleetEdgePendingRepoint,
  type FleetEdgeCenterCandidate,
  type FleetEdgeConfig,
  type FleetEdgeTrustAnchors,
} from "./client/fleet-edge-config.ts";
import { readKnownSwitchoverCenters } from "./fleet/center-switchover-transport.ts";
import { normalizeFleetEdgeTrustAnchors } from "@harness-anything/kernel/internal/domain/center-switchover.ts";
import { parseFleetCenterExternalUrl, resolveFleetCursorSecret } from "./fleet-center-config.ts";
import { mapListenerBindError, validateCertificateNames } from "./tls-listener-admission.ts";
import { assertFleetEdgeRepositoryGit } from "./fleet-edge-git-preflight.ts";
import { readFleetCenterGitMetadata } from "./fleet-edge-git-preflight.ts";
import { locateFleetMirrorView } from "./fleet-edge-mirror.ts";
import { oidcCenterSelections } from "./oidc-center-selection.ts";
import { openSqliteEventStore } from "@harness-anything/storage";
import { requestFleetReplicaToken } from "./fleet/replica-token.ts";
import { systemCaCertificates } from "./tls-ca-certificate.ts";
/** The center's node registry: Identity verifies the machine credential and names the node's owner. */
export function identityNodeRegistry(
  center: IdentityCenterAuthority,
): Pick<FleetCenterOptions, "authenticate" | "nodeOwner"> {
  const open = async () => {
    const authority = await center();
    return {
      token: authority.accessToken,
      adapter: authority.provider,
    };
  };
  return {
    authenticate: async (nodeId, credential) => (await open()).adapter.authenticateNode(nodeId, credential),
    nodeOwner: async (nodeId) => {
      const { adapter, token } = await open();
      const node = await adapter.readNode(token, nodeId);
      return node?.state === "active" && node.revocation === "complete" ? node.personId : null;
    },
  };
}
export interface FleetCenterAdmissionRequest {
  readonly storage: FleetCenterOptions["storage"];
  readonly host: FleetCenterOptions["host"];
  readonly buildDraining?: FleetCenterOptions["buildDraining"];
  readonly onDeliverySettled?: FleetCenterOptions["onDeliverySettled"];
  readonly onNodeDisconnected?: FleetCenterOptions["onNodeDisconnected"];
  readonly recordTraffic?: FleetCenterOptions["recordTraffic"];
  readonly onRequestStarted?: FleetCenterOptions["onRequestStarted"];
  readonly onRequestSettled?: FleetCenterOptions["onRequestSettled"];
  readonly authenticateExecutionPrincipal?: FleetCenterOptions["authenticateExecutionPrincipal"];
  readonly onSwitchoverControl?: FleetCenterOptions["onSwitchoverControl"];
  readonly cursorSecret?: FleetCenterOptions["cursorSecret"];
  readonly userRoot: string;
  readonly nodes: Pick<
    FleetCenterOptions,
    | "authenticate"
    | "nodeOwner"
    | "loginAuthority"
    | "verifyHuman"
    | "verifyReplica"
    | "createMemberEdgeJoin"
    | "edgeJoinStatus"
    | "deviceLoginNotice"
    | "revokeDeviceSessions"
  > & {
    readonly edgeJoin?: (
      input: Parameters<NonNullable<FleetCenterOptions["edgeJoin"]>>[0],
    ) => Promise<Omit<EdgeJoinAdmission, "repositories"> & { readonly repoIds: readonly string[] }>;
  };
  readonly writerEpochLease?: (repoId: string) => WriterEpochLease;
  readonly payload: {
    readonly port: number;
    readonly bind?: string;
    readonly externalUrl?: string;
    readonly keyPath: string;
    readonly certPath: string;
    readonly repoId: string;
    readonly stateRoot?: string;
    readonly quotaBytes: number;
  };
}
const material = (file: string, flag: string): Buffer => {
  try {
    return readFileSync(file);
  } catch (error) {
    throw new Error(
      `Fleet TLS ${flag} at ${file} could not be read: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
};
export async function prepareFleetCenterAdmission(input: FleetCenterAdmissionRequest): Promise<FleetCenterOptions> {
  const request = input.payload;
  if (!Number.isSafeInteger(request.port) || request.port < 0 || request.port > 65535)
    throw new Error("Fleet TLS --port must be an integer between 0 and 65535.");
  if (!Number.isSafeInteger(request.quotaBytes) || request.quotaBytes <= 0)
    throw new Error("Fleet TLS --quota-bytes must be a positive safe integer.");
  for (const field of ["keyPath", "certPath", "repoId", "bind", "stateRoot"] as const) {
    const value = request[field];
    if ((field === "bind" || field === "stateRoot") && value === undefined) continue;
    if (typeof value !== "string" || value.length === 0 || value.includes("\0"))
      throw new Error(`Fleet TLS ${field} must be nonempty.`);
  }
  if (request.stateRoot && existsSync(request.stateRoot) && !statSync(request.stateRoot).isDirectory())
    throw new Error("Fleet TLS stateRoot must be a directory.");
  const key = material(request.keyPath, "--key"),
    cert = material(request.certPath, "--cert");
  createSecureContext({ key, cert });
  const bind = request.bind ?? "127.0.0.1";
  if (bind !== "0.0.0.0" && bind !== "::") await lookup(bind);
  const externalUrl = request.externalUrl === undefined ? undefined : parseFleetCenterExternalUrl(request.externalUrl);
  validateCertificateNames(cert, [
    bind,
    ...(externalUrl ? [new URL(externalUrl).hostname.replace(/^\[|\]$/gu, "")] : []),
  ]);
  const stateRoot = request.stateRoot ?? path.join(input.userRoot, "fleet"),
    cursorSecret = input.cursorSecret ?? resolveFleetCursorSecret(stateRoot);
  return {
    host: input.host,
    storage: input.storage,
    buildDraining: input.buildDraining,
    onDeliverySettled: input.onDeliverySettled,
    onNodeDisconnected: input.onNodeDisconnected,
    ...(input.authenticateExecutionPrincipal
      ? { authenticateExecutionPrincipal: input.authenticateExecutionPrincipal }
      : {}),
    ...(input.recordTraffic ? { recordTraffic: input.recordTraffic } : {}),
    ...(input.onRequestStarted ? { onRequestStarted: input.onRequestStarted } : {}),
    ...(input.onRequestSettled ? { onRequestSettled: input.onRequestSettled } : {}),
    stateRoot,
    centerRepoId: request.repoId,
    relocationRoot: input.userRoot,
    writerEpochStateRoot: path.join(input.userRoot, "fleet"),
    ...(input.writerEpochLease ? { writerEpochLease: input.writerEpochLease } : {}),
    ...(input.onSwitchoverControl ? { onSwitchoverControl: input.onSwitchoverControl } : {}),
    key,
    cert,
    cursorSecret,
    hostname: request.bind,
    port: request.port,
    replicaDiskQuotaBytes: request.quotaBytes,
    ...withoutEdgeJoin(input.nodes),
    ...(input.nodes.edgeJoin ? { edgeJoin: edgeJoinFor(input, input.nodes.edgeJoin) } : {}),
  };
}
function withoutEdgeJoin<T extends { readonly edgeJoin?: unknown }>(nodes: T): Omit<T, "edgeJoin"> {
  const { edgeJoin: _edgeJoin, ...rest } = nodes;
  return rest;
}
/** The join result carries every selected repository layout so the edge can register separate mirrors. */
function edgeJoinFor(
  input: FleetCenterAdmissionRequest,
  admit: NonNullable<FleetCenterAdmissionRequest["nodes"]["edgeJoin"]>,
): NonNullable<FleetCenterOptions["edgeJoin"]> {
  return async (join) => {
    const admitted = await admit(join),
      registry = readDaemonRegistry({ userRoot: input.userRoot }),
      repositories = await Promise.all(
        admitted.repoIds.map(async (repoId) => {
          const repository = registry.repos.find(
            (repo) =>
              repo.repoId === repoId &&
              repo.state === "enabled" &&
              repo.mode !== "remote-proxy" &&
              repo.canonicalRoot !== null,
          );
          if (!repository?.canonicalRoot) throw new Error(`Fleet center repository ${repoId} is not registered.`);
          const git = await readFleetCenterGitMetadata(repository.canonicalRoot);
          return {
            repoId,
            harnessYaml: readDaemonHarnessConfig({
              repoId,
              rootDir: repository.canonicalRoot,
              storage: input.storage?.[repoId],
            }),
            ...git,
          };
        }),
      );
    return {
      joinId: admitted.joinId,
      nodeId: admitted.nodeId,
      personId: admitted.personId,
      credential: admitted.credential,
      repositories,
      ...(() => {
        const knownCenters = normalizeFleetEdgeCenterCandidates(
          admitted.repoIds.flatMap((repoId) =>
            readKnownSwitchoverCenters({
              userRoot: input.userRoot,
              repoId,
            }),
          ),
        );
        return knownCenters && knownCenters.length > 0 ? { knownCenters } : {};
      })(),
    };
  };
}
export async function startFleetCenterAdmission(
  options: FleetCenterOptions,
): Promise<{ readonly center: FleetTlsCenter; readonly stateRoot: string }> {
  try {
    return { center: await listenFleetTls(options), stateRoot: options.stateRoot };
  } catch (error) {
    throw mapListenerBindError(error);
  }
}
export interface FleetEdgeSyncConfigFence {
  readonly begin: (repoId: string) => number;
  readonly commit: (repoId: string, token: number, writeAndAdmit: () => void) => void;
}
export interface FleetEdgeRepointStreamHooks {
  readonly startStagedStream: (config: FleetEdgeConfig) => void | Promise<void>;
  readonly abortStagedStream: () => Promise<void>;
  readonly commitStagedStream: () => void;
}
export interface FleetEdgeSyncRequest {
  readonly userRoot?: string;
  /** Center-published OIDC metadata used to repair an older edge config missing loginRealm. */
  readonly loginAuthority?: {
    readonly url: string;
    readonly [AUTHORITY_REALM_FIELD]: string;
    readonly [AUTHORITY_CLIENT_ID_FIELD]: string;
    readonly certificate?: string;
    readonly servername?: string;
    readonly browserUrl?: string;
  } | null;
  readonly payload: {
    readonly host: string;
    readonly port: number;
    readonly caPath: string;
    readonly servername?: string;
    readonly spkiSha256?: string;
    readonly spkiPinOnly?: boolean;
    readonly trustAnchors?: FleetEdgeTrustAnchors;
    readonly nodeId: string;
    readonly credential: string;
    readonly repoId: string;
    readonly viewRoot: string;
    readonly quotaBytes: number;
    readonly workspaceRoot: string;
    readonly timeoutMs?: number;
  };
}
export async function syncFleetEdgeMirror(
  input: FleetEdgeSyncRequest,
  readAccessToken?: () => Promise<string | undefined>,
  onAdmitted?: () => void,
  configFence?: FleetEdgeSyncConfigFence,
): Promise<Record<string, unknown>> {
  // Sync means "caught up with the center now": ask for its replication head and whether the node's
  // owner may read the repository (the replica's own admission), then let the resident stream reach
  // the head. There is no second pull path; a stopped or failing stream fails the sync.
  // The center derives the required token client from the authenticated node identity.
  const request: FleetEdgeSyncRequest["payload"] = { ...input.payload },
    effectiveUserRoot = input.userRoot ?? daemonUserRoot(),
    fenceToken = configFence?.begin(request.repoId) ?? 0,
    initialConfigSnapshot = JSON.stringify(readFleetEdgeConfig(effectiveUserRoot, request.repoId)),
    advise = (code: string, message: string): never => {
      // A sync the center denies withholds the rows already delivered: the view stops answering, and
      // the resident stream installs a fresh one once the center admits the replica again.
      if (code === "authorization_denied") {
        revokeReplicaView(path.join(request.viewRoot, "repos", request.repoId, "views", request.nodeId));
        revokeFleetMirrorTree(request.workspaceRoot);
        failFleetReplicaSync(request, Object.assign(new Error(message), { code }));
      }
      throw Object.assign(
        new Error(
          // The machine was recognized and its owner lacks the action; no credential change fixes that.
          code === "authorization_denied"
            ? `${message} Ask a center administrator to grant the node's owner repository-read` +
              " on this repository, then retry the edge sync."
            : code === "authentication_failed" || code === "node_owner_unregistered"
              ? `${message} Register the node at the center and use the credential it issued,` +
                " or correct --node-id / --credential, then retry the edge sync."
              : `Center replica admission failed: ${message}`,
        ),
        { code },
      );
    },
    head = await readFleetRepositoryMetadataClient({
      ...(readAccessToken ? { readAccessToken } : {}),
      hostname: request.host,
      port: request.port,
      ca: material(request.caPath, "--ca"),
      ...(request.servername ? { servername: request.servername } : {}),
      ...(request.spkiSha256 ? { spkiSha256: request.spkiSha256 } : {}),
      ...(request.spkiPinOnly ? { spkiPinOnly: true } : {}),
      nodeId: request.nodeId,
      credential: request.credential,
      repoId: request.repoId,
      actionKind: "repository-read",
      includeGitMetadata: true,
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
    }).catch((error: unknown) =>
      error instanceof FleetRemoteError ? advise(error.code, error.message) : Promise.reject(error),
    );
  if (head.actionAllowed !== true)
    advise("authorization_denied", "authorization_denied: The node owner may not read this repository.");
  await assertFleetEdgeRepositoryGit({
    rootDir: request.workspaceRoot,
    center: head,
    operation: "edge sync",
  });
  // Commit fleet-edge.json under the shared repo-level transition fence so a late manual sync
  // cannot revert an automatic repoint or clobber updated trustAnchors/writerEpoch.
  const commitConnection = (): void => {
    const currentConfig = readFleetEdgeConfig(effectiveUserRoot, request.repoId);
    if (JSON.stringify(currentConfig) !== initialConfigSnapshot)
      throw new FleetEdgeConfigError(
        "replica_cut_changed",
        "The edge configuration changed during sync preflight. Retry sync against the active center.",
      );
    if (
      currentConfig?.writerEpoch !== undefined &&
      head.writerEpoch !== undefined &&
      head.writerEpoch < currentConfig.writerEpoch
    )
      throw new FleetEdgeConfigError(
        "writer_epoch_not_advanced",
        `Refusing to sync edge back to older center writer epoch ${head.writerEpoch} (current ${currentConfig.writerEpoch}).`,
      );
    persistEdgeConnection(
      effectiveUserRoot,
      request,
      input.loginAuthority ?? head.loginAuthority,
      head.writerEpoch,
      undefined,
      false,
      head.knownCenters,
    );
    removeFleetEdgePendingRepoint(effectiveUserRoot, request.repoId);
    onAdmitted?.();
  };
  if (configFence) configFence.commit(request.repoId, fenceToken, commitConnection);
  else commitConnection();
  const syncSignal = request.timeoutMs !== undefined ? AbortSignal.timeout(request.timeoutMs) : undefined,
    viewDir = path.join(request.viewRoot, "repos", request.repoId, "views", request.nodeId),
    replicaReady = await waitForFleetReplicaReady(request, syncSignal);
  if (!replicaReady) {
    const failure = readReplicaHealth(viewDir).syncFailure;
    if (failure) throw Object.assign(new Error(failure.message), { code: failure.code });
  }
  if (head.replicationSequence !== null)
    await waitForFleetReplicaSequence(request, head.replicationSequence, syncSignal);
  return withFleetMirrorLock(input.payload.viewRoot, input.payload.repoId, async () => {
    const replicaViewDir = path.join(
      input.payload.viewRoot,
      "repos",
      input.payload.repoId,
      "views",
      input.payload.nodeId,
    );
    const generation = readReplicaGeneration(replicaViewDir);
    if (!generation) throw new Error("replica generation is unavailable");
    await healMissingReplicaDocumentHeadBlobs({
      viewDir: replicaViewDir,
      peer: {
        hostname: request.host,
        port: request.port,
        ca: material(request.caPath, "--ca"),
        ...(request.servername ? { servername: request.servername } : {}),
        ...(request.spkiSha256 ? { spkiSha256: request.spkiSha256 } : {}),
        ...(request.spkiPinOnly ? { spkiPinOnly: true } : {}),
        nodeId: request.nodeId,
        credential: request.credential,
        repoId: request.repoId,
        ...(readAccessToken ? { readAccessToken } : {}),
        ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
        ...(syncSignal ? { signal: syncSignal } : {}),
      },
    });
    const pulled = { replica: { viewId: input.payload.nodeId, knownHead: generation.metadata.position } };
    const materialized = await applyFleetMirrorCutInWorker({
      viewRoot: input.payload.viewRoot,
      repoId: input.payload.repoId,
      workspaceRoot: input.payload.workspaceRoot,
      trigger: "pull",
      viewId: input.payload.nodeId,
    });
    const worktrees = await reclaimEdgeTaskWorktrees(input.payload, materialized);
    const blocked = materialized.outcome === "pull_blocked";
    const blockedHint =
      materialized.conflicts.length === 0
        ? "The registered harness could not be materialized; inspect the edge mirror state."
        : `Divergence staged at ${materialized.conflicts[0]!.dir}; exit explicitly with` +
          ` ha doc conflict resolve|discard-local|overwrite-center ${materialized.conflicts[0]!.conflictId}.`;
    return {
      schema: "command-receipt/v2",
      ok: !blocked,
      command: "daemon-fleet-edge-sync",
      outcome: blocked ? "op_rejected" : "applied",
      ...(blocked ? { code: "pull_blocked", error: { code: "pull_blocked", hint: blockedHint } } : {}),
      status: "fleet.replica.current/v1",
      knownHead: {
        revision: pulled.replica.knownHead.revision,
        headDigest: `sha256:${pulled.replica.knownHead.history}:${pulled.replica.knownHead.sequence}`,
      },
      lagRevisions: 0,
      ackCut: pulled.replica.knownHead.revision,
      viewId: input.payload.nodeId,
      cut: {
        revision: pulled.replica.knownHead.revision,
        headDigest: `sha256:${pulled.replica.knownHead.history}:${pulled.replica.knownHead.sequence}`,
      },
      manifestDigest: `sha256:${pulled.replica.knownHead.history}:${pulled.replica.knownHead.sequence}`,
      mirrorOutcome: materialized.outcome,
      dirtyPaths: materialized.dirtyPaths,
      conflicts: materialized.conflicts,
      ...(materialized.degradedSymbolicLinks?.length
        ? { degradedSymbolicLinks: materialized.degradedSymbolicLinks }
        : {}),
      ...(worktrees ? { worktrees } : {}),
    };
  });
}

export interface FleetEdgeRepointRequest {
  readonly userRoot: string;
  readonly workspaceRoot: string;
  readonly payload: Pick<
    FleetEdgeSyncRequest["payload"],
    | "host"
    | "port"
    | "caPath"
    | "servername"
    | "spkiSha256"
    | "spkiPinOnly"
    | "trustAnchors"
    | "nodeId"
    | "credential"
    | "repoId"
    | "timeoutMs"
  > & {
    readonly spkiSha256: string;
    readonly allowBasebackup?: boolean;
  };
}

/** Verify a relocated center against the durable edge cut before changing any edge state. */
export async function repointFleetEdgeMirror(
  input: FleetEdgeRepointRequest,
  withReplicaSyncFence: <T>(
    repoId: string,
    operation: () => Promise<T>,
    options?: { readonly preemptBackground?: boolean },
  ) => Promise<T>,
  repointStream?: FleetEdgeRepointStreamHooks,
  readAccessToken?: () => Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const run = () => repointFleetEdgeMirrorFenced(input, readAccessToken, repointStream, signal);
  return withReplicaSyncFence(input.payload.repoId, run, { preemptBackground: true });
}

export async function repointFleetEdgeMirrorFenced(
  input: FleetEdgeRepointRequest,
  readAccessToken?: () => Promise<string | undefined>,
  repointStream?: FleetEdgeRepointStreamHooks,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const request = input.payload,
    previous = readFleetEdgeConfig(input.userRoot, request.repoId);
  if (!previous || previous.repoId !== request.repoId || previous.nodeId !== request.nodeId)
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      "A matching fleet-edge.json is required before repoint.",
    );
  if (!/^[a-f0-9]{64}$/u.test(request.spkiSha256))
    throw new FleetEdgeConfigError("invalid_field", "--spki-sha256 requires a lowercase SHA-256 digest.");
  if (request.trustAnchors !== undefined) {
    const validatedAnchors = normalizeFleetEdgeTrustAnchors(request.trustAnchors);
    if (!validatedAnchors.ok) throw new FleetEdgeConfigError("invalid_field", validatedAnchors.detail);
  }
  const viewRoot = path.isAbsolute(previous.viewRoot)
      ? previous.viewRoot
      : path.resolve(input.workspaceRoot, previous.viewRoot),
    viewDir = path.join(viewRoot, "repos", request.repoId, "views", previous.nodeId),
    generation = readReplicaGeneration(viewDir),
    view = locateFleetMirrorView(viewRoot, request.repoId, previous.nodeId, { includeEntries: false });
  if (!generation || !view)
    throw new FleetEdgeConfigError("replica_unavailable", "The edge has no durable replica cut to use for repoint.");
  const ledgerCut = readReplicaLedgerCut(generation, request.repoId),
    pointerPosition = generation.metadata.position,
    ledgerPositionValid =
      ledgerCut.position.history === pointerPosition.history &&
      ledgerCut.position.sequence >= pointerPosition.sequence &&
      ledgerCut.position.revision >= pointerPosition.revision &&
      ledgerCut.tipPresent;
  let effectivePosition: ReplicationPosition;
  if (ledgerPositionValid && view.revision === ledgerCut.position.revision) {
    effectivePosition = ledgerCut.position;
  } else if (ledgerPositionValid && view.revision === pointerPosition.revision) {
    effectivePosition = pointerPosition;
  } else {
    throw new FleetEdgeConfigError(
      "replica_cut_inconsistent",
      "The edge replica cut is not internally consistent; retry after it settles.",
    );
  }
  const positionPointerLagsLedger =
      effectivePosition.sequence !== pointerPosition.sequence ||
      effectivePosition.revision !== pointerPosition.revision,
    lastAppliedRevision = effectivePosition.revision,
    ledgerEpoch = ledgerCut.writerEpoch,
    configEpoch = previous.writerEpoch ?? 0,
    oldEpoch = Math.max(configEpoch, ledgerEpoch);
  if (oldEpoch === 0)
    throw new FleetEdgeConfigError(
      "writer_epoch_unknown",
      "The edge has no recorded writer epoch. Sync with the old center before repointing.",
    );
  const timeoutMs = request.timeoutMs ?? 60_000,
    timeoutSignal = AbortSignal.timeout(timeoutMs),
    deadline = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  const metadataOptions = {
    hostname: request.host,
    port: request.port,
    ca: material(request.caPath, "--ca"),
    ...(request.servername ? { servername: request.servername } : {}),
    spkiSha256: request.spkiSha256,
    ...(request.spkiPinOnly ? { spkiPinOnly: true } : {}),
    nodeId: request.nodeId,
    credential: request.credential,
    repoId: request.repoId,
    sessionCapabilities: [FLEET_SESSION_CAPABILITY.extendedLoginAuthority],
    actionKind: "repository-read",
    resumePosition: effectivePosition,
    signal: deadline,
    timeoutMs,
  };
  const head = await readFleetRepositoryMetadataClient({ ...metadataOptions, readAccessToken }).catch(
    (error: unknown) => {
      if (!(error instanceof FleetRemoteError) || error.code !== "authentication_required") throw error;
      return readFleetRepositoryMetadataClient({
        ...metadataOptions,
        readRepointToken: async (authority) => {
          if (!authority) throw error;
          return requestFleetReplicaToken({
            ...authority,
            nodeId: request.nodeId,
            credential: request.credential,
            ca: authority.certificate ?? systemCaCertificates(),
          });
        },
      });
    },
  );
  if (!head.actionAllowed)
    throw new FleetEdgeConfigError("authorization_denied", "The new center denied repository-read for this node.");
  const lineage = head.lineage;
  if (!lineage || lineage.revision !== lastAppliedRevision || head.repoId !== previous.repoId)
    throw new FleetEdgeConfigError(
      "replication_resume_unavailable",
      "The center did not confirm the requested replica position.",
    );
  if (lineage.ledgerGeneration !== generation.metadata.ledgerGeneration)
    throw new FleetEdgeConfigError(
      "lineage_generation_mismatch",
      "The new center ledger generation does not match the edge replica.",
    );
  if (lineage.tipHash !== view.headDigest)
    throw new FleetEdgeConfigError(
      "lineage_tip_mismatch",
      "The new center history forks from the edge tip; repoint was refused.",
    );
  const edgeDir = fleetEdgeConfigDir(input.userRoot, request.repoId),
    resolveEdgeCaPath = (candidate: string): string =>
      path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(edgeDir, candidate),
    pending = readFleetEdgePendingRepoint(input.userRoot, request.repoId),
    sameLegacyResumeOnlyTarget =
      previous.resumeOnly === true &&
      previous.host === request.host &&
      previous.port === request.port &&
      resolveEdgeCaPath(previous.caPath) === path.resolve(request.caPath) &&
      previous.servername === request.servername &&
      previous.spkiSha256 === request.spkiSha256,
    samePendingStagedTarget =
      pending !== null &&
      pending.repoId === previous.repoId &&
      pending.nodeId === previous.nodeId &&
      pending.ledgerGeneration === generation.metadata.ledgerGeneration &&
      pending.host === request.host &&
      pending.port === request.port &&
      pending.spkiSha256 === request.spkiSha256 &&
      configEpoch < pending.targetWriterEpoch &&
      pending.previousWriterEpoch < pending.targetWriterEpoch &&
      ledgerEpoch === pending.targetWriterEpoch &&
      head.writerEpoch === pending.targetWriterEpoch,
    sameRepointTarget = sameLegacyResumeOnlyTarget || samePendingStagedTarget;
  if (head.writerEpoch < oldEpoch || (head.writerEpoch === oldEpoch && !sameRepointTarget))
    throw new FleetEdgeConfigError(
      "writer_epoch_not_advanced",
      `The new center writer epoch ${head.writerEpoch} is not greater than ${oldEpoch}.`,
    );
  if (head.replicationSequence === null || head.replicationSequence < effectivePosition.sequence)
    throw new FleetEdgeConfigError(
      "replication_sequence_behind",
      "The new center replication sequence is behind the edge cut.",
    );
  const allowBasebackup = request.allowBasebackup === true,
    requiresBasebackup = !lineage.resumeAvailable;
  if (requiresBasebackup && !allowBasebackup)
    throw new FleetEdgeConfigError(
      "replication_resume_unavailable",
      "The new center cannot resume this replica sequence (lag exceeds the center replication_log window); silent basebackup is refused. Re-run `ha daemon fleet edge repoint --allow-basebackup` to explicitly rebuild the edge replica.",
    );
  const loginAuthority = await readFleetLoginAuthorityClient({
    hostname: request.host,
    port: request.port,
    ca: material(request.caPath, "--ca"),
    ...(request.servername ? { servername: request.servername } : {}),
    spkiSha256: request.spkiSha256,
    ...(request.spkiPinOnly ? { spkiPinOnly: true } : {}),
    nodeId: request.nodeId,
    credential: request.credential,
    authorityClientField: AUTHORITY_CLIENT_ID_FIELD,
    sessionCapabilities: [FLEET_SESSION_CAPABILITY.extendedLoginAuthority],
    signal: deadline,
    timeoutMs,
  });
  const current = readReplicaGeneration(viewDir);
  if (
    JSON.stringify(readFleetEdgeConfig(input.userRoot, request.repoId)) !== JSON.stringify(previous) ||
    current?.id !== generation.id ||
    current.metadata.position.sequence !== pointerPosition.sequence ||
    current.metadata.position.revision !== pointerPosition.revision
  )
    throw new FleetEdgeConfigError(
      "replica_cut_changed",
      "The edge config or replica advanced during preflight. Retry repoint.",
    );
  const currentLedgerCut = readReplicaLedgerCut(current, request.repoId);
  if (
    currentLedgerCut.position.history !== ledgerCut.position.history ||
    currentLedgerCut.position.sequence !== ledgerCut.position.sequence ||
    currentLedgerCut.position.revision !== ledgerCut.position.revision ||
    currentLedgerCut.writerEpoch !== ledgerCut.writerEpoch
  )
    throw new FleetEdgeConfigError(
      "replica_cut_changed",
      "The edge config or replica advanced during preflight. Retry repoint.",
    );
  const persistRequest: FleetEdgeSyncRequest["payload"] = {
    ...request,
    viewRoot: previous.viewRoot,
    quotaBytes: previous.quotaBytes,
    workspaceRoot: input.workspaceRoot,
  };
  // Build the candidate config in memory and verify the replacement stream BEFORE mutating
  // fleet-edge.json or clearing cached OIDC center selections. Any stream rejection, timeout,
  // or crash before confirmation leaves the previous fleet-edge.json and certificates intact.
  const stagedConfig = buildEdgeConnectionConfig(
      previous,
      persistRequest,
      loginAuthority,
      head.writerEpoch,
      requiresBasebackup ? false : true,
      true,
      head.knownCenters,
    ),
    steadyConfig = buildEdgeConnectionConfig(
      previous,
      persistRequest,
      loginAuthority,
      head.writerEpoch,
      false,
      true,
      head.knownCenters,
    );
  if (!repointStream)
    throw new FleetEdgeConfigError("replica_unavailable", "Repoint stream coordinator is unavailable.");
  const previousHealthFailure = JSON.stringify(readReplicaHealth(viewDir).syncFailure),
    pendingPreviousEpoch = samePendingStagedTarget ? pending.previousWriterEpoch : oldEpoch,
    wrotePendingRepoint = pendingPreviousEpoch < head.writerEpoch;
  if (wrotePendingRepoint) {
    writeFleetEdgePendingRepoint(input.userRoot, request.repoId, {
      repoId: request.repoId,
      nodeId: request.nodeId,
      host: request.host,
      port: request.port,
      spkiSha256: request.spkiSha256,
      previousWriterEpoch: pendingPreviousEpoch,
      targetWriterEpoch: head.writerEpoch,
      ledgerGeneration: lineage.ledgerGeneration,
    });
  }
  if (positionPointerLagsLedger) updateReplicaGenerationPosition(viewDir, effectivePosition);
  await repointStream.startStagedStream(stagedConfig);
  try {
    // Even at the same sequence, the new stream must confirm it can resume (or finish explicit basebackup)
    // before we commit fleet-edge.json to the new center.
    await waitForFleetReplicaSequence(
      { viewRoot, repoId: previous.repoId, nodeId: previous.nodeId, requireStreamConfirmation: true },
      head.replicationSequence,
      deadline,
    );
    const applied = readReplicaGeneration(viewDir),
      persistedBeforeCommit = readFleetEdgeConfig(input.userRoot, request.repoId);
    if (
      !applied ||
      applied.metadata.position.sequence < head.replicationSequence ||
      (!requiresBasebackup && applied.id !== generation.id) ||
      JSON.stringify(persistedBeforeCommit) !== JSON.stringify(previous)
    )
      throw new FleetEdgeConfigError("replica_cut_changed", "The edge changed while the new center was catching up.");
  } catch (error) {
    await repointStream.abortStagedStream();
    if (wrotePendingRepoint) {
      const afterAbort = readReplicaGeneration(viewDir),
        epochAfterAbort = afterAbort ? readReplicaLedgerCut(afterAbort, request.repoId).writerEpoch : 0;
      if (epochAfterAbort < head.writerEpoch) removeFleetEdgePendingRepoint(input.userRoot, request.repoId);
    }
    if (error instanceof FleetReplicaStreamDownError) {
      const stagedFailure = readReplicaHealth(viewDir).syncFailure;
      if (stagedFailure && JSON.stringify(stagedFailure) !== previousHealthFailure)
        throw new FleetEdgeConfigError(stagedFailure.code, stagedFailure.message);
    }
    throw error;
  }
  oidcCenterSelections(input.userRoot, {
    partitionField: AUTHORITY_REALM_FIELD,
    clientField: AUTHORITY_CLIENT_ID_FIELD,
    secretField: AUTHORITY_CLIENT_SECRET_FIELD,
  }).clearAll();
  writeFleetEdgeConfig(input.userRoot, request.repoId, steadyConfig);
  removeFleetEdgePendingRepoint(input.userRoot, request.repoId);
  repointStream.commitStagedStream();
  return {
    schema: "command-receipt/v2",
    ok: true,
    command: "daemon-fleet-edge-repoint",
    outcome: "applied",
    status: "fleet.replica.repointed/v1",
    repoId: request.repoId,
    viewId: request.nodeId,
    lastAppliedRevision,
    localTipHash: view.headDigest,
    writerEpoch: head.writerEpoch,
    ledgerGeneration: lineage.ledgerGeneration,
    replicationSequence: head.replicationSequence,
    basebackup: requiresBasebackup,
  };
}

/** Keeps the operator's freshness tuning and trust anchors from an existing fleet-edge.json; an invalid one fails the sync. */
function buildEdgeConnectionConfig(
  previous: FleetEdgeConfig | null,
  request: FleetEdgeSyncRequest["payload"],
  loginAuthority?: FleetEdgeSyncRequest["loginAuthority"],
  writerEpoch?: number,
  resumeOnly?: boolean,
  replaceLoginAuthority = false,
  incomingKnownCenters?: readonly FleetEdgeCenterCandidate[],
): FleetEdgeConfig {
  let trustAnchors = previous?.trustAnchors;
  if (request.trustAnchors !== undefined) {
    const normalized = normalizeFleetEdgeTrustAnchors(request.trustAnchors);
    if (!normalized.ok) throw new FleetEdgeConfigError("invalid_field", normalized.detail);
    trustAnchors = normalized.value;
  }
  const knownCenters = mergeFleetEdgeKnownCenters(previous?.knownCenters, incomingKnownCenters);
  trustAnchors = buildCandidateTrustAnchors(trustAnchors, knownCenters);
  const advertisedRealm = loginAuthority?.[AUTHORITY_REALM_FIELD];
  const loginUrl = replaceLoginAuthority
      ? loginAuthority?.url
      : previous?.loginRealm === undefined && loginAuthority?.[AUTHORITY_REALM_FIELD]
        ? loginAuthority.url
        : (previous?.loginUrl ?? loginAuthority?.url),
    loginRealm = replaceLoginAuthority ? advertisedRealm : (previous?.loginRealm ?? advertisedRealm),
    loginServername = replaceLoginAuthority
      ? loginAuthority?.servername
      : (previous?.loginServername ?? loginAuthority?.servername),
    loginBrowserUrl = replaceLoginAuthority
      ? loginAuthority?.browserUrl
      : (previous?.loginBrowserUrl ?? loginAuthority?.browserUrl),
    loginCertificate = replaceLoginAuthority
      ? loginAuthority?.certificate
      : (previous?.loginCertificate ?? loginAuthority?.certificate);
  const effectiveResumeOnly = resumeOnly === false ? false : Boolean(resumeOnly || previous?.resumeOnly),
    effectiveSpki = request.spkiSha256 ?? previous?.spkiSha256,
    sameEndpoint =
      previous !== null &&
      previous.host === request.host &&
      previous.port === request.port &&
      previous.caPath === request.caPath &&
      previous.spkiSha256 === effectiveSpki,
    effectiveSpkiPinOnly =
      request.spkiPinOnly === true
        ? true
        : request.spkiPinOnly === false
          ? false
          : Boolean(sameEndpoint && previous?.spkiPinOnly);
  return {
    repoId: request.repoId,
    host: request.host,
    port: request.port,
    caPath: request.caPath,
    ...(request.servername ? { servername: request.servername } : {}),
    ...(effectiveSpki ? { spkiSha256: effectiveSpki } : {}),
    ...(effectiveSpkiPinOnly && effectiveSpki ? { spkiPinOnly: true as const } : {}),
    ...(trustAnchors ? { trustAnchors } : {}),
    ...(knownCenters && knownCenters.length > 0 ? { knownCenters } : {}),
    nodeId: request.nodeId,
    credential: request.credential,
    ...(loginUrl ? { loginUrl } : {}),
    ...(loginRealm ? { loginRealm } : {}),
    ...(loginServername ? { loginServername } : {}),
    ...(loginBrowserUrl ? { loginBrowserUrl } : {}),
    ...(loginCertificate ? { loginCertificate } : {}),
    ...(writerEpoch === undefined ? {} : { writerEpoch }),
    ...(effectiveResumeOnly ? { resumeOnly: true as const } : {}),
    viewRoot: request.viewRoot,
    quotaBytes: request.quotaBytes,
    ...(previous?.waitTimeoutMs !== undefined ? { waitTimeoutMs: previous.waitTimeoutMs } : {}),
    ...(previous?.maxAgeMs !== undefined ? { maxAgeMs: previous.maxAgeMs } : {}),
    ...(previous?.maxLagRevisions !== undefined ? { maxLagRevisions: previous.maxLagRevisions } : {}),
  };
}

interface ReplicaLedgerCut {
  readonly writerEpoch: number;
  readonly position: ReplicationPosition;
  readonly tipPresent: boolean;
}

function readReplicaLedgerCut(generation: ReplicaGeneration, repoId: string): ReplicaLedgerCut {
  const ledger = openSqliteEventStore({
    databasePath: generation.ledgerPath,
    repoId,
    generation: generation.metadata.ledgerGeneration,
    readOnly: true,
    contentObjectRoot: replicaObjectRoots(generation)[0],
  });
  try {
    const position = ledger.replicationPosition(),
      tipPresent = position.revision === 0 || ledger.eventIdentityAtRevision(position.revision) !== null;
    return {
      writerEpoch: ledger.writerFence()?.epoch ?? 0,
      position,
      tipPresent,
    };
  } finally {
    ledger.close();
  }
}

export interface FleetEdgePrefetchRequest {
  readonly userRoot: string;
  readonly workspaceRoot: string;
  readonly payload: {
    readonly repoId: string;
    readonly timeoutMs?: number;
  };
}

/** Eagerly materializes 100% of unfetched cold blobs for an edge replica so offline reads succeed completely. */
export async function prefetchFleetEdgeMirror(
  input: FleetEdgePrefetchRequest,
  readAccessToken?: () => Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const edge = readFleetEdgeConfig(input.userRoot, input.payload.repoId);
  if (!edge || edge.repoId !== input.payload.repoId) {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      "A matching fleet-edge.json is required before prefetching cold blobs.",
    );
  }
  const edgeDir = fleetEdgeConfigDir(input.userRoot, input.payload.repoId),
    caPath = path.isAbsolute(edge.caPath) ? edge.caPath : path.resolve(edgeDir, edge.caPath),
    viewRoot = path.isAbsolute(edge.viewRoot) ? edge.viewRoot : path.resolve(input.workspaceRoot, edge.viewRoot),
    viewDir = path.join(viewRoot, "repos", edge.repoId, "views", edge.nodeId),
    timeoutMs = input.payload.timeoutMs ?? 300_000,
    timeoutSignal = AbortSignal.timeout(timeoutMs),
    deadline = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  const result = await prefetchReplicaBlobs({
    viewDir,
    peer: {
      hostname: edge.host,
      port: edge.port,
      ca: material(caPath, "--ca"),
      ...(edge.servername ? { servername: edge.servername } : {}),
      ...(edge.spkiSha256 ? { spkiSha256: edge.spkiSha256 } : {}),
      ...(edge.spkiPinOnly ? { spkiPinOnly: true } : {}),
      nodeId: edge.nodeId,
      credential: edge.credential,
      repoId: edge.repoId,
      readAccessToken,
      timeoutMs,
      signal: deadline,
    },
  });
  return {
    schema: "command-receipt/v2",
    ok: true,
    command: "daemon-fleet-edge-prefetch",
    outcome: "applied",
    status: "fleet.replica.prefetched/v1",
    repoId: edge.repoId,
    viewId: edge.nodeId,
    ...result,
  };
}

function persistEdgeConnection(
  userRoot: string,
  request: FleetEdgeSyncRequest["payload"],
  loginAuthority?: FleetEdgeSyncRequest["loginAuthority"],
  writerEpoch?: number,
  resumeOnly?: boolean,
  replaceLoginAuthority = false,
  incomingKnownCenters?: readonly FleetEdgeCenterCandidate[],
): void {
  const previous = readFleetEdgeConfig(userRoot, request.repoId);
  writeFleetEdgeConfig(
    userRoot,
    request.repoId,
    buildEdgeConnectionConfig(
      previous,
      request,
      loginAuthority,
      writerEpoch,
      resumeOnly,
      replaceLoginAuthority,
      incomingKnownCenters,
    ),
  );
}

/**
 * Merges newly observed, Center-authenticated standby candidates into `fleet-edge.json` only
 * while the local config still targets the same Center session that reported them.
 */
export function syncFleetEdgeKnownCenters(input: {
  readonly userRoot: string;
  readonly repoId: string;
  readonly expectedHost: string;
  readonly expectedPort: number;
  readonly expectedSpkiSha256?: string;
  readonly knownCenters?: readonly FleetEdgeCenterCandidate[];
}): boolean {
  if (!input.knownCenters || input.knownCenters.length === 0) return false;
  const current = readFleetEdgeConfig(input.userRoot, input.repoId);
  if (!current || current.repoId !== input.repoId) return false;
  if (current.host !== input.expectedHost || current.port !== input.expectedPort) return false;
  if (input.expectedSpkiSha256 && current.spkiSha256 && current.spkiSha256 !== input.expectedSpkiSha256) return false;
  const nextKnownCenters = mergeFleetEdgeKnownCenters(current.knownCenters, input.knownCenters);
  const nextTrustAnchors = buildCandidateTrustAnchors(current.trustAnchors, nextKnownCenters);
  if (
    knownCentersEqual(current.knownCenters, nextKnownCenters) &&
    JSON.stringify(current.trustAnchors ?? null) === JSON.stringify(nextTrustAnchors ?? null)
  ) {
    return false;
  }
  writeFleetEdgeConfig(input.userRoot, input.repoId, {
    ...current,
    ...(nextTrustAnchors ? { trustAnchors: nextTrustAnchors } : {}),
    ...(nextKnownCenters && nextKnownCenters.length > 0 ? { knownCenters: nextKnownCenters } : {}),
  });
  return true;
}
