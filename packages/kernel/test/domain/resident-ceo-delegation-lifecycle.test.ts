// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  admitResidentCeoDelegation,
  createResidentCeoProfile,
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
