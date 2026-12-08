// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { explainEntityKind, getEntityKindContract } from "../../src/domain/entity-kind-registry.ts";
import { projectActionState, validateEntityActionDescriptor } from "../../src/domain/entity-action-descriptor.ts";
import { REVIEW_V1_SCHEMA } from "../../src/domain/review.ts";
import { TASK_LIFECYCLE_TRANSITIONS } from "../../src/domain/task-lifecycle-transitions.ts";
import { TASK_LIFECYCLE_COMMAND_CATALOG } from "../../src/domain/task-lifecycle-contract-catalog.ts";
import { evaluateTaskActionCapability, taskActionUsage } from "../../src/domain/task-action-capability.ts";
import { implementer, lifecycleFixture } from "../store/task-lifecycle-fixture.ts";

const concurrencyFields = [
  "expectedVersion",
  "leasePolicy",
  "occurrenceClaim",
  "idempotency",
  "artifactOwnership",
] as const;

test("owner rework exposes explicit worker identity overrides", () => {
  const action = getEntityKindContract("task")?.actionCatalog?.actions.find(({ id }) => id === "rework");
  assert.ok(action);
  const fields = new Map(action.input.fields.map((field) => [field.field, field] as const));
  for (const [field, flag] of [
    ["takeover", "--takeover"],
    ["executionId", "--execution-id"],
    ["submissionDigest", "--submission-digest"],
    ["agentId", "--agent"],
    ["runtimeInstanceId", "--instance"],
    ["model", "--model"],
  ] as const) {
    assert.equal(fields.get(field)?.required, false, field);
    assert.equal(fields.get(field)?.cli?.name, flag, field);
  }
});

test("task creation does not declare a generic artifact placeholder", () => {
  const action = getEntityKindContract("task")?.actionCatalog?.actions.find(({ id }) => id === "create");
  assert.ok(action);
  assert.equal(
    action.ownedArtifacts.some(({ slot }) => slot === "task.artifacts.keep"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(action.ownedArtifacts), /artifacts\/.gitkeep/u);
});

test("all public Task writes are complete executable Action contracts", () => {
  const task = getEntityKindContract("task"),
    actions = task?.actionCatalog?.actions ?? [];
  assert.deepEqual(
    actions.map(({ id }) => id),
    [
      "witness-claim",
      "witness-settle",
      "witness-revoke",
      "witness-rerun",
      "witness-run",
      "create",
      "start",
      "transition",
      "escalate",
      "escalation-resolve",
      "submit",
      "review",
      "respondReview",
      "rework",
      "consent",
      "complete",
      "transfer-owner",
      "release",
      "amend",
      "annotate",
      "artifact-add",
      "attest",
      "declare-executor",
      "dispatch-review",
      "progress-append",
      "push",
      "pr-rerun-failed",
      "pr-update-branch",
      "land",
      "rematerialize",
      "settle",
      "archive",
      "supersede",
      "delete",
      "reopen",
      "contract-migrate",
      "preset-upgrade",
      "assign",
      "unassign",
      "materialize",
      "pin",
      "unpin",
    ],
  );
  for (const action of actions) {
    assert.ok(action.execution, action.id);
    assert.equal(action.actor.source, "authenticated-binding");
    assert.equal(action.target.kind, "task");
    assert.equal(
      action.input.schema,
      action.id === "assign" ||
        action.id === "unassign" ||
        action.id === "pin" ||
        action.id === "unpin" ||
        action.id === "materialize"
        ? "entity-action-input/v1"
        : "entity-action-input/v2",
    );
    // Host-local document restoration adds no Task lifecycle readiness judgment.
    if (action.id === "materialize") {
      assert.deepEqual(action.criteria, []);
      assert.equal(action.execution?.ingress, "doc-materialize");
      assert.equal(action.policy.action, "doc-materialize");
      assert.equal(taskActionUsage(action, "task-1"), "ha doc materialize --task task-1");
    } else assert.ok(action.criteria.length >= 1, action.id);
    assert.deepEqual(Object.keys(action.concurrency), concurrencyFields);
    assert.ok(["execution", "task", "entity"].includes(String(action.concurrency.artifactOwnership.owner)), action.id);
    assert.ok(
      action.effects.every(({ ref }) =>
        action.id === "assign" || action.id === "unassign"
          ? ref.startsWith("relation/") || ref.startsWith("assignment/")
          : action.id === "pin" || action.id === "unpin"
            ? ref === "entity-pin-event/v1"
            : ref.includes("task-lifecycle") || ref.includes("task-mutation"),
      ),
      action.id,
    );
    assert.equal(action.result.schema, "entity-action-result/v2");
    assert.equal(action.returns.schema, "action-result/v1");
    assert.deepEqual(validateEntityActionDescriptor(action), [], action.id);
    assert.ok(action.explain.length > 0);
  }
  for (const [id, ingress] of [
    ["annotate", "task-annotate"],
    ["artifact-add", "task-artifact-add"],
    ["attest", "task-attest"],
    ["declare-executor", "task-declare-executor"],
    ["dispatch-review", "task-dispatch-review"],
    ["escalate", "task-escalate"],
    ["escalation-resolve", "task-escalation-resolve"],
    ["progress-append", "task-progress-append"],
    ["push", "task-push"],
    ["pr-rerun-failed", "task-pr-rerun-failed"],
    ["pr-update-branch", "task-pr-update-branch"],
    ["land", "task-land"],
    ["rematerialize", "task-rematerialize"],
    ["settle", "task-settle"],
    ["preset-upgrade", "preset-upgrade"],
  ] as const) {
    const action = actions.find((candidate) => candidate.id === id);
    assert.equal(action?.execution?.ingress, ingress);
    assert.equal(action?.policy.action, ingress);
  }
  assert.deepEqual(explainEntityKind("task").transitions.available, [
    "witness-claim",
    "witness-settle",
    "witness-revoke",
    "witness-rerun",
    "witness-run",
    "create",
    "start",
    "transition",
    "escalate",
    "escalation-resolve",
    "submit",
    "review",
    "respondReview",
    "rework",
    "consent",
    "complete",
    "transfer-owner",
    "release",
    "amend",
    "annotate",
    "artifact-add",
    "attest",
    "declare-executor",
    "dispatch-review",
    "progress-append",
    "push",
    "pr-rerun-failed",
    "pr-update-branch",
    "land",
    "rematerialize",
    "settle",
    "archive",
    "supersede",
    "delete",
    "reopen",
    "contract-migrate",
    "preset-upgrade",
    "assign",
    "unassign",
    "materialize",
    "pin",
    "unpin",
  ]);
  assert.deepEqual(explainEntityKind("agent").transitions.available, [
    "install",
    "delete",
    "retire",
    "validate",
    "list",
    "inspect",
    "assign",
    "unassign",
    "pin",
    "unpin",
  ]);
});

test("worker escalation and owner resolution are classified Task capabilities", () => {
  const actions = getEntityKindContract("task")?.actionCatalog?.actions ?? [],
    snapshot = lifecycleFixture().snapshot;
  for (const id of ["escalate", "escalation-resolve"] as const) {
    const action = actions.find((candidate) => candidate.id === id);
    assert.ok(action, id);
    assert.equal(
      evaluateTaskActionCapability({ action, snapshot, actor: implementer, invocation: { taskId: "task-1" } })[0]
        ?.status,
      "invocation-required",
      id,
    );
  }
});

test("Task base pin Actions explain their real EntityRef target and reject a missing Task", () => {
  const task = getEntityKindContract("task"),
    snapshot = lifecycleFixture().snapshot;
  assert.ok(task?.actionCatalog);
  for (const id of ["pin", "unpin"] as const) {
    const action = task.actionCatalog.actions.find((candidate) => candidate.id === id);
    assert.ok(action);
    assert.equal(taskActionUsage(action, "task-1"), `ha ${id} task/task-1`);
    assert.equal(evaluateTaskActionCapability({ action, snapshot, actor: implementer })[0]?.status, "met");
    assert.equal(
      evaluateTaskActionCapability({ action, snapshot: { ...snapshot, task: null }, actor: implementer })[0]?.status,
      "unmet",
    );
  }
});

test("named lifecycle specifications preserve every execution metadata field", () => {
  const actions = getEntityKindContract("task")?.actionCatalog?.actions ?? [];
  assert.deepEqual(
    actions.flatMap((action) => {
      const execution = action.execution,
        lifecycle = execution?.lifecycle;
      return execution && lifecycle
        ? [
            {
              id: action.id,
              ingress: execution.ingress,
              commandType: lifecycle.commandType,
              transitionId: lifecycle.transitionId,
              implementation: execution.implementation,
              topology: execution.topology,
              coordination: lifecycle.coordination,
              eventType: lifecycle.eventType,
              proof: lifecycle.proof,
            },
          ]
        : [];
    }),
    [
      {
        id: "create",
        ingress: "task-create",
        commandType: "CreateReplayTask",
        transitionId: "create_replay_task",
        implementation: "task-lifecycle",
        topology: "center-forward-write",
        coordination: "execute",
        eventType: "task_created",
        proof: ["taskIdUnique", "actorBinding", "validGraph"],
      },
      {
        id: "start",
        ingress: "task-start",
        commandType: "StartExecution",
        transitionId: "start_execution",
        implementation: "task-lifecycle",
        topology: "center-forward-write",
        coordination: "reserve",
        eventType: "execution_started",
        proof: ["actorBinding", "deliveryBaseline", "reservation"],
      },
      {
        id: "transition",
        ingress: "task-transition",
        commandType: "TransitionTask",
        transitionId: "transition_task",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "task_transitioned",
        proof: ["auditedReasonWhenRequired"],
      },
      {
        id: "submit",
        ingress: "task-submit",
        commandType: "SubmitExecution",
        transitionId: "submit_execution",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "execution_submitted",
        proof: ["actorBinding", "leaseVersion-or-submitted-cut", "submission"],
      },
      {
        id: "review",
        ingress: "task-review-execution",
        commandType: "RecordReview",
        transitionId: "record_execution_review",
        implementation: "task-lifecycle",
        topology: "local-arbiter",
        coordination: "execute",
        eventType: "review_recorded",
        proof: ["independentActor", "execution-review@v1", "contentCut"],
      },
      {
        id: "respondReview",
        ingress: "task-respond-review",
        commandType: "RespondReview",
        transitionId: "respond_review",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "task_review_responded",
        proof: ["actorBinding", "execution-review-response@v1", "contentCut"],
      },
      {
        id: "rework",
        ingress: "task-rework",
        commandType: "ReworkTask",
        transitionId: "rework_task",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "submission_returned",
        proof: ["ownerActor", "task-rework@v1", "exhaustedBudgetOrOwnerBlocker", "auditableReason"],
      },
      {
        id: "consent",
        ingress: "task-review-consent",
        commandType: "RecordReviewConsent",
        transitionId: "record_review_consent",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "review_consent_recorded",
        proof: ["ownerActor", "execution-consent@v1", "reviewDigest", "contentDigest", "submissionDigest"],
      },
      {
        id: "complete",
        ingress: "task-complete",
        commandType: "CompleteTask",
        transitionId: "complete_task",
        implementation: "task-completion",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "task_completed",
        proof: ["ownerOrCommander", "reviewConsent", "typedGateReceipts", "noActiveLease"],
      },
      {
        id: "transfer-owner",
        ingress: "task-transfer-owner",
        commandType: "TransferTaskAuthority",
        transitionId: "transfer_task_authority",
        implementation: "task-lifecycle",
        topology: "ledger-write",
        coordination: "execute",
        eventType: "task_authority_transferred",
        proof: ["humanAdminActor", "task-transfer-owner@v1", "targetPerson", "auditableReason"],
      },
    ],
  );
});

// A rejection is attributed to the criterion the Action declares, so a declared validator that is
// not one of its own criteria would be attributed to a ref settlement cannot resolve. Creation is
// the one Action whose refusals are attributed before the lifecycle runtime, so it declares none.
test("every lifecycle Action declares an invocation validator among its own criteria", () => {
  const actions = getEntityKindContract("task")?.actionCatalog?.actions ?? [],
    lifecycle = actions.flatMap((action) => {
      const declared = action.execution?.lifecycle?.validatorCriterionRef;
      return action.execution?.lifecycle
        ? [{ id: action.id, refs: action.criteria.map(({ ref }) => ref), declared }]
        : [];
    });
  assert.equal(lifecycle.length, 10);
  assert.deepEqual(
    lifecycle.filter(({ declared }) => declared === null).map(({ id }) => id),
    ["create"],
  );
  for (const { id, refs, declared } of lifecycle) {
    if (declared === null) continue;
    assert.ok(refs.includes(declared), `${id} declares ${declared}, which is not one of ${refs.join(", ")}`);
  }
});

test("task creation result and all eight guidance entries derive from its descriptor", () => {
  const create = getEntityKindContract("task")?.actionCatalog?.actions.find(({ id }) => id === "create");
  assert.ok(create);
  assert.deepEqual(
    TASK_LIFECYCLE_COMMAND_CATALOG.find(({ commandType }) => commandType === "CreateReplayTask")?.returns,
    create.returns,
  );
  assert.deepEqual(create.returns.guidance, [
    { kind: "repository-diff-contract", args: {}, when: { outputShape: "repository-diff" } },
    { kind: "task-create-publish", args: {}, when: { dryRun: true } },
    {
      kind: "task-create-start",
      args: { packagePath: "{packagePath}", ledgerPackagePath: "{ledgerPackagePath}", taskId: "{taskId}" },
      when: { dryRun: false, "proof.canonicalVisible": true },
    },
    {
      kind: "receipt-query",
      args: { opId: "{opId}" },
      when: { dryRun: false, "proof.canonicalVisible": false },
    },
    { kind: "edit-plan", args: { packagePath: "{packagePath}" } },
    { kind: "task-artifacts", args: { packagePath: "{packagePath}" } },
    { kind: "pin-agenda", args: { entityKind: "task", entityId: "{taskId}" }, when: { dryRun: false } },
    { kind: "ledger-managed", args: { fields: ["INDEX.md", "closeout.md"] } },
  ]);
  for (const field of [
    "taskId",
    "status",
    "packagePath",
    "generatedPaths",
    "presetDigest",
    "scaffoldDigest",
    "presetId",
    "profileId",
    "outputShape",
    "completionGates",
    "dryRun",
    "proof.canonicalVisible",
  ])
    assert.ok(create.returns.fields.includes(field), field);
});

test("pinnable entity creation actions derive one optional agenda follow-up", () => {
  for (const [kind, actionId, entityId] of [
    ["task", "create", "taskId"],
    ["decision", "propose", "decisionId"],
    ["schedule", "create", "scheduleId"],
  ] as const) {
    const action = getEntityKindContract(kind)?.actionCatalog?.actions.find(({ id }) => id === actionId);
    assert.ok(action, `${kind}.${actionId}`);
    assert.deepEqual(
      action.returns.guidance.filter(({ kind: guidanceKind }) => guidanceKind === "pin-agenda"),
      [
        {
          kind: "pin-agenda",
          args: { entityKind: kind, entityId: `{${entityId}}` },
          ...(kind === "task" ? { when: { dryRun: false } } : {}),
        },
      ],
    );
  }
});

test("nested vocabularies retain identity and guarded lifecycle actions omit static state projections", () => {
  const actions = getEntityKindContract("task")?.actionCatalog?.actions ?? [],
    review = actions.find(({ id }) => id === "review")!,
    verdict = review.input.fields
      .find(({ field }) => field === "fromFile")
      ?.cli?.jsonSchema?.fields.find(({ field }) => field === "verdict");
  assert.strictEqual(verdict?.value?.kind === "string" ? verdict.value.enumRef : undefined, REVIEW_V1_SCHEMA.verdicts);
  assert.equal(projectActionState(review, { verdict: "changes_requested" }, {}), null);
  const complete = actions.find(({ id }) => id === "complete")!;
  assert.equal(projectActionState(complete, {}, {}), null);
  const lifecycleActionIds = new Set(TASK_LIFECYCLE_TRANSITIONS.map(({ actionId }) => actionId));
  for (const action of actions)
    if (action.id !== "create" && lifecycleActionIds.has(action.id))
      assert.equal(action.stateTransition, null, action.id);
  for (const transition of TASK_LIFECYCLE_TRANSITIONS)
    assert.deepEqual(Object.keys(transition).sort(), [
      "actionId",
      "matches",
      ...(transition.offline ? ["offline"] : []),
      "reduce",
      "validate",
    ]);
  assert.equal(new Set(actions.flatMap(({ returns }) => returns.guidance.map(({ kind }) => kind))).size, 8);
});

test("generic transition CLI and wire targets share the canonical lifecycle vocabulary", () => {
  const transition = getEntityKindContract("task")?.actionCatalog?.actions.find(({ id }) => id === "transition");
  assert.ok(transition);
  const status = transition.input.fields.find(({ field }) => field === "status");
  assert.ok(status);
  assert.deepEqual(status.enum, ["planned", "active", "blocked", "in_review", "done", "cancelled"]);
  assert.equal(status.wire, undefined, "transport must inherit the shared status field");
  const reason = transition.input.fields.find(({ field }) => field === "reason");
  assert.ok(reason);
  assert.equal(reason.required, false, "the aggregate decides which moves require an audit reason");
  assert.equal(reason.wire, undefined, "transport must inherit the shared reason field");
});

test("CompleteTask reducer output is not advertised as an unguarded static projection", () => {
  const complete = getEntityKindContract("task")?.actionCatalog?.actions.find(({ id }) => id === "complete");
  assert.ok(complete);
  const snapshot = lifecycleFixture().snapshot;
  assert.equal(projectActionState(complete, {}, {}), null);
  assert.equal(snapshot.task?.status, "done");
  assert.equal(snapshot.task?.currentNode, "review");
});

test("Agent-readable input and CLI facets share the same field declarations", () => {
  const actions = getEntityKindContract("task")?.actionCatalog?.actions ?? [];
  for (const action of actions) {
    const cliFields = action.input.fields.filter(({ cli }) => cli);
    assert.equal(new Set(cliFields.map(({ field }) => field)).size, cliFields.length, action.id);
    assert.ok(
      cliFields.every(({ cli }) => cli?.name.startsWith("--")),
      action.id,
    );
  }
  const submit = actions.find(({ id }) => id === "submit")!,
    complete = actions.find(({ id }) => id === "complete")!;
  assert.deepEqual(submit.input.exactlyOneOf, []);
  assert.deepEqual(
    submit.input.fields.flatMap(({ cli }) => (cli ? [cli.name] : [])),
    ["--execution-id", "--commit", "--amend", "--as-owner"],
  );
  assert.ok(submit.input.fields.some(({ field, cli }) => field === "completionClaim" && cli === undefined));
  assert.ok(!complete.input.fields.some(({ cli }) => cli?.name === "--ci" || cli?.name === "--path"));
});

test("entity explain reports all runtime-local bounded-context Action exceptions", () => {
  assert.deepEqual(
    explainEntityKind("task").boundedContextExceptions.map(({ boundedContext }) => boundedContext),
    ["daemon-user-root", "preset-library", "daemon-user-root", "terminal-host"],
  );
});

// dec_4190D5EA63D9DD208CE946F133: each run action declares only the input it consumes.
test("GateRun actions expose operation-specific fields without unrelated result payloads", () => {
  const actions = getEntityKindContract("task")!.actionCatalog!.actions;
  for (const [id, extra] of [
    ["claim", []],
    ["settle", ["runId", "claimFence", "diagnostic", "evidence"]],
    ["revoke", ["runId", "reason"]],
    ["rerun", ["runId", "reason"]],
  ] as const) {
    const action = actions.find((value) => value.id === `witness-${id}`)!;
    assert.deepEqual(
      action.input.fields.map(({ field }) => field),
      ["taskId", "executionId", "gateId", ...extra],
    );
  }
});
