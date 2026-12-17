import {
  applyResidentCeoWake,
  assertResidentCeoWakeActive,
  requireResidentCeoDelegation,
  residentCeoDelegationForWake,
  updateResidentCeoDelegation,
  type ResidentCeoDelegationRecord,
  appendResidentCeoActionAudit,
  assertResidentCeoExecutionAllowed,
  assertResidentCeoPrincipal,
  checkResidentCeoGatePreconditions,
  createResidentCeoProfile,
  effectiveResidentCeoApprovalGate,
  effectiveResidentCeoProposalActionKind,
  effectiveResidentCeoProposalSourceChannel,
  evaluateResidentCeoAutoApproval,
  evaluateResidentCeoGateDecision,
  evaluateResidentCeoOwnerDirectApproval,
  evaluateResidentCeoTier0Access,
  findResidentCeoProposal,
  isResidentCeoTier1ActionKind,
  isValidResidentCeoEntityId,
  isValidResidentCeoTargetNodeId,
  latestHeartbeatTimestampFromEntries,
  parseResidentCeoHistoryCursor,
  recordResidentCeoProposalGateVerdict,
  recordResidentCeoProposalTerminalOutcome,
  residentCeoDelegationAllowlist,
  ResidentCeoProfileError,
  residentCeoWakeDue,
  residentCeoWakeReceipt,
  resolveResidentCeoProfileConfiguration,
  transitionResidentCeoProposal,
  upsertResidentCeoProposal,
  type ResidentCeoActionAuditEntry,
  type ResidentCeoActionAuditOutcome,
  type ResidentCeoActionTier,
  type ResidentCeoApprovalGateMode,
  type ResidentCeoApprovalMode,
  type ResidentCeoCleanupMode,
  type ResidentCeoConfigurationRequest,
  type ResidentCeoDelegationProposal,
  type ResidentCeoGateObservation,
  type ResidentCeoHaCommandRiskTier,
  type ResidentCeoHistoryEntry,
  type ResidentCeoHistoryExecutionSummary,
  type ResidentCeoHistoryPage,
  type ResidentCeoHistoryPageQuery,
  type ResidentCeoPeerReplyOutcome,
  type ResidentCeoProfile,
  type ResidentCeoPromotedTaskTerminalState,
  type ResidentCeoProposalSourceChannel,
  type ResidentCeoProposalStatus,
  type ResidentCeoTier1ActionKind,
  type ResidentCeoWakeCause,
  type ResidentCeoWakeStatus,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import {
  createInMemoryResidentCeoHistoryStore,
  legacyFallbackEntriesFromProfile,
  stripLegacyResidentCeoHistory,
  type ResidentCeoHistoryStore,
} from "./resident-ceo-history.ts";
import {
  makeResidentCeoHaCommandFlow,
  type ResidentCeoHaCommandInput,
  type ResidentCeoHaCommandPort,
  type ResidentCeoHaCommandReceipt,
} from "./resident-ceo-ha-command.ts";

import { makeResidentCeoDelegationLifecycle } from "./resident-ceo-delegation-lifecycle.ts";

export type { ResidentCeoHistoryStore } from "./resident-ceo-history.ts";

export interface ResidentCeoProfileStore {
  readonly read: (principalPersonId: string) => Promise<ResidentCeoProfile | null>;
  /** Writes are serialized by the owning daemon writer. */
  readonly write: (profile: ResidentCeoProfile, expectedUpdatedAt: string | null) => Promise<void>;
}

export interface ResidentCeoActionReceipt {
  readonly tier: ResidentCeoActionTier;
  readonly actionKind: string;
  readonly riskTier?: ResidentCeoHaCommandRiskTier | null;
  readonly outcome: ResidentCeoActionAuditOutcome;
  readonly approvalMode: ResidentCeoApprovalMode | null;
  readonly targetRef: string | null;
  readonly resultRef: string | null;
  readonly proposalId: string | null;
  readonly requestId?: string | null;
  readonly taskId?: string | null;
  readonly runtimeSessionId?: string | null;
  readonly errorCode: string | null;
  readonly detail: string;
}

export interface ResidentCeoRuntime {
  readonly cancel?: (runtimeSessionId: string, reason: string) => Promise<void>;
  readonly isActive?: (runtimeSessionId: string) => Promise<boolean>;
  readonly trackTask?: (task: Promise<void>) => void;
  readonly trackOwnerWake?: <T>(person: string, run: () => Promise<T>) => Promise<T>;
  readonly run: (input: {
    readonly principalPersonId: string;
    readonly runtimeInstanceId: string;
    readonly fallbackRuntimeInstances?: ResidentCeoProfile["fallbackRuntimeInstances"];
    readonly model: string;
    readonly persistentSessionId: string | null;
    readonly cause: ResidentCeoWakeCause;
    readonly message: string;
    readonly wakeId: string;
    readonly peerRequestId?: string;
    readonly onRuntimeSession?: (runtimeSessionId: string) => Promise<void>;
  }) => Promise<{
    readonly runtimeSessionId: string;
    readonly awaitResponse: () => Promise<{
      readonly response: string;
      readonly persistentSessionId: string | null;
      readonly actionReceipts?: readonly ResidentCeoActionReceipt[];
      readonly proposalId?: string | null;
      readonly execution?: ResidentCeoHistoryExecutionSummary | null;
    }>;
  }>;
}

export interface ResidentCeoWakeMetadata {
  readonly onStarted?: (profile: ResidentCeoProfile) => void;
  readonly delegation?: ResidentCeoDelegationRecord;
  readonly fromPersonId?: string | null;
  readonly peerSummary?: string | null;
  readonly requestText?: string | null;
}

export const RESIDENT_CEO_COLD_START_DIGEST_MAX_CHARS = 6_000;

export function buildResidentCeoColdStartDigest(input: {
  readonly history: readonly ResidentCeoHistoryEntry[];
  readonly proposals: NonNullable<ResidentCeoProfile["proposals"]>;
  readonly auditLog: NonNullable<ResidentCeoProfile["actionAuditLog"]>;
}): string {
  const lines = ["Resident CEO deterministic state digest", "Recent history:"];
  const recentHistory = [...input.history]
    .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
    .slice(-10);
  for (const entry of recentHistory) {
    const summary = (entry.requestText ?? entry.peerSummary ?? entry.responseText ?? entry.detail ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    lines.push(`${entry.requestedAt} ${entry.cause} ${entry.status}: ${summary}`);
  }
  lines.push("Open proposals:");
  for (const proposal of input.proposals.filter((item) => item.status === "pending_approval").slice(-20)) {
    lines.push(`${proposal.proposalId} ${proposal.proposedTitle}: ${proposal.summary}`);
  }
  lines.push("Recent audit:");
  for (const audit of input.auditLog.slice(-10)) {
    lines.push(`${audit.recordedAt} ${audit.actionKind} ${audit.outcome}`);
  }
  return lines.join("\n").slice(0, RESIDENT_CEO_COLD_START_DIGEST_MAX_CHARS);
}

export interface ResidentCeoDelegationExecutor {
  readonly promote: (input: {
    readonly peerRequestId: string;
    readonly workId: string;
    readonly title: string;
    readonly plan?: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly promotedTaskId: string }>;
  readonly createTask?: (input: {
    readonly workId: string;
    readonly title: string;
    readonly plan: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly taskId: string }>;
  readonly startExistingTask?: (input: {
    readonly taskId: string;
    readonly principalPersonId: string;
    readonly targetNodeId?: string | null;
    readonly agentId?: string | null;
    readonly runtimeInstanceId?: string;
    readonly model?: string;
    readonly prompt?: string | null;
    readonly dispatchKey: string;
    readonly idempotencyKey: string;
  }) => Promise<{
    readonly taskId: string;
    readonly dispatchedTargetNodeId: string | null;
    readonly dispatchRuntimeSessionId: string | null;
    readonly dispatchError: string | null;
  }>;
  readonly archiveOrCancelUnleased?: (input: {
    readonly taskId: string;
    readonly principalPersonId: string;
    readonly cleanupMode?: ResidentCeoCleanupMode | null;
    readonly reason: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly taskId: string; readonly appliedAction: "archived" | "cancelled" }>;
  readonly syncTaskPlan?: (input: {
    readonly taskId: string;
    readonly planContent: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly taskId: string; readonly path: string }>;
  readonly peerAsk?: (input: {
    readonly toPersonId: string;
    readonly requestKind?: string | null;
    readonly summary: string;
    readonly claim?: string | null;
    readonly requestedAction?: string | null;
    readonly workId?: string | null;
    readonly anchorRef?: string | null;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly requestId: string }>;
  readonly peerReply?: (input: {
    readonly requestId: string;
    readonly claim?: string | null;
    readonly requestedAction?: string | null;
    readonly outcome?: ResidentCeoPeerReplyOutcome;
    readonly reason?: string | null;
    readonly verification?: string | null;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly requestId: string; readonly outcome: string }>;
  readonly runtimeSteer?: (input: {
    readonly runtimeSessionId?: string | null;
    readonly dispatchId?: string | null;
    readonly prompt: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly runtimeSessionId: string; readonly dispatchId: string; readonly opId: string }>;
  readonly resolveLocalNodeId?: () => string | null;
  readonly assignToNode?: (input: {
    readonly taskId: string;
    readonly targetNodeId: string;
    readonly idempotencyKey: string;
  }) => Promise<void>;
  readonly supersedeTask?: (input: {
    readonly taskId: string;
    readonly promotedTaskId: string;
    readonly peerRequestId: string;
    readonly proposalId: string;
    readonly rationale: string;
    readonly idempotencyKey: string;
  }) => Promise<void>;
  readonly dispatchAgent?: (input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly runtimeInstanceId?: string;
    readonly model?: string;
    readonly prompt: string;
    readonly dispatchKey: string;
  }) => Promise<{ readonly runtimeSessionId: string }>;
  /** Brokered HA command surface; absent on executors that only serve the legacy actions. */
  readonly haCommands?: ResidentCeoHaCommandPort;
  readonly rejectPeerRequest: (input: {
    readonly peerRequestId: string;
    readonly reason: string;
    readonly idempotencyKey: string;
  }) => Promise<void>;
  readonly reportTerminalOutcome: (input: {
    readonly peerRequestId: string;
    readonly promotedTaskId: string;
    readonly taskStatus: ResidentCeoPromotedTaskTerminalState;
    readonly summary: string;
    readonly idempotencyKey: string;
  }) => Promise<void>;
}

export interface ResidentCeoApprovalGatePort {
  readonly evaluate: (input: {
    readonly profile: ResidentCeoProfile;
    readonly proposal: ResidentCeoDelegationProposal;
    readonly mode: Exclude<ResidentCeoApprovalGateMode, "off">;
    readonly providerId: string | null;
    readonly minConfidence: number;
  }) => Promise<ResidentCeoGateObservation>;
}

export interface ResidentCeoServiceInput {
  readonly profiles: ResidentCeoProfileStore;
  readonly history?: ResidentCeoHistoryStore;
  readonly runtime: ResidentCeoRuntime;
  readonly delegation?: ResidentCeoDelegationExecutor;
  readonly approvalGate?: ResidentCeoApprovalGatePort;
  readonly now: () => string;
  readonly createId: () => string;
  readonly syncPromotedTasks?: (profile: ResidentCeoProfile) => Promise<ResidentCeoProfile | void>;
}

export interface ResidentCeoProposalDraft {
  readonly peerRequestId: string;
  readonly fromPersonId: string;
  readonly summary: string;
  readonly actionKind?: ResidentCeoTier1ActionKind;
  readonly sourceChannel?: ResidentCeoProposalSourceChannel;
  readonly targetTaskId?: string | null;
  readonly cleanupMode?: ResidentCeoCleanupMode | null;
  readonly planContent?: string | null;
  readonly proposedTitle: string;
  readonly proposedWorkId: string | null;
  readonly proposedAgentId: string | null;
  readonly proposedTargetNodeId?: string | null;
  readonly proposedSupersedesTaskId?: string | null;
  readonly proposedPrompt: string | null;
  readonly rationale: string;
  readonly wakeId: string;
}

export interface ResidentCeoTier0ActionInput {
  readonly wakeId: string;
  readonly channel: ResidentCeoWakeCause;
  readonly actorPersonId: string;
  readonly triggerPeerRequestId?: string | null;
  readonly targetPersonId?: string | null;
  readonly action:
    | {
        readonly actionKind: "peer_ask";
        readonly toPersonId: string;
        readonly summary: string;
        readonly requestKind?: string | null;
        readonly claim?: string | null;
        readonly requestedAction?: string | null;
        readonly workId?: string | null;
        readonly anchorRef?: string | null;
      }
    | {
        readonly actionKind: "peer_reply";
        readonly requestId: string;
        readonly claim?: string | null;
        readonly requestedAction?: string | null;
        readonly outcome?: ResidentCeoPeerReplyOutcome;
        readonly reason?: string | null;
        readonly verification?: string | null;
      }
    | {
        readonly actionKind: "runtime_steer";
        readonly runtimeSessionId?: string | null;
        readonly dispatchId?: string | null;
        readonly prompt: string;
      };
}

export interface ResidentCeoApproveProposalInput {
  readonly proposalId: string;
  readonly workId?: string;
  readonly title?: string;
  readonly agentId?: string;
  readonly targetNodeId?: string;
  readonly supersedesTaskId?: string;
  readonly runtimeInstanceId?: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly approvalMode?: ResidentCeoApprovalMode;
}

function codedError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

export interface ResidentCeoPromotedTaskPlanInput {
  readonly proposalId: string;
  readonly peerRequestId: string;
  readonly fromPersonId: string;
  readonly decidedByPersonId: string;
  readonly approvalMode: ResidentCeoApprovalMode;
  readonly workId: string;
  readonly agentId: string | null;
  readonly targetNodeId?: string | null;
  readonly supersedesTaskId?: string | null;
  readonly title: string;
  readonly summary: string;
  readonly prompt: string;
  readonly rationale: string;
  readonly wakeId: string;
}

function singleLinePlanField(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function buildResidentCeoPromotedTaskPlan(input: ResidentCeoPromotedTaskPlanInput): string {
  const title = singleLinePlanField(input.title);
  const summary = singleLinePlanField(input.summary);
  const prompt = singleLinePlanField(input.prompt);
  const rationale = singleLinePlanField(input.rationale);
  const assignee = input.agentId ? `agent \`${input.agentId}\`` : "the assigned executor";
  return [
    `# ${title}`,
    "",
    "Task Contract: harness-task v1",
    "",
    "## Brief",
    "",
    `Execute peer delegation \`${input.peerRequestId}\` from \`${input.fromPersonId}\` under work \`${input.workId}\`: ${title}.`,
    "",
    "## Goal",
    "",
    `Resolve the approved delegation request (${summary}) and deliver the requested outcome: ${prompt}.`,
    "",
    "## Cheaper Alternatives",
    "",
    `- Doing nothing leaves peer request \`${input.peerRequestId}\` from \`${input.fromPersonId}\` unresolved without tracked task ownership.`,
    `- Replying advisory-only without promotion cannot execute or verify the delegated work (${rationale}).`,
    "",
    "## Context",
    "",
    `- Proposal: \`${input.proposalId}\` (wake \`${input.wakeId}\`, approval mode \`${input.approvalMode}\`, approved by \`${input.decidedByPersonId}\`).`,
    `- Source PeerRequest: \`${input.peerRequestId}\` from \`${input.fromPersonId}\`.`,
    `- Target Work: \`${input.workId}\`; Assigned Executor: ${assignee}${input.targetNodeId ? `; Target Node: \`${input.targetNodeId}\`` : ""}${input.supersedesTaskId ? `; Supersedes: \`${input.supersedesTaskId}\`` : ""}.`,
    `- Rationale: ${rationale}`,
    "",
    "## Required Reading",
    "",
    `- Canonical PeerRequest \`${input.peerRequestId}\` and parent Work \`${input.workId}\` ledger state.`,
    "- Task package `task_plan.md` and `task-contract.json` materialized for this promoted task.",
    "",
    "## Execution Surface",
    "",
    `Operate inside the leased worktree and branch for this task under work \`${input.workId}\`; keep edits scoped to the files required by the delegation and do not touch unrelated worktrees or the canonical root checkout.`,
    "",
    "## Constraints",
    "",
    `- Stay strictly within the scope approved for proposal \`${input.proposalId}\` and peer request \`${input.peerRequestId}\`.`,
    "- Do not weaken repository gates, bypass canonical ledger transitions, or perform destructive external actions without explicit owner approval.",
    "",
    "## Deliverable Contract",
    "",
    `Deliver the concrete changes or artifacts requested in "${prompt}" to \`${input.decidedByPersonId}\` and report terminal task status back to \`${input.fromPersonId}\` through peer request \`${input.peerRequestId}\`.`,
    "",
    "## Evidence Protocol",
    "",
    "Record concrete verification commands, observed runner outputs, changed file paths, and execution receipts in closeout and submission so reviewers can verify every claim.",
    "",
    "## Verification",
    "",
    "Run the targeted tests and repository checks covering the modified surface, confirm all assertions pass, and record exact commands and real runner output before closing out.",
    "",
  ].join("\n");
}

export function makeResidentCeoService(input: ResidentCeoServiceInput) {
  const historyStore = input.history ?? createInMemoryResidentCeoHistoryStore();
  const migrateLegacyHistory = async (principalPersonId: string, profile: ResidentCeoProfile): Promise<void> => {
    if (profile.history && profile.history.length > 0) {
      await historyStore.importLegacyEntries?.(principalPersonId, profile.history);
    }
  };
  const requiredProfile = async (principalPersonId: string, repoId?: string): Promise<ResidentCeoProfile> => {
    const profile = await input.profiles.read(principalPersonId);
    if (profile === null) throw new Error(`Resident CEO is not configured for ${principalPersonId}.`);
    assertResidentCeoPrincipal(profile, principalPersonId);
    if (repoId !== undefined && profile.repoId !== repoId)
      throw codedError("resident_ceo_repo_mismatch", "Resident CEO profile is configured for another repository.");
    return profile;
  };

  const update = async (profile: ResidentCeoProfile, next: ResidentCeoProfile): Promise<ResidentCeoProfile> => {
    const updated = stripLegacyResidentCeoHistory({
      ...next,
      updatedAt: new Date(Math.max(Date.parse(next.updatedAt), Date.parse(profile.updatedAt) + 1)).toISOString(),
    });
    await input.profiles.write(updated, profile.updatedAt);
    return updated;
  };

  const commitProfileMutation = async (
    principalPersonId: string,
    repoId: string | undefined,
    buildNext: (current: ResidentCeoProfile) => ResidentCeoProfile,
    preflight?: (current: ResidentCeoProfile) => Promise<void>,
  ): Promise<ResidentCeoProfile> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await requiredProfile(principalPersonId, repoId);
      await preflight?.(current);
      const next = buildNext(current);
      if (next === current) return current;
      const [settled] = await Promise.allSettled([update(current, next)]);
      if (settled.status === "fulfilled") return settled.value;
      const isCasConflict = settled.reason instanceof Error && settled.reason.message.includes("changed before write");
      if (!isCasConflict || attempt === 3) throw settled.reason;
    }
    throw codedError(
      "resident_ceo_profile_conflict",
      `Resident CEO profile for ${principalPersonId} changed before write.`,
    );
  };

  const requiredDelegation = (): ResidentCeoDelegationExecutor => {
    if (!input.delegation)
      throw codedError("resident_ceo_delegation_unavailable", "Resident CEO delegation executor is not available.");
    return input.delegation;
  };

  const buildAuditEntry = (
    entry: Omit<ResidentCeoActionAuditEntry, "auditId" | "recordedAt">,
  ): ResidentCeoActionAuditEntry => ({
    auditId: `aud_${input.createId().replaceAll("-", "").slice(0, 16)}`,
    recordedAt: input.now(),
    ...entry,
  });

  const recordChild = async (person: string, repo: string | undefined, wakeId: string, sessionId: string) => {
    await commitProfileMutation(person, repo, (current) => {
      const record = residentCeoDelegationForWake(current, wakeId);
      if (!record || record.childRuntimeSessionIds.includes(sessionId)) return current;
      return updateResidentCeoDelegation(
        current,
        {
          ...record,
          childRuntimeSessionIds: [...record.childRuntimeSessionIds, sessionId],
        },
        input.now(),
      );
    });
  };

  const haCommandFlow = makeResidentCeoHaCommandFlow({
    now: input.now,
    createId: input.createId,
    recordChild,
    port: () => input.delegation?.haCommands ?? null,
    ...(input.approvalGate ? { approvalGate: input.approvalGate } : {}),
    requiredProfile,
    commitProfileMutation,
    buildAuditEntry,
  });

  const errorCodeOf = (error: unknown, fallback: string): string =>
    error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : fallback;

  const approveProposal = async (
    principalPersonId: string,
    approveInput: ResidentCeoApproveProposalInput,
    repoId?: string,
  ): Promise<{ readonly profile: ResidentCeoProfile; readonly proposal: ResidentCeoDelegationProposal }> => {
    const profile = await requiredProfile(principalPersonId, repoId);
    assertResidentCeoExecutionAllowed(profile, "approving delegation proposals");
    const delegation = requiredDelegation();
    const proposal = findResidentCeoProposal(profile, approveInput.proposalId);
    assertResidentCeoWakeActive(profile, proposal.wakeId);
    if (proposal.status !== "pending_approval") {
      throw new ResidentCeoProfileError(
        "resident_ceo_proposal_transition_invalid",
        `Proposal ${proposal.proposalId} is already ${proposal.status}.`,
      );
    }
    const actionKind = effectiveResidentCeoProposalActionKind(proposal);
    if (actionKind === "ha_command") {
      const settled = await haCommandFlow.settleProposal(
        principalPersonId,
        proposal,
        approveInput.approvalMode ?? "manual",
        { decidedByPersonId: principalPersonId, repoId },
      );
      return { profile: settled.profile, proposal: settled.proposal };
    }
    if (!isResidentCeoTier1ActionKind(actionKind)) {
      throw new ResidentCeoProfileError(
        "resident_ceo_tier2_forbidden",
        `Proposal ${proposal.proposalId} references forbidden or unsupported action kind: ${String(actionKind)}.`,
      );
    }
    const sourceChannel = effectiveResidentCeoProposalSourceChannel(proposal);
    const title = (approveInput.title?.trim() || proposal.proposedTitle).trim();
    const agentId =
      (approveInput.agentId?.trim() || proposal.proposedAgentId || profile.defaultAgentId || "").trim() || null;
    const targetNodeId = (() => {
      if (approveInput.targetNodeId !== undefined) {
        const trimmed = approveInput.targetNodeId.trim();
        if (trimmed.length === 0 || !isValidResidentCeoTargetNodeId(trimmed))
          throw codedError("invalid_field", `Invalid targetNodeId: ${approveInput.targetNodeId}.`);
        return trimmed;
      }
      const proposed = proposal.proposedTargetNodeId ?? null;
      if (proposed === null) return null;
      const trimmed = proposed.trim();
      if (trimmed.length === 0) return null;
      if (!isValidResidentCeoTargetNodeId(trimmed))
        throw codedError("invalid_field", `Invalid proposedTargetNodeId: ${proposed}.`);
      return trimmed;
    })();
    const supersedesTaskId = (() => {
      if (approveInput.supersedesTaskId !== undefined) {
        const trimmed = approveInput.supersedesTaskId.trim();
        if (trimmed.length === 0 || !isValidResidentCeoEntityId(trimmed))
          throw codedError("invalid_field", `Invalid supersedesTaskId: ${approveInput.supersedesTaskId}.`);
        return trimmed;
      }
      const proposed = proposal.proposedSupersedesTaskId ?? null;
      if (proposed === null) return null;
      const trimmed = proposed.trim();
      if (trimmed.length === 0) return null;
      if (!isValidResidentCeoEntityId(trimmed))
        throw codedError("invalid_field", `Invalid proposedSupersedesTaskId: ${proposed}.`);
      return trimmed;
    })();
    const prompt = (approveInput.prompt?.trim() || proposal.proposedPrompt || proposal.summary).trim();
    const overrideRuntimeInstanceId = approveInput.runtimeInstanceId?.trim() || undefined;
    const overrideModel = approveInput.model?.trim() || undefined;
    const approvalMode = approveInput.approvalMode ?? "manual";
    const workId: string | null =
      (approveInput.workId?.trim() || proposal.proposedWorkId || profile.defaultWorkId || "").trim() || null;
    let promotedTaskId: string | null = null;
    let supersededTaskId: string | null = null;
    let supersedeError: string | null = null;
    let dispatchRuntimeSessionId: string | null = null;
    let dispatchedTargetNodeId: string | null = null;
    let dispatchError: string | null = null;
    let executionDetail: string;

    if (actionKind === "promote_and_dispatch") {
      if (workId === null)
        throw codedError("invalid_field", "Target work id (--work) is required to approve and promote this proposal.");
      const plan = buildResidentCeoPromotedTaskPlan({
        proposalId: proposal.proposalId,
        peerRequestId: proposal.peerRequestId,
        fromPersonId: proposal.fromPersonId,
        decidedByPersonId: principalPersonId,
        approvalMode,
        workId,
        agentId,
        targetNodeId,
        supersedesTaskId,
        title,
        summary: proposal.summary,
        prompt,
        rationale: proposal.rationale,
        wakeId: proposal.wakeId,
      });
      if (sourceChannel !== "peer-request") {
        if (!delegation.createTask) {
          throw codedError("resident_ceo_delegation_unavailable", "Task creation executor is not available.");
        }
        const created = await delegation.createTask({
          workId,
          title,
          plan,
          idempotencyKey: `resident-ceo-create-${proposal.proposalId}`,
        });
        promotedTaskId = created.taskId;
      } else {
        const promoted = await delegation.promote({
          peerRequestId: proposal.peerRequestId,
          workId,
          title,
          plan,
          idempotencyKey: `resident-ceo-promote-${proposal.proposalId}`,
        });
        promotedTaskId = promoted.promotedTaskId;
      }
      if (supersedesTaskId !== null) {
        if (supersedesTaskId === promotedTaskId) {
          supersedeError = `Cannot supersede task ${supersedesTaskId}: target matches promoted task ${promotedTaskId}.`;
        } else if (!delegation.supersedeTask) {
          supersedeError = `Task ${supersedesTaskId} cannot be superseded because task supersede executor is unavailable.`;
        } else {
          const [superseded] = await Promise.allSettled([
            delegation.supersedeTask({
              taskId: supersedesTaskId,
              promotedTaskId,
              peerRequestId: proposal.peerRequestId,
              proposalId: proposal.proposalId,
              rationale: `Superseded by promoted task ${promotedTaskId} (proposal ${proposal.proposalId}, peer request ${proposal.peerRequestId}).`,
              idempotencyKey: `resident-ceo-supersede-${proposal.proposalId}-${supersedesTaskId}`,
            }),
          ]);
          if (superseded.status === "fulfilled") supersededTaskId = supersedesTaskId;
          else
            supersedeError = superseded.reason instanceof Error ? superseded.reason.message : String(superseded.reason);
        }
      }
      if (proposal.delegationId)
        assertResidentCeoWakeActive(await requiredProfile(principalPersonId, repoId), proposal.wakeId);
      const localNodeId = delegation.resolveLocalNodeId?.() ?? null;
      const isRemoteTargetNode = targetNodeId !== null && targetNodeId !== localNodeId;
      if (isRemoteTargetNode) {
        if (!delegation.assignToNode) {
          dispatchError = `Remote target node ${targetNodeId} cannot be assigned because node assignment executor is unavailable.`;
        } else {
          const [assigned] = await Promise.allSettled([
            delegation.assignToNode({
              taskId: promotedTaskId,
              targetNodeId,
              idempotencyKey: `resident-ceo-assign-${proposal.proposalId}`,
            }),
          ]);
          if (assigned.status === "fulfilled") dispatchedTargetNodeId = targetNodeId;
          else dispatchError = assigned.reason instanceof Error ? assigned.reason.message : String(assigned.reason);
        }
      } else if (agentId !== null && delegation.dispatchAgent) {
        const [dispatched] = await Promise.allSettled([
          delegation.dispatchAgent({
            taskId: promotedTaskId,
            agentId,
            ...(overrideRuntimeInstanceId === undefined ? {} : { runtimeInstanceId: overrideRuntimeInstanceId }),
            ...(overrideModel === undefined ? {} : { model: overrideModel }),
            prompt,
            dispatchKey: `resident-ceo-delegate:${proposal.proposalId}`,
          }),
        ]);
        if (dispatched.status === "fulfilled") dispatchRuntimeSessionId = dispatched.value.runtimeSessionId;
        else dispatchError = dispatched.reason instanceof Error ? dispatched.reason.message : String(dispatched.reason);
      }
      executionDetail = `promoted task/${promotedTaskId}`;
    } else if (actionKind === "start_and_dispatch_existing") {
      const targetTaskId = proposal.targetTaskId?.trim() ?? "";
      if (targetTaskId.length === 0)
        throw codedError("invalid_field", "targetTaskId is required for start_and_dispatch_existing.");
      if (!delegation.startExistingTask)
        throw codedError("resident_ceo_delegation_unavailable", "startExistingTask executor is not available.");
      const started = await delegation.startExistingTask({
        taskId: targetTaskId,
        principalPersonId,
        targetNodeId,
        agentId,
        ...(overrideRuntimeInstanceId === undefined ? {} : { runtimeInstanceId: overrideRuntimeInstanceId }),
        ...(overrideModel === undefined ? {} : { model: overrideModel }),
        prompt: approveInput.prompt?.trim() ?? proposal.proposedPrompt,
        dispatchKey: `resident-ceo-start-existing:${proposal.proposalId}`,
        idempotencyKey: proposal.proposalId,
      });
      promotedTaskId = started.taskId;
      dispatchedTargetNodeId = started.dispatchedTargetNodeId;
      dispatchRuntimeSessionId = started.dispatchRuntimeSessionId;
      dispatchError = started.dispatchError;
      executionDetail = `started existing task/${targetTaskId}`;
    } else if (actionKind === "archive_or_cancel_unleased") {
      const targetTaskId = proposal.targetTaskId?.trim() ?? "";
      if (targetTaskId.length === 0)
        throw codedError("invalid_field", "targetTaskId is required for archive_or_cancel_unleased.");
      if (!delegation.archiveOrCancelUnleased)
        throw codedError("resident_ceo_delegation_unavailable", "archiveOrCancelUnleased executor is not available.");
      const [cleaned] = await Promise.allSettled([
        delegation.archiveOrCancelUnleased({
          taskId: targetTaskId,
          principalPersonId,
          cleanupMode: proposal.cleanupMode ?? null,
          reason: proposal.rationale || `Resident CEO cleanup (${proposal.proposalId})`,
          idempotencyKey: `resident-ceo-cleanup-${proposal.proposalId}`,
        }),
      ]);
      if (cleaned.status === "rejected") {
        const errCode = errorCodeOf(cleaned.reason, "resident_ceo_cleanup_failed");
        const errMessage = cleaned.reason instanceof Error ? cleaned.reason.message : String(cleaned.reason);
        const deniedAudit = buildAuditEntry({
          wakeId: proposal.wakeId,
          channel: sourceChannel,
          tier: "tier1",
          actionKind,
          outcome: "denied",
          approvalMode,
          actorPersonId: proposal.fromPersonId,
          targetRef: `task/${targetTaskId}`,
          resultRef: null,
          proposalId: proposal.proposalId,
          errorCode: errCode,
          detail: errMessage,
        });
        await commitProfileMutation(principalPersonId, repoId, (current) =>
          appendResidentCeoActionAudit(current, deniedAudit),
        );
        throw cleaned.reason;
      }
      promotedTaskId = cleaned.value.taskId;
      executionDetail = `${cleaned.value.appliedAction} unleased task/${cleaned.value.taskId}`;
    } else {
      // doc_sync_plan
      const targetTaskId = proposal.targetTaskId?.trim() ?? "";
      const planContent = proposal.planContent?.trim() ?? "";
      if (targetTaskId.length === 0 || planContent.length === 0)
        throw codedError("invalid_field", "targetTaskId and planContent are required for doc_sync_plan.");
      if (!delegation.syncTaskPlan)
        throw codedError("resident_ceo_delegation_unavailable", "syncTaskPlan executor is not available.");
      const synced = await delegation.syncTaskPlan({
        taskId: targetTaskId,
        planContent,
        idempotencyKey: `resident-ceo-doc-sync-${proposal.proposalId}`,
      });
      promotedTaskId = synced.taskId;
      executionDetail = `synced plan ${synced.path}`;
    }

    if (dispatchRuntimeSessionId && proposal.delegationId)
      await recordChild(principalPersonId, repoId, proposal.wakeId, dispatchRuntimeSessionId);
    const decidedAt = input.now();
    const audit = buildAuditEntry({
      wakeId: proposal.wakeId,
      channel: sourceChannel,
      tier: "tier1",
      actionKind,
      outcome: "executed",
      approvalMode,
      actorPersonId: proposal.caller?.id ?? principalPersonId,
      targetRef: proposal.targetTaskId ? `task/${proposal.targetTaskId}` : workId ? `work/${workId}` : null,
      resultRef: promotedTaskId ? `task/${promotedTaskId}` : null,
      proposalId: proposal.proposalId,
      errorCode: null,
      detail: dispatchError ? `${executionDetail} (dispatch error: ${dispatchError})` : executionDetail,
    });
    const saved = await commitProfileMutation(principalPersonId, repoId, (current) =>
      appendResidentCeoActionAudit(
        transitionResidentCeoProposal(current, proposal.proposalId, {
          status: "promoted",
          approvalMode,
          decidedAt,
          decidedByPersonId: principalPersonId,
          promotedTaskId,
          proposedWorkId: workId,
          proposedTitle: title,
          proposedAgentId: agentId,
          proposedTargetNodeId: targetNodeId,
          proposedSupersedesTaskId: supersedesTaskId,
          supersededTaskId,
          supersedeError,
          dispatchedTargetNodeId,
          dispatchRuntimeSessionId,
          dispatchError,
        }),
        audit,
      ),
    );
    return { profile: saved, proposal: findResidentCeoProposal(saved, proposal.proposalId) };
  };

  const wake = async (
    principalPersonId: string,
    cause: ResidentCeoWakeCause,
    message: string,
    peerRequestId?: string,
    repoId?: string,
    metadata?: ResidentCeoWakeMetadata,
  ) => {
    let profile = await requiredProfile(principalPersonId, repoId);
    if (profile.status !== "running") throw new Error("Resident CEO is stopped.");
    if (cause === "heartbeat" && !residentCeoWakeDue(profile, Date.parse(input.now())))
      return { profile, response: null } as const;
    if (cause !== "delegation" && profile.lastWake?.status === "running")
      throw codedError("resident_ceo_busy", "Resident CEO has a turn in progress.");

    const root = metadata?.delegation;
    const wakeId = root?.wake.wakeId ?? input.createId();
    const requestedAt = root?.wake.requestedAt ?? input.now();
    const requestText = metadata?.requestText !== undefined ? metadata.requestText : message;
    const idleSeconds = profile.lastWake?.completedAt
      ? (Date.parse(requestedAt) - Date.parse(profile.lastWake.completedAt)) / 1_000
      : 0;
    const manualResetPending =
      profile.persistentSessionId === null &&
      profile.lastRotationReason === "manual_reset" &&
      (profile.sessionTurnCount ?? 0) === 0 &&
      profile.sessionStartedAt == null;
    const rotationReason =
      profile.persistentSessionId === null
        ? manualResetPending
          ? "manual_reset"
          : null
        : profile.sessionIdleRotateSec !== 0 && idleSeconds > (profile.sessionIdleRotateSec ?? 300)
          ? "idle_ttl"
          : (profile.lastInputTokens ?? 0) >= (profile.sessionMaxInputTokens ?? 60_000)
            ? "max_input_tokens"
            : (profile.sessionTurnCount ?? 0) >= (profile.sessionMaxTurns ?? 20)
              ? "max_turns"
              : null;
    const sessionRotated = rotationReason !== null;
    const coldStart = cause === "delegation" || profile.persistentSessionId === null || sessionRotated;
    const priorHistory =
      coldStart && cause !== "delegation"
        ? await historyStore.queryPage(principalPersonId, {
            limit: 10,
            cause: "all",
            legacyEntries: legacyFallbackEntriesFromProfile(profile),
          })
        : null;
    const coldStartDigest = priorHistory
      ? buildResidentCeoColdStartDigest({
          history: priorHistory?.entries ?? [],
          proposals: profile.proposals ?? [],
          auditLog: profile.actionAuditLog ?? [],
        })
      : undefined;
    const runtimeMessage = coldStartDigest ? `${coldStartDigest}\n\nCurrent request:\n${message}` : message;
    const baseHistory = (
      current: ResidentCeoProfile,
      patch: {
        readonly completedAt: string | null;
        readonly status: ResidentCeoWakeStatus;
        readonly runtimeSessionId: string | null;
        readonly responseText: string | null;
        readonly detail: string | null;
        readonly errorCode?: string;
        readonly proposalId?: string | null;
        readonly execution?: ResidentCeoHistoryExecutionSummary | null;
      },
    ): ResidentCeoHistoryEntry => ({
      ...(root && {
        delegationId: root.delegationId,
        rootDelegationVersion: root.rootDelegationVersion,
        caller: root.caller,
      }),
      wakeId,
      cause,
      requestedAt,
      completedAt: patch.completedAt,
      status: patch.status,
      runtimeSessionId: patch.runtimeSessionId,
      ...(peerRequestId === undefined ? {} : { peerRequestId }),
      ...(metadata?.fromPersonId === undefined ? {} : { fromPersonId: metadata.fromPersonId }),
      ...(metadata?.peerSummary === undefined ? {} : { peerSummary: metadata.peerSummary }),
      requestText,
      responseText: patch.responseText,
      detail: patch.detail,
      ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
      ...(patch.proposalId === undefined ? {} : { proposalId: patch.proposalId }),
      execution: {
        ...(patch.execution ?? {
          model: current.model,
          runtimeInstanceId: current.runtimeInstanceId,
          permissionMode: "read-only",
        }),
        sessionRotated,
        rotationReason,
        sessionTurnCount: patch.execution?.sessionTurnCount ?? (coldStart ? 0 : (current.sessionTurnCount ?? 0)) + 1,
      },
    });
    await migrateLegacyHistory(principalPersonId, profile);
    const save = async (patch: Parameters<typeof baseHistory>[1], session?: string | null) => {
      const entry = baseHistory(profile, patch);
      // Status readers use lastWake settlement as a signal that history (including usage) is available.
      if (cause !== "delegation") await historyStore.appendOrUpdate(principalPersonId, entry);
      const saved = await commitProfileMutation(principalPersonId, repoId, (current) => {
        if (root) requireResidentCeoDelegation(current, root.delegationId);
        if (
          cause !== "delegation" &&
          patch.status === "running" &&
          current.lastWake?.status === "running" &&
          current.lastWake.wakeId !== wakeId
        )
          throw codedError("resident_ceo_busy", "Resident CEO has a turn in progress.");
        const next = residentCeoWakeReceipt({
          profile: current,
          wakeId,
          cause,
          requestedAt,
          ...patch,
          ...(peerRequestId === undefined ? {} : { peerRequestId }),
          ...(session !== undefined &&
          current.repoId === profile.repoId &&
          current.runtimeInstanceId === profile.runtimeInstanceId &&
          current.model === profile.model
            ? { persistentSessionId: session }
            : {}),
        });
        return applyResidentCeoWake(
          current,
          patch.status !== "succeeded"
            ? next
            : {
                ...next,
                sessionStartedAt: coldStart ? requestedAt : (current.sessionStartedAt ?? requestedAt),
                sessionTurnCount: (coldStart ? 0 : (current.sessionTurnCount ?? 0)) + 1,
                lastInputTokens: patch.execution?.inputTokens ?? null,
                lastCachedInputTokens: patch.execution?.cachedInputTokens ?? null,
                lastRotationReason: rotationReason,
              },
          patch.responseText ?? undefined,
        );
      });
      const record = residentCeoDelegationForWake(saved, wakeId);
      if (record?.status === "cancelled") {
        await historyStore.appendOrUpdate(principalPersonId, {
          ...entry,
          status: "failed",
          detail: record.cancellationReason ?? null,
          completedAt: record.wake.completedAt,
          responseText: null,
        });
      } else if (cause === "delegation") await historyStore.appendOrUpdate(principalPersonId, entry);
      assertResidentCeoWakeActive(saved, wakeId);
      return saved;
    };
    const running = { status: "running" as const, completedAt: null, detail: null, responseText: null };
    profile = await save({ ...running, runtimeSessionId: null }, coldStart ? null : undefined);
    let runtimeSessionId: string | null = null;
    let activeRuntimeSessionId: string | null = null;
    const onRuntimeSession = async (sessionId: string) => {
      if (cause !== "delegation") activeRuntimeSessionId = sessionId;
      await commitProfileMutation(principalPersonId, repoId, (current) => {
        const nowAt = input.now();
        let next = current;
        if (
          next.lastWake?.wakeId === wakeId &&
          next.lastWake.status === "running" &&
          next.lastWake.runtimeSessionId !== sessionId
        ) {
          next = {
            ...next,
            lastWake: { ...next.lastWake, runtimeSessionId: sessionId },
            updatedAt: nowAt,
          };
        }
        const record = residentCeoDelegationForWake(next, wakeId);
        if (record && !record.childRuntimeSessionIds.includes(sessionId)) {
          next = updateResidentCeoDelegation(
            next,
            {
              ...record,
              childRuntimeSessionIds: [...record.childRuntimeSessionIds, sessionId],
            },
            nowAt,
          );
        }
        return next;
      });
    };
    let result: Awaited<ReturnType<Awaited<ReturnType<ResidentCeoRuntime["run"]>>["awaitResponse"]>>;
    try {
      const run = await input.runtime.run({
        principalPersonId,
        runtimeInstanceId: profile.runtimeInstanceId,
        model: profile.model,
        ...(profile.fallbackRuntimeInstances && { fallbackRuntimeInstances: profile.fallbackRuntimeInstances }),
        persistentSessionId: coldStart ? null : profile.persistentSessionId,
        cause,
        message: runtimeMessage,
        wakeId,
        ...(peerRequestId === undefined ? {} : { peerRequestId }),
        onRuntimeSession,
      });
      runtimeSessionId = run.runtimeSessionId;
      activeRuntimeSessionId = run.runtimeSessionId;
      profile = await save({ ...running, runtimeSessionId });
      metadata?.onStarted?.(profile);
      result = await run.awaitResponse();
    } catch (error) {
      const saved = await save({
        status: "failed",
        completedAt: input.now(),
        runtimeSessionId: activeRuntimeSessionId ?? runtimeSessionId,
        responseText: null,
        detail: error instanceof Error ? error.message : String(error),
        errorCode: errorCodeOf(error, "resident_ceo_runtime_failed"),
      });
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { residentCeoProfile: saved });
    }
    const saved = await save(
      {
        status: "succeeded",
        completedAt: input.now(),
        runtimeSessionId: activeRuntimeSessionId ?? runtimeSessionId,
        responseText: result.response,
        detail: null,
        ...(result.proposalId === undefined ? {} : { proposalId: result.proposalId }),
        ...(result.execution === undefined ? {} : { execution: result.execution }),
      },
      result.execution?.runtimeInstanceId && result.execution.runtimeInstanceId !== profile.runtimeInstanceId
        ? null
        : result.persistentSessionId,
    );
    return {
      profile: saved,
      response: result.response,
      ...(result.actionReceipts === undefined ? {} : { actionReceipts: result.actionReceipts }),
    } as const;
  };
  const lifecycle = makeResidentCeoDelegationLifecycle({
    ...input,
    commitProfileMutation,
    requiredProfile,
    wake,
  });
  return {
    ...lifecycle,
    recordChildRuntimeSession: recordChild,
    wake,
    reconcileWake: async (
      principalPersonId: string,
      wakeId: string,
      settlement: {
        readonly runtimeSessionId: string;
        readonly succeeded: boolean;
        readonly errorCode?: string;
        readonly persistentSessionId: string | null;
        readonly detail: string | null;
        readonly responseText?: string | null;
        readonly proposalId?: string | null;
        readonly execution?: ResidentCeoHistoryExecutionSummary | null;
      },
    ) => {
      const profile = await requiredProfile(principalPersonId);
      const wake = profile.lastWake;
      if (wake?.status !== "running" || wake.wakeId !== wakeId) return profile;
      const completedAt = input.now();
      await migrateLegacyHistory(principalPersonId, profile);
      const existingHistory =
        (await historyStore.findByWakeId?.(principalPersonId, wakeId)) ??
        (profile.history ?? []).find((entry) => entry.wakeId === wakeId);
      await historyStore.appendOrUpdate(principalPersonId, {
        ...wake,
        completedAt,
        status: settlement.succeeded ? "succeeded" : "failed",
        runtimeSessionId: settlement.runtimeSessionId,
        ...(wake.peerRequestId === undefined ? {} : { peerRequestId: wake.peerRequestId }),
        ...(existingHistory?.fromPersonId === undefined ? {} : { fromPersonId: existingHistory.fromPersonId }),
        ...(existingHistory?.peerSummary === undefined ? {} : { peerSummary: existingHistory.peerSummary }),
        requestText: existingHistory?.requestText ?? null,
        responseText: settlement.responseText ?? existingHistory?.responseText ?? null,
        detail: settlement.detail,
        ...(settlement.errorCode ? { errorCode: settlement.errorCode } : {}),
        ...(settlement.proposalId !== undefined
          ? { proposalId: settlement.proposalId }
          : existingHistory?.proposalId !== undefined
            ? { proposalId: existingHistory.proposalId }
            : {}),
        execution: {
          ...(settlement.execution ??
            existingHistory?.execution ?? {
              model: profile.model,
              runtimeInstanceId: profile.runtimeInstanceId,
              permissionMode: "read-only",
            }),
          sessionRotated: profile.lastRotationReason !== null && profile.lastRotationReason !== undefined,
          rotationReason: profile.lastRotationReason ?? null,
          sessionTurnCount: settlement.succeeded
            ? (profile.sessionTurnCount ?? 0) + 1
            : (profile.sessionTurnCount ?? 0),
        },
      });
      const settled = residentCeoWakeReceipt({
        profile,
        wakeId,
        cause: wake.cause,
        requestedAt: wake.requestedAt,
        completedAt,
        status: settlement.succeeded ? "succeeded" : "failed",
        runtimeSessionId: settlement.runtimeSessionId,
        ...(wake.peerRequestId === undefined ? {} : { peerRequestId: wake.peerRequestId }),
        ...(settlement.succeeded
          ? {
              persistentSessionId:
                settlement.execution?.runtimeInstanceId &&
                settlement.execution.runtimeInstanceId !== profile.runtimeInstanceId
                  ? null
                  : settlement.persistentSessionId,
            }
          : {}),
        detail: settlement.detail,
        ...(settlement.errorCode ? { errorCode: settlement.errorCode } : {}),
      });
      const reconciled = applyResidentCeoWake(
        profile,
        {
          ...settled,
          ...(settlement.succeeded
            ? {
                sessionStartedAt: profile.sessionStartedAt ?? wake.requestedAt,
                sessionTurnCount: (profile.sessionTurnCount ?? 0) + 1,
                lastInputTokens: settlement.execution?.inputTokens ?? null,
                lastCachedInputTokens: settlement.execution?.cachedInputTokens ?? null,
              }
            : {}),
        },
        settlement.responseText ?? undefined,
      );
      return update(profile, reconciled);
    },
    configure: async (principalPersonId: string, configuration: ResidentCeoConfigurationRequest) => {
      const previous = await input.profiles.read(principalPersonId);
      if (previous !== null) assertResidentCeoPrincipal(previous, principalPersonId);
      if (previous?.lastWake?.status === "running")
        throw codedError("resident_ceo_busy", "Resident CEO has a turn in progress.");
      const mergedConfig = resolveResidentCeoProfileConfiguration(principalPersonId, previous, configuration);
      const created = createResidentCeoProfile(mergedConfig, input.now());
      if (previous) await migrateLegacyHistory(principalPersonId, previous);
      const providerUnchanged =
        previous !== null &&
        previous.repoId === created.repoId &&
        previous.runtimeInstanceId === created.runtimeInstanceId &&
        previous.model === created.model;
      const next: ResidentCeoProfile = previous
        ? {
            ...created,
            persistentSessionId: providerUnchanged ? previous.persistentSessionId : null,
            status: previous.status,
            lastWake: previous.lastWake,
            sessionStartedAt: providerUnchanged ? (previous.sessionStartedAt ?? null) : null,
            sessionTurnCount: providerUnchanged ? (previous.sessionTurnCount ?? 0) : 0,
            lastInputTokens: providerUnchanged ? (previous.lastInputTokens ?? null) : null,
            lastCachedInputTokens: providerUnchanged ? (previous.lastCachedInputTokens ?? null) : null,
            lastRotationReason: providerUnchanged ? (previous.lastRotationReason ?? null) : null,
            ...(previous.delegations === undefined ? {} : { delegations: previous.delegations }),
            ...(previous.proposals === undefined ? {} : { proposals: previous.proposals }),
            ...(previous.actionAuditLog === undefined ? {} : { actionAuditLog: previous.actionAuditLog }),
          }
        : created;
      if (previous) return update(previous, next);
      await input.profiles.write(next, null);
      return next;
    },
    start: async (principalPersonId: string, repoId?: string) =>
      commitProfileMutation(principalPersonId, repoId, (profile) => ({
        ...profile,
        status: "running",
        updatedAt: input.now(),
      })),
    stop: async (principalPersonId: string, repoId?: string) =>
      commitProfileMutation(principalPersonId, repoId, (profile) => ({
        ...profile,
        status: "stopped",
        updatedAt: input.now(),
      })),
    resetSession: async (principalPersonId: string, repoId?: string) =>
      commitProfileMutation(principalPersonId, repoId, (profile) => {
        if (profile.lastWake?.status === "running")
          throw codedError("resident_ceo_busy", "Resident CEO has a turn in progress.");
        return {
          ...profile,
          persistentSessionId: null,
          sessionStartedAt: null,
          sessionTurnCount: 0,
          lastInputTokens: null,
          lastCachedInputTokens: null,
          lastRotationReason: "manual_reset",
          updatedAt: input.now(),
        };
      }),
    status: requiredProfile,
    listHistoryPage: async (
      principalPersonId: string,
      query?: ResidentCeoHistoryPageQuery,
      repoId?: string,
    ): Promise<ResidentCeoHistoryPage> => {
      if (query?.cursor !== undefined && parseResidentCeoHistoryCursor(query.cursor) === null) {
        throw codedError("invalid_field", "cursor must be a valid resident CEO history cursor.");
      }
      const profile = await requiredProfile(principalPersonId, repoId);
      const legacyEntries = legacyFallbackEntriesFromProfile(profile);
      return historyStore.queryPage(principalPersonId, {
        ...query,
        ...(legacyEntries === undefined ? {} : { legacyEntries }),
      });
    },
    latestHeartbeatAt: async (principalPersonId: string, repoId?: string): Promise<number | null> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      if (historyStore.latestHeartbeatAt) {
        return historyStore.latestHeartbeatAt(principalPersonId, profile.history);
      }
      return latestHeartbeatTimestampFromEntries(profile.history ?? []);
    },
    recordHeartbeatCheck: async (
      principalPersonId: string,
      detail: string,
      repoId?: string,
    ): Promise<ResidentCeoProfile> => {
      const timestamp = input.now();
      const wakeId = input.createId();
      let current = await requiredProfile(principalPersonId, repoId);
      if (current.history && current.history.length > 0) {
        await migrateLegacyHistory(principalPersonId, current);
        current = await commitProfileMutation(principalPersonId, repoId, (latest) => ({
          ...latest,
          updatedAt: timestamp,
        }));
      }
      await historyStore.appendOrUpdate(principalPersonId, {
        wakeId,
        cause: "heartbeat",
        requestedAt: timestamp,
        completedAt: timestamp,
        status: "succeeded",
        runtimeSessionId: null,
        requestText: null,
        responseText: null,
        detail,
        execution: {
          model: current.model,
          runtimeInstanceId: current.runtimeInstanceId,
          permissionMode: "read-only",
          toolCallCount: 0,
        },
      });
      return current;
    },
    listProposals: async (
      principalPersonId: string,
      filter?: { readonly status?: ResidentCeoProposalStatus },
      repoId?: string,
    ): Promise<readonly ResidentCeoDelegationProposal[]> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      const proposals = profile.proposals ?? [];
      return filter?.status ? proposals.filter((entry) => entry.status === filter.status) : proposals;
    },
    executeHaCommand: (
      principalPersonId: string,
      haInput: ResidentCeoHaCommandInput,
      repoId?: string,
    ): Promise<ResidentCeoHaCommandReceipt> => haCommandFlow.execute(principalPersonId, haInput, repoId),
    executeTier0Action: async (
      principalPersonId: string,
      tier0Input: ResidentCeoTier0ActionInput,
      repoId?: string,
    ): Promise<ResidentCeoActionReceipt> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      assertResidentCeoWakeActive(profile, tier0Input.wakeId);
      const targetRef =
        tier0Input.action.actionKind === "peer_ask"
          ? `person/${tier0Input.action.toPersonId}`
          : tier0Input.action.actionKind === "peer_reply"
            ? `peer/${tier0Input.action.requestId}`
            : tier0Input.action.runtimeSessionId
              ? `session/${tier0Input.action.runtimeSessionId}`
              : `dispatch/${tier0Input.action.dispatchId ?? "unknown"}`;
      const access = evaluateResidentCeoTier0Access(profile, {
        channel: tier0Input.channel,
        actorPersonId: tier0Input.actorPersonId,
        actionKind: tier0Input.action.actionKind,
        targetPersonId:
          tier0Input.action.actionKind === "peer_ask"
            ? tier0Input.action.toPersonId
            : (tier0Input.targetPersonId ?? null),
        triggerPeerRequestId: tier0Input.triggerPeerRequestId ?? null,
        targetPeerRequestId: tier0Input.action.actionKind === "peer_reply" ? tier0Input.action.requestId : null,
      });
      if (!access.allowed) {
        const deniedAudit = buildAuditEntry({
          wakeId: tier0Input.wakeId,
          channel: tier0Input.channel,
          tier: "tier0",
          actionKind: tier0Input.action.actionKind,
          outcome: "denied",
          approvalMode: null,
          actorPersonId: tier0Input.actorPersonId,
          targetRef,
          resultRef: null,
          proposalId: null,
          errorCode: access.code,
          detail: access.reason,
        });
        await commitProfileMutation(principalPersonId, repoId, (current) =>
          appendResidentCeoActionAudit(current, deniedAudit),
        );
        return {
          tier: "tier0",
          actionKind: tier0Input.action.actionKind,
          outcome: "denied",
          approvalMode: null,
          targetRef,
          resultRef: null,
          proposalId: null,
          errorCode: access.code,
          detail: access.reason,
        };
      }
      const delegation = requiredDelegation();
      const idempotencyKey = `resident-ceo-tier0-${tier0Input.wakeId}-${input.createId().replaceAll("-", "").slice(0, 12)}`;
      const [settled] = await Promise.allSettled([
        (async () => {
          if (tier0Input.action.actionKind === "peer_ask") {
            if (!delegation.peerAsk)
              throw codedError("resident_ceo_delegation_unavailable", "Tier 0 peerAsk executor is unavailable.");
            const res = await delegation.peerAsk({
              toPersonId: tier0Input.action.toPersonId,
              requestKind: tier0Input.action.requestKind ?? null,
              summary: tier0Input.action.summary,
              claim: tier0Input.action.claim ?? null,
              requestedAction: tier0Input.action.requestedAction ?? null,
              workId: tier0Input.action.workId ?? null,
              anchorRef: tier0Input.action.anchorRef ?? null,
              idempotencyKey,
            });
            return {
              resultRef: `peer/${res.requestId}`,
              requestId: res.requestId,
              runtimeSessionId: null as string | null,
              detail: `Sent PeerRequest ${res.requestId} to ${tier0Input.action.toPersonId}.`,
            };
          }
          if (tier0Input.action.actionKind === "peer_reply") {
            if (!delegation.peerReply)
              throw codedError("resident_ceo_delegation_unavailable", "Tier 0 peerReply executor is unavailable.");
            const res = await delegation.peerReply({
              requestId: tier0Input.action.requestId,
              claim: tier0Input.action.claim ?? null,
              requestedAction: tier0Input.action.requestedAction ?? null,
              outcome: tier0Input.action.outcome ?? "answered",
              reason: tier0Input.action.reason ?? null,
              verification: tier0Input.action.verification ?? null,
              idempotencyKey,
            });
            return {
              resultRef: `peer/${res.requestId}`,
              requestId: res.requestId,
              runtimeSessionId: null as string | null,
              detail: `Replied to PeerRequest ${res.requestId} (${res.outcome}).`,
            };
          }
          if (!delegation.runtimeSteer)
            throw codedError("resident_ceo_delegation_unavailable", "Tier 0 runtimeSteer executor is unavailable.");
          const res = await delegation.runtimeSteer({
            runtimeSessionId: tier0Input.action.runtimeSessionId ?? null,
            dispatchId: tier0Input.action.dispatchId ?? null,
            prompt: tier0Input.action.prompt,
            idempotencyKey,
          });
          return {
            resultRef: res.dispatchId ? `dispatch/${res.dispatchId}` : `session/${res.runtimeSessionId}`,
            requestId: null as string | null,
            runtimeSessionId: res.runtimeSessionId || null,
            detail: `Steered runtime ${res.runtimeSessionId || res.dispatchId} (op=${res.opId}).`,
          };
        })(),
      ]);
      if (settled.status === "rejected") {
        const errCode = errorCodeOf(settled.reason, "resident_ceo_tier0_failed");
        const errMessage = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
        const failedAudit = buildAuditEntry({
          wakeId: tier0Input.wakeId,
          channel: tier0Input.channel,
          tier: "tier0",
          actionKind: tier0Input.action.actionKind,
          outcome: "failed",
          approvalMode: access.approvalMode,
          actorPersonId: tier0Input.actorPersonId,
          targetRef,
          resultRef: null,
          proposalId: null,
          errorCode: errCode,
          detail: errMessage,
        });
        await commitProfileMutation(principalPersonId, repoId, (current) =>
          appendResidentCeoActionAudit(current, failedAudit),
        );
        return {
          tier: "tier0",
          actionKind: tier0Input.action.actionKind,
          outcome: "failed",
          approvalMode: access.approvalMode,
          targetRef,
          resultRef: null,
          proposalId: null,
          errorCode: errCode,
          detail: errMessage,
        };
      }
      const successAudit = buildAuditEntry({
        wakeId: tier0Input.wakeId,
        channel: tier0Input.channel,
        tier: "tier0",
        actionKind: tier0Input.action.actionKind,
        outcome: "executed",
        approvalMode: access.approvalMode,
        actorPersonId: tier0Input.actorPersonId,
        targetRef,
        resultRef: settled.value.resultRef,
        proposalId: null,
        errorCode: null,
        detail: settled.value.detail,
      });
      await commitProfileMutation(principalPersonId, repoId, (current) =>
        appendResidentCeoActionAudit(current, successAudit),
      );
      return {
        tier: "tier0",
        actionKind: tier0Input.action.actionKind,
        outcome: "executed",
        approvalMode: access.approvalMode,
        targetRef,
        resultRef: settled.value.resultRef,
        proposalId: null,
        requestId: settled.value.requestId,
        runtimeSessionId: settled.value.runtimeSessionId,
        errorCode: null,
        detail: settled.value.detail,
      };
    },
    recordTier2Rejection: async (
      principalPersonId: string,
      rejection: {
        readonly wakeId: string;
        readonly channel: ResidentCeoWakeCause;
        readonly actorPersonId: string;
        readonly rawAction: string;
        readonly rationale: string;
      },
      repoId?: string,
    ): Promise<ResidentCeoActionReceipt> => {
      const detail = `Tier 2 action "${rejection.rawAction}" was rejected by policy. Do not wait for approval in this execution; report the blocked action to the task owner.`;
      const audit = buildAuditEntry({
        wakeId: rejection.wakeId,
        channel: rejection.channel,
        tier: "tier2",
        actionKind: rejection.rawAction,
        outcome: "denied",
        approvalMode: null,
        actorPersonId: rejection.actorPersonId,
        targetRef: null,
        resultRef: null,
        proposalId: null,
        errorCode: "resident_ceo_tier2_forbidden",
        detail,
      });
      await commitProfileMutation(principalPersonId, repoId, (current) => appendResidentCeoActionAudit(current, audit));
      return {
        tier: "tier2",
        actionKind: rejection.rawAction,
        outcome: "denied",
        approvalMode: null,
        targetRef: null,
        resultRef: null,
        proposalId: null,
        errorCode: "resident_ceo_tier2_forbidden",
        detail,
      };
    },
    recordDeniedAction: async (
      principalPersonId: string,
      denied: {
        readonly wakeId: string;
        readonly channel: ResidentCeoWakeCause;
        readonly tier: ResidentCeoActionTier;
        readonly actionKind: string;
        readonly actorPersonId: string;
        readonly errorCode: string;
        readonly detail: string;
        readonly targetRef?: string | null;
      },
      repoId?: string,
    ): Promise<ResidentCeoActionReceipt> => {
      const audit = buildAuditEntry({
        wakeId: denied.wakeId,
        channel: denied.channel,
        tier: denied.tier,
        actionKind: denied.actionKind,
        outcome: "denied",
        approvalMode: null,
        actorPersonId: denied.actorPersonId,
        targetRef: denied.targetRef ?? null,
        resultRef: null,
        proposalId: null,
        errorCode: denied.errorCode,
        detail: denied.detail,
      });
      await commitProfileMutation(principalPersonId, repoId, (current) => appendResidentCeoActionAudit(current, audit));
      return {
        tier: denied.tier,
        actionKind: denied.actionKind,
        outcome: "denied",
        approvalMode: null,
        targetRef: denied.targetRef ?? null,
        resultRef: null,
        proposalId: null,
        errorCode: denied.errorCode,
        detail: denied.detail,
      };
    },
    recordProposal: async (
      principalPersonId: string,
      draft: ResidentCeoProposalDraft,
      repoId?: string,
    ): Promise<{
      readonly profile: ResidentCeoProfile;
      readonly proposal: ResidentCeoDelegationProposal;
      readonly autoApproved: boolean;
      readonly errorCode?: string | null;
    }> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      assertResidentCeoExecutionAllowed(profile, "recording delegation proposals");
      const actionKind = draft.actionKind ?? "promote_and_dispatch";
      if (!isResidentCeoTier1ActionKind(actionKind)) {
        throw new ResidentCeoProfileError(
          "resident_ceo_tier2_forbidden",
          `Resident CEO refused forbidden action kind: ${String(actionKind)}.`,
        );
      }
      const existing = (profile.proposals ?? []).find((entry) => entry.peerRequestId === draft.peerRequestId);
      if (existing) return { profile, proposal: existing, autoApproved: false };
      const createdAt = input.now();
      const proposalId = `prop_${input.createId().replaceAll("-", "").slice(0, 16)}`;
      const sourceChannel = draft.sourceChannel ?? "peer-request";
      const root = assertResidentCeoWakeActive(profile, draft.wakeId);
      const proposal: ResidentCeoDelegationProposal = {
        ...(root && {
          delegationId: root.delegationId,
          rootDelegationVersion: root.rootDelegationVersion,
          caller: root.caller,
        }),
        proposalId,
        peerRequestId: draft.peerRequestId,
        fromPersonId: draft.fromPersonId,
        summary: draft.summary,
        ...(draft.actionKind !== undefined ? { actionKind: draft.actionKind } : {}),
        ...(draft.sourceChannel !== undefined ? { sourceChannel: draft.sourceChannel } : {}),
        ...(draft.targetTaskId !== undefined ? { targetTaskId: draft.targetTaskId } : {}),
        ...(draft.cleanupMode !== undefined ? { cleanupMode: draft.cleanupMode } : {}),
        ...(draft.planContent !== undefined ? { planContent: draft.planContent } : {}),
        proposedTitle: draft.proposedTitle,
        proposedWorkId: draft.proposedWorkId,
        proposedAgentId: draft.proposedAgentId,
        proposedTargetNodeId: draft.proposedTargetNodeId ?? null,
        proposedSupersedesTaskId: draft.proposedSupersedesTaskId ?? null,
        proposedPrompt: draft.proposedPrompt,
        rationale: draft.rationale,
        wakeId: draft.wakeId,
        status: "pending_approval",
        approvalMode: null,
        createdAt,
        decidedAt: null,
        decidedByPersonId: null,
        promotedTaskId: null,
        supersededTaskId: null,
        supersedeError: null,
        dispatchedTargetNodeId: null,
        dispatchRuntimeSessionId: null,
        dispatchError: null,
        rejectionReason: null,
        gateVerdict: null,
        terminalOutcome: null,
      };
      const saved = await commitProfileMutation(principalPersonId, repoId, (current) =>
        upsertResidentCeoProposal(current, proposal, createdAt),
      );
      const settleAutoApproval = async (
        approvalMode: "owner-direct" | "allowlist-auto" | "decider-auto",
        workId: string | null,
        fallbackErrorCode: string,
      ) => {
        const [executed] = await Promise.allSettled([
          approveProposal(
            principalPersonId,
            {
              proposalId,
              ...(workId ? { workId } : {}),
              approvalMode,
            },
            repoId,
          ),
        ]);
        if (executed.status === "fulfilled") {
          return { ...executed.value, autoApproved: true };
        }
        const errCode = errorCodeOf(executed.reason, fallbackErrorCode);
        const errMessage = executed.reason instanceof Error ? executed.reason.message : String(executed.reason);
        const failedAt = input.now();
        const failedProfile = await commitProfileMutation(principalPersonId, repoId, (current) =>
          transitionResidentCeoProposal(current, proposalId, {
            status: "failed",
            decidedAt: failedAt,
            decidedByPersonId: principalPersonId,
            dispatchError: errMessage,
          }),
        );
        return {
          profile: failedProfile,
          proposal: findResidentCeoProposal(failedProfile, proposalId),
          autoApproved: false,
          errorCode: errCode,
        };
      };
      // Track A: Principal local human-chat -> owner-direct auto execution for Tier 1 actions
      if (sourceChannel === "human-chat") {
        const ownerDirect = evaluateResidentCeoOwnerDirectApproval(saved, proposal);
        if (ownerDirect.autoApprove && input.delegation) {
          return settleAutoApproval("owner-direct", ownerDirect.workId, "resident_ceo_owner_direct_failed");
        }
        return { profile: saved, proposal, autoApproved: false };
      }
      // Track B: External peer-request -> allowlist-auto + Phase 3 Decider Gate
      const gate = effectiveResidentCeoApprovalGate(saved);
      if (gate.mode === "off") {
        const auto = evaluateResidentCeoAutoApproval(saved, proposal);
        if (auto.autoApprove && input.delegation) {
          return settleAutoApproval("allowlist-auto", auto.workId, "resident_ceo_allowlist_auto_failed");
        }
        return { profile: saved, proposal, autoApproved: false };
      }
      if (gate.mode === "secondary-guard" && !residentCeoDelegationAllowlist(saved).includes(proposal.fromPersonId)) {
        return { profile: saved, proposal, autoApproved: false };
      }
      const precheck = checkResidentCeoGatePreconditions(saved, proposal);
      let observation: ResidentCeoGateObservation;
      if (!precheck.ok) {
        observation = {
          selected: null,
          distribution: null,
          providerId: gate.providerId,
          model: null,
          evaluatedAt: input.now(),
          errorReason: null,
        };
      } else if (!input.delegation) {
        observation = {
          selected: null,
          distribution: null,
          providerId: gate.providerId,
          model: null,
          evaluatedAt: input.now(),
          errorReason: "delegation_unavailable",
        };
      } else if (!input.approvalGate) {
        observation = {
          selected: null,
          distribution: null,
          providerId: gate.providerId,
          model: null,
          evaluatedAt: input.now(),
          errorReason: "approval_gate_unavailable",
        };
      } else {
        const [evaluated] = await Promise.allSettled([
          input.approvalGate.evaluate({
            profile: saved,
            proposal,
            mode: gate.mode,
            providerId: gate.providerId,
            minConfidence: gate.minConfidence,
          }),
        ]);
        if (evaluated.status === "fulfilled") {
          observation = evaluated.value;
        } else {
          const reason = evaluated.reason;
          const code =
            reason !== null && typeof reason === "object" && "code" in reason && typeof reason.code === "string"
              ? reason.code
              : null;
          const message = reason instanceof Error ? reason.message : String(reason);
          observation = {
            selected: null,
            distribution: null,
            providerId: gate.providerId,
            model: null,
            evaluatedAt: input.now(),
            errorReason: code ? `${code}: ${message}` : `gate_error: ${message}`,
          };
        }
      }
      const evaluation = evaluateResidentCeoGateDecision({
        profile: saved,
        proposal,
        observation,
      });
      const withVerdict = await commitProfileMutation(principalPersonId, repoId, (current) =>
        recordResidentCeoProposalGateVerdict(current, proposalId, evaluation.verdict),
      );
      if (!evaluation.allowAutoPromote) {
        return {
          profile: withVerdict,
          proposal: findResidentCeoProposal(withVerdict, proposalId),
          autoApproved: false,
        };
      }
      return settleAutoApproval("decider-auto", evaluation.workId, "resident_ceo_decider_auto_failed");
    },
    approveProposal: async (person: string, approval: ResidentCeoApproveProposalInput, repo?: string) => {
      const profile = await requiredProfile(person, repo);
      const proposal = profile.proposals?.find((entry) => entry.proposalId === approval.proposalId);
      const approve = () => approveProposal(person, approval, repo);
      return proposal?.delegationId
        ? lifecycle.withDelegationEffect(person, repo, proposal.wakeId, approve)
        : approve();
    },
    rejectProposal: async (
      principalPersonId: string,
      rejectInput: { readonly proposalId: string; readonly reason: string },
      repoId?: string,
    ): Promise<{ readonly profile: ResidentCeoProfile; readonly proposal: ResidentCeoDelegationProposal }> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      assertResidentCeoExecutionAllowed(profile, "rejecting delegation proposals");
      const reason = rejectInput.reason.trim();
      if (reason.length === 0) throw codedError("invalid_field", "Rejection reason (--reason) is required.");
      const delegation = requiredDelegation();
      const proposal = findResidentCeoProposal(profile, rejectInput.proposalId);
      if (proposal.status !== "pending_approval") {
        throw new ResidentCeoProfileError(
          "resident_ceo_proposal_transition_invalid",
          `Proposal ${proposal.proposalId} is already ${proposal.status}.`,
        );
      }
      // An ha_command proposal already acknowledged its trigger; its synthetic id names no PeerRequest.
      if (
        effectiveResidentCeoProposalSourceChannel(proposal) === "peer-request" &&
        effectiveResidentCeoProposalActionKind(proposal) !== "ha_command"
      ) {
        await delegation.rejectPeerRequest({
          peerRequestId: proposal.peerRequestId,
          reason,
          idempotencyKey: `resident-ceo-reject-${proposal.proposalId}`,
        });
      }
      const decidedAt = input.now();
      const saved = await commitProfileMutation(principalPersonId, repoId, (current) =>
        transitionResidentCeoProposal(current, proposal.proposalId, {
          status: "rejected",
          decidedAt,
          decidedByPersonId: principalPersonId,
          rejectionReason: reason,
        }),
      );
      return { profile: saved, proposal: findResidentCeoProposal(saved, proposal.proposalId) };
    },
    reportPromotedTaskOutcome: async (
      principalPersonId: string,
      outcomeInput: {
        readonly proposalId: string;
        readonly taskStatus: ResidentCeoPromotedTaskTerminalState;
        readonly summary: string;
        readonly deliveryCommitSha?: string | null;
        readonly executionId?: string | null;
      },
      repoId?: string,
    ): Promise<{
      readonly profile: ResidentCeoProfile;
      readonly proposal: ResidentCeoDelegationProposal;
      readonly reported: boolean;
    }> => {
      const profile = await requiredProfile(principalPersonId, repoId);
      const proposal = findResidentCeoProposal(profile, outcomeInput.proposalId);
      if (proposal.status !== "promoted" || proposal.promotedTaskId === null || proposal.terminalOutcome !== null)
        return { profile, proposal, reported: false };
      const shouldReportToPeer =
        effectiveResidentCeoProposalSourceChannel(proposal) === "peer-request" &&
        effectiveResidentCeoProposalActionKind(proposal) === "promote_and_dispatch";
      if (shouldReportToPeer) {
        const delegation = requiredDelegation();
        await delegation.reportTerminalOutcome({
          peerRequestId: proposal.peerRequestId,
          promotedTaskId: proposal.promotedTaskId,
          taskStatus: outcomeInput.taskStatus,
          summary: outcomeInput.summary,
          idempotencyKey: `resident-ceo-outcome-${proposal.proposalId}-${outcomeInput.taskStatus}`,
        });
      }
      const reportedAt = input.now();
      const saved = await commitProfileMutation(principalPersonId, repoId, (current) =>
        recordResidentCeoProposalTerminalOutcome(current, proposal.proposalId, {
          taskStatus: outcomeInput.taskStatus,
          summary: outcomeInput.summary,
          reportedAt,
          deliveryCommitSha: outcomeInput.deliveryCommitSha ?? null,
          executionId: outcomeInput.executionId ?? null,
        }),
      );
      return {
        profile: saved,
        proposal: findResidentCeoProposal(saved, proposal.proposalId),
        reported: shouldReportToPeer,
      };
    },
  };
}
