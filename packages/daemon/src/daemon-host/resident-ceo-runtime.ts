import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { consumeKnownError, readDaemonRegistry } from "@harness-anything/kernel";
import {
  assertResidentCeoPrincipal,
  type ResidentCeoProfile,
  type ResidentCeoWatcherState,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { makeResidentCeoService } from "@harness-anything/application/internal/commands/resident-ceo.ts";
import type { AgentRuntimeSessionResult } from "./agent-runtime-contract.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import { exponentialBackoffMs, raceLifetime, runDaemonRetry } from "./daemon-retry.ts";
import { PEER_BODY_MAX_LENGTH } from "./protocol/daemon-protocol-commands.ts";
import { readLocalState } from "./repo-cell-settings-state.ts";
import { settleResidentCeoHumanChatTurn } from "./resident-ceo-action-executor.ts";
import {
  buildResidentCeoPeerPrompt,
  extractResidentCeoExecutionSummary,
  lookupOpenPeerRequest,
  makeResidentCeoApprovalGate,
  makeResidentCeoDelegationExecutor,
  settleResidentCeoPeerTurn,
  syncResidentCeoPromotedTaskOutcomes,
} from "./resident-ceo-delegation.ts";
import { openResidentCeoProfileStore } from "./resident-ceo-profile-store.ts";
import { runtimeDispatchIdentity } from "./task-dispatch-recovery.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

interface ResidentCeoWatcherStatus {
  readonly state: ResidentCeoWatcherState;
  readonly active: boolean;
  readonly repoId: string;
  readonly profileRepoId: string | null;
  readonly startedAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly lastErrorAt: string | null;
}

export interface ResidentCeoRestoreOptions {
  readonly repoId?: string;
  readonly resetEventCursor?: boolean;
}

interface ActiveResidentCeoWatcher {
  readonly controller: AbortController;
  readonly repoId: string;
  readonly principalPersonId: string;
  readonly startedAt: string;
  state: "starting" | "active" | "retrying";
  lastCheckedAt: string | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  readonly nudge: (options?: { readonly resetEventCursor?: boolean }) => void;
}

interface InFlightRestoreHandle {
  rerunRequested: boolean;
  resetEventCursor: boolean;
  readonly wake: () => void;
}

const TERMINAL_PEER_STATES = new Set<PeerRequestV1["state"]>(["ANSWERED", "DONE", "REJECTED", "PROMOTED"]);
const WATCHER_RETRY_DELAY_MS = 5_000;
const MAX_CONSECUTIVE_EDGE_LAG_RETRIES = 10;

function residentCeoDispatchKey(principalPersonId: string, wakeId: string): string {
  return `resident-ceo:${principalPersonId}:${wakeId}`;
}

function residentCeoWatcherKey(repoId: string, principalPersonId: string): string {
  return `${repoId}:${principalPersonId}`;
}

function boundPeerReplyText(text: string): string {
  return text.length <= PEER_BODY_MAX_LENGTH ? text : `${text.slice(0, PEER_BODY_MAX_LENGTH - 1)}…`;
}

function peerReplyRejectionMessage(reply: Readonly<Record<string, unknown>>): string {
  if (typeof reply.rejectionExplanation === "string" && reply.rejectionExplanation.trim().length > 0)
    return reply.rejectionExplanation;
  const nestedError = reply.error;
  if (
    nestedError !== null &&
    typeof nestedError === "object" &&
    "message" in nestedError &&
    typeof nestedError.message === "string" &&
    nestedError.message.trim().length > 0
  )
    return nestedError.message;
  return "Peer reply was not confirmed.";
}

function hasRunningResidentCeoCandidate(rootDir: string, repoId: string): boolean {
  const serialized = readLocalState(rootDir).value.residentCeoProfilesJson;
  return serialized !== undefined && serialized.includes('"running"') && serialized.includes(JSON.stringify(repoId));
}

function latestHeartbeatTimestampMs(profile: ResidentCeoProfile): number | null {
  let latest: number | null = null;
  for (const entry of profile.history ?? []) {
    if (entry.cause !== "heartbeat" || entry.status !== "succeeded") continue;
    const parsed = Date.parse(entry.completedAt ?? entry.requestedAt);
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) latest = parsed;
  }
  return latest;
}

export function createResidentCeoRuntimeController(input: {
  readonly context: DaemonHostApiContext;
  readonly guardCenterRelocation: (repoId: string, mutating: boolean) => void;
  readonly runtimeNodeId: (repoId?: string) => string;
}) {
  const { context, guardCenterRelocation, runtimeNodeId } = input;
  const residentCeoInboxWatchers = new Map<string, ActiveResidentCeoWatcher>();
  const inFlightResidentCeoWakes = new Map<string, number>();
  const inFlightResidentCeoWakeWaiters = new Map<string, (() => void)[]>();
  const residentCeoRestoringRepos = new Map<string, InFlightRestoreHandle>();
  let residentCeoTasks: Promise<void>[] = [];

  const trackResidentCeoTask = (task: Promise<void>): void => {
    residentCeoTasks.push(task);
    void task.finally(() => {
      residentCeoTasks = residentCeoTasks.filter((entry) => entry !== task);
    });
  };

  const runTrackedResidentCeoWake = async <T>(
    repoId: string,
    principalPersonId: string,
    executeWake: () => Promise<T>,
  ): Promise<T> => {
    const watcherKey = residentCeoWatcherKey(repoId, principalPersonId);
    inFlightResidentCeoWakes.set(watcherKey, (inFlightResidentCeoWakes.get(watcherKey) ?? 0) + 1);
    try {
      return await executeWake();
    } finally {
      const remaining = (inFlightResidentCeoWakes.get(watcherKey) ?? 1) - 1;
      inFlightResidentCeoWakes.set(watcherKey, remaining > 0 ? remaining : 0);
      if (remaining <= 0) {
        const waiters = inFlightResidentCeoWakeWaiters.get(watcherKey);
        if (waiters && waiters.length > 0) {
          inFlightResidentCeoWakeWaiters.set(watcherKey, []);
          for (const resolve of waiters) resolve();
        }
      }
    }
  };

  const waitForInFlightResidentCeoWake = (watcherKey: string): Promise<void> => {
    if ((inFlightResidentCeoWakes.get(watcherKey) ?? 0) === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiters = inFlightResidentCeoWakeWaiters.get(watcherKey) ?? [];
      waiters.push(resolve);
      inFlightResidentCeoWakeWaiters.set(watcherKey, waiters);
    });
  };

  const residentCeoProfiles = (repoId: string, auth: DaemonAuthenticationContext) =>
    openResidentCeoProfileStore({
      key: repoId,
      readSerialized: async () => {
        const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
        return readLocalState(cell.status().rootDir).value.residentCeoProfilesJson;
      },
      writeSerialized: async (value) => {
        if (context.closeSignal.aborted || context.closing)
          throw context.hostCodedError("repo_unavailable", "Daemon is closing; Resident CEO profile write cancelled.");
        const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId),
          binding = await context.binding(cell.status().rootDir, auth, undefined, repoId);
        if (!cell.writeResidentCeoProfilesJson)
          throw context.hostCodedError("repo_unavailable", "RepoCell has no Resident CEO profile writer.");
        await cell.writeResidentCeoProfilesJson(value, binding);
      },
    });

  context.closeSignal.addEventListener(
    "abort",
    () => {
      for (const watcher of residentCeoInboxWatchers.values()) watcher.controller.abort();
      residentCeoInboxWatchers.clear();
    },
    { once: true },
  );

  const withResidentCeoSignal = (
    auth: DaemonAuthenticationContext,
    signal?: AbortSignal,
  ): DaemonAuthenticationContext => {
    const signals = [auth.connectionSignal, signal, context.closeSignal].filter(
      (candidate): candidate is AbortSignal => candidate !== undefined,
    );
    return { ...auth, connectionSignal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) };
  };

  const acknowledgeResidentCeoPeer = async (
    repoId: string,
    requestId: string,
    auth: DaemonAuthenticationContext,
    response: string,
  ): Promise<void> => {
    const reply = await context.host.run(
      repoId,
      {
        kind: "peer-reply",
        requestId,
        claim: response,
        requestedAction: "Review this assessment and follow up if further action is needed.",
        idempotencyKey: `resident-ceo-reply-${requestId}`,
      },
      auth,
    );
    if (reply.outcome === "applied" || reply.outcome === "no_changes") return;
    if (reply.outcome === "op_rejected" && reply.code === "peer_request_transition_invalid") return;
    if (reply.outcome === "op_rejected" && reply.code === "fleet_task_rejected") {
      const cell = context.cells.get(repoId);
      if (cell?.readPeerRequest) {
        const binding = await context.binding(cell.status().rootDir, auth, undefined, repoId);
        const existing = await cell.readPeerRequest(requestId, binding, auth.connectionSignal);
        if (existing !== null && TERMINAL_PEER_STATES.has(existing.state)) return;
      }
    }
    throw context.hostCodedError(
      reply.code ?? "resident_ceo_reply_unconfirmed",
      peerReplyRejectionMessage(reply as unknown as Readonly<Record<string, unknown>>),
    );
  };

  const awaitResidentCeoRuntimeSettlement = async (
    repoId: string,
    runtimeSessionId: string,
    auth: DaemonAuthenticationContext,
    signal?: AbortSignal,
  ): Promise<AgentRuntimeSessionResult | null> => {
    const waitAuth = withResidentCeoSignal(auth, signal);
    const waitSignal = waitAuth.connectionSignal;
    return runDaemonRetry({
      run: async () => {
        const [awaitedSettled] = await Promise.allSettled([
          context.host.awaitRuntimeSessions(repoId, { runtimeSessionIds: [runtimeSessionId], mode: "all" }, waitAuth),
        ]);
        if (awaitedSettled.status === "rejected") {
          if (context.code(awaitedSettled.reason) === "runtime_session_not_found") return null;
          throw awaitedSettled.reason;
        }
        const awaited = awaitedSettled.value;
        if (
          awaited.session &&
          typeof awaited.session === "object" &&
          !Array.isArray(awaited.session) &&
          awaited.settlement &&
          typeof awaited.settlement === "object" &&
          !Array.isArray(awaited.settlement)
        )
          return awaited as unknown as AgentRuntimeSessionResult;
        if (
          Array.isArray(awaited.unavailable) &&
          awaited.unavailable.some(
            (entry) =>
              entry !== null &&
              typeof entry === "object" &&
              !Array.isArray(entry) &&
              (entry as { readonly runtimeSessionId?: unknown }).runtimeSessionId === runtimeSessionId,
          )
        )
          return null;
        const [readSettled] = await Promise.allSettled([
          context.host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, waitAuth),
        ]);
        if (readSettled.status === "rejected") {
          if (context.code(readSettled.reason) === "runtime_session_not_found") return null;
          throw readSettled.reason;
        }
        return readSettled.value;
      },
      signal: waitSignal,
      retryDelay: (settled, attempt) => {
        if (settled.ok) return null;
        const code = context.code(settled.error).toUpperCase();
        return [
          "REPLICA_UNAVAILABLE",
          "ECONNREFUSED",
          "ECONNRESET",
          "ETIMEDOUT",
          "ENOTFOUND",
          "EHOSTUNREACH",
          "EPIPE",
        ].includes(code)
          ? exponentialBackoffMs({ attempt, baseMs: 250, maxMs: 5_000 })
          : null;
      },
    });
  };

  const residentCeoService = (
    repoId: string,
    auth: Parameters<typeof context.binding>[1],
    activePeerRequest?: PeerRequestV1,
  ) => {
    const profiles = residentCeoProfiles(repoId, auth);
    const service = makeResidentCeoService({
      profiles,
      delegation: makeResidentCeoDelegationExecutor(
        {
          host: context.host,
          codedError: context.hostCodedError,
          resolveLocalNodeId: () => runtimeNodeId(repoId),
          resolveRepoRoot: () => context.cells.get(repoId)?.status().rootDir ?? null,
          now: context.now,
        },
        repoId,
        auth,
      ),
      approvalGate: makeResidentCeoApprovalGate({
        decisionProviders: context.decisionProviders,
        now: context.now,
      }),
      now: context.now,
      createId: randomUUID,
      runtime: {
        run: async (request) => {
          const receipt = await context.host.spawnRuntime(
              repoId,
              {
                runtimeInstanceId: request.runtimeInstanceId,
                model: request.model,
                ...(request.persistentSessionId ? { providerSessionId: request.persistentSessionId } : {}),
                prompt: request.message,
                permissionMode: "read-only",
                mcpPolicy: "disabled",
                cwd: { scope: "repo-root" },
                taskId: null,
                dispatchKey: residentCeoDispatchKey(request.principalPersonId, request.wakeId),
              },
              auth,
            ),
            runtimeSessionId = typeof receipt.runtimeSessionId === "string" ? receipt.runtimeSessionId : null;
          if (runtimeSessionId === null)
            throw context.hostCodedError("runtime_spawn_failed", "Resident CEO runtime did not return a session id.");
          return {
            runtimeSessionId,
            awaitResponse: async () => {
              const session = await awaitResidentCeoRuntimeSettlement(repoId, runtimeSessionId, auth);
              if (session === null || session.settlement === null || session.settlement.outcome !== "succeeded")
                throw context.hostCodedError(
                  "resident_ceo_runtime_failed",
                  session?.settlement?.reason ?? "Resident CEO runtime did not complete successfully.",
                );
              const response =
                session.result?.text?.trim() || "The request was received. No response text was produced.";
              const execution = extractResidentCeoExecutionSummary(session, {
                runtimeInstanceId: request.runtimeInstanceId,
                model: request.model,
              });
              let proposalId: string | null = null;
              if (request.peerRequestId !== undefined) {
                const currentProfile = await profiles.read(request.principalPersonId);
                if (currentProfile !== null) {
                  proposalId = await settleResidentCeoPeerTurn({
                    profile: currentProfile,
                    peerRequest:
                      activePeerRequest?.requestId === request.peerRequestId
                        ? activePeerRequest
                        : await lookupOpenPeerRequest(context.host, repoId, request.peerRequestId, auth),
                    peerRequestId: request.peerRequestId,
                    wakeId: request.wakeId,
                    response,
                    acknowledgePeer: (reqId, text) =>
                      acknowledgeResidentCeoPeer(repoId, reqId, auth, boundPeerReplyText(text)),
                    recordProposal: (draft) => service.recordProposal(request.principalPersonId, draft, repoId),
                    executeTier0Action: (actionInput) =>
                      service.executeTier0Action(request.principalPersonId, actionInput, repoId),
                    executeHaCommand: (haInput) => service.executeHaCommand(request.principalPersonId, haInput, repoId),
                    recordTier2Rejection: (rejection) =>
                      service.recordTier2Rejection(request.principalPersonId, rejection, repoId),
                    recordDeniedAction: (denied) =>
                      service.recordDeniedAction(request.principalPersonId, denied, repoId),
                  });
                } else {
                  await acknowledgeResidentCeoPeer(repoId, request.peerRequestId, auth, boundPeerReplyText(response));
                }
                return { response, persistentSessionId: session.session.providerSessionId, proposalId, execution };
              }
              if (request.cause === "human-chat") {
                const currentProfile = await profiles.read(request.principalPersonId);
                if (currentProfile !== null) {
                  const settledChat = await settleResidentCeoHumanChatTurn({
                    profile: currentProfile,
                    principalPersonId: request.principalPersonId,
                    wakeId: request.wakeId,
                    userMessage: request.message,
                    response,
                    service: {
                      executeTier0Action: (actionInput) =>
                        service.executeTier0Action(request.principalPersonId, actionInput, repoId),
                      executeHaCommand: (haInput) =>
                        service.executeHaCommand(request.principalPersonId, haInput, repoId),
                      recordProposal: (draft) => service.recordProposal(request.principalPersonId, draft, repoId),
                      recordTier2Rejection: (rejection) =>
                        service.recordTier2Rejection(request.principalPersonId, rejection, repoId),
                      recordDeniedAction: (denied) =>
                        service.recordDeniedAction(request.principalPersonId, denied, repoId),
                    },
                  });
                  const chatProposalId =
                    settledChat.actionReceipts.find((entry) => typeof entry.proposalId === "string")?.proposalId ??
                    null;
                  return {
                    response: settledChat.response,
                    persistentSessionId: session.session.providerSessionId,
                    proposalId: chatProposalId,
                    execution,
                    ...(settledChat.actionReceipts.length > 0 ? { actionReceipts: settledChat.actionReceipts } : {}),
                  };
                }
              }
              return {
                response,
                persistentSessionId: session.session.providerSessionId,
                proposalId,
                execution,
              };
            },
          };
        },
      },
    });
    return service;
  };

  const reconcileRunningResidentCeoWake = async (
    repoId: string,
    principalPersonId: string,
    profile: ResidentCeoProfile,
    auth: DaemonAuthenticationContext,
    options: { readonly waitForSettlement: boolean; readonly signal?: AbortSignal },
  ): Promise<boolean> => {
    const wake = profile.lastWake;
    if (wake?.status !== "running") return false;
    if ((inFlightResidentCeoWakes.get(residentCeoWatcherKey(repoId, principalPersonId)) ?? 0) > 0) return false;
    const targetRuntimeSessionId =
      wake.runtimeSessionId ??
      runtimeDispatchIdentity(repoId, residentCeoDispatchKey(principalPersonId, wake.wakeId)).runtimeSessionId;
    let settled: AgentRuntimeSessionResult | null;
    if (options.waitForSettlement) {
      settled = await awaitResidentCeoRuntimeSettlement(repoId, targetRuntimeSessionId, auth, options.signal);
    } else {
      const [probe] = await Promise.allSettled([
        context.host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId: targetRuntimeSessionId },
          auth,
        ),
      ]);
      if (probe.status === "rejected") {
        if (context.code(probe.reason) !== "runtime_session_not_found") throw probe.reason;
        if (runtimeNodeId(repoId) === "center") {
          settled = null;
        } else {
          const probeSignal = AbortSignal.timeout(50);
          const [centerProbe] = await Promise.allSettled([
            context.host.awaitRuntimeSessions(
              repoId,
              { runtimeSessionIds: [targetRuntimeSessionId], mode: "all" },
              withResidentCeoSignal(auth, probeSignal),
            ),
          ]);
          if (centerProbe.status === "rejected") {
            const code = context.code(centerProbe.reason);
            if (probeSignal.aborted || code === "client_disconnected" || code === "ABORT_ERR") return false;
            if (code !== "runtime_session_not_found") throw centerProbe.reason;
            settled = null;
          } else {
            const awaited = centerProbe.value;
            if (
              awaited.session &&
              typeof awaited.session === "object" &&
              !Array.isArray(awaited.session) &&
              awaited.settlement &&
              typeof awaited.settlement === "object" &&
              !Array.isArray(awaited.settlement)
            ) {
              settled = awaited as unknown as AgentRuntimeSessionResult;
            } else if (
              Array.isArray(awaited.unavailable) &&
              awaited.unavailable.some(
                (entry) =>
                  entry !== null &&
                  typeof entry === "object" &&
                  !Array.isArray(entry) &&
                  (entry as { readonly runtimeSessionId?: unknown }).runtimeSessionId === targetRuntimeSessionId,
              )
            ) {
              settled = null;
            } else {
              return false;
            }
          }
        }
      } else {
        settled = probe.value;
      }
      if (settled !== null && settled.settlement === null) return false;
    }
    if (settled === null) {
      await residentCeoService(repoId, auth).reconcileWake(principalPersonId, wake.wakeId, {
        runtimeSessionId: targetRuntimeSessionId,
        succeeded: false,
        persistentSessionId: null,
        detail: "Resident CEO runtime session was not found after restart.",
      });
      return true;
    }
    if (settled.settlement === null) return false;
    const service = residentCeoService(repoId, auth);
    const settledResponse = settled.result?.text?.trim() || "No response text was produced.";
    let proposalId: string | null = null;
    if (settled.settlement.outcome === "succeeded" && wake.peerRequestId !== undefined) {
      proposalId = await settleResidentCeoPeerTurn({
        profile,
        peerRequest: await lookupOpenPeerRequest(context.host, repoId, wake.peerRequestId, auth),
        peerRequestId: wake.peerRequestId,
        wakeId: wake.wakeId,
        response: settledResponse,
        acknowledgePeer: (reqId, text) => acknowledgeResidentCeoPeer(repoId, reqId, auth, boundPeerReplyText(text)),
        recordProposal: (draft) => service.recordProposal(principalPersonId, draft, repoId),
        executeTier0Action: (actionInput) => service.executeTier0Action(principalPersonId, actionInput, repoId),
        executeHaCommand: (haInput) => service.executeHaCommand(principalPersonId, haInput, repoId),
        recordTier2Rejection: (rejection) => service.recordTier2Rejection(principalPersonId, rejection, repoId),
        recordDeniedAction: (denied) => service.recordDeniedAction(principalPersonId, denied, repoId),
      });
    }
    await service.reconcileWake(principalPersonId, wake.wakeId, {
      runtimeSessionId: settled.session.runtimeSessionId,
      succeeded: settled.settlement.outcome === "succeeded",
      persistentSessionId: settled.session.providerSessionId,
      detail: settled.settlement.reason,
      responseText: settled.settlement.outcome === "succeeded" ? settledResponse : null,
      proposalId,
      execution: extractResidentCeoExecutionSummary(settled, {
        runtimeInstanceId: profile.runtimeInstanceId,
        model: profile.model,
      }),
    });
    return true;
  };

  const watchResidentCeoInbox = (repoId: string, principalPersonId: string): void => {
    const watcherKey = residentCeoWatcherKey(repoId, principalPersonId);
    residentCeoInboxWatchers.get(watcherKey)?.controller.abort();
    if (context.closeSignal.aborted || context.closing) return;
    const controller = new AbortController();
    const { signal } = controller;
    let activeSleepWake: AbortController | null = null;
    let activeEventWaitWake: AbortController | null = null;
    let pendingNudge = false;
    let resetEventCursorRequested = false;

    const watcherEntry: ActiveResidentCeoWatcher = {
      controller,
      repoId,
      principalPersonId,
      startedAt: context.now(),
      state: "starting",
      lastCheckedAt: null,
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastErrorAt: null,
      nudge: (options) => {
        if (signal.aborted) return;
        pendingNudge = true;
        if (options?.resetEventCursor) resetEventCursorRequested = true;
        activeSleepWake?.abort();
        if (options?.resetEventCursor) activeEventWaitWake?.abort();
      },
    };
    residentCeoInboxWatchers.set(watcherKey, watcherEntry);

    const sleepInterruptible = async (ms: number): Promise<"elapsed" | "nudged"> => {
      if (signal.aborted) signal.throwIfAborted();
      if (pendingNudge) {
        pendingNudge = false;
        return "nudged";
      }
      const wake = new AbortController();
      activeSleepWake = wake;
      const combined = AbortSignal.any([signal, wake.signal]);
      const [settled] = await Promise.allSettled([delay(Math.max(1, ms), undefined, { signal: combined, ref: false })]);
      if (activeSleepWake === wake) activeSleepWake = null;
      if (settled.status === "fulfilled") return "elapsed";
      if (signal.aborted) throw settled.reason;
      if (wake.signal.aborted) {
        pendingNudge = false;
        return "nudged";
      }
      throw settled.reason;
    };

    const currentNowMs = (): number => {
      const parsed = Date.parse(context.now());
      return Number.isFinite(parsed) ? parsed : Date.now();
    };

    // Preserve heartbeat schedule across transient retries so intermittent auth or transport
    // errors cannot perpetually push nextHeartbeat forward and starve periodic heartbeats.
    let afterRevision: number | undefined;
    let nextHeartbeat: number | null = null;
    let activeHeartbeatIntervalSec: number | null = null;
    let consecutiveLagRetries = 0;

    const runLoop = async (): Promise<void> => {
      const runIteration = async (): Promise<"continue" | "stop"> => {
        pendingNudge = false;
        if (resetEventCursorRequested) {
          resetEventCursorRequested = false;
          afterRevision = undefined;
          consecutiveLagRetries = 0;
        }
        if (context.ensureRbacResumed) await raceLifetime(context.ensureRbacResumed(), signal);
        signal.throwIfAborted();
        await raceLifetime(context.attemptHostRecovery(repoId), signal);
        signal.throwIfAborted();
        const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
        const profile = await raceLifetime(
          residentCeoProfiles(repoId, { transportKind: "unix-socket" }).read(principalPersonId),
          signal,
        );
        if (profile !== null) assertResidentCeoPrincipal(profile, principalPersonId);
        if (profile?.status !== "running" || profile.repoId !== repoId) return "stop";

        const heartbeatEnabled = profile.heartbeatIntervalSec > 0;
        const intervalMs = heartbeatEnabled ? profile.heartbeatIntervalSec * 1_000 : 0;
        if (!heartbeatEnabled) {
          nextHeartbeat = null;
          activeHeartbeatIntervalSec = 0;
        } else if (nextHeartbeat === null || activeHeartbeatIntervalSec !== profile.heartbeatIntervalSec) {
          const priorHeartbeatMs = activeHeartbeatIntervalSec === null ? latestHeartbeatTimestampMs(profile) : null;
          nextHeartbeat =
            priorHeartbeatMs !== null
              ? Math.min(currentNowMs() + intervalMs, priorHeartbeatMs + intervalMs)
              : currentNowMs() + intervalMs;
          activeHeartbeatIntervalSec = profile.heartbeatIntervalSec;
        }

        guardCenterRelocation(repoId, false);
        const auth = await raceLifetime(
          context.oidc.bind({ transportKind: "unix-socket" } as const, cell.status().rootDir),
          signal,
        );
        if (auth.sessionUnavailable) throw auth.sessionUnavailable;
        if (auth.oidcPrincipal?.personId !== principalPersonId)
          throw context.hostCodedError(
            "authentication_required",
            "Resident CEO requires its principal's local session.",
          );
        signal.throwIfAborted();
        const boundAuth = withResidentCeoSignal(auth, signal);

        if ((inFlightResidentCeoWakes.get(watcherKey) ?? 0) > 0) {
          await raceLifetime(waitForInFlightResidentCeoWake(watcherKey), signal);
          return "continue";
        }
        if (profile.lastWake?.status === "running") {
          const reconciled = await reconcileRunningResidentCeoWake(repoId, principalPersonId, profile, boundAuth, {
            waitForSettlement: true,
            signal,
          });
          if (!reconciled) await sleepInterruptible(250);
          return "continue";
        }
        await syncResidentCeoPromotedTaskOutcomes({
          host: context.host,
          repoId,
          profile,
          auth: boundAuth,
          reportOutcome: (proposalId, taskStatus, summary) =>
            residentCeoService(repoId, boundAuth).reportPromotedTaskOutcome(
              principalPersonId,
              { proposalId, taskStatus, summary },
              repoId,
            ),
        });
        if (afterRevision === undefined) {
          const page = await context.host.read(repoId, "repo.events.read", { afterRevision: 0, limit: 1 }, boundAuth);
          afterRevision = page.headRevision;
        }
        const receipt = await context.host.run(repoId, { kind: "peer-inbox", state: "OPEN", limit: 20 }, boundAuth);
        if (receipt.outcome !== "applied" && receipt.outcome !== "no_changes")
          throw context.hostCodedError(receipt.code ?? "resident_ceo_inbox_unavailable", "Peer Inbox read failed.");

        watcherEntry.state = "active";
        watcherEntry.consecutiveFailures = 0;
        watcherEntry.lastErrorCode = null;
        watcherEntry.lastErrorMessage = null;
        watcherEntry.lastErrorAt = null;
        watcherEntry.lastCheckedAt = context.now();

        const evidence =
          typeof receipt.evidence === "string"
            ? (JSON.parse(receipt.evidence) as { requests?: PeerRequestV1[] })
            : null;
        const existingProposalPeerIds = new Set((profile.proposals ?? []).map((entry) => entry.peerRequestId));
        const request = evidence?.requests?.find(
          (candidate) =>
            candidate.to.personId === principalPersonId && !existingProposalPeerIds.has(candidate.requestId),
        );
        if (request) {
          signal.throwIfAborted();
          const result = await runTrackedResidentCeoWake(repoId, principalPersonId, () =>
            residentCeoService(repoId, boundAuth, request).wake(
              principalPersonId,
              "peer-request",
              buildResidentCeoPeerPrompt(profile, request),
              request.requestId,
              repoId,
              {
                fromPersonId: request.from.personId,
                peerSummary: request.summary,
                requestText: request.structuredBody.claim || request.summary,
              },
            ),
          );
          if (result.response !== null) return "continue";
        }

        const receiptCutRevision =
          "cut" in receipt && receipt.cut && typeof receipt.cut === "object" && "revision" in receipt.cut
            ? Number((receipt.cut as { readonly revision?: unknown }).revision)
            : undefined;
        if (
          cell.status().mode === "remote-edge" &&
          receiptCutRevision !== undefined &&
          Number.isFinite(receiptCutRevision) &&
          receiptCutRevision < afterRevision
        ) {
          consecutiveLagRetries += 1;
          if (consecutiveLagRetries <= MAX_CONSECUTIVE_EDGE_LAG_RETRIES) {
            await sleepInterruptible(150);
            return "continue";
          }
          afterRevision = undefined;
          consecutiveLagRetries = 0;
        } else {
          consecutiveLagRetries = 0;
        }

        if (heartbeatEnabled && nextHeartbeat !== null) {
          const nowMs = currentNowMs();
          if (nowMs >= nextHeartbeat) {
            // Lightweight heartbeat check completed above with zero open peer requests:
            // record the check before advancing nextHeartbeat so failures retry instead of
            // silently skipping an entire interval.
            await raceLifetime(
              residentCeoService(repoId, boundAuth).recordHeartbeatCheck(
                principalPersonId,
                "Inbox checked: no open peer requests.",
                repoId,
              ),
              signal,
            );
            nextHeartbeat = nowMs + intervalMs;
          }
        }

        const waitForEvents = async (waitMs: number): Promise<boolean> => {
          if (resetEventCursorRequested) return true;
          const cursor: number = afterRevision ?? 0;
          const started = Date.now();
          const wake = new AbortController();
          activeEventWaitWake = wake;
          const waitAuth = withResidentCeoSignal(auth, AbortSignal.any([signal, wake.signal]));
          const [pageSettled] = await Promise.allSettled([
            context.host.read(repoId, "repo.events.read", { afterRevision: cursor, limit: 200, waitMs }, waitAuth),
          ]);
          if (activeEventWaitWake === wake) activeEventWaitWake = null;
          if (pageSettled.status === "rejected") {
            if (signal.aborted) throw pageSettled.reason;
            if (wake.signal.aborted) return true;
            throw pageSettled.reason;
          }
          const page = pageSettled.value;
          afterRevision = page.nextAfterRevision;
          if (page.events.length > 0) return true;
          if (Date.now() - started < waitMs) {
            const slept = await sleepInterruptible(Math.max(1, waitMs - (Date.now() - started)));
            if (slept === "nudged") return true;
          }
          return false;
        };

        if (!heartbeatEnabled) {
          // Heartbeat polling disabled (heartbeatIntervalSec === 0): remain parked on the
          // canonical event stream without periodic inbox polling or heartbeat checks.
          while (!signal.aborted) {
            if (await waitForEvents(25_000)) break;
          }
        } else {
          const waitMs = Math.max(1, Math.min(25_000, nextHeartbeat! - currentNowMs()));
          await waitForEvents(waitMs);
        }
        return "continue";
      };

      while (!signal.aborted) {
        const [settled] = await Promise.allSettled([runIteration()]);
        if (settled.status === "fulfilled") {
          if (settled.value === "stop") return;
          continue;
        }
        if (signal.aborted || context.closeSignal.aborted || context.closing) return;
        afterRevision = undefined;
        consecutiveLagRetries = 0;
        watcherEntry.state = "retrying";
        watcherEntry.consecutiveFailures += 1;
        watcherEntry.lastErrorCode = context.code(settled.reason) || "resident_ceo_watcher_error";
        watcherEntry.lastErrorMessage = context.daemonErrorMessage(settled.reason);
        watcherEntry.lastErrorAt = context.now();
        const [slept] = await Promise.allSettled([sleepInterruptible(WATCHER_RETRY_DELAY_MS)]);
        if (slept.status === "rejected") {
          if (signal.aborted || context.closeSignal.aborted || context.closing) return;
          throw slept.reason;
        }
      }
    };

    trackResidentCeoTask(
      runLoop()
        .catch(consumeKnownError)
        .finally(() => {
          if (residentCeoInboxWatchers.get(watcherKey) === watcherEntry) residentCeoInboxWatchers.delete(watcherKey);
        }),
    );
  };

  const restoreResidentCeos = (options?: ResidentCeoRestoreOptions): void => {
    if (context.closeSignal.aborted || context.closing) return;
    for (const watcher of residentCeoInboxWatchers.values()) {
      if (options?.repoId !== undefined && watcher.repoId !== options.repoId) continue;
      if (options?.resetEventCursor || watcher.state === "retrying")
        watcher.nudge({ resetEventCursor: options?.resetEventCursor === true });
    }
    for (const repo of readDaemonRegistry({ userRoot: context.input.userRoot }).repos) {
      if (options?.repoId !== undefined && repo.repoId !== options.repoId) continue;
      if (
        repo.state !== "enabled" ||
        repo.canonicalRoot === null ||
        !context.cells.has(repo.repoId) ||
        !hasRunningResidentCeoCandidate(repo.canonicalRoot, repo.repoId)
      )
        continue;
      const rootDir = repo.canonicalRoot;
      const repoId = repo.repoId;
      const existingRestore = residentCeoRestoringRepos.get(repoId);
      if (existingRestore) {
        existingRestore.rerunRequested = true;
        if (options?.resetEventCursor) existingRestore.resetEventCursor = true;
        existingRestore.wake();
        continue;
      }
      let activeSleepWake: AbortController | null = null;
      const handle: InFlightRestoreHandle = {
        rerunRequested: false,
        resetEventCursor: options?.resetEventCursor === true,
        wake: () => {
          activeSleepWake?.abort();
        },
      };
      residentCeoRestoringRepos.set(repoId, handle);
      const restoreTask = (async () => {
        const runRestoreAttempt = async (resetEventCursor: boolean): Promise<void> => {
          if (context.ensureRbacResumed) await raceLifetime(context.ensureRbacResumed(), context.closeSignal);
          if (
            context.closeSignal.aborted ||
            context.closing ||
            !context.cells.has(repoId) ||
            !hasRunningResidentCeoCandidate(rootDir, repoId)
          )
            return;
          const auth = await raceLifetime(
            context.oidc.bind({ transportKind: "unix-socket" } as const, rootDir),
            context.closeSignal,
          );
          if (context.closeSignal.aborted || context.closing) return;
          if (auth.sessionUnavailable) throw auth.sessionUnavailable;
          if (!auth.oidcPrincipal) return;
          const profile = await raceLifetime(
            residentCeoProfiles(repoId, auth).read(auth.oidcPrincipal.personId),
            context.closeSignal,
          );
          if (
            !context.closeSignal.aborted &&
            !context.closing &&
            profile?.status === "running" &&
            profile.repoId === repoId
          ) {
            const watcherKey = residentCeoWatcherKey(profile.repoId, profile.principalPersonId);
            const existingWatcher = residentCeoInboxWatchers.get(watcherKey);
            if (existingWatcher) {
              if (resetEventCursor || existingWatcher.state === "retrying") existingWatcher.nudge({ resetEventCursor });
            } else {
              watchResidentCeoInbox(profile.repoId, profile.principalPersonId);
            }
          }
        };
        let keepRunning = true;
        while (keepRunning && !context.closeSignal.aborted && !context.closing) {
          keepRunning = false;
          const resetEventCursor = handle.resetEventCursor;
          handle.rerunRequested = false;
          handle.resetEventCursor = false;
          const [settled] = await Promise.allSettled([runRestoreAttempt(resetEventCursor)]);
          if (settled.status === "fulfilled") {
            if (handle.rerunRequested) keepRunning = true;
            continue;
          }
          if (context.closeSignal.aborted || context.closing) return;
          const wake = new AbortController();
          activeSleepWake = wake;
          const [slept] = await Promise.allSettled([
            delay(WATCHER_RETRY_DELAY_MS, undefined, {
              signal: AbortSignal.any([context.closeSignal, wake.signal]),
              ref: false,
            }),
          ]);
          if (activeSleepWake === wake) activeSleepWake = null;
          if (slept.status === "rejected") {
            if (context.closeSignal.aborted || context.closing) return;
            if (!wake.signal.aborted) throw slept.reason;
          }
          keepRunning = true;
        }
      })();
      trackResidentCeoTask(
        restoreTask.catch(consumeKnownError).finally(() => {
          if (residentCeoRestoringRepos.get(repoId) === handle) residentCeoRestoringRepos.delete(repoId);
        }),
      );
    }
  };

  const inspectWatcher = (
    repoId: string,
    principalPersonId: string,
    profile: ResidentCeoProfile | null,
  ): ResidentCeoWatcherStatus => {
    const profileRepoId = profile?.repoId ?? null;
    if (profile === null || profile.status !== "running") {
      return {
        state: "inactive",
        active: false,
        repoId,
        profileRepoId,
        startedAt: null,
        lastCheckedAt: null,
        consecutiveFailures: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
        lastErrorAt: null,
      };
    }
    if (profile.repoId !== undefined && profile.repoId !== repoId) {
      return {
        state: "repo_mismatch",
        active: false,
        repoId,
        profileRepoId,
        startedAt: null,
        lastCheckedAt: null,
        consecutiveFailures: 0,
        lastErrorCode: "resident_ceo_repo_mismatch",
        lastErrorMessage: `Resident CEO profile is configured for repository ${profile.repoId}, not ${repoId}.`,
        lastErrorAt: null,
      };
    }
    const entry = residentCeoInboxWatchers.get(residentCeoWatcherKey(repoId, principalPersonId));
    if (!entry || entry.controller.signal.aborted) {
      return {
        state: "inactive",
        active: false,
        repoId,
        profileRepoId,
        startedAt: null,
        lastCheckedAt: null,
        consecutiveFailures: 0,
        lastErrorCode: "resident_ceo_watcher_inactive",
        lastErrorMessage:
          "Resident CEO profile is marked running on disk, but no inbox watcher is active in this daemon.",
        lastErrorAt: null,
      };
    }
    return {
      state: entry.state,
      active: entry.state === "active" || entry.state === "starting",
      repoId,
      profileRepoId,
      startedAt: entry.startedAt,
      lastCheckedAt: entry.lastCheckedAt,
      consecutiveFailures: entry.consecutiveFailures,
      lastErrorCode: entry.lastErrorCode,
      lastErrorMessage: entry.lastErrorMessage,
      lastErrorAt: entry.lastErrorAt,
    };
  };

  return {
    profiles: residentCeoProfiles,
    service: residentCeoService,
    reconcileRunningWake: reconcileRunningResidentCeoWake,
    runTrackedWake: runTrackedResidentCeoWake,
    startWatcher: watchResidentCeoInbox,
    stopWatcher: (repoId: string, principalPersonId: string): void => {
      residentCeoInboxWatchers.get(residentCeoWatcherKey(repoId, principalPersonId))?.controller.abort();
    },
    inspectWatcher,
    restoreResidentCeos,
    closeResidentCeos: async (): Promise<void> => {
      for (const watcher of residentCeoInboxWatchers.values()) watcher.controller.abort();
      residentCeoInboxWatchers.clear();
      for (const handle of residentCeoRestoringRepos.values()) handle.wake();
      residentCeoRestoringRepos.clear();
      while (residentCeoTasks.length > 0) {
        await Promise.allSettled([...residentCeoTasks]);
      }
    },
  };
}
