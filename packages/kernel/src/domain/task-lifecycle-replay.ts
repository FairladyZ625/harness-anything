import { createTaskEvent } from "./task-lifecycle-event.ts";
import { reviewReverifyRoute } from "./review-reverify.ts";
import { arrangeExecution, clearExecutionArrangement } from "./task-execution-arrangement.ts";
import { replayGateRunChange } from "./gate-run-publication.ts";
import { executionAnnotationKinds, isNativeExecution, submissionDigest, submissionId } from "./execution.ts";
import type { ExecutionAnnotationKind, ExecutionAnnotationV1, ExecutionV1, LeaseV1 } from "./execution.ts";
import { reviewDigest } from "./review.ts";
import {
  currentTaskForWrite,
  effectiveTaskOwner,
  type ActorAxes,
  type ContractValidationIssue,
  type TaskV2,
} from "./task.ts";
import { validateTaskGraph } from "./task-graph.ts";
import { isNonEmptyString, sameActorIdentity } from "./write-chain.contract.ts";
import type { WriteSource } from "./write-chain.contract.ts";
import { stableStringify } from "../integrity/stable-hash.ts";
import { TaskLifecycleContractError, supersededTaskState, validateTaskEvent } from "./task-lifecycle-event.ts";
import type {
  ExecutionAnnotatedEvent,
  ExecutionExecutorDeclaredEvent,
  ExecutionStewardshipTransferredEvent,
  ExecutionWipCheckpointedEvent,
  TaskEventV1,
} from "./task-lifecycle-event.ts";
import type { TaskBootstrapEventV1 } from "./task-bootstrap-event.ts";
import type { MigrationImportEventV1 } from "./migration-import-event.ts";
import { isSameExecution, isSamePerson } from "./actor-domain-services.ts";
import { completionGateIds } from "./closeout-readiness.ts";
import { gateAppliesToSubmission } from "./completion-contract.ts";
import { settleGateRun, replaceGateRun } from "./gate-run.ts";
import type {
  ProofFor,
  ReviewProof,
  TaskLifecycleCommand,
  TaskLifecycleSnapshot,
  TransitionResult,
} from "./task-lifecycle-contract-internal-types.ts";
import { validateTaskLifecycleCommandEnvelope } from "./task-lifecycle-contract-commands.ts";
import {
  errorCode,
  emptyTaskLifecycleSnapshot,
  execution,
  executionExecutorDeclarationCandidates,
  lifecycleContractIssue,
  replaceExecution,
} from "./task-lifecycle-contract-support.ts";
import { TASK_LIFECYCLE_TRANSITIONS } from "./task-lifecycle-transitions.ts";
import { domainStatuses, explainStatusTransition } from "./lifecycle-status.ts";

// Transition application plus event replay and executor-declaration repair.
/** The no-match rejection names where the aggregate stands and where the status graph allows it to
 * go, so a rejected move reports its exit options instead of a bare command type. */
function noTransitionAccepts(command: TaskLifecycleCommand, snapshot: TaskLifecycleSnapshot): ContractValidationIssue {
  const current = snapshot.task?.status;
  if (current === undefined)
    return lifecycleContractIssue(
      "invalid_transition",
      `no lifecycle transition accepts ${command.type} without an existing task`,
    );
  const reachable = domainStatuses.filter((to) => to !== current && explainStatusTransition(current, to).allowed);
  return lifecycleContractIssue(
    "invalid_transition",
    `no lifecycle transition accepts ${command.type} from status ${current}; statuses reachable from ` +
      `${current}: ${reachable.join(", ") || "none"}`,
  );
}
export function validateTransition<C extends TaskLifecycleCommand>(
  snapshot: TaskLifecycleSnapshot,
  command: C,
  proof: ProofFor<C>,
): readonly ContractValidationIssue[] {
  const envelopeIssues = validateTaskLifecycleCommandEnvelope(command);
  if (envelopeIssues.length) return envelopeIssues;
  const transition = TASK_LIFECYCLE_TRANSITIONS.find((value) => value.matches(command, snapshot));
  return transition ? transition.validate(snapshot, command, proof) : [noTransitionAccepts(command, snapshot)];
}
export function applyTransition<C extends TaskLifecycleCommand>(
  snapshot: TaskLifecycleSnapshot,
  command: C,
  proof: ProofFor<C>,
): TransitionResult {
  const normalized = validateTaskLifecycleCommandEnvelope(command);
  if (normalized.length) throw new TaskLifecycleContractError("invalid_schema", normalized);
  const transition = TASK_LIFECYCLE_TRANSITIONS.find((value) => value.matches(command, snapshot));
  if (!transition) throw new TaskLifecycleContractError("invalid_transition", [noTransitionAccepts(command, snapshot)]);
  const issues = transition.validate(snapshot, command, proof);
  if (issues.length) throw new TaskLifecycleContractError(errorCode(issues), issues);
  const result = transition.reduce(snapshot, command, proof);
  assertAtomic(snapshot, command, result, proof);
  return result;
}
function assertAtomic<C extends TaskLifecycleCommand>(
  snapshot: TaskLifecycleSnapshot,
  command: C,
  result: TransitionResult,
  proof: ProofFor<C>,
): void {
  const graphIssues = validateTaskGraph(result.snapshot.task?.graph ?? snapshot.task?.graph),
    changed =
      "executionId" in command
        ? result.snapshot.executions.find((value) => value.executionId === command.executionId)
        : undefined;
  if (graphIssues.length) throw new TaskLifecycleContractError("invalid_graph", graphIssues);
  if (
    command.type === "TransitionTask" &&
    (result.event.type !== "task_transitioned" ||
      result.snapshot.task?.status !== command.status ||
      result.snapshot.lease !== snapshot.lease)
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_status_transition_atomicity",
        "block, unblock, cancel, and reinstate must land the requested status without touching the lease",
      ),
    ]);
  if (
    command.type === "SubmitExecution" &&
    command.amend !== true &&
    (result.snapshot.task?.status !==
      (command.submission.completionContract.closeoutGates.review ? "in_review" : "submitted") ||
      result.snapshot.task.currentNode !== "review" ||
      result.snapshot.lease !== null ||
      changed?.state !== "submitted" ||
      result.event.type !== "execution_submitted")
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_submit_atomicity",
        "submit must finalize Execution, release lease, and enter the frozen review phase atomically",
      ),
    ]);
  if (command.type === "SubmitExecution" && command.amend === true) {
    const previous = execution(snapshot, command.executionId);
    if (
      !previous?.submission ||
      !sameReplayTask(result.snapshot.task, snapshot.task ? clearExecutionArrangement(snapshot.task) : null) ||
      result.snapshot.lease !== null ||
      changed?.state !== "submitted" ||
      changed.submittedAt !== command.occurredAt ||
      stableStringify(changed.submission) !== stableStringify(command.submission) ||
      result.event.type !== "execution_submitted" ||
      result.event.payload.edge !== undefined ||
      result.event.payload.supersedesSubmissionId !== submissionId(previous.submission)
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue(
          "invalid_submit_amendment_atomicity",
          "amend must replace only the current submission and preserve the unleased review state",
        ),
      ]);
  }
  if (command.type === "RecordReview") {
    const reviewFindings = command.findings ?? [],
      reviewResolutions = command.resolutions ?? [],
      hasStructuredReview = command.findings !== undefined || command.resolutions !== undefined,
      priorReviews = snapshot.reviews.filter((review) => review.iteration < command.iteration),
      priorIteration = priorReviews.length ? Math.max(...priorReviews.map((review) => review.iteration)) : -1,
      priorIds = new Set(
        priorReviews.filter((review) => review.iteration === priorIteration).map((review) => review.reviewId),
      ),
      rebutted = (snapshot.reviewResponses ?? []).filter(
        (response) => response.disposition === "rebut" && priorIds.has(response.reviewId),
      ),
      upheld = rebutted.some(
        (response) =>
          !reviewResolutions.some(
            (resolution) =>
              resolution.reviewId === response.reviewId &&
              resolution.findingId === response.findingId &&
              resolution.resolution === "withdrawn",
          ),
      ),
      newBlocking = reviewFindings.some(
        (finding) =>
          finding.blocking &&
          !reviewResolutions.some(
            (resolution) =>
              resolution.reviewId === command.reviewId &&
              resolution.findingId === finding.findingId &&
              resolution.resolution === "withdrawn",
          ),
      );
    const reopen =
        command.verdict === "changes_requested" &&
        (!hasStructuredReview || (!upheld && newBlocking)) &&
        snapshot.executions.filter((value) => value.state === "changes_requested").length <
          (proof as ReviewProof).reworkBudget,
      reopened =
        result.event.type === "review_recorded" &&
        result.snapshot.task?.status === "active" &&
        result.snapshot.task.currentNode === "implementation" &&
        result.snapshot.task.iteration === (snapshot.task?.iteration ?? -1) + 1 &&
        changed?.state === "changes_requested" &&
        changed.closedAt === command.occurredAt &&
        result.snapshot.lease === null &&
        result.event.payload.edge !== undefined;
    if (
      (reopen && !reopened) ||
      (!reopen &&
        (result.event.type !== "review_recorded" ||
          !sameReplayTask(
            result.snapshot.task,
            command.verdict === "approved" && snapshot.task ? clearExecutionArrangement(snapshot.task) : snapshot.task,
          ) ||
          changed !== execution(snapshot, command.executionId) ||
          result.snapshot.lease !== snapshot.lease ||
          result.event.payload.edge !== undefined))
    )
      throw new TaskLifecycleContractError("invalid_graph", [
        lifecycleContractIssue(
          "invalid_return_atomicity",
          reopen
            ? "a changes_requested verdict below the rework budget must reopen the implementation iteration atomically"
            : "a verdict that does not reopen rework must record its review and leave the cut untouched",
        ),
      ]);
  }
  if (command.type === "RespondReview") {
    const responses = result.event.type === "task_review_responded" ? result.event.payload.responses : [],
      current = execution(snapshot, command.executionId),
      expected = [...(snapshot.reviewResponses ?? []), ...responses];
    if (
      result.event.type !== "task_review_responded" ||
      !current ||
      stableStringify(result.event.payload.execution) !== stableStringify(current) ||
      result.snapshot.task !== snapshot.task ||
      result.snapshot.lease !== snapshot.lease ||
      stableStringify(result.snapshot.reviewResponses ?? []) !== stableStringify(expected)
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue(
          "invalid_response_atomicity",
          "review responses must append to the active execution atomically",
        ),
      ]);
  }
}
export function compileExecutionExecutorDeclaration(input: {
  readonly snapshot: TaskLifecycleSnapshot;
  readonly taskId: string;
  readonly executionId: string;
  readonly actor: ActorAxes;
  readonly executor: NonNullable<ActorAxes["executor"]>;
  /** The task whose dispatch supplied the agent; absent when the owner declared out-of-ledger work. */
  readonly dispatchTaskId?: string;
  readonly source: WriteSource;
  readonly reason: string;
  readonly opId: string;
  readonly eventId: string;
  readonly workspaceRevision: number;
  readonly occurredAt: string;
}): {
  readonly event: ExecutionExecutorDeclaredEvent;
  readonly snapshot: TaskLifecycleSnapshot;
} {
  const task = input.snapshot.task,
    current = execution(input.snapshot, input.executionId),
    eligible = executionExecutorDeclarationCandidates(input.snapshot, input.taskId, input.actor).some(
      (value) => value.executionId === input.executionId,
    );
  if (
    !task ||
    !current ||
    !eligible ||
    input.executor.kind !== "agent" ||
    !isNonEmptyString(input.executor.id) ||
    (input.dispatchTaskId !== undefined && !isNonEmptyString(input.dispatchTaskId)) ||
    !isNonEmptyString(input.reason) ||
    input.workspaceRevision <= input.snapshot.revision
  )
    throw new TaskLifecycleContractError("invalid_proof", [
      lifecycleContractIssue(
        "invalid_executor_declaration",
        "executor declaration requires the execution's own principal to declare an agent for a submitted " +
          "Execution at the review node that originally declared no executor; unblock a blocked task before retrying",
      ),
    ]);
  // The repair preserves the adjudication corridor: a `submitted` cut awaiting review
  // stays submitted; only pre-2026-09-19 history normalized an active-at-review task to
  // in_review, which the replay invariant below still accepts.
  const nextTask = { ...task },
    nextExecution: ExecutionV1 = {
      ...current,
      actor: { principal: input.actor.principal, executor: input.executor },
    },
    event: ExecutionExecutorDeclaredEvent = createTaskEvent(input, "execution_executor_declared", {
      task: nextTask,
      execution: nextExecution,
      previousActor: current.actor,
      ...(input.dispatchTaskId === undefined ? {} : { dispatchTaskId: input.dispatchTaskId }),
      reason: input.reason,
    });
  return { event, snapshot: reduceTaskEvent(input.snapshot, event) };
}
/**
 * Append-only Execution annotation. Any iteration may be annotated: the event carries the full
 * Execution so replay can verify the note was appended and nothing prior was rewritten.
 */
export function compileExecutionAnnotation(input: {
  readonly snapshot: TaskLifecycleSnapshot;
  readonly taskId: string;
  readonly executionId: string;
  readonly actor: ActorAxes;
  readonly source: WriteSource;
  readonly kind: ExecutionAnnotationKind;
  readonly note: string;
  readonly opId: string;
  readonly eventId: string;
  readonly workspaceRevision: number;
  readonly occurredAt: string;
}): {
  readonly event: ExecutionAnnotatedEvent;
  readonly snapshot: TaskLifecycleSnapshot;
} {
  const task = input.snapshot.task,
    current = input.snapshot.executions.find(
      (value): value is ExecutionV1 => isNativeExecution(value) && value.executionId === input.executionId,
    );
  if (
    !task ||
    task.taskId !== input.taskId ||
    !current ||
    current.taskId !== input.taskId ||
    !executionAnnotationKinds.includes(input.kind) ||
    !isNonEmptyString(input.note) ||
    input.workspaceRevision <= input.snapshot.revision
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_transition",
        "execution annotation requires an existing Execution of this task and a non-empty correction or " +
          "superseded-by note",
      ),
    ]);
  const annotation: ExecutionAnnotationV1 = {
      kind: input.kind,
      note: input.note,
      actor: input.actor,
      annotatedAt: input.occurredAt,
    },
    nextExecution: ExecutionV1 = {
      ...current,
      annotations: [...(current.annotations ?? []), annotation],
    },
    event: ExecutionAnnotatedEvent = createTaskEvent(input, "execution_annotated", {
      task,
      execution: nextExecution,
      annotation,
    });
  return { event, snapshot: reduceTaskEvent(input.snapshot, event) };
}
export function compileExecutionStewardshipTransferred(
  meta: {
    readonly eventId: string;
    readonly workspaceRevision: number;
    readonly opId: string;
    readonly taskId: string;
    readonly actor: ActorAxes;
    readonly source: WriteSource;
    readonly occurredAt: string;
  },
  payload: Omit<ExecutionStewardshipTransferredEvent["payload"], "documentClaims">,
): ExecutionStewardshipTransferredEvent {
  return createTaskEvent<ExecutionStewardshipTransferredEvent>(meta, "execution_stewardship_transferred", payload);
}
export function compileExecutionWipCheckpointed(
  meta: {
    readonly eventId: string;
    readonly workspaceRevision: number;
    readonly opId: string;
    readonly taskId: string;
    readonly actor: ActorAxes;
    readonly source: WriteSource;
    readonly occurredAt: string;
  },
  payload: Omit<ExecutionWipCheckpointedEvent["payload"], "documentClaims">,
): ExecutionWipCheckpointedEvent {
  return createTaskEvent<ExecutionWipCheckpointedEvent>(meta, "execution_wip_checkpointed", payload);
}
/** Initialize from an already admitted canonical seed, without manufacturing a task event. */
export function initializeTaskLifecycleSnapshot(
  event: TaskBootstrapEventV1 | MigrationImportEventV1,
): TaskLifecycleSnapshot {
  return reduceTaskEvent(emptyTaskLifecycleSnapshot(), event);
}

export function reduceTaskEvent(
  snapshot: TaskLifecycleSnapshot,
  event: TaskEventV1 | TaskBootstrapEventV1 | MigrationImportEventV1,
): TaskLifecycleSnapshot {
  if (event.schema !== "task-event/v1") {
    const task =
      event.schema === "task-bootstrap-event/v1"
        ? event.payload.task
        : event.payload.entity.kind === "task"
          ? event.payload.entity.task
          : null;
    if (
      task === null ||
      snapshot.task !== null ||
      event.workspaceRevision <= snapshot.revision ||
      (event.schema === "task-bootstrap-event/v1" && event.taskId !== task.taskId)
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_transition", "event revision or aggregate identity is not replayable"),
      ]);
    return { ...snapshot, revision: event.workspaceRevision, task: currentTaskForWrite(task) };
  }
  const issues = validateTaskEvent(event);
  if (issues.length) throw new TaskLifecycleContractError("invalid_schema", issues);
  if (
    event.workspaceRevision <= snapshot.revision ||
    (event.type === "task_created" ? snapshot.task !== null : snapshot.task?.taskId !== event.taskId)
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue("invalid_transition", "event revision or aggregate identity is not replayable"),
    ]);
  // A gate write was admitted while the task still read submitted/in_review. The supersede
  // transition now presents that task as terminal, so replay the gate history against the task
  // the event recorded and restore the terminal state afterwards. Without this, a real ledger
  // that received gate writes after a supersede can no longer cold-rebuild.
  if (event.type === "gate_run_changed") {
    const task = snapshot.task,
      supersededReplay =
        task?.status === "cancelled" &&
        task.supersededBy !== null &&
        task.supersededBy !== undefined &&
        event.payload.task.supersededBy === task.supersededBy;
    if (!supersededReplay) return replayGateRunChange(snapshot, event);
    const replayed = replayGateRunChange({ ...snapshot, task: event.payload.task }, event);
    return { ...replayed, task };
  }
  let next: TaskLifecycleSnapshot;
  if (event.type === "task_created")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
    };
  else if (event.type === "execution_started")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: snapshot.executions.some((value) => value.executionId === event.payload.execution.executionId)
        ? replaceExecution(snapshot.executions, event.payload.execution)
        : [...snapshot.executions, event.payload.execution],
      lease: event.payload.lease,
    };
  else if (event.type === "execution_stewardship_transferred")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      lease: event.payload.lease,
    };
  else if (event.type === "execution_wip_checkpointed")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
    };
  else if (event.type === "lease_renewed")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      lease: event.payload.lease,
    };
  else if (event.type === "execution_submitted")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      edgesTaken: event.payload.edge ? [...snapshot.edgesTaken, event.payload.edge] : snapshot.edgesTaken,
      lease: null,
    };
  else if (event.type === "submission_forwarded")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      // The forward order is the owner's own record: closeoutReadiness re-arms a lifted review
      // gate from this entry, never from the in_review position other paths may occupy.
      forwardedCuts: [
        ...(snapshot.forwardedCuts ?? []),
        {
          executionId: event.payload.execution.executionId,
          iteration: event.payload.execution.iteration,
        },
      ],
    };
  else if (event.type === "submission_returned" || event.type === "task_completion_generation_retired")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      lease: null,
    };
  else if (event.type === "execution_executor_declared")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
    };
  else if (event.type === "execution_annotated")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
    };
  else if (event.type === "review_recorded")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      reviews: [...snapshot.reviews, event.payload.review],
      edgesTaken: event.payload.edge ? [...snapshot.edgesTaken, event.payload.edge] : snapshot.edgesTaken,
      lease: null,
    };
  else if (event.type === "task_review_responded")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      reviewResponses: [...(snapshot.reviewResponses ?? []), ...event.payload.responses],
    };
  else if (event.type === "review_consent_recorded" || event.type === "review_consent_overridden")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      consents: [...snapshot.consents, event.payload.consent],
      ...(event.type === "review_consent_overridden"
        ? { reviewDispositions: [...(snapshot.reviewDispositions ?? []), event.payload.disposition] }
        : {}),
    };
  // Retired 2026-10-21: accepted code/doc events stay replayable but change no state. Their witness
  // is not read by any current gate, and the task/execution carriers they still pin are unchanged.
  else if (event.type === "code_doc_reconciled" || event.type === "code_doc_repointed")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
    };
  else if (event.type === "completion_gate_verified")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      gateWitnesses: [...snapshot.gateWitnesses, event.payload.witness],
      executions: replaceExecution(snapshot.executions, event.payload.execution),
    };
  else if (event.type === "lease_released")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      executions: replaceExecution(snapshot.executions, event.payload.execution),
      lease: null,
    };
  else if (event.type === "task_superseded")
    // The supersede transition owns the terminal status. Deriving it here as well as in the writer
    // makes a projection rebuild normalize historical events that recorded archived+active.
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: supersededTaskState(event.payload.task, event.payload.task.supersededBy ?? null),
    };
  else if (event.type !== "task_completed")
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
    };
  else
    next = {
      ...snapshot,
      revision: event.workspaceRevision,
      task: event.payload.task,
      ...(event.payload.execution
        ? { executions: replaceExecution(snapshot.executions, event.payload.execution) }
        : {}),
      ...(event.payload.siblingResolution ? { siblingResolution: event.payload.siblingResolution } : {}),
      ...(event.payload.externalResolution ? { externalResolution: event.payload.externalResolution } : {}),
      lease: null,
    };
  assertReplay(snapshot, event, next);
  // A superseded package is terminal. Historical events after a supersede can still carry the
  // same supersededBy beside a non-terminal status (a legacy transition/retirement/migration);
  // normalize them so a rebuilt projection never shows archived+active. This runs after the
  // event-specific replay check, which compares the recorded historical task, not this normalized
  // terminal view.
  if (next.task?.supersededBy !== undefined && next.task.supersededBy !== null && next.task.status !== "cancelled")
    next = { ...next, task: supersededTaskState(next.task, next.task.supersededBy) };
  return next;
}
function sameReleasedLease(current: LeaseV1, released: LeaseV1): boolean {
  if (stableStringify(released) === stableStringify(current)) return true;
  // `orphaned` is derived from the wall clock by the live projection; canonical
  // replay still sees the same stored lease as `held`. Normalize only that
  // derived phase while preserving every field that identifies the lease CAS.
  return (
    current.phase === "held" &&
    released.phase === "orphaned" &&
    stableStringify({ ...released, phase: "held" }) === stableStringify(current)
  );
}
function sameReplayTask(current: TaskLifecycleSnapshot["task"], recorded: TaskLifecycleSnapshot["task"]): boolean {
  if (!current || !recorded) return current === recorded;
  // A superseded Task is terminal by contract. Historical writes after a supersede still recorded
  // the live status they saw, so compare both sides through the same terminal transition instead
  // of rejecting history the old writer legitimately accepted.
  const normalize = (task: NonNullable<TaskLifecycleSnapshot["task"]>) =>
    task.supersededBy ? supersededTaskState(task, task.supersededBy) : task;
  return (
    stableStringify(currentTaskForWrite(normalize(current))) ===
    stableStringify(currentTaskForWrite(normalize(recorded)))
  );
}
function assertReplay(snapshot: TaskLifecycleSnapshot, event: TaskEventV1, next: TaskLifecycleSnapshot): void {
  // Replay checks compare the state the historical writer saw. When this task is already terminal
  // through a supersede, use the task recorded on the event (same replacement lineage) but keep the
  // pre-event iteration: review-return checks still need the iteration this event advances from.
  const recorded = (event.payload as { readonly task?: TaskV2 }).task,
    preEventTask = snapshot.task,
    supersededLineageReplay =
      preEventTask?.supersededBy !== undefined &&
      preEventTask.supersededBy !== null &&
      recorded !== undefined &&
      recorded.supersededBy === preEventTask.supersededBy;
  if (preEventTask && recorded && supersededLineageReplay)
    snapshot = { ...snapshot, task: { ...recorded, iteration: preEventTask.iteration } };
  if (event.type === "code_doc_reconciled" || event.type === "code_doc_repointed") {
    // The retired envelope must still name its own task and execution; it owns no other state.
    if (event.payload.execution.taskId !== event.taskId || event.payload.task.taskId !== event.taskId)
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_transition", "replayed code-doc history names another task"),
      ]);
  }
  if (event.type === "execution_submitted") {
    const supersedes = event.payload.supersedesSubmissionId;
    if (supersedes === undefined) {
      // The event owns its status: review-required cuts enter in_review automatically; cuts
      // without review and historical owner-forwarded submissions retain submitted on replay.
      if (
        !["submitted", "in_review"].includes(event.payload.task.status) ||
        event.payload.task.currentNode !== "review" ||
        event.payload.execution.state !== "submitted" ||
        event.payload.edge?.on !== "submitted" ||
        next.lease !== null
      )
        throw new TaskLifecycleContractError("invalid_transition", [
          lifecycleContractIssue("invalid_submit_atomicity", "replayed submit is incomplete"),
        ]);
    } else {
      const current = execution(snapshot, event.payload.execution.executionId),
        expected = current
          ? {
              ...current,
              state: "submitted" as const,
              submittedAt: event.occurredAt,
              submission: event.payload.execution.submission,
              ...(!isSameExecution(current.actor, event.actor) ? { amendedBy: event.actor } : {}),
            }
          : null;
      if (
        !current?.submission ||
        current.state !== "submitted" ||
        !["submitted", "in_review"].includes(String(snapshot.task?.status)) ||
        snapshot.task?.currentNode !== "review" ||
        snapshot.lease !== null ||
        !event.payload.execution.submission ||
        supersedes !== submissionId(current.submission) ||
        submissionId(current.submission) === submissionId(event.payload.execution.submission) ||
        !sameReplayTask(event.payload.task, snapshot.task ? clearExecutionArrangement(snapshot.task) : null) ||
        stableStringify(event.payload.execution) !== stableStringify(expected) ||
        (!isSameExecution(current.actor, event.actor) &&
          !isSamePerson(effectiveTaskOwner(snapshot.task), event.actor)) ||
        event.payload.edge !== undefined ||
        next.lease !== null
      )
        throw new TaskLifecycleContractError("invalid_transition", [
          lifecycleContractIssue("invalid_submit_amendment_atomicity", "replayed submission amendment is incomplete"),
        ]);
    }
  }
  if (event.type === "lease_released") {
    const changesStatus = event.payload.mutation.fields.includes("status"),
      expectedTask = changesStatus && snapshot.task ? { ...snapshot.task, status: "blocked" as const } : snapshot.task,
      // History: a Squad parent released its own lease while it was still only `reserving` in the
      // writer, so the reservation never reached the ledger. Replay sees no lease; the release is a no-op.
      unpublishedReservation =
        !snapshot.lease &&
        event.payload.releasedLease.phase === "reserving" &&
        event.payload.releasedLease.executionId === event.payload.execution.executionId &&
        !changesStatus;
    if (
      unpublishedReservation
        ? !sameReplayTask(event.payload.task, expectedTask) || next.lease !== null
        : !snapshot.lease ||
          !sameReleasedLease(snapshot.lease, event.payload.releasedLease) ||
          event.payload.execution.executionId !== snapshot.lease.executionId ||
          !sameReplayTask(event.payload.task, expectedTask) ||
          (changesStatus && (!snapshot.task || !explainStatusTransition(snapshot.task.status, "blocked").allowed)) ||
          next.lease !== null
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_release_atomicity", "replayed lease release is incomplete"),
      ]);
  }
  if (event.type === "execution_executor_declared") {
    const current = execution(snapshot, event.payload.execution.executionId),
      expected = current ? { ...current, actor: event.payload.execution.actor } : null,
      // History normalized every executor declaration to in_review; the current repair preserves
      // the corridor status (submitted stays submitted — the CEO gate is never skipped).
      expectedTask = snapshot.task
        ? {
            ...snapshot.task,
            status: snapshot.task.status === "active" ? ("in_review" as const) : snapshot.task.status,
          }
        : null;
    if (
      !current ||
      !sameReplayTask(event.payload.task, expectedTask) ||
      stableStringify(event.payload.previousActor) !== stableStringify(current.actor) ||
      stableStringify(event.payload.execution) !== stableStringify(expected) ||
      current.actor.executor !== null ||
      event.payload.execution.actor.executor === null ||
      !isSamePerson(current.actor, event.actor) ||
      !isSamePerson(event.payload.execution.actor, event.actor) ||
      !["active", "submitted", "in_review"].includes(String(snapshot.task?.status)) ||
      snapshot.task?.currentNode !== "review" ||
      snapshot.lease !== null ||
      current.state !== "submitted" ||
      !current.submission
    )
      throw new TaskLifecycleContractError("invalid_proof", [
        lifecycleContractIssue(
          "invalid_executor_declaration",
          "replayed executor declaration is not a same-principal repair of a submitted execution at review",
        ),
      ]);
  }
  if (event.type === "execution_annotated") {
    const current = snapshot.executions.find(
        (value): value is ExecutionV1 =>
          isNativeExecution(value) && value.executionId === event.payload.execution.executionId,
      ),
      expected = current
        ? {
            ...current,
            annotations: [...(current.annotations ?? []), event.payload.annotation],
          }
        : null;
    if (
      !current ||
      !sameReplayTask(event.payload.task, snapshot.task) ||
      stableStringify(event.payload.execution) !== stableStringify(expected) ||
      event.payload.annotation.annotatedAt !== event.occurredAt ||
      stableStringify(event.payload.annotation.actor) !== stableStringify(event.actor)
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue(
          "invalid_transition",
          "replayed execution annotation must append exactly one envelope-pinned note to an existing Execution",
        ),
      ]);
  }
  if (
    event.type === "review_recorded" &&
    snapshot.reviews.some((value) => value.reviewId === event.payload.review.reviewId)
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue("invalid_transition", "replayed append-only Review reused an existing review id"),
    ]);
  if (event.type === "task_review_responded") {
    const current = execution(snapshot, event.payload.execution.executionId),
      existing = snapshot.reviewResponses ?? [],
      keys = new Set(existing.map((response) => `${response.reviewId}\0${response.findingId}`));
    if (
      !current ||
      current.state !== "active" ||
      !sameReplayTask(event.payload.task, snapshot.task) ||
      stableStringify(event.payload.execution) !== stableStringify(current) ||
      event.payload.responses.some((response) => {
        const key = `${response.reviewId}\0${response.findingId}`;
        if (keys.has(key)) return true;
        keys.add(key);
        const review = snapshot.reviews.find((candidate) => candidate.reviewId === response.reviewId),
          finding = review?.findings?.find((candidate) => candidate.findingId === response.findingId);
        return review?.verdict !== "changes_requested" || finding?.blocking !== true;
      })
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_response", "replayed review response must target a new blocking finding"),
      ]);
  }
  if (event.type === "review_recorded" && event.payload.review.verdict === "changes_requested") {
    // History: the verdict itself returned the task (edge taken, execution closed, iteration+1).
    // Current: the verdict reports to the owner; the cut stays at the review gate unchanged.
    const historicalReturn =
        event.payload.edge?.on === "changes_requested" &&
        event.payload.execution.state === "changes_requested" &&
        event.payload.task.status === "active" &&
        event.payload.task.currentNode === "implementation" &&
        event.payload.task.iteration === (snapshot.task?.iteration ?? -1) + 1,
      staysAtGate =
        event.payload.edge === undefined &&
        event.payload.execution.state === "submitted" &&
        event.payload.task.status === "in_review" &&
        event.payload.task.currentNode === "review" &&
        event.payload.task.iteration === snapshot.task?.iteration &&
        sameReplayTask(event.payload.task, snapshot.task) &&
        stableStringify(event.payload.execution) ===
          stableStringify(execution(snapshot, event.payload.execution.executionId));
    if (!historicalReturn && !staysAtGate)
      throw new TaskLifecycleContractError("invalid_graph", [
        lifecycleContractIssue("invalid_return_atomicity", "replayed changes_requested is incomplete"),
      ]);
  }
  if (event.type === "submission_forwarded") {
    const current = execution(snapshot, event.payload.execution.executionId);
    if (
      !snapshot.task ||
      !["submitted", "in_review"].includes(snapshot.task.status) ||
      snapshot.task.currentNode !== "review" ||
      snapshot.lease !== null ||
      !current?.submission ||
      current.state !== "submitted" ||
      stableStringify(event.payload.execution) !== stableStringify(current) ||
      event.payload.task.status !== "in_review" ||
      event.payload.task.currentNode !== "review" ||
      event.payload.task.iteration !== snapshot.task.iteration
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_adjudication_atomicity", "replayed forward order is incomplete"),
      ]);
  }
  if (event.type === "submission_returned") {
    const current = execution(snapshot, event.payload.execution.executionId),
      expectedExecution = current
        ? { ...current, state: "changes_requested" as const, closedAt: event.occurredAt }
        : null,
      arranged = event.payload.task.executionArrangement,
      arrangedTask =
        arranged && current?.submission
          ? arrangeExecution(snapshot, {
              executionId: current.executionId,
              opId: event.opId,
              submissionDigest: submissionDigest(current.submission),
              actor: event.actor,
              source: event.source,
              reason: event.payload.reason,
              ...(arranged.agentId ? { agentId: arranged.agentId } : {}),
              ...(arranged.runtimeInstanceId ? { runtimeInstanceId: arranged.runtimeInstanceId } : {}),
              ...(arranged.model ? { model: arranged.model } : {}),
            })
          : snapshot.task,
      expectedTask = arrangedTask
        ? {
            ...arrangedTask,
            status: "active" as const,
            currentNode: "implementation" as const,
            iteration: arrangedTask.iteration + 1,
          }
        : null;
    if (
      !snapshot.task ||
      !["submitted", "in_review"].includes(snapshot.task.status) ||
      snapshot.task.currentNode !== "review" ||
      snapshot.lease !== null ||
      !current?.submission ||
      current.state !== "submitted" ||
      stableStringify(event.payload.execution) !== stableStringify(expectedExecution) ||
      !sameReplayTask(event.payload.task, expectedTask) ||
      (event.payload.reviewId !== undefined &&
        !snapshot.reviews.some(
          (value) => value.reviewId === event.payload.reviewId && value.executionId === current.executionId,
        ))
    )
      throw new TaskLifecycleContractError("invalid_transition", [
        lifecycleContractIssue("invalid_adjudication_atomicity", "replayed return order is incomplete"),
      ]);
  }
  if (
    (event.type === "review_consent_recorded" || event.type === "review_consent_overridden") &&
    (event.payload.consent.reviewDigest !== reviewDigest(event.payload.review) ||
      event.payload.consent.contentDigest !== event.payload.review.contentDigest ||
      !event.payload.execution.submission ||
      (event.payload.consent.submissionDigest !== undefined &&
        event.payload.consent.submissionDigest !== submissionDigest(event.payload.execution.submission)))
  )
    throw new TaskLifecycleContractError("invalid_proof", [
      lifecycleContractIssue("invalid_proof", "replayed consent is not content pinned"),
    ]);
  // dec_BEFCF7D0484E901F187C2C8EC6 CH2: the one cross-submission disposition is the owner-verify
  // citation of the previous round, admitted by the same kernel reverify route the write used.
  const ownerVerifiedIds =
    event.type === "review_consent_overridden"
      ? (() => {
          const route = reviewReverifyRoute({
            reviews: snapshot.reviews,
            reviewResponses: snapshot.reviewResponses,
            execution: event.payload.execution,
          });
          return route.kind === "owner-verify" ? new Set(route.reviews.map((review) => review.reviewId)) : new Set();
        })()
      : new Set();
  if (
    event.type === "review_consent_overridden" &&
    event.payload.disposition.disposedReviewIds.some(
      (reviewId) =>
        !(reviewId === event.payload.consent.reviewId && ownerVerifiedIds.has(reviewId)) &&
        !snapshot.reviews.some(
          (review) =>
            review.reviewId === reviewId &&
            review.executionId === event.payload.execution.executionId &&
            review.iteration === event.payload.execution.iteration &&
            review.submissionDigest === event.payload.disposition.submissionDigest &&
            // This admits the historical approved + unclassified-finding shape that was writable
            // before per-finding review disposition was removed. Current writes only dispose
            // changes_requested reviews.
            (review.verdict === "changes_requested" ||
              (review.verdict === "approved" &&
                (review.findings ?? []).some((finding) => finding.category === undefined))),
        ),
    )
  )
    throw new TaskLifecycleContractError("invalid_proof", [
      lifecycleContractIssue(
        "invalid_proof",
        "replayed review disposition is not bound to a review admitted by the historical disposition shape",
      ),
    ]);
  if (
    event.type === "review_consent_overridden" &&
    event.payload.disposition.findingRuling !== undefined &&
    (() => {
      const { findingRuling } = event.payload.disposition,
        finding = event.payload.review.findings?.find((value) => value.findingId === findingRuling.findingId);
      return (
        event.payload.review.verdict !== "approved" ||
        event.payload.review.reviewId !== findingRuling.reviewId ||
        event.payload.review.executionId !== event.payload.execution.executionId ||
        event.payload.review.iteration !== event.payload.execution.iteration ||
        event.payload.review.submissionDigest !== findingRuling.targetDigest ||
        event.payload.disposition.submissionDigest !== findingRuling.targetDigest ||
        !snapshot.task ||
        effectiveTaskOwner(snapshot.task).principal.personId !== event.payload.disposition.actor.principal.personId ||
        finding === undefined ||
        finding.category === undefined ||
        !snapshot.reviews.some((review) => stableStringify(review) === stableStringify(event.payload.review)) ||
        (snapshot.reviewDispositions ?? []).some(
          (value) =>
            value.submissionDigest === findingRuling.targetDigest &&
            value.findingRuling?.reviewId === findingRuling.reviewId &&
            value.findingRuling.findingId === findingRuling.findingId,
        ) ||
        !event.payload.execution.submission ||
        submissionDigest(event.payload.execution.submission) !== findingRuling.targetDigest
      );
    })()
  )
    throw new TaskLifecycleContractError("invalid_proof", [
      lifecycleContractIssue(
        "invalid_proof",
        "replayed historical owner ruling must be a one-time ruling by the task owner on the current submission",
      ),
    ]);
  if (
    event.type === "completion_gate_verified" &&
    (() => {
      const submission = event.payload.execution.submission,
        requirement = submission?.completionContract.gates.find((gate) => gate.gateId === event.payload.witness.gateId);
      const previous = execution(snapshot, event.payload.execution.executionId),
        witness = event.payload.witness;
      if (!previous) return true;
      const expected =
        witness.historicalAcceptance === undefined && witness.provenance?.source === "runner"
          ? replaceGateRun(
              previous,
              settleGateRun({
                execution: previous,
                runId: witness.provenance.runId,
                claimFence: witness.provenance.claimFence!,
                actor: event.actor,
                occurredAt: event.occurredAt,
                outcome: {
                  availability: "available",
                  result: witness.result as "pass" | "fail",
                  diagnostic: witness.diagnostic,
                },
              }),
            )
          : previous;
      if (stableStringify(expected) !== stableStringify(event.payload.execution)) return true;
      if (witness.historicalAcceptance)
        return (
          !submission ||
          witness.executionId !== previous.executionId ||
          witness.iteration !== previous.iteration ||
          witness.commitSha !== submission.commitSha ||
          witness.historicalAcceptance.submissionDigest !== submissionDigest(submission)
        );
      return (
        !completionGateIds(snapshot.task?.completionGateIds ?? [], submission).includes(event.payload.witness.gateId) ||
        event.payload.witness.executionId !== event.payload.execution.executionId ||
        event.payload.witness.commitSha !== submission?.commitSha ||
        event.payload.witness.iteration !== event.payload.execution.iteration ||
        // The replayed witness must name a contract requirement that applies to this cut:
        // the same judgment the canonical write enforced.
        !submission ||
        !requirement ||
        !gateAppliesToSubmission(requirement, submission)
      );
    })()
  )
    throw new TaskLifecycleContractError("invalid_proof", [
      lifecycleContractIssue("invalid_proof", "replayed checker witness is not bound to the execution cut"),
    ]);
  if (
    event.type === "task_authority_transferred" &&
    (!snapshot.task ||
      ["done", "cancelled"].includes(snapshot.task.status) ||
      event.payload.task.taskId !== event.taskId ||
      !sameActorIdentity(event.payload.task.createdBy, snapshot.task.createdBy) ||
      !sameActorIdentity(event.payload.previousOwner, effectiveTaskOwner(snapshot.task)) ||
      !event.payload.task.effectiveOwner ||
      !sameActorIdentity(event.payload.task.effectiveOwner, event.payload.newOwner) ||
      event.payload.newOwner.executor !== null ||
      isSamePerson(event.payload.previousOwner, event.payload.newOwner))
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_transition",
        "replayed task authority transfer must preserve createdBy and update effectiveOwner for a non-terminal task",
      ),
    ]);
  if (
    event.type === "task_completed" &&
    (event.payload.siblingResolution || event.payload.externalResolution) &&
    (!snapshot.task ||
      (!supersededLineageReplay && ["done", "cancelled"].includes(snapshot.task.status)) ||
      snapshot.lease ||
      event.payload.task.taskId !== event.taskId ||
      event.payload.task.status !== "done")
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_transition",
        "replayed resolution completion requires an open task without a lease",
      ),
    ]);
  if (
    event.type === "task_authority_transferred" &&
    (!snapshot.task ||
      ["done", "cancelled"].includes(snapshot.task.status) ||
      event.payload.task.taskId !== event.taskId ||
      !sameActorIdentity(event.payload.task.createdBy, snapshot.task.createdBy) ||
      !sameActorIdentity(event.payload.previousOwner, effectiveTaskOwner(snapshot.task)) ||
      !event.payload.task.effectiveOwner ||
      !sameActorIdentity(event.payload.task.effectiveOwner, event.payload.newOwner) ||
      event.payload.newOwner.executor !== null ||
      isSamePerson(event.payload.previousOwner, event.payload.newOwner))
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_transition",
        "replayed task authority transfer must preserve createdBy and update effectiveOwner for a non-terminal task",
      ),
    ]);
  if (
    event.type === "task_completed" &&
    event.payload.execution !== undefined &&
    (event.payload.task.taskId !== event.taskId ||
      event.payload.execution.taskId !== event.taskId ||
      event.payload.task.status !== "done" ||
      event.payload.execution.state !== "accepted" ||
      next.task?.status !== "done" ||
      execution(next, event.payload.execution.executionId)?.state !== "accepted")
  )
    throw new TaskLifecycleContractError("invalid_transition", [
      lifecycleContractIssue(
        "invalid_transition",
        `replayed completion at revision ${event.workspaceRevision} (${event.opId}) ` +
          "does not preserve the accepted task and execution state",
      ),
    ]);
}
