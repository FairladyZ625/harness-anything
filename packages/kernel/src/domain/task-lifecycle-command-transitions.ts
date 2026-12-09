import { createTaskEvent } from "./task-lifecycle-event.ts";
import {
  clearExecutionArrangement,
  arrangementIssues,
  arrangeExecution,
  currentExecutionArrangement,
  executionArrangementAllows,
} from "./task-execution-arrangement.ts";
import {
  isNativeExecution,
  submissionDigest,
  submissionId,
  validExecutionDeliveryBaseline,
  validateSubmissionV1,
} from "./execution.ts";
import type { ExecutionV1, LeaseV1 } from "./execution.ts";
import { effectiveTaskOwner, taskClasses } from "./task.ts";
import { taskAmendment } from "./task-lifecycle-event.ts";
import type { ContractValidationIssue, TaskV2 } from "./task.ts";
import { validateTaskGraph } from "./task-graph.ts";
import { isNonEmptyString } from "./write-chain.contract.ts";
import { stableStringify } from "../integrity/stable-hash.ts";
import type {
  ExecutionStartedEvent,
  ExecutionSubmittedEvent,
  SubmissionReturnedEvent,
  TaskAuthorityTransferredEvent,
  TaskCreatedEvent,
  TaskMutationEvent,
} from "./task-lifecycle-event.ts";
import { isSameExecution, isSamePerson } from "./actor-domain-services.ts";
import { isSubmittedExecutionCutOpen } from "./task-bound-runtime-authority.ts";
import { validateTaskReviewResponseV1 } from "./review.ts";
import { completionContractGap } from "./completion-readiness.ts";
import { taskLeaseGuidance } from "./task-lease-guidance.ts";
import { isTaskRiskTierAssessmentNonDecreasing } from "./task-risk-tier-assessment.ts";
import { timestamp } from "./timestamp.ts";
import { explainStatusTransition, reinstateTaskTargets } from "./lifecycle-status.ts";
import type { DomainStatus } from "./lifecycle-status.ts";
import type {
  CreateReplayTaskCommand,
  CreateReplayTaskProof,
  StartExecutionCommand,
  StartExecutionProof,
  SubmitExecutionCommand,
  SubmitExecutionProof,
  TransferTaskAuthorityCommand,
  TransferTaskAuthorityProof,
  ReworkTaskCommand,
  ReworkTaskProof,
  TaskLifecycleSnapshot,
  TaskLifecycleCommand,
  Transition,
  TransitionResult,
  TransitionTaskCommand,
} from "./task-lifecycle-contract-internal-types.ts";
import {
  execution,
  lifecycleContractIssue,
  replaceExecution,
  revisionIssues,
  takeEdge,
} from "./task-lifecycle-contract-support.ts";

// Creation, execution, and aggregate-status transition definitions.
export const create: Transition = {
  actionId: "create",
  matches: (command) => command.type === "CreateReplayTask",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as CreateReplayTaskCommand,
      proof = rawProof as Partial<CreateReplayTaskProof>,
      issues = revisionIssues(snapshot, command);
    if (snapshot.task !== null)
      issues.push(lifecycleContractIssue("invalid_transition", "CreateReplayTask requires a missing aggregate"));
    if (
      !isNonEmptyString(command.taskId) ||
      !isNonEmptyString(command.title) ||
      !taskClasses.includes(command.taskClass) ||
      !Array.isArray(command.completionGateIds) ||
      (command.presetSnapshotDigest !== null && !/^sha256:[0-9a-f]{64}$/u.test(command.presetSnapshotDigest))
    )
      issues.push(lifecycleContractIssue("invalid_schema", "create command fields are invalid"));
    if (proof.taskIdUnique !== true || !proof.actorBinding || !isSameExecution(command.actor, proof.actorBinding))
      issues.push(lifecycleContractIssue("invalid_proof", "task identity and actor binding proof are required"));
    issues.push(...validateTaskGraph(command.graph));
    return issues;
  },
  reduce: (snapshot, raw) => {
    const command = raw as CreateReplayTaskCommand,
      task: TaskV2 = {
        schema: "task/v2",
        taskId: command.taskId,
        title: command.title,
        taskClass: command.taskClass,
        status: "planned",
        graph: command.graph,
        currentNode: "implementation",
        iteration: 0,
        createdBy: command.actor,
        completionGateIds: command.completionGateIds,
        presetSnapshotDigest: command.presetSnapshotDigest,
        pinned: false,
      };
    return {
      snapshot: { ...snapshot, revision: command.workspaceRevision, task },
      event: createTaskEvent<TaskCreatedEvent>(command, "task_created", { task }),
    };
  },
};
/**
 * The state-side admissibility of StartExecution: a new execution, the
 * unleased active execution of the current round (including blocked implementation),
 * or a review node stranded
 * without the submitted execution needed to proceed, or a submitted task whose
 * contract migration opened a round with no execution. An `orphaned` lease — the
 * time-aware projection's view of a held lease past its TTL — no longer gates
 * the round: the holder is gone, and the reservation CAS fences the takeover.
 * Exported so the daemon preview and this transition answer with one rule instead of two. */
export function canStartExecution(snapshot: TaskLifecycleSnapshot, executionId: string): boolean {
  const task = snapshot.task,
    rejoin = snapshot.executions.find((value) => value.executionId === executionId),
    round = snapshot.executions.find(
      (value) => isNativeExecution(value) && value.iteration === task?.iteration && value.state === "active",
    ),
    recoverableReview =
      task?.currentNode === "review" &&
      !snapshot.executions.some(
        (value) => isNativeExecution(value) && value.iteration === task.iteration && value.state === "submitted",
      ),
    unexecutedSubmission =
      task?.status === "submitted" &&
      !snapshot.executions.some((value) => isNativeExecution(value) && value.iteration === task.iteration),
    startablePhase =
      (task?.currentNode === "implementation" &&
        (["planned", "active"].includes(task.status) || (task.status === "blocked" && round !== undefined))) ||
      (["planned", "active", "in_review"].includes(task?.status ?? "") && recoverableReview) ||
      (unexecutedSubmission && ["implementation", "review"].includes(task?.currentNode ?? ""));
  return (
    Boolean(task) &&
    startablePhase &&
    currentExecutionArrangement(snapshot)?.ready !== false &&
    (snapshot.lease === null || snapshot.lease.phase === "orphaned") &&
    isNonEmptyString(executionId) &&
    rejoin === round
  );
}
/** The state-side admissibility shared by the block/unblock/cancel catalog entries. */
export function allowsTaskStatusMove(
  snapshot: TaskLifecycleSnapshot,
  target: "active" | "blocked" | "cancelled",
): boolean {
  const task = snapshot.task;
  return (
    Boolean(task) && !snapshot.lease && task!.status !== target && explainStatusTransition(task!.status, target).allowed
  );
}
export const start: Transition = {
  actionId: "start",
  matches: (command) => command.type === "StartExecution",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as StartExecutionCommand,
      proof = rawProof as Partial<StartExecutionProof>,
      issues = revisionIssues(snapshot, command),
      reservation = proof.reservation;
    if (!executionArrangementAllows(snapshot, command.actor, command.arrangementId, command.source))
      issues.push(
        lifecycleContractIssue("invalid_proof", "This execution arrangement has not handed this round to the caller"),
      );
    if (!canStartExecution(snapshot, command.executionId))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          "StartExecution requires a new execution, or the unleased active execution of the current round, " +
            "in planned or returned implementation, a review node with no current submitted execution, " +
            "or a submitted task with no execution in the current contract iteration",
        ),
      );
    if (
      !proof.actorBinding ||
      !isSameExecution(command.actor, proof.actorBinding) ||
      !reservation ||
      reservation.taskId !== command.taskId ||
      reservation.executionId !== command.executionId ||
      !timestamp(reservation.expiresAt) ||
      !Number.isInteger(reservation.ttlMs) ||
      reservation.ttlMs < 1 ||
      !Number.isInteger(reservation.version) ||
      reservation.version < 0
    )
      issues.push(lifecycleContractIssue("invalid_proof", "active reservation CAS proof is required"));
    const rejoined = snapshot.executions.find((value) => value.executionId === command.executionId),
      rejoinBaseline = rejoined !== undefined && isNativeExecution(rejoined) ? rejoined.deliveryBaseline : undefined,
      baseline = rejoinBaseline ?? proof.deliveryBaseline;
    if (!validExecutionDeliveryBaseline(baseline))
      issues.push(
        lifecycleContractIssue("invalid_proof", "a valid frozen project delivery baseline is required at start"),
      );
    else if (
      rejoinBaseline !== undefined &&
      stableStringify(rejoinBaseline) !== stableStringify(proof.deliveryBaseline)
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "execution rejoin must preserve the frozen delivery baseline"),
      );
    if (command.stackOn !== undefined && (baseline?.kind !== "commit" || baseline.stackOn?.taskId !== command.stackOn))
      issues.push(lifecycleContractIssue("invalid_proof", "stack start must freeze its declared upstream task"));
    return issues;
  },
  reduce: (snapshot, raw, rawProof) => {
    const command = raw as StartExecutionCommand,
      proof = rawProof as StartExecutionProof,
      reservation = proof.reservation,
      task = { ...(snapshot.task as TaskV2), status: "active" as const, currentNode: "implementation" as const },
      rejoin = snapshot.executions.find((value) => value.executionId === command.executionId) as
        | ExecutionV1
        | undefined,
      // The recorded executor belongs to the execution, not to the caller. A same-person rejoin
      // that arrives executor-less (e.g. the owning principal from a terminal) keeps the runtime
      // that actually executed the work; a declared executor — the real handoff — replaces it.
      execution: ExecutionV1 = rejoin
        ? {
            ...rejoin,
            actor:
              command.actor.executor === null && isSamePerson(rejoin.actor, command.actor)
                ? { ...command.actor, executor: rejoin.actor.executor }
                : command.actor,
          }
        : {
            schema: "execution/v1",
            gateRuns: [],
            executionId: command.executionId,
            taskId: command.taskId,
            nodeId: "implementation",
            iteration: task.iteration,
            state: "active",
            actor: command.actor,
            claimedAt: command.occurredAt,
            submittedAt: null,
            closedAt: null,
            submission: null,
            deliveryBaseline: proof.deliveryBaseline,
          },
      lease: LeaseV1 = {
        schema: "lease/v1",
        taskId: command.taskId,
        executionId: command.executionId,
        actor: command.actor,
        source: command.source,
        phase: "held",
        expiresAt: reservation.expiresAt,
        ttlMs: reservation.ttlMs,
        version: reservation.version,
      };
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        task,
        executions: rejoin ? replaceExecution(snapshot.executions, execution) : [...snapshot.executions, execution],
        lease,
      },
      event: createTaskEvent<ExecutionStartedEvent>(command, "execution_started", {
        task,
        execution,
        lease,
        previousHolder: reservation.previousHolder,
        leaseExpiresAt: lease.expiresAt,
        reason: reservation.reason,
      }),
    };
  },
};
function transitionTask(
  snapshot: TaskLifecycleSnapshot,
  command: TransitionTaskCommand,
  status: "planned" | "active" | "in_review" | "blocked" | "cancelled",
  extraMutationFields: readonly string[] = [],
): TransitionResult {
  const task: TaskV2 = {
      ...(snapshot.task as TaskV2),
      status,
      ...(status === "cancelled" ? { pinned: false } : {}),
    },
    reason = isNonEmptyString(command.reason) ? command.reason : `Explicit lifecycle transition to ${status}`,
    mutation = { command: "transition" as const, reason, fields: ["status", ...extraMutationFields] };
  return {
    snapshot: { ...snapshot, revision: command.workspaceRevision, task },
    event: createTaskEvent<TaskMutationEvent>(command, "task_transitioned", {
      task,
      mutation,
    }),
  };
}
export const block: Transition = {
  actionId: "transition",
  matches: (command) => command.type === "TransitionTask" && command.status === "blocked",
  validate: (snapshot, raw) => {
    const command = raw as TransitionTaskCommand,
      issues = revisionIssues(snapshot, command);
    if (snapshot.task?.currentNode !== "implementation" || !allowsTaskStatusMove(snapshot, "blocked"))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `BlockTask requires an unleased planned or active implementation task; an in_review cut must use ` +
            `ha task rework ${command.taskId} --reason <why> (consented cuts return the same way after a ` +
            `pre-merge failure) or ha task complete ${command.taskId} --consent`,
        ),
      );
    return issues;
  },
  reduce: (snapshot, raw) => transitionTask(snapshot, raw as TransitionTaskCommand, "blocked"),
};
/** The sole exit from cancelled: a compensating rollback (batch mis-cancellation recovery) to
 * planned. Writer semantics mirror cancel — audit-first, aggregate-only — while restarting the
 * workflow avoids manufacturing a coordinate that no normal execution path can reach.
 * Dispatches ahead of unblock so a cancelled→active command lands here, not on the blocked-only entry. */
export const reinstate: Transition = {
  actionId: "transition",
  matches: (command, snapshot) =>
    command.type === "TransitionTask" &&
    (reinstateTaskTargets as readonly DomainStatus[]).includes(command.status) &&
    snapshot.task?.status === "cancelled",
  validate: (snapshot, raw) => {
    const command = raw as TransitionTaskCommand,
      issues = revisionIssues(snapshot, command);
    if (
      snapshot.task?.status !== "cancelled" ||
      snapshot.lease !== null ||
      !(reinstateTaskTargets as readonly DomainStatus[]).includes(command.status) ||
      !explainStatusTransition("cancelled", command.status).allowed
    )
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          "ReinstateTask requires an unleased cancelled task moving back to planned",
        ),
      );
    if (!isNonEmptyString(command.reason))
      issues.push(lifecycleContractIssue("missing_field", "ReinstateTask requires an auditable reason"));
    return issues;
  },
  reduce: (snapshot, raw) =>
    transitionTask(
      snapshot,
      raw as TransitionTaskCommand,
      (raw as TransitionTaskCommand).status as "planned" | "active" | "in_review",
    ),
};
function validateReturnToPlanned(
  snapshot: TaskLifecycleSnapshot,
  command: TransitionTaskCommand,
): readonly ContractValidationIssue[] {
  const issues = revisionIssues(snapshot, command),
    from = snapshot.task?.status,
    lease = taskLeaseGuidance(command.taskId, snapshot.lease, command.actor);
  if (from !== "active" && from !== "blocked")
    issues.push(lifecycleContractIssue("invalid_transition", "ReturnToPlanned requires an active or blocked task"));
  else if (snapshot.task?.currentNode !== "implementation")
    issues.push(lifecycleContractIssue("invalid_transition", "ReturnToPlanned requires an implementation task"));
  else if (snapshot.lease !== null)
    issues.push(
      lifecycleContractIssue(
        "invalid_transition",
        `ReturnToPlanned requires an unleased task: release the ${from} task's lease before returning it to planned. ` +
          `${lease.reason} Run ${lease.releaseAction}, then retry the transition.`,
      ),
    );
  else if (!explainStatusTransition(from, "planned").allowed)
    issues.push(
      lifecycleContractIssue(
        "invalid_transition",
        `ReturnToPlanned does not accept ${from}: the status graph has no ${from} to planned transition`,
      ),
    );
  if (!isNonEmptyString(command.reason))
    issues.push(lifecycleContractIssue("missing_field", "ReturnToPlanned requires an auditable reason"));
  return issues;
}

/** ReturnToPlanned closes the round the way changes_requested does: an unleased execution that is
 * still active in the current iteration would otherwise keep claiming the round forever, leaving
 * `ha task start` no way to allocate a fresh execution. Advancing the iteration supersedes it.
 * A blocked task returns the same way — block always leaves the task unleased, so backlog cleanup
 * does not need an unblock round trip first. */
export const returnToPlanned: Transition = {
  actionId: "transition",
  matches: (command, snapshot) =>
    command.type === "TransitionTask" &&
    command.status === "planned" &&
    (snapshot.task?.status === "active" || snapshot.task?.status === "blocked"),
  validate: (snapshot, raw) => validateReturnToPlanned(snapshot, raw as TransitionTaskCommand),
  reduce: (snapshot, raw) => {
    const command = raw as TransitionTaskCommand,
      task = snapshot.task as TaskV2,
      openRound = snapshot.executions.some(
        (value) => isNativeExecution(value) && value.iteration === task.iteration && value.state === "active",
      ),
      clearedTask = openRound ? task : clearExecutionArrangement(task),
      current = clearedTask === task ? snapshot : { ...snapshot, task: clearedTask };
    return transitionTask(
      openRound ? { ...snapshot, task: { ...task, iteration: task.iteration + 1 } } : current,
      command,
      "planned",
      openRound ? ["iteration"] : task.executionArrangement ? ["executionArrangement"] : [],
    );
  },
};
export const unblock: Transition = {
  actionId: "transition",
  matches: (command) => command.type === "TransitionTask" && command.status === "active",
  validate: (snapshot, raw) => {
    const command = raw as TransitionTaskCommand,
      issues = revisionIssues(snapshot, command);
    if (snapshot.task?.status !== "blocked" || !allowsTaskStatusMove(snapshot, "active"))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `UnblockTask requires an unleased blocked task; an in_review cut must use ha task rework ${command.taskId} ` +
            "--reason <why> (a consented cut returns the same way after a pre-merge failure) or ha task complete --consent",
        ),
      );
    return issues;
  },
  reduce: (snapshot, raw) => transitionTask(snapshot, raw as TransitionTaskCommand, "active"),
};
export const cancel: Transition = {
  actionId: "transition",
  matches: (command) => command.type === "TransitionTask" && command.status === "cancelled",
  validate: (snapshot, raw) => {
    const command = raw as TransitionTaskCommand,
      issues = revisionIssues(snapshot, command);
    if (!allowsTaskStatusMove(snapshot, "cancelled"))
      issues.push(lifecycleContractIssue("invalid_transition", "CancelTask requires an unleased non-terminal task"));
    if (!isNonEmptyString(command.reason))
      issues.push(lifecycleContractIssue("missing_field", "CancelTask requires an auditable reason"));
    if (snapshot.executions.length > 0 && !command.force)
      issues.push(
        lifecycleContractIssue("force_reason_required", "CancelTask requires force after execution has started"),
      );
    return issues;
  },
  reduce: (snapshot, raw) => transitionTask(snapshot, raw as TransitionTaskCommand, "cancelled"),
};
function validateSubmitExecution(
  snapshot: TaskLifecycleSnapshot,
  raw: TaskLifecycleCommand,
  rawProof: unknown,
): ContractValidationIssue[] {
  const command = raw as SubmitExecutionCommand,
    proof = rawProof as Partial<SubmitExecutionProof>,
    issues = revisionIssues(snapshot, command),
    task = snapshot.task,
    current = execution(snapshot, command.executionId),
    lease = snapshot.lease,
    amendment = command.amend === true,
    ownerAmendment = command.asOwner === true && task !== null && isSamePerson(effectiveTaskOwner(task), command.actor);
  issues.push(...submitExecutionStateIssues(snapshot, command, command.submission));
  if (amendment) {
    if (
      lease !== null ||
      !proof.actorBinding ||
      !isSameExecution(proof.actorBinding, command.actor) ||
      (current !== undefined && !isSameExecution(current.actor, command.actor) && !ownerAmendment) ||
      proof.leaseVersion !== null ||
      !["complete", "partial", "unavailable"].includes(String(proof.sessionDisposition))
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "submission amendment must bind the unleased submitted execution"),
      );
  } else {
    if (
      !lease ||
      lease.phase !== "held" ||
      lease.executionId !== command.executionId ||
      !isSameExecution(lease.actor, command.actor) ||
      stableStringify(lease.source) !== stableStringify(command.source) ||
      !proof.actorBinding ||
      !isSameExecution(proof.actorBinding, command.actor) ||
      proof.leaseVersion !== lease.version ||
      !["complete", "partial", "unavailable"].includes(String(proof.sessionDisposition))
    )
      issues.push(lifecycleContractIssue("invalid_proof", "submit must own and atomically release the active lease"));
  }
  issues.push(...submitPresetSnapshotIssues(snapshot));
  issues.push(...validateSubmissionV1(command.submission));
  if (
    command.submission.riskTierAssessment !== undefined &&
    !isTaskRiskTierAssessmentNonDecreasing(command.submission.riskTierAssessment)
  )
    issues.push(lifecycleContractIssue("invalid_submission", "effective tier must not be below declared tier"));
  issues.push(...reviewResponseSubmissionIssues(snapshot, command.submission.reviewResponses));
  return issues;
}

export const submit: Transition = {
  actionId: "submit",
  matches: (command) => command.type === "SubmitExecution",
  validate: (snapshot, raw, rawProof) => validateSubmitExecution(snapshot, raw, rawProof),
  reduce: (snapshot, raw) => {
    const command = raw as SubmitExecutionCommand,
      current = execution(snapshot, command.executionId) as ExecutionV1,
      amendment = command.amend === true,
      nextExecution: ExecutionV1 = {
        ...current,
        state: "submitted",
        submittedAt: command.occurredAt,
        submission: command.submission,
        ...(amendment && !isSameExecution(current.actor, command.actor) ? { amendedBy: command.actor } : {}),
      },
      task: TaskV2 = amendment
        ? clearExecutionArrangement(snapshot.task as TaskV2)
        : {
            ...clearExecutionArrangement(snapshot.task as TaskV2),
            status: command.submission.completionContract.closeoutGates.review ? "in_review" : "submitted",
            currentNode: "review",
          },
      edge = amendment
        ? undefined
        : takeEdge(task, "submitted", command.submission.completionClaim, command.submission.commitSha, task.iteration);
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        task,
        executions: replaceExecution(snapshot.executions, nextExecution),
        edgesTaken: edge ? [...snapshot.edgesTaken, edge] : snapshot.edgesTaken,
        lease: null,
      },
      event: createTaskEvent<ExecutionSubmittedEvent>(command, "execution_submitted", {
        task,
        execution: nextExecution,
        ...(edge
          ? { edge }
          : { supersedesSubmissionId: submissionId(current.submission as NonNullable<ExecutionV1["submission"]>) }),
      }),
    };
  },
};
/** Admission facts available before deriving a delivery packet. The transition remains authoritative. */
export function submitExecutionStateIssues(
  snapshot: TaskLifecycleSnapshot,
  command: Pick<SubmitExecutionCommand, "executionId" | "amend">,
  submission?: SubmitExecutionCommand["submission"],
): ContractValidationIssue[] {
  const issues: ContractValidationIssue[] = [],
    task = snapshot.task,
    current = execution(snapshot, command.executionId);
  if (currentExecutionArrangement(snapshot)?.ready === false)
    issues.push(
      lifecycleContractIssue("invalid_proof", "The previous execution is being handed off; its submission is fenced"),
    );
  if (command.amend === true) {
    if (!isSubmittedExecutionCutOpen(snapshot, command.executionId))
      issues.push(
        lifecycleContractIssue("invalid_transition", "submission amendment requires the current submitted execution"),
      );
    else if (submission && current?.submission && submissionId(current.submission) === submissionId(submission))
      issues.push(lifecycleContractIssue("invalid_transition", "submission amendment must change the packet"));
  } else if (!task || task.status !== "active" || task.currentNode !== "implementation" || current?.state !== "active")
    issues.push(lifecycleContractIssue("invalid_transition", "SubmitExecution requires the active current execution"));
  return issues;
}

export function submitPresetSnapshotIssues(snapshot: TaskLifecycleSnapshot): ContractValidationIssue[] {
  const issues: ContractValidationIssue[] = [],
    task = snapshot.task;
  if (task?.presetSnapshotGap) {
    const gap = completionContractGap(task);
    issues.push(
      lifecycleContractIssue(
        "invalid_submission",
        `Historical snapshot bytes are unavailable: ${task.presetSnapshotDigest}. ` +
          `Run ${gap?.action ?? "ha task contract migrate --task <task-id> --to-preset <preset> --apply"} before a new submission.`,
      ),
    );
  }
  return issues;
}

export function reviewResponseSubmissionIssues(
  snapshot: TaskLifecycleSnapshot,
  responses: SubmitExecutionCommand["submission"]["reviewResponses"] = [],
): ContractValidationIssue[] {
  const keys = new Set<string>(),
    issues: ContractValidationIssue[] = [];
  for (const response of responses) {
    const key = `${response.reviewId}\0${response.findingId}`;
    if (keys.has(key))
      issues.push(
        lifecycleContractIssue(
          "invalid_submission",
          `duplicate review response ${response.reviewId}/${response.findingId}`,
        ),
      );
    keys.add(key);
  }
  for (const review of snapshot.reviews) {
    const returned = snapshot.executions.find(
      (candidate) => candidate.executionId === review.executionId && candidate.state === "changes_requested",
    );
    if (!returned || review.verdict !== "changes_requested") continue;
    for (const finding of review.findings ?? []) {
      if (!finding.blocking) continue;
      const matches = responses.filter(
        (response) => response.reviewId === review.reviewId && response.findingId === finding.findingId,
      );
      if (matches.length !== 1)
        issues.push(
          lifecycleContractIssue(
            "invalid_submission",
            `submission must include exactly one response for blocking finding ${review.reviewId}/${finding.findingId}`,
          ),
        );
    }
  }
  for (const response of responses) issues.push(...validateTaskReviewResponseV1(response));
  return issues;
}
/** The task owner can return any unleased submitted cut to implementation: a review-gated cut
 * (`in_review`) or a review-exempt low-risk cut (`submitted`). */
export const rework: Transition = {
  actionId: "rework",
  matches: (command) => command.type === "ReworkTask",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as ReworkTaskCommand,
      proof = rawProof as Partial<ReworkTaskProof>,
      issues = revisionIssues(snapshot, command),
      task = snapshot.task,
      current = execution(snapshot, command.executionId),
      // `submitted` is the aggregate status of a review-exempt cut: submit only enters it when the
      // frozen submission contract lifted the review gate. It is the same return target as an
      // `in_review` cut, so the owner's semantic acceptance gets one rework path.
      reviewExemptSubmission =
        task?.status === "submitted" && current?.submission?.completionContract.closeoutGates.review === false,
      review = command.reviewId
        ? snapshot.reviews.find(
            (value) =>
              value.reviewId === command.reviewId &&
              value.executionId === command.executionId &&
              value.iteration === current?.iteration,
          )
        : undefined,
      currentDigest = current?.submission ? submissionDigest(current.submission) : undefined;
    if (command.takeover === true || command.handoffId !== undefined) {
      issues.push(...arrangementIssues(snapshot, command));
    } else if (
      !task ||
      (task.status !== "in_review" && !reviewExemptSubmission) ||
      task.currentNode !== "review" ||
      snapshot.lease !== null ||
      current?.state !== "submitted" ||
      !current.submission
    )
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          "Task rework requires an unleased in_review or review-exempt submitted task with a current " +
            "submitted execution",
        ),
      );
    if (command.reviewId && (!review || review.submissionDigest !== currentDigest))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          "Task rework reviewId must name a review of the current submission",
        ),
      );
    if (!isNonEmptyString(command.reason))
      issues.push(lifecycleContractIssue("missing_field", "Task rework requires an auditable reason"));
    if (
      !proof.actorBinding ||
      !isSameExecution(proof.actorBinding, command.actor) ||
      proof.capability !== "task-rework@v1" ||
      !isNonEmptyString(proof.capabilityRef) ||
      !task ||
      !isSamePerson(effectiveTaskOwner(task), command.actor)
    )
      issues.push(lifecycleContractIssue("invalid_proof", "only the task-owning principal may return a cut to rework"));
    return issues;
  },
  reduce: (snapshot, raw) => {
    const command = raw as ReworkTaskCommand;
    if (!isCutReturningRework(snapshot, command)) {
      const task = arrangeExecution(snapshot, command),
        mutation = taskAmendment(task, command.reason, ["executionArrangement"]);
      return {
        snapshot: { ...snapshot, task, revision: command.workspaceRevision },
        event: createTaskEvent<TaskMutationEvent>(command, mutation.type, {
          task: mutation.task,
          mutation: mutation.audit,
        }),
      };
    }
    const current = execution(snapshot, command.executionId) as ExecutionV1,
      nextExecution: ExecutionV1 = { ...current, state: "changes_requested", closedAt: command.occurredAt },
      task: TaskV2 = {
        ...(snapshot.task as TaskV2),
        status: "active",
        currentNode: "implementation",
        iteration: (snapshot.task?.iteration ?? 0) + 1,
        ...(command.takeover === true ||
        command.agentId !== undefined ||
        command.runtimeInstanceId !== undefined ||
        command.model !== undefined
          ? { executionArrangement: arrangeExecution(snapshot, command).executionArrangement }
          : {}),
      };
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        task,
        executions: replaceExecution(snapshot.executions, nextExecution),
        lease: null,
      },
      event: createTaskEvent<SubmissionReturnedEvent>(command, "submission_returned", {
        task,
        execution: nextExecution,
        reason: command.reason,
        ...(command.reviewId ? { reviewId: command.reviewId } : {}),
      }),
    };
  },
};

/** A handoff or a takeover of an already-returned round only arranges the next round; every other rework returns the current cut. */
export function isCutReturningRework(
  snapshot: TaskLifecycleSnapshot,
  command: Pick<ReworkTaskCommand, "executionId" | "submissionDigest" | "handoffId" | "takeover">,
): boolean {
  if (command.handoffId !== undefined) return false;
  if (command.takeover !== true) return true;
  const task = snapshot.task;
  if (task?.currentNode !== "review") return false;
  return (
    task.status === "submitted" ||
    snapshot.reviews.some(
      (review) => review.executionId === command.executionId && review.submissionDigest === command.submissionDigest,
    )
  );
}

export const transferAuthority: Transition = {
  actionId: "transfer-owner",
  matches: (command) => command.type === "TransferTaskAuthority",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as TransferTaskAuthorityCommand,
      proof = rawProof as Partial<TransferTaskAuthorityProof>,
      issues = revisionIssues(snapshot, command),
      task = snapshot.task;
    if (!task || ["done", "cancelled"].includes(task.status))
      issues.push(lifecycleContractIssue("invalid_transition", "Task authority transfer requires a non-terminal task"));
    if (command.actor.executor !== null)
      issues.push(
        lifecycleContractIssue(
          "invalid_proof",
          "Task authority transfer requires a human admin principal without an executor",
        ),
      );
    if (!isNonEmptyString(command.toPersonId))
      issues.push(lifecycleContractIssue("missing_field", "Task authority transfer requires --to <person-id>"));
    if (!isNonEmptyString(command.rationale))
      issues.push(lifecycleContractIssue("missing_field", "Task authority transfer requires a non-empty --rationale"));
    if (
      task &&
      isNonEmptyString(command.toPersonId) &&
      effectiveTaskOwner(task).principal.personId === command.toPersonId
    )
      issues.push(
        lifecycleContractIssue("invalid_transition", `Task authority is already owned by ${command.toPersonId}`),
      );
    if (
      !proof.actorBinding ||
      !isSameExecution(proof.actorBinding, command.actor) ||
      proof.capability !== "task-transfer-owner@v1" ||
      !isNonEmptyString(proof.capabilityRef) ||
      !proof.newOwner ||
      proof.newOwner.executor !== null ||
      proof.newOwner.principal.personId !== command.toPersonId
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "Task authority transfer requires a verified admin authority proof"),
      );
    return issues;
  },
  reduce: (snapshot, raw, rawProof) => {
    const command = raw as TransferTaskAuthorityCommand,
      proof = rawProof as TransferTaskAuthorityProof,
      current = snapshot.task as TaskV2,
      previousOwner = effectiveTaskOwner(current),
      nextTask: TaskV2 = {
        ...current,
        effectiveOwner: proof.newOwner,
        ownerTransfer: {
          transferredAt: command.occurredAt,
          transferredBy: command.actor,
          previousOwner,
          rationale: command.rationale,
        },
      };
    return {
      snapshot: { ...snapshot, revision: command.workspaceRevision, task: nextTask },
      event: createTaskEvent<TaskAuthorityTransferredEvent>(command, "task_authority_transferred", {
        task: nextTask,
        previousOwner,
        newOwner: proof.newOwner,
        rationale: command.rationale,
      }),
    };
  },
};
