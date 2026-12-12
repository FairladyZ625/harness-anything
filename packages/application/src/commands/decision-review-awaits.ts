import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import {
  decisionAcceptReviewReadiness,
  decisionReviewAwaitRationale,
  deriveRelationId,
  type CanonicalRelationDirection,
  getExecutableEntityAction,
  type AuthorizationDecision,
  type CanonicalEventStore,
  type EventPublicationKillpoint,
  type SessionIdentity,
  type TaskProjection,
  type RepositorySettingsV1,
} from "@harness-anything/kernel";
import { executeRelationAction, reject } from "./entity-action-relation.ts";
import type { CommandAction, CommandBinding } from "./command-ports.ts";

interface DecisionReviewAwaitInput {
  readonly decisionId: string;
  readonly binding: CommandBinding;
  readonly opId: string;
  readonly authorizationDecision: AuthorizationDecision;
  readonly rootDir: string;
  readonly repositoryId: string;
  readonly store: CanonicalEventStore;
  readonly projection: TaskProjection;
  readonly now: () => string;
  readonly sessionIdentity: (binding: CommandBinding) => SessionIdentity;
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly relationDirections?: () => readonly CanonicalRelationDirection[];
  readonly readSettings: () => RepositorySettingsV1;
}

interface DecisionWriteContext {
  readonly rootDir?: string;
  readonly repositoryId?: string;
  readonly store: CanonicalEventStore;
  readonly projection: TaskProjection;
  readonly now: () => string;
  readonly sessionIdentity: (binding: CommandBinding) => SessionIdentity;
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly relationDirections?: () => readonly CanonicalRelationDirection[];
  readonly readSettings: () => RepositorySettingsV1;
}

/**
 * Runs after a catalog write succeeded. A proposal has no reviews yet and a dry run publishes nothing,
 * so only a published write to an existing Decision can change whether its owner is awaited; the
 * main write has already authorized this binding.
 */
export function reconcileDecisionReviewAwaitAfterWrite(
  action: CommandAction,
  binding: CommandBinding,
  opId: string,
  context: DecisionWriteContext,
): void {
  if (
    !action.kind.startsWith("decision-") ||
    action.dryRun === true ||
    typeof action.decisionId !== "string" ||
    !binding.authorizationDecision
  )
    return;
  reconcileDecisionReviewAwait({
    decisionId: action.decisionId,
    binding,
    opId,
    authorizationDecision: binding.authorizationDecision,
    rootDir: context.rootDir ?? "",
    repositoryId: context.repositoryId ?? context.rootDir ?? "",
    store: context.store,
    projection: context.projection,
    now: context.now,
    sessionIdentity: context.sessionIdentity,
    readSettings: context.readSettings,
    ...(context.relationDirections ? { relationDirections: context.relationDirections } : {}),
    ...(context.killpoint ? { killpoint: context.killpoint } : {}),
  });
}

function reconcileDecisionReviewAwait(input: DecisionReviewAwaitInput): void {
  const decision = input.projection.readDecision(input.decisionId).decision;
  if (!decision) reject("content_not_ready", `Decision ${input.decisionId} is not materialized.`);
  // Only a changes_requested review raises the notification and review history is append-only, so a
  // Decision that never had one has no edge to reconcile.
  if (!decision.reviews.some(({ verdict }) => verdict === "changes_requested")) return;
  const identity = {
      source: `decision/${input.decisionId}`,
      target: `person/${decision.proposer.principal.personId}`,
      type: "awaits" as const,
      direction: "directed" as const,
    },
    current = input.projection.readRelationEdge(deriveRelationId(identity)),
    rationale = decisionReviewAwaitRationale(input.decisionId),
    nextAction =
      decision.body === null
        ? null
        : decisionAcceptReviewReadiness(decision, decision.body.body, input.readSettings().decisionReviewRequirement)
            .next.action,
    shouldAwait =
      decision.state === "proposed" && (nextAction === "override-review" || nextAction === "respond-review");
  if (shouldAwait) {
    if (current?.state === "active") return;
    runRelation(input, "relation-relate", {
      kind: "relation-relate",
      sourceRef: identity.source,
      targetRef: identity.target,
      relationType: identity.type,
      direction: identity.direction,
      rationale,
      expectedVersion: current?.workspaceRevision ?? 0,
    });
    return;
  }
  // An ask a person wrote on the same edge is theirs to answer; only the review notification retires here.
  if (current?.state !== "active" || current.rationale !== rationale) return;
  runRelation(input, "relation-unrelate", {
    kind: "relation-unrelate",
    relationId: current.relationId,
    reason: "The Decision has no review changes awaiting its owner on the current content.",
    expectedVersion: current.workspaceRevision,
  });
}

function runRelation(
  input: DecisionReviewAwaitInput,
  ingress: "relation-relate" | "relation-unrelate",
  action: Parameters<typeof executeRelationAction>[0]["action"],
): void {
  const contract = getExecutableEntityAction(ingress);
  if (!contract?.execution) throw new Error(`Action ${ingress} has no write compiler.`);
  executeRelationAction({
    rootDir: input.rootDir,
    repositoryId: input.repositoryId,
    contract: { ...contract, execution: contract.execution },
    action,
    binding: input.binding,
    opId: `op_${nonCryptoHex(`${input.opId}:decision-review-await`, 64)}`,
    occurredAt: input.now(),
    authorizationDecision: input.authorizationDecision,
    store: input.store,
    projection: input.projection,
    sessionIdentity: input.sessionIdentity,
    ...(input.relationDirections ? { relationDirections: input.relationDirections } : {}),
    ...(input.killpoint ? { killpoint: input.killpoint } : {}),
  });
}
