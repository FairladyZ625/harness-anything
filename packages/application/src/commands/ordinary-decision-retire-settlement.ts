import {
  consumeKnownError,
  evaluateOrdinaryDecisionConvergence,
  materializationEntityRef,
  type OrdinaryDecisionConvergenceReason,
} from "@harness-anything/kernel";
import type {
  MaterializationEntityState,
  MaterializationRelation,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import {
  readOrdinaryDecisionConvergenceCandidates,
  type OrdinaryDecisionConvergenceProjection,
} from "../queries/ordinary-decision-convergence-read.ts";

export interface OrdinaryDecisionRetireTransitionAction {
  readonly kind: "decision-transition";
  readonly decisionId: string;
  readonly targetState: "outcome_retired";
  readonly reason: string;
}

export interface PlannedOrdinaryDecisionRetirement {
  readonly decisionId: string;
  readonly title: string;
  readonly derivedTaskRefs: readonly string[];
  readonly action: OrdinaryDecisionRetireTransitionAction;
}

export type OrdinaryDecisionRetirementRejectionReason = OrdinaryDecisionConvergenceReason | "not_found";

export interface RejectedOrdinaryDecisionRetirement {
  readonly decisionId: string;
  readonly reason: OrdinaryDecisionRetirementRejectionReason;
  readonly activeHoldRefs: readonly string[];
}

export interface OrdinaryDecisionRetirementPlan {
  readonly schema: "ordinary-decision-retire-plan/v1";
  readonly eligible: readonly PlannedOrdinaryDecisionRetirement[];
  readonly rejected: readonly RejectedOrdinaryDecisionRetirement[];
}

export interface OrdinaryDecisionRetirementPlanOptions {
  readonly decisionIds?: readonly string[];
  readonly reason?: string;
  readonly limit?: number;
}

export interface SettledOrdinaryDecisionRetirement {
  readonly decisionId: string;
  readonly outcome: string;
  readonly opId?: string;
}

export interface FailedOrdinaryDecisionRetirement {
  readonly decisionId: string;
  readonly code: string;
  readonly message: string;
}

export interface OrdinaryDecisionRetirementSettlementResult {
  readonly schema: "ordinary-decision-retire-settlement/v1";
  readonly dryRun: boolean;
  readonly planned: readonly PlannedOrdinaryDecisionRetirement[];
  readonly rejected: readonly RejectedOrdinaryDecisionRetirement[];
  readonly settled: readonly SettledOrdinaryDecisionRetirement[];
  readonly failed: readonly FailedOrdinaryDecisionRetirement[];
}

export interface SettleOrdinaryDecisionRetirementsInput extends OrdinaryDecisionRetirementPlanOptions {
  readonly projection: OrdinaryDecisionConvergenceProjection;
  readonly dryRun?: boolean;
  /** Authorized transition executor that routes through the canonical `decision-transition` / `decision-admission.ts` boundary. */
  readonly executeTransition?: (
    action: OrdinaryDecisionRetireTransitionAction,
  ) =>
    | Promise<{ readonly outcome: string; readonly opId?: string }>
    | { readonly outcome: string; readonly opId?: string };
}

const DEFAULT_RETIRE_REASON =
  "All derived/implementing tasks reached terminal state with zero active materialization holds.";

/**
 * Plan controlled `outcome_retired` transitions for converged `ordinary` Decisions.
 * Re-verifies every target against `evaluateOrdinaryDecisionConvergence` at the current cut
 * so `standing_policy`, zero-derived-task, and actively held Decisions are always rejected.
 */
export function planOrdinaryDecisionRetirements(
  projection: OrdinaryDecisionConvergenceProjection,
  options: OrdinaryDecisionRetirementPlanOptions = {},
): OrdinaryDecisionRetirementPlan {
  const reason = options.reason?.trim() || DEFAULT_RETIRE_REASON;
  if (!options.decisionIds) {
    const report = readOrdinaryDecisionConvergenceCandidates(projection, {
      includeRetained: false,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return {
      schema: "ordinary-decision-retire-plan/v1",
      eligible: report.candidates.map((candidate) => ({
        decisionId: candidate.decisionId,
        title: candidate.title,
        derivedTaskRefs: candidate.derivedTaskRefs,
        action: {
          kind: "decision-transition",
          decisionId: candidate.decisionId,
          targetState: "outcome_retired",
          reason,
        },
      })),
      rejected: [],
    };
  }

  const uniqueIds = [...new Set(options.decisionIds)];
  const read = uniqueIds.length ? projection.readDecisions(uniqueIds, false) : { decisions: [] };
  const byId = new Map(read.decisions.map((decision) => [decision.decisionId, decision]));
  const relationRead = projection.readRelationQuery({ state: "active" });
  const targetRefs = new Set(uniqueIds.map((id) => `decision/${id}`));
  const relationsByDecision = new Map<string, MaterializationRelation[]>();
  const referencedTaskIds = new Set<string>();
  const referencedDecisionIds = new Set<string>();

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
    const sourceDecision = source.match(/^decision\/([^/]+)$/u)?.[1];
    const targetDecision = target.match(/^decision\/([^/]+)$/u)?.[1];
    if (sourceTask) referencedTaskIds.add(sourceTask);
    if (targetTask) referencedTaskIds.add(targetTask);
    if (sourceDecision && !byId.has(sourceDecision)) referencedDecisionIds.add(sourceDecision);
    if (targetDecision && !byId.has(targetDecision)) referencedDecisionIds.add(targetDecision);
  }

  const extraDecisions = referencedDecisionIds.size
    ? projection.readDecisions([...referencedDecisionIds].sort(), false).decisions
    : [];
  const taskStatuses = referencedTaskIds.size ? projection.readTaskStatuses([...referencedTaskIds].sort()).rows : [];

  const states = new Map<string, MaterializationEntityState>();
  for (const decision of [...read.decisions, ...extraDecisions]) {
    const ref = `decision/${decision.decisionId}`;
    states.set(ref, {
      ref,
      kind: "decision",
      state: decision.state,
      decisionClass: decision.decisionClass,
    });
  }
  for (const row of taskStatuses) {
    if (row.status === null) continue;
    const ref = `task/${row.taskId}`;
    states.set(ref, { ref, kind: "task", state: row.status });
  }

  const eligible: PlannedOrdinaryDecisionRetirement[] = [];
  const rejected: RejectedOrdinaryDecisionRetirement[] = [];
  for (const decisionId of uniqueIds) {
    const decision = byId.get(decisionId);
    if (!decision) {
      rejected.push({ decisionId, reason: "not_found", activeHoldRefs: [] });
      continue;
    }
    const ref = `decision/${decisionId}`;
    const verdict = evaluateOrdinaryDecisionConvergence(
      { ref, kind: "decision", state: decision.state, decisionClass: decision.decisionClass },
      relationsByDecision.get(ref) ?? [],
      states,
    );
    if (!verdict.converged) {
      rejected.push({ decisionId, reason: verdict.reason, activeHoldRefs: verdict.activeHoldRefs });
      continue;
    }
    eligible.push({
      decisionId,
      title: decision.title,
      derivedTaskRefs: verdict.derivedTaskRefs,
      action: {
        kind: "decision-transition",
        decisionId,
        targetState: "outcome_retired",
        reason,
      },
    });
  }

  const limit =
    typeof options.limit === "number" && Number.isSafeInteger(options.limit) && options.limit >= 0
      ? options.limit
      : undefined;
  return {
    schema: "ordinary-decision-retire-plan/v1",
    eligible: limit === undefined ? eligible : eligible.slice(0, limit),
    rejected,
  };
}

/**
 * Execute or preview controlled batch retirement for converged `ordinary` Decisions.
 * Defaults to `dryRun: true`; live execution routes every transition through `executeTransition`
 * so `decision-admission.ts` and daemon authorization are never bypassed.
 */
export async function settleOrdinaryDecisionRetirements(
  input: SettleOrdinaryDecisionRetirementsInput,
): Promise<OrdinaryDecisionRetirementSettlementResult> {
  const dryRun = input.dryRun !== false;
  const plan = planOrdinaryDecisionRetirements(input.projection, input);
  if (dryRun) {
    return {
      schema: "ordinary-decision-retire-settlement/v1",
      dryRun: true,
      planned: plan.eligible,
      rejected: plan.rejected,
      settled: [],
      failed: [],
    };
  }
  if (!input.executeTransition) {
    throw new Error("settleOrdinaryDecisionRetirements requires executeTransition when dryRun is false.");
  }
  const settled: SettledOrdinaryDecisionRetirement[] = [];
  const failed: FailedOrdinaryDecisionRetirement[] = [];
  for (const entry of plan.eligible) {
    try {
      const receipt = await input.executeTransition(entry.action);
      settled.push({
        decisionId: entry.decisionId,
        outcome: receipt.outcome,
        ...(receipt.opId ? { opId: receipt.opId } : {}),
      });
    } catch (error) {
      consumeKnownError(error);
      const coded = error as { readonly code?: unknown; readonly message?: unknown };
      failed.push({
        decisionId: entry.decisionId,
        code: typeof coded?.code === "string" ? coded.code : "transition_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    schema: "ordinary-decision-retire-settlement/v1",
    dryRun: false,
    planned: plan.eligible,
    rejected: plan.rejected,
    settled,
    failed,
  };
}

function pushRelation(map: Map<string, MaterializationRelation[]>, key: string, edge: MaterializationRelation): void {
  const list = map.get(key);
  if (list) list.push(edge);
  else map.set(key, [edge]);
}
