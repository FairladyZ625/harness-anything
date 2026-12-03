import { REPLAY_TASK_GRAPH } from "../../src/domain/task-graph.ts";
import { submissionDigest, type ArtifactDelivery } from "../../src/domain/execution.ts";
import {
  applyTransition,
  emptyTaskLifecycleSnapshot,
  normalizeTaskLifecycleCommand,
  reviewDigest,
  type CompleteTaskProof,
  type CreateReplayTaskProof,
  type RecordReviewCommand,
  type ReviewProof,
  type StartExecutionProof,
  type SubmitExecutionProof,
  type TaskEventV1,
  type TaskLifecycleCommand,
  type TaskLifecycleSnapshot,
} from "../../src/domain/task-lifecycle.contract.ts";
import type { ActorAxes } from "../../src/domain/task.ts";
import { emptyCompletionContract } from "../domain/completion.fixtures.ts";
import type { FrozenCompletionContract, FrozenGateRequirement } from "../../src/domain/completion-contract.ts";

export const implementer: ActorAxes = {
  principal: { personId: "person-owner" },
  executor: { kind: "agent", id: "codex" },
};
export const reviewer: ActorAxes = {
  principal: { personId: "person-reviewer" },
  executor: { kind: "agent", id: "reviewer" },
};
const fixtureCompletionContract: FrozenCompletionContract = {
  ...emptyCompletionContract,
  closeoutGates: { review: true, consent: true, factDisposition: true },
};

export const commitSha = "a".repeat(40);

function command<C extends Parameters<typeof normalizeTaskLifecycleCommand>[1]>(
  actor: ActorAxes,
  revision: number,
  intent: C,
) {
  return {
    ...normalizeTaskLifecycleCommand(
      { workspaceId: "workspace-1", actor, source: "local", expectedRevision: revision - 1 },
      intent,
    ),
    eventId: `event-${revision}`,
    workspaceRevision: revision,
    occurredAt: `2026-08-11T00:0${revision - 1}:00.000Z`,
  };
}

export function lifecycleFixture(
  options: {
    readonly taskId?: string;
    readonly executionId?: string;
    readonly reviewId?: string;
    /** Frozen into the submission contract at submit; digests bind reviews and consents to it. */
    readonly gates?: readonly FrozenGateRequirement[];
    readonly closeoutGates?: FrozenCompletionContract["closeoutGates"];
    /** False stops after the consent event: an unwitnessed gated cut cannot complete. */
    readonly complete?: boolean;
    readonly artifacts?: readonly ArtifactDelivery[];
  } = {},
): {
  readonly events: readonly TaskEventV1[];
  readonly snapshot: TaskLifecycleSnapshot;
} {
  const taskId = options.taskId ?? "task-1",
    executionId = options.executionId ?? "execution-1",
    reviewId = options.reviewId ?? "review-execution",
    completionContract = {
      ...fixtureCompletionContract,
      gates: options.gates ?? [],
      closeoutGates: options.closeoutGates ?? fixtureCompletionContract.closeoutGates,
    };
  const events: TaskEventV1[] = [];
  let snapshot = emptyTaskLifecycleSnapshot();
  const run = (
    command: TaskLifecycleCommand,
    proof: CreateReplayTaskProof | StartExecutionProof | SubmitExecutionProof | ReviewProof | CompleteTaskProof,
  ) => {
    const result = applyTransition(snapshot, command, proof as never);
    snapshot = result.snapshot;
    events.push(result.event);
  };
  run(
    command(implementer, 1, {
      type: "CreateReplayTask",
      taskId,
      title: "Fixture",
      taskClass: "standard",
      graph: REPLAY_TASK_GRAPH,
      completionGateIds: completionContract.gates.map((gate) => gate.gateId),
      presetSnapshotDigest: fixtureCompletionContract.presetSnapshotDigest,
    }),
    { taskIdUnique: true, actorBinding: implementer },
  );
  run(
    command(implementer, 2, {
      type: "StartExecution",
      taskId,
      executionId,
    }),
    {
      actorBinding: implementer,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId,
        executionId,
        expiresAt: "2026-08-11T01:00:00.000Z",
        ttlMs: 1_800_000,
        previousHolder: null,
        reason: "initial_claim",
        version: 0,
      },
    },
  );
  run(
    command(implementer, 3, {
      type: "SubmitExecution",
      taskId,
      executionId,
      submission: {
        completionClaim: "implemented",
        deliverables: [],
        outputs: [],
        verificationNotes: ["tests"],
        knownGaps: [],
        residualRisks: [],
        commitSha,
        ...(options.artifacts ? { artifacts: options.artifacts } : {}),
        completionContract,
      },
    }),
    { actorBinding: implementer, leaseVersion: 0, sessionDisposition: "complete" },
  );
  // A review-lifted cut completes straight off `submitted`; only a review-required cut carries
  // the review, consent, and complete tail.
  if (snapshot.task?.status !== "in_review") return { events, snapshot };
  run(reviewCommand(4, taskId, executionId, "approved", reviewId, completionContract, undefined, options.artifacts), {
    actorBinding: reviewer,
    capability: "execution-review@v1",
    capabilityRef: "cap-review",
    reworkBudget: 2,
  });
  const review = snapshot.reviews[0]!;
  run(
    command(implementer, 5, {
      type: "RecordReviewConsent",
      taskId,
      executionId,
      reviewId: review.reviewId,
      consentId: "consent-1",
      reviewDigest: reviewDigest(review),
      contentDigest: review.contentDigest,
    }),
    { actorBinding: implementer, capability: "execution-consent@v1", capabilityRef: "cap-consent" } as never,
  );
  if (options.complete !== false)
    run(command(implementer, 6, { type: "CompleteTask", taskId, executionId }), {
      capability: "task-complete@v1",
      capabilityRef: "cap-complete",
      actorRole: "owner",
      noActiveLease: true,
      closeoutGates: { review: true, consent: true, factDisposition: true },
      gateReceipts: [],
    });
  return { events, snapshot };
}

export function twoRoundLifecycleEvents(
  options: {
    readonly taskId?: string;
    readonly firstExecutionId?: string;
    readonly secondExecutionId?: string;
    readonly firstReviewFindings?: RecordReviewCommand["findings"];
  } = {},
): {
  readonly events: readonly TaskEventV1[];
  readonly snapshot: TaskLifecycleSnapshot;
} {
  const taskId = options.taskId ?? "task-two-round",
    firstExecutionId = options.firstExecutionId ?? "execution-round-one",
    secondExecutionId = options.secondExecutionId ?? "execution-round-two";
  const events: TaskEventV1[] = [];
  let snapshot = emptyTaskLifecycleSnapshot();
  const run = (
    command: TaskLifecycleCommand,
    proof: CreateReplayTaskProof | StartExecutionProof | SubmitExecutionProof | ReviewProof,
  ) => {
    const result = applyTransition(snapshot, command, proof as never);
    snapshot = result.snapshot;
    events.push(result.event);
  };
  run(
    command(implementer, 1, {
      type: "CreateReplayTask",
      taskId,
      title: "Two-round fixture",
      taskClass: "standard",
      graph: REPLAY_TASK_GRAPH,
      completionGateIds: [],
      presetSnapshotDigest: fixtureCompletionContract.presetSnapshotDigest,
    }),
    { taskIdUnique: true, actorBinding: implementer },
  );
  run(
    command(implementer, 2, {
      type: "StartExecution",
      taskId,
      executionId: firstExecutionId,
    }),
    {
      actorBinding: implementer,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId,
        executionId: firstExecutionId,
        expiresAt: "2026-08-11T01:00:00.000Z",
        ttlMs: 1_800_000,
        previousHolder: null,
        reason: "initial_claim",
        version: 0,
      },
    },
  );
  run(
    command(implementer, 3, {
      type: "SubmitExecution",
      taskId,
      executionId: firstExecutionId,
      submission: {
        completionClaim: "implemented",
        deliverables: [],
        outputs: [],
        verificationNotes: ["tests"],
        knownGaps: [],
        residualRisks: [],
        commitSha,
        completionContract: fixtureCompletionContract,
      },
    }),
    { actorBinding: implementer, leaseVersion: 0, sessionDisposition: "complete" },
  );
  // The changes_requested verdict itself reopens the rework round below the budget.
  run(
    reviewCommand(
      4,
      taskId,
      firstExecutionId,
      "changes_requested",
      "review-round-one",
      fixtureCompletionContract,
      options.firstReviewFindings,
    ),
    {
      actorBinding: reviewer,
      capability: "execution-review@v1",
      capabilityRef: "cap-review",
      reworkBudget: 2,
    },
  );
  run(
    command(implementer, 5, {
      type: "StartExecution",
      taskId,
      executionId: secondExecutionId,
    }),
    {
      actorBinding: implementer,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId,
        executionId: secondExecutionId,
        expiresAt: "2026-08-11T01:05:00.000Z",
        ttlMs: 1_800_000,
        previousHolder: null,
        reason: "initial_claim",
        version: 0,
      },
    },
  );
  return { events, snapshot };
}

function reviewCommand(
  revision: number,
  taskId: string,
  executionId: string,
  verdict: "approved" | "changes_requested",
  reviewId: string,
  completionContract: FrozenCompletionContract = fixtureCompletionContract,
  findings?: RecordReviewCommand["findings"],
  artifacts?: readonly ArtifactDelivery[],
): RecordReviewCommand {
  const submission = {
    completionClaim: "implemented",
    deliverables: [],
    outputs: [],
    verificationNotes: ["tests"],
    knownGaps: [],
    residualRisks: [],
    commitSha,
    ...(artifacts ? { artifacts } : {}),
    completionContract,
  };
  return command(reviewer, revision, {
    type: "RecordReview",
    taskId,
    executionId,
    reviewId,
    verdict,
    reason: "execution approved",
    evidenceChecked: [],
    commitSha,
    iteration: 0,
    contentDigest: `sha256:${"b".repeat(64)}`,
    submissionDigest: submissionDigest(submission),
    findings:
      findings ??
      (verdict === "changes_requested"
        ? [{ findingId: "fixture-finding", blocking: true, text: "The fixture cut needs another pass." }]
        : []),
    resolutions: [],
  });
}
