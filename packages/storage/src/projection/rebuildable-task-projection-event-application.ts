import { requiresEventShapeReplay } from "./event-shape-replay.ts";
import { DECISION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { readyDeferredEvents } from "./projection-deferred-events.ts";
import { projectEventSummary } from "./event-summary-projection.ts";
import {
  normalizeHistoricalEvent,
  hasRetiredCloseoutOverride,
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
import { readSnapshotForTaskEventReduction } from "./rebuildable-task-projection-runtime.ts";
import {
  canonicalJson,
  decisionDocumentPattern,
  prepareQuery,
  queryRows,
  runSql,
  transaction,
  watermark,
} from "./rebuildable-task-projection-sql.ts";
import { applyEmbeddedRelationProjectionEvents } from "./relation-entity-projection.ts";
import { refreshDirtyRelationFreshness } from "./relation-freshness-maintenance.ts";
import { batchContentReaderFor } from "../store/content-objects.ts";
import { stripTaskSnapshotArrays } from "../pg/pg-task-snapshot-hydration.ts";
import { bulkRebuildContext, insertEventIndexRow } from "./bulk-rebuild-state.ts";
import { runFoldSync, type ProjectionDeltaOp } from "./algebraic-delta/delta-ops.ts";
import { foldCrossCuttingEvent } from "./algebraic-delta/fold-auxiliary-domains.ts";
import { foldCanonicalEvent } from "./algebraic-delta/fold-event.ts";
import {
  createSqliteFoldReadResolver,
  executeSqliteDeltaOps,
  type SqliteDeltaDriverContext,
} from "./algebraic-delta/sqlite-delta-driver.ts";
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
