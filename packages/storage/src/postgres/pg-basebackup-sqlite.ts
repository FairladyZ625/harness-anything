import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { copyFileWithParent, removeFileDurably, syncFile } from "../durable-file.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { contentClaims } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import type {
  EventContentPrefetch,
  EventStreamPort,
} from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import type { PoolClient, QueryResult } from "pg";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../fleet-basebackup-layout.ts";
import {
  createHotSetTracker,
  createHotSetTrackerFromSnapshot,
  type HotSetTracker,
  type HotSetTrackerOptions,
} from "../fleet-basebackup-hotset.ts";
import { taskProjectionSchemaVersion } from "../projection/projection-schema.ts";
import { requiresEventShapeReplay } from "../projection/algebraic-delta/delta-ops.ts";
import { partitionBatchContentClaims } from "../projection/rebuildable-task-projection-event-application.ts";
import { catchUpProjectionRound } from "../projection/rebuildable-task-projection-reads.ts";
import { ProjectionContentBlobError } from "../projection/rebuildable-task-projection-sql.ts";
import { closeDatabase, discardDatabase } from "../projection/rebuildable-task-projection-database.ts";
import { registerBatchContentReader } from "../store/content-objects.ts";
import { sqliteDatabasePath } from "../store/sqlite-ledger-layout.ts";
import { openSqliteEventStore } from "../store/sqlite-event-store.ts";
import type { SqliteCommandOutcome, SqliteEventRow, SqliteWriterFence } from "../store/sqlite-event-store-types.ts";
import type { ContentBlobStore } from "./content-blob-store.ts";
import { readPgContentBlobDual, resolvePgContentBlobRow } from "./pg-blob-read.ts";

/** One PostgreSQL page and one SQLite/projection batch. Never retain the repository in a JS array. */
export const SQLITE_IMPORT_BATCH_SIZE = 1000;
export const HOTSET_STATE_FILENAME = "hotset-state.json";
const INTERPRETED_BLOB_QUERY_BATCH_SIZE = 32;

interface ReplicationStamp {
  readonly history: string;
  readonly sequence: number;
  readonly revision: number;
  readonly writerJson: string;
}

interface PreparedProjectionWindow {
  readonly start: number;
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly bytes: Map<string, Uint8Array>;
  readonly sizes: Map<string, number>;
}

/** File-backed spill for blobs fetched in earlier windows. Closed with the projection pass; nothing is kept on the V8 heap. */
interface ProjectionBlobSpill {
  readonly database: DatabaseSync;
  readonly insertBlob: StatementSync;
  readonly insertSize: StatementSync;
  readonly selectBlob: StatementSync;
  readonly selectSize: StatementSync;
  readonly selectBodyLength: StatementSync;
}

interface PgEventQueryRow {
  readonly revision: string;
  readonly op_id: string;
  readonly event_json: string;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly event_digest: `sha256:${string}`;
}

interface PgOutcomeQueryRow {
  readonly op_id: string;
  readonly replication_sequence: string;
  readonly status: SqliteCommandOutcome["status"];
  readonly first_revision: string | null;
  readonly last_revision: string | null;
  readonly intent_digest: `sha256:${string}`;
  readonly intent_summary: string;
  readonly rejection_code: string | null;
  readonly recorded_at: string;
  readonly member_op_ids: string[] | null;
}

export interface PreparedPriorBaseBackup {
  readonly history: string;
  readonly revision: number;
  readonly sequence: number;
  readonly tracker: HotSetTracker;
}

interface VerifiedPriorMetadata {
  readonly history: string;
  readonly revision: number;
  readonly sequence: number;
}

type PriorCheckResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error?: unknown };

function stagedSqlitePaths(root: string): { readonly ledgerPath: string; readonly projectionPath: string } {
  return {
    ledgerPath: path.join(root, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3", "ledger.sqlite"),
    projectionPath: path.join(root, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
  };
}

export function isPreparedPriorCompatible(
  prior: Pick<PreparedPriorBaseBackup, "history" | "revision" | "sequence">,
  position: { readonly history: string; readonly sequence: number; readonly revision: number },
): boolean {
  return (
    prior.history === position.history &&
    prior.revision <= position.revision &&
    prior.sequence <= position.sequence &&
    (prior.sequence !== position.sequence || prior.revision === position.revision)
  );
}

export function discardStagedSqliteBaseBackup(payloadRoot: string): void {
  const { ledgerPath, projectionPath } = stagedSqlitePaths(payloadRoot);
  for (const base of [ledgerPath, projectionPath]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = `${base}${suffix}`;
      if (existsSync(file)) removeFileDurably(file, undefined, false);
    }
  }
}

/**
 * Validate, copy, and hotset-scan a local prior SQLite basebackup cache before opening a
 * PostgreSQL repeatable-read transaction so local file I/O never holds PG idle in transaction.
 * Fails closed to `null` on missing, incompatible-schema, or corrupted local cache files.
 */
export async function preparePriorSqliteBaseBackup(input: {
  readonly repoId: string;
  readonly payloadRoot: string;
  readonly priorSqliteBaseBackupDirectory: string;
  readonly hotSetThresholdBytes?: number;
}): Promise<PreparedPriorBaseBackup | null> {
  const priorPaths = stagedSqlitePaths(input.priorSqliteBaseBackupDirectory);
  if (!existsSync(priorPaths.ledgerPath) || !existsSync(priorPaths.projectionPath)) return null;
  const meta = readVerifiedPriorMetadata(priorPaths.ledgerPath, priorPaths.projectionPath, input.repoId);
  if (!meta.ok) return null;
  const staged = await stageAndScanPriorBase(priorPaths, input, meta.value);
  return staged.ok ? staged.value : null;
}

async function stageAndScanPriorBase(
  priorPaths: { readonly ledgerPath: string; readonly projectionPath: string },
  input: {
    readonly repoId: string;
    readonly payloadRoot: string;
    readonly priorSqliteBaseBackupDirectory: string;
    readonly hotSetThresholdBytes?: number;
  },
  meta: VerifiedPriorMetadata,
): Promise<PriorCheckResult<PreparedPriorBaseBackup>> {
  const targetPaths = stagedSqlitePaths(input.payloadRoot);
  try {
    // Unpublished scratch copies stay unsynced; sealSqliteDatabase and publishSqliteBaseBackupCache enforce final durability.
    await copyFileWithParent(priorPaths.ledgerPath, targetPaths.ledgerPath);
    await copyFileWithParent(priorPaths.projectionPath, targetPaths.projectionPath);
    const checkpointPath = path.join(input.priorSqliteBaseBackupDirectory, HOTSET_STATE_FILENAME);
    const checkpoint = readVerifiedHotSetCheckpoint(checkpointPath, meta, {
      coldThresholdBytes: input.hotSetThresholdBytes,
      requireTextDocumentsHot: false,
    });
    const tracker = checkpoint.ok
      ? checkpoint.value
      : scanStagedPriorEvents(targetPaths.ledgerPath, input.repoId, meta.revision, input.hotSetThresholdBytes);
    if (!tracker) {
      discardStagedSqliteBaseBackup(input.payloadRoot);
      return { ok: false };
    }
    return { ok: true, value: { ...meta, tracker } };
  } catch (error) {
    discardStagedSqliteBaseBackup(input.payloadRoot);
    return { ok: false, error };
  }
}

function readVerifiedHotSetCheckpoint(
  checkpointPath: string,
  meta: VerifiedPriorMetadata,
  expectedOptions: HotSetTrackerOptions,
): PriorCheckResult<HotSetTracker> {
  if (!existsSync(checkpointPath)) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(checkpointPath, "utf8"));
  } catch (error) {
    return { ok: false, error };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  const record = parsed as Record<string, unknown>;
  if (record.history !== meta.history || record.sequence !== meta.sequence || record.revision !== meta.revision) {
    return { ok: false };
  }
  const tracker = createHotSetTrackerFromSnapshot(record, expectedOptions);
  return tracker ? { ok: true, value: tracker } : { ok: false };
}

/**
 * Stream one confirmed PostgreSQL cut into the generation-3 ledger and task projection that an
 * edge install opens directly. Caller holds the repeatable-read snapshot. Split mode never writes
 * `objects/sha256` bodies; interpreted projection text is read from PostgreSQL for the current batch
 * only, and every other claim uses the size already stored on the event.
 */
export async function materializeSqliteBaseBackup(input: {
  readonly client: PoolClient;
  readonly scope: PostgresEventStoreScope;
  readonly repoId: string;
  readonly payloadRoot: string;
  readonly position: { readonly history: string; readonly sequence: number; readonly revision: number };
  readonly writer: SqliteWriterFence;
  readonly tracker: HotSetTracker;
  readonly preparedPrior?: PreparedPriorBaseBackup | null;
  readonly blobStore?: ContentBlobStore;
}): Promise<void> {
  const { ledgerPath, projectionPath } = stagedSqlitePaths(input.payloadRoot),
    prior = input.preparedPrior ?? null,
    importer = openSqliteEventStore({
      repoId: input.repoId,
      databasePath: ledgerPath,
      generation: 3,
      conversionSourceGeneration: 2,
      deferMissingObjects: true,
      offlineBaseBackupBuild: true,
    });
  let replayProjectionFromZero = false;
  try {
    for await (const batch of iteratePgOutcomeBatches(
      input.client,
      input.scope,
      input.repoId,
      input.position.sequence,
      prior ? prior.sequence : -1,
    )) {
      const eventsByRevision = await loadOutcomeBatchEvents(input.client, input.scope, input.repoId, batch);
      // One bounded commit per page. This unpublished scratch ledger uses synchronous=OFF.
      importer.runWriteTransaction(() => {
        for (const outcome of batch) {
          const importedEvents = appendImportedOutcome(
            importer,
            input.writer,
            input.tracker,
            outcome,
            eventsByRevision,
          );
          if (prior && requiresEventShapeReplay(importedEvents, prior.revision)) replayProjectionFromZero = true;
        }
      });
    }
    const continuity = importer.verifyRevisionContinuity(input.position.revision);
    if (!continuity.continuous || importer.revision() !== input.position.revision) {
      throw new TaskEventStoreError(
        "invalid_store",
        `basebackup ledger revision ${importer.revision()} does not match confirmed revision ${input.position.revision}`,
      );
    }
  } finally {
    importer.close();
  }
  sealSqliteDatabase(ledgerPath, {
    history: input.position.history,
    sequence: input.position.sequence,
    revision: input.position.revision,
    writerJson: JSON.stringify(input.writer),
  });
  await projectLedgerSnapshot({
    client: input.client,
    scope: input.scope,
    repoId: input.repoId,
    ledgerPath,
    projectionPath,
    revision: input.position.revision,
    startRevision: prior?.revision ?? 0,
    discardPriorProjection: replayProjectionFromZero,
    blobStore: input.blobStore,
  });
  rejectSqliteSidecars(ledgerPath);
  rejectSqliteSidecars(projectionPath);
}

function readVerifiedPriorMetadata(
  priorLedgerPath: string,
  priorProjectionPath: string,
  repoId: string,
): PriorCheckResult<VerifiedPriorMetadata> {
  let ledger: DatabaseSync | undefined;
  let projection: DatabaseSync | undefined;
  try {
    ledger = new DatabaseSync(sqliteDatabasePath(priorLedgerPath), { readOnly: true });
    projection = new DatabaseSync(sqliteDatabasePath(priorProjectionPath), { readOnly: true });
    if (
      /* @gate-identity state-store/task.backup-postgres-sqlite */ ledger.prepare("PRAGMA quick_check").get()
        ?.quick_check !== "ok" ||
      /* @gate-identity state-store/task.backup-postgres-sqlite */ projection.prepare("PRAGMA quick_check").get()
        ?.quick_check !== "ok"
    )
      return { ok: false };
    const ledgerState = /* @gate-identity state-store/task.backup-postgres-sqlite */ ledger
        .prepare(
          "SELECT repo_id,generation,revision,history,sequence FROM ledger_meta JOIN replication_state USING(singleton)",
        )
        .get() as
        | {
            readonly repo_id: string;
            readonly generation: number;
            readonly revision: number;
            readonly history: string;
            readonly sequence: number;
          }
        | undefined,
      projectionState = /* @gate-identity state-store/task.backup-postgres-sqlite */ projection
        .prepare("SELECT watermark,schema_version FROM projection_meta WHERE singleton=1")
        .get() as { readonly watermark: number; readonly schema_version: number } | undefined;
    const replicationAnchor = ledgerState
      ? /* @gate-identity state-store/task.backup-postgres-sqlite */ (ledger
          .prepare("SELECT revision FROM replication_log WHERE sequence=?")
          .get(ledgerState.sequence) as { readonly revision: number } | undefined)
      : undefined;
    if (
      !ledgerState ||
      !projectionState ||
      ledgerState.repo_id !== repoId ||
      Number(ledgerState.generation) !== 3 ||
      !replicationAnchor ||
      Number(replicationAnchor.revision) !== Number(ledgerState.revision) ||
      Number(projectionState.watermark) !== Number(ledgerState.revision) ||
      Number(projectionState.schema_version) !== taskProjectionSchemaVersion
    )
      return { ok: false };
    if (
      /* @gate-identity state-store/task.backup-postgres-sqlite */ ledger.prepare("PRAGMA journal_mode").get()
        ?.journal_mode !== "delete" ||
      /* @gate-identity state-store/task.backup-postgres-sqlite */ projection.prepare("PRAGMA journal_mode").get()
        ?.journal_mode !== "delete"
    )
      return { ok: false };
    const prior: VerifiedPriorMetadata = {
      history: ledgerState.history,
      revision: Number(ledgerState.revision),
      sequence: Number(ledgerState.sequence),
    };
    const validationStore = openSqliteEventStore({ databasePath: priorLedgerPath, generation: 3, readOnly: true });
    try {
      if (!validationStore.verifyRevisionContinuity(prior.revision).continuous) return { ok: false };
    } finally {
      validationStore.close();
    }
    return { ok: true, value: prior };
  } catch (error) {
    return { ok: false, error };
  } finally {
    projection?.close();
    ledger?.close();
  }
}

function scanStagedPriorEvents(
  ledgerPath: string,
  repoId: string,
  revision: number,
  hotSetThresholdBytes?: number,
): HotSetTracker | null {
  const tracker = createHotSetTracker({ coldThresholdBytes: hotSetThresholdBytes });
  if (revision <= 0) return tracker;
  const reader = openSqliteEventStore({ repoId, databasePath: ledgerPath, generation: 3, readOnly: true });
  try {
    for (let afterRevision = 0; afterRevision < revision; ) {
      const events = reader.eventsAfter(afterRevision, SQLITE_IMPORT_BATCH_SIZE);
      for (const event of events) tracker.observeEvent(event);
      const nextRevision = events.at(-1)?.workspaceRevision;
      if (nextRevision === undefined || nextRevision <= afterRevision) return null;
      afterRevision = nextRevision;
    }
    return tracker;
  } finally {
    reader.close();
  }
}

async function* iteratePgEventBatches(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  throughRevision: number,
  startAfter = 0,
  batchSize = SQLITE_IMPORT_BATCH_SIZE,
): AsyncGenerator<readonly SqliteEventRow[]> {
  let cursorRevision = startAfter;
  while (cursorRevision < throughRevision) {
    const result = await client.query<PgEventQueryRow>(
      `SELECT revision,op_id,event_json,occurred_at,event_digest,COALESCE(recorded_at_text,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS recorded_at FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND revision>$4 AND revision<=$5 ORDER BY revision LIMIT $6`,
      [scope.tenantId, scope.projectId, repoId, cursorRevision, throughRevision, batchSize],
    );
    if (result.rows.length === 0) break;
    const rows: SqliteEventRow[] = result.rows.map((row) => ({
      revision: Number(row.revision),
      opId: row.op_id,
      eventJson: row.event_json,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      digest: row.event_digest,
    }));
    cursorRevision = rows.at(-1)!.revision;
    yield rows;
    if (rows.length < batchSize) break;
  }
}

interface PgOutcomeCursor {
  readonly sequence: number;
  readonly firstRevisionIsNull: boolean;
  readonly firstRevision: number;
  readonly opId: string;
}

async function* iteratePgOutcomeBatches(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  throughSequence: number,
  afterSequence = -1,
  batchSize = SQLITE_IMPORT_BATCH_SIZE,
): AsyncGenerator<readonly SqliteCommandOutcome[]> {
  let cursor: PgOutcomeCursor | null = null;
  for (;;) {
    const result: QueryResult<PgOutcomeQueryRow> =
      cursor === null
        ? await client.query<PgOutcomeQueryRow>(
            `SELECT op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,member_op_ids,COALESCE(recorded_at_text,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS recorded_at,replication_sequence FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND replication_sequence>$4 AND replication_sequence<=$5 ORDER BY replication_sequence,(first_revision IS NULL),COALESCE(first_revision,0),op_id LIMIT $6`,
            [scope.tenantId, scope.projectId, repoId, afterSequence, throughSequence, batchSize],
          )
        : await client.query<PgOutcomeQueryRow>(
            `SELECT op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,member_op_ids,COALESCE(recorded_at_text,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS recorded_at,replication_sequence FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND replication_sequence<=$5 AND (replication_sequence>$4 OR (replication_sequence=$4 AND ((first_revision IS NULL),COALESCE(first_revision,0),op_id)>($7::boolean,$8::bigint,$9::text))) ORDER BY replication_sequence,(first_revision IS NULL),COALESCE(first_revision,0),op_id LIMIT $6`,
            [
              scope.tenantId,
              scope.projectId,
              repoId,
              cursor.sequence,
              throughSequence,
              batchSize,
              cursor.firstRevisionIsNull,
              cursor.firstRevision,
              cursor.opId,
            ],
          );
    if (result.rows.length === 0) break;
    const rows: SqliteCommandOutcome[] = result.rows.map((row) => ({
      opId: row.op_id,
      status: row.status,
      firstRevision: row.first_revision === null ? null : Number(row.first_revision),
      lastRevision: row.last_revision === null ? null : Number(row.last_revision),
      intentDigest: row.intent_digest,
      summary: row.intent_summary,
      rejectionCode: row.rejection_code,
      recordedAt: row.recorded_at,
      memberOpIds: row.member_op_ids ?? [],
    }));
    const last = result.rows.at(-1)!;
    cursor = {
      sequence: Number(last.replication_sequence),
      firstRevisionIsNull: last.first_revision === null,
      firstRevision: last.first_revision === null ? 0 : Number(last.first_revision),
      opId: last.op_id,
    };
    yield rows;
    if (rows.length < batchSize) break;
  }
}

async function loadOutcomeBatchEvents(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  batch: readonly SqliteCommandOutcome[],
): Promise<ReadonlyMap<number, SqliteEventRow>> {
  const eventsByRevision = new Map<number, SqliteEventRow>();
  const accepted = batch.filter((outcome) => outcome.firstRevision !== null && outcome.lastRevision !== null);
  if (accepted.length === 0) return eventsByRevision;
  const firstRevision = Math.min(...accepted.map((outcome) => outcome.firstRevision!));
  const lastRevision = Math.max(...accepted.map((outcome) => outcome.lastRevision!));
  for await (const rows of iteratePgEventBatches(client, scope, repoId, lastRevision, firstRevision - 1)) {
    for (const row of rows) eventsByRevision.set(row.revision, row);
  }
  return eventsByRevision;
}

function appendImportedOutcome(
  importer: ReturnType<typeof openSqliteEventStore>,
  writer: SqliteWriterFence,
  tracker: HotSetTracker,
  outcome: SqliteCommandOutcome,
  eventsByRevision: ReadonlyMap<number, SqliteEventRow>,
): readonly PersistedCanonicalEventV1[] {
  const slice: SqliteEventRow[] = [];
  if (outcome.firstRevision !== null && outcome.lastRevision !== null) {
    for (let revision = outcome.firstRevision; revision <= outcome.lastRevision; revision += 1) {
      const row = eventsByRevision.get(revision);
      if (!row) {
        throw new TaskEventStoreError(
          "invalid_store",
          `basebackup event ${revision} is missing from the confirmed cut`,
        );
      }
      slice.push(row);
    }
  }
  const events = slice.map((row) => parseCanonicalEvent(row.eventJson, { allowUnknownForwardFields: true }));
  for (const event of events) tracker.observeEvent(event);
  importer.appendCommand(
    {
      fence: writer,
      intent: { opId: outcome.opId, intentDigest: outcome.intentDigest, summary: outcome.summary },
      events: events as never,
      ...(outcome.rejectionCode ? { rejectionCode: outcome.rejectionCode } : {}),
      blobs: [],
      historicalRecord: {
        recordedAt: outcome.recordedAt,
        eventRecordedAt: slice.map((row) => row.recordedAt),
      },
    },
    slice.map((row) => row.eventJson),
  );
  return events;
}

async function projectLedgerSnapshot(input: {
  readonly client: PoolClient;
  readonly scope: PostgresEventStoreScope;
  readonly repoId: string;
  readonly ledgerPath: string;
  readonly projectionPath: string;
  readonly revision: number;
  readonly startRevision: number;
  readonly discardPriorProjection?: boolean;
  readonly blobStore?: ContentBlobStore;
}): Promise<void> {
  const reader = openSqliteEventStore({
    repoId: input.repoId,
    databasePath: input.ledgerPath,
    generation: 3,
    readOnly: true,
  });
  let spill: ProjectionBlobSpill | undefined;
  const readHead = () => reader.eventIdentityAtRevision(reader.revision());
  try {
    const cache = openProjectionBlobSpill();
    spill = cache;
    let prepared: PreparedProjectionWindow | null = null;
    const eventStore: EventStreamPort = {
      readHead,
      readBatch: (cursor, maxItems) => readPreparedBatch(reader, prepared, cache, cursor, maxItems),
      readContentBlob: (sha256) => prepared?.bytes.get(sha256) ?? readSpilledBlob(cache, sha256),
      readContentBlobSize: (sha256) => prepared?.sizes.get(sha256) ?? readSpilledSize(cache, sha256),
      readEventsByRevisions: reader.eventsByRevisions,
      verifyRevisionContinuity: reader.verifyRevisionContinuity,
    };
    let replayStart = input.startRevision;
    let cursor = input.startRevision;
    let watermark = input.startRevision;
    if (input.discardPriorProjection && replayStart > 0) {
      discardDatabase(input.projectionPath, eventStore, "event_shape_migration");
      replayStart = 0;
      cursor = 0;
      watermark = 0;
    }
    for (let guard = 0; guard <= input.revision + 2; guard += 1) {
      prepared = await prefetchProjectionWindow(input.client, input.scope, reader, cache, cursor, input.blobStore);
      if (replayStart > 0 && requiresEventShapeReplay(prepared.events, replayStart)) {
        discardDatabase(input.projectionPath, eventStore, "event_shape_migration");
        replayStart = 0;
        cursor = 0;
        watermark = 0;
        continue;
      }
      const round = await catchUpPreparedWindow({
        client: input.client,
        scope: input.scope,
        projectionPath: input.projectionPath,
        eventStore,
        prepared,
        spill: cache,
        blobStore: input.blobStore,
      });
      watermark = round.watermark;
      if (watermark === input.revision) break;
      if (watermark <= cursor) {
        throw new TaskEventStoreError(
          "invalid_store",
          `basebackup projection stalled at revision ${watermark} before ${input.revision}`,
        );
      }
      cursor = watermark;
    }
    if (watermark !== input.revision) {
      throw new TaskEventStoreError(
        "invalid_store",
        `basebackup projection watermark ${watermark} does not match confirmed revision ${input.revision}`,
      );
    }
  } finally {
    closeDatabase(input.projectionPath, readHead);
    reader.close();
    spill?.database.close();
  }
  sealSqliteDatabase(input.projectionPath);
  syncFile(input.projectionPath);
}

async function catchUpPreparedWindow(input: {
  readonly client: PoolClient;
  readonly scope: PostgresEventStoreScope;
  readonly projectionPath: string;
  readonly eventStore: EventStreamPort;
  readonly prepared: PreparedProjectionWindow;
  readonly spill: ProjectionBlobSpill;
  readonly blobStore?: ContentBlobStore;
}): Promise<{ readonly watermark: number }> {
  const fetchedOnDemand = new Set<string>();
  for (let fetchCount = 0; fetchCount <= SQLITE_IMPORT_BATCH_SIZE; fetchCount += 1) {
    const step = await catchUpOrLoadMissingBlob(input, fetchedOnDemand, fetchCount);
    if ("watermark" in step) return step;
    rememberProjectionContent(input.spill, step.sha256, step.body.byteLength, step.body);
    input.prepared.bytes.set(step.sha256, step.body);
    input.prepared.sizes.set(step.sha256, step.body.byteLength);
  }
  throw new TaskEventStoreError("invalid_store", "basebackup projection catch-up did not finish");
}

async function catchUpOrLoadMissingBlob(
  input: {
    readonly client: PoolClient;
    readonly scope: PostgresEventStoreScope;
    readonly projectionPath: string;
    readonly eventStore: EventStreamPort;
    readonly blobStore?: ContentBlobStore;
  },
  fetchedOnDemand: Set<string>,
  fetchCount: number,
): Promise<ReturnType<typeof catchUpProjectionRound> | { readonly sha256: string; readonly body: Uint8Array }> {
  try {
    return catchUpProjectionRound(input.projectionPath, input.eventStore, SQLITE_IMPORT_BATCH_SIZE);
  } catch (error) {
    if (!(error instanceof ProjectionContentBlobError) || error.code !== "content_blob_missing") throw error;
    if (fetchedOnDemand.has(error.blobSha256) || fetchCount === SQLITE_IMPORT_BATCH_SIZE) throw error;
    fetchedOnDemand.add(error.blobSha256);
    const loaded = await readPgContentBlob(input.client, input.scope, error.blobSha256, input.blobStore);
    if (loaded === null) throw error;
    return { sha256: error.blobSha256, body: loaded };
  }
}

function readPreparedBatch(
  reader: ReturnType<typeof openSqliteEventStore>,
  prepared: PreparedProjectionWindow | null,
  spill: ProjectionBlobSpill,
  cursor: string | null,
  maxItems: number,
): ReturnType<EventStreamPort["readBatch"]> {
  const start = cursor === null ? 0 : Number(cursor);
  if (!prepared || prepared.start !== start) {
    throw new TaskEventStoreError(
      "invalid_store",
      `basebackup projection requested revision ${start} before its content window was loaded`,
    );
  }
  if (maxItems < prepared.events.length) {
    throw new TaskEventStoreError("invalid_store", "basebackup projection batch exceeded the prefetched window");
  }
  const selected = prepared.events;
  const last = selected.at(-1)?.workspaceRevision ?? start;
  const blobFor = (sha256: string) => prepared.bytes.get(sha256) ?? readSpilledBlob(spill, sha256);
  const sizeFor = (sha256: string) => prepared.sizes.get(sha256) ?? readSpilledSize(spill, sha256);
  const prefetchContent: EventContentPrefetch = () => {
    const map = new Map<string, Uint8Array | null>();
    for (const sha256 of prepared.sizes.keys()) map.set(sha256, blobFor(sha256));
    return map;
  };
  registerBatchContentReader(prefetchContent, {
    prefetchBytes: (digests) => {
      const map = new Map<string, Uint8Array | null>();
      for (const sha256 of digests) map.set(sha256, blobFor(sha256));
      return map;
    },
    prefetchSizes: (digests) => {
      const map = new Map<string, number | null>();
      for (const sha256 of digests) map.set(sha256, sizeFor(sha256));
      return map;
    },
  });
  return {
    sourceRevision: reader.revision(),
    events: selected,
    cursor: selected.length > 0 ? String(last) : cursor,
    done: last >= reader.revision(),
    accessedItems: selected.length,
    prefetchContent,
  };
}

async function prefetchProjectionWindow(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  reader: ReturnType<typeof openSqliteEventStore>,
  spill: ProjectionBlobSpill,
  start: number,
  blobStore?: ContentBlobStore,
): Promise<PreparedProjectionWindow> {
  const events = reader.eventsAfter(start, SQLITE_IMPORT_BATCH_SIZE);
  const sizes = new Map<string, number>();
  for (const event of events) {
    for (const claim of contentClaims(event)) {
      sizes.set(claim.sha256, claim.size);
      rememberProjectionContent(spill, claim.sha256, claim.size);
    }
  }
  const { interpretedDigests } = partitionBatchContentClaims(events);
  const bytes = new Map(await readInterpretedBlobBytes(client, scope, interpretedDigests, sizes, blobStore));
  for (const [sha256, body] of bytes) rememberProjectionContent(spill, sha256, body.byteLength, body);
  return { start, events, bytes, sizes };
}

async function readInterpretedBlobBytes(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  digests: ReadonlySet<string>,
  sizes: ReadonlyMap<string, number>,
  blobStore?: ContentBlobStore,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const bytes = new Map<string, Uint8Array>();
  const hashes = [...digests];
  for (let offset = 0; offset < hashes.length; offset += INTERPRETED_BLOB_QUERY_BATCH_SIZE) {
    const slice = hashes.slice(offset, offset + INTERPRETED_BLOB_QUERY_BATCH_SIZE);
    const rows = (
      await client.query<{
        sha256: string;
        size: string | number;
        body: Buffer | null;
        storage_backend: string | null;
      }>(
        "SELECT sha256, body, size, storage_backend FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256 = ANY($3::text[])",
        [scope.tenantId, scope.projectId, slice],
      )
    ).rows;
    for (const row of rows) {
      const body = await resolvePgContentBlobRow(row, scope, blobStore);
      if (body.byteLength !== sizes.get(row.sha256)) {
        throw new TaskEventStoreError(
          "invalid_store",
          `basebackup interpreted blob ${row.sha256} does not match its event claim`,
        );
      }
      bytes.set(row.sha256, body);
    }
  }
  for (const sha256 of hashes) {
    if (!bytes.has(sha256)) {
      throw new TaskEventStoreError("invalid_store", `basebackup interpreted blob ${sha256} is missing`);
    }
  }
  return bytes;
}

function openProjectionBlobSpill(): ProjectionBlobSpill {
  const database = /* @gate-identity state-store/task.backup-postgres-sqlite */ new DatabaseSync(":memory:");
  try {
    /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec("PRAGMA temp_store=FILE");
    const setting = /* @gate-identity state-store/task.backup-postgres-sqlite */ database
      .prepare("PRAGMA temp_store")
      .get() as { readonly temp_store: number } | undefined;
    if (setting?.temp_store !== 1) {
      throw new TaskEventStoreError("invalid_store", "basebackup blob cache could not use a file-backed temp store");
    }
    /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec(
      "CREATE TEMP TABLE _pg_basebackup_blobs(sha256 TEXT PRIMARY KEY, body BLOB NOT NULL)",
    );
    /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec(
      "CREATE TEMP TABLE _pg_basebackup_sizes(sha256 TEXT PRIMARY KEY, byte_size INTEGER NOT NULL)",
    );
    return {
      database,
      insertBlob: /* @gate-identity state-store/task.backup-postgres-sqlite */ database.prepare(
        "INSERT OR IGNORE INTO _pg_basebackup_blobs(sha256, body) VALUES(?, ?)",
      ),
      insertSize: /* @gate-identity state-store/task.backup-postgres-sqlite */ database.prepare(
        "INSERT OR IGNORE INTO _pg_basebackup_sizes(sha256, byte_size) VALUES(?, ?)",
      ),
      selectBlob: /* @gate-identity state-store/task.backup-postgres-sqlite */ database.prepare(
        "SELECT body FROM _pg_basebackup_blobs WHERE sha256=?",
      ),
      selectSize: /* @gate-identity state-store/task.backup-postgres-sqlite */ database.prepare(
        "SELECT byte_size FROM _pg_basebackup_sizes WHERE sha256=?",
      ),
      selectBodyLength: /* @gate-identity state-store/task.backup-postgres-sqlite */ database.prepare(
        "SELECT length(body) AS byte_size FROM _pg_basebackup_blobs WHERE sha256=?",
      ),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

function rememberProjectionContent(
  spill: ProjectionBlobSpill,
  sha256: string,
  byteSize: number,
  body?: Uint8Array,
): void {
  if (body !== undefined) {
    /* @gate-identity state-store/task.backup-postgres-sqlite */ spill.insertBlob.run(sha256, body);
  }
  /* @gate-identity state-store/task.backup-postgres-sqlite */ spill.insertSize.run(sha256, byteSize);
}

function readSpilledBlob(spill: ProjectionBlobSpill, sha256: string): Uint8Array | null {
  const row = spill.selectBlob.get(sha256) as { readonly body: Uint8Array } | undefined;
  return row?.body ?? null;
}

function readSpilledSize(spill: ProjectionBlobSpill, sha256: string): number | null {
  const sized = spill.selectSize.get(sha256) as { readonly byte_size: number | bigint } | undefined;
  if (sized) return Number(sized.byte_size);
  const lengthRow = spill.selectBodyLength.get(sha256) as { readonly byte_size: number | bigint | null } | undefined;
  return lengthRow?.byte_size === undefined || lengthRow.byte_size === null ? null : Number(lengthRow.byte_size);
}

async function readPgContentBlob(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  sha256: string,
  blobStore?: ContentBlobStore,
): Promise<Uint8Array | null> {
  return readPgContentBlobDual(client, scope, sha256, blobStore);
}

function sealSqliteDatabase(databasePath: string, stamp?: ReplicationStamp): void {
  const database = /* @gate-identity state-store/task.backup-postgres-sqlite */ new DatabaseSync(
    sqliteDatabasePath(databasePath),
  );
  try {
    if (stamp) {
      /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec("BEGIN IMMEDIATE");
      /* @gate-identity state-store/task.backup-postgres-sqlite */ database
        .prepare("UPDATE replication_state SET history=?,sequence=? WHERE singleton=1")
        .run(stamp.history, stamp.sequence);
      /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec("DELETE FROM replication_log");
      /* @gate-identity state-store/task.backup-postgres-sqlite */ database
        .prepare("INSERT INTO replication_log(sequence,revision,outcome_op_id,writer_json) VALUES(?,?,NULL,?)")
        .run(stamp.sequence, stamp.revision, stamp.writerJson);
      /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec("COMMIT");
    }
    /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec(
      "PRAGMA synchronous=FULL; PRAGMA wal_checkpoint(TRUNCATE)",
    );
    /* @gate-identity state-store/task.backup-postgres-sqlite */ database.exec("PRAGMA journal_mode=DELETE");
  } finally {
    database.close();
  }
  syncFile(databasePath);
  rejectSqliteSidecars(databasePath);
}

function rejectSqliteSidecars(databasePath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${databasePath}${suffix}`;
    if (existsSync(sidecar)) {
      throw new TaskEventStoreError("invalid_store", `SQLite sidecar remained after checkpoint: ${sidecar}`);
    }
  }
}
