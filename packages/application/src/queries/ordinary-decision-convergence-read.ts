import {
  evaluateOrdinaryDecisionConvergence,
  materializationEntityRef,
  type CanonicalMaterializationState,
  type DecisionListFilters,
  type DecisionProjectionRow,
  type OrdinaryDecisionConvergenceReason,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import type {
  MaterializationEntityState,
  MaterializationRelation,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";

export type OrdinaryDecisionConvergenceProjection = Pick<
  TaskProjectionQueries,
  "listDecisions" | "readDecisions" | "readRelationQuery" | "readTaskStatuses"
>;

export interface OrdinaryDecisionConvergenceEntry {
  readonly decisionId: string;
  readonly title: string;
  readonly state: DecisionProjectionRow["state"];
  readonly decisionClass: DecisionProjectionRow["decisionClass"];
  readonly materializationState: CanonicalMaterializationState;
  readonly converged: boolean;
  readonly reason: OrdinaryDecisionConvergenceReason;
  readonly derivedTaskRefs: readonly string[];
  readonly activeHoldCount: number;
  readonly activeHoldRefs: readonly string[];
}

export interface OrdinaryDecisionConvergenceSummary {
  readonly evaluatedInEffectCount: number;
  readonly standingPolicyExemptCount: number;
  readonly candidateCount: number;
  readonly retainedNoDerivedTasksCount: number;
  readonly retainedActiveHoldsCount: number;
  readonly retainedUnsettledTasksCount: number;
}

export interface OrdinaryDecisionConvergenceReport {
  readonly schema: "ordinary-decision-convergence-report/v1";
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly watermark: number;
  readonly sourceRevision: number;
  readonly candidates: readonly OrdinaryDecisionConvergenceEntry[];
  readonly retained: readonly OrdinaryDecisionConvergenceEntry[];
  readonly summary: OrdinaryDecisionConvergenceSummary;
}

export interface OrdinaryDecisionConvergenceQueryOptions {
  readonly decisionIds?: readonly string[];
  readonly includeRetained?: boolean;
  readonly limit?: number;
}

const DEFAULT_PAGE_LIMIT = 500;

/**
 * Audit `in_effect` ordinary Decisions at a single projection cut to identify those whose
 * derived/implementing tasks have all reached terminal state with zero active holds.
 */
export function readOrdinaryDecisionConvergenceCandidates(
  projection: OrdinaryDecisionConvergenceProjection,
  options: OrdinaryDecisionConvergenceQueryOptions = {},
): OrdinaryDecisionConvergenceReport {
  const inEffectRead = collectDecisionsByState(projection, "in_effect");
  const proposedRead = collectDecisionsByState(projection, "proposed");
  const requestedIds = options.decisionIds ? new Set(options.decisionIds) : null;
  const targetDecisions = requestedIds
    ? inEffectRead.decisions.filter(({ decisionId }) => requestedIds.has(decisionId))
    : inEffectRead.decisions;

  const relationRead = projection.readRelationQuery({ state: "active" });
  const relationsByDecision = new Map<string, MaterializationRelation[]>();
  const targetRefs = new Set(targetDecisions.map(({ decisionId }) => `decision/${decisionId}`));
  const referencedTaskIds = new Set<string>();

  for (const row of relationRead.rows) {
    const source = materializationEntityRef(row.sourceRef);
    const target = materializationEntityRef(row.targetRef);
    if (!targetRefs.has(source) && !targetRefs.has(target)) continue;
    const edge: MaterializationRelation = {
      source: row.sourceRef,
      target: row.targetRef,
      type: row.relationType as MaterializationRelation["type"],
      state: row.state,
    };
    if (targetRefs.has(source)) pushRelation(relationsByDecision, source, edge);
    if (targetRefs.has(target) && target !== source) pushRelation(relationsByDecision, target, edge);
    const sourceTask = source.match(/^task\/(.+)$/u)?.[1];
    const targetTask = target.match(/^task\/(.+)$/u)?.[1];
    if (sourceTask) referencedTaskIds.add(sourceTask);
    if (targetTask) referencedTaskIds.add(targetTask);
  }

  const taskIds = [...referencedTaskIds].sort();
  const taskStatusRead = taskIds.length
    ? projection.readTaskStatuses(taskIds)
    : {
        status: "ready" as const,
        rows: [],
        watermark: inEffectRead.watermark,
        sourceRevision: inEffectRead.sourceRevision,
      };

  const states = new Map<string, MaterializationEntityState>();
  for (const decision of [...inEffectRead.decisions, ...proposedRead.decisions]) {
    const ref = `decision/${decision.decisionId}`;
    states.set(ref, {
      ref,
      kind: "decision",
      state: decision.state,
      decisionClass: decision.decisionClass,
    });
  }
  for (const row of taskStatusRead.rows) {
    if (row.status === null) continue;
    const ref = `task/${row.taskId}`;
    states.set(ref, { ref, kind: "task", state: row.status });
  }

  const candidates: OrdinaryDecisionConvergenceEntry[] = [];
  const retained: OrdinaryDecisionConvergenceEntry[] = [];
  let standingPolicyExemptCount = 0;
  let retainedNoDerivedTasksCount = 0;
  let retainedActiveHoldsCount = 0;
  let retainedUnsettledTasksCount = 0;

  const sortedDecisions = [...targetDecisions].sort((left, right) =>
    left.decisionId < right.decisionId ? -1 : left.decisionId > right.decisionId ? 1 : 0,
  );

  for (const decision of sortedDecisions) {
    const ref = `decision/${decision.decisionId}`;
    const entity: MaterializationEntityState = {
      ref,
      kind: "decision",
      state: decision.state,
      decisionClass: decision.decisionClass,
    };
    const verdict = evaluateOrdinaryDecisionConvergence(entity, relationsByDecision.get(ref) ?? [], states);
    const entry: OrdinaryDecisionConvergenceEntry = {
      decisionId: decision.decisionId,
      title: decision.title,
      state: decision.state,
      decisionClass: decision.decisionClass,
      materializationState: decision.materializationState ?? "materialized",
      converged: verdict.converged,
      reason: verdict.reason,
      derivedTaskRefs: verdict.derivedTaskRefs,
      activeHoldCount: verdict.activeHoldCount,
      activeHoldRefs: verdict.activeHoldRefs,
    };
    if (verdict.converged) {
      candidates.push(entry);
      continue;
    }
    if (verdict.reason === "standing_policy_exempt") {
      standingPolicyExemptCount += 1;
      continue;
    }
    if (verdict.reason === "no_derived_tasks") retainedNoDerivedTasksCount += 1;
    else if (verdict.reason === "active_materialization_holds") retainedActiveHoldsCount += 1;
    else if (verdict.reason === "unsettled_derived_task") retainedUnsettledTasksCount += 1;
    if (options.includeRetained !== false) retained.push(entry);
  }

  const limit =
    typeof options.limit === "number" && Number.isSafeInteger(options.limit) && options.limit >= 0
      ? options.limit
      : undefined;
  const boundedCandidates = limit === undefined ? candidates : candidates.slice(0, limit);
  const status =
    inEffectRead.status === "ready" &&
    proposedRead.status === "ready" &&
    relationRead.status === "ready" &&
    taskStatusRead.status === "ready"
      ? "ready"
      : "pending";
  const watermark = Math.min(
    inEffectRead.watermark,
    proposedRead.watermark,
    relationRead.watermark,
    taskStatusRead.watermark,
  );
  const sourceRevision = Math.max(
    inEffectRead.sourceRevision,
    proposedRead.sourceRevision,
    relationRead.sourceRevision,
    taskStatusRead.sourceRevision,
  );

  return {
    schema: "ordinary-decision-convergence-report/v1",
    status,
    watermark,
    sourceRevision,
    candidates: boundedCandidates,
    retained,
    summary: {
      evaluatedInEffectCount: sortedDecisions.length,
      standingPolicyExemptCount,
      candidateCount: candidates.length,
      retainedNoDerivedTasksCount,
      retainedActiveHoldsCount,
      retainedUnsettledTasksCount,
    },
  };
}

function collectDecisionsByState(
  projection: Pick<TaskProjectionQueries, "listDecisions">,
  state: NonNullable<DecisionListFilters["state"]>,
): {
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly watermark: number;
  readonly sourceRevision: number;
  readonly decisions: readonly DecisionProjectionRow[];
} {
  const decisions: DecisionProjectionRow[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let status: ProjectionStatus.ReadSetProjectionCut["status"] = "ready";
  let watermark = Number.POSITIVE_INFINITY;
  let sourceRevision = 0;

  // Terminates when page.nextCursor is absent or repeats (bounded cursor progression).
  for (;;) {
    const read = projection.listDecisions({
      state,
      withBody: false,
      limit: DEFAULT_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    if (read.status !== "ready") status = "pending";
    watermark = Math.min(watermark, read.watermark);
    sourceRevision = Math.max(sourceRevision, read.sourceRevision);
    decisions.push(...read.decisions);
    const nextCursor = read.page?.nextCursor ?? null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    status,
    watermark: Number.isFinite(watermark) ? watermark : 0,
    sourceRevision,
    decisions,
  };
}

function pushRelation(map: Map<string, MaterializationRelation[]>, key: string, edge: MaterializationRelation): void {
  const list = map.get(key);
  if (list) list.push(edge);
  else map.set(key, [edge]);
}
