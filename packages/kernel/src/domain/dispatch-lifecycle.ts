import type { CloudRuntimeExecutionTarget } from "./runtime-execution-target.ts";
/**
 * Dispatch lifecycle aggregate (dec_AEB05951C69E47FCE53E53C341 CH1/CH2, design F1).
 *
 * State is a pure fold over events the center writer already accepts: the runtime dispatch and
 * session events, plus the task events that move the task lease and register a delivery. No
 * dispatch lifecycle event family exists beside them: historical shapes are interpreted here once,
 * and every projection (online apply, cold rebuild, edge replica) runs this same reducer. Business
 * judgments about a dispatch (does it hold its instance, is it settled, may it admit a successor,
 * may its ruling be resolved) are defined in this module only and read through
 * `readDispatchLifecycle`.
 *
 * Authority carried by every attempt:
 * - owner fence: the owner the center bound at admission (`local` or `node:<id>`) and the admission
 *   revision as fence token; events from another source are refused, and a launch generation below
 *   the observed one is a stale epoch. A source the center cannot bind to an owner (an imported or
 *   direct write) is `verified: false`: the attempt is admitted as `settling`, keeps its capacity
 *   reservation and task lease, cannot be advanced by any event, and is never recoverable.
 * - capacity reservation: the provider slot on the instance, released by an observed stop or explicit owner abandonment.
 * - task binding: the task lease version the attempt runs under; a pending ruling becomes
 *   `awaiting_ruling` only after the stop is proven and that lease has been released.
 */
import {
  isZombieReapOutcome,
  validRuntimeLaunchPermissionMode,
  validRuntimePermissionModeSource,
  type AgentRuntimeEventV1,
  type EffectiveRuntimePermissionMode,
  type EffectiveRuntimePermissionModeSource,
  type RuntimeLaunchPermissionMode,
  type RuntimeSession,
} from "./agent-runtime.ts";
import { runtimeSteerSupported } from "./runtime-instance-scheduling.ts";
import { isTerminalStatus } from "./lifecycle-status.ts";
import type { TaskEventV1, TaskMutationEvent } from "./task-lifecycle-event.ts";
import { submissionDigest } from "./submission-digest.ts";
import type { WriteSource } from "./write-source.ts";

export const dispatchGroupPhases = [
  "starting",
  "running",
  "settling",
  "waiting_backoff",
  "awaiting_ruling",
  "closed",
] as const;
export const dispatchAttemptPhases = ["starting", "running", "settling", "closed"] as const;
export const dispatchCapacityDispositions = ["busy", "recovering", "free"] as const;
/** The attempt's provider slot: reserved at admission, held while the process may run, released by a proven stop or explicit owner abandonment. */
export const dispatchReservationStates = ["reserved", "held", "released"] as const;
export const dispatchStopProofs = ["unproven", "proven_stopped"] as const;
export const dispatchDeliveryStatuses = ["unregistered", "registered"] as const;
export type DispatchGroupPhase = (typeof dispatchGroupPhases)[number];
export type DispatchAttemptPhase = (typeof dispatchAttemptPhases)[number];
export type DispatchCapacityDisposition = (typeof dispatchCapacityDispositions)[number];
export type DispatchReservationState = (typeof dispatchReservationStates)[number];
export type DispatchStopProof = (typeof dispatchStopProofs)[number];
/** What the owner last reported about the provider process; `unknown` means it could not observe it. */
export type DispatchProcessObservation = "unobserved" | "alive" | "unknown" | "exited";
export type DispatchAttemptOutcome = NonNullable<RuntimeSession["outcome"]>;

/** The runtime event types this aggregate folds. */
export const dispatchLifecycleEventTypes = [
  "runtime_dispatch_requested",
  "runtime_session_started",
  "runtime_session_liveness_changed",
  "runtime_session_cancelled",
  "runtime_session_exited",
  "runtime_session_outcome_observed",
  "runtime_dispatch_outcome_unknown",
] as const satisfies readonly AgentRuntimeEventV1["type"][];
/** The task event types that move a task lease, register a delivery, or retire/finish historical groups. */
export const dispatchLifecycleTaskEventTypes = [
  "execution_started",
  "lease_renewed",
  "execution_submitted",
  "submission_returned",
  "task_completion_generation_retired",
  "review_recorded",
  "lease_released",
  "task_completed",
  "task_transitioned",
  "task_superseded",
  "task_archived",
  "task_deleted",
] as const satisfies readonly TaskEventV1["type"][];
export type DispatchLifecycleEventType = (typeof dispatchLifecycleEventTypes)[number];
export type DispatchLifecycleEvent = Extract<AgentRuntimeEventV1, { readonly type: DispatchLifecycleEventType }>;
export type DispatchLifecycleTaskEvent =
  | Extract<TaskEventV1, { readonly type: (typeof dispatchLifecycleTaskEventTypes)[number] }>
  | (TaskMutationEvent & {
      readonly type: Extract<TaskMutationEvent["type"], (typeof dispatchLifecycleTaskEventTypes)[number]>;
    });
export type DispatchLifecycleInput = DispatchLifecycleEvent | DispatchLifecycleTaskEvent;

export interface DispatchOwnerFence {
  /** `local`, `node:<id>`, or `unverified:<source>` for a source the center cannot bind to an owner. */
  readonly owner: string;
  readonly verified: boolean;
  /** Center revision that accepted the admission; it identifies this owner's tenure of the attempt. */
  readonly token: number;
  /** Launch generation of the observed provider launch; a lower generation is a stale epoch. */
  readonly epoch: number | null;
}

export interface DispatchCapacityReservation {
  readonly reservationId: string;
  readonly instanceId: string;
  /** The capacity owner: the same key as the owner fence. */
  readonly owner: string;
}

/** The task lease a launcher holds while its task attempt runs. */
export interface DispatchTaskLease {
  readonly executionId: string;
  readonly version: number;
}

export interface DispatchAttemptTask {
  readonly taskId: string;
  readonly executionId: string | null;
  /** A reviewer holds no task lease; it delivers a review of `reviewTargetDigest`. */
  readonly role: "implementer" | "reviewer";
  /** Lease version this attempt runs under; null when no lease of its execution was held. */
  readonly leaseVersion: number | null;
  readonly leaseReleased: boolean;
  readonly reviewTargetDigest: string | null;
}

export interface DispatchLifecycleAttempt {
  readonly dispatchId: string;
  readonly runtimeSessionId: string;
  readonly instanceId: string;
  readonly kindId: string;
  readonly executionTarget?: CloudRuntimeExecutionTarget;
  readonly fence: DispatchOwnerFence;
  readonly reservation: DispatchCapacityReservation;
  readonly task: DispatchAttemptTask | null;
  /** The dispatch working directory as admitted; the group workspace a successor inherits. */
  readonly workspaceRef: string | null;
  readonly phase: DispatchAttemptPhase;
  readonly process: DispatchProcessObservation;
  /** Only a proven stop releases the provider slot. */
  readonly stopProof: DispatchStopProof;
  readonly outcome: DispatchAttemptOutcome | null;
  readonly effectivePermissionMode: EffectiveRuntimePermissionMode;
  readonly requestedPermissionMode: RuntimeLaunchPermissionMode | null;
  readonly permissionModeSource: EffectiveRuntimePermissionModeSource;
  readonly admittedRevision: number;
  /** Admission timestamp. Absent only on a group folded before this field existed. */
  readonly admittedAt?: string;
  /** Latest center-recorded cancel request. Does not prove the provider stopped. */
  readonly cancelRequestedAt?: string;
  /** Event ids this attempt accepted: a redelivered event is accepted once. */
  readonly eventIds: readonly string[];
}

export function dispatchPermissionEvidence(payload?: {
  readonly launchedPermissionMode?: unknown;
  readonly requestedPermissionMode?: unknown;
  readonly permissionModeSource?: unknown;
}): {
  readonly effectivePermissionMode: EffectiveRuntimePermissionMode;
  readonly requestedPermissionMode: RuntimeLaunchPermissionMode | null;
  readonly permissionModeSource: EffectiveRuntimePermissionModeSource;
} {
  return {
    effectivePermissionMode: validRuntimeLaunchPermissionMode(payload?.launchedPermissionMode)
      ? payload.launchedPermissionMode
      : "unknown",
    requestedPermissionMode: validRuntimeLaunchPermissionMode(payload?.requestedPermissionMode)
      ? payload.requestedPermissionMode
      : null,
    permissionModeSource: validRuntimePermissionModeSource(payload?.permissionModeSource)
      ? payload.permissionModeSource
      : "unknown",
  };
}

export interface DispatchGroupSuccessor {
  /**
   * A successor attempt may join: the group waits for a scheduled fallback, or its last attempt
   * was closed by a historical publisher that predates attempt classification (no `attempt`
   * field), whose fallback successors joined the same group without a `scheduled` marker.
   */
  readonly admissible: boolean;
  /** Earliest time the scheduled successor may launch, when the fallback named one. */
  readonly dueAt: string | null;
  readonly schedule?: NonNullable<
    Extract<AgentRuntimeEventV1, { type: "runtime_session_outcome_observed" }>["payload"]["attempt"]
  >["fallbackSchedule"];
}

export interface DispatchGroupRuling {
  readonly dispatchId: string;
  readonly status: "awaiting";
}

export interface DispatchGroupDelivery {
  readonly status: (typeof dispatchDeliveryStatuses)[number];
  /** `execution:<id>` for a submitted implementation, `review:<id>` for a recorded review. */
  readonly targetRef: string | null;
  readonly targetDigest: string | null;
  readonly registeredRevision: number | null;
}

export interface DispatchLifecycleGroup {
  readonly attemptGroupId: string;
  readonly phase: DispatchGroupPhase;
  readonly currentDispatchId: string;
  readonly attempts: readonly DispatchLifecycleAttempt[];
  readonly successor: DispatchGroupSuccessor;
  readonly ruling: DispatchGroupRuling | null;
  readonly delivery: DispatchGroupDelivery;
  /** Revision of the last event this group accepted; replays at or below it are no-ops. */
  readonly revision: number;
}

export type DispatchLifecycleRejection =
  | "dispatch_group_busy"
  | "dispatch_attempt_closed"
  | "dispatch_attempt_superseded"
  | "dispatch_transition_illegal"
  | "dispatch_owner_fence_mismatch"
  | "dispatch_owner_unverified"
  | "dispatch_epoch_stale"
  | "dispatch_fallback_not_due"
  | "dispatch_fallback_candidate_mismatch";

export type DispatchLifecycleStep =
  | { readonly kind: "ignored" }
  | { readonly kind: "rejected"; readonly code: DispatchLifecycleRejection; readonly reason: string }
  | { readonly kind: "applied"; readonly group: DispatchLifecycleGroup };

/** Which aggregates an input addresses; storage resolves it before calling the reducer. */
export type DispatchLifecycleAddress =
  | { readonly by: "group"; readonly attemptGroupId: string }
  | { readonly by: "session"; readonly runtimeSessionId: string }
  | { readonly by: "execution"; readonly executionIds: readonly string[] }
  | { readonly by: "task"; readonly taskId: string };

/** Projection state as of the input's revision; storage keeps it with the lifecycle tables. */
export interface DispatchLifecycleContext {
  /** Lease held on the input's task before the input (null when none). */
  readonly taskLease: DispatchTaskLease | null;
}

const noContext: DispatchLifecycleContext = { taskLease: null };

export function isDispatchLifecycleInput(event: {
  readonly schema: string;
  readonly type: string;
}): event is DispatchLifecycleInput {
  if (event.schema === "agent-runtime-event/v1")
    return (dispatchLifecycleEventTypes as readonly string[]).includes(event.type);
  return (
    event.schema === "task-event/v1" && (dispatchLifecycleTaskEventTypes as readonly string[]).includes(event.type)
  );
}

function isTaskInput(input: DispatchLifecycleInput): input is DispatchLifecycleTaskEvent {
  return input.schema === "task-event/v1";
}

/** The task whose lease an input reads (admission) or moves (task events). */
export function dispatchLifecycleTaskId(input: DispatchLifecycleInput): string | null {
  if (isTaskInput(input)) return input.taskId;
  return input.type === "runtime_dispatch_requested" ? (input.payload.taskId ?? null) : null;
}

/** The task lease after a task input; `undefined` leaves it unchanged. Mirrors the task replay. */
export function taskLeaseAfter(input: DispatchLifecycleInput): DispatchTaskLease | null | undefined {
  if (!isTaskInput(input)) return undefined;
  if (input.type === "execution_started" || input.type === "lease_renewed")
    return { executionId: input.payload.execution.executionId, version: input.payload.lease.version };
  if (
    input.type === "task_transitioned" ||
    input.type === "task_superseded" ||
    input.type === "task_archived" ||
    input.type === "task_deleted"
  )
    return undefined;
  return null;
}

function taskEventIsTerminalForTask(input: DispatchLifecycleTaskEvent): boolean {
  return (
    input.type === "task_completed" ||
    input.type === "task_superseded" ||
    input.type === "task_archived" ||
    input.type === "task_deleted" ||
    (input.type === "task_transitioned" && isTerminalStatus(input.payload.task.status))
  );
}

function taskEventAddressesTaskGroups(input: DispatchLifecycleTaskEvent): boolean {
  return taskEventIsTerminalForTask(input) || input.type === "execution_started";
}

export function dispatchLifecycleAddress(
  input: DispatchLifecycleInput,
  context: DispatchLifecycleContext = noContext,
): DispatchLifecycleAddress | null {
  if (isTaskInput(input)) {
    if (taskEventAddressesTaskGroups(input)) return { by: "task", taskId: input.taskId };
    const ids = new Set<string>();
    const lease = taskLeaseAfter(input);
    if (lease) ids.add(lease.executionId);
    if (lease === null && context.taskLease) ids.add(context.taskLease.executionId);
    if (
      input.type === "execution_submitted" ||
      input.type === "review_recorded" ||
      input.type === "task_completion_generation_retired"
    )
      ids.add(input.payload.execution.executionId);
    return ids.size === 0 ? null : { by: "execution", executionIds: [...ids] };
  }
  if (input.type === "runtime_dispatch_requested")
    return { by: "group", attemptGroupId: input.payload.attemptGroupId ?? input.payload.dispatchId };
  return { by: "session", runtimeSessionId: input.payload.runtimeSessionId };
}

/** The owner a source binds: the center launcher, a fleet node, or an owner the center cannot verify. */
export function dispatchOwner(source: WriteSource): { readonly owner: string; readonly verified: boolean } {
  if (source === "local") return { owner: "local", verified: true };
  if (typeof source === "object" && source.kind === "node") return { owner: `node:${source.nodeId}`, verified: true };
  return { owner: `unverified:${typeof source === "string" ? source : source.kind}`, verified: false };
}

/** The owner key a launcher on `nodeId` (undefined = center-local) uses for its own dispatches. */
export function dispatchOwnerForNode(nodeId: string | undefined): string {
  return nodeId === undefined ? "local" : `node:${nodeId}`;
}

const ignored = { kind: "ignored" } as const;
const reject = (code: DispatchLifecycleRejection, reason: string): DispatchLifecycleStep => ({
  kind: "rejected",
  code,
  reason,
});

/**
 * Fold one accepted event into its group. `group` is the aggregate the event's address resolves
 * to (null when none exists); `context` is the projection state as of the event. Session events
 * for a session no dispatch admitted (historical undispatched sessions) are ignored.
 */
export function reduceDispatchLifecycle(
  group: DispatchLifecycleGroup | null,
  input: DispatchLifecycleInput,
  context: DispatchLifecycleContext = noContext,
): DispatchLifecycleStep {
  const revision = input.workspaceRevision;
  if (group !== null && revision <= group.revision) return ignored;
  if (isTaskInput(input)) return group === null ? ignored : reduceTaskInput(group, input, context);
  if (input.type === "runtime_dispatch_requested") return admit(group, input, revision, context);
  if (group === null) return ignored;
  const attempt = group.attempts.find(({ runtimeSessionId }) => runtimeSessionId === input.payload.runtimeSessionId);
  if (!attempt || attempt.eventIds.includes(input.eventId)) return ignored;
  const source = dispatchOwner(input.source);
  if (!attempt.fence.verified)
    return reject(
      "dispatch_owner_unverified",
      `Dispatch ${attempt.dispatchId} has no verified owner; ${input.type} cannot advance it.`,
    );
  // The center writer may abandon a silent edge slot. Any other source still has to be the fence owner.
  const publishingOwner = source.owner;
  const fenceOwner = attempt.fence.owner;
  const centerAbandonment = publishingOwner === "local" && isZombieReapOutcome(input);
  if (publishingOwner !== fenceOwner && !centerAbandonment)
    return reject(
      "dispatch_owner_fence_mismatch",
      `Dispatch ${attempt.dispatchId} is owned by ${fenceOwner}; ${publishingOwner} cannot publish ${input.type}.`,
    );
  const rulingResolution = isRulingResolution(input, group, attempt);
  if (attempt.phase === "closed") {
    if (
      input.type === "runtime_session_exited" &&
      attempt.outcome === "cancelled" &&
      attempt.stopProof !== "proven_stopped"
    ) {
      const provenAttempt = {
        ...attempt,
        process: "exited" as const,
        stopProof: "proven_stopped" as const,
        eventIds: [...attempt.eventIds, input.eventId],
      };
      return {
        kind: "applied",
        group: {
          ...group,
          attempts: group.attempts.map((entry) => (entry === attempt ? provenAttempt : entry)),
          revision,
        },
      };
    }
    const exhausted =
      input.type === "runtime_session_outcome_observed" &&
      group.phase === "waiting_backoff" &&
      attempt.dispatchId === group.currentDispatchId &&
      input.payload.outcome === attempt.outcome &&
      input.payload.attempt?.fallbackState === "exhausted";
    if (!rulingResolution && !exhausted)
      return reject(
        "dispatch_attempt_closed",
        `Dispatch ${attempt.dispatchId} is closed; a late ${input.type} cannot reopen it.`,
      );
    // `ruling_resolved` is a second observation for the already closed attempt. It settles the
    // group-level ruling and opens the successor slot; it does not reopen or mutate the attempt.
    const resolvedAttempt = { ...attempt, eventIds: [...attempt.eventIds, input.eventId] };
    return {
      kind: "applied",
      group: {
        ...group,
        attempts: group.attempts.map((entry) => (entry === attempt ? resolvedAttempt : entry)),
        phase: "closed",
        ruling: null,
        successor: { admissible: rulingResolution, dueAt: null },
        revision,
      },
    };
  }
  if (attempt.dispatchId !== group.currentDispatchId)
    return reject(
      "dispatch_attempt_superseded",
      `Dispatch ${attempt.dispatchId} is no longer the current attempt of group ${group.attemptGroupId}.`,
    );
  if (
    input.type === "runtime_session_started" &&
    attempt.fence.epoch !== null &&
    input.payload.launchGeneration < attempt.fence.epoch
  )
    return reject(
      "dispatch_epoch_stale",
      `Launch generation ${input.payload.launchGeneration} of dispatch ${attempt.dispatchId} predates ${attempt.fence.epoch}.`,
    );
  const advanced = advanceAttempt(attempt, input);
  if (advanced === null)
    return reject(
      "dispatch_transition_illegal",
      `${input.type} is not legal while dispatch ${attempt.dispatchId} is ${attempt.phase}.`,
    );
  const next = { ...advanced, eventIds: [...attempt.eventIds, input.eventId] },
    attempts = group.attempts.map((entry) => (entry === attempt ? next : entry)),
    closedBy = input.type === "runtime_session_outcome_observed" ? input.payload : null,
    ruling =
      closedBy?.attempt?.classification === "awaiting_ruling"
        ? ({ dispatchId: attempt.dispatchId, status: "awaiting" } as const)
        : group.ruling,
    scheduled =
      closedBy?.orphanRecovery === undefined &&
      closedBy?.attempt?.fallbackState === "scheduled" &&
      group.delivery.status !== "registered" &&
      ruling === null &&
      next.outcome !== "cancelled",
    successor: DispatchGroupSuccessor = {
      admissible: scheduled || (closedBy !== null && closedBy.attempt === undefined),
      dueAt: scheduled
        ? (closedBy?.attempt?.fallbackSchedule?.notBeforeAt ?? closedBy?.attempt?.resetAt ?? null)
        : null,
      ...(scheduled && closedBy?.attempt?.fallbackSchedule ? { schedule: closedBy.attempt.fallbackSchedule } : {}),
    },
    settled = { ...group, attempts, ruling, successor, revision };
  return { kind: "applied", group: { ...settled, phase: groupPhase(settled, next, scheduled) } };
}

function admit(
  group: DispatchLifecycleGroup | null,
  event: Extract<DispatchLifecycleEvent, { readonly type: "runtime_dispatch_requested" }>,
  revision: number,
  context: DispatchLifecycleContext,
): DispatchLifecycleStep {
  const payload = event.payload,
    owner = dispatchOwner(event.source),
    role = payload.role === "reviewer" ? "reviewer" : "implementer",
    executionId = payload.executionId ?? null,
    lease = context.taskLease,
    permissions = dispatchPermissionEvidence(payload),
    attempt: DispatchLifecycleAttempt = {
      dispatchId: payload.dispatchId,
      runtimeSessionId: payload.runtimeSessionId,
      instanceId: payload.instanceId,
      kindId: payload.kindId,
      ...(payload.executionTarget ? { executionTarget: payload.executionTarget } : {}),
      fence: { owner: owner.owner, verified: owner.verified, token: revision, epoch: null },
      reservation: {
        reservationId: `${payload.instanceId}/${payload.dispatchId}`,
        instanceId: payload.instanceId,
        owner: owner.owner,
      },
      task:
        payload.taskId === undefined
          ? null
          : {
              taskId: payload.taskId,
              executionId,
              role,
              leaseVersion:
                role === "implementer" && lease !== null && lease.executionId === executionId ? lease.version : null,
              leaseReleased: false,
              reviewTargetDigest: payload.reviewTarget?.digest ?? null,
            },
      workspaceRef: payload.cwd ?? null,
      // A source the center cannot bind to an owner is imported as settling: nothing may run it.
      phase: owner.verified ? "starting" : "settling",
      process: "unobserved",
      stopProof: "unproven",
      outcome: null,
      ...permissions,
      admittedRevision: revision,
      admittedAt: event.occurredAt,
      eventIds: [event.eventId],
    };
  if (group === null)
    return {
      kind: "applied",
      group: {
        attemptGroupId: payload.attemptGroupId ?? payload.dispatchId,
        phase: attempt.phase,
        currentDispatchId: payload.dispatchId,
        attempts: [attempt],
        successor: { admissible: false, dueAt: null },
        ruling: null,
        delivery: { status: "unregistered", targetRef: null, targetDigest: null, registeredRevision: null },
        revision,
      },
    };
  if (group.attempts.some(({ eventIds }) => eventIds.includes(event.eventId))) return ignored;
  const refusal = dispatchSuccessorRefusal(
    group,
    currentDispatchAttempt(group).fence.owner,
    owner.owner,
    event.occurredAt,
    payload.instanceId,
  );
  if (refusal) return reject(refusal.code, `Group ${group.attemptGroupId}: ${refusal.message}`);
  return {
    kind: "applied",
    group: {
      ...group,
      phase: attempt.phase,
      currentDispatchId: payload.dispatchId,
      attempts: [...group.attempts, attempt],
      successor: { admissible: false, dueAt: null },
      revision,
    },
  };
}

/**
 * The one successor judgment, shared by the reducer and the center writer: only a group waiting
 * for its scheduled fallback admits another attempt, and only from the owner that holds its fence.
 */
function dispatchSuccessorRefusal(
  group: Pick<DispatchLifecycleGroup, "phase" | "successor">,
  fenceOwner: string,
  owner: string,
  now?: string,
  instanceId?: string,
): { readonly code: DispatchLifecycleRejection; readonly message: string } | null {
  if (!group.successor.admissible)
    return {
      code: "dispatch_group_busy",
      message: `the group is ${group.phase}; only a waiting fallback group admits a successor.`,
    };
  if (fenceOwner !== owner)
    return {
      code: "dispatch_owner_fence_mismatch",
      message: `the group is fenced to ${fenceOwner}; ${owner} cannot admit its successor.`,
    };
  if (group.successor?.dueAt && now && Date.parse(now) < Date.parse(group.successor.dueAt))
    return { code: "dispatch_fallback_not_due", message: `The fallback is not due until ${group.successor.dueAt}.` };
  if (group.successor?.schedule && instanceId !== group.successor.schedule.nextProvider.instance)
    return {
      code: "dispatch_fallback_candidate_mismatch",
      message: "The instance is not the accepted fallback candidate.",
    };
  return null;
}

function taskEventClosesStoppedGroup(input: DispatchLifecycleTaskEvent, task: DispatchAttemptTask): boolean {
  if (task.taskId !== input.taskId) return false;
  if (taskEventIsTerminalForTask(input)) return true;
  if (input.type === "task_completion_generation_retired")
    return task.executionId !== null && input.payload.execution.executionId === task.executionId;
  if (input.type === "execution_started")
    return task.executionId !== null && input.payload.execution.executionId !== task.executionId;
  return false;
}

function reduceTaskInput(
  group: DispatchLifecycleGroup,
  input: DispatchLifecycleTaskEvent,
  context: DispatchLifecycleContext,
): DispatchLifecycleStep {
  const attempt = currentDispatchAttempt(group),
    task = attempt.task;
  if (task === null) return ignored;
  if (input.taskId !== undefined && task.taskId !== input.taskId) return ignored;
  const lease = taskLeaseAfter(input);
  let nextTask = task,
    delivery = group.delivery;
  if (task.executionId !== null) {
    if (task.role === "implementer") {
      // Once released, this attempt cannot acquire a replacement lease generation.
      if (lease && lease.executionId === task.executionId && !task.leaseReleased)
        nextTask = { ...task, leaseVersion: lease.version, leaseReleased: false };
      else if (lease === null && context.taskLease?.executionId === task.executionId && task.leaseVersion !== null)
        nextTask = { ...task, leaseReleased: true };
      if (
        input.type === "execution_submitted" &&
        input.payload.execution.executionId === task.executionId &&
        input.payload.execution.submission
      )
        delivery = registered(
          `execution:${task.executionId}`,
          submissionDigest(input.payload.execution.submission),
          input,
        );
    } else if (
      input.type === "review_recorded" &&
      input.payload.review.executionId === task.executionId &&
      input.payload.review.submissionDigest === task.reviewTargetDigest
    )
      delivery = registered(`review:${input.payload.review.reviewId}`, input.payload.review.submissionDigest, input);
  }
  const closesStopped =
    group.phase !== "closed" &&
    attempt.phase === "closed" &&
    attempt.stopProof === "proven_stopped" &&
    taskEventClosesStoppedGroup(input, nextTask);
  // A historical lease-free reviewer attempt that never received a terminal outcome before its
  // parent task finished or was archived cannot hold a task checkout lease or writer fence; close
  // the group without inventing physical stopProof (cloud targets stay fenced until confirmed).
  const closesUnprovenLeaseFree =
    group.phase !== "closed" &&
    attempt.phase !== "closed" &&
    attempt.executionTarget === undefined &&
    nextTask.role === "reviewer" &&
    nextTask.leaseVersion === null &&
    taskEventIsTerminalForTask(input);
  const shouldClose = closesStopped || closesUnprovenLeaseFree;
  if (nextTask === task && delivery === group.delivery && !shouldClose) return ignored;
  const next: DispatchLifecycleAttempt = closesUnprovenLeaseFree
      ? {
          ...attempt,
          task: nextTask,
          phase: "closed",
          process: attempt.process === "exited" ? "exited" : "unknown",
          outcome: attempt.outcome ?? "unknown",
        }
      : { ...attempt, task: nextTask },
    settled = {
      ...group,
      attempts: group.attempts.map((entry) => (entry === attempt ? next : entry)),
      delivery,
      revision: input.workspaceRevision,
    };
  if (shouldClose)
    return {
      kind: "applied",
      group: { ...settled, phase: "closed", ruling: null, successor: { admissible: false, dueAt: null } },
    };
  return {
    kind: "applied",
    group: { ...settled, phase: group.phase === "settling" ? groupPhase(settled, next, false) : group.phase },
  };
}

function registered(targetRef: string, targetDigest: string, input: DispatchLifecycleTaskEvent): DispatchGroupDelivery {
  return { status: "registered", targetRef, targetDigest, registeredRevision: input.workspaceRevision };
}

function advanceAttempt(
  attempt: DispatchLifecycleAttempt,
  event: DispatchLifecycleEvent,
): DispatchLifecycleAttempt | null {
  switch (event.type) {
    case "runtime_session_started":
      if (attempt.phase !== "starting" && attempt.phase !== "running") return null;
      return {
        ...attempt,
        phase: "running",
        process: attempt.process === "unknown" ? "unknown" : "alive",
        fence: { ...attempt.fence, epoch: event.payload.launchGeneration },
      };
    case "runtime_session_liveness_changed":
      if (attempt.process === "exited") return attempt;
      if (event.payload.controlRequest?.action === "cancel") return { ...attempt, cancelRequestedAt: event.occurredAt };
      if (event.payload.controlRequest !== undefined || event.payload.controlReceipt !== undefined) return attempt;
      if (event.payload.stopUnconfirmed)
        return attempt.executionTarget ? { ...attempt, phase: "settling", process: "unknown" } : null;
      if (attempt.executionTarget && attempt.phase === "settling") return attempt;
      return { ...attempt, process: event.payload.liveness === "live" ? "alive" : "unknown" };
    case "runtime_session_cancelled":
      // A cancel request does not prove the provider stopped; the slot stays held.
      return { ...attempt, phase: "settling" };
    case "runtime_session_exited":
      return { ...attempt, phase: "settling", process: "exited", stopProof: "proven_stopped" };
    case "runtime_session_outcome_observed":
      if (attempt.executionTarget && attempt.stopProof !== "proven_stopped") return null;
      // An explicit abandonment closes the reservation without inventing a physical stop.
      return {
        ...attempt,
        phase: "closed",
        stopProof: releasesCapacityWithoutStopProof(event) ? attempt.stopProof : "proven_stopped",
        outcome: event.payload.outcome,
      };
    case "runtime_dispatch_outcome_unknown":
      if (attempt.executionTarget && attempt.stopProof !== "proven_stopped") return null;
      // Historical failed-launch marker predating explicit exit/outcome settlement; closes without inventing stopProof.
      return {
        ...attempt,
        phase: "closed",
        process: attempt.process === "exited" ? "exited" : "unknown",
        outcome: "unknown",
      };
    default:
      return null;
  }
}

/** A pending ruling is resolvable only once the verified owner proved the stop and released the lease. */
function rulingReady(attempt: DispatchLifecycleAttempt): boolean {
  return attempt.fence.verified && attempt.stopProof === "proven_stopped" && taskLeaseReleased(attempt.task);
}

function taskLeaseReleased(task: DispatchAttemptTask | null): boolean {
  return task === null || task.role === "reviewer" || task.leaseVersion === null || task.leaseReleased;
}

function isRulingResolution(
  input: DispatchLifecycleInput,
  group: DispatchLifecycleGroup,
  attempt: DispatchLifecycleAttempt,
): boolean {
  return (
    input.type === "runtime_session_outcome_observed" &&
    input.payload.reasonCode === "ruling_resolved" &&
    group.phase === "awaiting_ruling" &&
    group.ruling?.dispatchId === attempt.dispatchId
  );
}

function releasesCapacityWithoutStopProof(input: DispatchLifecycleInput): boolean {
  return isOwnerAbandonment(input) || isZombieReapOutcome(input);
}

function isOwnerAbandonment(input: DispatchLifecycleInput): boolean {
  return (
    input.type === "runtime_session_outcome_observed" &&
    input.payload.reasonCode === "ruling_resolved" &&
    input.payload.outcome === "unknown" &&
    input.payload.exitCode === null
  );
}

function groupPhase(
  group: Pick<DispatchLifecycleGroup, "ruling">,
  attempt: DispatchLifecycleAttempt,
  scheduled: boolean,
): DispatchGroupPhase {
  if (attempt.phase !== "closed") return attempt.phase;
  if (scheduled) return "waiting_backoff";
  if (group.ruling?.dispatchId === attempt.dispatchId) return rulingReady(attempt) ? "awaiting_ruling" : "settling";
  return "closed";
}

export function currentDispatchAttempt(group: DispatchLifecycleGroup): DispatchLifecycleAttempt {
  return group.attempts.find(({ dispatchId }) => dispatchId === group.currentDispatchId)!;
}

function reservationState(attempt: DispatchLifecycleAttempt): DispatchReservationState {
  if (attempt.phase === "closed" || attempt.stopProof === "proven_stopped") return "released";
  return attempt.phase === "starting" ? "reserved" : "held";
}

/** The one capacity judgment: a provider slot is free after an observed stop or explicit owner abandonment. */
export function dispatchCapacityDisposition(attempt: DispatchLifecycleAttempt): DispatchCapacityDisposition {
  if (reservationState(attempt) === "released") return "free";
  return !attempt.fence.verified || attempt.process === "unknown" ? "recovering" : "busy";
}

export interface DispatchAdmissionBlocker {
  readonly code: "runtime_recovery_pending" | "dispatch_owner_unverified" | "runtime_capacity_exhausted";
  readonly dispatchId: string;
  readonly runtimeSessionId: string;
  readonly message: string;
}

/**
 * Admission on one instance is refused while an attempt there holds its slot unresolved: this
 * owner cannot observe the process, or nobody verified the owner at all (that attempt fails closed
 * for every launcher). Every unreleased reservation also counts against the instance capacity,
 * including starting attempts and attempts on other nodes. An accepted stop or explicit owner abandonment frees a slot.
 */
export function dispatchAdmissionBlocker(
  views: readonly DispatchLifecycleView[],
  input: { readonly instanceId: string; readonly owner: string; readonly capacity?: number },
): DispatchAdmissionBlocker | null {
  const capacity = input.capacity ?? DEFAULT_DISPATCH_INSTANCE_CAPACITY;
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    throw new RangeError("Dispatch instance capacity must be a positive integer.");
  const reservations = views.filter(
    ({ attempt, policy }) => attempt.instanceId === input.instanceId && policy.capacity !== "released",
  );
  for (const view of reservations) {
    const attempt = view.attempt;
    if (view.policy.capacityDisposition !== "recovering") continue;
    if (attempt.fence.verified && attempt.fence.owner !== input.owner) continue;
    return {
      code: view.policy.blockerCode ?? "runtime_recovery_pending",
      dispatchId: attempt.dispatchId,
      runtimeSessionId: attempt.runtimeSessionId,
      message: attempt.fence.verified
        ? `Runtime ${attempt.runtimeSessionId} has unresolved capacity: its owner cannot observe the provider process.`
        : `Runtime ${attempt.runtimeSessionId} holds capacity for an owner the center cannot verify.`,
    };
  }
  const full = reservations.length >= capacity ? reservations[0] : undefined;
  return full
    ? {
        code: "runtime_capacity_exhausted",
        dispatchId: full.attempt.dispatchId,
        runtimeSessionId: full.attempt.runtimeSessionId,
        message: `Runtime instance ${input.instanceId} capacity is full (${reservations.length}/${capacity} reserved).`,
      }
    : null;
}

/** Preserve the existing spawner's default concurrency; instance admission counts durable reservations. */
export const DEFAULT_DISPATCH_INSTANCE_CAPACITY = 64;

/**
 * The center writer's admission judgment for one `runtime_dispatch_requested`: the group must
 * admit a successor (when it exists), the instance must have capacity, and no unresolved attempt
 * may block this owner. Run inside the single writer, it is atomic with the append.
 */
export function dispatchAdmissionRefusal(input: {
  readonly group: DispatchLifecycleView | null;
  readonly instance: readonly DispatchLifecycleView[];
  readonly instanceId: string;
  readonly owner: string;
  readonly capacity?: number;
  readonly now?: string;
}): { readonly code: string; readonly message: string } | null {
  if (input.group !== null) {
    const refusal = dispatchSuccessorRefusal(
      { phase: input.group.groupPhase, successor: input.group.successor },
      input.group.attempt.fence.owner,
      input.owner,
      input.now,
      input.instanceId,
    );
    if (refusal) return { code: refusal.code, message: `Group ${input.group.attemptGroupId}: ${refusal.message}` };
  }
  return dispatchAdmissionBlocker(input.instance, input);
}

/** A task lease release does not prove that its writer stopped touching the checkout. */
export function taskWriterConflict(
  active: readonly DispatchLifecycleView[],
  taskId: string,
): { readonly code: string; readonly message: string } | null {
  const held = active.find(
    ({ attempt }) =>
      attempt.task?.taskId === taskId &&
      attempt.task.role === "implementer" &&
      attempt.task.leaseVersion !== null &&
      attempt.stopProof !== "proven_stopped",
  );
  return held
    ? {
        code: "runtime_task_writer_conflict",
        message:
          `Task ${taskId} already has writer runtimeSessionId=${held.attempt.runtimeSessionId} ` +
          `(dispatchId=${held.attempt.dispatchId}); wait for its accepted stop before dispatching again.`,
      }
    : null;
}

export type DispatchLifecycleQuery =
  | { readonly by: "dispatch"; readonly dispatchIds: readonly string[] }
  | { readonly by: "session"; readonly runtimeSessionId: string }
  | { readonly by: "group"; readonly attemptGroupId: string }
  | { readonly by: "active"; readonly instanceId?: string; readonly cursor?: string; readonly limit: number };

export interface DispatchLifecycleView {
  readonly attemptGroupId: string;
  readonly controlLeafDispatchId: string;
  readonly groupDispatchIds: readonly string[];
  readonly groupPhase: DispatchGroupPhase;
  readonly attempt: DispatchLifecycleAttempt;
  readonly successor: DispatchGroupSuccessor;
  readonly ruling: DispatchGroupRuling | null;
  readonly delivery: DispatchGroupDelivery;
  readonly revision: number;
  readonly policy: {
    readonly attemptSettled: boolean;
    readonly groupSettled: boolean;
    readonly consentBlocked: boolean;
    readonly fallbackPending: boolean;
    readonly capacity: DispatchReservationState;
    readonly capacityDisposition: DispatchCapacityDisposition;
    readonly successorAdmissible: boolean;
    readonly canResolveRuling: boolean;
    readonly canRecover: boolean;
    readonly processAlive: boolean;
    readonly canSteer: boolean;
    readonly canAdoptProcess: boolean;
    readonly canHandoff: boolean;
    readonly canWrite: boolean;
    readonly canPublish: boolean;
    readonly ownsWorkspace: boolean;
    readonly blockerCode: DispatchAdmissionBlocker["code"] | null;
  };
}

export type DispatchLifecycleRead =
  | { readonly status: "pending"; readonly watermark: number; readonly sourceRevision: number }
  | {
      readonly status: "ready";
      readonly watermark: number;
      readonly sourceRevision: number;
      readonly rows: readonly DispatchLifecycleView[];
      readonly nextCursor: string | null;
    };

/** Point queries return the addressed attempt; group and active queries return the current one. */
export function dispatchLifecycleView(group: DispatchLifecycleGroup, dispatchId?: string): DispatchLifecycleView {
  const attempt =
      (dispatchId === undefined ? undefined : group.attempts.find((entry) => entry.dispatchId === dispatchId)) ??
      currentDispatchAttempt(group),
    capacityDisposition = dispatchCapacityDisposition(attempt),
    processAlive =
      attempt.dispatchId === group.currentDispatchId &&
      attempt.fence.verified &&
      attempt.phase === "running" &&
      attempt.process === "alive" &&
      attempt.stopProof === "unproven";
  return {
    attemptGroupId: group.attemptGroupId,
    controlLeafDispatchId: group.currentDispatchId,
    groupDispatchIds: group.attempts.map(({ dispatchId }) => dispatchId),
    groupPhase: group.phase,
    attempt,
    successor: group.successor,
    ruling: group.ruling,
    delivery: group.delivery,
    revision: group.revision,
    policy: {
      attemptSettled: attempt.phase === "closed",
      groupSettled: group.phase === "closed",
      consentBlocked: group.phase !== "closed",
      fallbackPending: group.phase === "waiting_backoff",
      capacity: reservationState(attempt),
      capacityDisposition,
      successorAdmissible: group.successor.admissible,
      canResolveRuling: group.phase === "awaiting_ruling" && group.ruling !== null,
      canRecover:
        group.phase === "closed" &&
        group.attempts.every(
          (attempt) =>
            rulingReady(attempt) &&
            attempt.outcome !== null &&
            attempt.outcome !== "succeeded" &&
            attempt.outcome !== "unknown",
        ),
      processAlive,
      canSteer: processAlive && runtimeSteerSupported(attempt.kindId),
      canAdoptProcess: attempt.fence.verified && attempt.phase !== "closed" && attempt.process !== "unobserved",
      canHandoff: group.phase === "closed" && attempt.phase === "closed" && rulingReady(attempt),
      canWrite: attempt.phase !== "closed" && attempt.phase !== "settling" && attempt.stopProof === "unproven",
      canPublish: attempt.phase === "closed" && attempt.outcome === "succeeded",
      ownsWorkspace: group.phase !== "closed",
      blockerCode:
        capacityDisposition !== "recovering"
          ? null
          : attempt.fence.verified
            ? "runtime_recovery_pending"
            : "dispatch_owner_unverified",
    },
  };
}

/** Preview the current attempt's outcome using the same reducer before its write is accepted. */
export function previewDispatchLifecycleOutcome(
  view: DispatchLifecycleView,
  event: Extract<DispatchLifecycleEvent, { readonly type: "runtime_session_outcome_observed" }>,
) {
  const step = reduceDispatchLifecycle(
    {
      attemptGroupId: view.attemptGroupId,
      phase: view.groupPhase,
      currentDispatchId: view.attempt.dispatchId,
      attempts: [view.attempt],
      successor: view.successor,
      ruling: view.ruling,
      delivery: view.delivery,
      revision: view.revision,
    },
    event,
  );
  return step.kind === "applied"
    ? {
        kind: step.kind,
        groupPhase: step.group.phase,
        ruling: step.group.ruling,
        canSettle: view.attempt.stopProof === "proven_stopped" || releasesCapacityWithoutStopProof(event),
      }
    : step;
}

/** Every group that is not closed belongs to the active index; storage pages it by group id. */
export function dispatchGroupIsActive(group: DispatchLifecycleGroup): boolean {
  return group.phase !== "closed";
}

/** Bump when the folded group shape changes: stored lifecycle state of another version is refolded. */
export const DISPATCH_LIFECYCLE_MODEL_VERSION = 12;

export const DISPATCH_LIFECYCLE_PAGE_LIMIT = 100;

/** Wire presentation of lifecycle conclusions; no session or process-local inference. */
export const dispatchDisplayStatuses = [
  "running",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
  "stopped",
  "blocked",
  "lost",
] as const;

/** Compact wire projection of the same lifecycle cut; never serializes attempt history. */
export interface DispatchLifecycleSummary {
  readonly status: DispatchLifecycleRead["status"];
  readonly watermark: number;
  readonly sourceRevision: number;
  readonly dispatchId: string | null;
  readonly groupPhase: DispatchGroupPhase | null;
  readonly attemptPhase: DispatchAttemptPhase | null;
  readonly outcome: DispatchAttemptOutcome | null;
  readonly nextDispatchId: string | null;
  readonly displayStatus: (typeof dispatchDisplayStatuses)[number];
  readonly effectivePermissionMode: EffectiveRuntimePermissionMode;
  readonly requestedPermissionMode: RuntimeLaunchPermissionMode | null;
  readonly permissionModeSource: EffectiveRuntimePermissionModeSource;
  readonly policy: DispatchLifecycleView["policy"] | null;
  /** Admission time of the current attempt; null when the folded group predates the field. */
  readonly admittedAt: string | null;
  /** Latest cancel request on the current attempt; null when none was recorded. */
  readonly cancelRequestedAt: string | null;
}

/** Display and consent consume this receipt, including pending cuts, rather than session/OS guesses. */
export function dispatchLifecycleSummary(read: DispatchLifecycleRead): DispatchLifecycleSummary {
  const view = read.status === "ready" ? read.rows[0] : undefined,
    attempt = view?.attempt,
    outcome = attempt?.outcome ?? null,
    position = view && attempt ? view.groupDispatchIds.indexOf(attempt.dispatchId) : -1,
    permissions = dispatchPermissionEvidence({
      launchedPermissionMode: attempt?.effectivePermissionMode,
      requestedPermissionMode: attempt?.requestedPermissionMode,
      permissionModeSource: attempt?.permissionModeSource,
    });
  return {
    status: read.status,
    watermark: read.watermark,
    sourceRevision: read.sourceRevision,
    dispatchId: attempt?.dispatchId ?? null,
    groupPhase: view?.groupPhase ?? null,
    attemptPhase: attempt?.phase ?? null,
    outcome,
    nextDispatchId: view && position >= 0 ? (view.groupDispatchIds[position + 1] ?? null) : null,
    displayStatus:
      view?.groupPhase === "waiting_backoff"
        ? "unknown"
        : view?.ruling !== null && view?.ruling !== undefined
          ? "blocked"
          : outcome === "stopped" && view?.delivery.status === "registered"
            ? "succeeded"
            : (outcome ?? (view?.policy.processAlive ? "running" : "unknown")),
    ...permissions,
    policy: view?.policy ?? null,
    admittedAt: attempt?.admittedAt ?? null,
    cancelRequestedAt: attempt?.cancelRequestedAt ?? null,
  };
}

/** Pending projections and nonterminal groups keep execution work in flight. */
export function dispatchLifecycleHasPendingWork(reads: readonly DispatchLifecycleRead[]): boolean {
  return reads.some(
    (read) =>
      read.status === "pending" || read.rows.length === 0 || read.rows.some(({ policy }) => !policy.groupSettled),
  );
}

/** True when an attempt ended physically (`exited` or `proven_stopped`) while still lacking terminal outcome. */
export function isDispatchAttemptExitedUnsettled(view: DispatchLifecycleView): boolean {
  return (
    view.attempt.outcome === null && (view.attempt.process === "exited" || view.attempt.stopProof === "proven_stopped")
  );
}

/** True when a dispatch lifecycle group holds an in-flight or unsettled runtime attempt that prevents cold storage freeze. */
export function dispatchBlocksColdMigration(view: DispatchLifecycleView): boolean {
  return (
    !view.policy.attemptSettled ||
    view.policy.capacity !== "released" ||
    (!view.policy.canResolveRuling && !view.policy.fallbackPending)
  );
}

/** True when the dispatch attempt closed with canonical cancellation outcome. */
export function isDispatchAttemptCancelled(view: DispatchLifecycleView): boolean {
  return view.attempt.outcome === "cancelled";
}

type DispatchAttemptFallbackState = NonNullable<
  Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_outcome_observed" }>["payload"]["attempt"]
>["fallbackState"];

/** True when a settled dispatch group ended in failure or exhausted fallback (excluding succeeded, cancelled, and stopped). */
export function isSettledDispatchFailure(
  view: DispatchLifecycleView,
  attempt?: { readonly fallbackState?: DispatchAttemptFallbackState } | null,
): boolean {
  return (
    view.policy.groupSettled &&
    (view.attempt.outcome === "failed" ||
      (view.attempt.outcome === "unknown" && attempt?.fallbackState === "exhausted"))
  );
}

/** True when a durable terminal payload closes a waiting_backoff fallback group as exhausted. */
export function isExhaustedDispatchTerminal(
  terminal?: {
    readonly payload?: { readonly attempt?: { readonly fallbackState?: DispatchAttemptFallbackState } };
  } | null,
): boolean {
  return terminal?.payload?.attempt?.fallbackState === "exhausted";
}

/** Returns the earliest retry timestamp when a fallback disposition scheduled a continuation, else null. */
export function scheduledFallbackNotBefore(
  disposition?: {
    readonly fallbackState?: DispatchAttemptFallbackState;
    readonly fallbackSchedule?: { readonly notBeforeAt: string };
  } | null,
  fallbackAt = "",
): string | null {
  return disposition?.fallbackState === "scheduled" ? (disposition.fallbackSchedule?.notBeforeAt ?? fallbackAt) : null;
}
