import { deriveRelationId, type TaskProjection } from "@harness-anything/kernel";
import {
  submissionCircuitBreakerAwaitRationale,
  type SubmissionCircuitBreakerEvaluation,
} from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";

type SubmissionCircuitBreakerAwaitAction = {
  readonly kind: "relation-relate";
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relationType: "awaits";
  readonly direction: "directed";
  readonly rationale: string;
  readonly expectedVersion: number;
};

/**
 * Build the idempotent `task/<taskId> awaits person/<ownerPersonId>` action when the submission
 * circuit breaker trips. Returns null if the breaker has not tripped or the edge is already active.
 */
export function submissionCircuitBreakerAwaitAction(input: {
  readonly projection: Pick<TaskProjection, "readRelationEdge">;
  readonly taskId: string;
  readonly ownerPersonId: string;
  readonly evaluation: SubmissionCircuitBreakerEvaluation;
}): SubmissionCircuitBreakerAwaitAction | null {
  if (!input.evaluation.tripped || !input.ownerPersonId) return null;
  const sourceRef = `task/${input.taskId}`,
    targetRef = `person/${input.ownerPersonId}`,
    relationId = deriveRelationId({
      source: sourceRef,
      target: targetRef,
      type: "awaits",
      direction: "directed",
    }),
    current = input.projection.readRelationEdge(relationId);
  if (current?.state === "active") return null;
  return {
    kind: "relation-relate",
    sourceRef,
    targetRef,
    relationType: "awaits",
    direction: "directed",
    rationale: submissionCircuitBreakerAwaitRationale(input.taskId, input.evaluation),
    expectedVersion: current?.workspaceRevision ?? 0,
  };
}
