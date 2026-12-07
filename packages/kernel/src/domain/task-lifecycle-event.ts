import {
  executionStewardshipEpoch,
  isNativeCommitSha,
  isSubmissionId,
  submissionDigest,
  validExecutionWipCheckpoint,
  validateExecutionAnnotationV1s,
  validateExecutionV1,
  validateLeaseHolder,
  validateLeaseV1,
} from "./execution.ts";
import type {
  ExecutionAnnotationV1,
  ExecutionV1,
  ExecutionWipCheckpointV1,
  LeaseHolder,
  LeaseV1,
  SubmissionV1,
} from "./execution.ts";
import { isOrphanRuntimeRecoveryAudit, type OrphanRuntimeRecoveryAudit } from "./orphan-runtime-recovery.ts";
import {
  validateAdmittedReviewV1,
  validateReviewConsentV1,
  validateReviewDispositionV1,
  validateReviewV1,
  validateTaskReviewResponseV1,
} from "./review.ts";
import type { ReviewConsentV1, ReviewDispositionV1, ReviewV1, TaskReviewResponseV1 } from "./review.ts";
import { validateActorAxes, validateTaskV2 } from "./task.ts";
import type { ActorAxes, ContractValidationIssue, TaskV2 } from "./task.ts";
import { validateTaskGraph } from "./task-graph.ts";
import type { TaskEdgeTaken } from "./task-graph.ts";
import {
  isRetiredCodeDocEventType,
  validateRetiredCodeDocPayload,
  type RetiredCodeDocEventType,
  type RetiredCodeDocRepointV1,
  type RetiredCodeDocWitnessV1,
} from "./code-doc-retirement.ts";
import { validateCompletionGateWitnessV1, type CompletionGateWitnessV1 } from "./completion-gate-witness.ts";
import {
  hasOnlyFields,
  hasRequiredFields,
  isNonEmptyString,
  isRecord,
  sameActorIdentity,
  sameWriteSource,
  serializeEventEnvelope,
  validateWriteSource,
} from "./write-chain.contract.ts";
import type { EventEnvelope } from "./write-chain.contract.ts";
import { normalizeRelativeDocumentPath } from "../layout/portable-path.ts";
import { isValidDocEventChange } from "./doc-sync-writer.ts";
import type { DocEventChange } from "./doc-sync-types.ts";
import { timestamp } from "./timestamp.ts";
import { validFactStillHoldsAttestation, type FactStillHoldsAttestation } from "./fact-retirement-readiness.ts";
import { isValidCloseoutGateRecord, type CloseoutGate } from "./settings-closeout.ts";
import { isSamePerson } from "./actor-domain-services.ts";
export const taskEventTypes = [
  "task_created",
  "task_assigned",
  "task_unassigned",
  "execution_started",
  "execution_stewardship_transferred",
  "execution_wip_checkpointed",
  "lease_renewed",
  "execution_submitted",
  "submission_forwarded",
  "submission_returned",
  "execution_executor_declared",
  "execution_annotated",
  "review_recorded",
  "task_review_responded",
  "review_consent_recorded",
  "review_consent_overridden",
  "completion_gate_verified",
  "gate_run_changed",
  "task_completion_generation_retired",
  "task_completed",
  "lease_released",
  "task_transitioned",
  "task_amended",
  "task_archived",
  "task_superseded",
  "task_deleted",
  "task_reopened",
  "task_contract_migrated",
  "task_relation_added",
  "task_authority_transferred",
] as const;
export type TaskEventType = (typeof taskEventTypes)[number];
/** Historical assignment envelopes remain readable for the offline Relation migration only. */
export const retiredTaskAssignmentEventTypes = ["task_assigned", "task_unassigned"] as const;
// Lifecycle claims are machine-rendered documents. The one exception mirrors the
// bootstrap claim contract: `task_plan.md` is owned by doc-sync (`markdown-body-replaceable/v1`),
// so a lifecycle retitle of an already-published plan must keep the prose policy — otherwise the
// next prose sync of that plan would be rejected as `semantic_policy_changed`.
export interface LifecycleDocumentClaim {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: "text/markdown" | "application/json";
  readonly policyId: "typed-machine-writer/v1" | "markdown-body-replaceable/v1";
}
export type TaskCarriedDocumentChange = DocEventChange;
type TaskEventEnvelope<T extends TaskEventType | RetiredCodeDocEventType, P> = EventEnvelope<
  "task-event/v1",
  T,
  ActorAxes,
  P & {
    readonly documentClaims: readonly LifecycleDocumentClaim[];
    readonly carriedDocumentClaims?: readonly TaskCarriedDocumentChange[];
  }
> & { readonly taskId: string };
export type TaskCreatedEvent = EventEnvelope<
  "task-event/v1",
  "task_created",
  ActorAxes,
  {
    readonly task: TaskV2;
    readonly documentClaims?: readonly LifecycleDocumentClaim[];
    readonly carriedDocumentClaims?: readonly TaskCarriedDocumentChange[];
  }
> & { readonly taskId: string };
export type LeaseChangeReason = "initial_claim" | "same_principal_reconnect" | "ttl_expired_takeover";
export type ExecutionStartedEvent = TaskEventEnvelope<
  "execution_started",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly lease: LeaseV1;
    readonly previousHolder: LeaseHolder | null;
    readonly leaseExpiresAt: string;
    readonly reason: LeaseChangeReason;
  }
>;
export type StewardshipTransferMode = "accept_handoff" | "offline_takeover";
export type ExecutionStewardshipTransferredEvent = TaskEventEnvelope<
  "execution_stewardship_transferred",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly lease: LeaseV1;
    readonly previousHolder: LeaseHolder | null;
    readonly previousStewardshipEpoch: number;
    readonly stewardshipEpoch: number;
    readonly mode: StewardshipTransferMode;
    readonly peerRequestId?: string;
    readonly reason: string;
    readonly leaseExpiresAt: string;
    readonly orphanRecovery?: OrphanRuntimeRecoveryAudit;
  }
>;
export type ExecutionWipCheckpointedEvent = TaskEventEnvelope<
  "execution_wip_checkpointed",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly checkpoint: ExecutionWipCheckpointV1;
  }
>;
export type LeaseRenewedEvent = TaskEventEnvelope<
  "lease_renewed",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly lease: LeaseV1;
    readonly previousHolder: LeaseHolder;
    readonly leaseExpiresAt: string;
    readonly reason: "same_principal_reconnect";
  }
>;
export type ExecutionSubmittedEvent = TaskEventEnvelope<
  "execution_submitted",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly edge?: TaskEdgeTaken;
    readonly supersedesSubmissionId?: string;
  }
>;
/** The owning CEO's review forward: the submitted cut enters the independent review gate. */
export type SubmissionForwardedEvent = TaskEventEnvelope<
  "submission_forwarded",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly reason: string;
  }
>;
/** The owner's return order as written before automatic rework (dec_E369B861 CH5 retired the
 * command; the event stays replayable history): the cut is closed and the task returns to the
 * implementation node on the next iteration with the adjudicated note. */
export type SubmissionReturnedEvent = TaskEventEnvelope<
  "submission_returned",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly reason: string;
    /** Present when the return adjudicates a recorded review verdict. */
    readonly reviewId?: string;
  }
>;
export type ExecutionExecutorDeclaredEvent = TaskEventEnvelope<
  "execution_executor_declared",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly previousActor: ActorAxes;
    /** Absent only on executor declarations written before dispatch-lineage auditing. */
    readonly dispatchTaskId?: string;
    readonly reason: string;
  }
>;
export type ExecutionAnnotatedEvent = TaskEventEnvelope<
  "execution_annotated",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    /** The single note this event appended; the same record is the last entry of execution.annotations. */
    readonly annotation: ExecutionAnnotationV1;
  }
>;
export type ReviewRecordedEvent = TaskEventEnvelope<
  "review_recorded",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly review: ReviewV1;
    readonly edge?: TaskEdgeTaken;
  }
>;
export type TaskReviewRespondedEvent = TaskEventEnvelope<
  "task_review_responded",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly responses: readonly TaskReviewResponseV1[];
  }
>;
export type ReviewConsentRecordedEvent = TaskEventEnvelope<
  "review_consent_recorded",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly review: ReviewV1;
    readonly consent: ReviewConsentV1;
    /** Verified OAuth token issued-to client; optional for local/historical consent. */
    readonly azp?: string;
  }
>;
export type ReviewConsentOverrideRecordedEvent = TaskEventEnvelope<
  "review_consent_overridden",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly review: ReviewV1;
    readonly consent: ReviewConsentV1;
    /** Verified OAuth token issued-to client; optional for local/historical consent. */
    readonly azp?: string;
    readonly disposition: ReviewDispositionV1;
  }
>;
type RetiredCodeDocReconciledEvent = TaskEventEnvelope<
  "code_doc_reconciled",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly witness: RetiredCodeDocWitnessV1;
  }
>;
type RetiredCodeDocRepointedEvent = TaskEventEnvelope<
  "code_doc_repointed",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly record: RetiredCodeDocRepointV1;
  }
>;
export type CompletionGateVerifiedEvent = TaskEventEnvelope<
  "completion_gate_verified",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly witness: CompletionGateWitnessV1;
  }
>;
export type GateRunChangedEvent = TaskEventEnvelope<
  "gate_run_changed",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly runId: string;
    readonly operation: "claim" | "settle" | "revoke";
  }
>;
export type TaskCompletedEvent = TaskEventEnvelope<
  "task_completed",
  {
    readonly historicalAcceptance?: { readonly sourceGeneration: 1 | 2; readonly sourceRevision: number };
    readonly task: TaskV2;
    readonly execution?: ExecutionV1;
    readonly siblingResolution?: {
      readonly sourceTaskId: string;
      readonly rationale: string;
      readonly factRef: string;
    };
    readonly externalResolution?: {
      readonly commitSha: string;
      readonly rationale: string;
      readonly factRef: string;
    };
    readonly closeoutGates?: Readonly<Record<CloseoutGate, boolean>>;
    readonly factRetirementAttestations?: readonly FactStillHoldsAttestation[];
  }
>;
export interface TaskMutationV1 {
  readonly command:
    | "assign"
    | "unassign"
    | "release"
    | "transition"
    | "amend"
    | "archive"
    | "supersede"
    | "delete"
    | "reopen"
    | "contract-migrate"
    | "relate";
  readonly reason: string;
  readonly fields: readonly string[];
}
export type LeaseReleasedEvent = TaskEventEnvelope<
  "lease_released",
  {
    readonly task: TaskV2;
    readonly execution: ExecutionV1;
    readonly releasedLease: LeaseV1;
    readonly mutation: TaskMutationV1;
  }
>;
export type CompletionGenerationRetiredEvent = TaskEventEnvelope<
  "task_completion_generation_retired",
  { readonly task: TaskV2; readonly execution: ExecutionV1; readonly sourceGeneration: 1 | 2 }
>;
export type TaskAuthorityTransferredEvent = TaskEventEnvelope<
  "task_authority_transferred",
  {
    readonly task: TaskV2;
    readonly previousOwner: ActorAxes;
    readonly newOwner: ActorAxes;
    readonly rationale: string;
  }
>;
export type TaskMutationEventType = Exclude<
  TaskEventType,
  | "task_created"
  | "execution_started"
  | "execution_stewardship_transferred"
  | "execution_wip_checkpointed"
  | "lease_renewed"
  | "execution_submitted"
  | "submission_forwarded"
  | "submission_returned"
  | "execution_executor_declared"
  | "execution_annotated"
  | "review_recorded"
  | "task_review_responded"
  | "review_consent_recorded"
  | "review_consent_overridden"
  | "completion_gate_verified"
  | "gate_run_changed"
  | "task_completion_generation_retired"
  | "task_completed"
  | "lease_released"
  | "task_authority_transferred"
>;
export type TaskMutationEvent = TaskEventEnvelope<
  TaskMutationEventType,
  { readonly task: TaskV2; readonly mutation: TaskMutationV1 }
>;

// dec_5DBF5F2B38719E4B52003D178D/CH1: metadata edits and round arrangements
// share the same amendment constructor; adapters only add their event envelope.
export function taskAmendment(
  task: TaskV2,
  reason: string,
  fields: readonly string[],
): {
  readonly type: "task_amended";
  readonly task: TaskV2;
  readonly audit: TaskMutationV1 & { readonly command: "amend" };
} {
  return {
    type: "task_amended",
    task,
    audit: { command: "amend", reason, fields },
  };
}

/**
 * The one supersede transition: the replaced Task is cancelled (terminal) and its package is
 * archived because of that terminal replacement lineage, never as a second, independently written
 * disposition. `pinned` clears like every other terminal transition. The writer and the replay
 * reducer both call this, so a fresh event and a rebuilt projection cannot disagree.
 */
export function supersededTaskState(task: TaskV2, supersededBy: string | null): TaskV2 {
  return {
    ...task,
    status: "cancelled",
    pinned: false,
    packageDisposition: "archived",
    ...(supersededBy === null ? {} : { supersededBy }),
  };
}

export type TaskEventV1 =
  | TaskCreatedEvent
  | ExecutionStartedEvent
  | ExecutionStewardshipTransferredEvent
  | ExecutionWipCheckpointedEvent
  | LeaseRenewedEvent
  | ExecutionSubmittedEvent
  | SubmissionForwardedEvent
  | SubmissionReturnedEvent
  | ExecutionExecutorDeclaredEvent
  | ExecutionAnnotatedEvent
  | ReviewRecordedEvent
  | TaskReviewRespondedEvent
  | ReviewConsentRecordedEvent
  | ReviewConsentOverrideRecordedEvent
  | RetiredCodeDocReconciledEvent
  | RetiredCodeDocRepointedEvent
  | CompletionGateVerifiedEvent
  | GateRunChangedEvent
  | CompletionGenerationRetiredEvent
  | TaskCompletedEvent
  | LeaseReleasedEvent
  | TaskAuthorityTransferredEvent
  | TaskMutationEvent;
export type TaskLifecycleErrorCode =
  | "missing_field"
  | "invalid_schema"
  | "invalid_transition"
  | "invalid_proof"
  | "invalid_graph"
  | "manual_intervention_required"
  | "frozen_write_plan";
export class TaskLifecycleContractError extends Error {
  readonly code: TaskLifecycleErrorCode;
  readonly issues: readonly ContractValidationIssue[];
  constructor(code: TaskLifecycleErrorCode, issues: readonly ContractValidationIssue[]) {
    super(issues.map((issue) => issue.message).join("; "));
    this.name = "TaskLifecycleContractError";
    this.code = code;
    this.issues = issues;
  }
}
/** Increment when a task-event shape change makes older replica implementations unable to replay it. */
export const TASK_EVENT_SHAPE_COMPAT_VERSION = 6;
export const TASK_EVENT_V1_SCHEMA = Object.freeze({
  id: "task-event/v1",
  required: Object.freeze([
    "schema",
    "eventId",
    "workspaceRevision",
    "opId",
    "taskId",
    "type",
    "actor",
    "source",
    "occurredAt",
    "payload",
  ]),
  types: taskEventTypes,
});
export function validateTaskEvent(value: unknown): readonly ContractValidationIssue[] {
  return validateTaskEventFields(value, true);
}
export function validateCurrentTaskEvent(value: unknown): readonly ContractValidationIssue[] {
  return validateTaskEventFields(value, false);
}
function validateTaskEventFields(value: unknown, allowUnknownFields: boolean): readonly ContractValidationIssue[] {
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, TASK_EVENT_V1_SCHEMA.required)
  )
    return [invalidEventPayloadIssue("task-event/v1 fields are incomplete or unknown")];
  const issues: ContractValidationIssue[] = [];
  if (value.schema !== "task-event/v1")
    issues.push({
      code: "invalid_schema",
      message: "event must use task-event/v1",
    });
  if (
    !isNonEmptyString(value.eventId) ||
    !isNonEmptyString(value.opId) ||
    !isNonEmptyString(value.taskId) ||
    !timestamp(value.occurredAt) ||
    !Number.isInteger(value.workspaceRevision) ||
    (value.workspaceRevision as number) < 1 ||
    // Retired envelopes stay readable history; current admission rejects assignment envelopes
    // even though their names remain in the v1 compatibility type list.
    !(allowUnknownFields
      ? isNonEmptyString(value.type)
      : taskEventTypes.includes(value.type as TaskEventType) &&
        !(retiredTaskAssignmentEventTypes as readonly string[]).includes(String(value.type)))
  )
    issues.push(invalidEventPayloadIssue("event identity, revision, or type is invalid"));
  issues.push(...validateActorAxes(value.actor, allowUnknownFields));
  if (validateWriteSource(value.source, allowUnknownFields).length)
    issues.push(invalidEventPayloadIssue("event source is invalid"));
  if (!isRecord(value.payload)) return [...issues, invalidEventPayloadIssue("event payload must be an object")];
  const payload = value.payload,
    carried = payload.carriedDocumentClaims,
    payloadWithoutCarried = isRecord(payload)
      ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "carriedDocumentClaims"))
      : payload,
    fields = [
      ...lifecyclePayloadFields(
        String(value.type),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "edge"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "factRetirementAttestations"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "dispatchTaskId"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "supersedesSubmissionId"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "closeoutGates"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "siblingResolution"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "reviewId"),
        Object.hasOwn(payloadWithoutCarried as Record<string, unknown>, "externalResolution"),
      ),
      ...((value.type === "review_consent_recorded" || value.type === "review_consent_overridden") &&
      Object.hasOwn(payload, "azp")
        ? ["azp"]
        : []),
      ...(value.type === "execution_stewardship_transferred" && Object.hasOwn(payload, "peerRequestId")
        ? ["peerRequestId"]
        : []),
      ...(value.type === "execution_stewardship_transferred" && Object.hasOwn(payload, "orphanRecovery")
        ? ["orphanRecovery"]
        : []),
    ],
    claims = payload.documentClaims;
  if (
    allowUnknownFields &&
    !taskEventTypes.includes(value.type as TaskEventType) &&
    !isRetiredCodeDocEventType(String(value.type))
  )
    return issues;
  const claimlessFields =
    value.type === "task_created"
      ? ["task"]
      : lifecyclePayloadFields(
          String(value.type),
          Object.hasOwn(payload, "edge"),
          Object.hasOwn(payload, "factRetirementAttestations"),
          Object.hasOwn(payload, "dispatchTaskId"),
          Object.hasOwn(payload, "supersedesSubmissionId"),
        ).filter((field) => field !== "documentClaims");
  const payloadFields = allowUnknownFields ? hasRequiredFields : hasOnlyFields;
  const validPayloadFields =
    (value.type === "task_created" || value.type === "lease_renewed") && claims === undefined
      ? payloadFields(payloadWithoutCarried as Record<string, unknown>, claimlessFields)
      : payloadFields(payloadWithoutCarried as Record<string, unknown>, fields);
  if (
    !validPayloadFields ||
    (claims !== undefined &&
      (!Array.isArray(claims) || claims.some((claim) => !validLifecycleClaim(claim, allowUnknownFields)))) ||
    (carried !== undefined &&
      (!Array.isArray(carried) ||
        carried.length === 0 ||
        carried.some((change) => !isValidDocEventChange(change, allowUnknownFields))))
  )
    return [...issues, invalidEventPayloadIssue(`${String(value.type)} payload fields or document claims are invalid`)];
  issues.push(...validateTaskV2(payload.task, allowUnknownFields));
  if (payload.siblingResolution !== undefined) {
    const resolution = payload.siblingResolution;
    if (
      value.type !== "task_completed" ||
      payload.execution !== undefined ||
      payload.externalResolution !== undefined ||
      !isRecord(resolution) ||
      !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(resolution, ["sourceTaskId", "rationale", "factRef"]) ||
      !isNonEmptyString(resolution.sourceTaskId) ||
      resolution.sourceTaskId === value.taskId ||
      !isNonEmptyString(resolution.rationale) ||
      !/^fact\/F-[0-9A-HJKMNP-TV-Z]{8}$/u.test(String(resolution.factRef))
    )
      issues.push(
        invalidEventPayloadIssue("sibling resolution must name another task, a rationale, and a canonical Fact"),
      );
  }
  if (payload.externalResolution !== undefined) {
    const resolution = payload.externalResolution;
    if (
      value.type !== "task_completed" ||
      payload.execution !== undefined ||
      payload.siblingResolution !== undefined ||
      !isRecord(resolution) ||
      !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(resolution, ["commitSha", "rationale", "factRef"]) ||
      !isNativeCommitSha(resolution.commitSha) ||
      !isNonEmptyString(resolution.rationale) ||
      !/^fact\/F-[0-9A-HJKMNP-TV-Z]{8}$/u.test(String(resolution.factRef))
    )
      issues.push(
        invalidEventPayloadIssue(
          "external resolution must name a commit, a rationale, and a canonical Fact without an execution",
        ),
      );
  }
  if (payload.historicalAcceptance !== undefined) {
    const accepted = payload.historicalAcceptance;
    if (
      !allowUnknownFields ||
      value.type !== "task_completed" ||
      !isRecord(accepted) ||
      !hasRequiredFields(accepted, ["sourceGeneration", "sourceRevision"]) ||
      (accepted.sourceGeneration !== 1 && accepted.sourceGeneration !== 2) ||
      accepted.sourceRevision !== value.workspaceRevision
    )
      issues.push(invalidEventPayloadIssue("historical completion must preserve its source acceptance revision"));
  }
  if (
    [
      "execution_started",
      "execution_stewardship_transferred",
      "execution_wip_checkpointed",
      "lease_renewed",
      "execution_submitted",
      "submission_forwarded",
      "submission_returned",
      "execution_executor_declared",
      "execution_annotated",
      "review_recorded",
      "review_consent_recorded",
      "review_consent_overridden",
      "completion_gate_verified",
      "gate_run_changed",
      "task_completion_generation_retired",
      ...(value.type === "task_completed" &&
      isRecord(payload) &&
      (payload.siblingResolution !== undefined || payload.externalResolution !== undefined)
        ? []
        : ["task_completed"]),
      "lease_released",
    ].includes(String(value.type))
  )
    issues.push(...validateExecutionV1(payload.execution, allowUnknownFields));
  if (
    value.type === "task_completion_generation_retired" &&
    payload.sourceGeneration !== 1 &&
    payload.sourceGeneration !== 2
  )
    issues.push(invalidEventPayloadIssue("completion retirement requires the offline source generation"));
  if (value.type === "submission_forwarded" && !isNonEmptyString(payload.reason))
    issues.push(invalidEventPayloadIssue("a forward adjudication must carry the owner's auditable note"));
  if (
    value.type === "submission_returned" &&
    (!isNonEmptyString(payload.reason) || (Object.hasOwn(payload, "reviewId") && !isNonEmptyString(payload.reviewId)))
  )
    issues.push(invalidEventPayloadIssue("a return adjudication must carry the owner's note and a recorded review id"));
  if (value.type === "execution_started" || value.type === "lease_renewed") {
    issues.push(...validateLeaseV1(payload.lease, allowUnknownFields));
    if (payload.previousHolder !== null)
      issues.push(...validateLeaseHolder(payload.previousHolder, allowUnknownFields));
    if (
      !timestamp(payload.leaseExpiresAt) ||
      !["initial_claim", "same_principal_reconnect", "ttl_expired_takeover"].includes(String(payload.reason)) ||
      (value.type === "lease_renewed" &&
        (payload.previousHolder === null || payload.reason !== "same_principal_reconnect"))
    )
      issues.push(invalidEventPayloadIssue("lease event history is invalid"));
  }
  if (value.type === "execution_stewardship_transferred") {
    issues.push(...validateLeaseV1(payload.lease, allowUnknownFields));
    if (payload.previousHolder !== null)
      issues.push(...validateLeaseHolder(payload.previousHolder, allowUnknownFields));
    if (payload.orphanRecovery !== undefined && !isOrphanRuntimeRecoveryAudit(payload.orphanRecovery))
      issues.push(invalidEventPayloadIssue("execution stewardship transfer orphanRecovery audit is invalid"));
    const prevEpoch = payload.previousStewardshipEpoch,
      nextEpoch = payload.stewardshipEpoch,
      exec = isRecord(payload.execution) ? (payload.execution as unknown as ExecutionV1) : null,
      lease = isRecord(payload.lease) ? (payload.lease as unknown as LeaseV1) : null;
    if (
      !Number.isSafeInteger(prevEpoch) ||
      Number(prevEpoch) < 1 ||
      !Number.isSafeInteger(nextEpoch) ||
      Number(nextEpoch) !== Number(prevEpoch) + 1 ||
      (payload.mode !== "accept_handoff" && payload.mode !== "offline_takeover") ||
      !isNonEmptyString(payload.reason) ||
      !timestamp(payload.leaseExpiresAt) ||
      (payload.peerRequestId !== undefined && !isNonEmptyString(payload.peerRequestId)) ||
      !exec ||
      !lease ||
      executionStewardshipEpoch(exec) !== nextEpoch ||
      lease.stewardshipEpoch !== nextEpoch ||
      lease.executionId !== exec.executionId ||
      lease.taskId !== value.taskId ||
      lease.phase !== "held"
    )
      issues.push(
        invalidEventPayloadIssue(
          "execution stewardship transfer must advance stewardshipEpoch monotonically with held lease",
        ),
      );
  }
  if (value.type === "execution_wip_checkpointed") {
    const exec = isRecord(payload.execution) ? (payload.execution as unknown as ExecutionV1) : null;
    if (
      !validExecutionWipCheckpoint(payload.checkpoint) ||
      !exec ||
      payload.checkpoint.stewardshipEpoch !== executionStewardshipEpoch(exec)
    )
      issues.push(invalidEventPayloadIssue("execution WIP checkpoint must match the execution stewardshipEpoch"));
  }
  if (value.type === "execution_executor_declared") {
    const previousActor = payload.previousActor,
      executionActor = isRecord(payload.execution) ? payload.execution.actor : null,
      actorsValid =
        validateActorAxes(previousActor, allowUnknownFields).length === 0 &&
        validateActorAxes(executionActor, allowUnknownFields).length === 0 &&
        validateActorAxes(value.actor, allowUnknownFields).length === 0;
    issues.push(...validateActorAxes(previousActor, allowUnknownFields));
    if (
      !isNonEmptyString(payload.reason) ||
      (Object.hasOwn(payload, "dispatchTaskId") && !isNonEmptyString(payload.dispatchTaskId)) ||
      !actorsValid ||
      (previousActor as ActorAxes).executor !== null ||
      (executionActor as ActorAxes).executor === null ||
      !isSamePerson(previousActor as ActorAxes, value.actor as ActorAxes) ||
      !isSamePerson(executionActor as ActorAxes, value.actor as ActorAxes)
    )
      issues.push(
        invalidEventPayloadIssue(
          "executor declaration must preserve the previous bare actor, " +
            "bind a same-principal agent, and state a reason",
        ),
      );
  }
  if (value.type === "execution_annotated") {
    issues.push(...validateExecutionAnnotationV1s([payload.annotation], allowUnknownFields));
    if (
      isRecord(payload.annotation) &&
      (!sameActorIdentity(payload.annotation.actor, value.actor) || payload.annotation.annotatedAt !== value.occurredAt)
    )
      issues.push(invalidEventPayloadIssue("execution annotation must be pinned to its canonical event envelope"));
  }
  if (value.type === "review_recorded") issues.push(...validateReviewV1(payload.review, allowUnknownFields));
  if (value.type === "task_review_responded") {
    if (!Array.isArray(payload.responses) || payload.responses.length === 0)
      issues.push(invalidEventPayloadIssue("task review response event requires a non-empty responses array"));
    else
      for (const response of payload.responses)
        issues.push(...validateTaskReviewResponseV1(response, allowUnknownFields));
  }
  // A consent embeds the Review the ledger already admitted; `review_recorded` above is what admits a new
  // one, so this copy is validated at that recording boundary's shape rather than the current record shape.
  if (value.type === "review_consent_recorded" || value.type === "review_consent_overridden")
    issues.push(
      ...validateAdmittedReviewV1(payload.review),
      ...validateReviewConsentV1(payload.consent, allowUnknownFields),
      ...(payload.azp === undefined || isNonEmptyString(payload.azp)
        ? []
        : [invalidEventPayloadIssue("consent azp must identify the token issued-to client")]),
      ...(payload.disposition === undefined
        ? []
        : validateReviewDispositionV1(payload.disposition, allowUnknownFields)),
    );
  if (
    value.type === "review_consent_overridden" &&
    isRecord(payload.disposition) &&
    isRecord(payload.execution) &&
    (() => {
      const disposition = payload.disposition as Record<string, unknown>,
        execution = payload.execution as Record<string, unknown>,
        review = isRecord(payload.review) ? payload.review : undefined,
        ruling = isRecord(disposition.findingRuling) ? disposition.findingRuling : undefined,
        findings = Array.isArray(review?.findings) ? review.findings : undefined;
      return (
        disposition.taskId !== value.taskId ||
        disposition.executionId !== execution.executionId ||
        disposition.iteration !== execution.iteration ||
        !execution.submission ||
        disposition.submissionDigest !== submissionDigest(execution.submission as SubmissionV1) ||
        !sameActorIdentity(disposition.actor, value.actor) ||
        !sameWriteSource(disposition.source, value.source) ||
        disposition.disposedAt !== value.occurredAt ||
        (ruling !== undefined &&
          (ruling.targetDigest !== disposition.submissionDigest ||
            ruling.reviewId !== review?.reviewId ||
            ruling.rationale !== disposition.rationale ||
            findings === undefined ||
            !findings.some((finding: unknown) => isRecord(finding) && finding.findingId === ruling.findingId)))
      );
    })()
  )
    issues.push(invalidEventPayloadIssue("review disposition must be pinned to its event and execution cut"));
  // Retired 2026-10-21: accepted history stays readable, current admission rejects the types.
  if (isRetiredCodeDocEventType(String(value.type)))
    issues.push(...validateRetiredCodeDocPayload(value.type as never, payload, allowUnknownFields));
  if (
    value.type === "task_completed" &&
    payload.factRetirementAttestations !== undefined &&
    (!Array.isArray(payload.factRetirementAttestations) ||
      payload.factRetirementAttestations.length === 0 ||
      payload.factRetirementAttestations.some(
        (attestation) => !validFactStillHoldsAttestation(attestation, allowUnknownFields),
      ))
  )
    issues.push(invalidEventPayloadIssue("task completion Fact retirement attestations are invalid"));
  if (value.type === "task_completed" && payload.closeoutGates !== undefined)
    if (!isValidCloseoutGateRecord(payload.closeoutGates))
      issues.push(invalidEventPayloadIssue("task completion closeout gates are invalid"));
  if (
    value.type === "gate_run_changed" &&
    (!isNonEmptyString(payload.runId) || !["claim", "settle", "revoke"].includes(String(payload.operation)))
  )
    issues.push(invalidEventPayloadIssue("gate run changes require their operation and run identity"));
  if (value.type === "completion_gate_verified") {
    issues.push(...validateCompletionGateWitnessV1(payload.witness, allowUnknownFields));
    if (
      isRecord(payload.witness) &&
      (payload.witness.receiptId !== value.opId ||
        payload.witness.taskId !== value.taskId ||
        !sameActorIdentity(payload.witness.actor, value.actor) ||
        !sameWriteSource(payload.witness.source, value.source))
    )
      issues.push(invalidEventPayloadIssue("completion gate witness must be pinned to its canonical event receipt"));
  }
  if ("edge" in payload) issues.push(...validateEdge(payload.edge, allowUnknownFields));
  if (
    value.type === "execution_submitted" &&
    ((payload.supersedesSubmissionId === undefined) === (payload.edge === undefined) ||
      (payload.supersedesSubmissionId !== undefined && !isSubmissionId(payload.supersedesSubmissionId)))
  )
    issues.push(
      invalidEventPayloadIssue(
        "initial submission requires its graph edge; amended submission requires one superseded submission id",
      ),
    );
  if (value.type === "task_authority_transferred") {
    issues.push(
      ...validateActorAxes(payload.previousOwner, allowUnknownFields),
      ...validateActorAxes(payload.newOwner, allowUnknownFields),
    );
    if (!isNonEmptyString(payload.rationale))
      issues.push(invalidEventPayloadIssue("task authority transfer requires a non-empty rationale"));
    if (isRecord(payload.newOwner) && payload.newOwner.executor !== null)
      issues.push(invalidEventPayloadIssue("task authority transfer target must be a human principal (executor=null)"));
    if (
      isRecord(payload.task) &&
      (!isRecord(payload.task.effectiveOwner) ||
        !isRecord(payload.newOwner) ||
        !sameActorIdentity(payload.task.effectiveOwner, payload.newOwner))
    )
      issues.push(invalidEventPayloadIssue("transferred task effectiveOwner must match payload newOwner"));
  }
  if (value.type === "lease_released") {
    issues.push(...validateLeaseV1(payload.releasedLease, allowUnknownFields));
    if (
      !validMutation(payload.mutation, allowUnknownFields) ||
      (isRecord(payload.releasedLease) && payload.releasedLease.taskId !== value.taskId)
    )
      issues.push(invalidEventPayloadIssue("lease release mutation is invalid"));
  }
  if (
    String(value.type).startsWith("task_") &&
    ![
      "task_created",
      "task_completed",
      "task_completion_generation_retired",
      "task_review_responded",
      "task_authority_transferred",
    ].includes(String(value.type)) &&
    !validMutation(payload.mutation, allowUnknownFields)
  )
    issues.push(invalidEventPayloadIssue("task mutation audit fields are invalid"));
  if (isRecord(payload.task) && "graph" in payload.task)
    issues.push(...validateTaskGraph(payload.task.graph, allowUnknownFields));
  // New admission refuses the split state that produced the supersede bug: a superseded Task is
  // terminal (cancelled) and its archive is derived, never an independently written disposition
  // beside a live status. Historical events stay readable through the lenient replay validator and
  // are normalized by the reducer.
  if (
    !allowUnknownFields &&
    value.type === "task_superseded" &&
    isRecord(payload.task) &&
    payload.task.packageDisposition === "archived" &&
    payload.task.status !== "cancelled"
  )
    issues.push(
      invalidEventPayloadIssue("a supersede event must record the terminal cancelled status, not archived+active"),
    );
  if (isRecord(payload.task) && payload.task.taskId !== value.taskId)
    issues.push(invalidEventPayloadIssue("payload Task identity must match the envelope"));
  return issues;
}
function lifecyclePayloadFields(
  type: string,
  edge: boolean,
  factRetirementAttestations = false,
  dispatchTaskId = false,
  supersedesSubmissionId = false,
  closeoutGates = false,
  siblingResolution = false,
  reviewId = false,
  externalResolution = false,
): readonly string[] {
  const common = [
    "task",
    ...(type === "task_completed" && (siblingResolution || externalResolution) ? [] : ["execution"]),
    "documentClaims",
  ];
  if (type === "task_created") return ["task", "documentClaims"];
  if (type === "execution_started" || type === "lease_renewed")
    return [...common, "lease", "previousHolder", "leaseExpiresAt", "reason"];
  if (type === "execution_stewardship_transferred")
    return [
      ...common,
      "lease",
      "previousHolder",
      "previousStewardshipEpoch",
      "stewardshipEpoch",
      "mode",
      "reason",
      "leaseExpiresAt",
    ];
  if (type === "execution_wip_checkpointed") return [...common, "checkpoint"];
  if (type === "execution_submitted")
    return [...common, ...(edge ? ["edge"] : []), ...(supersedesSubmissionId ? ["supersedesSubmissionId"] : [])];
  if (type === "submission_forwarded") return [...common, "reason"];
  if (type === "submission_returned") return [...common, "reason", ...(reviewId ? ["reviewId"] : [])];
  if (type === "execution_executor_declared")
    return [...common, "previousActor", ...(dispatchTaskId ? ["dispatchTaskId"] : []), "reason"];
  if (type === "task_completion_generation_retired") return [...common, "sourceGeneration"];
  if (type === "gate_run_changed") return [...common, "runId", "operation"];
  if (type === "execution_annotated") return [...common, "annotation"];
  if (type === "review_recorded") return [...common, "review", ...(edge ? ["edge"] : [])];
  if (type === "task_review_responded") return [...common, "responses"];
  if (type === "review_consent_recorded") return [...common, "review", "consent"];
  if (type === "review_consent_overridden") return [...common, "review", "consent", "disposition"];
  if (type === "completion_gate_verified") return [...common, "witness"];
  if (type === "code_doc_reconciled") return [...common, "witness"];
  if (type === "code_doc_repointed") return [...common, "record"];
  if (type === "task_completed")
    return [
      ...common,
      ...(siblingResolution ? ["siblingResolution"] : []),
      ...(externalResolution ? ["externalResolution"] : []),
      ...(closeoutGates ? ["closeoutGates"] : []),
      ...(factRetirementAttestations ? ["factRetirementAttestations"] : []),
    ];
  if (type === "lease_released") return [...common, "releasedLease", "mutation"];
  if (type === "task_authority_transferred")
    return ["task", "previousOwner", "newOwner", "rationale", "documentClaims"];
  if (type.startsWith("task_") && !["task_created", "task_completed"].includes(type))
    return ["task", "mutation", "documentClaims"];
  return common;
}
function validMutation(value: unknown, allowUnknownFields: boolean): value is TaskMutationV1 {
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, ["command", "reason", "fields"]) &&
    [
      "release",
      "assign",
      "unassign",
      "transition",
      "amend",
      "archive",
      "supersede",
      "delete",
      "reopen",
      "contract-migrate",
      "relate",
    ].includes(String(value.command)) &&
    isNonEmptyString(value.reason) &&
    Array.isArray(value.fields) &&
    value.fields.every((field) => isNonEmptyString(field) && !isImmutableTaskField(field))
  );
}
function isImmutableTaskField(value: string): boolean {
  return value.startsWith("owner") || value.startsWith("createdBy");
}
function validLifecycleClaim(value: unknown, allowUnknownFields: boolean): value is LifecycleDocumentClaim {
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "path",
      "sha256",
      "size",
      "mediaType",
      "policyId",
    ]) ||
    !/^[0-9a-f]{64}$/u.test(String(value.sha256)) ||
    !Number.isSafeInteger(value.size) ||
    (value.size as number) < 0 ||
    !["text/markdown", "application/json"].includes(String(value.mediaType))
  )
    return false;
  const path = String(value.path);
  let canonical: boolean;
  try {
    canonical = normalizeRelativeDocumentPath(path) === path;
  } catch {
    return false;
  }
  if (!canonical) return false;
  const planClaim = path.endsWith("/task_plan.md");
  return planClaim
    ? value.policyId === "markdown-body-replaceable/v1" && value.mediaType === "text/markdown"
    : value.policyId === "typed-machine-writer/v1";
}
function validateEdge(value: unknown, allowUnknownFields: boolean): readonly ContractValidationIssue[] {
  return !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "edgeId",
      "from",
      "to",
      "on",
      "actorRole",
      "reason",
      "commitSha",
      "iteration",
    ]) ||
    !isNonEmptyString(value.edgeId) ||
    !isNonEmptyString(value.reason) ||
    !["implementation", "review"].includes(String(value.from)) ||
    !["implementation", "review"].includes(String(value.to)) ||
    !["submitted", "changes_requested"].includes(String(value.on)) ||
    !["executor", "reviewer"].includes(String(value.actorRole)) ||
    (value.commitSha !== null && !isNativeCommitSha(value.commitSha)) ||
    !Number.isSafeInteger(value.iteration) ||
    (value.iteration as number) < 0
    ? [
        {
          code: "invalid_edge_evidence",
          message: "taken edge requires its audit fields",
        },
      ]
    : [];
}
function invalidEventPayloadIssue(message: string): ContractValidationIssue {
  return { code: "invalid_event_payload", message };
}
export function serializeTaskEvent(value: TaskEventV1): string {
  const issues = validateCurrentTaskEvent(value);
  if (issues.length) throw new TaskLifecycleContractError("invalid_schema", issues);
  return serializeEventEnvelope(value);
}

export function createTaskEvent<E extends TaskEventV1>(
  command: Pick<TaskEventV1, "eventId" | "workspaceRevision" | "opId" | "taskId" | "actor" | "source" | "occurredAt">,
  type: E["type"],
  payload: E extends TaskEventV1 ? Omit<E["payload"], "documentClaims"> : never,
): E {
  return {
    schema: "task-event/v1",
    eventId: command.eventId,
    workspaceRevision: command.workspaceRevision,
    opId: command.opId,
    taskId: command.taskId,
    type,
    actor: command.actor,
    source: command.source,
    occurredAt: command.occurredAt,
    payload: { ...payload, documentClaims: [] },
  } as unknown as E;
}

const taskSurfaceEventTypes = {
  release: "lease_released",
  amend: "task_amended",
  archive: "task_archived",
  supersede: "task_superseded",
  delete: "task_deleted",
  reopen: "task_reopened",
  "contract-migrate": "task_contract_migrated",
} as const;

/** Resolve the audit command once, inside the task aggregate. */
export function taskMutationDraft<
  T extends { readonly task: TaskV2; readonly audit: { readonly command: keyof typeof taskSurfaceEventTypes } },
>(draft: T): T & { readonly type: (typeof taskSurfaceEventTypes)[keyof typeof taskSurfaceEventTypes] } {
  return { ...draft, type: taskSurfaceEventTypes[draft.audit.command] };
}
