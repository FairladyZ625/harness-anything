import path from "node:path";
import { daemonRpcCommandTopology } from "./rpc-command-routing.ts";
import { readFileSync } from "node:fs";
import { runEdgeDisasterBackup, type EdgeDisasterBackupRequest } from "./fleet/disaster-backup-client.ts";
import { fleetEdgeConfigDir, readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { resolveBoundAccessToken } from "./daemon-host-binding.ts";
import { createFleetReplicaAccessTokenReader } from "./fleet/replica-token.ts";
import {
  parseFleetCenterExternalUrl,
  ledgerRepoMode,
  readFleetCenterConfig,
  retainFleetCenterCertificatePaths,
  saveFleetCenterConfig,
} from "./fleet-center-config.ts";
import { readCenterRelocationRouting, rebindCenterRelocationRouting } from "./fleet/center-relocation-command.ts";
import {
  announceSwitchoverCandidateToCenter,
  createDaemonSwitchoverControlHandler,
} from "./fleet/center-switchover-transport.ts";
import { centerMovedError, throwIfCenterMigrating, throwIfCenterRelocated } from "@harness-anything/storage";
import { annotateHostingCredentialNotice } from "./hosting-credential-readiness.ts";
import {
  isResidentCeoDelegationRead,
  parseReadOnlyRuntimeInstanceListPayload,
  requireExecutionActionScope,
} from "./runtime-execution-scope.ts";
import {
  executionCredentialRejected,
  triggerExpiredRuntimeExecutionClientSweep,
} from "./runtime-execution-credential.ts";
import { projectReadOnlyRuntimeInstanceList } from "./read-only-status-projection.ts";
import { evaluateRepoCellAction } from "./repo-cell-authorization.ts";
import {
  type AuthorizationDecision,
  consumeKnownError,
  projectRuntimeProviderHealth,
  readDaemonRegistry,
  type FleetDeviceLoginNotice,
  type RuntimeInstanceAccountCut,
} from "@harness-anything/kernel";
import { ensureRuntimeAuthInstallations } from "./runtime-instance-account-probe.ts";
import {
  effectiveResidentCeoProposalActionKind,
  explainResidentCeoProposalBlock,
  isResidentCeoApprovalGateMode,
  isResidentCeoExecutionPolicy,
  isResidentCeoHistoryCauseFilter,
  isResidentCeoMode,
  summarizeResidentCeoEffectivePermissions,
  type ResidentCeoFallbackRuntimeInstance,
  type ResidentCeoProposalStatus,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { catalogRereadReceipt } from "./gui-catalog.ts";
import { repoReadCommandTopology } from "@harness-anything/preset/internal/preset-command-contract";
import type { DaemonHost } from "./daemon-host-types.ts";
import {
  identityNodeRegistry,
  prepareFleetCenterAdmission,
  startFleetCenterAdmission,
  syncFleetEdgeMirror,
  prefetchFleetEdgeMirror,
  repointFleetEdgeMirror,
  type FleetCenterAdmissionRequest,
  type FleetEdgeSyncRequest,
  type FleetEdgeRepointRequest,
} from "./fleet-center-admission.ts";
import { probeTlsAddress, validateCertificateNames } from "./tls-listener-admission.ts";
import type { FleetEdgeRuntimeRequest } from "./fleet-edge-runtime.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  commandIdForDaemonMethod,
} from "./protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import { runReplicaConfirmedRound } from "./runtime-recovery-watch.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";
import { readAllTaskDispatchPages } from "./dispatch-read.ts";
import {
  evaluateFleetAction,
  evaluateFleetActionBatch,
  prepareBatchTaskAncestorReader,
  requireAuthorizedFleetAction,
  requireAuthorizedHostAction,
  resolveTaskReadAuthorizationScopes,
} from "./host-action-authorization.ts";
import {
  orchestrateRuntimeBatch,
  orchestrateRuntimeSessionsAwait,
  type RuntimeOrchestrationContext,
} from "./runtime-orchestration.ts";
import { buildResidentCeoHumanChatPrompt } from "./resident-ceo-action-executor.ts";
import {
  formatResidentCeoHistorySummary,
  formatResidentCeoProposalsSummary,
  formatResidentCeoStatusSummary,
} from "./resident-ceo-delegation.ts";
import { createResidentCeoRuntimeController, type ResidentCeoRestoreOptions } from "./resident-ceo-runtime.ts";
import { parseResidentCeoTrustedSendersPayload } from "./resident-ceo-ha-broker.ts";

export function createDaemonHostRuntimeApi(context: DaemonHostApiContext): {
  readonly restoreResidentCeos: (options?: ResidentCeoRestoreOptions) => void;
  readonly closeResidentCeos: () => Promise<void>;
} & Pick<
  DaemonHost,
  | "attach"
  | "spawnRuntime"
  | "cancelRuntime"
  | "steerRuntime"
  | "handoffRuntime"
  | "batchRuntime"
  | "awaitRuntimeSessions"
  | "runtimeIngress"
  | "residentCeo"
  | "terminalAttach"
  | "terminalAction"
  | "authorize"
  | "fleet"
  | "system"
  | "runtimeInstance"
  | "decisionProvider"
  | "runtimeInstanceAuth"
> {
  const hostOrchestration = (
    repoId: string,
    cell: ReturnType<typeof context.requiredCell>,
    binding: Awaited<ReturnType<typeof context.binding>>,
    auth: Parameters<typeof context.binding>[1],
  ): RuntimeOrchestrationContext => ({
    spawnRuntime: (payload) => cell.spawnRuntime(payload, binding),
    awaitRuntimeOutcome: cell.awaitRuntimeOutcome,
    readSession: (runtimeSessionId) =>
      context.host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, auth),
    codedError: context.hostCodedError,
  });
  let centerStarting = false;
  const runtimeNodeId = (repoId?: string): string => {
    if (repoId === undefined) return "center";
    const repo = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
      (candidate) => candidate.repoId === repoId,
    );
    if (!repo)
      throw context.hostCodedError("repo_namespace_unknown", `Unknown runtime repository namespace: ${repoId}.`);
    if (repo.mode !== "remote-edge") return "center";
    if (repo.canonicalRoot === null)
      throw context.hostCodedError("repo_namespace_unknown", `Runtime repository ${repoId} has no local root.`);
    const edge = readFleetEdgeConfig(context.input.userRoot, repoId);
    if (edge === null || edge.repoId !== repoId)
      throw context.hostCodedError(
        "fleet_edge_config_missing",
        `Fleet edge configuration for repository ${repoId} is unavailable or mismatched.`,
      );
    return edge.nodeId;
  };
  const authorizeCenterConfiguration = async (repoId: string, auth: Parameters<typeof context.binding>[1]) => {
    const authorityRepo = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
      (repo): repo is typeof repo & { readonly canonicalRoot: string } =>
        repo.repoId === repoId &&
        repo.state === "enabled" &&
        repo.mode !== "remote-proxy" &&
        repo.canonicalRoot !== null,
    );
    if (!authorityRepo)
      throw context.hostCodedError("repo_namespace_unknown", "Saved fleet center authority repository is not enabled.");
    await requireAuthorizedHostAction({
      kind: "daemon-fleet-center-start",
      repoId: authorityRepo.repoId,
      binding: await context.binding(authorityRepo.canonicalRoot, auth),
      actionId: `daemon-fleet-center-address:${authorityRepo.repoId}`,
      evaluatedAtCut: "fleet-center:current",
    });
  };
  const runRemoteEdgeRuntime = async (
    repoId: string,
    method: FleetEdgeRuntimeRequest["payload"]["method"],
    action: JsonObject,
    auth: Parameters<typeof context.binding>[1],
  ): Promise<JsonObject | null> => {
    const receipt = await context.forwardRuntime({
      repoId,
      method,
      action,
      auth,
      decorate:
        method === "repo.agentRuntime.spawn"
          ? (resolved, value) =>
              annotateHostingCredentialNotice(value, action, resolved.workspaceRoot, {
                repoId,
                instances: context.instances.list(),
              })
          : undefined,
    });
    if (receipt) {
      await context.scheduleScheduler.refresh(repoId);
    }
    return receipt;
  };
  const guardCenterRelocation = (repoId: string, mutating: boolean): void => {
    const userRoot = context.input?.userRoot;
    if (typeof userRoot !== "string" || userRoot.length === 0) return;
    const repoMode = readDaemonRegistry({ userRoot }).repos.find((entry) => entry.repoId === repoId)?.mode;
    throwIfCenterRelocated(userRoot, repoId, { repoMode });
    if (mutating && repoMode !== "remote-edge") throwIfCenterMigrating(userRoot, repoId);
  };
  const residentCeoRuntime = createResidentCeoRuntimeController({
    context,
    guardCenterRelocation,
    runtimeNodeId,
  });
  return {
    restoreResidentCeos: residentCeoRuntime.restoreResidentCeos,
    closeResidentCeos: residentCeoRuntime.closeResidentCeos,
    residentCeo: async (repoId, operation, payload, auth): Promise<JsonObject> => {
      context.localOnly(auth);
      const method = `repo.residentCeo.${operation}`;
      const delegationRead = isResidentCeoDelegationRead(method);
      const execution = auth.executionPrincipal;
      if (execution && (!delegationRead || execution.repoId !== repoId)) throw executionCredentialRejected();
      context.requireHostMode(repoId, commandDescriptorForAction(commandIdForDaemonMethod(method) ?? ""), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(
        repoId,
        !delegationRead && operation !== "status" && operation !== "proposals" && operation !== "history",
      );
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      const session = await context.oidc.requireSession(cell.status().rootDir),
        principalPersonId = session.personId;
      if ((execution ?? auth.oidcPrincipal)?.personId !== principalPersonId)
        throw context.hostCodedError("authorization_denied", "Resident CEO requires a signed-in person principal.");
      await context.binding(cell.status().rootDir, auth);
      const profiles = residentCeoRuntime.profiles(repoId, auth);
      const saved = await profiles.read(principalPersonId);
      const receipt = (profile: unknown, summary: string): JsonObject => ({
        ok: true,
        profile: profile as JsonObject | null,
        summary,
      });
      if (operation === "status") {
        const watcher = residentCeoRuntime.inspectWatcher(repoId, principalPersonId, saved);
        return {
          ...receipt(saved, formatResidentCeoStatusSummary(saved, watcher)),
          watcher: watcher as unknown as JsonObject,
          ...(saved
            ? {
                effectivePermissions: summarizeResidentCeoEffectivePermissions(saved) as unknown as JsonObject,
                pendingProposals: (saved.proposals ?? [])
                  .filter((entry) => entry.status === "pending_approval")
                  .map((entry) => {
                    const block = explainResidentCeoProposalBlock(saved, entry);
                    return {
                      proposalId: entry.proposalId,
                      fromPersonId: entry.fromPersonId,
                      actionKind: effectiveResidentCeoProposalActionKind(entry),
                      ...(entry.haCommand
                        ? { command: entry.haCommand.command, riskTier: entry.haCommand.riskTier }
                        : {}),
                      blockReason: block.code,
                      blockSummary: block.summary,
                      requiredTrust: block.requiredTrust,
                      senderTrust: block.currentSenderTrust,
                      remedy: block.remedy,
                    };
                  }) as unknown as JsonObject[],
              }
            : {}),
        };
      }
      if (saved?.repoId !== undefined && saved.repoId !== repoId)
        throw context.hostCodedError("invalid_field", "Open the repository configured for this resident CEO.");
      const service = residentCeoRuntime.service(
        repoId,
        operation === "chat" || operation === "delegate" ? { ...auth, connectionSignal: context.closeSignal } : auth,
      );
      if (operation === "delegations.list") {
        const result = await service.listDelegations(
          principalPersonId,
          { status: payload.status, limit: payload.limit },
          repoId,
        );
        return {
          ...receipt(execution ? null : result.profile, `${result.delegations.length} delegations.`),
          delegations: result.delegations as unknown as JsonObject[],
        };
      }
      if (
        operation === "delegation.read" ||
        operation === "delegation.cancel" ||
        (operation === "stop" && payload.delegationId !== undefined)
      ) {
        const id = payload.delegationId;
        if (typeof id !== "string" || !id.trim())
          throw context.hostCodedError("invalid_field", "delegationId is required.");
        if (operation === "delegation.read") {
          const { profile, ...details } = await service.getDelegation(principalPersonId, id, repoId);
          return {
            ...receipt(execution ? null : profile, `${id} ${details.delegation.status}`),
            ...(details as unknown as JsonObject),
          };
        }
        const { profile, ...proof } = await service.cancelDelegation(
          principalPersonId,
          id,
          typeof payload.reason === "string" ? payload.reason : undefined,
          repoId,
        );
        return {
          ...receipt(profile, `${id} cancelled. Quiescent: ${proof.quiescent}.`),
          ...(proof as unknown as JsonObject),
        };
      }
      if (operation === "history") {
        const cause = payload.cause;
        if (cause !== undefined && !isResidentCeoHistoryCauseFilter(cause))
          throw context.hostCodedError("invalid_field", "cause must be human-chat, peer-request, heartbeat, or all.");
        const limit = payload.limit;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1))
          throw context.hostCodedError("invalid_field", "limit must be a positive integer.");
        const cursor = payload.cursor;
        if (cursor !== undefined && (typeof cursor !== "string" || cursor.trim().length === 0))
          throw context.hostCodedError("invalid_field", "cursor must be a non-empty string.");
        const page = saved
          ? await service.listHistoryPage(
              principalPersonId,
              {
                ...(cause === undefined ? {} : { cause }),
                ...(limit === undefined ? {} : { limit: Number(limit) }),
                ...(cursor === undefined ? {} : { cursor: cursor.trim() }),
              },
              repoId,
            )
          : { entries: [], nextCursor: null, hasMore: false };
        return {
          ...receipt(
            saved,
            formatResidentCeoHistorySummary(page.entries, {
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              hasCursor: cursor !== undefined,
            }),
          ),
          history: page.entries as unknown as JsonObject[],
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        };
      }
      if (operation === "proposals") {
        const statusFilter =
          typeof payload.status === "string" && payload.status.trim().length > 0
            ? (payload.status.trim() as ResidentCeoProposalStatus)
            : undefined;
        const proposals = saved
          ? await service.listProposals(principalPersonId, statusFilter ? { status: statusFilter } : undefined, repoId)
          : [];
        return {
          ...receipt(saved, formatResidentCeoProposalsSummary(proposals, saved)),
          proposals: proposals as unknown as JsonObject[],
          ...(saved
            ? {
                pendingProposalBlocks: proposals
                  .filter((entry) => entry.status === "pending_approval")
                  .map((entry) => ({
                    proposalId: entry.proposalId,
                    ...explainResidentCeoProposalBlock(saved, entry),
                  })) as unknown as JsonObject[],
              }
            : {}),
        };
      }
      if (operation === "config") {
        if (saved?.lastWake?.status === "running")
          await residentCeoRuntime.reconcileRunningWake(repoId, principalPersonId, saved, auth, {
            waitForSettlement: false,
          });
        const runtimeInstanceId = String(payload.runtimeInstanceId ?? ""),
          model = String(payload.model ?? "");
        const instance = context.instances.list().find((entry) => entry.instanceId === runtimeInstanceId);
        if (!instance?.enabled || !instance.models.includes(model))
          throw context.hostCodedError("invalid_field", "Select an enabled runtime instance and one of its models.");
        const mode = payload.mode;
        if (mode !== undefined && !isResidentCeoMode(mode))
          throw context.hostCodedError("invalid_field", "mode must be advisory, supervised, or autonomous.");
        const clearSenders = payload.clearSenders;
        if (clearSenders !== undefined && typeof clearSenders !== "boolean")
          throw context.hostCodedError("invalid_field", "clearSenders must be a boolean.");
        const executionPolicy = payload.executionPolicy;
        if (executionPolicy !== undefined && !isResidentCeoExecutionPolicy(executionPolicy))
          throw context.hostCodedError("invalid_field", "executionPolicy must be advisory-only or approval-gated.");
        for (const [field, minimum] of [
          ["sessionIdleRotateSec", 0],
          ["sessionMaxInputTokens", 1],
          ["sessionMaxTurns", 1],
        ] as const) {
          const value = payload[field];
          if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < minimum))
            throw context.hostCodedError(
              "invalid_field",
              `${field} must be an integer greater than or equal to ${minimum}.`,
            );
        }
        const autoApproveSenders =
          payload.autoApproveSenders !== undefined
            ? Array.isArray(payload.autoApproveSenders) &&
              payload.autoApproveSenders.every((entry): entry is string => typeof entry === "string")
              ? payload.autoApproveSenders
              : (() => {
                  throw context.hostCodedError("invalid_field", "autoApproveSenders must be an array of person ids.");
                })()
            : undefined;
        const trustedSenders = parseResidentCeoTrustedSendersPayload(payload.trustedSenders, context.hostCodedError);
        const gateMode = payload.gateMode;
        if (gateMode !== undefined && !isResidentCeoApprovalGateMode(gateMode))
          throw context.hostCodedError("invalid_field", "gateMode must be off, secondary-guard, or auto-promote.");
        const gateProviderId = payload.gateProviderId;
        if (gateProviderId !== undefined && gateProviderId !== null && typeof gateProviderId !== "string")
          throw context.hostCodedError(
            "invalid_field",
            "gateProviderId must be a decision provider id string or null.",
          );
        const gateMinConfidence = payload.gateMinConfidence;
        if (
          gateMinConfidence !== undefined &&
          (typeof gateMinConfidence !== "number" ||
            !Number.isFinite(gateMinConfidence) ||
            gateMinConfidence <= 0 ||
            gateMinConfidence > 1)
        )
          throw context.hostCodedError("invalid_field", "gateMinConfidence must be a finite number in (0, 1].");
        const hasGateUpdate = gateMode !== undefined || gateProviderId !== undefined || gateMinConfidence !== undefined;
        const inferredGateMode =
          gateMode ??
          (mode === "autonomous" &&
          gateProviderId !== undefined &&
          gateProviderId !== null &&
          (trustedSenders === undefined || trustedSenders.length === 0)
            ? "auto-promote"
            : (saved?.approvalGate?.mode ?? "off"));
        const approvalGate = hasGateUpdate
          ? {
              mode: inferredGateMode,
              ...(gateProviderId !== undefined
                ? { providerId: gateProviderId }
                : saved?.approvalGate?.providerId !== undefined
                  ? { providerId: saved.approvalGate.providerId }
                  : {}),
              ...(gateMinConfidence !== undefined
                ? { minConfidence: gateMinConfidence }
                : saved?.approvalGate?.minConfidence !== undefined
                  ? { minConfidence: saved.approvalGate.minConfidence }
                  : {}),
            }
          : undefined;
        const profile = await service.configure(principalPersonId, {
          repoId,
          runtimeInstanceId,
          model,
          ...(payload.fallbackRuntimeInstances === undefined
            ? {}
            : {
                fallbackRuntimeInstances:
                  payload.fallbackRuntimeInstances as unknown as readonly ResidentCeoFallbackRuntimeInstance[],
              }),
          heartbeatIntervalSec:
            typeof payload.heartbeatIntervalSec === "number" ? payload.heartbeatIntervalSec : Number.NaN,
          ...(typeof payload.sessionIdleRotateSec === "number"
            ? { sessionIdleRotateSec: payload.sessionIdleRotateSec }
            : {}),
          ...(typeof payload.sessionMaxInputTokens === "number"
            ? { sessionMaxInputTokens: payload.sessionMaxInputTokens }
            : {}),
          ...(typeof payload.sessionMaxTurns === "number" ? { sessionMaxTurns: payload.sessionMaxTurns } : {}),
          ...(mode === undefined ? {} : { mode }),
          ...(clearSenders === undefined ? {} : { clearSenders }),
          ...(executionPolicy === undefined ? {} : { executionPolicy }),
          ...(payload.defaultWorkId === null || typeof payload.defaultWorkId === "string"
            ? { defaultWorkId: payload.defaultWorkId }
            : {}),
          ...(payload.defaultAgentId === null || typeof payload.defaultAgentId === "string"
            ? { defaultAgentId: payload.defaultAgentId }
            : {}),
          ...(autoApproveSenders === undefined ? {} : { autoApproveSenders }),
          ...(trustedSenders === undefined ? {} : { trustedSenders }),
          ...(approvalGate === undefined ? {} : { approvalGate }),
        });
        if (profile.status === "running") residentCeoRuntime.startWatcher(repoId, principalPersonId);
        const perms = summarizeResidentCeoEffectivePermissions(profile);
        const senderSummary =
          perms.senders.length > 0
            ? perms.senders
                .map((s) => `${s.personId}=${s.trust}${s.source === "auto-approve-legacy" ? "(auto-approve)" : ""}`)
                .join(",")
            : "none";
        const warningSuffix = perms.warnings.length > 0 ? `\nWarning: ${perms.warnings.join(" ")}` : "";
        return receipt(
          profile,
          `Resident CEO configuration saved (mode=${perms.mode}, policy=${perms.executionPolicy}, owner=${perms.owner.personId}=${perms.owner.trust}, trusted=${senderSummary}).${warningSuffix}`,
        );
      }
      if (operation === "start") {
        const profile = await service.start(principalPersonId, repoId);
        residentCeoRuntime.startWatcher(repoId, principalPersonId);
        return receipt(profile, "Resident CEO started.");
      }
      if (operation === "stop") {
        const profile = await service.stop(principalPersonId, repoId);
        residentCeoRuntime.stopWatcher(repoId, principalPersonId);
        return receipt(profile, "Resident CEO stopped.");
      }
      if (operation === "reset-session") {
        const profile = await service.resetSession(principalPersonId, repoId);
        return receipt(profile, "Resident CEO session reset; the next wake will cold-start with a state digest.");
      }
      if (operation === "approve") {
        const proposalId = String(payload.proposalId ?? "").trim();
        if (!proposalId) throw context.hostCodedError("invalid_field", "proposalId is required.");
        const approved = await service.approveProposal(
          principalPersonId,
          {
            proposalId,
            ...(typeof payload.workId === "string" ? { workId: payload.workId } : {}),
            ...(typeof payload.title === "string" ? { title: payload.title } : {}),
            ...(typeof payload.agentId === "string" ? { agentId: payload.agentId } : {}),
            ...(typeof payload.targetNodeId === "string" ? { targetNodeId: payload.targetNodeId } : {}),
            ...(typeof payload.supersedesTaskId === "string" ? { supersedesTaskId: payload.supersedesTaskId } : {}),
            ...(typeof payload.runtimeInstanceId === "string" ? { runtimeInstanceId: payload.runtimeInstanceId } : {}),
            ...(typeof payload.model === "string" ? { model: payload.model } : {}),
            ...(typeof payload.prompt === "string" ? { prompt: payload.prompt } : {}),
          },
          repoId,
        );
        const approveSummary = approved.proposal.haCommand
          ? `Approved proposal ${approved.proposal.proposalId} -> ha_command ${approved.proposal.haCommand.command}` +
            `${approved.proposal.haCommand.resultRef ? ` (${approved.proposal.haCommand.resultRef})` : ""}` +
            `${approved.proposal.dispatchError ? ` (error: ${approved.proposal.dispatchError})` : ""}.`
          : `Approved proposal ${approved.proposal.proposalId} -> task/${approved.proposal.promotedTaskId}` +
            `${approved.proposal.supersededTaskId ? ` (superseded task/${approved.proposal.supersededTaskId})` : ""}` +
            `${approved.proposal.supersedeError ? ` (supersede error: ${approved.proposal.supersedeError})` : ""}` +
            `${approved.proposal.dispatchedTargetNodeId ? ` (assigned to node/${approved.proposal.dispatchedTargetNodeId})` : ""}` +
            `${approved.proposal.dispatchRuntimeSessionId ? ` (dispatched ${approved.proposal.dispatchRuntimeSessionId})` : ""}` +
            `${approved.proposal.dispatchError ? ` (dispatch error: ${approved.proposal.dispatchError})` : ""}.`;
        return {
          ...receipt(approved.profile, approveSummary),
          proposal: approved.proposal as unknown as JsonObject,
          promotedTaskId: approved.proposal.promotedTaskId,
          supersededTaskId: approved.proposal.supersededTaskId ?? null,
          supersedeError: approved.proposal.supersedeError ?? null,
          dispatchedTargetNodeId: approved.proposal.dispatchedTargetNodeId ?? null,
          dispatchRuntimeSessionId: approved.proposal.dispatchRuntimeSessionId,
          dispatchError: approved.proposal.dispatchError,
        };
      }
      if (operation === "reject") {
        const proposalId = String(payload.proposalId ?? "").trim();
        const reason = String(payload.reason ?? "").trim();
        if (!proposalId) throw context.hostCodedError("invalid_field", "proposalId is required.");
        if (!reason) throw context.hostCodedError("invalid_field", "Rejection reason (--reason) is required.");
        const rejected = await service.rejectProposal(principalPersonId, { proposalId, reason }, repoId);
        return {
          ...receipt(rejected.profile, `Rejected proposal ${rejected.proposal.proposalId}: ${reason}`),
          proposal: rejected.proposal as unknown as JsonObject,
        };
      }
      const message = String(payload.message ?? "").trim();
      if (!message) throw context.hostCodedError("invalid_field", "A chat message is required.");
      const external = operation === "delegate" || payload.callerId !== undefined || payload.callerKind !== undefined;
      if (!external && saved?.status === "running" && saved.lastWake?.status === "running")
        await residentCeoRuntime.reconcileRunningWake(repoId, principalPersonId, saved, auth, {
          waitForSettlement: false,
        });
      const { profile, ...result } = await service.submitDelegation(
        principalPersonId,
        {
          external,
          callerId: payload.callerId,
          callerKind: payload.callerKind,
          idempotencyKey: payload.idempotencyKey,
          message,
          prompt: saved ? buildResidentCeoHumanChatPrompt(saved, message, external) : message,
          ...(operation === "chat" && payload.detach === true ? { detach: true } : {}),
        },
        repoId,
      );
      return { ...receipt(profile, result.response ?? result.delegation.status), ...(result as unknown as JsonObject) };
    },
    attach: async (repoId, runtimeSessionId, afterCursor, auth) => {
      context.requireHostMode(repoId, repoReadCommandTopology, auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, false);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      await context.binding(cell.status().rootDir, auth);
      return cell.attach(runtimeSessionId, afterCursor, auth.connectionSignal);
    },
    spawnRuntime: async (repoId, payload, auth) => {
      const edgeReceipt = await runRemoteEdgeRuntime(repoId, "repo.agentRuntime.spawn", payload, auth);
      if (edgeReceipt) return edgeReceipt;
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      const receipt = await cell.spawnRuntime(
        payload,
        await context.binding(cell.status().rootDir, auth, undefined, repoId),
        undefined,
        undefined,
        auth.connectionSignal,
      );
      return annotateHostingCredentialNotice(receipt, payload, cell.status().rootDir, {
        repoId,
        instances: context.instances.list(),
      });
    },
    cancelRuntime: async (repoId, payload, auth) => {
      const edgeReceipt = await runRemoteEdgeRuntime(repoId, "repo.agentRuntime.cancel", payload, auth);
      if (edgeReceipt) return edgeReceipt;
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-cancel"), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      return cell.cancelRuntime(
        payload,
        await context.binding(cell.status().rootDir, auth, undefined, repoId),
        undefined,
        undefined,
        auth.connectionSignal,
      );
    },
    steerRuntime: async (repoId, payload, auth) => {
      const edgeReceipt = await runRemoteEdgeRuntime(repoId, "repo.agentRuntime.steer", payload, auth);
      if (edgeReceipt) return edgeReceipt;
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-steer"), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      return cell.steerRuntime(
        payload,
        await context.binding(cell.status().rootDir, auth, undefined, repoId),
        undefined,
        undefined,
        auth.connectionSignal,
      );
    },
    handoffRuntime: async (repoId, payload, auth) => {
      const edgeReceipt = await runRemoteEdgeRuntime(repoId, "repo.agentRuntime.handoff", payload, auth);
      if (edgeReceipt) return edgeReceipt;
      context.requireHostMode(repoId, commandDescriptorForAction(`runtime-handoff-${String(payload.operation)}`), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      return cell.handoffRuntime(
        payload,
        await context.binding(cell.status().rootDir, auth, undefined, repoId),
        undefined,
        undefined,
        auth.connectionSignal,
      );
    },
    batchRuntime: async (repoId, payload, auth) => {
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-batch"), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      const binding = await context.binding(cell.status().rootDir, auth, undefined, repoId);
      await requireAuthorizedHostAction({
        kind: "runtime-batch",
        repoId,
        binding,
        actionId: `runtime-batch:${repoId}`,
        evaluatedAtCut: `repository:${repoId}:current`,
      });
      return orchestrateRuntimeBatch(payload, hostOrchestration(repoId, cell, binding, auth));
    },
    awaitRuntimeSessions: async (repoId, payload, auth) => {
      const edgeReceipt = await runRemoteEdgeRuntime(repoId, "repo.agentRuntime.sessions.await", payload, auth);
      if (edgeReceipt) return edgeReceipt;
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-sessions-await"), auth);
      await context.attemptHostRecovery(repoId);
      context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      return orchestrateRuntimeSessionsAwait(payload, {
        readSession: (runtimeSessionId) =>
          context.host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, auth),
        readTaskDispatches: (taskIds) =>
          readAllTaskDispatchPages((facets) =>
            context.host.read(
              repoId,
              "repo.task.dispatches",
              { taskIds: taskIds as string[], limit: 16, ...facets },
              auth,
            ),
          ),
        signalVersion: () =>
          context.requiredCell(context.cells, context.warming, context.unavailable, repoId).runtimeSignalVersion(),
        awaitSignal: async (observedVersion) => {
          await context.waitForWarming(repoId);
          return context
            .requiredCell(context.cells, context.warming, context.unavailable, repoId)
            .awaitRuntimeSignal(observedVersion);
        },
        connectionSignal: auth.connectionSignal,
        codedError: context.hostCodedError,
      });
    },
    runtimeIngress: async (repoId, action, auth) => {
      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, true);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      const receipt = await cell.runtimeIngress(
        action,
        await context.binding(cell.status().rootDir, auth, undefined, repoId),
        undefined,
        undefined,
        auth.connectionSignal,
      );
      if (
        cell.status().mode === "local" &&
        action.kind === "event" &&
        action.type === "runtime_session_outcome_observed" &&
        receipt.outcome === "applied"
      ) {
        void context
          .decisionPointExecutorFor(repoId, cell.status().rootDir)
          .settle(
            cell,
            receipt.event as unknown as Extract<
              import("@harness-anything/kernel").AgentRuntimeEventV1,
              { readonly type: "runtime_session_outcome_observed" }
            >,
          )
          .catch((error: unknown) => console.error(error));
        if (context.sessionCenter) void triggerExpiredRuntimeExecutionClientSweep(context.sessionCenter);
      }
      return receipt;
    },
    terminalAttach: async (repoId, { sessionId, afterSeq, daemonGeneration }, auth) => {
      context.requireHostMode(repoId, repoReadCommandTopology, auth);
      await context.attemptHostRecovery(repoId);
      guardCenterRelocation(repoId, false);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      await context.binding(cell.status().rootDir, auth);
      return cell.terminal.attach(sessionId, afterSeq, daemonGeneration);
    },
    terminalAction: async (repoId, method, payload, auth) => {
      if (
        method === "repo.gui.catalog.reread" &&
        readDaemonRegistry({ userRoot: context.input.userRoot }).repos.some(
          (repo) => repo.repoId === repoId && repo.state === "enabled" && repo.mode === "remote-edge",
        )
      ) {
        const snapshot = await context.host.read(repoId, "repo.gui.catalog.snapshot", {}, auth);
        const digest = snapshot.catalogDigest as string;
        return catalogRereadReceipt({
          repoId,
          beforeDigest: digest,
          afterDigest: digest,
          observedAt: new Date().toISOString(),
          rejected: typeof payload.expectedDigest === "string" && payload.expectedDigest !== digest,
        }) as JsonObject;
      }
      const commandTopology = daemonRpcCommandTopology(method);
      context.requireHostMode(repoId, commandTopology, auth);
      await context.attemptHostRecovery(repoId);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId),
        serverBinding = await context.binding(
          cell.status().rootDir,
          auth,
          undefined,
          commandTopology.commandClass === "repo-read" ? undefined : repoId,
        );
      if (method === "repo.gui.catalog.reread") return cell.catalog.reread(payload) as Promise<JsonObject>;
      const kind =
          method === "repo.terminal.spawn"
            ? "terminal-spawn"
            : method === "repo.terminal.input"
              ? "terminal-input"
              : method === "repo.terminal.resize"
                ? "terminal-resize"
                : method === "repo.terminal.terminate"
                  ? "terminal-terminate"
                  : null,
        authorizationDecision = kind
          ? await requireAuthorizedHostAction({
              kind,
              repoId,
              binding: serverBinding,
              actionId: `${kind}:${String(payload.idempotencyKey ?? payload.sessionId ?? "current")}`,
              evaluatedAtCut: `repository:${repoId}:current`,
            })
          : null,
        authorizedBinding = authorizationDecision ? { ...serverBinding, authorizationDecision } : serverBinding,
        frame = (result: JsonObject): JsonObject =>
          authorizationDecision
            ? { ...result, authorizationDecision: authorizationDecision as unknown as JsonObject }
            : result;
      if (method === "repo.terminal.spawn") return frame(await cell.terminal.spawn(payload, authorizedBinding));
      if (method === "repo.terminal.input") return frame(cell.terminal.input(payload, authorizedBinding));
      if (method === "repo.terminal.resize") return frame(cell.terminal.resize(payload, authorizedBinding));
      if (method === "repo.terminal.detach") return cell.terminal.detach(payload);
      if (method === "repo.terminal.terminate") return frame(cell.terminal.terminate(payload, authorizedBinding));
      throw context.hostCodedError("unsupported_command", `Unsupported terminal or catalog method: ${method}.`);
    },
    authorize: async (repoId, kind, auth, target) => {
      guardCenterRelocation(repoId, false);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
      const binding = await context.binding(cell.status().rootDir, auth);
      const scopes = await resolveTaskReadAuthorizationScopes(cell, target, auth.connectionSignal);
      if (binding.executionPrincipal)
        for (const entityRef of scopes)
          requireExecutionActionScope(binding.executionPrincipal, {
            kind,
            ...(entityRef === undefined ? {} : { taskId: entityRef.slice("task/".length) }),
          });
      const readTask = await prepareBatchTaskAncestorReader(cell, scopes, auth.connectionSignal);
      if (kind === "repository-read" || kind === "fleet-overview-read")
        return evaluateFleetActionBatch({
          kind,
          binding,
          repoId,
          scopes,
          evaluatedAtCut: `repository:${repoId}:current`,
          ...(readTask === undefined ? {} : { readTask }),
          ...(target?.opaqueDenial === true ? { opaqueDenial: true } : {}),
        });
      let decision: AuthorizationDecision | undefined;
      for (const entityRef of scopes) {
        const taskId = entityRef?.slice("task/".length);
        decision =
          taskId !== undefined
            ? await evaluateRepoCellAction({
                action: { kind, taskId },
                binding,
                actionId: `${kind}:${repoId}:${taskId}`,
                repoId,
                revision: cell.status().ledgerRevision ?? 0,
                now: new Date().toISOString(),
                ...(readTask === undefined ? {} : { readTask }),
              })
            : await evaluateFleetAction({
                kind,
                binding,
                actionId: `${kind}:${repoId}`,
                evaluatedAtCut: `repository:${repoId}:current`,
                repoId,
              });
        if (decision.outcome === "denied") return decision;
      }
      return decision!;
    },
    fleet: {
      readCenterExternalAddress: async (auth) => {
        const config = readFleetCenterConfig(context.input.userRoot, context.input.daemonId);
        if (!config) return { ok: true, externalUrl: null };
        await authorizeCenterConfiguration(config.repoId, auth);
        const importedRouting = readCenterRelocationRouting(config.stateRoot, config.repoId);
        return { ok: true, externalUrl: config.externalUrl ?? importedRouting?.externalUrl ?? null };
      },
      readCenterState: async (auth) => {
        const config = readFleetCenterConfig(context.input.userRoot, context.input.daemonId);
        if (!config)
          return {
            ok: true,
            running: false,
            port: null,
            bind: null,
            externalUrl: null,
            repoId: null,
            quotaBytes: null,
            certificateSource: null,
            uploads: null,
          };
        await authorizeCenterConfiguration(config.repoId, auth);
        const loginListener = context.loginListenerCertificate();
        return {
          ok: true,
          running: context.fleetCenter !== null,
          port: config.port,
          bind: config.bind,
          externalUrl: config.externalUrl ?? null,
          repoId: config.repoId,
          quotaBytes: config.quotaBytes,
          uploads: context.fleetCenter?.status().uploads ?? null,
          certificateSource:
            loginListener !== null && loginListener.certificateFile === config.certPath ? "login-listener" : "explicit",
        };
      },
      setCenterExternalAddress: async (payload, auth) => {
        if (centerStarting)
          throw context.hostCodedError(
            "fleet_center_running",
            "Fleet center configuration is already changing on this daemon; wait for that operation to finish.",
          );
        centerStarting = true;
        try {
          const config = readFleetCenterConfig(context.input.userRoot, context.input.daemonId);
          if (!config)
            throw context.hostCodedError(
              "fleet_center_unavailable",
              "Start the fleet center before setting its external address.",
            );
          await authorizeCenterConfiguration(config.repoId, auth);
          const externalUrl = parseFleetCenterExternalUrl(String(payload.externalUrl));
          validateCertificateNames(readFileSync(config.certPath), [
            new URL(externalUrl).hostname.replace(/^\[|\]$/gu, ""),
          ]);
          saveFleetCenterConfig(context.input.userRoot, context.input.daemonId, { ...config, externalUrl });
          const reachable = await probeTlsAddress(externalUrl);
          return {
            ok: true,
            externalUrl,
            ...(reachable
              ? { warning: null }
              : {
                  warning:
                    `The center could not reach ${externalUrl} from this machine. This can be caused by hairpin NAT; ` +
                    "the address is saved, but each edge node must still be able to reach it.",
                }),
          };
        } finally {
          centerStarting = false;
        }
      },
      startCenter: async (payload, auth) => {
        if (centerStarting)
          throw context.hostCodedError(
            "fleet_center_running",
            "A fleet center start is already in progress on this daemon; wait for its receipt before retrying.",
          );
        centerStarting = true;
        let releaseCertificates: (() => void) | undefined;
        try {
          const rawRequest = payload as unknown as FleetCenterAdmissionRequest["payload"];
          if ((rawRequest.keyPath === undefined) !== (rawRequest.certPath === undefined))
            throw context.hostCodedError(
              "invalid_field",
              "Fleet TLS takes --key and --cert together; pass both, or neither to reuse the login service certificate.",
            );
          const authorityRepoId = rawRequest.repoId,
            authorityRepo = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
              (repo): repo is typeof repo & { readonly canonicalRoot: string } =>
                repo.repoId === authorityRepoId &&
                repo.state === "enabled" &&
                repo.mode !== "remote-proxy" &&
                repo.canonicalRoot !== null,
            );
          if (!authorityRepo)
            throw context.hostCodedError(
              "repo_namespace_unknown",
              "Fleet center requires one enabled authority repository.",
            );
          const authorizationDecision = await requireAuthorizedHostAction({
            kind: "daemon-fleet-center-start",
            repoId: authorityRepo.repoId,
            binding: await context.binding(authorityRepo.canonicalRoot, auth),
            actionId: `daemon-fleet-center-start:${authorityRepo.repoId}`,
            evaluatedAtCut: "fleet-center:current",
          });
          const loginListener = rawRequest.keyPath === undefined ? context.loginListenerCertificate() : null;
          const certificate =
            rawRequest.keyPath !== undefined
              ? { keyPath: rawRequest.keyPath, certPath: rawRequest.certPath as string }
              : loginListener !== null
                ? { keyPath: loginListener.certificateKeyFile, certPath: loginListener.certificateFile }
                : null;
          if (certificate === null)
            throw context.hostCodedError(
              "rbac_listener_invalid",
              "The start carried no certificate and the login service has no listener certificate to reuse; configure the login listener first, or pass --key and --cert.",
            );
          const activatingCenter = ledgerRepoMode(context.input.userRoot, context.input.daemonId) === "local";
          const stateRootForRouting = rawRequest.stateRoot ?? path.join(context.input.userRoot, "fleet"),
            externalUrl =
              rawRequest.externalUrl ??
              readFleetCenterConfig(context.input.userRoot, context.input.daemonId)?.externalUrl ??
              readCenterRelocationRouting(stateRootForRouting, authorityRepoId)?.externalUrl,
            request = {
              ...rawRequest,
              keyPath: certificate.keyPath,
              certPath: certificate.certPath,
              ...(externalUrl === undefined ? {} : { externalUrl: parseFleetCenterExternalUrl(externalUrl) }),
            };
          releaseCertificates = retainFleetCenterCertificatePaths(
            context.input.userRoot,
            request.certPath,
            request.keyPath,
          );
          const prepared = await prepareFleetCenterAdmission({
            host: context.host,
            storage: context.input.storage,
            buildDraining: context.input.buildDraining,
            onDeliverySettled: context.input.onRepoStatusChange,
            onNodeDisconnected: (nodeId) => {
              void context.scheduleScheduler.notifyNodeDisconnected(nodeId).catch(consumeKnownError);
              context.triggerCenterReviewFallback?.("fleet-node-disconnected");
            },
            recordTraffic: context.input.recordTraffic,
            onRequestStarted: context.input.onFleetRequestStarted,
            onRequestSettled: context.input.onFleetRequestSettled,
            ...(context.input.authenticateExecutionPrincipal
              ? { authenticateExecutionPrincipal: context.input.authenticateExecutionPrincipal }
              : {}),
            userRoot: context.input.userRoot,
            writerEpochLease: context.writerEpochLease,
            onSwitchoverControl: createDaemonSwitchoverControlHandler({
              userRoot: context.input.userRoot,
              stateRoot: stateRootForRouting,
              withReplicaSyncFence: context.withReplicaSyncFence,
              closeCell: context.closeCell,
              attachLocalRepo: async (canonicalRootDir, targetRepoId) => {
                await context.attach(canonicalRootDir, targetRepoId, "local");
              },
              resetWriterEpochCache: context.resetWriterEpochHandle,
              rebindRouting: (params) =>
                rebindCenterRelocationRouting({
                  ...params,
                  userRoot: context.input.userRoot,
                  daemonId: context.input.daemonId,
                  stateRoot: stateRootForRouting,
                }),
              now: context.now,
            }),
            payload: request,
            nodes: {
              ...identityNodeRegistry(context.authorizationCenter),
              loginAuthority: (nodeId) => context.oidc.discovery(nodeId),
              ...(context.oidc.revokeDeviceSessions
                ? { revokeDeviceSessions: (nodeId: string) => context.oidc.revokeDeviceSessions!(nodeId) }
                : {}),
              ...(context.oidc.receiveDeviceNotice
                ? {
                    deviceLoginNotice: (nodeId: string, personId: string, notice: FleetDeviceLoginNotice) =>
                      context.oidc.receiveDeviceNotice!(nodeId, personId, notice),
                  }
                : {}),
              verifyHuman: (auth) => context.oidc.bind(auth),
              ...(context.oidc.bindReplica
                ? { verifyReplica: (auth: DaemonAuthenticationContext) => context.oidc.bindReplica!(auth) }
                : {}),
              createMemberEdgeJoin: (repos, person, token) =>
                context.accessAdmin.createMemberEdgeJoin(repos, person, token),
              edgeJoinStatus: (input) => context.accessAdmin.edgeJoinStatus(input),
              edgeJoin: (input) =>
                context.accessAdmin.admitEdgeJoin({
                  joinId: input.joinId,
                  inviteToken: input.inviteToken,
                  ...(input.recovery ? { recovery: input.recovery } : {}),
                  accessToken: input.accessToken,
                }),
            },
          });
          await context.waitForWarming(authorityRepoId);
          if (!context.input?.userRoot || centerMovedError(context.input.userRoot, authorityRepoId) === null)
            context.requiredCell(context.cells, context.warming, context.unavailable, authorityRepoId);
          const replaced = context.fleetCenter !== null;
          if (context.fleetCenter) {
            const previous = context.fleetCenter;
            context.fleetCenter = null;
            await context.accessAdmin.stopEdgeJoinTunnels();
            await previous.close();
          }
          try {
            const started = await startFleetCenterAdmission(prepared);
            try {
              saveFleetCenterConfig(context.input.userRoot, context.input.daemonId, {
                port: started.center.port,
                bind: request.bind ?? "127.0.0.1",
                ...(request.externalUrl ? { externalUrl: request.externalUrl } : {}),
                keyPath: path.resolve(request.keyPath),
                certPath: path.resolve(request.certPath),
                repoId: request.repoId,
                quotaBytes: request.quotaBytes,
                stateRoot: path.resolve(started.stateRoot),
              });
              if (activatingCenter) {
                const localCells = [...context.cells].filter(([, cell]) => cell.status().mode === "local");
                await Promise.all(localCells.map(([repoId]) => context.closeCell(repoId)));
                if (localCells.length > 0) await context.refreshRegistry();
              }
              releaseCertificates();
              releaseCertificates = undefined;
            } catch (error) {
              await started.center.close();
              throw error;
            }
            context.fleetCenter = started.center;
            context.triggerCenterReviewFallback?.("fleet-center-started");
            await context.accessAdmin.resumeEdgeJoinTunnels(started.center.port);
            if (authorityRepo.mode === "remote-edge") {
              const edgeConfig = readFleetEdgeConfig(context.input.userRoot, authorityRepo.repoId);
              if (edgeConfig) {
                const candidateTokenReader = createFleetReplicaAccessTokenReader({
                  config: edgeConfig,
                  configDir: fleetEdgeConfigDir(context.input.userRoot, authorityRepo.repoId),
                  readUserAccessToken: async (rejectedAccessToken) =>
                    resolveBoundAccessToken(
                      await context.oidc.bind(auth, authorityRepo.canonicalRoot, undefined, rejectedAccessToken),
                    ),
                });
                const discoveredLogin = context.oidc.discovery(edgeConfig.nodeId);
                await announceSwitchoverCandidateToCenter({
                  userRoot: context.input.userRoot,
                  repoId: authorityRepo.repoId,
                  canonicalRoot: authorityRepo.canonicalRoot,
                  listenerPort: started.center.port,
                  listenerBind: request.bind ?? "127.0.0.1",
                  ...(request.externalUrl ? { listenerExternalUrl: request.externalUrl } : {}),
                  listenerCertPath: path.resolve(request.certPath),
                  ...(discoveredLogin?.url ? { fallbackLoginUrl: discoveredLogin.url } : {}),
                  ...(discoveredLogin?.certificate ? { fallbackLoginCertificate: discoveredLogin.certificate } : {}),
                  ...(discoveredLogin?.servername ? { fallbackLoginServername: discoveredLogin.servername } : {}),
                  readAccessToken: candidateTokenReader,
                });
              }
            }
            const externalAddressReachable = request.externalUrl
              ? await probeTlsAddress(request.externalUrl)
              : undefined;
            return {
              schema: "command-receipt/v2",
              ok: true,
              command: "daemon-fleet-center-start",
              outcome: "applied",
              port: started.center.port,
              bind: request.bind ?? "127.0.0.1",
              ...(request.externalUrl ? { externalUrl: request.externalUrl } : {}),
              ...(externalAddressReachable === false
                ? {
                    externalAddressWarning:
                      `The center could not reach ${request.externalUrl} from this machine. This can be caused by hairpin NAT; ` +
                      "the address is saved, but each edge node must still be able to reach it.",
                  }
                : {}),
              stateRoot: started.stateRoot,
              quotaBytes: request.quotaBytes,
              replicas: started.center.status().replicas,
              replaced,
              serviceStatus: "listening",
              authorizationDecision: authorizationDecision as unknown as JsonObject,
            };
          } catch (error) {
            throw context.hostCodedError(
              "fleet_center_start_failed",
              `Fleet center is not listening; start failed: ${error instanceof Error ? error.message : String(error)}. ` +
                "The last successfully saved configuration is retained for daemon restart; no automatic rollback was performed.",
            );
          }
        } finally {
          releaseCertificates?.();
          centerStarting = false;
        }
      },
      edgeDisasterBackup: async (payload, auth) => {
        context.localOnly(auth);
        const request = payload as unknown as EdgeDisasterBackupRequest,
          registered = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
            (repo) => repo.repoId === request.repoId && repo.state === "enabled" && repo.mode === "remote-edge",
          );
        if (
          !registered?.canonicalRoot ||
          canonicalRoot(registered.canonicalRoot) !== canonicalRoot(request.workspaceRoot)
        )
          throw context.hostCodedError(
            "repo_mode_read_only",
            "Fleet disaster backup requires the matching enabled remote-edge registration.",
          );
        if (request.operation === "restore") {
          if (!path.isAbsolute(request.isolationRoot) || request.isolationRoot.includes("\0"))
            throw context.hostCodedError(
              "invalid_field",
              "Provide an absolute isolation directory for the recovery drill.",
            );
          if (request.manifestSha256 !== undefined && !/^[0-9a-f]{64}$/u.test(request.manifestSha256))
            throw context.hostCodedError("invalid_field", "The manifest digest must be a hexadecimal SHA-256.");
        }
        return runEdgeDisasterBackup({ userRoot: context.input.userRoot, request, signal: auth.connectionSignal });
      },
      edgeSync: async (payload, auth) => {
        const request = payload as unknown as FleetEdgeSyncRequest["payload"] & {
            readonly repoint?: unknown;
            readonly prefetch?: unknown;
          },
          repoint = request.repoint === true,
          prefetch = request.prefetch === true,
          registered = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find(
            (repo) => repo.repoId === request.repoId && repo.state === "enabled",
          ),
          registeredRoot = registered?.canonicalRoot;
        if (
          prefetch &&
          (!registered ||
            registered.mode !== "remote-edge" ||
            typeof registeredRoot !== "string" ||
            canonicalRoot(request.workspaceRoot) !== canonicalRoot(registeredRoot))
        )
          throw context.hostCodedError(
            "repo_mode_read_only",
            "Fleet edge prefetch requires the matching enabled remote-edge registration.",
          );
        if (
          !registered ||
          registered.mode !== "remote-edge" ||
          typeof registeredRoot !== "string" ||
          canonicalRoot(request.workspaceRoot) !== canonicalRoot(registeredRoot)
        )
          throw context.hostCodedError(
            "repo_mode_read_only",
            repoint
              ? "Fleet edge repoint requires the matching enabled remote-edge registration."
              : "Fleet edge sync requires the matching enabled remote-edge registration.",
          );
        context.localOnly(auth);
        // Ensure startup repository attachments have settled before sync/repoint starts or waits on
        // the resident replica stream; otherwise startReplicaSyncs() defers and waitForFleetReplicaReady()
        // observes no live stream and surfaces stale on-disk replica-health failures.
        if (context.initialAttachments && !context.initialAttachmentsSettled?.())
          await context.startInitialAttachments();
        const persistedConfig = readFleetEdgeConfig(context.input.userRoot, request.repoId),
          edgeRoot = registeredRoot as string;
        if (prefetch) {
          const readPrefetchToken = persistedConfig
            ? createFleetReplicaAccessTokenReader({
                config: persistedConfig,
                configDir: fleetEdgeConfigDir(context.input.userRoot, request.repoId),
                readUserAccessToken: async (rejectedAccessToken) =>
                  resolveBoundAccessToken(await context.oidc.bind(auth, edgeRoot, undefined, rejectedAccessToken)),
              })
            : undefined;
          return prefetchFleetEdgeMirror(
            {
              userRoot: context.input.userRoot,
              workspaceRoot: edgeRoot,
              payload: {
                repoId: request.repoId,
                ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
              },
            },
            readPrefetchToken,
          );
        }
        if (repoint) {
          const { workspaceRoot: _workspaceRoot, repoint: _repoint, ...repointPayload } = request;
          const repointReceipt = await repointFleetEdgeMirror(
            {
              userRoot: context.input.userRoot,
              workspaceRoot: edgeRoot,
              payload: repointPayload as FleetEdgeRepointRequest["payload"],
            },
            context.withReplicaSyncFence,
            context.repointStreamHooks(request.repoId),
          );
          residentCeoRuntime.restoreResidentCeos({
            repoId: request.repoId,
            resetEventCursor: true,
          });
          return repointReceipt;
        }
        const syncRequest = request as FleetEdgeSyncRequest["payload"],
          matchingConfig =
            persistedConfig?.repoId === syncRequest.repoId &&
            persistedConfig.host === syncRequest.host &&
            persistedConfig.port === syncRequest.port &&
            persistedConfig.nodeId === syncRequest.nodeId
              ? persistedConfig
              : null,
          effectiveSyncPayload: FleetEdgeSyncRequest["payload"] =
            matchingConfig?.spkiPinOnly &&
            matchingConfig.caPath === syncRequest.caPath &&
            (!syncRequest.spkiSha256 || syncRequest.spkiSha256 === matchingConfig.spkiSha256)
              ? { ...syncRequest, spkiSha256: matchingConfig.spkiSha256, spkiPinOnly: true }
              : syncRequest,
          readAccessToken = createFleetReplicaAccessTokenReader({
            config: {
              ...effectiveSyncPayload,
              ...(matchingConfig?.loginUrl ? { loginUrl: matchingConfig.loginUrl } : {}),
              ...(matchingConfig?.loginRealm ? { loginRealm: matchingConfig.loginRealm } : {}),
              ...(matchingConfig?.loginServername ? { loginServername: matchingConfig.loginServername } : {}),
              ...(matchingConfig?.loginCertificate ? { loginCertificate: matchingConfig.loginCertificate } : {}),
            },
            configDir: fleetEdgeConfigDir(context.input.userRoot, syncRequest.repoId),
            readUserAccessToken: async (rejectedAccessToken) =>
              resolveBoundAccessToken(
                await context.oidc.bind(auth, syncRequest.workspaceRoot, undefined, rejectedAccessToken),
              ),
          });
        const receipt = await syncFleetEdgeMirror(
          { userRoot: context.input.userRoot, payload: effectiveSyncPayload },
          readAccessToken,
          () => context.startReplicaSyncs(),
          context.edgeSyncConfigFence,
        );
        await runReplicaConfirmedRound({
          reconcile: async () => {
            const result = await context.forwardRuntime({
              repoId: syncRequest.repoId,
              method: "repo.agentRuntime.overview",
              action: {},
              operation: "reconcile",
              auth: { transportKind: "unix-socket" },
            });
            if (!result)
              throw context.hostCodedError("fleet_edge_config_invalid", "The registered remote-edge is unavailable.");
          },
          observeRecovery: (failures) =>
            context.runtimeRecoveryWatch.observe(syncRequest.repoId, failures, context.now()),
          triggers: [() => context.scheduleScheduler.refresh(syncRequest.repoId)],
        });
        residentCeoRuntime.restoreResidentCeos({
          repoId: syncRequest.repoId,
          resetEventCursor: true,
        });
        return receipt;
      },
      edgeRuntime: async (payload, auth) => {
        context.localOnly(auth);
        const request = payload as unknown as FleetEdgeRuntimeRequest["payload"],
          receipt = await runRemoteEdgeRuntime(request.repoId, request.method, request.action, auth);
        if (!receipt)
          throw context.hostCodedError(
            "repo_mode_read_only",
            "Fleet runtime requires an enabled remote-edge registration.",
          );
        return receipt;
      },
    },
    system: context.system,
    runtimeInstance: async (method, payload, auth, repoId) => {
      const readOnlyExecution = auth.executionPrincipal?.role === "read-only";
      let parsedReadOnlyList: { readonly all: boolean } | null = null;
      if (auth.executionPrincipal) {
        if (!readOnlyExecution) throw executionCredentialRejected();
        if (method !== "daemon.runtimeInstance.list") throw executionCredentialRejected("read-only-allowlist");
        if (repoId !== undefined && repoId !== auth.executionPrincipal.repoId) throw executionCredentialRejected();
        parsedReadOnlyList = parseReadOnlyRuntimeInstanceListPayload(payload);
      }
      const operation = method.replace("daemon.runtimeInstance.", ""),
        effectiveRepoId = repoId ?? auth.executionPrincipal?.repoId,
        nodeId = runtimeNodeId(effectiveRepoId),
        actionKind =
          operation === "hostingCredential.set" || operation === "hostingCredential.unset"
            ? `runtime-instance-${operation === "hostingCredential.set" ? "hosting-credential-set" : "hosting-credential-unset"}`
            : ["create", "list", "show", "update", "delete"].includes(operation)
              ? `runtime-instance-${operation}`
              : null;
      if (!actionKind)
        throw context.hostCodedError("unsupported_command", `Unsupported runtime instance method: ${method}.`);
      const authorizationDecision = await requireAuthorizedFleetAction({
        kind: actionKind,
        userRoot: context.input.userRoot,
        auth,
        actionId: `${actionKind}:${String(payload.instanceId ?? "catalog")}`,
        evaluatedAtCut: "runtime-instances:current",
        now: context.now(),
      });
      const needsInstallationWitness =
        !readOnlyExecution &&
        ((payload.probe === true && actionKind !== "runtime-instance-show") ||
          actionKind === "runtime-instance-create" ||
          (actionKind === "runtime-instance-update" &&
            (payload.installationId !== undefined || context.instances.recordedInstallations() === null)) ||
          (actionKind === "runtime-instance-list" && context.instances.recordedInstallations() === null));
      if (needsInstallationWitness) await context.instances.refreshInstallations();
      else if (
        !readOnlyExecution &&
        actionKind === "runtime-instance-show" &&
        payload.probe === true &&
        typeof payload.instanceId === "string"
      )
        await ensureRuntimeAuthInstallations({
          config: context.instances.read(payload.instanceId),
          discover: context.instances.discover,
          refreshInstallations: context.instances.refreshInstallations,
          requireSubscription: false,
        });
      const commandPayload = parsedReadOnlyList ?? payload;
      const clearFreezeOnly =
        operation === "update" &&
        payload.clearFreeze === true &&
        typeof payload.instanceId === "string" &&
        Object.keys(payload).every((key) => key === "kind" || key === "instanceId" || key === "clearFreeze");
      const rawReceipt = (await context.instances.command({
        ...commandPayload,
        kind: clearFreezeOnly ? "runtime-instance-show" : actionKind,
      })) as JsonObject;
      const receipt: JsonObject = clearFreezeOnly
        ? { ...rawReceipt, summary: `runtime-instance-update: ${String(payload.instanceId)} (freeze cleared)` }
        : rawReceipt;
      if (operation === "update" && payload.clearFreeze === true && typeof payload.instanceId === "string")
        context.runtimePorts.runtimeProviderHealth.reset(payload.instanceId, context.now());
      const withHealth = (value: unknown): unknown => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
        const instance = value as Record<string, unknown>;
        return typeof instance.instanceId === "string"
          ? {
              ...instance,
              providerHealth: {
                ...context.runtimePorts.runtimeProviderHealth.get(instance.instanceId),
                nodeId,
              },
            }
          : value;
      };
      const instances = Array.isArray(receipt.instances) ? receipt.instances.map(withHealth) : undefined;
      if (readOnlyExecution)
        return projectReadOnlyRuntimeInstanceList({
          instances: (instances ?? []) as readonly Record<string, unknown>[],
          nodeId,
          now: context.now(),
        });
      const instance = receipt.instance === undefined ? undefined : withHealth(receipt.instance),
        summary =
          instances === undefined
            ? receipt.summary
            : [
                receipt.summary,
                "",
                "NODE\tID\tNAME\tKIND\tMODEL\tENABLED\tHEALTH\tREASON\tRECOVER AT",
                ...(instances as Record<string, unknown>[]).map((row) => {
                  const health = row.providerHealth as Record<string, unknown>,
                    stringField = (value: unknown): string | null => (typeof value === "string" ? value : null),
                    projected = projectRuntimeProviderHealth(
                      {
                        frozen: health.frozen === true,
                        cooldownUntil: stringField(health.cooldownUntil),
                        frozenUntil: stringField(health.frozenUntil),
                        quotaExhaustedUntil: stringField(health.quotaExhaustedUntil),
                        reason: stringField(health.reason),
                      },
                      context.now(),
                    );
                  return [
                    health.nodeId,
                    row.instanceId,
                    row.name,
                    row.kindId,
                    Array.isArray(row.models) ? row.models.join(",") : "",
                    row.enabled ? "enabled" : "disabled",
                    projected.status,
                    projected.reason ?? "-",
                    projected.recoverAt ?? "-",
                  ].join("\t");
                }),
              ]
                .filter((value): value is string => typeof value === "string")
                .join("\n");
      return {
        ...receipt,
        ...(operation === "list" ? { nodeId } : {}),
        ...(instances === undefined ? {} : { instances }),
        ...(instance === undefined ? {} : { instance }),
        ...(summary === undefined ? {} : { summary }),
        ...(operation === "update" && payload.clearFreeze === true ? { providerHealthCleared: true } : {}),
        authorizationDecision: authorizationDecision as unknown as JsonObject,
      } as JsonObject;
    },
    decisionProvider: async (method, payload, auth) => {
      context.localOnly(auth);
      const operation = method.replace("daemon.provider.", ""),
        actionKind = ["create", "list", "show", "update", "probe", "delete"].includes(operation)
          ? `provider-${operation}`
          : null;
      if (!actionKind) throw context.hostCodedError("unsupported_command", `Unsupported provider method: ${method}.`);
      const authorizeProvider = (kind: string) =>
        requireAuthorizedFleetAction({
          kind,
          userRoot: context.input.userRoot,
          auth,
          actionId: `${kind}:${String(payload.providerId ?? "current")}`,
          evaluatedAtCut: "host:current",
        });
      const authorizationDecision = await (actionKind === "provider-show"
        ? authorizeProvider("provider-show")
        : authorizeProvider(actionKind));
      return {
        ...((await context.decisionProviders.command({ ...payload, kind: actionKind })) as JsonObject),
        authorizationDecision: authorizationDecision as unknown as JsonObject,
      };
    },
    runtimeInstanceAuth: async (repoId, method, payload, auth) => {
      const operation = method.slice("repo.runtimeInstance.auth.".length);
      if (!["login", "logout"].includes(operation))
        throw context.hostCodedError("unsupported_command", `Unsupported runtime auth method: ${method}.`);
      context.requireHostMode(repoId, daemonRpcCommandTopology(method), auth);
      await context.attemptHostRecovery(repoId);
      const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId),
        serverBinding = await context.binding(cell.status().rootDir, auth);
      const instanceId = context.requiredText(payload.instanceId, "instanceId"),
        actionKind = operation === "logout" ? "runtime-instance-logout" : "runtime-instance-login",
        authorizationDecision = await requireAuthorizedHostAction({
          kind: actionKind,
          repoId,
          binding: serverBinding,
          actionId: `${actionKind}:${instanceId}`,
          evaluatedAtCut: `repository:${repoId}:current`,
        });
      await ensureRuntimeAuthInstallations({
        config: context.instances.read(instanceId),
        discover: context.instances.discover,
        refreshInstallations: context.instances.refreshInstallations,
      });
      const command = context.instances.prepareAuthCommand(instanceId, operation as "login" | "logout"),
        env = Object.fromEntries(
          Object.entries(command.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        idempotencyKey = context.requiredText(payload.idempotencyKey, "idempotencyKey");
      let sessionCut: RuntimeInstanceAccountCut | undefined;
      const result = cell.terminal.spawnTrusted(
        {
          idempotencyKey,
          name: `${command.name} · ${operation === "logout" ? "Sign out" : "Sign in"}`,
          executablePath: command.executablePath,
          args: command.args,
          env,
          cwd: command.cwd,
          publicCwd: `runtime-instance:${command.instanceId}`,
          profile: "runtime-auth",
          onBeforeSpawn: () => {
            context.instances.rejectActiveAuthSession(command.instanceId);
          },
          onAdmitted: () => {
            sessionCut =
              context.instances.beginAuthSession(
                command.instanceId,
                idempotencyKey,
                command.accountCut,
                operation as "login" | "logout",
              ) ?? undefined;
          },
          onExit: (exitCode) => {
            context.instances.completeAuthSession(
              command.instanceId,
              idempotencyKey,
              operation as "login" | "logout",
              exitCode,
              sessionCut ?? command.accountCut,
            );
          },
        },
        { ...serverBinding, authorizationDecision },
      ) as JsonObject;
      return { ...result, authorizationDecision: authorizationDecision as unknown as JsonObject };
    },
  };
}
