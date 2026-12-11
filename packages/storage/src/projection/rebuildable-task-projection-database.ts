import { randomUUID } from "node:crypto";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { resolveHarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import path from "node:path";
import {
  ensureRuntimeMemberIndex,
  ensureRuntimeMemberIndexColumns,
  installRuntimeMemberIndexDdl,
} from "./runtime-member-index.ts";
import { DatabaseSync } from "node:sqlite";
import {
  legacyProjectionPathFor,
  listProjectionCacheCandidates,
  parseVersionedProjectionFilename,
  sqliteDatabasePath,
  sqliteProjectionFilename,
} from "../store/sqlite-ledger-layout.ts";
import { syncFile } from "../durable-file.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import {
  localEventFileSystem,
  localLedgerBackupFileSystem,
  localRuntimeStateFileSystem,
} from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { beginBulkRebuild, endBulkRebuild, flushBulkRebuildDerivedTables } from "./bulk-rebuild-state.ts";
import {
  EVENT_INDEX_INSERT_SQL,
  EVENT_INDEX_TABLE_SQL,
  eventIndexInsertParams,
  extractEventIndexRow,
  type BatchEventsByRevisionsReader,
} from "./rebuildable-task-projection-sql.ts";
import {
  createDecisionProjectionTables,
  DECISION_APPLIES_MODULE_BACKFILL_AND_TRIGGERS_SQL,
} from "./decision-event-projection.ts";
import { refreshDecisionListReview } from "./decision-projection-reducer.ts";
import {
  backfillEventSummaryReadIndex,
  ensureEventSummaryReadIndexColumns,
  EVENT_SUMMARY_READ_INDEX_TRIGGERS_SQL,
} from "./event-summary-read-index.ts";
import {
  ARTIFACT_TIMELINE_BASE_TABLES_SQL,
  ARTIFACT_TIMELINE_INDEX_AND_TRIGGERS_SQL,
  ARTIFACT_TIMELINE_TABLES_SQL,
  ensureArtifactTimelineBackfill,
} from "./artifact-timeline-projection.ts";
import { createFactProjectionTables, FACT_DEFERRED_INDEXES } from "./fact-event-projection.ts";
import { createRelationGraphProjectionTables } from "./relation-graph-projection.ts";
import {
  createRelationFreshnessMaintenance,
  ensureRelationFreshnessColumns,
  recomputeAllRelationFreshness,
} from "./relation-freshness-maintenance.ts";
import { ensureRelationCycleAudit } from "./relation-cycle-audit-projection.ts";
import { initializeTerminalMaterialization } from "./rebuildable-task-projection-write-model.ts";
import { taskProjectionSchemaVersion } from "./projection-schema.ts";
import { createTaskRelationProjectionTable } from "./task-query-projection.ts";
import {
  EVENT_INDEX_DEFERRED_INDEXES,
  EXECUTION_SUBMISSION_COMMIT_SQL,
  ensureLeaseTaskActiveColumn,
  REPOSITORY_READ_BASE_TABLES_SQL,
  REPOSITORY_READ_DEFERRED_INDEXES,
  REPOSITORY_READ_TABLES_SQL,
  TASK_INDEX_BASE_TABLES_SQL,
  TASK_INDEX_DEFERRED_INDEXES,
  TASK_INDEX_TABLES_SQL,
  TASK_SNAPSHOT_METADATA_INDEXES_V42,
} from "./projection-tables.ts";
import { ensureWorkspaceTaskCensus } from "./workspace-task-census.ts";
import { catchUpDispatchLifecycle } from "./dispatch-lifecycle-projection.ts";
import { catchUpInbox, ensureInboxModel } from "./inbox-projection.ts";
import { catchUpPeerRequests, ensurePeerRequestModel } from "./inbox-projection.ts";
import { catchUpKbDocuments, ensureKbDocumentModel } from "./kb-document-projection.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import {
  clearConnectionStatements,
  closeProjectionConnection,
  markProjectionSqlProgress,
  prepareQuery,
  queryRows,
  resolveContentBlobReader,
  runSql,
  transaction,
} from "./rebuildable-task-projection-sql.ts";
export type { ProjectionPage, TaskProjectionListQuery, TaskRelationQuery } from "./task-query-projection.ts";
export type { TaskProjection } from "@harness-anything/kernel";

// Projection database ownership, lifetime, initialization, and schema checks.
interface ProjectionDatabaseOwner {
  readonly use: <A>(
    operation: (db: DatabaseSync) => A,
    onValidationProgress?: ProjectionProgress,
    readBlob?: EventStreamPort["readContentBlob"],
  ) => A;
  readonly adopt: (db: DatabaseSync) => void;
  readonly close: () => void;
}

export class ProjectionIdentityMismatchError extends Error {
  constructor() {
    super("projection cache ledger identity mismatch; run daemon projection rebuild");
    this.name = "ProjectionIdentityMismatchError";
  }
}

export class ProjectionSchemaMismatchError extends Error {
  readonly code = "kernel_schema_mismatch";
  readonly observed: number;

  constructor(observed: number, projectionPath: string) {
    super(
      `kernel projection schema ${observed} does not match supported schema ${taskProjectionSchemaVersion}; ` +
        (observed > taskProjectionSchemaVersion
          ? `run a daemon build that understands ${projectionPath}`
          : "the cache can only be rebuilt from a continuous canonical event stream"),
    );
    this.name = "ProjectionSchemaMismatchError";
    this.observed = observed;
  }
}

export class ProjectionEventStreamIncompleteError extends Error {
  readonly code = "invalid_store";
  readonly cacheWatermark: number;
  readonly cacheScannedRevision: number;
  readonly eventStreamHead: number | null;
  readonly missingRange: { readonly from: number; readonly to: number };

  constructor(
    cacheWatermark: number,
    cacheScannedRevision: number,
    eventStreamHead: number | null,
    missingRange: { readonly from: number; readonly to: number },
  ) {
    super(
      `projection cache through revision ${Math.max(cacheWatermark, cacheScannedRevision)} cannot be discarded: ` +
        `event stream head is ${eventStreamHead ?? "null"} and revisions ` +
        `${missingRange.from}-${missingRange.to} are not continuously readable; cache retained`,
    );
    this.name = "ProjectionEventStreamIncompleteError";
    this.cacheWatermark = cacheWatermark;
    this.cacheScannedRevision = cacheScannedRevision;
    this.eventStreamHead = eventStreamHead;
    this.missingRange = missingRange;
  }
}
const projectionDatabaseOwners = new WeakMap<EventStreamPort["readHead"], Map<string, ProjectionDatabaseOwner>>();
const projectionClosers = new Map<string, Set<() => void>>();
const projectionBusyTimeoutMs = storageReadPolicy.defaultValue.deadlines.projectionBusy;
const RETRYABLE_WINDOWS_REMOVE_CODES = new Set(["EPERM", "EBUSY"]);
const FICLONE_FALLBACK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL", "EPERM", "EACCES"]);
const MINIMUM_IN_PLACE_UPGRADE_SCHEMA_VERSION = 38;
const DEFAULT_RETAINED_PROJECTION_GENERATIONS = 2;
const windowsRemoveSleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const runtimeBindingBatchSize = 256;
const runtimeBindingMaintenanceKey = "runtime-session-task-binding-v1";
const runtimeSessionExecutionNodeMaintenanceKey = "runtime-session-execution-node-v1";
type ProjectionProgress = (progress: { readonly applied: number; readonly total: number }) => void;
let queryOnlySession: {
  readonly rawProjectionPath: string;
  readonly projectionPath: string;
  readonly registryKey: string;
  readonly readHead: EventStreamPort["readHead"];
  readonly db: DatabaseSync;
} | null = null;

// A query-only session keeps one read-only connection per projection file across sessions. The
// daemon answers every repository read with one session, so the per-session open (SQLite parses
// the whole schema on a fresh connection's first statements) is per-request work on the host
// thread that produces nothing. Session boundaries still take their own BEGIN/COMMIT, so each
// synchronous read keeps its completed-cut snapshot, and the fingerprint check reopens when a
// rebuild replaces the file rather than reading the detached old inode.
interface QueryOnlyConnection {
  db: DatabaseSync | null;
  fingerprint: string | null;
  unregister: () => void;
}
const queryOnlyConnections = new Map<string, QueryOnlyConnection>();
const readOnlyLedgerConnections = new Map<string, QueryOnlyConnection>();
const projectionLedgerClosers = new Map<string, Set<() => void>>();
let queryOnlyProjectionOpens = 0;

/** Test seam: how many query-only read connections this process has opened, to pin connection reuse. */
export function countQueryOnlyProjectionOpens(): number {
  return queryOnlyProjectionOpens;
}

function closeQueryOnlyConnection(connection: QueryOnlyConnection): void {
  connection.unregister();
  if (connection.db !== null) closeProjectionConnection(connection.db);
  connection.db = null;
  connection.fingerprint = null;
}

function projectionRegistryKey(resolvedProjectionPath: string): string {
  return process.platform === "win32" ? resolvedProjectionPath.toLowerCase() : resolvedProjectionPath;
}

function closeReadOnlyLedgerForProjection(projectionKey: string): void {
  const closers = projectionLedgerClosers.get(projectionKey);
  if (closers === undefined || closers.size === 0) return;
  for (const close of [...closers]) close();
  closers.clear();
}

/**
 * Resolve a cached, read-only `ledger.sqlite` batch event reader for query-only projection sessions
 * (works for standard workspaces, custom localRoot layouts, and edge replica generations).
 * Reuses one read-only connection per ledger path and closes automatically with the projection.
 */
export function resolveLedgerEventReader(projectionPath: string, rootDir?: string): BatchEventsByRevisionsReader {
  const localRoots: string[] = [];
  const addLocalRoot = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (!localRoots.includes(resolved)) localRoots.push(resolved);
  };
  if (projectionPath) addLocalRoot(path.resolve(path.dirname(projectionPath), ".."));
  if (rootDir) addLocalRoot(resolveHarnessLayout(rootDir).localRoot);
  const ledgerCandidates = localRoots.flatMap((localRoot) =>
    ["3", "2", "1"].map((generation) => path.join(localRoot, "store", "generations", generation, "ledger.sqlite")),
  );
  const projectionKey = projectionPath ? projectionRegistryKey(canonicalProjectionPath(projectionPath)) : "";
  const openCachedLedger = (ledgerPath: string): DatabaseSync | null => {
    if (!localRuntimeStateFileSystem.exists(ledgerPath)) return null;
    const canonicalLedger = canonicalProjectionPath(ledgerPath),
      ledgerKey = projectionRegistryKey(canonicalLedger);
    let connection = readOnlyLedgerConnections.get(ledgerKey);
    if (connection === undefined) {
      connection = { db: null, fingerprint: null, unregister: () => undefined };
      readOnlyLedgerConnections.set(ledgerKey, connection);
    }
    const currentFingerprint = projectionFileFingerprint(canonicalLedger);
    if (connection.db !== null && connection.fingerprint !== currentFingerprint) closeQueryOnlyConnection(connection);
    if (connection.db === null) {
      const db =
        /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
          sqliteDatabasePath(canonicalLedger),
          { readOnly: true },
        );
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec(`PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA query_only = ON`);
      connection.db = db;
      connection.fingerprint = currentFingerprint;
      const close = () => closeQueryOnlyConnection(connection!);
      const registeredClosers = projectionClosers.get(ledgerKey) ?? new Set<() => void>();
      registeredClosers.add(close);
      projectionClosers.set(ledgerKey, registeredClosers);
      if (projectionKey) {
        const bound = projectionLedgerClosers.get(projectionKey) ?? new Set<() => void>();
        bound.add(close);
        projectionLedgerClosers.set(projectionKey, bound);
      }
    }
    return connection.db;
  };
  return (revisions) => {
    const result = new Map<number, PersistedCanonicalEventV1>();
    if (revisions.length === 0) return result;
    const unique = [...new Set(revisions)];
    for (const candidate of ledgerCandidates) {
      const db = openCachedLedger(candidate);
      if (db === null) continue;
      const rows =
        unique.length === 1
          ? (prepareQuery(db, "SELECT revision, event_json FROM event WHERE revision = ?").all(unique[0]!) as {
              readonly revision: number;
              readonly event_json: string;
            }[])
          : (prepareQuery(
              db,
              "SELECT revision, event_json FROM event WHERE revision IN (SELECT value FROM json_each(?))",
            ).all(JSON.stringify(unique)) as {
              readonly revision: number;
              readonly event_json: string;
            }[]);
      for (const row of rows)
        result.set(Number(row.revision), JSON.parse(String(row.event_json)) as PersistedCanonicalEventV1);
      if (result.size === unique.length) return result;
    }
    return result;
  };
}

/** Release the cached query connection when its reader owner leaves the repository. */
export function closeQueryOnlyReader(projectionPath: string): void {
  const canonicalPath = canonicalProjectionPath(projectionPath);
  const targets = [canonicalPath];
  const legacyPath = legacyProjectionPathFor(canonicalPath);
  if (legacyPath && legacyPath !== canonicalPath) targets.push(canonicalProjectionPath(legacyPath));
  for (const target of targets) {
    const key = projectionRegistryKey(target),
      connection = queryOnlyConnections.get(key);
    closeReadOnlyLedgerForProjection(key);
    if (!connection) continue;
    queryOnlyConnections.delete(key);
    // A nested reader borrows the outer transaction. Retire the cache entry now, but let
    // that transaction's finally release its connection after every borrower has returned.
    if (queryOnlySession?.db !== connection.db) closeQueryOnlyConnection(connection);
  }
}

/** Test fixtures can close all projection databases before removing a temporary repository. */
export function closeTaskProjectionsUnder(rootDir: string): void {
  const normalizedRoot = projectionRegistryKey(canonicalProjectionPath(rootDir)),
    prefix = `${normalizedRoot}${path.sep}`;
  for (const projectionKey of [...projectionLedgerClosers.keys()]) {
    if (projectionKey !== normalizedRoot && !projectionKey.startsWith(prefix)) continue;
    closeReadOnlyLedgerForProjection(projectionKey);
  }
  for (const projectionKey of [...projectionClosers.keys()]) {
    if (projectionKey !== normalizedRoot && !projectionKey.startsWith(prefix)) continue;
    closeProjectionHandlesAt(projectionKey);
  }
}

/**
 * Callers that only inspect a projection (the generation-3 open preflight) must not leave a cached
 * read-only handle behind: the projection module's own teardown assumes the readers it finds were
 * opened by projection sessions, and a stale foreign handle keeps dead -shm/-wal state alive
 * across cache replacement.
 */
export function closeQueryOnlyProjectionConnection(projectionPath: string): void {
  closeProjectionHandlesAt(canonicalProjectionPath(projectionPath));
}

// Owners are keyed by readHead identity, so one projection file can be open under several owners
// at once. Deleting it while any handle is still open is invisible on POSIX -- unlink detaches the
// name and the open handles keep working -- and EPERM on Windows, so a discard has to close every
// handle on the path rather than only the caller's. Each owner reopens on its next use.
function closeProjectionHandlesAt(projectionPath: string): void {
  const resolvedProjectionPath = projectionRegistryKey(projectionPath),
    closers = projectionClosers.get(resolvedProjectionPath);
  if (closers === undefined) return;
  for (const close of [...closers]) close();
  closers.clear();
  projectionClosers.delete(resolvedProjectionPath);
}

export function withDatabase<A>(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  use: (db: DatabaseSync) => A,
  onValidationProgress?: ProjectionProgress,
  readBlob?: EventStreamPort["readContentBlob"],
): A {
  if (
    queryOnlySession !== null &&
    queryOnlySession.readHead === readHead &&
    (queryOnlySession.rawProjectionPath === projectionPath ||
      queryOnlySession.projectionPath === projectionPath ||
      queryOnlySession.registryKey === projectionRegistryKey(canonicalProjectionPath(projectionPath)))
  )
    return use(queryOnlySession.db);
  return projectionDatabaseOwner(projectionPath, readHead).use(use, onValidationProgress, readBlob);
}

function probeProjectionSchemaVersionReadOnly(candidatePath: string): number | null {
  const size = localRuntimeStateFileSystem.fileSize(candidatePath);
  if (size === null || size === 0) return null;
  let db: DatabaseSync | null = null;
  try {
    db =
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
        sqliteDatabasePath(candidatePath),
        { readOnly: true },
      );
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(`PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA query_only = ON`);
    return projectionSchemaVersion(db);
  } catch (error) {
    consumeKnownError(error);
    return null;
  } finally {
    if (db !== null) closeProjectionConnection(db);
  }
}

function checkpointProjectionSeedWal(seedPath: string): void {
  const walSize = localRuntimeStateFileSystem.fileSize(`${seedPath}-wal`);
  if (walSize === null || walSize === 0) return;
  let db: DatabaseSync | null = null;
  try {
    db =
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
        sqliteDatabasePath(seedPath),
      );
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(`PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA wal_checkpoint(TRUNCATE)`);
  } finally {
    if (db !== null) closeProjectionConnection(db);
  }
}

function cloneFileCowOrCopy(sourcePath: string, destinationPath: string): void {
  try {
    localLedgerBackupFileSystem.copy(sourcePath, destinationPath, {
      mode: localLedgerBackupFileSystem.cloneMode,
      errorOnExist: true,
    });
    return;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (!FICLONE_FALLBACK_CODES.has(code)) throw error;
    consumeKnownError(error);
  }
  localLedgerBackupFileSystem.copy(sourcePath, destinationPath, { errorOnExist: true });
}

/**
 * When opening a versioned projection (`cache/task.v<N>.sqlite`) that does not exist yet,
 * smoothly clone a compatible legacy `cache/task.sqlite` or previous `cache/task.v<N-1>.sqlite`
 * (closing all handles on the source and flushing any WAL first so Windows never hits EBUSY/EPERM).
 * The source cache is left intact so rolling back to the previous binary remains instant and lossless.
 */
export function seedVersionedProjectionIfNeeded(projectionPath: string): {
  readonly seeded: boolean;
  readonly sourcePath: string | null;
} {
  const targetVersion = parseVersionedProjectionFilename(path.basename(projectionPath));
  if (targetVersion !== taskProjectionSchemaVersion) return { seeded: false, sourcePath: null };
  if (localRuntimeStateFileSystem.exists(projectionPath)) return { seeded: false, sourcePath: null };
  const cacheDir = path.dirname(projectionPath),
    legacyPath = legacyProjectionPathFor(projectionPath),
    previousPath = targetVersion > 1 ? path.join(cacheDir, sqliteProjectionFilename(targetVersion - 1)) : null;
  const legacyVersion = legacyPath ? probeProjectionSchemaVersionReadOnly(legacyPath) : null;
  let seedPath: string | null = null;
  if (legacyPath && legacyVersion === taskProjectionSchemaVersion) {
    seedPath = legacyPath;
  } else if (previousPath) {
    const previousVersion = probeProjectionSchemaVersionReadOnly(previousPath);
    if (
      previousVersion !== null &&
      previousVersion >= MINIMUM_IN_PLACE_UPGRADE_SCHEMA_VERSION &&
      previousVersion <= taskProjectionSchemaVersion
    )
      seedPath = previousPath;
  }
  if (
    seedPath === null &&
    legacyPath &&
    legacyVersion !== null &&
    legacyVersion >= MINIMUM_IN_PLACE_UPGRADE_SCHEMA_VERSION &&
    legacyVersion < taskProjectionSchemaVersion
  )
    seedPath = legacyPath;
  if (seedPath === null) return { seeded: false, sourcePath: null };
  closeProjectionHandlesAt(canonicalProjectionPath(seedPath));
  checkpointProjectionSeedWal(seedPath);
  localRuntimeStateFileSystem.mkdirp(cacheDir);
  const tempPath = `${projectionPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    cloneFileCowOrCopy(seedPath, tempPath);
    syncFile(tempPath);
    if (!localRuntimeStateFileSystem.exists(projectionPath)) {
      localRuntimeStateFileSystem.rename(tempPath, projectionPath);
      localRuntimeStateFileSystem.syncDirectory(cacheDir);
      return { seeded: true, sourcePath: seedPath };
    }
    localRuntimeStateFileSystem.remove(tempPath);
    return { seeded: false, sourcePath: null };
  } catch (error) {
    localRuntimeStateFileSystem.remove(tempPath);
    throw error;
  }
}

/**
 * Retain at least `N` and `N-1` (plus any newer `> N` sibling left by a rolled-back upgrade and
 * legacy `task.sqlite`); safely prune only obsolete versioned caches `<= N - retainedGenerations`
 * that have no open handles.
 */
export function pruneObsoleteVersionedProjections(
  projectionPath: string,
  retainedGenerations: number = DEFAULT_RETAINED_PROJECTION_GENERATIONS,
): readonly string[] {
  const targetVersion = parseVersionedProjectionFilename(path.basename(projectionPath));
  if (targetVersion === null) return [];
  const effectiveRetention = Math.max(DEFAULT_RETAINED_PROJECTION_GENERATIONS, retainedGenerations),
    maxPrunableVersion = targetVersion - effectiveRetention;
  if (maxPrunableVersion < 1) return [];
  const removed: string[] = [];
  for (const candidate of listProjectionCacheCandidates(path.dirname(projectionPath))) {
    if (candidate.kind !== "versioned" || candidate.filenameVersion === null) continue;
    if (candidate.filenameVersion > maxPrunableVersion) continue;
    const registryKey = projectionRegistryKey(canonicalProjectionPath(candidate.path));
    if (projectionClosers.has(registryKey)) continue;
    try {
      for (const suffix of ["", "-wal", "-shm"]) localRuntimeStateFileSystem.remove(`${candidate.path}${suffix}`);
      removed.push(candidate.path);
    } catch (error) {
      if (RETRYABLE_WINDOWS_REMOVE_CODES.has(windowsRemoveErrorCode(error))) {
        consumeKnownError(error);
        continue;
      }
      throw error;
    }
  }
  return removed;
}

function resolveQueryOnlyProjectionPath(filePath: string): string {
  if (localRuntimeStateFileSystem.exists(filePath)) return filePath;
  if (parseVersionedProjectionFilename(path.basename(filePath)) === taskProjectionSchemaVersion) {
    const legacyPath = legacyProjectionPathFor(filePath);
    if (legacyPath && probeProjectionSchemaVersionReadOnly(legacyPath) === taskProjectionSchemaVersion)
      return legacyPath;
  }
  return filePath;
}

export function withQueryOnlyDatabaseSession<A>(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  use: (db: DatabaseSync) => A,
): A {
  const filePath = resolveQueryOnlyProjectionPath(canonicalProjectionPath(projectionPath)),
    resolvedProjectionPath = projectionRegistryKey(filePath);
  if (queryOnlySession !== null) {
    if (queryOnlySession.registryKey === resolvedProjectionPath) {
      const outer = queryOnlySession;
      queryOnlySession = { ...outer, rawProjectionPath: projectionPath, readHead };
      try {
        return use(outer.db);
      } finally {
        queryOnlySession = outer;
      }
    }
    throw new Error("a query-only projection session cannot open a different projection");
  }
  if (!localRuntimeStateFileSystem.exists(filePath)) throw new Error(`projection is unavailable at ${filePath}`);
  const connection = queryOnlyConnections.get(resolvedProjectionPath) ?? {
    db: null,
    fingerprint: null,
    unregister: () => undefined,
  };
  queryOnlyConnections.set(resolvedProjectionPath, connection);
  if (connection.db !== null && connection.fingerprint !== projectionFileFingerprint(filePath))
    closeQueryOnlyConnection(connection);
  if (connection.db === null) {
    connection.db =
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
        sqliteDatabasePath(filePath),
        {
          readOnly: true,
        },
      );
    connection.fingerprint = projectionFileFingerprint(filePath);
    queryOnlyProjectionOpens += 1;
    const registeredClosers = projectionClosers.get(resolvedProjectionPath) ?? new Set<() => void>();
    const close = () => closeQueryOnlyConnection(connection);
    registeredClosers.add(close);
    projectionClosers.set(resolvedProjectionPath, registeredClosers);
    connection.unregister = () => {
      registeredClosers.delete(close);
      if (registeredClosers.size === 0) projectionClosers.delete(resolvedProjectionPath);
      connection.unregister = () => undefined;
    };
  }
  const db = connection.db;
  queryOnlySession = {
    rawProjectionPath: projectionPath,
    projectionPath: filePath,
    registryKey: resolvedProjectionPath,
    readHead,
    db,
  };
  try {
    // The pragmas ride along with BEGIN on one exec: both are idempotent per connection, and the
    // session keeps exactly one governed statement for its transaction boundary.
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(`PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA query_only = ON; BEGIN`);
  } catch (error) {
    queryOnlySession = null;
    // Opening/schema failures can happen before BEGIN establishes a transaction; a connection
    // that cannot start its session is dropped so the next session reopens from the file.
    closeQueryOnlyConnection(connection);
    throw error;
  }
  try {
    const value = use(db);
    if (value !== null && typeof value === "object" && "then" in value)
      throw new Error("projection reader sessions must complete synchronously inside one SQLite transaction");
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      consumeKnownError(rollbackError);
    }
    throw error;
  } finally {
    queryOnlySession = null;
    if (queryOnlyConnections.get(resolvedProjectionPath) !== connection) closeQueryOnlyConnection(connection);
  }
}

function windowsRemoveErrorCode(error: unknown): string {
  if (process.platform !== "win32" || typeof error !== "object" || error === null || !("code" in error)) return "";
  return String((error as { readonly code?: unknown }).code);
}

export function discardDatabase(
  projectionPath: string,
  eventStore: EventStreamPort,
  reason: "schema_mismatch" | "explicit_rebuild" | "event_shape_migration",
  onContinuityProgress?: (progress: { readonly applied: number; readonly total: number }) => void,
): void {
  if (!localRuntimeStateFileSystem.exists(projectionPath)) return;
  const coverage = readProjectionCoverage(projectionPath, eventStore.readHead);
  assertEventStreamContinuity(eventStore, coverage, onContinuityProgress);
  closeProjectionHandlesAt(canonicalProjectionPath(projectionPath));
  console.error(
    JSON.stringify({
      event: "projection_discard_started",
      reason,
      projectionPath,
      ...coverage,
      supportedSchemaVersion: taskProjectionSchemaVersion,
      eventStreamHead: eventStore.readHead()?.revision ?? null,
    }),
  );
  const canonicalPath = canonicalProjectionPath(projectionPath),
    deadline = Date.now() + storageReadPolicy.defaultValue.deadlines.openBusy,
    retryDelayMs = storageReadPolicy.defaultValue.backoff.openBusy;
  let removeError: unknown;
  for (;;) {
    removeError = (() => {
      try {
        localRuntimeStateFileSystem.remove(projectionPath);
        return null;
      } catch (error) {
        return error;
      }
    })();
    if (removeError === null) return;
    if (!RETRYABLE_WINDOWS_REMOVE_CODES.has(windowsRemoveErrorCode(removeError)) || Date.now() >= deadline)
      throw removeError;
    closeProjectionHandlesAt(canonicalPath);
    Atomics.wait(windowsRemoveSleepBuffer, 0, 0, retryDelayMs);
  }
}
// close() shares discard()'s invariant: callers close a projection so they can remove its file, and
// a handle held by any other owner blocks that on Windows. Closing only the caller's owner made
// `projection.close(); rm(projection.path)` -- the documented teardown -- fail there.
export function closeDatabase(projectionPath: string, readHead: EventStreamPort["readHead"]): void {
  const owners = projectionDatabaseOwners.get(readHead);
  const canonicalPath = canonicalProjectionPath(projectionPath);
  closeReadOnlyLedgerForProjection(projectionRegistryKey(canonicalPath));
  closeProjectionHandlesAt(canonicalPath);
  owners?.delete(projectionPath);
}

function projectionDatabaseOwner(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
): ProjectionDatabaseOwner {
  let owners = projectionDatabaseOwners.get(readHead);
  if (owners === undefined) {
    owners = new Map();
    projectionDatabaseOwners.set(readHead, owners);
  }
  const known = owners.get(projectionPath);
  if (known !== undefined) return known;
  const resolvedProjectionPath = projectionRegistryKey(canonicalProjectionPath(projectionPath));
  let db: DatabaseSync | null = null,
    fingerprint: string | null = null,
    schemaChecked = false,
    useDepth = 0;
  let unregister = (): void => undefined;
  const register = (): void => {
    if (projectionClosers.get(resolvedProjectionPath)?.has(close)) return;
    const registeredClosers = projectionClosers.get(resolvedProjectionPath) ?? new Set<() => void>();
    registeredClosers.add(close);
    projectionClosers.set(resolvedProjectionPath, registeredClosers);
    unregister = () => {
      registeredClosers.delete(close);
      if (registeredClosers.size === 0) projectionClosers.delete(resolvedProjectionPath);
      unregister = () => undefined;
    };
  };
  const close = () => {
    if (db !== null) closeProjectionConnection(db);
    db = null;
    fingerprint = null;
    unregister();
  };
  const open = () => {
    register();
    localRuntimeStateFileSystem.mkdirp(path.dirname(projectionPath));
    seedVersionedProjectionIfNeeded(projectionPath);
    db = openDatabase(projectionPath);
    configureDatabase(db);
    fingerprint = projectionFileFingerprint(projectionPath);
  };
  const initialize = (onValidationProgress?: ProjectionProgress, readBlob?: EventStreamPort["readContentBlob"]) => {
    try {
      open();
      const observed = projectionSchemaVersion(db!);
      if (
        observed !== null &&
        observed !== taskProjectionSchemaVersion &&
        !upgradeProjectionSchemaInPlace(
          db!,
          observed,
          readHead(),
          onValidationProgress,
          readBlob ?? resolveContentBlobReader(projectionPath),
        )
      ) {
        throw new ProjectionSchemaMismatchError(observed, projectionPath);
      }
      if (!schemaChecked || observed === null)
        createTables(
          db!,
          onValidationProgress,
          resolveLedgerEventReader(projectionPath),
          readBlob ?? resolveContentBlobReader(projectionPath),
        );
      schemaChecked = true;
      pruneObsoleteVersionedProjections(projectionPath);
    } catch (error) {
      close();
      throw error;
    }
  };
  const use = <A>(
    operation: (database: DatabaseSync) => A,
    onValidationProgress?: ProjectionProgress,
    readBlob?: EventStreamPort["readContentBlob"],
  ): A => {
    // A query operation can call back into this same owner while its own `operation` is still
    // running (an event-shape migration's rewrite reads the scratch projection it is replaying
    // into, mid-round). useDepth makes that reentrant, so a nested call reuses the still-open
    // connection instead of initializing a second owner.
    if (useDepth === 0) {
      if (db !== null && fingerprint !== projectionFileFingerprint(projectionPath)) close();
      if (db === null) initialize(onValidationProgress, readBlob);
    }
    // initialize() verified the schema version of this file identity; only a replaced file
    // (a changed fingerprint) can carry another one, and that reopens and verifies again.
    useDepth += 1;
    let succeeded = false;
    try {
      assertLedgerIdentity(db!, readHead());
      const value = operation(db!);
      succeeded = true;
      return value;
    } finally {
      useDepth -= 1;
      if (!succeeded && useDepth === 0) close();
    }
  };
  const adopt = (database: DatabaseSync) => {
    close();
    register();
    db = database;
    fingerprint = projectionFileFingerprint(projectionPath);
    schemaChecked = true;
  };
  const owner = { use, adopt, close };
  owners.set(projectionPath, owner);
  return owner;
}

const stripDocumentBodyBatchSize = 2000;
const scalarizeEventIndexBatchSize = 2000;

/** Upgrade previous caches in place without discarding and replaying the full event stream. */
function upgradeProjectionSchemaInPlace(
  db: DatabaseSync,
  observed: number,
  head: ReturnType<EventStreamPort["readHead"]>,
  onValidationProgress?: ProjectionProgress,
  readBlob?: EventStreamPort["readContentBlob"],
): boolean {
  const needsBulkCache = observed <= 40;
  if (needsBulkCache) {
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec("PRAGMA cache_size = -262144; PRAGMA temp_store = MEMORY;");
  }
  try {
    let current = observed;
    if (current === 38) {
      if (!expandDecisionListColumns(db, head, readBlob)) return false;
      current = projectionSchemaVersion(db) ?? current;
    }
    if (current === 39) {
      if (!stripInlineDocumentBodies(db, head, onValidationProgress)) return false;
      current = projectionSchemaVersion(db) ?? current;
    }
    if (current === 40) {
      if (!scalarizeEventIndex(db, head, onValidationProgress)) return false;
      current = projectionSchemaVersion(db) ?? current;
    }
    if (current === 41) {
      if (!installTaskReadExpressionIndexes(db, head, onValidationProgress)) return false;
      current = projectionSchemaVersion(db) ?? current;
    }
    return current === taskProjectionSchemaVersion;
  } finally {
    if (needsBulkCache) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec("PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;");
    }
  }
}

/** Upgrade schema 38 to 39 at its existing cut. A full replay does work proportional to the ledger. */
function expandDecisionListColumns(
  db: DatabaseSync,
  head: ReturnType<EventStreamPort["readHead"]>,
  readBlob?: EventStreamPort["readContentBlob"],
): boolean {
  return transaction(db, () => {
    const version = projectionSchemaVersion(db);
    if (version !== null && version >= 39) return true;
    const columns = new Set(queryRows<{ name: string }>(db, "PRAGMA table_info(decision)").map(({ name }) => name));
    if (!columns.has("decision_sort_key")) return false;
    assertLedgerIdentity(db, head);
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(DOCUMENT_HISTORY_TABLE_SQL);
    createRelationGraphProjectionTables(db);
    if (!columns.has("list_options_json"))
      runSql(
        db,
        `ALTER TABLE decision ADD COLUMN list_options_json TEXT NOT NULL DEFAULT '{"chosen":[],"rejected":[]}'`,
      );
    if (!columns.has("review_summary_json")) runSql(db, "ALTER TABLE decision ADD COLUMN review_summary_json TEXT");
    for (const { decision_id: id } of queryRows<{ readonly decision_id: string }>(
      db,
      "SELECT decision_id FROM decision",
    ))
      refreshDecisionListReview(db, id, readBlob);
    runSql(db, "UPDATE projection_meta SET schema_version=? WHERE singleton=1", 39);
    return true;
  });
}

function hasTableColumns(db: DatabaseSync, table: string, required: readonly string[]): boolean {
  const columns = new Set(
    queryRows<{ readonly name: string }>(db, `PRAGMA table_xinfo(${table})`).map(({ name }) => name),
  );
  return required.every((name) => columns.has(name));
}

/**
 * Upgrade schema 39 to 40 in place by stripping inline `body` from `document` and `document_history`
 * in bounded batches while preserving all metadata columns and `blobSha256`.
 */
function stripInlineDocumentBodies(
  db: DatabaseSync,
  head: ReturnType<EventStreamPort["readHead"]>,
  onValidationProgress?: ProjectionProgress,
): boolean {
  return transaction(db, () => {
    const version = projectionSchemaVersion(db);
    if (version !== null && version >= 40) return true;
    if (
      !hasTableColumns(db, "decision", ["decision_sort_key", "list_options_json", "review_summary_json"]) ||
      !hasTableColumns(db, "lease_cas", ["execution_id"]) ||
      !hasTableColumns(db, "task_snapshot", ["package_disposition"]) ||
      !hasTableColumns(db, "document", ["path", "workspace_revision", "value_json"]) ||
      !hasTableColumns(db, "document_history", ["path", "workspace_revision", "value_json"])
    )
      return false;
    assertLedgerIdentity(db, head);
    const updateTrigger = queryRows<{ readonly sql: string }>(
      db,
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='document_artifact_update'",
    )[0]?.sql;
    if (updateTrigger) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec("DROP TRIGGER IF EXISTS document_artifact_update");
      markProjectionSqlProgress();
    }
    const documentCount = Number(queryRows(db, "SELECT COUNT(*) AS count FROM document")[0]?.count ?? 0);
    const historyCount = Number(queryRows(db, "SELECT COUNT(*) AS count FROM document_history")[0]?.count ?? 0);
    const total = documentCount + historyCount;
    let applied = 0;
    for (const table of ["document", "document_history"] as const) {
      let cursor = 0;
      for (;;) {
        const window = queryRows<{ readonly last_rowid: number | null; readonly batch_count: number }>(
          db,
          `SELECT MAX(rowid) AS last_rowid, COUNT(*) AS batch_count FROM (SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?)`,
          cursor,
          stripDocumentBodyBatchSize,
        )[0];
        if (!window || Number(window.batch_count) === 0 || window.last_rowid === null) break;
        const nextCursor = Number(window.last_rowid);
        runSql(
          db,
          `UPDATE ${table} SET value_json = json_remove(value_json, '$.body') WHERE rowid > ? AND rowid <= ? AND json_type(value_json, '$.body') IS NOT NULL`,
          cursor,
          nextCursor,
        );
        cursor = nextCursor;
        applied += Number(window.batch_count);
        if (total > 0) onValidationProgress?.({ applied: Math.min(applied, total), total });
      }
    }
    if (updateTrigger) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec(updateTrigger);
      markProjectionSqlProgress();
    }
    runSql(db, "UPDATE projection_meta SET schema_version=? WHERE singleton=1", 40);
    return true;
  });
}

/**
 * Upgrade schema 40 to 41 in place by scalarizing `event_index` into explicit indexed columns,
 * dropping redundant `event_json` and all `json_extract(event_json, ...)` expression indexes, and
 * rebuilding scalar indexes and triggers in bounded batches without full event replay.
 */
function scalarizeEventIndex(
  db: DatabaseSync,
  head: ReturnType<EventStreamPort["readHead"]>,
  onValidationProgress?: ProjectionProgress,
): boolean {
  const upgraded = transaction(db, () => {
    const version = projectionSchemaVersion(db);
    if (version !== null && version >= 41) return true;
    if (
      !hasTableColumns(db, "decision", ["decision_sort_key", "list_options_json", "review_summary_json"]) ||
      !hasTableColumns(db, "lease_cas", ["execution_id"]) ||
      !hasTableColumns(db, "task_snapshot", ["package_disposition"]) ||
      !hasTableColumns(db, "document", ["path", "workspace_revision", "value_json"]) ||
      !hasTableColumns(db, "document_history", ["path", "workspace_revision", "value_json"])
    )
      return false;
    const hasLegacyEventJson = hasTableColumns(db, "event_index", [
      "op_id",
      "workspace_revision",
      "task_id",
      "event_json",
    ]);
    if (!hasLegacyEventJson) {
      if (
        !hasTableColumns(db, "event_index", [
          "op_id",
          "workspace_revision",
          "task_id",
          "event_schema",
          "event_type",
          "dispatch_activity_ms",
        ])
      )
        return false;
      assertLedgerIdentity(db, head);
      runSql(db, "UPDATE projection_meta SET schema_version=? WHERE singleton=1", 41);
      return true;
    }
    assertLedgerIdentity(db, head);
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(`
      DROP TRIGGER IF EXISTS document_artifact_insert;
      DROP TRIGGER IF EXISTS document_artifact_update;
      DROP TRIGGER IF EXISTS document_artifact_delete;
      DROP TRIGGER IF EXISTS event_summary_read_index_insert;
      DROP TRIGGER IF EXISTS event_summary_read_index_update;
      DROP TRIGGER IF EXISTS event_summary_read_index_insert_v2;
      DROP TRIGGER IF EXISTS event_summary_read_index_update_v2;
      DROP TRIGGER IF EXISTS runtime_dispatch_presence_0;
      DROP TRIGGER IF EXISTS runtime_dispatch_presence_1;
      DROP TRIGGER IF EXISTS runtime_dispatch_key_0;
      DROP TRIGGER IF EXISTS runtime_dispatch_key_1;
      DROP TRIGGER IF EXISTS runtime_dispatch_session_present;
      DROP TRIGGER IF EXISTS runtime_dispatch_session_absent;
    `);
    markProjectionSqlProgress();
    const existingIndexes = queryRows<{ readonly name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='event_index' AND sql IS NOT NULL",
    );
    for (const { name } of existingIndexes) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec(`DROP INDEX IF EXISTS "${name.replaceAll('"', '""')}"`);
      markProjectionSqlProgress();
    }
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(
      `DROP TABLE IF EXISTS event_index_v40_legacy; ALTER TABLE event_index RENAME TO event_index_v40_legacy; ${EVENT_INDEX_TABLE_SQL};`,
    );
    markProjectionSqlProgress();
    const runtimeSessions = new Set(
      queryRows<{ readonly runtime_session_id: string }>(db, "SELECT runtime_session_id FROM runtime_session").map(
        ({ runtime_session_id }) => runtime_session_id,
      ),
    );
    const total = Number(queryRows(db, "SELECT COUNT(*) AS count FROM event_index_v40_legacy")[0]?.count ?? 0);
    const indexTotal = EVENT_INDEX_DEFERRED_INDEXES.length + 1;
    const progressTotal = total + indexTotal;
    let cursor = 0,
      applied = 0;
    const selectBatch =
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ db.prepare(
        "SELECT rowid, op_id, workspace_revision, task_id, event_json FROM event_index_v40_legacy WHERE rowid > ? ORDER BY rowid LIMIT ?",
      );
    for (;;) {
      markProjectionSqlProgress();
      const batch = selectBatch.all(cursor, scalarizeEventIndexBatchSize) as {
        readonly rowid: number;
        readonly op_id: string;
        readonly workspace_revision: number;
        readonly task_id: string | null;
        readonly event_json: string;
      }[];
      if (batch.length === 0) break;
      for (const legacyRow of batch) {
        const extracted = extractEventIndexRow({
          opId: legacyRow.op_id,
          workspaceRevision: Number(legacyRow.workspace_revision),
          taskId: legacyRow.task_id,
          eventJson: legacyRow.event_json,
          runtimeSessionPresent: 0,
        });
        const runtimeSessionPresent: 0 | 1 =
          extracted.event_schema === "agent-runtime-event/v1" &&
          extracted.event_type === "runtime_dispatch_requested" &&
          extracted.runtime_session_id !== null &&
          runtimeSessions.has(extracted.runtime_session_id)
            ? 1
            : 0;
        runSql(
          db,
          EVENT_INDEX_INSERT_SQL,
          ...eventIndexInsertParams({
            ...extracted,
            runtime_session_present: runtimeSessionPresent,
          }),
        );
      }
      cursor = Number(batch.at(-1)!.rowid);
      applied += batch.length;
      if (progressTotal > 0) onValidationProgress?.({ applied: Math.min(applied, total), total: progressTotal });
    }
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec("DROP TABLE event_index_v40_legacy");
    markProjectionSqlProgress();
    let indexCompleted = 0;
    for (const statement of EVENT_INDEX_DEFERRED_INDEXES) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec(statement);
      markProjectionSqlProgress();
      indexCompleted += 1;
      onValidationProgress?.({ applied: total + indexCompleted, total: progressTotal });
    }
    markProjectionSqlProgress();
    installRuntimeMemberIndexDdl(db);
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(ARTIFACT_TIMELINE_INDEX_AND_TRIGGERS_SQL);
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(EVENT_SUMMARY_READ_INDEX_TRIGGERS_SQL);
    markProjectionSqlProgress();
    runSql(db, "UPDATE projection_meta SET schema_version=? WHERE singleton=1", 41);
    onValidationProgress?.({ applied: progressTotal, total: progressTotal });
    return true;
  });
  if (upgraded) clearConnectionStatements(db);
  return upgraded;
}

/**
 * Upgrade schema 41 to 42 in place by creating expression indexes for hot task metadata filters
 * and `entity_projection` execution ordering without full event replay (dec_25C40712521008951E7EBDF56B/CH2).
 */
function installTaskReadExpressionIndexes(
  db: DatabaseSync,
  head: ReturnType<EventStreamPort["readHead"]>,
  onValidationProgress?: ProjectionProgress,
): boolean {
  const upgraded = transaction(db, () => {
    const version = projectionSchemaVersion(db);
    if (version !== null && version >= 42) return true;
    if (
      !hasTableColumns(db, "task_snapshot", ["task_id", "snapshot_json", "package_disposition"]) ||
      !hasTableColumns(db, "entity_projection", ["entity_kind", "entity_id", "task_id", "value_json"])
    )
      return false;
    assertLedgerIdentity(db, head);
    const statements = [...TASK_SNAPSHOT_METADATA_INDEXES_V42, ENTITY_PROJECTION_EXECUTION_ORDER_INDEX_V42];
    let completed = 0;
    for (const statement of statements) {
      markProjectionSqlProgress();
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
      db.exec(statement);
      markProjectionSqlProgress();
      completed += 1;
      onValidationProgress?.({ applied: completed, total: statements.length });
    }
    runSql(db, "UPDATE projection_meta SET schema_version=? WHERE singleton=1", 42);
    return true;
  });
  if (upgraded) clearConnectionStatements(db);
  return upgraded;
}
function canonicalProjectionPath(inputPath: string): string {
  const resolved = path.resolve(inputPath),
    pending: string[] = [];
  let current = resolved;
  while (!localRuntimeStateFileSystem.exists(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    pending.unshift(path.basename(current));
    current = parent;
  }
  return path.join(localEventFileSystem.realpath(current), ...pending);
}

function projectionFileFingerprint(projectionPath: string): string | null {
  return localRuntimeStateFileSystem.fileIdentity(projectionPath);
}

// The cache is only fresh for the ledger it was scanned from. Revision alone cannot tell two
// ledgers apart (a genesis replay rewrites every event while keeping the revision), so the meta
// row also pins the head eventDigest as of the last completed scan. A cache whose scan claims the
// current head revision but pins a different digest belongs to another ledger: discard it. A cache
// which has scanned or applied beyond the current source cut may be the only readable copy of those
// revisions, so opening must retain it and fail closed.
export function assertLedgerIdentity(db: DatabaseSync, head: ReturnType<EventStreamPort["readHead"]>): void {
  const row = prepareQuery(
    db,
    "SELECT watermark, scanned_revision, head_digest FROM projection_meta WHERE singleton = 1",
    (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ db.prepare(
        sql,
      ),
  ).get() as { readonly watermark: number; readonly scanned_revision: number; readonly head_digest: string | null };
  const sourceRevision = head?.revision ?? 0;
  if (Number(row.watermark) > sourceRevision || Number(row.scanned_revision) > sourceRevision)
    throw new ProjectionEventStreamIncompleteError(
      Number(row.watermark),
      Number(row.scanned_revision),
      head?.revision ?? null,
      { from: sourceRevision + 1, to: Math.max(Number(row.watermark), Number(row.scanned_revision)) },
    );
  if (Number(row.scanned_revision) === sourceRevision && row.head_digest !== (head?.eventDigest ?? null))
    throw new ProjectionIdentityMismatchError();
}

export function readProjectionCoverage(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
): {
  readonly schemaVersion: number | null;
  readonly watermark: number;
  readonly scannedRevision: number;
} {
  return withQueryOnlyDatabaseSession(projectionPath, readHead, (db) => {
    const row = queryRows<{ readonly watermark: number; readonly scanned_revision: number }>(
      db,
      "SELECT watermark, scanned_revision FROM projection_meta WHERE singleton = 1",
    )[0];
    if (row === undefined) throw new Error(`projection cache metadata is unavailable at ${projectionPath}`);
    return {
      schemaVersion: projectionSchemaVersion(db),
      watermark: Number(row.watermark),
      scannedRevision: Number(row.scanned_revision),
    };
  });
}

const projectionContinuityBatchSize = 256;

function assertEventStreamContinuity(
  eventStore: EventStreamPort,
  coverage: { readonly watermark: number; readonly scannedRevision: number },
  onProgress?: (progress: { readonly applied: number; readonly total: number }) => void,
): void {
  const head = eventStore.readHead(),
    headRevision = head?.revision ?? 0,
    coverageRevision = Math.max(coverage.watermark, coverage.scannedRevision);
  const fail = (from: number, to: number): never => {
    throw new ProjectionEventStreamIncompleteError(
      coverage.watermark,
      coverage.scannedRevision,
      head?.revision ?? null,
      { from, to },
    );
  };
  if (headRevision < coverageRevision) fail(headRevision + 1, coverageRevision);
  if (coverageRevision <= 0) return;
  if (eventStore.verifyRevisionContinuity) {
    const check = eventStore.verifyRevisionContinuity(coverageRevision);
    if (check.continuous) {
      onProgress?.({ applied: coverageRevision, total: coverageRevision });
      return;
    }
    fail(check.missingRange.from, check.missingRange.to);
  }
  let expectedRevision = 1,
    cursor: string | null = null;
  while (expectedRevision <= coverageRevision) {
    const batch = eventStore.readBatch(cursor, projectionContinuityBatchSize);
    let reachedCoverage = false;
    for (const event of batch.events) {
      if (event.workspaceRevision < expectedRevision) continue;
      if (event.workspaceRevision > expectedRevision)
        fail(expectedRevision, Math.min(coverageRevision, event.workspaceRevision - 1));
      expectedRevision += 1;
      if (expectedRevision > coverageRevision) {
        reachedCoverage = true;
        break;
      }
    }
    if (expectedRevision > 1)
      onProgress?.({ applied: Math.min(coverageRevision, expectedRevision - 1), total: coverageRevision });
    if (reachedCoverage) return;
    if (batch.done || batch.cursor === cursor) fail(expectedRevision, coverageRevision);
    cursor = batch.cursor;
  }
}
function openDatabase(projectionPath: string): DatabaseSync {
  return /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
    sqliteDatabasePath(projectionPath),
  );
}
function configureDatabase(db: DatabaseSync): void {
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(`PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON`);
}

const ENTITY_PROJECTION_EXECUTION_ORDER_INDEX_V42 =
  "CREATE INDEX IF NOT EXISTS entity_projection_execution_order ON entity_projection(entity_kind, task_id, json_extract(value_json, '$.iteration'), json_extract(value_json, '$.claimedAt'), entity_id) WHERE entity_kind = 'execution'";

const CORE_DEFERRED_INDEXES: readonly string[] = [
  "CREATE INDEX IF NOT EXISTS document_revision ON document(workspace_revision,path)",
  "CREATE INDEX IF NOT EXISTS document_history_revision ON document_history(workspace_revision,path)",
  // Cover document lists and base lookups with metadata only. JSON extraction runs once at write,
  // never when listing or updating a repository that contains a large inline historical body.
  "CREATE INDEX IF NOT EXISTS document_metadata ON document (path, workspace_revision, json_extract(value_json, '$.blobSha256'), json_extract(value_json, '$.size'), json_extract(value_json, '$.mediaType'), json_extract(value_json, '$.policyId'))",
  "CREATE INDEX IF NOT EXISTS document_history_metadata ON document_history (path, workspace_revision, json_extract(value_json, '$.blobSha256'), json_extract(value_json, '$.size'), json_extract(value_json, '$.mediaType'), json_extract(value_json, '$.policyId'))",
  "CREATE INDEX IF NOT EXISTS task_progress_task_revision ON task_progress(task_id, workspace_revision)",
  "CREATE INDEX IF NOT EXISTS entity_projection_task ON entity_projection(entity_kind, task_id, workspace_revision, entity_id)",
  ENTITY_PROJECTION_EXECUTION_ORDER_INDEX_V42,
  `CREATE INDEX IF NOT EXISTS entity_projection_execution_commit ON entity_projection(${EXECUTION_SUBMISSION_COMMIT_SQL}, task_id, entity_kind) WHERE entity_kind = 'execution'`,
  "CREATE INDEX IF NOT EXISTS lease_cas_execution ON lease_cas(execution_id)",
];

const DOCUMENT_HISTORY_TABLE_SQL = `
    /* @gate-identity state-store/task.projection.document_history */ CREATE TABLE IF NOT EXISTS document_history (
      path TEXT PRIMARY KEY,
      workspace_revision INTEGER NOT NULL,
      value_json TEXT NOT NULL
    );`;

function coreTablesSql(deferred: boolean): string {
  return `
    /* @gate-identity state-store/task.projection.archived_entity */ CREATE TABLE IF NOT EXISTS archived_entity (
      entity_kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      workspace_revision INTEGER NOT NULL,
      row_json TEXT NOT NULL,
      PRIMARY KEY(entity_kind, entity_id)
    );
    /* @gate-identity state-store/task.projection.projection_meta */ CREATE TABLE IF NOT EXISTS projection_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      schema_version INTEGER NOT NULL,
      watermark INTEGER NOT NULL,
      scan_cursor TEXT,
      scanned_revision INTEGER NOT NULL,
      head_digest TEXT,
      state_digest TEXT
    );
    INSERT OR IGNORE INTO projection_meta(
      singleton, schema_version, watermark, scan_cursor, scanned_revision, head_digest, state_digest
    ) VALUES (1, ${deferred ? 0 : taskProjectionSchemaVersion}, 0, NULL, 0, NULL, NULL);
    /* @gate-identity state-store/task.projection.event_source */ CREATE TABLE IF NOT EXISTS event_source (
      workspace_revision INTEGER PRIMARY KEY,
      op_id TEXT NOT NULL UNIQUE,
      event_json TEXT NOT NULL
    );
    /* @gate-identity state-store/task.projection.document */ CREATE TABLE IF NOT EXISTS document (
      path TEXT PRIMARY KEY,
      workspace_revision INTEGER NOT NULL,
      value_json TEXT NOT NULL
    );${DOCUMENT_HISTORY_TABLE_SQL}
    /* @gate-identity state-store/task.projection.preset_snapshot */ CREATE TABLE IF NOT EXISTS preset_snapshot (
      digest TEXT PRIMARY KEY,
      workspace_revision INTEGER NOT NULL,
      value_json TEXT NOT NULL
    );
${deferred ? TASK_INDEX_BASE_TABLES_SQL : TASK_INDEX_TABLES_SQL}
${deferred ? REPOSITORY_READ_BASE_TABLES_SQL : REPOSITORY_READ_TABLES_SQL}
    /* @gate-identity state-store/task.projection.task_generation */ CREATE TABLE IF NOT EXISTS task_generation (
      task_id TEXT PRIMARY KEY,
      generation TEXT NOT NULL CHECK(generation IN ('v0','v1'))
    );

    /* @gate-identity state-store/task.projection.task_progress */ CREATE TABLE IF NOT EXISTS task_progress (
      workspace_revision INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      event_json TEXT NOT NULL
    );
    /* @gate-identity state-store/task.projection.entity_projection */ CREATE TABLE IF NOT EXISTS entity_projection (
      entity_kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      workspace_revision INTEGER NOT NULL,
      freshness TEXT NOT NULL,
      current_version,
      value_json TEXT NOT NULL,
      PRIMARY KEY(entity_kind, task_id, entity_id)
    );
    /* @gate-identity state-store/task.projection.edge */ CREATE TABLE IF NOT EXISTS edge (
      task_id TEXT NOT NULL,
      edge_id TEXT NOT NULL,
      iteration INTEGER NOT NULL,
      workspace_revision INTEGER NOT NULL,
      value_json TEXT NOT NULL,
      PRIMARY KEY(task_id, edge_id, iteration)
    );
    /* @gate-identity state-store/task.projection.lease_cas */ CREATE TABLE IF NOT EXISTS lease_cas (
      task_id TEXT PRIMARY KEY, lease_json TEXT NOT NULL,
      execution_id TEXT GENERATED ALWAYS AS (json_extract(lease_json, '$.executionId')) STORED
    );
    /* @gate-identity state-store/task.projection.projection_maintenance */ CREATE TABLE IF NOT EXISTS projection_maintenance (
      key TEXT PRIMARY KEY,
      completed_at TEXT NOT NULL
    );
${deferred ? ARTIFACT_TIMELINE_BASE_TABLES_SQL : ARTIFACT_TIMELINE_TABLES_SQL}
${deferred ? "" : `${CORE_DEFERRED_INDEXES.join(";\n")};`}
  `;
}

const REBUILD_PRAGMAS_SQL =
  `PRAGMA busy_timeout = ${projectionBusyTimeoutMs}; PRAGMA foreign_keys = ON; ` +
  "PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA cache_size = -524288; " +
  "PRAGMA mmap_size = 2147483648; PRAGMA locking_mode = EXCLUSIVE; PRAGMA temp_store = MEMORY";

const RESTORE_ONLINE_PRAGMAS_SQL =
  "PRAGMA mmap_size = 0; PRAGMA temp_store = DEFAULT; PRAGMA cache_size = -2000; " +
  "PRAGMA synchronous = FULL; PRAGMA locking_mode = NORMAL; PRAGMA journal_mode = WAL";

const RESTORE_EPHEMERAL_PRAGMAS_SQL =
  "PRAGMA mmap_size = 0; PRAGMA locking_mode = NORMAL; " +
  "PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY";

function restoreOnlinePragmas(db: DatabaseSync, ephemeral = false): void {
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(ephemeral ? RESTORE_EPHEMERAL_PRAGMAS_SQL : RESTORE_ONLINE_PRAGMAS_SQL);
  // SQLite releases an EXCLUSIVE lock only after locking_mode = NORMAL is followed by a completed
  // read/write statement; run a lightweight read so concurrent query-only connections never see SQLITE_BUSY.
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
}

/**
 * Run a full cold rebuild on one dedicated connection: bulk PRAGMAs and deferred read-path
 * secondary indexes/triggers during replay, then one sorted flush, single-pass freshness & cycle
 * audit, bulk index build with progress heartbeats, full trigger restoration, and WAL restore.
 */
export function withRebuildDatabase<A>(
  projectionPath: string,
  readHead: EventStreamPort["readHead"],
  replay: (db: DatabaseSync) => void,
  verify: (db: DatabaseSync) => A,
  onValidationProgress?: ProjectionProgress,
  ephemeral = false,
): A {
  localRuntimeStateFileSystem.mkdirp(path.dirname(projectionPath));
  const db = openDatabase(projectionPath);
  let adopted = false;
  try {
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(REBUILD_PRAGMAS_SQL);
    createRebuildBaseTables(db);
    const bulkContext = beginBulkRebuild(db);
    replay(db);
    finalizeRebuildDatabase(db, bulkContext, onValidationProgress, ephemeral);
    const result = verify(db);
    projectionDatabaseOwner(projectionPath, readHead).adopt(db);
    adopted = true;
    return result;
  } finally {
    endBulkRebuild(db);
    if (!adopted) closeProjectionConnection(db);
  }
}

function createRebuildBaseTables(db: DatabaseSync): void {
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(coreTablesSql(true));
  ensureRuntimeMemberIndexColumns(db);
  backfillRuntimeSessionExecutionNode(db);
  catchUpDispatchLifecycle(db);
  backfillRuntimeSessionBindings(db);
  createTaskRelationProjectionTable(db);
  createRelationGraphProjectionTables(db);
  createFactProjectionTables(db, { deferIndexes: true });
  createDecisionProjectionTables(db, { deferIndexes: true });
  ensureRelationFreshnessColumns(db);
  transaction(db, () => initializeTerminalMaterialization(db));
}

function finalizeRebuildDatabase(
  db: DatabaseSync,
  bulkContext: ReturnType<typeof beginBulkRebuild>,
  onValidationProgress?: ProjectionProgress,
  ephemeral = false,
): void {
  flushBulkRebuildDerivedTables(db, bulkContext);
  endBulkRebuild(db);
  const deferredIndexes = [
    ...CORE_DEFERRED_INDEXES,
    ...TASK_INDEX_DEFERRED_INDEXES,
    ...REPOSITORY_READ_DEFERRED_INDEXES,
    ...FACT_DEFERRED_INDEXES,
  ];
  const totalSteps = deferredIndexes.length + 6;
  let completedSteps = 0;
  const reportStep = () => {
    markProjectionSqlProgress();
    completedSteps += 1;
    onValidationProgress?.({ applied: completedSteps, total: totalSteps });
  };
  recomputeAllRelationFreshness(db);
  createRelationFreshnessMaintenance(db);
  reportStep();
  ensureRelationCycleAudit(db);
  reportStep();
  ensureWorkspaceTaskCensus(db);
  reportStep();
  ensureArtifactTimelineBackfill(db);
  markProjectionSqlProgress();
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(ARTIFACT_TIMELINE_INDEX_AND_TRIGGERS_SQL);
  reportStep();
  markProjectionSqlProgress();
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(DECISION_APPLIES_MODULE_BACKFILL_AND_TRIGGERS_SQL);
  reportStep();
  for (const statement of deferredIndexes) {
    markProjectionSqlProgress();
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
    db.exec(statement);
    reportStep();
  }
  markProjectionSqlProgress();
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(EVENT_SUMMARY_READ_INDEX_TRIGGERS_SQL);
  markProjectionSqlProgress();
  ensureRuntimeMemberIndex(db, onValidationProgress);
  // Stamp schema_version only after every deferred index and trigger is installed so an
  // interrupted rebuild (including SIGKILL) is rejected as schema 0 on next open.
  runSql(db, "UPDATE projection_meta SET schema_version = ? WHERE singleton = 1", taskProjectionSchemaVersion);
  reportStep();
  restoreOnlinePragmas(db, ephemeral);
}

function createTables(
  db: DatabaseSync,
  onValidationProgress?: ProjectionProgress,
  readEventsByRevisions?: BatchEventsByRevisionsReader,
  readBlob?: EventStreamPort["readContentBlob"],
): void {
  ensureInboxModel(db);
  ensurePeerRequestModel(db);
  ensureKbDocumentModel(db);
  ensureRuntimeSessionExecutionNodeColumn(db);
  ensureEventSummaryReadIndexColumns(db);
  ensureLeaseTaskActiveColumn(db);
  /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */
  db.exec(coreTablesSql(false));
  // The ordinary projection mount inlines the shared table DDL above, so it must also install
  // the derived census that createProjectionTables() installs for standalone readers. Without
  // this call, fresh G38/integration projections can reach the summary reader before the table
  // exists and fail with "no such table: workspace_task_census".
  ensureWorkspaceTaskCensus(db);
  backfillRuntimeSessionExecutionNode(db);
  ensureRuntimeMemberIndex(db, onValidationProgress);
  backfillEventSummaryReadIndex(db, onValidationProgress);
  catchUpDispatchLifecycle(db, onValidationProgress, readEventsByRevisions);
  catchUpInbox(db, undefined, readEventsByRevisions);
  catchUpPeerRequests(db, undefined, readEventsByRevisions);
  catchUpKbDocuments(db, undefined, readEventsByRevisions, readBlob);
  backfillRuntimeSessionBindings(db, onValidationProgress);
  ensureArtifactTimelineBackfill(db);
  createTaskRelationProjectionTable(db);
  createRelationGraphProjectionTables(db);
  createFactProjectionTables(db);
  createDecisionProjectionTables(db);
  createRelationFreshnessMaintenance(db);
  ensureRelationCycleAudit(db);
  transaction(db, () => initializeTerminalMaterialization(db));
}

/** Existing projections predate the owner column; add it before the DDL creates its index. */
function ensureRuntimeSessionExecutionNodeColumn(db: DatabaseSync): void {
  if (queryRows(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_session'").length === 0) return;
  const columns = queryRows(db, "PRAGMA table_info(runtime_session)");
  if (columns.some(({ name }) => name === "execution_node_id")) return;
  runSql(db, "ALTER TABLE runtime_session ADD COLUMN execution_node_id TEXT NOT NULL DEFAULT ''");
}

/** Backfill only still-unsettled rows: settled history never consults the recovery index again. */
function backfillRuntimeSessionExecutionNode(db: DatabaseSync): void {
  if (
    queryRows(db, "SELECT 1 FROM projection_maintenance WHERE key = ?", runtimeSessionExecutionNodeMaintenanceKey)
      .length > 0
  )
    return;
  runSql(
    db,
    `UPDATE runtime_session SET execution_node_id = COALESCE((
       SELECT source_node_id FROM event_index
       WHERE event_schema = 'agent-runtime-event/v1'
         AND event_type = 'runtime_dispatch_requested'
         AND runtime_session_id = runtime_session.runtime_session_id
         AND source_node_id IS NOT NULL
       LIMIT 1), '')
     WHERE execution_node_id = '' AND json_extract(value_json, '$.outcome') IS NULL`,
  );
  runSql(
    db,
    "INSERT OR IGNORE INTO projection_maintenance(key, completed_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
    runtimeSessionExecutionNodeMaintenanceKey,
  );
}

function backfillRuntimeSessionBindings(db: DatabaseSync, onProgress?: ProjectionProgress): void {
  const complete = queryRows(db, "SELECT 1 FROM projection_maintenance WHERE key = ?", runtimeBindingMaintenanceKey);
  if (complete.length > 0) return;
  // A prior process can have committed one or more batches before it was interrupted. Clear the
  // disposable lookup and rebuild it from the authoritative session rows instead of mistaking a
  // partial index for a completed migration.
  runSql(db, "DELETE FROM runtime_session_task_binding");
  const total = Number(queryRows(db, "SELECT COUNT(*) AS count FROM runtime_session")[0]?.count ?? 0);
  if (total === 0) {
    runSql(
      db,
      "INSERT INTO projection_maintenance(key, completed_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
      runtimeBindingMaintenanceKey,
    );
    return;
  }
  let cursor = 0,
    applied = 0;
  for (;;) {
    const rows = queryRows<{
      readonly rowid: number;
      readonly runtime_session_id: string;
      readonly value_json: string;
    }>(
      db,
      "SELECT rowid, runtime_session_id, value_json FROM runtime_session WHERE rowid > ? ORDER BY rowid LIMIT ?",
      cursor,
      runtimeBindingBatchSize,
    );
    if (rows.length === 0) break;
    transaction(db, () => {
      for (const row of rows) {
        const session = JSON.parse(row.value_json) as {
          readonly taskBindings?: readonly {
            readonly taskId?: unknown;
            readonly executionId?: unknown;
            readonly boundAt?: unknown;
          }[];
        };
        for (const binding of session.taskBindings ?? [])
          if (
            typeof binding.taskId === "string" &&
            typeof binding.executionId === "string" &&
            typeof binding.boundAt === "string"
          )
            runSql(
              db,
              "INSERT OR IGNORE INTO runtime_session_task_binding(task_id, runtime_session_id, execution_id, bound_at) VALUES (?, ?, ?, ?)",
              binding.taskId,
              row.runtime_session_id,
              binding.executionId,
              binding.boundAt,
            );
      }
    });
    applied += rows.length;
    cursor = rows.at(-1)!.rowid;
    onProgress?.({ applied, total });
  }
  runSql(
    db,
    "INSERT INTO projection_maintenance(key, completed_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
    runtimeBindingMaintenanceKey,
  );
}

export function projectionSchemaVersion(db: DatabaseSync): number | null {
  if (queryRows(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='projection_meta'").length === 0)
    return null;
  const columns = queryRows(db, "PRAGMA table_info(projection_meta)");
  if (!columns.some(({ name }) => name === "schema_version")) return 0;
  const row = queryRows(db, "SELECT schema_version FROM projection_meta WHERE singleton=1")[0];
  return row ? Number(row.schema_version) : 0;
}

/** Open an ephemeral in-memory SQLite handle through the declared projection.sqlite sink. */
export function openInMemoryLocalKbFtsDatabase(): DatabaseSync {
  return /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
    ":memory:",
  );
}

/** Open an ephemeral in-memory SQLite projection DB initialized with the full production schema. */
export function openInMemoryProjectionDatabase(): DatabaseSync {
  const db =
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-database.sqlite-database */ new DatabaseSync(
      ":memory:",
    );
  createTables(db);
  return db;
}
