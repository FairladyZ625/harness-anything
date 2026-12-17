import {
  effectiveResidentCeoExecutionPolicy,
  effectiveResidentCeoProposalActionKind,
  effectiveResidentCeoProposalSourceChannel,
  evaluateResidentCeoOwnerDirectApproval,
  isResidentCeoTier1ActionKind,
  isValidResidentCeoTargetNodeId,
  type ResidentCeoActionAuditEntry,
  type ResidentCeoCleanupMode,
  type ResidentCeoProposalActionKind,
  type ResidentCeoProposalSourceChannel,
} from "./resident-ceo-actions.ts";
import {
  effectiveResidentCeoSenderTrust,
  isResidentCeoMode,
  isResidentCeoSenderTrustLevel,
  residentCeoDelegationAllowlist,
  residentCeoRequiredTrustForRiskTier,
  residentCeoTrustAtLeast,
  type ResidentCeoEffectiveTrust,
  type ResidentCeoHaCommandRiskTier,
  type ResidentCeoMode,
  type ResidentCeoSenderTrustLevel,
  type ResidentCeoTrustedSender,
} from "./resident-ceo-auth-policy.ts";

import {
  clampResidentCeoHistoryLimit,
  matchesResidentCeoHistoryCause,
  normalizeResidentCeoHistoryEntry,
  RESIDENT_CEO_MAX_HISTORY,
  type ResidentCeoHistoryCauseFilter,
  type ResidentCeoHistoryEntry,
  type ResidentCeoWakeCause,
  type ResidentCeoWakeStatus,
} from "./resident-ceo-history.ts";

import {
  bindResidentCeoProposal,
  reconcileResidentCeoDelegation,
  residentCeoDelegationForWake,
  type ResidentCeoDelegationBinding,
  type ResidentCeoDelegationRecord,
} from "./resident-ceo-delegation-lifecycle.ts";
export * from "./resident-ceo-delegation-lifecycle.ts";
export * from "./resident-ceo-actions.ts";
export * from "./resident-ceo-auth-policy.ts";
export * from "./resident-ceo-history.ts";

export const RESIDENT_CEO_PROFILE_SCHEMA = "resident-ceo-profile/v1" as const;
export const RESIDENT_CEO_HEARTBEAT_DISABLED_SEC = 0;
export const RESIDENT_CEO_MIN_HEARTBEAT_INTERVAL_SEC = 30;
export const RESIDENT_CEO_MAX_HEARTBEAT_INTERVAL_SEC = 86_400;
export const RESIDENT_CEO_DEFAULT_SESSION_IDLE_ROTATE_SEC = 300;
export const RESIDENT_CEO_DEFAULT_SESSION_MAX_INPUT_TOKENS = 60_000;
export const RESIDENT_CEO_DEFAULT_SESSION_MAX_TURNS = 20;
export const RESIDENT_CEO_MAX_PROPOSALS = 50;
export const RESIDENT_CEO_DEFAULT_GATE_MIN_CONFIDENCE = 0.85;
export const RESIDENT_CEO_GATE_ABSTAIN_OPTION_ID = "insufficient_information" as const;
export const residentCeoProfileStatuses = ["stopped", "running"] as const;
export const residentCeoWatcherStates = ["starting", "active", "retrying", "inactive", "repo_mismatch"] as const;
export const residentCeoExecutionPolicies = ["advisory-only", "approval-gated"] as const;
export const residentCeoProposalStatuses = ["pending_approval", "promoted", "rejected", "failed"] as const;
export const residentCeoApprovalModes = ["manual", "allowlist-auto", "decider-auto", "owner-direct"] as const;
export const residentCeoApprovalGateModes = ["off", "secondary-guard", "auto-promote"] as const;
export const residentCeoGateOptionIds = [
  "approve_low_risk",
  "require_human_approval",
  RESIDENT_CEO_GATE_ABSTAIN_OPTION_ID,
] as const;

export type ResidentCeoProfileStatus = (typeof residentCeoProfileStatuses)[number];
export type ResidentCeoWatcherState = (typeof residentCeoWatcherStates)[number];
export type ResidentCeoExecutionPolicy = (typeof residentCeoExecutionPolicies)[number];
export type ResidentCeoProposalStatus = (typeof residentCeoProposalStatuses)[number];
export type ResidentCeoApprovalMode = (typeof residentCeoApprovalModes)[number];
export type ResidentCeoApprovalGateMode = (typeof residentCeoApprovalGateModes)[number];
export type ResidentCeoGateOptionId = (typeof residentCeoGateOptionIds)[number];
export type ResidentCeoPromotedTaskTerminalState = "done" | "cancelled" | "blocked" | "stalled";

export interface ResidentCeoApprovalGateConfig {
  readonly mode: ResidentCeoApprovalGateMode;
  readonly providerId?: string | null;
  readonly minConfidence?: number;
}

export interface ResidentCeoGateVerdict {
  readonly mode: ResidentCeoApprovalGateMode;
  readonly selected: ResidentCeoGateOptionId | null;
  readonly confidence: number | null;
  readonly minConfidence: number;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly evaluatedAt: string;
  readonly fallbackReason: string | null;
}

export interface ResidentCeoGateObservation {
  readonly selected: string | null;
  readonly distribution: Readonly<Record<string, number>> | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly evaluatedAt: string;
  readonly errorReason?: string | null;
}

export type ResidentCeoGateEvaluation =
  | {
      readonly allowAutoPromote: true;
      readonly workId: string;
      readonly verdict: ResidentCeoGateVerdict;
    }
  | {
      readonly allowAutoPromote: false;
      readonly verdict: ResidentCeoGateVerdict;
    };

export interface ResidentCeoWakeReceipt extends ResidentCeoDelegationBinding {
  readonly wakeId: string;
  readonly cause: ResidentCeoWakeCause;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly status: ResidentCeoWakeStatus;
  readonly runtimeSessionId: string | null;
  readonly peerRequestId?: string;
  readonly detail: string | null;
  readonly errorCode?: string;
}

export interface ResidentCeoProposalTerminalOutcome {
  readonly taskStatus: ResidentCeoPromotedTaskTerminalState;
  readonly summary: string;
  readonly reportedAt: string;
  readonly deliveryCommitSha?: string | null;
  readonly executionId?: string | null;
}

export interface ResidentCeoDelegationProposal extends ResidentCeoDelegationBinding {
  readonly proposalId: string;
  readonly peerRequestId: string;
  readonly fromPersonId: string;
  readonly summary: string;
  readonly actionKind?: ResidentCeoProposalActionKind;
  readonly sourceChannel?: ResidentCeoProposalSourceChannel;
  readonly targetTaskId?: string | null;
  readonly cleanupMode?: ResidentCeoCleanupMode | null;
  readonly planContent?: string | null;
  readonly haCommand?: ResidentCeoHaCommandProposal | null;
  readonly proposedTitle: string;
  readonly proposedWorkId: string | null;
  readonly proposedAgentId: string | null;
  readonly proposedTargetNodeId?: string | null;
  readonly proposedSupersedesTaskId?: string | null;
  readonly proposedPrompt: string | null;
  readonly rationale: string;
  readonly wakeId: string;
  readonly status: ResidentCeoProposalStatus;
  readonly approvalMode: ResidentCeoApprovalMode | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decidedByPersonId: string | null;
  readonly promotedTaskId: string | null;
  readonly supersededTaskId?: string | null;
  readonly supersedeError?: string | null;
  readonly dispatchedTargetNodeId?: string | null;
  readonly dispatchRuntimeSessionId: string | null;
  readonly dispatchError: string | null;
  readonly rejectionReason: string | null;
  readonly gateVerdict?: ResidentCeoGateVerdict | null;
  readonly terminalOutcome: ResidentCeoProposalTerminalOutcome | null;
}

export type ResidentCeoActionProposal = ResidentCeoDelegationProposal;

/** The brokered HA command a pending or settled `ha_command` proposal carries. */
export interface ResidentCeoHaCommandProposal {
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly riskTier: ResidentCeoHaCommandRiskTier | null;
  readonly senderTrust: ResidentCeoEffectiveTrust;
  readonly targetRef: string | null;
  readonly triggerPeerRequestId: string | null;
  readonly resultRef?: string | null;
  readonly receiptOutcome?: string | null;
}

export interface ResidentCeoFallbackRuntimeInstance {
  readonly runtimeInstanceId: string;
  readonly model?: string | null;
}

export function validResidentCeoFallbacks(value: unknown): value is readonly ResidentCeoFallbackRuntimeInstance[] {
  return (
    Array.isArray(value) &&
    value.length <= 8 &&
    value.every(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.runtimeInstanceId === "string" &&
        entry.runtimeInstanceId.trim().length > 0 &&
        (entry.model == null || (typeof entry.model === "string" && entry.model.trim().length > 0)),
    )
  );
}

function normalizeFallbacks(input: ResidentCeoProfileInput) {
  const list = input.fallbackRuntimeInstances;
  if (list === undefined) return {};
  if (!validResidentCeoFallbacks(list))
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      "Specify up to eight fallback instances with nonempty ids and optional models.",
    );
  const seen = new Set([input.runtimeInstanceId.trim()]);
  const fallbackRuntimeInstances: ResidentCeoFallbackRuntimeInstance[] = [];
  for (const entry of list) {
    const runtimeInstanceId = entry.runtimeInstanceId.trim();
    if (seen.has(runtimeInstanceId)) continue;
    seen.add(runtimeInstanceId);
    fallbackRuntimeInstances.push({ runtimeInstanceId, ...(entry.model == null ? {} : { model: entry.model.trim() }) });
  }
  return { fallbackRuntimeInstances };
}

export interface ResidentCeoProfile {
  readonly schema: typeof RESIDENT_CEO_PROFILE_SCHEMA;
  readonly principalPersonId: string;
  readonly repoId?: string;
  readonly runtimeInstanceId: string;
  readonly model: string;
  readonly fallbackRuntimeInstances?: readonly ResidentCeoFallbackRuntimeInstance[];
  readonly heartbeatIntervalSec: number;
  readonly sessionIdleRotateSec?: number;
  readonly sessionMaxInputTokens?: number;
  readonly sessionMaxTurns?: number;
  readonly sessionStartedAt?: string | null;
  readonly sessionTurnCount?: number;
  readonly lastInputTokens?: number | null;
  readonly lastCachedInputTokens?: number | null;
  readonly lastRotationReason?: "idle_ttl" | "max_input_tokens" | "max_turns" | "manual_reset" | null;
  readonly executionPolicy?: ResidentCeoExecutionPolicy;
  readonly defaultWorkId?: string | null;
  readonly defaultAgentId?: string | null;
  readonly autoApproveSenders?: readonly string[];
  readonly trustedSenders?: readonly ResidentCeoTrustedSender[];
  readonly approvalGate?: ResidentCeoApprovalGateConfig;
  readonly persistentSessionId: string | null;
  readonly status: ResidentCeoProfileStatus;
  readonly lastWake: ResidentCeoWakeReceipt | null;
  readonly delegations?: readonly ResidentCeoDelegationRecord[];
  readonly proposals?: readonly ResidentCeoDelegationProposal[];
  readonly actionAuditLog?: readonly ResidentCeoActionAuditEntry[];
  readonly history?: readonly ResidentCeoHistoryEntry[];
  readonly updatedAt: string;
}

export type ResidentCeoProfileInput = Pick<
  ResidentCeoProfile,
  | "principalPersonId"
  | "repoId"
  | "runtimeInstanceId"
  | "fallbackRuntimeInstances"
  | "model"
  | "heartbeatIntervalSec"
  | "sessionIdleRotateSec"
  | "sessionMaxInputTokens"
  | "sessionMaxTurns"
  | "executionPolicy"
  | "defaultWorkId"
  | "defaultAgentId"
  | "autoApproveSenders"
  | "trustedSenders"
  | "approvalGate"
>;

export type ResidentCeoErrorCode =
  | "resident_ceo_invalid_profile"
  | "resident_ceo_principal_mismatch"
  | "resident_ceo_advisory_only"
  | "resident_ceo_proposal_not_found"
  | "resident_ceo_proposal_transition_invalid"
  | "resident_ceo_tier2_forbidden"
  | "resident_ceo_tier0_target_denied"
  | "resident_ceo_tier0_limit_exceeded"
  | "resident_ceo_active_lease_blocked"
  | "resident_ceo_foreign_lease_blocked"
  | "resident_ceo_task_not_planned"
  | "resident_ceo_ha_command_unclassified"
  | "resident_ceo_ha_command_forbidden"
  | "resident_ceo_ha_command_target_unresolved";

export class ResidentCeoProfileError extends Error {
  readonly code: ResidentCeoErrorCode;

  constructor(code: ResidentCeoErrorCode, message: string) {
    super(message);
    this.name = "ResidentCeoProfileError";
    this.code = code;
  }
}

const ENTITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export function isValidResidentCeoEntityId(value: string): boolean {
  return ENTITY_ID_PATTERN.test(value);
}

function normalizeOptionalEntityId(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!ENTITY_ID_PATTERN.test(trimmed))
    throw new ResidentCeoProfileError("resident_ceo_invalid_profile", `Invalid ${label}: ${value}.`);
  return trimmed;
}

function normalizeAutoApproveSenders(senders: readonly string[] | undefined): readonly string[] | undefined {
  if (senders === undefined) return undefined;
  const normalized: string[] = [];
  for (const sender of senders) {
    const trimmed = sender.trim();
    if (!ENTITY_ID_PATTERN.test(trimmed))
      throw new ResidentCeoProfileError("resident_ceo_invalid_profile", `Invalid auto-approve sender id: ${sender}.`);
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return Object.freeze(normalized);
}

function normalizeTrustedSenders(
  senders: readonly ResidentCeoTrustedSender[] | undefined,
): readonly ResidentCeoTrustedSender[] | undefined {
  if (senders === undefined) return undefined;
  const normalized: ResidentCeoTrustedSender[] = [];
  for (const sender of senders) {
    const personId = typeof sender?.personId === "string" ? sender.personId.trim() : "";
    if (!ENTITY_ID_PATTERN.test(personId))
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        `Invalid trusted sender id: ${String(sender?.personId)}.`,
      );
    if (!isResidentCeoSenderTrustLevel(sender.trust))
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        `Invalid trust level for ${personId}: ${String(sender.trust)}. Expected delegation-only, ha-operational, or ha-full-trusted.`,
      );
    const existing = normalized.findIndex((entry) => entry.personId === personId);
    const entry = Object.freeze({ personId, trust: sender.trust });
    if (existing >= 0) normalized[existing] = entry;
    else normalized.push(entry);
  }
  return Object.freeze(normalized);
}

export function isResidentCeoExecutionPolicy(value: unknown): value is ResidentCeoExecutionPolicy {
  return typeof value === "string" && (residentCeoExecutionPolicies as readonly string[]).includes(value);
}

export function assertResidentCeoExecutionAllowed(
  profile: Pick<ResidentCeoProfile, "executionPolicy">,
  operation: string,
): void {
  if (effectiveResidentCeoExecutionPolicy(profile) !== "approval-gated") {
    throw new ResidentCeoProfileError(
      "resident_ceo_advisory_only",
      `Resident CEO execution policy is advisory-only; ${operation} requires --policy approval-gated.`,
    );
  }
}

function isValidGateMinConfidence(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1;
}

export function isResidentCeoApprovalGateMode(value: unknown): value is ResidentCeoApprovalGateMode {
  return typeof value === "string" && (residentCeoApprovalGateModes as readonly string[]).includes(value);
}

function isResidentCeoGateOptionId(value: unknown): value is ResidentCeoGateOptionId {
  return typeof value === "string" && (residentCeoGateOptionIds as readonly string[]).includes(value);
}

function normalizeApprovalGate(
  gate: ResidentCeoApprovalGateConfig | undefined,
): ResidentCeoApprovalGateConfig | undefined {
  if (gate === undefined) return undefined;
  if (!isResidentCeoApprovalGateMode(gate.mode)) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      `Invalid approvalGate.mode: ${String(gate.mode)}. Expected off, secondary-guard, or auto-promote.`,
    );
  }
  const providerId = normalizeOptionalEntityId(gate.providerId, "approvalGate.providerId");
  if (gate.minConfidence !== undefined && !isValidGateMinConfidence(gate.minConfidence)) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      `Invalid approvalGate.minConfidence: ${String(gate.minConfidence)}. Expected a finite number in (0, 1].`,
    );
  }
  return {
    mode: gate.mode,
    ...(providerId === undefined ? {} : { providerId }),
    ...(gate.minConfidence === undefined ? {} : { minConfidence: gate.minConfidence }),
  };
}

export function effectiveResidentCeoApprovalGate(profile: Pick<ResidentCeoProfile, "approvalGate">): {
  readonly mode: ResidentCeoApprovalGateMode;
  readonly providerId: string | null;
  readonly minConfidence: number;
} {
  const configured = profile.approvalGate;
  return {
    mode: configured?.mode ?? "off",
    providerId: configured?.providerId ?? null,
    minConfidence: configured?.minConfidence ?? RESIDENT_CEO_DEFAULT_GATE_MIN_CONFIDENCE,
  };
}

export function evaluateResidentCeoAutoApproval(
  profile: Pick<ResidentCeoProfile, "executionPolicy" | "autoApproveSenders" | "defaultWorkId"> &
    Partial<Pick<ResidentCeoProfile, "principalPersonId" | "trustedSenders">>,
  proposal: Pick<
    ResidentCeoDelegationProposal,
    "fromPersonId" | "proposedWorkId" | "actionKind" | "targetTaskId" | "planContent"
  >,
): { readonly autoApprove: true; readonly workId: string } | { readonly autoApprove: false } {
  if (effectiveResidentCeoExecutionPolicy(profile) !== "approval-gated") return { autoApprove: false };
  const allowlist = residentCeoDelegationAllowlist(profile);
  if (!allowlist.includes(proposal.fromPersonId)) return { autoApprove: false };
  const actionKind = effectiveResidentCeoProposalActionKind(proposal);
  if (!isResidentCeoTier1ActionKind(actionKind)) return { autoApprove: false };
  if (actionKind === "promote_and_dispatch") {
    const workId = proposal.proposedWorkId ?? profile.defaultWorkId ?? null;
    if (workId === null || workId.trim().length === 0) return { autoApprove: false };
    return { autoApprove: true, workId };
  }
  const targetTaskId = proposal.targetTaskId?.trim() ?? "";
  if (targetTaskId.length === 0 || !ENTITY_ID_PATTERN.test(targetTaskId)) return { autoApprove: false };
  if (actionKind === "doc_sync_plan" && (!proposal.planContent || proposal.planContent.trim().length === 0)) {
    return { autoApprove: false };
  }
  const workId = (proposal.proposedWorkId ?? profile.defaultWorkId ?? "").trim();
  return { autoApprove: true, workId };
}

function readOptionProbability(distribution: Readonly<Record<string, number>> | null, optionId: string): number | null {
  if (distribution === null || !Object.hasOwn(distribution, optionId)) return null;
  const value = distribution[optionId];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

export function checkResidentCeoGatePreconditions(
  profile: Pick<
    ResidentCeoProfile,
    "executionPolicy" | "autoApproveSenders" | "defaultWorkId" | "defaultAgentId" | "approvalGate"
  > &
    Partial<Pick<ResidentCeoProfile, "principalPersonId" | "trustedSenders">>,
  proposal: Pick<
    ResidentCeoDelegationProposal,
    | "fromPersonId"
    | "proposedWorkId"
    | "proposedAgentId"
    | "proposedTargetNodeId"
    | "proposedSupersedesTaskId"
    | "actionKind"
    | "targetTaskId"
    | "planContent"
  >,
): { readonly ok: true; readonly workId: string } | { readonly ok: false; readonly reason: string } {
  const gate = effectiveResidentCeoApprovalGate(profile);
  if (effectiveResidentCeoExecutionPolicy(profile) !== "approval-gated")
    return { ok: false, reason: "execution_policy_not_approval_gated" };
  if (!isResidentCeoApprovalGateMode(gate.mode) || gate.mode === "off") return { ok: false, reason: "gate_mode_off" };
  if (!isValidGateMinConfidence(gate.minConfidence)) return { ok: false, reason: "invalid_min_confidence" };
  if (gate.mode === "secondary-guard" && !residentCeoDelegationAllowlist(profile).includes(proposal.fromPersonId))
    return { ok: false, reason: "sender_not_allowlisted" };
  const actionKind = effectiveResidentCeoProposalActionKind(proposal);
  if (!isResidentCeoTier1ActionKind(actionKind)) return { ok: false, reason: "forbidden_action_kind" };
  const rawAgentId = proposal.proposedAgentId ?? profile.defaultAgentId ?? null;
  if (rawAgentId !== null && rawAgentId.trim().length > 0 && !ENTITY_ID_PATTERN.test(rawAgentId.trim()))
    return { ok: false, reason: "invalid_agent_id" };
  const rawTargetNodeId = proposal.proposedTargetNodeId ?? null;
  if (
    rawTargetNodeId !== null &&
    rawTargetNodeId.trim().length > 0 &&
    !isValidResidentCeoTargetNodeId(rawTargetNodeId.trim())
  )
    return { ok: false, reason: "invalid_target_node_id" };
  const rawSupersedesTaskId = proposal.proposedSupersedesTaskId ?? null;
  if (
    rawSupersedesTaskId !== null &&
    rawSupersedesTaskId.trim().length > 0 &&
    !ENTITY_ID_PATTERN.test(rawSupersedesTaskId.trim())
  )
    return { ok: false, reason: "invalid_supersedes_task_id" };
  if (actionKind === "promote_and_dispatch") {
    const rawWorkId = proposal.proposedWorkId ?? profile.defaultWorkId ?? null;
    const workId = rawWorkId?.trim() ?? "";
    if (workId.length === 0) return { ok: false, reason: "missing_work_id" };
    if (!ENTITY_ID_PATTERN.test(workId)) return { ok: false, reason: "invalid_work_id" };
    return { ok: true, workId };
  }
  const targetTaskId = proposal.targetTaskId?.trim() ?? "";
  if (targetTaskId.length === 0 || !ENTITY_ID_PATTERN.test(targetTaskId)) {
    return { ok: false, reason: "missing_or_invalid_target_task_id" };
  }
  if (actionKind === "doc_sync_plan" && (!proposal.planContent || proposal.planContent.trim().length === 0)) {
    return { ok: false, reason: "missing_plan_content" };
  }
  const rawWorkId = proposal.proposedWorkId ?? profile.defaultWorkId ?? null;
  const workId = rawWorkId?.trim() ?? "";
  if (workId.length > 0 && !ENTITY_ID_PATTERN.test(workId)) return { ok: false, reason: "invalid_work_id" };
  return { ok: true, workId };
}

export function evaluateResidentCeoGateDecision(input: {
  readonly profile: Pick<
    ResidentCeoProfile,
    "executionPolicy" | "autoApproveSenders" | "defaultWorkId" | "defaultAgentId" | "approvalGate"
  > &
    Partial<Pick<ResidentCeoProfile, "principalPersonId" | "trustedSenders">>;
  readonly proposal: Pick<
    ResidentCeoDelegationProposal,
    | "fromPersonId"
    | "proposedWorkId"
    | "proposedAgentId"
    | "proposedTargetNodeId"
    | "proposedSupersedesTaskId"
    | "actionKind"
    | "targetTaskId"
    | "planContent"
  >;
  readonly observation: ResidentCeoGateObservation;
}): ResidentCeoGateEvaluation {
  const gate = effectiveResidentCeoApprovalGate(input.profile);
  const selected = isResidentCeoGateOptionId(input.observation.selected) ? input.observation.selected : null;
  const selectedConfidence = selected !== null ? readOptionProbability(input.observation.distribution, selected) : null;
  const buildVerdict = (fallbackReason: string | null, confidence: number | null): ResidentCeoGateVerdict => ({
    mode: gate.mode,
    selected,
    confidence,
    minConfidence: gate.minConfidence,
    providerId: input.observation.providerId,
    model: input.observation.model,
    evaluatedAt: input.observation.evaluatedAt,
    fallbackReason,
  });

  const precheck = checkResidentCeoGatePreconditions(input.profile, input.proposal);
  if (!precheck.ok) {
    return { allowAutoPromote: false, verdict: buildVerdict(precheck.reason, selectedConfidence) };
  }
  return scoreResidentCeoGateObservation(input.observation, gate.minConfidence, precheck.workId, buildVerdict);
}

/**
 * Gate verdict for a brokered `ha_command` proposal. Trust, tier and ownership were judged by the
 * authorization matrix before the gate ran; the gate only adds the decision model's three-way answer.
 */
export function evaluateResidentCeoHaCommandGateDecision(input: {
  readonly profile: Pick<ResidentCeoProfile, "approvalGate">;
  readonly observation: ResidentCeoGateObservation;
}): ResidentCeoGateEvaluation {
  const gate = effectiveResidentCeoApprovalGate(input.profile);
  const selected = isResidentCeoGateOptionId(input.observation.selected) ? input.observation.selected : null;
  const buildVerdict = (fallbackReason: string | null, confidence: number | null): ResidentCeoGateVerdict => ({
    mode: gate.mode,
    selected,
    confidence,
    minConfidence: gate.minConfidence,
    providerId: input.observation.providerId,
    model: input.observation.model,
    evaluatedAt: input.observation.evaluatedAt,
    fallbackReason,
  });
  if (gate.mode === "off" || !isValidGateMinConfidence(gate.minConfidence)) {
    const confidence = selected !== null ? readOptionProbability(input.observation.distribution, selected) : null;
    return {
      allowAutoPromote: false,
      verdict: buildVerdict(gate.mode === "off" ? "gate_mode_off" : "invalid_min_confidence", confidence),
    };
  }
  return scoreResidentCeoGateObservation(input.observation, gate.minConfidence, "", buildVerdict);
}

function scoreResidentCeoGateObservation(
  observation: ResidentCeoGateObservation,
  minConfidence: number,
  workId: string,
  buildVerdict: (fallbackReason: string | null, confidence: number | null) => ResidentCeoGateVerdict,
): ResidentCeoGateEvaluation {
  const selected = isResidentCeoGateOptionId(observation.selected) ? observation.selected : null;
  const selectedConfidence = selected !== null ? readOptionProbability(observation.distribution, selected) : null;
  const approveConfidence = readOptionProbability(observation.distribution, "approve_low_risk");
  const errorReason = observation.errorReason?.trim() ?? "";
  if (errorReason.length > 0) {
    return { allowAutoPromote: false, verdict: buildVerdict(errorReason, selectedConfidence) };
  }
  if (selected === null) {
    return { allowAutoPromote: false, verdict: buildVerdict("invalid_decision_option", null) };
  }
  if (selected === RESIDENT_CEO_GATE_ABSTAIN_OPTION_ID) {
    return { allowAutoPromote: false, verdict: buildVerdict("abstained_insufficient_information", selectedConfidence) };
  }
  if (selected !== "approve_low_risk") {
    return { allowAutoPromote: false, verdict: buildVerdict("selected_require_human_approval", selectedConfidence) };
  }
  if (approveConfidence === null) {
    return { allowAutoPromote: false, verdict: buildVerdict("missing_confidence", null) };
  }
  if (approveConfidence < minConfidence) {
    return { allowAutoPromote: false, verdict: buildVerdict("confidence_below_threshold", approveConfidence) };
  }
  return { allowAutoPromote: true, workId, verdict: buildVerdict(null, approveConfidence) };
}

export type ParsedResidentCeoDelegationDecision =
  | { readonly decision: "advise_only"; readonly rationale: string }
  | {
      readonly decision: "propose_task";
      readonly proposedTitle: string;
      readonly proposedWorkId: string | null;
      readonly proposedAgentId: string | null;
      readonly proposedTargetNodeId: string | null;
      readonly proposedSupersedesTaskId: string | null;
      readonly proposedPrompt: string | null;
      readonly rationale: string;
    };

function extractCandidateJsonObject(
  text: string,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false } {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const raw = (fenced?.[1] ?? text).trim();
  if (!raw.startsWith("{") || !raw.endsWith("}")) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
      return { ok: true, value: parsed as Record<string, unknown> };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function optionalProposalText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function optionalProposalId(value: unknown): string | null {
  const text = optionalProposalText(value);
  return text !== null && ENTITY_ID_PATTERN.test(text) ? text : null;
}

function optionalProposalTargetNodeId(value: unknown): string | null {
  const text = optionalProposalText(value);
  return text !== null && isValidResidentCeoTargetNodeId(text) ? text : null;
}

export function parseResidentCeoDelegationDecision(
  responseText: string,
  fallback: {
    readonly summary: string;
    readonly defaultWorkId: string | null;
    readonly defaultAgentId: string | null;
    readonly requestedAction: string;
  },
): ParsedResidentCeoDelegationDecision {
  const trimmed = responseText.trim();
  const parsed = extractCandidateJsonObject(trimmed);
  if (parsed.ok) {
    const action = optionalProposalText(parsed.value.action);
    const rationale = optionalProposalText(parsed.value.rationale) ?? trimmed;
    if (action === "advise_only") return { decision: "advise_only", rationale };
    if (action === "propose_task") {
      return {
        decision: "propose_task",
        proposedTitle: optionalProposalText(parsed.value.title) ?? fallback.summary,
        proposedWorkId: optionalProposalId(parsed.value.workId) ?? fallback.defaultWorkId,
        proposedAgentId: optionalProposalId(parsed.value.agentId) ?? fallback.defaultAgentId,
        proposedTargetNodeId: optionalProposalTargetNodeId(parsed.value.targetNodeId),
        proposedSupersedesTaskId: optionalProposalId(parsed.value.supersedesTaskId),
        proposedPrompt: optionalProposalText(parsed.value.prompt) ?? fallback.requestedAction,
        rationale,
      };
    }
  }
  return {
    decision: "propose_task",
    proposedTitle: fallback.summary,
    proposedWorkId: fallback.defaultWorkId,
    proposedAgentId: fallback.defaultAgentId,
    proposedTargetNodeId: null,
    proposedSupersedesTaskId: null,
    proposedPrompt: fallback.requestedAction,
    rationale: trimmed || fallback.summary,
  };
}

export function isValidResidentCeoHeartbeatIntervalSec(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    (value === RESIDENT_CEO_HEARTBEAT_DISABLED_SEC ||
      (value >= RESIDENT_CEO_MIN_HEARTBEAT_INTERVAL_SEC && value <= RESIDENT_CEO_MAX_HEARTBEAT_INTERVAL_SEC))
  );
}

export function isValidResidentCeoSessionRotationMetadata(value: {
  readonly sessionIdleRotateSec?: unknown;
  readonly sessionMaxInputTokens?: unknown;
  readonly sessionMaxTurns?: unknown;
  readonly sessionStartedAt?: unknown;
  readonly sessionTurnCount?: unknown;
  readonly lastInputTokens?: unknown;
  readonly lastCachedInputTokens?: unknown;
  readonly lastRotationReason?: unknown;
}): boolean {
  return (
    (value.sessionIdleRotateSec === undefined ||
      (Number.isSafeInteger(value.sessionIdleRotateSec) && Number(value.sessionIdleRotateSec) >= 0)) &&
    (value.sessionMaxInputTokens === undefined ||
      (Number.isSafeInteger(value.sessionMaxInputTokens) && Number(value.sessionMaxInputTokens) >= 1)) &&
    (value.sessionMaxTurns === undefined ||
      (Number.isSafeInteger(value.sessionMaxTurns) && Number(value.sessionMaxTurns) >= 1)) &&
    (value.sessionStartedAt === undefined ||
      value.sessionStartedAt === null ||
      typeof value.sessionStartedAt === "string") &&
    (value.sessionTurnCount === undefined ||
      (Number.isSafeInteger(value.sessionTurnCount) && Number(value.sessionTurnCount) >= 0)) &&
    (value.lastInputTokens === undefined ||
      value.lastInputTokens === null ||
      (Number.isSafeInteger(value.lastInputTokens) && Number(value.lastInputTokens) >= 0)) &&
    (value.lastCachedInputTokens === undefined ||
      value.lastCachedInputTokens === null ||
      (Number.isSafeInteger(value.lastCachedInputTokens) && Number(value.lastCachedInputTokens) >= 0)) &&
    (value.lastRotationReason === undefined ||
      value.lastRotationReason === null ||
      ["idle_ttl", "max_input_tokens", "max_turns", "manual_reset"].includes(String(value.lastRotationReason)))
  );
}

export interface ResidentCeoProposalBlockExplanation {
  readonly code: string;
  readonly summary: string;
  readonly requiredTrust: ResidentCeoSenderTrustLevel | null;
  readonly currentSenderTrust: ResidentCeoEffectiveTrust;
  readonly proposalSenderTrust: ResidentCeoEffectiveTrust | null;
  readonly remedy: string;
}

/**
 * Explains why a `pending_approval` proposal is currently held and names the exact missing
 * permission or configuration fix. Works on both newly created and legacy persisted proposals.
 */
export function explainResidentCeoProposalBlock(
  profile: Pick<
    ResidentCeoProfile,
    "principalPersonId" | "executionPolicy" | "autoApproveSenders" | "trustedSenders" | "defaultWorkId" | "approvalGate"
  >,
  proposal: Pick<
    ResidentCeoDelegationProposal,
    | "proposalId"
    | "fromPersonId"
    | "actionKind"
    | "sourceChannel"
    | "proposedWorkId"
    | "targetTaskId"
    | "planContent"
    | "haCommand"
    | "gateVerdict"
  >,
): ResidentCeoProposalBlockExplanation {
  const currentSenderTrust = effectiveResidentCeoSenderTrust(profile, proposal.fromPersonId);
  const actionKind = effectiveResidentCeoProposalActionKind(proposal);
  const proposalSenderTrust = proposal.haCommand?.senderTrust ?? null;

  if (effectiveResidentCeoExecutionPolicy(profile) !== "approval-gated") {
    return {
      code: "advisory_only",
      summary: "execution policy is advisory-only",
      requiredTrust: null,
      currentSenderTrust,
      proposalSenderTrust,
      remedy: "Switch to --mode supervised or --mode autonomous before approving.",
    };
  }

  if (proposal.gateVerdict?.fallbackReason) {
    const reason = proposal.gateVerdict.fallbackReason;
    return {
      code: reason,
      summary: `gate=${proposal.gateVerdict.mode} held (${reason})`,
      requiredTrust: null,
      currentSenderTrust,
      proposalSenderTrust,
      remedy:
        reason === "missing_work_id"
          ? `Pass --work <work-id> in ha ceo approve ${proposal.proposalId} (or set --default-work).`
          : `Review and run ha ceo approve ${proposal.proposalId} (or ha ceo reject).`,
    };
  }

  if (actionKind === "ha_command" && proposal.haCommand) {
    const riskTier = proposal.haCommand.riskTier;
    const requiredTrust = riskTier === null ? null : residentCeoRequiredTrustForRiskTier(riskTier);
    const recordedTrust = proposal.haCommand.senderTrust;
    if (riskTier === null) {
      return {
        code: "resident_ceo_ha_command_unclassified",
        summary: `${proposal.haCommand.command} has no declared risk tier`,
        requiredTrust: null,
        currentSenderTrust,
        proposalSenderTrust: recordedTrust,
        remedy: "Risk tier unclassified; this command cannot be delegated by Resident CEO. Report the block.",
      };
    }
    if (riskTier === "host_admin_forbidden") {
      return {
        code: "resident_ceo_ha_command_forbidden",
        summary: `${proposal.haCommand.command} is host-admin forbidden`,
        requiredTrust: null,
        currentSenderTrust,
        proposalSenderTrust: recordedTrust,
        remedy: "This host-admin command is forbidden for Resident CEO. Report the blocked command.",
      };
    }
    if (requiredTrust !== null && !residentCeoTrustAtLeast(recordedTrust, requiredTrust)) {
      if (residentCeoTrustAtLeast(currentSenderTrust, requiredTrust)) {
        return {
          code: `prior_sender_trust_below_${requiredTrust}`,
          summary: `held under prior trust ${recordedTrust} (needs ${requiredTrust}; ${proposal.fromPersonId} now has ${currentSenderTrust})`,
          requiredTrust,
          currentSenderTrust,
          proposalSenderTrust: recordedTrust,
          remedy: `Run ha ceo approve ${proposal.proposalId} (or ha ceo reject) to clear this backlog item.`,
        };
      }
      const prefix = proposal.fromPersonId === profile.principalPersonId ? "owner_trust_below" : "sender_trust_below";
      return {
        code: `${prefix}_${requiredTrust}`,
        summary: `${proposal.fromPersonId} has ${currentSenderTrust}, but ${proposal.haCommand.command} (${riskTier}) requires ${requiredTrust}`,
        requiredTrust,
        currentSenderTrust,
        proposalSenderTrust: recordedTrust,
        remedy:
          proposal.fromPersonId === profile.principalPersonId
            ? `Run ha ceo approve ${proposal.proposalId}, or grant --trust-sender ${proposal.fromPersonId}=${requiredTrust}.`
            : `Run ha ceo approve ${proposal.proposalId}, or configure --mode autonomous --trust-sender ${proposal.fromPersonId}=${requiredTrust} for future requests.`,
      };
    }
    const gate = effectiveResidentCeoApprovalGate(profile);
    if (gate.mode !== "off") {
      return {
        code: "awaiting_decision_gate",
        summary: `awaiting decision gate (${gate.mode})`,
        requiredTrust,
        currentSenderTrust,
        proposalSenderTrust: recordedTrust,
        remedy: `Run ha ceo approve ${proposal.proposalId} (or verify --gate-provider).`,
      };
    }
    return {
      code: "pending_owner_approval",
      summary: "pending owner approval",
      requiredTrust,
      currentSenderTrust,
      proposalSenderTrust: recordedTrust,
      remedy: `Run ha ceo approve ${proposal.proposalId}.`,
    };
  }

  if (effectiveResidentCeoProposalSourceChannel(proposal) === "human-chat") {
    const ownerDirect = evaluateResidentCeoOwnerDirectApproval(
      { ...profile, defaultAgentId: null },
      {
        actionKind: proposal.actionKind,
        sourceChannel: proposal.sourceChannel,
        fromPersonId: proposal.fromPersonId,
        proposedWorkId: proposal.proposedWorkId,
        proposedAgentId: null,
        proposedTargetNodeId: null,
        proposedSupersedesTaskId: null,
        targetTaskId: proposal.targetTaskId,
        planContent: proposal.planContent,
      },
    );
    if (!ownerDirect.autoApprove) {
      return {
        code: ownerDirect.reason,
        summary: `owner-direct held (${ownerDirect.reason})`,
        requiredTrust: null,
        currentSenderTrust,
        proposalSenderTrust,
        remedy:
          ownerDirect.reason === "missing_work_id" || ownerDirect.reason === "invalid_work_id"
            ? `Pass --work <work-id> in ha ceo approve ${proposal.proposalId} or configure --default-work.`
            : `Run ha ceo approve ${proposal.proposalId}.`,
      };
    }
  }

  if (!residentCeoDelegationAllowlist(profile).includes(proposal.fromPersonId)) {
    return {
      code: "sender_not_allowlisted",
      summary: `${proposal.fromPersonId} is ${currentSenderTrust} (not in --trust-sender or --auto-approve-sender)`,
      requiredTrust: "delegation-only",
      currentSenderTrust,
      proposalSenderTrust,
      remedy: `Run ha ceo approve ${proposal.proposalId}, or grant --trust-sender ${proposal.fromPersonId}=ha-operational.`,
    };
  }
  if (actionKind === "promote_and_dispatch" && !(proposal.proposedWorkId ?? profile.defaultWorkId ?? "").trim()) {
    return {
      code: "missing_work_id",
      summary: "promote_and_dispatch has no target workId and defaultWorkId is unset",
      requiredTrust: null,
      currentSenderTrust,
      proposalSenderTrust,
      remedy: `Pass --work <work-id> in ha ceo approve ${proposal.proposalId}, and set --default-work <work-id> for future auto-promotion.`,
    };
  }
  const gate = effectiveResidentCeoApprovalGate(profile);
  if (gate.mode === "secondary-guard") {
    return {
      code: "awaiting_decision_gate",
      summary: "held by secondary-guard gate",
      requiredTrust: "delegation-only",
      currentSenderTrust,
      proposalSenderTrust,
      remedy: `Run ha ceo approve ${proposal.proposalId}.`,
    };
  }
  return {
    code: "pending_owner_approval",
    summary: "pending owner approval",
    requiredTrust: null,
    currentSenderTrust,
    proposalSenderTrust,
    remedy: `Run ha ceo approve ${proposal.proposalId}.`,
  };
}

export interface ResidentCeoConfigurationRequest extends Omit<ResidentCeoProfileInput, "principalPersonId"> {
  readonly mode?: ResidentCeoMode;
  readonly clearSenders?: boolean;
}

/**
 * Resolves unified `--mode` presets and legacy policy/trust/gate parameters into a single coherent
 * `ResidentCeoProfileInput`, enforcing zero security regression and fail-closed conflict checks.
 */
export function resolveResidentCeoProfileConfiguration(
  principalPersonId: string,
  previous: ResidentCeoProfile | null,
  request: ResidentCeoConfigurationRequest,
): ResidentCeoProfileInput {
  if (request.mode !== undefined && !isResidentCeoMode(request.mode)) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      `Invalid mode: ${String(request.mode)}. Expected advisory, supervised, or autonomous.`,
    );
  }
  if (request.executionPolicy !== undefined && !isResidentCeoExecutionPolicy(request.executionPolicy)) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      `Invalid executionPolicy: ${String(request.executionPolicy)}. Expected advisory-only or approval-gated.`,
    );
  }
  const normalizedAutoApprove = normalizeAutoApproveSenders(request.autoApproveSenders);
  const normalizedTrusted = normalizeTrustedSenders(request.trustedSenders);
  const normalizedGate = normalizeApprovalGate(request.approvalGate);

  const explicitTrusted = normalizedTrusted !== undefined && normalizedTrusted.length > 0;
  const explicitAutoApprove = normalizedAutoApprove !== undefined && normalizedAutoApprove.length > 0;
  const explicitActiveGate = normalizedGate !== undefined && normalizedGate.mode !== "off";

  if (request.clearSenders === true && (explicitTrusted || explicitAutoApprove)) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      "--clear-senders cannot be combined with --trust-sender or --auto-approve-sender in the same command.",
    );
  }

  const autoApproveSenders =
    request.clearSenders === true ? ([] as readonly string[]) : (normalizedAutoApprove ?? previous?.autoApproveSenders);
  let trustedSenders =
    request.clearSenders === true
      ? (previous?.trustedSenders ?? []).filter((entry) => entry.personId === principalPersonId)
      : (normalizedTrusted ?? previous?.trustedSenders);
  let approvalGate = normalizedGate ?? previous?.approvalGate;
  let executionPolicy = request.executionPolicy;

  if (request.mode === "advisory") {
    if (request.executionPolicy === "approval-gated" || explicitTrusted || explicitAutoApprove || explicitActiveGate) {
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "advisory" is read-only and cannot be combined with --policy approval-gated, --trust-sender, --auto-approve-sender, or --gate-mode.',
      );
    }
    executionPolicy = "advisory-only";
    if (approvalGate !== undefined && approvalGate.mode !== "off") {
      approvalGate = { ...approvalGate, mode: "off" };
    }
  } else if (request.mode === "supervised") {
    if (request.executionPolicy === "advisory-only") {
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "supervised" requires approval-gated execution and cannot be combined with --policy advisory-only.',
      );
    }
    if (normalizedGate?.mode === "auto-promote") {
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "supervised" requires manual approval for unlisted peers; use --mode autonomous with --gate-mode auto-promote instead.',
      );
    }
    const hasExplicitOperationalPeer = (normalizedTrusted ?? []).some(
      (entry) => entry.personId !== principalPersonId && entry.trust !== "delegation-only",
    );
    if (hasExplicitOperationalPeer) {
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "supervised" keeps external senders at manual approval or delegation-only; use --mode autonomous when granting ha-operational or ha-full-trusted to collaborators.',
      );
    }
    executionPolicy = "approval-gated";
    if (normalizedGate === undefined && approvalGate !== undefined && approvalGate.mode === "auto-promote") {
      approvalGate = { ...approvalGate, mode: "off" };
    }
    if (normalizedTrusted === undefined && request.clearSenders !== true && trustedSenders !== undefined) {
      trustedSenders = trustedSenders.filter(
        (entry) => entry.personId === principalPersonId || entry.trust === "delegation-only",
      );
    }
  } else if (request.mode === "autonomous") {
    if (request.executionPolicy === "advisory-only") {
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "autonomous" requires approval-gated execution and cannot be combined with --policy advisory-only.',
      );
    }
    executionPolicy = "approval-gated";
    const hasOperationalPeer = (trustedSenders ?? []).some(
      (entry) =>
        entry.personId !== principalPersonId && (entry.trust === "ha-operational" || entry.trust === "ha-full-trusted"),
    );
    const hasAutoPromoteGate = approvalGate?.mode === "auto-promote";
    if (!hasOperationalPeer && !hasAutoPromoteGate) {
      const hasLegacyOrDelegationOnly =
        (autoApproveSenders ?? []).some((personId) => personId !== principalPersonId) ||
        (trustedSenders ?? []).some(
          (entry) => entry.personId !== principalPersonId && entry.trust === "delegation-only",
        );
      if (hasLegacyOrDelegationOnly) {
        throw new ResidentCeoProfileError(
          "resident_ceo_invalid_profile",
          'Mode "autonomous" requires operational collaborator trust (--trust-sender <person-id>=ha-operational|ha-full-trusted) or --gate-mode auto-promote --gate-provider <id>. Note: --auto-approve-sender alone only grants delegation-only, which blocks operational HA commands with sender_trust_below_ha-operational.',
        );
      }
      throw new ResidentCeoProfileError(
        "resident_ceo_invalid_profile",
        'Mode "autonomous" requires at least one trusted collaborator (--trust-sender <person-id>=ha-operational|ha-full-trusted) or --gate-mode auto-promote --gate-provider <id>; unconfigured external senders stay untrusted by default.',
      );
    }
  } else {
    if (request.executionPolicy === "advisory-only") {
      if (explicitTrusted || explicitAutoApprove || explicitActiveGate) {
        throw new ResidentCeoProfileError(
          "resident_ceo_invalid_profile",
          'Execution policy "advisory-only" is read-only and cannot be combined with --trust-sender, --auto-approve-sender, or --gate-mode; use --mode supervised or --mode autonomous (or --policy approval-gated).',
        );
      }
      executionPolicy = "advisory-only";
    } else if (request.executionPolicy === undefined) {
      if (explicitTrusted || explicitAutoApprove || explicitActiveGate) {
        executionPolicy = "approval-gated";
      } else {
        executionPolicy = previous?.executionPolicy;
      }
    }
  }

  return {
    principalPersonId,
    ...(request.repoId !== undefined
      ? { repoId: request.repoId }
      : previous?.repoId !== undefined
        ? { repoId: previous.repoId }
        : {}),
    runtimeInstanceId: request.runtimeInstanceId,
    ...(request.fallbackRuntimeInstances !== undefined
      ? { fallbackRuntimeInstances: request.fallbackRuntimeInstances }
      : previous?.fallbackRuntimeInstances !== undefined
        ? { fallbackRuntimeInstances: previous.fallbackRuntimeInstances }
        : {}),
    model: request.model,
    heartbeatIntervalSec: request.heartbeatIntervalSec,
    ...(request.sessionIdleRotateSec !== undefined
      ? { sessionIdleRotateSec: request.sessionIdleRotateSec }
      : previous?.sessionIdleRotateSec !== undefined
        ? { sessionIdleRotateSec: previous.sessionIdleRotateSec }
        : {}),
    ...(request.sessionMaxInputTokens !== undefined
      ? { sessionMaxInputTokens: request.sessionMaxInputTokens }
      : previous?.sessionMaxInputTokens !== undefined
        ? { sessionMaxInputTokens: previous.sessionMaxInputTokens }
        : {}),
    ...(request.sessionMaxTurns !== undefined
      ? { sessionMaxTurns: request.sessionMaxTurns }
      : previous?.sessionMaxTurns !== undefined
        ? { sessionMaxTurns: previous.sessionMaxTurns }
        : {}),
    ...(executionPolicy === undefined ? {} : { executionPolicy }),
    ...(request.defaultWorkId !== undefined
      ? { defaultWorkId: request.defaultWorkId }
      : previous?.defaultWorkId !== undefined
        ? { defaultWorkId: previous.defaultWorkId }
        : {}),
    ...(request.defaultAgentId !== undefined
      ? { defaultAgentId: request.defaultAgentId }
      : previous?.defaultAgentId !== undefined
        ? { defaultAgentId: previous.defaultAgentId }
        : {}),
    ...(autoApproveSenders === undefined ? {} : { autoApproveSenders }),
    ...(trustedSenders === undefined ? {} : { trustedSenders }),
    ...(approvalGate === undefined ? {} : { approvalGate }),
  };
}

export function createResidentCeoProfile(input: ResidentCeoProfileInput, updatedAt: string): ResidentCeoProfile {
  const fields = [input.principalPersonId, input.runtimeInstanceId, input.model, updatedAt];
  if (
    fields.some((field) => field.trim().length === 0) ||
    !isValidResidentCeoHeartbeatIntervalSec(input.heartbeatIntervalSec) ||
    (input.sessionIdleRotateSec !== undefined &&
      (!Number.isSafeInteger(input.sessionIdleRotateSec) || input.sessionIdleRotateSec < 0)) ||
    (input.sessionMaxInputTokens !== undefined &&
      (!Number.isSafeInteger(input.sessionMaxInputTokens) || input.sessionMaxInputTokens < 1)) ||
    (input.sessionMaxTurns !== undefined &&
      (!Number.isSafeInteger(input.sessionMaxTurns) || input.sessionMaxTurns < 1)) ||
    (input.executionPolicy !== undefined && !isResidentCeoExecutionPolicy(input.executionPolicy))
  ) {
    throw new ResidentCeoProfileError(
      "resident_ceo_invalid_profile",
      `Resident CEO requires a principal, runtime instance, model, timestamp, valid execution policy, and heartbeat interval of ${RESIDENT_CEO_HEARTBEAT_DISABLED_SEC} (disabled) or ${RESIDENT_CEO_MIN_HEARTBEAT_INTERVAL_SEC} to ${RESIDENT_CEO_MAX_HEARTBEAT_INTERVAL_SEC} seconds.`,
    );
  }
  const heartbeatIntervalSec = input.heartbeatIntervalSec === 0 ? 0 : input.heartbeatIntervalSec;
  const defaultWorkId = normalizeOptionalEntityId(input.defaultWorkId, "defaultWorkId");
  const defaultAgentId = normalizeOptionalEntityId(input.defaultAgentId, "defaultAgentId");
  const autoApproveSenders = normalizeAutoApproveSenders(input.autoApproveSenders);
  const trustedSenders = normalizeTrustedSenders(input.trustedSenders);
  const approvalGate = normalizeApprovalGate(input.approvalGate);
  return {
    schema: RESIDENT_CEO_PROFILE_SCHEMA,
    principalPersonId: input.principalPersonId,
    ...(input.repoId === undefined ? {} : { repoId: input.repoId }),
    runtimeInstanceId: input.runtimeInstanceId,
    ...normalizeFallbacks(input),
    model: input.model,
    heartbeatIntervalSec,
    sessionIdleRotateSec: input.sessionIdleRotateSec ?? RESIDENT_CEO_DEFAULT_SESSION_IDLE_ROTATE_SEC,
    sessionMaxInputTokens: input.sessionMaxInputTokens ?? RESIDENT_CEO_DEFAULT_SESSION_MAX_INPUT_TOKENS,
    sessionMaxTurns: input.sessionMaxTurns ?? RESIDENT_CEO_DEFAULT_SESSION_MAX_TURNS,
    sessionStartedAt: null,
    sessionTurnCount: 0,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastRotationReason: null,
    ...(input.executionPolicy === undefined ? {} : { executionPolicy: input.executionPolicy }),
    ...(defaultWorkId === undefined ? {} : { defaultWorkId }),
    ...(defaultAgentId === undefined ? {} : { defaultAgentId }),
    ...(autoApproveSenders === undefined ? {} : { autoApproveSenders }),
    ...(trustedSenders === undefined ? {} : { trustedSenders }),
    ...(approvalGate === undefined ? {} : { approvalGate }),
    persistentSessionId: null,
    status: "stopped",
    lastWake: null,
    updatedAt,
  };
}

export function assertResidentCeoPrincipal(profile: ResidentCeoProfile, principalPersonId: string): void {
  if (profile.principalPersonId !== principalPersonId) {
    throw new ResidentCeoProfileError(
      "resident_ceo_principal_mismatch",
      `Resident CEO profile belongs to ${profile.principalPersonId}, not ${principalPersonId}.`,
    );
  }
}

export function residentCeoWakeDue(profile: ResidentCeoProfile, now: number): boolean {
  if (profile.status !== "running" || profile.lastWake?.status === "running") return false;
  if (profile.heartbeatIntervalSec <= RESIDENT_CEO_HEARTBEAT_DISABLED_SEC) return false;
  if (profile.lastWake === null) return true;
  const lastWakeAt = Date.parse(profile.lastWake.completedAt ?? profile.lastWake.requestedAt);
  return Number.isFinite(lastWakeAt) && now >= lastWakeAt + profile.heartbeatIntervalSec * 1_000;
}

export function residentCeoWakeReceipt(input: {
  readonly profile: ResidentCeoProfile;
  readonly wakeId: string;
  readonly cause: ResidentCeoWakeCause;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly status: ResidentCeoWakeStatus;
  readonly runtimeSessionId: string | null;
  readonly peerRequestId?: string;
  readonly persistentSessionId?: string | null;
  readonly detail?: string | null;
  readonly errorCode?: string;
}): ResidentCeoProfile {
  const delegation = residentCeoDelegationForWake(input.profile, input.wakeId);
  const receipt: ResidentCeoWakeReceipt = {
    ...(delegation && {
      delegationId: delegation.delegationId,
      rootDelegationVersion: delegation.rootDelegationVersion,
      caller: delegation.caller,
    }),
    wakeId: input.wakeId,
    cause: input.cause,
    requestedAt: input.requestedAt,
    completedAt: input.completedAt,
    status: input.status,
    runtimeSessionId: input.runtimeSessionId,
    ...(input.peerRequestId === undefined ? {} : { peerRequestId: input.peerRequestId }),
    detail: input.detail ?? null,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
  };
  return {
    ...input.profile,
    persistentSessionId:
      input.persistentSessionId === undefined ? input.profile.persistentSessionId : input.persistentSessionId,
    lastWake: receipt,
    updatedAt: input.completedAt ?? input.requestedAt,
  };
}

function retainBoundedProposals(
  proposals: readonly ResidentCeoDelegationProposal[],
): readonly ResidentCeoDelegationProposal[] {
  if (proposals.length <= RESIDENT_CEO_MAX_PROPOSALS) return proposals;
  const active = proposals.filter(
    (entry) => entry.status === "pending_approval" || (entry.status === "promoted" && entry.terminalOutcome === null),
  );
  const settled = proposals.filter(
    (entry) => entry.status !== "pending_approval" && !(entry.status === "promoted" && entry.terminalOutcome === null),
  );
  const remainingSlots = Math.max(0, RESIDENT_CEO_MAX_PROPOSALS - active.length);
  return [...settled.slice(-remainingSlots), ...active];
}

/** Updates proposals with bounded retention and reconciles the linked delegation without re-binding wake state. */
function applyResidentCeoProposalUpdate(
  profile: ResidentCeoProfile,
  proposal: ResidentCeoDelegationProposal,
  updatedAt: string,
): ResidentCeoProfile {
  const existing = profile.proposals ?? [];
  const next = existing.some((entry) => entry.proposalId === proposal.proposalId)
    ? existing.map((entry) => (entry.proposalId === proposal.proposalId ? proposal : entry))
    : [...existing, proposal];
  const updated: ResidentCeoProfile = {
    ...profile,
    proposals: retainBoundedProposals(next),
    updatedAt,
  };
  return proposal.delegationId ? reconcileResidentCeoDelegation(updated, proposal.delegationId, updatedAt) : updated;
}

export function upsertResidentCeoProposal(
  profile: ResidentCeoProfile,
  proposal: ResidentCeoDelegationProposal,
  updatedAt: string,
): ResidentCeoProfile {
  return applyResidentCeoProposalUpdate(profile, bindResidentCeoProposal(profile, proposal), updatedAt);
}

export function findResidentCeoProposal(
  profile: Pick<ResidentCeoProfile, "proposals">,
  proposalId: string,
): ResidentCeoDelegationProposal {
  const proposal = (profile.proposals ?? []).find((entry) => entry.proposalId === proposalId);
  if (!proposal) {
    throw new ResidentCeoProfileError(
      "resident_ceo_proposal_not_found",
      `Resident CEO delegation proposal ${proposalId} does not exist.`,
    );
  }
  return proposal;
}

export function transitionResidentCeoProposal(
  profile: ResidentCeoProfile,
  proposalId: string,
  transition:
    | {
        readonly status: "promoted";
        readonly approvalMode: ResidentCeoApprovalMode;
        readonly decidedAt: string;
        readonly decidedByPersonId: string;
        readonly promotedTaskId: string | null;
        readonly proposedWorkId: string | null;
        readonly proposedTitle: string;
        readonly proposedAgentId: string | null;
        readonly proposedTargetNodeId?: string | null;
        readonly proposedSupersedesTaskId?: string | null;
        readonly supersededTaskId?: string | null;
        readonly supersedeError?: string | null;
        readonly dispatchedTargetNodeId?: string | null;
        readonly dispatchRuntimeSessionId: string | null;
        readonly dispatchError: string | null;
      }
    | {
        readonly status: "rejected";
        readonly decidedAt: string;
        readonly decidedByPersonId: string;
        readonly rejectionReason: string;
      }
    | {
        readonly status: "failed";
        readonly decidedAt: string;
        readonly decidedByPersonId: string;
        readonly dispatchError: string;
      },
): ResidentCeoProfile {
  const current = findResidentCeoProposal(profile, proposalId);
  if (current.status !== "pending_approval") {
    throw new ResidentCeoProfileError(
      "resident_ceo_proposal_transition_invalid",
      `Proposal ${proposalId} is already ${current.status} and cannot transition to ${transition.status}.`,
    );
  }
  const updated: ResidentCeoDelegationProposal =
    transition.status === "promoted"
      ? {
          ...current,
          status: "promoted",
          approvalMode: transition.approvalMode,
          decidedAt: transition.decidedAt,
          decidedByPersonId: transition.decidedByPersonId,
          promotedTaskId: transition.promotedTaskId,
          proposedWorkId: transition.proposedWorkId,
          proposedTitle: transition.proposedTitle,
          proposedAgentId: transition.proposedAgentId,
          ...(transition.proposedTargetNodeId === undefined
            ? {}
            : { proposedTargetNodeId: transition.proposedTargetNodeId }),
          ...(transition.proposedSupersedesTaskId === undefined
            ? {}
            : { proposedSupersedesTaskId: transition.proposedSupersedesTaskId }),
          ...(transition.supersededTaskId === undefined ? {} : { supersededTaskId: transition.supersededTaskId }),
          ...(transition.supersedeError === undefined ? {} : { supersedeError: transition.supersedeError }),
          ...(transition.dispatchedTargetNodeId === undefined
            ? {}
            : { dispatchedTargetNodeId: transition.dispatchedTargetNodeId }),
          dispatchRuntimeSessionId: transition.dispatchRuntimeSessionId,
          dispatchError: transition.dispatchError,
        }
      : transition.status === "rejected"
        ? {
            ...current,
            status: "rejected",
            approvalMode: "manual",
            decidedAt: transition.decidedAt,
            decidedByPersonId: transition.decidedByPersonId,
            rejectionReason: transition.rejectionReason,
          }
        : {
            ...current,
            status: "failed",
            decidedAt: transition.decidedAt,
            decidedByPersonId: transition.decidedByPersonId,
            dispatchError: transition.dispatchError,
          };
  return upsertResidentCeoProposal(profile, updated, transition.decidedAt);
}

export function recordResidentCeoProposalGateVerdict(
  profile: ResidentCeoProfile,
  proposalId: string,
  verdict: ResidentCeoGateVerdict,
): ResidentCeoProfile {
  const current = findResidentCeoProposal(profile, proposalId);
  return upsertResidentCeoProposal(profile, { ...current, gateVerdict: verdict }, verdict.evaluatedAt);
}

export function recordResidentCeoProposalTerminalOutcome(
  profile: ResidentCeoProfile,
  proposalId: string,
  outcome: ResidentCeoProposalTerminalOutcome,
): ResidentCeoProfile {
  const current = findResidentCeoProposal(profile, proposalId);
  if (current.status !== "promoted" || current.promotedTaskId === null) {
    throw new ResidentCeoProfileError(
      "resident_ceo_proposal_transition_invalid",
      `Proposal ${proposalId} must be promoted before recording a terminal task outcome.`,
    );
  }
  if (current.terminalOutcome !== null) return profile;
  // Terminal outcome observes an already-promoted task; skip bindResidentCeoProposal so
  // cancelled parent delegations record terminalOutcome once without looping on watcher ticks.
  return applyResidentCeoProposalUpdate(profile, { ...current, terminalOutcome: outcome }, outcome.reportedAt);
}

export function upsertResidentCeoHistoryEntry(
  profile: ResidentCeoProfile,
  entry: ResidentCeoHistoryEntry,
  updatedAt: string,
): ResidentCeoProfile {
  const normalized = normalizeResidentCeoHistoryEntry(entry);
  const existing = profile.history ?? [];
  const next = existing.some((item) => item.wakeId === normalized.wakeId)
    ? existing.map((item) => (item.wakeId === normalized.wakeId ? normalized : item))
    : [...existing, normalized];
  const bounded = next.length > RESIDENT_CEO_MAX_HISTORY ? next.slice(-RESIDENT_CEO_MAX_HISTORY) : next;
  return {
    ...profile,
    history: bounded,
    updatedAt,
  };
}

export function listResidentCeoHistoryEntries(
  profile: Pick<ResidentCeoProfile, "history" | "lastWake" | "model" | "runtimeInstanceId">,
  filter?: { readonly limit?: number; readonly cause?: ResidentCeoHistoryCauseFilter },
): readonly ResidentCeoHistoryEntry[] {
  const source: readonly ResidentCeoHistoryEntry[] =
    profile.history && profile.history.length > 0
      ? profile.history
      : profile.lastWake !== null
        ? [
            {
              wakeId: profile.lastWake.wakeId,
              cause: profile.lastWake.cause,
              requestedAt: profile.lastWake.requestedAt,
              completedAt: profile.lastWake.completedAt,
              status: profile.lastWake.status,
              runtimeSessionId: profile.lastWake.runtimeSessionId,
              ...(profile.lastWake.peerRequestId === undefined
                ? {}
                : { peerRequestId: profile.lastWake.peerRequestId }),
              requestText: null,
              responseText: null,
              detail: profile.lastWake.detail,
              execution: {
                model: profile.model,
                runtimeInstanceId: profile.runtimeInstanceId,
              },
            },
          ]
        : [];
  const filtered = source.filter((entry) => matchesResidentCeoHistoryCause(entry.cause, filter?.cause));
  const limit = clampResidentCeoHistoryLimit(filter?.limit);
  return filtered.length > limit ? filtered.slice(-limit) : filtered;
}
