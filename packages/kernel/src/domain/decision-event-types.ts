import { type SessionProvenanceV1 } from "./agent-runtime.ts";
import type { DocEventChange } from "./doc-sync.contract.ts";
import { type EntityRelationRecord } from "./entity-relation.ts";
import { type ActorIdentity, type EventEnvelope, type FrozenWritePlan } from "./write-chain.contract.ts";
import type { ReviewFindingCategory, ReviewFindingLabel } from "./review.ts";

export const decisionEventTypes = [
  "decision_proposed",
  "decision_accepted",
  "decision_rejected",
  "decision_deferred",
  "decision_superseded",
  "decision_retired",
  "decision_amended",
  "decision_repinned",
  "decision_claim_declared",
  "decision_claim_fulfillment_declared",
  "decision_related",
  "decision_relation_retired",
  "decision_relation_replaced",
  "decision_review_recorded",
  "decision_review_responded",
  "decision_review_overridden",
] as const;
export const decisionStates = [
  "proposed",
  "in_effect",
  "rejected",
  "deferred",
  "superseded",
  "outcome_retired",
] as const;
export const decisionTransitionDefinitions = Object.freeze([
  { eventType: "decision_accepted", action: "accept", sourceState: "proposed", targetState: "in_effect" },
  { eventType: "decision_rejected", action: "reject", sourceState: "proposed", targetState: "rejected" },
  { eventType: "decision_deferred", action: "defer", sourceState: "proposed", targetState: "deferred" },
  { eventType: "decision_superseded", action: "supersede", sourceState: "in_effect", targetState: "superseded" },
  { eventType: "decision_retired", action: "retire", sourceState: "in_effect", targetState: "outcome_retired" },
] as const satisfies readonly {
  readonly eventType: (typeof decisionEventTypes)[number];
  readonly action: string;
  readonly sourceState: (typeof decisionStates)[number];
  readonly targetState: (typeof decisionStates)[number];
}[]);
export type DecisionTransitionDefinition = (typeof decisionTransitionDefinitions)[number];
export type DecisionTransitionAction = DecisionTransitionDefinition["action"];
/** The Action criterion a review-required accept rejection is attributed to, so receipts can surface
 * the dispatch-review escape hatch instead of a bare refusal. */
export const DECISION_ACCEPT_REVIEW_CRITERION_REF = "decision/accept-review-readiness";
export const policyStates = ["draft", "active", "retired"] as const;
export type PolicyState = (typeof policyStates)[number];
export const decisionFulfillmentModes = ["evidenced", "delivered", "standing_policy"] as const;
export type DecisionState = (typeof decisionStates)[number];
export type DecisionFulfillmentMode = (typeof decisionFulfillmentModes)[number];
export interface DecisionProposalPayload {
  readonly title: string;
  readonly question: string;
  readonly riskTier: "low" | "medium" | "high";
  readonly urgency: "low" | "medium" | "high";
  readonly vertical: string;
  readonly preset: string;
  readonly appliesTo: {
    readonly modules: readonly string[];
    readonly productLines: readonly string[];
    readonly actions?: readonly string[];
  };
  readonly decisionClass: "ordinary" | "standing_policy";
  readonly chosen: readonly {
    readonly id: string;
    readonly text: string;
    readonly rationale?: string;
  }[];
  readonly rejected: readonly {
    readonly id: string;
    readonly text: string;
    readonly whyNot: string;
  }[];
  readonly body: string;
  readonly claims: readonly {
    readonly id: string;
    readonly text: string;
    readonly loadBearing: boolean;
  }[];
  readonly fulfillments: readonly {
    readonly claimId: string;
    readonly mode: DecisionFulfillmentMode;
  }[];
  readonly relations: readonly EntityRelationRecord[];
  readonly provenance: readonly SessionProvenanceV1[];
}
export interface DecisionAmendableSnapshot {
  /** Absent on historical amendment snapshots; omission preserves the current scope during replay. */
  readonly appliesTo?: DecisionProposalPayload["appliesTo"];
  readonly title: string;
  readonly decisionClass: "ordinary" | "standing_policy";
  readonly chosen: DecisionProposalPayload["chosen"];
  readonly rejected: DecisionProposalPayload["rejected"];
  readonly claims: readonly {
    readonly id: string;
    readonly text: string;
    readonly loadBearing: boolean;
    readonly fulfillment: DecisionFulfillmentMode | null;
  }[];
}

export function decisionScopeHasBindings({
  modules,
  productLines,
  actions,
}: DecisionProposalPayload["appliesTo"]): boolean {
  return modules.length + productLines.length + (actions?.length ?? 0) > 0;
}
export interface DecisionAmendmentV1 {
  readonly schema: "decision-amendment/v1";
  readonly amendmentId: string;
  readonly fields: readonly string[];
  /** Existing amendment records predate reason and change digests. */
  readonly reason?: string;
  readonly changes?: readonly DecisionAmendmentChangeV1[];
  readonly ownerConsent?: DecisionAmendmentOwnerConsentV1;
  readonly actor: ActorIdentity;
  readonly amendedAt: string;
}
export interface DecisionAmendmentChangeV1 {
  readonly field: string;
  readonly beforeDigest: `sha256:${string}`;
  readonly afterDigest: `sha256:${string}`;
}
export interface DecisionAmendmentOwnerConsentV1 {
  readonly consentBy: string;
  readonly consentAt: string;
  readonly consentChannel: "chat" | "cli" | "gui";
  readonly recordedBy: ActorIdentity;
}
export type DecisionReviewVerdict = "approved" | "changes_requested";
export interface DecisionReviewFindingV1 {
  readonly findingId: string;
  readonly text: string;
  readonly anchor?: string;
  /** Advisory finding category; absent on historical reviews. */
  readonly category?: ReviewFindingCategory;
  /** The reviewer's advisory label; it never replaces the review verdict. */
  readonly label?: ReviewFindingLabel;
  /** Hash of the minimal evidence this finding rests on. */
  readonly evidenceDigest?: `sha256:${string}`;
  /** Same opinion carried from an earlier cut. */
  readonly priorFindingRefs?: readonly string[];
}
export interface DecisionReviewV1 {
  readonly reviewId: string;
  readonly reviewContentDigest: `sha256:${string}`;
  readonly verdict: DecisionReviewVerdict;
  readonly reason: string;
  readonly findings: readonly DecisionReviewFindingV1[];
  readonly evidenceChecked: readonly string[];
  readonly reportRef: string | null;
  readonly actor: ActorIdentity;
  readonly reviewedAt: string;
}
export interface DecisionReviewResponseV1 {
  readonly reviewId: string;
  readonly findingId: string;
  readonly disposition: "adopt" | "rebut";
  readonly rationale: string;
  readonly amendmentRef: string | null;
  readonly actor: ActorIdentity;
  readonly respondedAt: string;
}
export interface DecisionReviewOverrideV1 {
  readonly reviewContentDigest: `sha256:${string}`;
  readonly reviewIds: readonly string[];
  readonly reason: string;
  readonly actor: ActorIdentity;
  readonly overriddenAt: string;
}
export interface DecisionContentPinV1 {
  readonly schema: "decision-content-pin/v1";
  readonly pinId: string;
  readonly action: "accept" | "reject" | "defer" | "supersede" | "retire" | "amend" | "repin";
  readonly state: DecisionState;
  readonly pinnedAt: string;
  readonly evidence: string;
  readonly actor: ActorIdentity;
  readonly digest: `sha256:${string}`;
}
export interface DecisionPayloads {
  readonly decision_proposed: DecisionProposalPayload;
  readonly decision_accepted: {
    readonly rationale: string;
    readonly judgmentOnlyRationale: string | null;
    readonly fulfillments?: readonly {
      readonly claimId: string;
      readonly mode: DecisionFulfillmentMode;
    }[];
    readonly standingPolicy?: boolean;
    readonly reviewId?: string;
    readonly expectedDigest?: `sha256:${string}`;
    readonly policyRevision?: number;
  };
  readonly decision_rejected: { readonly reason: string };
  readonly decision_deferred: { readonly reason: string };
  readonly decision_superseded: { readonly reason: string };
  readonly decision_retired: { readonly reason: string };
  readonly decision_amended: {
    readonly previous: DecisionAmendableSnapshot;
    readonly next: DecisionAmendableSnapshot;
    readonly fields: readonly string[];
    readonly body: string | null;
    readonly reason: string;
    readonly ownerConsent?: DecisionAmendmentOwnerConsentV1;
  };
  readonly decision_repinned: { readonly migrationEvidence: string };
  readonly decision_claim_declared: {
    readonly claimId: string;
    readonly text: string;
    readonly loadBearing: boolean;
  };
  readonly decision_claim_fulfillment_declared: {
    readonly claimId: string;
    readonly mode: DecisionFulfillmentMode;
  };
  readonly decision_related: { readonly relation: EntityRelationRecord };
  readonly decision_relation_retired: {
    readonly relationId: string;
    readonly reason: string;
  };
  readonly decision_relation_replaced: {
    readonly relationId: string;
    readonly reason: string;
    readonly replacement: EntityRelationRecord;
    readonly body: string | null;
  };
  readonly decision_review_recorded: {
    readonly reviewId: string;
    readonly reviewContentDigest: `sha256:${string}`;
    readonly verdict: DecisionReviewVerdict;
    readonly reason: string;
    readonly findings: readonly DecisionReviewFindingV1[];
    readonly evidenceChecked: readonly string[];
    readonly reportRef: string | null;
    readonly carriedDocumentClaims?: readonly DocEventChange[];
  };
  readonly decision_review_responded: {
    readonly responses: readonly Omit<DecisionReviewResponseV1, "actor" | "respondedAt">[];
  };
  readonly decision_review_overridden: {
    readonly reviewContentDigest: `sha256:${string}`;
    readonly reviewIds: readonly string[];
    readonly reason: string;
  };
}
export type DecisionJudgmentAction = Extract<
  DecisionTransitionDefinition,
  { readonly sourceState: "proposed" }
>["action"];
export interface DecisionJudgmentConsentV1 {
  readonly schema: "decision-judgment-consent/v1";
  readonly consentId: string;
  readonly decisionId: string;
  readonly action: DecisionJudgmentAction;
  readonly targetState: "in_effect" | "rejected" | "deferred";
  readonly machineDigest: `sha256:${string}`;
  readonly actor: ActorIdentity;
  readonly source: DecisionEventDraftV1["source"];
  readonly consentedAt: string;
  readonly approvedBy?: string;
  readonly recordedBy?: ActorIdentity["executor"];
  readonly at?: string;
  readonly channel?: "chat" | "cli" | "gui";
  readonly basis?: "human" | "review" | "policy_unreviewed";
  readonly reviewContentDigest?: `sha256:${string}`;
  readonly reviewId?: string;
  readonly policyRevision?: number;
}
export const DECISION_DOCUMENT_POLICY_ID = "markdown-body-replaceable/v1" as const;
export interface DecisionDocumentClaim {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: "text/markdown";
  readonly policyId: typeof DECISION_DOCUMENT_POLICY_ID;
}
export interface DecisionDocumentMutation {
  readonly baseDocumentSha256: string | null;
  readonly decisionDocumentClaim: DecisionDocumentClaim;
}
export type DecisionEventDraftV1 = {
  [T in keyof DecisionPayloads]: EventEnvelope<"decision-event/v1", T, ActorIdentity, DecisionPayloads[T]> & {
    readonly decisionId: string;
  };
}[keyof DecisionPayloads];
export type DecisionOutcomeType = Extract<
  DecisionTransitionDefinition,
  { readonly sourceState: "proposed" }
>["eventType"];
export type DecisionTransitionType = DecisionTransitionDefinition["eventType"];
type DecisionPublishedPayload<T extends keyof DecisionPayloads> = DecisionPayloads[T] &
  DecisionDocumentMutation &
  (T extends DecisionOutcomeType ? { readonly judgmentConsent: DecisionJudgmentConsentV1 } : object) &
  (T extends DecisionTransitionType | "decision_repinned"
    ? { readonly contentPin?: DecisionContentPinV1 }
    : T extends "decision_amended"
      ? { readonly contentPin: DecisionContentPinV1 }
      : object) &
  (T extends "decision_amended" ? { readonly amendment: DecisionAmendmentV1 } : object);
export type DecisionEventV1 = {
  [T in keyof DecisionPayloads]: EventEnvelope<"decision-event/v1", T, ActorIdentity, DecisionPublishedPayload<T>> & {
    readonly decisionId: string;
  };
}[keyof DecisionPayloads];
export interface DecisionDocumentState {
  readonly decisionId: string;
  readonly state: DecisionState;
  readonly title: string;
  readonly question: string;
  readonly riskTier: "low" | "medium" | "high";
  readonly urgency: "low" | "medium" | "high";
  readonly vertical: string;
  readonly preset: string;
  readonly decisionClass: "ordinary" | "standing_policy";
  readonly appliesTo: {
    readonly modules: readonly string[];
    readonly productLines: readonly string[];
    readonly actions?: readonly string[];
  };
  readonly proposer: ActorIdentity;
  readonly arbiter: ActorIdentity | null;
  readonly proposedAt: string;
  readonly decidedAt: string | null;
  readonly workspaceRevision: number;
  readonly chosen: DecisionProposalPayload["chosen"];
  readonly rejected: DecisionProposalPayload["rejected"];
  readonly claims: readonly {
    readonly id: string;
    readonly text: string;
    readonly loadBearing: boolean;
    readonly fulfillment: DecisionFulfillmentMode | null;
  }[];
  readonly relations: readonly EntityRelationRecord[];
  readonly provenance: readonly SessionProvenanceV1[];
  readonly judgmentConsents: readonly DecisionJudgmentConsentV1[];
  readonly amendments?: readonly DecisionAmendmentV1[];
  readonly contentPins?: readonly DecisionContentPinV1[];
  readonly reviews: readonly DecisionReviewV1[];
  readonly reviewResponses: readonly DecisionReviewResponseV1[];
  readonly reviewOverrides: readonly DecisionReviewOverrideV1[];
}
/** Content-addressed bytes a decision write carries alongside its event: the Decision document's
 * markdown body and, for recorded reviews, the reviewer's carried report and packet artifacts. */
export interface DecisionContentBlob {
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
  readonly body: string;
}
export interface CompiledDecisionWrite {
  readonly event: DecisionEventV1;
  readonly plan: FrozenWritePlan<"DecisionWrite">;
  readonly blobs: readonly DecisionContentBlob[];
  readonly path: string;
  readonly body: string;
}
