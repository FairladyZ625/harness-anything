import {
  AUTHORITY_CENTER_CALLBACK_FIELD,
  AUTHORITY_REALM_FIELD,
  AUTHORITY_CLIENT_ID_FIELD,
} from "./authorization-provider.ts";
import { configuredDaemonAttachTimeoutMs } from "./attach-timeout.ts";
import type { DaemonHostOpenInput } from "./daemon-host-types.ts";
import { readHostFleetRuntimeInstances } from "./fleet/node-session-status.ts";
import { createFleetMemberDeviceLink } from "./fleet/peer.ts";
import { forward, resolveRuntimeLocation, type RuntimeForwardingRequest } from "./fleet/forwarding-port.ts";
import {
  forwardingIntentForAction,
  runtimeForwardingIntent,
  type ForwardingIntent,
} from "./fleet/forwarding-intent.ts";
import { runtimeInstanceUsesCredential } from "./runtime-hosting-credentials.ts";
import { readHomeOverview } from "./home/home-overview-read.ts";
import {
  readFleetCenterCertificatePaths,
  readFleetCenterConfig,
  ledgerRepoMode,
  resolveFleetCursorSecret,
} from "./fleet-center-config.ts";
import { restoreSavedFleetCenter, startSavedFleetCenterRestoreRetry } from "./daemon-host-fleet-center-restore.ts";
import { createStandbyCandidateAnnouncer } from "./fleet/center-switchover-transport.ts";
import { executionCredentialRejected, runtimeExecutionActor } from "./runtime-execution-credential.ts";
import {
  daemonProtocolFleetPolicy,
  daemonRuntimePolicy,
} from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { openRuntimeZombieReaper, reapLocalZombieSessions } from "./runtime-zombie-reaper.ts";
/** @daemon-transport-authority Host composition and RepoCell ownership. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  enforceRepoStorageBackend,
  readDaemonStorageConfig,
  registerDaemonRepo,
  resolveRequiredStorageBackend,
} from "@harness-anything/storage";
import {
  consumeKnownError,
  validateScheduleV1,
  readDaemonRegistry,
  type DaemonRepoMode,
} from "@harness-anything/kernel";
import type { CommandTopology } from "@harness-anything/preset/internal/preset-command-contract";
import {
  createRuntimeDiscoveryRefresher,
  RUNTIME_DISCOVERY_BURST_CACHE_MS,
  runtimeInstallationCandidateStamp,
} from "./agent-runtime-installation-discovery.ts";
import { discoverRuntimeInstallations, openRuntimeInstanceStore } from "./agent-runtime-instances.ts";
import { observeDaemonBuild } from "./build-identity.ts";
import {
  FleetEdgeConfigError,
  fleetEdgeConfigDir,
  fleetEdgeWorkspaceResidue,
  readFleetEdgeConfig,
  readFleetEdgeConfigForRoot,
} from "./client/fleet-edge-config.ts";
import { openDaemonHostEdgeLoops } from "./daemon-host-edge-loops.ts";
import {
  readNodeAutoClaimDiagnostics,
  readNodeAutoClaimPolicy,
  parseNodeAutoClaimPolicy,
  writeNodeAutoClaimPolicy,
  type NodeAutoClaimPolicy,
} from "./node-auto-claim-config.ts";
import { createEdgeJoinProgressTap, startFleetEdgeJoin } from "./fleet/edge-join-client.ts";
import { localUserDaemonEndpoint } from "./client/local-daemon-target.ts";
import {
  admitHostMode as admitHostModeImpl,
  requireHostMode as requireHostModeImpl,
  settleControl as settleControlImpl,
} from "./daemon-host-admission.ts";
import {
  binding as deriveBinding,
  isDaemonSocketOwner,
  localDefaultBinding,
  localSystemActionBinding,
  localSystemBinding,
  resolveBoundAccessToken,
} from "./daemon-host-binding.ts";
import { createDaemonHostControlApi } from "./daemon-host-control-api.ts";
import {
  attachBudgetError,
  code,
  daemonErrorMessage,
  diagnosticForError,
  failedConfigureVerify,
  hostCodedError,
  makeWarmingSettlement,
  recoverableRunId,
  rejectHostAction,
  rejectPresetRun,
} from "./daemon-host-errors.ts";
import {
  createDaemonHostLifecycleApi,
  createIdentityReadinessController,
  createRbacResumeCoordinator,
  instrumentTrackedRepoMaps,
  runDaemonHostTeardown,
} from "./daemon-host-lifecycle-api.ts";
import {
  attachInitial as attachInitialImpl,
  attemptHostRecovery as attemptHostRecoveryImpl,
  startInitialAttachments as startInitialAttachmentsImpl,
  waitForWarming as waitForWarmingImpl,
} from "./daemon-host-recovery.ts";
import {
  closeCell as closeCellImpl,
  openRegistered as openRegisteredImpl,
  performOpenRegistered as performOpenRegisteredImpl,
  pruneMissingRoot as pruneMissingRootImpl,
  raceAttachBudget as raceAttachBudgetImpl,
  refreshRegistry as refreshRegistryImpl,
} from "./daemon-host-registry.ts";
import { createDaemonHostRepositoryApi } from "./daemon-host-repository-api.ts";
import { createDaemonHostRuntimeApi } from "./daemon-host-runtime-api.ts";
import {
  buildDaemonSystemStatus,
  invalidRegistryStatus,
  invalidRepoId,
  localOnly,
  publicRegistryRepo,
  requiredCell,
  requiredText,
  unavailableStatus,
  warmingStatus,
} from "./daemon-host-status.ts";
import type { DaemonHost } from "./daemon-host-types.ts";
import { openDaemonWriterEpochs } from "./daemon-host-writer-epoch.ts";
import { requireAuthorizedFleetAction, requireAuthorizedHostAction } from "./host-action-authorization.ts";
import { openFleetEdgeRuntime, type FleetEdgeRuntimeRequest } from "./fleet-edge-runtime.ts";
import {
  closeFleetMirrorCaches,
  createConfirmedMirrorCutCache,
  FleetMirrorError,
  mirrorPathsFingerprint,
  pullBlockedMirrorError,
  revokeFleetMirrorTree,
} from "./fleet-edge-mirror.ts";
import type { FleetTlsCenter } from "./fleet/center.ts";
import type { DaemonControlReceipt } from "./gui-s3-control.ts";

import { canonicalRoot, jsonRpcMethodContracts, workspaceId } from "./protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { makeRecoveryProbe } from "./recovery-state.ts";
import { openDaemonRuntimePorts } from "./daemon-runtime-ports.ts";
import { latchReprobeThrottleMs, type RepoCell, type RepoCellStatus } from "./repo-cell.ts";
import { openRepoCell } from "./repo-cell-open.ts";
import { type RepoModeAdmission } from "./repo-mode.ts";

import { readAgentDeclaration } from "./agent-declaration-resolution.ts";
import { agentRuntimeSelectionIssue } from "./agent-entities.ts";
import { makeScheduleScheduler } from "./schedule-scheduler.ts";
import type { DaemonAuthenticationContext, IdentityCenterAuthority } from "./transport/auth-context.ts";
import type { DaemonHostApiContext, DaemonHostRegistryContext } from "./daemon-host-context.ts";
import { openRemoteProxyManager } from "./remote-proxy.ts";
import { credentialPort } from "./agent-runtime-credential-port.ts";
import { runtimeInstanceCredentialService } from "./runtime-instance-credentials.ts";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";
import { openRuntimeRecoveryWatch, runReplicaConfirmedRound } from "./runtime-recovery-watch.ts";
import {
  applyFleetMirrorCutInWorker,
  closeFleetMirrorMaterializationWorkers,
} from "./fleet-mirror-materialization-worker.ts";
import { openDecisionProviderService } from "./decision-provider.ts";
import { openDecisionPointExecutorFactory } from "./decision-point-executor.ts";
import { createNodeRetirement } from "./fleet/node-retirement.ts";
import { AccessAdminService } from "./access-admin-service.ts";
import { managedRbacReceiptJournal, restoreManagedRbacAccessJournal } from "./access-admin-state.ts";

import { accessAdminOperations } from "./protocol/daemon-protocol.contract.ts";
import { createIdentityManagement, managedListenerProblem, readProviderMode } from "./authorization-provider.ts";
import { createIdentitySession } from "./identity-session.ts";

import { openSkillEvalProduction } from "./skill-eval-production.ts";
import {
  createFleetEdgeAutoRepointCoordinator,
  createFleetEdgeTransitionControls,
  registerFleetCenterRecoveryHooks,
} from "./fleet-edge-auto-repoint.ts";
import { syncFleetEdgeKnownCenters } from "./fleet-center-admission.ts";
import { runFleetReplicaSync, waitForFleetReplicaReady, wakeFleetReplicaSync } from "./fleet/replica-sync.ts";
import { createFleetReplicaAccessTokenReader } from "./fleet/replica-token.ts";
import { readFleetRepositoryMetadataClient, type FleetVersionWarning } from "./fleet/peer.ts";
import { migrateFleetEdgeWorkspace } from "./fleet-edge-workspace-migration.ts";
import { commandDescriptorForAction } from "./protocol/daemon-protocol-commands.ts";
import { authoritySessionFor, centerCredentialFor } from "./authorization-provider.ts";
import { createRepoWatermarkReadCache } from "./watermark-read-cache.ts";

export async function openDaemonHost(input: DaemonHostOpenInput): Promise<DaemonHost> {
  const attachTimeoutMs = configuredDaemonAttachTimeoutMs(input.attachTimeoutMs);
  const requiredStorageBackend = resolveRequiredStorageBackend(input.requiredStorageBackend);
  input = {
    ...input,
    storage: input.storage ?? readDaemonStorageConfig(input.userRoot),
    ...(requiredStorageBackend ? { requiredStorageBackend } : {}),
  };
  // Daemon-close lifetime: parked waits and in-flight edge forwarding/retry stop here.
  const closeController = new AbortController();
  const daemonInstanceId = randomUUID();
  const skillEvalProduction = openSkillEvalProduction({
    userRoot: input.userRoot,
    ...input.skillEval,
    ...(input.skillEvalRunner ? { runner: input.skillEvalRunner } : {}),
  });
  const cells = new Map<string, RepoCell>(),
    watermarkReadCache = createRepoWatermarkReadCache(),
    warming = new Map<string, RepoCellStatus>(),
    warmingSettlements = new Map<string, ReturnType<typeof makeWarmingSettlement>>(),
    openings = new Map<string, Promise<void>>(),
    openCell = input.openCell ?? openRepoCell,
    runtimeDaemonRoute = {
      userRoot: input.userRoot,
      daemonId: input.daemonId,
      endpoint: input.endpoint ?? localUserDaemonEndpoint(input.userRoot, input.daemonId),
    },
    remoteProxy = openRemoteProxyManager(input.userRoot),
    replicaSyncControllers = new Map<
      string,
      { readonly controller: AbortController; readonly config: string; task: Promise<void> }
    >(),
    replicaSyncFences = new Set<string>();
  const unavailable = new Map<string, RepoCellStatus>(),
    trackedRepoObservability = input.metricsEnabled
      ? instrumentTrackedRepoMaps({ cells, warming, unavailable })
      : undefined,
    sortedRepoIds = trackedRepoObservability?.sortedRepoIds,
    publishRepoStatus = trackedRepoObservability?.publishRepoStatus,
    unavailableProbes = new Map<string, ReturnType<typeof makeRecoveryProbe>>(),
    controls = new Map<string, DaemonControlReceipt>(),
    runtimeDiscovery =
      input.runtimeDiscover ??
      (async () => {
        let complete = false;
        const witnessed = await discoverRuntimeInstallations({
          signal: closeController.signal,
          onOutcome: (outcome) => {
            complete = outcome.complete;
          },
        });
        return { witnessed, complete };
      }),
    discoveryRefresher = createRuntimeDiscoveryRefresher({
      discover: runtimeDiscovery,
      burstCacheMs: input.runtimeDiscover === undefined ? RUNTIME_DISCOVERY_BURST_CACHE_MS : 0,
      ...(input.runtimeDiscover === undefined ? { candidateStamp: () => runtimeInstallationCandidateStamp() } : {}),
      ...(input.now
        ? {
            nowMs: () => {
              const parsed = Date.parse(input.now!());
              return Number.isFinite(parsed) ? parsed : Date.now();
            },
          }
        : {}),
    }),
    refreshDiscovery = discoveryRefresher.refresh,
    discover = discoveryRefresher.current,
    vault = input.runtimeCredentialPort ?? credentialPort(),
    instanceStore = openRuntimeInstanceStore({
      cloudRuntimeTargets: input.cloudRuntime?.instanceTargets,
      userRoot: input.userRoot,
      discover,
      refreshDiscovery,
      env: input.runtimeEnv,
      backgroundAuthWarmup: input.runtimeAuthWarmup === true,
      resolveCredential: vault.resolve,
      resolveGithubToken: input.runtimeGithubToken,
    }),
    instances = { ...instanceStore, ...runtimeInstanceCredentialService(instanceStore, vault) },
    decisionProviders = openDecisionProviderService({
      userRoot: input.userRoot,
      vault,
      isCredentialInUse: (reference) =>
        instanceStore.list().some((config) => runtimeInstanceUsesCredential(config, reference)),
    }),
    fleetHostRef = { current: null as object | null },
    runtimePorts = {
      ...openDaemonRuntimePorts({ instances }),
      fleetRuntimeInstances: () => (fleetHostRef.current ? readHostFleetRuntimeInstances(fleetHostRef.current) : []),
      cloudRuntime: input.cloudRuntime,
    },
    startedAt = input.startedAt ?? new Date().toISOString(),
    now = input.now ?? (() => new Date().toISOString()),
    initialRegistry = readDaemonRegistry({ userRoot: input.userRoot }),
    buildObserver = input.buildObserver ?? observeDaemonBuild(input.runtimeFile),
    // Process/adoption owners only: location and identity are resolved per operation.
    edgeRuntimeOwners = new Map<string, ReturnType<typeof openFleetEdgeRuntime>>(),
    fleetVersionWarnings = new Map<string, FleetVersionWarning>(),
    runtimeRecoveryWatch = openRuntimeRecoveryWatch();
  const oidc = input.oidc ?? createIdentitySession(input.userRoot),
    {
      writerEpochLease,
      writerEpochFence,
      writerEpochHighWatermark,
      retireWriterEpoch,
      resetWriterEpochHandle,
      closeDaemonWriterEpoch,
      daemonWriterBinding,
    } = openDaemonWriterEpochs({ userRoot: input.userRoot, daemonId: input.daemonId, now, storage: input.storage });
  // host/managed-identity-lifecycle: a later request retries a failed resume; concurrent requests share it.
  const { ensureResumed: ensureRbacResumed, waitInFlight: waitRbacResumeInFlight } = createRbacResumeCoordinator({
    resume: () => managedRbac.resume(),
    ...(input.recordLifecycle ? { recordLifecycle: input.recordLifecycle } : {}),
  });
  const sessionCenter: import("@harness-anything/kernel").IdentitySessionPort["center"] = async (
    rejectedAccessToken,
  ) => {
    await ensureRbacResumed();
    return oidc.center(rejectedAccessToken);
  };
  const authorizationCenter: IdentityCenterAuthority = async (rejectedAccessToken) => {
    await ensureRbacResumed();
    return centerCredentialFor(await oidc.center(rejectedAccessToken));
  };
  const identitySession = async (rootDir: string) => {
    await ensureRbacResumed();
    const bound = await oidc.bind({ transportKind: "unix-socket" }, rootDir);
    if (bound.sessionUnavailable) throw bound.sessionUnavailable;
    const principal = bound.oidcPrincipal;
    if (!principal) throw hostCodedError("authentication_required", "Sign in before continuing a runtime.");
    return authoritySessionFor({
      provider: principal.provider,
      personId: principal.personId,
      accessToken: principal.accessToken,
      authority: principal.authority,
    });
  };
  const decisionPointExecutorFor = openDecisionPointExecutorFactory({
    providers: { list: decisionProviders.list, port: decisionProviders.port },
    now,
    identitySession,
    authorizationCenter,
  });
  const hostBinding: DaemonHostApiContext["binding"] = async (
    rootDir,
    auth,
    executor = null,
    writerRepoId,
    replicaRead = false,
  ) => {
    await ensureRbacResumed();
    const replicaPrincipal = auth.fleetReplicaPrincipal;
    if (replicaPrincipal) {
      if (
        auth.transportKind !== "fleet-tls" ||
        auth.nodePrincipal?.nodeId !== replicaPrincipal.nodeId ||
        auth.nodePrincipal.personId !== replicaPrincipal.personId ||
        replicaPrincipal.expiresAt <= Date.now()
      )
        throw hostCodedError("fleet_replica_credential_rejected", "The Fleet replica credential was rejected.");
      const base = {
        actor: { principal: { personId: replicaPrincipal.personId }, executor: null },
        source: { kind: "node" as const, nodeId: replicaPrincipal.nodeId },
        fleetReplicaPrincipal: replicaPrincipal,
        identityAuthorization: {
          center: authorizationCenter,
          fleetReplicaPrincipal: replicaPrincipal,
        },
      };
      return writerRepoId ? daemonWriterBinding(writerRepoId, base) : base;
    }
    const execution = auth.executionPrincipal;
    if (execution) {
      if (
        auth.nodePrincipal &&
        (typeof execution.source !== "object" ||
          execution.source.kind !== "node" ||
          execution.source.nodeId !== auth.nodePrincipal.nodeId ||
          execution.personId !== auth.nodePrincipal.personId)
      )
        throw executionCredentialRejected();
      if (warming.has(execution.repoId)) throw hostCodedError("repo_warming", warmingMessage(execution.repoId));
      const cell = cells.get(execution.repoId);
      if (!cell || path.resolve(cell.status().rootDir) !== path.resolve(rootDir))
        throw hostCodedError(
          "execution_credential_rejected",
          "Execution credential belongs to a different repository.",
        );
      const {
        executionCredential: _executionCredential,
        executionPrincipal: _executionPrincipal,
        ...operatorAuth
      } = auth;
      const deviceSession = await hostBinding(rootDir, operatorAuth, executor, undefined, replicaRead);
      if (deviceSession.actor.principal.personId !== execution.personId) throw executionCredentialRejected();
      const base = {
        ...deviceSession,
        actor: runtimeExecutionActor(execution),
        source: execution.source,
        sourceNodeId:
          typeof execution.source === "object" && execution.source.kind === "node"
            ? execution.source.nodeId
            : `local:${input.daemonId}`,
        executionPrincipal: execution,
        writerEpoch: auth.writerEpoch,
        withWriterEpochFence: auth.withWriterEpochFence,
        writerEpochFence: auth.writerEpochFence,
      };
      return writerRepoId ? daemonWriterBinding(writerRepoId, base) : base;
    }
    const edge = readDaemonRegistry({ userRoot: input.userRoot }).repos.some(
        (repo) => repo.canonicalRoot === rootDir && repo.mode === "remote-edge",
      ),
      principal =
        edge && replicaRead
          ? await deriveBinding(
              rootDir,
              { ...(await oidc.bind(auth, rootDir, true)), [AUTHORITY_CENTER_CALLBACK_FIELD]: authorizationCenter },
              executor,
              true,
            )
          : await deriveBinding(
              rootDir,
              { ...(await oidc.bind(auth, rootDir)), [AUTHORITY_CENTER_CALLBACK_FIELD]: authorizationCenter },
              executor,
            ),
      base = edge
        ? principal
        : {
            ...principal,
            sourceNodeId:
              typeof principal.source === "object" && principal.source.kind === "node"
                ? principal.source.nodeId
                : `local:${input.daemonId}`,
            identityAuthorization: { ...principal.identityAuthorization, center: authorizationCenter },
          };
    return writerRepoId ? daemonWriterBinding(writerRepoId, base) : base;
  };
  const {
    autoClaimLoop,
    autoDispatchLoop,
    centerReviewLoop,
    edgeAutoUpgradeService,
    autoDispatchSessionGuard,
    triggerCenterReviewFallback,
  } = openDaemonHostEdgeLoops({
    input,
    now,
    closeSignal: closeController.signal,
    cells,
    edgeRuntimeOwners,
    binding: hostBinding,
    oidc,
    forwardRuntime,
    onAutoClaimTrigger: (reason, releasedTask) => extracted.onAutoClaimTrigger(reason, releasedTask),
    fleetCenter: () => fleetCenter,
  });
  const zombieReaper = openRuntimeZombieReaper({
    signal: closeController.signal,
    intervalMs: daemonRuntimePolicy.defaultValue.runtime.recoveryStuckAfterMs,
    reap: async () => {
      for (const cell of cells.values()) {
        if (cell.status().mode !== "local") continue;
        const binding = await hostBinding(cell.status().rootDir, { transportKind: "unix-socket" });
        await reapLocalZombieSessions(cell, binding, now());
      }
    },
  });
  function runtimeOwnerFor({
    repoId,
    nodeId,
  }: Pick<FleetEdgeRuntimeRequest["payload"], "repoId" | "nodeId">): ReturnType<typeof openFleetEdgeRuntime> {
    const location = () => resolveRuntimeLocation(input.userRoot, repoId, nodeId),
      key = JSON.stringify([repoId, nodeId]),
      runtime =
        edgeRuntimeOwners.get(key) ??
        openFleetEdgeRuntime({
          resolveLocation: location,
          readBinding: async (request = location()) => {
            const binding = await hostBinding(
              request.workspaceRoot,
              { transportKind: "unix-socket" },
              undefined,
              undefined,
              true,
            );
            return { ...binding, source: { kind: "node", nodeId } };
          },
          readAccessToken: async (request, rejectedAccessToken) =>
            resolveBoundAccessToken(
              await oidc.bind({ transportKind: "unix-socket" }, request.workspaceRoot, false, rejectedAccessToken),
            ),
          controlBinding: async (request = location()) => {
            const binding = await hostBinding(request.workspaceRoot, { transportKind: "unix-socket" });
            return { ...binding, source: { kind: "node", nodeId } };
          },
          daemonGeneration: Date.now() * 1000 + (process.pid % 1000),
          daemonRoute: runtimeDaemonRoute,
          ports: runtimePorts,
          forwardTaskAction: async (action) => {
            const receipt = await forward({
              userRoot: input.userRoot,
              repoId,
              intent: forwardingIntentForAction("repo.task.run", action, { requiredNodeId: nodeId }),
              auth: { transportKind: "unix-socket" },
              oidc,
              signal: closeController.signal,
              runRuntime: async () => {
                throw new Error("Squad task actions must use the repository command intent.");
              },
            });
            if (!receipt)
              throw hostCodedError("fleet_edge_config_invalid", `Remote-edge Squad ${repoId} is unavailable.`);
            return receipt as JsonObject;
          },
          onTaskSettled: (taskId) => {
            void edgeAutoUpgradeService.loop.trigger("runtime-terminal").catch(consumeKnownError);
            void autoClaimLoop.trigger("runtime-terminal", { repoId, taskId }).catch((error: unknown) => {
              process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
                code: "NODE_AUTO_CLAIM_SCAN_FAILED",
              });
            });
            void autoDispatchLoop.trigger("runtime-terminal").catch((error: unknown) => {
              process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
                code: "NODE_AUTO_DISPATCH_SCAN_FAILED",
              });
            });
          },
          waitForReplicaReady: (request) => waitForFleetReplicaReady(request),
          ...(input.runtimeLaunch ? { launch: input.runtimeLaunch } : {}),
          ...(input.recordLifecycle ? { recordLifecycle: input.recordLifecycle } : {}),
          now,
        });
    edgeRuntimeOwners.set(key, runtime);
    return runtime;
  }
  function forwardRuntime(request: RuntimeForwardingRequest): Promise<JsonObject | null> {
    return forward({
      userRoot: input.userRoot,
      repoId: request.repoId,
      intent: runtimeForwardingIntent(request.method, request.action, request),
      auth: request.auth,
      oidc,
      signal: closeController.signal,
      runtimeInstances: runtimePorts.runtimeInstances,
      runRuntime: async (value, requestAuth, operation) => {
        const payload = value as unknown as FleetEdgeRuntimeRequest["payload"],
          runtime = runtimeOwnerFor(payload),
          result =
            operation === "reconcile"
              ? (await runtime.reconcile(requestAuth.connectionSignal), { outcome: "applied" })
              : await runtime.run(payload.method, payload.action, requestAuth.connectionSignal);
        return request.decorate ? request.decorate(payload, result) : result;
      },
    }) as Promise<JsonObject | null>;
  }
  const repoMirrorMaterializations = new Map<string, Promise<void>>(),
    confirmedMirrorCuts = createConfirmedMirrorCutCache();
  async function migrateEdgeWorkspace(repoId: string, oldRoot: string, newRoot: string): Promise<void> {
    const running = replicaSyncControllers.get(repoId);
    if (running) {
      running.controller.abort();
      await running.task;
      await repoMirrorMaterializations.get(repoId);
      replicaSyncControllers.delete(repoId);
    }
    try {
      migrateFleetEdgeWorkspace(oldRoot, newRoot, repoId, input.userRoot);
    } catch (error) {
      startReplicaSyncs();
      throw error;
    }
  }
  const replicaTransitions = createFleetEdgeTransitionControls({
    replicaSyncFences,
    abortRunningReplicaSync: async (repoId) => {
      const running = replicaSyncControllers.get(repoId);
      if (running) {
        running.controller.abort();
        await running.task;
        await repoMirrorMaterializations.get(repoId);
      }
    },
    startReplicaSyncs: (repoId) => startReplicaSyncs(repoId),
    clearAutoRepointLatch: (repoId) => autoRepointCoordinator.clearLatch(repoId),
  });
  async function withReplicaSyncFence<T>(
    repoId: string,
    operation: () => Promise<T>,
    options?: {
      readonly handoffReplicaSync?: () => void;
      readonly preemptBackground?: boolean;
    },
  ): Promise<T> {
    const releasePreemption = options?.preemptBackground
      ? await autoRepointCoordinator.beginPreemption(repoId)
      : undefined;
    let acquired = false;
    try {
      if (replicaSyncFences.has(repoId))
        throw new FleetEdgeConfigError(
          "repoint_in_progress",
          `A replica stream transition for ${repoId} is already active.`,
        );
      replicaSyncFences.add(repoId);
      acquired = true;
      replicaTransitions.bumpTransitionSeq(repoId);
      try {
        const running = replicaSyncControllers.get(repoId);
        if (running) {
          options?.handoffReplicaSync?.();
          running.controller.abort();
          await running.task;
          await repoMirrorMaterializations.get(repoId);
          if (replicaSyncControllers.get(repoId) === running) replicaSyncControllers.delete(repoId);
        }
        return await operation();
      } finally {
        replicaTransitions.clearStagedConfig(repoId);
        replicaSyncFences.delete(repoId);
      }
    } finally {
      releasePreemption?.();
      if (acquired && !autoRepointCoordinator.isPreempted(repoId)) startReplicaSyncs();
    }
  }
  let fleetCenter: FleetTlsCenter | null = null;
  const scheduleScheduler = makeScheduleScheduler({
    cells,
    now,
    nodeId: (_repoId, rootDir) => readFleetEdgeConfigForRoot(input.userRoot, rootDir)?.nodeId ?? null,
    assignedNodeOnline: (_repoId, nodeId) => fleetCenter?.inspectNode(nodeId).online ?? false,
    // A node without an enabled, kind-compatible runtime instance would burn the occurrence with
    // agent_runtime_unavailable; it yields so a capable node claims it. An unreadable declaration
    // is not a missing runtime, so it stays eligible and surfaces its own error at dispatch.
    agentRuntimeEligible: (repoId, rootDir, agentId) => {
      let declaration;
      try {
        declaration = readAgentDeclaration({
          rootDir,
          agentId,
          userRoot: input.userRoot,
          repoId,
        });
      } catch (error) {
        consumeKnownError(error);
        return true;
      }
      return agentRuntimeSelectionIssue(declaration, runtimePorts.runtimeInstances()) === null;
    },
    localBinding: async (repoId, rootDir, action) => {
      const system = localSystemBinding(rootDir);
      if (action.kind === "schedule-list") return system;
      const cell = cells.get(repoId);
      if (!cell) throw hostCodedError("repo_unavailable", `Schedule repository ${repoId} is unavailable.`);
      const receipt = await cell.run({ kind: "schedule-show", scheduleId: action.scheduleId }, system),
        schedule = (receipt as unknown as { readonly schedule?: import("@harness-anything/kernel").ScheduleV1 })
          .schedule;
      if (!schedule || validateScheduleV1(schedule).length)
        throw hostCodedError("invalid_schedule", "Schedule execution requires its canonical creator identity.");
      const centerForcedSettle = action.kind === "schedule-settle" && action.force === true;
      // Canonical `schedule-settle` always requires an authenticated operator binding; passing
      // `localSystemBinding` guarantees `authorization_denied` inside the writer (and wakes idle
      // writers for nothing when unsigned). Builtin and forced center settlements skip the creator
      // match so any authorized local operator can clear an orphaned claim.
      const current = await hostBinding(rootDir, { transportKind: "unix-socket" });
      if (
        schedule.spec.target.kind !== "builtin" &&
        !centerForcedSettle &&
        current.actor.principal.personId !== schedule.createdBy.principal.personId
      )
        throw hostCodedError("authentication_required", "The schedule creator must sign in on this device.");
      return daemonWriterBinding(repoId, current);
    },
    remoteEdgeAction: async (repoId, _rootDir, action) => {
      if (typeof action.kind !== "string") throw hostCodedError("invalid_field", "Schedule action kind is required.");
      const runtimeSessionRead = action.kind === "runtime-session-read",
        method = runtimeSessionRead ? "repo.agentRuntime.sessions.read" : "repo.schedule.run",
        forwardedAction = runtimeSessionRead ? { runtimeSessionId: action.runtimeSessionId } : action;
      const receipt = await forwardRuntime({
        repoId,
        method,
        action: forwardedAction as JsonObject,
        auth: { transportKind: "unix-socket" },
      });
      if (!receipt) throw hostCodedError("fleet_edge_config_invalid", `Remote-edge Schedule ${repoId} is unavailable.`);
      return receipt;
    },
  });
  let latestControl: DaemonControlReceipt | null = null,
    fleetCenterRestoreFailed = false,
    fleetCenterRestoreRetry: Promise<void> | null = null,
    initialAttachments: Promise<void> | null = null,
    initialAttachmentsSettled = false,
    replicaSyncStartQueued = false,
    closing = false;
  const initialAttachPriority: string | null = null,
    prioritizeInitialAttachment: (repoId: string) => void = () => {};
  const standbyCandidateAnnouncer = createStandbyCandidateAnnouncer({
    userRoot: input.userRoot,
    daemonId: input.daemonId,
    getFleetCenter: () => fleetCenter,
    oidc,
  });
  const readPendingBootstrapTargets = (): readonly string[] => {
    const markerPath = path.join(input.userRoot, "rbac", ".oidc-bootstrap-pending");
    if (!existsSync(markerPath)) return [];
    const target = readFileSync(markerPath, "utf8").trim();
    return [target];
  };
  const identityReadiness = createIdentityReadinessController({
    requireIdentityReady: input.requireIdentityReady,
    hasConfiguredIdentity: () => {
      const mode = readProviderMode(input.userRoot);
      return mode === "managed" || (mode === "external" && oidc.centerConfigured());
    },
    ensureRbacResumed,
    checkOidcStatus: (loginTarget) => oidc.status(loginTarget),
    checkOidcCenter: (rejectedAccessToken) => oidc.center(rejectedAccessToken),
    isClosing: () => closing,
    initialPendingTargets: readPendingBootstrapTargets(),
    readyReverifyIntervalMs: input.identityReadyReverifyIntervalMs,
    recordDiagnostics: (error) => {
      input.recordLifecycle?.({ event: "diagnostics", service: "identity-readiness", error });
    },
  });
  const replicaSyncTasks = new Set<Promise<void>>();
  const warmingMessage = (repoId: string): string => {
    const status = warming.get(repoId),
      attach = status?.attach;
    if (attach?.phase === "catching-up" && attach.applied !== null && attach.total !== null)
      return `Repository ${repoId} is still warming; waiting for projection catch-up (${attach.applied}/${attach.total} events applied).`;
    return `Repository ${repoId} is still warming; waiting for ${attach?.phase ?? "background attachment"} to complete.`;
  };
  const markWarming = (repoId: string, status: RepoCellStatus): void => {
    warming.set(repoId, status);
    if (!warmingSettlements.has(repoId)) warmingSettlements.set(repoId, makeWarmingSettlement());
  };
  const settleWarming = (repoId: string): void => {
    warming.delete(repoId);
    const settlement = warmingSettlements.get(repoId);
    warmingSettlements.delete(repoId);
    settlement?.resolve();
  };
  const latchUnavailable = (repoId: string, status: RepoCellStatus): void => {
    settleWarming(repoId);
    unavailable.set(repoId, status);
    const probe = makeRecoveryProbe(latchReprobeThrottleMs);
    probe.latch();
    unavailableProbes.set(repoId, probe);
  };
  for (const repo of initialRegistry.invalidRepos)
    if (repo.state !== "disabled") latchUnavailable(invalidRepoId(repo), invalidRegistryStatus(repo));
  const repos = initialRegistry.repos.filter(
    (
      repo,
    ): repo is typeof repo & {
      readonly canonicalRoot: string;
      readonly authoredBranch: string | null;
    } => repo.state === "enabled" && repo.mode !== "remote-proxy" && repo.canonicalRoot !== null,
  );
  for (const repo of repos) markWarming(repo.repoId, warmingStatus(repo));
  const extracted: DaemonHostRegistryContext = {
    cells,
    input,
    closeSignal: closeController.signal,
    settleWarming,
    unavailable,
    openings,
    performOpenRegistered,
    raceAttachBudget,
    attachTimeoutMs,
    attachBudgetError,
    openCell,
    writerEpochFence,
    runtimePorts,
    decisionPointExecutorFor,
    runtimeDaemonRoute,
    fleetCursorSecret: () =>
      resolveFleetCursorSecret(
        readFleetCenterConfig(input.userRoot, input.daemonId)?.stateRoot ?? path.join(input.userRoot, "fleet"),
      ),
    sessionCenter,
    authorizationCenter,
    identitySession,
    scheduleScheduler,
    onAutoClaimTrigger: (reason, releasedTask) => {
      void autoClaimLoop.trigger(reason, releasedTask).catch((error: unknown) => {
        process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
          code: "NODE_AUTO_CLAIM_SCAN_FAILED",
        });
      });
      void autoDispatchLoop.trigger(reason).catch((error: unknown) => {
        process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
          code: "NODE_AUTO_DISPATCH_SCAN_FAILED",
        });
      });
    },
    forwardRuntime,
    invalidRepoId,
    closeCell,
    watermarkReadCache,
    unavailableProbes,
    warming,
    latchUnavailable,
    invalidRegistryStatus,
    pruneMissingRoot,
    markWarming,
    warmingStatus,
    publishRepoStatus,
    openRegistered,
    unavailableStatus,
    waitForWarming,
    now,
    warmingSettlements,
    startInitialAttachments,
    initialAttachPriority,
    prioritizeInitialAttachment,
    get initialAttachments() {
      return initialAttachments;
    },
    set initialAttachments(value) {
      initialAttachments = value;
    },
    attachInitial,
    repos,
    get closing() {
      return closing;
    },
    set closing(value) {
      closing = value;
    },
    admitHostMode,
    hostCodedError,
    get point() {
      return point;
    },
    code,
    daemonErrorMessage,
    diagnosticForError,
    controls,
    get latestControl() {
      return latestControl;
    },
    set latestControl(value) {
      latestControl = value;
    },
  };

  const attach = async (rootDir: string, repoId: string, mode?: DaemonRepoMode) => {
    const root = canonicalRoot(rootDir),
      id = workspaceId(repoId);
    enforceRepoStorageBackend({
      requiredBackend: requiredStorageBackend,
      repoId: id,
      mode,
      storage: input.storage?.[id],
      hostCodedError,
    });
    const registered = registerDaemonRepo(
      {
        canonicalRoot: root,
        repoId,
        mode,
        userRoot: input.userRoot,
        createConvenienceLinks: false,
      },
      ledgerRepoMode(input.userRoot, input.daemonId, mode),
    );
    const loaded = cells.get(repoId);
    if (loaded && loaded.status().mode !== registered.repo.mode) await closeCell(repoId);
    if (registered.repo.canonicalRoot === null)
      throw hostCodedError(
        "registry_repo_invalid",
        `Workspace repository ${repoId} has no authored branch or canonical root.`,
      );
    const registeredRoot = canonicalRoot(registered.repo.canonicalRoot);
    if (!cells.has(repoId))
      try {
        markWarming(
          repoId,
          warmingStatus({
            ...registered.repo,
            repoId: id,
            canonicalRoot: registeredRoot,
          }),
        );
        await openRegistered({
          ...registered.repo,
          repoId: id,
          canonicalRoot: registeredRoot,
          authoredBranch: registered.repo.authoredBranch,
        });
      } catch (error) {
        consumeKnownError(error);
        latchUnavailable(repoId, unavailableStatus(repoId, registeredRoot, registered.repo.mode, error));
      }
    startReplicaSyncs();
    restoreResidentCeos({ repoId: id });
    return registered;
  };
  const point = () => ({
    daemonId: input.daemonId,
    pid: process.pid,
    startedAt,
  });
  const home = async (auth: DaemonAuthenticationContext) => {
    localOnly(auth);
    return readHomeOverview({ context: hostContext, auth });
  };
  const system = (auth: DaemonAuthenticationContext): JsonObject => {
    const autoClaim = readNodeAutoClaimPolicy(input.userRoot);
    return buildDaemonSystemStatus({
      userRoot: input.userRoot,
      auth,
      endpoint: input.endpoint,
      startedAt,
      point,
      latestControl,
      cells,
      warming,
      unavailable,
      nodeAutoClaim: {
        enabled: autoClaim.policy.enabled,
        configuration: autoClaim.diagnostic,
        maxConcurrent: autoClaim.policy.maxConcurrent,
        allowedAgentIds: [...autoClaim.policy.allowedAgentIds],
        recent: readNodeAutoClaimDiagnostics(input.userRoot).slice(-10) as unknown as JsonObject[],
      },
    });
  };
  const accessAdminRef: { current: AccessAdminService | null } = { current: null };
  const relocationJournal = managedRbacReceiptJournal(input.userRoot);
  const managedRbac =
    input.managedRbac ??
    createIdentityManagement(input.userRoot, {
      protectedListenerPaths: () => readFleetCenterCertificatePaths(input.userRoot),
      restoreAccessAdminJournal: (value) => restoreManagedRbacAccessJournal(value, relocationJournal),
      ...(input.recordLifecycle ? { recordLifecycle: input.recordLifecycle } : {}),
    });
  const hostContext: DaemonHostApiContext = {
    remoteProxy,
    cells,
    unavailable,
    input,
    runtimePorts,
    decisionPointExecutorFor,
    failedConfigureVerify,
    hostCodedError,
    binding: hostBinding,
    authorizationCenter,
    identitySession,
    triggerCenterReviewFallback,
    sessionCenter,
    oidc,
    ensureRbacResumed,
    loginListenerCertificate: () => managedRbac.loginListenerCertificate(),
    get accessAdmin() {
      return accessAdminRef.current!;
    },
    writerEpochFence,
    writerEpochLease,
    writerEpochHighWatermark,
    retireWriterEpoch,
    resetWriterEpochHandle,
    closeDaemonWriterEpoch,
    attach,
    localOnly,
    settleWarming,
    markWarming,
    warmingStatus,
    latchUnavailable,
    unavailableStatus,
    openCell,
    closeCell,
    watermarkReadCache,
    publicRegistryRepo,
    admitHostMode,
    rejectHostAction,
    attemptHostRecovery,
    warming,
    warmingMessage,
    code,
    daemonErrorMessage,
    diagnosticForError,
    requiredCell,
    rejectPresetRun,
    recoverableRunId,
    requireHostMode,
    get fleetCenter() {
      return fleetCenter;
    },
    set fleetCenter(value) {
      fleetCenter = value;
      if (value !== null) fleetCenterRestoreFailed = false;
    },
    edgeRuntimeOwners,
    fleetVersionWarnings,
    edgeAutoUpgradeStatus: () => edgeAutoUpgradeService.loop.snapshot(),
    runtimeRecoveryWatch,
    runtimeDaemonRoute,
    scheduleScheduler,
    onAutoClaimTrigger: extracted.onAutoClaimTrigger,
    forwardRuntime,
    migrateEdgeWorkspace,
    instances,
    decisionProviders,
    requiredText,
    point,
    controls,
    get latestControl() {
      return latestControl;
    },
    set latestControl(value) {
      latestControl = value;
    },
    refreshRegistry,
    openings,
    replicaSyncTasks,
    replicaSyncControllers,
    startReplicaSyncs: () => startReplicaSyncs(),
    startReplicaSyncsFor: (repoId) => startReplicaSyncs(repoId),
    withReplicaSyncFence,
    repointStreamHooks: replicaTransitions.repointStreamHooks,
    edgeSyncConfigFence: replicaTransitions.edgeSyncConfigFence,
    settleControl,
    buildObserver,
    startInitialAttachments,
    initialAttachmentsSettled: () =>
      initialAttachmentsSettled || (repos.length === 0 && warming.size === 0 && openings.size === 0),
    fleetCenterRestoreFailed: () => fleetCenterRestoreFailed,
    sortedRepoIds,
    publishRepoStatus,
    identityReadiness: identityReadiness.currentState,
    waitForWarming,
    closeSignal: closeController.signal,
    get closing() {
      return closing;
    },
    set closing(value) {
      closing = value;
    },
    get initialAttachments() {
      return initialAttachments;
    },
    get host() {
      return host;
    },
    system,
    home,
    now,
    startedAt,
  };
  const accessAdmin = new AccessAdminService(oidc, input.userRoot, {
    daemonId: input.daemonId,
    nodeRetirement: createNodeRetirement({
      storage: input.storage,
      stateRoot: () =>
        readFleetCenterConfig(input.userRoot, input.daemonId)?.stateRoot ?? path.join(input.userRoot, "fleet"),
      center: () => hostContext.fleetCenter,
      repositories: () =>
        [...cells.values()]
          .map((cell) => cell.status())
          .concat([...warming.values(), ...unavailable.values()])
          .filter((repo) => repo.mode !== "remote-proxy"),
    }),
    ...(input.sshTunnels ? { sshTunnels: input.sshTunnels } : {}),
    ...(input.edgeJoins ? { edgeJoins: input.edgeJoins } : {}),
  });
  accessAdminRef.current = accessAdmin;
  const lifecycle = createDaemonHostLifecycleApi(hostContext);
  const { restoreResidentCeos, closeResidentCeos, ...runtimeApi } = createDaemonHostRuntimeApi(hostContext);
  void ensureRbacResumed().catch(consumeKnownError);
  identityReadiness.start();
  const edgeJoinProgress = createEdgeJoinProgressTap();
  const forwardEdgeAccessAdmin = (
    repoId: string,
    intent: Extract<ForwardingIntent, { kind: "operational-read" | "node-unregister" }>,
    auth: DaemonAuthenticationContext,
  ) =>
    forward({
      userRoot: input.userRoot,
      repoId,
      intent,
      auth: { transportKind: auth.transportKind, connectionSignal: auth.connectionSignal },
      oidc,
      signal: closeController.signal,
      runRuntime: (request, requestAuth) => host.fleet.edgeRuntime(request, requestAuth),
    });
  const host: DaemonHost = {
    skillEvalRunner: skillEvalProduction.runner,
    skillEval: skillEvalProduction.service,
    remoteProxy,
    configureNodeAutoClaim: async (value, auth) => {
      localOnly(auth);
      const policy: NodeAutoClaimPolicy = parseNodeAutoClaimPolicy(value),
        binding = await localSystemActionBinding(input.userRoot, "daemon-node-auto-claim", auth, () =>
          Promise.resolve(localDefaultBinding(auth)),
        ),
        authorizationDecision = await requireAuthorizedHostAction({
          kind: "daemon-node-auto-claim",
          binding,
          actionId: "daemon-node-auto-claim:configure",
          evaluatedAtCut: "node-auto-claim:local",
        });
      writeNodeAutoClaimPolicy(input.userRoot, policy);
      await autoClaimLoop.trigger("rpc-wake");
      return {
        ok: true,
        command: "daemon-auto-claim-configure",
        policy: policy as unknown as JsonObject,
        activation: "woken",
        authorizationDecision: authorizationDecision as unknown as JsonObject,
      };
    },
    configureEdgeAutoUpgrade: (request, auth) => edgeAutoUpgradeService.configure(request, auth),
    home,
    sessionCenter,
    readRepositoryMembers: async (repoId, auth) => {
      if (!auth.oidcPrincipal || auth.executionPrincipal)
        throw hostCodedError("authorization_denied", "The repository member directory requires a signed-in person.");
      return accessAdmin.readRepositoryMembers(repoId, auth.oidcPrincipal);
    },
    unregisterFleetNode: (request, actor, assertSourceOpen, retainReply) =>
      accessAdmin.unregisterFleetNode(request, actor, assertSourceOpen, retainReply),
    sessionPrincipal: async (auth, method, params) => {
      if (
        method === "daemon.rbac.manage" &&
        (params.mode === "external" || ["listener", "listener-set"].includes(String(params.operation)))
      )
        return undefined;
      if (
        isDaemonSocketOwner(auth) &&
        [
          "daemon.repo.register",
          "daemon.repo.update",
          "daemon.repo.unbind",
          "daemon.repo.backup",
          "daemon.repo.restoreDrill",
        ].includes(method)
      )
        return undefined;
      const repo =
          params.repo && typeof params.repo === "object" ? (params.repo as Record<string, unknown>) : undefined,
        payload =
          params.payload && typeof params.payload === "object"
            ? (params.payload as Record<string, unknown>)
            : undefined,
        methodContract = jsonRpcMethodContracts.find((entry) => entry.method === method),
        repoId =
          (typeof repo?.repoId === "string" ? repo.repoId : undefined) ??
          (typeof params.repoId === "string" ? params.repoId : undefined) ??
          (typeof payload?.repoId === "string" ? payload.repoId : undefined),
        requestedRoot = typeof params.rootDir === "string" ? canonicalRoot(params.rootDir, true) : undefined,
        registered = repoId
          ? readDaemonRegistry({ userRoot: input.userRoot }).repos.find(
              (row) => row.repoId === repoId && row.state === "enabled" && row.canonicalRoot !== null,
            )
          : undefined,
        rootDir = requestedRoot ?? registered?.canonicalRoot,
        edgeReplicaRead =
          registered?.mode === "remote-edge" &&
          payload?.action !== null &&
          typeof payload?.action === "object" &&
          typeof (payload.action as Record<string, unknown>).kind === "string" &&
          commandDescriptorForAction(String((payload.action as Record<string, unknown>).kind)).admission[
            "remote-edge"
          ] === "edge-replica";
      if (!rootDir && methodContract?.requiresRepo)
        throw hostCodedError("oidc_center_required", "Select a repository with a configured center before continuing.");
      if (!rootDir && !method.startsWith("daemon.skillEval.") && method !== "daemon.rbac.manage") return undefined;
      await ensureRbacResumed();
      if (!rootDir && !method.startsWith("daemon.skillEval.")) return undefined;
      const bound = await oidc.bind(auth, rootDir ?? undefined, edgeReplicaRead);
      if (edgeReplicaRead && bound.replicaReadDenied)
        throw hostCodedError("authorization_denied", "The current session does not authorize this replica read.");
      return bound.oidcPrincipal;
    },
    parkedWaitSignal: closeController.signal,
    ...createDaemonHostRepositoryApi(hostContext),
    ...runtimeApi,
    ...createDaemonHostControlApi(hostContext),
    ...lifecycle,
    manageRbac: (request, auth) => {
      localOnly(auth);
      return (async () => {
        if (request.operation === "edge-join-progress") {
          return { ok: true, command: "edge-join", ...edgeJoinProgress.read() };
        }
        const usesRegisteredAuthority =
            request.operation === "repository-members" ||
            (request.operation === "node-unregister" && request.repoId !== undefined),
          registeredRoot = () =>
            request.repoId
              ? (readDaemonRegistry({ userRoot: input.userRoot }).repos.find(
                  (repo) => repo.repoId === request.repoId && (!usesRegisteredAuthority || repo.state === "enabled"),
                )?.canonicalRoot ?? undefined)
              : undefined,
          loginTarget = usesRegisteredAuthority
            ? registeredRoot()
            : (request.rootDir ?? request.workspaceRoot ?? registeredRoot()),
          requireLoginTarget = () => {
            if (!loginTarget)
              throw hostCodedError("oidc_center_required", "Select a repository root to choose its identity center.");
            return loginTarget;
          };
        if (request.operation === "edge-join-create" && request.joinMode === "member-device" && loginTarget) {
          const edge = request.repoId
            ? readFleetEdgeConfig(input.userRoot, request.repoId)
            : readFleetEdgeConfigForRoot(input.userRoot, loginTarget);
          if (edge) {
            return {
              ...(await createFleetMemberDeviceLink(
                {
                  hostname: edge.host,
                  port: edge.port,
                  ca: readFileSync(
                    path.isAbsolute(edge.caPath)
                      ? edge.caPath
                      : path.resolve(fleetEdgeConfigDir(input.userRoot, edge.repoId), edge.caPath),
                  ),
                  ...(edge.servername ? { servername: edge.servername } : {}),
                  ...(edge.spkiSha256 ? { spkiSha256: edge.spkiSha256 } : {}),
                  ...(edge.spkiPinOnly ? { spkiPinOnly: true } : {}),
                  nodeId: edge.nodeId,
                  credential: edge.credential,
                  repoId: edge.repoId,
                  readAccessToken: async () => resolveBoundAccessToken(await oidc.bind(auth, loginTarget)),
                },
                (request.repoIds ?? []) as readonly string[],
              )),
            };
          }
        }
        if (request.operation === "edge-join") {
          await requireAuthorizedFleetAction({
            kind: "rbac-bootstrap",
            userRoot: input.userRoot,
            auth,
            actionId: "rbac-bootstrap:edge-join",
            evaluatedAtCut: "daemon-rbac:current",
          });
          return startFleetEdgeJoin(request, {
            session: async (rootDir) => {
              const bound = await oidc.bind(auth, rootDir);
              if (bound.sessionUnavailable) throw bound.sessionUnavailable;
              const principal = bound.oidcPrincipal;
              if (!principal) return undefined;
              const session = authoritySessionFor({
                accessToken: principal.accessToken,
                authority: principal.authority,
              });
              return { accessToken: session.accessToken, authority: session };
            },
            beginLogin: (authority, rootDir) => oidc.beginDevice(rootDir, authority),
            register: (rootDir, repoId) => host.admin({ kind: "register", rootDir, repoId, mode: "remote-edge" }, auth),
            sync: (payload) => host.fleet.edgeSync(payload, auth),
            userRoot: input.userRoot,
            onProgress: edgeJoinProgress.record,
          });
        }
        if (
          request.mode === "external" ||
          (request.mode === "managed" && request.operation !== "listener" && request.operation !== "listener-set")
        ) {
          const target = requireLoginTarget();
          return oidc
            .configureAuthority(() => managedRbac.run(request), target)
            .then(
              (outcome) => identityReadiness.observeConfigured(outcome, target),
              identityReadiness.observeConfigureFailure,
            );
        }
        if (request.repoId && !loginTarget)
          throw hostCodedError("repo_namespace_unknown", "Select a registered repository for login.");
        if (usesRegisteredAuthority && request.repoId) {
          if (auth.executionPrincipal || auth.executionCredential)
            throw hostCodedError("authorization_denied", "This access operation requires a signed-in person.");
          const { nodeId, confirm, expectedVersion, force, operationId } = request;
          const result = await forwardEdgeAccessAdmin(
            request.repoId,
            request.operation === "node-unregister"
              ? {
                  kind: "node-unregister",
                  inputs: {
                    nodeId,
                    confirm: confirm === true,
                    force: force === true,
                    ...(expectedVersion ? { expectedVersion } : {}),
                    ...(operationId ? { operationId } : {}),
                  },
                }
              : { kind: "operational-read", method: "repo.access.members.read", inputs: {} },
            auth,
          );
          if (result !== null) return result;
        }
        if (request.operation === "listener" && loginTarget) {
          const edge = request.repoId
            ? readFleetEdgeConfig(input.userRoot, request.repoId)
            : readFleetEdgeConfigForRoot(input.userRoot, loginTarget);
          if (edge?.loginUrl && edge.loginCertificate) {
            const target = new URL(edge.loginUrl),
              browser = new URL(edge.loginBrowserUrl ?? edge.loginUrl);
            return {
              ok: true,
              command: "rbac-listener",
              listener: {
                address: target.hostname,
                hostname: browser.hostname,
                port: Number(browser.port || 443),
                certificate: edge.loginCertificate,
                ...(target.origin === browser.origin ? {} : { targetUrl: target.toString() }),
              },
              version: "fleet-edge-login",
            };
          }
        }
        if (
          (request.operation === "health" || request.operation === "bootstrap-status") &&
          loginTarget &&
          (request.repoId
            ? readFleetEdgeConfig(input.userRoot, request.repoId)
            : readFleetEdgeConfigForRoot(input.userRoot, loginTarget))
        )
          return oidc
            .bindingHealth(loginTarget)
            .then((health) => (request.operation === "bootstrap-status" ? { ...health, required: false } : health));
        if (request.operation === "login")
          return oidc.beginDevice(
            loginTarget,
            request.loginUrl && request.loginRealm && request.loginClientId
              ? {
                  url: request.loginUrl,
                  [AUTHORITY_REALM_FIELD]: request.loginRealm,
                  [AUTHORITY_CLIENT_ID_FIELD]: request.loginClientId,
                }
              : undefined,
          );
        if (request.operation === "login-poll") return oidc.pollDevice();
        if (request.operation === "login-begin") {
          if (!request.redirectUri) throw hostCodedError("oidc_redirect_required", "Login requires redirectUri.");
          return oidc.begin(request.redirectUri, loginTarget);
        }
        if (request.operation === "login-complete") {
          if (!request.code || !request.state)
            throw hostCodedError("oidc_callback_invalid", "Login completion requires code and state.");
          return oidc.complete(request.code, request.state);
        }
        if (request.operation === "device-approval") return oidc.deviceApproval(request.code ?? "", loginTarget);
        if (request.operation === "session") return oidc.status(loginTarget);
        if (request.operation === "logout") return oidc.logout(loginTarget);
        if (request.operation === "bootstrap-status") return oidc.bootstrapStatus();
        if (request.operation === "bootstrap-admin") {
          const required = [request.username, request.email, request.displayName, request.password, request.personId];
          if (required.some((value) => typeof value !== "string" || value.trim() === ""))
            throw hostCodedError("bootstrap_admin_invalid", "First administrator fields must be non-empty strings.");
          return oidc.bootstrapAdmin({
            username: request.username!,
            email: request.email!,
            displayName: request.displayName!,
            password: request.password!,
            personId: request.personId!,
          });
        }
        if (request.operation === "invite") {
          const required = [request.username, request.email, request.displayName, request.personId];
          if (required.some((value) => typeof value !== "string" || value.trim() === ""))
            throw hostCodedError("invite_invalid", "Invitation fields must be non-empty strings.");
          return oidc.invite(
            {
              username: request.username!,
              email: request.email!,
              displayName: request.displayName!,
              personId: request.personId!,
            },
            false,
            requireLoginTarget(),
          );
        }
        if ((accessAdminOperations as readonly string[]).includes(request.operation ?? "bootstrap")) {
          const accessAction =
            request.operation === "permission-request-create"
              ? "permission-request-create"
              : request.operation === "permission-request-withdraw"
                ? "permission-request-withdraw"
                : undefined;
          if (accessAction)
            await requireAuthorizedFleetAction({
              kind: accessAction,
              userRoot: input.userRoot,
              auth,
              actionId: `${accessAction}:${request.requestId ?? request.operationId ?? "request"}`,
              evaluatedAtCut: "authorization:current",
              ...(request.repoId ? { repoId: request.repoId } : {}),
            });
          return accessAdmin.run(
            { ...request, ...(loginTarget ? { rootDir: loginTarget } : {}) },
            auth.executionPrincipal?.personId,
          );
        }
        if (request.operation === "listener-set") {
          let ownerRecovery = false;
          return oidc.configureAuthority(() => managedRbac.run(request, ownerRecovery), loginTarget, {
            authorizeOwnerRecovery: async () => {
              const brokenListener =
                managedListenerProblem(input.userRoot) !== undefined &&
                !(
                  loginTarget &&
                  (request.repoId
                    ? readFleetEdgeConfig(input.userRoot, request.repoId)
                    : readFleetEdgeConfigForRoot(input.userRoot, loginTarget))
                );
              if (!brokenListener) return false;
              if (!isDaemonSocketOwner(auth))
                throw hostCodedError(
                  "authentication_required",
                  "Only the local daemon socket owner can repair a broken listener configuration.",
                );
              const binding = await localSystemActionBinding(input.userRoot, "rbac-bootstrap", auth, () =>
                Promise.resolve(localDefaultBinding(auth)),
              );
              await requireAuthorizedHostAction({
                kind: "rbac-bootstrap",
                binding,
                actionId: `rbac-bootstrap:${request.operation}`,
                evaluatedAtCut: "daemon-rbac:current",
              });
              ownerRecovery = true;
              return true;
            },
          });
        }
        if (request.operation === "relocation-export")
          request = { ...request, accessAdminJournal: relocationJournal.read() };
        return requireAuthorizedHostAction({
          kind: "rbac-bootstrap",
          binding: localSystemBinding(input.userRoot),
          actionId: `rbac-bootstrap:${request.operation ?? "bootstrap"}`,
          evaluatedAtCut: "daemon-rbac:current",
        })
          .then(() => managedRbac.run(request))
          .then(identityReadiness.observeConfigured, identityReadiness.observeConfigureFailure);
      })().then((result) => {
        const authenticated =
          (request.operation === "login-poll" ||
            request.operation === "login-complete" ||
            request.operation === "session") &&
          result !== null &&
          typeof result === "object" &&
          "authenticated" in result &&
          (result as { authenticated?: unknown }).authenticated === true;
        if (request.operation === "edge-join" || authenticated) {
          wakeFleetReplicaSync();
          restoreResidentCeos();
        }
        if (authenticated && (request.operation === "login-poll" || request.operation === "login-complete")) {
          autoDispatchSessionGuard.clearAll();
          extracted.onAutoClaimTrigger("oidc-login");
          void scheduleScheduler.refresh();
        }
        return result;
      });
    },
    close: async () => {
      closing = true;
      unregisterCenterRecovery();
      // Rollback publishes the stop and outcome through the center and waits for the
      // resident replica. Keep that stream alive until pending launches have drained.
      await Promise.all([...edgeRuntimeOwners.values()].map((runtime) => runtime.stopPendingSpawns()));
      closeController.abort(new Error("daemon closed"));
      // Run every teardown step even when one fails: a rejected step must not strand the rest of
      // the daemon's handles. The first failure still surfaces once teardown has completed.
      await runDaemonHostTeardown([
        ["auto-claim.close", () => autoClaimLoop.close()],
        ["edge-auto-upgrade.close", () => edgeAutoUpgradeService.loop.close()],
        ["auto-dispatch.close", () => autoDispatchLoop.close()],
        ["center-review-fallback.close", () => centerReviewLoop.close()],
        ["runtime-zombie-reaper.close", () => zombieReaper.close()],
        ["resident-ceo.close", () => closeResidentCeos()],
        ["runtime-auth-warmup.close", () => instanceStore.closeAuthWarmup()],
        ["runtime-discovery.close", () => discoveryRefresher.inFlight()?.catch(consumeKnownError) ?? Promise.resolve()],
        [
          "replica-sync.close",
          async () => {
            const tasks = [...replicaSyncControllers.values()].map(({ task }) => task);
            for (const { controller } of replicaSyncControllers.values()) controller.abort();
            replicaSyncControllers.clear();
            await autoRepointCoordinator.close();
            await Promise.allSettled(tasks);
            await Promise.allSettled(repoMirrorMaterializations.values());
            confirmedMirrorCuts.invalidate();
          },
        ],
        [
          "rbac-resume-and-access-admin.close",
          async () => {
            await waitRbacResumeInFlight();
            await accessAdmin.close();
          },
        ],
        ["managed-rbac.stop", () => managedRbac.stop()],
        ["fleet-center-restore-retry.close", () => fleetCenterRestoreRetry ?? Promise.resolve()],
        ["lifecycle.close", () => lifecycle.close()],
        ["fleet-mirror-workers.close", () => closeFleetMirrorMaterializationWorkers()],
        ["fleet-mirror-caches.close", async () => closeFleetMirrorCaches()],
        ["watermark-read-cache.clear", async () => watermarkReadCache.clear()],
      ]);
    },
  };
  const refreshRepoReplicaStatus = (repoId: string): void => {
    const cell = cells.get(repoId);
    if (cell?.refreshReplicaStatus) publishRepoStatus?.(repoId, cell.refreshReplicaStatus());
  };
  const autoRepointCoordinator = createFleetEdgeAutoRepointCoordinator({
    userRoot: input.userRoot,
    closeSignal: closeController.signal,
    isClosing: () => closing,
    withReplicaSyncFence,
    repointStreamHooks: replicaTransitions.repointStreamHooks,
    startReplicaSyncs: (repoId) => startReplicaSyncs(repoId),
    refreshEdgeReplicaStatus: refreshRepoReplicaStatus,
    onRepointCommitted: (repoId) => restoreResidentCeos({ repoId, resetEventCursor: true }),
    recordLifecycle: input.recordLifecycle,
  });
  const resolveEdgeRecoveryParams = (repoId: string) => {
    const repo = readDaemonRegistry({ userRoot: input.userRoot }).repos.find(
      (candidate) => candidate.repoId === repoId && candidate.state === "enabled" && candidate.mode === "remote-edge",
    );
    if (!repo?.canonicalRoot) return null;
    const config = readFleetEdgeConfig(input.userRoot, repoId, repo.canonicalRoot);
    if (!config || config.repoId !== repoId) return null;
    const rootDir = repo.canonicalRoot,
      viewRoot = path.isAbsolute(config.viewRoot) ? config.viewRoot : path.resolve(rootDir, config.viewRoot),
      { writerEpoch: _w, resumeOnly: _r, knownCenters: _k, ...latchConfig } = config,
      connectionKey = JSON.stringify([rootDir, latchConfig]),
      readAccessToken = createFleetReplicaAccessTokenReader({
        config,
        configDir: fleetEdgeConfigDir(input.userRoot, repoId),
        preferMachineToken: Boolean(config.resumeOnly),
        readUserAccessToken: async () =>
          resolveBoundAccessToken(await oidc.bind({ transportKind: "unix-socket" }, rootDir)),
      });
    return { config, rootDir, viewRoot, connectionKey, readAccessToken };
  };
  const unregisterCenterRecovery = registerFleetCenterRecoveryHooks(input.userRoot, {
    onCenterMoved: async (repoId, centerMoved) => {
      const resolved = resolveEdgeRecoveryParams(repoId);
      if (!resolved) return false;
      return autoRepointCoordinator.triggerFromReplicaStream({
        repoId,
        nodeId: resolved.config.nodeId,
        workspaceRoot: resolved.rootDir,
        viewRoot: resolved.viewRoot,
        connectionKey: resolved.connectionKey,
        centerMoved,
      });
    },
    onCenterUnreachable: async (repoId) => {
      const resolved = resolveEdgeRecoveryParams(repoId);
      if (!resolved) return false;
      return autoRepointCoordinator.triggerCandidateDiscovery({
        repoId,
        nodeId: resolved.config.nodeId,
        workspaceRoot: resolved.rootDir,
        viewRoot: resolved.viewRoot,
        readAccessToken: resolved.readAccessToken,
        ignoreCooldown: true,
      });
    },
  });
  const knownCenterRefreshAt = new Map<string, number>();
  const refreshKnownCentersFromCenter = (
    repoId: string,
    rootDir: string,
    viewRoot: string,
    config: NonNullable<ReturnType<typeof readFleetEdgeConfig>>,
    caPath: string,
    readAccessToken: ReturnType<typeof createFleetReplicaAccessTokenReader>,
    latchKey: string,
    minIntervalMs: number,
  ): void => {
    if (closing || closeController.signal.aborted || replicaSyncFences.has(repoId)) return;
    const nowMs = Date.now(),
      lastAt = knownCenterRefreshAt.get(repoId) ?? 0;
    if (minIntervalMs > 0 && nowMs - lastAt < minIntervalMs) return;
    knownCenterRefreshAt.set(repoId, nowMs);
    void readFleetRepositoryMetadataClient({
      hostname: config.host,
      port: config.port,
      ca: readFileSync(caPath),
      ...(config.servername ? { servername: config.servername } : {}),
      ...(config.spkiSha256 ? { spkiSha256: config.spkiSha256 } : {}),
      ...(config.spkiPinOnly ? { spkiPinOnly: true } : {}),
      nodeId: config.nodeId,
      credential: config.credential,
      repoId,
      actionKind: "repository-read",
      // Probe without a retry token-rejection callback so background candidate refresh never poisons the stream's token state.
      readAccessToken: (rejectedAccessToken) =>
        rejectedAccessToken !== undefined ? Promise.resolve(undefined) : readAccessToken(),
      timeoutMs: daemonProtocolFleetPolicy.defaultValue.client.reconnectMaxDelayMs,
      signal: closeController.signal,
    })
      .then((metadata) => {
        if (closing || closeController.signal.aborted || replicaSyncFences.has(repoId)) return;
        syncFleetEdgeKnownCenters({
          userRoot: input.userRoot,
          repoId,
          expectedHost: config.host,
          expectedPort: config.port,
          expectedSpkiSha256: config.spkiSha256,
          knownCenters: metadata.knownCenters,
        });
      })
      .catch((error: unknown) => consumeKnownError(error));
  };
  const setFleetVersionWarning = (repoId: string, warning: FleetVersionWarning | null): void => {
    if (warning === null) fleetVersionWarnings.delete(repoId);
    else fleetVersionWarnings.set(repoId, warning);
    void edgeAutoUpgradeService.loop.trigger("version-warning").catch(consumeKnownError);
  };
  const startReplicaSyncs = (admittedRepoId?: string): void => {
    if (closing) return;
    if (admittedRepoId) autoRepointCoordinator.clearLatch(admittedRepoId);
    if (initialAttachments && !initialAttachmentsSettled) {
      if (!replicaSyncStartQueued) {
        replicaSyncStartQueued = true;
        void initialAttachments.then(() => {
          replicaSyncStartQueued = false;
          if (closing) return;
          startReplicaSyncs();
        });
      }
      return;
    }
    const registered = readDaemonRegistry({ userRoot: input.userRoot }).repos,
      activeRemoteEdges = new Set<string>();
    for (const repo of registered) {
      if (repo.state !== "enabled" || repo.mode !== "remote-edge" || repo.canonicalRoot === null) continue;
      const rootDir = repo.canonicalRoot,
        stagedConfig = replicaTransitions.stagedConfigFor(repo.repoId),
        config = stagedConfig ?? readFleetEdgeConfig(input.userRoot, repo.repoId);
      if (!config || config.repoId !== repo.repoId) {
        if (!config) {
          const residue = fleetEdgeWorkspaceResidue(input.userRoot, repo.repoId, rootDir);
          if (residue) {
            input.recordLifecycle?.({
              event: "replica_sync_failed",
              repoId: repo.repoId,
              code: residue.code,
              error: residue.message,
            });
          }
        }
        setFleetVersionWarning(repo.repoId, null);
        edgeAutoUpgradeService.observeCenterBuild(repo.repoId, null);
        continue;
      }
      activeRemoteEdges.add(repo.repoId);
      if (replicaSyncFences.has(repo.repoId) && repo.repoId !== admittedRepoId) continue;
      // Recording the center epoch or refreshing standby candidates must not drop an active healthy stream.
      const {
        writerEpoch: _writerEpoch,
        resumeOnly: _resumeOnly,
        knownCenters: _knownCenters,
        trustAnchors: _trustAnchors,
        ...streamConfig
      } = config;
      const {
        writerEpoch: _latchEpoch,
        resumeOnly: _latchResumeOnly,
        knownCenters: _latchKnownCenters,
        ...latchConfig
      } = config;
      const running = replicaSyncControllers.get(repo.repoId),
        connection = JSON.stringify([rootDir, streamConfig]),
        latchKey = JSON.stringify([rootDir, latchConfig]);
      if (!stagedConfig && autoRepointCoordinator.isLatched(repo.repoId, latchKey)) continue;
      if (running?.config === connection) {
        if (admittedRepoId === repo.repoId) {
          const viewRoot = path.isAbsolute(config.viewRoot) ? config.viewRoot : path.resolve(rootDir, config.viewRoot);
          wakeFleetReplicaSync({ viewRoot, repoId: config.repoId, nodeId: config.nodeId });
        }
        continue;
      }
      setFleetVersionWarning(repo.repoId, null);
      edgeAutoUpgradeService.observeCenterBuild(repo.repoId, null);
      running?.controller.abort();
      const controller = new AbortController(),
        replicaSync = { controller, config: connection, task: Promise.resolve() };
      controller.signal.addEventListener("abort", () => confirmedMirrorCuts.invalidate(repo.repoId), { once: true });
      replicaSyncControllers.set(repo.repoId, replicaSync);
      standbyCandidateAnnouncer.announceIfReady(repo.repoId, rootDir);
      const viewRoot = path.isAbsolute(config.viewRoot) ? config.viewRoot : path.resolve(rootDir, config.viewRoot);
      const caPath = path.isAbsolute(config.caPath)
        ? config.caPath
        : path.resolve(fleetEdgeConfigDir(input.userRoot, repo.repoId), config.caPath);
      const readAccessToken = createFleetReplicaAccessTokenReader({
        config,
        configDir: fleetEdgeConfigDir(input.userRoot, repo.repoId),
        preferMachineToken: Boolean(config.resumeOnly || stagedConfig),
        readUserAccessToken: async () =>
          resolveBoundAccessToken(await oidc.bind({ transportKind: "unix-socket" }, rootDir)),
      });
      const refreshEdgeReplicaStatus = (): void => refreshRepoReplicaStatus(repo.repoId);
      const task = runFleetReplicaSync({
        daemonInstanceId,
        readAccessToken,
        hostname: config.host,
        port: config.port,
        ca: readFileSync(caPath),
        ...(config.servername ? { servername: config.servername } : {}),
        ...(config.spkiSha256 ? { spkiSha256: config.spkiSha256 } : {}),
        ...(config.spkiPinOnly ? { spkiPinOnly: true } : {}),
        resumeOnly: () => {
          const staged = replicaTransitions.stagedConfigFor(repo.repoId);
          return staged !== undefined
            ? staged.resumeOnly === true
            : readFleetEdgeConfig(input.userRoot, repo.repoId)?.resumeOnly;
        },
        stagedRepointProbe: () => replicaTransitions.stagedConfigFor(repo.repoId) !== undefined,
        nodeId: config.nodeId,
        credential: config.credential,
        repoId: config.repoId,
        runtimeInstances: runtimePorts.runtimeInstances,
        viewRoot,
        diskQuotaBytes: config.quotaBytes,
        signal: controller.signal,
        shutdownSignal: closeController.signal,
        onCenterBuildCommit: (commit) => edgeAutoUpgradeService.observeCenterBuild(repo.repoId, commit),
        onVersionWarning: (warning) => setFleetVersionWarning(repo.repoId, warning),
        onRevoked: () => {
          confirmedMirrorCuts.invalidate(repo.repoId);
          revokeFleetMirrorTree(rootDir);
          refreshEdgeReplicaStatus();
        },
        onReplicaHealthChange: () => {
          refreshEdgeReplicaStatus();
        },
        onConfirmed: async (changedPaths, signal, meta) => {
          refreshEdgeReplicaStatus();
          await runReplicaConfirmedRound({
            progress: meta?.progress,
            materialize: async () => {
              const latched = runtimeRecoveryWatch.confirmFailure(config.repoId),
                latchedMirrorFailure =
                  latched !== null && (latched.stage === undefined || latched.stage === "materialize") ? latched : null;
              if (latchedMirrorFailure !== null && changedPaths !== undefined && changedPaths.length === 0) {
                const previousFingerprint = runtimeRecoveryWatch.confirmDirtyFingerprint(config.repoId);
                if (
                  latchedMirrorFailure.dirtyPaths.length === 0 ||
                  mirrorPathsFingerprint(rootDir, latchedMirrorFailure.dirtyPaths) === previousFingerprint
                )
                  throw new FleetMirrorError(
                    latchedMirrorFailure.code,
                    latchedMirrorFailure.message,
                    latchedMirrorFailure.dirtyPaths,
                  );
              }
              const cutTarget = { repoId: config.repoId, viewRoot, workspaceRoot: rootDir, viewId: config.nodeId };
              if (
                latchedMirrorFailure === null &&
                confirmedMirrorCuts.matchesCut({ ...cutTarget, changedPaths, samePosition: meta?.samePosition })
              )
                return;
              const beforeSnapshot = confirmedMirrorCuts.snapshot(cutTarget),
                effectivePaths =
                  latchedMirrorFailure !== null && changedPaths !== undefined && changedPaths.length === 0
                    ? latchedMirrorFailure.dirtyPaths.length > 0
                      ? latchedMirrorFailure.dirtyPaths
                      : undefined
                    : changedPaths,
                materializing = applyFleetMirrorCutInWorker({
                  viewRoot,
                  repoId: config.repoId,
                  workspaceRoot: rootDir,
                  viewId: config.nodeId,
                  changedPaths: effectivePaths,
                }),
                previousMaterialization = repoMirrorMaterializations.get(repo.repoId),
                materializingDone = Promise.allSettled([previousMaterialization, materializing]).then(() => undefined);
              repoMirrorMaterializations.set(repo.repoId, materializingDone);
              const materialized = await materializing.catch((error) => {
                confirmedMirrorCuts.invalidate(config.repoId);
                throw error;
              });
              if (materialized.degradedSymbolicLinks?.length)
                input.recordLifecycle?.({
                  event: "diagnostics",
                  repoId: repo.repoId,
                  code: "symlink_eperm_pointer_fallback",
                  reason: `Materialized ${materialized.degradedSymbolicLinks.length} canonical symbolic link(s) as regular pointer file(s) after Windows EPERM: ${materialized.degradedSymbolicLinks.map((entry) => entry.path).join(", ")}`,
                });
              if (materialized.outcome === "pull_blocked") {
                confirmedMirrorCuts.invalidate(config.repoId);
                throw pullBlockedMirrorError(materialized);
              }
              confirmedMirrorCuts.recordApplied(
                config.repoId,
                beforeSnapshot,
                confirmedMirrorCuts.snapshot(cutTarget),
                materialized,
              );
            },
            observeConfirm: (failure) =>
              runtimeRecoveryWatch.observeConfirm(
                config.repoId,
                failure,
                now(),
                failure !== null && failure !== "unchanged"
                  ? mirrorPathsFingerprint(rootDir, failure.dirtyPaths)
                  : null,
              ),
            reconcile: async () => {
              const result = await forwardRuntime({
                repoId: repo.repoId,
                method: "repo.agentRuntime.overview",
                action: {},
                auth: { transportKind: "unix-socket", ...(signal ? { connectionSignal: signal } : {}) },
                operation: "reconcile",
              });
              if (!result)
                throw hostCodedError("fleet_edge_config_invalid", `Remote-edge ${repo.repoId} is unavailable.`);
            },
            observeRecovery: (failures) => runtimeRecoveryWatch.observe(config.repoId, failures, now()),
            triggers:
              meta?.heartbeatOnly === true
                ? []
                : [
                    () => scheduleScheduler.refresh(repo.repoId, { preserveRejections: true }),
                    () => {
                      extracted.onAutoClaimTrigger("replica-confirmed");
                      return Promise.resolve();
                    },
                  ],
          });
          refreshEdgeReplicaStatus();
          standbyCandidateAnnouncer.announceIfReady(repo.repoId, rootDir);
          if (!stagedConfig) {
            refreshKnownCentersFromCenter(
              repo.repoId,
              rootDir,
              viewRoot,
              config,
              caPath,
              readAccessToken,
              latchKey,
              15_000,
            );
          }
        },
        onConfirmedFailure: (error) => {
          refreshEdgeReplicaStatus();
          if (!runtimeRecoveryWatch.noteConfirmFailure(config.repoId, error)) return;
          const failureCode = runtimeErrorCode(error);
          input.recordLifecycle?.({
            event: "replica_confirm_failed",
            repoId: repo.repoId,
            ...(failureCode ? { code: failureCode } : {}),
            error: error instanceof Error ? error.message : String(error),
          });
        },
        onFailure: (error) => {
          readAccessToken.onCenterError(error);
          refreshEdgeReplicaStatus();
          input.recordLifecycle?.({
            event: "replica_sync_failed",
            repoId: repo.repoId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
        onCenterMoved: autoRepointCoordinator.onCenterMovedFor(repo.repoId, config.nodeId, rootDir, viewRoot, latchKey),
        onCenterUnreachable: autoRepointCoordinator.onCenterUnreachableFor(
          repo.repoId,
          config.nodeId,
          rootDir,
          viewRoot,
          readAccessToken,
        ),
      });
      replicaSync.task = task;
      replicaSyncTasks.add(task);
      void task.then(
        () => replicaSyncTasks.delete(task),
        () => replicaSyncTasks.delete(task),
      );
    }
    for (const [repoId, { controller }] of replicaSyncControllers) {
      if (activeRemoteEdges.has(repoId)) continue;
      controller.abort();
      replicaSyncControllers.delete(repoId);
      standbyCandidateAnnouncer.clear(repoId);
      knownCenterRefreshAt.set(repoId, 0);
      autoRepointCoordinator.clearLatch(repoId);
      setFleetVersionWarning(repoId, null);
      edgeAutoUpgradeService.observeCenterBuild(repoId, null);
      runtimeRecoveryWatch.observeConfirm(repoId, null, now());
    }
  };
  fleetHostRef.current = host;
  const announceStandbyIfReady = (repoId: string, rootDir: string) =>
    standbyCandidateAnnouncer.announceIfReady(repoId, rootDir);
  const restoredCenter = await restoreSavedFleetCenter(hostContext, announceStandbyIfReady);
  if (restoredCenter.restoreFailed) fleetCenterRestoreFailed = true;
  if (restoredCenter.retryable) {
    fleetCenterRestoreRetry = startSavedFleetCenterRestoreRetry({
      hostContext,
      announceStandbyIfReady,
      signal: closeController.signal,
    });
  }
  if (input.runtimeAuthWarmup === true) void instanceStore.warmAuthReadiness(closeController.signal);
  return host;
  async function closeCell(repoId: string): Promise<void> {
    return closeCellImpl(extracted, repoId);
  }
  function pruneMissingRoot(repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly registeredAt: string;
  }): boolean {
    return pruneMissingRootImpl(extracted, repo);
  }
  function openRegistered(
    repo: Parameters<typeof openRegisteredImpl>[1],
    progress?: Parameters<typeof openRegisteredImpl>[2],
  ): Promise<void> {
    return openRegisteredImpl(extracted, repo, progress);
  }
  function raceAttachBudget(
    opening: Promise<void>,
    repoId: string,
    rootDir: string,
    progress?: Parameters<typeof raceAttachBudgetImpl>[4],
  ): Promise<void> {
    return raceAttachBudgetImpl(extracted, opening, repoId, rootDir, progress);
  }
  function performOpenRegistered(
    repo: Parameters<typeof performOpenRegisteredImpl>[1],
    progress?: Parameters<typeof performOpenRegisteredImpl>[2],
  ): Promise<void> {
    return performOpenRegisteredImpl(extracted, repo, progress);
  }
  async function refreshRegistry(): Promise<void> {
    await refreshRegistryImpl(extracted);
    if (!closing) {
      startReplicaSyncs();
      restoreResidentCeos();
    }
  }
  function attemptHostRecovery(repoId: string): Promise<void> {
    const hadCell = cells.has(repoId);
    return attemptHostRecoveryImpl(extracted, repoId).then(() => {
      if (!closing && !hadCell && cells.has(repoId)) restoreResidentCeos({ repoId });
    });
  }
  function waitForWarming(repoId: string): Promise<void> {
    return waitForWarmingImpl(extracted, repoId);
  }
  function startInitialAttachments(): Promise<void> {
    return startInitialAttachmentsImpl(extracted).then(() => {
      initialAttachmentsSettled = true;
      if (closing) return;
      startReplicaSyncs();
      restoreResidentCeos();
      return scheduleScheduler.start();
    });
  }
  function attachInitial(): Promise<void> {
    return attachInitialImpl(extracted);
  }
  function admitHostMode(
    repoId: string,
    command: CommandTopology,
    auth: DaemonAuthenticationContext,
  ): RepoModeAdmission {
    return admitHostModeImpl(extracted, repoId, command, auth);
  }
  function requireHostMode(repoId: string, command: CommandTopology, auth: DaemonAuthenticationContext): void {
    return requireHostModeImpl(extracted, repoId, command, auth);
  }
  function settleControl(pending: DaemonControlReceipt, ok: boolean, error?: unknown): void {
    return settleControlImpl(extracted, pending, ok, error);
  }
}
