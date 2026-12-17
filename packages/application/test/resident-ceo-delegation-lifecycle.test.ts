// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { makeResidentCeoService, type ResidentCeoRuntime, type ResidentCeoServiceInput } from "../src/resident-ceo.ts";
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

function fixture(
  runtime: ResidentCeoRuntime,
  syncPromotedTasks?: (profile: ResidentCeoProfile) => Promise<void>,
  delegation?: ResidentCeoServiceInput["delegation"],
) {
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
      ...(syncPromotedTasks ? { syncPromotedTasks } : {}),
      ...(delegation ? { delegation } : {}),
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

test("capacity checks retain a pending delegation with an active child and replay its idempotency key", async () => {
  let launches = 0;
  const active = new Set<string>(["child-live"]);
  const db = fixture({
    run: async () => {
      launches++;
      return {
        runtimeSessionId: "wake-session-" + launches,
        awaitResponse: async () => ({ response: "settled", persistentSessionId: null }),
      };
    },
    isActive: async (sessionId) => active.has(sessionId),
    cancel: async (sessionId) => active.delete(sessionId),
  });
  const service = db.open();
  const first = await service.submitDelegation(owner, external("retained"));
  const record = first.delegation;
  const pending = await service.recordProposal(owner, {
    wakeId: record.wake.wakeId,
    sourceChannel: "delegation",
    fromPersonId: "sender",
    peerRequestId: "pending-peer",
    summary: "still needs approval",
    proposedTitle: "child work",
    proposedAgentId: null,
    proposedPrompt: null,
    proposedWorkId: null,
    rationale: "reason",
  });
  const prior = db.current().delegations!.find((entry) => entry.delegationId === first.delegationId)!;
  const settledRecords = Array.from({ length: 199 }, (_, index) => ({
    ...prior,
    delegationId: "settled-" + index,
    idempotencyKey: "settled-key-" + index,
    status: "completed" as const,
    childRuntimeSessionIds: [],
    wake: {
      ...prior.wake,
      wakeId: "settled-wake-" + index,
      runtimeSessionId: null,
    },
    delivery: { ...prior.delivery!, delegationId: "settled-" + index },
  }));
  db.set({
    ...db.current(),
    delegations: [{ ...prior, childRuntimeSessionIds: ["child-live"] }, ...settledRecords],
  });
  const initialLaunches = launches;
  for (let index = 0; index < 205; index++) {
    await service.submitDelegation(owner, external("after-" + index));
  }
  assert.ok(db.current().delegations?.some((entry) => entry.delegationId === first.delegationId));
  assert.ok(db.current().proposals?.some((entry) => entry.proposalId === pending.proposal.proposalId));
  const retry = await service.submitDelegation(owner, external("retained"));
  assert.equal(retry.deduplicated, true);
  assert.equal(launches, initialLaunches + 205);
  assert.equal((await service.getDelegation(owner, first.delegationId)).delegation.delegationId, first.delegationId);
  const cancelled = await service.cancelDelegation(owner, first.delegationId);
  assert.deepEqual(cancelled.cancelledProposalIds, [pending.proposal.proposalId]);
  assert.equal(cancelled.quiescent, true);
});

test("delegation show and list reconcile approved child task delivery through the outcome service", async () => {
  let syncs = 0;
  let terminal = false;
  let peerReports = 0;
  const db = fixture(
    {
      run: async () => ({
        runtimeSessionId: "wake",
        awaitResponse: async () => ({ response: "wake response", persistentSessionId: null }),
      }),
    },
    async (profile) => {
      syncs++;
      if (!terminal) return;
      for (const proposal of profile.proposals ?? []) {
        await db.open().reportPromotedTaskOutcome(owner, {
          proposalId: proposal.proposalId,
          taskStatus: "done",
          summary: "merged",
          deliveryCommitSha: "d".repeat(40),
          executionId: "execution",
        });
      }
    },
    {
      createTask: async () => ({ taskId: "task-child" }),
      promote: async () => assert.fail("delegation proposals create tasks directly"),
      rejectPeerRequest: async () => assert.fail("no peer rejection expected"),
      reportTerminalOutcome: async () => {
        peerReports++;
      },
    },
  );
  const service = db.open();
  const submitted = await service.submitDelegation(owner, external("show-sync"));
  await service.getDelegation(owner, submitted.delegationId);
  await service.listDelegations(owner, {});
  assert.equal(syncs, 0);
  const { proposal } = await service.recordProposal(owner, {
    wakeId: submitted.delegation.wake.wakeId,
    sourceChannel: "delegation",
    fromPersonId: "sender",
    peerRequestId: "synthetic",
    summary: "child work",
    proposedTitle: "task",
    proposedWorkId: "work",
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "reason",
  });
  const pending = await service.getDelegation(owner, submitted.delegationId);
  assert.equal(pending.delegation.status, "running");
  assert.equal(pending.delivery, null);
  assert.equal(syncs, 0);
  await service.approveProposal(owner, { proposalId: proposal.proposalId });
  const active = await service.getDelegation(owner, submitted.delegationId);
  assert.equal(active.delegation.status, "running");
  assert.equal(active.delivery, null);
  assert.equal(syncs, 1);
  terminal = true;
  const shown = await service.getDelegation(owner, submitted.delegationId);
  assert.equal(syncs, 2);
  assert.equal(shown.delegation.status, "completed");
  assert.equal(shown.delivery?.response, "wake response");
  assert.equal(shown.delivery?.deliveryCommitSha, "d".repeat(40));
  assert.equal(shown.delivery?.taskDeliveries?.[0]?.taskId, "task-child");
  assert.equal(shown.delivery?.taskDeliveries?.[0]?.executionId, "execution");
  assert.equal(peerReports, 0);
  await service.listDelegations(owner, {});
  await service.getDelegation(owner, submitted.delegationId);
  assert.equal(syncs, 2);
});

test("capacity runtime preflight protects settled live sessions and skips ordinary admission and replay", async () => {
  const checked: string[] = [];
  const db = fixture({
    run: async () => ({
      runtimeSessionId: "wake",
      awaitResponse: async () => ({ response: "reply", persistentSessionId: null }),
    }),
    isActive: async (id) => {
      checked.push(id);
      return id === "live-child" || id === "live-wake";
    },
  });
  const service = db.open();
  const first = await service.submitDelegation(owner, external("live-only"));
  assert.deepEqual(checked, []);
  const settled = first.delegation;
  db.set({
    ...db.current(),
    delegations: Array.from({ length: 200 }, (_, index) => ({
      ...settled,
      delegationId: index === 0 ? settled.delegationId : "settled-" + index,
      idempotencyKey: index === 0 ? settled.idempotencyKey : "key-" + index,
      childRuntimeSessionIds: index === 0 ? ["live-child"] : [],
      wake: { ...settled.wake, runtimeSessionId: index === 1 ? "live-wake" : null },
    })),
  });
  assert.equal((await service.submitDelegation(owner, external("live-only"))).deduplicated, true);
  assert.deepEqual(checked, []);
  await service.submitDelegation(owner, external("new"));
  assert.deepEqual(checked, ["live-child", "live-wake"]);
  assert.ok(db.current().delegations?.some((entry) => entry.delegationId === settled.delegationId));
  assert.ok(db.current().delegations?.some((entry) => entry.delegationId === "settled-1"));
  assert.equal(
    db.current().delegations?.some((entry) => entry.delegationId === "settled-2"),
    false,
  );
});

test("cancelled delegation allows terminalOutcome writeback on promoted proposal without reviving delegation or loosening late-write fences", async () => {
  let syncs = 0;
  let terminal = false;
  const db = fixture(
    {
      run: async () => ({
        runtimeSessionId: "wake",
        awaitResponse: async () => ({ response: "wake response", persistentSessionId: null }),
      }),
    },
    async (profile) => {
      syncs++;
      if (!terminal) return;
      for (const proposal of profile.proposals ?? []) {
        if (proposal.status === "promoted" && proposal.terminalOutcome === null) {
          await db.open().reportPromotedTaskOutcome(owner, {
            proposalId: proposal.proposalId,
            taskStatus: "cancelled",
            summary: "cleaned up cancelled task",
            deliveryCommitSha: null,
            executionId: null,
          });
        }
      }
    },
    {
      createTask: async () => ({ taskId: "task-child" }),
      promote: async () => assert.fail("delegation proposals create tasks directly"),
      rejectPeerRequest: async () => assert.fail("no peer rejection expected"),
      reportTerminalOutcome: async () => assert.fail("delegation source channel should not report to peer inbox"),
    },
  );
  const service = db.open();
  const submitted = await service.submitDelegation(owner, external("cancelled-outcome"));
  const { proposal } = await service.recordProposal(owner, {
    wakeId: submitted.delegation.wake.wakeId,
    sourceChannel: "delegation",
    fromPersonId: "sender",
    peerRequestId: "synthetic",
    summary: "child work",
    proposedTitle: "task",
    proposedWorkId: "work",
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "reason",
  });
  await service.approveProposal(owner, { proposalId: proposal.proposalId });
  await service.cancelDelegation(owner, submitted.delegationId, "parent withdrawn");

  terminal = true;
  const shown = await service.getDelegation(owner, submitted.delegationId);
  assert.equal(syncs, 1);
  assert.equal(shown.delegation.status, "cancelled");
  assert.equal(shown.delivery, null);
  assert.equal(shown.proposals[0]?.terminalOutcome?.taskStatus, "cancelled");
  assert.equal(shown.proposals[0]?.terminalOutcome?.summary, "cleaned up cancelled task");

  // Idempotent on subsequent sync/read and direct reportPromotedTaskOutcome
  await service.getDelegation(owner, submitted.delegationId);
  await service.listDelegations(owner, {});
  assert.equal(syncs, 1);
  const duplicate = await service.reportPromotedTaskOutcome(owner, {
    proposalId: proposal.proposalId,
    taskStatus: "done",
    summary: "duplicate",
  });
  assert.equal(duplicate.reported, false);
  assert.equal(duplicate.proposal.terminalOutcome?.taskStatus, "cancelled");

  // Negative control: late proposal write on cancelled delegation still throws resident_ceo_delegation_cancelled
  await assert.rejects(
    service.recordProposal(owner, {
      wakeId: submitted.delegation.wake.wakeId,
      sourceChannel: "delegation",
      fromPersonId: "sender",
      peerRequestId: "late-after-cancel",
      summary: "late",
      proposedTitle: "late",
      proposedWorkId: "work",
      proposedAgentId: null,
      proposedPrompt: null,
      rationale: "late",
    }),
    { code: "resident_ceo_delegation_cancelled" },
  );
});

const chat = { external: false, message: "owner request", prompt: "owner prompt" };

for (const outcome of ["succeeded", "failed", "cancelled"] as const) {
  test(`detached chat holds the owner wake until ${outcome} settlement`, async () => {
    const release = Promise.withResolvers<void>();
    const tracked: Promise<void>[] = [];
    let occupied = false;
    let active = true;
    const db = fixture({
      trackOwnerWake: async (_, run) => {
        occupied = true;
        try {
          return await run();
        } finally {
          occupied = false;
        }
      },
      trackTask: (task) => tracked.push(task),
      run: async () => ({
        runtimeSessionId: "chat-session",
        awaitResponse: async () => {
          await release.promise;
          if (outcome === "failed") throw new Error("provider failed");
          return { response: "final", persistentSessionId: "resumed" };
        },
      }),
      isActive: async () => active,
      cancel: async () => {
        active = false;
      },
    });
    const service = db.open();
    const receipt = await service.submitDelegation(owner, { ...chat, detach: true });
    assert.equal(receipt.response, null);
    assert.equal(receipt.delegation.status, "running");
    assert.equal(db.current().lastWake?.runtimeSessionId, "chat-session");
    const history = async () => (await service.listHistoryPage(owner)).entries[0]!;
    assert.equal((await history()).runtimeSessionId, "chat-session");
    assert.equal(occupied, true);
    assert.equal(tracked.length, 1);
    if (outcome === "cancelled") {
      const proof = await service.cancelDelegation(owner, receipt.delegationId, "withdraw");
      assert.deepEqual(proof.cancelledWakeRuntimeSessionIds, ["chat-session"]);
    }
    release.resolve();
    await Promise.all(tracked);
    assert.equal(occupied, false);
    const { delegation } = await service.getDelegation(owner, receipt.delegationId);
    assert.equal(delegation.status, outcome === "succeeded" ? "completed" : outcome);
    assert.equal((await history()).status, outcome === "succeeded" ? outcome : "failed");
    assert.equal((await history()).responseText, outcome === "succeeded" ? "final" : null);
    assert.equal(
      (await history()).detail,
      outcome === "succeeded" ? null : outcome === "failed" ? "provider failed" : "withdraw",
    );
    assert.equal(db.current().persistentSessionId, outcome === "succeeded" ? "resumed" : "owner-session");
  });
}

test("chat waits for final response by default and with detach false, and surfaces detached spawn failure", async () => {
  for (const options of [{}, { detach: false }]) {
    const service = fixture({
      run: async () => ({
        runtimeSessionId: "session",
        awaitResponse: async () => ({ response: "reply", persistentSessionId: "resumed" }),
      }),
    }).open();
    assert.equal((await service.submitDelegation(owner, { ...chat, ...options })).response, "reply");
  }
  const db = fixture({
    run: async () => {
      throw new Error("launch failed");
    },
  });
  await assert.rejects(db.open().submitDelegation(owner, { ...chat, detach: true }), /launch failed/);
  assert.equal(db.current().delegations?.[0]?.status, "failed");
});
