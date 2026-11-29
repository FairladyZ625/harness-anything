import { taskAttribution } from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import { taskAttributionRows } from "./event-summary-read-index.ts";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { TaskV2 } from "@harness-anything/kernel/internal/domain/task.ts";
import type { DatabaseSync } from "node:sqlite";
import { hydrateDocumentRow } from "./rebuildable-task-projection-sql.ts";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  auditRelationCycles,
  listTaskRowsNarrow,
  readTaskPresentationStatus,
  taskCompletedAtSql,
  taskCreatedAtSql,
  type TaskProjectionListQuery,
} from "./task-query-projection.ts";
import type {
  EventStreamPort,
  TaskProjectionCatchUpProgress,
} from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type {
  DocumentProjectionRead,
  PresetSnapshotProjectionRead,
  ProjectionRebuildReceipt,
  TaskProjectionListRead,
  TaskProjectionRead,
} from "@harness-anything/kernel";
import { discardDatabase, withDatabase, withRebuildDatabase } from "./rebuildable-task-projection-database.ts";
import { projectionCatchUpLimit } from "./catch-up-limit.ts";
import { catchUpRound } from "./rebuildable-task-projection-event-application.ts";
import { normalizeHistoricalPresetSnapshot } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import {
  readSnapshot,
  readSnapshotForTaskEventReduction,
  readSnapshots,
} from "./rebuildable-task-projection-runtime.ts";
import {
  prepareQuery,
  queryPreparedRows,
  queryRows,
  readProjectionCut,
  readStateDigest,
  transaction,
  watermark,
} from "./rebuildable-task-projection-sql.ts";
export type { ProjectionPage, TaskProjectionListQuery, TaskRelationQuery } from "./task-query-projection.ts";
export type { TaskProjection } from "@harness-anything/kernel";

const UNPARAMETERIZED_LIST_SQL = [
  "SELECT task_snapshot.task_id AS task_id, task_package.package_path AS package_path,",
  "COALESCE(task_generation.generation, 'v1') AS generation,",
  "task_snapshot.workspace_revision AS workspace_revision,",
  `${taskCreatedAtSql("task_snapshot.task_id")} AS created_at,`,
  `${taskCompletedAtSql("task_snapshot.task_id")} AS completed_at,`,
  "task_snapshot.updated_at AS updated_at FROM task_snapshot",
  "LEFT JOIN task_package USING(task_id) LEFT JOIN task_generation USING(task_id)",
  "ORDER BY task_snapshot.task_id",
].join(" ");

// Cache-backed task, document, preset, and rebuild reads.
export function listProjection(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  limit: number,
  now: () => string,
  query: TaskProjectionListQuery = {},
): TaskProjectionListRead {
  const existed = localRuntimeStateFileSystem.exists(projectionPath);
  return withDatabase(projectionPath, readHead, (db: DatabaseSync) => {
    const cut = readProjectionCut(db, readHead),
      at = now();
    // The unparameterized read keeps its original single statement so its result
    // stays byte-identical; only explicit query parameters take the indexed path.
    const unfiltered =
      query.status === undefined &&
      query.changedAfterRevision === undefined &&
      query.updatedAfter === undefined &&
      query.updatedBefore === undefined &&
      query.limit === undefined &&
      query.cursor === undefined &&
      query.pinnedFirst !== true &&
      query.activePackagesOnly !== true &&
      query.taskIds === undefined &&
      query.presentationStatus !== true &&
      query.scopeRootTaskId === undefined &&
      query.leaseOnly !== true &&
      query.decisionRelationsOnly !== true;
    if (unfiltered) {
      const rows = queryPreparedRows<{
          readonly task_id: string;
          readonly package_path: string | null;
          readonly generation: "v0" | "v1";
          readonly workspace_revision: number;
          readonly created_at: string | null;
          readonly completed_at: string | null;
          readonly updated_at: string;
        }>(
          prepareQuery(db, UNPARAMETERIZED_LIST_SQL, (sql) =>
            /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-reads.sqlite-database */ db.prepare(
              sql,
            ),
          ),
        ),
        taskIds = rows.map(({ task_id }) => task_id),
        snapshots = readSnapshots(db, taskIds, at),
        attribution = taskAttributionRows(db, taskIds);
      return {
        status: cut.status,
        rows: rows.map((row) => {
          const facts = attribution.get(row.task_id);
          return {
            taskId: row.task_id,
            packagePath: row.package_path,
            generation: row.generation,
            workspaceRevision: row.workspace_revision,
            createdAt: row.created_at,
            completedAt: row.completed_at,
            updatedAt: row.updated_at,
            ...taskAttribution(
              snapshots.get(row.task_id)!,
              facts?.origin_node_id ?? null,
              facts?.latest_node_id ?? null,
              facts?.latest_person_id ?? null,
              facts?.latest_at ?? null,
            ),
            snapshot: snapshots.get(row.task_id)!,
          };
        }),
        watermark: cut.watermark,
        sourceRevision: cut.sourceRevision,
        warnings: !existed && cut.sourceRevision > 0 ? ["projection_missing"] : [],
      };
    }
    return readTaskListAtCut(db, cut, at, query, !existed && cut.sourceRevision > 0 ? ["projection_missing"] : []);
  });
}

/** Shared narrow task-list query for center sessions and authorized edge cuts. */
export function readTaskListAtCut(
  db: DatabaseSync,
  cut: Pick<TaskProjectionListRead, "status" | "watermark" | "sourceRevision">,
  at: string,
  query: TaskProjectionListQuery = {},
  warnings: TaskProjectionListRead["warnings"] = [],
): TaskProjectionListRead {
  const page = listTaskRowsNarrow(db, query),
    taskIds = page.rows.map(({ task_id }) => task_id),
    attribution = taskAttributionRows(db, taskIds),
    snapshots = readSnapshots(
      db,
      taskIds,
      at,
      // Aggregate reads that ask for lifecycle status never render decision lineage beyond
      // `derives`; every other list read keeps the full snapshot relation set.
      query.presentationStatus === false || query.decisionRelationsOnly === true,
    );
  return {
    status: cut.status,
    rows: page.rows.map((row) => {
      const facts = attribution.get(row.task_id);
      return {
        taskId: row.task_id,
        packagePath: row.package_path,
        generation: row.generation,
        workspaceRevision: row.workspace_revision,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        updatedAt: row.updated_at,
        ...taskAttribution(
          snapshots.get(row.task_id)!,
          facts?.origin_node_id ?? null,
          facts?.latest_node_id ?? null,
          facts?.latest_person_id ?? null,
          facts?.latest_at ?? null,
        ),
        snapshot: query.presentationStatus
          ? presentSnapshot(snapshots.get(row.task_id)!, row.presentation_status)
          : snapshots.get(row.task_id)!,
      };
    }),
    watermark: cut.watermark,
    sourceRevision: cut.sourceRevision,
    warnings,
    ...(page.page ? { page: page.page } : {}),
  };
}

export function readDocument(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  documentPath: string,
  _limit: number,
): DocumentProjectionRead {
  return withDatabase(projectionPath, readHead, (db) => {
    const cut = readProjectionCut(db, readHead),
      row = prepareQuery(db, "SELECT value_json FROM document WHERE path = ?", (sql) =>
        /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-reads.sqlite-database */ db.prepare(
          sql,
        ),
      ).get(documentPath) as { readonly value_json: string } | undefined;
    return {
      status: cut.status,
      document: row ? hydrateDocumentRow(row.value_json, eventStore.readContentBlob) : null,
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
    };
  });
}
export function readDocumentHistory(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  documentPath: string,
  _limit: number,
): DocumentProjectionRead {
  return withDatabase(projectionPath, readHead, (db) => {
    const cut = readProjectionCut(db, readHead),
      row = prepareQuery(db, "SELECT value_json FROM document_history WHERE path = ?", (sql) =>
        /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-reads.sqlite-database */ db.prepare(
          sql,
        ),
      ).get(documentPath) as { readonly value_json: string } | undefined;
    return {
      status: cut.status,
      document: row ? hydrateDocumentRow(row.value_json, eventStore.readContentBlob) : null,
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
    };
  });
}
export function readPresetSnapshot(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  digest: string,
  _limit: number,
): PresetSnapshotProjectionRead {
  return withDatabase(projectionPath, readHead, (db) => {
    const cut = readProjectionCut(db, readHead),
      row = prepareQuery(db, "SELECT value_json FROM preset_snapshot WHERE digest = ?", (sql) =>
        /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-reads.sqlite-database */ db.prepare(
          sql,
        ),
      ).get(digest) as { readonly value_json: string } | undefined;
    return {
      status: cut.status,
      snapshot: row ? normalizeHistoricalPresetSnapshot(JSON.parse(row.value_json)) : null,
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
    };
  });
}

export function readProjection(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  taskId: string,
  limit: number,
  now: () => string,
  presentationStatus = false,
): TaskProjectionRead {
  const existed = localRuntimeStateFileSystem.exists(projectionPath);
  return withDatabase(projectionPath, readHead, (db) => {
    const cut = readProjectionCut(db, readHead),
      snapshot = readSnapshot(db, taskId, now());
    return {
      status: cut.status,
      snapshot: presentationStatus ? presentSnapshot(snapshot, readTaskPresentationStatus(db, taskId)) : snapshot,
      packagePath: readTaskPackagePath(db, taskId),
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
      warnings: !existed && cut.sourceRevision > 0 ? ["projection_missing"] : [],
      catchUp: {
        maxItems: limit,
        reducedItems: 0,
        storeTransactions: 0,
      },
    };
  });
}

function readTaskPackagePath(db: DatabaseSync, taskId: string): string | null {
  return (
    (
      prepareQuery(db, "SELECT package_path FROM task_package WHERE task_id = ?", (sql) =>
        /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-reads.sqlite-database */ db.prepare(
          sql,
        ),
      ).get(taskId) as { readonly package_path: string } | undefined
    )?.package_path ?? null
  );
}

export function readForTaskContractMigration(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  taskId: string,
  limit: number,
  now: () => string,
): TaskProjectionRead {
  const existed = localRuntimeStateFileSystem.exists(projectionPath);
  return withDatabase(projectionPath, readHead, (db) => {
    const cut = readProjectionCut(db, readHead),
      snapshot = readSnapshotForTaskEventReduction(db, taskId, now());
    return {
      status: cut.status,
      snapshot,
      packagePath: readTaskPackagePath(db, taskId),
      watermark: cut.watermark,
      sourceRevision: cut.sourceRevision,
      warnings: !existed && cut.sourceRevision > 0 ? ["projection_missing"] : [],
      catchUp: { maxItems: limit, reducedItems: 0, storeTransactions: 0 },
    };
  });
}

export function readTaskIdsForTaskContractMigration(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
): readonly string[] {
  return withDatabase(projectionPath, readHead, (db) =>
    queryRows<{ readonly task_id: string }>(db, "SELECT task_id FROM task_snapshot ORDER BY task_id").map(
      ({ task_id }) => task_id,
    ),
  );
}

export function presentSnapshot(
  snapshot: TaskLifecycleSnapshot,
  status: TaskV2["status"] | null,
): TaskLifecycleSnapshot {
  return snapshot.task && status !== null && status !== snapshot.task.status
    ? { ...snapshot, task: { ...snapshot.task, status } }
    : snapshot;
}

/** Every incremental SQLite consumer leaves its connection before a migration discards the cache. */
export function catchUpProjectionRound(
  projectionPath: string,
  eventStore: EventStreamPort,
  limit: number,
  onValidationProgress?: Parameters<typeof discardDatabase>[3],
) {
  const round = withDatabase(
    projectionPath,
    eventStore.readHead,
    (db) => catchUpRound(db, eventStore, limit),
    onValidationProgress,
  );
  if (!round.replayRequired) return { ...round, restarted: false };
  discardDatabase(projectionPath, eventStore, "event_shape_migration", onValidationProgress);
  return {
    ...withDatabase(projectionPath, eventStore.readHead, (db) => catchUpRound(db, eventStore, limit)),
    restarted: true,
  };
}

export function rebuildProjection(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  eventStore: EventStreamPort,
  limit: number,
  onProgress: (progress: TaskProjectionCatchUpProgress) => void = () => undefined,
  onValidationProgress?: Parameters<typeof discardDatabase>[3],
  ephemeral = false,
): ProjectionRebuildReceipt {
  // Rebuild is a schema repair boundary as well as a data replay. Deleting the disposable
  // database ensures CREATE TABLE materializes current DDL instead of retaining any table
  // whose shape changed while its version metadata was stale or incorrect.
  discardDatabase(projectionPath, eventStore, "explicit_rebuild", onValidationProgress);
  // Replay on one dedicated bulk connection with deferred secondary indexes and triggers,
  // then build indexes and restore triggers before computing the source-complete state digest.
  // Offline cold rebuild always replays in bulk batches (4096) rather than inheriting a small
  // online incremental catchUpLimit (e.g. 32), avoiding thousands of tiny transactions.
  const bulkLimit = Math.max(limit, projectionCatchUpLimit());
  let transactions = 0,
    reducedItems = 0,
    maxBatchItems = 0;
  const result = withRebuildDatabase(
    projectionPath,
    readHead,
    (db) => {
      const initialWatermark = watermark(db);
      let reportedWatermark = initialWatermark;
      for (;;) {
        const round = catchUpRound(db, eventStore, bulkLimit);
        transactions += round.storeTransactions;
        reducedItems += round.reducedItems;
        maxBatchItems = Math.max(maxBatchItems, round.accessedItems);
        if (round.watermark > reportedWatermark) {
          const total = Math.max(0, round.sourceRevision - initialWatermark);
          onProgress({
            applied: Math.min(total, Math.max(0, round.watermark - initialWatermark)),
            total,
            watermark: round.watermark,
          });
          reportedWatermark = round.watermark;
        }
        if (round.watermark === round.sourceRevision) break;
      }
    },
    (db) =>
      transaction(db, () => {
        const current = watermark(db),
          digest = readStateDigest(db, readHead()?.revision ?? 0);
        if (digest === null) throw new Error("projection rebuild did not reach a source-complete state digest");
        return { current, digest, audit: auditRelationCycles(db) };
      }),
    onValidationProgress,
    ephemeral,
  );
  transactions += 1;
  return {
    watermark: result.current,
    stateDigest: result.digest,
    relationCycleAudit: result.audit,
    metrics: { storeTransactions: transactions, reducedItems, maxBatchItems },
  };
}
