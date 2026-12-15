import { consumeKnownError } from "@harness-anything/kernel";
import type { PollStatus } from "./repo-cell-write-poll.ts";
import { watermarkCutForStatus } from "./watermark-read-cache.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";

const mapDelete = Map.prototype.delete;
const AUTO_POLL_TTL_MS = 60_000;
// A thousand idle nodes must not evict one another every polling round. Keep
// hydrated task snapshots and dispatch payloads on a separate, smaller budget.
const MAX_EMPTY_POLLS = 2_048;
const MAX_LOADED_POLLS = 64;

export function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key)!;
  mapDelete.call(cache, key);
  cache.set(key, value);
  return value;
}

export function lruSet<V>(cache: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (cache.has(key)) mapDelete.call(cache, key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    mapDelete.call(cache, oldestKey);
  }
}

/** Host-owned cache. Gate on the real cut before using the writer’s narrower eligibility key. */
export function createAutoPollCache<T>(empty: (value: T) => boolean) {
  type Entry = { value: T; started: number; until: number };
  const idle = new Map<string, Entry>();
  const loaded = new Map<string, Entry>();
  return (status: () => PollStatus, scope: string, nowMs: number) => {
    const keyFor = (state: PollStatus) => {
      const cut = watermarkCutForStatus(state);
      if (!cut || state.ledgerRevision !== cut.watermark || state.queueDepth !== 0) return null;
      const version = state.pollEligibilityVersion ?? `revision:${cut.watermark}`;
      return JSON.stringify([state.repoId, cut.generation, version, scope]);
    };
    const state = status();
    const key = keyFor(state);
    const entry = key === null ? undefined : (lruGet(idle, key) ?? lruGet(loaded, key));
    return {
      hit: entry && nowMs >= entry.started && nowMs < entry.until ? entry.value : undefined,
      store(value: T, expiresAtMs: number, revision: number | null) {
        const until = Math.min(nowMs + AUTO_POLL_TTL_MS, expiresAtMs);
        if (key === null || !(until > nowMs) || revision !== state.ledgerRevision || key !== keyFor(status())) return;
        const small = empty(value);
        mapDelete.call(small ? loaded : idle, key);
        lruSet(
          small ? idle : loaded,
          key,
          { value, started: nowMs, until },
          small ? MAX_EMPTY_POLLS : MAX_LOADED_POLLS,
        );
      },
    };
  };
}

export type NodeAutoDispatchKind = "review" | "rework";

export type NodeAutoDispatchQuery =
  | { readonly kind: "node"; readonly nodeId: string; readonly principalScope?: string }
  | { readonly kind: "center-review-fallback" };

export interface NodeAutoDispatchCandidate {
  readonly repoId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly kind: NodeAutoDispatchKind;
  readonly requiredNodeId: string;
  readonly edgeDispatchFailed?: true;
  readonly dispatchKey: string;
  readonly payload: JsonObject;
  readonly fallbackPayload?: JsonObject;
}

export interface NodeAutoDispatchSnapshot {
  readonly schema: "node-auto-dispatch-candidates/v1";
  readonly candidates: readonly NodeAutoDispatchCandidate[];
}

export function parseNodeAutoDispatchSnapshot(value: unknown): NodeAutoDispatchSnapshot {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (value as { readonly schema?: unknown }).schema !== "node-auto-dispatch-candidates/v1" ||
    !Array.isArray((value as { readonly candidates?: unknown }).candidates)
  )
    throw new Error("Fleet auto-dispatch snapshot is invalid.");
  const candidates = (value as { readonly candidates: unknown[] }).candidates.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error("Fleet auto-dispatch candidate row is invalid.");
    const row = value as Record<string, unknown>;
    if (
      typeof row.taskId !== "string" ||
      !row.taskId ||
      typeof row.repoId !== "string" ||
      !row.repoId ||
      typeof row.executionId !== "string" ||
      !row.executionId ||
      (row.kind !== "review" && row.kind !== "rework") ||
      typeof row.requiredNodeId !== "string" ||
      !row.requiredNodeId ||
      typeof row.dispatchKey !== "string" ||
      !row.dispatchKey ||
      row.payload === null ||
      typeof row.payload !== "object" ||
      Array.isArray(row.payload) ||
      (row.fallbackPayload !== undefined &&
        (row.fallbackPayload === null || typeof row.fallbackPayload !== "object" || Array.isArray(row.fallbackPayload)))
    )
      throw new Error("Fleet auto-dispatch candidate row is invalid.");
    return row as unknown as NodeAutoDispatchCandidate;
  });
  return { schema: "node-auto-dispatch-candidates/v1", candidates };
}

const unconfiguredRemoteEdgeErrorCodes = new Set([
  "fleet_edge_config_missing",
  "fleet_edge_config_invalid",
  "fleet_edge_config_unreadable",
  "fleet_edge_config_workspace_residue",
]);

/** Returns true when an error code indicates missing, invalid, or unmigrated remote-edge config. */
export function isUnconfiguredRemoteEdgeErrorCode(code: string | null | undefined): boolean {
  return typeof code === "string" && unconfiguredRemoteEdgeErrorCodes.has(code);
}

function isAbortCancellationError(error: unknown): boolean {
  const isNamedAbort = error instanceof Error && error.name === "AbortError";
  const hasAbortedCode =
    typeof error === "object" && error !== null && (error as { readonly code?: unknown }).code === "read_aborted";
  return isNamedAbort || hasAbortedCode;
}

const rejectedAccessTokenAuthCodes = new Set(["authentication_required", "human_confirmation_required"]);

const backgroundHumanAuthCodes = new Set([
  "authentication_required",
  "human_confirmation_required",
  "oidc_session_unavailable",
]);

function isBackgroundHumanSessionAuthCode(code: string | null | undefined): boolean {
  return typeof code === "string" && backgroundHumanAuthCodes.has(code);
}

/**
 * Guards unattended Edge background auto-dispatch polling against hammering Center's `verifyFleetHuman`
 * when no active personal OIDC session is present or when Center has already rejected the current token.
 * The rejection latch is keyed to the exact access token string, so re-login or refresh resumes immediately.
 */
export function createBackgroundAutoDispatchSessionGuard(input: {
  readonly readPersonalAccessToken: (rootDir: string, rejectedAccessToken?: string) => Promise<string | undefined>;
  readonly errorCode: (error: unknown) => string | null | undefined;
}) {
  const rejectedTokensByRepo = new Map<string, string | undefined>();
  const lastTokensByRepo = new Map<string, string>();
  return {
    async readIfAuthenticated<T>(
      repo: { readonly repoId: string; readonly rootDir: string },
      read: () => Promise<readonly T[]>,
    ): Promise<readonly T[]> {
      let accessToken: string | undefined;
      try {
        accessToken = await input.readPersonalAccessToken(repo.rootDir);
      } catch (error) {
        if (isBackgroundHumanSessionAuthCode(input.errorCode(error))) return [];
        throw error;
      }
      if (!accessToken) return [];
      lastTokensByRepo.set(repo.repoId, accessToken);
      if (rejectedTokensByRepo.get(repo.repoId) === accessToken) return [];
      try {
        const result = await read();
        rejectedTokensByRepo.set(repo.repoId, undefined);
        return result;
      } catch (error) {
        const code = input.errorCode(error);
        if (isBackgroundHumanSessionAuthCode(code)) {
          if (!rejectedAccessTokenAuthCodes.has(code ?? "")) return [];
          let refreshedToken: string | undefined;
          try {
            refreshedToken = await input.readPersonalAccessToken(repo.rootDir, accessToken);
          } catch (refreshError) {
            const refreshCode = input.errorCode(refreshError);
            if (!isBackgroundHumanSessionAuthCode(refreshCode)) throw refreshError;
            this.observeFailure(repo.repoId, refreshError);
            throw refreshError;
          }
          if (!refreshedToken || refreshedToken === accessToken) {
            rejectedTokensByRepo.set(repo.repoId, accessToken);
            return [];
          }
          lastTokensByRepo.set(repo.repoId, refreshedToken);
          try {
            const refreshed = await read();
            rejectedTokensByRepo.set(repo.repoId, undefined);
            return refreshed;
          } catch (retryError) {
            const retryCode = input.errorCode(retryError);
            if (!isBackgroundHumanSessionAuthCode(retryCode)) throw retryError;
            this.observeFailure(repo.repoId, retryError);
            throw retryError;
          }
        }
        throw error;
      }
    },
    observeFailure(repoId: string, error: unknown): boolean {
      const code = input.errorCode(error);
      if (!isBackgroundHumanSessionAuthCode(code)) return false;
      const lastToken = lastTokensByRepo.get(repoId);
      if (lastToken && (code === "human_confirmation_required" || code === "authentication_required"))
        rejectedTokensByRepo.set(repoId, lastToken);
      return true;
    },
    clearAll(): void {
      rejectedTokensByRepo.clear();
    },
  };
}

export interface NodeAutoDispatchLoop {
  readonly trigger: (reason: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface NodeAutoDispatchSpawn {
  readonly completion: Promise<void>;
}

/** Slots freed by a settled dispatch wake a follow-up scan; the default cap keeps a node's auto-dispatch fan-out bounded. */
const DEFAULT_MAX_CONCURRENT = 6;

export function openNodeAutoDispatchLoop(input: {
  readonly signal?: AbortSignal;
  readonly read: (signal: AbortSignal) => Promise<readonly NodeAutoDispatchCandidate[]>;
  readonly spawn: (candidate: NodeAutoDispatchCandidate, signal: AbortSignal) => Promise<void | NodeAutoDispatchSpawn>;
  readonly onFailure?: (
    candidate: NodeAutoDispatchCandidate,
    error: unknown,
    signal: AbortSignal,
  ) => Promise<void | "continue"> | void | "continue";
  readonly onSuccess?: (candidate: NodeAutoDispatchCandidate, signal: AbortSignal) => Promise<void> | void;
  /** Bounds concurrently running dispatches. Tests inject a smaller cap; production uses {@link DEFAULT_MAX_CONCURRENT}. */
  readonly maxConcurrent?: number;
}): NodeAutoDispatchLoop {
  const maxConcurrent = input.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)
    throw new Error("maxConcurrent must be a positive integer");
  const controllers = new Set<AbortController>(),
    accepted = new Set<string>(),
    inFlight = new Set<string>(),
    tracks = new Set<Promise<void>>();
  let closed = false;
  let pending: Promise<void> | null = null;
  let queued = false;
  const isLoopAbortError = (error: unknown, controller: AbortController): boolean => {
    const cancelled = isAbortCancellationError(error);
    const signalAborted = Boolean(input.signal?.aborted) && (error === input.signal?.reason || cancelled);
    const closedAborted = closed && controller.signal.aborted && (error === controller.signal.reason || cancelled);
    return signalAborted || closedAborted;
  };
  const reportBackgroundFailure = (error: unknown): void => {
    process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
      code: "NODE_AUTO_DISPATCH_COMPLETION_FAILED",
    });
  };
  /** Aborts are expected while closing; any other completion failure is handed to onFailure or surfaced as a warning. */
  const settleCompletionFailure = (
    candidate: NodeAutoDispatchCandidate,
    error: unknown,
    controller: AbortController,
  ): Promise<void> => {
    if (isLoopAbortError(error, controller)) return Promise.resolve();
    return Promise.resolve()
      .then(() => input.onFailure?.(candidate, error, controller.signal))
      .then(
        (outcome) => {
          if (outcome !== "continue") reportBackgroundFailure(error);
        },
        (failureError: unknown) => reportBackgroundFailure(failureError),
      );
  };
  const trackCompletion = (
    candidate: NodeAutoDispatchCandidate,
    completion: Promise<void>,
    controller: AbortController,
  ): void => {
    const key = candidate.dispatchKey,
      run = completion
        .catch((error: unknown) => settleCompletionFailure(candidate, error, controller))
        .finally(() => {
          inFlight.delete(key);
          controllers.delete(controller);
          tracks.delete(run);
          if (!closed && !input.signal?.aborted)
            void trigger("dispatch-settled").catch((error: unknown) => reportBackgroundFailure(error));
        });
    tracks.add(run);
  };
  const scan = async (): Promise<void> => {
    if (closed || input.signal?.aborted) return;
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const candidates = await input.read(controller.signal),
        current = new Set(candidates.map((candidate) => candidate.dispatchKey));
      for (const key of accepted) if (!current.has(key)) accepted.delete(key);
      for (const candidate of candidates) {
        if (closed || input.signal?.aborted) return;
        if (inFlight.size >= maxConcurrent) return;
        const key = candidate.dispatchKey;
        if (accepted.has(key) || inFlight.has(key)) continue;
        const dispatchController = new AbortController();
        controllers.add(dispatchController);
        let spawned: void | NodeAutoDispatchSpawn;
        try {
          spawned = await input.spawn(candidate, dispatchController.signal);
        } catch (error) {
          controllers.delete(dispatchController);
          if (isLoopAbortError(error, controller)) throw error;
          if ((await input.onFailure?.(candidate, error, controller.signal)) === "continue") continue;
          throw error;
        }
        accepted.add(key);
        if (spawned) {
          inFlight.add(key);
          trackCompletion(candidate, spawned.completion, dispatchController);
        }
        try {
          await input.onSuccess?.(candidate, dispatchController.signal);
        } catch (error) {
          if (!spawned) {
            accepted.delete(key);
            controllers.delete(dispatchController);
          }
          throw error;
        }
        if (!spawned) controllers.delete(dispatchController);
      }
    } catch (error) {
      if (!isLoopAbortError(error, controller)) throw error;
      consumeKnownError(error);
    } finally {
      controllers.delete(controller);
    }
  };
  const trigger = async (_reason: string): Promise<void> => {
    if (closed || input.signal?.aborted) return;
    queued = true;
    if (pending !== null) return pending;
    pending = (async () => {
      try {
        while (queued && !closed && !input.signal?.aborted) {
          queued = false;
          await scan();
        }
      } finally {
        pending = null;
      }
    })();
    return pending;
  };
  return {
    trigger,
    close: async () => {
      closed = true;
      queued = false;
      for (const controller of controllers) controller.abort();
      await pending;
      await Promise.all([...tracks].map((run) => run.catch(consumeKnownError)));
    },
  };
}
