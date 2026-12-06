// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { parseDaemonRpcParams, validateDaemonAgenda } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";

test("agenda RPC accepts only its bounded page payload", () => {
  const parse = (payload: Record<string, unknown>) =>
    parseDaemonRpcParams("repo.agenda.read", { repo: { repoId: "alpha" }, payload });
  assert.equal(parse({ limit: 25, cursor: "agenda-cursor" }).ok, true);
  assert.equal(parse({ scopePersonId: "person-alice" }).ok, true);
  assert.equal(parse({ scopePersonId: 42 }).ok, false);
  assert.equal(parse({ scopePersonId: "person-alice", filterNodeId: "edge-alice" }).ok, true);
  assert.equal(parse({ filterNodeId: 42 }).ok, false);
  assert.equal(parse({ viewerPersonId: "person-alice" }).ok, false);
  assert.equal(parse({ limit: 0 }).ok, false);
  assert.equal(parse({ status: "active" }).ok, false);
});

test("agenda result schema rejects mistyped pin state and misgrouped awaiting rows", () => {
  const task = {
      taskId: "task-current",
      title: "Current task",
      status: "blocked",
      pinned: true,
      updatedAt: "2026-08-21T00:00:00.000Z",
      leaseExecutionId: null,
      activeExecutionIds: [],
      blockingAssessment: { taskId: "task-current", state: "clear", label: "none", blockers: [], warnings: [] },
      work: { taskId: "task-work", title: "Release 2" },
      workspace: {
        kind: "worktree",
        branch: "task-current",
        path: ".worktrees/task-current",
        state: "materialized",
      },
    },
    execution = {
      taskId: "task-awaiting",
      title: "Awaiting execution",
      pinned: false,
      executionId: "exe-awaiting",
      submittedAt: "2026-08-21T00:00:00.000Z",
      blockingAssessment: { taskId: "task-awaiting", state: "clear", label: "none", blockers: [], warnings: [] },
      work: null,
    },
    awaits = {
      relationId: "rel_0123456789abcdef",
      relationRevision: 4,
      sourceRef: "task/task-held",
      title: "Held task",
      status: "planned",
      personId: "owner",
      askKind: "acceptance",
      question: "请亲自上手验收",
      askedAt: "2026-09-28T00:00:00.000Z",
      askedBy: "codex-sol",
    },
    answered = {
      relationId: "rel_fedcba9876543210",
      sourceRef: "decision/dec-asked",
      title: "Asked decision",
      status: "proposed",
      personId: "owner",
      askKind: "consent",
      question: "你同意吗?",
      answer: "同意",
      answeredAt: "2026-09-28T01:00:00.000Z",
      answeredBy: "owner",
    },
    heldTask = {
      ...task,
      taskId: "task-held",
      blockingAssessment: {
        taskId: "task-held",
        state: "blocked",
        label: "relations",
        blockers: [
          {
            relationId: "rel_0123456789abcdef",
            kind: "awaits",
            sourceTaskId: "task-held",
            personId: "owner",
            askKind: "acceptance",
            question: "请亲自上手验收",
          },
        ],
        warnings: [],
      },
    },
    decision = {
      decisionId: "dec-awaiting",
      title: "Awaiting decision",
      riskTier: "medium",
      urgency: "high",
      proposedAt: "2026-08-21T00:00:00.000Z",
    },
    agenda = {
      schema: "daemon.agenda/v1",
      todos: [],
      ok: true,
      command: "agenda",
      status: "ready",
      pinnedEntities: [],
      pinnedEntityOverflow: 0,
      awaitingYou: [awaits],
      answeredForYou: [answered],
      attentionItems: [
        {
          ref: "relation/rel_0123456789abcdef",
          title: "Held task",
          kind: "awaiting-you",
          region: "mine",
          workTaskId: null,
          attention: { score: 100, reasons: [{ label: "等你答复", contribution: 100 }] },
        },
      ],
      regionWeights: { mine: 13.14, stuck: 3, run: 3, review: 5, queue: 0, recent: 4, works: 8 },
      inFlight: [],
      stalled: [],
      awaitingRestart: [],
      awaitingRework: [],
      awaitingAdjudication: [execution],
      underReview: [],
      decisionReviewInProgress: [],
      awaitingDecisionReview: [],
      awaitingDecision: [decision],
      waitingOnOthers: [task, heldTask],
      dispatchable: [],
      page: { sourceLimit: 100, cursor: null, nextCursor: null },
      watermark: 1,
      sourceRevision: 1,
      warnings: [
        {
          code: "projection_missing",
          source: "generated-cache",
          severity: "warning",
          message: "Projection was rebuilt.",
        },
      ],
      summary: "球在别人手里 (1)",
    };
  assert.deepEqual(validateDaemonAgenda(agenda), []);
  const surfaceOverlap = {
    taskId: "task-left",
    title: "Left task",
    status: "active",
    targetTaskId: "task-right",
    targetTitle: "Right task",
    paths: ["packages/shared.ts"],
    confidence: "high",
  };
  assert.deepEqual(
    validateDaemonAgenda({ ...agenda, surfaceOverlaps: [surfaceOverlap], surfaceOverlapsTruncated: false }),
    [],
  );
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, waitingOnOthers: [{ ...task, pinned: "true" }] }), []);
  // Every task row names its work root (or null for a standalone task); a malformed label is refused.
  const { work: _unlabeled, ...withoutWork } = task;
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, waitingOnOthers: [withoutWork] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, waitingOnOthers: [{ ...task, work: { taskId: "" } }] }), []);
  // Each awaiting group admits only its own row shape: an execution row in the decision
  // group (the old mixed shape) and vice versa are both refused.
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingDecision: [execution] }), []);
  // In-progress Decision rows name each running reviewer and its recorded finding count (null until recorded).
  const reviewing = {
    ...decision,
    reviewers: [
      { dispatchId: "dispatch_a", reviewer: "独立评审乙", findingCount: 2 },
      { dispatchId: "dispatch_b", reviewer: null, findingCount: null },
    ],
  };
  assert.deepEqual(validateDaemonAgenda({ ...agenda, decisionReviewInProgress: [reviewing] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, decisionReviewInProgress: [decision] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingDecision: [reviewing] }), []);
  for (const reviewer of [
    { dispatchId: "dispatch_a", reviewer: "", findingCount: 0 },
    { dispatchId: "dispatch_a", reviewer: "r", findingCount: -1 },
    { dispatchId: "dispatch_a", reviewer: "r" },
  ])
    assert.notDeepEqual(
      validateDaemonAgenda({ ...agenda, decisionReviewInProgress: [{ ...decision, reviewers: [reviewer] }] }),
      [],
    );
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingAdjudication: [decision] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, underReview: [{ ...execution, pinned: "true" }] }), []);
  assert.notDeepEqual(
    validateDaemonAgenda({ ...agenda, awaitingDecision: [{ ...decision, riskTier: "extreme" }] }),
    [],
  );
  // awaitingRework is required now that the mixed shape is gone: omitting it is refused.
  const { awaitingRework: _omit, ...withoutRework } = agenda;
  assert.notDeepEqual(validateDaemonAgenda(withoutRework), []);
  // awaitingRestart rows carry the same task shape plus the shared completion next; a missing
  // command or a missing group is refused.
  assert.deepEqual(
    validateDaemonAgenda({ ...agenda, awaitingRestart: [{ ...task, next: "ha task start task-current" }] }),
    [],
  );
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingRestart: [{ ...task, next: "" }] }), []);
  const { awaitingRestart: _omitRestart, ...withoutRestart } = agenda;
  assert.notDeepEqual(validateDaemonAgenda(withoutRestart), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, undeclaredGroup: [] }), []);
  // awaitingYou rows carry a closed ask-kind and a task/decision source; the awaits blocker is its own shape.
  const { awaitingYou: _omitAwaits, ...withoutAwaits } = agenda;
  assert.notDeepEqual(validateDaemonAgenda(withoutAwaits), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, askKind: "ask" }] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, sourceRef: "fact/F-1" }] }), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, question: "" }] }), []);
  assert.deepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, wakeTaskId: "task-held" }] }), []);
  assert.notDeepEqual(
    validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, wakeTaskId: "different-task" }] }),
    [],
  );
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [{ ...awaits, wakeTaskId: 1 }] }), []);
  const { askedBy: _omitAskedBy, ...withoutAskedBy } = awaits;
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, awaitingYou: [withoutAskedBy] }), []);
  // answeredForYou rows carry the answer text; an empty answer or a non-task/decision source is refused.
  const { answeredForYou: _omitAnswered, ...withoutAnswered } = agenda;
  assert.notDeepEqual(validateDaemonAgenda(withoutAnswered), []);
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, answeredForYou: [{ ...answered, answer: "" }] }), []);
  assert.notDeepEqual(
    validateDaemonAgenda({ ...agenda, answeredForYou: [{ ...answered, sourceRef: "fact/F-1" }] }),
    [],
  );
  assert.notDeepEqual(validateDaemonAgenda({ ...agenda, answeredForYou: [awaits] }), []);
  const [awaitsBlocker] = heldTask.blockingAssessment.blockers;
  for (const blocker of [
    { ...awaitsBlocker, targetTaskId: "task-x" },
    { ...awaitsBlocker, askKind: "later" },
    { ...awaitsBlocker, kind: "depends-on" },
  ])
    assert.notDeepEqual(
      validateDaemonAgenda({
        ...agenda,
        waitingOnOthers: [{ ...heldTask, blockingAssessment: { ...heldTask.blockingAssessment, blockers: [blocker] } }],
      }),
      [],
    );
});
