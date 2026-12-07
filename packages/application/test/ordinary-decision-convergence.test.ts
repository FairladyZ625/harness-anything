import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionProjectionRow } from "@harness-anything/kernel";
import {
  readOrdinaryDecisionConvergenceCandidates,
  type OrdinaryDecisionConvergenceProjection,
} from "../src/queries/ordinary-decision-convergence-read.ts";
import {
  planOrdinaryDecisionRetirements,
  settleOrdinaryDecisionRetirements,
  type OrdinaryDecisionRetireTransitionAction,
} from "../src/commands/ordinary-decision-retire-settlement.ts";

function decisionRow(decisionId: string, overrides: Partial<DecisionProjectionRow> = {}): DecisionProjectionRow {
  return {
    schema: "decision-row/v1",
    decisionId,
    path: `decisions/decision-${decisionId}/decision.md`,
    state: "in_effect",
    title: `Decision ${decisionId}`,
    question: "Question?",
    riskTier: "low",
    urgency: "low",
    vertical: "software/coding",
    preset: "default",
    decisionClass: "ordinary",
    appliesTo: { modules: ["packages/application"], productLines: ["harness-anything"] },
    proposer: { principal: { personId: "person_owner" }, executor: null },
    arbiter: { principal: { personId: "person_owner" }, executor: null },
    proposedAt: "2026-12-01T00:00:00.000Z",
    decidedAt: "2026-12-01T01:00:00.000Z",
    workspaceRevision: 10,
    chosen: [{ id: "CH1", text: "Choose A" }],
    rejected: [],
    claims: [],
    provenance: [],
    judgmentConsents: [],
    reviews: [],
    reviewResponses: [],
    reviewOverrides: [],
    relations: [],
    body: null,
    materializationState: "materialized",
    capabilities: [],
    claimsOpen: true,
    ...overrides,
  };
}

function makeFixtureProjection(input: {
  readonly decisions: readonly DecisionProjectionRow[];
  readonly relations: readonly {
    readonly sourceRef: string;
    readonly targetRef: string;
    readonly relationType: string;
    readonly state?: string;
  }[];
  readonly taskStatuses: Readonly<Record<string, string | null>>;
  readonly pageSize?: number;
}): OrdinaryDecisionConvergenceProjection {
  const pageSize = input.pageSize ?? 500;
  return {
    listDecisions: (filters) => {
      const matching = input.decisions.filter((row) => !filters.state || row.state === filters.state);
      const start = filters.cursor ? Number(filters.cursor) : 0;
      const slice = matching.slice(start, start + pageSize);
      const next = start + slice.length < matching.length ? String(start + slice.length) : null;
      return {
        status: "ready",
        watermark: 42,
        sourceRevision: 42,
        decisions: slice,
        page: { limit: pageSize, nextCursor: next, totalCount: matching.length },
      } as ReturnType<OrdinaryDecisionConvergenceProjection["listDecisions"]>;
    },
    readDecisions: (ids) => ({
      status: "ready",
      watermark: 42,
      sourceRevision: 42,
      decisions: ids
        .map((id) => input.decisions.find((row) => row.decisionId === id))
        .filter((row): row is DecisionProjectionRow => row !== undefined),
    }),
    readRelationQuery: () => ({
      status: "ready",
      watermark: 42,
      sourceRevision: 42,
      rows: input.relations.map((row, index) => ({
        relationId: `rel_${index}`,
        sourceRef: row.sourceRef,
        targetRef: row.targetRef,
        relationType: row.relationType,
        direction: "directed",
        strength: row.relationType === "relates" ? "weak" : "strong",
        origin: "declared",
        rationale: "fixture",
        state: row.state ?? "active",
        ownerRef: row.sourceRef,
        sourcePath: "",
        targetPath: "",
        workspaceRevision: 42,
      })),
    }),
    readTaskStatuses: (taskIds = []) => ({
      status: "ready",
      watermark: 42,
      sourceRevision: 42,
      rows: taskIds.map((taskId) => ({
        taskId,
        status: Object.hasOwn(input.taskStatuses, taskId) ? input.taskStatuses[taskId]! : null,
      })),
    }),
  } as OrdinaryDecisionConvergenceProjection;
}

test("readOrdinaryDecisionConvergenceCandidates classifies converged, zero-task, active-hold, unsettled, and standing_policy decisions across pages", () => {
  const projection = makeFixtureProjection({
    pageSize: 2,
    decisions: [
      decisionRow("dec_CONVERGED", { materializationState: "dematerialized_terminal" }),
      decisionRow("dec_ZERO_TASKS"),
      decisionRow("dec_ACTIVE_TASK"),
      decisionRow("dec_HELD_BY_CHILD"),
      decisionRow("dec_CHILD_PROPOSED", { state: "proposed" }),
      decisionRow("dec_UNKNOWN_TASK"),
      decisionRow("dec_STANDING", { decisionClass: "standing_policy" }),
    ],
    relations: [
      { sourceRef: "decision/dec_CONVERGED/CH1", targetRef: "task/task_done", relationType: "derives" },
      { sourceRef: "task/task_cancelled", targetRef: "decision/dec_CONVERGED", relationType: "implements" },
      { sourceRef: "decision/dec_ACTIVE_TASK/CH1", targetRef: "task/task_active", relationType: "derives" },
      { sourceRef: "decision/dec_HELD_BY_CHILD/CH1", targetRef: "task/task_done", relationType: "derives" },
      { sourceRef: "decision/dec_CHILD_PROPOSED", targetRef: "decision/dec_HELD_BY_CHILD", relationType: "refines" },
      { sourceRef: "decision/dec_UNKNOWN_TASK/CH1", targetRef: "task/task_missing", relationType: "derives" },
      { sourceRef: "decision/dec_STANDING/CH1", targetRef: "task/task_done", relationType: "derives" },
    ],
    taskStatuses: {
      task_done: "done",
      task_cancelled: "cancelled",
      task_active: "active",
      task_missing: null,
    },
  });

  const report = readOrdinaryDecisionConvergenceCandidates(projection);
  assert.equal(report.schema, "ordinary-decision-convergence-report/v1");
  assert.equal(report.status, "ready");
  assert.deepEqual(
    report.candidates.map((entry) => entry.decisionId),
    ["dec_CONVERGED"],
  );
  assert.deepEqual(report.candidates[0]?.derivedTaskRefs, ["task/task_cancelled", "task/task_done"]);
  assert.equal(report.candidates[0]?.materializationState, "dematerialized_terminal");

  const retainedById = new Map(report.retained.map((entry) => [entry.decisionId, entry]));
  assert.equal(retainedById.get("dec_ZERO_TASKS")?.reason, "no_derived_tasks");
  assert.equal(retainedById.get("dec_ACTIVE_TASK")?.reason, "active_materialization_holds");
  assert.deepEqual(retainedById.get("dec_ACTIVE_TASK")?.activeHoldRefs, ["task/task_active"]);
  assert.equal(retainedById.get("dec_HELD_BY_CHILD")?.reason, "active_materialization_holds");
  assert.deepEqual(retainedById.get("dec_HELD_BY_CHILD")?.activeHoldRefs, ["decision/dec_CHILD_PROPOSED"]);
  assert.equal(retainedById.get("dec_UNKNOWN_TASK")?.reason, "unsettled_derived_task");
  assert.equal(retainedById.has("dec_STANDING"), false);

  assert.deepEqual(report.summary, {
    evaluatedInEffectCount: 6,
    standingPolicyExemptCount: 1,
    candidateCount: 1,
    retainedNoDerivedTasksCount: 1,
    retainedActiveHoldsCount: 2,
    retainedUnsettledTasksCount: 1,
  });
});

test("readOrdinaryDecisionConvergenceCandidates handles empty decision list cleanly", () => {
  const projection = makeFixtureProjection({ decisions: [], relations: [], taskStatuses: {} });
  const report = readOrdinaryDecisionConvergenceCandidates(projection);
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.retained, []);
  assert.equal(report.summary.evaluatedInEffectCount, 0);
});

test("planOrdinaryDecisionRetirements and settleOrdinaryDecisionRetirements enforce convergence guards and route through executeTransition", async () => {
  const projection = makeFixtureProjection({
    decisions: [
      decisionRow("dec_CONVERGED"),
      decisionRow("dec_FAIL_AUTH"),
      decisionRow("dec_ZERO_TASKS"),
      decisionRow("dec_STANDING", { decisionClass: "standing_policy" }),
    ],
    relations: [
      { sourceRef: "decision/dec_CONVERGED/CH1", targetRef: "task/task_done", relationType: "derives" },
      { sourceRef: "decision/dec_FAIL_AUTH/CH1", targetRef: "task/task_done", relationType: "derives" },
      { sourceRef: "decision/dec_STANDING/CH1", targetRef: "task/task_done", relationType: "derives" },
    ],
    taskStatuses: { task_done: "done" },
  });

  const plan = planOrdinaryDecisionRetirements(projection, {
    decisionIds: ["dec_CONVERGED", "dec_FAIL_AUTH", "dec_ZERO_TASKS", "dec_STANDING", "dec_MISSING"],
  });
  assert.deepEqual(
    plan.eligible.map((item) => item.decisionId),
    ["dec_CONVERGED", "dec_FAIL_AUTH"],
  );
  assert.deepEqual(
    plan.rejected.map((item) => [item.decisionId, item.reason]),
    [
      ["dec_ZERO_TASKS", "no_derived_tasks"],
      ["dec_STANDING", "standing_policy_exempt"],
      ["dec_MISSING", "not_found"],
    ],
  );

  // Dry-run executes nothing
  const executed: OrdinaryDecisionRetireTransitionAction[] = [];
  const preview = await settleOrdinaryDecisionRetirements({
    projection,
    decisionIds: ["dec_CONVERGED", "dec_STANDING"],
    dryRun: true,
    executeTransition: (action) => {
      executed.push(action);
      return { outcome: "applied", opId: "op_1" };
    },
  });
  assert.equal(preview.dryRun, true);
  assert.equal(executed.length, 0);
  assert.equal(preview.planned.length, 1);
  assert.equal(preview.rejected.length, 1);

  // Live run dispatches canonical decision-transition actions and surfaces failures without swallowing
  const live = await settleOrdinaryDecisionRetirements({
    projection,
    decisionIds: ["dec_CONVERGED", "dec_FAIL_AUTH", "dec_STANDING"],
    dryRun: false,
    reason: "Batch retirement after all tasks closed.",
    executeTransition: (action) => {
      executed.push(action);
      if (action.decisionId === "dec_FAIL_AUTH") {
        const error = new Error("actor unauthorized") as Error & { code: string };
        error.code = "actor_unauthorized";
        throw error;
      }
      return { outcome: "applied", opId: `op_${action.decisionId}` };
    },
  });
  assert.equal(live.dryRun, false);
  assert.deepEqual(executed, [
    {
      kind: "decision-transition",
      decisionId: "dec_CONVERGED",
      targetState: "outcome_retired",
      reason: "Batch retirement after all tasks closed.",
    },
    {
      kind: "decision-transition",
      decisionId: "dec_FAIL_AUTH",
      targetState: "outcome_retired",
      reason: "Batch retirement after all tasks closed.",
    },
  ]);
  assert.deepEqual(live.settled, [{ decisionId: "dec_CONVERGED", outcome: "applied", opId: "op_dec_CONVERGED" }]);
  assert.deepEqual(live.failed, [
    { decisionId: "dec_FAIL_AUTH", code: "actor_unauthorized", message: "actor unauthorized" },
  ]);
  assert.deepEqual(
    live.rejected.map((item) => item.decisionId),
    ["dec_STANDING"],
  );
});
