import { supersededFactRefs } from "./fact-liveness.ts";
import { relationIsCurrent, type RelationStrength } from "./entity-relation.ts";
import type { RelationFreshness } from "./entity-freshness.ts";

export interface CoverageDecision {
  readonly ref: string;
  readonly state: string;
  readonly decisionClass: string;
  readonly appliesTo: { readonly modules: readonly string[]; readonly productLines: readonly string[]; readonly actions?: readonly string[] };
  readonly claims: readonly {
    readonly ref: string;
    readonly loadBearing: boolean;
    readonly fulfillment: "evidenced" | "delivered" | "standing-policy" | "standing_policy" | null;
  }[];
}
export interface CoverageTask {
  readonly ref: string;
  readonly status: string;
}
export interface CoverageRelation {
  readonly relationId: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relationType: string;
  readonly state: string;
  readonly strength: RelationStrength;
  readonly freshness: RelationFreshness;
}
export interface CoverageResult {
  readonly decisionRef: string;
  readonly claimRef: string;
  readonly status: "covered" | "uncovered";
  readonly covered: boolean;
  readonly fulfillment: "evidenced" | "delivered" | "standing-policy" | null;
  readonly coveringFactRef?: string;
  readonly refutingFactRefs: readonly string[];
  readonly relationPath: readonly string[];
}

export function coverageIsCovered(status: CoverageResult["status"]): boolean {
  return status === "covered";
}

/** Input shape of {@link freshnessReasonOf}: an arbitrary coverage row carrying the verdict fields. */
export interface FreshnessReasonInput {
  readonly status: "covered" | "uncovered";
  readonly fulfillment: "evidenced" | "delivered" | "standing-policy" | null;
  readonly refutingFactRefs?: readonly string[];
}

/** Why a claim lost coverage: the refinement of the registered `uncovered` meaning. */
export type FreshnessReason = "refuted" | "no-live-evidence" | "fulfillment-undeclared";

/**
 * The one classification of uncovered-claim causes (status-word-register-domain
 * `uncovered` meaning: "no satisfying evidence, or fulfillment undeclared").
 * Read surfaces attach it to the rows they serve so consumers never re-derive
 * it; covered rows carry no cause (null). Same discipline as coverageOf itself.
 */
export function freshnessReasonOf(row: FreshnessReasonInput): FreshnessReason | null {
  if (row.status === "covered") return null;
  if ((row.refutingFactRefs ?? []).length > 0) return "refuted";
  if (row.fulfillment === null) return "fulfillment-undeclared";
  return "no-live-evidence";
}

/** The one claim-coverage judgment shared by event projection and cold rebuild. */
export function coverageOf(
  decisions: readonly CoverageDecision[],
  facts: readonly { readonly ref: string }[],
  tasks: readonly CoverageTask[],
  relations: readonly CoverageRelation[],
): readonly CoverageResult[] {
  const active = relations.filter(relationIsCurrent),
    superseded = supersededFactRefs(active),
    live = new Set(facts.filter(({ ref }) => !superseded.has(ref)).map(({ ref }) => ref)),
    done = new Set(tasks.filter(({ status }) => status === "done").map(({ ref }) => ref)),
    bySource = new Map<string, CoverageRelation[]>(),
    refutingBySource = new Map<string, { readonly edge: CoverageRelation; readonly index: number }[]>();
  for (const [index, edge] of active.entries()) {
    bySource.set(edge.sourceRef, [...(bySource.get(edge.sourceRef) ?? []), edge]);
    if (edge.relationType === "refuted-by")
      refutingBySource.set(edge.sourceRef, [...(refutingBySource.get(edge.sourceRef) ?? []), { edge, index }]);
  }
  const rows: CoverageResult[] = [];
  for (const decision of decisions)
    for (const claim of decision.claims.filter(({ loadBearing }) => loadBearing)) {
      const fulfillment = claim.fulfillment === "standing_policy" ? "standing-policy" : claim.fulfillment,
        sources = decision.ref === claim.ref ? [decision.ref] : [decision.ref, claim.ref],
        refutingFactRefs = sources
          .flatMap((source) => refutingBySource.get(source) ?? [])
          .sort((left, right) => left.index - right.index)
          .filter(({ edge }) => live.has(edge.targetRef))
          .map(({ edge }) => edge.targetRef),
        result = coveragePath(decision, claim.ref, fulfillment, bySource, live, done);
      const status = refutingFactRefs.length === 0 && result.covered ? "covered" : "uncovered";
      rows.push({
        decisionRef: decision.ref,
        claimRef: claim.ref,
        status,
        covered: coverageIsCovered(status),
        fulfillment,
        ...(result.coveringFactRef ? { coveringFactRef: result.coveringFactRef } : {}),
        refutingFactRefs,
        relationPath: result.path,
      });
    }
  return rows;
}

function coveragePath(
  decision: CoverageDecision,
  claimRef: string,
  mode: CoverageResult["fulfillment"],
  bySource: ReadonlyMap<string, readonly CoverageRelation[]>,
  live: ReadonlySet<string>,
  done: ReadonlySet<string>,
): { readonly covered: boolean; readonly path: readonly string[]; readonly coveringFactRef?: string } {
  if (mode === "standing-policy")
    return {
      covered:
        decision.state === "in_effect" &&
        decision.decisionClass === "standing_policy" &&
        decision.appliesTo.modules.length + decision.appliesTo.productLines.length + (decision.appliesTo.actions?.length ?? 0) > 0,
      path: [decision.ref],
    };
  if (mode === "delivered") {
    const edge = [...(bySource.get(decision.ref) ?? []), ...(bySource.get(claimRef) ?? [])].find(
      (candidate) => candidate.relationType === "derives" && done.has(candidate.targetRef),
    );
    return { covered: Boolean(edge), path: edge ? [edge.relationId] : [] };
  }
  if (mode !== "evidenced") return { covered: false, path: [] };
  const queue: Array<{ readonly ref: string; readonly path: readonly string[] }> = [{ ref: claimRef, path: [] }],
    seen = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current.ref)) continue;
    seen.add(current.ref);
    for (const edge of bySource.get(current.ref) ?? []) {
      const path = [...current.path, edge.relationId];
      if (edge.relationType === "evidenced-by" && live.has(edge.targetRef))
        return { covered: true, path, coveringFactRef: edge.targetRef };
      if (edge.targetRef.startsWith("decision/")) queue.push({ ref: edge.targetRef, path });
    }
  }
  return { covered: false, path: [] };
}
