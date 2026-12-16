import { ledgerRepoMode } from "./fleet-center-config.ts";
import { readActiveDispatchLifecycle } from "./runtime-dispatch-admission.ts";
import { forward } from "./fleet/forwarding-port.ts";
import { forwardingIntentForAction } from "./fleet/forwarding-intent.ts";
import {
  materializeFleetEdgeDocuments,
  readPreviousFleetNodeMaterializationPolicy,
  reconcileFleetNodeMaterialization,
} from "./fleet-edge-materialization.ts";
import { runFleetEdgeTaskPush } from "./fleet-edge-task-push.ts";
import { runFleetEdgeRepositoryRead } from "./fleet-edge-task.ts";
import { runEdgeAgentScopeAction } from "./edge-agent-scope-adapter.ts";
import { runEdgeLocalKbAction } from "./kb-action.ts";
import { runHostKbPublishAction } from "./kb-publish-action.ts";
import { edgeReplicaDoctor } from "./edge-replica-doctor.ts";
import { openGuiCatalog } from "./gui-catalog.ts";
import { compareFleetBackupActionWithLocalSettings } from "./settings-action-runtime.ts";
import type { RepositoryReadFrame } from "./protocol/repository-read-frame.ts";
/** @daemon-transport-authority Daemon ingress filtering and repository dispatch. */
import { repositoryReadDescriptor } from "./repository-read-contract.ts";
import { readFleetOverviewFromHost, type FleetOverviewResult } from "./fleet/fleet-overview-read.ts";
import { projectReadOnlyFleetOverview } from "./read-only-status-projection.ts";
import { readClaimableTasks } from "./task-claimable-read.ts";
import { createAutoPollCache } from "./node-auto-dispatch.ts";
import {
  claimPollExpiry,
  type AutoClaimAssignments,
  type NodeAutoClaimCandidate,
  type NodeAutoClaimPoll,
} from "./node-auto-claim.ts";
import { selectAutoClaimCandidateTaskIds } from "./node-auto-claim-basis.ts";
import {
  deviceSpendLimitFromSettings,
  hasDeviceSpendLimit,
} from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";
import { readEntityAssignmentDirectory } from "./entity-assignment-directory.ts";
import { parseAssignmentExpiry, type TaskClaimScope } from "@harness-anything/kernel";
import { doctorBuildDrift, fleetVersionDoctorCheck, type DoctorCheck } from "./repo-cell-doctor.ts";
import { decisionProviderDoctorCheck } from "./decision-provider-doctor.ts";
import { hostedCredentialDoctorCheck } from "./hosting-credential-readiness.ts";
import { windowsDefenderDoctorCheck } from "./windows-defender-preflight.ts";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  centerMovedError,
  enforceRepoStorageBackend,
  readCenterMigrating,
  registerDaemonRepo,
  resolveRequiredStorageBackend,
} from "@harness-anything/storage";
import { extractCenterMoved } from "./daemon-host-errors.ts";
import {
  readDaemonRegistry,
  getExecutableEntityAction,
  registerDaemonConnection,
  removeDaemonConnection,
  resolveHarnessLayout,
  unbindDaemonRepo,
  updateDaemonConnection,
  updateDaemonRepo,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import {
  compileRepoRepositoryScaffold,
  compileRepoTaskPackage,
  presetUserRoot,
  recoverPresetRunStatus,
} from "@harness-anything/preset";
import { repoReadCommandTopology } from "@harness-anything/preset/internal/preset-command-contract";
import type { DaemonHost } from "./daemon-host-types.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  type DaemonGuiReadResultMap,
  type DaemonGuiRpcReadMethod,
} from "./protocol/daemon-protocol.contract.ts";
import { hostCodedError } from "./daemon-host-errors.ts";
import { parseDaemonReadResult } from "./protocol/daemon-result-validation.ts";
import { withLocalDispatchStreamEvidence } from "./dispatch-activity-read.ts";
import { isJsonObject } from "./protocol/json-rpc-types.ts";
import { seedBuiltinSchedules } from "./schedule-builtin-executor.ts";
import { resolveRepoBootstrap, type RepoBootstrapReceipt } from "./repo-bootstrap.ts";
import {
  type RepoCell,
  type RepoCellBinding,
  type RepoCellReadMethod,
  type RepoTaskAction,
} from "./repo-cell-types.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import { localDefaultBinding, localSystemActionBinding } from "./daemon-host-binding.ts";
import {
  authorizeTaskScopedRepositoryRead,
  prepareBatchTaskAncestorReader,
  requireAuthorizedFleetAction,
  requireAuthorizedHostAction,
  resolveTaskReadTargetFromAction,
  resolveTaskReadTargetFromMethod,
} from "./host-action-authorization.ts";
import type { TaskAncestorAuthorizationMetadata } from "./repo-cell-authorization.ts";
import { entityActionCommandTopology } from "./repo-mode.ts";
import { resolveVerticalKindCommandAction } from "@harness-anything/application/commands";
import { cachePurgePreservedPaths, purgeRepoCache } from "./repo-cache-purge.ts";
import { backupReceipt } from "./offline-storage.ts";
import {
  backupRepo,
  drillRepoBackup,
  removeRepoHarnessData,
  validateBackupDestination,
  validateRepoAllPurge,
} from "./repo-all-purge.ts";
import { removeFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { readPolicyMetadata } from "@harness-anything/application/queries";
import { renderReplicaConfirmFailure, renderStuckRuntimeRecoveries } from "./runtime-recovery-watch.ts";
import { resolveReviewRoutingBinding } from "./review-routing-node-resolution.ts";
import {
  deriveWatermarkPrincipalScopeKey,
  isWatermarkCachedReadMethod,
  observeRepoStatusForWatermarkCache,
  readThroughWatermarkCache,
} from "./watermark-read-cache.ts";

function isRepoCellReadMethod(method: DaemonGuiRpcReadMethod): method is RepoCellReadMethod {
  return (
    method !== "repo.tasks.claimable" &&
    method !== "repo.tasks.assignmentDirectory" &&
    method !== "daemon.gui.system.read" &&
    method !== "daemon.gui.home.read" &&
    method !== "daemon.gui.control.receipt" &&
    method !== "observe.tail" &&
    method !== "repo.fleet.overview.read" &&
    method !== "repo.policy.metadata.read" &&
    method !== "repo.gui.catalog.snapshot" &&
    method !== "repo.gui.catalog.preset.read" &&
    method !== "repo.terminal.sessions.list"
  );
}

async function personTeamsForBinding(binding: RepoCellBinding, personId: string): Promise<readonly string[] | null> {
  const credential = binding.identityAuthorization;
  if (!credential?.center) return null;
  const center = await credential.center();
  return center.provider.readPersonTeams(center.accessToken, personId);
}

async function bindPersonalRead(
  binding: import("./repo-cell-types.ts").RepoCellBinding,
  repoId: string,
  method: DaemonGuiRpcReadMethod,
  payload: Readonly<Record<string, unknown>>,
  operatorBinding?: () => Promise<import("./repo-cell-types.ts").RepoCellBinding>,
) {
  if (
    method !== "repo.agenda.read" &&
    method !== "repo.works.briefs.read" &&
    method !== "repo.workspace.scope.read" &&
    method !== "repo.decisions.list" &&
    !(method === "repo.tasks.list" && payload.attestationOnly === true)
  )
    return binding;
  const scope = payload.scopePersonId ?? (method === "repo.agenda.read" ? undefined : payload.filterPersonId);
  if (typeof scope === "string" && scope !== binding.actor.principal.personId) {
    const operator = operatorBinding === undefined ? binding : await operatorBinding();
    if (
      binding.executionPrincipal !== undefined ||
      operator.executionPrincipal !== undefined ||
      binding.fleetReplicaPrincipal !== undefined ||
      operator.fleetReplicaPrincipal !== undefined ||
      operator.actor.principal.personId !== binding.actor.principal.personId
    )
      throw hostCodedError(
        "authorization_denied",
        "Cross-member personal reads require a repository administrator session.",
      );
    await requireAuthorizedHostAction({
      kind: "access-manage",
      repoId,
      binding: operator,
      actionId: `personal-read:${method}:${repoId}`,
      evaluatedAtCut: `repository:${repoId}:current`,
    });
    const teamIds = (await personTeamsForBinding(operator, scope)) ?? [];
    return { ...binding, personalReadScope: { personId: scope, teamIds } };
  }
  if (method !== "repo.agenda.read") return binding;
  if (binding.taskClaimant?.teamIds !== undefined) return binding;
  const teamIds = await personTeamsForBinding(binding, binding.actor.principal.personId);
  if (teamIds === null) return binding;
  const nodeId = typeof binding.source === "object" && binding.source.kind === "node" ? binding.source.nodeId : null;
  return { ...binding, taskClaimant: { personId: binding.actor.principal.personId, nodeId, teamIds } };
}

function sameRegisteredRoot(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return left === right;
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    const canonical = existsSync(resolved)
      ? realpathSync.native(resolved)
      : existsSync(path.dirname(resolved))
        ? path.join(realpathSync.native(path.dirname(resolved)), path.basename(resolved))
        : resolved;
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  return normalize(left) === normalize(right);
}

export function createDaemonHostRepositoryApi(
  context: DaemonHostApiContext,
): Pick<
  DaemonHost,
  | "bootstrap"
  | "admin"
  | "run"
  | "replica"
  | "pruneReplicationLog"
  | "settleMaterialization"
  | "presetRun"
  | "read"
  | "readDispatchLifecycle"
  | "readNodeAutoClaimCandidates"
  | "readNodeAutoDispatchCandidates"
> {
  const claimCache = createAutoPollCache<NodeAutoClaimPoll>(
    (poll) => poll.basis === null && !poll.activeTaskIds.length,
  );
  return {
    readDispatchLifecycle: async (repoId, query, auth) => {
      const cell = context.cells.get(repoId),
        status = cell?.status();
      if (!cell || !status || status.mode === "remote-edge" || status.state !== "attached")
        throw context.hostCodedError(
          "repo_unavailable",
          status?.mode !== "remote-edge" && status?.lastError
            ? status.lastError
            : `Center repository ${repoId} is unavailable.`,
        );
      await context.binding(status.rootDir, auth);
      return cell.readDispatchLifecycle(query, auth.connectionSignal);
    },
    readNodeAutoDispatchCandidates: async (repoId, auth) => {
      if (auth.transportKind !== "fleet-tls" || !auth.nodePrincipal)
        throw context.hostCodedError(
          "authentication_required",
          "Auto-dispatch candidates require a Fleet node session.",
        );
      const cell = context.cells.get(repoId);
      if (!cell || cell.status().mode === "remote-edge")
        throw context.hostCodedError("repo_unavailable", `Center repository ${repoId} is unavailable.`);
      const binding = await context.binding(cell.status().rootDir, auth),
        nodeId = typeof binding.source === "object" && binding.source.kind === "node" ? binding.source.nodeId : null;
      if (nodeId !== auth.nodePrincipal.nodeId || binding.actor.principal.personId !== auth.nodePrincipal.personId)
        throw context.hostCodedError(
          "authentication_required",
          "Fleet node binding does not match its authenticated owner.",
        );
      if (!cell.readNodeAutoDispatchCandidates)
        throw context.hostCodedError("repo_unavailable", `Repository ${repoId} cannot read node dispatch candidates.`);
      const candidates = await cell.readNodeAutoDispatchCandidates(
        { kind: "node", nodeId: nodeId!, principalScope: deriveWatermarkPrincipalScopeKey(auth, binding) },
        auth.connectionSignal,
      );
      return { schema: "node-auto-dispatch-candidates/v1", candidates };
    },
    readNodeAutoClaimCandidates: async (repoId, auth) => {
      if (auth.transportKind !== "fleet-tls" || !auth.nodePrincipal)
        throw context.hostCodedError("authentication_required", "Auto-claim candidates require a Fleet node session.");
      const cell = context.cells.get(repoId);
      if (!cell || cell.status().mode === "remote-edge")
        throw context.hostCodedError("repo_unavailable", `Center repository ${repoId} is unavailable.`);
      const binding = await context.binding(cell.status().rootDir, auth),
        nodeId = typeof binding.source === "object" && binding.source.kind === "node" ? binding.source.nodeId : null;
      if (nodeId !== auth.nodePrincipal.nodeId || binding.actor.principal.personId !== auth.nodePrincipal.personId)
        throw context.hostCodedError(
          "authentication_required",
          "Fleet node binding does not match its authenticated owner.",
        );
      if (!cell.readNodeAutoClaimTaskBasis)
        throw context.hostCodedError("repo_unavailable", `Repository ${repoId} cannot read auto-claim task basis.`);
      const signal = auth.connectionSignal,
        now = context.now(),
        nowMs = Date.parse(now),
        entry = claimCache(cell.status, deriveWatermarkPrincipalScopeKey(auth, binding), nowMs),
        cached = entry.hit?.cell === cell && !signal?.aborted ? entry.hit : undefined;
      if (cached?.basis === null)
        return { schema: "node-auto-claim-candidates/v2", candidates: [], activeTaskIds: cached.activeTaskIds };
      const assignments: AutoClaimAssignments =
          cached?.assignments ?? (await cell.readNodeAutoClaimAssignments(binding, signal)),
        settings =
          cached?.settings ??
          assignments.poll?.settings ??
          (await cell.read("repo.settings.read", {}, binding, signal)).settings,
        deviceSpendLimit = deviceSpendLimitFromSettings(settings.runtime),
        limited = hasDeviceSpendLimit(deviceSpendLimit);
      let basis = cached?.basis;
      if (!basis) {
        const candidateTaskIds = selectAutoClaimCandidateTaskIds({
          assignments,
          nodeId,
          personId: binding.actor.principal.personId,
          now,
          scope: settings.fleet.claim.scope as TaskClaimScope,
        });
        if (candidateTaskIds.length > 0)
          basis = await cell.readNodeAutoClaimTaskBasis(
            { repoId, nodeId, candidateTaskIds, ...(limited ? { deviceSpendLimit } : {}) },
            signal,
          );
      }
      // Fleet accounts for occupied slots across repos even without new candidates.
      const activeTaskIds = new Set<string>();
      if (!cached) {
        const heldTaskIds = new Set(basis?.heldTaskIds);
        const active = !basis
          ? (assignments.poll?.heldAttempts ?? [])
          : heldTaskIds.size === 0
            ? []
            : await readActiveDispatchLifecycle(
                (query) => cell.readDispatchLifecycle(query, signal),
                context.hostCodedError,
              );
        for (const { attempt, policy } of active) {
          if (policy.capacity === "released" || !attempt.task) continue;
          const taskId = attempt.task.taskId;
          if (!basis || heldTaskIds.has(taskId)) activeTaskIds.add(taskId);
        }
      }
      if (!basis) {
        const empty = { cell, basis: null, activeTaskIds: [...activeTaskIds] };
        entry.store(
          empty,
          claimPollExpiry(assignments, nowMs),
          assignments.poll ? assignments.poll.revision : (cell.status().ledgerRevision ?? null),
        );
        return { schema: "node-auto-claim-candidates/v2", candidates: [], activeTaskIds: empty.activeTaskIds };
      }
      let candidates: NodeAutoClaimCandidate[] = [];
      const relations = new Map(assignments.map((row) => [row.relation.sourceRef, row] as const));
      const parkedActiveTaskIds = new Set(basis.parkedActiveTaskIds ?? []),
        blockedTaskIds = new Set(basis.blockedTaskIds ?? []),
        candidateRows = basis.candidates.rows.filter(
          (row) => !parkedActiveTaskIds.has(row.taskId) && !blockedTaskIds.has(row.taskId),
        );
      if (basis.candidates.status !== "ready" || candidateRows.length > 0) {
        let ancestorReaderPromise:
          | Promise<((taskId: string) => TaskAncestorAuthorizationMetadata | null) | undefined>
          | undefined;
        let pageDelivered = false;
        const claimable = await readClaimableTasks({
          repoId,
          binding,
          settings,
          now,
          page: async (query) => {
            if (pageDelivered) {
              return { ...basis.candidates, rows: [], page: { limit: query.limit, cursor: null, nextCursor: null } };
            }
            pageDelivered = true;
            return {
              ...basis.candidates,
              rows: candidateRows,
              page: { limit: query.limit, cursor: null, nextCursor: null },
            };
          },
          readTask: async (taskId) => {
            ancestorReaderPromise ??= prepareBatchTaskAncestorReader(
              cell,
              basis.candidates.rows.map((row) => `task/${row.taskId}` as const),
              signal,
            );
            const reader = await ancestorReaderPromise;
            return reader ? reader(taskId) : null;
          },
          readAssignments: async () => assignments.map(({ relation }) => relation),
        });
        const matchedTasks = claimable.tasks.filter((task) => relations.has(`task/${task.taskId}`));
        if (matchedTasks.length > 0) {
          const personTeamsCache = new Map<string, Promise<readonly string[]>>();
          const readAssignedByTeams = (personId: string): Promise<readonly string[]> => {
            let pending = personTeamsCache.get(personId);
            if (!pending) {
              pending = personTeamsForBinding(binding, personId).then((teams) => teams ?? []);
              personTeamsCache.set(personId, pending);
            }
            return pending;
          };
          candidates = await Promise.all(
            matchedTasks.map(async (task) => {
              const row = relations.get(`task/${task.taskId}`),
                relation = row?.relation,
                assignedByPersonId = row?.assignedByPersonId ?? null,
                assignedByTeamIds = assignedByPersonId ? await readAssignedByTeams(assignedByPersonId) : [];
              return {
                taskId: task.taskId,
                autoAssignment: relation
                  ? {
                      taskId: task.taskId,
                      workspaceRevision: relation.workspaceRevision,
                      expiresAt: parseAssignmentExpiry(relation.rationale) ?? "",
                      assignedByPersonId,
                      assignedByTeamIds,
                    }
                  : null,
              };
            }),
          );
        }
      }
      if (cached) return { schema: "node-auto-claim-candidates/v2", candidates, activeTaskIds: cached.activeTaskIds };
      const poll = { cell, settings, assignments, basis, activeTaskIds: [...activeTaskIds] };
      const projected =
        basis.candidates.status === "ready" && basis.candidates.watermark === basis.candidates.sourceRevision;
      if (projected && !limited && (!assignments.poll || assignments.poll.revision === basis.candidates.sourceRevision))
        entry.store(poll, claimPollExpiry(assignments, nowMs, basis), basis.candidates.sourceRevision);
      return { schema: "node-auto-claim-candidates/v2", candidates, activeTaskIds: poll.activeTaskIds };
    },
    bootstrap: async (request, auth) => {
      // Init claims repository ownership for the signed-in person on this machine; a device
      // session or another transport never reaches it (the descriptor declares local-transport).
      context.localOnly(auth);
      const requestedRoot = canonicalRoot(request.rootDir, true),
        registeredRoot = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
          (repo) => repo.state === "enabled" && sameRegisteredRoot(repo.canonicalRoot, requestedRoot),
        ),
        reusedRegistration = request.repoId === undefined && registeredRoot !== undefined;
      if (registeredRoot?.mode === "remote-edge")
        throw context.hostCodedError("repo_mode_read_only", "Initialize the repository on its fleet center.");
      if (request.repoId !== undefined && registeredRoot && registeredRoot.repoId !== request.repoId)
        throw context.hostCodedError(
          "repository_already_registered",
          `This repository is already registered as ${registeredRoot.repoId}; ` +
            `rerun without --repo-id or with --repo-id ${registeredRoot.repoId}.`,
        );
      // dec_D60FAA451F24160E970323B6F3: even a single-user machine authorizes through the Identity that
      // ha bootstrap installs. Without that authority init cannot publish its first ledger event, so it
      // stops here rather than scaffolding the workspace and failing the ledger authorization afterwards.
      if (!request.configureOnly && !context.oidc.configured())
        throw context.hostCodedError(
          "rbac_not_configured",
          "This daemon has no authorization service. Run ha bootstrap once on this machine to install it, create the " +
            "first administrator with ha bootstrap --operation bootstrap-admin, sign in with ha bootstrap " +
            "--operation login, then rerun ha init.",
        );
      const registeredPersonId =
        reusedRegistration && request.personId === undefined
          ? (await context.binding(requestedRoot, auth)).actor.principal.personId
          : undefined;
      const bootstrapAuth = await context.oidc.bind(auth, requestedRoot);
      if (bootstrapAuth.sessionUnavailable) throw bootstrapAuth.sessionUnavailable;
      const prepared = resolveRepoBootstrap(
        reusedRegistration
          ? {
              ...request,
              repoId: registeredRoot.repoId,
              ...(registeredPersonId ? { personId: registeredPersonId } : {}),
            }
          : request,
        bootstrapAuth,
      );
      const [bootstrapSettings, bootstrapDocumentBody] = prepared.settingsBootstrap,
        bootstrap = {
          ...prepared,
          settingsBootstrap: [bootstrapSettings, bootstrapDocumentBody] as const,
        };
      const claimedRegistration = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
        (repo) => repo.repoId === bootstrap.repoId,
      );
      if (claimedRegistration && !sameRegisteredRoot(claimedRegistration.canonicalRoot, bootstrap.rootDir))
        throw context.hostCodedError(
          "repository_already_registered",
          `Repository id ${bootstrap.repoId} is already registered; init cannot claim another workspace with it.`,
        );
      const mode = claimedRegistration?.mode ?? "local",
        ledgerMode = ledgerRepoMode(context.input.userRoot, context.input.daemonId, mode);
      const bootstrapStorage = context.input.storage?.[bootstrap.repoId];
      enforceRepoStorageBackend({
        requiredBackend: resolveRequiredStorageBackend(context.input.requiredStorageBackend),
        repoId: bootstrap.repoId,
        mode,
        storage: bootstrapStorage,
        hostCodedError: context.hostCodedError,
      });
      if (!request.configureOnly) {
        if (context.oidc.centerConfigured()) {
          const center = await context.authorizationCenter();
          await center.provider.claimRepositoryOwner(
            center.accessToken,
            bootstrap.repoId,
            bootstrap.actor.principal.personId,
          );
        }
      }
      await context.waitForWarming(bootstrap.repoId);
      if (context.warming.has(bootstrap.repoId))
        throw context.hostCodedError("repo_warming", context.warmingMessage(bootstrap.repoId));
      context.markWarming(
        bootstrap.repoId,
        context.warmingStatus({
          repoId: bootstrap.repoId,
          canonicalRoot: bootstrap.rootDir,
          mode,
        }),
      );
      try {
        context.watermarkReadCache?.invalidateRepo(bootstrap.repoId);
        await context.cells.get(bootstrap.repoId)?.close();
        context.cells.delete(bootstrap.repoId);
        context.unavailable.delete(bootstrap.repoId);
        const observeBootstrapStatus = observeRepoStatusForWatermarkCache(context.watermarkReadCache, prepared.repoId);
        let published: RepoBootstrapReceipt | undefined, cell: RepoCell;
        try {
          cell = await context.openCell({
            repoId: bootstrap.repoId,
            rootDir: bootstrap.rootDir,
            mode,
            ledgerMode,
            ownerId: context.input.daemonId,
            storage: bootstrapStorage,
            defaultWriterEpochFence: context.writerEpochFence(prepared.repoId, prepared.rootDir),
            runtimeDaemonRoute: context.runtimeDaemonRoute,
            authorizationCenter: context.authorizationCenter,
            identitySession: context.identitySession,
            bootstrap,
            onBootstrap: (receipt) => {
              published = receipt;
            },
            ...(context.publishRepoStatus
              ? {
                  onMetricsStatus: (status) => {
                    context.publishRepoStatus!(prepared.repoId, status);
                  },
                }
              : {}),
            onStatus: (status) => {
              observeBootstrapStatus(status);
              if (context.warming.has(prepared.repoId)) context.warming.set(prepared.repoId, status);
              else context.publishRepoStatus?.(prepared.repoId, status);
              context.input.onRepoStatusChange?.();
            },
            ...context.runtimePorts,
            ...(context.input.runtimeLaunch ? { runtimeLaunch: context.input.runtimeLaunch } : {}),
          });
        } catch (error) {
          if (!published?.publication.ok) throw error;
          context.latchUnavailable(
            prepared.repoId,
            context.unavailableStatus(prepared.repoId, prepared.rootDir, mode, error),
          );
          return context.failedConfigureVerify(
            published,
            prepared.repoId,
            prepared.rootDir,
            false,
            error,
            [],
            "daemon-l2-readiness",
          );
        }
        let registered;
        try {
          registered = registerDaemonRepo(
            {
              canonicalRoot: prepared.rootDir,
              repoId: prepared.repoId,
              mode,
              userRoot: context.input.userRoot,
              createConvenienceLinks: false,
            },
            ledgerMode,
          );
          context.cells.set(prepared.repoId, cell);
          context.unavailable.delete(prepared.repoId);
          await context.scheduleScheduler.refresh(prepared.repoId);
        } catch (error) {
          await cell.close();
          throw error;
        }
        const receipt = cell.bootstrapReceipt!,
          reportedReceipt = reusedRegistration
            ? {
                ...receipt,
                summary: `This repository is already registered as ${prepared.repoId} and is initialized.`,
              }
            : receipt;
        if (!receipt.publication.ok)
          return {
            schema: "command-receipt/v2",
            ok: false,
            command: "init",
            repoId: registered.repo.repoId,
            rootDir: prepared.rootDir,
            registryChanged: registered.changed,
            ...reportedReceipt,
          };
        await seedBuiltinSchedules({
          cell,
          binding: await context.binding(prepared.rootDir, auth, null, prepared.repoId),
        });
        const steps = ["publication-readback"];
        try {
          const layout = resolveHarnessLayout(prepared.rootDir),
            settings = (await cell.read("repo.settings.read")).settings,
            reparsed = compileRepoRepositoryScaffold(prepared.rootDir, settings),
            expected = new Map(prepared.repositoryPlan.documents.map((document) => [document.slot, document.path]));
          if (
            reparsed.documents.length !== expected.size ||
            reparsed.documents.some(
              (document) => expected.get(document.slot) !== document.path || document.disposition === "created",
            )
          )
            throw context.hostCodedError(
              "configure_verify_layout",
              "Canonical repository slots did not resolve to the published paths.",
            );
          steps.push("canonical-layout");
          const readiness = await cell.verifyReadiness();
          steps.push("daemon-l2-readiness");
          const smoke = compileRepoTaskPackage({
            rootDir: prepared.rootDir,
            settings,
            taskId: "configure-verify-smoke",
            action: { kind: "task-create", title: "Configure Verify" },
          });
          steps.push("task-bootstrap-dry-run");
          return {
            schema: "command-receipt/v2",
            ok: true,
            command: "init",
            repoId: registered.repo.repoId,
            rootDir: prepared.rootDir,
            registryChanged: registered.changed,
            ...reportedReceipt,
            configureVerify: {
              ok: true,
              steps,
              roots: {
                contextRoot: layout.contextRoot,
                governanceRoot: layout.governanceRoot,
                standardsRoot: layout.standardsRoot,
              },
              requiredSlots: reparsed.documents.map(({ slot, path: target }) => ({
                slot,
                path: target,
              })),
              l2: readiness,
              compiledDocuments: smoke.documents.length,
            },
          };
        } catch (error) {
          return context.failedConfigureVerify(
            receipt,
            registered.repo.repoId,
            prepared.rootDir,
            registered.changed,
            error,
            steps,
          );
        }
      } catch (error) {
        context.latchUnavailable(
          prepared.repoId,
          context.unavailableStatus(prepared.repoId, prepared.rootDir, mode, error),
        );
        throw error;
      } finally {
        context.settleWarming(prepared.repoId);
      }
    },
    admin: async (request, auth) => {
      context.localOnly(auth);
      if (request.kind === "backup" || request.kind === "restore-drill") {
        const rootDir = realpathSync.native(request.rootDir),
          repo = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
            (candidate) => candidate.state === "enabled" && sameRegisteredRoot(candidate.canonicalRoot, rootDir),
          ),
          actionKind = request.kind === "backup" ? "ledger-backup" : "ledger-restore-drill",
          authorizationDecision = await requireAuthorizedHostAction({
            kind: actionKind,
            ...(repo ? { repoId: repo.repoId } : {}),
            binding: await localSystemActionBinding(context.input.userRoot, actionKind, auth, () =>
              repo && repo.mode !== "remote-proxy"
                ? context.binding(rootDir, auth)
                : Promise.resolve(localDefaultBinding(auth)),
            ),
            actionId: `${actionKind}:${rootDir}:${request.backupDir}`,
            evaluatedAtCut: repo ? `daemon-registry:${repo.repoId}` : "daemon-registry:unregistered",
          }),
          backupDir = path.resolve(request.backupDir);
        if (repo?.mode === "remote-proxy")
          throw context.hostCodedError("repo_mode_remote_proxy", `Repository ${repo.repoId} is remote-proxy.`);
        if (request.kind === "backup") validateBackupDestination(rootDir, request.backupDir);
        else if (!existsSync(backupDir)) throw new Error("restore --drill backup directory does not exist");
        const shadowParent =
          request.kind === "restore-drill" && request.shadowParent ? { shadowParent: request.shadowParent } : {};
        let result: ReturnType<typeof backupRepo> | Awaited<ReturnType<typeof drillRepoBackup>>;
        if (repo) {
          await context.waitForWarming(repo.repoId);
          result = await context.requiredCell(context.cells, context.warming, context.unavailable, repo.repoId).backup!(
            {
              kind: request.kind === "backup" ? "backup" : "drill",
              backupDir,
              ...shadowParent,
              registration: repo,
              writerEpoch: context.writerEpochHighWatermark(repo.repoId),
            },
          );
        } else {
          // An unregistered root has no daemon-held writer, so there is no write queue to serialize against.
          result =
            request.kind === "backup"
              ? backupRepo({ rootDir, backupDir })
              : await drillRepoBackup({ rootDir, backupDir, ...shadowParent });
        }
        if (request.kind === "backup")
          return {
            ok: true,
            schema: "ledger-backup-receipt/v1",
            exitCode: 0,
            ...backupReceipt(backupDir, result as Parameters<typeof backupReceipt>[1]),
            authorizationDecision,
          };
        const drill = result as Awaited<ReturnType<typeof drillRepoBackup>>;
        return {
          ok: true,
          schema: "ledger-restore-drill-receipt/v1",
          exitCode: 0,
          ...backupReceipt(backupDir, drill.manifest),
          shadowRoot: drill.shadowRoot,
          ...(drill.projection ? { projection: drill.projection } : {}),
          removedShadowRoots: drill.removedShadowRoots,
          warnings: drill.warnings,
          authorizationDecision,
        };
      }
      if (request.kind === "register") {
        const remoteProxy = request.mode === "remote-proxy";
        const adminBinding = await localSystemActionBinding(context.input.userRoot, "daemon-repo-register", auth, () =>
            remoteProxy
              ? Promise.resolve(localDefaultBinding(auth))
              : context.binding(context.requiredText(request.rootDir, "rootDir"), auth),
          ),
          authorizationDecision = await requireAuthorizedHostAction({
            kind: "daemon-repo-register",
            repoId: request.repoId,
            binding: adminBinding,
            actionId: `daemon-repo-register:${request.repoId}`,
            evaluatedAtCut: "daemon-registry:current",
          });
        const result = remoteProxy
          ? registerDaemonRepo({
              repoId: request.repoId,
              displayName: request.displayName,
              mode: "remote-proxy",
              connectionId: request.connectionId,
              endpoint: request.endpoint,
              userRoot: context.input.userRoot,
              createConvenienceLinks: false,
            })
          : await context.attach(request.rootDir!, request.repoId, request.mode);
        if (remoteProxy) await context.refreshRegistry();
        return {
          schema: "command-receipt/v2",
          ok: true,
          command: "daemon-repo-register",
          outcome: "applied",
          repo: result.repo,
          changed: result.changed,
          authorizationDecision,
          summary: [
            "repo register: repoId=",
            `${result.repo.repoId}`,
            " canonicalRoot=",
            `${result.repo.canonicalRoot ?? "none"}`,
            " mode=",
            `${result.repo.mode}`,
            " changed=",
            `${result.changed}`,
            "",
          ].join(""),
        };
      }
      if (request.kind === "update") {
        const existing = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
            (repo) => repo.repoId === request.repoId,
          ),
          adminBinding = await localSystemActionBinding(context.input.userRoot, "daemon-repo-update", auth, () =>
            existing?.canonicalRoot === null || existing === undefined
              ? Promise.resolve(localDefaultBinding(auth))
              : context.binding(existing.canonicalRoot, auth),
          ),
          authorizationDecision = await requireAuthorizedHostAction({
            kind: "daemon-repo-update",
            repoId: request.repoId,
            binding: adminBinding,
            actionId: `daemon-repo-update:${request.repoId}`,
            evaluatedAtCut: "daemon-registry:current",
          }),
          requestedRoot = request.rootDir === undefined ? undefined : realpathSync.native(request.rootDir),
          oldRoot = existing?.canonicalRoot;
        if (
          requestedRoot !== undefined &&
          oldRoot !== undefined &&
          oldRoot !== null &&
          existing?.mode === "remote-edge" &&
          !sameRegisteredRoot(requestedRoot, oldRoot)
        )
          await context.migrateEdgeWorkspace(request.repoId, oldRoot, requestedRoot);
        const effectiveMode = request.mode ?? existing?.mode ?? "local",
          effectiveState = request.state ?? existing?.state ?? "enabled";
        if (effectiveState === "enabled" && effectiveMode !== "remote-proxy") {
          enforceRepoStorageBackend({
            requiredBackend: resolveRequiredStorageBackend(context.input.requiredStorageBackend),
            repoId: request.repoId,
            mode: effectiveMode,
            storage: context.input.storage?.[request.repoId],
            hostCodedError: context.hostCodedError,
          });
        }
        const result = updateDaemonRepo({
          ...request,
          ...(request.rootDir === undefined ? {} : { canonicalRoot: request.rootDir }),
          userRoot: context.input.userRoot,
          createConvenienceLinks: false,
        });
        await context.refreshRegistry();
        return {
          schema: "command-receipt/v2",
          ok: true,
          command: "daemon-repo-update",
          outcome: "applied",
          repo: result.repo,
          changed: result.changed,
          authorizationDecision,
          summary: `repo update: repoId=${result.repo.repoId} changed=${result.changed}`,
        };
      }
      if (
        request.kind === "connection-register" ||
        request.kind === "connection-update" ||
        request.kind === "connection-unregister" ||
        request.kind === "connection-probe"
      ) {
        const connectionSubject = "connectionId" in request ? request.connectionId : request.endpoint,
          command =
            request.kind === "connection-register"
              ? "daemon-connection-add"
              : request.kind === "connection-update"
                ? "daemon-connection-update"
                : request.kind === "connection-unregister"
                  ? "daemon-connection-remove"
                  : "daemon-connection-probe",
          authorizationDecision = await requireAuthorizedFleetAction({
            kind: command,
            userRoot: context.input.userRoot,
            auth,
            actionId: `${command}:${connectionSubject}`,
            evaluatedAtCut: "daemon-registry:current",
            now: context.now(),
          });
        if (request.kind === "connection-probe")
          return { ...(await context.remoteProxy.probe(request.endpoint)), command, authorizationDecision };
        const result =
          request.kind === "connection-register"
            ? registerDaemonConnection({
                id: request.connectionId,
                displayName: request.displayName,
                endpoint: request.endpoint,
                userRoot: context.input.userRoot,
              })
            : request.kind === "connection-update"
              ? updateDaemonConnection({
                  id: request.connectionId,
                  displayName: request.displayName,
                  endpoint: request.endpoint,
                  state: request.state,
                  userRoot: context.input.userRoot,
                })
              : removeDaemonConnection(request.connectionId, { userRoot: context.input.userRoot });
        return {
          schema: "command-receipt/v2",
          ok: true,
          command,
          outcome: "applied",
          connection: result.connection,
          changed: result.changed,
          authorizationDecision,
          summary: `connection ${request.kind}: connectionId=${result.connection.id} changed=${result.changed}`,
        };
      }
      const registry = readDaemonRegistry({ userRoot: context.input.userRoot }),
        known =
          registry.repos.some((repo) => repo.repoId === request.repoId) ||
          registry.invalidRepos.some((repo) => repo.repoId === request.repoId);
      if (!known) throw context.hostCodedError("repo_namespace_unknown", `Unknown repo namespace: ${request.repoId}.`);
      const registeredRepo = registry.repos.find((repo) => repo.repoId === request.repoId),
        invalidRepo = registry.invalidRepos.find((repo) => repo.repoId === request.repoId),
        purging = request.kind === "purge",
        purgingAll = purging && request.scope === "all";
      if (
        purging &&
        (!registeredRepo || registeredRepo.mode === "remote-proxy" || registeredRepo.canonicalRoot === null)
      )
        throw context.hostCodedError("repo_has_no_local_state", `Repository ${request.repoId} has no local state.`);
      if (
        purging &&
        (!existsSync(registeredRepo!.canonicalRoot!) ||
          realpathSync.native(registeredRepo!.canonicalRoot!) !== registeredRepo!.canonicalRoot)
      )
        throw context.hostCodedError(
          "repo_root_unavailable",
          `Repository ${request.repoId} canonical root is unavailable; no files were removed.`,
        );
      const rootDir = registeredRepo?.canonicalRoot ?? invalidRepo?.canonicalRoot ?? null,
        backupDir = purgingAll
          ? validateRepoAllPurge({
              rootDir: registeredRepo!.canonicalRoot!,
              repoId: request.repoId,
              backup: request.backup,
              confirm: request.confirm,
            })
          : null,
        actionKind = purging ? "repo-purge" : "repo-unbind",
        adminBinding = purging
          ? await context.binding(registeredRepo!.canonicalRoot!, auth)
          : await localSystemActionBinding(context.input.userRoot, actionKind, auth, () =>
              registeredRepo?.canonicalRoot
                ? context.binding(registeredRepo.canonicalRoot, auth)
                : Promise.resolve(localDefaultBinding(auth)),
            ),
        authorizationDecision = await requireAuthorizedHostAction({
          kind: actionKind,
          repoId: request.repoId,
          binding: adminBinding,
          actionId: `${actionKind}:${request.repoId}`,
          evaluatedAtCut: "daemon-registry:current",
        }),
        cell = context.cells.get(request.repoId),
        blockingWork = [...((await cell?.inFlightWork()) ?? [])].sort(
          (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id),
        );
      const inFlightSummary = `Repository ${request.repoId} still has ${blockingWork.length} in-flight item${blockingWork.length === 1 ? "" : "s"}; settle them before retrying.`;
      if (blockingWork.length > 0)
        return {
          schema: "command-receipt/v2",
          ok: false,
          command: purging ? "repo-purge" : "repo-unbind",
          outcome: "rejected",
          code: "repo_in_flight",
          repoId: request.repoId,
          blockingWork,
          next: blockingWork.map((item) => ({ command: item.nextAction, reason: `${item.kind} ${item.id}` })),
          rejectionExplanation: inFlightSummary,
          summary: inFlightSummary,
        };
      let backupManifest;
      if (purgingAll) {
        backupManifest = backupRepo({
          rootDir: rootDir!,
          backupDir: backupDir!,
          registration: registeredRepo!,
          writerEpoch: context.writerEpochHighWatermark(request.repoId),
        });
        await drillRepoBackup({ rootDir: rootDir!, backupDir: backupDir!, manifest: backupManifest });
      }
      context.settleWarming(request.repoId);
      await context.closeCell(request.repoId);
      context.resetWriterEpochHandle(request.repoId);
      context.unavailable.delete(request.repoId);
      const result = unbindDaemonRepo(request.repoId, {
        userRoot: context.input.userRoot,
        createConvenienceLinks: false,
      });
      removeFleetEdgeConfig(context.input.userRoot, request.repoId);
      const repo = context.publicRegistryRepo(result.repo);
      if (purging) {
        const removed = purgingAll ? removeRepoHarnessData(rootDir!) : purgeRepoCache(rootDir!);
        if (purgingAll) context.retireWriterEpoch(request.repoId);
        return {
          schema: "command-receipt/v2",
          ok: true,
          command: "repo-purge",
          outcome: "applied",
          repoId: request.repoId,
          rootDir,
          scope: request.scope,
          registryChanged: result.changed,
          dataPreserved: !purgingAll,
          removed,
          preserved: purgingAll ? ["project files", ".git", ".worktrees"] : cachePurgePreservedPaths(rootDir!),
          ...(purgingAll
            ? {
                backup: backupReceipt(backupDir!, backupManifest!),
                restoreCommand: `ha restore ${JSON.stringify(backupDir)} --to <absolute-directory>`,
                rebindCommand: `ha init --repo-id ${request.repoId}`,
              }
            : { rebindCommand: "ha init" }),
          authorizationDecision,
          summary: purgingAll
            ? `Repository ${request.repoId} is backed up, restore-drilled, unbound, and its local Harness data was removed.`
            : `Repository ${request.repoId} is unbound and its derived cache state was removed; authoritative data was preserved.`,
        };
      }
      return {
        schema: "command-receipt/v2",
        ok: true,
        command: "repo-unbind",
        outcome: "applied",
        repoId: request.repoId,
        rootDir,
        registryChanged: result.changed,
        dataPreserved: true,
        rebindCommand: "ha init",
        authorizationDecision,
        summary: `Repository ${repo.repoId} is unbound. Data remains at ${String(rootDir)}; run ha init there to bind it again.`,
      };
    },
    run: async (repoId, action, auth) => {
      const command = entityActionCommandTopology(commandDescriptorForAction(action.kind), action),
        descriptor = commandDescriptorForAction(action.kind),
        modeAdmission = context.admitHostMode(repoId, command, auth),
        forwardThroughPort =
          (!modeAdmission.ok && descriptor.admission["remote-edge"] === "via-center-forward") ||
          (action.kind === "doc-show" && auth.executionCredential !== undefined);
      const relocationUserRoot = context.input?.userRoot;
      if (!forwardThroughPort && typeof relocationUserRoot === "string" && relocationUserRoot.length > 0) {
        const repoMode = readDaemonRegistry({ userRoot: relocationUserRoot }).repos.find(
            (entry) => entry.repoId === repoId,
          )?.mode,
          moved = centerMovedError(relocationUserRoot, repoId, { repoMode });
        if (moved !== null)
          return context.rejectHostAction(action, "CENTER_MOVED", moved.message, undefined, moved.centerMoved);
        if (
          repoMode !== "remote-edge" &&
          command.commandClass !== "repo-read" &&
          readCenterMigrating(relocationUserRoot, repoId) !== null
        )
          return context.rejectHostAction(
            action,
            "CENTER_MIGRATING",
            `Center repository ${repoId} is freezing and draining writes for controlled relocation; retry after cutover.`,
          );
      }
      if (!modeAdmission.ok && !forwardThroughPort)
        return context.rejectHostAction(action, modeAdmission.code, modeAdmission.nextAction);
      if (action.kind === "task-dispatch-review" && typeof action.targetNodeId === "string" && context.fleetCenter) {
        const target = context.fleetCenter.status().nodeSessions.find((node) => node.nodeId === action.targetNodeId);
        if (!target?.connected)
          return context.rejectHostAction(
            action,
            "fleet_node_unavailable",
            `Review target node ${action.targetNodeId} is not online.`,
          );
        if (
          typeof action.runtimeInstanceId === "string" &&
          !target.runtimeInstances?.some(
            (instance) => instance.instanceId === action.runtimeInstanceId && instance.enabled,
          )
        )
          return context.rejectHostAction(
            action,
            "runtime_instance_not_found",
            `Runtime instance ${action.runtimeInstanceId} is not enabled on review target node ${action.targetNodeId}.`,
          );
      }
      if (action.kind === "agent-install" || action.kind === "agent-delete") {
        try {
          const edgeScopeReceipt = await runEdgeAgentScopeAction({
            userRoot: relocationUserRoot,
            repoId,
            action: action as RepoTaskAction,
            auth,
            binding: (rootDir) => context.binding(rootDir, auth, undefined, undefined, true),
            runtimeInstances: context.runtimePorts?.runtimeInstances,
            now: context.now,
            forwardToCenter: (nextAction) =>
              forward({
                userRoot: relocationUserRoot,
                repoId,
                intent: forwardingIntentForAction(commandDescriptorForAction(nextAction.kind).method, nextAction),
                auth,
                oidc: context.oidc,
                signal: context.closeSignal,
                runtimeInstances: context.runtimePorts?.runtimeInstances,
                runRuntime: (request, requestAuth) => context.host.fleet.edgeRuntime(request, requestAuth),
              }),
          });
          if (edgeScopeReceipt !== null) return edgeScopeReceipt;
        } catch (error) {
          return context.rejectHostAction(
            action,
            context.code(error),
            context.daemonErrorMessage(error),
            context.diagnosticForError?.(error),
            extractCenterMoved(error),
          );
        }
      }
      if (action.kind === "kb-publish") {
        try {
          return await runHostKbPublishAction({
            userRoot: relocationUserRoot,
            repoId,
            action: action as RepoTaskAction,
            auth,
            binding: (rootDir) => context.binding(rootDir, auth),
            host: context.host,
            remoteProxy: context.remoteProxy,
            now: context.now,
            codedError: context.hostCodedError,
          });
        } catch (error) {
          return context.rejectHostAction(
            action,
            context.code(error),
            context.daemonErrorMessage(error),
            context.diagnosticForError?.(error),
            extractCenterMoved(error),
          );
        }
      }
      if (action.kind === "kb-mount" || action.kind === "kb-put") {
        try {
          const edgeKbReceipt = await runEdgeLocalKbAction({
            userRoot: relocationUserRoot,
            repoId,
            action: action as RepoTaskAction,
            auth,
            now: context.now,
            codedError: context.hostCodedError,
          });
          if (edgeKbReceipt !== null) return edgeKbReceipt;
        } catch (error) {
          return context.rejectHostAction(
            action,
            context.code(error),
            context.daemonErrorMessage(error),
            context.diagnosticForError?.(error),
            extractCenterMoved(error),
          );
        }
      }
      if (forwardThroughPort) {
        try {
          let forwardingAction = action;
          if (action.kind === "settings-update") {
            const localRepo = readDaemonRegistry({ userRoot: relocationUserRoot }).repos.find(
                (entry) => entry.repoId === repoId,
              ),
              localRoot = localRepo?.canonicalRoot;
            if (!localRoot)
              return context.rejectHostAction(action, "repo_namespace_unknown", `Unknown repo namespace: ${repoId}.`);
            const comparison = compareFleetBackupActionWithLocalSettings(
              action as unknown as Readonly<Record<string, unknown>> & { readonly kind: string },
              localRoot,
            );
            if (comparison.changedFields.length > 0)
              return context.rejectHostAction(
                action,
                "invalid_field",
                "Update Fleet backup settings in a separate command on this node.",
              );
            forwardingAction = comparison.repositoryAction as RepoTaskAction;
          }
          const forwarded = await forward({
            userRoot: context.input.userRoot,
            repoId,
            intent: forwardingIntentForAction(descriptor.method, forwardingAction),
            auth,
            oidc: context.oidc,
            signal: context.closeSignal,
            runtimeInstances: context.runtimePorts?.runtimeInstances,
            runRuntime: (request, requestAuth) => context.host.fleet.edgeRuntime(request, requestAuth),
          });
          if (forwarded) {
            if (
              ["task-dispatch-review", "task-submit", "task-settle", "task-rework"].includes(action.kind) &&
              ["applied", "no_changes", "pending"].includes(String(forwarded.outcome))
            )
              context.onAutoClaimTrigger?.(`forwarded:${action.kind}`);
            if (
              ["applied", "no_changes", "pending"].includes(String(forwarded.outcome)) &&
              (action.kind === "task-submit" ||
                action.kind === "task-settle" ||
                action.kind === "task-dispatch-review" ||
                (action.kind === "task-amend" &&
                  auth.transportKind === "fleet-tls" &&
                  Array.isArray(action.patches) &&
                  action.patches.some((patch) => patch?.field === "reviewDispatchFailure")))
            )
              context.triggerCenterReviewFallback?.(`forwarded:${action.kind}`);
            return forwarded as unknown as WriteReceiptDraft;
          }
        } catch (error) {
          if (context.code(error) === "local_transport_required" && !modeAdmission.ok)
            return context.rejectHostAction(action, modeAdmission.code, modeAdmission.nextAction);
          return context.rejectHostAction(
            action,
            context.code(error),
            context.daemonErrorMessage(error),
            context.diagnosticForError?.(error),
            extractCenterMoved(error),
          );
        }
        if (!modeAdmission.ok) return context.rejectHostAction(action, modeAdmission.code, modeAdmission.nextAction);
      }
      if (action.kind === "doctor-health") {
        const edge = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
          (repo) => repo.repoId === repoId && repo.mode === "remote-edge",
        );
        if (edge?.canonicalRoot) {
          const receipt = edgeReplicaDoctor(edge.canonicalRoot, repoId, undefined, context.input.userRoot);
          const defenderCheck =
            process.platform === "win32"
              ? [await windowsDefenderDoctorCheck({ userRoot: context.input.userRoot, repoRoot: edge.canonicalRoot })]
              : [];
          return {
            ...receipt,
            checks: [
              ...receipt.checks,
              fleetVersionDoctorCheck(
                context.fleetVersionWarnings.has(repoId) ? [context.fleetVersionWarnings.get(repoId)!.message] : [],
              ),
              ...defenderCheck,
            ],
          };
        }
      }
      await context.attemptHostRecovery(repoId);
      const cell = context.cells.get(repoId);
      if (!cell)
        return context.rejectHostAction(
          action,
          context.warming.has(repoId)
            ? "repo_warming"
            : context.unavailable.has(repoId)
              ? "repo_unavailable"
              : "repo_namespace_unknown",
          context.warming.has(repoId)
            ? context.warmingMessage(repoId)
            : (context.unavailable.get(repoId)?.lastError ?? `Unknown repo namespace: ${repoId}.`),
        );
      const spoof = [
        "actor",
        "root",
        "canonicalRoot",
        "workspaceId",
        "expectedRevision",
        "eventId",
        "occurredAt",
        "gitCredential",
        "credential",
      ].find((field) => Object.hasOwn(action, field));
      if (spoof)
        return context.rejectHostAction(
          action,
          "ingress_binding_forbidden",
          `Payload cannot report ${spoof}; daemon binds principal authority, root, revision, and time.`,
        );
      try {
        const { rootDir, mode } = cell.status();
        // Only server-selected replica queries can use an offline session identity.
        const edgeRead =
          command.admission["remote-edge"] === "edge-replica" &&
          command.repoCellExecution === "query-only" &&
          mode === "remote-edge";
        let serverBinding = await context.binding(
          rootDir,
          auth,
          undefined,
          command.commandClass === "repo-read" || mode === "remote-edge" ? undefined : repoId,
          edgeRead,
        );
        if (action.kind === "task-submit" || action.kind === "task-dispatch-review") {
          const settings = (await cell.read("repo.settings.read", {}, serverBinding, auth.connectionSignal)).settings;
          serverBinding = await resolveReviewRoutingBinding(context, settings, serverBinding);
        }
        if (
          !edgeRead &&
          (("repositoryRead" in command && command.repositoryRead === true) ||
            action.kind === "doc-status" ||
            action.kind === "doc-dry-run")
        )
          await authorizeTaskScopedRepositoryRead({
            kind: "repository-read",
            repoId,
            cell,
            binding: serverBinding,
            target: resolveTaskReadTargetFromAction(action),
            signal: auth.connectionSignal,
          });
        const resolvedAction = await resolveVerticalKindCommandAction(cell, action as RepoTaskAction);
        if (mode === "remote-edge" && resolvedAction.kind === "doc-materialize")
          return await materializeFleetEdgeDocuments({
            userRoot: context.input.userRoot,
            rootDir: rootDir!,
            repoId,
            binding: serverBinding,
            action: resolvedAction,
            now: context.now(),
          });
        if (mode === "remote-edge" && resolvedAction.kind === "task-push")
          return await runFleetEdgeTaskPush({
            userRoot: context.input.userRoot,
            rootDir,
            repoId,
            binding: serverBinding,
            action: resolvedAction,
            now: context.now(),
            runtimeInstances: () => context.instances.list(),
            prepareDaemonGitEnvironment: context.runtimePorts.prepareDaemonGitEnvironment,
          });
        const previousNodePolicy =
          resolvedAction.kind === "settings-update" ? readPreviousFleetNodeMaterializationPolicy(rootDir!) : undefined;
        const invalidatesProjection = resolvedAction.kind === "projection-rebuild";
        if (invalidatesProjection) context.watermarkReadCache?.invalidateRepo(repoId);
        let receipt = edgeRead
          ? ((await runFleetEdgeRepositoryRead(
              {
                userRoot: context.input.userRoot,
                rootDir: cell.status().rootDir,
                repoId,
                action: resolvedAction as never,
              },
              async () =>
                (await cell.run(resolvedAction, serverBinding, auth.connectionSignal)) as unknown as Record<
                  string,
                  unknown
                >,
            )) as unknown as Awaited<ReturnType<typeof cell.run>>)
          : await cell.run(resolvedAction, serverBinding, auth.connectionSignal);
        if (invalidatesProjection) context.watermarkReadCache?.invalidateRepo(repoId);
        if (
          cell.status().mode === "remote-edge" &&
          resolvedAction.kind === "settings-update" &&
          resolvedAction.taskMaterializationPolicy !== undefined &&
          (receipt.outcome === "applied" || receipt.outcome === "no_changes")
        )
          receipt = reconcileFleetNodeMaterialization({
            userRoot: context.input.userRoot,
            rootDir,
            repoId,
            binding: serverBinding,
            action: resolvedAction,
            receipt,
            previousPolicy: previousNodePolicy!,
          });
        if (
          (command.commandClass !== "repo-read" &&
            getExecutableEntityAction(action.kind)?.target.kind === "schedule") ||
          action.kind === "task-submit"
        )
          void context.scheduleScheduler.refresh(repoId);
        if (
          ["applied", "no_changes", "pending"].includes(receipt.outcome) &&
          (action.kind === "task-submit" ||
            action.kind === "task-settle" ||
            action.kind === "task-dispatch-review" ||
            (action.kind === "task-amend" &&
              auth.transportKind === "fleet-tls" &&
              Array.isArray(action.patches) &&
              action.patches.some((patch) => patch?.field === "reviewDispatchFailure")))
        )
          context.triggerCenterReviewFallback?.(action.kind);
        if (action.kind === "doctor-health" && receipt.outcome === "applied") {
          const health = receipt as typeof receipt & { checks: readonly DoctorCheck[] };
          const settings = (await cell.read("repo.settings.read", {}, undefined, auth.connectionSignal)).settings;
          const checks = [
            ...health.checks.map((check) =>
              check.id === "build-drift" ? doctorBuildDrift(context.buildObserver.status()) : check,
            ),
            // Provider records and the runtime instance store live only in the host process.
            decisionProviderDoctorCheck({
              userRoot: context.input.userRoot,
              configuredProviderId: settings.decisions?.provider ?? null,
              listProviders: () => context.decisionProviders.list(),
            }),
            await hostedCredentialDoctorCheck(cell.status().rootDir, { repoId, instances: context.instances.list() }),
            fleetVersionDoctorCheck([
              ...(context.fleetCenter?.versionWarnings(repoId) ?? []),
              ...(context.fleetVersionWarnings.has(repoId) ? [context.fleetVersionWarnings.get(repoId)!.message] : []),
            ]),
            ...(process.platform === "win32"
              ? [
                  await windowsDefenderDoctorCheck({
                    userRoot: context.input.userRoot,
                    repoRoot: cell.status().rootDir,
                  }),
                ]
              : []),
          ];
          return { ...health, checks, evidence: JSON.stringify({ ...JSON.parse(health.evidence!), checks }) };
        }
        return receipt;
      } catch (error) {
        if (action.kind === "projection-rebuild") context.watermarkReadCache?.invalidateRepo(repoId);
        return context.rejectHostAction(
          action,
          context.code(error),
          context.daemonErrorMessage(error),
          context.diagnosticForError(error),
          extractCenterMoved(error),
          auth.nodePrincipal ? { kind: "node", nodeId: auth.nodePrincipal.nodeId } : "local",
        );
      }
    },
    replica: (repoId) => {
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      return { ...cell.replica, backup: cell.fleetBackup! };
    },
    pruneReplicationLog: (repoId, beforeSequence) =>
      context.requiredCell(context.cells, context.warming, context.unavailable, repoId).pruneReplicationLog!(
        beforeSequence,
      ),
    settleMaterialization: (repoId, settlementContext) =>
      context
        .requiredCell(context.cells, context.warming, context.unavailable, repoId)
        .settlePendingMaterialization(settlementContext),
    presetRun: async (repoId, action, auth) => {
      const command = commandDescriptorForAction(action.kind),
        hostAdmission = context.admitHostMode(repoId, command, auth);
      if (!hostAdmission.ok)
        return context.rejectPresetRun(
          typeof action.runId === "string" ? action.runId : "run_invalid",
          hostAdmission.code,
          hostAdmission.nextAction,
        );
      await context.attemptHostRecovery(repoId);
      const cell = context.cells.get(repoId),
        warmingUp = context.warming.get(repoId),
        missing = context.unavailable.get(repoId),
        recoveryRunId = context.recoverableRunId(action);
      try {
        const routed = action as RepoTaskAction;
        if (!cell) {
          if (missing && recoveryRunId) {
            await context.binding(missing.rootDir, auth);
            return recoverPresetRunStatus(
              {
                rootDir: missing.rootDir,
                userRoot: presetUserRoot(missing.rootDir),
              },
              recoveryRunId,
            );
          }
          return context.rejectPresetRun(
            "run_invalid",
            warmingUp ? "repo_warming" : missing ? "repo_unavailable" : "repo_namespace_unknown",
            warmingUp ? context.warmingMessage(repoId) : (missing?.lastError ?? `Unknown repo namespace: ${repoId}.`),
          );
        }
        const command = commandDescriptorForAction(routed.kind);
        return await cell.presetRun(
          routed,
          await context.binding(
            cell.status().rootDir,
            auth,
            undefined,
            command.commandClass === "repo-read" ? undefined : repoId,
          ),
        );
      } catch (error) {
        return context.rejectPresetRun(
          typeof action.runId === "string" ? action.runId : "run_invalid",
          context.code(error),
          context.daemonErrorMessage(error),
        );
      }
    },
    read: async (repoId, method, payload, auth) => {
      const signal = auth.connectionSignal;
      const repositoryRead = repositoryReadDescriptor(method, payload);
      const registeredRepo =
        (method.startsWith("repo.") || (method === "observe.tail" && payload.kind === "events")) &&
        method !== "repo.terminal.sessions.list" &&
        method !== "repo.agent.skills.list" &&
        // Live identity directory and eligibility operations keep their actual authority source.
        method !== "repo.tasks.claimable" &&
        method !== "repo.tasks.assignmentDirectory"
          ? readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find((repo) => repo.repoId === repoId)
          : undefined;
      const edge =
        registeredRepo?.state === "enabled" && registeredRepo.mode === "remote-edge" ? registeredRepo : undefined;
      if (edge && edge.canonicalRoot) {
        // These reads need the center's live state. GUI and CLI share the transport route.
        if (
          method === "repo.events.read" ||
          method === "repo.task.dispatches" ||
          method === "repo.fleet.overview.read" ||
          method === "repo.policy.metadata.read"
        ) {
          if (method === "repo.fleet.overview.read") {
            const failure = edgeReplicaDoctor(
              edge.canonicalRoot,
              repoId,
              undefined,
              context.input.userRoot,
            ).failureCode;
            if (failure?.toUpperCase() === "CENTER_MOVED")
              throw context.hostCodedError(
                "CENTER_MOVED",
                "The configured fleet center was retired. Verify the replacement center and run ha daemon fleet edge repoint.",
              );
          }
          try {
            const forwarded = await forward({
              userRoot: context.input.userRoot,
              repoId,
              intent: { kind: "operational-read", method, inputs: payload },
              auth,
              oidc: context.oidc,
              signal: context.closeSignal,
              runRuntime: (request, requestAuth) => context.host.fleet.edgeRuntime(request, requestAuth),
            });
            const result = parseDaemonReadResult(
              method,
              method === "repo.fleet.overview.read" && auth.executionPrincipal?.role === "read-only"
                ? projectReadOnlyFleetOverview(
                    forwarded as unknown as FleetOverviewResult,
                    auth.executionPrincipal.repoId,
                  )
                : forwarded,
            );
            if (method !== "repo.task.dispatches") return result;
            const dispatches = result as DaemonGuiReadResultMap["repo.task.dispatches"];
            return {
              ...dispatches,
              dispatches: withLocalDispatchStreamEvidence(dispatches.dispatches, { rootDir: edge.canonicalRoot }),
            } as DaemonGuiReadResultMap[typeof method];
          } catch (error) {
            if (method === "repo.fleet.overview.read" && context.code(error).toUpperCase() === "CENTER_MOVED")
              throw context.hostCodedError(
                "CENTER_MOVED",
                "The configured fleet center was retired. Verify the replacement center and run ha daemon fleet edge repoint.",
              );
            if (
              method === "repo.fleet.overview.read" &&
              ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH"].includes(context.code(error))
            )
              throw context.hostCodedError(
                "replica_unavailable",
                `Fleet center unavailable: ${context.daemonErrorMessage(error)}`,
              );
            throw error;
          }
        }
        const rootDir = edge.canonicalRoot,
          binding = await context.binding(rootDir, auth, undefined, undefined, true),
          readBinding = await bindPersonalRead(binding, repoId, method, payload, () => context.binding(rootDir, auth));
        const cell = context.cells.get(repoId);
        if (cell && (method === "repo.gui.catalog.snapshot" || method === "repo.gui.catalog.preset.read")) {
          // Installed presets/adapters/files are node-local; defaults come from one authorized replica cut.
          const settings = await cell.read("repo.settings.read", {}, binding, signal),
            frame = settings as typeof settings & RepositoryReadFrame,
            catalog = openGuiCatalog({ repoId, rootDir: edge.canonicalRoot, readSettings: () => settings.settings }),
            result =
              method === "repo.gui.catalog.snapshot"
                ? await catalog.snapshot()
                : await catalog.preset(payload as never);
          return parseDaemonReadResult(method, {
            ...result,
            cut: frame.cut,
            freshness: frame.freshness,
            warning: frame.warning,
          });
        }
        if (method === "repo.fleet.overview.read")
          throw context.hostCodedError(
            "replica_unavailable",
            "Live Fleet topology is an operation of the center transport host; this edge has no local center session or delivery ledger.",
          );
        if (cell && method === "observe.tail")
          return parseDaemonReadResult(
            method,
            await cell.observeTail(
              payload,
              { userRoot: context.input.userRoot, daemonId: context.input.daemonId },
              binding,
              signal,
            ),
          );
        if (!cell || !isRepoCellReadMethod(method))
          throw context.hostCodedError("replica_unavailable", `${method} has no edge replica query.`);
        const read = await cell.read(method, payload, readBinding, signal),
          at = context.now(),
          confirmFailure = method === "repo.agenda.read" ? context.runtimeRecoveryWatch.confirmFailure(repoId) : null,
          stuck = method === "repo.agenda.read" ? context.runtimeRecoveryWatch.stuck(repoId, at) : [],
          localAlerts = [
            ...(confirmFailure ? [renderReplicaConfirmFailure(confirmFailure, at)] : []),
            ...(stuck.length ? [renderStuckRuntimeRecoveries(stuck, at)] : []),
          ];
        // Replica confirmation blocks and stuck runtime recoveries are this node's own work, so they join the agenda here.
        return parseDaemonReadResult(
          method,
          localAlerts.length && "summary" in read
            ? { ...read, summary: `${localAlerts.join("\n\n")}\n\n${String(read.summary)}` }
            : read,
        );
      }
      context.requireHostMode(repoId, repoReadCommandTopology, auth);
      await context.attemptHostRecovery(repoId);
      const cell = context.cells.get(repoId);
      if (!cell)
        throw context.hostCodedError(
          context.warming.has(repoId)
            ? "repo_warming"
            : context.unavailable.has(repoId)
              ? "repo_unavailable"
              : "repo_namespace_unknown",
          context.warming.has(repoId)
            ? context.warmingMessage(repoId)
            : (context.unavailable.get(repoId)?.lastError ?? `Unknown repo namespace: ${repoId}.`),
        );
      const cellStatus = cell.status();
      const binding = await context.binding(cellStatus.rootDir, auth);
      if (repositoryRead)
        await authorizeTaskScopedRepositoryRead({
          kind: method === "repo.fleet.overview.read" ? "fleet-overview-read" : "repository-read",
          repoId,
          cell,
          binding,
          target: method === "repo.fleet.overview.read" ? null : resolveTaskReadTargetFromMethod(method, payload),
          signal,
        });
      const readBinding = await bindPersonalRead(binding, repoId, method, payload);
      let result: unknown;
      if (method === "repo.policy.metadata.read")
        result = await readPolicyMetadata(await context.authorizationCenter());
      else if (method === "repo.tasks.claimable")
        result = await readClaimableTasks({
          repoId,
          binding,
          now: new Date().toISOString(),
          settings: (await cell.read("repo.settings.read", {}, binding, signal)).settings,
          page: (query) => cell.read("repo.tasks.list", query, binding, signal),
          readTask: async (taskId) =>
            (await cell.read("repo.tasks.runtimeContext.read", { taskId }, binding, signal)).snapshot.task,
          readAssignments: async () =>
            (
              await cell.read(
                "repo.triadic.relationGraph",
                { facet: "edges", relationType: "assigned-to", state: "active", limit: 500 },
                binding,
                signal,
              )
            ).edges,
        });
      else if (method === "repo.tasks.assignmentDirectory")
        result = await readEntityAssignmentDirectory(
          repoId,
          `task/${String(payload.taskId)}`,
          binding,
          async (taskId) =>
            (await cell.read("repo.tasks.runtimeContext.read", { taskId }, binding, signal)).snapshot.task,
        );
      else if (method === "observe.tail")
        result = await cell.observeTail(
          payload,
          {
            userRoot: context.input.userRoot,
            daemonId: context.input.daemonId,
          },
          binding,
          signal,
        );
      else if (method === "repo.gui.catalog.snapshot") result = await cell.catalog.snapshot();
      else if (method === "repo.gui.catalog.preset.read") {
        if (!isJsonObject(payload))
          throw context.hostCodedError("invalid_request", "Catalog preset payload must be JSON.");
        result = await cell.catalog.preset(payload);
      } else if (method === "repo.terminal.sessions.list") result = cell.terminal.list();
      else if (method === "repo.fleet.overview.read") {
        const warning = context.fleetVersionWarnings.get(repoId),
          fleetStatus = context.fleetCenter?.status();
        const overview = await readFleetOverviewFromHost({
          repoId,
          mode: registeredRepo?.mode ?? cellStatus.mode ?? "local",
          cell,
          binding,
          signal,
          fleetReplicas: (fleetStatus?.replicas ?? []).filter((replica) => replica.repoId === repoId),
          nodeSessions: fleetStatus?.nodeSessions ?? [],
          authorizationCenter: context.authorizationCenter,
          now: context.now(),
          userRoot: context.input.userRoot,
          daemon: context.point(),
          ...(warning
            ? {
                versionWarning: {
                  centerBuildCommit: warning.centerBuildCommit,
                  localBuildCommit: warning.localBuildCommit,
                  upgradeCommand: warning.upgradeCommand,
                },
              }
            : {}),
        });
        result =
          auth.executionPrincipal?.role === "read-only"
            ? projectReadOnlyFleetOverview(overview, auth.executionPrincipal.repoId)
            : overview;
      } else {
        if (!isRepoCellReadMethod(method))
          throw context.hostCodedError("invalid_request", `${method} is not a repository read method.`);
        if (context.watermarkReadCache && isWatermarkCachedReadMethod(method))
          return await readThroughWatermarkCache({
            cache: context.watermarkReadCache,
            repoId,
            method,
            payload,
            auth,
            binding: readBinding,
            cell,
            load: async () =>
              parseDaemonReadResult(method, await cell.read(method, payload, readBinding, context.closeSignal)),
          });
        result = await cell.read(
          method,
          method === "repo.task.dispatches" && Array.isArray(payload.taskIds)
            ? { ...payload, limit: payload.limit ?? 500 }
            : payload,
          readBinding,
          signal,
        );
      }
      return parseDaemonReadResult(method, result);
    },
  };
}
