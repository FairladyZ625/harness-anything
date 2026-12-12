import path from "node:path";
import {
  EXECUTION_DELIVERY_BASELINE_NOTE,
  gateAppliesToSubmission,
  historicalReadConclusions,
  submissionDigest,
  type ExecutionV1,
  type ReviewReverifyRoute,
} from "@harness-anything/kernel";
import { derivedTaskActionProtocolCommands } from "./protocol/daemon-protocol-commands-task.ts";
import {
  reviewFindingCategoryPrompt,
  reviewFindingReverifyPrompt,
  reviewFindingScopePrompt,
  riskAssessmentGuidancePrompt,
  scopedReReviewPrompt,
} from "./review-prompt-guidance.ts";
import { reviewModePrompt, type ReviewModeContext } from "./task-review-mode.ts";
import { requiresIndependentReview } from "./review-routing-dispatch.ts";

/** The review packet prompt every reviewer dispatch carries; each dispatch owns exactly one task. */
export function reviewDispatchPrompt(input: {
  readonly taskId: string;
  readonly packagePath: string;
  readonly dispatchId: string;
  readonly execution: ExecutionV1;
  readonly gates: readonly string[];
  readonly ownerNote?: string;
  readonly artifactRoot?: string;
  readonly artifactPrefix?: string;
  readonly implementationNodeId?: string;
  readonly reviewerNodeId?: string;
  readonly reverify?: ReviewReverifyRoute;
  readonly reviewModeContext?: ReviewModeContext;
}): string {
  const { taskId, packagePath, dispatchId, execution, gates } = input,
    liveAcceptance = gates.includes("live-acceptance-proof"),
    inapplicable = (execution.submission?.completionContract?.gates ?? [])
      .filter((gate) => !gateAppliesToSubmission(gate, execution.submission!))
      .map((gate) => gate.gateId),
    report = `${packagePath}/artifacts/reports/${dispatchId}.md`,
    packet = `${packagePath}/artifacts/reports/${dispatchId}.json`,
    reportFile = input.artifactRoot
      ? path.posix.join(input.artifactRoot.replaceAll("\\", "/"), report)
      : path.posix.join((input.artifactPrefix ?? "harness").replaceAll("\\", "/"), report),
    packetFile = input.artifactRoot
      ? path.posix.join(input.artifactRoot.replaceAll("\\", "/"), packet)
      : path.posix.join((input.artifactPrefix ?? "harness").replaceAll("\\", "/"), packet),
    riskReasonsPrompt = riskAssessmentGuidancePrompt(execution.submission?.riskTierAssessment),
    reviewSourceScope =
      input.reviewModeContext?.reviewMode === "incremental_diff"
        ? "Read the task plan and closeout, then focus on the injected incremental diff and listed pending findings. " +
          "Upgrade to full review only when a cross-module invariant or newly visible risk requires the complete delivery. "
        : "Read the task plan, closeout, and submitted delivery yourself. ";
  return [
    `Independently review task ${taskId}, execution ${execution.executionId}, ` + `iteration ${execution.iteration}.`,
    ...(input.ownerNote
      ? [
          "Owner adjudication context (independently verify it against the frozen contract and evidence; " +
            "it does not waive permissions or gates):\n" +
            input.ownerNote,
        ]
      : []),
    `The exact submission digest is ${submissionDigest(execution.submission!)}.`,
    `Implementation node: ${input.implementationNodeId ?? "canonical-local"}. Reviewer node: ${input.reviewerNodeId ?? "canonical-local"}. ` +
      "Keep these identities separate from the reviewer principal, Agent, instance, or model.",
    `Read ha task show ${taskId} --json and select execution ${execution.executionId} from executions. ` +
      "Its submission contains the authoritative delivery, frozen completion contract, and complete artifact anchors. " +
      "The prompt references that submission; it does not inline evidence or enumerate anchors.",
    "Read that task show's reviewAttribution index before attributing actions. Each recorded actor identifies " +
      "the ledger action only; an artifact's author or submitter does not identify actors described inside it. " +
      `Follow page.nextCursor with ha event list --entity task/${taskId} --cursor <cursor> --json, ` +
      "and use ha event show <opId> --json for the original event and its target. " +
      `Use ha task dispatches ${taskId} --json to corroborate runtime/execution bindings. ` +
      "A shared principal, task membership, or model/agent name never establishes executor identity or permission. " +
      "For an authorization finding, establish who performed which action, the constraints/authorization at that " +
      "time, and why the action exceeded them. An execution lease does not authorize external publication. " +
      "Owner read-only API activity must not be attributed to the worker; a worker's action is not excused by " +
      "sharing the owner's principal. External statements and unknown actors remain asserted/unverified until " +
      "corroborated by original service evidence (time, actor, method/endpoint and authorization). " +
      "An unknown actor is an evidence gap; a proven shared invariant violation may still block the delivery " +
      "without claiming worker misconduct.",
    "For every evidence source, record its node and whether you observed it directly. Frozen canonical artifacts may be " +
      "verified from the center projection; live device or Lab data from another node is unverified when that node is " +
      "unreachable. Mark the item `unverified` and name the missing node/source instead of treating a cross-node " +
      "difference as a contradiction. Only same-node, same-cut evidence checked from the named source can establish " +
      "a conflicting finding.",
    "For re-review, read the previous registered reviews and reports, this submission's frozen reviewResponses " +
      "and their referenced attribution evidence. Verify corrections against the exact cut; a rebuttal does not " +
      "waive unrelated findings. Responses must come from the current authorized implementation identity, " +
      "never by impersonating an old worker.",
    `The execution-frozen delivery baseline is ${JSON.stringify(execution.deliveryBaseline ?? null)}; it is ` +
      `${EXECUTION_DELIVERY_BASELINE_NOTE}. The delivered head is the submission's commitSha ` +
      "(null for artifact-only cuts); treat the baseline and the submission delivery as authoritative. " +
      "Read the G33 production-delta result for this cut " +
      "when frozen facts are present. Historical read conclusion: " +
      `${historicalReadConclusions[0]!.conclusion} ` +
      "Use the shared Kernel readSubmissionFacts result for legacy paths; do not reject a legacy cut solely for " +
      "absent frozen facts or compare either machine-derived value against closeout prose.",
    `Effective completion gates: ${gates.length ? gates.join(", ") : "none"}.`,
    "These are task completion requirements. Follow the repository's ordering of source review, " +
      "pre-merge checks, and post-merge verification. Distinguish observed check failures from pending " +
      "evidence: a witness produced only after merge is not a source defect merely because this review " +
      "runs before merge. Report unverified evidence without claiming a gate passed or waiving it.",
    ...(requiresIndependentReview(execution)
      ? [
          "Use a fresh session on the independent reviewer node. Rerun the required checks and report direct observations.",
        ]
      : []),
    ...(liveAcceptance
      ? [
          "Even at medium risk, record changes_requested for missing real-device proof of the complete business outcome or an applicable injected Standing-Policy violation. Passing mechanical checks alone is insufficient. Also block behavior defects, data loss, integrity and security risks. For high risk inspect the full delivery.",
        ]
      : execution.submission?.riskTierAssessment?.effectiveTier === "medium"
        ? [
            "This is a medium-risk functional review. Request changes only for a behavior defect, data-loss or data-integrity risk, " +
              "or security risk. Treat wording, formatting, explanation quality, and missing narrative/evidence as non-blocking notes; " +
              "do not return the cut for those issues.",
          ]
        : execution.submission?.riskTierAssessment?.effectiveTier === "high"
          ? ["This is a high-risk review; inspect the full delivery and apply the complete reviewer declaration."]
          : []),
    ...(riskReasonsPrompt ? [riskReasonsPrompt] : []),
    ...(input.reviewModeContext ? [reviewModePrompt(input.reviewModeContext)] : []),
    ...(inapplicable.length ? [`Declared gates not applicable to this delivery: ${inapplicable.join(", ")}.`] : []),
    reviewSourceScope +
      `${input.reverify?.kind === "re-review" ? scopedReReviewPrompt(input.reverify) : reviewFindingScopePrompt("first")} ` +
      `${reviewFindingCategoryPrompt} ${reviewFindingReverifyPrompt} ` +
      "For an approved Task review, inspect its current derives relations. For every relation to an in_effect Decision, " +
      "include a decisionChecks entry for each linked clause. A whole Decision link requires every chosen clause, " +
      "or its Decision ref when it has no chosen clauses. Use status satisfied, or not_applicable with a rationale. " +
      'Use { ref: "decision/<id>/CH1", status: "satisfied" } or ' +
      '{ ref: "decision/<id>/CH1", status: "not_applicable", rationale: "..." }. ' +
      "Also verify any <standing-policy> redlines injected in <task-context> against the submitted changes " +
      "(only derives-linked decisions belong in decisionChecks). " +
      "Record approved or changes_requested through RecordReview; never infer approval from provider success.",
    `Write this execution's review report to ${reportFile} and review input to ${packetFile}. ` +
      "These dispatch-specific paths replace any shared report path in your declaration.",
    derivedTaskActionProtocolCommands.find((command) => command.id === "task-review-execution")!.help,
    `Register with ha task review-execution ${taskId} --execution-id ${execution.executionId} ` +
      `--review-id review-${dispatchId} --from-file ${packetFile}.`,
    "Do not submit, consent, or complete. If the submitted cut changes, stop and report it; " +
      "do not review the replacement under this dispatch. If ha task review-execution returns error code " +
      "review_cut_superseded, the cut has been replaced; this error is terminal and must not be retried.",
  ].join("\n");
}
