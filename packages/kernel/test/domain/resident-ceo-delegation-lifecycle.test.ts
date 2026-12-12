// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  admitResidentCeoDelegation,
  createResidentCeoProfile,
  isResidentCeoDelegationOpen,
  reconcileResidentCeoDelegation,
  RESIDENT_CEO_MAX_DELEGATIONS,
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
