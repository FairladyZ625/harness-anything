// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { submissionDigest } from "@harness-anything/kernel";
import { syncResidentCeoPromotedTaskOutcomes } from "../src/daemon-host/resident-ceo-delegation.ts";

const submission = { commitSha: "a".repeat(40) };
const closed = {
  taskId: "task_one",
  dispatchId: "d2",
  executionId: "exe",
  startedAt: "2026-12-14T00:02:00Z",
  outcome: "failed",
  status: "failed",
  reason: "reviewer exited",
  lifecycle: {
    status: "ready",
    groupPhase: "closed",
    attemptPhase: "closed",
    policy: { groupSettled: true, attemptSettled: true, processAlive: false, fallbackPending: false },
  },
};
const earlier = { ...closed, dispatchId: "d1", startedAt: "2026-12-14T00:01:00Z" };
const approved = { executionId: "exe", submissionDigest: submissionDigest(submission as never), verdict: "approved" };

async function sync(status: string, rows: unknown[], extra = {}, readStatus = "ready", sibling = false) {
  const proposal = {
    proposalId: "p",
    delegationId: "d",
    rootDelegationVersion: 1,
    status: "promoted",
    promotedTaskId: "task_one",
    proposedTitle: "Child",
    terminalOutcome: null,
  };
  const profile = {
    delegations: [
      {
        delegationId: "d",
        rootDelegationVersion: 1,
        version: 1,
        status: "running",
        wake: { status: "succeeded", wakeId: "wake" },
        wakeResponse: "accepted",
        delivery: null,
      },
    ],
    proposals: [proposal, ...(sibling ? [{ ...proposal, proposalId: "sibling", status: "pending_approval" }] : [])],
  };
  const evidence = JSON.stringify({
    task: { status, iteration: 1 },
    executions: [{ iteration: 1, executionId: "exe", submission }],
    reviews: [],
    lease: null,
    ...extra,
  });
  const result = await syncResidentCeoPromotedTaskOutcomes({
    host: {
      run: async (_repo: string, action: unknown) => {
        assert.deepEqual(action, { kind: "task-show", taskId: "task_one" });
        return { outcome: "applied", evidence };
      },
      read: async (_repo: string, method: string, payload: unknown) => {
        assert.notEqual(status, "blocked");
        assert.equal(method, "repo.task.dispatches");
        assert.deepEqual(payload, { taskId: "task_one" });
        return { status: readStatus, dispatches: rows };
      },
    } as never,
    repoId: "repo",
    profile: profile as never,
    auth: {} as never,
    persistOutcome: false,
    reportOutcome: async () => assert.fail("no writes"),
  });
  assert.equal(proposal.terminalOutcome, null);
  return result.delegations![0]!;
}

for (const [status, command] of [
  ["blocked", "ha task transition task_one active"],
  ["in_review", "ha task dispatch-review task_one"],
  ["active", "ha task run task_one"],
] as const) {
  test(status + " fails only the parent and preserves the delivery and recovery command", async () => {
    const parent = await sync(status, [earlier, closed]);
    assert.equal(parent.status, "failed");
    assert.ok(parent.delivery?.response.includes(command));
    const task = parent.delivery.taskDeliveries![0]!;
    assert.equal(task.taskStatus, status === "blocked" ? "blocked" : "stalled");
    assert.ok(task.summary.includes(command));
    assert.equal(task.executionId, "exe");
    assert.equal(task.deliveryCommitSha, submission.commitSha);
  });
}

test("a failed child settles the parent immediately, even with another open proposal", async () => {
  assert.equal((await sync("active", [closed], {}, "ready", true)).status, "failed");
});

test("pending work, incomplete evidence, current approval and successful latest dispatch prevent stalls", async () => {
  for (const patch of [
    { groupSettled: false },
    { attemptSettled: false },
    { processAlive: true },
    { fallbackPending: true },
  ]) {
    const lifecycle = { ...closed.lifecycle, policy: { ...closed.lifecycle.policy, ...patch } };
    assert.equal((await sync("active", [{ ...earlier, lifecycle }, closed])).status, "running", JSON.stringify(patch));
  }
  for (const rows of [
    [],
    [{ ...closed, lifecycle: undefined }],
    [{ ...closed, outcome: "unknown" }],
    [{ ...closed, outcome: "succeeded", status: "succeeded" }, earlier],
    [{ ...earlier, status: "running", outcome: null }, closed],
  ])
    assert.equal((await sync("in_review", rows)).status, "running");
  assert.equal((await sync("active", [closed], {}, "pending")).status, "running");
  assert.equal((await sync("active", [closed], { lease: { phase: "held" } })).status, "running");
  assert.equal((await sync("in_review", [closed], { reviews: [approved] })).status, "running");
  assert.equal((await sync("planned", [closed])).status, "running");
});

test("a previous submission's approval does not hide a newer stalled review", async () => {
  const parent = await sync("in_review", [closed], { reviews: [{ ...approved, submissionDigest: "old" }] });
  assert.equal(parent.status, "failed");
});
