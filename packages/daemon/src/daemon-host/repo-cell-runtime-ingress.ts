import { projectedRepositorySettings } from "./repo-cell-settings-state.ts";
import { deviceSpendLimitFromSettings } from "@harness-anything/kernel/internal/domain/device-spend-policy.ts";
import { executionRuntimeBudgetPolicy } from "@harness-anything/kernel/internal/domain/task-submission-policy.ts";
import { runtimeDeviceSpendRefusal, runtimeExecutionBudgetRefusal } from "./runtime-spend-cap.ts";
import { createAgentRuntimeEvent } from "@harness-anything/kernel";
import { admitHandoffDispatch } from "./runtime-handoff-store.ts";
import { createHash } from "node:crypto";
import {
  canonicalEventWritePlan,
  currentSubmittedExecutions,
  isSamePerson,
  isReturnedRuntimeContinuation,
  runtimeEventContentClaims,
  dispatchOwner,
  getExecutableEntityAction,
  stableStringify,
  submissionDigest,
  verifyBareProviderSessionResumeIdentity,
  type AgentRuntimeEventV1,
  type PriorProviderSessionIdentity,
} from "@harness-anything/kernel";
import { archiveRuntimeDispatch } from "./doc-sync-actions.ts";
import { writerLedgerCut } from "./repo-writer-protocol.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RepoCellBinding, RuntimeIngressAction } from "./repo-cell-types.ts";
import type { RepoCellActionContext } from "./repo-cell-types.ts";
import { requireCurrentTaskProjection } from "./projection-readiness.ts";
import { matchesCutReviewDispatchKey, reviewDispatchGroupSettled } from "./review-dispatch-state.ts";
import {
  rejectOtherDecisionReviewInFlight,
  decisionReviewAlreadyRecorded,
  decisionReviewDispatchKey,
  readDecisionReviewCut,
} from "./task-review-dispatch.ts";
import { requireTaskWriterAdmission, requireDispatchLifecycleAdmission } from "./runtime-dispatch-admission.ts";
import {
  commitRuntimeSessionBundle,
  compileRuntimeSessionDraft,
} from "@harness-anything/application/internal/commands/entity-action-runtime-session.ts";
import { publicationKillpoints } from "@harness-anything/application/internal/commands/entity-action-relation.ts";
import { resolveWriteSessionIdentity } from "./session-identity/index.ts";

const auxiliaryEventTypes = Object.freeze([
  "runtime_installation_observed",
  "runtime_dispatch_requested",
  "runtime_dispatch_outcome_unknown",
  "runtime_handoff_exported",
  "runtime_handoff_revoked",
  "runtime_cancel_requested",
  "runtime_steer_requested",
  "inbox_item_claimed",
  "inbox_item_completed",
  "inbox_item_failed",
  "inbox_item_dropped_stale",
] as const satisfies readonly AgentRuntimeEventV1["type"][]);

/**
 * The reviewer seat a dispatch key belongs to. Every current seat is a `task-review:` key qualified
 * by the reviewer, so a resume may continue the same seat and nothing else; historical
 * `task-review-lane:` keys keep their own segment so a pre-single-seat reviewer can still resume.
 */
function reviewerSeatKey(dispatchKey: unknown): string | null {
  if (typeof dispatchKey !== "string") return null;
  if (dispatchKey.startsWith("task-review-lane:")) return dispatchKey.split(":").slice(0, 3).join(":");
  if (!dispatchKey.startsWith("task-review:")) return null;
  const segments = dispatchKey.split(":"),
    reviewerAt = segments.indexOf("reviewer"),
    reviewerId = reviewerAt > 0 ? segments[reviewerAt + 1] : undefined;
  return reviewerId ? `task-review:${reviewerId}` : "task-review";
}

export function appendAuxiliaryRuntimeIngress(
  cell: RepoCellActionContext,
  action: RuntimeIngressAction,
  binding: RepoCellBinding,
  trustedHandoff = false,
  trustedControl = false,
): JsonObject {
  if (action.kind === "event" && action.type.startsWith("runtime_handoff_") && !trustedHandoff)
    throw cell.cellCodedError("invalid_runtime_event", "Handoff audit events require the authorized handoff action.");
  if (
    action.kind === "event" &&
    (action.type === "runtime_cancel_requested" || action.type === "runtime_steer_requested") &&
    !trustedControl
  )
    throw cell.cellCodedError(
      "invalid_runtime_event",
      "Remote runtime control events require the authorized runtime control action.",
    );
  const remote = typeof binding.source === "object" && binding.source.kind === "node";
  if (action.kind === "archive") {
    return archiveRuntimeDispatch({
      workspaceId: cell.input.repoId,
      rootDir: cell.rootDir,
      store: cell.store,
      projection: cell.projection,
      binding,
      now: cell.now,
      archive: action.archive,
    }) as unknown as JsonObject;
  }
  if (!auxiliaryEventTypes.includes(action.type as (typeof auxiliaryEventTypes)[number]))
    throw cell.cellCodedError(
      "invalid_runtime_event",
      "RuntimeSession events must execute through the Entity Action catalog.",
    );
  if (action.resultBody !== undefined && action.type !== "runtime_dispatch_requested")
    throw cell.cellCodedError("invalid_runtime_event", "Only a runtime dispatch can carry auxiliary content bytes.");
  if (action.dispatchContext !== undefined && action.type !== "runtime_dispatch_requested")
    throw cell.cellCodedError(
      "invalid_runtime_event",
      "Runtime dispatch admission context is only valid on runtime_dispatch_requested.",
    );
  if (action.type === "runtime_dispatch_requested") {
    if (remote && action.dispatchContext === undefined)
      throw cell.cellCodedError("invalid_runtime_event", "Remote runtime dispatch requires center admission context.");
    const dispatch = action.dispatchContext;
    if (remote && dispatch) {
      if (
        dispatch.role !== (action.payload.role ?? null) ||
        dispatch.taskId !== (action.payload.taskId ?? null) ||
        dispatch.executionId !== (action.payload.executionId ?? null)
      )
        throw cell.cellCodedError("runtime_scope_mismatch", "Dispatch context must match its task and execution.");
      if (dispatch.taskId !== null) {
        const snapshot = requireCurrentTaskProjection(
          cell.projection,
          dispatch.taskId,
          "remote runtime dispatch",
        ).snapshot;
        if (dispatch.role === "reviewer") {
          const submittedExecution = currentSubmittedExecutions(snapshot).find(
            (execution) => execution.executionId === dispatch.executionId && execution.submission !== null,
          );
          if (!submittedExecution)
            throw cell.cellCodedError(
              "task_not_submitted",
              "Reviewer dispatch requires the current submitted execution.",
            );
          const expectedReviewTarget = {
            kind: "task",
            taskId: dispatch.taskId,
            executionId: dispatch.executionId,
            digest: submissionDigest(submittedExecution.submission!),
          };
          if (stableStringify(action.payload.reviewTarget) !== stableStringify(expectedReviewTarget))
            throw cell.cellCodedError(
              "review_cut_superseded",
              `Submitted cut for task ${dispatch.taskId} execution ${dispatch.executionId} was amended or superseded.`,
            );
          if (!matchesCutReviewDispatchKey(action.payload.dispatchKey, dispatch.taskId, submittedExecution))
            throw cell.cellCodedError(
              "review_cut_superseded",
              `Reviewer dispatch key ${String(action.payload.dispatchKey)} belongs to an earlier submission cut for task ${dispatch.taskId}.`,
            );
        } else {
          const held = cell.projection.currentLease(dispatch.taskId);
          if (
            !held ||
            held.phase !== "held" ||
            held.executionId !== dispatch.executionId ||
            held.actor.principal.personId !== binding.actor.principal.personId ||
            stableStringify(held.source) !== stableStringify(binding.source)
          )
            throw cell.cellCodedError(
              "runtime_task_lease_required",
              "Implementation dispatch requires this node's canonical task lease.",
            );
        }
      } else if (dispatch.role === "reviewer" || action.payload.reviewTarget !== undefined) {
        const target = action.payload.reviewTarget as
          | { readonly kind?: unknown; readonly decisionId?: unknown; readonly digest?: unknown }
          | undefined;
        if (
          dispatch.executionId !== null ||
          dispatch.role !== "reviewer" ||
          target?.kind !== "decision" ||
          typeof target.decisionId !== "string" ||
          !target.decisionId ||
          typeof target.digest !== "string" ||
          !target.digest
        )
          throw cell.cellCodedError(
            "runtime_scope_mismatch",
            "Decision reviewer dispatch requires a reviewer role and decision review target.",
          );
        const cut = readDecisionReviewCut(cell.projection, target.decisionId, target.digest);
        rejectOtherDecisionReviewInFlight(cell.projection, cut.decisionId, cut.digest, cut.current.reviews);
        const baseKey = decisionReviewDispatchKey(cut.decisionId, cut.digest),
          dispatchKey = action.payload.dispatchKey,
          attemptSuffix =
            typeof dispatchKey === "string" && dispatchKey.startsWith(`${baseKey}:attempt`)
              ? dispatchKey.slice(baseKey.length + ":attempt".length)
              : null;
        if (dispatchKey !== baseKey && (!attemptSuffix || !/^\d+$/u.test(attemptSuffix)))
          throw cell.cellCodedError(
            "runtime_scope_mismatch",
            `Decision review dispatch key ${String(dispatchKey)} does not match ${cut.decisionId}:${cut.digest}.`,
          );
        const conflictingSameDigest = cell.projection
          .readRuntimeDispatchesByDecision(cut.decisionId)
          .find(({ event }) => {
            const eventTarget = event.payload.reviewTarget as
              | { readonly kind?: unknown; readonly digest?: unknown }
              | undefined;
            return (
              eventTarget?.kind === "decision" &&
              eventTarget.digest === cut.digest &&
              event.payload.dispatchKey !== dispatchKey &&
              !reviewDispatchGroupSettled({ projection: cell.projection }, event.payload) &&
              !decisionReviewAlreadyRecorded(cut.current.reviews, cut.digest, event.payload.runtimeSessionId)
            );
          });
        if (conflictingSameDigest)
          throw cell.cellCodedError(
            "review_dispatch_failed",
            `Decision ${cut.decisionId} already has active review dispatch ${conflictingSameDigest.event.payload.dispatchId} for digest ${cut.digest}.`,
          );
      }
    }
    admitHandoffDispatch(cell, action.payload, binding);
    const sourceId = action.payload.resumedFromDispatchId;
    if (typeof sourceId === "string") {
      const source = cell.projection.readRuntimeDispatchById(sourceId)?.event,
        session = source ? cell.projection.readRuntimeSession(source.payload.runtimeSessionId) : null;
      if (!source || !session?.providerSessionId)
        throw cell.cellCodedError(
          "runtime_dispatch_not_resumable",
          `Dispatch ${sourceId} has no provider session to resume.`,
        );
      const returnedContinuation =
        typeof source.payload.taskId === "string" &&
        source.payload.role !== "reviewer" &&
        action.payload.role !== "reviewer" &&
        isReturnedRuntimeContinuation(
          requireCurrentTaskProjection(cell.projection, source.payload.taskId, "runtime resume").snapshot,
          source.payload.executionId,
          action.payload.executionId,
        );
      const reviewerContinuation =
        source.payload.role === "reviewer" &&
        action.payload.role === "reviewer" &&
        source.payload.taskId === action.payload.taskId &&
        source.payload.agentId === action.payload.agentId &&
        reviewerSeatKey(source.payload.dispatchKey) !== null &&
        reviewerSeatKey(source.payload.dispatchKey) === reviewerSeatKey(action.payload.dispatchKey);
      if (
        !isSamePerson(source.actor, binding.actor) ||
        source.payload.taskId !== action.payload.taskId ||
        (action.payload.handoffCheckpointId === undefined &&
          source.payload.executionId !== action.payload.executionId &&
          !returnedContinuation &&
          !reviewerContinuation) ||
        (remote &&
          ((source.payload.taskId ?? null) !== dispatch?.taskId ||
            (action.payload.handoffCheckpointId === undefined &&
              (source.payload.executionId ?? null) !== dispatch?.executionId &&
              !returnedContinuation &&
              !reviewerContinuation)))
      )
        throw cell.cellCodedError(
          "runtime_resume_binding_mismatch",
          "Resume must retain the source owner and task, and the execution unless continuing its returned round.",
        );
      if (source.payload.agentId !== action.payload.agentId)
        throw cell.cellCodedError("runtime_resume_agent_mismatch", "Resume must retain the source agent.");
      const successor = cell.projection.readRuntimeDispatchByResumeSource(sourceId);
      if (successor)
        throw cell.cellCodedError(
          "runtime_dispatch_already_resumed",
          `Dispatch ${sourceId} was already resumed as ${successor.event.payload.dispatchId}.`,
        );
    } else if (
      typeof action.payload.resumeProviderSessionId === "string" &&
      action.payload.handoffCheckpointId === undefined
    ) {
      const priorIdentities: PriorProviderSessionIdentity[] = [];
      for (const session of cell.projection.readRuntimeSessions({
        providerSessionId: action.payload.resumeProviderSessionId,
      })) {
        const priorDispatch =
          cell.projection.readRuntimeDispatch(session.runtimeSessionId, session.definitionSnapshotRef) ??
          cell.projection.readLatestRuntimeDispatchBySession?.(session.runtimeSessionId) ??
          null;
        if (!priorDispatch) continue;
        priorIdentities.push({
          runtimeSessionId: session.runtimeSessionId,
          personId: priorDispatch.actor.principal.personId,
          taskId: priorDispatch.payload.taskId ?? null,
          agentId: priorDispatch.payload.agentId ?? null,
          ...(priorDispatch.payload.agentDeclarationDigest !== undefined
            ? { agentDeclarationDigest: priorDispatch.payload.agentDeclarationDigest }
            : {}),
          ...(priorDispatch.payload.skillSnapshotDigest !== undefined
            ? { skillSnapshotDigest: priorDispatch.payload.skillSnapshotDigest }
            : {}),
        });
      }
      const bareVerdict = verifyBareProviderSessionResumeIdentity(priorIdentities, {
        providerSessionId: action.payload.resumeProviderSessionId,
        personId: binding.actor.principal.personId,
        taskId: typeof action.payload.taskId === "string" ? action.payload.taskId : null,
        agentId: typeof action.payload.agentId === "string" ? action.payload.agentId : null,
        agentDeclarationDigest:
          typeof action.payload.agentDeclarationDigest === "string" ? action.payload.agentDeclarationDigest : null,
        skillSnapshotDigest:
          typeof action.payload.skillSnapshotDigest === "string" ? action.payload.skillSnapshotDigest : null,
      });
      if (!bareVerdict.ok) throw cell.cellCodedError(bareVerdict.code, bareVerdict.message);
    }
    const key = cell.requiredCellText(action.payload.dispatchKey, "dispatchKey"),
      hash = createHash("sha256").update(`${cell.input.repoId}\0${key}`).digest("hex");
    if (
      !remote &&
      action.payload.role === "reviewer" &&
      typeof action.payload.taskId === "string" &&
      typeof action.payload.executionId === "string" &&
      (key.startsWith("task-review:") || key.startsWith("complete-review:"))
    ) {
      const taskId = action.payload.taskId,
        executionId = action.payload.executionId,
        snapshot = requireCurrentTaskProjection(cell.projection, taskId, "local runtime dispatch").snapshot,
        submittedExecution = currentSubmittedExecutions(snapshot).find(
          (execution) => execution.executionId === executionId && execution.submission !== null,
        );
      if (submittedExecution && !matchesCutReviewDispatchKey(key, taskId, submittedExecution))
        throw cell.cellCodedError(
          "review_cut_superseded",
          `Reviewer dispatch key ${key} belongs to an earlier submission cut for task ${taskId}.`,
        );
    }
    if (
      action.payload.dispatchId !== `dispatch_${hash.slice(0, 24)}` ||
      action.payload.runtimeSessionId !== `runtime_${hash.slice(24, 48)}`
    )
      throw cell.cellCodedError(
        "invalid_runtime_event",
        "Runtime dispatch identity is not derived from its repository dispatch key.",
      );
    const existing = cell.projection.readRuntimeDispatchByDispatchKey(key)?.event;
    if (existing) {
      const existingPayload = { ...existing.payload },
        incomingPayload = { ...action.payload };
      delete existingPayload.startedAt;
      delete incomingPayload.startedAt;
      if (
        stableStringify(existingPayload) !== stableStringify(incomingPayload) ||
        stableStringify(existing.actor) !== stableStringify(binding.actor) ||
        stableStringify(existing.source) !== stableStringify(binding.source)
      )
        throw cell.cellCodedError("dispatch_key_conflict", `Dispatch key ${key} already names different content.`);
      return { ...runtimeIngressReceipt(cell, existing), reused: true };
    }
    if (typeof action.payload.taskId === "string" && typeof action.payload.executionId === "string") {
      const limit = projectedRepositorySettings(cell.projection)?.runtime.executionUsageLimit ?? 0,
        refusal = runtimeExecutionBudgetRefusal(
          cell.projection,
          {
            taskId: action.payload.taskId,
            executionId: action.payload.executionId,
            role: typeof action.payload.role === "string" ? action.payload.role : null,
          },
          limit > 0
            ? { ...executionRuntimeBudgetPolicy.defaultValue, maxTokens: limit }
            : executionRuntimeBudgetPolicy.defaultValue,
        );
      if (refusal) throw cell.cellCodedError(refusal.code, refusal.message);
    }
    if (typeof binding.source === "object" && binding.source.kind === "node") {
      const deviceLimit = deviceSpendLimitFromSettings(projectedRepositorySettings(cell.projection)?.runtime),
        deviceRefusal = runtimeDeviceSpendRefusal(cell.projection, binding.source.nodeId, deviceLimit);
      if (deviceRefusal) throw cell.cellCodedError(deviceRefusal.code, deviceRefusal.message);
    }
    const taskLease =
      typeof action.payload.taskId === "string" ? cell.projection.currentLease(action.payload.taskId) : null;
    if (
      action.payload.role !== "reviewer" &&
      taskLease !== null &&
      taskLease.phase !== "released" &&
      taskLease.executionId === action.payload.executionId &&
      typeof action.payload.taskId === "string"
    )
      requireTaskWriterAdmission(
        (query) => cell.projection.readDispatchLifecycle(query),
        action.payload.taskId,
        (code, message) => cell.cellCodedError(code, message),
      );
    // The lifecycle aggregate decides admission here, inside the writer, before the append.
    requireDispatchLifecycleAdmission(
      (query) => cell.projection.readDispatchLifecycle(query),
      {
        attemptGroupId: String(action.payload.attemptGroupId ?? action.payload.dispatchId),
        instanceId: cell.requiredCellText(action.payload.instanceId, "instanceId"),
        owner: dispatchOwner(binding.source).owner,
        capacity: cell.input.runtimeInstanceCapacities?.[String(action.payload.instanceId)],
        now: cell.now(),
      },
      (code, message) => cell.cellCodedError(code, message),
    );
  }
  const value = createAgentRuntimeEvent({
    eventId: `event-${createHash("sha256").update(action.opId).digest("hex")}`,
    workspaceRevision: (cell.store.readHead()?.revision ?? 0) + 1,
    opId: action.opId,
    type: action.type,
    actor: binding.actor,
    source: binding.source,
    occurredAt: cell.now(),
    payload: action.payload,
  }) as AgentRuntimeEventV1;
  const claims = runtimeEventContentClaims(value),
    blobs =
      action.resultBody === undefined
        ? []
        : claims.length === 1
          ? [{ ...claims[0]!, body: action.resultBody }]
          : (() => {
              throw cell.cellCodedError(
                "invalid_runtime_event",
                "Runtime dispatch content does not match a declared artifact.",
              );
            })();
  const requested = {
    event: value,
    plan: canonicalEventWritePlan(value, "agent-runtime/v1", value.opId),
    blobs,
  };
  const launchGeneration = action.dispatchContext?.launchGeneration;
  if (value.type === "runtime_dispatch_requested" && launchGeneration !== undefined) {
    const compile = getExecutableEntityAction("runtime_session_started")!.execution!.compile!,
      payload = value.payload,
      draft = compile({
        action: {
          kind: "runtime_session_started",
          runtimeSessionId: payload.runtimeSessionId,
          instanceId: payload.instanceId,
          installationId: payload.installationId,
          kindId: payload.kindId,
          definitionSnapshotRef: payload.definitionSnapshotRef,
          launchGeneration,
          attachable: true,
          ...(payload.taskId && payload.executionId
            ? { taskBinding: { taskId: payload.taskId, executionId: payload.executionId } }
            : {}),
        },
        actor: binding.actor,
        source: binding.source,
        session: resolveWriteSessionIdentity(binding, cell.projection),
        opId: `${action.opId}-started`,
        occurredAt: value.occurredAt,
        workspaceRevision: value.workspaceRevision + 1,
        currentEntity: cell.projection.readRuntimeSession(payload.runtimeSessionId),
      });
    if (draft.kind !== "runtime-session") throw cell.cellCodedError("invalid_runtime_event", "Session start required.");
    const started = compileRuntimeSessionDraft(draft);
    if ("noChanges" in started) throw cell.cellCodedError("invalid_runtime_event", "Session already exists.");
    // No dispatch becomes visible without its session: validate both before the single append.
    const receipt = commitRuntimeSessionBundle(
      cell.store,
      cell.projection,
      { ...started, preceding: [requested] },
      binding.authorizationDecision!,
      () => publicationKillpoints(cell.input.killpoint),
    );
    return {
      schema: "command-receipt/v2",
      ok: receipt.outcome === "applied",
      command: "runtime-ingress",
      ...receipt,
      opId: value.opId,
      event: value,
      ...(receipt.outcome === "applied" || receipt.outcome === "pending"
        ? { [writerLedgerCut]: cell.store.publication(started.event).cut }
        : {}),
    } as unknown as JsonObject;
  }
  const isInboxSettlement =
    value.type === "inbox_item_claimed" ||
    value.type === "inbox_item_completed" ||
    value.type === "inbox_item_failed" ||
    value.type === "inbox_item_dropped_stale";
  const plan = isInboxSettlement
    ? canonicalEventWritePlan(value, "inbox", value.payload.inboxId)
    : canonicalEventWritePlan(value, "agent-runtime/v1", value.opId);
  cell.store.append({
    event: value,
    plan,
    blobs,
  });
  cell.projection.apply(value, plan);
  return runtimeIngressReceipt(cell, value);
}

export function runtimeIngressReceipt(cell: RepoCellActionContext, value: AgentRuntimeEventV1): JsonObject {
  const publication = cell.store.publication(value),
    visible = publication.cut.opId === value.opId && publication.cut.revision === value.workspaceRevision;
  return {
    schema: "command-receipt/v2",
    ok: visible,
    command: "runtime-ingress",
    outcome: visible ? "applied" : "pending",
    opId: value.opId,
    revision: value.workspaceRevision,
    evidence: `event-object:${value.opId}`,
    visibility: "center",
    proof: {
      committedRevision: value.workspaceRevision,
      appliedCut: publication.cut.revision,
      durable: visible,
      canonicalVisible: visible,
      worktreeVisible: null,
    },
    event: value,
    [writerLedgerCut]: publication.cut,
  } as unknown as JsonObject;
}
