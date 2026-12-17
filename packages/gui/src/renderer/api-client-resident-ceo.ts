import {
  residentCeoHistoryCauseFilterWords,
  residentCeoWakeCauseWords,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-vocabulary";
import { isRendererRecord, localErrorHint } from "./result-validation.ts";

export type ResidentCeoProfileStatus = "stopped" | "running";
export type ResidentCeoWakeStatus = "running" | "succeeded" | "failed";
export type ResidentCeoWakeCause = (typeof residentCeoWakeCauseWords)[number];
export type ResidentCeoHistoryCauseFilter = (typeof residentCeoHistoryCauseFilterWords)[number];
export type ResidentCeoExecutionPolicy = "advisory-only" | "approval-gated";
export type ResidentCeoProposalStatus = "pending_approval" | "promoted" | "rejected" | "failed";
export type ResidentCeoPromotedTaskStatus = "done" | "cancelled" | "blocked" | "stalled";
export type ResidentCeoApprovalMode = "manual" | "allowlist-auto" | "decider-auto" | "owner-direct";
export type ResidentCeoApprovalGateMode = "off" | "secondary-guard" | "auto-promote";
export type ResidentCeoSenderTrustLevel = "delegation-only" | "ha-operational" | "ha-full-trusted";
export type ResidentCeoHaCommandRiskTier =
  | "read_only"
  | "operational"
  | "high_impact_governance"
  | "host_admin_forbidden";

export interface ResidentCeoTrustedSenderRead {
  readonly personId: string;
  readonly trust: ResidentCeoSenderTrustLevel;
}

export interface ResidentCeoHaCommandProposalRead {
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly riskTier: ResidentCeoHaCommandRiskTier | null;
  readonly senderTrust: ResidentCeoSenderTrustLevel | "untrusted";
  readonly targetRef: string | null;
  readonly triggerPeerRequestId: string | null;
  readonly resultRef?: string | null;
  readonly receiptOutcome?: string | null;
}

export interface ResidentCeoActionAuditEntryRead {
  readonly auditId: string;
  readonly wakeId: string;
  readonly channel: ResidentCeoWakeCause;
  readonly tier: "tier0" | "tier1" | "tier2" | "ha_command";
  readonly actionKind: string;
  readonly outcome: string;
  readonly approvalMode: ResidentCeoApprovalMode | null;
  readonly actorPersonId: string;
  readonly targetRef: string | null;
  readonly resultRef: string | null;
  readonly proposalId: string | null;
  readonly errorCode: string | null;
  readonly detail: string;
  readonly recordedAt: string;
  readonly triggerPeerRequestId?: string | null;
  readonly commandKind?: string | null;
  readonly riskTier?: ResidentCeoHaCommandRiskTier | null;
  readonly senderTrust?: ResidentCeoSenderTrustLevel | "untrusted" | null;
}

export interface ResidentCeoApprovalGateConfigRead {
  readonly mode: ResidentCeoApprovalGateMode;
  readonly providerId?: string | null;
  readonly minConfidence?: number;
}

export interface ResidentCeoGateVerdictRead {
  readonly mode: ResidentCeoApprovalGateMode;
  readonly selected: "approve_low_risk" | "require_human_approval" | "insufficient_information" | null;
  readonly confidence: number | null;
  readonly minConfidence: number;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly evaluatedAt: string;
  readonly fallbackReason: string | null;
}

export interface ResidentCeoWakeReceiptRead {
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

export interface ResidentCeoDelegationProposalRead {
  readonly proposalId: string;
  readonly peerRequestId: string;
  readonly fromPersonId: string;
  readonly summary: string;
  readonly actionKind?:
    | "promote_and_dispatch"
    | "start_and_dispatch_existing"
    | "archive_or_cancel_unleased"
    | "doc_sync_plan"
    | "ha_command";
  readonly sourceChannel?: "peer-request" | "human-chat" | "delegation";
  readonly targetTaskId?: string | null;
  readonly cleanupMode?: "archive" | "cancel" | null;
  readonly haCommand?: ResidentCeoHaCommandProposalRead | null;
  readonly proposedTitle: string;
  readonly proposedWorkId: string | null;
  readonly proposedAgentId: string | null;
  readonly proposedTargetNodeId?: string | null;
  readonly proposedPrompt: string | null;
  readonly rationale: string;
  readonly wakeId: string;
  readonly status: ResidentCeoProposalStatus;
  readonly approvalMode: ResidentCeoApprovalMode | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decidedByPersonId: string | null;
  readonly promotedTaskId: string | null;
  readonly dispatchedTargetNodeId?: string | null;
  readonly dispatchRuntimeSessionId: string | null;
  readonly dispatchError: string | null;
  readonly rejectionReason: string | null;
  readonly gateVerdict?: ResidentCeoGateVerdictRead | null;
  readonly terminalOutcome: {
    readonly taskStatus: ResidentCeoPromotedTaskStatus;
    readonly summary: string;
    readonly reportedAt: string;
  } | null;
}

export interface ResidentCeoHistoryExecutionSummaryRead {
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheHitRate?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly toolCallCount?: number;
  readonly model?: string;
  readonly runtimeInstanceId?: string;
  readonly permissionMode?: string | null;
  readonly sessionRotated?: boolean;
  readonly rotationReason?: "idle_ttl" | "max_input_tokens" | "max_turns" | "manual_reset" | null;
  readonly sessionTurnCount?: number;
}

export interface ResidentCeoHistoryEntryRead {
  readonly delegationId?: string | null;
  readonly rootDelegationVersion?: number | null;
  readonly caller?: {
    readonly id: string;
    readonly kind: string;
  };
  readonly wakeId: string;
  readonly cause: ResidentCeoWakeCause;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly status: ResidentCeoWakeStatus;
  readonly runtimeSessionId: string | null;
  readonly peerRequestId?: string | null;
  readonly fromPersonId?: string | null;
  readonly peerSummary?: string | null;
  readonly requestText: string | null;
  readonly responseText: string | null;
  readonly detail: string | null;
  readonly errorCode?: string;
  readonly proposalId?: string | null;
  readonly execution?: ResidentCeoHistoryExecutionSummaryRead | null;
}

interface FallbackInstance {
  readonly runtimeInstanceId: string;
  readonly model?: string | null;
}

export interface ResidentCeoProfileRead {
  readonly schema: "resident-ceo-profile/v1";
  readonly principalPersonId: string;
  readonly repoId?: string;
  readonly runtimeInstanceId: string;
  readonly model: string;
  readonly heartbeatIntervalSec: number;
  readonly fallbackRuntimeInstances?: readonly FallbackInstance[];
  readonly executionPolicy?: ResidentCeoExecutionPolicy;
  readonly defaultWorkId?: string | null;
  readonly defaultAgentId?: string | null;
  readonly autoApproveSenders?: readonly string[];
  readonly trustedSenders?: readonly ResidentCeoTrustedSenderRead[];
  readonly approvalGate?: ResidentCeoApprovalGateConfigRead;
  readonly persistentSessionId: string | null;
  readonly status: ResidentCeoProfileStatus;
  readonly lastWake: ResidentCeoWakeReceiptRead | null;
  readonly proposals?: readonly ResidentCeoDelegationProposalRead[];
  readonly history?: readonly ResidentCeoHistoryEntryRead[];
  readonly actionAuditLog?: readonly ResidentCeoActionAuditEntryRead[];
  readonly updatedAt: string;
}

export interface ResidentCeoActionReceiptRead {
  readonly tier: "tier0" | "tier1" | "tier2" | "ha_command";
  readonly actionKind: string;
  readonly outcome: string;
  readonly approvalMode: string | null;
  readonly targetRef: string | null;
  readonly resultRef: string | null;
  readonly proposalId: string | null;
  readonly requestId?: string | null;
  readonly taskId?: string | null;
  readonly runtimeSessionId?: string | null;
  readonly errorCode: string | null;
  readonly detail: string;
}

export interface ResidentCeoReceipt {
  readonly ok: true;
  readonly profile: ResidentCeoProfileRead | null;
  readonly summary?: string;
  readonly response?: string | null;
  readonly actionReceipts?: readonly ResidentCeoActionReceiptRead[];
}

export interface ResidentCeoProposalsReceipt {
  readonly ok: true;
  readonly profile: ResidentCeoProfileRead | null;
  readonly summary?: string;
  readonly proposals: readonly ResidentCeoDelegationProposalRead[];
}

export interface ResidentCeoHistoryReceipt {
  readonly ok: true;
  readonly profile: ResidentCeoProfileRead | null;
  readonly summary?: string;
  readonly history: readonly ResidentCeoHistoryEntryRead[];
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
}

export interface ResidentCeoProposalDecisionReceipt {
  readonly ok: true;
  readonly profile: ResidentCeoProfileRead | null;
  readonly summary?: string;
  readonly proposal: ResidentCeoDelegationProposalRead;
  readonly promotedTaskId?: string | null;
  readonly dispatchedTargetNodeId?: string | null;
  readonly dispatchRuntimeSessionId?: string | null;
  readonly dispatchError?: string | null;
}

export interface ResidentCeoConfigureInput {
  readonly repoId: string;
  readonly runtimeInstanceId: string;
  readonly model: string;
  readonly heartbeatIntervalSec: number;
  readonly fallbackRuntimeInstances?: readonly FallbackInstance[];
  readonly executionPolicy?: ResidentCeoExecutionPolicy;
  readonly defaultWorkId?: string | null;
  readonly defaultAgentId?: string | null;
  readonly autoApproveSenders?: readonly string[];
  readonly trustedSenders?: readonly string[];
  readonly gateMode?: ResidentCeoApprovalGateMode;
  readonly gateProviderId?: string | null;
  readonly gateMinConfidence?: number;
}

export interface ResidentCeoApproveProposalInput {
  readonly repoId: string;
  readonly proposalId: string;
  readonly workId?: string;
  readonly title?: string;
  readonly agentId?: string;
  readonly targetNodeId?: string;
  readonly runtimeInstanceId?: string;
  readonly model?: string;
  readonly prompt?: string;
}

export interface ResidentCeoRejectProposalInput {
  readonly repoId: string;
  readonly proposalId: string;
  readonly reason: string;
}

export interface ResidentCeoHistoryQuery {
  readonly repoId: string;
  readonly limit?: number;
  readonly cause?: ResidentCeoHistoryCauseFilter;
  readonly cursor?: string;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function isResidentCeoHistoryEntry(value: unknown): value is ResidentCeoHistoryEntryRead {
  return (
    isRendererRecord(value) &&
    typeof value.wakeId === "string" &&
    typeof value.cause === "string" &&
    (residentCeoWakeCauseWords as readonly string[]).includes(value.cause) &&
    typeof value.requestedAt === "string" &&
    isNullableString(value.completedAt) &&
    (value.status === "running" || value.status === "succeeded" || value.status === "failed") &&
    isNullableString(value.runtimeSessionId) &&
    (value.delegationId === undefined || isNullableString(value.delegationId)) &&
    (value.rootDelegationVersion === undefined ||
      value.rootDelegationVersion === null ||
      Number.isSafeInteger(value.rootDelegationVersion)) &&
    (value.caller === undefined ||
      (isRendererRecord(value.caller) &&
        typeof value.caller.id === "string" &&
        typeof value.caller.kind === "string")) &&
    (value.requestText === undefined || isNullableString(value.requestText)) &&
    (value.responseText === undefined || isNullableString(value.responseText)) &&
    (value.errorCode === undefined || typeof value.errorCode === "string") &&
    (value.detail === undefined || isNullableString(value.detail))
  );
}

export function isResidentCeoProposal(value: unknown): value is ResidentCeoDelegationProposalRead {
  return (
    isRendererRecord(value) &&
    typeof value.proposalId === "string" &&
    typeof value.peerRequestId === "string" &&
    typeof value.fromPersonId === "string" &&
    typeof value.summary === "string" &&
    typeof value.proposedTitle === "string" &&
    typeof value.status === "string" &&
    typeof value.createdAt === "string"
  );
}

/**
 * N/N-1 compatible Resident CEO profile guard: accepts both Phase 1 profiles without optional
 * Phase 2/3 fields and newer daemon profiles with `repoId`, `executionPolicy`, `autoApproveSenders`,
 * `defaultAgentId`, `defaultWorkId`, `approvalGate`, `proposals`, `history`, or future additive fields.
 */
export function isResidentCeoProfile(value: unknown): value is ResidentCeoProfileRead {
  if (
    !isRendererRecord(value) ||
    value.schema !== "resident-ceo-profile/v1" ||
    typeof value.principalPersonId !== "string" ||
    typeof value.runtimeInstanceId !== "string" ||
    typeof value.model !== "string" ||
    !Number.isSafeInteger(value.heartbeatIntervalSec) ||
    !isNullableString(value.persistentSessionId) ||
    (value.status !== "running" && value.status !== "stopped") ||
    (value.lastWake !== null && !isRendererRecord(value.lastWake)) ||
    typeof value.updatedAt !== "string"
  )
    return false;
  if (value.repoId !== undefined && typeof value.repoId !== "string") return false;
  if (
    value.fallbackRuntimeInstances !== undefined &&
    (!Array.isArray(value.fallbackRuntimeInstances) ||
      !value.fallbackRuntimeInstances.every(
        (item) =>
          isRendererRecord(item) &&
          typeof item.runtimeInstanceId === "string" &&
          (item.model === undefined || isNullableString(item.model)),
      ))
  )
    return false;
  if (value.executionPolicy !== undefined && typeof value.executionPolicy !== "string") return false;
  if (value.defaultWorkId !== undefined && !isNullableString(value.defaultWorkId)) return false;
  if (value.defaultAgentId !== undefined && !isNullableString(value.defaultAgentId)) return false;
  if (
    value.autoApproveSenders !== undefined &&
    (!Array.isArray(value.autoApproveSenders) || !value.autoApproveSenders.every((entry) => typeof entry === "string"))
  )
    return false;
  if (
    value.trustedSenders !== undefined &&
    (!Array.isArray(value.trustedSenders) ||
      !value.trustedSenders.every(
        (entry) => isRendererRecord(entry) && typeof entry.personId === "string" && typeof entry.trust === "string",
      ))
  )
    return false;
  if (value.approvalGate !== undefined && !isRendererRecord(value.approvalGate)) return false;
  if (
    value.proposals !== undefined &&
    (!Array.isArray(value.proposals) || !value.proposals.every(isResidentCeoProposal))
  )
    return false;
  if (value.history !== undefined && (!Array.isArray(value.history) || !value.history.every(isResidentCeoHistoryEntry)))
    return false;
  if (
    value.actionAuditLog !== undefined &&
    (!Array.isArray(value.actionAuditLog) || !value.actionAuditLog.every(isRendererRecord))
  )
    return false;
  return true;
}

export function readResidentCeoStatusReceipt(value: unknown): ResidentCeoReceipt {
  if (
    !isRendererRecord(value) ||
    value.ok !== true ||
    (value.profile !== null && !isResidentCeoProfile(value.profile)) ||
    (value.response !== undefined && value.response !== null && typeof value.response !== "string")
  )
    throw new Error(localErrorHint(value, "Resident CEO status returned an invalid result."));
  return value as unknown as ResidentCeoReceipt;
}

export function readResidentCeoReceipt(value: unknown): ResidentCeoReceipt {
  if (
    !isRendererRecord(value) ||
    value.ok !== true ||
    !isResidentCeoProfile(value.profile) ||
    (value.response !== undefined && value.response !== null && typeof value.response !== "string")
  )
    throw new Error(localErrorHint(value, "Resident CEO command returned an invalid result."));
  return value as unknown as ResidentCeoReceipt;
}

export function readResidentCeoProposalsReceipt(value: unknown): ResidentCeoProposalsReceipt {
  if (
    !isRendererRecord(value) ||
    value.ok !== true ||
    (value.profile !== null && !isResidentCeoProfile(value.profile)) ||
    !Array.isArray(value.proposals) ||
    !value.proposals.every(isResidentCeoProposal)
  )
    throw new Error(localErrorHint(value, "Resident CEO proposals returned an invalid result."));
  return value as unknown as ResidentCeoProposalsReceipt;
}

export function readResidentCeoHistoryReceipt(value: unknown): ResidentCeoHistoryReceipt {
  if (
    !isRendererRecord(value) ||
    value.ok !== true ||
    (value.profile !== null && !isResidentCeoProfile(value.profile)) ||
    !Array.isArray(value.history) ||
    !value.history.every(isResidentCeoHistoryEntry) ||
    (value.nextCursor !== undefined && !isNullableString(value.nextCursor)) ||
    (value.hasMore !== undefined && typeof value.hasMore !== "boolean")
  )
    throw new Error(localErrorHint(value, "Resident CEO history returned an invalid result."));
  return value as unknown as ResidentCeoHistoryReceipt;
}

export function readResidentCeoProposalDecisionReceipt(value: unknown): ResidentCeoProposalDecisionReceipt {
  if (
    !isRendererRecord(value) ||
    value.ok !== true ||
    (value.profile !== null && !isResidentCeoProfile(value.profile)) ||
    !isResidentCeoProposal(value.proposal)
  )
    throw new Error(localErrorHint(value, "Resident CEO proposal decision returned an invalid result."));
  return value as unknown as ResidentCeoProposalDecisionReceipt;
}
