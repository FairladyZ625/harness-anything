import { consumeKnownError } from "@harness-anything/kernel";
import {
  RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS,
  RESIDENT_CEO_MAX_DELEGATIONS,
  admitResidentCeoDelegation,
  assertResidentCeoWakeActive,
  delegationProposals,
  requireResidentCeoDelegation,
  isResidentCeoDelegationOpen,
  residentCeoCallerKinds,
  residentCeoDelegationStatuses,
  updateResidentCeoDelegation,
  type ResidentCeoCaller,
  type ResidentCeoDelegationRecord,
  type ResidentCeoProfile,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { ResidentCeoActionReceipt, ResidentCeoServiceInput, ResidentCeoWakeMetadata } from "./resident-ceo.ts";

type Mutation = (profile: ResidentCeoProfile) => ResidentCeoProfile;

interface LifecyclePorts extends ResidentCeoServiceInput {
  readonly requiredProfile: (person: string, repo?: string) => Promise<ResidentCeoProfile>;
  readonly commitProfileMutation: (
    person: string,
    repo: string | undefined,
    change: Mutation,
    preflight?: (current: ResidentCeoProfile) => Promise<void>,
  ) => Promise<ResidentCeoProfile>;
  readonly wake: (
    person: string,
    cause: "human-chat" | "delegation",
    prompt: string,
    peerId: undefined,
    repo: string | undefined,
    metadata: ResidentCeoWakeMetadata,
  ) => Promise<{
    readonly profile: ResidentCeoProfile;
    readonly response: string | null;
    readonly actionReceipts?: readonly ResidentCeoActionReceipt[];
  }>;
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "invalid_field" });
}

function field(value: unknown, name: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 256) invalid("Invalid " + name);
  return value.trim();
}

export function makeResidentCeoDelegationLifecycle(ports: LifecyclePorts) {
  const { requiredProfile, commitProfileMutation, runtime, now, syncPromotedTasks } = ports;

  const synchronizeOpenTasks = async (profile: ResidentCeoProfile) => {
    if (!syncPromotedTasks) return profile;
    const hasOpenPromotedTasks = (profile.delegations ?? []).some((record) =>
      delegationProposals(profile, record).some(
        (proposal) =>
          proposal.status === "promoted" && proposal.promotedTaskId !== null && proposal.terminalOutcome === null,
      ),
    );
    if (!hasOpenPromotedTasks) return profile;
    const reconciled = await syncPromotedTasks(profile);
    return reconciled ?? requiredProfile(profile.principalPersonId, profile.repoId);
  };

  const getDelegation = async (person: string, id: string, repo?: string) => {
    const profile = await synchronizeOpenTasks(await requiredProfile(person, repo));
    const delegation = requireResidentCeoDelegation(profile, id);
    return { profile, delegation, proposals: delegationProposals(profile, delegation), delivery: delegation.delivery };
  };

  const listDelegations = async (person: string, query: { status?: unknown; limit?: unknown }, repo?: string) => {
    const { status, limit } = query;
    if (status !== undefined && !residentCeoDelegationStatuses.some((word) => word === status))
      invalid("Invalid delegation status.");
    if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1))
      invalid("Expected a positive integer limit.");
    const profile = await synchronizeOpenTasks(await requiredProfile(person, repo));
    return {
      profile,
      delegations: (profile.delegations ?? [])
        .filter((record) => status === undefined || record.status === status)
        .reverse()
        .slice(0, limit),
    };
  };

  const cancelDelegation = async (person: string, id: string, reason = "Delegation cancelled.", repo?: string) => {
    reason = reason.trim().slice(0, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS) || "Delegation cancelled.";
    const at = now();
    let cancelledProposalIds: string[] = [];
    const profile = await commitProfileMutation(person, repo, (current) => {
      const record = requireResidentCeoDelegation(current, id);
      const pending = delegationProposals(current, record).filter((entry) => entry.status === "pending_approval");
      cancelledProposalIds = pending.map((entry) => entry.proposalId);
      if (record.status === "cancelled" && !pending.length) return current;
      const pendingSet = new Set(pending);
      const wake =
        record.wake.status === "running"
          ? { ...record.wake, status: "failed" as const, completedAt: at, detail: reason }
          : record.wake;
      return updateResidentCeoDelegation(
        {
          ...current,
          ...(current.lastWake?.wakeId === wake.wakeId && { lastWake: wake }),
          proposals: (current.proposals ?? []).map((entry) =>
            pendingSet.has(entry)
              ? {
                  ...entry,
                  status: "rejected" as const,
                  decidedByPersonId: person,
                  decidedAt: at,
                  rejectionReason: reason,
                }
              : entry,
          ),
        },
        { ...record, status: "cancelled", cancellationReason: reason, wake },
        at,
      );
    });
    const delegation = requireResidentCeoDelegation(profile, id);
    const cancelledWakeRuntimeSessionIds: string[] = [];
    const cancelledChildRuntimeSessionIds: string[] = [];
    const remainingActiveRuntimeSessionIds: string[] = [];
    const stop = async (session: string, stopped: string[]) => {
      if (!runtime.cancel || !runtime.isActive) {
        remainingActiveRuntimeSessionIds.push(session);
        return;
      }
      if (!(await runtime.isActive(session))) return;
      await runtime.cancel(session, reason);
      if (await runtime.isActive(session)) remainingActiveRuntimeSessionIds.push(session);
      else stopped.push(session);
    };
    if (delegation.wake.runtimeSessionId) await stop(delegation.wake.runtimeSessionId, cancelledWakeRuntimeSessionIds);
    for (const child of delegation.childRuntimeSessionIds) await stop(child, cancelledChildRuntimeSessionIds);
    return {
      profile,
      delegation,
      delegationId: id,
      status: delegation.status,
      quiescent: !delegation.launching && !delegation.pendingEffects && remainingActiveRuntimeSessionIds.length === 0,
      ceoStillRunning: profile.status === "running",
      cancelledWakeRuntimeSessionIds,
      cancelledProposalIds,
      cancelledChildRuntimeSessionIds,
      remainingActiveRuntimeSessionIds,
    };
  };

  // A cancellation can race the asynchronous dispatch itself. Keep the proof open until the
  // dispatch returns and any newly discovered child has been stopped.
  const withDelegationEffect = async <T>(
    person: string,
    repo: string | undefined,
    wakeId: string,
    effect: () => Promise<T>,
  ): Promise<T> => {
    const begin = await commitProfileMutation(person, repo, (current) => {
      const record = assertResidentCeoWakeActive(current, wakeId);
      return record
        ? updateResidentCeoDelegation(
            current,
            {
              ...record,
              pendingEffects: (record.pendingEffects ?? 0) + 1,
            },
            now(),
          )
        : current;
    });
    const record = assertResidentCeoWakeActive(begin, wakeId);
    if (!record) return effect();
    try {
      return await effect();
    } finally {
      const final = await commitProfileMutation(person, repo, (current) => {
        const fresh = requireResidentCeoDelegation(current, record.delegationId);
        return updateResidentCeoDelegation(
          current,
          { ...fresh, pendingEffects: (fresh.pendingEffects ?? 1) - 1 },
          now(),
        );
      });
      const latest = requireResidentCeoDelegation(final, record.delegationId);
      if (latest.status === "cancelled")
        await cancelDelegation(person, latest.delegationId, latest.cancellationReason, repo);
    }
  };

  const submitDelegation = async (
    person: string,
    request: {
      readonly external: boolean;
      readonly callerId?: unknown;
      readonly callerKind?: unknown;
      readonly idempotencyKey?: unknown;
      readonly message: string;
      readonly prompt: string;
      readonly detach?: boolean;
    },
    repo?: string,
  ) => {
    const id = field(request.callerId, "callerId");
    const kind = residentCeoCallerKinds.find((value) => value === request.callerKind);
    if (!kind && request.callerKind !== undefined) invalid("Invalid callerKind.");
    const external = request.external || id !== undefined || kind !== undefined;
    const caller: ResidentCeoCaller = external
      ? { id: id ?? "external:anonymous", kind: kind ?? "external" }
      : { id: person, kind: "human" };
    if (external && caller.id === person) invalid("External caller cannot claim the signed-in principal.");
    const cause = external ? "delegation" : "human-chat";
    const idempotencyKey = field(request.idempotencyKey, "idempotencyKey") ?? null;
    const wakeId = ports.createId();
    const delegationId = "del_" + wakeId;
    const binding = { delegationId, rootDelegationVersion: 1, caller };
    const candidate: ResidentCeoDelegationRecord = {
      ...binding,
      version: 1,
      idempotencyKey,
      status: "accepted",
      delivery: null,
      childRuntimeSessionIds: [],
      wake: {
        ...binding,
        wakeId,
        cause,
        requestedAt: now(),
        completedAt: null,
        status: "running",
        runtimeSessionId: null,
        detail: null,
      },
    };
    let deduplicated = false;
    let activeRuntimeSessionIds = new Set<string>();
    const saved = await commitProfileMutation(
      person,
      repo,
      (current) => {
        const next = admitResidentCeoDelegation(current, candidate, activeRuntimeSessionIds);
        deduplicated = next === current;
        return next;
      },
      async (current) => {
        activeRuntimeSessionIds = new Set();
        const hasIdempotencyReplay =
          idempotencyKey !== null && current.delegations?.some((entry) => entry.idempotencyKey === idempotencyKey);
        if (
          hasIdempotencyReplay ||
          (current.delegations?.length ?? 0) < RESIDENT_CEO_MAX_DELEGATIONS ||
          !runtime.isActive
        )
          return;
        const sessions = (current.delegations ?? [])
          .filter((entry) => !isResidentCeoDelegationOpen(current, entry))
          .flatMap((entry) => [entry.wake.runtimeSessionId, ...entry.childRuntimeSessionIds])
          .filter((sessionId): sessionId is string => sessionId !== null);
        const active = await Promise.all(
          sessions.map(async (sessionId) => [sessionId, await runtime.isActive!(sessionId)] as const),
        );
        for (const [sessionId, isActive] of active) if (isActive) activeRuntimeSessionIds.add(sessionId);
      },
    );
    const prior =
      idempotencyKey === null ? undefined : saved.delegations?.find((r) => r.idempotencyKey === idempotencyKey);
    if (prior && deduplicated)
      return {
        profile: saved,
        delegationId: prior.delegationId,
        delegation: prior,
        deduplicated: true,
        response: prior.delivery?.response ?? null,
      };
    // Only the RPC races startup. Keep the mailbox occupied through settlement and cancellation cleanup.
    const started = request.detach && !external ? Promise.withResolvers<ResidentCeoProfile>() : null;
    const run = () =>
      ports.wake(person, cause, request.prompt, undefined, repo, {
        requestText: request.message,
        fromPersonId: caller.id,
        delegation: candidate,
        ...(started && { onStarted: started.resolve }),
      });
    const result = !external && runtime.trackOwnerWake ? runtime.trackOwnerWake(person, run) : run();
    const settlement = result
      .then((wake) => ({
        ...wake,
        delegationId,
        deduplicated: false,
        delegation: requireResidentCeoDelegation(wake.profile, delegationId),
      }))
      .catch(async (error: unknown) => {
        const saved = await commitProfileMutation(person, repo, (current) => {
          const record = requireResidentCeoDelegation(current, delegationId);
          if (record.status !== "accepted" && record.status !== "running") return current;
          const at = now();
          return updateResidentCeoDelegation(
            current,
            {
              ...record,
              status: "failed",
              launching: false,
              wake: {
                ...record.wake,
                status: "failed",
                completedAt: at,
                detail: String(error).slice(0, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS),
              },
            },
            at,
          );
        });
        const failed = requireResidentCeoDelegation(saved, delegationId);
        if (failed.status === "cancelled") {
          await cancelDelegation(person, delegationId, failed.cancellationReason, repo);
          return { profile: saved, delegationId, delegation: failed, deduplicated: false, response: null };
        }
        throw error;
      });
    if (!started) return settlement;
    runtime.trackTask?.(settlement.then(() => undefined, consumeKnownError));
    return Promise.race([
      settlement,
      started.promise.then((profile) => ({
        profile,
        delegationId,
        delegation: requireResidentCeoDelegation(profile, delegationId),
        deduplicated: false,
        response: null,
      })),
    ]);
  };
  return { submitDelegation, getDelegation, listDelegations, cancelDelegation, withDelegationEffect };
}
