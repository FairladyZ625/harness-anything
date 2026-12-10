import { sha256Text } from "../integrity/stable-hash.ts";
import { compiledPattern } from "./entity-json-schema.ts";
import { parseEntityRef } from "./entity-ref.ts";
import type { ParsedEntityRef } from "./entity-ref.ts";
import { canonicalRelationDirections, type CanonicalRelationDirection } from "./relation-direction.ts";
import type { RelationFreshness, RelationFreshnessAnchor } from "./entity-freshness.ts";
import { isRecord } from "./write-chain.contract.ts";
import { relationStates } from "./relation-state.ts";
import { relationTypes } from "./relation-type-registry.ts";
import type { RelationType } from "./relation-type-registry.ts";
import type { OntologyPolicyDeclaration } from "./ontology-source.ts";
export { relationStates } from "./relation-state.ts";
export { relationTypes } from "./relation-type-registry.ts";
export type { RelationType } from "./relation-type-registry.ts";

export const relationStrengths = ["strong", "weak"] as const;
export const relationDirections = ["directed", "undirected"] as const;
export const relationOrigins = ["declared", "imported_snapshot", "generated", "inferred"] as const;

export type RelationStrength = (typeof relationStrengths)[number];
export type RelationDirection = (typeof relationDirections)[number];
export type RelationOrigin = (typeof relationOrigins)[number];
export type RelationState = (typeof relationStates)[number];
export type RelationConsumability = "consumable" | "warn" | "refuse";

export interface EntityRelationRecord {
  readonly relation_id: string;
  readonly source: string;
  readonly target: string;
  readonly type: RelationType;
  readonly strength: RelationStrength;
  readonly direction: RelationDirection;
  readonly origin: RelationOrigin;
  readonly rationale: string;
  readonly state: RelationState;
}

export interface GovernedRelationRegistryWitness {
  readonly schema: "governed-relation-registry-witness/v1";
  readonly registryRevision: `sha256:${string}`;
  readonly artifactEndpoints: readonly {
    readonly kind: string;
    readonly idPattern: string;
    readonly refTemplate: string;
  }[];
  readonly direction: CanonicalRelationDirection;
}

export function relationStrengthForType(type: RelationType): RelationStrength {
  return type === "relates" ? "weak" : "strong";
}

/**
 * The decision clause a `derives` edge must name: `decision/<decision-id>/<clause-id>`. A whole-decision source
 * (`decision/<id>`) says the task derives from the decision as a whole, which is not an anchor the dispatch gate can
 * judge; the relation write path and that gate therefore share this one shape judgment. Null for any other shape.
 */
export function derivesRelationClause(sourceRef: string): {
  readonly decisionId: string;
  readonly clauseId: string;
} | null {
  const match = /^decision\/([^/]+)\/([^/]+)$/u.exec(sourceRef);
  return match ? { decisionId: match[1]!, clauseId: match[2]! } : null;
}

export const terminalFactMaterializationStates = Object.freeze(["archived", "superseded_fact"] as const);
export type TerminalFactMaterializationState = (typeof terminalFactMaterializationStates)[number];
export const terminalDecisionMaterializationStates = Object.freeze([
  "outcome_retired",
  "superseded",
  "rejected",
] as const);
export type TerminalDecisionMaterializationState = (typeof terminalDecisionMaterializationStates)[number];
const canonicalMaterializationStates = Object.freeze([
  "materialized",
  "dematerialized_terminal",
  "skipped_by_node_policy",
] as const);
export type CanonicalMaterializationState = (typeof canonicalMaterializationStates)[number];

/** Clause edges are anchors for admission, but the hold belongs to the decision aggregate. */
export function materializationEntityRef(ref: string): string {
  const match = /^decision\/([^/]+)(?:\/[^/]+)?$/u.exec(ref);
  return match ? `decision/${match[1]}` : ref;
}

export interface MaterializationRelation {
  readonly source: string;
  readonly target: string;
  readonly type: RelationType;
  readonly state: string;
}

export interface MaterializationEntityState {
  readonly ref: string;
  readonly state: string;
  readonly kind: "fact" | "decision" | "task";
  readonly decisionClass?: "ordinary" | "standing_policy";
}

export type OrdinaryDecisionConvergenceReason =
  | "converged_all_derived_tasks_terminal"
  | "not_decision"
  | "not_in_effect"
  | "standing_policy_exempt"
  | "no_derived_tasks"
  | "active_materialization_holds"
  | "unsettled_derived_task";

interface OrdinaryDecisionConvergence {
  readonly converged: boolean;
  readonly reason: OrdinaryDecisionConvergenceReason;
  readonly derivedTaskRefs: readonly string[];
  readonly activeHoldCount: number;
  readonly activeHoldRefs: readonly string[];
}

/** Returns only active holds using the registered direction, endpoint kinds, and lifecycle states. */
export function activeMaterializationHolds(
  entity: MaterializationEntityState,
  relations: readonly MaterializationRelation[],
  states: ReadonlyMap<string, MaterializationEntityState>,
): readonly MaterializationRelation[] {
  const ref = materializationEntityRef(entity.ref);
  return relations.filter((relation) => {
    if (relation.state !== "active") return false;
    const source = materializationEntityRef(relation.source),
      target = materializationEntityRef(relation.target),
      sourceKind = materializationEntityKind(source),
      targetKind = materializationEntityKind(target),
      sourceState = states.get(source)?.state,
      targetState = states.get(target)?.state,
      canonical = canonicalRelationDirections.some(
        (direction) =>
          direction.type === relation.type &&
          direction.sourceKind === sourceKind &&
          direction.targetKind === targetKind,
      );
    if (!canonical) return false;
    if (entity.kind === "fact")
      return (
        target === ref &&
        ((sourceKind === "decision" &&
          ["evidenced-by", "refuted-by"].includes(relation.type) &&
          activeDecision(sourceState)) ||
          (sourceKind === "task" && ["evidences", "produces"].includes(relation.type) && activeTask(sourceState)))
      );
    if (entity.kind === "task")
      return target === ref && relation.type === "depends-on" && sourceKind === "task" && activeTask(sourceState);
    if (entity.kind !== "decision") return false;
    return (
      (source === ref &&
        relation.type === "derives" &&
        ((targetKind === "task" && activeTask(targetState)) ||
          (targetKind === "decision" && activeDecision(targetState)))) ||
      (target === ref &&
        ((relation.type === "implements" && sourceKind === "task" && activeTask(sourceState)) ||
          (["refines", "narrows", "supports"].includes(relation.type) &&
            sourceKind === "decision" &&
            source !== ref &&
            activeDecision(sourceState))))
    );
  });
}

function materializationEntityKind(ref: string): MaterializationEntityState["kind"] | null {
  const kind = ref.split("/", 1)[0];
  return kind === "fact" || kind === "decision" || kind === "task" ? kind : null;
}

function activeDecision(state: string | undefined): boolean {
  return state === "proposed" || state === "in_effect";
}

function activeTask(state: string | undefined): boolean {
  return ["planned", "active", "blocked", "submitted", "in_review"].includes(state ?? "");
}

function terminalTask(state: string | undefined): boolean {
  return state === "done" || state === "cancelled" || state === "archived";
}

/**
 * Evaluate whether an `in_effect` ordinary Decision has converged on its derived/implementing work.
 * Guards against premature dematerialization:
 * - `standing_policy` (or unspecified class) is always exempt;
 * - newly accepted `ordinary` decisions with zero derived/implementing tasks are never converged;
 * - any active hold (active derived/implementing task or active downstream decision) blocks convergence;
 * - missing/unknown derived task state fails closed as unsettled.
 */
export function evaluateOrdinaryDecisionConvergence(
  entity: MaterializationEntityState,
  relations: readonly MaterializationRelation[],
  states: ReadonlyMap<string, MaterializationEntityState>,
): OrdinaryDecisionConvergence {
  const empty = (reason: OrdinaryDecisionConvergenceReason): OrdinaryDecisionConvergence => ({
    converged: false,
    reason,
    derivedTaskRefs: [],
    activeHoldCount: 0,
    activeHoldRefs: [],
  });
  if (entity.kind !== "decision") return empty("not_decision");
  if (entity.state !== "in_effect") return empty("not_in_effect");
  if (entity.decisionClass !== "ordinary") return empty("standing_policy_exempt");

  const ref = materializationEntityRef(entity.ref);
  const derivedTasks = new Set<string>();
  for (const relation of relations) {
    if (relation.state !== "active") continue;
    const source = materializationEntityRef(relation.source),
      target = materializationEntityRef(relation.target),
      sourceKind = materializationEntityKind(source),
      targetKind = materializationEntityKind(target),
      canonical = canonicalRelationDirections.some(
        (direction) =>
          direction.type === relation.type &&
          direction.sourceKind === sourceKind &&
          direction.targetKind === targetKind,
      );
    if (!canonical) continue;
    if (source === ref && relation.type === "derives" && targetKind === "task") derivedTasks.add(target);
    if (target === ref && relation.type === "implements" && sourceKind === "task") derivedTasks.add(source);
  }
  const derivedTaskRefs = [...derivedTasks].sort();
  const holds = activeMaterializationHolds(entity, relations, states);
  if (holds.length > 0) {
    const activeHoldRefs = [
      ...new Set(
        holds.map((edge) => {
          const source = materializationEntityRef(edge.source),
            target = materializationEntityRef(edge.target);
          return source === ref ? target : source;
        }),
      ),
    ].sort();
    return {
      converged: false,
      reason: "active_materialization_holds",
      derivedTaskRefs,
      activeHoldCount: holds.length,
      activeHoldRefs,
    };
  }
  if (derivedTaskRefs.length === 0) return empty("no_derived_tasks");
  if (derivedTaskRefs.some((taskRef) => !terminalTask(states.get(taskRef)?.state))) {
    return {
      converged: false,
      reason: "unsettled_derived_task",
      derivedTaskRefs,
      activeHoldCount: 0,
      activeHoldRefs: [],
    };
  }
  return {
    converged: true,
    reason: "converged_all_derived_tasks_terminal",
    derivedTaskRefs,
    activeHoldCount: 0,
    activeHoldRefs: [],
  };
}

function isTerminalMaterializationState(entity: Pick<MaterializationEntityState, "kind" | "state">): boolean {
  return entity.kind === "fact"
    ? (terminalFactMaterializationStates as readonly string[]).includes(entity.state)
    : entity.kind === "decision"
      ? (terminalDecisionMaterializationStates as readonly string[]).includes(entity.state)
      : entity.state === "cancelled" || entity.state === "archived";
}

export function materializationState(
  entity: MaterializationEntityState,
  relations: readonly MaterializationRelation[] = [],
  states: ReadonlyMap<string, MaterializationEntityState> = new Map([[materializationEntityRef(entity.ref), entity]]),
): "materialized" | "dematerialized_terminal" {
  return (isTerminalMaterializationState(entity) ||
    evaluateOrdinaryDecisionConvergence(entity, relations, states).converged) &&
    activeMaterializationHolds(entity, relations, states).length === 0
    ? canonicalMaterializationStates[1]
    : canonicalMaterializationStates[0];
}

/**
 * Which endpoint's cut verdict each relation type's freshness follows
 * (dec_D6970DC1303EF90E8B4855FC80/CH1). `derives` anchors on the source: "this task is
 * derived from that decision" stays true while the source decision remains in force, no
 * matter how far the target task's own version advances. `depends-on` anchors on the
 * target's presence alone (dec_EB379558A2B33134197859FECF/CH1): "this task depends on
 * that task" holds while the target exists, however many versions it advances; losing
 * the target is what orphans the edge. Every other type keeps the pinned-target
 * comparison — a changed target is exactly what makes those edges suspect.
 */
export function relationFreshnessAnchorForType(type: RelationType): RelationFreshnessAnchor {
  return type === "derives" ? "source" : type === "depends-on" || type === "awaits" ? "target-presence" : "target";
}

/**
 * What an `awaits` edge asks of its target person (dec_DF67F23066BAFE444190A191B5/CH1). The ask
 * rides in the rationale as `<ask-kind>: <question>` so the relation keeps its one record shape,
 * event schema and projection columns; admission rejects any other rationale for this type.
 */
export const awaitsAskKinds = ["question", "acceptance", "consent", "reopen"] as const;
export type AwaitsAskKind = (typeof awaitsAskKinds)[number];
export interface AwaitsRequest {
  readonly askKind: AwaitsAskKind;
  readonly question: string;
}

/**
 * Assignment expiry rides on the relation rationale so the existing relation-event/v1
 * aggregate remains the sole storage path.  Keep the encoding deliberately narrow: readers
 * must never infer an expiry from free-form prose.
 */
export function assignmentRationale(expiresAt: string): string {
  return `assigned-to: expiresAt=${expiresAt}`;
}

export function parseAssignmentExpiry(rationale: string): string | null {
  const match = /^assigned-to:\s*expiresAt=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/u.exec(rationale.trim());
  if (!match || !Number.isFinite(Date.parse(match[1]!))) return null;
  return match[1]!;
}

export function parseAwaitsRequest(rationale: string): AwaitsRequest | null {
  const match = /^([a-z]+):\s*(\S[\s\S]*)$/u.exec(rationale.trim());
  return match && (awaitsAskKinds as readonly string[]).includes(match[1]!)
    ? { askKind: match[1] as AwaitsAskKind, question: match[2]!.trim() }
    : null;
}

function relationTripleKey(sourceKind: string, type: RelationType, targetKind: string): string {
  return `${sourceKind}\0${type}\0${targetKind}`;
}

/**
 * Inverted index over the canonical registry's writable rows, so each triple/record check is one lookup
 * instead of a scan over every direction. Values are the strength rules of the rows that carry the
 * triple, in registry order; `undefined` means the row leaves strength unconstrained.
 */
const writableRelationStrengths = new Map<string, readonly (RelationStrength | undefined)[]>(
  (() => {
    const strengths = new Map<string, (RelationStrength | undefined)[]>();
    for (const direction of canonicalRelationDirections) {
      if (direction.registration === "derived") continue;
      const key = relationTripleKey(direction.sourceKind, direction.type, direction.targetKind);
      const rules = strengths.get(key) ?? [];
      rules.push(direction.strength);
      strengths.set(key, rules);
    }
    return [...strengths];
  })(),
);

export function normalizeLegacyRelationState(state: unknown): RelationState {
  if (state === "edge_retired") return "retired";
  if ((relationStates as readonly unknown[]).includes(state)) return state as RelationState;
  throw new Error(`relation migration state is invalid: ${String(state)}`);
}

export function relationConsumability(
  edge: Pick<EntityRelationRecord, "strength"> & { readonly freshness: RelationFreshness },
): RelationConsumability {
  if (edge.freshness === "current") return "consumable";
  return edge.strength === "weak" ? "warn" : "refuse";
}

/** Whether an edge currently carries domain semantics at this projection cut. */
export function relationIsCurrent(
  edge: Pick<EntityRelationRecord, "strength"> & {
    readonly state: string;
    readonly freshness: RelationFreshness;
  },
): boolean {
  return edge.state === "active" && relationConsumability(edge) !== "refuse";
}

export type EntityRelationValidationIssueCode =
  | "invalid_relation_endpoint"
  | "relation_host_source_mismatch"
  | "invalid_relation_type_subset"
  | "relation_id_mismatch"
  | "duplicate_relation_id"
  | "relation_rationale_missing";

export interface EntityRelationValidationIssue {
  readonly code: EntityRelationValidationIssueCode;
  readonly relationId?: string;
  readonly message: string;
}

export function deriveRelationId(
  record: Pick<EntityRelationRecord, "source" | "target" | "type" | "direction">,
): string {
  const suffix = sha256Text(`${record.source}|${record.target}|${record.type}|${record.direction}`).slice(0, 16);
  return `rel_${suffix}`;
}

export function validateRelationRecordsForHost(
  host: string,
  records: ReadonlyArray<EntityRelationRecord>,
  registry: readonly CanonicalRelationDirection[] = canonicalRelationDirections,
): ReadonlyArray<EntityRelationValidationIssue> {
  const issues: EntityRelationValidationIssue[] = [];
  const hostRef = parseEntityRef(host);
  if (!hostRef || hostRef.externalHarness) {
    issues.push({
      code: "invalid_relation_endpoint",
      message: `Invalid relation host: ${host}`,
    });
    return issues;
  }

  const seenRelationIds = new Set<string>();
  for (const record of records) {
    const source = parseEntityRef(record.source);
    const target = parseEntityRef(record.target);
    if (!source || source.externalHarness || !target) {
      issues.push({
        code: "invalid_relation_endpoint",
        relationId: record.relation_id,
        message: `Invalid relation endpoint for ${record.relation_id}`,
      });
      continue;
    }

    // The type-subset whitelist only governs live edges. Retired records are
    // audit history: a migration retires an illegal edge in place, and re-validating the
    // corpse would permanently block every future write to the host document.
    if (record.state === "active" && !isAllowedRelationRecord(record, source.kind, target.kind, registry)) {
      issues.push({
        code: "invalid_relation_type_subset",
        relationId: record.relation_id,
        message: `Relation ${record.relation_id} type ${record.type} is not allowed for ${source.kind}->${target.kind}`,
      });
    }

    if (!hostOwnsSource(hostRef, source)) {
      issues.push({
        code: "relation_host_source_mismatch",
        relationId: record.relation_id,
        message: `Relation ${record.relation_id} is hosted by ${host}, but source is ${record.source}`,
      });
    }

    const expectedRelationId = deriveRelationId(record);
    if (record.relation_id !== expectedRelationId) {
      issues.push({
        code: "relation_id_mismatch",
        relationId: record.relation_id,
        message: `Relation ${record.relation_id} should be ${expectedRelationId}`,
      });
    }

    if (seenRelationIds.has(record.relation_id)) {
      issues.push({
        code: "duplicate_relation_id",
        relationId: record.relation_id,
        message: `Duplicate relation_id ${record.relation_id}`,
      });
    }
    seenRelationIds.add(record.relation_id);

    if (requiresRationale(record) && record.rationale.trim().length === 0) {
      issues.push({
        code: "relation_rationale_missing",
        relationId: record.relation_id,
        message: `Relation ${record.relation_id} requires a non-blank rationale`,
      });
    }
  }

  return issues;
}

export function relationOwnerRef(sourceRef: string): string {
  const source = parseEntityRef(sourceRef);
  return source?.kind === "decision" ? `decision/${source.id}` : sourceRef;
}

/** Writable triples and record strengths share one registry judgment. */
export function isAllowedRelationKindTriple(
  sourceKind: string,
  type: RelationType,
  targetKind: string,
  registry: readonly CanonicalRelationDirection[] = canonicalRelationDirections,
): boolean {
  return isAllowedRelation(sourceKind, type, targetKind, registry);
}

export function isAllowedRelationRecord(
  record: Pick<EntityRelationRecord, "type" | "strength">,
  sourceKind: string,
  targetKind: string,
  registry: readonly CanonicalRelationDirection[] = canonicalRelationDirections,
): boolean {
  return isAllowedRelation(sourceKind, record.type, targetKind, registry, record);
}

function isAllowedRelation(
  sourceKind: string,
  type: RelationType,
  targetKind: string,
  registry: readonly CanonicalRelationDirection[],
  record?: Pick<EntityRelationRecord, "strength">,
): boolean {
  const matchesStrength = (strength: RelationStrength | undefined) =>
    record === undefined || strength === undefined || strength === record.strength;
  if (registry === canonicalRelationDirections) {
    const strengths = writableRelationStrengths.get(relationTripleKey(sourceKind, type, targetKind));
    return strengths !== undefined && (record === undefined || strengths.some(matchesStrength));
  }
  return registry.some(
    (direction) =>
      direction.registration !== "derived" &&
      direction.sourceKind === sourceKind &&
      direction.type === type &&
      direction.targetKind === targetKind &&
      matchesStrength(direction.strength),
  );
}

export function assertGovernedRelationRecord(
  record: EntityRelationRecord,
  witness: unknown,
  allowUnknownFields = false,
): void {
  assertGovernedRelationRegistryWitness(witness, allowUnknownFields);
  const sourceKind = governedRelationEndpointKind(record.source, witness),
    targetKind = governedRelationEndpointKind(record.target, witness);
  if (!sourceKind || !targetKind)
    throw new Error("Governed Relation endpoints must match the witnessed registry revision");
  if (!isAllowedRelationRecord(record, sourceKind, targetKind, [witness.direction]))
    throw new Error(`Governed Relation ${sourceKind} --${record.type}--> ${targetKind} is not witnessed`);
}

export function assertGovernedRelationRegistryWitness(
  value: unknown,
  allowUnknownFields = false,
): asserts value is GovernedRelationRegistryWitness {
  if (!isRecord(value)) throw new Error("Governed Relation registry witness is invalid");
  const witness = value as unknown as GovernedRelationRegistryWitness,
    direction = witness.direction;
  if (
    (!allowUnknownFields &&
      Object.keys(witness).some(
        (field) => !["schema", "registryRevision", "artifactEndpoints", "direction"].includes(field),
      )) ||
    witness.schema !== "governed-relation-registry-witness/v1" ||
    !/^sha256:[0-9a-f]{64}$/u.test(witness.registryRevision) ||
    !Array.isArray(witness.artifactEndpoints) ||
    witness.artifactEndpoints.some((endpoint) => !validGovernedArtifactEndpoint(endpoint, allowUnknownFields)) ||
    new Set(witness.artifactEndpoints.map(({ kind }) => kind)).size !== witness.artifactEndpoints.length ||
    !isRecord(direction) ||
    typeof direction.sourceKind !== "string" ||
    !direction.sourceKind ||
    typeof direction.targetKind !== "string" ||
    !direction.targetKind ||
    !relationTypes.includes(direction.type) ||
    typeof direction.reads !== "string" ||
    !direction.reads.trim() ||
    direction.registration !== "ratified" ||
    direction.strength === undefined ||
    !relationStrengths.includes(direction.strength) ||
    !validGovernedRelationApproval(direction.governance)
  )
    throw new Error("Governed Relation registry witness is invalid");
}

function validGovernedRelationApproval(value: unknown): boolean {
  return (
    isRecord(value) &&
    /^decision\/dec_[A-Za-z0-9_-]+\/(?:CH|C)[1-9][0-9]*$/u.test(String(value.decisionClaimRef)) &&
    /^sha256:[0-9a-f]{64}$/u.test(String(value.decisionContentPin))
  );
}

/**
 * A Governed Relation event carries the endpoint templates it was admitted against, so a declared
 * endpoint is resolved from that witness rather than from today's ref grammar. Kinds the witness does
 * not declare — the built-in ones — are still resolved by the shared parser.
 */
function governedRelationEndpointKind(ref: string, witness: GovernedRelationRegistryWitness): string | null {
  const witnessed = witness.artifactEndpoints.find((endpoint) => matchesWitnessedEndpoint(ref, endpoint));
  if (witnessed) return witnessed.kind;
  const parsed = parseEntityRef(ref);
  if (!parsed || parsed.externalHarness) return null;
  return witness.artifactEndpoints.some(({ kind }) => kind === parsed.kind) ? null : parsed.kind;
}

function matchesWitnessedEndpoint(
  ref: string,
  endpoint: GovernedRelationRegistryWitness["artifactEndpoints"][number],
): boolean {
  const [prefix = "", suffix = ""] = endpoint.refTemplate.split("{id}");
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix) || ref.length < prefix.length + suffix.length) return false;
  return compiledPattern(endpoint.idPattern).test(ref.slice(prefix.length, ref.length - suffix.length));
}

function validGovernedArtifactEndpoint(
  value: unknown,
  allowUnknownFields: boolean,
): value is GovernedRelationRegistryWitness["artifactEndpoints"][number] {
  if (
    !isRecord(value) ||
    (!allowUnknownFields &&
      Object.keys(value).some((field) => !["kind", "idPattern", "refTemplate"].includes(field))) ||
    typeof value.kind !== "string" ||
    !value.kind ||
    typeof value.idPattern !== "string" ||
    !value.idPattern ||
    typeof value.refTemplate !== "string" ||
    value.refTemplate.split("{id}").length !== 2
  )
    return false;
  try {
    new RegExp(value.idPattern, "u");
    return true;
  } catch {
    return false;
  }
}

function requiresRationale(record: EntityRelationRecord): boolean {
  return (
    record.strength === "strong" ||
    record.type === "supports" ||
    record.type === "evidenced-by" ||
    record.type === "refuted-by" ||
    record.type === "blocks" ||
    record.type === "depends-on" ||
    record.type === "supersedes" ||
    record.type === "refines" ||
    record.type === "narrows" ||
    record.type === "supersedes-fact"
  );
}

function hostOwnsSource(host: ParsedEntityRef, source: ParsedEntityRef): boolean {
  if (host.kind !== source.kind) return false;
  return host.id === source.id;
}

// dec_7E44897ECDCAEF2B92EC66A260/CH1: relation endpoint eligibility and migrated relation history.
export const relationEndpointPolicy = {
  id: "relation-endpoint",
  ownerRef: "relation",
  unit: "endpoint eligibility / history source",
  bounds:
    "Base entities declare relationEndpoint.eligible exactly true; an active relation record must be allowed for its source and target kinds by the relation registry; a migration import may seed a relation aggregate only with relation history.",
  defaultValue: true,
  version: 1,
  scope: "Base entity validation, host relation records and relation replay",
  reason: "Relation endpoints stay closed to declared kinds; the existing checks are declared once.",
  fixtures: [
    "packages/kernel/test/contracts/relation-entity.test.ts",
    "packages/kernel/test/contracts/governed-relation-authority.test.ts",
  ],
  sources: [
    "policy:packages/kernel:packages/kernel/src/domain/base-entity.ts#relationEndpointEligibility.eligible:0ecdd0a0ec441b6e03ee52034d48cd94",
    "policy:packages/kernel:packages/kernel/src/domain/base-entity.ts#validateBaseEntity:3926f1bb9d17ce3780e7f23e77339a6e",
    "policy:packages/kernel:packages/kernel/src/domain/entity-relation.ts#validateRelationRecordsForHost:e4d3cd475704884284e9f0d73d9ef466",
    "policy:packages/kernel:packages/kernel/src/domain/relation-event.ts#reduceRelationEntity:624727f95a694da5377215c75d07eac8",
    "policy:packages/kernel:packages/kernel/src/domain/relation-event.ts#reduceRelationEntity.relation:f6ee9662cecef44f2036765a9d3053c2",
    "policy:packages/kernel:packages/kernel/src/domain/relation-event.ts#reduceRelationEntity.id:4b3233fa7f066611c638d65dff01bf1b",
    "policy:packages/kernel:packages/kernel/src/domain/relation-event.ts#reduceRelationEntity:1e4d3986e0f07bc9ded9beec9628ca06",
  ].map((candidateId) => ({ candidateId, route: "relation endpoint" })),
} as const satisfies OntologyPolicyDeclaration;
// Source identities and values for daemon policy declarations registered by EntityKindContract.
export const daemonRelationPolicySources = [
  [
    "policy:packages/application:packages/application/src/commands/entity-action-relation.ts#readRelationCycleWitnessAtCut.readOutgoing.cut.limit:281836eca24c2eb78d50f8542399ca4d",
    "packages/application/src/commands/entity-action-relation.ts#readRelationCycleWitnessAtCut.readOutgoing.cut.limit",
    "limit: 100,",
  ],
] as const;
