import { validGateRun, type GateRun } from "./gate-run.ts";
import { hasOnlyFields, isNonEmptyString, isRecord, validateActorAxes } from "./task.ts";
import type { ActorAxes, ContractValidationIssue, TaskMetadataV1 } from "./task.ts";
import type { TaskNodeId } from "./task-graph.ts";
import { timestamp } from "./timestamp.ts";
import { hasRequiredFields, validateWriteSource } from "./write-chain.contract.ts";
import type { WriteSource } from "./write-chain.contract.ts";
import { submissionDigest, isNativeCommitSha, type SubmissionDigest } from "./submission-digest.ts";
export { submissionDigest, isNativeCommitSha, type SubmissionDigest } from "./submission-digest.ts";
import { validateFrozenCompletionContract, type FrozenCompletionContract } from "./completion-contract.ts";
import type { ProductionDeltaCounts } from "./production-delta.ts";
import { validateTaskReviewResponseV1 } from "./review.ts";
import type { TaskReviewResponseV1 } from "./review.ts";
import { isTaskRiskTierAssessmentV1 } from "./task-risk-tier-assessment.ts";
import { validateKbReadRefV1, type KbReadRefV1 } from "./kb-document-event.ts";

export const executionStates = ["active", "submitted", "accepted", "changes_requested", "abandoned"] as const;
export type ExecutionState = (typeof executionStates)[number];
export const leasePhases = ["reserving", "held", "orphaned", "released"] as const;
export type LeasePhase = (typeof leasePhases)[number];

export const executionV1States = ["active", "submitted", "changes_requested", "accepted", "abandoned"] as const;
export type ExecutionV1State = (typeof executionV1States)[number];
export const executionAnnotationKinds = ["correction", "superseded-by"] as const;
export type ExecutionAnnotationKind = (typeof executionAnnotationKinds)[number];
/** Append-only note on an existing Execution record; canonical truth stays the annotation event. */
export interface ExecutionAnnotationV1 {
  readonly kind: ExecutionAnnotationKind;
  readonly note: string;
  readonly actor: ActorAxes;
  readonly annotatedAt: string;
}
export interface ArtifactDelivery {
  readonly path: string;
  readonly revision: number;
  readonly blobSha256: string;
}
export type SubmissionDelivery =
  | { readonly commitSha: string; readonly artifacts?: readonly ArtifactDelivery[] }
  | { readonly commitSha: null; readonly artifacts: readonly ArtifactDelivery[] };
export interface TaskRiskTierAssessmentV1 {
  readonly schema: "task-risk-tier-assessment/v1";
  readonly declaredTier: NonNullable<TaskMetadataV1["riskTier"]>;
  readonly effectiveTier: NonNullable<TaskMetadataV1["riskTier"]>;
  readonly deliveryBaseSha: string | null;
  readonly deliveryHeadSha: string | null;
  readonly matchedPathReviewers: readonly { readonly agentId: string; readonly paths: readonly string[] }[];
  readonly reasons: readonly string[];
  /** @deprecated Retained to validate historical cuts; new assessments never emit it. */
  readonly guiAcceptanceRequired?: boolean;
}
export type ProductionDeltaV1 = ProductionDeltaCounts & {
  readonly baseSha: string;
};
export type SubmissionV1 = SubmissionDelivery & {
  readonly completionClaim: string;
  readonly deliverables: readonly string[];
  /** Complete authored and deleted paths changed by this cut, not only accepted deliverables. */
  readonly changedFiles?: readonly string[];
  readonly outputs: readonly string[];
  readonly verificationNotes: readonly string[];
  readonly knownGaps: readonly string[];
  readonly residualRisks: readonly string[];
  /** The submit-time repository risk floor and the review route it selected. */
  readonly riskTierAssessment?: TaskRiskTierAssessmentV1;
  /** G33's immutable result for this delivery commit and its merge-base with the current default branch. */
  readonly productionDelta?: ProductionDeltaV1;
  /** Gate requirements frozen at the execution's first submission; YAML edits never reach this cut. */
  readonly completionContract: FrozenCompletionContract;
  /** Worker responses frozen into the next submission after a returned review cut. */
  readonly reviewResponses?: readonly TaskReviewResponseV1[];
  /** Lightweight sanitized KB read citations recorded during this task execution. */
  readonly readRefs?: readonly KbReadRefV1[];
};
export const SUBMISSION_V1_SCHEMA = Object.freeze({
  id: "Submission/v1",
  required: Object.freeze([
    "completionClaim",
    "deliverables",
    "outputs",
    "verificationNotes",
    "knownGaps",
    "residualRisks",
    "commitSha",
    "completionContract",
  ] as const),
});
export type SubmissionId = `submission:${SubmissionDigest}`;

export function submissionId(value: SubmissionV1): SubmissionId {
  return `submission:${submissionDigest(value)}`;
}

export function isSubmissionId(value: unknown): value is SubmissionId {
  return typeof value === "string" && /^submission:sha256:[0-9a-f]{64}$/u.test(value);
}
/** The project comparison point frozen when an execution first starts. */
export type ExecutionDeliveryBaseline =
  | {
      readonly kind: "commit";
      readonly commitSha: string;
      readonly stackOn?: { readonly taskId: string; readonly executionId: string };
    }
  | { readonly kind: "empty-tree" };

/**
 * The one sentence every surface prints beside an execution's frozen delivery baseline. The field
 * names the comparison point observed at execution start — the delivery branch's fork on the
 * default branch — not the delivered HEAD: advancing main or amending a cut never re-derives it.
 * A reader who mistakes it for the delivery head manufactures a "stale" finding against an
 * artifact-only or already-merged cut (task_199ad30eb5cdd072cd65317919).
 */
export const EXECUTION_DELIVERY_BASELINE_NOTE =
  "the comparison cut frozen at execution start, before the first submission — not the delivery head; " +
  "advancing main or --amend never refreshes it";

export interface ExecutionWipCheckpointV1 {
  readonly commitSha: string;
  readonly bundleBlobSha256?: `sha256:${string}`;
  readonly receiptRefs: readonly string[];
  readonly recordedAt: string;
  readonly stewardshipEpoch: number;
}
export interface ExecutionV1 {
  readonly schema: "execution/v1";
  readonly gateRuns: readonly GateRun[];
  readonly executionId: string;
  readonly taskId: string;
  readonly nodeId: TaskNodeId;
  readonly iteration: number;
  readonly state: ExecutionV1State;
  readonly actor: ActorAxes;
  readonly claimedAt: string;
  readonly submittedAt: string | null;
  readonly closedAt: string | null;
  readonly submission: SubmissionV1 | null;
  readonly deliveryBaseline?: ExecutionDeliveryBaseline;
  /** Actor that last replaced the submitted packet when it differs from the execution actor. */
  readonly amendedBy?: ActorAxes;
  /** Append-only correction/superseded-by notes projected back into the rendered Execution record. */
  readonly annotations?: readonly ExecutionAnnotationV1[];
  /** Monotonic stewardship epoch incremented on cross-principal handoff acceptance or offline takeover. */
  readonly stewardshipEpoch?: number;
  /** Node currently stewarding this execution when explicitly bound across fleet nodes. */
  readonly stewardNodeId?: string;
  /** Latest lightweight milestone WIP pointer checkpoint for crash/disconnect recovery. */
  readonly wipCheckpoint?: ExecutionWipCheckpointV1;
}
export interface ArchivedExecutionOutputV0 {
  readonly migratedFrom: string;
  readonly locator: string;
  readonly substrate: "repository-path" | "uri" | "canonical-event" | "opaque";
  readonly checkerReceiptRef: string | null;
  readonly checkerResult: "pass" | "fail" | "unknown";
}
export interface ArchivedExecutionV0 {
  readonly schema: "archived-execution/v1";
  readonly generation: "v0";
  readonly migratedFrom: string;
  readonly executionId: string;
  readonly taskId: string;
  readonly nodeId: "implementation";
  readonly iteration: number;
  readonly state: ExecutionState;
  readonly actor: ActorAxes;
  readonly claimedAt: string;
  readonly submittedAt: string | null;
  readonly closedAt: string | null;
  readonly sessionBindings: readonly Readonly<Record<string, unknown>>[];
  readonly outputs: readonly ArchivedExecutionOutputV0[];
  readonly submission: null;
  readonly archivedSubmission:
    | (Omit<SubmissionV1, "commitSha" | "outputs" | "completionContract"> & {
        readonly evidenceRefs: readonly string[];
      })
    | null;
}
export type ProjectedExecution = ExecutionV1 | ArchivedExecutionV0;
export function isNativeExecution(value: ProjectedExecution): value is ExecutionV1 {
  return value.schema === "execution/v1";
}
export interface LeaseHolder {
  readonly taskId: string;
  readonly executionId: string;
  readonly actor: ActorAxes;
  readonly source: WriteSource;
}
export interface LeaseV1 extends LeaseHolder {
  readonly schema: "lease/v1";
  readonly phase: LeasePhase;
  readonly expiresAt: string;
  readonly ttlMs: number;
  readonly version: number;
  readonly stewardshipEpoch?: number;
}
export function executionStewardshipEpoch(value: Pick<ExecutionV1, "stewardshipEpoch"> | null | undefined): number {
  return value?.stewardshipEpoch ?? 1;
}
export function leaseStewardshipEpoch(value: Pick<LeaseV1, "stewardshipEpoch"> | null | undefined): number {
  return value?.stewardshipEpoch ?? 1;
}
/**
 * A lease fences its round only while held or reserving. The time-aware projection derives
 * `orphaned` for a held lease past its TTL and maps a released lease to null; neither keeps a
 * holder who can still be waited on.
 */
export function leaseIsEffective(lease: LeaseV1 | null): boolean {
  return lease !== null && (lease.phase === "held" || lease.phase === "reserving");
}
export const TASK_LEASE_BROKER_CONTRACT = Object.freeze({ capacity: 32 });
export const EXECUTION_V1_SCHEMA = Object.freeze({
  id: "Execution/v1",
  required: Object.freeze([
    "schema",
    "executionId",
    "taskId",
    "nodeId",
    "iteration",
    "state",
    "actor",
    "claimedAt",
    "submittedAt",
    "closedAt",
    "submission",
    "gateRuns",
  ]),
  states: executionV1States,
});
export const LEASE_V1_SCHEMA = Object.freeze({
  id: "Lease/v1",
  required: Object.freeze([
    "schema",
    "taskId",
    "executionId",
    "actor",
    "source",
    "phase",
    "expiresAt",
    "ttlMs",
    "version",
  ]),
});
const LEASE_HOLDER_FIELDS = ["taskId", "executionId", "actor", "source"] as const;

function stringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isNonEmptyString);
}
function validArtifactAnchors(value: unknown, allowUnknownFields = false): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (anchor) =>
        isRecord(anchor) &&
        (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(anchor, ["path", "revision", "blobSha256"]) &&
        isNonEmptyString(anchor.path) &&
        Number.isSafeInteger(anchor.revision) &&
        Number(anchor.revision) > 0 &&
        typeof anchor.blobSha256 === "string" &&
        /^[0-9a-f]{64}$/u.test(anchor.blobSha256),
    )
  );
}
export function validSubmissionDelivery(value: Record<string, unknown>, allowUnknownFields = false): boolean {
  if (value.commitSha !== null)
    return (
      isNativeCommitSha(value.commitSha) &&
      (value.artifacts === undefined || validArtifactAnchors(value.artifacts, allowUnknownFields))
    );
  // A no-diff submission delivers its frozen closeout prose without a code or artifact cut.
  return (
    (Array.isArray(value.artifacts) && value.artifacts.length === 0) ||
    validArtifactAnchors(value.artifacts, allowUnknownFields)
  );
}
function validProductionDelta(value: unknown, allowUnknownFields = false): value is ProductionDeltaV1 {
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "baseSha",
      "added",
      "deleted",
      "changed",
      "unclassified",
    ]) &&
    isNativeCommitSha(value.baseSha) &&
    Number.isSafeInteger(value.added) &&
    Number(value.added) >= 0 &&
    Number.isSafeInteger(value.deleted) &&
    Number(value.deleted) >= 0 &&
    Array.isArray(value.changed) &&
    value.changed.every(
      (entry) =>
        isRecord(entry) &&
        (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(entry, ["filePath", "module", "added", "deleted"]) &&
        isNonEmptyString(entry.filePath) &&
        isNonEmptyString(entry.module) &&
        Number.isSafeInteger(entry.added) &&
        Number(entry.added) >= 0 &&
        Number.isSafeInteger(entry.deleted) &&
        Number(entry.deleted) >= 0,
    ) &&
    stringArray(value.unclassified)
  );
}
export function validExecutionDeliveryBaseline(
  value: unknown,
  allowUnknownFields = false,
): value is ExecutionDeliveryBaseline {
  return (
    isRecord(value) &&
    (((allowUnknownFields ? hasRequiredFields : hasOnlyFields)(
      value,
      value.stackOn === undefined ? ["kind", "commitSha"] : ["kind", "commitSha", "stackOn"],
    ) &&
      value.kind === "commit" &&
      isNativeCommitSha(value.commitSha) &&
      (value.stackOn === undefined ||
        (isRecord(value.stackOn) &&
          (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value.stackOn, ["taskId", "executionId"]) &&
          isNonEmptyString(value.stackOn.taskId) &&
          isNonEmptyString(value.stackOn.executionId)))) ||
      ((allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, ["kind"]) && value.kind === "empty-tree"))
  );
}

export function validateSubmissionV1(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  const required = SUBMISSION_V1_SCHEMA.required;
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      ...required,
      ...(value.commitSha === null || value.artifacts !== undefined ? ["artifacts"] : []),
      ...(value.changedFiles !== undefined ? ["changedFiles"] : []),
      ...(value.productionDelta !== undefined ? ["productionDelta"] : []),
      ...(value.riskTierAssessment !== undefined ? ["riskTierAssessment"] : []),
      ...(value.reviewResponses !== undefined ? ["reviewResponses"] : []),
      ...(value.readRefs !== undefined ? ["readRefs"] : []),
    ]) ||
    !isNonEmptyString(value.completionClaim) ||
    !stringArray(value.deliverables) ||
    !stringArray(value.outputs) ||
    !stringArray(value.verificationNotes) ||
    !stringArray(value.knownGaps) ||
    !stringArray(value.residualRisks) ||
    (value.changedFiles !== undefined && !stringArray(value.changedFiles)) ||
    (value.riskTierAssessment !== undefined &&
      !isTaskRiskTierAssessmentV1(value.riskTierAssessment, allowUnknownFields)) ||
    !validSubmissionDelivery(value, allowUnknownFields) ||
    (value.productionDelta !== undefined &&
      (value.commitSha === null ||
        value.changedFiles === undefined ||
        !validProductionDelta(value.productionDelta, allowUnknownFields))) ||
    (value.reviewResponses !== undefined &&
      (!Array.isArray(value.reviewResponses) ||
        value.reviewResponses.some(
          (response) => validateTaskReviewResponseV1(response, allowUnknownFields).length > 0,
        ) ||
        new Set(
          value.reviewResponses.map((response) =>
            isRecord(response) ? `${String(response.reviewId)}\0${String(response.findingId)}` : "",
          ),
        ).size !== value.reviewResponses.length)) ||
    (value.readRefs !== undefined &&
      (!Array.isArray(value.readRefs) ||
        value.readRefs.some((entry) => validateKbReadRefV1(entry, allowUnknownFields).length > 0)))
  ) {
    return [{ code: "invalid_submission", message: "Submission must name a commit or accepted artifact revisions" }];
  }
  return validateFrozenCompletionContract(value.completionContract, allowUnknownFields);
}

export function validExecutionWipCheckpoint(value: unknown): value is ExecutionWipCheckpointV1 {
  return (
    isRecord(value) &&
    hasOnlyFields(
      value,
      value.bundleBlobSha256 === undefined
        ? ["commitSha", "receiptRefs", "recordedAt", "stewardshipEpoch"]
        : ["commitSha", "bundleBlobSha256", "receiptRefs", "recordedAt", "stewardshipEpoch"],
    ) &&
    typeof value.commitSha === "string" &&
    /^[0-9a-f]{7,64}$/u.test(value.commitSha) &&
    (value.bundleBlobSha256 === undefined ||
      (typeof value.bundleBlobSha256 === "string" && /^sha256:[0-9a-f]{64}$/u.test(value.bundleBlobSha256))) &&
    stringArray(value.receiptRefs) &&
    timestamp(value.recordedAt) &&
    Number.isSafeInteger(value.stewardshipEpoch) &&
    Number(value.stewardshipEpoch) >= 1
  );
}

export function validateExecutionV1(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  if (
    !isRecord(value) ||
    !(allowUnknownFields
      ? hasRequiredFields(value, EXECUTION_V1_SCHEMA.required)
      : hasRequiredFields(value, EXECUTION_V1_SCHEMA.required) &&
        Object.keys(value).every((field) =>
          [
            ...EXECUTION_V1_SCHEMA.required,
            "deliveryBaseline",
            "amendedBy",
            "annotations",
            "stewardshipEpoch",
            "stewardNodeId",
            "wipCheckpoint",
          ].includes(field),
        ))
  )
    return [{ code: "invalid_execution", message: "Execution/v1 fields are incomplete or unknown" }];
  const issues: ContractValidationIssue[] = [];
  if (
    !Array.isArray(value.gateRuns) ||
    !value.gateRuns.every((run) => validGateRun(run, allowUnknownFields)) ||
    value.gateRuns.some(
      (run) =>
        run.taskId !== value.taskId || run.executionId !== value.executionId || run.iteration !== value.iteration,
    ) ||
    new Set(value.gateRuns.map((run) => run.runId)).size !== value.gateRuns.length
  )
    issues.push({
      code: "invalid_execution",
      message: "execution gate runs must have unique identities bound to their execution",
    });
  if (value.schema !== "execution/v1")
    issues.push({ code: "invalid_schema", message: "Execution must use execution/v1" });
  if (!isNonEmptyString(value.executionId) || !isNonEmptyString(value.taskId) || value.nodeId !== "implementation")
    issues.push({ code: "invalid_execution", message: "execution identity is invalid" });
  if (!Number.isSafeInteger(value.iteration) || Number(value.iteration) < 0)
    issues.push({ code: "invalid_iteration", message: "execution iteration must be a non-negative integer" });
  if (!(executionV1States as readonly unknown[]).includes(value.state))
    issues.push({ code: "invalid_execution", message: "invalid execution state" });
  if (
    !timestamp(value.claimedAt) ||
    (value.submittedAt !== null && !timestamp(value.submittedAt)) ||
    (value.closedAt !== null && !timestamp(value.closedAt))
  )
    issues.push({ code: "invalid_execution", message: "execution timestamps are invalid" });
  issues.push(...validateActorAxes(value.actor, allowUnknownFields));
  if (value.amendedBy !== undefined) issues.push(...validateActorAxes(value.amendedBy, allowUnknownFields));
  if (value.annotations !== undefined)
    issues.push(...validateExecutionAnnotationV1s(value.annotations, allowUnknownFields));
  if (
    value.deliveryBaseline !== undefined &&
    !validExecutionDeliveryBaseline(value.deliveryBaseline, allowUnknownFields)
  )
    issues.push({ code: "invalid_execution", message: "execution delivery baseline is invalid" });
  if (
    value.stewardshipEpoch !== undefined &&
    (!Number.isSafeInteger(value.stewardshipEpoch) || Number(value.stewardshipEpoch) < 1)
  )
    issues.push({ code: "invalid_execution", message: "execution stewardshipEpoch must be a positive integer" });
  if (value.stewardNodeId !== undefined && !isNonEmptyString(value.stewardNodeId))
    issues.push({ code: "invalid_execution", message: "execution stewardNodeId must be a non-empty string" });
  if (value.wipCheckpoint !== undefined && !validExecutionWipCheckpoint(value.wipCheckpoint))
    issues.push({ code: "invalid_execution", message: "execution wipCheckpoint is invalid" });
  if (value.submission !== null) issues.push(...validateSubmissionV1(value.submission, allowUnknownFields));
  return issues;
}
export function validateExecutionAnnotationV1s(
  value: unknown,
  allowUnknownFields = false,
): readonly ContractValidationIssue[] {
  if (!Array.isArray(value) || value.length === 0)
    return [{ code: "invalid_execution", message: "execution annotations must be a non-empty array" }];
  return value.flatMap((entry) =>
    !isRecord(entry) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(entry, ["kind", "note", "actor", "annotatedAt"]) ||
    !(executionAnnotationKinds as readonly unknown[]).includes(entry.kind) ||
    !isNonEmptyString(entry.note) ||
    !timestamp(entry.annotatedAt)
      ? [{ code: "invalid_execution", message: "execution annotation shape is invalid" }]
      : validateActorAxes(entry.actor, allowUnknownFields),
  );
}
export function validateArchivedExecutionV0(
  value: unknown,
  allowUnknownFields = false,
): readonly ContractValidationIssue[] {
  const fields = [
    "schema",
    "generation",
    "migratedFrom",
    "executionId",
    "taskId",
    "nodeId",
    "iteration",
    "state",
    "actor",
    "claimedAt",
    "submittedAt",
    "closedAt",
    "sessionBindings",
    "outputs",
    "submission",
    "archivedSubmission",
  ];
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, fields) ||
    value.schema !== "archived-execution/v1" ||
    value.generation !== "v0" ||
    !isNonEmptyString(value.migratedFrom) ||
    !isNonEmptyString(value.executionId) ||
    !isNonEmptyString(value.taskId) ||
    value.nodeId !== "implementation" ||
    !Number.isSafeInteger(value.iteration) ||
    Number(value.iteration) < 0 ||
    !(executionStates as readonly unknown[]).includes(value.state) ||
    validateActorAxes(value.actor, allowUnknownFields).length ||
    !timestamp(value.claimedAt) ||
    (value.submittedAt !== null && !timestamp(value.submittedAt)) ||
    (value.closedAt !== null && !timestamp(value.closedAt)) ||
    !Array.isArray(value.sessionBindings) ||
    !value.sessionBindings.every(isRecord) ||
    !Array.isArray(value.outputs) ||
    !value.outputs.every((output) => archivedOutput(output, allowUnknownFields)) ||
    value.submission !== null ||
    (value.archivedSubmission !== null && !archivedSubmission(value.archivedSubmission, allowUnknownFields))
  )
    return [{ code: "invalid_execution", message: "archived execution fields or migration provenance are invalid" }];
  return [];
}
export function validateLeaseV1(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  const allowedLeaseFields =
    value && isRecord(value) && value.stewardshipEpoch !== undefined
      ? [...LEASE_V1_SCHEMA.required, "stewardshipEpoch"]
      : LEASE_V1_SCHEMA.required;
  if (!isRecord(value) || !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, allowedLeaseFields))
    return [{ code: "invalid_lease", message: "Lease/v1 fields are incomplete or unknown" }];
  const issues: ContractValidationIssue[] = [];
  if (value.schema !== "lease/v1") issues.push({ code: "invalid_schema", message: "Lease must use lease/v1" });
  if (
    !isNonEmptyString(value.taskId) ||
    !isNonEmptyString(value.executionId) ||
    !timestamp(value.expiresAt) ||
    !Number.isInteger(value.ttlMs) ||
    typeof value.ttlMs !== "number" ||
    value.ttlMs < 1 ||
    !Number.isInteger(value.version) ||
    typeof value.version !== "number" ||
    value.version < 0 ||
    (value.stewardshipEpoch !== undefined &&
      (!Number.isSafeInteger(value.stewardshipEpoch) || Number(value.stewardshipEpoch) < 1)) ||
    !["reserving", "held", "orphaned", "released"].includes(String(value.phase)) ||
    validateWriteSource(value.source, allowUnknownFields).length > 0
  )
    issues.push({ code: "invalid_lease", message: "lease holder, lifecycle, or version is invalid" });
  issues.push(
    ...validateLeaseHolder(
      { taskId: value.taskId, executionId: value.executionId, actor: value.actor, source: value.source },
      allowUnknownFields,
    ),
  );
  return issues;
}
export function validateLeaseHolder(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, LEASE_HOLDER_FIELDS) ||
    !isNonEmptyString(value.taskId) ||
    !isNonEmptyString(value.executionId) ||
    validateActorAxes(value.actor, allowUnknownFields).length > 0 ||
    validateWriteSource(value.source, allowUnknownFields).length > 0
  )
    return [{ code: "invalid_lease_holder", message: "lease holder requires task, execution, actor, and source" }];
  return [];
}
function archivedOutput(value: unknown, allowUnknownFields: boolean): boolean {
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "migratedFrom",
      "locator",
      "substrate",
      "checkerReceiptRef",
      "checkerResult",
    ]) &&
    isNonEmptyString(value.migratedFrom) &&
    isNonEmptyString(value.locator) &&
    ["repository-path", "uri", "canonical-event", "opaque"].includes(String(value.substrate)) &&
    (value.checkerReceiptRef === null || isNonEmptyString(value.checkerReceiptRef)) &&
    ["pass", "fail", "unknown"].includes(String(value.checkerResult)) &&
    (value.checkerResult === "unknown" || value.checkerReceiptRef !== null)
  );
}
function archivedSubmission(value: unknown, allowUnknownFields: boolean): boolean {
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "completionClaim",
      "deliverables",
      "evidenceRefs",
      "verificationNotes",
      "knownGaps",
      "residualRisks",
    ]) &&
    isNonEmptyString(value.completionClaim) &&
    [value.deliverables, value.evidenceRefs, value.verificationNotes, value.knownGaps, value.residualRisks].every(
      stringArray,
    )
  );
}
