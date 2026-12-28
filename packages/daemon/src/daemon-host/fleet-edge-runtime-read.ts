import { existsSync, watch } from "node:fs";
import path from "node:path";
import type * as RuntimeStatus from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { type RuntimeProviderUnreachable, type TaskProjection } from "@harness-anything/kernel";
import { validateAgentRuntimeOverview, type AgentRuntimeOverviewResult } from "./agent-runtime-contract.ts";
import { repositoryReadData } from "./protocol/repository-read-frame.ts";
import { withEdgeReadModel } from "./fleet-edge-task-read.ts";
import { repositoryRuntimeReads } from "./repository-runtime-reads.ts";
import { readTaskRuntimeContext } from "./task-runtime-context-read.ts";
import { readEdgeViewBlob } from "./runtime-result-read.ts";
import { readTaskDispatches } from "./dispatch-read.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeSessionSelection } from "./runtime-spawn-types.ts";
import { taskDispatchesPayloadFromCell } from "@harness-anything/application/internal/queries/repo-cell-read-payloads.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";
import { runDaemonRetry, transientNetworkFailure } from "./daemon-retry.ts";
import { fleetEdgeBackoffMs, readFleetOperationalClient, retryableEdgeError } from "./fleet-edge-write.ts";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";
import type { FleetEdgeConfig } from "./client/fleet-edge-config.ts";

const runtimeOverviewPageLimit = daemonProtocolFleetPolicy.defaultValue.fleet.overviewPageLimit;
const sessionAwaitUnreachableLimit = daemonProtocolFleetPolicy.defaultValue.client.reconnectAttemptLimit;

const localReplicaWaitBackstopMs = daemonProtocolFleetPolicy.defaultValue.fleet.localReplicaWaitBackstopMs;

/**
 * Replica changes are a wake hint; each wake re-reads settlement from the edge view.
 */
export function waitForLocalReplicaChange(
  viewRoot: string,
  repoId: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(signal.reason ?? new Error("The connection that parked this wait closed."));
  const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    const cleanup = (): void => {
      clearTimeout(timer);
      watcher?.close();
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = (): void => finish(signal?.reason ?? new Error("The connection that parked this wait closed."));
    const timer = setTimeout(() => finish(), localReplicaWaitBackstopMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (existsSync(viewDir)) {
      try {
        watcher = watch(viewDir, { persistent: false }, (_event, filename) => {
          if (filename === undefined || String(filename) === "current.json") finish();
        });
        watcher.on("error", () => finish());
      } catch (error) {
        cleanup();
        throw error;
      }
    }
  });
}

export async function readFleetRuntimeSessionsPaged(readPage: (payload: JsonObject) => Promise<unknown>): Promise<
  readonly {
    readonly runtimeSessionId: string;
    readonly providerSessionId: string | null;
    readonly instanceId: string;
    readonly liveness: RuntimeStatus.RuntimeLiveness;
    readonly outcome: NonNullable<RuntimeStatus.RuntimeSession["outcome"]> | null;
    readonly providerUnreachable: RuntimeProviderUnreachable | null;
  }[]
> {
  const sessions: Array<{
    readonly runtimeSessionId: string;
    readonly providerSessionId: string | null;
    readonly instanceId: string;
    readonly liveness: RuntimeStatus.RuntimeLiveness;
    readonly outcome: NonNullable<RuntimeStatus.RuntimeSession["outcome"]> | null;
    readonly providerUnreachable: RuntimeProviderUnreachable | null;
  }> = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const result = await readPage({ limit: runtimeOverviewPageLimit, ...(cursor === null ? {} : { cursor }) });
    const issues = validateAgentRuntimeOverview(repositoryReadData(result));
    if (issues.length) throw cellCodedError("runtime_read_invalid", issues.join("; "));
    const overview = result as AgentRuntimeOverviewResult;
    if (!overview.page)
      throw cellCodedError("runtime_read_invalid", "A paged runtime overview omitted its page receipt.");
    sessions.push(
      ...overview.sessions.map(({ runtimeSessionId, providerSessionId, instanceId, liveness, activity }) => ({
        runtimeSessionId,
        providerSessionId,
        instanceId,
        liveness,
        outcome: activity.outcome,
        providerUnreachable: activity.providerUnreachable ?? null,
      })),
    );
    cursor = overview.page.nextCursor;
    if (cursor !== null && seen.has(cursor))
      throw cellCodedError("runtime_read_invalid", `Runtime overview repeated cursor ${cursor}.`);
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return sessions;
}

/**
 * The unsettled/point-read recovery input reads the replica projection by key or unsettled set.
 * Every selected field must survive: `providerUnreachable` is the center's persisted fault
 * classification, so dropping it here would make adoption silently clear a live fault.
 */
export function readEdgeRuntimeSessions(
  projection: Pick<TaskProjection, "readRuntimeSessions">,
  query?: import("@harness-anything/kernel").RuntimeSessionReadQuery,
): readonly RuntimeSessionSelection[] {
  return projection.readRuntimeSessions(query).map((session) => ({
    runtimeSessionId: session.runtimeSessionId,
    providerSessionId: session.providerSessionId,
    instanceId: session.instanceId,
    liveness: session.liveness,
    outcome: session.outcome,
    ...(session.reasonCode === undefined ? {} : { reasonCode: session.reasonCode }),
    providerUnreachable: session.providerUnreachable ?? null,
  }));
}

interface FleetEdgeRuntimeWorkQueueOptions {
  readonly now?: () => number;
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly onRecovered?: (failures: number) => void;
}

const connectionFailureCode =
  /\b(?:ECONNRESET|ECONNABORTED|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ERR_TLS|ERR_SOCKET_CLOSED|fleet_peer_unavailable|fleet_transport_closed|fleet_timeout|replica_stream_down|replica_lag_timeout)\b/u;

function isCenterConnectionFailure(error: unknown): boolean {
  const code = runtimeErrorCode(error);
  return (
    transientNetworkFailure(error) ||
    connectionFailureCode.test(code ?? "") ||
    (error instanceof Error &&
      (connectionFailureCode.test(error.message) ||
        /Fleet (?:connection (?:timeout|closed)|response timeout|stream ended mid-frame)|socket hang up/u.test(
          error.message,
        )))
  );
}

export function createFleetEdgeRuntimeWorkQueue(
  onError: (error: unknown, report: boolean) => void,
  options: FleetEdgeRuntimeWorkQueueOptions = {},
) {
  const now = options.now ?? (() => performance.now());
  let tail = Promise.resolve(),
    closed = false,
    consecutiveFailureCount = 0,
    retryDelayMs = 0,
    nextErrorLogAt = 0,
    pendingDelay: AbortController | null = null;
  const centerReached = (): void => {
    if (consecutiveFailureCount === 0 || closed) return;
    const failures = consecutiveFailureCount;
    consecutiveFailureCount = 0;
    retryDelayMs = 0;
    nextErrorLogAt = 0;
    pendingDelay?.abort();
    options.onRecovered?.(failures);
  };
  const sleep = (delayMs: number): Promise<void> => {
    if (closed) return Promise.resolve();
    const controller = new AbortController();
    pendingDelay = controller;
    const wait = options.sleep
      ? options.sleep(delayMs, controller.signal)
      : new Promise<void>((resolve) => {
          const finish = () => {
            controller.signal.removeEventListener("abort", cancel);
            resolve();
          };
          const timer = setTimeout(finish, delayMs),
            cancel = () => {
              clearTimeout(timer);
              finish();
            };
          controller.signal.addEventListener("abort", cancel, { once: true });
        });
    return wait.finally(() => {
      if (pendingDelay === controller) pendingDelay = null;
    });
  };
  const schedule = (work: () => void | Promise<void>): Promise<void> => {
    const scheduled = tail.then(async () => {
      if (closed) return;
      await work();
    });
    tail = scheduled.then(
      () => undefined,
      (error: unknown) => {
        if (!isCenterConnectionFailure(error)) {
          onError(error, true);
          return;
        }
        const at = now();
        const report = consecutiveFailureCount === 0 || at >= nextErrorLogAt;
        consecutiveFailureCount += 1;
        retryDelayMs = Math.min(60_000, Math.max(2_000, retryDelayMs * 2));
        if (report) nextErrorLogAt = at + 60_000;
        onError(error, report);
        return sleep(retryDelayMs);
      },
    );
    return scheduled;
  };
  return {
    schedule,
    centerCall: async <Result>(request: Promise<Result>): Promise<Result> => {
      const result = await request;
      centerReached();
      return result;
    },
    drain: () => tail,
    close: () => {
      closed = true;
      pendingDelay?.abort();
    },
  };
}

const MAX_CONSECUTIVE_AWAIT_AUTH_RETRIES = 2;
const SESSION_AWAIT_STABLE_CONNECTION_MS = 5_000;
const HUMAN_CONFIRMATION_MESSAGE = "The command requires an active personal access token issued for this center.";

export function humanConfirmationErrorFrom(error: unknown, cause?: unknown): Error {
  if (runtimeErrorCode(error) === "human_confirmation_required" && error instanceof Error) return error;
  const confirmation = new Error(HUMAN_CONFIRMATION_MESSAGE, { cause: cause ?? error }) as Error & { code: string };
  confirmation.code = "human_confirmation_required";
  return confirmation;
}

export type RemoteRuntimeAwaitRequest = FleetEdgeConfig & { readonly workspaceRoot: string };
export type RemoteRuntimeAwaitPeer = Omit<
  Parameters<typeof readFleetOperationalClient>[0],
  "repoId" | "method" | "payload" | "connectionSignal" | "readAccessToken"
>;

/**
 * Deduplicates concurrent personal identity refresh attempts per rejected access token across
 * parallel `sessions.await` waiters so token rotation triggers at most one refresh grant.
 */
export function createDeduplicatedTokenRefresher(
  readAccessToken: (request: RemoteRuntimeAwaitRequest, rejectedAccessToken?: string) => Promise<string | undefined>,
) {
  let inFlight: { readonly rejectedToken: string; readonly promise: Promise<string | undefined> } | null = null;
  return (request: RemoteRuntimeAwaitRequest, rejectedToken: string): Promise<string | undefined> => {
    if (inFlight && inFlight.rejectedToken === rejectedToken) return inFlight.promise;
    const promise = readAccessToken(request, rejectedToken).finally(() => {
      if (inFlight?.promise === promise) inFlight = null;
    });
    inFlight = { rejectedToken, promise };
    return promise;
  };
}

/**
 * Parks `repo.agentRuntime.sessions.await` against the center, transparently refreshing the
 * personal identity access token and reconnecting when the center rejects an expired or rotated
 * token (`human_confirmation_required` / `authentication_required`), while failing closed
 * immediately when the refresh token is invalid or an auth loop makes no progress.
 */
export async function awaitRemoteFleetRuntimeSessions(input: {
  readonly request: RemoteRuntimeAwaitRequest;
  readonly peer: RemoteRuntimeAwaitPeer;
  readonly action: JsonObject;
  readonly connectionSignal?: AbortSignal;
  readonly readAccessToken: (
    request: RemoteRuntimeAwaitRequest,
    rejectedAccessToken?: string,
  ) => Promise<string | undefined>;
  readonly refreshRejectedToken: (
    request: RemoteRuntimeAwaitRequest,
    rejectedAccessToken: string,
  ) => Promise<string | undefined>;
  readonly readOperational?: typeof readFleetOperationalClient;
}): Promise<JsonObject> {
  const readOperational = input.readOperational ?? readFleetOperationalClient;
  const attemptedTokens = new Set<string>();
  let rejectedToken: string | undefined;
  let consecutiveImmediateAuthFailures = 0;
  let consecutiveUnreachableFailures = 0;
  let reconnectStep = 0;
  let lastSentToken: string | undefined;
  let lastConnectStartedAt = 0;
  let lastSessionReady = false;
  let pendingTokenRefresh: { readonly failedToken: string; readonly authError: unknown } | null = null;
  let terminalOverrideError: Error | null = null;

  try {
    return await runDaemonRetry<JsonObject>({
      ...(input.connectionSignal ? { signal: input.connectionSignal } : {}),
      run: async () => {
        if (pendingTokenRefresh !== null) {
          const { failedToken, authError } = pendingTokenRefresh;
          pendingTokenRefresh = null;
          let nextToken: string | undefined;
          try {
            nextToken = await input.refreshRejectedToken(input.request, failedToken);
          } catch (refreshError) {
            const refreshCode = runtimeErrorCode(refreshError);
            if (
              refreshCode === "oidc_session_unavailable" ||
              (refreshCode && refreshCode !== "authentication_required" && !refreshCode.startsWith("oidc_"))
            )
              throw refreshError;
            throw humanConfirmationErrorFrom(authError, refreshError);
          }
          if (!nextToken || nextToken === failedToken || attemptedTokens.has(nextToken))
            throw humanConfirmationErrorFrom(authError);
          rejectedToken = failedToken;
        }
        lastSentToken = undefined;
        lastConnectStartedAt = Date.now();
        lastSessionReady = false;
        return (await readOperational({
          ...input.peer,
          // One task wait per attempt. A silent connection re-enters the existing reconnect policy.
          timeoutMs: input.request.waitTimeoutMs ?? daemonProtocolFleetPolicy.defaultValue.fleet.taskWaitTimeoutMs,
          onFrame: (frame) => {
            input.peer.onFrame?.(frame);
            if (frame.schema === "fleet.session.ready/v1") lastSessionReady = true;
          },
          repoId: input.request.repoId,
          method: "repo.agentRuntime.sessions.await",
          payload: input.action,
          connectionSignal: input.connectionSignal,
          readAccessToken: async () => {
            const token = await input.readAccessToken(input.request, rejectedToken);
            lastSentToken = token;
            return token;
          },
        })) as JsonObject;
      },
      retryDelay: (settled) => {
        if (settled.ok || input.connectionSignal?.aborted) return null;
        const { error } = settled;
        const code = runtimeErrorCode(error);
        if (code === "human_confirmation_required" || code === "authentication_required") {
          consecutiveUnreachableFailures = 0;
          reconnectStep = 0;
          const failedToken = lastSentToken;
          if (failedToken === undefined) return null;
          attemptedTokens.add(failedToken);
          consecutiveImmediateAuthFailures =
            Date.now() - lastConnectStartedAt >= SESSION_AWAIT_STABLE_CONNECTION_MS
              ? 0
              : consecutiveImmediateAuthFailures + 1;
          if (consecutiveImmediateAuthFailures > MAX_CONSECUTIVE_AWAIT_AUTH_RETRIES) {
            terminalOverrideError = humanConfirmationErrorFrom(error);
            return null;
          }
          pendingTokenRefresh = { failedToken, authError: error };
          return 0;
        }
        if (!retryableEdgeError(error)) return null;
        // A parked wait that already completed the Fleet session handshake (or survived a stable
        // connection window under an injected mock reader) dropped mid-wait rather than failing to
        // dial; reset unreachable budget so transient link drops never abort a live runtime wait.
        if (lastSessionReady || Date.now() - lastConnectStartedAt >= SESSION_AWAIT_STABLE_CONNECTION_MS) {
          consecutiveUnreachableFailures = 0;
          reconnectStep = 0;
          return fleetEdgeBackoffMs(reconnectStep++);
        }
        consecutiveUnreachableFailures += 1;
        if (consecutiveUnreachableFailures > sessionAwaitUnreachableLimit) return null;
        return fleetEdgeBackoffMs(reconnectStep++);
      },
    });
  } catch (error) {
    if (terminalOverrideError !== null) throw terminalOverrideError;
    throw error;
  }
}

export function readEdgeRuntimeRepository(
  input: {
    readonly viewRoot: string;
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
    readonly principalId: string | undefined;
  },
  method:
    | "repo.tasks.runtimeContext.read"
    | "repo.agentRuntime.overview"
    | "repo.agentRuntime.sessions.read"
    | "repo.task.dispatches",
  payload: JsonObject,
): JsonObject {
  return withEdgeReadModel({ ...input, includeEntries: false }, (projection, frame, view) => {
    const source = projection as TaskProjection;
    if (method === "repo.tasks.runtimeContext.read") {
      if (typeof payload.taskId !== "string" || !payload.taskId) throw new Error("Task context requires a task id");
      return {
        ...readTaskRuntimeContext(
          input.workspaceRoot,
          source,
          payload.taskId,
          typeof payload.excludeDispatchId === "string" ? payload.excludeDispatchId : null,
        ),
        ...frame,
      } as unknown as JsonObject;
    }
    if (method === "repo.task.dispatches") {
      return {
        ...readTaskDispatches({
          projection: source,
          rootDir: input.workspaceRoot,
          ...taskDispatchesPayloadFromCell({ cellCodedError, requiredCellText }, payload),
        }),
        ...frame,
      } as unknown as JsonObject;
    }
    const reads = repositoryRuntimeReads(
      source,
      {
        readContentBlob: (sha256) => readEdgeViewBlob(view, sha256),
      },
      undefined,
      input.workspaceRoot,
    );
    return {
      ...(method === "repo.agentRuntime.overview" ? reads.overview(payload) : reads.session(payload)),
      ...frame,
    } as unknown as JsonObject;
  });
}
