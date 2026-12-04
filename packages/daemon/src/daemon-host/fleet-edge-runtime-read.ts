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
import { readFleetOperationalClient } from "./fleet-edge-write.ts";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";
import type { FleetEdgeConfig } from "./client/fleet-edge-config.ts";

const runtimeOverviewPageLimit = daemonProtocolFleetPolicy.defaultValue.fleet.overviewPageLimit;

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
    providerUnreachable: session.providerUnreachable ?? null,
  }));
}

export function createFleetEdgeRuntimeWorkQueue(onError: (error: unknown) => void) {
  let tail = Promise.resolve(),
    closed = false;
  const schedule = (work: () => void | Promise<void>): Promise<void> => {
    const scheduled = tail.then(() => {
      if (closed) return;
      return work();
    });
    tail = scheduled.then(
      () => undefined,
      (error: unknown) => onError(error),
    );
    return scheduled;
  };
  return {
    schedule,
    drain: () => tail,
    close: () => {
      closed = true;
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

  for (;;) {
    input.connectionSignal?.throwIfAborted();
    let sentToken: string | undefined;
    const attemptStartedAt = Date.now();
    const attempt:
      | { readonly settled: true; readonly value: JsonObject }
      | { readonly settled: false; readonly error: unknown } = await readOperational({
      ...input.peer,
      repoId: input.request.repoId,
      method: "repo.agentRuntime.sessions.await",
      payload: input.action,
      connectionSignal: input.connectionSignal,
      readAccessToken: async () => {
        const token = await input.readAccessToken(input.request, rejectedToken);
        sentToken = token;
        return token;
      },
    }).then(
      (value) => ({ settled: true as const, value: value as JsonObject }),
      (error: unknown) => ({ settled: false as const, error }),
    );
    if (attempt.settled) return attempt.value;

    const { error } = attempt;
    const code = runtimeErrorCode(error);
    if (
      (code !== "human_confirmation_required" && code !== "authentication_required") ||
      input.connectionSignal?.aborted
    )
      throw error;

    const failedToken = sentToken;
    if (failedToken === undefined) throw error;
    attemptedTokens.add(failedToken);

    consecutiveImmediateAuthFailures =
      Date.now() - attemptStartedAt >= SESSION_AWAIT_STABLE_CONNECTION_MS ? 0 : consecutiveImmediateAuthFailures + 1;
    if (consecutiveImmediateAuthFailures > MAX_CONSECUTIVE_AWAIT_AUTH_RETRIES) {
      throw humanConfirmationErrorFrom(error);
    }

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
      throw humanConfirmationErrorFrom(error, refreshError);
    }
    if (!nextToken || nextToken === failedToken || attemptedTokens.has(nextToken)) {
      throw humanConfirmationErrorFrom(error);
    }
    rejectedToken = failedToken;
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
