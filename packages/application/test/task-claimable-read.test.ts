// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_SETTINGS_V1,
  REPLAY_TASK_GRAPH,
  assignmentRationale,
  type AssignmentRelationLike,
  type TaskLifecycleSnapshot,
  type TaskV2,
} from "@harness-anything/kernel";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract";
import type { BlockingAssessment, BlockingRelation } from "@harness-anything/kernel/internal/domain/task-blocking.ts";
import {
  assessCandidateTaskBlocking,
  extractDependencyTargetTaskIds,
  readClaimableTasks,
} from "@harness-anything/application/internal/queries/task-claimable-read.ts";

const NOW = "2026-12-03T00:00:00.000Z";
const EXPIRES_FUTURE = "2026-12-04T00:00:00.000Z";

function makeTask(taskId: string, status: TaskV2["status"] = "planned"): TaskV2 {
  return {
    schema: "task/v2",
    taskId,
    title: `Title ${taskId}`,
    taskClass: "standard",
    status,
    graph: REPLAY_TASK_GRAPH,
    currentNode: "implementation",
    iteration: 1,
    createdBy: { principal: { personId: "person_owner" }, executor: null },
    completionGateIds: [],
    presetSnapshotDigest: null,
    pinned: false,
    packageDisposition: "active",
    assignment: null,
  };
}

function makeSnapshot(task: TaskV2): TaskLifecycleSnapshot {
  return { ...emptyTaskLifecycleSnapshot(), revision: 1, task };
}

function makeEdge(
  overrides: Partial<BlockingRelation> &
    Pick<BlockingRelation, "relationId" | "sourceRef" | "targetRef" | "relationType">,
): BlockingRelation {
  return {
    direction: "directed",
    state: "active",
    strength: "strong",
    freshness: "current",
    ...overrides,
  };
}

function makeAssignment(taskId: string, nodeId = "node-one"): AssignmentRelationLike {
  return {
    sourceRef: `task/${taskId}`,
    targetRef: `node/${nodeId}`,
    relationType: "assigned-to",
    state: "active",
    rationale: assignmentRationale(EXPIRES_FUTURE),
  };
}

test("extractDependencyTargetTaskIds keeps only active/non-retired depends-on targets outside knownTaskIds", () => {
  const known = new Set(["task_a", "task_b"]);
  const targets = extractDependencyTargetTaskIds(known, [
    { relationType: "depends-on", state: "active", targetRef: "task/task_b" },
    { relationType: "depends-on", state: "active", targetRef: "task/task_upstream_1" },
    { relationType: "depends-on", state: "active", targetRef: "task/task_upstream_1" },
    { relationType: "depends-on", state: "retired", targetRef: "task/task_retired_target" },
    { relationType: "awaits", state: "active", targetRef: "person/person_owner" },
    { relationType: "depends-on", state: "active", targetRef: "decision/dec_1" },
  ]);
  assert.deepEqual(targets, ["task_upstream_1"]);
});

test("assessCandidateTaskBlocking reuses kernel blockingOf across depends-on, awaits, and degraded reads", () => {
  assert.deepEqual(assessCandidateTaskBlocking({ candidateTasks: [], relations: [] }), []);

  const blockedDependsOn = assessCandidateTaskBlocking({
    candidateTasks: [
      { taskId: "task_down", status: "planned" },
      { taskId: "task_free", status: "planned" },
    ],
    targetTasks: [{ taskId: "task_up", status: "in_review" }],
    relations: [
      makeEdge({
        relationId: "rel_dep",
        sourceRef: "task/task_down",
        targetRef: "task/task_up",
        relationType: "depends-on",
      }),
    ],
  });
  assert.equal(blockedDependsOn.find((row) => row.taskId === "task_down")?.state, "blocked");
  assert.equal(blockedDependsOn.find((row) => row.taskId === "task_free")?.state, "clear");

  const unlockedDependsOn = assessCandidateTaskBlocking({
    candidateTasks: [{ taskId: "task_down", status: "planned" }],
    targetTasks: [{ taskId: "task_up", status: "done" }],
    relations: [
      makeEdge({
        relationId: "rel_dep",
        sourceRef: "task/task_down",
        targetRef: "task/task_up",
        relationType: "depends-on",
      }),
    ],
  });
  assert.equal(unlockedDependsOn[0]?.state, "clear");

  const activeAwaits = assessCandidateTaskBlocking({
    candidateTasks: [{ taskId: "task_wait", status: "planned" }],
    relations: [
      makeEdge({
        relationId: "rel_awaits",
        sourceRef: "task/task_wait",
        targetRef: "person/person_owner",
        relationType: "awaits",
        rationale: "acceptance: confirm output",
      }),
    ],
  });
  assert.equal(activeAwaits[0]?.state, "blocked");

  const retiredAwaits = assessCandidateTaskBlocking({
    candidateTasks: [{ taskId: "task_wait", status: "planned" }],
    relations: [
      makeEdge({
        relationId: "rel_awaits",
        sourceRef: "task/task_wait",
        targetRef: "person/person_owner",
        relationType: "awaits",
        state: "retired",
        rationale: "acceptance: confirm output",
      }),
    ],
  });
  assert.equal(retiredAwaits[0]?.state, "clear");

  const missingTarget = assessCandidateTaskBlocking({
    candidateTasks: [{ taskId: "task_missing_up", status: "planned" }],
    targetTasks: [],
    relations: [
      makeEdge({
        relationId: "rel_missing",
        sourceRef: "task/task_missing_up",
        targetRef: "task/task_ghost",
        relationType: "depends-on",
      }),
    ],
  });
  assert.equal(missingTarget[0]?.state, "unknown");

  const loadingProjection = assessCandidateTaskBlocking({
    candidateTasks: [{ taskId: "task_free", status: "planned" }],
    relations: [],
    projection: { state: "loading" },
  });
  assert.equal(loadingProjection[0]?.state, "unknown");
});

test("readClaimableTasks excludes blocked and unknown rows from row.blockingAssessment or readBlockingAssessments", async () => {
  const baseRow = (taskId: string, blockingAssessment?: BlockingAssessment) => ({
    taskId,
    packagePath: `tasks/${taskId}`,
    generation: "v1" as const,
    workspaceRevision: 1,
    createdAt: NOW,
    completedAt: null,
    updatedAt: NOW,
    snapshot: makeSnapshot(makeTask(taskId)),
    ...(blockingAssessment ? { blockingAssessment } : {}),
  });
  const clearAssessment = (taskId: string): BlockingAssessment => ({
    taskId,
    state: "clear",
    label: "none",
    blockers: [],
    warnings: [],
  });
  const blockedAssessment = (taskId: string): BlockingAssessment => ({
    taskId,
    state: "blocked",
    label: "relations",
    blockers: [{ relationId: "rel_1", kind: "depends-on", sourceTaskId: taskId, targetTaskId: "task_up" }],
    warnings: [],
  });
  const unknownAssessment = (taskId: string): BlockingAssessment => ({
    taskId,
    state: "unknown",
    label: "unresolved",
    blockers: [],
    warnings: ["relation query loading"],
  });

  // 1. Pre-computed row.blockingAssessment (as returned by repo.tasks.list)
  const fromRowAssessment = await readClaimableTasks({
    settings: INITIAL_SETTINGS_V1,
    now: NOW,
    page: async () => ({
      status: "ready",
      rows: [
        baseRow("task_clear", clearAssessment("task_clear")),
        baseRow("task_blocked", blockedAssessment("task_blocked")),
        baseRow("task_unknown", unknownAssessment("task_unknown")),
      ],
      watermark: 1,
      sourceRevision: 1,
      warnings: [],
    }),
    readAssignments: async () => [
      makeAssignment("task_clear"),
      makeAssignment("task_blocked"),
      makeAssignment("task_unknown"),
    ],
    claimant: { personId: "person_owner", nodeId: "node-one", teamIds: [] },
    authorizeRepository: async () => ({ outcome: "allowed" }),
    authorizeTask: async () => ({ outcome: "allowed" }),
    codedError: (code, message) => Object.assign(new Error(message), { code }),
  });
  assert.deepEqual(
    fromRowAssessment.tasks.map((t) => t.taskId),
    ["task_clear"],
  );

  // 2. Callback readBlockingAssessments (when page rows do not carry blockingAssessment)
  let callbackCalledWith: readonly string[] = [];
  const fromCallback = await readClaimableTasks({
    settings: INITIAL_SETTINGS_V1,
    now: NOW,
    page: async () => ({
      status: "ready",
      rows: [baseRow("task_clear"), baseRow("task_blocked"), baseRow("task_other_node")],
      watermark: 1,
      sourceRevision: 1,
      warnings: [],
    }),
    readAssignments: async () => [
      makeAssignment("task_clear"),
      makeAssignment("task_blocked"),
      makeAssignment("task_other_node", "node-other"),
    ],
    readBlockingAssessments: async (tasks) => {
      callbackCalledWith = tasks.map((t) => t.taskId);
      return [clearAssessment("task_clear"), blockedAssessment("task_blocked")];
    },
    claimant: { personId: "person_owner", nodeId: "node-one", teamIds: [] },
    authorizeRepository: async () => ({ outcome: "allowed" }),
    authorizeTask: async () => ({ outcome: "allowed" }),
    codedError: (code, message) => Object.assign(new Error(message), { code }),
  });
  assert.deepEqual(callbackCalledWith, ["task_clear", "task_blocked"], "only claimant-matched candidates are assessed");
  assert.deepEqual(
    fromCallback.tasks.map((t) => t.taskId),
    ["task_clear"],
  );

  // 3. Zero matching candidates skips readBlockingAssessments completely
  let zeroCalls = 0;
  const emptyResult = await readClaimableTasks({
    settings: INITIAL_SETTINGS_V1,
    now: NOW,
    page: async () => ({
      status: "ready",
      rows: [baseRow("task_other_node")],
      watermark: 1,
      sourceRevision: 1,
      warnings: [],
    }),
    readAssignments: async () => [makeAssignment("task_other_node", "node-other")],
    readBlockingAssessments: async () => {
      zeroCalls += 1;
      return [];
    },
    claimant: { personId: "person_owner", nodeId: "node-one", teamIds: [] },
    authorizeRepository: async () => ({ outcome: "allowed" }),
    authorizeTask: async () => ({ outcome: "allowed" }),
    codedError: (code, message) => Object.assign(new Error(message), { code }),
  });
  assert.deepEqual(emptyResult.tasks, []);
  assert.equal(zeroCalls, 0);
});

function claimRow(taskId: string, status: TaskV2["status"] = "planned") {
  return {
    taskId,
    packagePath: `tasks/${taskId}`,
    generation: "v1" as const,
    workspaceRevision: 1,
    createdAt: NOW,
    completedAt: null,
    updatedAt: NOW,
    snapshot: makeSnapshot(makeTask(taskId, status)),
  };
}

test("a denied repository asks task permission only for startable rows, in bounded concurrent batches", async () => {
  const startable = Array.from({ length: 40 }, (_, index) => claimRow(`task_open_${String(index).padStart(2, "0")}`));
  const closed = Array.from({ length: 200 }, (_, index) => claimRow(`task_done_${String(index)}`, "done"));
  const queries: unknown[] = [];
  const asked: string[] = [];
  let inFlight = 0,
    peak = 0;
  const result = await readClaimableTasks({
    settings: INITIAL_SETTINGS_V1,
    now: NOW,
    page: async (query) => {
      queries.push(query);
      // A backend honoring openOnly skips the closed history entirely.
      return {
        status: "ready",
        rows: query.openOnly ? startable : [...startable, ...closed],
        watermark: 1,
        sourceRevision: 1,
        warnings: [],
      };
    },
    readAssignments: async () => startable.map(({ taskId }) => makeAssignment(taskId)),
    claimant: { personId: "person_owner", nodeId: "node-one", teamIds: [] },
    authorizeRepository: async () => ({ outcome: "denied" }),
    authorizeTask: async (taskId) => {
      asked.push(taskId);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { outcome: taskId.endsWith("7") ? "allowed" : "denied" };
    },
    codedError: (code, message) => Object.assign(new Error(message), { code }),
  });
  assert.deepEqual(queries, [{ activePackagesOnly: true, statusSource: "raw", openOnly: true, limit: 500 }]);
  assert.equal(asked.length, 40, "closed rows never ask for permission");
  assert.ok(peak > 1 && peak <= 16, `peak concurrency ${String(peak)}`);
  assert.deepEqual(
    result.tasks.map(({ taskId }) => taskId),
    ["task_open_07", "task_open_17", "task_open_27", "task_open_37"],
  );
});

test("the denial answer is unchanged: a permitted closed task still means the repository is not denied", async () => {
  const run = (allowed: (taskId: string) => boolean) =>
    readClaimableTasks({
      settings: INITIAL_SETTINGS_V1,
      now: NOW,
      page: async (query) => ({
        status: "ready",
        rows: query.openOnly
          ? [claimRow("task_open")]
          : [claimRow("task_open"), claimRow("task_done", "done"), claimRow("task_cancelled", "cancelled")],
        watermark: 1,
        sourceRevision: 1,
        warnings: [],
      }),
      readAssignments: async () => [makeAssignment("task_open")],
      claimant: { personId: "person_owner", nodeId: "node-one", teamIds: [] },
      authorizeRepository: async () => ({ outcome: "denied" }),
      authorizeTask: async (taskId) => ({ outcome: allowed(taskId) ? "allowed" : "denied" }),
      codedError: (code, message) => Object.assign(new Error(message), { code }),
    });
  assert.deepEqual((await run((taskId) => taskId === "task_done")).tasks, []);
  await assert.rejects(
    run(() => false),
    { code: "authorization_denied" },
  );
  assert.deepEqual(
    (await run((taskId) => taskId === "task_open")).tasks.map(({ taskId }) => taskId),
    ["task_open"],
  );
});
