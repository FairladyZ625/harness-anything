// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  createTaskThreadRecord,
  evaluateTaskThreadStartupRecovery,
  evaluateTaskThreadWaitingTtl,
  transitionTaskThreadToClosed,
  transitionTaskThreadToConverging,
  transitionTaskThreadToWaiting,
} from "../../src/domain/task-thread.ts";
import {
  assertSessionContinuationFence,
  buildPoisonedBranchSummary,
} from "../../src/domain/runtime-session-continuation.ts";
import {
  classifyResidentCeoInboxItem,
  parseResidentCeoCommanderReportDecision,
} from "../../src/domain/resident-ceo-report-routing.ts";

test("task-thread dual TTL policy enforces zeroActiveChildrenGraceTtl and maxIdleTtl", () => {
  const created = createTaskThreadRecord({
    taskId: "task_parent1",
    repoId: "repo-1",
    agentId: "neon-commander",
    role: "coordinator",
    instanceId: "agy-main",
    model: "gemini-4-neon",
    permissionMode: "workspace-write",
    mcpPolicy: "disabled",
    dispatchId: "dispatch_1",
    runtimeSessionId: "runtime_1",
    kindId: "agy",
    zeroActiveChildrenGraceTtlMs: 60_000,
    maxIdleTtlMs: 300_000,
    now: "2026-12-03T00:00:00.000Z",
  });
  assert.equal(created.status, "running");

  // Entering thread_waiting with 2 active children leaves zeroActiveChildrenSince null.
  const waitingWithChildren = transitionTaskThreadToWaiting(created, {
    now: "2026-12-03T00:01:00.000Z",
    activeChildrenCount: 2,
    persistentSessionId: "prov-1",
  });
  assert.equal(waitingWithChildren.status, "thread_waiting");
  assert.equal(waitingWithChildren.waitCondition?.zeroActiveChildrenSince, null);

  // When active children drop to 0, zeroActiveChildrenSince starts at now.
  const dropZero = evaluateTaskThreadWaitingTtl(waitingWithChildren, {
    activeChildrenCount: 0,
    now: "2026-12-03T00:02:00.000Z",
  });
  assert.equal(dropZero.kind, "wait");
  assert.equal(dropZero.waitConditionChanged, true);
  assert.equal(dropZero.waitCondition.zeroActiveChildrenSince, "2026-12-03T00:02:00.000Z");

  // Once 60s grace elapses with 0 active children, zero_active_children_grace_expired triggers.
  const withZeroSince = { ...waitingWithChildren, waitCondition: dropZero.waitCondition };
  const graceExpired = evaluateTaskThreadWaitingTtl(withZeroSince, {
    activeChildrenCount: 0,
    now: "2026-12-03T00:03:00.000Z",
  });
  assert.equal(graceExpired.kind, "wake_converge");
  assert.equal(graceExpired.reason, "zero_active_children_grace_expired");

  // Even if active children stay > 0, maxIdleTtl (300s) triggers wake_converge.
  const maxIdleExpired = evaluateTaskThreadWaitingTtl(waitingWithChildren, {
    activeChildrenCount: 2,
    now: "2026-12-03T00:06:00.000Z",
  });
  assert.equal(maxIdleExpired.kind, "wake_converge");
  assert.equal(maxIdleExpired.reason, "max_idle_ttl_expired");
});

test("task-thread startup recovery reconciles expired thread_waiting and interrupted converging", () => {
  const base = createTaskThreadRecord({
    taskId: "task_parent2",
    repoId: "repo-1",
    agentId: "neon-commander",
    role: "coordinator",
    instanceId: "agy-main",
    model: "gemini-4-neon",
    permissionMode: "workspace-write",
    mcpPolicy: "disabled",
    dispatchId: "dispatch_2",
    runtimeSessionId: "runtime_2",
    kindId: "agy",
    zeroActiveChildrenGraceTtlMs: 30_000,
    maxIdleTtlMs: 120_000,
    now: "2026-12-03T00:00:00.000Z",
  });
  const waiting = transitionTaskThreadToWaiting(base, {
    now: "2026-12-03T00:00:00.000Z",
    activeChildrenCount: 1,
  });

  const expiredAction = evaluateTaskThreadStartupRecovery(waiting, {
    taskTerminalOrFrozen: false,
    leaseHeld: true,
    activeChildrenCount: 1,
    now: "2026-12-03T00:05:00.000Z",
  });
  assert.equal(expiredAction.kind, "wake_converge");
  assert.equal(expiredAction.reason, "max_idle_ttl_expired");

  const converging = transitionTaskThreadToConverging(waiting, {
    now: "2026-12-03T00:05:00.000Z",
    reason: "max_idle_ttl_expired",
  });
  const convergingRestart = evaluateTaskThreadStartupRecovery(converging, {
    taskTerminalOrFrozen: false,
    leaseHeld: true,
    activeChildrenCount: 0,
    now: "2026-12-03T00:06:00.000Z",
  });
  assert.equal(convergingRestart.kind, "release_lease_and_close");

  const closed = transitionTaskThreadToClosed(converging, {
    now: "2026-12-03T00:06:00.000Z",
    reason: "converged",
  });
  assert.equal(
    evaluateTaskThreadStartupRecovery(closed, {
      taskTerminalOrFrozen: false,
      leaseHeld: true,
      activeChildrenCount: 0,
      now: "2026-12-03T00:07:00.000Z",
    }).kind,
    "noop",
  );
});

test("continuation fence enforces HandoffPacketV1 on employee switch and POISONED_BRANCH on >=2 failures", () => {
  const switched = assertSessionContinuationFence({
    origin: "unattended_inbox_wakeup",
    requestedAgentId: "neon",
    previousAgentId: "sol",
    taskId: "task_1",
    previousTaskId: "task_1",
    dispatchLineageMatches: true,
    providerSessionId: "prov-1",
    runtimeSupportsResume: true,
    priorStopProof: "proven_stopped",
    priorTerminalKind: "completed_turn",
    hasHandoffPacket: true,
  });
  assert.equal(switched.governed, true);
  if (switched.governed) {
    assert.equal(switched.mode, "handoff");
    assert.equal(switched.allowProviderResume, false);
    assert.equal(switched.reason, "employee_switched_with_handoff");
  }

  const poisoned = assertSessionContinuationFence({
    origin: "unattended_inbox_wakeup",
    requestedAgentId: "sol",
    previousAgentId: "sol",
    taskId: "task_1",
    previousTaskId: "task_1",
    dispatchLineageMatches: true,
    providerSessionId: "prov-1",
    runtimeSupportsResume: true,
    priorStopProof: "proven_stopped",
    priorTerminalKind: "completed_turn",
    hasHandoffPacket: false,
    consecutiveFailures: 2,
  });
  assert.equal(poisoned.governed, true);
  if (poisoned.governed) {
    assert.equal(poisoned.mode, "fresh");
    assert.equal(poisoned.allowProviderResume, false);
    assert.equal(poisoned.reason, "poisoned_branch");
  }

  const summary = buildPoisonedBranchSummary({
    taskId: "task_1",
    consecutiveFailures: 2,
    reworkCount: 1,
    failureReasons: ["test red", "review changes_requested"],
    previousTurnSummary: "Attempted approach X",
  });
  assert.match(summary, /POISONED_BRANCH/u);
  assert.match(summary, /review changes_requested/u);
});

test("L2 Resident CEO classifier routes task-bound question|blocker reports to steer and escalates over-authority", () => {
  const questionRoute = classifyResidentCeoInboxItem({
    itemId: "report_1",
    source: "runtime_report",
    sourceRef: "task/task_cmd1/question",
    lane: "question",
    correlationId: "task_cmd1",
    taskId: null,
  });
  assert.deepEqual(questionRoute, {
    route: "commander_report_steer",
    itemId: "report_1",
    taskId: "task_cmd1",
    reportKind: "question",
  });

  const milestoneRoute = classifyResidentCeoInboxItem({
    itemId: "report_2",
    source: "runtime_report",
    sourceRef: "task/task_cmd1/milestone",
    lane: "milestone",
    correlationId: "task_cmd1",
    taskId: null,
  });
  assert.equal(milestoneRoute.route, "commander_report_observe");

  const autonomousDecision = parseResidentCeoCommanderReportDecision(
    "Keep the compatibility shim and add a regression test for the old frame.",
    { taskId: "task_cmd1" },
  );
  assert.equal(autonomousDecision.mode, "steer_commander");
  if (autonomousDecision.mode === "steer_commander") {
    assert.equal(autonomousDecision.taskId, "task_cmd1");
    assert.match(autonomousDecision.prompt, /compatibility shim/u);
  }

  const escalatedExplicit = parseResidentCeoCommanderReportDecision(
    '{"action":"escalate_human","reason":"Requires production API credential."}',
    { taskId: "task_cmd1" },
  );
  assert.equal(escalatedExplicit.mode, "escalate_human");

  const escalatedTier2 = parseResidentCeoCommanderReportDecision(
    '{"action":"merge_pr","rationale":"Merge PR #99 now"}',
    { taskId: "task_cmd1" },
  );
  assert.equal(escalatedTier2.mode, "escalate_human");
});
