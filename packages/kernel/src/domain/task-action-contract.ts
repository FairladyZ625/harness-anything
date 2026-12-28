import { taskRemoteEdgePolicy } from "./preset-execution-policy.ts";
import { field, cli, objectField, input } from "./task-action-input.ts";
import { SUBMISSION_V1_SCHEMA } from "./execution.ts";
import { REVIEW_V1_SCHEMA, reviewDecisionCheckStatuses } from "./review.ts";
import { WRITE_RECEIPT_SCHEMA } from "./receipt-domain-registry.ts";
import { settingsLocales } from "./settings.ts";
import { taskClasses } from "./task.ts";
import { priorityTiers, taskWorkKinds } from "./task-metadata.ts";
import { genericTaskTransitionTargets } from "./lifecycle-status.ts";
import type {
  EntityActionContract,
  EntityActionInputContract,
  EntityActionInputField,
} from "./entity-kind-registry.ts";
import { withDerivedActionReturns } from "./entity-action-descriptor.ts";
import { all, equals, stateTransition } from "./task-action-state-transition.ts";

const wire = (
  value: EntityActionInputField,
  constraints: NonNullable<EntityActionInputField["wire"]>,
): EntityActionInputField => Object.freeze({ ...value, wire: Object.freeze(constraints) });

const stringArrayValue = Object.freeze({ kind: "array" as const, items: Object.freeze({ kind: "string" as const }) });
// The completion contract is resolved by the center at submit, never supplied by the caller.
const submissionFields = Object.freeze(
  SUBMISSION_V1_SCHEMA.required
    .filter((name) => name !== "completionContract")
    .map((name) =>
      Object.freeze({
        field: name,
        type: (name === "completionClaim" || name === "commitSha" ? "string" : "string-array") as
          | "string"
          | "string-array",
        required: true,
        value: name === "completionClaim" || name === "commitSha" ? { kind: "string" as const } : stringArrayValue,
      }),
    ),
);
const reviewFields = Object.freeze(
  REVIEW_V1_SCHEMA.inputRequired.map((name) =>
    Object.freeze({
      field: name,
      type: (name === "evidenceChecked" ? "string-array" : "string") as "string" | "string-array",
      required: true,
      value:
        name === "evidenceChecked"
          ? stringArrayValue
          : Object.freeze({
              kind: "string" as const,
              ...(name === "verdict" ? { enumRef: REVIEW_V1_SCHEMA.verdicts } : {}),
            }),
      ...(name === "verdict" ? { enum: REVIEW_V1_SCHEMA.verdicts } : {}),
    }),
  ),
);
const reviewPacketFields = Object.freeze([
  ...reviewFields,
  field("findings", "json-object-array", true),
  field("resolutions", "json-object-array", false),
  field("reviewMode", "string", false, ["full", "incremental_diff"]),
  field("reviewModeReason", "string", false),
  {
    ...field("decisionChecks", "json-object-array"),
    value: {
      kind: "array" as const,
      items: {
        kind: "object" as const,
        fields: [
          field("ref", "string", true),
          field("status", "string", true, reviewDecisionCheckStatuses),
          field("rationale"),
        ],
      },
    },
  },
]);
const createPacketFields = Object.freeze([
  field("squadRunId", "string", false, undefined, "^squad_[a-f0-9]{24}$"),
  field("title", "string", true),
  wire(field("taskId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  wire(field("decisionRef"), { pattern: "^dec_[A-Za-z0-9_-]+(?:/CH[1-9][0-9]*)?$" }),
  field("idempotencyKey"),
  wire(field("parentTaskId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  field("workKind", "string", false, taskWorkKinds),
  field("riskTier", "string", false, priorityTiers),
  field("urgency", "string", false, priorityTiers),
  field("verticalId"),
  wire(field("presetId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  wire(field("profileId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  field("slug", "string", false, undefined, "^[a-z0-9](?:[a-z0-9-]{0,70}[a-z0-9])?$"),
  field("surfaces", "string-array"),
  field("taskClass", "string", false, taskClasses),
  field("locale", "string", false, settingsLocales),
  wire(field("createMode", "string", false, ["migration", "import", "admin"]), { omit: true }),
]);
const packet = (schemaRef: string, fields: readonly EntityActionInputField[]) => Object.freeze({ schemaRef, fields });
const packetSources = (
  schemaRef: string,
  fields: readonly EntityActionInputField[],
  errorCode = "invalid_field",
  description?: string,
) => [
  cli(
    "fromFile",
    "string",
    false,
    "--from-file",
    "single",
    {
      ...(description ? { description } : {}),
      jsonSchema: packet(schemaRef, fields),
      conflictsWith: ["--json-input"],
      codec: { kind: "json-object", source: "file", maxBytes: 64 * 1024 },
    },
    errorCode,
  ),
  cli(
    "jsonInput",
    "string",
    false,
    "--json-input",
    "single",
    {
      ...(description ? { description } : {}),
      jsonSchema: packet(schemaRef, fields),
      format: "<json|@->",
      conflictsWith: ["--from-file"],
      codec: { kind: "json-object", source: "value", maxBytes: 64 * 1024 },
    },
    errorCode,
  ),
];
const taskId = wire(field("taskId", "string", true), { pattern: "^[A-Za-z0-9_-]{1,96}$" });
const expectedVersion = field("expectedVersion", "number");
const optionalPacketFields = (fields: readonly EntityActionInputField[]) =>
  fields.map((item) => Object.freeze({ ...item, required: false }));

const createInput = input([
  field("squadRunId", "string", false, undefined, "^squad_[a-f0-9]{24}$"),
  cli("title", "string", false, "--title", "single", {}, "missing_field"),
  wire(cli("taskId", "string", false, "--id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  cli("idempotencyKey", "string", false, "--idempotency-key"),
  wire(cli("parentTaskId", "string", false, "--work"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  wire(cli("decisionRef", "string", false, "--decision"), {
    pattern: "^dec_[A-Za-z0-9_-]+(?:/CH[1-9][0-9]*)?$",
  }),
  cli("workKind", "string", false, "--kind", "single", { enum: taskWorkKinds }),
  cli("riskTier", "string", false, "--risk-tier", "single", { enum: priorityTiers }),
  cli("urgency", "string", false, "--urgency", "single", { enum: priorityTiers }),
  ...packetSources("TaskCreateInput/v1", createPacketFields),
  cli("verticalId", "string", false, "--vertical"),
  wire(cli("presetId", "string", false, "--preset"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  wire(cli("profileId", "string", false, "--profile"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
  cli("slug", "string", false, "--slug", "single", {
    regex: "^[a-z0-9](?:[a-z0-9-]{0,70}[a-z0-9])?$",
  }),
  cli("surfaces", "string-array", false, "--surface", "repeated"),
  cli("taskClass", "string", false, "--task-class", "single", { enum: taskClasses }),
  wire(
    cli("planFile", "string", false, "--plan-file", "single", {
      codec: { kind: "markdown-file", target: "plan", maxBytes: 32 * 1024 },
    }),
    { omit: true },
  ),
  cli("dryRun", "boolean", false, "--dry-run", "boolean"),
  cli("locale", "string", false, "--locale", "single", { enum: settingsLocales }),
  wire(cli("migration", "boolean", false, "--migration", "boolean"), { omit: true }),
  wire(cli("import", "boolean", false, "--import", "boolean"), { omit: true }),
  wire(cli("admin", "boolean", false, "--admin", "boolean"), { omit: true }),
  wire(field("createMode", "string", false, ["migration", "import", "admin"]), { omit: true }),
  wire(field("plan", "string"), { maxLength: 32 * 1024 }),
  // Work-create fixes this marker on the action; the center decides whether to require an authored
  // plan. It travels on the fleet frame like every other action field and never enters --from-file.
  field("requirePlan", "boolean", false),
]);

const taskConcurrency = (
  leasePolicy: Readonly<Record<string, unknown>>,
  idempotency: Readonly<Record<string, unknown>>,
): EntityActionContract["concurrency"] =>
  Object.freeze({
    expectedVersion: Object.freeze({
      authority: "task-lifecycle/revisionIssues",
      input: "expectedVersion",
      default: "daemon-bound-projection-revision",
      conflict: "invalid_transition",
    }),
    leasePolicy: Object.freeze(leasePolicy),
    occurrenceClaim: Object.freeze({ authority: "not-applicable" }),
    idempotency: Object.freeze(idempotency),
    artifactOwnership: Object.freeze({ owner: "execution", refTemplate: "execution/{executionId}" }),
  });
const mutationConcurrency: EntityActionContract["concurrency"] = Object.freeze({
  expectedVersion: Object.freeze({
    authority: "task/v2 canonical projection",
    default: "daemon-bound-projection-revision",
    conflict: "revision_conflict",
  }),
  leasePolicy: Object.freeze({ authority: "task-lease/v1", mode: "mutation-specific" }),
  occurrenceClaim: Object.freeze({ authority: "not-applicable" }),
  idempotency: Object.freeze({ authority: "operation-id", retry: "canonical-event-replay" }),
  artifactOwnership: Object.freeze({ owner: "task", refTemplate: "task/{taskId}" }),
});
const criterion = (ref: string, failureCode: string, explain: string) => Object.freeze({ ref, failureCode, explain });

const lifecycleSpecs = Object.freeze({
  create: {
    ingress: "task-create",
    commandType: "CreateReplayTask",
    transitionId: "create_replay_task",
    implementation: "task-lifecycle",
    topology: "center-forward-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "task_created",
    proof: ["taskIdUnique", "actorBinding", "validGraph"],
    // Creation never reaches the lifecycle runtime: its compile and graph refusals are attributed
    // by `createTask`, so no single criterion owns a rejected invocation here.
    validatorCriterionRef: null,
  },
  start: {
    ingress: "task-start",
    commandType: "StartExecution",
    transitionId: "start_execution",
    implementation: "task-lifecycle",
    topology: "center-forward-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "reserve",
    eventType: "execution_started",
    proof: ["actorBinding", "deliveryBaseline", "reservation"],
    validatorCriterionRef: "task-lifecycle-command-transitions/start.validate",
  },
  transition: {
    ingress: "task-transition",
    commandType: "TransitionTask",
    transitionId: "transition_task",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "task_transitioned",
    proof: ["auditedReasonWhenRequired"],
    validatorCriterionRef: "lifecycle-status/explainStatusTransition",
  },
  submit: {
    ingress: "task-submit",
    commandType: "SubmitExecution",
    transitionId: "submit_execution",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "execution_submitted",
    proof: ["actorBinding", "leaseVersion-or-submitted-cut", "submission"],
    validatorCriterionRef: "task-lifecycle-command-transitions/submit.validate",
  },
  review: {
    ingress: "task-review-execution",
    commandType: "RecordReview",
    transitionId: "record_execution_review",
    implementation: "task-lifecycle",
    topology: "local-arbiter",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "review_recorded",
    proof: ["independentActor", "execution-review@v1", "contentCut"],
    validatorCriterionRef: "task-lifecycle-review-transitions/review.validate",
  },
  respondReview: {
    ingress: "task-respond-review",
    commandType: "RespondReview",
    transitionId: "respond_review",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "task_review_responded",
    proof: ["actorBinding", "execution-review-response@v1", "contentCut"],
    validatorCriterionRef: "task-lifecycle-review-transitions/respondReview.validate",
  },
  rework: {
    ingress: "task-rework",
    commandType: "ReworkTask",
    transitionId: "rework_task",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "submission_returned" as "submission_returned" | "task_amended",
    proof: ["ownerActor", "task-rework@v1", "exhaustedBudgetOrOwnerBlocker", "auditableReason"],
    validatorCriterionRef: "task-lifecycle-command-transitions/rework.validate",
  },
  consent: {
    ingress: "task-review-consent",
    commandType: "RecordReviewConsent",
    transitionId: "record_review_consent",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "review_consent_recorded" as "review_consent_recorded" | "review_consent_overridden",
    proof: ["ownerActor", "execution-consent@v1", "reviewDigest", "contentDigest", "submissionDigest"],
    validatorCriterionRef: "task-lifecycle-review-transitions/consent.validate",
  },
  complete: {
    ingress: "task-complete",
    commandType: "CompleteTask",
    transitionId: "complete_task",
    implementation: "task-completion",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "task_completed",
    proof: ["ownerOrCommander", "reviewConsent", "typedGateReceipts", "noActiveLease"],
    validatorCriterionRef: "task-lifecycle-review-transitions/complete.validate",
  },
  "transfer-owner": {
    ingress: "task-transfer-owner",
    commandType: "TransferTaskAuthority",
    transitionId: "transfer_task_authority",
    implementation: "task-lifecycle",
    topology: "ledger-write",
    remoteEdgeAdmission: taskRemoteEdgePolicy.defaultValue,
    coordination: "execute",
    eventType: "task_authority_transferred",
    proof: ["humanAdminActor", "task-transfer-owner@v1", "targetPerson", "auditableReason"],
    validatorCriterionRef: "task-lifecycle-command-transitions/transferAuthority.validate",
  },
} as const);
type LifecycleId = keyof typeof lifecycleSpecs;
type LifecycleSpec = (typeof lifecycleSpecs)[LifecycleId];

interface Declaration {
  readonly id: string;
  readonly ingress: LifecycleSpec["ingress"] | `task-${string}`;
  readonly commandType: LifecycleSpec["commandType"] | null;
  readonly transitionId: LifecycleSpec["transitionId"] | null;
  readonly implementation: LifecycleSpec["implementation"] | "catalog-runtime";
  readonly topology: LifecycleSpec["topology"];
  /** Lifecycle actions always forward to the center; catalog-runtime mutations refuse edge writes. */
  readonly remoteEdgeAdmission: "via-center-forward" | "rejected";
  readonly coordination: LifecycleSpec["coordination"] | null;
  readonly eventType: LifecycleSpec["eventType"] | null;
  readonly proof: LifecycleSpec["proof"] | readonly [];
  /** The criterion a rejected invocation is attributed to; see EntityActionExecutionContract. */
  readonly validatorCriterionRef: LifecycleSpec["validatorCriterionRef"] | null;
  readonly targetIdField: string;
  readonly input: EntityActionInputContract;
  readonly criteria: EntityActionContract["criteria"];
  readonly concurrency: EntityActionContract["concurrency"];
  readonly explain: string;
}

const lifecycle = (
  id: LifecycleId,
  value: Pick<Declaration, "input" | "criteria" | "concurrency" | "explain">,
): Declaration => {
  const spec = lifecycleSpecs[id];
  return Object.freeze({
    ...value,
    id,
    ...spec,
    targetIdField: "taskId",
  });
};
const mutation = (
  id: string,
  actionInput: EntityActionInputContract,
  failureCode: string,
  criterionExplain: string,
  explain: string,
  targetIdField = "taskId",
  topology: Declaration["topology"] = id === "release" ? "center-forward-write" : "ledger-write",
  remoteEdgeAdmission: Declaration["remoteEdgeAdmission"] = id === "release" ? "via-center-forward" : "rejected",
): Declaration =>
  Object.freeze({
    id,
    ingress: `task-${id}`,
    commandType: null,
    transitionId: null,
    implementation: "catalog-runtime",
    topology,
    remoteEdgeAdmission,
    coordination: null,
    eventType: null,
    proof: Object.freeze([] as const),
    validatorCriterionRef: null,
    targetIdField,
    input: actionInput,
    criteria: Object.freeze([criterion(`repo-cell-task-mutation/${id}`, failureCode, criterionExplain)]),
    concurrency: mutationConcurrency,
    explain,
  });

export const declarations: readonly Declaration[] = Object.freeze([
  ...["claim", "settle", "revoke", "rerun"].map((operation) =>
    mutation(
      `witness-${operation}`,
      input([
        taskId,
        cli("executionId", "string", true, "--execution-id"),
        cli("gateId", "string", true, "--gate"),
        ...(operation === "claim" ? [] : [cli("runId", "string", true, "--run-id")]),
        ...(operation === "settle"
          ? [field("claimFence", "number"), field("diagnostic"), field("evidence", "json-object")]
          : []),
        ...(operation === "revoke" || operation === "rerun" ? [cli("reason", "string", true, "--reason")] : []),
      ]),
      "gate_run_stale",
      "The current submission, run identity, central source authority and claim fence agree.",
      `Apply the ${operation} transition to an Execution gate run through its owning Task.`,
    ),
  ),
  mutation(
    "witness-run",
    input([taskId, cli("executionId", "string", true, "--execution-id"), cli("gateId", "string", true, "--gate")]),
    "gate_run_stale",
    "The current submitted execution declares an applicable command completion source.",
    "Request the center source host to run one frozen completion gate.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  lifecycle("create", {
    input: createInput,
    criteria: Object.freeze([
      criterion(
        "preset-bootstrap/compileTaskPackage",
        "invalid_scaffold",
        "The resolved preset produces the required replay/v1 task package without path collisions.",
      ),
      criterion(
        "task-graph/validateTaskGraphV1",
        "invalid_graph_shape",
        "The task uses the canonical two-node replay/v1 graph.",
      ),
    ]),
    concurrency: mutationConcurrency,
    explain: "Create a canonical replay/v1 Task and its declared scaffold artifacts.",
  }),
  lifecycle("start", {
    input: input([
      field("squadRunId", "string", false, undefined, "^squad_[a-f0-9]{24}$"),
      taskId,
      wire(cli("stackOn", "string", false, "--stack-on"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      expectedVersion,
      wire(cli("executionId", "string", false, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      field("arrangementId", "string"),
      wire(
        cli("ttlMs", "number", false, "--ttl-ms", "single", {
          regex: "^[1-9][0-9]*$",
          projection: "number",
        }),
        { minimum: 1 },
      ),
      cli("dryRun", "boolean", false, "--dry-run", "boolean"),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-command-transitions/canStartExecution",
        "invalid_transition",
        "The task is in the implementation node with no active lease and the execution is the current round.",
      ),
      criterion(
        "task-lifecycle-command-transitions/start.validate",
        "invalid_proof",
        "The authenticated actor binding and reservation proof match the command.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "reserve", sameActorActiveLease: "idempotent-reuse" },
      { authority: "operation-id", sameActorActiveLease: "applied-no-op" },
    ),
    explain: "Acquire or idempotently reuse the actor's execution lease; checks out its Harness-managed worktree.",
  }),
  lifecycle("transition", {
    input: input([
      taskId,
      expectedVersion,
      field("status", "string", true, genericTaskTransitionTargets),
      cli("reason", "string", false, "--reason"),
      cli("force", "boolean", false, "--force", "boolean"),
    ]),
    criteria: Object.freeze([
      criterion(
        "lifecycle-status/explainStatusTransition",
        "invalid_transition",
        "The requested status transition is allowed and leaves the graph cursor unchanged.",
      ),
    ]),
    concurrency: mutationConcurrency,
    explain: "Move the canonical Task status while preserving its independent graph cursor.",
  }),
  mutation(
    "escalate",
    input([
      taskId,
      cli("question", "string", true, "--question", "single", {
        description: "The decision needed from the task owner.",
      }),
      cli("options", "string-array", false, "--option", "repeated", {
        description: "An answer the owner can choose; repeat for multiple options.",
      }),
      cli("recommendation", "string", false, "--recommend", "single", { description: "Your recommended answer." }),
      cli("reason", "string", false, "--reason", "single", {
        description: "Why work cannot continue without this ruling.",
      }),
    ]),
    "invalid_escalation",
    "The worker escalation names a question and belongs to the authenticated dispatch task.",
    'Use when a worker crosses a forbidden boundary, needs an owner ruling, a precondition is false, or another task blocks progress. Do not use for tradeoffs you can decide yourself. Example: ha task escalate <task-id> --question "May I change the fleet protocol?" --option "Keep scope" --option "Extend protocol" --recommend "Keep scope" --reason "Required writer is outside this task." This writes a structured ruling, marks the task blocked, and stops automatic re-dispatch until the owner answers.',
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "escalation-resolve",
    input([
      taskId,
      cli("dispatchId", "string", true, "--dispatch-id", "single", {
        description: "The dispatch listed by ha task dispatches.",
      }),
      cli("answer", "string", true, "--answer", "single", { description: "The ruling to pass to the next dispatch." }),
    ]),
    "invalid_escalation_resolution",
    "The owner answer names an awaiting escalation for this Task.",
    'Owner/CEO command: ha task escalation resolve <task-id> --dispatch-id <dispatch-id> --answer "<answer>". It records the answer, unblocks the task, and injects it into the next dispatch.',
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  lifecycle("submit", {
    input: input([
      taskId,
      expectedVersion,
      wire(cli("executionId", "string", false, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      cli("commitSha", "string", false, "--commit", "single", { regex: "^[0-9a-f]{40}$" }),
      cli("amend", "boolean", false, "--amend", "boolean"),
      cli("asOwner", "boolean", false, "--as-owner", "boolean"),
      ...optionalPacketFields(submissionFields),
      field("submission", "json-object"),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-command-transitions/submit.validate",
        "invalid_transition",
        "The active current execution is submitted with a valid submission packet.",
      ),
      criterion(
        "repo-cell-proof/proofFor.SubmitExecution",
        "lease_required",
        "The actor owns the active lease or the submitted execution being amended, or owns the task with --as-owner. " +
          "When no lease is held, ha task start reconnects to the active execution first.",
      ),
    ]),
    concurrency: taskConcurrency(
      {
        authority: "task-lease/v1",
        mode: "fence-and-release-on-initial-submit",
        amendment: "unleased-current-execution",
        versionProof: "leaseVersion",
      },
      { authority: "operation-id", retry: "canonical-event-replay" },
    ),
    explain: "Publish or amend the current cut and automatically dispatch its required reviewers.",
  }),
  lifecycle("review", {
    input: input(
      [
        taskId,
        expectedVersion,
        wire(cli("executionId", "string", false, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
        wire(cli("reviewId", "string", true, "--review-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
        ...optionalPacketFields(reviewPacketFields),
        ...packetSources(REVIEW_V1_SCHEMA.id, reviewPacketFields),
      ],
      [["fromFile", "jsonInput"]],
    ),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-review-transitions/review.validate",
        "invalid_transition",
        "The review targets the current submitted execution and its pinned content cut; " +
          "append-only Review history requires a new review id.",
      ),
      criterion(
        "repo-cell-proof/proofFor.RecordReview",
        "actor_unauthorized",
        "The reviewer is independent of the submitting executor after Policy qualification.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "must-be-released" },
      { authority: "operation-id", semanticKey: "reviewId" },
    ),
    explain:
      "Record an independent, content-pinned review. An approved review must cover each linked in_effect Decision " +
      'clause in decisionChecks, for example {"ref":"decision/dec_example/CH1","status":"satisfied"}. ' +
      "Use not_applicable with a non-empty rationale. A whole Decision link covers every chosen clause, " +
      "or the Decision ref if it has no chosen clauses. " +
      "changes_requested below the rework budget reopens rework.",
  }),
  lifecycle("respondReview", {
    input: input([
      taskId,
      expectedVersion,
      wire(cli("executionId", "string", true, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      ...packetSources(
        "TaskReviewRespondInput/v1",
        [field("responses", "json-object-array", true)],
        "invalid_field",
        'each responses entry has exactly these fields: {"reviewId":"<review id>","findingId":"<finding id, e.g. F1>",' +
          '"disposition":"adopt" or "rebut","rationale":"<what changed, or why not>"}',
      ),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-review-transitions/respondReview.validate",
        "invalid_transition",
        "The worker response targets every named blocking finding on a prior returned cut exactly once.",
      ),
      criterion(
        "repo-cell-proof/proofFor.RespondReview",
        "actor_unauthorized",
        "The response is written by the current implementation execution actor.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "held-current-execution" },
      { authority: "operation-id", semanticKey: "reviewId/findingId" },
    ),
    explain: "Respond to each blocking review finding before the next task submission freezes the responses.",
  }),
  lifecycle("rework", {
    input: input([
      taskId,
      expectedVersion,
      cli("executionId", "string", false, "--execution-id"),
      cli("takeover", "boolean", false, "--takeover", "boolean"),
      cli("submissionDigest", "string", false, "--submission-digest"),
      field("reviewId", "string", false),
      wire(cli("reason", "string", true, "--reason"), { maxLength: 8 * 1024 }),
      cli("agentId", "string", false, "--agent"),
      cli("runtimeInstanceId", "string", false, "--instance"),
      cli("model", "string", false, "--model"),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-command-transitions/rework.validate",
        "invalid_transition",
        "The owner returns any unleased in_review or review-exempt submitted cut with an auditable reason.",
      ),
      criterion(
        "repo-cell-proof/proofFor.ReworkTask",
        "invalid_proof",
        "The authenticated task-owning principal supplies an auditable reason.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "must-be-released" },
      { authority: "operation-id", semanticKey: "taskId/executionId/reviewId" },
    ),
    explain:
      "Return a cut; --takeover reserves its round. --agent selects its worker; otherwise the caller arranges it.",
  }),
  lifecycle("consent", {
    input: input([
      taskId,
      expectedVersion,
      // Consent is an owner signature on a named cut and review; stating both ids is what makes
      // the write explicit, so a probing call without them never reaches the ledger.
      wire(cli("executionId", "string", true, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      wire(cli("reviewId", "string", true, "--review-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      cli("dispose", "string-array", false, "--dispose", "repeated"),
      cli("rationale", "string", false, "--rationale"),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-review-transitions/consent.validate",
        "invalid_proof",
        "Consent selects an approved review or an owner-disposed changes_requested review of the current submission and pins review, content, and submission digests; owner override requires the task owner's principal and a rationale for every disposed review.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "must-be-released" },
      { authority: "operation-id", semanticKey: "reviewId" },
    ),
    explain: "Select a recorded Review with content-pinned owner consent.",
  }),
  lifecycle("complete", {
    input: input([
      taskId,
      expectedVersion,
      wire(cli("executionId", "string", false, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      cli("consent", "boolean", false, "--consent", "boolean"),
      cli("rationale", "string", false, "--rationale"),
      cli("reviewer", "string", false, "--reviewer"),
      field("ci"),
      cli("resolvedBy", "string", false, "--resolved-by"),
      cli("resolutionRationale", "string", false, "--resolution-rationale"),
      cli("resolutionFact", "string", false, "--resolution-fact"),
      {
        ...cli("factHolds", "fact-hold-array", false, "--fact-holds", "repeated", {
          format: "<fact-id>:<rationale>",
          regex: "^(?:fact/)?F-[0-9A-HJKMNP-TV-Z]{8}:.+$",
          projection: "fact-hold-array",
        }),
        fields: [field("factRef", "string", true), field("rationale", "string", true)],
      },
    ]),
    criteria: Object.freeze([
      criterion(
        "closeout-readiness/closeoutReadiness",
        "completion_blocked",
        "The submitted execution has approved consent and every canonical completion gate is ready.",
      ),
      criterion(
        "task-lifecycle-review-transitions/complete.validate",
        "invalid_proof",
        "Completion authority, released lease, and the typed gate receipt cut are valid.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "must-be-released" },
      { authority: "operation-id", retry: "closeout-stage-resume" },
    ),
    explain:
      "Advance the closeout state machine; --consent explicitly accepts a ready approved review, while --resolved-by resolves a sibling or merged commit.",
  }),
  lifecycle("transfer-owner", {
    input: input([
      taskId,
      expectedVersion,
      cli("to", "string", true, "--to"),
      cli("rationale", "string", true, "--rationale"),
    ]),
    criteria: Object.freeze([
      criterion(
        "task-lifecycle-command-transitions/transferAuthority.validate",
        "invalid_transition",
        "The Task is non-terminal and the target principal differs from the current effective owner.",
      ),
      criterion(
        "repo-cell-proof/proofFor.TransferTaskAuthority",
        "invalid_proof",
        "A human repository admin supplies a valid target principal and auditable rationale.",
      ),
    ]),
    concurrency: taskConcurrency(
      { authority: "task-lease/v1", mode: "mutation-specific" },
      { authority: "operation-id", semanticKey: "taskId/to" },
    ),
    explain: "Admin-only transfer of a non-terminal Task's effective owner while keeping createdBy immutable.",
  }),
  mutation(
    "release",
    input([
      taskId,
      cli("reason", "string", false, "--reason"),
      field("squadRunId", "string", false, undefined, "^squad_[a-f0-9]{24}$"),
      wire(field("executionId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      wire(field("terminalExecutionId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      wire(field("terminalRuntimeSessionId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      field("terminalProcessGroupPid", "number", false),
      field("claimOpId"),
    ]),
    "lease_conflict",
    "The Task has a releasable lease owned by the authenticated holder or an authorized recovery actor.",
    "Release the current Task execution lease while preserving its audit history.",
  ),
  mutation(
    "amend",
    input([taskId, cli("patches", "json-object-array", true, "--set", "repeated", { format: "<field>:<value>" })]),
    "invalid_amend",
    "The requested fields belong to the declared mutable Task metadata and no conflicting lease is active.",
    "Amend declared Task prose or metadata through the canonical Task event stream.",
  ),
  mutation(
    "annotate",
    input([
      taskId,
      cli("executionId", "string", true, "--execution-id"),
      cli("note", "string", true, "--note"),
      cli("annotationKind", "string", false, "--kind", "single", { enum: ["correction", "superseded-by"] }),
    ]),
    "invalid_annotation",
    "The annotation names an existing execution and appends an auditable note.",
    "Append a correction or superseded-by note to an existing Task execution.",
  ),
  mutation(
    "artifact-add",
    input(
      [
        taskId,
        field("squadRunId", "string"),
        cli("source", "string", false, "--source"),
        cli("run", "boolean", false, "--run", "boolean"),
        cli("destination", "string", false, "--destination"),
        field("content", "string"),
      ],
      [["source", "run"]],
    ),
    "invalid_artifact",
    "The artifact source and destination are valid for canonical document synchronization.",
    "Publish a Task artifact through canonical document synchronization.",
  ),
  mutation(
    "attest",
    input([
      taskId,
      cli("gateId", "string", true, "--gate"),
      cli("result", "string", true, "--result", "single", { enum: ["pass", "fail"] }),
      cli("mode", "string", false, "--mode", "single", { enum: ["approve", "override"] }),
      cli("note", "string", false, "--note"),
      cli("rationale", "string", false, "--rationale"),
    ]),
    "invalid_attestation",
    "The authenticated actor may record the requested completion-gate witness.",
    "Record a human witness for a Task completion gate.",
  ),
  mutation(
    "declare-executor",
    input([
      taskId,
      cli("executionId", "string", false, "--execution-id"),
      cli("agent", "string", false, "--agent"),
      cli("reason", "string", true, "--reason"),
    ]),
    "invalid_executor",
    "The submitted review execution is eligible for executor attribution.",
    "Declare the executor of an eligible submitted Task execution.",
  ),
  mutation(
    "dispatch-review",
    input([
      field("taskId", "string"),
      field("taskIds", "string-array", true),
      cli("agentId", "string", false, "--agent"),
      cli("executionId", "string", false, "--execution-id"),
      cli("runtimeInstanceId", "string", false, "--instance"),
      cli("model", "string", false, "--model"),
      cli(
        "effort",
        "string",
        false,
        "--effort",
        "single",
        {
          enum: ["minimal", "low", "medium", "high", "xhigh", "max"],
        },
        "invalid_runtime_effort",
      ),
      cli("fast", "boolean", false, "--fast", "boolean", {}, "invalid_runtime_fast"),
    ]),
    "invalid_review_dispatch",
    "Each selected Task has a submitted cut eligible for independent review dispatch.",
    "Dispatch an independent reviewer for a submitted Task cut.",
    "taskIds",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "progress-append",
    input([
      taskId,
      field("executionId", "string"),
      cli("text", "string", true, "--text"),
      cli("evidence", "json-object-array", false, "--evidence", "repeated", {
        format: "<type>:<path>:<summary>",
        regex: "^[a-z][a-z0-9_-]{0,31}:[^:]+:.+$",
      }),
      field("baseDocumentSha256", "string"),
      cli("asOwner", "boolean", false, "--as-owner", "boolean"),
    ]),
    "invalid_progress",
    "Progress is appended under the active Task lease or an authorized owner backfill.",
    "Append typed progress evidence to a Task.",
  ),
  mutation(
    "push",
    input([taskId]),
    "push_failed",
    "The Task worktree publish is accepted by the daemon-held Git credential and its receipt is recorded.",
    "Publish the current Task worktree branch and record its canonical receipt.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "pr-rerun-failed",
    input([taskId]),
    "pr_rerun_failed",
    "The Task PR is open in a same-repo hosting repository and daemon-held hosting credentials are available.",
    "Rerun failed CI workflow runs or jobs for the Task PR without mutating branch code.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "pr-update-branch",
    input([taskId]),
    "pr_update_conflict",
    "The Task PR is open in a same-repo hosting repository and can be updated cleanly onto its base branch.",
    "Safely update or rebase the Task PR branch against its target base branch on the hosting provider.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "land",
    input([
      taskId,
      wire(cli("executionId", "string", false, "--execution-id"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      wire(cli("rationale", "string", false, "--rationale"), { maxLength: 8 * 1024 }),
    ]),
    "pr_merge_blocked",
    "The Task is in_review with an approved independent review, 0 failed/pending CI checks, and mergeable=CLEAN.",
    "Verify approved review and green CI, merge the Task PR via merge-commit, fetch origin, annotate merge_commit_sha, and complete the Task.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "rematerialize",
    input([
      field("taskId", "string"),
      cli("all", "boolean", false, "--all", "boolean"),
      cli("dryRun", "boolean", false, "--dry-run", "boolean"),
    ]),
    "rematerialize_failed",
    "Managed Task documents are rendered from the current canonical projection.",
    "Re-render managed Task documents from the canonical projection.",
  ),
  mutation(
    "settle",
    input([taskId]),
    "settlement_failed",
    "The Task settlement chain can proceed through lease, document, submission, and evidence stages.",
    "Assemble the deterministic post-delivery Task settlement chain.",
    "taskId",
    "center-forward-write",
    "via-center-forward",
  ),
  mutation(
    "archive",
    input(
      [
        wire(field("taskId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
        field("taskIds", "string-array"),
        cli("filter", "string", false, "--filter"),
        cli("before", "string", false, "--before"),
        cli("reason", "string", true, "--reason"),
        cli("archivedBy", "string", false, "--archived-by"),
        cli("archiveField", "string", false, "--archive-field"),
      ],
      [["taskId", "taskIds", "filter"]],
    ),
    "invalid_disposition",
    "Each selected Task is active, unleased, and eligible for archival.",
    "Archive one or more Task packages while retaining canonical evidence and history.",
  ),
  mutation(
    "supersede",
    input(
      [
        field("oldTaskId", "string", true),
        cli("title", "string", false, "--title"),
        cli("slug", "string", false, "--slug"),
        cli("byTaskId", "string", false, "--by"),
        cli("confirm", "string", false, "--confirm"),
        cli("reason", "string", false, "--reason"),
        cli("deletedBy", "string", false, "--deleted-by"),
        cli("allowOpenFindings", "boolean", false, "--allow-open-findings", "boolean"),
      ],
      [["title", "byTaskId"]],
    ),
    "invalid_disposition",
    "The old Task is active, unleased, has no unsettled dispatch, and names or creates one valid replacement.",
    "Archive old work and preserve explicit replacement lineage.",
    "oldTaskId",
  ),
  mutation(
    "delete",
    input([
      taskId,
      field("mode", "string", true, ["soft", "hard"]),
      cli("confirm", "string", false, "--confirm"),
      cli("reason", "string", false, "--reason"),
      cli("deletedBy", "string", false, "--deleted-by"),
    ]),
    "hard_delete_forbidden",
    "Production Task deletion is soft, auditable, and applies only without an active lease.",
    "Soft-delete a Task through canonical disposition authority; hard delete remains forbidden.",
  ),
  mutation(
    "reopen",
    input([taskId, cli("reason", "string", true, "--reason")]),
    "invalid_disposition",
    "The Task is nonterminal, unleased, and currently archived or tombstoned.",
    "Reopen an archived or tombstoned nonterminal Task package.",
  ),
  mutation(
    "contract-migrate",
    input([
      wire(field("taskId"), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
      field("mode", "string", true, ["dry-run", "apply"]),
      field("repairPresetSnapshotDigest"),
      field("repairTaskContractBody"),
      field("repairPresetId"),
      field("repairTaskClass"),
    ]),
    "contract_current",
    "Each selected legacy Task has one deterministic task-contract/v1 backfill or repair.",
    "Plan or apply deterministic Task contract backfills through the catalog runtime.",
  ),
  mutation(
    "preset-upgrade",
    input([taskId]),
    "content_not_ready",
    "The Task and its managed contract are ready for an explicit preset snapshot upgrade.",
    "Upgrade the frozen preset snapshot recorded by a Task.",
  ),
]);

const receiptFields: readonly EntityActionInputField[] = Object.freeze(
  [...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional].map((name) => {
    if (name === "next") return field(name, "json-object-array");
    if (name !== "proof")
      return field(
        name,
        name === "revision" || name === "expectedVersion"
          ? "number"
          : name === "outcome" || name === "opId" || name === "status"
            ? "string"
            : "json-object",
        WRITE_RECEIPT_SCHEMA.required.includes(name as never),
        name === "outcome" ? WRITE_RECEIPT_SCHEMA.outcomes : undefined,
      );
    const fields = Object.freeze([
      field("committedRevision", "number"),
      field("appliedCut", "number"),
      field("ackCut", "number"),
      field("durable", "boolean", true),
      field("canonicalVisible", "boolean", true),
      field("worktreeVisible", "boolean", true),
    ]);
    return objectField(name, fields);
  }),
);
const lifecycleResult = Object.freeze({
  schema: "entity-action-result/v2" as const,
  baseSchemaRef: WRITE_RECEIPT_SCHEMA.id,
  fields: receiptFields,
  obligations: Object.freeze([]),
});
const createResult = Object.freeze({
  ...lifecycleResult,
  fields: Object.freeze([
    ...receiptFields,
    wire(field("taskId", "string", true), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
    field("taskStatus", "string", true, ["planned"]),
    field("packagePath", "string", true),
    // The workspace spelling the CLI prints beside the canonical `packagePath`; GUI receipts
    // validate the field, so it is part of the result schema even though it is optional.
    field("workspacePackagePath", "string", false),
    field("generatedPaths", "string-array", true),
    field("presetDigest", "string", true),
    field("scaffoldDigest", "string", true),
    wire(field("presetId", "string", true), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
    wire(field("profileId", "string", true), { pattern: "^[A-Za-z0-9_-]{1,96}$" }),
    field("outputShape", "string", true),
    field("completionGates", "string-array", true),
    field("dryRun", "boolean", true),
  ]),
  obligations: Object.freeze([
    Object.freeze({ kind: "repository-diff" as const, when: equals("result.outputShape", "repository-diff") }),
  ]),
});

const createFailureCodes = Object.freeze([
  "missing_field",
  "decision_required",
  "decision_not_found",
  "decision_not_in_effect",
  "decision_clause_not_found",
  "invalid_field",
  "invalid_command",
  "invalid_title",
  "invalid_task_class",
  "task_class_required",
  "task_class_mismatch",
  "invalid_task_scaffold",
  "settings_projection_unavailable",
  "snapshot_mismatch",
  "invalid_scaffold",
  "invalid_bootstrap",
  "invalid_node_set",
  "invalid_graph_shape",
  "invalid_return_edge",
  "invalid_forward_path",
  "forward_fan_out",
  "forward_cycle",
]);

function failureCodes(declaration: Declaration): EntityActionContract["failureCodes"] {
  const inputs = declaration.input.fields.flatMap((item) => (item.cli ? [item.cli.error.code] : [])),
    transitions = declaration.transitionId
      ? [
          "invalid_transition",
          "invalid_proof",
          "invalid_schema",
          ...(declaration.id === "transition" ? ["missing_field", "force_reason_required"] : []),
          ...(declaration.id === "review" ? ["manual_intervention_required"] : []),
        ]
      : [],
    codes = [
      ...(declaration.id === "create" ? createFailureCodes : []),
      ...inputs,
      ...transitions,
      ...declaration.criteria.map(({ failureCode }) => failureCode),
    ];
  return Object.freeze(
    [...new Set(codes)].map((code) =>
      Object.freeze({
        code,
        source: (inputs.includes(code) ? "input" : transitions.includes(code) ? "transition" : "criterion") as
          | "input"
          | "transition"
          | "criterion",
        explain: `${declaration.id} may reject with ${code}.`,
        nextCapabilityRef: null,
      }),
    ),
  );
}

const artifact = (
  slot: string,
  role: string,
  pathTemplate: string,
  owner: "machine" | "doc-sync",
  policyId: string,
  editCapabilityRef: string | null,
  scaffoldRequired: boolean,
) => Object.freeze({ slot, role, pathTemplate, owner, policyId, editCapabilityRef, scaffoldRequired });
const document = (
  slot: string,
  pathTemplate: string,
  authority: "typed-machine-writer" | "doc-sync",
  directEdit: boolean,
  readinessRequired: boolean,
  scaffoldRequired: boolean,
) => Object.freeze({ slot, pathTemplate, authority, directEdit, readinessRequired, scaffoldRequired });

export function descriptorFacets(id: string) {
  const create = id === "create";
  return {
    stateTransition: stateTransition(id),
    result: create ? createResult : lifecycleResult,
    publication: create
      ? Object.freeze({
          preview: equals("result.dryRun", true),
          canonicalVisible: all(equals("result.dryRun", false), equals("result.proof.canonicalVisible", true)),
          pendingCanonical: all(equals("result.dryRun", false), equals("result.proof.canonicalVisible", false)),
          receiptLookupCapabilityRef: "receipt.show" as const,
        })
      : null,
    // dec_81C77B1E9E9B3860C38319CD5E/CH1: artifact paths come from the selected preset, not a universal empty-file requirement.
    ownedArtifacts: create
      ? Object.freeze([
          artifact(
            "task.plan",
            "plan",
            "{packagePath}/task_plan.md",
            "doc-sync",
            "markdown-body-replaceable/v1",
            "doc.edit",
            true,
          ),
          artifact(
            "task.contract",
            "contract",
            "{packagePath}/task-contract.json",
            "machine",
            "typed-machine-writer/v1",
            null,
            false,
          ),
        ])
      : Object.freeze([]),
    managedDocuments: create
      ? Object.freeze([
          document("task.index", "INDEX.md", "typed-machine-writer", false, false, false),
          document("task.closeout", "closeout.md", "doc-sync", false, false, true),
        ])
      : id === "start"
        ? Object.freeze([document("task.plan", "task_plan.md", "doc-sync", true, true, false)])
        : Object.freeze([]),
    followUps: create
      ? Object.freeze([
          Object.freeze({
            capabilityRef: "task.start",
            role: "primary" as const,
            when: all(equals("result.dryRun", false), equals("result.proof.canonicalVisible", true)),
            args: Object.freeze({
              packagePath: Object.freeze({ resultPath: "result.packagePath" }),
              ledgerPackagePath: "{ledgerPackagePath}",
              taskId: Object.freeze({ resultPath: "result.taskId" }),
            }),
          }),
          Object.freeze({
            capabilityRef: "task.artifacts",
            role: "artifact" as const,
            when: null,
            args: Object.freeze({
              packagePath: Object.freeze({ resultPath: "result.packagePath" }),
            }),
          }),
        ])
      : Object.freeze([]),
  };
}

export function createTaskActionCatalog(baseAction: (id: string) => EntityActionContract) {
  return Object.freeze({
    ref: "kernel/task-action/v1",
    actions: Object.freeze(
      declarations.map((declaration): EntityActionContract => {
        // A declared validator that is not one of the Action's own criteria cannot be attributed:
        // the settlement layer rejects the mismatch as an invalid store, and the runtime would have
        // to invent a criterion. Fail at declaration time, where the name is still in view.
        if (
          declaration.validatorCriterionRef !== null &&
          !declaration.criteria.some(({ ref }) => ref === declaration.validatorCriterionRef)
        )
          throw new Error(
            `Task Action ${declaration.id} declares invocation validator ` +
              `${declaration.validatorCriterionRef}, which is not one of its criteria.`,
          );
        return withDerivedActionReturns(
          Object.freeze({
            ...baseAction(declaration.id),
            ...descriptorFacets(declaration.id),
            input: input(
              [
                ...declaration.input.fields,
                ...(["submit", "complete"].includes(declaration.id)
                  ? [field("verb", "string", false, [declaration.ingress.slice("task-".length)])]
                  : []),
                ...(declaration.commandType ? [field("commandType", "string", false, [declaration.commandType])] : []),
              ],
              declaration.input.exactlyOneOf,
            ),
            criteria: Object.freeze([
              ...(declaration.transitionId
                ? [
                    criterion(
                      "task-lifecycle-contract-support/revisionIssues",
                      "invalid_transition",
                      "The command expectedVersion equals the canonical Task projection revision at commit time.",
                    ),
                  ]
                : []),
              ...declaration.criteria,
            ]),
            failureCodes: failureCodes(declaration),
            concurrency: declaration.concurrency,
            effects: Object.freeze(
              declaration.transitionId
                ? [
                    { ref: "task-lifecycle-publication/compileTaskLifecycleWrite", projection: "TaskProjection" },
                    { ref: `task-lifecycle-transitions/${declaration.transitionId}`, projection: "TaskProjection" },
                  ]
                : [{ ref: `repo-cell-task-mutation/${declaration.id}`, projection: "TaskProjection" }],
            ),
            explain: declaration.explain,
            execution: Object.freeze({
              ingress: declaration.ingress,
              compile: null,
              read: false,
              implementation: declaration.implementation,
              topology: declaration.topology,
              remoteEdgeAdmission: declaration.remoteEdgeAdmission,
              targetIdField: declaration.targetIdField,
              ...(declaration.transitionId && declaration.commandType && declaration.coordination
                ? {
                    lifecycle: Object.freeze({
                      transitionId: declaration.transitionId,
                      commandType: declaration.commandType,
                      targetIdField: "executionId",
                      coordination: declaration.coordination,
                      eventType: declaration.eventType!,
                      proof: declaration.proof,
                      validatorCriterionRef: declaration.validatorCriterionRef,
                    }),
                  }
                : {}),
            }),
          }),
        );
      }),
    ),
  });
}
