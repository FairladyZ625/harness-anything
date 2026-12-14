import {
  appendResidentCeoActionAudit,
  assertResidentCeoWakeActive,
  effectiveResidentCeoApprovalGate,
  effectiveResidentCeoExecutionPolicy,
  effectiveResidentCeoSenderTrust,
  evaluateResidentCeoHaCommandAuthorization,
  evaluateResidentCeoHaCommandGateDecision,
  findResidentCeoProposal,
  recordResidentCeoProposalGateVerdict,
  transitionResidentCeoProposal,
  upsertResidentCeoProposal,
  type ResidentCeoActionAuditEntry,
  type ResidentCeoActionAuditOutcome,
  type ResidentCeoApprovalGateMode,
  type ResidentCeoApprovalMode,
  type ResidentCeoDelegationProposal,
  type ResidentCeoEffectiveTrust,
  type ResidentCeoGateObservation,
  type ResidentCeoHaCommandOwnership,
  type ResidentCeoHaCommandRiskTier,
  type ResidentCeoProfile,
  type ResidentCeoWakeCause,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";

/** What the daemon broker learned about one command before any trust is applied. */
export interface ResidentCeoHaCommandPreparation {
  readonly known: boolean;
  readonly internal: boolean;
  readonly routable: boolean;
  readonly riskTier: ResidentCeoHaCommandRiskTier | null;
  readonly argErrors: readonly string[];
  readonly ownership: ResidentCeoHaCommandOwnership;
  readonly targetRef: string | null;
}

export interface ResidentCeoHaCommandExecution {
  readonly resultRef: string | null;
  readonly spawned?: boolean;
  readonly detail: string;
  readonly taskId?: string | null;
  readonly runtimeSessionId?: string | null;
}

/** Daemon-side catalog lookup, ownership resolution and routed execution under the principal's auth. */
export interface ResidentCeoHaCommandPort {
  readonly prepare: (input: {
    readonly command: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly principalPersonId: string;
  }) => Promise<ResidentCeoHaCommandPreparation>;
  readonly execute: (input: {
    readonly command: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly idempotencyKey: string;
  }) => Promise<ResidentCeoHaCommandExecution>;
}

export interface ResidentCeoHaCommandInput {
  readonly wakeId: string;
  readonly channel: ResidentCeoWakeCause;
  readonly actorPersonId: string;
  readonly triggerPeerRequestId?: string | null;
  readonly sequence: number;
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly rationale: string;
  readonly summary: string;
}

export interface ResidentCeoHaCommandReceipt {
  readonly tier: "ha_command";
  readonly actionKind: string;
  readonly riskTier?: ResidentCeoHaCommandRiskTier | null;
  readonly outcome: ResidentCeoActionAuditOutcome;
  readonly approvalMode: ResidentCeoApprovalMode | null;
  readonly targetRef: string | null;
  readonly resultRef: string | null;
  readonly proposalId: string | null;
  readonly taskId?: string | null;
  readonly runtimeSessionId?: string | null;
  readonly errorCode: string | null;
  readonly detail: string;
}

interface ResidentCeoHaCommandFlowDeps {
  readonly recordChild: (person: string, repo: string | undefined, wakeId: string, session: string) => Promise<void>;
  readonly now: () => string;
  readonly createId: () => string;
  readonly port: () => ResidentCeoHaCommandPort | null;
  readonly approvalGate?: {
    readonly evaluate: (input: {
      readonly profile: ResidentCeoProfile;
      readonly proposal: ResidentCeoDelegationProposal;
      readonly mode: Exclude<ResidentCeoApprovalGateMode, "off">;
      readonly providerId: string | null;
      readonly minConfidence: number;
    }) => Promise<ResidentCeoGateObservation>;
  };
  readonly requiredProfile: (principalPersonId: string, repoId?: string) => Promise<ResidentCeoProfile>;
  readonly commitProfileMutation: (
    principalPersonId: string,
    repoId: string | undefined,
    buildNext: (current: ResidentCeoProfile) => ResidentCeoProfile,
  ) => Promise<ResidentCeoProfile>;
  readonly buildAuditEntry: (
    entry: Omit<ResidentCeoActionAuditEntry, "auditId" | "recordedAt">,
  ) => ResidentCeoActionAuditEntry;
}

function codedError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

function errorCodeOf(error: unknown, fallback: string): string {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : fallback;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Pre-trust refusals: the command must exist, be public, routable and carry well-formed arguments. */
function preparationDenial(
  command: string,
  prep: ResidentCeoHaCommandPreparation,
): { readonly code: string; readonly reason: string } | null {
  if (!prep.known)
    return { code: "resident_ceo_ha_command_unknown", reason: `${command} is not a registered HA protocol command.` };
  if (prep.internal)
    return { code: "resident_ceo_ha_command_internal", reason: `${command} is runtime-internal and never brokered.` };
  if (prep.argErrors.length > 0)
    return { code: "resident_ceo_ha_command_invalid_args", reason: prep.argErrors.join("; ") };
  if (!prep.routable && prep.riskTier !== "host_admin_forbidden" && prep.riskTier !== null)
    return {
      code: "resident_ceo_ha_command_unroutable",
      reason: `${command} has no Resident CEO broker route; run it directly.`,
    };
  return null;
}

export function makeResidentCeoHaCommandFlow(deps: ResidentCeoHaCommandFlowDeps) {
  const audit = async (
    principalPersonId: string,
    repoId: string | undefined,
    entry: Omit<ResidentCeoActionAuditEntry, "auditId" | "recordedAt">,
  ): Promise<void> => {
    const built = deps.buildAuditEntry(entry);
    await deps.commitProfileMutation(principalPersonId, repoId, (current) =>
      appendResidentCeoActionAudit(current, built),
    );
  };

  const auditFields = (input: {
    readonly wakeId: string;
    readonly channel: ResidentCeoWakeCause;
    readonly actorPersonId: string;
    readonly command: string;
    readonly targetRef: string | null;
    readonly riskTier: ResidentCeoHaCommandRiskTier | null;
    readonly trust: ResidentCeoEffectiveTrust;
    readonly triggerPeerRequestId: string | null;
  }) => ({
    wakeId: input.wakeId,
    channel: input.channel,
    tier: "ha_command" as const,
    actionKind: "ha_command",
    actorPersonId: input.actorPersonId,
    targetRef: input.targetRef,
    commandKind: input.command,
    riskTier: input.riskTier,
    senderTrust: input.trust,
    triggerPeerRequestId: input.triggerPeerRequestId,
  });

  const runCommand = async (
    port: ResidentCeoHaCommandPort,
    command: string,
    args: Readonly<Record<string, unknown>>,
    idempotencyKey: string,
  ): Promise<
    | { readonly ok: true; readonly value: ResidentCeoHaCommandExecution }
    | { readonly ok: false; readonly code: string; readonly message: string }
  > => {
    const [settled] = await Promise.allSettled([port.execute({ command, args, idempotencyKey })]);
    return settled.status === "fulfilled"
      ? { ok: true, value: settled.value }
      : {
          ok: false,
          code: errorCodeOf(settled.reason, "resident_ceo_ha_command_failed"),
          message: errorMessageOf(settled.reason),
        };
  };

  const execute = async (
    principalPersonId: string,
    input: ResidentCeoHaCommandInput,
    repoId?: string,
  ): Promise<ResidentCeoHaCommandReceipt> => {
    const profile = await deps.requiredProfile(principalPersonId, repoId);
    const trust = effectiveResidentCeoSenderTrust(profile, input.actorPersonId);
    const triggerPeerRequestId = input.triggerPeerRequestId ?? null;
    const deny = async (
      code: string,
      reason: string,
      riskTier: ResidentCeoHaCommandRiskTier | null,
      targetRef: string | null,
    ): Promise<ResidentCeoHaCommandReceipt> => {
      await audit(principalPersonId, repoId, {
        ...auditFields({ ...input, targetRef, riskTier, trust, triggerPeerRequestId }),
        outcome: "denied",
        approvalMode: null,
        resultRef: null,
        proposalId: null,
        errorCode: code,
        detail: reason,
      });
      return {
        tier: "ha_command",
        actionKind: input.command,
        riskTier,
        outcome: "denied",
        approvalMode: null,
        targetRef,
        resultRef: null,
        proposalId: null,
        errorCode: code,
        detail: reason,
      };
    };
    const port = deps.port();
    if (port === null)
      return deny("resident_ceo_delegation_unavailable", "HA command broker is not available.", null, null);
    const [prepared] = await Promise.allSettled([
      port.prepare({ command: input.command, args: input.args, principalPersonId }),
    ]);
    if (prepared.status === "rejected")
      return deny(
        errorCodeOf(prepared.reason, "resident_ceo_ha_command_target_unresolved"),
        errorMessageOf(prepared.reason),
        null,
        null,
      );
    const prep = prepared.value;
    const preDenied = preparationDenial(input.command, prep);
    if (preDenied) return deny(preDenied.code, preDenied.reason, prep.riskTier, prep.targetRef);
    const gate = effectiveResidentCeoApprovalGate(profile);
    const authorization = evaluateResidentCeoHaCommandAuthorization({
      approvalGated: effectiveResidentCeoExecutionPolicy(profile) === "approval-gated",
      channel: input.channel,
      actorIsPrincipal: input.actorPersonId === profile.principalPersonId,
      trust,
      riskTier: prep.riskTier,
      ownership: prep.ownership,
      gateMode: gate.mode,
    });
    if (authorization.decision === "deny")
      return deny(authorization.code, authorization.reason, prep.riskTier, prep.targetRef);
    const idempotencyKey = `resident-ceo-ha-${input.wakeId}-${input.sequence}`;
    if (authorization.decision === "execute") {
      assertResidentCeoWakeActive(await deps.requiredProfile(principalPersonId, repoId), input.wakeId);
      const ran = await runCommand(port, input.command, input.args, idempotencyKey);
      if (ran.ok && ran.value.spawned && ran.value.runtimeSessionId)
        await deps.recordChild(principalPersonId, repoId, input.wakeId, ran.value.runtimeSessionId);
      await audit(principalPersonId, repoId, {
        ...auditFields({ ...input, targetRef: prep.targetRef, riskTier: prep.riskTier, trust, triggerPeerRequestId }),
        outcome: ran.ok ? "executed" : "failed",
        approvalMode: authorization.approvalMode,
        resultRef: ran.ok ? ran.value.resultRef : null,
        proposalId: null,
        errorCode: ran.ok ? null : ran.code,
        detail: ran.ok ? ran.value.detail : ran.message,
      });
      return {
        tier: "ha_command",
        actionKind: input.command,
        riskTier: prep.riskTier,
        outcome: ran.ok ? "executed" : "failed",
        approvalMode: authorization.approvalMode,
        targetRef: prep.targetRef,
        resultRef: ran.ok ? ran.value.resultRef : null,
        proposalId: null,
        taskId: ran.ok ? (ran.value.taskId ?? null) : null,
        runtimeSessionId: ran.ok ? (ran.value.runtimeSessionId ?? null) : null,
        errorCode: ran.ok ? null : ran.code,
        detail: ran.ok ? ran.value.detail : ran.message,
      };
    }
    const createdAt = deps.now();
    const proposalId = `prop_${deps.createId().replaceAll("-", "").slice(0, 16)}`;
    const peerRequestId = `${triggerPeerRequestId ?? `${input.channel}:${input.wakeId}`}:ha:${input.sequence}`;
    const proposal: ResidentCeoDelegationProposal = {
      proposalId,
      peerRequestId,
      fromPersonId: input.actorPersonId,
      summary: input.summary,
      actionKind: "ha_command",
      sourceChannel: input.channel === "heartbeat" ? "peer-request" : input.channel,
      targetTaskId: null,
      haCommand: {
        command: input.command,
        args: input.args,
        riskTier: prep.riskTier,
        senderTrust: trust,
        targetRef: prep.targetRef,
        triggerPeerRequestId,
      },
      proposedTitle: `${input.command}${prep.targetRef ? ` ${prep.targetRef}` : ""}`,
      proposedWorkId: null,
      proposedAgentId: null,
      proposedTargetNodeId: null,
      proposedSupersedesTaskId: null,
      proposedPrompt: null,
      rationale: input.rationale,
      wakeId: input.wakeId,
      status: "pending_approval",
      approvalMode: null,
      createdAt,
      decidedAt: null,
      decidedByPersonId: null,
      promotedTaskId: null,
      dispatchRuntimeSessionId: null,
      dispatchError: null,
      rejectionReason: null,
      gateVerdict: null,
      terminalOutcome: null,
    };
    let saved = await deps.commitProfileMutation(principalPersonId, repoId, (current) =>
      upsertResidentCeoProposal(current, proposal, createdAt),
    );
    const proposedReceipt = (detail: string): ResidentCeoHaCommandReceipt => ({
      tier: "ha_command",
      actionKind: input.command,
      riskTier: prep.riskTier,
      outcome: "proposed",
      approvalMode: null,
      targetRef: prep.targetRef,
      resultRef: null,
      proposalId,
      errorCode: null,
      detail,
    });
    if (authorization.decision === "propose") {
      await audit(principalPersonId, repoId, {
        ...auditFields({ ...input, targetRef: prep.targetRef, riskTier: prep.riskTier, trust, triggerPeerRequestId }),
        outcome: "proposed",
        approvalMode: null,
        resultRef: null,
        proposalId,
        errorCode: null,
        detail: `pending owner approval (${authorization.reason})`,
      });
      return proposedReceipt(`${input.command} is pending owner approval (${authorization.reason}).`);
    }
    const observation = await evaluateGate(saved, findResidentCeoProposal(saved, proposalId));
    const evaluation = evaluateResidentCeoHaCommandGateDecision({ profile: saved, observation });
    saved = await deps.commitProfileMutation(principalPersonId, repoId, (current) =>
      recordResidentCeoProposalGateVerdict(current, proposalId, evaluation.verdict),
    );
    if (!evaluation.allowAutoPromote) {
      await audit(principalPersonId, repoId, {
        ...auditFields({ ...input, targetRef: prep.targetRef, riskTier: prep.riskTier, trust, triggerPeerRequestId }),
        outcome: "proposed",
        approvalMode: null,
        resultRef: null,
        proposalId,
        errorCode: null,
        detail: `decision gate held for owner approval (${evaluation.verdict.fallbackReason ?? "not_approved"})`,
      });
      return proposedReceipt(
        `${input.command} held by the decision gate for owner approval (${evaluation.verdict.fallbackReason ?? "not_approved"}).`,
      );
    }
    const settled = await settleProposal(
      principalPersonId,
      findResidentCeoProposal(saved, proposalId),
      "decider-auto",
      {
        decidedByPersonId: principalPersonId,
        port,
        repoId,
      },
    );
    return settled.receipt;
  };

  const evaluateGate = async (
    profile: ResidentCeoProfile,
    proposal: ResidentCeoDelegationProposal,
  ): Promise<ResidentCeoGateObservation> => {
    const gate = effectiveResidentCeoApprovalGate(profile);
    const unavailable = (errorReason: string): ResidentCeoGateObservation => ({
      selected: null,
      distribution: null,
      providerId: gate.providerId,
      model: null,
      evaluatedAt: deps.now(),
      errorReason,
    });
    if (gate.mode === "off") return unavailable("gate_mode_off");
    if (!deps.approvalGate) return unavailable("approval_gate_unavailable");
    const [evaluated] = await Promise.allSettled([
      deps.approvalGate.evaluate({
        profile,
        proposal,
        mode: gate.mode,
        providerId: gate.providerId,
        minConfidence: gate.minConfidence,
      }),
    ]);
    if (evaluated.status === "fulfilled") return evaluated.value;
    const code = errorCodeOf(evaluated.reason, "gate_error");
    return unavailable(`${code}: ${errorMessageOf(evaluated.reason)}`);
  };

  /** Executes a pending `ha_command` proposal (owner approval or gate approval) and settles it. */
  const settleProposal = async (
    principalPersonId: string,
    proposal: ResidentCeoDelegationProposal,
    approvalMode: ResidentCeoApprovalMode,
    options: {
      readonly decidedByPersonId: string;
      readonly port?: ResidentCeoHaCommandPort;
      readonly repoId: string | undefined;
    },
  ): Promise<{
    readonly profile: ResidentCeoProfile;
    readonly proposal: ResidentCeoDelegationProposal;
    readonly receipt: ResidentCeoHaCommandReceipt;
  }> => {
    const haCommand = proposal.haCommand;
    if (!haCommand) throw codedError("invalid_field", `Proposal ${proposal.proposalId} carries no HA command.`);
    const port = options.port ?? deps.port();
    if (port === null) throw codedError("resident_ceo_delegation_unavailable", "HA command broker is not available.");
    const fields = auditFields({
      wakeId: proposal.wakeId,
      channel: proposal.sourceChannel ?? "peer-request",
      actorPersonId: proposal.fromPersonId,
      command: haCommand.command,
      targetRef: haCommand.targetRef,
      riskTier: haCommand.riskTier,
      trust: haCommand.senderTrust,
      triggerPeerRequestId: haCommand.triggerPeerRequestId,
    });
    // Ownership and tier are re-judged at execution time: a lease may have moved since proposal.
    const prep = await port.prepare({ command: haCommand.command, args: haCommand.args, principalPersonId });
    const preDenied = preparationDenial(haCommand.command, prep);
    const blocked =
      preDenied ??
      (prep.riskTier === null
        ? { code: "resident_ceo_ha_command_unclassified", reason: `${haCommand.command} has no declared risk tier.` }
        : prep.riskTier === "host_admin_forbidden"
          ? { code: "resident_ceo_ha_command_forbidden", reason: `${haCommand.command} is host-admin only.` }
          : prep.ownership === "foreign"
            ? { code: "resident_ceo_foreign_lease_blocked", reason: "Target now holds another principal's lease." }
            : prep.ownership === "unresolved"
              ? { code: "resident_ceo_ha_command_target_unresolved", reason: "Target ownership is unresolved." }
              : null);
    const decidedAt = deps.now();
    assertResidentCeoWakeActive(await deps.requiredProfile(principalPersonId, options.repoId), proposal.wakeId);
    const ran = blocked
      ? ({ ok: false, code: blocked.code, message: blocked.reason } as const)
      : await runCommand(port, haCommand.command, haCommand.args, `resident-ceo-ha-${proposal.proposalId}`);
    if (ran.ok && ran.value.spawned && ran.value.runtimeSessionId)
      await deps.recordChild(principalPersonId, options.repoId, proposal.wakeId, ran.value.runtimeSessionId);
    const built = deps.buildAuditEntry({
      ...fields,
      outcome: ran.ok ? "executed" : blocked ? "denied" : "failed",
      approvalMode,
      resultRef: ran.ok ? ran.value.resultRef : null,
      proposalId: proposal.proposalId,
      errorCode: ran.ok ? null : ran.code,
      detail: ran.ok ? ran.value.detail : ran.message,
    });
    const saved = await deps.commitProfileMutation(principalPersonId, options.repoId, (current) => {
      const transitioned = ran.ok
        ? transitionResidentCeoProposal(current, proposal.proposalId, {
            status: "promoted",
            approvalMode,
            decidedAt,
            decidedByPersonId: options.decidedByPersonId,
            promotedTaskId: ran.value.taskId ?? null,
            proposedWorkId: proposal.proposedWorkId,
            proposedTitle: proposal.proposedTitle,
            proposedAgentId: proposal.proposedAgentId,
            dispatchRuntimeSessionId: ran.value.runtimeSessionId ?? null,
            dispatchError: null,
          })
        : transitionResidentCeoProposal(current, proposal.proposalId, {
            status: "failed",
            decidedAt,
            decidedByPersonId: options.decidedByPersonId,
            dispatchError: `${ran.code}: ${ran.message}`,
          });
      const settledProposal = findResidentCeoProposal(transitioned, proposal.proposalId);
      return appendResidentCeoActionAudit(
        upsertResidentCeoProposal(
          transitioned,
          {
            ...settledProposal,
            haCommand: {
              ...haCommand,
              resultRef: ran.ok ? ran.value.resultRef : null,
              receiptOutcome: ran.ok ? "executed" : blocked ? "denied" : "failed",
            },
          },
          decidedAt,
        ),
        built,
      );
    });
    return {
      profile: saved,
      proposal: findResidentCeoProposal(saved, proposal.proposalId),
      receipt: {
        tier: "ha_command",
        actionKind: haCommand.command,
        riskTier: prep.riskTier,
        outcome: ran.ok ? "executed" : blocked ? "denied" : "failed",
        approvalMode,
        targetRef: haCommand.targetRef,
        resultRef: ran.ok ? ran.value.resultRef : null,
        proposalId: proposal.proposalId,
        taskId: ran.ok ? (ran.value.taskId ?? null) : null,
        runtimeSessionId: ran.ok ? (ran.value.runtimeSessionId ?? null) : null,
        errorCode: ran.ok ? null : ran.code,
        detail: ran.ok ? ran.value.detail : ran.message,
      },
    };
  };

  return { execute, settleProposal };
}
