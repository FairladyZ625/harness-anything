import type { DispatchAttemptOutcome as RuntimeExitOutcome } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import type { RuntimeInstanceKind } from "./agent-runtime-instances.ts";
import { runtimeKindForId } from "../runtime-engine/runtime-inventory.ts";
import type { ActiveRuntime, ProviderFrame, ProviderReconnect } from "./runtime-spawn-types.ts";
import type { RuntimeAttemptOutcome, RuntimeProviderFault } from "./runtime-fallback-contract.ts";
import { runtimeSpendCapReason } from "./runtime-spend-cap.ts";

const sameSessionTransientFaultCodes = new Set<RuntimeProviderFault["code"]>([
  "server_error",
  "provider_disconnected",
  "rate_limited",
]);

export function runtimeSupportsFaultResume(kindId: RuntimeInstanceKind): boolean {
  const kind = runtimeKindForId(kindId);
  return (
    kind.capabilities.resume === "supported" && (kind.protocolFamily === "acp" || kind.launch.resumeFlag !== undefined)
  );
}

export function effectiveProviderFault(
  active: Pick<ActiveRuntime, "kindId" | "errorOverflowed" | "errorBuffer" | "providerFault">,
): RuntimeProviderFault | null {
  const stderrFault = providerFaultFromStderr(active.kindId, active.errorOverflowed ? "" : (active.errorBuffer ?? ""));
  return stderrFault?.code === "print_timeout" ? stderrFault : (active.providerFault ?? stderrFault);
}

export function canResumeSameSessionFault(
  active: Pick<ActiveRuntime, "kindId" | "providerSessionId" | "toolCallObserved" | "lossReason">,
  exitCode: number | null,
  providerFault: RuntimeProviderFault | null,
): boolean {
  return (
    Boolean(active.toolCallObserved && active.providerSessionId && runtimeSupportsFaultResume(active.kindId)) &&
    (providerFault
      ? sameSessionTransientFaultCodes.has(providerFault.code)
      : exitCode === null && active.lossReason === null)
  );
}

const quota =
    /\b(?:quota|usage limit|credit balance|insufficient[_ -]?quota|resource[_ -]?exhausted)\b|使用上限|配额/iu,
  capacity =
    /\b(?:capacity issues?|at capacity|overloaded|service is busy|temporarily unavailable|try again later|too many pending requests)\b/iu,
  // A stream the provider failed to keep well-formed is a provider fault, not a task failure: the turn
  // never produced an answer to judge, and retrying on another instance is the recovery the owner asked
  // for (dec_FCD38D503B0C0752B83A417246 CH2 retries provider failures, not task failures). The texts
  // are the DeepSeek Harness Messages adapter's own `MALFORMED_RESPONSE`/`STREAM_CLOSED` catalogue as
  // measured from the installed 0.2.1-rc.2 bundle, so the family is named by what it is — a broken,
  // truncated, or out-of-order SSE stream — instead of by each sentence. A well-formed body the adapter
  // still refused (`expected a JSON object`, `returned no content`, `request failed (404)`, an aborted
  // request) stays outside: those are not transport faults and must not switch providers.
  incompleteStream =
    /\b(?:incomplete response|(?:stream|sse).*(?:disconnected|ended|incomplete|event type mismatch)|event type mismatch|before message_stop|deepseek messages (?:stream|sse|transport failed)\b)/iu,
  // A dropped connection never delivered an answer to judge, so it is the same transport fault as a
  // broken stream (dec_FCD38D503B0C0752B83A417246 CH2). The family is named by transport vocabulary
  // and the OS error codes Node surfaces, not by one provider's sentence: the measured case is
  // devin-main's `Connection error, send a message to continue retrying`. A well-formed refusal
  // (`request failed (404)`, missing workspace metadata, a completed connection with no content)
  // stays outside: those are not connection losses and must not switch providers.
  connectionFailure =
    /\b(?:connection (?:error|refused|reset|closed|aborted|dropped|lost|failed|terminated|interrupted|timed out|timeout)|failed to connect|socket (?:error|hang ?up|closed)|network (?:error|failure|unreachable|is unreachable)|transport (?:error|failure)|(?:Post|Get|Put|Delete|Patch|Head)\s+"https?:\/\/[^"]+":\s*(?:unexpected\s+)?EOF|unexpected EOF|TLS handshake timeout|i\/o timeout|broken pipe)\b|\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH)\b/iu,
  model = /\b(?:unrecognized[_ -]?model|model[_ -]?not[_ -]?found|unknown[_ -]?model)\b/iu,
  auth = /\b(?:unauthorized|unauthenticated|authentication failed|invalid[_ -]?(?:api[_ -]?key|token))\b/iu,
  upstreamForbidden =
    /\bupstream(?:\s+access)?\s+forbidden\b|\baccess forbidden,\s*please contact (?:your |the )?administrator\b/iu,
  deepSeekMessages400 = /\bdeepseek messages request failed \(400\)/iu,
  embeddedUpstreamStatus = /\brequest failed \((5\d\d|429|401)\)|\b(?:http|status)\s*(5\d\d|429)\b/iu;

/** Codex reports a stream reconnect as a plain `error` frame whose message starts with
 * `Reconnecting...`. It is a transport event, not a turn failure: the attempt keeps running, and a
 * turn that ends right after the budget is spent may still answer as if it had finished.
 *
 * The `n/m` budget is optional — `Reconnecting... waiting for network (...)` and proxy/websocket
 * errors arrive without one — and the provider's detail is free text that may itself contain
 * parentheses and newlines (`Connection reset by peer (os error 54)`, an HTML 502 body). So the
 * prefix is the marker, and the budget and detail are parsed separately from it. */
const reconnectPrefix = /^Reconnecting\.\.\.[ \t]*/iu,
  reconnectBudget = /^(\d+)\s*\/\s*(\d+)(?=[ \t]*\(|[ \t]*$)/u;

export function providerReconnectFromFrame(kindId: string, value: Record<string, unknown>): ProviderReconnect | null {
  if (kindId !== "codex" || value.type !== "error") return null;
  const diagnostic = diagnosticText(value.message);
  return diagnostic === null ? null : reconnectFromDiagnostic(diagnostic);
}

export function reconnectFromDiagnostic(diagnostic: string): ProviderReconnect | null {
  const text = diagnostic.trim(),
    prefix = reconnectPrefix.exec(text);
  if (!prefix) return null;
  const rest = text.slice(prefix[0].length),
    budget = reconnectBudget.exec(rest),
    attempt = budget === null ? null : Number(budget[1]),
    limit = budget === null ? null : Number(budget[2]),
    counted = attempt !== null && limit !== null && Number.isInteger(attempt) && Number.isInteger(limit) && limit > 0;
  // The full message stays the diagnostic: it is what the provider said, and the reason quotes it
  // verbatim after naming whichever budget the frame carried.
  return { attempt: counted ? attempt : null, limit: counted ? limit : null, diagnostic: text };
}

export function providerFaultFromFrame(
  kindId: RuntimeInstanceKind,
  value: Record<string, unknown>,
): RuntimeProviderFault | null {
  if (kindId === "claude") {
    if (Array.isArray(value.permission_denials) && value.permission_denials.length > 0)
      return fault(
        "permission_denied",
        `runtime_permission_denied: Claude denied ${String(value.permission_denials.length)} tool request(s).`,
      );
    // An explicit Claude success frame's `result` field is the assistant's normal reply, not a fault diagnostic.
    if (value.type === "result" && value.is_error === false && value.subtype === "success") return null;
    const responseCode = integer(value.api_error_status) ?? integer(value.error_status),
      error = diagnosticText(value.error),
      diagnostic = diagnosticText(value.result) ?? error;
    return providerFaultFromDiagnostic(responseCode, error, diagnostic, resetAtFrom(value));
  }
  if (kindId === "codex" && value.type === "turn.failed") {
    const detail = diagnosticRecord(value.error),
      responseCode = integer(detail?.http_status) ?? integer(detail?.status),
      code = diagnosticText(detail?.code),
      diagnostic = diagnosticText(detail?.message) ?? (detail ? JSON.stringify(detail) : null);
    return providerFaultFromDiagnostic(responseCode, code, diagnostic, resetAtFrom(detail ?? value));
  }
  if (kindId === "codex" && value.type === "error") {
    const diagnostic = diagnosticText(value.message);
    return diagnostic === null || reconnectFromDiagnostic(diagnostic) !== null
      ? null
      : providerFaultFromDiagnostic(null, null, diagnostic, undefined);
  }
  if (
    kindId === "codex" &&
    (value.type === "item.completed" || value.type === "item.updated") &&
    diagnosticRecord(value.item)?.type === "error"
  ) {
    const item = diagnosticRecord(value.item)!,
      diagnostic = diagnosticText(item.message);
    return providerFaultFromDiagnostic(null, null, diagnostic, undefined);
  }
  if (kindId === "agy" && value.event === "result") {
    const result = diagnosticRecord(value.result),
      diagnostic = diagnosticText(result?.error),
      responseCode = integer(result?.status_code),
      code = diagnosticText(result?.code);
    if (result?.finished_reason === "print_timeout")
      return fault("print_timeout", "agy print_timeout: turn exceeded its print deadline.");
    return providerFaultFromDiagnostic(responseCode, code, diagnostic, resetAtFrom(result ?? value));
  }
  if (kindId === "zcode" && value.type === "turn.failed") {
    const payload = diagnosticRecord(value.payload),
      detail = diagnosticRecord(payload?.error) ?? payload,
      attribution = diagnosticRecord(detail?.attribution) ?? diagnosticRecord(payload?.attribution),
      responseCode = integer(attribution?.statusCode) ?? integer(detail?.statusCode) ?? integer(detail?.status),
      code = diagnosticText(detail?.code),
      diagnostic = diagnosticText(detail?.message) ?? (detail ? JSON.stringify(detail) : null);
    return providerFaultFromDiagnostic(responseCode, code, diagnostic, resetAtFrom(attribution ?? detail ?? value));
  }
  // ACP-family kinds share the canonical frame vocabulary; the error frame's
  // message is the only diagnostic surface.
  if (value.type === "acp.error") {
    const diagnostic = diagnosticText(value.message);
    if (diagnostic?.trim().toLowerCase() === "internal error") return fault("server_error", diagnostic.trim());
    return providerFaultFromDiagnostic(null, null, diagnostic, undefined);
  }
  return null;
}

export function providerFaultFromStderr(kindId: RuntimeInstanceKind, stderr: string): RuntimeProviderFault | null {
  const normalized = stderr.trim();
  if (!normalized) return null;
  if (kindId === "codex" && /"code"\s*:\s*"request_unavailable"/u.test(normalized))
    return fault("request_unavailable", normalized);
  if (kindId === "claude") {
    const tagged = /^\[claude-code:([^\]]+)\]/imu.exec(normalized)?.[1] ?? null;
    if (tagged === "unrecognized_model") return fault("unrecognized_model", normalized);
    if (tagged && /auth|unauthor/iu.test(tagged)) return fault("auth_failed", normalized);
  }
  if (
    kindId === "agy" &&
    /^\[agy\] print timeout after [^\r\n]+ with turn in progress; returning partial output$/imu.test(normalized)
  )
    return fault("print_timeout", normalized);
  const diagnosticFault = providerFaultFromDiagnostic(null, null, normalized, undefined);
  return diagnosticFault?.code === "unrecognized_model" ||
    (diagnosticFault?.code === "auth_failed" &&
      !upstreamForbidden.test(normalized) &&
      !/\brequest failed \(401\)/iu.test(normalized))
    ? null
    : diagnosticFault;
}

/**
 * `ruling` is the worker's own machine-readable request for an owner ruling, already read from
 * the task package by the caller. It is an input rather than a projection read here so this
 * classifier stays pure; settlement is still the one place that turns a result into a settlement.
 * A ruling outranks `gate_red` because the worker stopped on purpose: with no one to answer, the
 * same turn reads as "gate red" and hides the question forever.
 */
export function classifyRuntimeExit(
  active: ActiveRuntime,
  exitCode: number | null,
  ruling: { readonly question: string; readonly options?: readonly string[] } | null = null,
): RuntimeAttemptOutcome & { readonly outcome: RuntimeExitOutcome } {
  const providerFault = effectiveProviderFault(active),
    outcome = runtimeExitOutcome(active, exitCode, providerFault),
    provider = { instance: active.instanceId, model: active.model, kind: active.kindId },
    attemptGroupId = active.fallbackAttempt?.attemptGroupId ?? active.dispatchId,
    attemptIndex = active.fallbackAttempt?.attemptIndex ?? 0,
    attemptFailed =
      exitCode === null ||
      exitCode !== 0 ||
      active.providerOutcome === "failed" ||
      providerFault?.code === "pre_tool_exit" ||
      providerFault?.code === "permission_denied",
    classified = (classification: RuntimeAttemptOutcome["classification"], reason: string) => ({
      outcome,
      classification,
      reason,
      provider,
      attemptGroupId,
      attemptIndex,
    });
  // The escalation command requests cancellation after its structured artifact is durable. The
  // ruling is the lifecycle intent and must win over the mechanical cancel bit, otherwise a
  // successful report is downgraded to an ordinary worker stop and can be redispatched.
  const escalationCancellation = active.cancelOpId?.endsWith(":escalation") === true;
  if (active.cancelRequested) {
    if (ruling !== null && escalationCancellation)
      return { ...classified("awaiting_ruling", ruling.question), outcome: "stopped" };
    return classified("worker_stop", "Worker stop was requested.");
  }
  if (active.observationError)
    return { ...classified("worker_stop", active.lossReason ?? active.observationError.message), outcome: "failed" };
  // A cap stop is policy: it settles failed, and the worker_stop classification keeps the
  // fallback chain from spending the next provider's budget on the same runaway attempt.
  if (active.spendCapExceeded)
    return { ...classified("worker_stop", runtimeSpendCapReason(active)), outcome: "failed" };
  if (active.stalledAt !== null && active.stalledAt !== undefined)
    return {
      ...classified(
        "dispatch_stalled",
        `Dispatch stalled after ${String(active.stallTimeoutMs)} ms without provider or workspace progress.`,
      ),
      outcome: "failed",
    };
  if (ruling !== null) return { ...classified("awaiting_ruling", ruling.question), outcome: "stopped" };
  if (attemptFailed && providerFault?.code === "permission_denied")
    return { ...classified("worker_stop", providerFault.reason), outcome: "failed" };
  if (attemptFailed && providerFault?.code === "unrecognized_model")
    return classified("gate_red", providerFault.reason);
  // dec_B9B5BF3C86195DF4186D01668D/CH1: a print deadline is terminal, and a
  // provider fault after tools may have left side effects. Quota keeps its cooldown semantics.
  if (providerFault?.code === "print_timeout")
    return { ...classified("gate_red", providerFault.reason), outcome: "failed" };
  if (
    active.toolCallObserved &&
    !canResumeSameSessionFault(active, exitCode, providerFault) &&
    ((providerFault && !providerFault.faultClass) || exitCode === null)
  )
    return {
      ...classified("gate_red", providerFault?.reason ?? "Provider disconnected after tool activity."),
      outcome: "failed",
    };
  if (attemptFailed && providerFault)
    return {
      ...classified(providerFault.faultClass ? "provider_quota" : "provider_fault", providerFault.reason),
      ...(providerFault.faultClass ? { faultClass: providerFault.faultClass } : {}),
      ...(providerFault.resetAt ? { resetAt: providerFault.resetAt } : {}),
    };
  if (active.lossReason)
    return classified("worker_stop", `Worker process stopped before settlement: ${active.lossReason}`);
  if (exitCode === null)
    return classified("provider_fault", "Provider process disconnected before completing the attempt.");
  // A drained reconnect budget is upstream overload, not the worker giving up: when the provider
  // reconnected and the attempt then ended without any successful tool call, the last agent
  // message is the overloaded stream's tail, whatever it claims about the workspace.
  if (reconnectExhaustedTail(active))
    return {
      ...classified(active.toolCallObserved ? "gate_red" : "provider_fault", reconnectExhaustedReason(active)),
      outcome: "failed",
    };
  // A reconnect with neither a served tool call nor an answering agent message has no terminal
  // evidence to preserve. Keep this transport-loss case on the historical worker-stop path;
  // completed_without_final_text is reserved for a provider that actually completed a turn.
  if (reconnectWithoutAnswer(active)) return classified("worker_stop", workerStopReason(active, outcome));
  if (exitCode === 0 && active.providerOutcome === "succeeded" && !active.finalText?.trim())
    return {
      ...classified(
        "completed_without_final_text",
        `Provider completed without final text (${String(active.toolCallCount)} tool calls; ` +
          `${String(active.workspaceActivityCount ?? 0)} workspace change events). Dispatch transcript: ${active.stream?.ref ?? "unavailable"}`,
      ),
      outcome: "unknown",
    };
  if (attemptFailed && !active.toolCallObserved) {
    if (active.failureText?.startsWith("ACP provider exited before the session completed (exit "))
      return classified("provider_fault", active.failureText);
    const reason = active.errorOverflowed
      ? `Provider exited with code ${String(exitCode)} before any tool call; stderr exceeded the diagnostic limit.`
      : active.failureText ||
        active.errorBuffer.trim() ||
        `Provider exited with code ${String(exitCode)} before any tool call.`;
    return classified("gate_red", reason);
  }
  if (attemptFailed)
    return classified(
      "gate_red",
      active.failureText ??
        (exitCode === 0
          ? "Worker reported failure after tool activity."
          : `Worker stopped after tool activity with provider exit ${String(exitCode)}.`),
    );
  return classified("worker_stop", workerStopReason(active, outcome));
}

export type { RuntimeExitOutcome };

/** The provider reconnected, then closed the attempt without a single successful tool call. The
 * attempt answered from a drained stream; the message it wrote is a symptom, never the cause. */
function reconnectExhaustedTail(active: ActiveRuntime): boolean {
  return (
    (active.providerReconnectCount ?? 0) > 0 &&
    active.finalAgentMessageAfterReconnect === true &&
    active.successfulToolCallAfterReconnect !== true
  );
}

function reconnectWithoutAnswer(active: ActiveRuntime): boolean {
  return (
    (active.providerReconnectCount ?? 0) > 0 &&
    active.finalAgentMessageAfterReconnect !== true &&
    active.successfulToolCallAfterReconnect !== true
  );
}

function reconnectExhaustedReason(active: ActiveRuntime): string {
  const last = active.lastProviderReconnect,
    budget =
      last !== null && last.attempt !== null && last.limit !== null
        ? ` (${String(last.attempt)}/${String(last.limit)})`
        : "",
    diagnostic = last ? `${budget}: ${last.diagnostic}` : ".";
  return (
    `Provider stream reconnected ${String(active.providerReconnectCount)} time(s) and the attempt ` +
    `closed after the last reconnect without a successful tool call${diagnostic}`
  );
}

function runtimeExitOutcome(
  active: ActiveRuntime,
  exitCode: number | null,
  providerFault: RuntimeProviderFault | null,
): RuntimeExitOutcome {
  if (active.cancelRequested) return "cancelled";
  if (active.providerOutcome === "failed" || (active.lossReason && providerFault)) return "failed";
  if (exitCode === null) return "unknown";
  if (exitCode !== 0) return "failed";
  if (providerFault?.code === "pre_tool_exit" || providerFault?.code === "permission_denied") return "failed";
  if (
    active.providerOutcome === "succeeded" &&
    !active.toolCallObserved &&
    !active.nonEmptyAgentOutputObserved &&
    active.providerUsageEmpty
  )
    return "failed";
  if (active.finalText?.trim() || active.nonEmptyAgentOutputObserved) return "stopped";
  return "unknown";
}

function workerStopReason(active: ActiveRuntime, outcome: RuntimeExitOutcome): string {
  if (outcome === "succeeded") return "Worker completed the attempt successfully.";
  if (outcome === "stopped") return "Worker stopped after a normal exit without a submitted delivery.";
  if (active.protocolError) return "Worker exited with incomplete provider protocol evidence; outcome is unknown.";
  return "Worker exited without sufficient completion evidence; outcome is unknown.";
}

export function observeProviderFault(active: ActiveRuntime, frame: ProviderFrame): void {
  if (frame.providerReconnect) {
    active.providerReconnectCount = (active.providerReconnectCount ?? 0) + 1;
    active.lastProviderReconnect = frame.providerReconnect;
    // A reconnect re-opens the window: only tool calls issued after it prove the provider served
    // this attempt again, and only messages after it can be the drained stream's tail.
    active.successfulToolCallAfterReconnect = false;
    active.finalAgentMessageAfterReconnect = false;
  }
  if (frame.toolCallObserved) {
    active.toolCallObserved = true;
    active.providerFault = null;
    if (frame.toolCallSucceeded) active.successfulToolCallAfterReconnect = true;
  }
  if (frame.localCommandSucceeded !== undefined)
    active.localCommandSucceeded = active.localCommandSucceeded === true || frame.localCommandSucceeded;
  if (frame.finalText?.trim()) {
    active.nonEmptyAgentOutputObserved = true;
    if ((active.providerReconnectCount ?? 0) > 0) active.finalAgentMessageAfterReconnect = true;
  }
  if (frame.providerUsageEmpty !== undefined) active.providerUsageEmpty = frame.providerUsageEmpty;
  if (frame.providerFault) active.providerFault = frame.providerFault;
}

function providerFaultFromDiagnostic(
  responseCode: number | null,
  code: string | null,
  diagnostic: string | null,
  resetAt: string | undefined,
): RuntimeProviderFault | null {
  const joined = [code, diagnostic].filter((value): value is string => value !== null).join(" "),
    reason = providerReason(responseCode, joined),
    embeddedStatusMatch = responseCode === null ? embeddedUpstreamStatus.exec(joined) : null,
    effectiveStatus =
      responseCode ?? (embeddedStatusMatch ? Number(embeddedStatusMatch[1] ?? embeddedStatusMatch[2]) : null);
  if (/^request_unavailable$/iu.test(code ?? "")) return fault("request_unavailable", reason);
  // A connection diagnostic can also carry quota, rate-limit, capacity, broken-stream, or status
  // wording (for example `Connection error, please try again later` or a 429 whose body also says
  // the connection dropped). The connection cause owns the classification so the post-tool
  // no-replay guard in classifyRuntimeExit covers those overlaps too; pure quota/rate/capacity/
  // stream diagnostics stay below with their existing fault classes.
  if (connectionFailure.test(joined)) return fault("provider_disconnected", reason);
  if (quota.test(joined)) return fault("quota_exhausted", reason, "quota_exhausted", resetAt);
  if (effectiveStatus === 429 || /rate[_ -]?limit|too many requests/iu.test(joined))
    return fault("rate_limited", reason, "rate_limited", resetAt);
  if (capacity.test(joined)) return fault("server_error", reason);
  if (incompleteStream.test(joined) || deepSeekMessages400.test(joined)) return fault("server_error", reason);
  if (effectiveStatus !== null && effectiveStatus >= 500 && effectiveStatus <= 599)
    return fault("server_error", reason);
  if (model.test(joined)) return fault("unrecognized_model", reason);
  if (effectiveStatus === 401 || auth.test(joined) || upstreamForbidden.test(joined))
    return fault("auth_failed", reason);
  return null;
}

function providerReason(responseCode: number | null, diagnostic: string): string {
  const status = responseCode === null ? "" : `HTTP ${String(responseCode)}`;
  return [status, diagnostic].filter(Boolean).join(": ");
}

function fault(
  code: RuntimeProviderFault["code"],
  reason: string,
  faultClass?: RuntimeProviderFault["faultClass"],
  resetAt?: string,
): RuntimeProviderFault {
  return {
    code,
    reason: reason.trim().slice(0, 1024) || code,
    ...(faultClass ? { faultClass } : {}),
    ...(resetAt ? { resetAt } : {}),
  };
}

function resetAtFrom(value: Record<string, unknown>): string | undefined {
  const direct = ["resetAt", "reset_at", "resetTime", "reset_time", "x-ratelimit-reset"].flatMap((key) =>
      value[key] === undefined ? [] : [value[key]],
    ),
    headers = diagnosticRecord(value.headers) ?? diagnosticRecord(value.response_headers),
    headerReset = headers ? (headers["x-ratelimit-reset"] ?? headers["ratelimit-reset"]) : undefined,
    retryAfter = headers?.["retry-after"] ?? value.retry_after ?? value.retryAfter;
  for (const candidate of [...direct, headerReset]) {
    const absolute = absoluteResetAt(candidate);
    if (absolute) return absolute;
  }
  return retryAfterAt(retryAfter);
}

function absoluteResetAt(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    if (/^\d+(?:\.\d+)?$/u.test(value.trim())) return epochResetAt(Number(value));
    const milliseconds = Date.parse(value);
    if (Number.isFinite(milliseconds)) return new Date(milliseconds).toISOString();
  }
  return typeof value === "number" && Number.isFinite(value) ? epochResetAt(value) : undefined;
}

function epochResetAt(value: number): string | undefined {
  const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
}

function retryAfterAt(value: unknown): string | undefined {
  if (typeof value === "string") {
    if (!value.trim()) return undefined;
    if (!/^-?\d+(?:\.\d+)?$/u.test(value.trim())) return absoluteResetAt(value);
  }
  const seconds = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? new Date(Date.now() + seconds * 1_000).toISOString() : undefined;
}
function integer(value: unknown): number | null {
  return Number.isInteger(value) ? Number(value) : null;
}
function diagnosticText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function diagnosticRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
