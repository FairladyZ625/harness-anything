// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  admitResidentCeoDelegation,
  createResidentCeoProfile,
  isResidentCeoDelegationOpen,
  reconcileResidentCeoDelegation,
  recordResidentCeoProposalTerminalOutcome,
  RESIDENT_CEO_MAX_DELEGATIONS,
  ResidentCeoProfileError,
  transitionResidentCeoProposal,
  upsertResidentCeoProposal,
  type ResidentCeoDelegationProposal,
  type ResidentCeoDelegationRecord,
  type ResidentCeoProfile,
} from "../../src/domain/resident-ceo.ts";

const at = "2026-12-12T10:00:00.000Z";
function record(index: number): ResidentCeoDelegationRecord {
  return {
    delegationId: "d" + index,
    idempotencyKey: "key" + index,
    version: 1,
    rootDelegationVersion: 1,
    caller: { id: "caller", kind: "agent" },
    status: "running",
    delivery: null,
    childRuntimeSessionIds: [],
    wake: {
      wakeId: "wake" + index,
      cause: "delegation",
      requestedAt: at,
      completedAt: null,
      status: "running",
      runtimeSessionId: "r" + index,
      detail: null,
    },
  };
}

test("legacy profile admission protects active work and deduplicates before capacity checks", () => {
  let profile: ResidentCeoProfile = {
    ...createResidentCeoProfile(
      {
        principalPersonId: "owner",
        runtimeInstanceId: "instance",
        model: "model",
        heartbeatIntervalSec: 0,
      },
      at,
    ),
    status: "running",
  };
  for (let i = 0; i < RESIDENT_CEO_MAX_DELEGATIONS; i++) profile = admitResidentCeoDelegation(profile, record(i));
  assert.equal(profile.delegations?.length, 200);
  assert.throws(() => admitResidentCeoDelegation(profile, record(201)), { code: "resident_ceo_busy" });
  assert.equal(admitResidentCeoDelegation(profile, record(0)), profile);
  assert.throws(() => admitResidentCeoDelegation(profile, { ...record(0), caller: { id: "other", kind: "service" } }), {
    code: "resident_ceo_idempotency_conflict",
  });
  const pruned = admitResidentCeoDelegation(
    {
      ...profile,
      delegations: profile.delegations!.map((entry, index) =>
        index === 2 || index === 4 ? { ...entry, status: "failed" } : entry,
      ),
    },
    record(201),
  );
  assert.equal(pruned.delegations?.length, 200);
  assert.deepEqual(
    pruned.delegations?.slice(0, 4).map((r) => r.delegationId),
    ["d0", "d1", "d3", "d4"],
  );
});

test("admission retains pending proposals and sessions across more than 200 settled admissions", () => {
  const pendingProposal = {
    proposalId: "proposal-live",
    peerRequestId: "peer",
    fromPersonId: "sender",
    summary: "pending",
    proposedTitle: "task",
    proposedWorkId: null,
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "rationale",
    wakeId: "wake0",
    status: "pending_approval",
    approvalMode: null,
    createdAt: at,
    decidedAt: null,
    decidedByPersonId: null,
    promotedTaskId: null,
    dispatchRuntimeSessionId: null,
    dispatchError: null,
    rejectionReason: null,
    terminalOutcome: null,
    delegationId: "d0",
    rootDelegationVersion: 1,
  } as const;
  let profile: ResidentCeoProfile = {
    ...createResidentCeoProfile(
      { principalPersonId: "owner", runtimeInstanceId: "instance", model: "model", heartbeatIntervalSec: 0 },
      at,
    ),
    status: "running",
  };
  for (let index = 0; index < RESIDENT_CEO_MAX_DELEGATIONS; index++) {
    profile = admitResidentCeoDelegation(profile, {
      ...record(index),
      status: "completed",
      childRuntimeSessionIds: index === 0 ? ["live-child"] : [],
      wake: { ...record(index).wake, status: "succeeded", completedAt: at },
    });
  }
  profile = { ...profile, proposals: [pendingProposal] };
  const active = new Set(["live-child"]);
  assert.equal(isResidentCeoDelegationOpen(profile, profile.delegations![0]!, active), true);
  for (let index = 200; index < 405; index++) {
    profile = admitResidentCeoDelegation(
      profile,
      {
        ...record(index),
        status: "completed",
        wake: { ...record(index).wake, status: "succeeded", completedAt: at },
      },
      active,
    );
  }
  assert.equal(profile.delegations?.length, RESIDENT_CEO_MAX_DELEGATIONS);
  assert.ok(profile.delegations?.some((entry) => entry.delegationId === "d0"));
  assert.equal(admitResidentCeoDelegation(profile, record(0), active), profile);
});

test("wake reconciliation keeps open proposals running and records terminal child delivery", () => {
  const pendingProposal = {
    proposalId: "proposal-live",
    peerRequestId: "peer",
    fromPersonId: "sender",
    summary: "pending",
    proposedTitle: "task",
    proposedWorkId: null,
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "rationale",
    wakeId: "wake0",
    status: "promoted",
    approvalMode: "manual",
    createdAt: at,
    decidedAt: at,
    decidedByPersonId: "owner",
    promotedTaskId: "task-1",
    dispatchRuntimeSessionId: null,
    dispatchError: null,
    rejectionReason: null,
    terminalOutcome: null,
    delegationId: "d0",
    rootDelegationVersion: 1,
  } as const;
  const root: ResidentCeoDelegationRecord = {
    ...record(0),
    status: "running",
    wakeResponse: "wake reply",
    wake: { ...record(0).wake, status: "succeeded", completedAt: at },
  };
  const profile: ResidentCeoProfile = {
    ...createResidentCeoProfile(
      { principalPersonId: "owner", runtimeInstanceId: "instance", model: "model", heartbeatIntervalSec: 0 },
      at,
    ),
    status: "running",
    delegations: [root],
    proposals: [pendingProposal],
  };
  const waiting = reconcileResidentCeoDelegation(profile, "d0", at);
  assert.equal(waiting.delegations?.[0]?.status, "running");
  assert.equal(waiting.delegations?.[0]?.delivery, null);
  const settled: ResidentCeoProfile = {
    ...waiting,
    proposals: [
      {
        ...pendingProposal,
        terminalOutcome: {
          taskStatus: "done",
          summary: "finished",
          reportedAt: at,
          deliveryCommitSha: "a".repeat(40),
          executionId: "execution-1",
        },
      },
    ],
  };
  const complete = reconcileResidentCeoDelegation(settled, "d0", at);
  assert.equal(complete.delegations?.[0]?.status, "completed");
  assert.equal(complete.delegations?.[0]?.delivery?.response, "wake reply");
  assert.equal(complete.delegations?.[0]?.delivery?.deliveryCommitSha, "a".repeat(40));
  assert.equal(complete.delegations?.[0]?.delivery?.taskDeliveries?.[0]?.executionId, "execution-1");
});

test("terminalOutcome records on promoted proposal under cancelled delegation while keeping cancellation fences intact", () => {
  const promotedProposal: ResidentCeoDelegationProposal = {
    proposalId: "prop_cancelled",
    peerRequestId: "peer_cancelled",
    fromPersonId: "sender",
    summary: "promoted before cancel",
    proposedTitle: "cleanup task",
    proposedWorkId: "work",
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "rationale",
    wakeId: "wake0",
    status: "promoted",
    approvalMode: "manual",
    createdAt: at,
    decidedAt: at,
    decidedByPersonId: "owner",
    promotedTaskId: "task_1059e559",
    dispatchRuntimeSessionId: null,
    dispatchError: null,
    rejectionReason: null,
    terminalOutcome: null,
    delegationId: "d0",
    rootDelegationVersion: 1,
  };
  const pendingProposal: ResidentCeoDelegationProposal = {
    ...promotedProposal,
    proposalId: "prop_pending",
    peerRequestId: "peer_pending",
    status: "pending_approval",
    approvalMode: null,
    decidedAt: null,
    decidedByPersonId: null,
    promotedTaskId: null,
  };
  const cancelledDelegation: ResidentCeoDelegationRecord = {
    ...record(0),
    status: "cancelled",
    cancellationReason: "cancelled by operator",
    wake: { ...record(0).wake, status: "failed", completedAt: at },
  };
  const profile: ResidentCeoProfile = {
    ...createResidentCeoProfile(
      { principalPersonId: "owner", runtimeInstanceId: "instance", model: "model", heartbeatIntervalSec: 0 },
      at,
    ),
    status: "running",
    delegations: [cancelledDelegation],
    proposals: [promotedProposal, pendingProposal],
  };

  // Positive: recording terminal outcome on promoted proposal of cancelled delegation succeeds and preserves cancelled state
  const withOutcome = recordResidentCeoProposalTerminalOutcome(profile, "prop_cancelled", {
    taskStatus: "cancelled",
    summary: "task cleaned up",
    reportedAt: "2026-12-12T10:05:00.000Z",
    deliveryCommitSha: null,
    executionId: null,
  });
  assert.equal(
    withOutcome.proposals?.find((p) => p.proposalId === "prop_cancelled")?.terminalOutcome?.taskStatus,
    "cancelled",
  );
  assert.equal(withOutcome.delegations?.[0]?.status, "cancelled");
  assert.equal(withOutcome.delegations?.[0]?.delivery, null);
  assert.equal(
    isResidentCeoDelegationOpen(
      { ...withOutcome, proposals: [withOutcome.proposals![0]!] },
      withOutcome.delegations![0]!,
    ),
    false,
  );
  // Idempotent repeat call
  assert.equal(
    recordResidentCeoProposalTerminalOutcome(withOutcome, "prop_cancelled", {
      taskStatus: "done",
      summary: "duplicate",
      reportedAt: "2026-12-12T10:06:00.000Z",
    }),
    withOutcome,
  );

  // Negative control 1: non-promoted proposal still throws resident_ceo_proposal_transition_invalid
  assert.throws(
    () =>
      recordResidentCeoProposalTerminalOutcome(withOutcome, "prop_pending", {
        taskStatus: "done",
        summary: "invalid",
        reportedAt: "2026-12-12T10:05:00.000Z",
      }),
    (error: unknown) =>
      error instanceof ResidentCeoProfileError && error.code === "resident_ceo_proposal_transition_invalid",
  );

  // Negative control 2: late upsert / transition on cancelled delegation still throws resident_ceo_delegation_cancelled
  assert.throws(
    () =>
      upsertResidentCeoProposal(
        withOutcome,
        { ...pendingProposal, proposalId: "prop_late", peerRequestId: "peer_late" },
        "2026-12-12T10:05:00.000Z",
      ),
    { code: "resident_ceo_delegation_cancelled" },
  );
  assert.throws(
    () =>
      transitionResidentCeoProposal(withOutcome, "prop_pending", {
        status: "rejected",
        decidedAt: "2026-12-12T10:05:00.000Z",
        decidedByPersonId: "owner",
        rejectionReason: "late",
      }),
    { code: "resident_ceo_delegation_cancelled" },
  );

  // Negative control 3: active (non-cancelled) delegation still reconciles to completed with deliveryCommitSha
  const activeProfile: ResidentCeoProfile = {
    ...profile,
    delegations: [
      {
        ...record(0),
        status: "running",
        wakeResponse: "wake reply",
        wake: { ...record(0).wake, status: "succeeded", completedAt: at },
      },
    ],
    proposals: [promotedProposal],
  };
  const completed = recordResidentCeoProposalTerminalOutcome(activeProfile, "prop_cancelled", {
    taskStatus: "done",
    summary: "merged",
    reportedAt: "2026-12-12T10:05:00.000Z",
    deliveryCommitSha: "b".repeat(40),
    executionId: "exec-active",
  });
  assert.equal(completed.delegations?.[0]?.status, "completed");
  assert.equal(completed.delegations?.[0]?.delivery?.deliveryCommitSha, "b".repeat(40));
  assert.equal(completed.delegations?.[0]?.delivery?.taskDeliveries?.[0]?.taskId, "task_1059e559");
});
