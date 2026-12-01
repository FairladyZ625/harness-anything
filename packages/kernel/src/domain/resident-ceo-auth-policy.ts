import type { ResidentCeoLeaseSnapshot } from "./resident-ceo-actions.ts";

/**
 * Resident CEO risk tier of one registered HA protocol command. The tier is declared beside the
 * single-source command registry (daemon protocol layer); this module only owns the judgment.
 */
export const residentCeoHaCommandRiskTiers = [
  "read_only",
  "operational",
  "high_impact_governance",
  "host_admin_forbidden",
] as const;
export type ResidentCeoHaCommandRiskTier = (typeof residentCeoHaCommandRiskTiers)[number];

/**
 * Per-sender trust level. `delegation-only` is the meaning every legacy `autoApproveSenders` entry
 * keeps (Tier 0/1 delegation auto-approval, no brokered HA command execution); the higher levels are
 * opt-in through `trustedSenders` and include every lower level.
 */
export const residentCeoSenderTrustLevels = ["delegation-only", "ha-operational", "ha-full-trusted"] as const;
export type ResidentCeoSenderTrustLevel = (typeof residentCeoSenderTrustLevels)[number];
export type ResidentCeoEffectiveTrust = ResidentCeoSenderTrustLevel | "untrusted";

/** The principal's own trust when the profile does not name it explicitly in `trustedSenders`. */
export const RESIDENT_CEO_DEFAULT_OWNER_TRUST: ResidentCeoSenderTrustLevel = "ha-operational";

export interface ResidentCeoTrustedSender {
  readonly personId: string;
  readonly trust: ResidentCeoSenderTrustLevel;
}

export interface ResidentCeoTrustProfile {
  readonly principalPersonId: string;
  readonly autoApproveSenders?: readonly string[];
  readonly trustedSenders?: readonly ResidentCeoTrustedSender[];
}

export function isResidentCeoHaCommandRiskTier(value: unknown): value is ResidentCeoHaCommandRiskTier {
  return typeof value === "string" && (residentCeoHaCommandRiskTiers as readonly string[]).includes(value);
}

export function isResidentCeoSenderTrustLevel(value: unknown): value is ResidentCeoSenderTrustLevel {
  return typeof value === "string" && (residentCeoSenderTrustLevels as readonly string[]).includes(value);
}

const trustRank: Readonly<Record<ResidentCeoEffectiveTrust, number>> = {
  untrusted: 0,
  "delegation-only": 1,
  "ha-operational": 2,
  "ha-full-trusted": 3,
};

export function residentCeoTrustAtLeast(trust: ResidentCeoEffectiveTrust, floor: ResidentCeoSenderTrustLevel): boolean {
  return trustRank[trust] >= trustRank[floor];
}

/**
 * Effective trust of one person. The principal defaults to `ha-operational`; an explicit
 * `trustedSenders` row (including one naming the principal) wins; a legacy allowlist entry maps to
 * `delegation-only`; everyone else is untrusted.
 */
export function effectiveResidentCeoSenderTrust(
  profile: ResidentCeoTrustProfile,
  personId: string,
): ResidentCeoEffectiveTrust {
  const explicit = (profile.trustedSenders ?? []).find((entry) => entry.personId === personId);
  if (explicit) return explicit.trust;
  if (personId === profile.principalPersonId) return RESIDENT_CEO_DEFAULT_OWNER_TRUST;
  if ((profile.autoApproveSenders ?? []).includes(personId)) return "delegation-only";
  return "untrusted";
}

/**
 * Senders allowed on the legacy delegation allowlist paths: legacy entries plus every trusted sender,
 * because each trust level includes `delegation-only`.
 */
export function residentCeoDelegationAllowlist(
  profile: Pick<ResidentCeoTrustProfile, "autoApproveSenders" | "trustedSenders"> & {
    readonly principalPersonId?: string;
  },
): readonly string[] {
  const merged = [...(profile.autoApproveSenders ?? [])];
  for (const entry of profile.trustedSenders ?? [])
    if (entry.personId !== profile.principalPersonId && !merged.includes(entry.personId)) merged.push(entry.personId);
  return merged;
}

export type ResidentCeoLeaseOwnership =
  | "none"
  | "own_active"
  | "own_expired"
  | "foreign_active"
  | "foreign_expired"
  | "unattributed_active";

/** Classifies a lease snapshot relative to the Resident CEO principal. */
export function classifyResidentCeoLeaseOwnership(input: {
  readonly lease: ResidentCeoLeaseSnapshot | null;
  readonly principalPersonId: string;
  readonly nowIso: string;
}): ResidentCeoLeaseOwnership {
  const { lease } = input;
  if (lease === null || lease.phase === "released") return "none";
  const expiresMs = typeof lease.expiresAt === "string" ? Date.parse(lease.expiresAt) : Number.NaN;
  const nowMs = Date.parse(input.nowIso);
  const expired =
    lease.phase === "orphaned" || (Number.isFinite(expiresMs) && Number.isFinite(nowMs) && expiresMs <= nowMs);
  const holder = typeof lease.actor?.principal?.personId === "string" ? lease.actor.principal.personId : null;
  if (holder === null) return expired ? "none" : "unattributed_active";
  if (holder === input.principalPersonId) return expired ? "own_expired" : "own_active";
  return expired ? "foreign_expired" : "foreign_active";
}

/** Target ownership of one brokered command, aggregated over every lease it touches. */
export type ResidentCeoHaCommandOwnership = "none" | "own" | "foreign" | "unresolved";

export function aggregateResidentCeoLeaseOwnership(
  leases: readonly ResidentCeoLeaseOwnership[],
): Exclude<ResidentCeoHaCommandOwnership, "unresolved"> {
  if (
    leases.some((entry) => entry === "foreign_active" || entry === "foreign_expired" || entry === "unattributed_active")
  )
    return "foreign";
  if (leases.some((entry) => entry === "own_active" || entry === "own_expired")) return "own";
  return "none";
}

export type ResidentCeoHaCommandChannel = "human-chat" | "peer-request" | "heartbeat";
export type ResidentCeoHaCommandGateMode = "off" | "secondary-guard" | "auto-promote";

export type ResidentCeoHaCommandAuthorization =
  | { readonly decision: "execute"; readonly approvalMode: "owner-direct" | "allowlist-auto" }
  | { readonly decision: "gate"; readonly reason: string }
  | { readonly decision: "propose"; readonly reason: string }
  | { readonly decision: "deny"; readonly code: string; readonly reason: string };

/**
 * One authorization matrix for every brokered HA command: trust × risk tier × target ownership ×
 * gate mode. Unclassified commands, host-admin commands, foreign or unresolved targets and
 * advisory-only profiles fail closed before trust is consulted.
 */
export function evaluateResidentCeoHaCommandAuthorization(input: {
  readonly approvalGated: boolean;
  readonly channel: ResidentCeoHaCommandChannel;
  readonly actorIsPrincipal: boolean;
  readonly trust: ResidentCeoEffectiveTrust;
  readonly riskTier: ResidentCeoHaCommandRiskTier | null;
  readonly ownership: ResidentCeoHaCommandOwnership;
  readonly gateMode: ResidentCeoHaCommandGateMode;
}): ResidentCeoHaCommandAuthorization {
  if (!input.approvalGated)
    return {
      decision: "deny",
      code: "resident_ceo_advisory_only",
      reason: "Resident CEO execution policy is advisory-only; brokered HA commands require approval-gated policy.",
    };
  if (input.channel === "heartbeat")
    return {
      decision: "deny",
      code: "resident_ceo_ha_command_channel_denied",
      reason: "Heartbeat turns have no requesting person and cannot run brokered HA commands.",
    };
  if (input.channel === "human-chat" && !input.actorIsPrincipal)
    return {
      decision: "deny",
      code: "resident_ceo_principal_mismatch",
      reason: "human-chat actor does not match the Resident CEO principal.",
    };
  if (input.riskTier === null)
    return {
      decision: "deny",
      code: "resident_ceo_ha_command_unclassified",
      reason: "Command has no declared Resident CEO risk tier; unclassified commands fail closed.",
    };
  if (input.riskTier === "host_admin_forbidden")
    return {
      decision: "deny",
      code: "resident_ceo_ha_command_forbidden",
      reason: "Host-admin commands are never executed by the Resident CEO; run them directly as a human.",
    };
  if (input.ownership === "foreign")
    return {
      decision: "deny",
      code: "resident_ceo_foreign_lease_blocked",
      reason:
        "Target holds a lease of another principal (or an unattributed active lease); the Resident CEO never overrides it.",
    };
  if (input.ownership === "unresolved")
    return {
      decision: "deny",
      code: "resident_ceo_ha_command_target_unresolved",
      reason: "Command target ownership could not be resolved to the principal; refusing fail-closed.",
    };
  const floor: ResidentCeoSenderTrustLevel =
    input.riskTier === "read_only"
      ? "delegation-only"
      : input.riskTier === "operational"
        ? "ha-operational"
        : "ha-full-trusted";
  const trusted = residentCeoTrustAtLeast(input.trust, floor);
  if (input.channel === "human-chat") {
    return trusted
      ? { decision: "execute", approvalMode: "owner-direct" }
      : { decision: "propose", reason: `owner_trust_below_${floor}` };
  }
  if (input.gateMode === "off")
    return trusted
      ? { decision: "execute", approvalMode: "allowlist-auto" }
      : { decision: "propose", reason: `sender_trust_below_${floor}` };
  if (input.gateMode === "secondary-guard")
    return trusted
      ? { decision: "gate", reason: "secondary_guard" }
      : { decision: "propose", reason: `sender_trust_below_${floor}` };
  return { decision: "gate", reason: trusted ? "auto_promote_trusted" : "auto_promote_untrusted" };
}
