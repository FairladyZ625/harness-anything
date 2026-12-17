import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { consumeKnownError, readDaemonRegistry } from "@harness-anything/kernel";
import {
  assertResidentCeoPrincipal,
  assertResidentCeoWakeActive,
  type ResidentCeoProfile,
  type ResidentCeoWatcherState,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { makeResidentCeoService } from "@harness-anything/application/internal/commands/resident-ceo.ts";
import { canSwitchResidentCeoInstance, residentCeoSettlementCode } from "./resident-ceo-runtime-failure.ts";
import type { AgentRuntimeSessionResult } from "./agent-runtime-contract.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import { exponentialBackoffMs, raceLifetime, runDaemonRetry } from "./daemon-retry.ts";
import { createMailboxWakePump, type MailboxWakePumpEntry } from "./mailbox-wake-pump.ts";
import { PEER_BODY_MAX_LENGTH } from "./protocol/daemon-protocol-commands.ts";
import { readLocalState } from "./repo-cell-settings-state.ts";
import {
  buildResidentCeoCrossInstanceReadFollowupPrompt,
  buildResidentCeoReadFollowupPrompt,
  mergeResidentCeoExecutionSummaries,
  settleResidentCeoHumanChatTurn,
  shouldContinueResidentCeoDelegationReadFollowup,
} from "./resident-ceo-action-executor.ts";
import {
  buildResidentCeoCommanderReportPrompt,
  completePersonInboxItem,
  selectNextCommanderReportItem,
  settleResidentCeoCommanderReportTurn,
  type ActiveCommanderReportWake,
} from "./resident-ceo-commander-report.ts";
import {
  buildResidentCeoPeerPrompt,
  extractResidentCeoExecutionSummary,
  lookupOpenPeerRequest,
  makeResidentCeoApprovalGate,
  makeResidentCeoDelegationExecutor,
  readResidentCeoGateVerifiedTaskContext,
  settleResidentCeoPeerTurn,
  syncResidentCeoPromotedTaskOutcomes,
} from "./resident-ceo-delegation.ts";
import { isResidentCeoAcceptedWriteOutcome, residentCeoReceiptFailureMessage } from "./resident-ceo-ha-broker.ts";
import { openResidentCeoHistoryStore } from "./resident-ceo-history-store.ts";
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
  readonly entry: MailboxWakePumpEntry;
  readonly repoId: string;
  readonly principalPersonId: string;
}

interface InFlightRestoreHandle {
  rerunRequested: boolean;
  resetEventCursor: boolean;
  readonly wake: () => void;
}

interface ResidentCeoProviderFaultRetryOptions {
  readonly maxRetries?: number;
  readonly backoffMs?: (retryIndex: number) => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface ActiveResidentCeoWakeHandle {
  readonly repoId: string;
  readonly principalPersonId: string;
  readonly wakeId: string;
  readonly abortController: AbortController;
  readonly stopController: AbortController;
  currentRuntimeSessionId: string | null;
  readonly runtimeSessionIds: Set<string>;
  readonly stopCancelledSessionIds: Set<string>;
}

const TERMINAL_PEER_STATES = new Set<PeerRequestV1["state"]>(["ANSWERED", "DONE", "REJECTED", "PROMOTED"]);
const WATCHER_RETRY_DELAY_MS = 5_000;
const MAX_CONSECUTIVE_EDGE_LAG_RETRIES = 10;
const OIDC_REFRESH_LEAD_MS = 30_000;
const PROVIDER_FAULT_MAX_RETRIES = 2;
const FRESH_HOST_AUTH_ARG_INDEX = new Map<string, number>([
  ["run", 2],
  ["read", 3],
  ["spawnRuntime", 2],
  ["cancelRuntime", 2],
  ["steerRuntime", 2],
  ["handoffRuntime", 2],
  ["residentCeo", 3],
  ["runtimeInstance", 2],
  ["decisionProvider", 2],
  ["configureNodeAutoClaim", 1],
  ["awaitRuntimeSessions", 2],
  ["runtimeIngress", 2],
]);

function residentCeoDispatchKey(principalPersonId: string, wakeId: string): string {
  return `resident-ceo:${principalPersonId}:${wakeId}`;
}

function residentCeoWatcherKey(repoId: string, principalPersonId: string): string {
  return `${repoId}:${principalPersonId}`;
}

function defaultProviderFaultBackoffMs(turnOffset: number): number {
  const exponent = Math.max(0, turnOffset - 1) * 2;
  return exponentialBackoffMs({ attempt: exponent, baseMs: 1_000, maxMs: 3_000 });
}

async function defaultProviderFaultWait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return;
  }
  await delay(ms, undefined, { signal, ref: false });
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
  return residentCeoReceiptFailureMessage(reply, "Peer reply was not confirmed.");
}

function hasRunningResidentCeoCandidate(rootDir: string, repoId: string): boolean {
  const serialized = readLocalState(rootDir).value.residentCeoProfilesJson;
  return serialized !== undefined && serialized.includes('"running"') && serialized.includes(JSON.stringify(repoId));
}

export function createResidentCeoRuntimeController(input: {
  readonly context: DaemonHostApiContext;
  readonly guardCenterRelocation: (repoId: string, mutating: boolean) => void;
  readonly runtimeNodeId: (repoId?: string) => string;
  readonly providerFaultRetry?: ResidentCeoProviderFaultRetryOptions;
}) {
  const { context, guardCenterRelocation, runtimeNodeId } = input;
  const maxProviderFaultRetries = Math.max(0, input.providerFaultRetry?.maxRetries ?? PROVIDER_FAULT_MAX_RETRIES);
  const providerFaultBackoffMs = input.providerFaultRetry?.backoffMs ?? defaultProviderFaultBackoffMs;
  const providerFaultWait = input.providerFaultRetry?.wait ?? defaultProviderFaultWait;
  const mailboxPump = createMailboxWakePump({
    closeSignal: context.closeSignal,
    isClosing: () => context.closing,
    now: context.now,
    retryDelayMs: WATCHER_RETRY_DELAY_MS,
    errorCode: (error) => context.code(error) || "resident_ceo_watcher_error",
    errorMessage: (error) => context.daemonErrorMessage(error),
  });
  const residentCeoInboxWatchers = new Map<string, ActiveResidentCeoWatcher>();
  const handledCommanderReportItems = new Set<string>();
  const residentCeoRestoringRepos = new Map<string, InFlightRestoreHandle>();
  const activeResidentCeoWakes: ActiveResidentCeoWakeHandle[] = [];

  const notifyCancelledResidentCeoWakes = (repoId: string, serializedProfiles: string): string[] => {
    const stoppedSessionIds: string[] = [];
    if (activeResidentCeoWakes.length === 0) return stoppedSessionIds;
    const parsed: unknown = JSON.parse(serializedProfiles);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return stoppedSessionIds;
    const profilesByPerson = parsed as Record<string, ResidentCeoProfile | undefined>;
    for (const wake of activeResidentCeoWakes) {
      if (wake.repoId !== repoId) continue;
      const profile = profilesByPerson[wake.principalPersonId];
      if (!profile) continue;
      if (profile.status !== "running") {
        const stopError = context.hostCodedError("resident_ceo_stopped", "Resident CEO was stopped.");
        if (!wake.abortController.signal.aborted) wake.abortController.abort(stopError);
        if (!wake.stopController.signal.aborted) wake.stopController.abort(stopError);
        if (wake.currentRuntimeSessionId !== null && !wake.stopCancelledSessionIds.has(wake.currentRuntimeSessionId)) {
          wake.stopCancelledSessionIds.add(wake.currentRuntimeSessionId);
          stoppedSessionIds.push(wake.currentRuntimeSessionId);
        }
        continue;
      }
      if (wake.abortController.signal.aborted) continue;
      const delegation = profile.delegations?.find((entry) => entry.wake.wakeId === wake.wakeId);
      if (delegation?.status === "cancelled") {
        wake.abortController.abort(
          context.hostCodedError(
            "resident_ceo_delegation_cancelled",
            delegation.cancellationReason ?? "The delegation has been cancelled.",
          ),
        );
      }
    }
    return stoppedSessionIds;
  };

  const trackResidentCeoTask = (task: Promise<void>): void => {
    mailboxPump.trackTask(task);
  };

  const runTrackedResidentCeoWake = async <T>(
    repoId: string,
    principalPersonId: string,
    executeWake: () => Promise<T>,
  ): Promise<T> => mailboxPump.runSingleFlight(residentCeoWatcherKey(repoId, principalPersonId), executeWake);

  const waitForInFlightResidentCeoWake = (watcherKey: string): Promise<void> => mailboxPump.waitForInFlight(watcherKey);

  const withResidentCeoSignal = (
    auth: DaemonAuthenticationContext,
    signal?: AbortSignal,
  ): DaemonAuthenticationContext => {
    const signals = [auth.connectionSignal, signal, context.closeSignal].filter(
      (candidate): candidate is AbortSignal => candidate !== undefined,
    );
    return { ...auth, connectionSignal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) };
  };

  const currentNowMs = (): number => {
    const parsed = Date.parse(context.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  };

  const createFreshAuthResolver = (
    repoId: string,
    initialAuth: DaemonAuthenticationContext,
  ): ((signal?: AbortSignal) => Promise<DaemonAuthenticationContext>) => {
    let currentAuth: DaemonAuthenticationContext = initialAuth;
    const expectedPersonId = initialAuth.oidcPrincipal?.personId ?? null;
    let refreshInFlight: Promise<DaemonAuthenticationContext> | null = null;

    return async (signal?: AbortSignal): Promise<DaemonAuthenticationContext> => {
      const attachSignal = (resolved: DaemonAuthenticationContext): DaemonAuthenticationContext =>
        signal ? withResidentCeoSignal(resolved, signal) : resolved;
      if (currentAuth.executionPrincipal != null || expectedPersonId === null) {
        return attachSignal(currentAuth);
      }
      if (
        currentAuth.oidcPrincipal &&
        currentAuth.oidcPrincipal.personId === expectedPersonId &&
        currentAuth.oidcPrincipal.expiresAt - currentNowMs() > OIDC_REFRESH_LEAD_MS
      ) {
        return attachSignal(currentAuth);
      }
      if (refreshInFlight === null) {
        const {
          oidcPrincipal: _stalePrincipal,
          localSessionAccessToken: _staleToken,
          replicaReadPrincipal: _staleReplicaPrincipal,
          replicaReadDenied: _staleReplicaDenied,
          sessionUnavailable: _staleUnavailable,
          ...transportAuth
        } = currentAuth;
        const refreshSignal = withResidentCeoSignal(transportAuth).connectionSignal;
        refreshInFlight = (async () => {
          if (!context.oidc?.bind) {
            throw context.hostCodedError(
              "authentication_required",
              "Resident CEO requires an active local session renewal port.",
            );
          }
          const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
          const refreshed = await raceLifetime(context.oidc.bind(transportAuth, cell.status().rootDir), refreshSignal);
          if (refreshed.sessionUnavailable) throw refreshed.sessionUnavailable;
          if (
            !refreshed.oidcPrincipal ||
            refreshed.oidcPrincipal.personId !== expectedPersonId ||
            refreshed.oidcPrincipal.expiresAt <= currentNowMs()
          ) {
            throw context.hostCodedError(
              "authentication_required",
              "Resident CEO requires its principal's active local session.",
            );
          }
          currentAuth = { ...transportAuth, ...refreshed };
          return currentAuth;
        })().finally(() => {
          refreshInFlight = null;
        });
      }
      return attachSignal(await raceLifetime(refreshInFlight, signal));
    };
  };

  const residentCeoProfiles = (
    repoId: string,
    auth: DaemonAuthenticationContext | (() => Promise<DaemonAuthenticationContext>),
  ) =>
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
          resolvedAuth = typeof auth === "function" ? await auth() : auth,
          binding = await context.binding(cell.status().rootDir, resolvedAuth, undefined, repoId);
        if (!cell.writeResidentCeoProfilesJson)
          throw context.hostCodedError("repo_unavailable", "RepoCell has no Resident CEO profile writer.");
        await cell.writeResidentCeoProfilesJson(value, binding);
        for (const runtimeSessionId of notifyCancelledResidentCeoWakes(repoId, value)) {
          const current = await context.host.read(
            repoId,
            "repo.agentRuntime.sessions.read",
            { runtimeSessionId },
            resolvedAuth,
          );
          if (current.settlement == null) {
            await context.host.cancelRuntime(
              repoId,
              { runtimeSessionId, reason: "Resident CEO was stopped." },
              resolvedAuth,
            );
          }
        }
      },
    });

  context.closeSignal.addEventListener(
    "abort",
    () => {
      residentCeoInboxWatchers.clear();
      for (const wake of activeResidentCeoWakes) {
        const error = context.hostCodedError("repo_unavailable", "Daemon is closing; Resident CEO turn cancelled.");
        wake.abortController.abort(error);
        wake.stopController.abort(error);
      }
      activeResidentCeoWakes.length = 0;
    },
    { once: true },
  );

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
    if (isResidentCeoAcceptedWriteOutcome(reply.outcome)) return;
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
    resolveAuth?: (signal?: AbortSignal) => Promise<DaemonAuthenticationContext>,
  ): Promise<AgentRuntimeSessionResult | null> => {
    const waitSignal = withResidentCeoSignal(auth, signal).connectionSignal;
    const resolveWaitAuth = async (): Promise<DaemonAuthenticationContext> =>
      resolveAuth ? resolveAuth(signal) : withResidentCeoSignal(auth, signal);
    return runDaemonRetry({
      run: async () => {
        const waitAuth = await resolveWaitAuth();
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
        const readAuth = await resolveWaitAuth();
        const [readSettled] = await Promise.allSettled([
          context.host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, readAuth),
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

  const residentCeoHistory = (repoId: string) => {
    const cell = context.requiredCell(context.cells, context.warming, context.unavailable, repoId);
    return openResidentCeoHistoryStore({ rootDir: cell.status().rootDir });
  };

  const residentCeoService = (
    repoId: string,
    auth: Parameters<typeof context.binding>[1],
    activePeerRequest?: PeerRequestV1,
    activeCommanderReport?: ActiveCommanderReportWake,
  ) => {
    const resolveFreshAuth = createFreshAuthResolver(repoId, auth);
    const freshHost = new Proxy(context.host, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || typeof value !== "function") return value;
        const authIndex = FRESH_HOST_AUTH_ARG_INDEX.get(prop);
        if (authIndex === undefined) return value;
        return async (...args: unknown[]) => {
          const nextArgs = [...args];
          nextArgs[authIndex] = await resolveFreshAuth();
          return Reflect.apply(value, target, nextArgs);
        };
      },
    });
    const profiles = residentCeoProfiles(repoId, resolveFreshAuth);
    const history = residentCeoHistory(repoId);
    const service = makeResidentCeoService({
      profiles,
      history,
      syncPromotedTasks: async (profile) =>
        syncResidentCeoPromotedTaskOutcomes({
          host: freshHost,
          repoId,
          profile,
          auth,
          persistOutcome: auth.executionPrincipal == null,
          now: context.now,
          reportOutcome: async (proposalId, taskStatus, summary, deliveryCommitSha, executionId) => {
            const result = await residentCeoService(repoId, await resolveFreshAuth()).reportPromotedTaskOutcome(
              profile.principalPersonId,
              { proposalId, taskStatus, summary, deliveryCommitSha, executionId },
              repoId,
            );
            return result.profile;
          },
        }),
      delegation: makeResidentCeoDelegationExecutor(
        {
          host: freshHost,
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
        readVerifiedTaskContext: (taskId) =>
          readResidentCeoGateVerifiedTaskContext({
            host: freshHost,
            repoId,
            auth,
            taskId,
          }),
        now: context.now,
      }),
      now: context.now,
      createId: randomUUID,
      runtime: {
        trackOwnerWake: (person, run) => runTrackedResidentCeoWake(repoId, person, run),
        trackTask: trackResidentCeoTask,
        isActive: async (runtimeSessionId) => {
          const result = await freshHost.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId }, auth);
          return result.settlement == null;
        },
        cancel: async (runtimeSessionId, reason) => {
          let activeRetrySessionId: string | null = null;
          for (const wake of activeResidentCeoWakes) {
            if (wake.repoId === repoId && wake.runtimeSessionIds.has(runtimeSessionId)) {
              wake.abortController.abort(context.hostCodedError("resident_ceo_delegation_cancelled", reason));
              if (wake.currentRuntimeSessionId !== null && wake.currentRuntimeSessionId !== runtimeSessionId) {
                activeRetrySessionId = wake.currentRuntimeSessionId;
              }
              break;
            }
          }
          await freshHost.cancelRuntime(repoId, { runtimeSessionId, reason }, auth);
          if (activeRetrySessionId !== null) {
            await freshHost.cancelRuntime(repoId, { runtimeSessionId: activeRetrySessionId, reason }, auth);
          }
        },
        run: async (request) => {
          const baseDispatchKey = residentCeoDispatchKey(request.principalPersonId, request.wakeId);
          const wakeHandle: ActiveResidentCeoWakeHandle = {
            repoId,
            principalPersonId: request.principalPersonId,
            wakeId: request.wakeId,
            abortController: new AbortController(),
            stopController: new AbortController(),
            currentRuntimeSessionId: null,
            runtimeSessionIds: new Set(),
            stopCancelledSessionIds: new Set(),
          };
          const backoffSignal = AbortSignal.any([context.closeSignal, wakeHandle.abortController.signal]);
          const settlementSignal = AbortSignal.any([context.closeSignal, wakeHandle.stopController.signal]);
          const fallbacks = request.fallbackRuntimeInstances ?? [];
          const defaults = new Map(
            fallbacks.length ? context.instances.list().map((row) => [row.instanceId, row.defaultModel] as const) : [],
          );
          const candidates = [
            { runtimeInstanceId: request.runtimeInstanceId, model: request.model },
            ...fallbacks.map(({ runtimeInstanceId, model }) => ({
              runtimeInstanceId,
              model: model ?? defaults.get(runtimeInstanceId) ?? request.model,
            })),
          ];
          let candidateIndex = 0;
          let retries = 0;
          let persistentSessionId = request.persistentSessionId;
          const candidate = () => candidates[candidateIndex]!;
          const ensureWakeActive = async (
            wake: ActiveResidentCeoWakeHandle,
            cancelSessionIdOnStop?: string,
          ): Promise<void> => {
            const currentProfile = await profiles.read(wake.principalPersonId);
            if (
              wake.stopController.signal.aborted ||
              (currentProfile !== null && currentProfile.status !== "running")
            ) {
              if (cancelSessionIdOnStop !== undefined && !wake.stopCancelledSessionIds.has(cancelSessionIdOnStop)) {
                wake.stopCancelledSessionIds.add(cancelSessionIdOnStop);
                const freshAuth = await resolveFreshAuth();
                const current = await context.host.read(
                  repoId,
                  "repo.agentRuntime.sessions.read",
                  { runtimeSessionId: cancelSessionIdOnStop },
                  freshAuth,
                );
                if (current.settlement == null) {
                  await context.host.cancelRuntime(
                    repoId,
                    { runtimeSessionId: cancelSessionIdOnStop, reason: "Resident CEO was stopped." },
                    freshAuth,
                  );
                }
              }
              throw wake.stopController.signal.reason instanceof Error
                ? wake.stopController.signal.reason
                : context.hostCodedError("resident_ceo_stopped", "Resident CEO was stopped.");
            }
            const abortSignal = AbortSignal.any([context.closeSignal, wake.abortController.signal]);
            if (abortSignal.aborted) {
              throw abortSignal.reason instanceof Error
                ? abortSignal.reason
                : context.hostCodedError("resident_ceo_delegation_cancelled", "The delegation has been cancelled.");
            }
            if (currentProfile !== null) assertResidentCeoWakeActive(currentProfile, wake.wakeId);
          };
          // The candidate index only advances. Spawn and settlement share one retry budget.
          const advance = async (error: unknown) => {
            const code = context.code(error);
            if (!canSwitchResidentCeoInstance(code)) throw error;
            await ensureWakeActive(wakeHandle);
            if (code === "provider_fault" && retries < maxProviderFaultRetries) {
              retries += 1;
              await providerFaultWait(providerFaultBackoffMs(retries), backoffSignal);
            } else {
              if (candidateIndex + 1 >= candidates.length) throw error;
              candidateIndex += 1;
              retries = 0;
              persistentSessionId = null;
            }
            await ensureWakeActive(wakeHandle);
          };
          const spawn = async (key: string, resolvePrompt: string | (() => string)): Promise<string> => {
            for (;;) {
              const prompt = typeof resolvePrompt === "function" ? resolvePrompt() : resolvePrompt;
              const dispatchKey =
                key + (candidateIndex ? `:fb:${candidateIndex}` : "") + (retries ? `:retry:${retries}` : "");
              const [attempt] = await Promise.allSettled([
                freshHost.spawnRuntime(
                  repoId,
                  {
                    ...candidate(),
                    prompt,
                    dispatchKey,
                    ...(persistentSessionId ? { providerSessionId: persistentSessionId } : {}),
                    permissionMode: "read-only",
                    mcpPolicy: "disabled",
                    cwd: { scope: "repo-root" },
                    taskId: null,
                  },
                  auth,
                ),
              ]);
              if (attempt.status === "rejected") {
                await advance(attempt.reason);
                continue;
              }
              const id = attempt.value.runtimeSessionId;
              if (typeof id !== "string")
                throw context.hostCodedError(
                  "runtime_spawn_failed",
                  "Resident CEO runtime did not return a session id.",
                );
              wakeHandle.currentRuntimeSessionId = id;
              wakeHandle.runtimeSessionIds.add(id);
              return id;
            }
          };
          const tracked = async <T>(run: () => Promise<T>) => {
            activeResidentCeoWakes.push(wakeHandle);
            try {
              return await run();
            } finally {
              wakeHandle.currentRuntimeSessionId = null;
              const index = activeResidentCeoWakes.indexOf(wakeHandle);
              if (index >= 0) activeResidentCeoWakes.splice(index, 1);
            }
          };
          const runTurn = (key: string, resolvePrompt: string | (() => string), initialId?: string) =>
            tracked(async () => {
              let id = initialId;
              for (;;) {
                if (id === undefined) {
                  id = await service.withDelegationEffect(
                    request.principalPersonId,
                    repoId,
                    request.wakeId,
                    async () => {
                      await ensureWakeActive(wakeHandle);
                      await resolveFreshAuth(backoffSignal);
                      const childId = await spawn(key, resolvePrompt);
                      if (request.onRuntimeSession) {
                        await request.onRuntimeSession(childId);
                      } else {
                        await service.recordChildRuntimeSession(
                          request.principalPersonId,
                          repoId,
                          request.wakeId,
                          childId,
                        );
                      }
                      return childId;
                    },
                  );
                }
                wakeHandle.currentRuntimeSessionId = id;
                await ensureWakeActive(wakeHandle, id);
                const [result] = await Promise.allSettled([
                  awaitResidentCeoRuntimeSettlement(repoId, id, auth, settlementSignal, resolveFreshAuth),
                ]);
                wakeHandle.currentRuntimeSessionId = null;
                await ensureWakeActive(wakeHandle);
                if (result.status === "rejected") {
                  await advance(result.reason);
                } else {
                  const settled = result.value;
                  if (settled?.settlement?.outcome === "succeeded") {
                    retries = 0;
                    persistentSessionId = settled.session.providerSessionId ?? persistentSessionId;
                    return settled;
                  }
                  const attemptReason = settled?.session.attemptChain?.attempts.find(
                    (row) => row.runtimeSessionId === settled.session.runtimeSessionId,
                  )?.reason;
                  await advance(
                    context.hostCodedError(
                      residentCeoSettlementCode(settled),
                      settled?.settlement?.reason ??
                        attemptReason ??
                        "Resident CEO runtime did not complete successfully.",
                    ),
                  );
                }
                id = undefined;
              }
            });
          const runtimeSessionId = await tracked(() => spawn(baseDispatchKey, request.message));
          return {
            runtimeSessionId,
            awaitResponse: async () => {
              const session = await runTurn(baseDispatchKey, request.message, runtimeSessionId);
              const response =
                session.result?.text?.trim() || "The request was received. No response text was produced.";
              const execution = extractResidentCeoExecutionSummary(session, candidate());
              let proposalId: string | null = null;
              if (activeCommanderReport !== undefined) {
                await ensureWakeActive(wakeHandle);
                const settledReport = await settleResidentCeoCommanderReportTurn({
                  report: activeCommanderReport,
                  principalPersonId: request.principalPersonId,
                  wakeId: request.wakeId,
                  response,
                  steerCommander: async (targetTaskId, prompt, idempotencyKey) => {
                    await context.host.steerRuntime(
                      repoId,
                      { taskId: targetTaskId, mode: "queue", prompt, idempotencyKey },
                      await resolveFreshAuth(),
                    );
                  },
                  recordEscalationProposal: (draft) => service.recordProposal(request.principalPersonId, draft, repoId),
                });
                proposalId = settledReport.proposalId;
                return { response, persistentSessionId: session.session.providerSessionId, proposalId, execution };
              }
              if (request.peerRequestId !== undefined) {
                await ensureWakeActive(wakeHandle);
                const currentProfile = await profiles.read(request.principalPersonId);
                if (currentProfile !== null) {
                  proposalId = await settleResidentCeoPeerTurn({
                    profile: currentProfile,
                    peerRequest:
                      activePeerRequest?.requestId === request.peerRequestId
                        ? activePeerRequest
                        : await lookupOpenPeerRequest(freshHost, repoId, request.peerRequestId, auth),
                    peerRequestId: request.peerRequestId,
                    wakeId: request.wakeId,
                    response,
                    acknowledgePeer: async (reqId, text) =>
                      acknowledgeResidentCeoPeer(repoId, reqId, await resolveFreshAuth(), boundPeerReplyText(text)),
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
                  await acknowledgeResidentCeoPeer(
                    repoId,
                    request.peerRequestId,
                    await resolveFreshAuth(),
                    boundPeerReplyText(response),
                  );
                }
                return { response, persistentSessionId: session.session.providerSessionId, proposalId, execution };
              }
              if (request.cause === "human-chat" || request.cause === "delegation") {
                await ensureWakeActive(wakeHandle);
                let activeProfile = await profiles.read(request.principalPersonId);
                if (activeProfile !== null) {
                  let record = assertResidentCeoWakeActive(activeProfile, request.wakeId);
                  if (request.cause === "delegation" && !record)
                    throw context.hostCodedError("resident_ceo_delegation_not_found", "Missing delegation.");
                  const turnActionService = {
                    executeTier0Action: (actionInput: Parameters<typeof service.executeTier0Action>[1]) =>
                      service.executeTier0Action(request.principalPersonId, actionInput, repoId),
                    executeHaCommand: (haInput: Parameters<typeof service.executeHaCommand>[1]) =>
                      service.executeHaCommand(request.principalPersonId, haInput, repoId),
                    recordProposal: (draft: Parameters<typeof service.recordProposal>[1]) =>
                      service.recordProposal(request.principalPersonId, draft, repoId),
                    recordTier2Rejection: (rejection: Parameters<typeof service.recordTier2Rejection>[1]) =>
                      service.recordTier2Rejection(request.principalPersonId, rejection, repoId),
                    recordDeniedAction: (denied: Parameters<typeof service.recordDeniedAction>[1]) =>
                      service.recordDeniedAction(request.principalPersonId, denied, repoId),
                  };
                  const executions = [execution];
                  let roundIndex = 0;
                  let settledChat = await service.withDelegationEffect(
                    request.principalPersonId,
                    repoId,
                    request.wakeId,
                    () =>
                      settleResidentCeoHumanChatTurn({
                        ...(record?.wake.cause === "delegation" && { callerId: record.caller.id }),
                        profile: activeProfile!,
                        principalPersonId: request.principalPersonId,
                        wakeId: request.wakeId,
                        roundIndex,
                        userMessage: request.message,
                        response,
                        service: turnActionService,
                      }),
                  );
                  const allReceipts = [...settledChat.actionReceipts];
                  while (
                    shouldContinueResidentCeoDelegationReadFollowup({
                      cause: request.cause,
                      roundIndex,
                      actionReceipts: settledChat.actionReceipts,
                    })
                  ) {
                    await ensureWakeActive(wakeHandle);
                    const preSpawnProfile = await profiles.read(request.principalPersonId);
                    if (preSpawnProfile === null) break;
                    record = assertResidentCeoWakeActive(preSpawnProfile, request.wakeId);
                    if (!record)
                      throw context.hostCodedError("resident_ceo_delegation_not_found", "Missing delegation.");
                    const nextRound = roundIndex + 1;
                    const followupPrompt = buildResidentCeoReadFollowupPrompt({
                      roundIndex,
                      actionReceipts: settledChat.actionReceipts,
                    });
                    const crossInstanceFollowupPrompt = buildResidentCeoCrossInstanceReadFollowupPrompt({
                      profile: preSpawnProfile,
                      originalPrompt: request.message,
                      roundIndex,
                      actionReceipts: allReceipts,
                    });
                    const followupSession = await runTurn(`${baseDispatchKey}:r${nextRound}`, () =>
                      persistentSessionId ? followupPrompt : crossInstanceFollowupPrompt,
                    );
                    executions.push(extractResidentCeoExecutionSummary(followupSession, candidate()));
                    const followupResponse =
                      followupSession.result?.text?.trim() ||
                      "The request was received. No response text was produced.";
                    await ensureWakeActive(wakeHandle);
                    activeProfile = await profiles.read(request.principalPersonId);
                    if (activeProfile === null) break;
                    record = assertResidentCeoWakeActive(activeProfile, request.wakeId);
                    if (!record)
                      throw context.hostCodedError("resident_ceo_delegation_not_found", "Missing delegation.");
                    roundIndex = nextRound;
                    settledChat = await service.withDelegationEffect(
                      request.principalPersonId,
                      repoId,
                      request.wakeId,
                      () =>
                        settleResidentCeoHumanChatTurn({
                          callerId: record!.caller.id,
                          profile: activeProfile!,
                          principalPersonId: request.principalPersonId,
                          wakeId: request.wakeId,
                          roundIndex,
                          userMessage: request.message,
                          response: followupResponse,
                          service: turnActionService,
                        }),
                    );
                    allReceipts.push(...settledChat.actionReceipts);
                  }
                  const chatProposalId =
                    allReceipts.find((entry) => typeof entry.proposalId === "string")?.proposalId ?? null;
                  return {
                    response: settledChat.response,
                    persistentSessionId,
                    proposalId: chatProposalId,
                    execution:
                      request.cause === "delegation" ? mergeResidentCeoExecutionSummaries(executions) : execution,
                    ...(allReceipts.length > 0 ? { actionReceipts: allReceipts } : {}),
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
    if (mailboxPump.inFlightCount(residentCeoWatcherKey(repoId, principalPersonId)) > 0) return false;
    const resolveFreshAuth = createFreshAuthResolver(repoId, auth);
    const targetRuntimeSessionId =
      wake.runtimeSessionId ??
      runtimeDispatchIdentity(repoId, residentCeoDispatchKey(principalPersonId, wake.wakeId)).runtimeSessionId;
    let settled: AgentRuntimeSessionResult | null;
    if (options.waitForSettlement) {
      settled = await awaitResidentCeoRuntimeSettlement(
        repoId,
        targetRuntimeSessionId,
        auth,
        options.signal,
        resolveFreshAuth,
      );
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
      await residentCeoService(repoId, await resolveFreshAuth()).reconcileWake(principalPersonId, wake.wakeId, {
        runtimeSessionId: targetRuntimeSessionId,
        succeeded: false,
        persistentSessionId: null,
        detail: "Resident CEO runtime session was not found after restart.",
      });
      return true;
    }
    if (settled.settlement === null) return false;
    const freshAuth = await resolveFreshAuth();
    const service = residentCeoService(repoId, freshAuth);
    const settledResponse = settled.result?.text?.trim() || "No response text was produced.";
    let proposalId: string | null = null;
    if (settled.settlement.outcome === "succeeded" && wake.peerRequestId !== undefined) {
      proposalId = await settleResidentCeoPeerTurn({
        profile,
        peerRequest: await lookupOpenPeerRequest(context.host, repoId, wake.peerRequestId, await resolveFreshAuth()),
        peerRequestId: wake.peerRequestId,
        wakeId: wake.wakeId,
        response: settledResponse,
        acknowledgePeer: async (reqId, text) =>
          acknowledgeResidentCeoPeer(repoId, reqId, await resolveFreshAuth(), boundPeerReplyText(text)),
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
      ...(settled.settlement.outcome === "succeeded" ? {} : { errorCode: residentCeoSettlementCode(settled) }),
      responseText: settled.settlement.outcome === "succeeded" ? settledResponse : null,
      proposalId,
      execution: extractResidentCeoExecutionSummary(settled, {
        runtimeInstanceId: settled.session.instanceId,
        model:
          profile.fallbackRuntimeInstances?.find((row) => row.runtimeInstanceId === settled.session.instanceId)
            ?.model ??
          (profile.runtimeInstanceId !== settled.session.instanceId
            ? context.instances.list().find((row) => row.instanceId === settled.session.instanceId)?.defaultModel
            : undefined) ??
          profile.model,
      }),
    });
    return true;
  };

  const watchResidentCeoInbox = (repoId: string, principalPersonId: string): void => {
    const watcherKey = residentCeoWatcherKey(repoId, principalPersonId);
    mailboxPump.stopWatcher(watcherKey);
    if (context.closeSignal.aborted || context.closing) return;

    // Preserve heartbeat schedule across transient retries so intermittent auth or transport
    // errors cannot perpetually push nextHeartbeat forward and starve periodic heartbeats.
    let afterRevision: number | undefined;
    let nextHeartbeat: number | null = null;
    let activeHeartbeatIntervalSec: number | null = null;
    let consecutiveLagRetries = 0;

    const entry = mailboxPump.startWatcher({
      key: watcherKey,
      inboxId: `person:${principalPersonId}`,
      onRetryReset: () => {
        afterRevision = undefined;
        consecutiveLagRetries = 0;
      },
      onStopped: () => {
        if (residentCeoInboxWatchers.get(watcherKey)?.entry === entry) {
          residentCeoInboxWatchers.delete(watcherKey);
        }
      },
      onIteration: async (ctx) => {
        const { signal, sleepInterruptible } = ctx;
        if (ctx.consumeResetCursor()) {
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
          const priorHeartbeatMs =
            activeHeartbeatIntervalSec === null
              ? ((await residentCeoHistory(repoId).latestHeartbeatAt?.(principalPersonId, profile.history)) ?? null)
              : null;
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

        if (mailboxPump.inFlightCount(watcherKey) > 0) {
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
          reportOutcome: async (proposalId, taskStatus, summary, deliveryCommitSha, executionId) =>
            (
              await residentCeoService(repoId, boundAuth).reportPromotedTaskOutcome(
                principalPersonId,
                { proposalId, taskStatus, summary, deliveryCommitSha, executionId },
                repoId,
              )
            ).profile,
        });
        if (afterRevision === undefined) {
          const page = await context.host.read(repoId, "repo.events.read", { afterRevision: 0, limit: 1 }, boundAuth);
          afterRevision = page.headRevision;
        }
        const receipt = await context.host.run(repoId, { kind: "peer-inbox", state: "OPEN", limit: 20 }, boundAuth);
        if (receipt.outcome !== "applied" && receipt.outcome !== "no_changes")
          throw context.hostCodedError(receipt.code ?? "resident_ceo_inbox_unavailable", "Peer Inbox read failed.");

        ctx.entry.state = "active";
        ctx.entry.consecutiveFailures = 0;
        ctx.entry.lastErrorCode = null;
        ctx.entry.lastErrorMessage = null;
        ctx.entry.lastErrorAt = null;
        ctx.entry.lastCheckedAt = context.now();

        const evidence =
          typeof receipt.evidence === "string"
            ? (JSON.parse(receipt.evidence) as { requests?: PeerRequestV1[]; inboxItems?: InboxItem[] })
            : null;
        const nextCommanderReport = selectNextCommanderReportItem(evidence?.inboxItems, handledCommanderReportItems);
        if (nextCommanderReport) {
          signal.throwIfAborted();
          if (nextCommanderReport.kind === "observe_only") {
            handledCommanderReportItems.add(nextCommanderReport.item.itemId);
            await completePersonInboxItem({
              host: context.host,
              repoId,
              inboxId: `person:${principalPersonId}`,
              itemId: nextCommanderReport.item.itemId,
              dispatchId: null,
              now: context.now,
              auth: boundAuth,
            }).catch(consumeKnownError);
            return "continue";
          }
          const report = nextCommanderReport.report;
          handledCommanderReportItems.add(report.item.itemId);
          await runTrackedResidentCeoWake(repoId, principalPersonId, () =>
            residentCeoService(repoId, boundAuth, undefined, report).wake(
              principalPersonId,
              "peer-request",
              buildResidentCeoCommanderReportPrompt(profile, report),
              undefined,
              repoId,
              {
                fromPersonId: report.item.senderPersonId ?? principalPersonId,
                peerSummary: `[commander-report:${report.reportKind}] ${report.taskId}`,
                requestText: report.item.summary,
              },
            ),
          );
          await completePersonInboxItem({
            host: context.host,
            repoId,
            inboxId: `person:${principalPersonId}`,
            itemId: report.item.itemId,
            dispatchId: null,
            now: context.now,
            auth: await createFreshAuthResolver(repoId, boundAuth)(signal),
          }).catch(consumeKnownError);
          return "continue";
        }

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
          return "continue";
        }
        consecutiveLagRetries = 0;

        if (heartbeatEnabled && nextHeartbeat !== null) {
          const nowMs = currentNowMs();
          if (nowMs >= nextHeartbeat) {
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
          if (!afterRevision) {
            // An empty ledger has no positive cursor. Park locally before probing the head again.
            await sleepInterruptible(waitMs);
            afterRevision = undefined;
            return true;
          }
          const started = Date.now();
          const wake = new AbortController();
          ctx.registerEventAbort(wake);
          const waitAuth = withResidentCeoSignal(auth, AbortSignal.any([signal, wake.signal]));
          const [pageSettled] = await Promise.allSettled([
            context.host.read(repoId, "repo.events.read", { afterRevision, limit: 1, waitMs }, waitAuth),
          ]);
          ctx.registerEventAbort(null);
          if (pageSettled.status === "rejected") {
            if (signal.aborted) throw pageSettled.reason;
            if (wake.signal.aborted) return true;
            throw pageSettled.reason;
          }
          const page = pageSettled.value;
          // Events only wake this watcher. The next inbox read supplies the full current state.
          afterRevision = Math.max(page.headRevision, page.nextAfterRevision);
          if (page.events.length > 0) return true;
          if (Date.now() - started < waitMs) {
            const slept = await sleepInterruptible(Math.max(1, waitMs - (Date.now() - started)));
            if (slept === "nudged") return true;
          }
          return false;
        };

        if (!heartbeatEnabled) {
          while (!signal.aborted) {
            if (await waitForEvents(25_000)) break;
          }
        } else {
          const waitMs = Math.max(1, Math.min(25_000, nextHeartbeat! - currentNowMs()));
          await waitForEvents(waitMs);
        }
        return "continue";
      },
    });
    if (entry) {
      residentCeoInboxWatchers.set(watcherKey, { entry, repoId, principalPersonId });
    }
  };

  const restoreResidentCeos = (options?: ResidentCeoRestoreOptions): void => {
    if (context.closeSignal.aborted || context.closing) return;
    for (const watcher of residentCeoInboxWatchers.values()) {
      if (options?.repoId !== undefined && watcher.repoId !== options.repoId) continue;
      if (options?.resetEventCursor || watcher.entry.state === "retrying")
        watcher.entry.nudge({ resetCursor: options?.resetEventCursor === true });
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
              if (resetEventCursor || existingWatcher.entry.state === "retrying")
                existingWatcher.entry.nudge({ resetCursor: resetEventCursor });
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
    const watcher = residentCeoInboxWatchers.get(residentCeoWatcherKey(repoId, principalPersonId));
    const entry = watcher?.entry;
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
    startWatcher: watchResidentCeoInbox,
    stopWatcher: (repoId: string, principalPersonId: string): void => {
      mailboxPump.stopWatcher(residentCeoWatcherKey(repoId, principalPersonId));
    },
    inspectWatcher,
    restoreResidentCeos,
    closeResidentCeos: async (): Promise<void> => {
      residentCeoInboxWatchers.clear();
      for (const handle of residentCeoRestoringRepos.values()) handle.wake();
      residentCeoRestoringRepos.clear();
      await mailboxPump.closeAll();
    },
  };
}
