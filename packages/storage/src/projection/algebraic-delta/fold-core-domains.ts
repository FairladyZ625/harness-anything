import {
  DECISION_DOCUMENT_POLICY_ID,
  decisionDocumentProse,
  type DecisionEventV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  docByteLength,
  type DocumentState,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  entityKindContracts,
  requireEntityKindContract,
} from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import { deriveEntityProjection } from "@harness-anything/kernel/internal/domain/entity-kind-projection.ts";
import type { EntityVersion, EntityVersionWitness } from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import { relationFreshnessAnchorForType } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type { FactEventV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { normalizeHistoricalPresetSnapshot } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import type { MigrationImportEventV1 } from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import type { PresetSnapshotUpgradeEventV1 } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import {
  assertRelationRecord,
  embeddedRelationEventsForReplay,
  reduceRelationEntity,
  relationCreatedEventForReplay,
  relationRecord,
  type RelationEntity,
  type RelationEventV1,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { currentTaskForWrite } from "@harness-anything/kernel/internal/domain/task.ts";
import {
  taskBootstrapPackagePath,
  type TaskBootstrapEventV1,
} from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { checkedLease, decideRawTaskLease } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import {
  emptyTaskLifecycleSnapshot,
  initializeTaskLifecycleSnapshot,
  reduceTaskEvent,
  type TaskEventV1,
  type TaskLifecycleSnapshot,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { lifecycleDocumentPaths } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { slugifyTaskTitle } from "@harness-anything/kernel/internal/layout/index.ts";
import { canonicalJson } from "../iso-timestamp-sql.ts";
import { interpretEmbeddedReplayProjections } from "../entity-declaration-replay.ts";
import {
  latestSubmissionCommitShaFromExecutions,
  stripTaskSnapshotArrays,
} from "../../pg/pg-task-snapshot-hydration.ts";
import { decisionDocumentPattern, type ProjectedDocumentMetadata } from "../rebuildable-task-projection-sql.ts";
import { derivedRelationRecordsForReplay } from "../relation-entity-projection.ts";
import { relationFreshnessColumns } from "../relation-freshness-columns.ts";
import type { FoldOptions, ProjectionDeltaOp } from "./delta-ops.ts";
import {
  buildFactRowValue,
  computePresetSnapshotUpgrade,
  decodeUtf8Strict,
  enrichRelationEventWithTargetWitness,
  foldDecisionDocumentState,
  migrationEventCreatedAt,
  reqBlobBytes,
  reqBlobSize,
  reqDecision,
  reqDocumentMetadata,
  reqEntityVersionWitness,
  reqEntityVersionWitnesses,
  reqFact,
  reqLeaseCas,
  reqPinExists,
  reqRelation,
  reqTaskPackagePath,
  reqTaskSnapshot,
  type FoldGen,
} from "./fold-helpers.ts";

export interface CoreFoldState {
  readonly ops: ProjectionDeltaOp[];
  readonly precomputedDecisionProse: Map<string, string>;
  readonly inBatchWitnesses: Map<string, EntityVersionWitness>;
  readonly inBatchRelations: Map<string, RelationEntity>;
  taskId: string | null;
  snapshot: TaskLifecycleSnapshot | null;
}

export function recordInBatchWitness(
  state: CoreFoldState,
  entityRef: string,
  currentVersion: EntityVersion | null,
  freshness: EntityVersionWitness["freshness"] = "current",
): void {
  state.inBatchWitnesses.set(entityRef, { entityRef, freshness, currentVersion });
}

function* readWitnessWithBatchOverlay(state: CoreFoldState | undefined, ref: string): FoldGen<EntityVersionWitness> {
  const overlay = state?.inBatchWitnesses.get(ref);
  if (overlay !== undefined) return overlay;
  return yield* reqEntityVersionWitness(ref);
}

function* readWitnessesWithBatchOverlay(
  state: CoreFoldState | undefined,
  refs: readonly string[],
): FoldGen<Map<string, EntityVersionWitness>> {
  const result = new Map<string, EntityVersionWitness>();
  const missing: string[] = [];
  for (const ref of refs) {
    const overlay = state?.inBatchWitnesses.get(ref);
    if (overlay !== undefined) result.set(ref, overlay);
    else missing.push(ref);
  }
  if (missing.length > 0) {
    for (const [ref, witness] of yield* reqEntityVersionWitnesses(missing)) {
      result.set(ref, witness);
    }
  }
  return result;
}

export function emitEmbeddedCanonicalEntityOps(event: PersistedCanonicalEventV1, ops: ProjectionDeltaOp[]): void {
  for (const contract of entityKindContracts) {
    for (const projection of interpretEmbeddedReplayProjections(contract, event, (entityId, value, ownerId) => {
      const record = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
      ops.push({
        op: "UpsertVersionedRow",
        table: "entity_projection",
        key: `${contract.kind}:${ownerId ?? ""}:${entityId}`,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          kind: contract.kind,
          id: entityId,
          ownerId: ownerId ?? null,
          workspaceRevision: event.workspaceRevision,
          freshness: "unknown",
          currentVersion: null,
          value: record as Readonly<Record<string, unknown>>,
        },
      });
    })) {
      ops.push({
        op: "UpsertVersionedRow",
        table: "entity_projection",
        key: `${projection.kind}:${projection.ownerId ?? ""}:${projection.id}`,
        workspaceRevision: projection.workspaceRevision,
        guard: { mode: "gte", expectedRevision: projection.workspaceRevision },
        row: {
          kind: projection.kind,
          id: projection.id,
          ownerId: projection.ownerId,
          workspaceRevision: projection.workspaceRevision,
          freshness: "current",
          currentVersion: projection.workspaceRevision,
          value: projection.value,
        },
      });
    }
  }
}

export function* foldRelationEventOps(
  originalEvent: RelationEventV1 | MigrationImportEventV1,
  ops: ProjectionDeltaOp[],
  admitCycleIfLive: boolean,
  state?: CoreFoldState,
): FoldGen<void> {
  const event = yield* enrichRelationEventWithTargetWitness(originalEvent, state?.inBatchWitnesses);
  const relationId =
    event.schema === "migration-import-event/v1"
      ? event.payload.entity.kind === "relation"
        ? event.payload.entity.relation.relation_id
        : null
      : event.relationId;
  if (relationId === null) throw new Error("Relation projection received another migration entity kind");
  const current = state?.inBatchRelations.get(relationId) ?? (yield* reqRelation(relationId));
  const entity = reduceRelationEntity(current, event);
  state?.inBatchRelations.set(relationId, entity);
  if (state !== undefined) {
    recordInBatchWitness(state, `relation/${relationId}`, event.workspaceRevision);
  }
  const workspaceRevision = event.workspaceRevision;
  const sourcePath = `event:${event.opId}`;
  const witnessRefs =
    relationFreshnessAnchorForType(entity.type) === "source"
      ? [...new Set([entity.target, entity.source])]
      : [entity.target];
  const witnesses = yield* readWitnessesWithBatchOverlay(state, witnessRefs);
  const selfRef = `relation/${relationId}`;
  if (entity.target === selfRef) {
    witnesses.set(selfRef, { entityRef: selfRef, freshness: "current", currentVersion: workspaceRevision });
  }
  if (entity.source === selfRef) {
    witnesses.set(selfRef, { entityRef: selfRef, freshness: "current", currentVersion: workspaceRevision });
  }
  const targetWitness = witnesses.get(entity.target) ?? {
    entityRef: entity.target,
    freshness: "unknown" as const,
    currentVersion: null,
  };
  const freshness = relationFreshnessColumns(
    {
      type: entity.type,
      target: entity.target,
      targetObservedVersion: entity.targetObservedVersion,
    },
    targetWitness,
    witnesses.get(entity.source),
  );
  ops.push({
    op: "UpsertVersionedRow",
    table: "relation",
    key: relationId,
    workspaceRevision,
    guard: { mode: "gt", expectedRevision: workspaceRevision },
    row: {
      relationId,
      entity,
      sourcePath,
      workspaceRevision,
      updatedAt: event.occurredAt,
      freshness,
      admitCycleIfLive: admitCycleIfLive && event.schema === "relation-event/v1",
    },
  });
  const sourceTaskId = entity.source.match(/^task\/([^/]+)$/u)?.[1];
  if (sourceTaskId) {
    ops.push({
      op: "RefreshDerivedIndex",
      index: "task_relation",
      key: sourceTaskId,
      workspaceRevision,
      payload: { taskId: sourceTaskId, task: null, occurredAt: entity.updatedAt, packagePath: null },
    });
  }
}

export function* foldDerivedEmbeddedRelations(
  event: PersistedCanonicalEventV1,
  ops: ProjectionDeltaOp[],
  admitCycleIfLive: boolean,
  state?: CoreFoldState,
): FoldGen<void> {
  const executionSourceVersions: { readonly relationId: string; readonly workspaceRevision: number }[] = [];
  for (const record of derivedRelationRecordsForReplay(event)) {
    assertRelationRecord(record);
    const current = state?.inBatchRelations.get(record.relation_id) ?? (yield* reqRelation(record.relation_id));
    if (current === null) {
      const targetWitness = yield* readWitnessWithBatchOverlay(state, record.target);
      const { strength: _strength, ...relation } = record;
      const derived = relationCreatedEventForReplay(event, {
        ...relation,
        targetObservedVersion: targetWitness.currentVersion,
      });
      yield* foldRelationEventOps(derived, ops, admitCycleIfLive, state);
    } else {
      const { targetObservedVersion: _targetObservedVersion, ...projected } = relationRecord(current);
      if (canonicalJson(projected) !== canonicalJson(record)) {
        throw new Error(`Embedded relation ${record.relation_id} changed identity`);
      }
    }
    if (record.source.startsWith("execution/")) {
      executionSourceVersions.push({ relationId: record.relation_id, workspaceRevision: event.workspaceRevision });
    }
  }
  for (const { relationId, workspaceRevision } of executionSourceVersions) {
    ops.push({
      op: "PatchRowFields",
      table: "relation_source_observed_version",
      key: relationId,
      workspaceRevision,
      guard: { mode: "unconditional" },
      patch: { relationId, sourceObservedVersion: workspaceRevision },
    });
  }
}

export function* foldTaskEvent(event: TaskEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  const existing = yield* reqTaskSnapshot(event.taskId);
  const previous = existing?.snapshot ?? emptyTaskLifecycleSnapshot(0);
  const snapshot = reduceTaskEvent(previous, event);
  const normalizedTask = snapshot.task === null ? null : currentTaskForWrite(snapshot.task);
  const normalizedSnapshot: TaskLifecycleSnapshot = { ...snapshot, task: normalizedTask };
  const persistedSnapshot = stripTaskSnapshotArrays(normalizedSnapshot);
  const rawLease = decideRawTaskLease(existing?.rawLease ?? null, event);
  const latestSubmissionCommitSha = latestSubmissionCommitShaFromExecutions(snapshot.executions);
  const packagePathForCreate =
    event.type === "task_created" ? `tasks/${event.taskId}-${slugifyTaskTitle(event.payload.task.title)}` : null;

  state.taskId = event.taskId;
  state.snapshot = normalizedSnapshot;
  recordInBatchWitness(state, `task/${event.taskId}`, snapshot.revision);

  state.ops.push({
    op: "UpsertVersionedRow",
    table: "task_snapshot",
    key: event.taskId,
    workspaceRevision: snapshot.revision,
    guard: { mode: "gt", expectedRevision: snapshot.revision },
    row: {
      taskId: event.taskId,
      workspaceRevision: snapshot.revision,
      snapshot: persistedSnapshot,
      rawLease,
      status: normalizedTask?.status ?? null,
      packagePath: packagePathForCreate,
      generation: "v1",
      createdAt: event.occurredAt,
      completedAt: event.type === "task_completed" ? event.occurredAt : null,
      updatedAt: event.occurredAt,
      completed: event.type === "task_completed",
      latestSubmissionCommitSha,
      isInitialization: false,
    },
  });

  if (normalizedTask?.status !== "active") {
    state.ops.push({
      op: "PatchRowFields",
      table: "lease_interval_deactivate_task",
      key: event.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: { taskId: event.taskId },
    });
  }

  if (normalizedTask?.pinned) {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "pinned_entity",
      key: `task/${event.taskId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        entityRef: `task/${event.taskId}`,
        pinnedAt: event.occurredAt,
        pinnedBy: event.actor.principal.personId,
      },
    });
  } else {
    state.ops.push({
      op: "DeleteByKey",
      table: "pinned_entity",
      key: `task/${event.taskId}`,
    });
  }

  if (event.type === "task_created") {
    state.ops.push({
      op: "InsertRow",
      table: "task_package",
      key: event.taskId,
      row: { taskId: event.taskId, packagePath: packagePathForCreate!, ignoreConflict: true },
    });
    state.ops.push({
      op: "InsertRow",
      table: "task_generation",
      key: event.taskId,
      row: { taskId: event.taskId, generation: "v1", ignoreConflict: true },
    });
  }

  const packagePath = packagePathForCreate ?? (yield* reqTaskPackagePath(event.taskId));
  state.ops.push({
    op: "RefreshDerivedIndex",
    index: "task_relation",
    key: event.taskId,
    workspaceRevision: event.workspaceRevision,
    payload: {
      taskId: event.taskId,
      task: normalizedTask,
      occurredAt: event.occurredAt,
      packagePath,
    },
  });

  for (const relationEvent of embeddedRelationEventsForReplay(event)) {
    yield* foldRelationEventOps(relationEvent, state.ops, options.admitRelationCycles === true, state);
  }
  yield* foldDerivedEmbeddedRelations(event, state.ops, options.admitRelationCycles === true, state);

  // Strict document claims verification & emission (for SQLite & strict parity mode)
  if (options.documentProofMode !== "ledger-admitted") {
    const docs = event.payload.documentClaims ?? [];
    if (docs.some(() => true)) {
      if (
        !packagePath ||
        canonicalJson(docs.map((doc) => doc.path)) !== canonicalJson(lifecycleDocumentPaths(event, packagePath))
      ) {
        throw new Error(`lifecycle document paths mismatch for ${event.taskId}`);
      }
      for (const claim of docs) {
        const size = yield* reqBlobSize(claim.sha256);
        if (size !== claim.size) throw new Error(`lifecycle document blob ${claim.sha256} is unavailable`);
        state.ops.push({
          op: "UpsertVersionedRow",
          table: "document",
          key: claim.path,
          workspaceRevision: event.workspaceRevision,
          guard: { mode: "gte", expectedRevision: event.workspaceRevision },
          row: {
            path: claim.path,
            workspaceRevision: event.workspaceRevision,
            occurredAt: event.occurredAt,
            metadata: {
              path: claim.path as DocumentState["path"],
              blobSha256: claim.sha256,
              size: docByteLength(claim.size),
              mediaType: claim.mediaType,
              policyId: claim.policyId,
              workspaceRevision: event.workspaceRevision,
            },
          },
        });
      }
    }
    for (const change of event.payload.carriedDocumentClaims ?? []) {
      const base = yield* reqDocumentMetadata(change.path, false);
      const needsSearchBody =
        change.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(change.path);
      let body: string | undefined;
      if (needsSearchBody) {
        const bytes = yield* reqBlobBytes(change.candidate.sha256);
        if (!bytes || bytes.byteLength !== change.candidate.size) {
          throw new Error(`carried document blob ${change.candidate.sha256} is unavailable`);
        }
        body = decodeUtf8Strict(bytes, `carried document blob ${change.candidate.sha256}`);
      } else {
        const size = yield* reqBlobSize(change.candidate.sha256);
        if (size !== change.candidate.size) {
          throw new Error(`carried document blob ${change.candidate.sha256} is unavailable`);
        }
      }
      if (change.baseBlobSha256 !== (base?.blobSha256 ?? null)) {
        throw new Error(`carried document proof mismatch for ${change.path}`);
      }
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "document",
        key: change.path,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          path: change.path,
          workspaceRevision: event.workspaceRevision,
          occurredAt: event.occurredAt,
          body,
          metadata: {
            path: change.path as DocumentState["path"],
            blobSha256: change.candidate.sha256,
            size: docByteLength(change.candidate.size),
            mediaType: change.candidate.mediaType,
            policyId: change.policyId,
            workspaceRevision: event.workspaceRevision,
          },
        },
      });
      if (needsSearchBody) {
        state.ops.push({
          op: "RefreshDerivedIndex",
          index: "decision_fts",
          key: change.path,
          workspaceRevision: event.workspaceRevision,
          payload: { path: change.path, body },
        });
      }
    }
  }

  emitEmbeddedCanonicalEntityOps(event, state.ops);

  const edge =
    event.type === "execution_submitted"
      ? event.payload.edge
      : event.type === "review_recorded"
        ? event.payload.edge
        : undefined;
  if (edge !== undefined) {
    state.ops.push({
      op: "AppendChildRow",
      table: "edge",
      parentKey: event.taskId,
      row: {
        taskId: event.taskId,
        edgeId: edge.edgeId,
        iteration: edge.iteration,
        workspaceRevision: event.workspaceRevision,
        value: edge,
      },
    });
  }

  yield* foldTaskLeaseOps(event, state.ops);
}

function heldLeaseState<T extends { readonly phase: string }>(value: T): T {
  return { ...value, phase: "held" };
}

function releasedLeaseState<T extends { readonly phase: string; readonly version: number }>(value: T): T {
  return { ...value, phase: "released", version: value.version + 1 };
}

function* foldTaskLeaseOps(event: TaskEventV1, ops: ProjectionDeltaOp[]): FoldGen<void> {
  if (event.type === "execution_started") {
    const lease = checkedLease(event.payload.lease, true);
    ops.push({
      op: "UpsertVersionedRow",
      table: "lease_cas",
      key: event.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      row: { taskId: event.taskId, lease: heldLeaseState(lease), twoPhaseReserve: true },
    });
    ops.push({
      op: "AppendChildRow",
      table: "lease_interval",
      parentKey: event.taskId,
      row: {
        taskId: event.taskId,
        executionId: lease.executionId,
        acquiredRevision: event.workspaceRevision,
        releasedRevision: null,
        holder: {
          taskId: lease.taskId,
          executionId: lease.executionId,
          actor: lease.actor,
          source: lease.source,
        },
        previousHolder: event.payload.previousHolder,
        leaseExpiresAt: event.payload.leaseExpiresAt,
        reason: event.payload.reason,
      },
    });
    return;
  }
  if (event.type === "execution_stewardship_transferred") {
    const lease = checkedLease(event.payload.lease, true);
    ops.push({
      op: "PatchRowFields",
      table: "lease_interval_release",
      key: `${event.taskId}:${lease.executionId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: {
        taskId: event.taskId,
        executionId: lease.executionId,
        releasedRevision: event.workspaceRevision,
      },
    });
    ops.push({
      op: "UpsertVersionedRow",
      table: "lease_cas",
      key: event.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      row: { taskId: event.taskId, lease: heldLeaseState(lease) },
    });
    ops.push({
      op: "AppendChildRow",
      table: "lease_interval",
      parentKey: event.taskId,
      row: {
        taskId: event.taskId,
        executionId: lease.executionId,
        acquiredRevision: event.workspaceRevision,
        releasedRevision: null,
        holder: {
          taskId: lease.taskId,
          executionId: lease.executionId,
          actor: lease.actor,
          source: lease.source,
        },
        previousHolder: event.payload.previousHolder,
        leaseExpiresAt: event.payload.leaseExpiresAt,
        reason: event.payload.mode === "offline_takeover" ? "ttl_expired_takeover" : "same_principal_reconnect",
      },
    });
    return;
  }
  if (event.type === "lease_renewed") {
    const current = yield* reqLeaseCas(event.taskId);
    const renewed = checkedLease(event.payload.lease, true);
    if (current !== null) {
      const matchesPrevious =
        current.phase === "held" &&
        current.executionId === renewed.executionId &&
        canonicalJson(current.actor) === canonicalJson(renewed.actor) &&
        canonicalJson(current.source) === canonicalJson(renewed.source) &&
        current.version + 1 === renewed.version;
      if (!matchesPrevious && canonicalJson(current) !== canonicalJson(renewed)) {
        throw new Error(`stale lease renewal event for task ${event.taskId}`);
      }
    }
    ops.push({
      op: "UpsertVersionedRow",
      table: "lease_cas",
      key: event.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      row: { taskId: event.taskId, lease: renewed },
    });
    ops.push({
      op: "PatchRowFields",
      table: "lease_interval_renew",
      key: `${event.taskId}:${renewed.executionId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: {
        taskId: event.taskId,
        executionId: renewed.executionId,
        leaseExpiresAt: renewed.expiresAt,
      },
    });
    return;
  }
  if (
    (event.type === "execution_submitted" && event.payload.supersedesSubmissionId === undefined) ||
    event.type === "lease_released" ||
    event.type === "task_completion_generation_retired"
  ) {
    const executionId = event.payload.execution.executionId;
    const current = yield* reqLeaseCas(event.taskId);
    if (current !== null && current.executionId === executionId) {
      ops.push({
        op: "UpsertVersionedRow",
        table: "lease_cas",
        key: event.taskId,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "unconditional" },
        row: {
          taskId: event.taskId,
          lease: releasedLeaseState(current),
        },
      });
    }
    ops.push({
      op: "PatchRowFields",
      table: "lease_interval_release",
      key: `${event.taskId}:${executionId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: { taskId: event.taskId, executionId, releasedRevision: event.workspaceRevision },
    });
  }
}

export function* foldTaskBootstrapEvent(
  event: TaskBootstrapEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  const snapshotBytes = yield* reqBlobBytes(event.payload.presetSnapshotClaim.sha256);
  const strict = options.documentProofMode !== "ledger-admitted";
  if (!snapshotBytes || (strict && snapshotBytes.byteLength !== event.payload.presetSnapshotClaim.size)) {
    throw new Error(`preset snapshot blob ${event.payload.presetSnapshotClaim.sha256} is unavailable`);
  }
  const snapshotBody = decodeUtf8Strict(
    snapshotBytes,
    `preset snapshot blob ${event.payload.presetSnapshotClaim.sha256}`,
  );
  const normalizedPreset = normalizeHistoricalPresetSnapshot(JSON.parse(snapshotBody));
  const initialized = initializeTaskLifecycleSnapshot(event);
  const snapshot: TaskLifecycleSnapshot = {
    ...initialized,
    task: initialized.task === null ? null : currentTaskForWrite(initialized.task),
  };
  const packagePath = taskBootstrapPackagePath(event);

  state.taskId = event.taskId;
  state.snapshot = snapshot;

  state.ops.push({
    op: "UpsertVersionedRow",
    table: "task_snapshot",
    key: event.taskId,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gt", expectedRevision: event.workspaceRevision },
    row: {
      taskId: event.taskId,
      workspaceRevision: event.workspaceRevision,
      snapshot,
      rawLease: null,
      status: snapshot.task?.status ?? null,
      packagePath,
      generation: "v1",
      createdAt: event.occurredAt,
      completedAt: null,
      updatedAt: event.occurredAt,
      completed: false,
      latestSubmissionCommitSha: null,
      isInitialization: true,
    },
  });
  state.ops.push({
    op: "InsertRow",
    table: "task_package",
    key: event.taskId,
    row: { taskId: event.taskId, packagePath, ignoreConflict: false },
  });
  state.ops.push({
    op: "InsertRow",
    table: "task_generation",
    key: event.taskId,
    row: { taskId: event.taskId, generation: "v1", ignoreConflict: true },
  });
  state.ops.push({
    op: "RefreshDerivedIndex",
    index: "task_relation",
    key: event.taskId,
    workspaceRevision: event.workspaceRevision,
    payload: {
      taskId: event.taskId,
      task: snapshot.task,
      occurredAt: event.occurredAt,
      packagePath,
    },
  });
  state.ops.push({
    op: "UpsertVersionedRow",
    table: "preset_snapshot",
    key: event.payload.presetSnapshotClaim.digest,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gte", expectedRevision: event.workspaceRevision },
    row: {
      digest: event.payload.presetSnapshotClaim.digest,
      workspaceRevision: event.workspaceRevision,
      value: normalizedPreset,
      failOnNormalizedConflict: strict,
    },
  });
  if (snapshot.task?.pinned) {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "pinned_entity",
      key: `task/${event.taskId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        entityRef: `task/${event.taskId}`,
        pinnedAt: event.occurredAt,
        pinnedBy: event.actor.principal.personId,
      },
    });
  } else {
    state.ops.push({ op: "DeleteByKey", table: "pinned_entity", key: `task/${event.taskId}` });
  }
  if (strict) {
    for (const claim of event.payload.initialDocumentClaims) {
      const size = yield* reqBlobSize(claim.sha256);
      if (size !== claim.size) throw new Error(`document blob ${claim.sha256} is unavailable`);
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "document",
        key: claim.path,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          path: claim.path,
          workspaceRevision: event.workspaceRevision,
          occurredAt: event.occurredAt,
          isInsertOnly: true,
          metadata: {
            path: claim.path as DocumentState["path"],
            blobSha256: claim.sha256,
            size: claim.size as DocumentState["size"],
            mediaType: claim.mediaType,
            policyId: claim.policyId,
            workspaceRevision: event.workspaceRevision,
          },
        },
      });
    }
  }
}

export function* foldPresetSnapshotUpgradeEvent(
  event: PresetSnapshotUpgradeEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  const existing = yield* reqTaskSnapshot(event.taskId);
  const current = existing?.snapshot ?? emptyTaskLifecycleSnapshot(0);
  const snapshotBytes = yield* reqBlobBytes(event.payload.presetSnapshotClaim.sha256);
  const contractSize = yield* reqBlobSize(event.payload.taskContractClaim.sha256);
  const { nextSnapshot, normalizedPresetSnapshot } = computePresetSnapshotUpgrade({
    current,
    event,
    snapshotBytes,
    contractSize,
  });
  const persistedSnapshot = stripTaskSnapshotArrays(nextSnapshot);

  state.taskId = event.taskId;
  state.snapshot = nextSnapshot;

  state.ops.push({
    op: "UpsertVersionedRow",
    table: "task_snapshot",
    key: event.taskId,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gt", expectedRevision: event.workspaceRevision },
    row: {
      taskId: event.taskId,
      workspaceRevision: event.workspaceRevision,
      snapshot: persistedSnapshot,
      rawLease: existing?.rawLease ?? null,
      status: nextSnapshot.task?.status ?? null,
      packagePath: null,
      generation: "v1",
      createdAt: event.occurredAt,
      completedAt: null,
      updatedAt: event.occurredAt,
      completed: false,
      latestSubmissionCommitSha: null,
      isInitialization: false,
      isSnapshotUpdateOnly: true,
    },
  });
  if (nextSnapshot.task?.status !== "active") {
    state.ops.push({
      op: "PatchRowFields",
      table: "lease_interval_deactivate_task",
      key: event.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: { taskId: event.taskId },
    });
  }
  state.ops.push({
    op: "RefreshDerivedIndex",
    index: "task_relation",
    key: event.taskId,
    workspaceRevision: event.workspaceRevision,
    payload: {
      taskId: event.taskId,
      task: nextSnapshot.task,
      occurredAt: event.occurredAt,
      packagePath: null,
    },
  });
  state.ops.push({
    op: "UpsertVersionedRow",
    table: "preset_snapshot",
    key: event.payload.presetSnapshotClaim.digest,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gte", expectedRevision: event.workspaceRevision },
    row: {
      digest: event.payload.presetSnapshotClaim.digest,
      workspaceRevision: event.workspaceRevision,
      value: normalizedPresetSnapshot,
      failOnNormalizedConflict: false,
    },
  });
  if (options.documentProofMode !== "ledger-admitted") {
    const contract = event.payload.taskContractClaim;
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "document",
      key: contract.path,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        path: contract.path,
        workspaceRevision: event.workspaceRevision,
        occurredAt: event.occurredAt,
        metadata: {
          path: contract.path as DocumentState["path"],
          blobSha256: contract.sha256,
          size: contract.size as DocumentState["size"],
          mediaType: contract.mediaType,
          policyId: contract.policyId,
          workspaceRevision: event.workspaceRevision,
        },
      },
    });
  }
}

export function* foldFactEvent(event: FactEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  const existing = event.type === "fact_recorded" ? null : yield* reqFact(event.factId);
  const row = buildFactRowValue(event, (existing?.row as Readonly<Record<string, unknown>> | undefined) ?? null);
  state.ops.push({
    op: "UpsertVersionedRow",
    table: "fact",
    key: event.factId,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gt", expectedRevision: event.workspaceRevision },
    row: {
      factId: event.factId,
      taskId: event.taskId ?? null,
      ref: `fact/${event.factId}`,
      statement: String(row.statement ?? ""),
      evidenceSource: String(row.evidenceSource ?? ""),
      observedAt: String(row.observedAt ?? event.occurredAt),
      confidence: String(row.confidence ?? ""),
      memoryClass: String(row.memoryClass ?? ""),
      opId: event.opId,
      workspaceRevision: event.workspaceRevision,
      updatedAt: event.occurredAt,
      row,
      isUpdate: event.type !== "fact_recorded",
    },
  });
  recordInBatchWitness(state, `fact/${event.factId}`, event.workspaceRevision);
  if (event.type === "fact_recorded") {
    if (event.payload.registersDomainType) {
      state.ops.push({
        op: "InsertRow",
        table: "fact_domain_type",
        key: event.payload.registersDomainType,
        row: {
          domainType: event.payload.registersDomainType,
          registeredByFactId: event.factId,
          workspaceRevision: event.workspaceRevision,
        },
      });
    }
    state.ops.push({
      op: "RefreshDerivedIndex",
      index: "fact_fts",
      key: event.factId,
      workspaceRevision: event.workspaceRevision,
      payload: {
        factId: event.factId,
        statement: event.payload.statement,
        evidenceSource: event.payload.evidenceSource,
      },
    });
  } else if (event.type === "fact_reclassified") {
    state.ops.push({
      op: "InsertRow",
      table: "fact_reclassification",
      key: event.opId,
      row: {
        opId: event.opId,
        factId: event.factId,
        domainTypes: event.payload.domainTypes ?? [],
        rationale: event.payload.reclassificationRationale!,
        workspaceRevision: event.workspaceRevision,
      },
    });
  }
  for (const relationEvent of embeddedRelationEventsForReplay(event)) {
    yield* foldRelationEventOps(relationEvent, state.ops, options.admitRelationCycles === true, state);
  }
  yield* foldDerivedEmbeddedRelations(event, state.ops, options.admitRelationCycles === true, state);
}

export function* foldDecisionEvent(event: DecisionEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  const previous = yield* reqDecision(event.decisionId);
  const nextState = foldDecisionDocumentState(previous, event);
  state.ops.push({
    op: "UpsertVersionedRow",
    table: "decision",
    key: event.decisionId,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gt", expectedRevision: event.workspaceRevision },
    row: {
      decisionId: event.decisionId,
      workspaceRevision: event.workspaceRevision,
      updatedAt: event.occurredAt,
      state: nextState,
      sourceEventType: event.type,
      isInitialization: event.type === "decision_proposed",
    },
  });
  recordInBatchWitness(state, `decision/${event.decisionId}`, event.workspaceRevision);
  if (
    event.type === "decision_accepted" ||
    event.type === "decision_rejected" ||
    event.type === "decision_superseded" ||
    event.type === "decision_retired"
  ) {
    state.ops.push({
      op: "DeleteByKey",
      table: "pinned_entity",
      key: `decision/${event.decisionId}`,
    });
  }
  if ("judgmentConsent" in event.payload && event.payload.judgmentConsent) {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_judgment_consent",
      parentKey: event.decisionId,
      row: {
        consentId: event.payload.judgmentConsent.consentId,
        decisionId: event.decisionId,
        workspaceRevision: event.workspaceRevision,
        value: event.payload.judgmentConsent,
      },
    });
  }
  if ("contentPin" in event.payload && event.payload.contentPin) {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_content_pin",
      parentKey: event.decisionId,
      row: {
        pinId: event.payload.contentPin.pinId,
        decisionId: event.decisionId,
        workspaceRevision: event.workspaceRevision,
        value: event.payload.contentPin,
      },
    });
  }
  if ("amendment" in event.payload && event.payload.amendment) {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_amendment",
      parentKey: event.decisionId,
      row: {
        amendmentId: event.payload.amendment.amendmentId,
        decisionId: event.decisionId,
        workspaceRevision: event.workspaceRevision,
        value: event.payload.amendment,
      },
    });
  }
  if (event.type === "decision_review_recorded") {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_review_event",
      parentKey: event.decisionId,
      row: {
        eventId: event.eventId,
        decisionId: event.decisionId,
        kind: "review",
        workspaceRevision: event.workspaceRevision,
        value: { ...event.payload, actor: event.actor, reviewedAt: event.occurredAt },
      },
    });
  } else if (event.type === "decision_review_responded") {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_review_event",
      parentKey: event.decisionId,
      row: {
        eventId: event.eventId,
        decisionId: event.decisionId,
        kind: "response",
        workspaceRevision: event.workspaceRevision,
        value: event.payload.responses.map((response) => ({
          ...response,
          actor: event.actor,
          respondedAt: event.occurredAt,
        })),
      },
    });
  } else if (event.type === "decision_review_overridden") {
    state.ops.push({
      op: "AppendChildRow",
      table: "decision_review_event",
      parentKey: event.decisionId,
      row: {
        eventId: event.eventId,
        decisionId: event.decisionId,
        kind: "override",
        workspaceRevision: event.workspaceRevision,
        value: {
          reviewContentDigest: event.payload.reviewContentDigest,
          reviewIds: event.payload.reviewIds,
          reason: event.payload.reason,
          actor: event.actor,
          overriddenAt: event.occurredAt,
        },
      },
    });
  }
  for (const relationEvent of embeddedRelationEventsForReplay(event)) {
    yield* foldRelationEventOps(relationEvent, state.ops, options.admitRelationCycles === true, state);
  }
  yield* foldDerivedEmbeddedRelations(event, state.ops, options.admitRelationCycles === true, state);
  if (options.documentProofMode !== "ledger-admitted") {
    const claim = event.payload.decisionDocumentClaim;
    const bytes = yield* reqBlobBytes(claim.sha256);
    if (bytes && bytes.byteLength === claim.size) {
      const body = decodeUtf8Strict(bytes, `decision document blob ${claim.sha256}`);
      state.precomputedDecisionProse.set(event.decisionId, decisionDocumentProse(body));
    }
  }
}

export function* foldMigrationImportEvent(
  event: MigrationImportEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  const entity = event.payload.entity;
  const createdAt = migrationEventCreatedAt(event);
  if (entity.kind === "task") {
    const initialized = initializeTaskLifecycleSnapshot(event);
    const snapshot: TaskLifecycleSnapshot = {
      ...initialized,
      task: initialized.task === null ? null : currentTaskForWrite(initialized.task),
    };
    state.taskId = entity.task.taskId;
    state.snapshot = snapshot;
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "task_snapshot",
      key: entity.task.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gt", expectedRevision: event.workspaceRevision },
      row: {
        taskId: entity.task.taskId,
        workspaceRevision: event.workspaceRevision,
        snapshot,
        rawLease: null,
        status: snapshot.task?.status ?? null,
        packagePath: entity.packagePath,
        generation: "v0",
        createdAt,
        completedAt: null,
        updatedAt: event.occurredAt,
        completed: false,
        latestSubmissionCommitSha: null,
        isInitialization: true,
      },
    });
    state.ops.push({
      op: "InsertRow",
      table: "task_package",
      key: entity.task.taskId,
      row: { taskId: entity.task.taskId, packagePath: entity.packagePath, ignoreConflict: false },
    });
    state.ops.push({
      op: "InsertRow",
      table: "task_generation",
      key: entity.task.taskId,
      row: { taskId: entity.task.taskId, generation: "v0", ignoreConflict: false },
    });
    state.ops.push({
      op: "RefreshDerivedIndex",
      index: "task_relation",
      key: entity.task.taskId,
      workspaceRevision: event.workspaceRevision,
      payload: {
        taskId: entity.task.taskId,
        task: snapshot.task,
        occurredAt: event.occurredAt,
        packagePath: entity.packagePath,
      },
    });
    if (snapshot.task?.pinned) {
      const entityRef = `task/${entity.task.taskId}`;
      const alreadyPinned = yield* reqPinExists(entityRef);
      if (!alreadyPinned) {
        state.ops.push({
          op: "UpsertVersionedRow",
          table: "pinned_entity",
          key: entityRef,
          workspaceRevision: event.workspaceRevision,
          guard: { mode: "gte", expectedRevision: event.workspaceRevision },
          row: {
            entityRef,
            pinnedAt: event.occurredAt,
            pinnedBy: event.actor.principal.personId,
            ignoreExisting: true,
          },
        });
      }
    }
    return;
  }
  if (entity.kind === "fact") {
    const value = entity.fact;
    const row = {
      schema: "fact-row/v1",
      ref: `fact/${value.factId}`,
      ...value,
      actor: event.actor,
      source: event.source,
      occurredAt: event.occurredAt,
      workspaceRevision: event.workspaceRevision,
      archived: false,
    };
    state.taskId = value.taskId ?? null;
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "fact",
      key: value.factId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gt", expectedRevision: event.workspaceRevision },
      row: {
        factId: value.factId,
        taskId: value.taskId ?? null,
        ref: `fact/${value.factId}`,
        statement: value.statement,
        evidenceSource: value.evidenceSource,
        observedAt: value.observedAt,
        confidence: value.confidence,
        memoryClass: value.memoryClass,
        opId: event.opId,
        workspaceRevision: event.workspaceRevision,
        updatedAt: createdAt,
        row,
        isUpdate: false,
      },
    });
    state.ops.push({
      op: "RefreshDerivedIndex",
      index: "fact_fts",
      key: value.factId,
      workspaceRevision: event.workspaceRevision,
      payload: {
        factId: value.factId,
        statement: value.statement,
        evidenceSource: value.evidenceSource,
      },
    });
    return;
  }
  if (entity.kind === "decision") {
    const decision = {
      ...entity.decision,
      reviews: entity.decision.reviews ?? [],
      reviewResponses: entity.decision.reviewResponses ?? [],
      reviewOverrides: entity.decision.reviewOverrides ?? [],
    };
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "decision",
      key: decision.decisionId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gt", expectedRevision: event.workspaceRevision },
      row: {
        decisionId: decision.decisionId,
        workspaceRevision: event.workspaceRevision,
        updatedAt: createdAt,
        state: decision,
        sourceEventType: "entity_migrated",
        isInitialization: true,
      },
    });
    return;
  }
  if (entity.kind === "execution") {
    const value = entity.execution;
    const existing = yield* reqTaskSnapshot(value.taskId);
    const current = existing?.snapshot ?? emptyTaskLifecycleSnapshot(0);
    if (!current.task || current.executions.some(({ executionId }) => executionId === value.executionId)) {
      throw new Error(`migration execution owner or identity mismatch for ${value.executionId}`);
    }
    const nextSnapshot: TaskLifecycleSnapshot = {
      ...current,
      revision: event.workspaceRevision,
      executions: [...current.executions, value],
    };
    const persistedSnapshot = stripTaskSnapshotArrays(nextSnapshot);
    const latestSubmissionCommitSha = latestSubmissionCommitShaFromExecutions(nextSnapshot.executions);
    state.taskId = value.taskId;
    state.snapshot = nextSnapshot;
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "task_snapshot",
      key: value.taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gt", expectedRevision: event.workspaceRevision },
      row: {
        taskId: value.taskId,
        workspaceRevision: event.workspaceRevision,
        snapshot: persistedSnapshot,
        rawLease: existing?.rawLease ?? null,
        status: nextSnapshot.task?.status ?? null,
        packagePath: null,
        generation: "v0",
        createdAt: event.occurredAt,
        completedAt: null,
        updatedAt: event.occurredAt,
        completed: false,
        latestSubmissionCommitSha,
        isInitialization: false,
        isSnapshotUpdateOnly: true,
      },
    });
    const contract = requireEntityKindContract("execution");
    const derived = deriveEntityProjection(
      contract,
      { kind: contract.kind, id: value.executionId, value: { ...value } },
      event.workspaceRevision,
      `event:${event.opId}`,
    );
    if (derived) {
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "entity_projection",
        key: `${derived.kind}:${derived.ownerId ?? ""}:${derived.id}`,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          kind: derived.kind,
          id: derived.id,
          ownerId: derived.ownerId,
          workspaceRevision: event.workspaceRevision,
          freshness: "current",
          currentVersion: event.workspaceRevision,
          value: derived.value,
        },
      });
    }
    return;
  }
  if (entity.kind === "relation") {
    yield* foldRelationEventOps(event, state.ops, options.admitRelationCycles === true);
    return;
  }
  if (entity.kind === "archived-entity") {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "archived_entity",
      key: `${entity.entityKind}:${entity.entityId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: { entityKind: entity.entityKind, entityId: entity.entityId, payload: entity },
    });
  }
}

export type { ProjectedDocumentMetadata };
