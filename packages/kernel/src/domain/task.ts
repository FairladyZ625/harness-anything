import { validateWriteSource, type WriteSource } from "./write-chain.contract.ts";
import { validTaskAssignment, type TaskAssignment } from "./task-assignment.ts";
import type { LifecycleBinding } from "./lifecycle-binding.js";
import { validateTaskGraph } from "./task-graph.ts";
import type { TaskGraphV1, TaskNodeId } from "./task-graph.ts";
import {
  hasRequiredFields,
  hasOnlyFields,
  isNonEmptyString,
  isRecord,
  validateActorIdentity,
} from "./write-chain.contract.ts";
import { validateSessionProvenance, type SessionProvenanceV1 } from "./agent-runtime.ts";
import type { BaseEntityPinState } from "./base-entity.ts";
import { isValidCloseoutOverrides, type CloseoutOverridesV1 } from "./settings-closeout.ts";
export {
  canonicalizeWriteValue as canonicalizeContractValue,
  hasOnlyFields,
  isNonEmptyString,
  isRecord,
} from "./write-chain.contract.ts";

export type TaskId = string;
export type EngineId = string;
export type ExternalRef = string;
export type IsoTimestamp = string;
export type Sha256Fingerprint = `sha256:${string}`;

export interface Task {
  readonly id: TaskId;
  readonly title: string;
  readonly lifecycle: LifecycleBinding;
  readonly parent?: TaskId;
}

export const replayTaskStatuses = [
  "planned",
  "active",
  "submitted",
  "blocked",
  "in_review",
  "done",
  "cancelled",
] as const;
export type ReplayTaskStatus = (typeof replayTaskStatuses)[number];
export const taskClasses = ["standard", "work", "long_running"] as const;
export type TaskClass = (typeof taskClasses)[number];
// dec_5F7E74F1: milestone was renamed work and epic was retired. The event log is immutable, so
// persisted payloads may still carry either until `ha task contract migrate` restates the task to
// the mapped class; current writers never emit them.
export const retiredTaskClassRestatements: Readonly<Record<string, TaskClass>> = Object.freeze({
  milestone: "work",
  epic: "standard",
});
/**
 * The one "is this a work root" predicate (dec_mr7v4h6t): a declared work, or a top-level task with
 * children (a derived root). Work reads and completion guidance share it so they never disagree.
 */
export function isWorkRoot(taskClass: TaskClass, parentTaskId: string | null, childCount: number): boolean {
  return taskClass === "work" || (parentTaskId === null && childCount > 0);
}
export interface ActorAxes {
  readonly principal: { readonly personId: string };
  readonly executor: { readonly kind: "agent"; readonly id: string } | null;
}
/** One cut's owner exception. Its iteration is the returned round, never a repository setting. */
export interface TaskExecutionArrangement {
  readonly id: string;
  readonly executionId: string;
  readonly submissionDigest: `sha256:${string}`;
  readonly iteration: number;
  readonly actor: ActorAxes;
  readonly source: WriteSource;
  readonly reason: string;
  readonly ready: boolean;
  readonly agentId?: string;
  readonly runtimeInstanceId?: string;
  readonly model?: string;
}

function validTaskExecutionArrangement(value: unknown, allowUnknownFields = false): value is TaskExecutionArrangement {
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, [
      "id",
      "executionId",
      "submissionDigest",
      "iteration",
      "actor",
      "source",
      "reason",
      "ready",
      ...["agentId", "runtimeInstanceId", "model"].filter((key) => key in value),
    ]) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.executionId) &&
    typeof value.submissionDigest === "string" &&
    /^sha256:[0-9a-f]{64}$/u.test(value.submissionDigest) &&
    Number.isSafeInteger(value.iteration) &&
    Number(value.iteration) > 0 &&
    validateActorIdentity(value.actor, allowUnknownFields).length === 0 &&
    validateWriteSource(value.source).length === 0 &&
    isNonEmptyString(value.reason) &&
    typeof value.ready === "boolean" &&
    [value.agentId, value.runtimeInstanceId, value.model].every(
      (field) => field === undefined || isNonEmptyString(field),
    )
  );
}

export type TaskPackageDisposition = "active" | "archived" | "tombstoned";
export interface TaskMetadataV1 {
  readonly idempotencyKey: string | null;
  readonly parentTaskId: string | null;
  readonly workKind: "feat" | "fix" | "refactor" | "docs" | "test" | "chore" | null;
  readonly riskTier: "low" | "medium" | "high" | null;
  /** Present on tasks created under tier-governed mission rules; absent on frozen legacy tasks. */
  readonly riskTierFlowVersion?: 1;
  readonly urgency: "low" | "medium" | "high" | null;
  readonly verticalId: string;
  readonly presetId: string;
  readonly profileId: string;
  /** Retired grouping (dec_5F7E74F1): readable on historical tasks; task creation always writes null. */
  readonly moduleKey: string | null;
  readonly slug: string;
  readonly surfaces: readonly string[];
  readonly fromLegacyId: string | null;
}
export interface TaskV2 extends BaseEntityPinState {
  readonly executionArrangement?: TaskExecutionArrangement;
  readonly assignment?: TaskAssignment | null;
  readonly schema: "task/v2";
  readonly taskId: string;
  readonly title: string;
  readonly taskClass: TaskClass;
  readonly status: ReplayTaskStatus;
  readonly graph: TaskGraphV1;
  readonly currentNode: TaskNodeId;
  readonly iteration: number;
  readonly createdBy: ActorAxes;
  readonly completionGateIds: readonly string[];
  readonly presetSnapshotDigest: `sha256:${string}` | null;
  /** Offline acceptance history: the referenced bytes were not retained. Never an executable snapshot. */
  readonly presetSnapshotGap?: {
    readonly reason: "snapshot-bytes-unavailable";
    readonly sourceGeneration: 1 | 2;
    readonly sourceRevision: number;
  };
  readonly provenance?: readonly SessionProvenanceV1[];
  readonly metadata?: TaskMetadataV1;
  readonly packageDisposition?: TaskPackageDisposition;
  readonly supersededBy?: string | null;
  readonly contractVersion?: number;
  /** Legacy read-only history: snapshots written before the rework budget moved to repository Settings. */
  readonly reviewReturnBudget?: number;
  /** This task's own reviewer agent id; unset falls back to the repository defaultReviewer. */
  readonly reviewer?: string;
  /** Explicit review-dispatch choices waiting for the implementation node to come online. */
  readonly reviewDispatchIntent?: TaskReviewDispatchIntentV1;
  /** Last edge-owned automatic review dispatch failure for the current submitted execution. */
  readonly reviewDispatchFailure?: TaskReviewDispatchFailureV1;
  readonly closeoutOverrides?: CloseoutOverridesV1;
  /** Set from the preset profile; a successful completion archives the package. */
  readonly archiveOnComplete?: boolean;
  /** Current authoritative task owner after admin transfer; falls back to immutable createdBy when unset. */
  readonly effectiveOwner?: ActorAxes;
  /** Latest admin-controlled owner authority transfer audit record. */
  readonly ownerTransfer?: TaskOwnerTransferV1;
}
/** Returns the current authoritative task owner (`effectiveOwner` if transferred, otherwise `createdBy`). */
export function effectiveTaskOwner(task: Pick<TaskV2, "createdBy" | "effectiveOwner">): ActorAxes {
  return task.effectiveOwner ?? task.createdBy;
}
export interface TaskOwnerTransferV1 {
  readonly transferredAt: string;
  readonly transferredBy: ActorAxes;
  readonly previousOwner: ActorAxes;
  readonly rationale: string;
}
const reviewDispatchIntentFields: readonly string[] = [
  "executionId",
  "reviewerId",
  "targetNodeId",
  "runtimeInstanceId",
  "model",
  "effort",
  "fast",
];
export interface TaskReviewDispatchIntentV1 {
  readonly executionId: string;
  readonly reviewerId: string;
  readonly targetNodeId?: string;
  readonly runtimeInstanceId?: string;
  readonly model?: string;
  readonly effort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly fast?: boolean;
}
export interface TaskReviewDispatchFailureV1 {
  readonly executionId: string;
  readonly dispatchKey: string;
  readonly code: string;
  readonly message: string;
  readonly failedAt: string;
}
export function reviewDispatchFailureWarning(failure: Pick<TaskReviewDispatchFailureV1, "code" | "message">): string {
  return `review dispatch failed: ${failure.code}; ${failure.message}`;
}
export interface ContractValidationIssue {
  readonly code: string;
  readonly message: string;
}
export const TASK_V2_SCHEMA = Object.freeze({
  id: "Task/v2",
  required: Object.freeze([
    "schema",
    "taskId",
    "title",
    "taskClass",
    "status",
    "graph",
    "currentNode",
    "iteration",
    "createdBy",
    "completionGateIds",
    "presetSnapshotDigest",
    "pinned",
  ]),
  statuses: replayTaskStatuses,
  taskClasses,
});
export function validateActorAxes(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  return validateActorIdentity(value, allowUnknownFields).map((message) => ({ code: "invalid_actor", message }));
}
export function validateTaskV2(value: unknown, allowUnknownFields = false): readonly ContractValidationIssue[] {
  const fields = TASK_V2_SCHEMA.required,
    allowed = [
      ...fields,
      "provenance",
      "metadata",
      "packageDisposition",
      "supersededBy",
      "contractVersion",
      "reviewReturnBudget",
      "reviewer",
      "reviewDispatchIntent",
      "reviewDispatchFailure",
      "closeoutOverrides",
      "archiveOnComplete",
      "effectiveOwner",
      "ownerTransfer",
      "assignment",
      "executionArrangement",
      "presetSnapshotGap",
    ];
  if (
    !isRecord(value) ||
    fields.some((field) => !(field in value)) ||
    (!allowUnknownFields && Object.keys(value).some((field) => !allowed.includes(field)))
  )
    return [{ code: "invalid_task", message: "Task/v2 fields are incomplete or unknown" }];
  const issues: ContractValidationIssue[] = [];
  if (
    value.executionArrangement !== undefined &&
    !validTaskExecutionArrangement(value.executionArrangement, allowUnknownFields)
  )
    issues.push({ code: "invalid_task", message: "execution arrangement is invalid" });
  if (value.presetSnapshotGap !== undefined) {
    const gap = value.presetSnapshotGap;
    if (
      !isRecord(gap) ||
      !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(gap, [
        "reason",
        "sourceGeneration",
        "sourceRevision",
      ]) ||
      gap.reason !== "snapshot-bytes-unavailable" ||
      (gap.sourceGeneration !== 1 && gap.sourceGeneration !== 2) ||
      !Number.isSafeInteger(gap.sourceRevision) ||
      Number(gap.sourceRevision) < 1 ||
      value.presetSnapshotDigest === null
    )
      issues.push({ code: "invalid_task", message: "historical snapshot gap must name its source acceptance" });
  }
  if (value.assignment != null && !validTaskAssignment(value.assignment, allowUnknownFields))
    issues.push({ code: "invalid_task", message: "invalid task assignment" });
  if (value.schema !== "task/v2") issues.push({ code: "invalid_schema", message: "Task must use task/v2" });
  if (!isNonEmptyString(value.taskId) || !isNonEmptyString(value.title))
    issues.push({ code: "invalid_task", message: "taskId and title are required" });
  const acceptedTaskClasses: readonly unknown[] = allowUnknownFields
    ? [...taskClasses, ...Object.keys(retiredTaskClassRestatements)]
    : taskClasses;
  if (!acceptedTaskClasses.includes(value.taskClass))
    issues.push({
      code: "invalid_task",
      message:
        typeof value.taskClass === "string" && Object.hasOwn(retiredTaskClassRestatements, value.taskClass)
          ? `retired taskClass ${value.taskClass}; restate it with ha task contract migrate --apply`
          : "invalid taskClass",
    });
  if (!(replayTaskStatuses as readonly unknown[]).includes(value.status))
    issues.push({ code: "invalid_task", message: "invalid Task status" });
  if (!(taskNodeIdsForValidation as readonly unknown[]).includes(value.currentNode))
    issues.push({ code: "invalid_task", message: "invalid current node" });
  if (!Number.isSafeInteger(value.iteration) || Number(value.iteration) < 0)
    issues.push({ code: "invalid_iteration", message: "iteration must be a non-negative integer" });
  if (!Array.isArray(value.completionGateIds) || value.completionGateIds.some((id) => !isNonEmptyString(id)))
    issues.push({ code: "invalid_task", message: "completion gate ids must be strings" });
  if (
    value.presetSnapshotDigest !== null &&
    (typeof value.presetSnapshotDigest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value.presetSnapshotDigest))
  )
    issues.push({ code: "invalid_task", message: "preset snapshot digest must be null or SHA-256" });
  if (
    value.provenance !== undefined &&
    (!Array.isArray(value.provenance) ||
      value.provenance.length === 0 ||
      value.provenance.some((entry) => !validateSessionProvenance(entry, allowUnknownFields)))
  )
    issues.push({ code: "invalid_task", message: "task provenance must contain session identities" });
  if (typeof value.pinned !== "boolean") issues.push({ code: "invalid_task", message: "pinned must be a boolean" });
  if (value.metadata !== undefined) {
    const issue = metadataIssue(value.metadata, allowUnknownFields);
    if (issue) issues.push(issue);
  }
  if (
    value.packageDisposition !== undefined &&
    !["active", "archived", "tombstoned"].includes(String(value.packageDisposition))
  )
    issues.push({ code: "invalid_task", message: "invalid package disposition" });
  if (value.supersededBy !== undefined && value.supersededBy !== null && !isNonEmptyString(value.supersededBy))
    issues.push({ code: "invalid_task", message: "supersededBy must be a task id or null" });
  if (
    value.contractVersion !== undefined &&
    (!Number.isSafeInteger(value.contractVersion) || (value.contractVersion as number) < 1)
  )
    issues.push({ code: "invalid_task", message: "contractVersion must be a positive integer" });
  if (
    value.reviewReturnBudget !== undefined &&
    (!Number.isSafeInteger(value.reviewReturnBudget) || (value.reviewReturnBudget as number) < 1)
  )
    issues.push({ code: "invalid_task", message: "reviewReturnBudget must be a positive integer" });
  if (value.reviewer !== undefined && !/^[A-Za-z0-9_-]{1,96}$/u.test(String(value.reviewer)))
    issues.push({ code: "invalid_task", message: "reviewer must be an agent id" });
  if (value.reviewDispatchIntent !== undefined) {
    const intent = value.reviewDispatchIntent;
    if (
      !isRecord(intent) ||
      // Only executionId and reviewerId are required; the writer omits every choice the dispatch did not make.
      !hasRequiredFields(intent, ["executionId", "reviewerId"]) ||
      (!allowUnknownFields && !Object.keys(intent).every((field) => reviewDispatchIntentFields.includes(field))) ||
      !isNonEmptyString(intent.executionId) ||
      !/^[A-Za-z0-9_-]{1,96}$/u.test(String(intent.reviewerId)) ||
      (intent.targetNodeId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(String(intent.targetNodeId))) ||
      (intent.runtimeInstanceId !== undefined && !isNonEmptyString(intent.runtimeInstanceId)) ||
      (intent.model !== undefined && !isNonEmptyString(intent.model)) ||
      (intent.effort !== undefined &&
        !["minimal", "low", "medium", "high", "xhigh", "max"].includes(String(intent.effort))) ||
      (intent.fast !== undefined && typeof intent.fast !== "boolean")
    )
      issues.push({ code: "invalid_task", message: "review dispatch intent is invalid" });
  }
  if (value.reviewDispatchFailure !== undefined) {
    const failure = value.reviewDispatchFailure;
    if (
      !isRecord(failure) ||
      !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(failure, [
        "executionId",
        "dispatchKey",
        "code",
        "message",
        "failedAt",
      ]) ||
      !isNonEmptyString(failure.executionId) ||
      !isNonEmptyString(failure.dispatchKey) ||
      !isNonEmptyString(failure.code) ||
      !isNonEmptyString(failure.message) ||
      !isNonEmptyString(failure.failedAt) ||
      !Number.isFinite(Date.parse(String(failure.failedAt)))
    )
      issues.push({ code: "invalid_task", message: "review dispatch failure is invalid" });
  }
  if (value.closeoutOverrides !== undefined && !isValidCloseoutOverrides(value.closeoutOverrides))
    issues.push({
      code: "invalid_task",
      message: "closeoutOverrides must map closeout gate ids to booleans",
    });
  if (value.archiveOnComplete !== undefined && typeof value.archiveOnComplete !== "boolean")
    issues.push({ code: "invalid_task", message: "archiveOnComplete must be a boolean" });
  if (value.effectiveOwner !== undefined) {
    issues.push(...validateActorAxes(value.effectiveOwner, allowUnknownFields));
    if (isRecord(value.effectiveOwner) && value.effectiveOwner.executor !== null)
      issues.push({ code: "invalid_task", message: "effectiveOwner must be a human principal (executor=null)" });
  }
  if (value.ownerTransfer !== undefined) {
    const transfer = value.ownerTransfer;
    if (
      !isRecord(transfer) ||
      !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(transfer, [
        "transferredAt",
        "transferredBy",
        "previousOwner",
        "rationale",
      ]) ||
      !isNonEmptyString(transfer.transferredAt) ||
      !Number.isFinite(Date.parse(String(transfer.transferredAt))) ||
      !isNonEmptyString(transfer.rationale)
    )
      issues.push({ code: "invalid_task", message: "ownerTransfer metadata is invalid" });
    else
      issues.push(
        ...validateActorAxes(transfer.transferredBy, allowUnknownFields),
        ...validateActorAxes(transfer.previousOwner, allowUnknownFields),
      );
  }
  issues.push(
    ...validateActorAxes(value.createdBy, allowUnknownFields),
    ...validateTaskGraph(value.graph, allowUnknownFields),
  );
  return issues;
}

const taskMetadataFields = [
  "idempotencyKey",
  "parentTaskId",
  "workKind",
  "riskTier",
  "urgency",
  "verticalId",
  "presetId",
  "profileId",
  "moduleKey",
  "slug",
  "surfaces",
  "fromLegacyId",
] as const;
const taskMetadataKnownFields = [...taskMetadataFields, "riskTierFlowVersion"] as const;
function metadataIssue(value: unknown, allowUnknownFields: boolean): ContractValidationIssue | null {
  // longRunning predates taskClass=long_running (dec_01KYRHP8ND). The event log is immutable,
  // so historical payloads may still carry the retired boolean; current writers never emit it.
  if (!isRecord(value)) return { code: "invalid_task", message: "task metadata must be an object" };
  const missing = taskMetadataFields.filter((field) => !Object.hasOwn(value, field));
  if (missing.length)
    return { code: "invalid_task", message: `task metadata is missing required fields: ${missing.join(", ")}` };
  const unknown = Object.keys(value)
    .filter((field) => !(taskMetadataKnownFields as readonly string[]).includes(field))
    .sort();
  if (!allowUnknownFields && unknown.length)
    return { code: "invalid_task", message: `task metadata contains unknown fields: ${unknown.join(", ")}` };
  if (allowUnknownFields && Object.hasOwn(value, "longRunning") && typeof value.longRunning !== "boolean")
    return { code: "invalid_task", message: "retired task metadata field longRunning must be a boolean" };
  const nullableText = (candidate: unknown): boolean => candidate === null || isNonEmptyString(candidate);
  const invalid = [
    !nullableText(value.idempotencyKey) && "idempotencyKey",
    !nullableText(value.parentTaskId) && "parentTaskId",
    !(
      value.workKind === null || ["feat", "fix", "refactor", "docs", "test", "chore"].includes(String(value.workKind))
    ) && "workKind",
    !(value.riskTier === null || ["low", "medium", "high"].includes(String(value.riskTier))) && "riskTier",
    value.riskTierFlowVersion !== undefined && value.riskTierFlowVersion !== 1 && "riskTierFlowVersion",
    !(value.urgency === null || ["low", "medium", "high"].includes(String(value.urgency))) && "urgency",
    !isNonEmptyString(value.verticalId) && "verticalId",
    !isNonEmptyString(value.presetId) && "presetId",
    !isNonEmptyString(value.profileId) && "profileId",
    !nullableText(value.moduleKey) && "moduleKey",
    !/^[a-z0-9](?:[a-z0-9-]{0,70}[a-z0-9])?$/u.test(String(value.slug)) && "slug",
    !(Array.isArray(value.surfaces) && value.surfaces.every(isNonEmptyString)) && "surfaces",
    !nullableText(value.fromLegacyId) && "fromLegacyId",
  ].filter((field): field is string => typeof field === "string");
  return invalid.length
    ? { code: "invalid_task", message: `task metadata fields have invalid values: ${invalid.join(", ")}` }
    : null;
}

export function currentTaskForWrite(task: TaskV2): TaskV2 {
  const { relations: _legacyRelations, ...withoutHostedRelations } = task as TaskV2 & { readonly relations?: unknown };
  if (task.metadata === undefined || !Object.hasOwn(task.metadata, "longRunning")) return withoutHostedRelations;
  const { longRunning, ...metadata } = task.metadata as TaskMetadataV1 & { readonly longRunning: unknown };
  void longRunning;
  return { ...withoutHostedRelations, metadata };
}

const taskNodeIdsForValidation = ["implementation", "review"] as const;
