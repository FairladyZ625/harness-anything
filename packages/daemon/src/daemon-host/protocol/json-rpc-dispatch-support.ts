import type { DaemonAuthenticationContext } from "../transport/auth-context.ts";
import type { DaemonRequestLogEntry } from "../request-log.ts";
import { DAEMON_ENTITY_KIND_CATALOG_SCHEMA } from "./daemon-protocol-schema-ids.ts";
import { daemonProtocolError } from "./daemon-protocol-validate-results.ts";
import type { DaemonProtocolErrorResult } from "./daemon-protocol-results.ts";
import { errorMessageWithCause } from "../error-cause.ts";
import {
  isDaemonActionRoute,
  isDaemonReadRoute,
  isDaemonStreamMethod,
  type DaemonGuiActionMethod,
  type DaemonGuiRpcReadMethod,
  type DaemonRpcCall,
  type DaemonRpcMethod,
  type DaemonStreamMethod,
} from "./daemon-protocol.contract.ts";
import { isJsonObject, type JsonObject, type JsonRpcId, type JsonRpcResponse } from "./json-rpc-types.ts";

type DaemonRpcCallFor<Method extends DaemonRpcMethod> = Extract<DaemonRpcCall, { readonly method: Method }>;
type RuntimeInstanceMethod = Extract<DaemonRpcMethod, `daemon.runtimeInstance.${string}`>;
type ProviderMethod = Extract<DaemonRpcMethod, `daemon.provider.${string}`>;
type RuntimeInstanceAuthMethod = Extract<DaemonRpcMethod, `repo.runtimeInstance.auth.${string}`>;
type RepositoryReadMethod = Exclude<
  DaemonGuiRpcReadMethod,
  "daemon.gui.system.read" | "daemon.gui.home.read" | "daemon.gui.control.receipt"
>;
type TerminalActionMethod = "repo.gui.catalog.reread" | Extract<DaemonGuiActionMethod, `repo.terminal.${string}`>;
type WithRepoPayload<Call> = Call extends {
  readonly params: {
    readonly repo: { readonly repoId: string };
    readonly payload: JsonObject;
  };
}
  ? Call
  : never;
export type DaemonRepoPayloadCall = WithRepoPayload<DaemonRpcCall>;

export function isRuntimeInstanceCall(call: DaemonRpcCall): call is DaemonRpcCallFor<RuntimeInstanceMethod> {
  return call.method.startsWith("daemon.runtimeInstance.");
}
export function isProviderCall(call: DaemonRpcCall): call is DaemonRpcCallFor<ProviderMethod> {
  return call.method.startsWith("daemon.provider.");
}
export function isRuntimeInstanceAuthCall(call: DaemonRpcCall): call is DaemonRpcCallFor<RuntimeInstanceAuthMethod> {
  return call.method.startsWith("repo.runtimeInstance.auth.");
}
export function isDaemonStreamCall(call: DaemonRpcCall): call is DaemonRpcCallFor<DaemonStreamMethod> {
  return isDaemonStreamMethod(call.method);
}
export function isRepositoryReadCall(call: DaemonRpcCall): call is DaemonRpcCallFor<RepositoryReadMethod> {
  return (
    isDaemonReadRoute(call.method) &&
    call.method !== "daemon.gui.system.read" &&
    call.method !== "daemon.gui.home.read" &&
    call.method !== "daemon.gui.control.receipt"
  );
}
export function isTerminalActionCall(call: DaemonRpcCall): call is DaemonRpcCallFor<TerminalActionMethod> {
  return (
    call.method === "repo.gui.catalog.reread" ||
    (isDaemonActionRoute(call.method) && call.method.startsWith("repo.terminal."))
  );
}
export function repoIdFromParams(params: JsonObject): string {
  const repo = params.repo;
  return isJsonObject(repo) && typeof repo.repoId === "string" ? repo.repoId : "";
}
// The executor rides on the resolved action, which is where the daemon reads it for attribution:
// Task action methods carry it inside payload.action; every other method merges payload into the action.
export function declaredExecutorOrNull(action: JsonObject): DaemonRequestLogEntry["executor"] {
  const executor = action.executor;
  return isJsonObject(executor) && executor.kind === "agent" && typeof executor.id === "string"
    ? { kind: "agent", id: executor.id }
    : null;
}
export function resultOk(result: object): boolean {
  if ("ok" in result) return result.ok === true;
  // The host returns a validated catalog directly. Check its tag without walking
  // the cached rows again or adding receipt fields to the wire format.
  return (
    "schema" in result &&
    result.schema === DAEMON_ENTITY_KIND_CATALOG_SCHEMA.id &&
    "kinds" in result &&
    Array.isArray(result.kinds) &&
    result.kinds.length > 0 &&
    !("error" in result)
  );
}
export function resultErrorCode(result: object): string | null {
  if ("code" in result && typeof result.code === "string") return result.code;
  const error = "error" in result ? result.error : undefined;
  return isJsonObject(error) && typeof error.code === "string" ? error.code : null;
}
export function resultErrorDetail(result: object): string | null {
  if (resultOk(result)) return null;
  const explanation =
      "rejectionExplanation" in result && typeof result.rejectionExplanation === "string"
        ? result.rejectionExplanation
        : null,
    diagnostic = "diagnostic" in result ? result.diagnostic : undefined,
    error = "error" in result ? result.error : undefined,
    sqliteError = isJsonObject(error)
      ? {
          ...(typeof error.errcode === "number" ? { errcode: error.errcode } : {}),
          ...(typeof error.errstr === "string" ? { errstr: error.errstr } : {}),
        }
      : {},
    // The rejection's own message says why it failed; the diagnostic is a fallback for results
    // that carry no message, and a code-only {kind:"failure"} placeholder collapses to the code
    // that the log's own field already records.
    detail =
      explanation ??
      (isJsonObject(diagnostic) && diagnostic.kind !== "failure" ? JSON.stringify(diagnostic) : null) ??
      (Object.keys(sqliteError).length > 0 ? JSON.stringify(sqliteError) : null) ??
      ("evidence" in result && typeof result.evidence === "string" ? result.evidence : null);
  return detail?.slice(0, 500) ?? "Unknown request failure.";
}

// The one place a dispatched result becomes its request-log entry, next to the result-derived
// helpers it reads from, so the protocol server stays a routing concern.
export function daemonRequestLogEntry(input: {
  readonly method: string;
  readonly repoId: string;
  readonly command: string;
  readonly connectionId: string;
  readonly auth: DaemonAuthenticationContext;
  readonly executor: DaemonRequestLogEntry["executor"];
  readonly wait?: boolean;
  readonly result: object;
  readonly dispatchDelayMs: number;
  readonly serviceMs: number;
  readonly queueMs?: number;
  readonly queueHead?: DaemonRequestLogEntry["queueHead"];
}): DaemonRequestLogEntry {
  const ok = resultOk(input.result);
  return {
    method: input.method,
    repoId: input.repoId,
    command: input.command,
    connectionId: input.connectionId,
    auth: input.auth,
    executor: input.executor,
    wait: input.wait === true,
    ok,
    outcome: "outcome" in input.result && typeof input.result.outcome === "string" ? input.result.outcome : null,
    code: resultErrorCode(input.result),
    opId: "opId" in input.result && typeof input.result.opId === "string" ? input.result.opId : null,
    ...(ok ? {} : { detail: resultErrorDetail(input.result) }),
    dispatchDelayMs: input.dispatchDelayMs,
    serviceMs: input.serviceMs,
    ...(input.queueMs === undefined ? {} : { queueMs: input.queueMs }),
    ...(input.queueHead === undefined ? {} : { queueHead: input.queueHead }),
    durationMs: input.serviceMs,
  };
}
export function rpcError(id: JsonRpcId, errorCode: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code: errorCode, message } };
}
export function rpcServerErrorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "bootstrap_failed";
}

type ProtocolDispatchError =
  | { readonly _tag: "NativeError"; readonly message: string }
  | { readonly _tag: "UnknownThrownValue"; readonly message: string };

export function protocolErrorMessage(error: unknown): string {
  let normalized: ProtocolDispatchError;
  if (error instanceof Error) normalized = { _tag: "NativeError", message: errorMessageWithCause(error) };
  else normalized = { _tag: "UnknownThrownValue", message: errorMessageWithCause(error) };
  switch (normalized._tag) {
    case "NativeError":
    case "UnknownThrownValue":
      return normalized.message;
  }
}

// A draining daemon keeps its endpoint bound so callers can hear why, but it admits no new work: this
// refusal is what closing the socket first used to do silently, and silence is what every observer in
// the shutdown window then had to guess at. Status stays served because it is the one answer that
// reports what is still draining; stop stays served because it is idempotent.
const methodsServedWhileDraining: ReadonlySet<DaemonRpcMethod> = new Set(["daemon.status", "daemon.stop"]);
// Parked waits: read-only requests whose reply is deferred until an external runtime settles. They
// hold no incomplete write — abandoning one is always safe because the client replays the same
// idempotent read — so neither the build-drain gate nor the shutdown drain window waits on them.
// Stream calls are the same safety class but answer immediately and pump events in the background,
// so only the await family parks a reply.
const daemonParkedWaitMethods: ReadonlySet<string> = new Set(["repo.agentRuntime.sessions.await", "repo.events.read"]);
export const isDaemonParkedWaitMethod = (method: string): boolean => daemonParkedWaitMethods.has(method);
/** True for requests expected to park/long-poll rather than complete synchronously in request/conn logs. */
export const isDaemonWaitRequest = (method: string, payload?: unknown): boolean =>
  method === "repo.agentRuntime.sessions.await" ||
  (method === "repo.events.read" &&
    isJsonObject(payload) &&
    typeof payload.waitMs === "number" &&
    Number.isFinite(payload.waitMs) &&
    payload.waitMs > 0);
// `stopping` is the runtime's own shutdown flag, handed in by the composition that owns the drain;
// the daemon has no second opinion about whether it is stopping.
export function daemonStoppingRefusal(method: DaemonRpcMethod, stopping: boolean): DaemonProtocolErrorResult | null {
  if (!stopping || methodsServedWhileDraining.has(method)) return null;
  return daemonProtocolError(method, "daemon_stopping", "The daemon is draining before it exits.");
}
const validExpectedRepoModes: ReadonlySet<string> = new Set(["local", "remote-edge", "remote-proxy", "remote-center"]);

// Stop is the one command that ends the process, so it is reachable only from the local session and
// only from a composition that owns a shutdown. Optional expectedRepoMode enforces an atomic server-side
// precondition before stopping (F7: prevents cross-process break-glass races from stopping a promoted local center).
export function daemonStopRefusal(
  authContext: DaemonAuthenticationContext,
  requestShutdown?: () => void,
  expectedRepoMode?: unknown,
  readHostRepos?: () => readonly { readonly repoId: string; readonly mode: string | null }[],
): DaemonProtocolErrorResult | null {
  if (authContext.transportKind !== "unix-socket" || authContext.nodePrincipal)
    return daemonProtocolError(
      "daemon-stop",
      "local_transport_required",
      "Stop is available only through the local session token.",
    );
  if (!requestShutdown)
    return daemonProtocolError("daemon-stop", "shutdown_unavailable", "This daemon composition has no shutdown owner.");
  if (expectedRepoMode !== undefined) {
    if (
      expectedRepoMode === null ||
      typeof expectedRepoMode !== "object" ||
      Array.isArray(expectedRepoMode) ||
      Object.keys(expectedRepoMode).some((key) => key !== "repoId" && key !== "mode")
    )
      return daemonProtocolError(
        "daemon-stop",
        "invalid_field",
        "daemon.stop expectedRepoMode must be an object with repoId and mode.",
      );
    const { repoId, mode } = expectedRepoMode as { readonly repoId?: unknown; readonly mode?: unknown };
    if (
      typeof repoId !== "string" ||
      repoId.length === 0 ||
      typeof mode !== "string" ||
      !validExpectedRepoModes.has(mode)
    )
      return daemonProtocolError(
        "daemon-stop",
        "invalid_field",
        "daemon.stop expectedRepoMode requires a non-empty repoId and valid DaemonRepoMode.",
      );
    const liveRepo = readHostRepos?.().find((entry) => entry.repoId === repoId);
    if (!liveRepo || liveRepo.mode !== mode)
      return daemonProtocolError(
        "daemon-stop",
        mode === "remote-edge" ? "repo_not_remote_edge" : "repo_mode_mismatch",
        `Refusing daemon.stop: repository ${repoId} is running in mode ${liveRepo?.mode ?? "unregistered"}, expected ${mode}.`,
      );
  }
  return null;
}

/** Previous closed decoders reject nested additions. Remove negotiated runtime-session fields at
 * the wire boundary until 2026-12-07; internal readers always retain the current session DTO. */
export function previousDispatchLifecycleReadResult<T>(method: string, result: T): T {
  if (
    ![
      "repo.agentRuntime.overview",
      "repo.agentRuntime.sessions.read",
      "repo.projection.read",
      "repo.task.dispatches",
    ].includes(method)
  )
    return result;
  const hiddenKeys = new Set([
      "lifecycle",
      "effectivePermissionMode",
      "requestedPermissionMode",
      "permissionModeSource",
      "controlReceipts",
    ]),
    sessionRead = method === "repo.agentRuntime.overview" || method === "repo.agentRuntime.sessions.read";
  const project = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(project);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => {
          if (key === "controlReceiptsPage")
            return method !== "repo.agentRuntime.sessions.read" || !("session" in value);
          if (key === "nodeId") return !sessionRead || !("runtimeSessionId" in value);
          return !hiddenKeys.has(key) || !("dispatchId" in value || "runtimeSessionId" in value);
        })
        .map(([key, item]) => [key, project(item)]),
    );
  };
  return project(result) as T;
}
