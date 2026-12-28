import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { makeTaskEventStore } from "@harness-anything/storage";
import {
  approvedReviewHistoryForExecution,
  consentedApprovedReviewForExecution,
  documentWorkspacePath,
  getExecutableEntityAction,
  resolveHarnessLayout,
  reviewDigest,
  taskCompletionAction,
  type WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import { validateGuiSubmission, type GuiSubmissionV1 } from "./protocol/daemon-protocol.contract.ts";
import {
  reviewJsonAllowedFields,
  reviewJsonFields,
  reviewResponsesDescription,
} from "./protocol/daemon-protocol-commands-task.ts";
import { validationDiagnostic } from "./protocol/daemon-protocol-validate-entities.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { gateChecks } from "./repo-cell-proof.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";
import type { PublicPublication, RepoTaskAction, Snapshot } from "./repo-cell-types.ts";
import { readWorkspaceText } from "./workspace-text-port.ts";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";
import { readCompletionContext } from "./task-completion-read.ts";
import { workRootOf } from "@harness-anything/application/internal/queries/workspace-scope-read.ts";

export function packetJson(
  value: unknown,
  fields: readonly string[],
  entity = "JSON packet",
  defaults: Readonly<Record<string, unknown>> = {},
  allowedFields = fields,
): { readonly value: Record<string, unknown>; readonly defaultedFields: readonly string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(requiredCellText(value, "jsonInput"));
  } catch {
    throw cellCodedError(
      "invalid_command",
      `Structured input must be one UTF-8 JSON object with required fields: ${fields.join(", ")}.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw cellCodedError(
      "invalid_command",
      `JSON packet requires an object with required fields: ${fields.join(", ")}.`,
    );
  const packet = parsed as Record<string, unknown>,
    present = Object.keys(packet),
    missing = fields.filter((field) => !present.includes(field)),
    defaultedDescription = Object.keys(defaults).join(", ") || "none";
  if (missing.length)
    throw cellCodedError("missing_field", `JSON packet is missing required fields: ${missing.join(", ")}.`, {
      kind: "validation",
      entity,
      field: missing[0]!,
      actual: "missing",
      expectation: `Required fields: ${fields.join(", ")}; defaulted when omitted: ${defaultedDescription}`,
    });
  const allowed = [...allowedFields, ...Object.keys(defaults)];
  if (present.some((field) => !allowed.includes(field)))
    throw cellCodedError("invalid_command", `JSON packet accepts only: ${allowed.join(", ")}.`);
  const defaultedFields = Object.keys(defaults).filter((field) => !Object.hasOwn(packet, field));
  return { value: { ...defaults, ...packet }, defaultedFields };
}

function canonicalPathIfPresent(target: string): string {
  const pending: string[] = [];
  let current = target;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    pending.unshift(path.basename(current));
    current = parent;
  }
  return existsSync(current) ? path.join(realpathSync.native(current), ...pending) : target;
}

export function workspaceText(rootDir: string, requestedValue: unknown, field: string): string {
  const requested = requiredCellText(requestedValue, field),
    canonicalRoot = canonicalPathIfPresent(rootDir),
    layout = resolveHarnessLayout(canonicalRoot),
    tasksRoot = canonicalPathIfPresent(layout.tasksRoot),
    authoredRoot = canonicalPathIfPresent(layout.authoredRoot),
    absolute = canonicalPathIfPresent(path.resolve(canonicalRoot, requested)),
    relativeToTasks = path.relative(tasksRoot, absolute);
  if (
    relativeToTasks === "" ||
    (!path.isAbsolute(relativeToTasks) && relativeToTasks !== ".." && !relativeToTasks.startsWith(`..${path.sep}`))
  )
    return new TextDecoder("utf-8", { fatal: true }).decode(
      readAuthoredDocumentBytes(authoredRoot, path.relative(authoredRoot, absolute)),
    );
  return readWorkspaceText(rootDir, requested, field);
}

export function readPacketSource(rootDir: string, action: Readonly<Record<string, unknown>>): string {
  const fromFile = action.fromFile !== undefined,
    jsonInput = action.jsonInput !== undefined;
  if (fromFile === jsonInput)
    throw cellCodedError(
      "invalid_command",
      "Use exactly one structured input source: --from-file <path> or --json-input <json>.",
    );
  return fromFile
    ? workspaceText(rootDir, action.fromFile, "fromFile")
    : requiredCellText(action.jsonInput, "jsonInput");
}

export function packetRecord(
  rootDir: string,
  action: Readonly<Record<string, unknown>>,
  fields: readonly string[],
  entity?: string,
  defaults?: Readonly<Record<string, unknown>>,
  allowedFields?: readonly string[],
): {
  readonly value: Record<string, unknown>;
  readonly digest: `sha256:${string}`;
  readonly defaultedFields: readonly string[];
} {
  const body = readPacketSource(rootDir, action);
  const parsed = packetJson(body, fields, entity, defaults, allowedFields);
  return {
    value: parsed.value,
    digest: packetDigest(body),
    defaultedFields: parsed.defaultedFields,
  };
}

export function reviewPacket(
  rootDir: string,
  action: RepoTaskAction,
): {
  readonly value: Record<string, unknown>;
  readonly digest: `sha256:${string}`;
} {
  // Local CLI sources are resolved here; fleet has already resolved the same packet on the edge.
  // Envelope fields come from the action authority, while the packet still receives the exact checks below.
  const envelopeFields = new Set(
    getExecutableEntityAction("task-review-execution")!
      .input.fields.filter((field) => !reviewJsonAllowedFields.includes(field.field))
      .map((field) => field.field),
  );
  const body =
    action.fromFile !== undefined || action.jsonInput !== undefined
      ? readPacketSource(rootDir, action)
      : JSON.stringify(
          Object.fromEntries(
            Object.entries(action).filter(([field]) => field !== "kind" && !envelopeFields.has(field)),
          ),
        );
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body) as unknown,
      requiredFields = new Set(reviewJsonFields),
      allowedFields = new Set([
        ...reviewJsonAllowedFields,
        "externalCompletionAnchor",
        "noDispatchReason",
        "noIndependentReview",
        "noIndependentReviewReason",
      ]),
      present = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [],
      hasRequired = [...requiredFields].every((field) => present.includes(field));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !hasRequired ||
      present.some((field) => !allowedFields.has(field))
    )
      throw new Error("unexpected fields");
    value = parsed as Record<string, unknown>;
  } catch {
    throw cellCodedError(
      "invalid_command",
      `Review JSON requires exactly the declared fields. Required: ${reviewJsonFields.join(", ")}. ` +
        `Also accepted: ${reviewJsonAllowedFields.filter((field) => !reviewJsonFields.includes(field)).join(", ")}. ` +
        "For review qualification use " +
        "externalCompletionAnchor and noDispatchReason, or noIndependentReview and noIndependentReviewReason.",
    );
  }
  return {
    value,
    digest: packetDigest(body),
  };
}

export function reviewResponsePacket(
  rootDir: string,
  action: RepoTaskAction,
): { readonly value: readonly Record<string, unknown>[]; readonly digest: `sha256:${string}` } {
  // Fleet command frames carry the packet fields directly after the closed wire validator
  // expands the declared JSON schema. Local CLI actions keep the file/stdin source instead.
  const directResponses = action.responses,
    body = Array.isArray(directResponses)
      ? JSON.stringify({ responses: directResponses })
      : readPacketSource(rootDir, action);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw cellCodedError("invalid_command", "Review response JSON must be an object with a responses array.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Object.keys(parsed).every((key) => key === "responses")
  )
    throw cellCodedError("invalid_command", "Review response JSON accepts only responses.");
  const responses = (parsed as { readonly responses?: unknown }).responses;
  if (!Array.isArray(responses) || responses.length === 0)
    throw cellCodedError("missing_field", "Review response JSON requires a non-empty responses array.");
  const allowed = new Set(["reviewId", "findingId", "disposition", "rationale"]);
  for (const [index, response] of responses.entries()) {
    if (
      !response ||
      typeof response !== "object" ||
      Array.isArray(response) ||
      Object.keys(response).some((key) => !allowed.has(key)) ||
      !Object.keys(response).every((key) => Object.hasOwn(response, key)) ||
      typeof (response as Record<string, unknown>).reviewId !== "string" ||
      typeof (response as Record<string, unknown>).findingId !== "string" ||
      typeof (response as Record<string, unknown>).rationale !== "string" ||
      !["adopt", "rebut"].includes(String((response as Record<string, unknown>).disposition))
    )
      throw cellCodedError("invalid_command", `responses[${index}] is invalid: ${reviewResponsesDescription}.`);
  }
  return { value: responses as readonly Record<string, unknown>[], digest: packetDigest(body) };
}

function packetDigest(body: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

/**
 * The optional review-qualification fields a RecordReview command carries when a same-person
 * review is justified without a dispatch: an external completion anchor, or an explicit
 * no-independent-review weak mark. Kept beside the packet field-set validation so the two field
 * families stay described in one place.
 */
export function reviewQualificationFields(value: Record<string, unknown>): {
  readonly externalCompletionAnchor?: string;
  readonly noDispatchReason?: string;
  readonly noIndependentReview?: boolean;
  readonly noIndependentReviewReason?: string;
} {
  return {
    ...(value.externalCompletionAnchor === undefined
      ? {}
      : {
          externalCompletionAnchor: requiredCellText(value.externalCompletionAnchor, "externalCompletionAnchor"),
          noDispatchReason: requiredCellText(value.noDispatchReason, "noDispatchReason"),
        }),
    ...(value.noIndependentReview === undefined
      ? {}
      : {
          noIndependentReview: value.noIndependentReview === true,
          noIndependentReviewReason: requiredCellText(value.noIndependentReviewReason, "noIndependentReviewReason"),
        }),
  };
}

export function submissionPacket(action: RepoTaskAction): GuiSubmissionV1 {
  if (action.fromFile !== undefined || action.jsonInput !== undefined)
    throw cellCodedError("invalid_command", "Write closeout.md, then run ha task submit without JSON input.");
  const value = action.submission,
    issues = validateGuiSubmission(value);
  if (issues.length)
    throw cellCodedError("invalid_submission", issues.join("; "), validationDiagnostic(issues[0]!) ?? undefined);
  return value as unknown as GuiSubmissionV1;
}

/**
 * A low effective tier closes the review gate. The receipt says so on its own: without this line a
 * single session can submit and complete a low-tier task with no visible sign that independent
 * review was skipped. The actor comes from the task creator already in the ledger; no new stored
 * declaration field is added.
 */
function reviewWaiverLine(
  task: Snapshot["task"],
  execution: Snapshot["executions"][number] | undefined,
): string | null {
  const submission = execution?.submission;
  if (!submission || submission.completionContract.closeoutGates.review !== false) return null;
  const effectiveTier = submission.riskTierAssessment?.effectiveTier ?? task?.metadata?.riskTier ?? "medium";
  if (effectiveTier !== "low") return null;
  const creator = task?.createdBy,
    declaredBy = creator === undefined ? null : (creator.executor?.id ?? creator.principal.personId);
  return (
    "review waived: effective risk tier low (" +
    (declaredBy === null ? "declared tier source: task metadata" : `declared by ${declaredBy}`) +
    ")"
  );
}

export function lifecycleReceipt(
  cell: Pick<RepoCellOperationalContext, "layout" | "projection" | "rootDir">,
  event: Extract<ReturnType<ReturnType<typeof makeTaskEventStore>["readEvent"]>, { readonly schema: "task-event/v1" }>,
  snapshot: Snapshot,
  publication: PublicPublication,
  proof: NonNullable<WriteReceipt["proof"]>,
  authorizationDecision: WriteReceipt["authorizationDecision"] = undefined,
): WriteReceipt {
  const executionId = "execution" in event.payload ? (event.payload.execution?.executionId ?? null) : null,
    execution = snapshot.executions.find((value) => value.executionId === executionId),
    reviews = execution?.submission ? approvedReviewHistoryForExecution(snapshot.reviews, execution) : [],
    selected = execution?.submission
      ? consentedApprovedReviewForExecution(snapshot.reviews, snapshot.consents, execution, snapshot.reviewDispositions)
      : undefined,
    eventReview =
      event.type === "review_recorded" || event.type === "review_consent_recorded" ? event.payload.review : undefined,
    receiptReview = eventReview ?? selected?.review ?? (reviews.length === 1 ? reviews[0] : undefined),
    reviewId =
      event.type === "submission_returned" ? (event.payload.reviewId ?? null) : (receiptReview?.reviewId ?? null),
    to = `${snapshot.task?.status ?? "missing"}/${snapshot.task?.currentNode ?? "missing"}`,
    from =
      event.type === "execution_started"
        ? "planned/implementation"
        : event.type === "execution_submitted" && event.payload.supersedesSubmissionId === undefined
          ? "active/implementation"
          : event.type === "execution_annotated" || event.type === "task_authority_transferred"
            ? to
            : "in_review/review",
    checks = gateChecks(snapshot, executionId ?? ""),
    nextCommand =
      taskCompletionAction(
        snapshot,
        readCompletionContext(cell.projection, event.taskId, snapshot, "ready", cell.rootDir),
        executionId ?? undefined,
      )?.action ?? null,
    // A parentTaskId amend hands the task to a different work; the receipt names where it landed.
    movedWorkRoot =
      event.type === "task_amended" && event.payload.mutation.fields.includes("parentTaskId")
        ? (workRootOf(cell.projection, event.taskId)?.taskId ?? event.taskId)
        : null,
    // A submitted code cut must still be published. `ha task push` reuses the one PR update path,
    // which replaces the marked submission-facts block from this frozen submission, so a rework can
    // never leave the previous delivery commit on the PR body. Artifact-only cuts have no branch.
    submittedCommit =
      event.type === "execution_submitted" ? (event.payload.execution.submission?.commitSha ?? null) : null,
    next = [
      ...(nextCommand
        ? [
            {
              command: nextCommand,
            },
          ]
        : []),
      // Publish last: it is the recovery lane next to the completion step this receipt already
      // named, not a replacement for the review/merge evidence the task's own lifecycle requires.
      ...(submittedCommit === null
        ? []
        : [
            {
              command: `ha task push ${event.taskId}`,
              reason: "publish this submitted cut; an existing PR body's submission-facts block refreshes from it",
            },
          ]),
      ...(movedWorkRoot !== null
        ? [{ command: `ha work show ${movedWorkRoot}`, reason: "the task's work after the move" }]
        : []),
    ],
    changedPaths = (event.payload.documentClaims ?? []).map((claim) =>
      documentWorkspacePath(cell.rootDir, claim.path, cell.layout),
    ),
    waiver = reviewWaiverLine(snapshot.task, execution),
    summary =
      event.type === "execution_annotated"
        ? `task-annotate: ${event.payload.annotation.kind} (execution: ${executionId})`
        : event.type === "execution_submitted" && event.payload.supersedesSubmissionId !== undefined
          ? "task-submit: amended; prior Review and consent pins are stale until reviewed or explicitly " +
            "consented again."
          : event.type === "execution_submitted"
            ? `task-submit: submitted (execution: ${executionId})`
            : event.type === "task_authority_transferred"
              ? `task-transfer-owner: ${event.payload.previousOwner.principal.personId} -> ${event.payload.newOwner.principal.personId}`
              : undefined,
    // Submit and complete are the two receipts that close a cut; only they carry the waiver notice.
    noticedSummary =
      waiver !== null && (event.type === "execution_submitted" || event.type === "task_completed")
        ? `${summary ?? "task-complete: applied"}\n${waiver}`
        : summary;
  return {
    outcome: "applied",
    opId: event.opId,
    revision: event.workspaceRevision,
    evidence: `event-object:${event.opId};files:${changedPaths.join(",")}`,
    visibility: "center",
    proof,
    ...(authorizationDecision === undefined ? {} : { authorizationDecision }),
    taskId: event.taskId,
    executionId,
    reviewId,
    reviewDigest: receiptReview ? reviewDigest(receiptReview) : null,
    contentDigest: receiptReview?.contentDigest ?? null,
    transition: { from, to },
    gateChecks: checks,
    next,
    changedPaths,
    eventId: event.eventId,
    ...publication,
    worktreeVisible: true,
    ...(noticedSummary ? { summary: noticedSummary } : {}),
  } as WriteReceipt;
}
