import {
  requiresEventShapeReplay,
  stripTaskSnapshotArrays,
  runFoldSync,
  type ProjectionDeltaOp,
  type ProjectionReadRequest,
  type RevisionGuard,
  type SyncFoldReadResolver,
} from "./algebraic-delta/delta-ops.ts";
import { DECISION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { projectEventSummary } from "./event-summary-projection.ts";
import {
  normalizeHistoricalEvent,
  hasRetiredCloseoutOverride,
  normalizeHistoricalPresetSnapshot,
} from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { DatabaseSync } from "node:sqlite";
import { refreshRelationCycleAudit } from "./relation-cycle-audit-projection.ts";
import { canonicalizeWriteValue } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import { reduceTaskEvent, type TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  isDecisionEvent,
  isDocEvent,
  isFactEvent,
  isMigrationImportEvent,
  isRelationEvent,
  isTaskEvent,
  normalizePersistedCanonicalEvent,
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  canonicalEventSchemas,
  isUnknownForwardCanonicalEventType,
  serializeCanonicalEventUnchecked,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { isDossierSynthesisEvent } from "@harness-anything/kernel/internal/domain/dossier-synthesis-event.ts";
import { isEntityDocumentEvent } from "@harness-anything/kernel/internal/domain/entity-document-event.ts";
import { currentTaskForWrite } from "@harness-anything/kernel/internal/domain/task.ts";
import { isAgentRuntimeEvent } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  isEntityDeclarationEvent,
  isEntityEvent,
  ownedContentForDeclarationEvent,
} from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { entityOwnedDocumentClaims } from "@harness-anything/kernel/internal/domain/entity-owned-content.ts";
import { contentClaims } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { isTaskBootstrapEvent } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { isTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import { isPresetSnapshotUpgradeEvent } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { isScheduleEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { isSettingsEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import { isVerticalDeclarationEvent } from "@harness-anything/kernel/internal/domain/vertical-declaration.ts";
import { isRetiredPeopleEvent } from "@harness-anything/kernel/internal/domain/people-event.ts";
import { isRetiredCiRunObservationEvent } from "@harness-anything/kernel/internal/domain/ci-run-observation-retired-event.ts";
import { replaceKbLinks } from "./kb-document-projection.ts";
import { refreshDecisionListReviews } from "./decision-projection-reducer.ts";
import { refreshTaskRelationProjection } from "./task-query-projection.ts";
import type {
  EventContentPrefetch,
  EventStreamPort,
} from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { ProjectionApplyReceipt } from "@harness-anything/kernel";
import {
  projectDecision,
  projectEntityDocumentRematerialization,
  projectFact,
  projectMigration,
  projectProgress,
  projectRelationDocuments,
  settleTerminalMaterializationForEvent,
} from "./rebuildable-task-projection-write-model.ts";
import {
  readSnapshotForTaskEventReduction,
  readRuntimeInstallation,
  readRuntimeSession,
  refreshRuntimeSessionAssociations,
} from "./rebuildable-task-projection-runtime.ts";
import {
  canonicalJson,
  decisionDocumentPattern,
  prepareQuery,
  queryRows,
  runSql,
  transaction,
  watermark,
  readArtifactEntityState,
  projectionTables,
  queryRow,
  serializeProjectedDocument,
} from "./rebuildable-task-projection-sql.ts";
import {
  applyEmbeddedRelationProjectionEvents,
  readRelationProjectionRow,
  relationProjectionRowFromColumns,
} from "./relation-entity-projection.ts";
import { refreshDirtyRelationFreshness } from "./relation-freshness-maintenance.ts";
import { batchContentReaderFor } from "../store/content-objects.ts";
import {
  bulkRebuildContext,
  insertEventIndexRow,
  readDocumentBaseMetadata,
  readActiveDocumentBaseMetadata,
  recordDocumentDelete,
  recordDocumentHistoryDelete,
  recordDocumentHistoryUpsert,
  recordDocumentUpsert,
  recordRuntimeSessionExecutionNode,
} from "./bulk-rebuild-state.ts";
import { foldCrossCuttingEvent, foldCanonicalEvent } from "./algebraic-delta/fold-event.ts";
import {
  currentDispatchAttempt,
  type DispatchLifecycleGroup,
  type DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import {
  prepareKbSearchText,
  type KbDocumentRecord,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import {
  decisionIdSortKey,
  decisionLegacyNumber,
  readDecisionDocumentState,
  refreshDecisionDocumentSearch,
} from "./decision-event-projection.ts";
import { readEntityVersionWitness, readEntityVersionWitnesses } from "./entity-freshness-projection.ts";
import { factMaterializationHeld } from "./fact-event-projection.ts";
import { decisionMaterializationHeld } from "./decision-projection-admission.ts";
import { getEntityProjectionRow } from "./rebuildable-task-projection-entities.ts";
import { readSquadRun } from "./rebuildable-task-projection-squad-runs.ts";

export type { ProjectionPage, TaskProjectionListQuery, TaskRelationQuery } from "./task-query-projection.ts";
export type { TaskProjection } from "@harness-anything/kernel";

const UPSERT_TASK_SNAPSHOT_SQL = [
  "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at)",
  "VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET",
  "workspace_revision=excluded.workspace_revision, snapshot_json=excluded.snapshot_json,",
  "status=excluded.status, updated_at=excluded.updated_at",
].join(" ");
function syncLeaseTaskActive(db: DatabaseSync, taskId: string, status: string | null | undefined): void {
  if (status === "active") return;
  runSql(db, "UPDATE lease_interval SET task_active = 0 WHERE task_id = ? AND task_active = 1", taskId);
}

// Canonical-event dispatcher for non-task domains and task-event handoff. Relation freshness
// changed by this event is recomputed before the event's cut becomes visible.
export function applyEvent(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): void {
  const precomputedDecisionProse = new Map<string, string>();
  applyEventProjection(db, event, eventJson, readBlob, readBlobSize, readDecisionBlob, precomputedDecisionProse);
  settleTerminalMaterializationForEvent(db, event);
  refreshDecisionListReviews(db, event, readDecisionBlob ?? readBlob, precomputedDecisionProse);
  if (bulkRebuildContext(db) === undefined) refreshDirtyRelationFreshness(db);
}

function applyCrossCuttingDeltaOps(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  driverCtx: SqliteDeltaDriverContext,
): void {
  const ops: ProjectionDeltaOp[] = [];
  const resolver = createSqliteFoldReadResolver(db, driverCtx);
  runFoldSync(foldCrossCuttingEvent(event, ops), resolver);
  if (ops.length > 0) executeSqliteDeltaOps(db, ops, driverCtx);
}

function applyEventProjection(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
  precomputedDecisionProse?: Map<string, string>,
): void {
  const sourceDispatchKey =
    isAgentRuntimeEvent(event) && event.type === "runtime_dispatch_requested" ? event.payload.dispatchKey : undefined;
  event = normalizeHistoricalEvent(event);
  if (isRetiredCiRunObservationEvent(event)) return;
  projectEventSummary(db, event);
  // Preserve future schemas and event types in the generic index while leaving
  // specialized projections at the last shape this edge understands.
  if (
    !canonicalEventSchemas.some((candidate) => candidate.schema === event.schema) ||
    isUnknownForwardCanonicalEventType(event)
  ) {
    insertEventIndexRow(
      db,
      event.opId,
      event.workspaceRevision,
      typeof (event as { readonly taskId?: unknown }).taskId === "string"
        ? (event as { readonly taskId: string }).taskId
        : null,
      eventJson,
      event,
    );
    return;
  }
  const driverCtx: SqliteDeltaDriverContext = { readBlob, readBlobSize, readDecisionBlob };
  if (isMigrationImportEvent(event)) {
    applyCrossCuttingDeltaOps(db, event, driverCtx);
    projectMigration(db, event, eventJson, readBlob, readBlobSize);
    runSql(
      db,
      "INSERT OR IGNORE INTO pinned_entities(entity_ref, pinned_at, pinned_by) " +
        "SELECT 'task/' || task_id, ?, ? FROM task_snapshot WHERE pinned = 1",
      event.occurredAt,
      event.actor.principal.personId,
    );
    return;
  }
  if (isEntityDocumentEvent(event) || isDossierSynthesisEvent(event)) {
    applyCrossCuttingDeltaOps(db, event, driverCtx);
    projectEntityDocumentRematerialization(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  if (isFactEvent(event)) {
    applyCrossCuttingDeltaOps(db, event, driverCtx);
    projectFact(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  if (isDecisionEvent(event)) {
    applyCrossCuttingDeltaOps(db, event, driverCtx);
    projectDecision(db, event, eventJson, readBlob, readBlobSize, readDecisionBlob, precomputedDecisionProse);
    return;
  }
  if (isTaskProgressEvent(event)) {
    applyCrossCuttingDeltaOps(db, event, driverCtx);
    projectProgress(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  const resolver = createSqliteFoldReadResolver(db, driverCtx);
  const batch = runFoldSync(foldCanonicalEvent(event, { documentProofMode: "strict" }), resolver);
  if (!batch.skipEventIndex) {
    const indexEventJson =
      isAgentRuntimeEvent(event) &&
      event.type === "runtime_dispatch_requested" &&
      event.payload.dispatchKey !== sourceDispatchKey
        ? canonicalJson(event)
        : eventJson;
    insertEventIndexRow(db, event.opId, event.workspaceRevision, batch.taskId, indexEventJson, event);
  }
  if (batch.ops.length > 0) executeSqliteDeltaOps(db, batch.ops, driverCtx);
  if (isRelationEvent(event)) projectRelationDocuments(db, event, readBlob, readBlobSize);
  if (precomputedDecisionProse !== undefined) {
    for (const [decisionId, prose] of batch.precomputedDecisionProse) {
      precomputedDecisionProse.set(decisionId, prose);
    }
  }
}

// Lifecycle task-event reduction, document claims, and materialized task rows.
export function applyTaskEvent(
  db: DatabaseSync,
  event: TaskEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
): void {
  const driverCtx: SqliteDeltaDriverContext = { readBlob, readBlobSize };
  const resolver = createSqliteFoldReadResolver(db, driverCtx);
  const batch = runFoldSync(foldCanonicalEvent(event, { documentProofMode: "strict" }), resolver);
  insertEventIndexRow(db, event.opId, event.workspaceRevision, event.taskId, eventJson, event);
  if (batch.ops.length > 0) executeSqliteDeltaOps(db, batch.ops, driverCtx);
}

// Incremental source scanning, deferred-event staging, and batch replay.
// Keep a cold replay cold across bounded pages, then advance its origin at the completed cut.
const replayStarts = new WeakMap<DatabaseSync, number>();
const batchContentPrefetchers = new WeakMap<EventStreamPort, EventContentPrefetch>();
const SCAN_STATE_SQL = "SELECT scan_cursor, scanned_revision FROM projection_meta WHERE singleton = 1",
  NEXT_DEFERRED_EVENT_SQL = [
    "SELECT event_json FROM event_source WHERE workspace_revision = ?",
    "OR (? = 1 AND workspace_revision > ?) ORDER BY workspace_revision LIMIT 1",
  ].join(" ");
export function reduceBatch(
  db: DatabaseSync,
  events: readonly PersistedCanonicalEventV1[],
  limit: number,
  readBlob: EventStreamPort["readContentBlob"],
  head: ReturnType<EventStreamPort["readHead"]>,
  readBlobSize?: EventStreamPort["readContentBlobSize"],
): ProjectionApplyReceipt {
  return transaction(db, () => {
    for (const event of events) stageEvent(db, event);
    const reducedItems = drainDeferred(db, limit, readBlob, true, readBlobSize);
    refreshRelationCycleAudit(db);
    const state = prepareQuery(db, SCAN_STATE_SQL, (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get() as { readonly scan_cursor: string | null; readonly scanned_revision: number };
    const last = events.at(-1);
    if (
      last !== undefined &&
      state.scan_cursor === null &&
      state.scanned_revision === last.workspaceRevision - events.length &&
      watermark(db) >= last.workspaceRevision
    ) {
      runSql(
        db,
        "UPDATE projection_meta SET scanned_revision = ?, head_digest = ? WHERE singleton = 1",
        last.workspaceRevision,
        head?.eventDigest ?? null,
      );
    }
    return { metrics: { storeTransactions: 1, reducedItems } };
  });
}

export function catchUpRound(
  db: DatabaseSync,
  eventStore: EventStreamPort,
  limit: number,
): {
  readonly replayRequired?: boolean;
  readonly sourceRevision: number;
  readonly watermark: number;
  readonly reducedItems: number;
  readonly accessedItems: number;
  readonly storeTransactions: 0 | 1;
} {
  const head = eventStore.readHead();
  const sourceRevision = head?.revision ?? 0;
  const currentWatermark = watermark(db);
  const replayStart = replayStarts.get(db) ?? currentWatermark;
  replayStarts.set(db, replayStart);
  const state = prepareQuery(db, SCAN_STATE_SQL, (sql) =>
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
      sql,
    ),
  ).get() as { readonly scan_cursor: string | null; readonly scanned_revision: number };
  // A projection apply advances the contiguous watermark without populating the source-scan
  // cursor.  A restored projection can therefore be fully applied at a high watermark while
  // scanned_revision remains at zero; resume the source scan after that known-complete prefix.
  const scanRevision = state.scan_cursor === null ? Math.max(state.scanned_revision, currentWatermark) : null;
  const shouldScan = state.scan_cursor !== null || (scanRevision ?? state.scanned_revision) < sourceRevision;
  const batch = shouldScan ? eventStore.readBatch(state.scan_cursor ?? String(scanRevision), limit) : null;
  if (batch?.prefetchContent !== undefined) batchContentPrefetchers.set(eventStore, batch.prefetchContent);
  const hasDeferred =
    prepareQuery(db, "SELECT 1 AS present FROM event_source WHERE workspace_revision > ? LIMIT 1", (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get(currentWatermark) !== undefined;
  if (batch === null && !hasDeferred) {
    replayStarts.set(db, sourceRevision);
    return {
      sourceRevision,
      watermark: watermark(db),
      reducedItems: 0,
      accessedItems: 0,
      storeTransactions: 0,
    };
  }
  // A complete source scan proves that an absent revision is a permanent hole in this
  // ledger. Before that point, keep strict continuity so a later batch can still supply it.
  const allowRevisionGaps = batch === null || batch.done;
  const directlyApplicable =
    batch !== null &&
    !hasDeferred &&
    batch.events.length > 0 &&
    batch.events[0]!.workspaceRevision === currentWatermark + 1 &&
    batch.events.every((event, index) => event.workspaceRevision === currentWatermark + index + 1);
  const replayEvents = directlyApplicable
    ? batch.events
    : readyDeferredEvents(db, batch?.events ?? [], limit, allowRevisionGaps);
  if (requiresEventShapeReplay(replayEvents, replayStart))
    return {
      replayRequired: true,
      sourceRevision,
      watermark: currentWatermark,
      reducedItems: 0,
      accessedItems: batch?.accessedItems ?? 0,
      storeTransactions: 0,
    };
  let prefetch = batch?.prefetchContent ?? batchContentPrefetchers.get(eventStore);
  if (prefetch === undefined && hasDeferred) {
    prefetch = eventStore.readBatch(null, 1).prefetchContent;
    if (prefetch !== undefined) batchContentPrefetchers.set(eventStore, prefetch);
  }
  if (replayEvents.length > 0 && prefetch === undefined)
    throw new Error("event stream must provide a verified batch content prefetch");
  const batchReader = replayEvents.length > 0 ? batchContentReaderFor(prefetch) : undefined;
  let prefetchedBytes: ReadonlyMap<string, Uint8Array | null>;
  let prefetchedSizes: ReadonlyMap<string, number | null> | undefined;
  if (replayEvents.length === 0) {
    prefetchedBytes = new Map();
  } else if (batchReader !== undefined) {
    const { interpretedDigests, sizeOnlyDigests } = partitionBatchContentClaims(replayEvents);
    prefetchedBytes = interpretedDigests.size > 0 ? batchReader.prefetchBytes(interpretedDigests) : new Map();
    prefetchedSizes = sizeOnlyDigests.size > 0 ? batchReader.prefetchSizes(sizeOnlyDigests) : new Map();
  } else {
    prefetchedBytes = prefetch!(replayEvents);
  }
  const readBatchBlob: EventStreamPort["readContentBlob"] = (sha256) => prefetchedBytes.get(sha256) ?? null;
  const readBatchBlobSize: EventStreamPort["readContentBlobSize"] = (sha256) => {
    if (prefetchedBytes.has(sha256)) return prefetchedBytes.get(sha256)?.byteLength ?? null;
    if (prefetchedSizes?.has(sha256)) return prefetchedSizes.get(sha256) ?? null;
    return null;
  };
  const readBatchDecisionBlob: EventStreamPort["readContentBlob"] = (sha256) =>
    prefetchedBytes.has(sha256) ? (prefetchedBytes.get(sha256) ?? null) : eventStore.readContentBlob(sha256);
  const reducedItems = transaction(db, () => {
    if (directlyApplicable && batch !== null) {
      applyDirectBatch(db, batch.events, readBatchBlob, readBatchBlobSize, readBatchDecisionBlob);
      const last = batch.events.at(-1)!;
      runSql(db, "UPDATE projection_meta SET watermark = ? WHERE singleton = 1", last.workspaceRevision);
      if (batch.done)
        runSql(
          db,
          "UPDATE projection_meta SET scan_cursor = NULL, scanned_revision = ?, head_digest = ? WHERE singleton = 1",
          batch.sourceRevision,
          head?.eventDigest ?? null,
        );
      else runSql(db, "UPDATE projection_meta SET scan_cursor = ? WHERE singleton = 1", batch.cursor);
      if (bulkRebuildContext(db) === undefined) refreshRelationCycleAudit(db);
      return batch.events.length;
    }
    if (batch !== null) {
      for (const event of batch.events) stageEvent(db, event);
      if (batch.done)
        runSql(
          db,
          "UPDATE projection_meta SET scan_cursor = NULL, scanned_revision = ?, head_digest = ? WHERE singleton = 1",
          batch.sourceRevision,
          head?.eventDigest ?? null,
        );
      else runSql(db, "UPDATE projection_meta SET scan_cursor = ? WHERE singleton = 1", batch.cursor);
    }
    const reduced = drainDeferred(
      db,
      limit,
      readBatchBlob,
      allowRevisionGaps,
      readBatchBlobSize,
      readBatchDecisionBlob,
    );
    if (bulkRebuildContext(db) === undefined) refreshRelationCycleAudit(db);
    return reduced;
  });
  if (watermark(db) === sourceRevision) replayStarts.set(db, sourceRevision);
  return {
    sourceRevision,
    watermark: watermark(db),
    reducedItems,
    accessedItems: batch?.accessedItems ?? 0,
    storeTransactions: 1,
  };
}

function applyDirectBatch(
  db: DatabaseSync,
  events: readonly PersistedCanonicalEventV1[],
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): void {
  const prepared = events.map((event) => {
    const persistedEvent = canonicalizeWriteValue(event) as PersistedCanonicalEventV1,
      eventJson = persistedEventJson(event);
    return {
      event: persistedEvent,
      normalizedEvent: normalizeHistoricalEvent(persistedEvent),
      eventJson,
    };
  });
  for (let index = 0; index < prepared.length; ) {
    const first = prepared[index]!;
    if (isTitleOnlyTaskAmendment(first.normalizedEvent)) {
      const taskId = first.normalizedEvent.taskId;
      let end = index + 1;
      while (end < prepared.length) {
        const candidate = prepared[end]!.normalizedEvent;
        if (!isTitleOnlyTaskAmendment(candidate) || candidate.taskId !== taskId) break;
        end += 1;
      }
      if (end - index > 1) {
        applyTitleOnlyTaskAmendmentBatch(db, prepared.slice(index, end) as readonly PreparedTitleOnlyAmendment[]);
        index = end;
        continue;
      }
    }
    applyEvent(db, first.event, first.eventJson, readBlob, readBlobSize, readDecisionBlob);
    index += 1;
  }
}

type PreparedTitleOnlyAmendment = {
  readonly event: PersistedCanonicalEventV1;
  readonly normalizedEvent: PersistedCanonicalEventV1 & {
    readonly schema: "task-event/v1";
    readonly type: "task_amended";
  };
  readonly eventJson: string;
};

function isTitleOnlyTaskAmendment(
  event: PersistedCanonicalEventV1,
): event is PersistedCanonicalEventV1 & { readonly schema: "task-event/v1"; readonly type: "task_amended" } {
  return (
    event.schema === "task-event/v1" &&
    event.type === "task_amended" &&
    event.payload.mutation.fields.length === 1 &&
    event.payload.mutation.fields[0] === "title" &&
    (event.payload.documentClaims?.length ?? 0) === 0 &&
    (event.payload.carriedDocumentClaims?.length ?? 0) === 0
  );
}

function applyTitleOnlyTaskAmendmentBatch(db: DatabaseSync, events: readonly PreparedTitleOnlyAmendment[]): void {
  const taskId = events[0]!.normalizedEvent.taskId;
  let snapshot = readSnapshotForTaskEventReduction(db, taskId);
  for (const { event, eventJson, normalizedEvent } of events) {
    snapshot = reduceTaskEvent(snapshot, normalizedEvent);
    projectEventSummary(db, normalizedEvent);
    insertEventIndexRow(db, event.opId, event.workspaceRevision, normalizedEvent.taskId, eventJson, normalizedEvent);
  }
  const last = events.at(-1)!.normalizedEvent;
  runSql(
    db,
    UPSERT_TASK_SNAPSHOT_SQL,
    taskId,
    last.workspaceRevision,
    canonicalJson(
      stripTaskSnapshotArrays({
        ...snapshot,
        task: snapshot.task === null ? null : currentTaskForWrite(snapshot.task),
      }),
    ),
    snapshot.task?.status ?? null,
    last.occurredAt,
  );
  syncLeaseTaskActive(db, taskId, snapshot.task?.status);
  if (snapshot.task?.pinned)
    runSql(
      db,
      "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
      `task/${taskId}`,
      last.occurredAt,
      last.actor.principal.personId,
    );
  else runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", `task/${taskId}`);
  applyEmbeddedRelationProjectionEvents(db, last);
  const packagePath = queryRows(db, "SELECT package_path FROM task_package WHERE task_id = ?", taskId)[0]?.package_path;
  refreshTaskRelationProjection(
    db,
    taskId,
    snapshot.task,
    last.workspaceRevision,
    last.occurredAt,
    packagePath === undefined ? null : String(packagePath),
  );
  if (bulkRebuildContext(db) === undefined) refreshDirtyRelationFreshness(db);
}

function stageEvent(db: DatabaseSync, event: PersistedCanonicalEventV1): void {
  // Historical ledger rows predate the removed fact and code/doc gates. New writes still use the
  // strict serializer.
  const eventJson = persistedEventJson(event);
  const applied = prepareQuery(
    db,
    "SELECT workspace_revision, event_schema, event_type, event_id, occurred_at FROM event_index WHERE op_id = ?",
    (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
  ).get(event.opId) as
    | {
        readonly workspace_revision: number;
        readonly event_schema: string | null;
        readonly event_type: string | null;
        readonly event_id: string | null;
        readonly occurred_at: string | null;
      }
    | undefined;
  if (applied !== undefined) {
    if (
      Number(applied.workspace_revision) !== event.workspaceRevision ||
      applied.event_schema !== event.schema ||
      applied.event_type !== event.type ||
      applied.event_id !== event.eventId ||
      applied.occurred_at !== event.occurredAt
    )
      throw new Error(`projection opId ${event.opId} names different bytes`);
    return;
  }
  const staged = prepareQuery(
    db,
    "SELECT event_json FROM event_source WHERE op_id = ? OR workspace_revision = ?",
    (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
  ).get(event.opId, event.workspaceRevision) as { readonly event_json: string } | undefined;
  if (staged !== undefined) {
    if (staged.event_json !== eventJson)
      throw new Error(`projection revision or opId ${event.opId} names different bytes`);
    return;
  }
  runSql(
    db,
    "INSERT INTO event_source(workspace_revision, op_id, event_json) VALUES (?, ?, ?)",
    event.workspaceRevision,
    event.opId,
    eventJson,
  );
}

function persistedEventJson(event: PersistedCanonicalEventV1): string {
  return (
    hasRetiredCloseoutOverride(event)
      ? serializeCanonicalEventUnchecked(event)
      : serializePersistedCanonicalEvent(event, { allowUnknownForwardFields: true })
  ).trimEnd();
}

function drainDeferred(
  db: DatabaseSync,
  limit: number,
  readBlob: EventStreamPort["readContentBlob"],
  allowRevisionGaps = false,
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): number {
  let next = watermark(db),
    reduced = 0;
  while (reduced < limit) {
    const row = prepareQuery(db, NEXT_DEFERRED_EVENT_SQL, (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get(next + 1, allowRevisionGaps ? 1 : 0, next) as { readonly event_json: string } | undefined;
    if (row === undefined) break;
    const event = JSON.parse(row.event_json) as PersistedCanonicalEventV1;
    const normalized = normalizePersistedCanonicalEvent(event);
    applyEvent(db, normalized, row.event_json, readBlob, readBlobSize, readDecisionBlob);
    runSql(db, "DELETE FROM event_source WHERE workspace_revision = ?", event.workspaceRevision);
    next = event.workspaceRevision;
    reduced += 1;
  }
  runSql(db, "UPDATE projection_meta SET watermark = ? WHERE singleton = 1", next);
  return reduced;
}

function isInterpretedDecisionPath(documentPath: string, policyId?: string): boolean {
  return policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(documentPath);
}

export function partitionBatchContentClaims(events: readonly PersistedCanonicalEventV1[]): {
  readonly interpretedDigests: ReadonlySet<string>;
  readonly sizeOnlyDigests: ReadonlySet<string>;
} {
  const interpreted = new Set<string>();
  const all = new Set<string>();
  const addInterpreted = (sha256: string | undefined) => {
    if (typeof sha256 === "string" && sha256.length > 0) interpreted.add(sha256);
  };
  for (const rawEvent of events) {
    const event = normalizeHistoricalEvent(rawEvent);
    if (isRetiredCiRunObservationEvent(event)) continue;
    if (
      !canonicalEventSchemas.some((candidate) => candidate.schema === event.schema) ||
      isUnknownForwardCanonicalEventType(event)
    )
      continue;
    for (const claim of contentClaims(event)) all.add(claim.sha256);
    if (isTaskBootstrapEvent(event)) {
      addInterpreted(event.payload.presetSnapshotClaim?.sha256);
      continue;
    }
    if (isPresetSnapshotUpgradeEvent(event)) {
      addInterpreted(event.payload.presetSnapshotClaim?.sha256);
      continue;
    }
    if (isEntityEvent(event) && isEntityDeclarationEvent(event) && event.type !== "entity_reference_declared") {
      addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      for (const owned of entityOwnedDocumentClaims(ownedContentForDeclarationEvent(event))) {
        if (isInterpretedDecisionPath(owned.path, owned.policyId)) addInterpreted(owned.sha256);
      }
      continue;
    }
    if (isScheduleEvent(event)) {
      if ("declarationDocumentClaim" in event.payload) addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      continue;
    }
    if (isSettingsEvent(event)) {
      addInterpreted(event.payload.harnessDocumentClaim?.sha256);
      continue;
    }
    if (isVerticalDeclarationEvent(event)) {
      addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      continue;
    }
    if (isRetiredPeopleEvent(event)) {
      addInterpreted(event.payload.peopleDocumentClaim?.sha256);
      continue;
    }
    if (isDecisionEvent(event)) {
      addInterpreted(event.payload.decisionDocumentClaim?.sha256);
      if (event.type === "decision_review_recorded") {
        for (const change of event.payload.carriedDocumentClaims ?? []) {
          if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
        }
      }
      continue;
    }
    if (isMigrationImportEvent(event)) {
      if (event.payload.entity.kind === "decision") addInterpreted(event.payload.entity.documentClaim?.sha256);
      continue;
    }
    if (isDocEvent(event)) {
      for (const change of event.payload.changes) {
        if (change.candidate !== null && isInterpretedDecisionPath(change.path, change.policyId))
          addInterpreted(change.candidate.sha256);
      }
      continue;
    }
    if (isTaskEvent(event)) {
      for (const change of event.payload.carriedDocumentClaims ?? []) {
        if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
      }
      continue;
    }
    if (isTaskProgressEvent(event)) {
      for (const change of event.payload.carriedDocumentClaims ?? []) {
        if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
      }
      continue;
    }
    if (isEntityDocumentEvent(event) || isDossierSynthesisEvent(event)) {
      for (const claim of event.payload.documentClaims) {
        if (isInterpretedDecisionPath(claim.path, claim.policyId)) addInterpreted(claim.sha256);
      }
      continue;
    }
    if (isRelationEvent(event)) {
      for (const claim of event.payload.documentClaims ?? []) {
        if (isInterpretedDecisionPath(claim.path, claim.policyId)) addInterpreted(claim.sha256);
      }
      continue;
    }
  }
  const sizeOnly = new Set<string>();
  for (const digest of all) if (!interpreted.has(digest)) sizeOnly.add(digest);
  return { interpretedDigests: interpreted, sizeOnlyDigests: sizeOnly };
}

export interface SqliteDeltaDriverContext {
  readonly readBlob: EventStreamPort["readContentBlob"];
  readonly readBlobSize?: EventStreamPort["readContentBlobSize"];
  readonly readDecisionBlob?: EventStreamPort["readContentBlob"];
}

function blobByteLength(sha256: string, ctx: SqliteDeltaDriverContext): number | null {
  return ctx.readBlobSize ? ctx.readBlobSize(sha256) : (ctx.readBlob(sha256)?.byteLength ?? null);
}

function sqliteGuardWhere(
  table: string,
  revisionColumn: string,
  guard: RevisionGuard,
): {
  readonly clause: string;
  readonly extraParams: readonly number[];
} {
  switch (guard.mode) {
    case "unconditional":
      return { clause: "", extraParams: [] };
    case "gt":
      return { clause: ` WHERE ${table}.${revisionColumn} < excluded.${revisionColumn}`, extraParams: [] };
    case "gte":
      return { clause: ` WHERE ${table}.${revisionColumn} <= excluded.${revisionColumn}`, extraParams: [] };
    case "exact":
      return { clause: ` WHERE ${table}.${revisionColumn} = ?`, extraParams: [guard.expectedRevision] };
  }
}

/**
 * Minimal PK-keyed synchronous read resolver for `foldCanonicalEvent` on SQLite.
 * Only executes queries when a specific state-machine transition actually yields a read request.
 */
export function createSqliteFoldReadResolver(db: DatabaseSync, ctx: SqliteDeltaDriverContext): SyncFoldReadResolver {
  return (req: ProjectionReadRequest): unknown => {
    switch (req.kind) {
      case "task_snapshot": {
        const snapshot = readSnapshotForTaskEventReduction(db, req.taskId);
        const revRow = queryRow<{ readonly workspace_revision: number }>(
          db,
          "SELECT workspace_revision FROM task_snapshot WHERE task_id = ?",
          req.taskId,
        );
        if (revRow === undefined) return null;
        const leaseRow = queryRow<{ readonly lease_json: string }>(
          db,
          "SELECT lease_json FROM lease_cas WHERE task_id = ?",
          req.taskId,
        );
        return {
          snapshot,
          rawLease: leaseRow ? JSON.parse(leaseRow.lease_json) : null,
          workspaceRevision: Number(revRow.workspace_revision),
        };
      }
      case "task_exists": {
        const row = queryRow<{ readonly task_type: string | null }>(
          db,
          "SELECT json_type(snapshot_json, '$.task') AS task_type FROM task_snapshot WHERE task_id = ?",
          req.taskId,
        );
        return row !== undefined && row.task_type !== null && row.task_type !== "null";
      }
      case "task_package_path": {
        const row = queryRow<{ readonly package_path: string }>(
          db,
          "SELECT package_path FROM task_package WHERE task_id = ?",
          req.taskId,
        );
        return row?.package_path ?? null;
      }
      case "fact": {
        const row = queryRow<{ readonly row_json: string; readonly workspace_revision: number }>(
          db,
          "SELECT row_json, workspace_revision FROM fact WHERE fact_id = ?",
          req.factId,
        );
        return row
          ? {
              row: JSON.parse(row.row_json) as Record<string, unknown>,
              workspaceRevision: Number(row.workspace_revision),
            }
          : null;
      }
      case "decision":
        return readDecisionDocumentState(db, req.decisionId);
      case "relation":
        return readRelationProjectionRow(db, req.relationId)?.entity ?? null;
      case "entity_version_witness":
        return readEntityVersionWitness(db, req.ref);
      case "entity_version_witnesses":
        return readEntityVersionWitnesses(db, req.refs);
      case "document_metadata":
        return req.activeOnly ? readActiveDocumentBaseMetadata(db, req.path) : readDocumentBaseMetadata(db, req.path);
      case "runtime_installation":
        return readRuntimeInstallation(db, req.installationId);
      case "runtime_session":
        return readRuntimeSession(db, req.runtimeSessionId);
      case "squad_run":
        return readSquadRun(db, req.squadRunId);
      case "dispatch_lifecycle_task_lease": {
        const row = queryRow<{ readonly execution_id: string; readonly version: number }>(
          db,
          "SELECT execution_id, version FROM dispatch_lifecycle_task_lease WHERE task_id = ?",
          req.taskId,
        );
        return row
          ? ({ executionId: row.execution_id, version: Number(row.version) } satisfies DispatchTaskLease)
          : null;
      }
      case "dispatch_lifecycle_group_ids": {
        const addr = req.address;
        if (addr.by === "group") return [addr.attemptGroupId];
        if (addr.by === "session") {
          const row = queryRow<{ readonly attempt_group_id: string }>(
            db,
            "SELECT attempt_group_id FROM dispatch_lifecycle_attempt WHERE runtime_session_id = ?",
            addr.runtimeSessionId,
          );
          return [row?.attempt_group_id ?? null];
        }
        if (addr.by === "task") {
          return queryRows<{ readonly attempt_group_id: string }>(
            db,
            "SELECT attempt_group_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' AND current_task_id = ? ORDER BY attempt_group_id",
            addr.taskId,
          ).map(({ attempt_group_id }) => attempt_group_id);
        }
        if (addr.executionIds.length === 0) return [];
        return queryRows<{ readonly attempt_group_id: string }>(
          db,
          "SELECT attempt_group_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' AND current_execution_id IN (SELECT value FROM json_each(?)) ORDER BY attempt_group_id",
          JSON.stringify(addr.executionIds),
        ).map(({ attempt_group_id }) => attempt_group_id);
      }
      case "dispatch_lifecycle_group": {
        const row = queryRow<{ readonly group_json: string }>(
          db,
          "SELECT group_json FROM dispatch_lifecycle_group WHERE attempt_group_id = ?",
          req.attemptGroupId,
        );
        return row ? (JSON.parse(row.group_json) as DispatchLifecycleGroup) : null;
      }
      case "inbox_item": {
        const row =
          req.dedupeKey === null
            ? queryRow<{ readonly item_json: string }>(
                db,
                "SELECT item_json FROM inbox_item WHERE inbox_id = ? AND item_id = ?",
                req.inboxId,
                req.itemId,
              )
            : queryRow<{ readonly item_json: string }>(
                db,
                "SELECT item_json FROM inbox_item WHERE inbox_id = ? AND (item_id = ? OR dedupe_key = ?) ORDER BY enqueued_revision LIMIT 1",
                req.inboxId,
                req.itemId,
                req.dedupeKey,
              );
        return row ? (JSON.parse(row.item_json) as InboxItem) : null;
      }
      case "peer_request": {
        const row = queryRow<{ readonly request_json: string; readonly opened_revision: number }>(
          db,
          "SELECT request_json, opened_revision FROM peer_request WHERE request_id = ?",
          req.requestId,
        );
        return row
          ? { request: JSON.parse(row.request_json) as PeerRequestV1, openedRevision: Number(row.opened_revision) }
          : null;
      }
      case "kb_document": {
        const row = queryRow<{ readonly record_json: string }>(
          db,
          "SELECT record_json FROM kb_document WHERE doc_id = ?",
          req.docId,
        );
        return row ? (JSON.parse(row.record_json) as KbDocumentRecord) : null;
      }
      case "artifact_entity_state":
        return readArtifactEntityState(db, req.entityKind, req.entityId);
      case "entity_projection":
        return getEntityProjectionRow(db, req.entityKind, req.entityId);
      case "lease_cas": {
        const row = queryRow<{ readonly lease_json: string }>(
          db,
          "SELECT lease_json FROM lease_cas WHERE task_id = ?",
          req.taskId,
        );
        return row ? JSON.parse(row.lease_json) : null;
      }
      case "pin_exists":
        return queryRow(db, "SELECT 1 FROM pinned_entities WHERE entity_ref = ?", req.entityRef) !== undefined;
      case "fact_materialization_held":
        return factMaterializationHeld(db, req.factRef, req.state);
      case "decision_materialization_held":
        return decisionMaterializationHeld(db, req.decisionId, req.state);
      case "blob_bytes":
        return ctx.readBlob(req.sha256);
      case "blob_size":
        return blobByteLength(req.sha256, ctx);
    }
  };
}

/**
 * Thin SQLite execution driver for the engine-neutral `ProjectionDeltaOp[]` instruction set.
 * Runs synchronously inside the caller's `BEGIN IMMEDIATE` transaction and enforces `RevisionGuard`
 * on every versioned upsert/patch so stale revisions never silently overwrite newer state.
 */
export function executeSqliteDeltaOps(
  db: DatabaseSync,
  ops: readonly ProjectionDeltaOp[],
  ctx?: SqliteDeltaDriverContext,
): { readonly applied: number; readonly skippedByGuard: number } {
  let applied = 0;
  let skippedByGuard = 0;
  for (const op of ops) {
    const changed = executeOneSqliteDeltaOp(db, op, ctx);
    if (changed) applied += 1;
    else skippedByGuard += 1;
  }
  return { applied, skippedByGuard };
}

function executeOneSqliteDeltaOp(db: DatabaseSync, op: ProjectionDeltaOp, ctx?: SqliteDeltaDriverContext): boolean {
  switch (op.op) {
    case "InsertRow":
      return applySqliteInsert(db, op);
    case "UpsertVersionedRow":
      return applySqliteUpsert(db, op);
    case "AppendChildRow":
      return applySqliteAppendChild(db, op);
    case "PatchRowFields":
      return applySqlitePatch(db, op);
    case "IncrementCounters":
      return applySqliteIncrementCounter(db, op);
    case "DeleteByKey":
      return applySqliteDelete(db, op);
    case "RefreshDerivedIndex":
      return applySqliteRefreshIndex(db, op, ctx);
  }
}

function applySqliteInsert(db: DatabaseSync, op: Extract<ProjectionDeltaOp, { readonly op: "InsertRow" }>): boolean {
  switch (op.table) {
    case "task_package":
      runSql(
        db,
        op.row.ignoreConflict
          ? "INSERT OR IGNORE INTO task_package(task_id, package_path) VALUES (?, ?)"
          : "INSERT INTO task_package(task_id, package_path) VALUES (?, ?)",
        op.row.taskId,
        op.row.packagePath,
      );
      return true;
    case "task_generation":
      runSql(
        db,
        op.row.ignoreConflict
          ? "INSERT OR IGNORE INTO task_generation VALUES (?, ?)"
          : "INSERT INTO task_generation VALUES (?, ?)",
        op.row.taskId,
        op.row.generation,
      );
      return true;
    case "fact_domain_type":
      runSql(
        db,
        "INSERT INTO fact_domain_type(domain_type, registered_by_fact_id, workspace_revision) VALUES (?, ?, ?)",
        op.row.domainType,
        op.row.registeredByFactId,
        op.row.workspaceRevision,
      );
      return true;
    case "fact_reclassification":
      runSql(
        db,
        "INSERT INTO fact_reclassification(op_id, fact_id, domain_types_json, rationale, workspace_revision) VALUES (?, ?, ?, ?, ?)",
        op.row.opId,
        op.row.factId,
        JSON.stringify(op.row.domainTypes),
        op.row.rationale,
        op.row.workspaceRevision,
      );
      return true;
    case "task_progress":
      runSql(
        db,
        "INSERT INTO task_progress(workspace_revision, task_id, execution_id, event_json) VALUES (?, ?, ?, ?)",
        op.row.workspaceRevision,
        op.row.taskId,
        op.row.executionId,
        op.row.eventJson,
      );
      return true;
  }
}

function applySqliteUpsert(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "UpsertVersionedRow" }>,
): boolean {
  switch (op.table) {
    case "task_snapshot": {
      const { row } = op;
      if (row.isInitialization && op.guard.mode !== "exact") {
        runSql(
          db,
          "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
          row.taskId,
          row.workspaceRevision,
          canonicalJson(row.snapshot),
          row.status,
          row.updatedAt,
        );
        return true;
      }
      if (op.guard.mode === "exact") {
        if (op.guard.expectedRevision === 0) {
          const changes = runSql(
            db,
            "INSERT OR IGNORE INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
            row.taskId,
            row.workspaceRevision,
            canonicalJson(row.snapshot),
            row.status,
            row.updatedAt,
          );
          return Number(changes) > 0;
        }
        const changes = runSql(
          db,
          "UPDATE task_snapshot SET workspace_revision = ?, snapshot_json = ?, status = ?, updated_at = ? WHERE task_id = ? AND workspace_revision = ?",
          row.workspaceRevision,
          canonicalJson(row.snapshot),
          row.status,
          row.updatedAt,
          row.taskId,
          op.guard.expectedRevision,
        );
        return Number(changes) > 0;
      }
      const guard = sqliteGuardWhere("task_snapshot", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, snapshot_json=excluded.snapshot_json, " +
          `status=excluded.status, updated_at=excluded.updated_at${guard.clause}`,
        row.taskId,
        row.workspaceRevision,
        canonicalJson(row.snapshot),
        row.status,
        row.updatedAt,
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "fact": {
      const { row } = op;
      if (op.guard.mode === "exact") {
        const changes = runSql(
          db,
          "UPDATE fact SET workspace_revision = ?, row_json = ? WHERE fact_id = ? AND workspace_revision = ?",
          row.workspaceRevision,
          JSON.stringify(row.row),
          row.factId,
          op.guard.expectedRevision,
        );
        return Number(changes) > 0;
      }
      const guard = sqliteGuardWhere("fact", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(fact_id) DO UPDATE SET " +
          `workspace_revision=excluded.workspace_revision, row_json=excluded.row_json${guard.clause}`,
        row.taskId,
        row.factId,
        row.ref,
        row.statement,
        row.evidenceSource,
        row.observedAt,
        row.confidence,
        row.memoryClass,
        row.opId,
        row.workspaceRevision,
        JSON.stringify(row.row),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "decision": {
      const { row } = op;
      const d = row.state;
      if (op.guard.mode === "exact" && op.guard.expectedRevision > 0) {
        const changes = runSql(
          db,
          "UPDATE decision SET state=?, title=?, question=?, risk_tier=?, urgency=?, vertical=?, preset=?, decision_class=?, " +
            "applies_json=?, proposer_json=?, arbiter_json=?, proposed_at=?, decided_at=?, provenance_json=?, workspace_revision=? " +
            "WHERE decision_id=? AND workspace_revision=?",
          d.state,
          d.title,
          d.question,
          d.riskTier,
          d.urgency,
          d.vertical,
          d.preset,
          d.decisionClass,
          JSON.stringify(d.appliesTo),
          JSON.stringify(d.proposer),
          d.arbiter === null ? null : JSON.stringify(d.arbiter),
          d.proposedAt,
          d.decidedAt,
          JSON.stringify(d.provenance ?? []),
          row.workspaceRevision,
          d.decisionId,
          op.guard.expectedRevision,
        );
        if (Number(changes) === 0) return false;
      } else {
        const guard = sqliteGuardWhere("decision", "workspace_revision", op.guard);
        const changes = runSql(
          db,
          "INSERT INTO decision(decision_id, legacy_number, decision_sort_key, state, title, question, risk_tier, urgency, vertical, preset, decision_class, applies_json, proposer_json, arbiter_json, proposed_at, decided_at, provenance_json, workspace_revision) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(decision_id) DO UPDATE SET " +
            "state=excluded.state, title=excluded.title, question=excluded.question, risk_tier=excluded.risk_tier, urgency=excluded.urgency, " +
            "vertical=excluded.vertical, preset=excluded.preset, decision_class=excluded.decision_class, applies_json=excluded.applies_json, " +
            "arbiter_json=excluded.arbiter_json, decided_at=excluded.decided_at, provenance_json=excluded.provenance_json, " +
            `workspace_revision=excluded.workspace_revision${guard.clause}`,
          d.decisionId,
          decisionLegacyNumber(d.decisionId),
          decisionIdSortKey(d.decisionId),
          d.state,
          d.title,
          d.question,
          d.riskTier,
          d.urgency,
          d.vertical,
          d.preset,
          d.decisionClass,
          JSON.stringify(d.appliesTo),
          JSON.stringify(d.proposer),
          d.arbiter === null ? null : JSON.stringify(d.arbiter),
          d.proposedAt,
          d.decidedAt,
          JSON.stringify(d.provenance ?? []),
          row.workspaceRevision,
          ...guard.extraParams,
        );
        if (Number(changes) === 0) return false;
      }
      runSql(db, "DELETE FROM decision_option WHERE decision_id=?", d.decisionId);
      for (const [position, opt] of d.chosen.entries()) {
        runSql(
          db,
          "INSERT INTO decision_option VALUES (?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          "chosen",
          opt.id,
          position,
          opt.text,
          opt.rationale ?? null,
          row.workspaceRevision,
        );
      }
      for (const [position, opt] of d.rejected.entries()) {
        runSql(
          db,
          "INSERT INTO decision_option VALUES (?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          "rejected",
          opt.id,
          position,
          opt.text,
          opt.whyNot,
          row.workspaceRevision,
        );
      }
      runSql(db, "DELETE FROM decision_claim WHERE decision_id=?", d.decisionId);
      for (const [position, claim] of d.claims.entries()) {
        runSql(
          db,
          "INSERT INTO decision_claim VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          claim.id,
          position,
          claim.text,
          claim.loadBearing ? 1 : 0,
          claim.fulfillment,
          row.workspaceRevision,
          claim.fulfillment ? row.workspaceRevision : null,
        );
      }
      return true;
    }
    case "relation": {
      const { row } = op;
      const projected = relationProjectionRowFromColumns(row.entity, row.sourcePath, row.freshness);
      const guard = sqliteGuardWhere("relation_edge", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO relation_edge(relation_id, source_ref, target_ref, relation_type, state, target_observed_version, owner_ref, workspace_revision, updated_at, row_json, freshness, current_target_version) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(relation_id) DO UPDATE SET " +
          "source_ref=excluded.source_ref, target_ref=excluded.target_ref, relation_type=excluded.relation_type, state=excluded.state, " +
          "target_observed_version=excluded.target_observed_version, owner_ref=excluded.owner_ref, workspace_revision=excluded.workspace_revision, " +
          `updated_at=excluded.updated_at, row_json=excluded.row_json, freshness=excluded.freshness, current_target_version=excluded.current_target_version${guard.clause}`,
        projected.relationId,
        projected.sourceRef,
        projected.targetRef,
        projected.relationType,
        projected.state,
        projected.targetObservedVersion,
        projected.ownerRef,
        projected.workspaceRevision,
        row.entity.updatedAt,
        canonicalJson(projected),
        projected.freshness,
        projected.currentTargetVersion,
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "entity_projection": {
      const { row } = op;
      const guard = sqliteGuardWhere("entity_projection", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO entity_projection(entity_kind, entity_id, task_id, workspace_revision, freshness, current_version, value_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(entity_kind, task_id, entity_id) DO UPDATE SET " +
          `workspace_revision=excluded.workspace_revision, freshness=excluded.freshness, current_version=excluded.current_version, value_json=excluded.value_json${guard.clause}`,
        row.kind,
        row.id,
        row.ownerId ?? "",
        row.workspaceRevision,
        row.freshness,
        row.currentVersion,
        canonicalJson(row.value),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "agent_declaration":
    case "squad_declaration":
      // SQLite stores agents/squads inside `entity_projection` (handled by `entity_projection` op).
      return true;
    case "runtime_installation":
      runSql(
        db,
        "INSERT INTO runtime_installation(installation_id, workspace_revision, value_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(installation_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.installationId,
        op.workspaceRevision,
        canonicalJson(op.row),
      );
      return true;
    case "runtime_session":
      runSql(
        db,
        "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json, execution_node_id) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(runtime_session_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json, " +
          "execution_node_id=CASE WHEN excluded.execution_node_id <> '' THEN excluded.execution_node_id ELSE runtime_session.execution_node_id END",
        op.row.session.runtimeSessionId,
        op.row.workspaceRevision,
        canonicalJson(op.row.session),
        op.row.executionNodeId,
      );
      recordRuntimeSessionExecutionNode(db, op.row.session.runtimeSessionId, op.row.executionNodeId);
      refreshRuntimeSessionAssociations(db, op.row.session);
      return true;
    case "runtime_dispatch_key":
      // SQLite indexes dispatch keys directly on `event_index`.
      return true;
    case "squad_run": {
      if (!op.row.squadRunId || !Number.isSafeInteger(op.row.revision) || op.row.revision < 0) {
        throw new Error("squad run projection row is invalid");
      }
      const changes = runSql(
        db,
        "INSERT INTO squad_run_projection(squad_run_id, revision, state_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(squad_run_id) DO UPDATE SET revision=excluded.revision, state_json=excluded.state_json " +
          "WHERE excluded.revision > squad_run_projection.revision",
        op.row.squadRunId,
        op.row.revision,
        canonicalJson(op.row.state),
      );
      return Number(changes) > 0;
    }
    case "dispatch_lifecycle_group": {
      const current = currentDispatchAttempt(op.row.group);
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_group(attempt_group_id, phase, current_instance_id, current_execution_id, current_task_id, revision, group_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(attempt_group_id) DO UPDATE SET phase = excluded.phase, " +
          "current_instance_id = excluded.current_instance_id, current_execution_id = excluded.current_execution_id, " +
          "current_task_id = excluded.current_task_id, revision = excluded.revision, group_json = excluded.group_json",
        op.row.group.attemptGroupId,
        op.row.group.phase,
        current.instanceId,
        current.task?.executionId ?? null,
        current.task?.taskId ?? null,
        op.row.group.revision,
        JSON.stringify(op.row.group),
      );
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_attempt(runtime_session_id, dispatch_id, attempt_group_id) VALUES (?, ?, ?) ON CONFLICT(runtime_session_id) DO NOTHING",
        current.runtimeSessionId,
        current.dispatchId,
        op.row.group.attemptGroupId,
      );
      return true;
    }
    case "dispatch_lifecycle_task_lease":
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_task_lease(task_id, execution_id, version) VALUES (?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET execution_id = excluded.execution_id, version = excluded.version",
        op.row.taskId,
        op.row.lease.executionId,
        op.row.lease.version,
      );
      return true;
    case "inbox_item": {
      const item = op.row.item;
      runSql(
        db,
        "INSERT INTO inbox_item(inbox_id, item_id, dedupe_key, consumer_kind, status, enqueued_revision, revision, item_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(inbox_id, item_id) DO UPDATE SET " +
          "status = excluded.status, revision = excluded.revision, item_json = excluded.item_json",
        item.inboxId,
        item.itemId,
        item.dedupeKey,
        item.consumerKind,
        item.status,
        item.enqueuedRevision,
        item.revision,
        JSON.stringify(item),
      );
      return true;
    }
    case "peer_request": {
      const r = op.row.request;
      runSql(
        db,
        "INSERT INTO peer_request(request_id, from_person_id, to_person_id, kind, state, work_id, lane, opened_revision, revision, request_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET " +
          "state = excluded.state, revision = excluded.revision, request_json = excluded.request_json",
        r.requestId,
        r.from.personId,
        r.to.personId,
        r.kind,
        r.state,
        r.to.workId ?? null,
        r.to.lane ?? null,
        op.row.openedRevision,
        op.row.workspaceRevision,
        JSON.stringify(r),
      );
      return true;
    }
    case "kb_document": {
      const rec = op.row.record;
      runSql(
        db,
        "INSERT INTO kb_document(doc_id, status, domain, revision, workspace_revision, updated_at, tags_json, readers_json, view_text, record_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET " +
          "status = excluded.status, domain = excluded.domain, revision = excluded.revision, workspace_revision = excluded.workspace_revision, " +
          "updated_at = excluded.updated_at, tags_json = excluded.tags_json, readers_json = excluded.readers_json, " +
          "view_text = excluded.view_text, record_json = excluded.record_json",
        rec.docId,
        rec.manifest.status,
        rec.manifest.domain,
        rec.revision,
        rec.workspaceRevision,
        rec.updatedAt,
        JSON.stringify(rec.manifest.tags),
        JSON.stringify(rec.manifest.allowedReaders ?? []),
        op.row.viewMarkdown,
        JSON.stringify(rec),
      );
      const row = prepareQuery(db, "SELECT rowid FROM kb_document WHERE doc_id = ?").get(rec.docId) as
        | { readonly rowid: number }
        | undefined;
      if (row) {
        runSql(db, "DELETE FROM kb_fts WHERE rowid = ?", row.rowid);
        runSql(
          db,
          "INSERT INTO kb_fts(rowid, doc_id, title, aliases, summary, body) VALUES (?, ?, ?, ?, ?, ?)",
          row.rowid,
          rec.docId,
          prepareKbSearchText(rec.manifest.title),
          prepareKbSearchText(rec.manifest.aliases.join(" ")),
          prepareKbSearchText(rec.manifest.summary),
          prepareKbSearchText(op.row.viewMarkdown),
        );
      }
      replaceKbLinks(db, rec);
      return true;
    }
    case "artifact_entity_state":
      runSql(
        db,
        "INSERT OR REPLACE INTO artifact_entity_state(entity_kind, entity_id, state_json) VALUES (?, ?, ?)",
        op.row.entityKind,
        op.row.entityId,
        canonicalJson(op.row.state),
      );
      return true;
    case "pinned_entity":
      runSql(
        db,
        op.row.ignoreExisting
          ? "INSERT OR IGNORE INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?)"
          : "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
        op.row.entityRef,
        op.row.pinnedAt,
        op.row.pinnedBy,
      );
      return true;
    case "document":
      runSql(
        db,
        op.row.isInsertOnly
          ? "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)"
          : "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.path,
        op.row.workspaceRevision,
        serializeProjectedDocument(op.row.metadata),
      );
      recordDocumentUpsert(db, op.row.path, op.row.metadata);
      return true;
    case "document_history":
      runSql(
        db,
        "INSERT INTO document_history(path, workspace_revision, value_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.path,
        op.row.workspaceRevision,
        serializeProjectedDocument(op.row.metadata),
      );
      recordDocumentHistoryUpsert(db, op.row.path, op.row.metadata);
      return true;
    case "preset_snapshot": {
      const ok = upsertPresetSnapshot(db, op.row.digest, op.row.workspaceRevision, canonicalJson(op.row.value));
      if (!ok && op.row.failOnNormalizedConflict) {
        throw new Error(`preset snapshot digest ${op.row.digest} names different bytes`);
      }
      return ok;
    }
    case "archived_entity": {
      const guard = sqliteGuardWhere("archived_entity", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO archived_entity(entity_kind, entity_id, workspace_revision, row_json) VALUES (?, ?, ?, ?) " +
          `ON CONFLICT(entity_kind, entity_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, row_json=excluded.row_json${guard.clause}`,
        op.row.entityKind,
        op.row.entityId,
        op.workspaceRevision,
        canonicalJson(op.row.payload),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "lease_cas":
      if (op.row.twoPhaseReserve) {
        runSql(
          db,
          "INSERT INTO lease_cas(task_id, lease_json) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET lease_json=excluded.lease_json",
          op.row.taskId,
          canonicalJson({ ...op.row.lease, phase: "reserving" }),
        );
        runSql(db, "UPDATE lease_cas SET lease_json = ? WHERE task_id = ?", canonicalJson(op.row.lease), op.row.taskId);
      } else {
        runSql(
          db,
          "INSERT INTO lease_cas(task_id, lease_json) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET lease_json=excluded.lease_json",
          op.row.taskId,
          canonicalJson(op.row.lease),
        );
      }
      return true;
  }
}

function applySqliteAppendChild(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "AppendChildRow" }>,
): boolean {
  switch (op.table) {
    case "edge":
      runSql(
        db,
        "INSERT INTO edge(task_id, edge_id, iteration, workspace_revision, value_json) VALUES (?, ?, ?, ?, ?)",
        op.row.taskId,
        op.row.edgeId,
        op.row.iteration,
        op.row.workspaceRevision,
        canonicalJson(op.row.value),
      );
      return true;
    case "lease_interval":
      runSql(
        db,
        "INSERT INTO lease_interval(task_id, execution_id, acquired_revision, released_revision, holder_json, previous_holder_json, lease_expires_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        op.row.taskId,
        op.row.executionId,
        op.row.acquiredRevision,
        op.row.releasedRevision,
        canonicalJson(op.row.holder),
        op.row.previousHolder === null ? null : canonicalJson(op.row.previousHolder),
        op.row.leaseExpiresAt,
        op.row.reason,
      );
      return true;
    case "decision_judgment_consent":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_judgment_consent VALUES (?, ?, ?, ?)",
        op.row.consentId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_amendment":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_amendment VALUES (?, ?, ?, ?)",
        op.row.amendmentId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_content_pin":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_content_pin VALUES (?, ?, ?, ?)",
        op.row.pinId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_review_event":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_review_event VALUES (?, ?, ?, ?, ?)",
        op.row.eventId,
        op.row.decisionId,
        op.row.kind,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
  }
}

function applySqlitePatch(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "PatchRowFields" }>,
): boolean {
  switch (op.table) {
    case "task_snapshot_pin": {
      const guardClause =
        op.guard.mode === "exact"
          ? " AND workspace_revision = ?"
          : op.guard.mode === "gt"
            ? " AND workspace_revision < ?"
            : op.guard.mode === "gte"
              ? " AND workspace_revision <= ?"
              : "";
      const extra = op.guard.mode === "unconditional" ? [] : [op.guard.expectedRevision];
      const changes = runSql(
        db,
        `UPDATE task_snapshot SET snapshot_json=json_set(snapshot_json, '$.task.pinned', json(?)) WHERE task_id=?${guardClause}`,
        op.patch.pinned ? "true" : "false",
        op.patch.taskId,
        ...extra,
      );
      return Number(changes) > 0;
    }
    case "agent_retired": {
      const retirement = {
        retiredAt: op.patch.retiredAt,
        reason: op.patch.reason,
        ...(op.patch.successor === undefined ? {} : { successor: op.patch.successor }),
      };
      const changes = runSql(
        db,
        "UPDATE entity_projection SET workspace_revision = ?, value_json = json_set(value_json, '$.lifecycleState', 'retired', '$.retirement', json(?)) WHERE entity_kind = 'agent' AND entity_id = ? AND task_id = '' AND workspace_revision <= ?",
        op.workspaceRevision,
        JSON.stringify(retirement),
        op.patch.entityId,
        op.workspaceRevision,
      );
      return Number(changes) > 0;
    }
    case "entity_orphaned": {
      const changes = runSql(
        db,
        "UPDATE entity_projection SET workspace_revision = ?, freshness = 'orphaned', current_version = NULL WHERE entity_kind = ? AND entity_id = ? AND task_id = '' AND workspace_revision <= ?",
        op.workspaceRevision,
        op.patch.entityKind,
        op.patch.entityId,
        op.workspaceRevision,
      );
      return Number(changes) > 0;
    }
    case "lease_interval_renew":
      runSql(
        db,
        "UPDATE lease_interval SET lease_expires_at = ? WHERE task_id = ? AND execution_id = ? AND released_revision IS NULL",
        op.patch.leaseExpiresAt,
        op.patch.taskId,
        op.patch.executionId,
      );
      return true;
    case "lease_interval_release":
      runSql(
        db,
        "UPDATE lease_interval SET released_revision = ? WHERE task_id = ? AND execution_id = ? AND released_revision IS NULL",
        op.patch.releasedRevision,
        op.patch.taskId,
        op.patch.executionId,
      );
      return true;
    case "lease_interval_deactivate_task":
      runSql(db, "UPDATE lease_interval SET task_active = 0 WHERE task_id = ? AND task_active = 1", op.patch.taskId);
      return true;
    case "relation_source_observed_version":
      // SQLite does not persist sourceObservedVersion on relation_edge (PG-only optimization column).
      return true;
  }
}

function applySqliteIncrementCounter(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "IncrementCounters" }>,
): boolean {
  const sql =
    op.table === "kb_document_cursor"
      ? `INSERT INTO ${op.table}(singleton, revision, model_version) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET revision = max(revision, excluded.revision), model_version = excluded.model_version`
      : `INSERT INTO ${op.table}(singleton, revision, model_version) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET revision = max(revision, excluded.revision)`;
  runSql(db, sql, op.revision, op.modelVersion);
  return true;
}

function applySqliteDelete(db: DatabaseSync, op: Extract<ProjectionDeltaOp, { readonly op: "DeleteByKey" }>): boolean {
  switch (op.table) {
    case "pinned_entity":
      runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", op.key);
      return true;
    case "entity_projection": {
      const parts = op.key.split(":");
      const kind = op.entityKind ?? parts[0]!;
      const ownerId = op.ownerId ?? parts[1] ?? "";
      const entityId = parts.length >= 3 ? parts.slice(2).join(":") : op.key;
      runSql(
        db,
        "DELETE FROM entity_projection WHERE entity_kind = ? AND entity_id = ? AND task_id = ?",
        kind,
        entityId,
        ownerId,
      );
      return true;
    }
    case "agent_declaration":
    case "squad_declaration":
      return true;
    case "document":
      runSql(db, "DELETE FROM document WHERE path = ?", op.key);
      recordDocumentDelete(db, op.key);
      return true;
    case "document_history":
      runSql(db, "DELETE FROM document_history WHERE path = ?", op.key);
      recordDocumentHistoryDelete(db, op.key);
      return true;
    case "dispatch_lifecycle_task_lease":
      runSql(db, "DELETE FROM dispatch_lifecycle_task_lease WHERE task_id = ?", op.key);
      return true;
  }
}

function applySqliteRefreshIndex(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "RefreshDerivedIndex" }>,
  ctx?: SqliteDeltaDriverContext,
): boolean {
  if (op.index === "decision_fts") {
    const p = op.payload as { readonly path: string; readonly body?: string } | undefined;
    if (p) refreshDecisionDocumentSearch(db, p, ctx?.readDecisionBlob ?? ctx?.readBlob);
    return true;
  }
  if (op.index === "fact_fts") {
    const p = op.payload as
      | { readonly factId: string; readonly statement: string; readonly evidenceSource: string }
      | undefined;
    if (p) {
      runSql(
        db,
        "INSERT INTO fact_fts(fact_id, statement, evidence_source) VALUES (?, ?, ?)",
        p.factId,
        p.statement,
        p.evidenceSource,
      );
    }
    return true;
  }
  if (op.index === "task_relation") {
    if (!projectionTables(db).has("task_relation")) return true;
    const p = op.payload as
      | {
          readonly taskId: string;
          readonly task: Parameters<typeof refreshTaskRelationProjection>[2];
          readonly occurredAt: string;
          readonly packagePath?: string | null;
        }
      | undefined;
    if (p) {
      refreshTaskRelationProjection(
        db,
        p.taskId,
        p.task,
        op.workspaceRevision,
        p.occurredAt,
        p.packagePath ?? undefined,
      );
    }
    return true;
  }
  return true;
}

/**
 * A digest names one snapshot. A row an older build stored before today's historical normalization
 * is compared in normalized form and rewritten; any other difference is a conflict (returns false).
 */
export function upsertPresetSnapshot(db: DatabaseSync, digest: string, revision: number, valueJson: string): boolean {
  const stored = queryRow<{ readonly value_json: string }>(
    db,
    "SELECT value_json FROM preset_snapshot WHERE digest = ?",
    digest,
  )?.value_json;
  if (stored === undefined)
    runSql(
      db,
      "INSERT INTO preset_snapshot(digest, workspace_revision, value_json) VALUES (?, ?, ?)",
      digest,
      revision,
      valueJson,
    );
  else if (stored !== valueJson) {
    if (canonicalJson(normalizeHistoricalPresetSnapshot(JSON.parse(stored))) !== valueJson) return false;
    runSql(db, "UPDATE preset_snapshot SET value_json = ? WHERE digest = ?", valueJson, digest);
  }
  return true;
}

/** Select the next replay window from persisted and freshly scanned events. */
export function readyDeferredEvents(
  db: DatabaseSync,
  batch: readonly PersistedCanonicalEventV1[],
  limit: number,
  allowRevisionGaps: boolean,
): readonly PersistedCanonicalEventV1[] {
  const current = watermark(db),
    candidates = new Map<number, PersistedCanonicalEventV1>();
  for (const row of queryRows(
    db,
    [
      "SELECT workspace_revision, event_json FROM event_source",
      "WHERE workspace_revision > ? AND workspace_revision <= ?",
      "ORDER BY workspace_revision",
    ].join(" "),
    current,
    current + limit,
  ))
    candidates.set(Number(row.workspace_revision), JSON.parse(String(row.event_json)) as PersistedCanonicalEventV1);
  for (const event of batch)
    if (event.workspaceRevision <= current + limit) candidates.set(event.workspaceRevision, event);
  const ready: PersistedCanonicalEventV1[] = [];
  for (let revision = current + 1; revision <= current + limit; revision += 1) {
    const event = candidates.get(revision);
    if (event === undefined) {
      if (!allowRevisionGaps) break;
      continue;
    }
    ready.push(event);
  }
  return ready;
}
