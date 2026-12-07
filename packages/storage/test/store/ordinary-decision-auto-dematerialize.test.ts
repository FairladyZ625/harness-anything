// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
  type DecisionDocumentState,
  type DecisionEventDraftV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  compileRelationCreatedEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import {
  deriveRelationId,
  relationStrengthForType,
  type EntityRelationRecord,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { makeTaskEventStore, makeTaskProjection } from "../../src/index.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { initRepo } from "./task-event-store.fixtures.ts";
import { actor, fact, proposal, taskCreated } from "./relation-graph-projection.fixtures.ts";

test("ordinary Decision auto-dematerializes when all derived/implementing tasks reach terminal state and guards all boundaries", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId: "ordinary-convergence-test", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore: store });
    let revision = 1;
    const decisions = new Map<string, { state: DecisionDocumentState; body: string; sha256: string }>();

    const applyDecision = (draft: DecisionEventDraftV1) => {
      const previous = decisions.get(draft.decisionId);
      const compiled = compileDecisionWrite({
        event:
          draft.type === "decision_proposed"
            ? { ...draft, payload: { ...draft.payload, provenance: fact(revision).payload.provenance } }
            : draft,
        currentDecision: previous?.state ?? null,
        currentRelations: projection.readDecision(draft.decisionId, false).decision?.relations ?? [],
        currentDocument: previous ? { blobSha256: previous.sha256, body: previous.body } : null,
        decisionReviewRequirement: "off",
      });
      store.append(compiled);
      projection.apply(compiled.event, compiled.plan);
      decisions.set(draft.decisionId, {
        state: reduceDecisionDocument(previous?.state ?? null, compiled.event),
        body: compiled.body,
        sha256: compiled.event.payload.decisionDocumentClaim.sha256,
      });
      revision += 1;
    };

    const acceptDecision = (decisionId: string, decisionClass: "ordinary" | "standing_policy" = "ordinary") => {
      const proposed = proposal(revision, decisionId);
      if (proposed.type !== "decision_proposed") throw new Error("expected proposal");
      applyDecision({
        ...proposed,
        payload: {
          ...proposed.payload,
          decisionClass,
          appliesTo:
            decisionClass === "standing_policy"
              ? { modules: ["packages/storage"], productLines: ["harness-anything"] }
              : proposed.payload.appliesTo,
        },
      });
      applyDecision({
        ...proposal(revision, decisionId),
        type: "decision_accepted",
        actor: { principal: { personId: "arbiter" }, executor: null },
        payload: {
          rationale: "Accepted for convergence test.",
          judgmentOnlyRationale: "Accepted in convergence test fixture.",
          ...(decisionClass === "standing_policy" ? { standingPolicy: true } : {}),
        },
      });
    };

    const taskSnapshots = new Map<string, Extract<TaskEventV1, { readonly type: "task_created" }>>();

    const createTask = (taskId: string) => {
      const event = taskCreated(revision, taskId);
      if (event.type !== "task_created") throw new Error("expected task_created");
      taskSnapshots.set(taskId, event);
      store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      projection.apply(event, taskLifecycleWritePlan(event));
      revision += 1;
    };

    const setTaskStatus = (taskId: string, status: "done" | "cancelled") => {
      const created = taskSnapshots.get(taskId);
      if (!created) throw new Error(`missing task ${taskId}`);
      const event = {
        ...created,
        eventId: `event-${revision}`,
        opId: `op-task-${taskId}-${status}-${revision}`,
        workspaceRevision: revision,
        type: "task_transitioned" as const,
        payload: {
          task: {
            ...created.payload.task,
            status,
          },
          mutation: {
            command: "transition",
            reason: `Marked ${status} in convergence test.`,
            fields: ["status"],
          },
          documentClaims: [],
        },
      } as unknown as TaskEventV1;
      const plan = taskLifecycleWritePlan(event);
      store.append({ event, plan, blobs: [] });
      projection.apply(event, plan);
      revision += 1;
    };

    const relate = (source: string, target: string, type: EntityRelationRecord["type"]) => {
      const record: EntityRelationRecord = {
        relation_id: deriveRelationId({ source, target, type, direction: "directed" }),
        source,
        target,
        type,
        strength: relationStrengthForType(type),
        direction: "directed",
        origin: "declared",
        rationale: `Test ${type} relation.`,
        state: "active",
      };
      const event = compileRelationCreatedEvent({
        opId: `op-rel-${revision}`,
        record: {
          relation_id: record.relation_id,
          source: record.source,
          target: record.target,
          type: record.type,
          direction: record.direction,
          origin: record.origin,
          state: record.state,
          rationale: record.rationale,
          targetObservedVersion: null,
        },
        actor,
        source: "local",
        occurredAt: "2026-12-07T00:01:00.000Z",
        workspaceRevision: revision,
      });
      const plan = relationEventWritePlan(event);
      store.append({ event, plan, blobs: [] });
      projection.apply(event, plan);
      revision += 1;
    };

    try {
      // 1. Zero-derived-task guard: newly accepted ordinary decision stays materialized
      acceptDecision("dec_ORD_ZERO", "ordinary");
      assert.equal(projection.readDecision("dec_ORD_ZERO").decision?.materializationState, "materialized");
      assert.ok(projection.readDocument("decisions/decision-dec_ORD_ZERO/decision.md").document);

      // 2. Ordinary decision with two derived/implementing tasks: stays materialized until ALL tasks are terminal
      acceptDecision("dec_ORD_DONE", "ordinary");
      createTask("task_ord_1");
      createTask("task_ord_2");
      relate("decision/dec_ORD_DONE/CH1", "task/task_ord_1", "derives");
      relate("task/task_ord_2", "decision/dec_ORD_DONE", "implements");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");

      // First task done, second still planned -> still materialized
      setTaskStatus("task_ord_1", "done");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");
      assert.ok(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document);

      // Second task cancelled -> ALL derived/implementing tasks terminal -> auto-dematerialized!
      setTaskStatus("task_ord_2", "cancelled");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
      assert.equal(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document, null);
      assert.ok(projection.readDocumentHistory?.("decisions/decision-dec_ORD_DONE/decision.md").document);

      // Cold read via readDecision(id, true) STILL returns full decision body & metadata!
      const coldRead = projection.readDecision("dec_ORD_DONE", true).decision;
      assert.equal(coldRead?.state, "in_effect");
      assert.equal(coldRead?.materializationState, "dematerialized_terminal");
      assert.ok((coldRead?.body?.body.length ?? 0) > 0, "dematerialized ordinary decision remains cold-readable");

      // 3. Standing policy exemption: NEVER auto-dematerialized even when all derived tasks are done
      acceptDecision("dec_STANDING", "standing_policy");
      createTask("task_standing_1");
      relate("decision/dec_STANDING/CH1", "task/task_standing_1", "derives");
      setTaskStatus("task_standing_1", "done");
      assert.equal(projection.readDecision("dec_STANDING").decision?.materializationState, "materialized");
      assert.ok(projection.readDocument("decisions/decision-dec_STANDING/decision.md").document);

      // 4. Active downstream decision guard: blocks convergence even when derived task is done
      acceptDecision("dec_ORD_HELD", "ordinary");
      acceptDecision("dec_CHILD_ACTIVE", "ordinary");
      createTask("task_held_1");
      relate("decision/dec_ORD_HELD/CH1", "task/task_held_1", "derives");
      relate("decision/dec_CHILD_ACTIVE", "decision/dec_ORD_HELD", "refines");
      setTaskStatus("task_held_1", "done");
      assert.equal(projection.readDecision("dec_ORD_HELD").decision?.materializationState, "materialized");

      // Once downstream decision retires, dec_ORD_HELD converges and dematerializes!
      applyDecision({
        ...proposal(revision, "dec_CHILD_ACTIVE"),
        type: "decision_retired",
        payload: { reason: "Child retired." },
      });
      assert.equal(projection.readDecision("dec_ORD_HELD").decision?.materializationState, "dematerialized_terminal");

      // 5. Re-materialization when a new active task is later derived from a dematerialized ordinary decision
      createTask("task_ord_reopen");
      relate("decision/dec_ORD_DONE/CH1", "task/task_ord_reopen", "derives");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "materialized");
      assert.ok(projection.readDocument("decisions/decision-dec_ORD_DONE/decision.md").document);

      // Complete the new task -> dematerializes again, and explicit decision_retired still succeeds!
      setTaskStatus("task_ord_reopen", "done");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
      applyDecision({
        ...proposal(revision, "dec_ORD_DONE"),
        type: "decision_retired",
        payload: { reason: "Outcome met." },
      });
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.state, "outcome_retired");
      assert.equal(projection.readDecision("dec_ORD_DONE").decision?.materializationState, "dematerialized_terminal");
    } finally {
      projection.close();
    }
  });
});
