import type { AgentRuntimeSessionResult } from "./agent-runtime-contract.ts";

const unavailable = new Set([
  "runtime_subscription_required",
  "runtime_subscription_invalid",
  "provider_quota_exhausted",
  "provider_auth_failed",
  "runtime_instance_not_ready",
  "runtime_instance_not_found",
  "runtime_instance_disabled",
]);

/** Only provider availability failures can move a wake to a different account. */
export function canSwitchResidentCeoInstance(code: string): boolean {
  return code === "provider_fault" || unavailable.has(code);
}

export function residentCeoSettlementCode(result: AgentRuntimeSessionResult | null): string {
  const fallback = "resident_ceo_runtime_failed";
  if (result?.settlement?.outcome !== "failed") return fallback;
  const { code, reason } = result.settlement;
  if (code && unavailable.has(code)) return code;
  const attempt = result.session.attemptChain?.attempts.find(
    (row) => row.runtimeSessionId === result.session.runtimeSessionId,
  );
  const detail = reason ?? attempt?.reason ?? "";
  const embedded = detail.match(
    /\b(?:runtime_subscription_(?:required|invalid)|provider_quota_exhausted|provider_auth_failed|runtime_instance_(?:not_ready|not_found|disabled))\b/u,
  )?.[0];
  if (embedded) return embedded;
  if (/\bsubscription (?:is )?(?:required|expired|invalid|inactive)\b/iu.test(detail))
    return "runtime_subscription_required";
  if (
    /\b(?:authentication (?:failed|required)|invalid (?:api key|credentials)|unauthorized|(?:access )?token (?:expired|invalid)|please (?:log|sign) in)\b/iu.test(
      detail,
    )
  )
    return "provider_auth_failed";
  if (
    code === "quota_exhausted" ||
    attempt?.classification === "provider_quota" ||
    attempt?.faultClass === "quota_exhausted" ||
    /\b(?:quota (?:is )?(?:exhausted|exceeded)|(?:exceeded|exhausted) (?:your )?(?:current )?quota|usage limit (?:reached|exceeded))\b/iu.test(
      detail,
    )
  )
    return "provider_quota_exhausted";
  if (code === "provider_fault" || attempt?.classification === "provider_fault") return "provider_fault";
  return code && code !== "provider_exit" ? code : fallback;
}
