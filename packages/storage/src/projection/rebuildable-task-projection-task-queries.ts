import {
  storageReadPolicy,
  validateStorageReadWindow,
  canTruncateRelationNeighborhood,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { readTaskDocumentOwner } from "./task-document-owner-query.ts";
import { listPinnedEntityRows } from "./rebuildable-task-projection-entities.ts";
import type { DatabaseSync } from "node:sqlite";
import { isTaskEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { isMigrationImportEvent } from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import { repositoryEventQueries, readDocumentRows } from "./repository-event-queries.ts";
import { readArtifactTimelineRows } from "./artifact-timeline-projection.ts";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  auditRelationCycles,
  readTaskDependencyClosureRows,
  readTaskRelationNeighborhoodRows,
  readTaskRelationNeighborhoodWindow,
  readTaskChildCounts,
  readTaskIndexRows,
  readTaskProgressRows,
  readTaskRelationPage,
  readTaskRelationRows,
  readTaskRelationsBySources,
  readTaskRelationsByTargets,
  readTaskRuntimeBatchPage,
  readTaskStatusRows,
  readTaskExists,
  readTaskByIdempotencyKey,
} from "./task-query-projection.ts";
import type { TaskProjection } from "@harness-anything/kernel";
import type { ProjectionContext } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import { withDatabase } from "./rebuildable-task-projection-database.ts";
import { catchUpProjectionRound } from "./rebuildable-task-projection-reads.ts";
import {
  readDocument,
  readDocumentHistory,
  readForTaskContractMigration,
  readPresetSnapshot,
  readTaskIdsForTaskContractMigration,
} from "./rebuildable-task-projection-reads.ts";
import {
  prepareQuery,
  readProjectionCut,
  watermark,
  queryTransaction,
  queryRows,
} from "./rebuildable-task-projection-sql.ts";
import { readWorkspaceSummaryRows } from "./workspace-summary-projection.ts";
import { readRelationProjectionRow } from "./relation-entity-projection.ts";
import { findSqliteRelationCycleWitness } from "./relation-cycle-admission.ts";
import { readEntityVersionWitness } from "./entity-freshness-projection.ts";
import { readDispatchLifecycleRows } from "./dispatch-lifecycle-projection.ts";
import { readInboxRows } from "./inbox-projection.ts";
import { readPeerRequestRows } from "./inbox-projection.ts";
import { readKbDocumentRows, searchKbDocumentRows } from "./kb-document-projection.ts";
import { hydrateEventsByRevisions } from "./rebuildable-task-projection-sql.ts";
export type {
  ProjectionPage,
  TaskProjectionListQuery,
  TaskRelationNeighborhoodQuery,
  TaskRelationQuery,
} from "./task-query-projection.ts";
export type { TaskProjection } from "@harness-anything/kernel";

const TASK_SUBMISSION_OPERATION_SQL = [
  "SELECT op_id FROM event_index WHERE task_id = ?",
  "AND event_schema = 'task-event/v1'",
  "AND event_type = 'execution_submitted'",
  "AND execution_id = ?",
  "ORDER BY workspace_revision DESC LIMIT 1",
].join(" ");
const TASK_COMPLETION_SQL = [
  "SELECT workspace_revision FROM event_index WHERE task_id = ?",
  "AND event_schema = 'task-event/v1'",
  "AND event_type = 'task_completed'",
  "AND execution_id IS ?",
  "ORDER BY workspace_revision DESC LIMIT 1",
].join(" ");
const TASK_IMPORTED_EVENT_SQL = [
  "SELECT workspace_revision FROM event_index WHERE task_id = ?",
  "AND event_schema = 'migration-import-event/v1'",
  "AND event_type = 'entity_migrated'",
  "AND migration_entity_kind = 'task'",
  "ORDER BY workspace_revision DESC LIMIT 1",
].join(" ");
const CANONICAL_EVENTS_SQL = [
  "SELECT workspace_revision FROM event_index WHERE workspace_revision > ?",
  "ORDER BY workspace_revision LIMIT ?",
].join(" ");
const REPLICA_EVENTS_SQL = [
  "SELECT workspace_revision FROM event_index",
  "WHERE workspace_revision > ? AND workspace_revision <= ?",
  "ORDER BY workspace_revision LIMIT 64",
].join(" ");
const EVENT_BY_OP_SQL = "SELECT workspace_revision, event_schema FROM event_index WHERE op_id = ?";
const TASK_EVENT_EXISTS_SQL = "SELECT 1 FROM event_index WHERE task_id = ? LIMIT 1";

// Task relations, task status, document, replica, and progress query API.
export function taskQueryApi(
  context: ProjectionContext,
): Pick<
  TaskProjection,
  | "readForTaskContractMigration"
  | "readTaskIdsForTaskContractMigration"
  | "readTaskRelations"
  | "readTaskRelationNeighborhood"
  | "readTaskIndex"
  | "readTaskChildCounts"
  | "readWorkspaceSummary"
  | "readTaskDependencyClosure"
  | "readTaskRelationsByTargets"
  | "readTaskRelationsBySources"
  | "readTaskStatuses"
  | "readTaskExists"
  | "readTaskEventExists"
  | "readTaskByIdempotencyKey"
  | "readTaskRuntimeBatch"
  | "readRelationQuery"
  | "readRelationCycleAudit"
  | "readRelationCycleAdmission"
  | "readOperation"
  | "readRelationEdge"
  | "readEntityVersionWitness"
  | "listPinnedEntities"
  | "readTaskOperation"
  | "readTaskSubmissionOperation"
  | "readTaskCompletion"
  | "readTaskImportedEvent"
  | "readRuntimeDispatch"
  | "readRuntimeDispatchById"
  | "readRuntimeDispatchByDispatchKey"
  | "readRuntimeDispatchByResumeSource"
  | "readRuntimeDispatchesBySession"
  | "readRuntimeDispatchEventsBySession"
  | "readRuntimeDispatchesByTaskIds"
  | "readLatestRuntimeDispatchesByTaskIds"
  | "readLatestRuntimeDispatchBySession"
  | "readRuntimeDispatchByDispatchIdPrefix"
  | "countRuntimeDispatchesByAgent"
  | "readRuntimeDispatchesByTaskExecution"
  | "readRuntimeDispatchesByAttemptGroup"
  | "readRuntimeDispatchesByDecision"
  | "readRuntimeDispatchesByDecisions"
  | "readRuntimeDispatchPage"
  | "readRuntimeDispatchesByMember"
  | "readRuntimeSessionEvents"
  | "readRuntimeSessionEventsByType"
  | "readCanonicalEvents"
  | "readScheduleEvents"
  | "readScheduleOutputEvents"
  | "readReckoningEvents"
  | "readSettingsEvent"
  | "readArtifactEntityState"
  | "readEventList"
  | "readEventSummaries"
  | "readEventWitness"
  | "readDocuments"
  | "readDocumentHistory"
  | "readArtifactTimelinePage"
  | "readDocumentMetadata"
  | "readDocument"
  | "readReplicaBasis"
  | "taskIdForDocumentPath"
  | "readPresetSnapshot"
  | "readProgress"
  | "readDispatchLifecycle"
  | "readInbox"
  | "readPeerRequests"
  | "readKbDocuments"
  | "searchKbDocuments"
> {
  const { eventStore, limit, now, projectionPath, readHead } = context;
  return {
    readForTaskContractMigration: (taskId) =>
      readForTaskContractMigration(projectionPath, readHead, taskId, limit, now),
    readTaskIdsForTaskContractMigration: () => readTaskIdsForTaskContractMigration(projectionPath, readHead),
    readArtifactTimelinePage: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          ...readArtifactTimelineRows(db, query),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    ...repositoryEventQueries(
      (read) => withDatabase(projectionPath, readHead, (db) => read(db, readProjectionCut(db, readHead))),
      eventStore.readEventsByRevisions,
      (read) => withDatabase(projectionPath, readHead, read),
    ),
    readTaskIndex: (query = {}) => {
      const existed = localRuntimeStateFileSystem.exists(projectionPath);
      return withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          schema: "task-index-projection/v1" as const,
          status: cut.status,
          ...readTaskIndexRows(db, query, now()),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
          warnings: !existed && cut.sourceRevision > 0 ? (["projection_missing"] as const) : [],
        };
      });
    },
    readTaskChildCounts: (parentTaskIds) =>
      withDatabase(projectionPath, readHead, (db) => readTaskChildCounts(db, parentTaskIds)),
    readWorkspaceSummary: () =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          summary: readWorkspaceSummaryRows(db),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskRelations: () =>
      withDatabase(projectionPath, readHead, (db: DatabaseSync) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskRelationRows(db),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskRelationNeighborhood: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead),
          rows = canTruncateRelationNeighborhood(query.allowTruncation)
            ? readTaskRelationNeighborhoodWindow(db, query)
            : { rows: readTaskRelationNeighborhoodRows(db, query), truncated: false };
        return {
          status: cut.status,
          rows: rows.rows,
          truncated: rows.truncated,
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskDependencyClosure: (sourceRefs, maxDepth) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskDependencyClosureRows(db, sourceRefs, maxDepth),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskRelationsByTargets: (targetRefs, relationType) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskRelationsByTargets(db, targetRefs, relationType),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskRelationsBySources: (sourceRefs, relationType) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskRelationsBySources(db, sourceRefs, relationType),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskStatuses: (taskIds) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskStatusRows(db, taskIds),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readTaskExists: (taskId) => withDatabase(projectionPath, readHead, (db) => readTaskExists(db, taskId)),
    readTaskEventExists: (taskId) =>
      withDatabase(projectionPath, readHead, (db) => queryRows(db, TASK_EVENT_EXISTS_SQL, taskId).length > 0),
    readTaskByIdempotencyKey: (idempotencyKey) =>
      withDatabase(projectionPath, readHead, (db) => readTaskByIdempotencyKey(db, idempotencyKey)),
    readTaskRuntimeBatch: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead),
          page = readTaskRuntimeBatchPage(db, query);
        return {
          status: cut.status,
          ...page,
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readRelationQuery: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead),
          page = readTaskRelationPage(db, query ?? {});
        return {
          status: cut.status,
          rows: page.rows,
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
          ...(page.page ? { page: page.page } : {}),
        };
      }),
    readRelationCycleAudit: () =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          ...auditRelationCycles(db),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readRelationCycleAdmission: (candidate) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
          witness: findSqliteRelationCycleWitness(db, candidate),
        };
      }),
    readOperation: (opId) =>
      withDatabase(projectionPath, readHead, (db) => {
        const row = prepareQuery(db, EVENT_BY_OP_SQL, (sql) =>
          /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-task-queries.sqlite-database */ db.prepare(
            sql,
          ),
        ).get(opId) as { readonly workspace_revision: number; readonly event_schema: string | null } | undefined;
        if (row === undefined) return null;
        const revision = Number(row.workspace_revision);
        const event = hydrateEventsByRevisions([revision], eventStore.readEventsByRevisions).get(revision)!;
        return { event, watermark: watermark(db) };
      }),
    readRelationEdge: (relationId) =>
      withDatabase(projectionPath, readHead, (db) => readRelationProjectionRow(db, relationId)),
    readEntityVersionWitness: (entityRef) =>
      withDatabase(projectionPath, readHead, (db) => readEntityVersionWitness(db, entityRef)),
    listPinnedEntities: (personId) =>
      withDatabase(projectionPath, readHead, (db) => listPinnedEntityRows(db, personId)),
    readTaskOperation: (opId) =>
      withDatabase(projectionPath, readHead, (db) => {
        const row = prepareQuery(db, EVENT_BY_OP_SQL, (sql) =>
          /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-task-queries.sqlite-database */ db.prepare(
            sql,
          ),
        ).get(opId) as { readonly workspace_revision: number; readonly event_schema: string | null } | undefined;
        if (!row || row.event_schema !== "task-event/v1") return null;
        const revision = Number(row.workspace_revision);
        const event = hydrateEventsByRevisions([revision], eventStore.readEventsByRevisions).get(revision)!;
        return isTaskEvent(event) ? { event, watermark: watermark(db) } : null;
      }),
    readTaskSubmissionOperation: (taskId, executionId) =>
      withDatabase(projectionPath, readHead, (db) => {
        const row = queryRows(db, TASK_SUBMISSION_OPERATION_SQL, taskId, executionId)[0];
        return row ? String(row.op_id) : null;
      }),
    readTaskCompletion: (taskId, executionId) => {
      catchUpProjectionRound(projectionPath, eventStore, limit);
      return withDatabase(projectionPath, readHead, (db) => {
        // Completion lookup is write-recovery admission, not a serving read: it must observe a
        // published completion before a retry can append a duplicate.
        const row = queryRows<{ readonly workspace_revision: number }>(db, TASK_COMPLETION_SQL, taskId, executionId)[0];
        if (!row) return null;
        const revision = Number(row.workspace_revision);
        const event = hydrateEventsByRevisions([revision], eventStore.readEventsByRevisions).get(revision)!;
        return isTaskEvent(event) ? event : null;
      });
    },
    readTaskImportedEvent: (taskId) =>
      withDatabase(projectionPath, readHead, (db) => {
        const row = queryRows<{ readonly workspace_revision: number }>(db, TASK_IMPORTED_EVENT_SQL, taskId)[0];
        if (!row) return null;
        const revision = Number(row.workspace_revision);
        const event = hydrateEventsByRevisions([revision], eventStore.readEventsByRevisions).get(revision)!;
        return isMigrationImportEvent(event) && event.payload.entity.kind === "task" ? event : null;
      }),
    readCanonicalEvents: (afterRevision, pageLimit) =>
      withDatabase(projectionPath, readHead, (db) => {
        if (!validateStorageReadWindow(pageLimit, storageReadPolicy.defaultValue.pageSizes.standard, afterRevision))
          throw new Error("canonical event page requires a non-negative revision and a limit from 1 to 500");
        const cut = readProjectionCut(db, readHead);
        const revisions = queryRows<{ readonly workspace_revision: number }>(
          db,
          CANONICAL_EVENTS_SQL,
          afterRevision,
          pageLimit,
        ).map((row) => Number(row.workspace_revision));
        const hydrated = hydrateEventsByRevisions(revisions, eventStore.readEventsByRevisions);
        return {
          status: cut.status,
          events: revisions.map((revision) => hydrated.get(revision)!),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
    readDocumentMetadata: (documentPath) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead),
          row = prepareQuery(
            db,
            "SELECT path, workspace_revision FROM document WHERE path = ? UNION ALL SELECT path, workspace_revision FROM document_history WHERE path = ? LIMIT 1",
          ).get(documentPath, documentPath) as { path: string; workspace_revision: number } | undefined;
        return { ...cut, document: row ? { path: row.path, workspaceRevision: row.workspace_revision } : null };
      }),
    readDocument: (documentPath) => readDocument(projectionPath, readHead, eventStore, documentPath, limit),
    readDocumentHistory: (documentPath) =>
      readDocumentHistory(projectionPath, readHead, eventStore, documentPath, limit),
    readReplicaBasis: (afterRevision) => {
      if (afterRevision !== null && (!Number.isSafeInteger(afterRevision) || afterRevision < 0))
        throw new Error("replica basis revision must be a non-negative integer or null");
      const sourceRevision = eventStore.readHead()?.revision ?? 0;
      return withDatabase(projectionPath, readHead, (db) =>
        queryTransaction(db, () => {
          const current = watermark(db),
            headRow =
              current === 0
                ? undefined
                : queryRows<{ readonly workspace_revision: number }>(
                    db,
                    "SELECT workspace_revision FROM event_index WHERE workspace_revision = ?",
                    current,
                  )[0],
            pageRevisions =
              afterRevision === null
                ? []
                : queryRows<{ readonly workspace_revision: number }>(
                    db,
                    REPLICA_EVENTS_SQL,
                    afterRevision,
                    current,
                  ).map((row) => Number(row.workspace_revision)),
            headRevision = headRow ? Number(headRow.workspace_revision) : null,
            hydrated = hydrateEventsByRevisions(
              [...(headRevision === null ? [] : [headRevision]), ...pageRevisions],
              eventStore.readEventsByRevisions,
            ),
            documents = readDocumentRows(db, "");
          return {
            watermark: current,
            sourceRevision,
            headEvent: headRevision === null ? null : hydrated.get(headRevision)!,
            events: pageRevisions.map((revision) => hydrated.get(revision)!),
            documents,
          };
        }),
      );
    },
    taskIdForDocumentPath: (documentPath) =>
      withDatabase(projectionPath, readHead, (db) =>
        readTaskDocumentOwner(documentPath, (sql) =>
          prepareQuery(db, sql, (sql) =>
            /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-task-queries.sqlite-database */ db.prepare(
              sql,
            ),
          ),
        ),
      ),
    readPresetSnapshot: (digest) => readPresetSnapshot(projectionPath, readHead, eventStore, digest, limit),
    readDispatchLifecycle: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return cut.status === "ready"
          ? readDispatchLifecycleRows(db, query, cut)
          : { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
      }),
    readInbox: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return cut.status === "ready"
          ? readInboxRows(db, query, cut)
          : { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
      }),
    readPeerRequests: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return cut.status === "ready"
          ? readPeerRequestRows(db, query, cut)
          : { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
      }),
    readKbDocuments: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return cut.status === "ready"
          ? readKbDocumentRows(db, query, cut)
          : { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
      }),
    searchKbDocuments: (query) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return cut.status === "ready"
          ? searchKbDocumentRows(db, query, cut)
          : { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
      }),
    readProgress: (taskId, options) =>
      withDatabase(projectionPath, readHead, (db) => {
        const cut = readProjectionCut(db, readHead);
        return {
          status: cut.status,
          rows: readTaskProgressRows(db, taskId, options),
          watermark: cut.watermark,
          sourceRevision: cut.sourceRevision,
        };
      }),
  };
}
