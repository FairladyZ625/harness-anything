// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTransition,
  canEdgeSelfCleanHistoricalTask,
  completionBlockers,
  emptyTaskLifecycleSnapshot,
  effectiveTaskOwner,
  normalizeTaskLifecycleCommand,
  reduceTaskEvent,
  taskCompletionNext,
  validateTaskV2,
  type ActorAxes,
} from "../../src/index.ts";
import {
  TaskLifecycleContractError,
  validateTaskEvent,
  type TransferTaskAuthorityProof,
} from "../../src/domain/task-lifecycle.contract.ts";
import { lifecycleFixture } from "../store/task-lifecycle-fixture.ts";

const originalCreator: ActorAxes = { principal: { personId: "person-owner" }, executor: null };
const adminHuman: ActorAxes = { principal: { personId: "person-admin" }, executor: null };
const delegateHuman: ActorAxes = { principal: { personId: "person-delegate" }, executor: null };
const secondDelegateHuman: ActorAxes = { principal: { personId: "person-delegate-2" }, executor: null };
const agentActor: ActorAxes = { principal: { personId: "person-admin" }, executor: { kind: "agent", id: "codex" } };

function transferCommand(actor: ActorAxes, expectedRevision: number, toPersonId: string, rationale: string) {
  return {
    ...normalizeTaskLifecycleCommand(
      { workspaceId: "workspace-1", actor, source: "local", expectedRevision },
      {
        type: "TransferTaskAuthority",
        taskId: "task-1",
        toPersonId,
        rationale,
      },
    ),
    eventId: `event-${expectedRevision + 1}`,
    workspaceRevision: expectedRevision + 1,
    occurredAt: "2026-12-07T08:00:00.000Z",
  };
}

function transferProof(actorBinding: ActorAxes, newOwner: ActorAxes): TransferTaskAuthorityProof {
  return {
    actorBinding,
    newOwner,
    capability: "task-transfer-owner@v1",
    capabilityRef: "policy/admin",
  };
}

test("TransferTaskAuthority updates effectiveOwner while keeping createdBy immutable and propagates owner authority", () => {
  const inReview = lifecycleFixture().events.slice(0, 4).reduce(reduceTaskEvent, emptyTaskLifecycleSnapshot());
  assert.equal(inReview.task?.status, "in_review");
  assert.equal(effectiveTaskOwner(inReview.task!).principal.personId, "person-owner");

  const cmd = transferCommand(adminHuman, inReview.revision, "person-delegate", "Original owner is on leave");
  const { snapshot: transferred, event } = applyTransition(inReview, cmd, transferProof(adminHuman, delegateHuman));

  assert.equal(event.type, "task_authority_transferred");
  assert.deepEqual(validateTaskEvent(event), []);
  assert.equal(transferred.task?.createdBy.principal.personId, "person-owner");
  assert.equal(transferred.task?.effectiveOwner?.principal.personId, "person-delegate");
  assert.equal(transferred.task?.ownerTransfer?.previousOwner.principal.personId, "person-owner");
  assert.equal(transferred.task?.ownerTransfer?.transferredBy.principal.personId, "person-admin");
  assert.equal(transferred.task?.ownerTransfer?.rationale, "Original owner is on leave");
  assert.deepEqual(validateTaskV2(transferred.task), []);
  assert.equal(effectiveTaskOwner(transferred.task!).principal.personId, "person-delegate");

  // Replaying the event reproduces the exact transferred snapshot and keeps createdBy unchanged.
  const replayed = reduceTaskEvent(inReview, event);
  assert.equal(replayed.task?.createdBy.principal.personId, "person-owner");
  assert.equal(effectiveTaskOwner(replayed.task!).principal.personId, "person-delegate");

  // Completion guidance and consent authority cite the new effectiveOwner, not original createdBy.
  const context = { closeout: "ready" as const, closeoutPath: "tasks/task-1/closeout.md", eligibleDirtyPaths: [] };
  const blockers = completionBlockers(replayed, "execution-1", context);
  const consentBlocker = blockers.find((b) => b.gate === "consent");
  assert.equal(consentBlocker?.next.authority, "person-delegate");
  const authDenied = completionBlockers(replayed, "execution-1", { ...context, authorization: "denied" });
  assert.match(authDenied[0]?.next.reason ?? "", /person-delegate/u);
  const next = taskCompletionNext(replayed, { ...context, actor: originalCreator });
  assert.equal(next.next?.authority, "person-delegate");

  // Original creator can no longer clean up or rework the cut; the new effective owner can.
  assert.equal(
    canEdgeSelfCleanHistoricalTask({
      action: { kind: "task-archive" },
      task: replayed.task,
      lease: null,
      actor: originalCreator,
    }),
    false,
  );
  assert.equal(
    canEdgeSelfCleanHistoricalTask({
      action: { kind: "task-archive" },
      task: replayed.task,
      lease: null,
      actor: delegateHuman,
    }),
    true,
  );

  // Negative: old owner cannot ReworkTask after transfer.
  const reworkByOldOwner = {
    ...normalizeTaskLifecycleCommand(
      { workspaceId: "workspace-1", actor: originalCreator, source: "local", expectedRevision: replayed.revision },
      {
        type: "ReworkTask",
        taskId: "task-1",
        executionId: "execution-1",
        reason: "Old owner trying rework",
      },
    ),
    eventId: "event-rework-old",
    workspaceRevision: replayed.revision + 1,
    occurredAt: "2026-12-07T08:05:00.000Z",
  };
  assert.throws(
    () =>
      applyTransition(replayed, reworkByOldOwner, {
        actorBinding: originalCreator,
        capability: "task-rework@v1",
        capabilityRef: "policy/rework",
      }),
    (err: unknown) => err instanceof TaskLifecycleContractError && err.code === "invalid_proof",
  );

  // Positive: new effective owner CAN ReworkTask after transfer.
  const reworkByNewOwner = {
    ...normalizeTaskLifecycleCommand(
      { workspaceId: "workspace-1", actor: delegateHuman, source: "local", expectedRevision: replayed.revision },
      {
        type: "ReworkTask",
        taskId: "task-1",
        executionId: "execution-1",
        reason: "New owner returning cut",
      },
    ),
    eventId: "event-rework-new",
    workspaceRevision: replayed.revision + 1,
    occurredAt: "2026-12-07T08:06:00.000Z",
  };
  const reworked = applyTransition(replayed, reworkByNewOwner, {
    actorBinding: delegateHuman,
    capability: "task-rework@v1",
    capabilityRef: "policy/rework",
  });
  assert.equal(reworked.snapshot.task?.status, "active");

  // Chained second transfer retains immutable createdBy=person-owner while previousOwner=person-delegate.
  const secondCmd = transferCommand(adminHuman, reworked.snapshot.revision, "person-delegate-2", "Escalating again");
  const { snapshot: secondTransferred } = applyTransition(
    reworked.snapshot,
    secondCmd,
    transferProof(adminHuman, secondDelegateHuman),
  );
  assert.equal(secondTransferred.task?.createdBy.principal.personId, "person-owner");
  assert.equal(secondTransferred.task?.ownerTransfer?.previousOwner.principal.personId, "person-delegate");
  assert.equal(effectiveTaskOwner(secondTransferred.task!).principal.personId, "person-delegate-2");
});

test("TransferTaskAuthority rejects agent actors, missing rationale, noop targets, and terminal tasks", () => {
  const inReview = lifecycleFixture().events.slice(0, 4).reduce(reduceTaskEvent, emptyTaskLifecycleSnapshot());
  const doneSnapshot = lifecycleFixture().snapshot;

  assert.throws(
    () =>
      applyTransition(
        inReview,
        transferCommand(agentActor, inReview.revision, "person-delegate", "Agent attempt"),
        transferProof(agentActor, delegateHuman),
      ),
    (err: unknown) => err instanceof TaskLifecycleContractError && err.code === "invalid_proof",
  );

  assert.throws(
    () =>
      applyTransition(
        inReview,
        transferCommand(adminHuman, inReview.revision, "person-delegate", "   "),
        transferProof(adminHuman, delegateHuman),
      ),
    (err: unknown) => err instanceof TaskLifecycleContractError && err.code === "missing_field",
  );

  assert.throws(
    () =>
      applyTransition(
        inReview,
        transferCommand(adminHuman, inReview.revision, "person-owner", "No-op"),
        transferProof(adminHuman, originalCreator),
      ),
    (err: unknown) => err instanceof TaskLifecycleContractError && err.code === "invalid_transition",
  );

  assert.throws(
    () =>
      applyTransition(
        doneSnapshot,
        transferCommand(adminHuman, doneSnapshot.revision, "person-delegate", "Already done"),
        transferProof(adminHuman, delegateHuman),
      ),
    (err: unknown) => err instanceof TaskLifecycleContractError && err.code === "invalid_transition",
  );
});
