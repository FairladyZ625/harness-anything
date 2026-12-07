import { createHash } from "node:crypto";
import { makeTaskEventStore } from "@harness-anything/storage";
import {
  currentSubmittedExecutions,
  getExecutableEntityAction,
  heldLeaseForExecutionActor,
  isDomainStatus,
  normalizeTaskLifecycleCommand,
  reviewDigest,
  reviewFindingCategories,
  reviewsForExecution,
  reviewFindingLabels,
  reviewReverifyModes,
  submissionDigest,
  type ReviewFindingCategory,
  type ReviewFindingLabel,
  type ReviewReverifyMode,
  type ReviewFindingV1,
  type TaskLifecycleCommand,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import {
  validateReviewDecisionChecks,
  type ReviewDecisionCheckV1,
} from "@harness-anything/kernel/internal/domain/review.ts";
import { type DaemonGuiReadResultMap } from "./protocol/daemon-protocol.contract.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import {
  assertCurrentSubmittedExecution,
  explicitExecutionId,
  reviewExecutionSelection,
  reviewConsentSelection,
  uniqueDerivedExecutionId,
} from "./repo-cell-execution-selection.ts";
import {
  reviewPacket,
  reviewQualificationFields,
  reviewResponsePacket,
  submissionPacket,
} from "./repo-cell-packets.ts";
import { assertPhysicalReviewReport, reviewerArtifactFiles } from "./reviewer-artifact-publication.ts";
import { actorHint, operationId } from "./repo-cell-proof.ts";
import { reviewVerdict } from "./repo-cell-review-lint.ts";
import { cellStringList, requiredCellText } from "./repo-cell-settlement.ts";
import type {
  DaemonGuiReadHandlers,
  RepoCellBinding,
  RepoCellReadMethod,
  RepoTaskAction,
  Snapshot,
} from "./repo-cell-types.ts";

/** `--resolved-by` names either an accepted sibling task or an immutable commit already on the
 * published default branch. The daemon proof, not this syntax check, proves the commit is on main. */
const resolutionCommitSha = /^[0-9a-f]{40}$/u;

export function dispatchRead<M extends RepoCellReadMethod>(
  handlers: DaemonGuiReadHandlers,
  method: M,
  payload: Readonly<Record<string, unknown>>,
  binding?: RepoCellBinding,
): DaemonGuiReadResultMap[M] {
  return handlers[method](payload, binding);
}

/** The execution id a start will commit. Shared by the command builder and the pre-write worktree
 * binding so the marker the start writes names the same execution the lifecycle event will. */
export function startExecutionId(
  action: RepoTaskAction,
  binding: RepoCellBinding,
  workspaceId: string,
  expectedRevision: number,
  snapshot: Snapshot,
): string {
  return typeof action.executionId === "string" && action.executionId
    ? action.executionId
    : (snapshot.executions.find((value) => value.iteration === snapshot.task?.iteration && value.state === "active")
        ?.executionId ?? `exe_${operationId(action, binding, workspaceId, expectedRevision).slice(-26)}`);
}

export function buildCommand(
  action: RepoTaskAction,
  taskId: string,
  binding: RepoCellBinding,
  workspaceId: string,
  expectedRevision: number,
  rootDir: string,
  snapshot: Snapshot,
  packagePath: string | null,
  carriedReport?: { readonly path: string; readonly body: string },
  projection?: Pick<TaskProjectionQueries, "readDocument">,
): Omit<TaskLifecycleCommand, "eventId" | "workspaceRevision" | "occurredAt"> {
  const bound = {
      workspaceId,
      actor: binding.actor,
      source: binding.source,
      expectedRevision,
    },
    lifecycleAction = getExecutableEntityAction(action.kind)?.execution?.lifecycle;
  if (lifecycleAction?.coordination === "reserve") {
    const executionId = startExecutionId(action, binding, workspaceId, expectedRevision, snapshot);
    return normalizeTaskLifecycleCommand(bound, {
      type: lifecycleAction.commandType,
      taskId,
      [lifecycleAction.targetIdField]: executionId,
      ...(Number.isSafeInteger(action.ttlMs) ? { ttlMs: action.ttlMs as number } : {}),
      ...(typeof action.stackOn === "string" ? { stackOn: action.stackOn } : {}),
      ...(typeof action.arrangementId === "string" ? { arrangementId: action.arrangementId } : {}),
    } as Parameters<typeof normalizeTaskLifecycleCommand>[1]);
  }
  if (action.kind === "task-transition") {
    const status = String(action.status);
    if (!isDomainStatus(status))
      throw cellCodedError(
        "invalid_transition",
        "Use planned, active, blocked, in_review, done, or cancelled as the target status.",
      );
    const reason = typeof action.reason === "string" && action.reason.trim() ? action.reason.trim() : "";
    return normalizeTaskLifecycleCommand(bound, {
      type: "TransitionTask",
      taskId,
      status,
      reason,
      force: action.force === true,
    });
  }
  if (lifecycleAction?.commandType === "ReworkTask") {
    const requestedExecutionId = explicitExecutionId(action),
      hasHandoff = typeof action.handoffId === "string";
    if ((action.takeover === true || hasHandoff) && !requestedExecutionId)
      throw cellCodedError(
        "invalid_command",
        "Takeover requires --execution-id and --submission-digest naming the target cut.",
      );
    const executionId =
      requestedExecutionId ??
      uniqueDerivedExecutionId(
        currentSubmittedExecutions(snapshot),
        "Current submitted execution",
        `Run ha task show ${taskId}; only a current submitted execution can be returned.`,
        (candidate) => `ha task rework ${taskId} --execution-id ${candidate} --reason <why>`,
      );
    if (requestedExecutionId && action.takeover !== true && !hasHandoff)
      assertCurrentSubmittedExecution(snapshot, taskId, requestedExecutionId);
    const submitted = currentSubmittedExecutions(snapshot).find((value) => value.executionId === executionId),
      currentReviews = submitted ? reviewsForExecution(snapshot.reviews, submitted) : [],
      requestedReviewId =
        typeof action.reviewId === "string" ? requiredCellText(action.reviewId, "reviewId") : undefined,
      review = requestedReviewId
        ? currentReviews.find((value) => value.reviewId === requestedReviewId)
        : currentReviews.at(-1);
    if (requestedReviewId && !review)
      throw cellCodedError(
        "invalid_transition",
        `Review ${requestedReviewId} does not belong to the current submitted cut.`,
      );
    return normalizeTaskLifecycleCommand(bound, {
      type: "ReworkTask",
      taskId,
      executionId,
      ...(review ? { reviewId: review.reviewId } : {}),
      reason: requiredCellText(action.reason, "reason"),
      ...(action.takeover === true
        ? {
            takeover: true as const,
            submissionDigest: requiredCellText(action.submissionDigest, "submissionDigest") as `sha256:${string}`,
            ...(typeof action.agentId === "string" ? { agentId: action.agentId } : {}),
            ...(typeof action.runtimeInstanceId === "string" ? { runtimeInstanceId: action.runtimeInstanceId } : {}),
            ...(typeof action.model === "string" ? { model: action.model } : {}),
          }
        : {}),
      ...(hasHandoff ? { handoffId: requiredCellText(action.handoffId, "handoffId") } : {}),
    });
  }
  if (lifecycleAction?.commandType === "SubmitExecution") {
    const amendment = action.amend === true,
      ownerAmendment = action.asOwner === true,
      held = heldLeaseForExecutionActor(snapshot, undefined, binding.actor),
      flags = `${amendment ? " --amend" : ""}`,
      requestedExecutionId = explicitExecutionId(action),
      executionId =
        requestedExecutionId ??
        uniqueDerivedExecutionId(
          amendment ? currentSubmittedExecutions(snapshot) : held ? [held] : [],
          amendment ? "Current submitted execution" : "Authenticated active-lease execution",
          amendment
            ? `Run ha task show ${taskId}; only a current submitted execution can be amended.`
            : snapshot.lease
              ? `The authenticated holder (${actorHint(snapshot.lease.actor)}) must run ` +
                `ha task submit ${taskId}, or ha task release ${taskId}.`
              : `Run ha task start ${taskId}, then retry ha task submit ${taskId}.`,
          (candidate) => `ha task submit ${taskId} --execution-id ${candidate}${flags}`,
        );
    if (amendment && requestedExecutionId) assertCurrentSubmittedExecution(snapshot, taskId, requestedExecutionId);
    return normalizeTaskLifecycleCommand(bound, {
      type: "SubmitExecution",
      taskId,
      executionId,
      submission: submissionPacket(action),
      ...(amendment ? { amend: true as const } : {}),
      ...(ownerAmendment ? { asOwner: true as const } : {}),
    });
  }
  if (lifecycleAction?.commandType === "RecordReview") {
    const packet = reviewPacket(rootDir, action),
      selection = reviewExecutionSelection(action, snapshot, taskId),
      reviewId = requiredCellText(action.reviewId, "reviewId"),
      // A dispatched reviewer writes its report into the checkout the mission named; validate
      // that physical file rather than a canonical copy the sandbox could not write.
      physicalReport =
        packagePath === null || !reviewId.startsWith("review-")
          ? undefined
          : reviewerArtifactFiles({
              rootDir,
              packagePath,
              dispatchId: reviewId.slice("review-".length),
              fromFile: action.fromFile,
            })?.reportAbsolute,
      fields = {
        type: "RecordReview" as const,
        taskId,
        executionId: selection.executionId,
        reviewId,
        verdict: reviewVerdict(packet.value.verdict),
        reason: requiredCellText(packet.value.reason, "reason"),
        evidenceChecked: cellStringList(packet.value.evidenceChecked),
        ...reviewQualificationFields(packet.value),
        commitSha: selection.commitSha,
        iteration: selection.iteration,
        contentDigest: packet.digest,
        submissionDigest: selection.submissionDigest,
        findings: reviewFindings(packet.value.findings, "findings"),
        resolutions: reviewResolutions(packet.value.resolutions),
        ...(packet.value.decisionChecks === undefined
          ? {}
          : { decisionChecks: reviewDecisionChecks(packet.value.decisionChecks) }),
        ...(packet.value.reviewMode === undefined ? {} : { reviewMode: requiredReviewMode(packet.value.reviewMode) }),
        ...(packet.value.reviewModeReason === undefined
          ? {}
          : { reviewModeReason: requiredCellText(packet.value.reviewModeReason, "reviewModeReason") }),
      };
    assertPhysicalReviewReport({
      rootDir,
      packagePath,
      reviewId,
      subject: `Task ${taskId}`,
      retry: `ha task review-execution ${taskId} --review-id ${reviewId}`,
      ...(physicalReport === undefined ? {} : { physicalReport }),
      ...(carriedReport ? { carriedReport } : {}),
    });
    return normalizeTaskLifecycleCommand(bound, fields);
  }
  if (action.kind === "task-review-consent") {
    const allowed = [
      "kind",
      "taskId",
      "executionId",
      "reviewId",
      "dispose",
      "rationale",
      "expectedVersion",
      "commandType",
    ];
    if (Object.keys(action).some((name) => !allowed.includes(name)))
      throw cellCodedError("invalid_command", "Consent derives its identity and digests from the recorded Review.");
    const selected = reviewConsentSelection(action, snapshot, taskId),
      executionId = selected.executionId,
      reviewId = selected.reviewId;
    // Derive both digests from the revision-pinned Review; kernel binding validation still runs.
    // A disposed earlier-round review is the owner-verify citation (dec_BEFCF7D0484E901F187C2C8EC6
    // CH2); the kernel consent transition decides whether that round may be cited.
    const executionReviews = snapshot.reviews.filter((value) => value.executionId === executionId),
      recorded =
        executionReviews.find((value) => value.reviewId === reviewId) ??
        (Array.isArray(action.dispose) && action.dispose.includes(reviewId)
          ? snapshot.reviews.find((value) => value.reviewId === reviewId)
          : undefined);
    if (!executionReviews.length && !recorded)
      throw cellCodedError(
        "invalid_transition",
        [
          "Execution ",
          `${executionId}`,
          " has no recorded Review; run ha task review-execution ",
          `${taskId}`,
          " --execution-id ",
          `${executionId}`,
          " --review-id <id> --from-file <review.json> first.",
        ].join(""),
      );
    if (!recorded)
      throw cellCodedError(
        "invalid_command",
        [
          "Review ",
          `${reviewId}`,
          " is not recorded for execution ",
          `${executionId}`,
          "; choose one of ",
          `${executionReviews.map((value) => value.reviewId).join(", ")}`,
          ".",
        ].join(""),
      );
    const current = snapshot.executions.find((value) => value.executionId === executionId);
    if (!current?.submission) throw cellCodedError("invalid_transition", "Consent requires a submitted execution cut.");
    assertPhysicalReviewReport({
      rootDir,
      packagePath,
      reviewId,
      subject: `Task ${taskId}`,
      retry: `ha task complete ${taskId} --consent`,
      ...(projection ? { projection } : {}),
    });
    return normalizeTaskLifecycleCommand(bound, {
      type: "RecordReviewConsent",
      taskId,
      executionId,
      reviewId,
      consentId: `consent-${createHash("sha256")
        .update(
          [
            taskId,
            executionId,
            String(current.iteration),
            submissionDigest(current.submission),
            reviewDigest(recorded),
            ...(Array.isArray(action.dispose) ? [...action.dispose].sort().map(String) : []),
            typeof action.rationale === "string" ? action.rationale : "",
          ].join("\0"),
        )
        .digest("hex")
        .slice(0, 24)}`,
      reviewDigest: reviewDigest(recorded),
      contentDigest: recorded.contentDigest,
      ...(Array.isArray(action.dispose) && action.dispose.every((value) => typeof value === "string")
        ? { disposedReviewIds: action.dispose }
        : {}),
      ...(typeof action.rationale === "string" ? { rationale: action.rationale } : {}),
    });
  }
  if (lifecycleAction?.commandType === "RespondReview") {
    const packet = reviewResponsePacket(rootDir, action);
    return normalizeTaskLifecycleCommand(bound, {
      type: "RespondReview",
      taskId,
      executionId: requiredCellText(action.executionId, "executionId"),
      responses: packet.value.map((response) => ({
        reviewId: requiredCellText(response.reviewId, "reviewId"),
        findingId: requiredCellText(response.findingId, "findingId"),
        disposition: response.disposition as "adopt" | "rebut",
        rationale: requiredCellText(response.rationale, "rationale"),
      })),
    });
  }
  if (lifecycleAction?.commandType === "CompleteTask")
    return normalizeTaskLifecycleCommand(bound, {
      type: "CompleteTask",
      taskId,
      executionId: typeof action.executionId === "string" ? action.executionId : "",
      ...(typeof action.resolvedBy === "string"
        ? {
            resolution: resolutionCommitSha.test(action.resolvedBy)
              ? {
                  resolvedByCommit: action.resolvedBy,
                  rationale: requiredCellText(action.resolutionRationale, "resolution-rationale"),
                  factRef: requiredCellText(action.resolutionFact, "resolution-fact"),
                }
              : {
                  resolvedByTaskId: action.resolvedBy,
                  rationale: requiredCellText(action.resolutionRationale, "resolution-rationale"),
                  factRef: requiredCellText(action.resolutionFact, "resolution-fact"),
                },
          }
        : {}),
      ...(Array.isArray(action.factRetirementAttestations) && action.factRetirementAttestations.length
        ? {
            factRetirementAttestations: action.factRetirementAttestations as unknown as Extract<
              TaskLifecycleCommand,
              { readonly type: "CompleteTask" }
            >["factRetirementAttestations"],
          }
        : {}),
    });
  if (lifecycleAction?.commandType === "TransferTaskAuthority")
    return normalizeTaskLifecycleCommand(bound, {
      type: "TransferTaskAuthority",
      taskId,
      toPersonId: requiredCellText(action.to, "to"),
      rationale: requiredCellText(action.rationale, "rationale"),
    });
  throw cellCodedError(
    "unsupported_command",
    "No domain contract exists for this write command; run the leaf --help and select a supported repair command.",
  );
}

function reviewDecisionChecks(value: unknown): readonly ReviewDecisionCheckV1[] {
  const issues = validateReviewDecisionChecks(value);
  if (issues.length > 0) throw cellCodedError("invalid_command", issues.map(({ message }) => message).join(". "));
  return value as readonly ReviewDecisionCheckV1[];
}

function requiredReviewMode(value: unknown): "full" | "incremental_diff" {
  if (value !== "full" && value !== "incremental_diff")
    throw cellCodedError("invalid_command", "reviewMode must be full or incremental_diff.");
  return value;
}

function reviewFindings(value: unknown, field: string): readonly ReviewFindingV1[] {
  if (!Array.isArray(value)) throw cellCodedError("invalid_command", `${field} must be an array.`);
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw cellCodedError("invalid_command", `${field}[${index}] must be an object.`);
    const row = item as Record<string, unknown>,
      findingId = requiredCellText(row.findingId, `${field}[${index}].findingId`),
      text = requiredCellText(row.text, `${field}[${index}].text`);
    if (typeof row.blocking !== "boolean")
      throw cellCodedError("invalid_command", `${field}[${index}].blocking must be boolean.`);
    const category = optionalFindingCategory(row.category, `${field}[${index}].category`),
      label = optionalFindingLabel(row.label, `${field}[${index}].label`),
      evidenceDigest = optionalEvidenceDigest(row.evidenceDigest, `${field}[${index}].evidenceDigest`),
      priorFindingRefs = optionalFindingRefs(row.priorFindingRefs, `${field}[${index}].priorFindingRefs`),
      reverify = optionalFindingReverify(row.reverify, `${field}[${index}].reverify`);
    return {
      findingId,
      blocking: row.blocking,
      text,
      ...(row.anchor === undefined ? {} : { anchor: requiredCellText(row.anchor, `${field}[${index}].anchor`) }),
      ...(category === undefined ? {} : { category }),
      ...(label === undefined ? {} : { label }),
      ...(evidenceDigest === undefined ? {} : { evidenceDigest }),
      ...(priorFindingRefs === undefined ? {} : { priorFindingRefs }),
      ...(reverify === undefined ? {} : { reverify }),
    };
  });
}

function optionalFindingReverify(value: unknown, field: string): ReviewReverifyMode | undefined {
  if (value === undefined) return undefined;
  if (!reviewReverifyModes.includes(value as ReviewReverifyMode))
    throw cellCodedError("invalid_command", `${field} must be one of ${reviewReverifyModes.join(", ")}.`);
  return value as ReviewReverifyMode;
}

function optionalFindingCategory(value: unknown, field: string): ReviewFindingCategory | undefined {
  if (value === undefined) return undefined;
  if (!reviewFindingCategories.includes(value as ReviewFindingCategory))
    throw cellCodedError("invalid_command", `${field} must be one of ${reviewFindingCategories.join(", ")}.`);
  return value as ReviewFindingCategory;
}

function optionalFindingLabel(value: unknown, field: string): ReviewFindingLabel | undefined {
  if (value === undefined) return undefined;
  if (!reviewFindingLabels.includes(value as ReviewFindingLabel))
    throw cellCodedError("invalid_command", `${field} must be one of ${reviewFindingLabels.join(", ")}.`);
  return value as ReviewFindingLabel;
}

function optionalEvidenceDigest(value: unknown, field: string): `sha256:${string}` | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(value))
    throw cellCodedError("invalid_command", `${field} must be a sha256 digest.`);
  return value as `sha256:${string}`;
}

function optionalFindingRefs(value: unknown, field: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== "string" || !entry.trim()))
    throw cellCodedError("invalid_command", `${field} must be a non-empty array of finding references.`);
  return value as readonly string[];
}

function reviewResolutions(value: unknown): readonly {
  readonly reviewId: string;
  readonly findingId: string;
  readonly resolution: "upheld" | "withdrawn";
}[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw cellCodedError("invalid_command", "resolutions must be an array.");
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw cellCodedError("invalid_command", `resolutions[${index}] must be an object.`);
    const row = item as Record<string, unknown>,
      reviewId = requiredCellText(row.reviewId, `resolutions[${index}].reviewId`),
      findingId = requiredCellText(row.findingId, `resolutions[${index}].findingId`),
      resolution = requiredCellText(row.resolution, `resolutions[${index}].resolution`);
    if (resolution !== "upheld" && resolution !== "withdrawn")
      throw cellCodedError("invalid_command", `resolutions[${index}].resolution must be upheld or withdrawn.`);
    return { reviewId, findingId, resolution };
  });
}

export function withServerMeta(
  command: Omit<TaskLifecycleCommand, "eventId" | "workspaceRevision" | "occurredAt">,
  existing: ReturnType<ReturnType<typeof makeTaskEventStore>["readTaskEvent"]>,
  revision: number,
  occurredAt: string,
): TaskLifecycleCommand {
  return {
    ...command,
    eventId: existing?.eventId ?? `event-${createHash("sha256").update(command.opId).digest("hex")}`,
    workspaceRevision: existing?.workspaceRevision ?? revision + 1,
    occurredAt: existing?.occurredAt ?? occurredAt,
  } as TaskLifecycleCommand;
}
