import { createTaskEvent } from "./task-lifecycle-event.ts";
import { clearExecutionArrangement } from "./task-execution-arrangement.ts";
import { isNativeCommitSha, submissionDigest } from "./execution.ts";
import { digest } from "./digest.ts";
import type { ExecutionV1 } from "./execution.ts";
import { reviewDigest } from "./review.ts";
import {
  validateReviewDecisionChecks,
  validateReviewFindings,
  validateReviewResolutions,
  validateTaskReviewResponseV1,
} from "./review.ts";
import type { ReviewConsentV1, ReviewDispositionV1, ReviewV1, TaskReviewResponseV1 } from "./review.ts";
import { describeReviewConsentConflicts, reviewConsentConflicts } from "./review-consent-validity.ts";
import { reviewFindingReverifyIssues, reviewReverifyRoute } from "./review-reverify.ts";
import type { ContractValidationIssue, TaskV2 } from "./task.ts";
import type { TaskEdgeTaken } from "./task-graph.ts";
import { isNonEmptyString } from "./write-chain.contract.ts";
import { stableStringify } from "../integrity/stable-hash.ts";
import type {
  ReviewConsentRecordedEvent,
  ReviewConsentOverrideRecordedEvent,
  ReviewRecordedEvent,
  TaskReviewRespondedEvent,
  TaskCompletedEvent,
} from "./task-lifecycle-event.ts";
import { isSameExecution } from "./actor-domain-services.ts";
import { closeoutReadiness } from "./closeout-readiness.ts";
import { isValidCloseoutGateRecord } from "./settings-closeout.ts";
import { validFactStillHoldsAttestation } from "./fact-retirement-readiness.ts";
import type {
  CompleteTaskCommand,
  CompleteTaskProof,
  RecordReviewCommand,
  RecordReviewConsentCommand,
  RespondReviewCommand,
  ReviewConsentProof,
  ReviewProof,
  ReviewResponseProof,
  TaskLifecycleSnapshot,
  Transition,
} from "./task-lifecycle-contract-internal-types.ts";
import {
  canonicalGateReceipts,
  execution,
  lifecycleContractIssue,
  replaceExecution,
  revisionIssues,
  takeEdge,
} from "./task-lifecycle-contract-support.ts";

// Review, consent, and completion transition definitions.
function reviewIssues(
  snapshot: TaskLifecycleSnapshot,
  command: RecordReviewCommand,
  proof: Partial<ReviewProof>,
): ContractValidationIssue[] {
  const issues = revisionIssues(snapshot, command),
    current = execution(snapshot, command.executionId);
  if (
    snapshot.task?.status !== "in_review" ||
    snapshot.task.currentNode !== "review" ||
    current?.state !== "submitted" ||
    !current.submission
  )
    issues.push(lifecycleContractIssue("invalid_transition", "Review requires the current submitted execution"));
  else if (snapshot.reviews.some((value) => value.reviewId === command.reviewId))
    issues.push(lifecycleContractIssue("invalid_transition", "append-only Review history requires a new review id"));
  else if (
    command.commitSha !== current.submission.commitSha ||
    command.iteration !== current.iteration ||
    command.submissionDigest !== submissionDigest(current.submission)
  )
    issues.push(lifecycleContractIssue("invalid_proof", "Review must bind the current content cut"));
  if (
    !proof.actorBinding ||
    !isSameExecution(command.actor, proof.actorBinding) ||
    proof.capability !== "execution-review@v1" ||
    !isNonEmptyString(proof.capabilityRef) ||
    !isNonEmptyString(command.reviewId) ||
    !isNonEmptyString(command.reason) ||
    !Array.isArray(command.evidenceChecked) ||
    !digest(command.contentDigest) ||
    !Number.isSafeInteger(proof.reworkBudget) ||
    (proof.reworkBudget as number) < 1
  )
    issues.push(
      lifecycleContractIssue(
        "invalid_proof",
        "transport-bound execution review proof, content digest, and repository rework budget are required",
      ),
    );
  const resolutionIssues = command.resolutions === undefined ? [] : validateReviewResolutions(command.resolutions);
  if (command.decisionChecks !== undefined) issues.push(...validateReviewDecisionChecks(command.decisionChecks));
  if (!Array.isArray(command.findings))
    return [
      ...issues,
      lifecycleContractIssue("missing_field", "new Review records must include a findings array"),
      ...resolutionIssues,
    ];
  const findingIssues = validateReviewFindings(command.findings);
  if (findingIssues.length) return [...issues, ...findingIssues, ...resolutionIssues];
  issues.push(...reviewFindingReverifyIssues(command.findings), ...resolutionIssues);
  // Entry filter (dec_6A77D43B8523823ABA1F5E4D3C CH2): style, diagnostic, and cleanup notes never
  // settle, so they cannot be the blocking finding a changes_requested verdict rests on.
  if (
    command.verdict === "changes_requested" &&
    !command.findings.some(
      (item) => item.blocking && !["style", "diagnostic", "cleanup"].includes(item.category ?? "correctness"),
    )
  )
    issues.push(
      lifecycleContractIssue(
        "invalid_review",
        "changes_requested review requires a blocking finding outside style/diagnostic/cleanup",
      ),
    );
  return issues;
}

function reviewFrom(command: RecordReviewCommand, proof: ReviewProof): ReviewV1 {
  const qualificationEvidence =
    command.externalCompletionAnchor === undefined
      ? command.noIndependentReview === true
        ? [`NO INDEPENDENT REVIEW: ${command.noIndependentReviewReason}`]
        : []
      : [
          `external completion anchor: ${command.externalCompletionAnchor}`,
          `no dispatch reason: ${command.noDispatchReason}`,
        ];
  return {
    schema: "review/v1",
    reviewId: command.reviewId,
    taskId: command.taskId,
    executionId: command.executionId,
    verdict: command.verdict,
    actor: command.actor,
    capabilityRef: proof.capabilityRef,
    reason: command.reason,
    evidenceChecked: [...command.evidenceChecked, ...qualificationEvidence],
    commitSha: command.commitSha,
    iteration: command.iteration,
    contentDigest: command.contentDigest,
    submissionDigest: command.submissionDigest,
    reviewedAt: command.occurredAt,
    findings: [...(command.findings ?? [])],
    resolutions: [...(command.resolutions ?? [])],
    ...(command.decisionChecks === undefined ? {} : { decisionChecks: [...command.decisionChecks] }),
    ...(command.reviewMode === undefined ? {} : { reviewMode: command.reviewMode }),
    ...(command.reviewModeReason === undefined ? {} : { reviewModeReason: command.reviewModeReason }),
  };
}
export const review: Transition = {
  actionId: "review",
  matches: (command) => command.type === "RecordReview",
  validate: (snapshot, raw, proof) => reviewIssues(snapshot, raw as RecordReviewCommand, proof as Partial<ReviewProof>),
  reduce: (snapshot, raw, rawProof) => {
    const command = raw as RecordReviewCommand,
      current = execution(snapshot, command.executionId) as ExecutionV1,
      recorded = reviewFrom(command, rawProof as ReviewProof),
      rework = reworkReopen(snapshot, command, recorded, rawProof as ReviewProof),
      task =
        rework?.task ??
        (command.verdict === "approved"
          ? clearExecutionArrangement(snapshot.task as TaskV2)
          : (snapshot.task as TaskV2));
    // A changes_requested verdict is the return order itself: below the repository rework budget the
    // same transition that records the review reopens the implementation iteration, and the daemon
    // continues the submitting worker with the report (dec_E369B8616F50A6208B293997E7 CH3). At or
    // beyond the budget the verdict only records — the cut stays at the review gate for the owner.
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        task,
        ...(rework
          ? {
              task: rework.task,
              executions: replaceExecution(snapshot.executions, rework.execution),
              edgesTaken: [...snapshot.edgesTaken, rework.edge],
            }
          : {}),
        reviews: [...snapshot.reviews, recorded],
      },
      event: createTaskEvent<ReviewRecordedEvent>(command, "review_recorded", {
        task,
        execution: rework ? rework.execution : current,
        review: recorded,
        ...(rework ? { edge: rework.edge } : {}),
      }),
    };
  },
};

/**
 * The automatic rework round a changes_requested verdict reopens, or null when the repository
 * rework budget is exhausted. The budget counts every returned cut this task has already taken
 * (executions closed as changes_requested), so legacy owner returns consume it too.
 */
function reworkReopen(
  snapshot: TaskLifecycleSnapshot,
  command: RecordReviewCommand,
  recorded: ReviewV1,
  proof: ReviewProof,
): { readonly task: TaskV2; readonly execution: ExecutionV1; readonly edge: TaskEdgeTaken } | null {
  if (command.verdict !== "changes_requested") return null;
  const resolutions = recorded.resolutions ?? [],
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
        !resolutions.some(
          (resolution) =>
            resolution.reviewId === response.reviewId &&
            resolution.findingId === response.findingId &&
            resolution.resolution === "withdrawn",
        ),
    ),
    newBlocking = (recorded.findings ?? []).some(
      (finding) =>
        finding.blocking &&
        !resolutions.some(
          (resolution) =>
            resolution.reviewId === recorded.reviewId &&
            resolution.findingId === finding.findingId &&
            resolution.resolution === "withdrawn",
        ),
    );
  // A re-review that upholds an earlier finding belongs to CEO disposition. Only a newly blocking
  // finding without an upheld resolution reopens the worker; legacy reviews without arrays retain
  // the W2 automatic-return behavior.
  if ((command.findings !== undefined || command.resolutions !== undefined) && (upheld || !newBlocking)) return null;
  const returned = snapshot.executions.filter((value) => value.state === "changes_requested").length;
  if (returned >= proof.reworkBudget) return null;
  const current = execution(snapshot, command.executionId) as ExecutionV1;
  return {
    task: {
      ...(snapshot.task as TaskV2),
      status: "active",
      currentNode: "implementation",
      iteration: (snapshot.task?.iteration ?? 0) + 1,
    },
    execution: { ...current, state: "changes_requested", closedAt: command.occurredAt },
    edge: takeEdge(
      snapshot.task as TaskV2,
      "changes_requested",
      recorded.reason,
      recorded.commitSha,
      current.iteration,
    ),
  };
}

function responseIssues(
  snapshot: TaskLifecycleSnapshot,
  command: RespondReviewCommand,
  proof: Partial<ReviewResponseProof>,
): ContractValidationIssue[] {
  const issues = revisionIssues(snapshot, command),
    current = execution(snapshot, command.executionId),
    currentResponses = snapshot.reviewResponses ?? [];
  if (
    snapshot.task?.status !== "active" ||
    snapshot.task.currentNode !== "implementation" ||
    current?.state !== "active"
  )
    issues.push(
      lifecycleContractIssue("invalid_transition", "Review responses require the active implementation execution"),
    );
  if (
    !current ||
    !proof.actorBinding ||
    !isSameExecution(proof.actorBinding, command.actor) ||
    proof.capability !== "execution-review-response@v1" ||
    !isNonEmptyString(proof.capabilityRef) ||
    !Array.isArray(command.responses) ||
    command.responses.length === 0
  )
    issues.push(
      lifecycleContractIssue("invalid_proof", "review response proof and a non-empty response packet are required"),
    );
  // One index per packet: recorded response keys and every review's blocking finding ids are read
  // once, so validating an N-response packet against N recorded responses stays linear (G38).
  const seen = new Set<string>(currentResponses.map((value) => `${value.reviewId}\0${value.findingId}`)),
    blockingFindings = new Map<string, Set<string>>();
  for (const review of snapshot.reviews) {
    if (blockingFindings.has(review.reviewId)) continue;
    blockingFindings.set(
      review.reviewId,
      new Set(
        review.verdict === "changes_requested"
          ? (review.findings ?? []).filter((finding) => finding.blocking).map((finding) => finding.findingId)
          : [],
      ),
    );
  }
  for (const response of command.responses ?? []) {
    issues.push(
      ...validateTaskReviewResponseV1({ ...response, actor: command.actor, respondedAt: command.occurredAt }),
    );
    const key = `${response.reviewId}\0${response.findingId}`;
    if (seen.has(key))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `review response ${response.reviewId}/${response.findingId} already exists`,
        ),
      );
    seen.add(key);
    if (!blockingFindings.get(response.reviewId)?.has(response.findingId))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `blocking finding ${response.reviewId}/${response.findingId} does not exist`,
        ),
      );
  }
  return issues;
}

export const respondReview: Transition = {
  actionId: "respondReview",
  matches: (command) => command.type === "RespondReview",
  validate: (snapshot, raw, proof) =>
    responseIssues(snapshot, raw as RespondReviewCommand, proof as Partial<ReviewResponseProof>),
  reduce: (snapshot, raw) => {
    const command = raw as RespondReviewCommand,
      current = execution(snapshot, command.executionId) as ExecutionV1,
      responses: readonly TaskReviewResponseV1[] = command.responses.map((response) => ({
        ...response,
        actor: command.actor,
        respondedAt: command.occurredAt,
      }));
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        reviewResponses: [...(snapshot.reviewResponses ?? []), ...responses],
      },
      event: createTaskEvent<TaskReviewRespondedEvent>(command, "task_review_responded", {
        task: snapshot.task as TaskV2,
        execution: current,
        responses,
      }),
    };
  },
};
export const consent: Transition = {
  actionId: "consent",
  matches: (command) => command.type === "RecordReviewConsent",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as RecordReviewConsentCommand,
      proof = rawProof as Partial<ReviewConsentProof>,
      issues = revisionIssues(snapshot, command),
      current = execution(snapshot, command.executionId),
      sameExecutionReview = snapshot.reviews.find(
        (value) => value.reviewId === command.reviewId && value.executionId === command.executionId,
      ),
      // dec_BEFCF7D0484E901F187C2C8EC6 CH2: the only cross-submission citation. When every blocking
      // finding of the previous round is owner-verify and adopted, the owner cites that round's
      // review, disposes it on this cut with the verification note, and no re-review is owed.
      route =
        sameExecutionReview === undefined && current?.state === "submitted"
          ? reviewReverifyRoute({
              reviews: snapshot.reviews,
              reviewResponses: snapshot.reviewResponses,
              execution: current,
            })
          : undefined,
      ownerVerifiedReview =
        route?.kind === "owner-verify" && command.disposedReviewIds?.includes(command.reviewId)
          ? route.reviews.find((value) => value.reviewId === command.reviewId)
          : undefined,
      recorded = sameExecutionReview ?? ownerVerifiedReview,
      currentSubmissionDigest = current?.submission ? submissionDigest(current.submission) : undefined,
      hasDispositionAction = Boolean(command.disposedReviewIds?.length),
      consentAlreadyCurrent =
        !hasDispositionAction &&
        currentSubmissionDigest !== undefined &&
        snapshot.consents.some(
          (value) =>
            value.reviewId === command.reviewId &&
            value.executionId === command.executionId &&
            (value.submissionDigest === currentSubmissionDigest ||
              (value.submissionDigest === undefined &&
                Date.parse(value.consentedAt) >= Date.parse(current?.submittedAt ?? ""))),
        ),
      proposedDisposition: ReviewDispositionV1 | undefined =
        current?.submission && hasDispositionAction
          ? {
              schema: "review-disposition/v1",
              dispositionId: `disposition-${command.consentId}`,
              taskId: command.taskId,
              executionId: command.executionId,
              iteration: current.iteration,
              submissionDigest: submissionDigest(current.submission),
              disposedReviewIds: command.disposedReviewIds ?? [],
              rationale: command.rationale ?? "",
              actor: command.actor,
              source: command.source,
              disposedAt: command.occurredAt,
            }
          : undefined,
      conflicts = current?.submission
        ? reviewConsentConflicts({
            selectedReview: recorded,
            allowSelectedChangesRequested: true,
            selectedOwnerVerified: ownerVerifiedReview !== undefined,
            reviews: snapshot.reviews.filter(
              (value) => value.executionId === command.executionId && value.iteration === current.iteration,
            ),
            dispositions: [
              ...(snapshot.reviewDispositions ?? []),
              ...(proposedDisposition ? [proposedDisposition] : []),
            ],
            currentSubmissionDigest: currentSubmissionDigest!,
          })
        : [],
      dispositionEligibleReviews = new Set([
        ...snapshot.reviews
          .filter(
            (value) =>
              value.executionId === command.executionId &&
              value.iteration === current?.iteration &&
              value.submissionDigest === currentSubmissionDigest &&
              value.verdict === "changes_requested",
          )
          .map((value) => value.reviewId),
        ...(ownerVerifiedReview ? [ownerVerifiedReview.reviewId] : []),
      ]);
    if (recorded === undefined && snapshot.reviews.some((value) => value.reviewId === command.reviewId))
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `review ${command.reviewId} belongs to an earlier submission; consent may cite it only when every ` +
            "blocking finding of that round is owner-verify and adopted, with --dispose naming it and " +
            "--rationale stating the owner's verification",
        ),
      );
    if (hasDispositionAction && command.actor.principal.personId !== snapshot.task?.createdBy.principal.personId)
      issues.push(
        lifecycleContractIssue("invalid_proof", "review override consent requires the task owner's principal"),
      );
    if (
      snapshot.task?.status !== "in_review" ||
      current?.state !== "submitted" ||
      (recorded?.verdict !== "approved" &&
        !(recorded?.verdict === "changes_requested" && command.disposedReviewIds?.includes(recorded.reviewId))) ||
      (ownerVerifiedReview === undefined && recorded?.iteration !== current?.iteration) ||
      consentAlreadyCurrent
    )
      issues.push(
        lifecycleContractIssue("invalid_transition", "consent must select an unconsented approved current Review"),
      );
    if (
      (command.disposedReviewIds !== undefined && command.disposedReviewIds.length === 0) ||
      (hasDispositionAction && !isNonEmptyString(command.rationale))
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "review disposition requires named review ids and rationale"),
      );
    if (
      command.disposedReviewIds?.length &&
      (new Set(command.disposedReviewIds).size !== command.disposedReviewIds.length ||
        command.disposedReviewIds.some((reviewId) => !dispositionEligibleReviews.has(reviewId)))
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "review disposition may name current changes_requested reviews"),
      );
    if (conflicts.length)
      issues.push(
        lifecycleContractIssue(
          "invalid_proof",
          `review consent conflicts: ${describeReviewConsentConflicts(conflicts)}; dispose the conflicting review(s) ` +
            `with ha task review-consent ${command.taskId} --execution-id ${command.executionId} ` +
            `--review-id ${command.reviewId} ${conflicts.map((value) => `--dispose ${value.reviewId}`).join(" ")} ` +
            "--rationale <why>",
        ),
      );
    if (
      !recorded ||
      command.reviewDigest !== reviewDigest(recorded) ||
      command.contentDigest !== recorded.contentDigest ||
      !proof.actorBinding ||
      !isSameExecution(command.actor, proof.actorBinding) ||
      !snapshot.task ||
      proof.capability !== "execution-consent@v1" ||
      !isNonEmptyString(proof.capabilityRef) ||
      !isNonEmptyString(command.consentId)
    )
      issues.push(
        lifecycleContractIssue("invalid_proof", "owner consent must bind the Review and reviewed content digests"),
      );
    return issues;
  },
  reduce: (snapshot, raw, rawProof) => {
    const command = raw as RecordReviewConsentCommand,
      clientAudit = (rawProof as ReviewConsentProof).azp ? { azp: (rawProof as ReviewConsentProof).azp } : {},
      current = execution(snapshot, command.executionId) as ExecutionV1,
      recorded = snapshot.reviews.find((value) => value.reviewId === command.reviewId) as ReviewV1,
      value: ReviewConsentV1 = {
        schema: "review-consent/v1",
        consentId: command.consentId,
        taskId: command.taskId,
        executionId: command.executionId,
        reviewId: command.reviewId,
        reviewDigest: command.reviewDigest,
        contentDigest: command.contentDigest,
        submissionDigest: submissionDigest(current.submission as NonNullable<ExecutionV1["submission"]>),
        actor: command.actor,
        source: command.source,
        consentedAt: command.occurredAt,
      },
      hasDispositionAction = Boolean(command.disposedReviewIds?.length),
      disposition: ReviewDispositionV1 | undefined = hasDispositionAction
        ? {
            schema: "review-disposition/v1",
            dispositionId: `disposition-${command.consentId}`,
            taskId: command.taskId,
            executionId: command.executionId,
            iteration: current.iteration,
            submissionDigest: submissionDigest(current.submission!),
            disposedReviewIds: [...(command.disposedReviewIds ?? [])],
            rationale: command.rationale!,
            actor: command.actor,
            source: command.source,
            disposedAt: command.occurredAt,
          }
        : undefined;
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        consents: [...snapshot.consents, value],
        ...(disposition ? { reviewDispositions: [...(snapshot.reviewDispositions ?? []), disposition] } : {}),
      },
      event: disposition
        ? createTaskEvent<ReviewConsentOverrideRecordedEvent>(command, "review_consent_overridden", {
            task: snapshot.task as TaskV2,
            execution: current,
            review: recorded,
            consent: value,
            ...clientAudit,
            disposition,
          })
        : createTaskEvent<ReviewConsentRecordedEvent>(command, "review_consent_recorded", {
            task: snapshot.task as TaskV2,
            execution: current,
            review: recorded,
            consent: value,
            ...clientAudit,
          }),
    };
  },
};

export function isReadyToComplete(snapshot: TaskLifecycleSnapshot): boolean {
  return closeoutReadiness(snapshot).readiness === "ready";
}
export const complete: Transition = {
  actionId: "complete",
  matches: (command) => command.type === "CompleteTask",
  validate: (snapshot, raw, rawProof) => {
    const command = raw as CompleteTaskCommand,
      proof = rawProof as Partial<CompleteTaskProof>,
      issues = revisionIssues(snapshot, command),
      task = snapshot.task;
    if (task?.supersededBy !== undefined && task.supersededBy !== null) {
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          `Task ${task.taskId} was superseded by ${task.supersededBy} and cannot be completed`,
        ),
      );
      return issues;
    }
    const current = execution(snapshot, command.executionId),
      gatesValid = isValidCloseoutGateRecord(proof.closeoutGates),
      assessment = closeoutReadiness(snapshot, undefined, gatesValid ? proof.closeoutGates : undefined, proof.delivery);
    if (command.resolution) {
      const resolution = command.resolution;
      if ("resolvedByTaskId" in resolution && "resolvedByCommit" in resolution)
        issues.push(
          lifecycleContractIssue("invalid_schema", "Resolution names exactly one source: a task or a commit"),
        );
      if ("resolvedByCommit" in resolution) {
        if (
          !isNativeCommitSha(resolution.resolvedByCommit) ||
          !isNonEmptyString(resolution.rationale) ||
          !/^fact\/F-[0-9A-HJKMNP-TV-Z]{8}$/u.test(resolution.factRef)
        )
          issues.push(
            lifecycleContractIssue("invalid_schema", "External resolution requires a commit sha, rationale, and Fact"),
          );
        if (
          proof.externalResolution?.factOnMain !== true ||
          proof.externalResolution.commitSha !== resolution.resolvedByCommit ||
          proof.externalResolution.factRef !== resolution.factRef
        )
          issues.push(lifecycleContractIssue("invalid_transition", "External commit must be proven on main"));
        if (!task || ["done", "cancelled"].includes(task.status))
          issues.push(lifecycleContractIssue("invalid_transition", "External resolution requires an open task"));
      } else {
        if (
          !isNonEmptyString(resolution.resolvedByTaskId) ||
          !isNonEmptyString(resolution.rationale) ||
          !/^fact\/F-[0-9A-HJKMNP-TV-Z]{8}$/u.test(resolution.factRef)
        )
          issues.push(
            lifecycleContractIssue("invalid_schema", "Sibling resolution requires source task, rationale, and Fact"),
          );
        if (
          !proof.siblingResolution?.sourceDone ||
          proof.siblingResolution.sourceTaskId !== resolution.resolvedByTaskId ||
          proof.siblingResolution.factRef !== resolution.factRef
        )
          issues.push(
            lifecycleContractIssue("invalid_transition", "Sibling task must be durably done before resolution"),
          );
        if (!task || ["done", "cancelled"].includes(task.status) || resolution.resolvedByTaskId === command.taskId)
          issues.push(
            lifecycleContractIssue(
              "invalid_transition",
              "Sibling resolution requires an open task and a different source task",
            ),
          );
      }
      if (
        snapshot.lease ||
        proof.noActiveLease !== true ||
        proof.capability !== "task-complete@v1" ||
        !isNonEmptyString(proof.capabilityRef) ||
        !["owner", "commander"].includes(String(proof.actorRole))
      )
        issues.push(lifecycleContractIssue("invalid_proof", "completion authority and released lease are required"));
      return issues;
    }
    if (!gatesValid)
      issues.push(lifecycleContractIssue("invalid_proof", "CompleteTask requires the effective closeout gate set"));
    if (
      command.factRetirementAttestations !== undefined &&
      (!Array.isArray(command.factRetirementAttestations) ||
        command.factRetirementAttestations.length === 0 ||
        command.factRetirementAttestations.some((attestation) => !validFactStillHoldsAttestation(attestation)))
    )
      issues.push(lifecycleContractIssue("invalid_schema", "CompleteTask Fact retirement attestations are invalid"));
    if (
      !task ||
      !["submitted", "in_review"].includes(task.status) ||
      task.currentNode !== "review" ||
      current?.state !== "submitted" ||
      assessment.readiness !== "ready"
    )
      issues.push(
        lifecycleContractIssue(
          "invalid_transition",
          assessment.blocker === "lineage" && task
            ? `CompleteTask for a ${task.taskClass} task requires an active decision derives edge; ` +
                "run ha relation relate --source-ref decision/<decision-id>/<claim-id> --type derives " +
                `--target-ref task/${task.taskId} --rationale <why this decision authorises the task> --expected-version 0`
            : "CompleteTask requires a consent-selected approved Review",
        ),
      );
    if (
      snapshot.lease ||
      proof.noActiveLease !== true ||
      proof.capability !== "task-complete@v1" ||
      !isNonEmptyString(proof.capabilityRef) ||
      !["owner", "commander"].includes(String(proof.actorRole))
    )
      issues.push(lifecycleContractIssue("invalid_proof", "completion authority and released lease are required"));
    if (task && current) {
      const receipts = [...(proof.gateReceipts ?? [])].sort((left, right) => left.gateId.localeCompare(right.gateId)),
        canonical = [...canonicalGateReceipts(snapshot, current, proof.delivery)].sort((left, right) =>
          left.gateId.localeCompare(right.gateId),
        );
      if (stableStringify(canonical) !== stableStringify(receipts))
        issues.push(
          lifecycleContractIssue(
            "invalid_proof",
            "CompleteTask may reference only L2-verified gate witnesses for this execution cut",
          ),
        );
    }
    return issues;
  },
  reduce: (snapshot, raw, rawProof) => {
    const command = raw as CompleteTaskCommand,
      proof = rawProof as CompleteTaskProof,
      current = execution(snapshot, command.executionId) as ExecutionV1,
      nextExecution: ExecutionV1 = {
        ...current,
        state: "accepted",
        closedAt: command.occurredAt,
      },
      task: TaskV2 = {
        ...(snapshot.task as TaskV2),
        status: "done",
        pinned: false,
      };
    const siblingResolution =
        command.resolution && "resolvedByTaskId" in command.resolution
          ? {
              sourceTaskId: command.resolution.resolvedByTaskId,
              rationale: command.resolution.rationale,
              factRef: command.resolution.factRef,
            }
          : undefined,
      externalResolution =
        command.resolution && "resolvedByCommit" in command.resolution
          ? {
              commitSha: command.resolution.resolvedByCommit,
              rationale: command.resolution.rationale,
              factRef: command.resolution.factRef,
            }
          : undefined;
    const payload: Omit<TaskCompletedEvent["payload"], "documentClaims"> = externalResolution
      ? { task, externalResolution }
      : siblingResolution
        ? { task, siblingResolution }
        : {
            task,
            execution: nextExecution,
            closeoutGates: proof.closeoutGates,
            ...(command.factRetirementAttestations?.length
              ? { factRetirementAttestations: command.factRetirementAttestations }
              : {}),
          };
    return {
      snapshot: {
        ...snapshot,
        revision: command.workspaceRevision,
        task,
        ...(externalResolution ? { externalResolution } : {}),
        ...(siblingResolution ? { siblingResolution } : {}),
        ...(externalResolution || siblingResolution
          ? {}
          : { executions: replaceExecution(snapshot.executions, nextExecution) }),
      },
      event: createTaskEvent<TaskCompletedEvent>(command, "task_completed", payload),
    };
  },
};
