// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { makeResidentCeoService, type ResidentCeoRuntime } from "../src/resident-ceo.ts";
import {
  createResidentCeoProfile,
  type ResidentCeoProfile,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";

const owner = "person_owner";
const at = "2026-12-12T10:00:00.000Z";
const external = (key: string) => ({
  external: true,
  callerId: "sender",
  callerKind: "service",
  idempotencyKey: key,
  message: key,
  prompt: key,
});

function fixture(runtime: ResidentCeoRuntime) {
  let profile: ResidentCeoProfile = {
    ...createResidentCeoProfile(
      {
        principalPersonId: owner,
        runtimeInstanceId: "instance",
        model: "model",
        heartbeatIntervalSec: 0,
        executionPolicy: "approval-gated",
      },
      at,
    ),
    status: "running",
    persistentSessionId: "owner-session",
  };
  let ids = 0;
  const open = () =>
    makeResidentCeoService({
      profiles: {
        read: async () => profile,
        write: async (next, expected) => {
          if (expected !== profile.updatedAt) throw new Error("changed before write");
          profile = next;
        },
      },
      now: () => at,
      createId: () => String(++ids),
      runtime,
    });
  return {
    open,
    current: () => profile,
    set: (next: ResidentCeoProfile) => {
      profile = next;
    },
  };
}

test("concurrent submissions and a lost receipt share the durable reservation across service instances", async () => {
  let wakes = 0;
  const db = fixture({
    run: async (req) => {
      wakes++;
      assert.equal(req.cause, "delegation");
      assert.equal(req.persistentSessionId, null);
      assert.equal(db.current().delegations?.[0]?.status, "running");
      return {
        runtimeSessionId: "one",
        awaitResponse: async () => ({ response: "integrated", persistentSessionId: "external" }),
      };
    },
  });
  const [one, two] = await Promise.all([
    db.open().submitDelegation(owner, external("same")),
    db.open().submitDelegation(owner, external("same")),
  ]);
  assert.equal(one.delegationId, two.delegationId);
  assert.notEqual(one.deduplicated, two.deduplicated);
  const retry = await db.open().submitDelegation(owner, external("same"));
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.delegationId, one.delegationId);
  assert.equal(retry.response, "integrated");
  assert.equal(db.current().persistentSessionId, "owner-session");
  await assert.rejects(db.open().submitDelegation(owner, { ...external("unsafe"), callerId: owner }), {
    code: "invalid_field",
  });
  assert.equal(wakes, 1);
});

test("cancellation observes active siblings, pending proposals, child settlement and late wake responses", async () => {
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const active = new Set(["wake-A", "child", "child-2", "sibling"]);
  const stopped: string[] = [];
  const db = fixture({
    run: async () => ({
      runtimeSessionId: "wake-A",
      awaitResponse: async () => {
        ready.resolve();
        await finish.promise;
        return { response: "late", persistentSessionId: null };
      },
    }),
    isActive: async (session) => active.has(session),
    cancel: async (session) => {
      stopped.push(session);
      if (session !== "child") active.delete(session);
    },
  });
  const service = db.open();
  const running = service.submitDelegation(owner, external("A"));
  await ready.promise;
  const root = db.current().delegations![0]!;
  const draft = {
    wakeId: root.wake.wakeId,
    sourceChannel: "delegation" as const,
    fromPersonId: "sender",
    peerRequestId: "synthetic",
    summary: "pending",
    proposedTitle: "proposal",
    proposedAgentId: null,
    proposedPrompt: null,
    proposedWorkId: null,
    rationale: "reason",
  };
  const { proposal } = await service.recordProposal(owner, draft);
  assert.equal(proposal.delegationId, root.delegationId);
  db.set({
    ...db.current(),
    delegations: [
      { ...root, childRuntimeSessionIds: ["child", "child-2"] },
      { ...root, delegationId: "other", wake: { ...root.wake, wakeId: "other", runtimeSessionId: "sibling" } },
    ],
  });
  const proof = await service.cancelDelegation(owner, root.delegationId);
  assert.deepEqual(proof.cancelledProposalIds, [proposal.proposalId]);
  assert.deepEqual(proof.cancelledWakeRuntimeSessionIds, ["wake-A"]);
  assert.deepEqual(proof.cancelledChildRuntimeSessionIds, ["child-2"]);
  assert.deepEqual(proof.remainingActiveRuntimeSessionIds, ["child"]);
  assert.equal(proof.quiescent, false);
  assert.equal(proof.ceoStillRunning, true);
  active.delete("child");
  assert.equal((await service.cancelDelegation(owner, root.delegationId)).quiescent, true);
  finish.resolve();
  assert.equal((await running).delegation.status, "cancelled");
  assert.deepEqual(stopped, ["wake-A", "child", "child-2"]);
  assert.equal((await service.getDelegation(owner, "other")).delegation.status, "running");
  await assert.rejects(service.recordProposal(owner, { ...draft, peerRequestId: "late" }), {
    code: "resident_ceo_delegation_cancelled",
  });
  const shown = await service.getDelegation(owner, root.delegationId);
  assert.equal(shown.delivery, null);
  assert.equal(shown.proposals[0]?.status, "rejected");
  assert.equal(shown.proposals.length, 1);
});

test("cancel during launch keeps proof open until the returned runtime is stopped", async () => {
  const entered = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<void>();
  const active = new Set<string>();
  const db = fixture({
    run: async () => {
      entered.resolve();
      await launched.promise;
      active.add("late");
      return {
        runtimeSessionId: "late",
        awaitResponse: async () => assert.fail("cancelled wake must not settle actions"),
      };
    },
    cancel: async (id) => {
      active.delete(id);
    },
    isActive: async (id) => active.has(id),
  });
  const service = db.open();
  const result = service.submitDelegation(owner, external("launch"));
  await entered.promise;
  const id = db.current().delegations![0]!.delegationId;
  assert.equal((await service.cancelDelegation(owner, id)).quiescent, false);
  launched.resolve();
  assert.equal((await result).delegation.status, "cancelled");
  assert.equal(active.size, 0);
  assert.equal((await service.cancelDelegation(owner, id)).quiescent, true);
});

test("failed launches remain addressable without dispatching a retry", async () => {
  let count = 0;
  const db = fixture({
    run: async () => {
      count++;
      throw new Error("launch failed");
    },
  });
  await assert.rejects(db.open().submitDelegation(owner, external("failure")), /launch failed/);
  const retry = await db.open().submitDelegation(owner, external("failure"));
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.delegation.status, "failed");
  assert.equal(count, 1);
});
