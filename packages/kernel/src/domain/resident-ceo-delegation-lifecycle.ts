import type { ResidentCeoDelegationProposal, ResidentCeoProfile, ResidentCeoWakeReceipt } from "./resident-ceo.ts";
import type { DispatchLifecycleSummary } from "./dispatch-lifecycle.ts";
import type { ResidentCeoPromotedTaskTerminalState } from "./resident-ceo.ts";
import {
  RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS,
  RESIDENT_CEO_MAX_HISTORY_RESPONSE_CHARS,
} from "./resident-ceo-history.ts";

export const RESIDENT_CEO_MAX_DELEGATIONS = 200;
export const residentCeoDelegationStatuses = ["accepted", "running", "completed", "failed", "cancelled"] as const;
export const residentCeoCallerKinds = ["external", "service", "agent", "human"] as const;
export type ResidentCeoDelegationStatus = (typeof residentCeoDelegationStatuses)[number];
export interface ResidentCeoCaller {
  readonly id: string;
  readonly kind: (typeof residentCeoCallerKinds)[number];
}
export interface ResidentCeoDelegationBinding {
  readonly delegationId?: string | null;
  readonly rootDelegationVersion?: number | null;
  readonly caller?: ResidentCeoCaller;
}

export interface ResidentCeoDelegationTaskDelivery {
  readonly proposalId: string;
  readonly taskId: string;
  readonly taskStatus: ResidentCeoPromotedTaskTerminalState;
  readonly summary: string;
  readonly completedAt: string;
  readonly deliveryCommitSha: string | null;
  readonly executionId?: string | null;
}

export interface ResidentCeoDelegationRecord {
  readonly delegationId: string;
  readonly rootDelegationVersion: number;
  readonly version: number;
  readonly idempotencyKey: string | null;
  readonly caller: ResidentCeoCaller;
  readonly status: ResidentCeoDelegationStatus;
  readonly wake: ResidentCeoWakeReceipt;
  readonly wakeResponse?: string | null;
  readonly childRuntimeSessionIds: readonly string[];
  readonly delivery: {
    readonly delegationId: string;
    readonly rootDelegationVersion: number;
    readonly completedAt: string;
    readonly response: string;
    readonly runtimeSessionId: string | null;
    readonly proposalIds: readonly string[];
    readonly taskDeliveries?: readonly ResidentCeoDelegationTaskDelivery[];
    readonly deliveryCommitSha?: string | null;
  } | null;
  readonly cancellationReason?: string;
  readonly launching?: boolean;
  readonly pendingEffects?: number;
}

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function requireResidentCeoDelegation(profile: ResidentCeoProfile, id: string) {
  const record = profile.delegations?.find((entry) => entry.delegationId === id);
  if (!record) throw failure("resident_ceo_delegation_not_found", "Unknown resident CEO delegation.");
  return record;
}

export function residentCeoDelegationForWake(profile: ResidentCeoProfile, wakeId: string) {
  return profile.delegations?.find((entry) => entry.wake.wakeId === wakeId);
}

export function assertResidentCeoWakeActive(profile: ResidentCeoProfile, wakeId: string) {
  const record = residentCeoDelegationForWake(profile, wakeId);
  if (record?.status === "cancelled")
    throw failure("resident_ceo_delegation_cancelled", "The delegation has been cancelled.");
  return record;
}

export function delegationProposals(profile: ResidentCeoProfile, record: ResidentCeoDelegationRecord) {
  return (profile.proposals ?? []).filter(
    (proposal) =>
      proposal.delegationId === record.delegationId && proposal.rootDelegationVersion === record.rootDelegationVersion,
  );
}

export function delegationHasOpenProposals(profile: ResidentCeoProfile, record: ResidentCeoDelegationRecord) {
  return delegationProposals(profile, record).some(
    (proposal) =>
      proposal.status === "pending_approval" ||
      (proposal.status === "promoted" && proposal.promotedTaskId !== null && proposal.terminalOutcome === null),
  );
}

export function isResidentCeoDelegationOpen(
  profile: ResidentCeoProfile,
  record: ResidentCeoDelegationRecord,
  activeRuntimeSessionIds?: ReadonlySet<string>,
) {
  if (
    record.status === "accepted" ||
    record.status === "running" ||
    Boolean(record.launching) ||
    (record.pendingEffects ?? 0) > 0 ||
    delegationHasOpenProposals(profile, record)
  )
    return true;
  return Boolean(
    activeRuntimeSessionIds &&
      ((record.wake.runtimeSessionId !== null && activeRuntimeSessionIds.has(record.wake.runtimeSessionId)) ||
        record.childRuntimeSessionIds.some((sessionId) => activeRuntimeSessionIds.has(sessionId))),
  );
}

/** Use the lifecycle receipt, never infer closure from a missing runtime or a legacy row. */
export function stalledResidentCeoDispatch<
  T extends {
    readonly startedAt: string;
    readonly lifecycle?: DispatchLifecycleSummary;
    readonly outcome: string | null;
    readonly status: string;
  },
>(rows: readonly T[]): T | null {
  let latest: T | undefined;
  for (const row of rows) {
    const policy = row.lifecycle?.policy;
    if (
      row.lifecycle?.status !== "ready" ||
      !policy?.groupSettled ||
      !policy.attemptSettled ||
      policy.processAlive ||
      policy.fallbackPending ||
      row.outcome === null ||
      row.status === "running"
    )
      return null;
    if (!latest || row.startedAt >= latest.startedAt) latest = row;
  }
  return latest && ["failed", "cancelled", "timed_out", "aborted", "error"].includes(latest.outcome ?? "")
    ? latest
    : null;
}

export function reconcileResidentCeoDelegation(
  profile: ResidentCeoProfile,
  delegationId: string,
  at: string,
): ResidentCeoProfile {
  const record = profile.delegations?.find((entry) => entry.delegationId === delegationId);
  if (!record || record.status === "cancelled" || record.wake.status === "running") return profile;
  if (record.wake.status !== "succeeded") return profile;
  const proposals = delegationProposals(profile, record);
  const failure = proposals.find(
    ({ terminalOutcome }) => terminalOutcome?.taskStatus === "blocked" || terminalOutcome?.taskStatus === "stalled",
  )?.terminalOutcome;
  if (!failure && delegationHasOpenProposals(profile, record)) {
    return updateResidentCeoDelegation(profile, { ...record, status: "running", delivery: null }, at);
  }
  const taskDeliveries = proposals.flatMap((proposal) =>
    proposal.status === "promoted" && proposal.promotedTaskId !== null && proposal.terminalOutcome !== null
      ? [
          {
            proposalId: proposal.proposalId,
            taskId: proposal.promotedTaskId,
            taskStatus: proposal.terminalOutcome.taskStatus,
            summary: proposal.terminalOutcome.summary,
            completedAt: proposal.terminalOutcome.reportedAt,
            deliveryCommitSha: proposal.terminalOutcome.deliveryCommitSha ?? null,
            ...(proposal.terminalOutcome.executionId === undefined
              ? {}
              : { executionId: proposal.terminalOutcome.executionId }),
          },
        ]
      : [],
  );
  const latestCommit =
    taskDeliveries
      .filter((delivery) => delivery.deliveryCommitSha !== null)
      .sort((left, right) => right.completedAt.localeCompare(left.completedAt))[0]?.deliveryCommitSha ?? null;
  const times = [
    at,
    ...proposals.flatMap((proposal) =>
      proposal.terminalOutcome ? [proposal.terminalOutcome.reportedAt] : proposal.decidedAt ? [proposal.decidedAt] : [],
    ),
    ...(record.wake.completedAt ? [record.wake.completedAt] : []),
  ];
  const completedAt = times.sort().at(-1) ?? at;
  const nextRecord: ResidentCeoDelegationRecord = {
    ...record,
    status:
      failure || (proposals.length > 0 && proposals.every((proposal) => proposal.status === "failed"))
        ? "failed"
        : "completed",
    delivery: {
      delegationId: record.delegationId,
      rootDelegationVersion: record.rootDelegationVersion,
      completedAt,
      response: failure?.summary ?? record.wakeResponse ?? record.delivery?.response ?? "",
      runtimeSessionId: record.wake.runtimeSessionId,
      proposalIds: proposals.map((proposal) => proposal.proposalId),
      taskDeliveries,
      deliveryCommitSha: latestCommit,
    },
  };
  return updateResidentCeoDelegation(profile, nextRecord, at);
}

export function bindResidentCeoProposal(profile: ResidentCeoProfile, proposal: ResidentCeoDelegationProposal) {
  const record = assertResidentCeoWakeActive(profile, proposal.wakeId);
  return record
    ? {
        ...proposal,
        delegationId: record.delegationId,
        rootDelegationVersion: record.rootDelegationVersion,
        caller: record.caller,
      }
    : proposal;
}

export function admitResidentCeoDelegation(
  profile: ResidentCeoProfile,
  record: ResidentCeoDelegationRecord,
  activeRuntimeSessionIds?: ReadonlySet<string>,
) {
  const records = profile.delegations ?? [];
  if (record.idempotencyKey !== null) {
    const prior = records.find((entry) => entry.idempotencyKey === record.idempotencyKey);
    if (prior) {
      if (
        prior.caller.id !== record.caller.id ||
        prior.caller.kind !== record.caller.kind ||
        prior.wake.cause !== record.wake.cause
      )
        throw failure("resident_ceo_idempotency_conflict", "The key belongs to a different caller.");
      return profile;
    }
  }
  if (profile.status !== "running") throw new Error("Resident CEO is stopped.");
  if (record.wake.cause === "human-chat" && profile.lastWake?.status === "running")
    throw failure("resident_ceo_busy", "Resident CEO has a turn in progress.");
  const retained = [...records];
  if (retained.length >= RESIDENT_CEO_MAX_DELEGATIONS) {
    const oldest = retained.findIndex((entry) => !isResidentCeoDelegationOpen(profile, entry, activeRuntimeSessionIds));
    if (oldest < 0) throw failure("resident_ceo_busy", "All delegation slots are active.");
    retained.splice(oldest, 1);
  }
  return { ...profile, delegations: [...retained, record], updatedAt: record.wake.requestedAt };
}

export function updateResidentCeoDelegation(
  profile: ResidentCeoProfile,
  record: ResidentCeoDelegationRecord,
  at: string,
): ResidentCeoProfile {
  return {
    ...profile,
    updatedAt: at,
    delegations: profile.delegations?.map((entry) =>
      entry.delegationId === record.delegationId ? { ...record, version: entry.version + 1 } : entry,
    ),
  };
}

export function applyResidentCeoWake(
  profile: ResidentCeoProfile,
  next: ResidentCeoProfile,
  response?: string,
): ResidentCeoProfile {
  const wake = next.lastWake!;
  const record = residentCeoDelegationForWake(profile, wake.wakeId);
  if (!record) return next;
  const shared = wake.cause === "delegation" ? profile : next;
  if (record.status === "cancelled") {
    return updateResidentCeoDelegation(
      profile,
      {
        ...record,
        launching: false,
        wake: { ...record.wake, runtimeSessionId: wake.runtimeSessionId ?? record.wake.runtimeSessionId },
      },
      next.updatedAt,
    );
  }
  const status = wake.status === "succeeded" ? "completed" : wake.status;
  const updated = updateResidentCeoDelegation(
    shared,
    {
      ...record,
      status: wake.status === "succeeded" ? "running" : status,
      wakeResponse:
        wake.status === "succeeded"
          ? (response ?? "").slice(0, RESIDENT_CEO_MAX_HISTORY_RESPONSE_CHARS)
          : record.wakeResponse,
      wake: { ...wake, detail: wake.detail?.slice(0, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS) ?? null },
      launching: wake.status === "running" && !wake.runtimeSessionId,
      delivery: null,
    },
    next.updatedAt,
  );
  return wake.status === "succeeded"
    ? reconcileResidentCeoDelegation(updated, record.delegationId, next.updatedAt)
    : updated;
}
