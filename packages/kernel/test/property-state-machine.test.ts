// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { assertDecisionAdmissionAtCut } from "../src/domain/decision-admission.ts";
import { compileDecisionWrite, reduceDecisionDocument } from "../src/domain/decision-event-document.ts";
import type { DecisionDocumentState, DecisionEventV1 } from "../src/domain/decision-event-types.ts";
import { deriveRelationId } from "../src/domain/entity-relation.ts";
import { assertFactAdmissionAtCut } from "../src/domain/fact-admission.ts";
import {
  compileFactWrite,
  compileFactArchiveWrite,
  compileFactUnarchiveWrite,
  validateCurrentFactEvent,
  type FactEventDraftV1,
  type FactEventV1,
} from "../src/domain/fact-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationReconfirmedEvent,
  compileRelationRetiredEvent,
  reduceRelationEntity,
  validateCurrentRelationEvent,
  type RelationEntity,
  type RelationEventV1,
} from "../src/domain/relation-event.ts";
import {
  applyTransition,
  emptyTaskLifecycleSnapshot,
  normalizeTaskLifecycleCommand,
  reduceTaskEvent,
  type TaskEventV1,
  type TaskLifecycleSnapshot,
} from "../src/domain/task-lifecycle.contract.ts";
import { lifecycleFixture, implementer } from "./store/task-lifecycle-fixture.ts";
import { checkProperty } from "./property-runner.ts";

const actor = {
  principal: { personId: "person-relation-contract" },
  executor: { kind: "agent", id: "agent-relation-contract" },
} as const;
function stamp(workspaceRevision: number) {
  return {
    workspaceRevision,
    opId: `op-${workspaceRevision}`,
    eventId: `event-${workspaceRevision}`,
    occurredAt: new Date(Date.UTC(2026, 7, 31, workspaceRevision - 8)).toISOString(),
    actor,
    source: "local",
  } as const;
}
const lifecycle = lifecycleFixture();
const provenance = [
  { runtime: "unavailable", sessionId: null, transcriptReachability: "unavailable", boundAt: stamp(10).occurredAt },
] as const;
const proposal = compileDecisionWrite({
  currentDecision: null,
  currentDocument: null,
  currentRelations: [],
  decisionReviewRequirement: "off",
  event: {
    ...stamp(10),
    schema: "decision-event/v1",
    decisionId: "dec_PROPERTY",
    type: "decision_proposed",
    payload: {
      title: "Projection",
      question: "Keep the cut?",
      riskTier: "medium",
      urgency: "medium",
      decisionClass: "ordinary",
      vertical: "test",
      preset: "default",
      appliesTo: { modules: ["kernel"], productLines: [] },
      chosen: [{ id: "CH1", text: "Keep" }],
      rejected: [{ id: "RJ1", text: "Discard", whyNot: "Loses history" }],
      body: "# Projection\n\nRecord the cut.\n",
      claims: [],
      fulfillments: [],
      relations: [],
      provenance,
    },
  },
});
const observation: FactEventDraftV1 = {
  ...stamp(11),
  schema: "fact-event/v1",
  factId: "F-DEADBEEF",
  type: "fact_recorded",
  payload: {
    statement: "Cut observed",
    evidenceSource: "fixture",
    observedAt: stamp(11).occurredAt,
    confidence: "high",
    memoryClass: "semantic",
    memoryTags: [],
    provenance,
  },
};
const recorded = compileFactWrite({ event: observation }).event;
function factEvent(op: "record" | "archive" | "restore", revision: number) {
  const event = { ...observation, ...stamp(revision) };
  if (op === "record") return compileFactWrite({ event }).event;
  const payload = { ...event.payload, archiveReason: "Review archive status" };
  if (op === "archive")
    return compileFactArchiveWrite({
      event: { ...event, type: "fact_archived", payload },
      retiredDocumentSha256: recorded.payload.factsDocumentClaim!.sha256,
    }).event;
  return compileFactUnarchiveWrite({
    event: { ...event, type: "fact_unarchived", payload },
    document: {
      ...payload,
      factId: event.factId,
      state: "standing",
      workspaceRevision: revision,
    },
  }).event;
}
const identity = {
  source: "relation/rel_1111111111111111",
  target: "decision/dec_RELATION_TARGET",
  type: "relates",
  direction: "directed",
} as const;
const relationId = deriveRelationId(identity);
const rationale = "Reviewed the target changes.";
function create(revision: number) {
  return compileRelationCreatedEvent({
    ...stamp(revision),
    record: {
      ...identity,
      relation_id: relationId,
      origin: "declared",
      rationale: "First-class Relation endpoint contract.",
      state: "active",
      targetObservedVersion: 7,
    },
  });
}

type Event = TaskEventV1 | DecisionEventV1 | FactEventV1 | RelationEventV1;
interface State {
  task: TaskLifecycleSnapshot;
  decision: DecisionDocumentState | null;
  fact: (FactEventV1["payload"] & { archived: boolean; revision: number }) | null;
  relation: RelationEntity | null;
}
function empty(): State {
  return { task: emptyTaskLifecycleSnapshot(), decision: null, fact: null, relation: null };
}
function evolve(state: State, event: Event): State {
  switch (event.schema) {
    case "task-event/v1":
      return { ...state, task: reduceTaskEvent(state.task, event) };
    case "decision-event/v1":
      return { ...state, decision: reduceDecisionDocument(state.decision, event) };
    case "relation-event/v1":
      return { ...state, relation: reduceRelationEntity(state.relation, event) };
    case "fact-event/v1": {
      // Kernel owns admission. The SQL reducers are exercised in the storage differential.
      assertFactAdmissionAtCut({ row: state.fact, domainTypes: [], relations: [], supersededTarget: null }, event);
      return {
        ...state,
        fact: { ...event.payload, archived: event.type === "fact_archived", revision: event.workspaceRevision },
      };
    }
  }
}
const operations = [
  "blocked",
  "active",
  "cancelled",
  "planned",
  "stale",
  "reject",
  "propose",
  "archive",
  "restore",
  "record",
  "create",
  "retire",
  "confirm",
  "wrongWitness",
] as const;
type Op = (typeof operations)[number];
interface Model {
  status: "planned" | "active" | "blocked" | "cancelled" | "done";
  rejected: boolean;
  archived: boolean;
  retired: boolean;
  witness: number;
  revision: number;
}
interface Real {
  state: State;
  history: Event[];
}

function step(op: Op, model: Model, real: Real) {
  const { state, history } = real,
    revision = model.revision + 1,
    before = structuredClone(state);
  function accept(event: Event, next: State) {
    assert.equal(event.workspaceRevision, revision);
    assert.ok(revision > history.at(-1)!.workspaceRevision);
    history.push(event);
    real.state = next;
    model.revision = revision;
  }
  switch (op) {
    case "blocked":
    case "active":
    case "cancelled":
    case "planned":
    case "stale": {
      const status = op === "stale" ? "blocked" : op;
      const legal =
        op !== "stale" &&
        model.status !== "done" &&
        status !== model.status &&
        (model.status === "cancelled" ? status === "planned" : status !== "active" || model.status === "blocked");
      const command = {
        ...normalizeTaskLifecycleCommand(
          {
            workspaceId: "workspace-1",
            actor: implementer,
            source: "local",
            expectedRevision: state.task.revision - Number(op === "stale"),
          },
          { type: "TransitionTask", taskId: "task-1", status, force: true, reason: "property" },
        ),
        eventId: stamp(revision).eventId,
        workspaceRevision: revision,
        occurredAt: stamp(revision).occurredAt,
      };
      const run = () => applyTransition(state.task, command, {});
      if (!legal) assert.throws(run, { code: "invalid_transition" });
      else {
        const result = run();
        assert.equal(result.snapshot.revision, revision);
        accept(result.event, { ...state, task: result.snapshot });
        model.status = status;
      }
      break;
    }
    case "propose":
    case "reject": {
      const event =
        op === "propose"
          ? { ...proposal.event, workspaceRevision: revision }
          : compileDecisionWrite({
              currentDecision: state.decision,
              currentRelations: [],
              decisionReviewRequirement: "off",
              currentDocument: { body: proposal.body, blobSha256: proposal.event.payload.decisionDocumentClaim.sha256 },
              event: {
                ...stamp(revision),
                actor: { principal: { personId: "judge" }, executor: null },
                schema: "decision-event/v1",
                decisionId: proposal.event.decisionId,
                type: "decision_rejected",
                payload: { reason: "Evidence insufficient" },
              },
            }).event;
      const admit = () =>
        assertDecisionAdmissionAtCut({ document: state.decision, hasSupersedes: false, relations: [] }, event);
      if (op === "propose" || model.rejected) assert.throws(admit, { code: "invalid_transition" });
      else {
        admit();
        accept(event, evolve(state, event));
        assert.equal(real.state.decision?.workspaceRevision, revision);
        model.rejected = true;
      }
      break;
    }
    case "archive":
    case "restore":
    case "record": {
      const event = factEvent(op, revision);
      assert.deepEqual(validateCurrentFactEvent(event), []);
      const run = () => evolve(state, event);
      if (op === "record" || model.archived === (op === "archive")) assert.throws(run, { code: "invalid_transition" });
      else {
        accept(event, run());
        assert.equal(real.state.fact?.revision, revision);
        model.archived = !model.archived;
      }
      break;
    }
    case "create":
    case "retire":
    case "confirm":
    case "wrongWitness": {
      const target = model.witness + 5;
      const event =
        op === "create"
          ? create(revision)
          : op === "retire"
            ? compileRelationRetiredEvent({ ...stamp(revision), relationId, reason: "Answered" })
            : compileRelationReconfirmedEvent({
                ...stamp(revision),
                relationId,
                priorTargetVersion: model.witness,
                targetObservedVersion: target,
                rationale,
              });
      assert.deepEqual(validateCurrentRelationEvent(event), []);
      const first = state.relation!;
      if (op === "wrongWitness") {
        assert.throws(
          () => reduceRelationEntity({ ...first, targetObservedVersion: model.witness + 1 }, event),
          /prior target version/u,
        );
      } else if (op === "create" && !model.retired) {
        assert.throws(() => evolve(state, event), /already exists/u);
      } else {
        accept(event, evolve(state, event));
        const next = real.state.relation!;
        assert.equal(next.revision, revision);
        assert.equal(next.strength, "weak");
        if (op === "confirm") {
          model.witness = target;
          assert.equal(next.reconfirmationRationale, rationale);
        } else {
          model.retired = op === "retire";
          if (!model.retired) model.witness = 7;
        }
      }
    }
  }
  assert.deepEqual(state, before);
  assert.equal(real.state.task.task?.status, model.status);
  assert.equal(real.state.decision?.state, model.rejected ? "rejected" : "proposed");
  assert.equal(real.state.fact?.archived, model.archived);
  assert.equal(real.state.relation?.state, model.retired ? "retired" : "active");
  assert.equal(real.state.relation?.targetObservedVersion, model.witness);
}

function command(op: Op): fc.Command<Model, Real> {
  return { check: () => true, run: (model, real) => step(op, model, real), toString: () => op };
}
function exercise(done: boolean, commands: Iterable<fc.Command<Model, Real>>) {
  const history: Event[] = [
    ...(done ? lifecycle.events : [lifecycle.events[0]!]),
    proposal.event,
    recorded,
    create(13),
  ];
  const real = { state: history.reduce(evolve, empty()), history };
  if (done) assert.deepEqual(real.state.task, lifecycle.snapshot);
  const model: Model = {
    status: done ? "done" : "planned",
    rejected: false,
    archived: false,
    retired: false,
    witness: 7,
    revision: 13,
  };
  fc.modelRun(() => ({ model, real }), commands);
  for (let i = 0; i < 2; i++) assert.deepEqual(structuredClone(history).reduce(evolve, empty()), real.state);
}

test("interleaved commands preserve four aggregates, revisions, replay and terminal states", async () => {
  // Fixed witnesses keep boundary cases independent of the random seed.
  exercise(
    false,
    (
      [
        "wrongWitness",
        "confirm",
        "retire",
        "create",
        "create",
        "blocked",
        "active",
        "stale",
        "cancelled",
        "planned",
        "archive",
        "archive",
        "restore",
        "record",
        "reject",
        "reject",
        "propose",
      ] as const
    ).map(command),
  );
  exercise(true, (["planned", "blocked", "active", "cancelled"] as const).map(command));
  const commands = fc.commands([fc.constantFrom(...operations).map(command)], { maxCommands: 35, size: "large" });
  await checkProperty(
    "packages/kernel/test/property-state-machine.test.ts",
    80,
    fc.property(fc.tuple(fc.boolean(), commands), ([done, sequence]) => exercise(done, sequence)),
  );
});

test("a corrupted target witness shrinks to one reconfirmation", () => {
  const result = fc.check(
    fc.property(
      fc.array(fc.constantFrom(...(["archive", "confirm", "restore"] as const)), { maxLength: 20 }),
      (ops) => {
        const broken = {
          ...command("confirm"),
          run(model: Model, real: Real) {
            real.state = { ...real.state, relation: { ...real.state.relation!, targetObservedVersion: 8 } };
            step("confirm", model, real);
          },
        };
        exercise(
          false,
          ops.map((op) => (op === "confirm" ? broken : command(op))),
        );
      },
    ),
    { seed: 20261212, numRuns: 100, examples: [[["archive", "confirm", "restore"]]] },
  );
  assert.equal(result.failed, true);
  assert.match(result.error!, /prior target version/u);
  assert.ok(result.numShrinks > 0);
  assert.deepEqual(result.counterexample, [["confirm"]]);
});
