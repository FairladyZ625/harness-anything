import { isNativeCommitSha, submissionDigest, type SubmissionDigest } from "./submission-digest.ts";
import type { ExecutionV1, ProjectedExecution } from "./execution.ts";
import { digest } from "./digest.ts";
import { hasOnlyFields, isNonEmptyString, isRecord, validateActorAxes } from "./task.ts";
import type { ActorAxes, ContractValidationIssue } from "./task.ts";
import type { WriteSource } from "./write-chain.contract.ts";
import { hasRequiredFields, validateWriteSource } from "./write-chain.contract.ts";
import { sha256Text, stableStringify } from "../integrity/stable-hash.ts";
import { timestamp } from "./timestamp.ts";
import { disposedReviewIdsForSubmission, reviewConsentConflicts } from "./review-consent-validity.ts";
import { parseEntityRef } from "./entity-ref.ts";
import { relationIsCurrent } from "./entity-relation.ts";
import type { CoverageRelation } from "./decision-coverage.ts";
export const reviewFindingCategories = [
  "correctness",
  "completeness",
  "ci-required",
  "migration",
  "decision-break",
  "security-auth",
  "data-loss",
  "evidence",
  "wording",
  "test-only",
  "style",
  "diagnostic",
  "cleanup",
] as const;
export type ReviewFindingCategory = (typeof reviewFindingCategories)[number];
/**
 * How a blocking finding's fix is verified after rework (dec_BEFCF7D0484E901F187C2C8EC6 CH1):
 * the task owner verifies it, or a scoped re-review does. An absent value reads as `re-review`;
 * the category boundary lives in review-reverify.ts.
 */
export const reviewReverifyModes = ["owner-verify", "re-review"] as const;
export type ReviewReverifyMode = (typeof reviewReverifyModes)[number];
export const reviewFindingLabels = ["Important", "Nit", "Pre-existing"] as const;
export type ReviewFindingLabel = (typeof reviewFindingLabels)[number];
/** Historical owner ruling vocabulary retained only so admitted events remain readable. */
export const reviewFindingDispositions = ["blocker", "non_blocking", "nit", "pre_existing", "false_positive"] as const;
export type ReviewFindingDisposition = (typeof reviewFindingDispositions)[number];
export const reviewVerdicts = ["approved", "changes_requested", "dismissed"] as const;
export type ReviewVerdict = (typeof reviewVerdicts)[number];
export const reviewModes = ["full", "incremental_diff"] as const;
export type ReviewMode = (typeof reviewModes)[number];
export type ReviewResponseDisposition = "adopt" | "rebut";
export const REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS = Object.freeze({
  anchor: { kind: "non-empty-string" },
  category: { kind: "enum", values: reviewFindingCategories },
  label: { kind: "enum", values: reviewFindingLabels },
  evidenceDigest: { kind: "sha256-digest", pattern: /^sha256:[0-9a-f]{64}$/u },
  priorFindingRefs: { kind: "non-empty-string-array", minItems: 1 },
  reverify: { kind: "enum", values: reviewReverifyModes },
} as const);

type ReviewFindingOptionalFieldContract =
  (typeof REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS)[keyof typeof REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS];
type ReviewFindingOptionalFieldValue<Contract> = Contract extends { kind: "non-empty-string" }
  ? string
  : Contract extends { kind: "enum"; values: readonly (infer Value extends string)[] }
    ? Value
    : Contract extends { kind: "sha256-digest" }
      ? `sha256:${string}`
      : Contract extends { kind: "non-empty-string-array" }
        ? readonly string[]
        : never;

export type ReviewFindingV1 = {
  readonly findingId: string;
  readonly blocking: boolean;
  readonly text: string;
} & {
  readonly [Field in keyof typeof REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS]?: ReviewFindingOptionalFieldValue<
    (typeof REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS)[Field]
  >;
};
export interface ReviewResolutionV1 {
  readonly reviewId: string;
  readonly findingId: string;
  readonly resolution: "upheld" | "withdrawn";
}
export const reviewDecisionCheckStatuses = ["satisfied", "not_applicable"] as const;
export interface ReviewDecisionCheckV1 {
  readonly ref: string;
  readonly status: (typeof reviewDecisionCheckStatuses)[number];
  readonly rationale?: string;
}
export interface TaskReviewResponseV1 {
  readonly reviewId: string;
  readonly findingId: string;
  readonly disposition: ReviewResponseDisposition;
  readonly rationale: string;
  readonly actor: ActorAxes;
  readonly respondedAt: string;
}
export interface ReviewV1 {
  readonly schema: "review/v1";
  readonly reviewId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly verdict: ReviewVerdict;
  readonly actor: ActorAxes;
  readonly capabilityRef: string;
  readonly reason: string;
  readonly evidenceChecked: readonly string[];
  readonly commitSha: string | null;
  readonly iteration: number;
  readonly contentDigest: `sha256:${string}`;
  readonly submissionDigest: SubmissionDigest;
  readonly reviewedAt: string;
  /** These arrays are absent only on historical records. New records always write both. */
  readonly findings?: readonly ReviewFindingV1[];
  readonly resolutions?: readonly ReviewResolutionV1[];
  /** Explicit clause-level checks for effective Decisions linked to the reviewed task. */
  readonly decisionChecks?: readonly ReviewDecisionCheckV1[];
  /** Dispatch-time scope selected by the fail-closed incremental re-review guard. */
  readonly reviewMode?: ReviewMode;
  /** Why dispatch fell back to full review, when it did. */
  readonly reviewModeReason?: string;
}
export interface ReviewConsentV1 {
  readonly schema: "review-consent/v1";
  readonly consentId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly reviewId: string;
  readonly reviewDigest: `sha256:${string}`;
  readonly contentDigest: `sha256:${string}`;
  readonly submissionDigest?: SubmissionDigest;
  readonly actor: ActorAxes;
  readonly source: WriteSource;
  readonly consentedAt: string;
}
export interface ReviewDispositionV1 {
  readonly schema: "review-disposition/v1";
  readonly dispositionId: string;
  readonly taskId: string;
  readonly executionId: string;
  readonly iteration: number;
  readonly submissionDigest: SubmissionDigest;
  readonly disposedReviewIds: readonly string[];
  readonly rationale: string;
  readonly actor: ActorAxes;
  readonly source: WriteSource;
  readonly disposedAt: string;
  /** Historical per-finding ruling; current consent writes no longer produce this field. */
  readonly findingRuling?: ReviewFindingRulingV1;
}
export interface ReviewFindingRulingV1 {
  readonly targetDigest: SubmissionDigest;
  readonly reviewId: string;
  readonly findingId: string;
  readonly disposition: ReviewFindingDisposition;
  readonly rationale: string;
}
export function validateReviewDispositionV1(
  value: unknown,
  allowUnknownFields = false,
): readonly ContractValidationIssue[] {
  const requiredFields = [
    "schema",
    "dispositionId",
    "taskId",
    "executionId",
    "iteration",
    "submissionDigest",
    "disposedReviewIds",
    "rationale",
    "actor",
    "source",
    "disposedAt",
  ] as const;
  const fields = [...requiredFields, "findingRuling"] as const;
  if (
    !isRecord(value) ||
    !(allowUnknownFields
      ? hasRequiredFields(value, requiredFields)
      : hasRequiredFields(value, requiredFields) &&
        Object.keys(value).every((field) => fields.includes(field as never)))
  )
    return [invalidReviewIssue("ReviewDisposition/v1 fields are incomplete or unknown")];
  const valid =
    value.schema === "review-disposition/v1" &&
    [value.dispositionId, value.taskId, value.executionId, value.rationale].every(isNonEmptyString) &&
    Number.isSafeInteger(value.iteration) &&
    Number(value.iteration) >= 0 &&
    digest(value.submissionDigest) &&
    Array.isArray(value.disposedReviewIds) &&
    (value.disposedReviewIds.length > 0 || value.findingRuling !== undefined) &&
    new Set(value.disposedReviewIds).size === value.disposedReviewIds.length &&
    value.disposedReviewIds.every(isNonEmptyString) &&
    timestamp(value.disposedAt) &&
    validateActorAxes(value.actor, allowUnknownFields).length === 0 &&
    validateWriteSource(value.source, allowUnknownFields).length === 0 &&
    (value.findingRuling === undefined || value.disposedReviewIds.length === 0) &&
    (value.findingRuling === undefined || validReviewFindingRuling(value.findingRuling, allowUnknownFields));
  return valid
    ? []
    : [invalidReviewIssue("review disposition must bind named reviews, rationale, content cut, actor, and source")];
}
function validReviewFindingRuling(value: unknown, allowUnknownFields: boolean): boolean {
  if (!isRecord(value)) return false;
  const fields = ["targetDigest", "reviewId", "findingId", "disposition", "rationale"] as const;
  return (
    (allowUnknownFields ? hasRequiredFields(value, fields) : hasOnlyFields(value, fields)) &&
    digest(value.targetDigest) &&
    [value.reviewId, value.findingId, value.rationale].every(isNonEmptyString) &&
    reviewFindingDispositions.includes(value.disposition as ReviewFindingDisposition)
  );
}
export interface ConsentedApprovedReview {
  readonly review: ReviewV1;
  readonly consent: ReviewConsentV1;
}
export const REVIEW_V1_SCHEMA = Object.freeze({
  id: "Review/v1",
  required: Object.freeze([
    "schema",
    "reviewId",
    "taskId",
    "executionId",
    "verdict",
    "actor",
    "capabilityRef",
    "reason",
    "evidenceChecked",
    "commitSha",
    "iteration",
    "contentDigest",
    "submissionDigest",
    "reviewedAt",
    "findings",
    "resolutions",
  ]),
  optional: Object.freeze(["decisionChecks", "reviewMode", "reviewModeReason"] as const),
  verdicts: reviewVerdicts,
  inputRequired: Object.freeze(["verdict", "reason", "evidenceChecked"] as const),
});
/** Fields a Review record had to carry before submissionDigest, findings, and resolutions were durable. */
export const REVIEW_V1_HISTORICAL_REQUIRED_FIELDS = Object.freeze(
  REVIEW_V1_SCHEMA.required.filter(
    (field) => field !== "submissionDigest" && field !== "findings" && field !== "resolutions",
  ),
);
export const REVIEW_CONSENT_V1_SCHEMA = Object.freeze({
  id: "ReviewConsent/v1",
  required: Object.freeze([
    "schema",
    "consentId",
    "taskId",
    "executionId",
    "reviewId",
    "reviewDigest",
    "contentDigest",
    "submissionDigest",
    "actor",
    "source",
    "consentedAt",
  ]),
});
/**
 * Shape check for a Review copy an event embeds instead of writing. A consent event carries the Review
 * the ledger already admitted, so it is validated at that recording boundary's shape — the same field
 * set `review_recorded` required when it accepted the record — never at the current new-record shape.
 */
export function validateAdmittedReviewV1(value: unknown): readonly ContractValidationIssue[] {
  return validateReviewV1(value, true);
}
export function validateReviewV1(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  const historicalFields = REVIEW_V1_HISTORICAL_REQUIRED_FIELDS,
    allowedFields = [...REVIEW_V1_SCHEMA.required, ...REVIEW_V1_SCHEMA.optional];
  if (
    !isRecord(value) ||
    !(allowUnknownFields
      ? hasRequiredFields(value, historicalFields)
      : hasRequiredFields(value, REVIEW_V1_SCHEMA.required) &&
        Object.keys(value).every((field) => allowedFields.includes(field)))
  )
    return [invalidReviewIssue("Review/v1 fields are incomplete or unknown")];
  const issues: ContractValidationIssue[] = [];
  if (
    value.schema !== "review/v1" ||
    !isNonEmptyString(value.reviewId) ||
    !isNonEmptyString(value.taskId) ||
    !isNonEmptyString(value.executionId) ||
    !isNonEmptyString(value.capabilityRef) ||
    !isNonEmptyString(value.reason) ||
    !timestamp(value.reviewedAt) ||
    !reviewVerdicts.includes(value.verdict as ReviewVerdict)
  )
    issues.push(invalidReviewIssue("review identity, verdict, and reason are required"));
  if (
    !Array.isArray(value.evidenceChecked) ||
    value.evidenceChecked.some((item) => !isNonEmptyString(item)) ||
    (value.commitSha === null ? !digest(value.submissionDigest) : !isNativeCommitSha(value.commitSha)) ||
    !Number.isSafeInteger(value.iteration) ||
    Number(value.iteration) < 0 ||
    !digest(value.contentDigest) ||
    (value.submissionDigest !== undefined && !digest(value.submissionDigest))
  )
    issues.push(invalidReviewIssue("review content cut, evidence, commit, or iteration is invalid"));
  if (value.findings !== undefined) issues.push(...validateReviewFindings(value.findings, allowUnknownFields));
  if (value.resolutions !== undefined) issues.push(...validateReviewResolutions(value.resolutions, allowUnknownFields));
  if (value.decisionChecks !== undefined) issues.push(...validateReviewDecisionChecks(value.decisionChecks));
  issues.push(...validateReviewModeFields(value));
  issues.push(...validateActorAxes(value.actor, allowUnknownFields));
  return issues;
}

export function validateReviewModeFields(value: Record<string, unknown>): readonly ContractValidationIssue[] {
  if (value.reviewMode !== undefined && !reviewModes.includes(value.reviewMode as ReviewMode))
    return [invalidReviewIssue("review mode must be full or incremental_diff")];
  if (value.reviewModeReason !== undefined && !isNonEmptyString(value.reviewModeReason))
    return [invalidReviewIssue("review mode reason must be a non-empty string")];
  if (value.reviewModeReason !== undefined && value.reviewMode !== "full")
    return [invalidReviewIssue("only full review mode may carry a fallback reason")];
  return [];
}

export function validateReviewDecisionChecks(value: unknown): readonly ContractValidationIssue[] {
  if (!Array.isArray(value)) return [invalidReviewIssue("review decisionChecks must be an array")];
  const issues: ContractValidationIssue[] = [],
    seen = new Set<string>();
  for (const check of value) {
    if (!isRecord(check) || Object.keys(check).some((field) => !["ref", "status", "rationale"].includes(field))) {
      issues.push(invalidReviewIssue("review decisionChecks require only ref, status, and optional rationale"));
      continue;
    }
    if (
      typeof check.ref !== "string" ||
      reviewDecisionRef(check.ref) === null ||
      seen.has(check.ref) ||
      !reviewDecisionCheckStatuses.includes(check.status as ReviewDecisionCheckV1["status"]) ||
      (check.status === "not_applicable" && !isNonEmptyString(check.rationale)) ||
      (check.rationale !== undefined && !isNonEmptyString(check.rationale))
    ) {
      issues.push(
        invalidReviewIssue(
          "review decisionChecks require unique refs, a valid status, and a reason for not_applicable",
        ),
      );
      continue;
    }
    seen.add(check.ref);
  }
  return issues;
}

function reviewDecisionRef(ref: string) {
  const parsed = parseEntityRef(ref);
  return parsed?.kind === "decision" && !parsed.externalHarness ? parsed : null;
}

export function reviewDecisionLinks(relations: readonly CoverageRelation[], taskId: string) {
  return relations.flatMap((relation) => {
    if (relation.targetRef !== `task/${taskId}` || relation.relationType !== "derives" || !relationIsCurrent(relation))
      return [];
    const ref = reviewDecisionRef(relation.sourceRef);
    return ref === null ? [] : [ref];
  });
}

export function missingReviewDecisionChecks(
  links: ReturnType<typeof reviewDecisionLinks>,
  decisions: readonly {
    readonly decisionId: string;
    readonly state: string;
    readonly chosen: readonly { readonly id: string }[];
  }[],
  checks: readonly ReviewDecisionCheckV1[],
): readonly string[] {
  const byId = new Map(decisions.map((decision) => [decision.decisionId, decision])),
    provided = new Set(checks.map(({ ref }) => ref)),
    required = new Set<string>();
  for (const link of links) {
    const decision = byId.get(link.id);
    if (decision?.state !== "in_effect") continue;
    if (link.anchor === undefined && decision.chosen.length > 0) {
      for (const { id } of decision.chosen) required.add(`${link.raw}/${id}`);
    } else required.add(link.raw);
  }
  return [...required].filter((ref) => !provided.has(ref)).toSorted();
}

export function validateReviewFindings(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  if (!Array.isArray(value)) return [invalidReviewIssue("review findings must be an array")];
  const issues: ContractValidationIssue[] = [];
  const seen = new Set<string>();
  const optionalFields = Object.keys(REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS),
    allowedFields = new Set(["findingId", "blocking", "text", ...optionalFields]);
  for (const finding of value) {
    const fields = ["findingId", "blocking", "text"] as const;
    if (
      !isRecord(finding) ||
      !hasRequiredFields(finding, fields) ||
      (!allowUnknownFields && Object.keys(finding).some((field) => !allowedFields.has(field)))
    ) {
      issues.push(invalidReviewIssue("review finding fields are incomplete or unknown"));
      continue;
    }
    if (
      !isNonEmptyString(finding.findingId) ||
      seen.has(finding.findingId) ||
      typeof finding.blocking !== "boolean" ||
      !isNonEmptyString(finding.text) ||
      (finding.anchor !== undefined && !isNonEmptyString(finding.anchor))
    )
      issues.push(invalidReviewIssue("review findings require unique ids, blocking flags, and text"));
    else seen.add(finding.findingId);
    const hasInvalidOptionalField = optionalFields.some((field) => {
      const fieldValue = finding[field];
      return (
        fieldValue !== undefined &&
        !isValidReviewFindingOptionalFieldValue(
          REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS[field as keyof typeof REVIEW_FINDING_V1_OPTIONAL_FIELD_CONTRACTS],
          fieldValue,
        )
      );
    });
    if (hasInvalidOptionalField)
      issues.push(
        invalidReviewIssue(
          "review finding category, label, evidence digest, prior finding refs, or reverify are invalid when present",
        ),
      );
    // The merge gate owns CI. A current review may record a check observation, never block on one.
    // Historical review_recorded events use allowUnknownFields and stay replayable.
    if (!allowUnknownFields && finding.category === "ci-required" && finding.blocking === true)
      issues.push(invalidReviewIssue("ci-required findings are merge-gate observations and cannot be blocking"));
  }
  return issues;
}

export function isValidReviewFindingOptionalFieldValue(
  contract: ReviewFindingOptionalFieldContract,
  value: unknown,
): boolean {
  switch (contract.kind) {
    case "non-empty-string":
      return isNonEmptyString(value);
    case "enum":
      return typeof value === "string" && (contract.values as readonly string[]).includes(value);
    case "sha256-digest":
      return typeof value === "string" && contract.pattern.test(value);
    case "non-empty-string-array":
      return (
        Array.isArray(value) &&
        value.length >= contract.minItems &&
        value.every((reference) => isNonEmptyString(reference))
      );
  }
}

export function validateReviewResolutions(
  value: unknown,
  allowUnknownFields = false,
): readonly ContractValidationIssue[] {
  if (!Array.isArray(value)) return [invalidReviewIssue("review resolutions must be an array")];
  const issues: ContractValidationIssue[] = [];
  for (const resolution of value) {
    const fields = ["reviewId", "findingId", "resolution"] as const;
    if (!isRecord(resolution) || !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(resolution, fields)) {
      issues.push(invalidReviewIssue("review resolution fields are incomplete or unknown"));
      continue;
    }
    if (
      !isNonEmptyString(resolution.reviewId) ||
      !isNonEmptyString(resolution.findingId) ||
      !["upheld", "withdrawn"].includes(String(resolution.resolution))
    )
      issues.push(invalidReviewIssue("review resolutions require review/finding ids and a valid resolution"));
  }
  return issues;
}

export function validateTaskReviewResponseV1(
  value: unknown,
  allowUnknownFields = false,
  includeAuthority = true,
): readonly ContractValidationIssue[] {
  const fields = ["reviewId", "findingId", "disposition", "rationale", "actor", "respondedAt"] as const;
  if (!isRecord(value) || !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, fields))
    return [invalidReviewIssue("task review response fields are incomplete or unknown")];
  const valid =
    [value.reviewId, value.findingId, value.rationale].every(isNonEmptyString) &&
    ["adopt", "rebut"].includes(String(value.disposition)) &&
    (!includeAuthority ||
      (timestamp(value.respondedAt) && validateActorAxes(value.actor, allowUnknownFields).length === 0));
  return valid ? [] : [invalidReviewIssue("task review response must name a finding and disposition rationale")];
}
export function validateReviewConsentV1(
  value: unknown,
  allowUnknownFields = false,
): readonly ContractValidationIssue[] {
  const historicalFields = REVIEW_CONSENT_V1_SCHEMA.required.filter((field) => field !== "submissionDigest");
  if (
    !isRecord(value) ||
    !(allowUnknownFields
      ? hasRequiredFields(value, historicalFields)
      : hasOnlyFields(value, REVIEW_CONSENT_V1_SCHEMA.required))
  )
    return [invalidReviewIssue("ReviewConsent/v1 fields are incomplete or unknown")];
  const valid =
    value.schema === "review-consent/v1" &&
    [value.consentId, value.taskId, value.executionId, value.reviewId].every(isNonEmptyString) &&
    timestamp(value.consentedAt) &&
    digest(value.reviewDigest) &&
    digest(value.contentDigest) &&
    (value.submissionDigest === undefined || digest(value.submissionDigest)) &&
    validateActorAxes(value.actor, allowUnknownFields).length === 0 &&
    validateWriteSource(value.source, allowUnknownFields).length === 0;
  return valid ? [] : [invalidReviewIssue("consent must bind review/content digests, execution, actor, and source")];
}
export function approvedReviewHistoryForExecution(
  reviews: readonly ReviewV1[],
  execution: ExecutionV1,
): readonly ReviewV1[] {
  return reviewsForExecution(reviews, execution).filter((review) => review.verdict === "approved");
}

export function hasApprovedReviewForExecution(
  reviews: readonly ReviewV1[],
  execution: ProjectedExecution,
  dispositions: readonly ReviewDispositionV1[] = [],
): boolean {
  if (execution.schema !== "execution/v1" || !execution.submission) return false;
  const currentReviews = reviewsForExecution(reviews, execution);
  if (!currentReviews.some((review) => review.verdict === "approved")) return false;
  const disposed = disposedReviewIdsForSubmission(dispositions, submissionDigest(execution.submission));
  return !currentReviews.some((review) => review.verdict === "changes_requested" && !disposed.has(review.reviewId));
}

/** True when a cut already has an effective review verdict (approved or undisposed changes_requested); dismissed reviews do not satisfy the review gate. */
export function hasEffectiveReviewForExecution(
  reviews: readonly ReviewV1[],
  execution: ProjectedExecution,
  dispositions: readonly ReviewDispositionV1[] = [],
): boolean {
  if (execution.schema !== "execution/v1" || !execution.submission) return false;
  const currentReviews = reviewsForExecution(reviews, execution),
    disposed = disposedReviewIdsForSubmission(dispositions, submissionDigest(execution.submission));
  return currentReviews.some(
    (review) =>
      review.verdict === "approved" || (review.verdict === "changes_requested" && !disposed.has(review.reviewId)),
  );
}

export function reviewsForExecution(reviews: readonly ReviewV1[], execution: ExecutionV1): readonly ReviewV1[] {
  if (!execution.submission || !execution.submittedAt) return [];
  const pinned = submissionDigest(execution.submission),
    submittedAt = Date.parse(execution.submittedAt);
  return reviews.filter(
    (review) =>
      review.executionId === execution.executionId &&
      review.iteration === execution.iteration &&
      review.commitSha === execution.submission?.commitSha &&
      Date.parse(review.reviewedAt) >= submittedAt &&
      (review.submissionDigest === undefined || review.submissionDigest === pinned),
  );
}

export function consentedApprovedReviewForExecution(
  reviews: readonly ReviewV1[],
  consents: readonly ReviewConsentV1[],
  execution: ProjectedExecution,
  dispositions: readonly ReviewDispositionV1[] = [],
): ConsentedApprovedReview | undefined {
  if (execution.schema !== "execution/v1" || !execution.submission || !execution.submittedAt) return undefined;
  const currentReviews = reviewsForExecution(reviews, execution),
    currentSubmissionDigest = submissionDigest(execution.submission),
    submittedAt = Date.parse(execution.submittedAt);
  for (let index = consents.length - 1; index >= 0; index -= 1) {
    const consent = consents[index]!;
    if (consent.executionId !== execution.executionId || Date.parse(consent.consentedAt) < submittedAt) continue;
    // dec_BEFCF7D0484E901F187C2C8EC6 CH2: the one cross-submission citation — a previous round's
    // changes_requested review the owner verified on this cut. Only the owner-verify consent path
    // can dispose an earlier round's review on the current submission, so the disposition proves it.
    const current = currentReviews.find((value) => value.reviewId === consent.reviewId),
      review =
        current ??
        reviews.find(
          (value) =>
            value.reviewId === consent.reviewId &&
            value.taskId === execution.taskId &&
            value.iteration < execution.iteration &&
            value.verdict === "changes_requested",
        );
    if (
      review &&
      reviewConsentConflicts({
        selectedReview: review,
        allowSelectedChangesRequested: true,
        selectedOwnerVerified: current === undefined,
        reviews: currentReviews,
        dispositions,
        currentSubmissionDigest,
      }).length === 0 &&
      (consent.submissionDigest === currentSubmissionDigest ||
        (consent.submissionDigest === undefined && current !== undefined)) &&
      consent.reviewDigest === reviewDigest(review) &&
      consent.contentDigest === review.contentDigest
    )
      return { review, consent };
  }
  return undefined;
}
export function reviewDigest(review: ReviewV1): `sha256:${string}` {
  return `sha256:${sha256Text(stableStringify(review))}`;
}

function invalidReviewIssue(message: string): ContractValidationIssue {
  return { code: "invalid_review", message };
}
