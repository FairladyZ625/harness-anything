// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { validateExecutionV1 } from "../../src/domain/execution.ts";
import { compileEntityUpsert } from "../../src/domain/entity-event-compile.ts";
import { validateEntityJsonSchema } from "../../src/domain/entity-json-schema.ts";
import {
  interpretEntityValue,
  interpretEmbeddedEntityProjections,
  type EntityProjectionContract,
} from "../../src/domain/entity-kind-projection.ts";
import { explainEntityKind, getEntityKindContract } from "../../src/domain/entity-kind-registry.ts";
import { isAllowedRelationKindTriple } from "../../src/domain/entity-relation.ts";
import { parseEntityRef } from "../../src/domain/entity-ref.ts";
import { validateReviewFindings } from "../../src/domain/review.ts";

const actor = { principal: { personId: "person-1" }, executor: { kind: "agent" as const, id: "agent-1" } };

test("execution and review are dependency-free EntityKindContracts with lifecycle relations", () => {
  const execution = {
      schema: "execution/v1",
      executionId: "exe_01KXZ6PY19GBXMBRHBXQT3Q0DH",
      taskId: "task_01j00000000000000000000000",
      nodeId: "implementation",
      iteration: 0,
      state: "active",
      actor,
      claimedAt: "2026-08-25T00:00:00.000Z",
      submittedAt: null,
      closedAt: null,
      submission: null,
      gateRuns: [],
    },
    review = {
      schema: "review/v1",
      reviewId: "rev_88E36DD4172ECC8AC1C0FF318A",
      taskId: execution.taskId,
      executionId: execution.executionId,
      verdict: "approved",
      actor,
      capabilityRef: "execution-review@v1",
      reason: "checked",
      evidenceChecked: ["test"],
      commitSha: "a".repeat(40),
      iteration: 0,
      contentDigest: `sha256:${"b".repeat(64)}`,
      submissionDigest: `sha256:${"d".repeat(64)}`,
      reviewedAt: execution.claimedAt,
      findings: [
        {
          findingId: "finding-schema-classification",
          blocking: false,
          text: "This categorized finding must survive projection reopen.",
          category: "correctness",
          label: "Important",
          evidenceDigest: `sha256:${"c".repeat(64)}`,
          priorFindingRefs: ["review-previous/finding-previous"],
        },
      ],
      decisionChecks: [{ ref: "decision/dec_example/CH1", status: "satisfied" }],
    },
    runtimeSession = {
      schema: "runtime-session/v1",
      runtimeSessionId: "runtime_session1",
      taskBindings: [],
      liveness: "live",
      outcome: null,
      semanticState: "running",
    },
    agent = {
      schema: "agent-declaration/v1",
      id: "agent-valid",
      name: "Valid Agent",
      instructions: "Work precisely.",
      runtimes: [{ type: "codex" }],
    },
    squad = {
      schema: "squad-declaration/v1",
      id: "squad-valid",
      name: "Valid Squad",
      leader: agent.id,
      workers: [agent.id],
      leaderTurnBudget: 8,
      roster: "# Valid Squad",
    },
    base = {
      eventId: "event-1",
      opId: "op-1",
      workspaceRevision: 1,
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local" as const,
      occurredAt: execution.claimedAt,
    };

  const executionContract = getEntityKindContract("execution")!;
  const reviewContract = getEntityKindContract("review")!;
  assert.doesNotThrow(() => interpretEntityValue(reviewContract, review));
  assert.throws(
    () =>
      interpretEntityValue(reviewContract, {
        ...review,
        findings: [{ ...review.findings[0], category: "not-a-review-category" }],
      }),
    (error: unknown) => (error as { readonly code?: unknown }).code === "invalid_entity_contract",
  );
  for (const kind of ["correction", "superseded-by"]) {
    const annotated = {
      ...execution,
      annotations: [{ kind, note: "Preserve the accepted history.", actor, annotatedAt: execution.claimedAt }],
    };
    assert.deepEqual(validateExecutionV1(annotated), []);
    const event = {
      schema: "task-event/v1",
      type: "execution_annotated",
      opId: "op-annotation",
      workspaceRevision: 2,
      payload: { execution: annotated },
    };
    const [projected] = interpretEmbeddedEntityProjections(executionContract, event);
    assert.deepEqual(projected?.value.annotations, annotated.annotations);
    assert.equal(projected?.relations[0]?.targetRef, `task/${execution.taskId}`);
    for (const malformed of [
      { ...annotated, annotations: [] },
      { ...annotated, annotations: "not-an-array" },
      { ...annotated, unexpected: true },
    ])
      assert.throws(() =>
        interpretEmbeddedEntityProjections(executionContract, { ...event, payload: { execution: malformed } }),
      );
  }

  const siblingResolutionCompletion = {
    ...base,
    schema: "task-event/v1",
    type: "task_completed",
    payload: {
      siblingResolution: {
        sourceTaskId: "task-source",
        rationale: "The sibling task completed this work.",
        factRef: "fact/F-6A41C67E",
      },
    },
  };
  assert.deepEqual(interpretEmbeddedEntityProjections(executionContract, siblingResolutionCompletion), []);
  assert.throws(
    () =>
      interpretEmbeddedEntityProjections(executionContract, {
        ...siblingResolutionCompletion,
        payload: {},
      }),
    /execution declaration must be a JSON object/u,
  );
  assert.throws(
    () =>
      interpretEmbeddedEntityProjections(executionContract, {
        ...siblingResolutionCompletion,
        payload: { siblingResolution: null },
      }),
    /execution declaration must be a JSON object/u,
  );
  assert.throws(
    () =>
      interpretEmbeddedEntityProjections(executionContract, {
        ...siblingResolutionCompletion,
        payload: { ...siblingResolutionCompletion.payload, execution: null },
      }),
    /execution declaration must be a JSON object/u,
  );

  assert.equal(getEntityKindContract("execution")?.id.field, "executionId");
  assert.equal(getEntityKindContract("review")?.id.field, "reviewId");
  assert.deepEqual(getEntityKindContract("execution")?.authoring, {
    kind: "task-lifecycle",
    contractRef: "task-event/v1",
  });
  assert.deepEqual(getEntityKindContract("review")?.authoring, {
    kind: "task-lifecycle",
    contractRef: "task-event/v1",
  });
  assert.deepEqual(getEntityKindContract("runtime-session")?.authoring, {
    kind: "agent-runtime-event",
    contractRef: "agent-runtime-event/v1",
  });
  assert.deepEqual(getEntityKindContract("execution")?.canonicalProjection, {
    row: { idField: "executionId", ownerField: "taskId" },
  });
  assert.deepEqual(
    getEntityKindContract("execution")?.stateStores.find(({ id }) => id === "execution.task-events")?.projection,
    {
      payloadField: "execution",
      types: [
        "execution_started",
        "execution_stewardship_transferred",
        "execution_wip_checkpointed",
        "lease_renewed",
        "execution_submitted",
        "submission_forwarded",
        "submission_returned",
        "execution_executor_declared",
        "execution_annotated",
        "review_recorded",
        "task_review_responded",
        "review_consent_recorded",
        "completion_gate_verified",
        "gate_run_changed",
        "task_completion_generation_retired",
        "task_completed",
        "lease_released",
      ],
    },
  );
  assert.deepEqual(getEntityKindContract("review")?.canonicalProjection, {
    row: { idField: "reviewId", ownerField: "taskId" },
  });
  assert.deepEqual(
    getEntityKindContract("review")?.stateStores.find(({ id }) => id === "review.task-events")?.projection,
    { payloadField: "review", types: ["review_recorded", "review_consent_recorded"] },
  );
  assert.deepEqual(explainEntityKind("execution").relations, {
    directions: ["directed"],
    edges: [
      {
        type: "executes",
        sourceKind: "execution",
        targetKind: "task",
        projection: {
          source: { field: "executionId", refTemplate: "execution/{id}" },
          target: { field: "taskId", refTemplate: "task/{id}" },
          direction: "directed",
          strength: "strong",
          origin: "generated",
          rationale: "Execution belongs to its task lifecycle.",
        },
      },
    ],
  });
  assert.deepEqual(explainEntityKind("review").relations, {
    directions: ["directed"],
    edges: [
      {
        type: "reviews",
        sourceKind: "review",
        targetKind: "execution",
        projection: {
          source: { field: "reviewId", refTemplate: "review/{id}" },
          target: { field: "executionId", refTemplate: "execution/{id}" },
          direction: "directed",
          strength: "strong",
          origin: "generated",
          rationale: "Review records judgment for its execution.",
        },
      },
    ],
  });
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "execution", entity: execution }),
    /execution.*no generic entity-store surface/u,
  );
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "review", entity: review }),
    /review.*no generic entity-store surface/u,
  );
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "runtime-session", entity: runtimeSession }),
    /runtime-session.*no generic entity-store surface/u,
  );
  assert.doesNotThrow(() => compileEntityUpsert({ ...base, entityKind: "agent", entity: agent }));
  assert.doesNotThrow(() => compileEntityUpsert({ ...base, entityKind: "squad", entity: squad }));
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "agent", entity: { ...agent, id: "" } }),
    /lowercase entity slug|invalid|pattern|non-empty/u,
  );
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "agent", entity: { ...agent, id: "agent/bad" } }),
    /lowercase entity slug|invalid|pattern/u,
  );
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "squad", entity: { ...squad, id: "" } }),
    /lowercase entity slug|invalid|pattern|non-empty/u,
  );
  assert.throws(
    () => compileEntityUpsert({ ...base, entityKind: "squad", entity: { ...squad, id: "squad.bad" } }),
    /lowercase entity slug|invalid|pattern/u,
  );

  assert.equal(isAllowedRelationKindTriple("execution", "executes", "task"), true);
  assert.equal(isAllowedRelationKindTriple("review", "reviews", "execution"), true);
  assert.equal(isAllowedRelationKindTriple("task", "executes", "execution"), false);
  assert.deepEqual(parseEntityRef(`execution/${execution.executionId}`)?.kind, "execution");
  assert.deepEqual(parseEntityRef(`review/${review.reviewId}`)?.kind, "review");
  assert.equal(parseEntityRef(`execution/${execution.taskId}/${execution.executionId}`), null);
  assert.equal(parseEntityRef(`review/${execution.executionId}/${review.reviewId}`), null);
});

test("Review entity schema accepts third-generation finding fields and rejects invalid values", () => {
  const reviewSchema = getEntityKindContract("review")!.schema,
    finding = {
      findingId: "F-1",
      blocking: true,
      text: "The declared field contract must reach the entity document schema.",
      anchor: "packages/kernel/src/domain/review.ts:16",
      category: "correctness",
      label: "Important",
      evidenceDigest: `sha256:${"a".repeat(64)}`,
      priorFindingRefs: ["review/rev-previous/F-7"],
    },
    review = {
      schema: "review/v1",
      reviewId: "rev_88E36DD4172ECC8AC1C0FF318A",
      taskId: "task_01j00000000000000000000000",
      executionId: "exe_01KXZ6PY19GBXMBRHBXQT3Q0DH",
      verdict: "changes_requested",
      actor,
      capabilityRef: "execution-review@v1",
      reason: "One finding needs attention.",
      evidenceChecked: ["submission"],
      commitSha: null,
      iteration: 1,
      contentDigest: `sha256:${"b".repeat(64)}`,
      submissionDigest: `sha256:${"c".repeat(64)}`,
      reviewedAt: "2026-08-25T00:00:00.000Z",
      findings: [finding],
      resolutions: [],
    };

  assert.deepEqual(validateEntityJsonSchema(reviewSchema, review), []);
  assert.deepEqual(validateReviewFindings([finding]), []);

  const invalidCategory = { ...finding, category: "invented" },
    invalidDigest = { ...finding, evidenceDigest: "sha256:short" },
    emptyPriorRefs = { ...finding, priorFindingRefs: [] };
  for (const invalid of [invalidCategory, invalidDigest, emptyPriorRefs])
    assert.ok(validateEntityJsonSchema(reviewSchema, { ...review, findings: [invalid] }).length > 0);
  assert.ok(validateReviewFindings([invalidCategory]).length > 0);
  assert.ok(validateReviewFindings([invalidDigest]).length > 0);
  assert.ok(validateReviewFindings([emptyPriorRefs]).length > 0);
});

test("a ci-required finding is an observation and cannot block a current review", () => {
  const observation = {
      findingId: "F-ci",
      blocking: false,
      text: "Required checks are still pending on the hosting platform.",
      category: "ci-required" as const,
    },
    blocker = { ...observation, blocking: true };
  assert.deepEqual(validateReviewFindings([observation]), []);
  assert.match(
    validateReviewFindings([blocker])
      .map((issue) => issue.message)
      .join("\n"),
    /ci-required findings are merge-gate observations and cannot be blocking/u,
  );
  // Historical review_recorded events admitted blocking ci-required findings; replay keeps them readable.
  assert.deepEqual(validateReviewFindings([blocker], true), []);
});

test("a synthetic third contract drives the same embedded projection interpreter", () => {
  const contract = {
    kind: "artifact",
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "Artifact/v1",
      type: "object",
      properties: {
        artifactId: { type: "string", minLength: 1 },
        taskId: { type: "string", minLength: 1 },
      },
      required: ["artifactId", "taskId"],
      additionalProperties: false,
    },
    id: { field: "artifactId", pattern: "^artifact-", refTemplate: "artifact/{id}" },
    canonicalProjection: {
      row: { idField: "artifactId", ownerField: "taskId" },
    },
    stateStores: [
      {
        id: "fixture.artifact-projection",
        role: "projection",
        residency: "canonical",
        medium: {
          kind: "canonical-event",
          schema: "fixture-event/v1",
          types: ["artifact_written"],
          payloadField: "artifact",
        },
        vocabulary: [],
        source: { kind: "artifact", store: "fixture.artifact-authority" },
        freshness: { cursor: "revision" },
        invalidation: "event-push",
        reader: "readArtifactProjection",
        projection: { payloadField: "artifact", types: ["artifact_written"] },
      },
    ],
    relations: {
      directions: ["directed"],
      edges: [
        {
          type: "produces",
          sourceKind: "artifact",
          targetKind: "task",
          projection: {
            source: { field: "artifactId", refTemplate: "artifact/{id}" },
            target: { field: "taskId", refTemplate: "task/{id}" },
            direction: "directed",
            strength: "strong",
            origin: "generated",
            rationale: "Fixture artifact belongs to its task.",
          },
        },
      ],
    },
  } as const satisfies EntityProjectionContract;
  const [projection] = interpretEmbeddedEntityProjections(contract, {
    schema: "fixture-event/v1",
    type: "artifact_written",
    opId: "op-artifact",
    workspaceRevision: 17,
    payload: { artifact: { artifactId: "artifact-1", taskId: "task-1" } },
  });
  assert.deepEqual(
    {
      kind: projection?.kind,
      id: projection?.id,
      ownerId: projection?.ownerId,
      sourceRef: projection?.relations[0]?.sourceRef,
      targetRef: projection?.relations[0]?.targetRef,
      relationType: projection?.relations[0]?.relationType,
    },
    {
      kind: "artifact",
      id: "artifact-1",
      ownerId: "task-1",
      sourceRef: "artifact/artifact-1",
      targetRef: "task/task-1",
      relationType: "produces",
    },
  );
  assert.equal(containsFunction(contract.canonicalProjection), false);
  assert.deepEqual(getEntityKindContract("runtime-session")?.canonicalProjection, {
    row: { idField: "runtimeSessionId", ownerField: null },
  });
  assert.equal(getEntityKindContract("runtime-session")?.relations.edges[0]?.projection, undefined);
});

test("embedded settings projections reject the retired authored locale", () => {
  const contract = getEntityKindContract("settings");
  assert.ok(contract);
  assert.throws(
    () =>
      interpretEmbeddedEntityProjections(contract, {
        schema: "settings-event/v1",
        type: "settings_changed",
        opId: "op-settings-history",
        workspaceRevision: 18,
        payload: {
          settings: {
            schema: "settings/v1",
            settingsId: "repository",
            defaultVertical: "software/coding",
            defaultPreset: "standard-task",
            defaultProfile: "baseline",
            locale: "zh-CN",
            scaffolds: {
              task: "governance/task-scaffold.json",
              repository: "governance/repository-scaffold.json",
            },
          },
        },
      }),
    (error: unknown) => (error as { readonly code?: unknown }).code === "invalid_entity_contract",
  );
});

function containsFunction(value: unknown): boolean {
  if (typeof value === "function") return true;
  if (Array.isArray(value)) return value.some(containsFunction);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(containsFunction);
}
