import type { AgentRuntimeSessionResult } from "./agent-runtime-contract.ts";

const unavailable = new Set([
  "runtime_subscription_required",
  "runtime_subscription_invalid",
  "runtime_subscription_expired",
  "runtime_credential_unavailable",
  "runtime_authentication_failed",
  "runtime_refresh_token_invalid",
  "runtime_auth_in_progress",
  "runtime_auth_probe_failed",
  "runtime_quota_unavailable",
  "runtime_capacity_exhausted",
  "provider_quota_exhausted",
  "provider_auth_failed",
  "runtime_instance_not_ready",
  "runtime_instance_not_found",
  "runtime_instance_disabled",
  "runtime_installation_not_found",
]);

const authDiagnostic = new RegExp(
  [
    String.raw`\b(?:authentication (?:failed|required)|unauthenticated|unauthorized|invalid[_ -]?(?:api[_ -]?key|credentials|token)|(?:access|refresh)[_ -]?token (?:expired|invalid)|please (?:log|sign) in)\b`,
    String.raw`\brequest failed \(401\)`,
    String.raw`\b(?:http|status(?:[_ ]code)?)\s*[:=]?\s*401\b`,
    String.raw`\bupstream(?:\s+access)?\s+forbidden\b`,
    String.raw`\baccess forbidden,\s*please contact (?:your |the )?administrator\b`,
    String.raw`^\[claude-code:[^\]]*(?:auth|unauthor)[^\]]*\]`,
  ].join("|"),
  "imu",
);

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
  const detail = [reason, attempt?.reason].filter((value): value is string => Boolean(value?.trim())).join("\n");
  for (const match of detail.matchAll(/\b(?:runtime|provider)_[a-z_]+\b/gu)) {
    if (unavailable.has(match[0])) return match[0];
  }
  if (/\bsubscription (?:is )?expired\b/iu.test(detail)) return "runtime_subscription_expired";
  if (/\bsubscription (?:is )?(?:required|invalid|inactive)\b/iu.test(detail)) return "runtime_subscription_required";
  if (code === "auth_failed" || authDiagnostic.test(detail)) return "provider_auth_failed";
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
