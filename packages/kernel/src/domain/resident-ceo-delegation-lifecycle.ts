import type { ResidentCeoDelegationProposal, ResidentCeoProfile, ResidentCeoWakeReceipt } from "./resident-ceo.ts";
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

export interface ResidentCeoDelegationRecord {
  readonly delegationId: string;
  readonly rootDelegationVersion: number;
  readonly version: number;
  readonly idempotencyKey: string | null;
  readonly caller: ResidentCeoCaller;
  readonly status: ResidentCeoDelegationStatus;
  readonly wake: ResidentCeoWakeReceipt;
  readonly childRuntimeSessionIds: readonly string[];
  readonly delivery: {
    readonly delegationId: string;
    readonly rootDelegationVersion: number;
    readonly completedAt: string;
    readonly response: string;
    readonly runtimeSessionId: string | null;
    readonly proposalIds: readonly string[];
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

export function admitResidentCeoDelegation(profile: ResidentCeoProfile, record: ResidentCeoDelegationRecord) {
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
    const oldest = retained.findIndex(
      (entry) => entry.status !== "running" && entry.status !== "accepted" && !entry.launching && !entry.pendingEffects,
    );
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
  return updateResidentCeoDelegation(
    shared,
    {
      ...record,
      status,
      wake: { ...wake, detail: wake.detail?.slice(0, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS) ?? null },
      launching: wake.status === "running" && !wake.runtimeSessionId,
      delivery:
        status === "completed"
          ? {
              delegationId: record.delegationId,
              rootDelegationVersion: record.rootDelegationVersion,
              completedAt: wake.completedAt!,
              response: (response ?? "").slice(0, RESIDENT_CEO_MAX_HISTORY_RESPONSE_CHARS),
              runtimeSessionId: wake.runtimeSessionId,
              proposalIds: delegationProposals(profile, record).map((proposal) => proposal.proposalId),
            }
          : null,
    },
    next.updatedAt,
  );
}
