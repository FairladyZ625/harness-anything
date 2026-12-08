import { deriveRelationId, type TaskReviewDispatchIntentV1, type WriteReceiptDraft } from "@harness-anything/kernel";
import type { RepoCellBinding, RepoCellContinuationWrite, RepoCellOperationalContext } from "./repo-cell-types.ts";

export async function dispatchReviewRouting(
  input: {
    readonly cell: RepoCellOperationalContext;
    readonly taskId: string;
    readonly executionId: string;
    readonly reviewerId: string;
    readonly reviewerSource: string;
    readonly binding: RepoCellBinding;
    readonly enqueuePublication?: RepoCellContinuationWrite;
    readonly receipt: WriteReceiptDraft;
  },
): Promise<{ readonly step: WriteReceiptDraft; readonly warnings: readonly string[] }> {
  const { cell, taskId, executionId, binding, enqueuePublication, receipt } = input,
    target = binding.reviewRoutingTarget!;
  const intent: TaskReviewDispatchIntentV1 = {
      executionId,
      reviewerId:
        target.agentId && ["settings", "bundled"].includes(input.reviewerSource)
          ? target.agentId
          : input.reviewerId,
      targetNodeId: target.nodeId,
      ...(target.instanceId ? { runtimeInstanceId: target.instanceId } : {}),
    },
    amended = enqueuePublication
      ? await enqueuePublication(
          {
            kind: "task-amend",
            taskId,
            patches: [
              { field: "reviewDispatchIntent", value: JSON.stringify(intent) },
              { field: "reviewDispatchFailure", value: "null" },
            ],
          },
          binding,
        )
      : await cell.taskSurfaceWrite(
          {
            kind: "task-amend",
            taskId,
            patches: [
              { field: "reviewDispatchIntent", value: JSON.stringify(intent) },
              { field: "reviewDispatchFailure", value: "null" },
            ],
          },
          binding,
        );
  if (amended.outcome !== "applied" && amended.outcome !== "no_changes")
    throw cell.cellCodedError(
      amended.code ?? "review_dispatch_failed",
      amended.rejectionExplanation ?? "Review routing intent was rejected.",
    );
  if (!target.online) await recordReviewRoutingAwait(cell, taskId, binding, enqueuePublication);
  const warning = target.online
    ? `Task ${taskId} review is routed to approved node ${target.nodeId}.`
    : `Task ${taskId} review is queued for approved node ${target.nodeId}; an owner awaits notification was recorded while it is offline.`;
  return {
    step: {
      ...receipt,
      outcome: "pending",
      continuation: {
        mode: "pending",
        outcome: "pending",
        requiredNodeId: target.nodeId,
        taskId,
        executionId,
      },
      warnings: [...((receipt as { readonly warnings?: readonly string[] }).warnings ?? []), warning],
    } as WriteReceiptDraft,
    warnings: [warning],
  };
}

export async function recordReviewRoutingAwait(
  cell: RepoCellOperationalContext,
  taskId: string,
  binding: RepoCellBinding,
  enqueuePublication?: RepoCellContinuationWrite,
): Promise<void> {
  if (!enqueuePublication)
    throw cell.cellCodedError("review_dispatch_failed", "Review routing requires the repository writer publication port.");
  const ownerPersonId = cell.projection.read(taskId).snapshot.task?.createdBy.principal.personId;
  if (!ownerPersonId) throw cell.cellCodedError("task_not_found", `Task ${taskId} has no owner for review routing.`);
  const sourceRef = `task/${taskId}`,
    targetRef = `person/${ownerPersonId}`,
    relationId = deriveRelationId({ source: sourceRef, target: targetRef, type: "awaits", direction: "directed" }),
    existing = cell.projection.readRelationEdge?.(relationId);
  if (existing?.state === "active") return;
  const awaitReceipt = await enqueuePublication(
    {
      kind: "relation-relate",
      sourceRef,
      targetRef,
      relationType: "awaits",
      direction: "directed",
      rationale:
        "question: No connected eligible reviewer node from reviewRouting.allowedReviewerNodes can accept this submitted cut; select or restore an approved reviewer node.",
      expectedVersion: existing?.workspaceRevision ?? 0,
    },
    binding,
  );
  if (awaitReceipt.outcome !== "applied" && awaitReceipt.outcome !== "no_changes")
    throw cell.cellCodedError(
      awaitReceipt.code ?? "review_dispatch_failed",
      awaitReceipt.rejectionExplanation ?? "Could not record the owner review-routing await.",
    );
}
