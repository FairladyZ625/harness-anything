// harness-test-tier: contract
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  deriveRelationId,
  getEntityKindContract,
  getExecutableEntityAction,
  relationEventWritePlan,
  type MigrationImportEventV1,
} from "../../src/index.ts";
import {
  validateCurrentMigrationImportEvent,
  validateMigrationImportEvent,
} from "../../src/domain/migration-import-event.ts";
import {
  isAllowedRelationKindTriple,
  type EntityRelationRecord,
  type GovernedRelationRegistryWitness,
} from "../../src/domain/entity-relation.ts";
import {
  compileRelationCreatedEvent,
  compileRelationReconfirmedEvent,
  compileRelationRetiredEvent,
  reduceRelationEntity,
  type RelationEventV1,
  validateCurrentRelationEvent,
} from "../../src/domain/relation-event.ts";
import { createRelationGraphProjectionTables } from "../../../storage/src/projection/relation-graph-projection.ts";
import {
  applyRelationProjectionEvent,
  readRelationProjectionRows,
  RELATION_PROJECTION_VERSION,
} from "../../../storage/src/projection/relation-entity-projection.ts";
import { markEntityProjectionMissing } from "../../../storage/src/projection/rebuildable-task-projection-entities.ts";
import { createDecisionProjectionTables } from "../../../storage/src/projection/decision-event-projection.ts";
import { createFactProjectionTables } from "../../../storage/src/projection/fact-event-projection.ts";
import {
  createRelationFreshnessMaintenance,
  refreshDirtyRelationFreshness,
} from "../../../storage/src/projection/relation-freshness-maintenance.ts";
import { blockingOf } from "../../src/domain/task-blocking.ts";

const actor = {
  principal: { personId: "person-relation-contract" },
  executor: { kind: "agent", id: "agent-relation-contract" },
} as const;
const source = "local" as const;

/**
 * The endpoint tables a relation freshness witness reads, with the maintenance triggers the projection
 * installs. Tests that change an endpoint row directly drain the dirty set afterwards, as the event
 * application does before its cut becomes visible (dec_E34C4284B48AFAF152D7BF1980).
 */
function relationFreshnessProjectionDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE task_snapshot (task_id TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL); " +
      "CREATE TABLE entity_projection (entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
      "workspace_revision INTEGER NOT NULL, freshness TEXT NOT NULL, current_version, value_json TEXT NOT NULL, " +
      "PRIMARY KEY(entity_kind, task_id, entity_id))",
  );
  createRelationGraphProjectionTables(db);
  createFactProjectionTables(db);
  createDecisionProjectionTables(db);
  createRelationFreshnessMaintenance(db);
  return db;
}

function record(
  sourceRef = "relation/rel_1111111111111111",
  targetRef = "decision/dec_RELATION_TARGET",
): EntityRelationRecord {
  const identity = { source: sourceRef, target: targetRef, type: "relates" as const, direction: "directed" as const };
  return {
    relation_id: deriveRelationId(identity),
    ...identity,
    strength: "weak",
    origin: "declared",
    rationale: "First-class Relation endpoint contract.",
    state: "active",
  };
}

test("Relation kind and actions expose the BaseEntity and G1 concurrency contracts", () => {
  const contract = getEntityKindContract("relation")!;
  assert.equal(contract.id.refTemplate, "relation/{id}");
  assert.deepEqual(contract.residency, { history: "ledger", graph: "projection" });
  assert.equal(contract.relationEndpoint.eligible, true);
  for (const ingress of ["relation-relate", "relation-unrelate", "relation-reconfirm"]) {
    const action = getExecutableEntityAction(ingress)!;
    assert.equal(action.target.kind, "relation");
    assert.equal(action.input.schema, "entity-action-input/v1");
    assert.deepEqual(action.concurrency.expectedVersion, {
      authority: "relation-aggregate-revision",
      required: true,
    });
    assert.deepEqual(action.concurrency.artifactOwnership, {
      owner: "initiating-execution",
      refTemplate: "execution/{executionId}",
    });
  }
  assert.equal(getExecutableEntityAction("task-relate"), undefined);
  assert.equal(getExecutableEntityAction("decision-relate"), undefined);
});

test("assigned-to directions follow the kind assignment capability", () => {
  for (const kind of ["task", "decision", "fact", "agent", "squad", "schedule"] as const) {
    assert.equal(getEntityKindContract(kind)?.assignmentCapability, "supported", kind);
    assert.equal(isAllowedRelationKindTriple(kind, "assigned-to", "person"), true, kind);
    assert.equal(isAllowedRelationKindTriple(kind, "assigned-to", "node"), true, kind);
    assert.equal(isAllowedRelationKindTriple(kind, "assigned-to", "team"), true, kind);
  }
  for (const kind of ["execution", "review", "runtime-session", "runtime-instance", "relation"] as const) {
    assert.equal(getEntityKindContract(kind)?.assignmentCapability, "none", kind);
    assert.equal(isAllowedRelationKindTriple(kind, "assigned-to", "person"), false, kind);
  }
});

test("Relation admission distinguishes reversed direction from an invalid target kind", () => {
  const compile = (sourceRef: string, targetRef: string, type: "implements" | "refines") => {
    const identity = { source: sourceRef, target: targetRef, type, direction: "directed" as const };
    return compileRelationCreatedEvent({
      record: {
        relation_id: deriveRelationId(identity),
        ...identity,
        origin: "declared",
        state: "active",
        rationale: "Negative admission contract.",
        targetObservedVersion: 1,
      },
      actor,
      source,
      opId: `relation-invalid-${type}`,
      occurredAt: "2026-09-04T00:00:00.000Z",
      workspaceRevision: 1,
    });
  };
  assert.throws(
    () => compile("decision/dec_RELATION_TARGET", "task/task_RELATION_TARGET", "implements"),
    (error: unknown) =>
      (error as { code?: string }).code === "relation_direction_invalid" &&
      /task --implements--> decision/u.test(JSON.stringify((error as { diagnostic?: unknown }).diagnostic)),
  );
  assert.throws(
    () => compile("decision/dec_RELATION_TARGET", "task/task_RELATION_TARGET", "refines"),
    (error: unknown) =>
      (error as { code?: string }).code === "relation_target_kind_invalid" &&
      /decision --refines-->.*decision/u.test(JSON.stringify((error as { diagnostic?: unknown }).diagnostic)),
  );
});

test("undeclared relation triples name the available triples for their source kind", () => {
  assert.throws(
    () =>
      compileRelationCreatedEvent({
        record: {
          ...eventRecord(record("fact/F-RELATION_SOURCE", "decision/dec_RELATION_TARGET"), 1),
          relation_id: deriveRelationId({
            source: "fact/F-RELATION_SOURCE",
            target: "decision/dec_RELATION_TARGET",
            type: "derives",
            direction: "directed",
          }),
          type: "derives",
        },
        actor,
        source,
        opId: "relation-undeclared-hint",
        occurredAt: "2026-09-04T00:00:00.000Z",
        workspaceRevision: 1,
      }),
    (error: unknown) => {
      const rejected = error as { code: string; diagnostic: { allowedTriples: unknown } };
      assert.equal(rejected.code, "relation_triple_undeclared");
      assert.deepEqual(rejected.diagnostic.allowedTriples, [
        { sourceKind: "fact", type: "assigned-to", targetKind: "person" },
        { sourceKind: "fact", type: "assigned-to", targetKind: "node" },
        { sourceKind: "fact", type: "assigned-to", targetKind: "team" },
        { sourceKind: "fact", type: "supersedes-fact", targetKind: "fact" },
        { sourceKind: "fact", type: "relates", targetKind: "relation" },
      ]);
      return true;
    },
  );
});

test("native Relation history reduces and projects one versioned aggregate row", () => {
  const relation = record(),
    created = compileRelationCreatedEvent({
      record: eventRecord(relation, 5),
      actor,
      source,
      opId: "relation-create-contract",
      occurredAt: "2026-08-31T01:00:00.000Z",
      workspaceRevision: 7,
    }),
    retired = compileRelationRetiredEvent({
      relationId: relation.relation_id,
      reason: "No longer load-bearing.",
      actor,
      source,
      opId: "relation-retire-contract",
      occurredAt: "2026-08-31T02:00:00.000Z",
      workspaceRevision: 9,
    });
  assert.deepEqual(validateCurrentRelationEvent(created), []);
  assert.deepEqual(validateCurrentRelationEvent(retired), []);
  assert.equal(
    relationEventWritePlan(created).targets.some(({ kind }) => kind === "projection_invalidation"),
    true,
  );

  const first = reduceRelationEntity(null, created),
    second = reduceRelationEntity(first, retired);
  assert.equal(first.kind, "relation");
  assert.equal(first.ref, `relation/${relation.relation_id}`);
  assert.equal(first.revision, 7);
  assert.equal(first.createdAt, created.occurredAt);
  assert.equal(first.provenance.actor.executor?.id, "agent-relation-contract");
  assert.equal(first.strength, "weak");
  assert.equal(first.targetObservedVersion, 5);
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.updatedAt, retired.occurredAt);
  assert.equal(second.revision, 9);
  assert.equal(second.state, "retired");

  const db = new DatabaseSync(":memory:");
  createRelationGraphProjectionTables(db);
  applyRelationProjectionEvent(db, created);
  applyRelationProjectionEvent(db, retired);
  const rows = readRelationProjectionRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.schema, RELATION_PROJECTION_VERSION);
  assert.deepEqual(rows[0]?.entity, second);
  db.close();
});

test("a retired Relation replays a later relation_created as the reactivated aggregate", () => {
  const relation = record(),
    event = (
      type: "created" | "retired",
      workspaceRevision: number,
      occurredAt: string,
      text: string,
    ): RelationEventV1 =>
      type === "created"
        ? compileRelationCreatedEvent({
            record: { ...eventRecord(relation, 5), rationale: text },
            actor,
            source,
            opId: `relation-reactivate-${workspaceRevision}`,
            occurredAt,
            workspaceRevision,
          })
        : compileRelationRetiredEvent({
            relationId: relation.relation_id,
            reason: text,
            actor,
            source,
            opId: `relation-reactivate-${workspaceRevision}`,
            occurredAt,
            workspaceRevision,
          }),
    history = [
      event("created", 7, "2026-08-31T01:00:00.000Z", "First ask."),
      event("retired", 9, "2026-08-31T02:00:00.000Z", "First answer."),
      event("created", 12, "2026-08-31T03:00:00.000Z", "Second ask."),
    ];
  const reactivated = history.reduce<ReturnType<typeof reduceRelationEntity> | null>(
    (current, next) => reduceRelationEntity(current, next),
    null,
  )!;
  assert.equal(reactivated.state, "active");
  assert.equal(reactivated.rationale, "Second ask.");
  assert.equal(reactivated.revision, 12);
  assert.equal(reactivated.createdAt, "2026-08-31T03:00:00.000Z", "the latest ask is the aggregate's live creation");
  assert.equal(reactivated.retirementReason, undefined, "the earlier answer does not survive reactivation");
  assert.throws(
    () => reduceRelationEntity(reactivated, event("created", 13, "2026-08-31T04:00:00.000Z", "Third ask.")),
    /already exists/u,
    "an active aggregate still rejects a second creation",
  );
  const answeredAgain = reduceRelationEntity(
    reactivated,
    event("retired", 14, "2026-08-31T05:00:00.000Z", "Second answer."),
  );

  const db = new DatabaseSync(":memory:");
  createRelationGraphProjectionTables(db);
  for (const next of [...history, event("retired", 14, "2026-08-31T05:00:00.000Z", "Second answer.")])
    applyRelationProjectionEvent(db, next);
  const rows = readRelationProjectionRows(db);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.entity, answeredAgain);
  assert.equal(rows[0]?.entity.retirementReason, "Second answer.");
  db.close();
});

test("entity_migrated is valid Relation genesis and replacement is an explicit family member", () => {
  const relation = record("relation/rel_3333333333333333", "fact/F-ABCDEFGH"),
    migrated: MigrationImportEventV1 = {
      schema: "migration-import-event/v1",
      eventId: "event-migration-relation-contract",
      workspaceRevision: 11,
      opId: "migration-relation-contract",
      type: "entity_migrated",
      actor,
      source: "migration-import/v1",
      occurredAt: "2026-08-31T03:00:00.000Z",
      payload: {
        migratedFrom: "legacy-relation-contract",
        generation: "v0",
        entity: {
          kind: "relation",
          relation: { ...relation, origin: "imported_snapshot", state: "edge_retired" as never },
          ownerRef: relation.source,
        },
      },
    };
  assert.deepEqual(validateMigrationImportEvent(migrated), [], "the frozen migration remains a readable event");
  assert.notDeepEqual(validateCurrentMigrationImportEvent(migrated), [], "new migration writes reject the old state");
  // History carrying the retired lifecycle word is upcast once by `ha migrate relation-events`;
  // replay no longer translates it.
  assert.throws(() => reduceRelationEntity(null, migrated), /Relation facet is invalid/u);
  const upcast = {
      ...migrated,
      payload: {
        ...migrated.payload,
        entity: {
          ...migrated.payload.entity,
          relation: { ...migrated.payload.entity.relation, state: "retired" as const },
        },
      },
    },
    entity = reduceRelationEntity(null, upcast);
  assert.equal(entity.id, relation.relation_id);
  assert.equal(entity.origin, "imported_snapshot");
  assert.equal(entity.state, "retired");
  assert.equal(entity.revision, 11);
  assert.throws(
    () =>
      reduceRelationEntity(null, {
        ...migrated,
        payload: {
          ...migrated.payload,
          entity: {
            ...migrated.payload.entity,
            relation: { ...migrated.payload.entity.relation, state: "deleted" as never },
          },
        },
      }),
    /Relation facet is invalid/u,
  );

  const replacementRecord = record("relation/rel_2222222222222222", "task/task_REPLACEMENT"),
    replacement: RelationEventV1 = {
      schema: "relation-event/v1",
      eventId: "event-relation-replaced-contract",
      workspaceRevision: 12,
      opId: "relation-replaced-contract",
      relationId: replacementRecord.relation_id,
      type: "relation_replaced",
      actor,
      source,
      occurredAt: "2026-08-31T04:00:00.000Z",
      payload: {
        previousRelationId: relation.relation_id,
        relation: eventRecord(replacementRecord, 11),
        reason: "Endpoint moved to the successor task.",
      },
    };
  assert.deepEqual(validateCurrentRelationEvent(replacement), []);
  const replaced = reduceRelationEntity(null, replacement);
  assert.equal(replaced.id, replacementRecord.relation_id);
  assert.equal(replaced.retirementReason, replacement.payload.reason);
});

test("a governed migration witness admits only its pinned artifact Relation direction", () => {
  const sourceRef = "software/coding/architecture-decision-record@1/ADR-1234567890abcdef",
    relation = record(sourceRef, "decision/dec_ADR_0001_TEST"),
    registry: GovernedRelationRegistryWitness = {
      schema: "governed-relation-registry-witness/v1",
      registryRevision: `sha256:${"a".repeat(64)}`,
      artifactEndpoints: [
        {
          kind: "software/coding/architecture-decision-record@1",
          idPattern: "^ADR-[a-f0-9]{16}$",
          refTemplate: "software/coding/architecture-decision-record@1/{id}",
        },
      ],
      direction: {
        type: "relates",
        sourceKind: "software/coding/architecture-decision-record@1",
        targetKind: "decision",
        reads: "the architecture decision record relates to the target decision",
        registration: "ratified",
        strength: "weak",
        governance: {
          decisionClaimRef: "decision/dec_RELATION_GOVERNANCE/CH1",
          decisionContentPin: `sha256:${"b".repeat(64)}`,
        },
      },
    },
    migrated: MigrationImportEventV1 = {
      schema: "migration-import-event/v1",
      eventId: "event-governed-relation-migration",
      workspaceRevision: 17,
      opId: "governed-relation-migration",
      type: "entity_migrated",
      actor,
      source: "migration-import/v1",
      occurredAt: "2026-09-02T00:00:00.000Z",
      payload: {
        migratedFrom: "adr-cutover:test",
        generation: "v0",
        entity: {
          kind: "relation",
          relation: { ...relation, origin: "imported_snapshot" },
          ownerRef: sourceRef,
          registry,
        },
      },
    };
  assert.deepEqual(validateCurrentMigrationImportEvent(migrated), []);
  assert.equal(reduceRelationEntity(null, migrated).source, sourceRef);
  assert.notDeepEqual(
    validateCurrentMigrationImportEvent({
      ...migrated,
      payload: {
        ...migrated.payload,
        entity: {
          ...migrated.payload.entity,
          registry: { ...registry, direction: { ...registry.direction, targetKind: "task" } },
        },
      },
    }),
    [],
  );
  assert.notDeepEqual(
    validateCurrentMigrationImportEvent({
      ...migrated,
      payload: {
        ...migrated.payload,
        entity: {
          ...migrated.payload.entity,
          registry: { ...registry, artifactEndpoints: [{ ...registry.artifactEndpoints[0]!, idPattern: "^ADR-x$" }] },
        },
      },
    }),
    [],
  );
});

test("relation_reconfirmed advances only the pinned target witness", () => {
  const relation = record(),
    created = compileRelationCreatedEvent({
      record: eventRecord(relation, 7),
      actor,
      source,
      opId: "relation-reconfirm-genesis",
      occurredAt: "2026-08-31T05:00:00.000Z",
      workspaceRevision: 13,
    }),
    reconfirmed = compileRelationReconfirmedEvent({
      relationId: relation.relation_id,
      priorTargetVersion: 7,
      targetObservedVersion: 12,
      rationale: "Reviewed the target changes.",
      actor,
      source,
      opId: "relation-reconfirm-contract",
      occurredAt: "2026-08-31T06:00:00.000Z",
      workspaceRevision: 14,
    }),
    first = reduceRelationEntity(null, created),
    second = reduceRelationEntity(first, reconfirmed);
  assert.deepEqual(validateCurrentRelationEvent(reconfirmed), []);
  assert.equal(second.targetObservedVersion, 12);
  assert.equal(second.reconfirmationRationale, "Reviewed the target changes.");
  assert.equal(second.strength, "weak");
  assert.throws(
    () => reduceRelationEntity({ ...first, targetObservedVersion: 8 }, reconfirmed),
    /prior target version/u,
  );
});

test("an entity_target_missing projection makes every inbound Relation orphaned at the same cut", () => {
  const db = relationFreshnessProjectionDatabase();
  db.prepare("INSERT INTO entity_projection VALUES ('runtime-session', 'target', '', 4, 'current', 4, '{}')").run();
  const created = ["source-a", "source-b"].map((sourceId, index) => {
    const identity = {
      source: `agent/${sourceId}`,
      target: "runtime-session/target",
      type: "dispatches" as const,
      direction: "directed" as const,
    };
    return compileRelationCreatedEvent({
      record: {
        relation_id: deriveRelationId(identity),
        ...identity,
        origin: "declared",
        state: "active",
        rationale: "The Agent dispatched the target session.",
        targetObservedVersion: 4,
      },
      actor,
      source,
      opId: `relation-target-missing-${String(index)}`,
      occurredAt: "2026-08-31T07:00:00.000Z",
      workspaceRevision: 5 + index,
    });
  });
  created.forEach((event) => applyRelationProjectionEvent(db, event));
  assert.equal(
    readRelationProjectionRows(db).every(({ freshness }) => freshness === "current"),
    true,
  );
  markEntityProjectionMissing(db, "runtime-session", "target", 7);
  refreshDirtyRelationFreshness(db);
  const orphaned = readRelationProjectionRows(db);
  assert.equal(orphaned.length, 2);
  assert.equal(
    orphaned.every(({ freshness }) => freshness === "orphaned"),
    true,
  );
  assert.equal(
    orphaned.every(({ currentTargetVersion }) => currentTargetVersion === null),
    true,
  );
  db.close();
});

test("a depends-on edge follows target presence: version drift stays current, loss turns orphaned", () => {
  // dec_EB379558A2B33134197859FECF/CH1: the blocking consumer must keep reading a
  // depends-on edge while the target task exists, and stop only when it is gone.
  const db = relationFreshnessProjectionDatabase();
  db.prepare("INSERT INTO entity_projection VALUES ('task', 'task_dep_target', '', 4, 'current', 4, '{}')").run();
  const identity = {
      source: "task/task_dep_source",
      target: "task/task_dep_target",
      type: "depends-on" as const,
      direction: "directed" as const,
    },
    relation = { ...record(), ...identity, relation_id: deriveRelationId(identity), type: "depends-on" as const },
    created = compileRelationCreatedEvent({
      record: eventRecord(relation, 4),
      actor,
      source,
      opId: "relation-depends-on-presence",
      occurredAt: "2026-08-31T07:00:00.000Z",
      workspaceRevision: 5,
    });
  applyRelationProjectionEvent(db, created);

  // The target task advances its version; the edge stays current and blocks the source.
  db.prepare(
    "UPDATE entity_projection SET workspace_revision = 9, current_version = 9 WHERE entity_id = 'task_dep_target'",
  ).run();
  refreshDirtyRelationFreshness(db);
  const drifted = readRelationProjectionRows(db).find((row) => row.relationId === relation.relation_id)!;
  assert.equal(drifted.freshness, "current");
  const blocked = blockingOf(
    [
      { taskId: "task_dep_source", status: "active" },
      { taskId: "task_dep_target", status: "active" },
    ],
    [drifted],
  ).find((assessment) => assessment.taskId === "task_dep_source")!;
  assert.equal(blocked.state, "blocked");
  assert.deepEqual(
    blocked.blockers.map((blocker) => blocker.targetTaskId),
    ["task_dep_target"],
  );

  // Losing the target is what orphans the edge; a strong orphaned edge is refused, not consumed.
  markEntityProjectionMissing(db, "task", "task_dep_target", 12);
  refreshDirtyRelationFreshness(db);
  const orphaned = readRelationProjectionRows(db).find((row) => row.relationId === relation.relation_id)!;
  assert.equal(orphaned.freshness, "orphaned");
  const released = blockingOf(
    [
      { taskId: "task_dep_source", status: "active" },
      { taskId: "task_dep_target", status: "active" },
    ],
    [orphaned],
  ).find((assessment) => assessment.taskId === "task_dep_source")!;
  assert.equal(released.blockers.length, 0);
  assert.equal(
    released.warnings.some((warning) => warning.includes(orphaned.relationId)),
    true,
  );
  db.close();
});

function eventRecord(relation: EntityRelationRecord, targetObservedVersion: number) {
  const { strength: _strength, ...recordWithoutStrength } = relation;
  return { ...recordWithoutStrength, targetObservedVersion };
}
