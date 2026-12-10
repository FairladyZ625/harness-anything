import { documentNodeKind } from "../document-node-kind.ts";
import { readSqliteEventWindow, SQLITE_OCCURRED_AT_MS_SQL } from "./sqlite-event-window.ts";
import {
  SQLITE_DECLARATION_INDEX_DDL,
  applySqliteDeclarationIndex,
  backfillSqliteDeclarationIndex,
  readSqliteEntityDeclarations,
  readSqliteDirectoryClaims,
} from "./sqlite-entity-declarations.ts";
import type {
  SqliteWriterFence,
  SqliteLedgerMetadata,
  SqliteEventRow,
  SqliteEventIdentity,
  SqliteDocumentHead,
  SqliteCommandOutcome,
  SqliteEventStore,
  GenerationTwoActivationV2,
  SqliteEventStoreOpenOptions,
} from "./sqlite-event-store-types.ts";
export type {
  SqliteWriterFence,
  SqliteLedgerMetadata,
  SqliteEventRow,
  SqliteEventIdentity,
  SqliteDocumentHead,
  SqliteCommandIntent,
  SqliteCommandOutcome,
  SqliteLedgerRevisionDifference,
  SqliteLedgerReconciliation,
  SqliteEventStore,
  GenerationTwoActivationV2,
} from "./sqlite-event-store-types.ts";
import {
  ensureSqliteMigrationControl,
  assertSqliteMigrationWritable,
  readSqliteMigrationControl,
} from "../migration/sqlite-control.ts";
import {
  sqliteDatabasePath,
  sqliteLedgerPath,
  sqliteProjectionPath,
  SQLITE_LEDGER_GENERATION,
} from "./sqlite-ledger-layout.ts";
export { sqliteLedgerPath, SQLITE_LEDGER_GENERATION } from "./sqlite-ledger-layout.ts";
import { taskProjectionSchemaVersion } from "../projection/projection-schema.ts";
import { readGenerationThreeActivation } from "./generation-three-selection.ts";
import { publishGenerationThreeActivation } from "./generation-three-activation.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import path from "node:path";
import { readGenerationThreeActivationAtPath, selectGenerationThree } from "./generation-three-selection.ts";
import { DatabaseSync } from "node:sqlite";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import {
  serializeCanonicalEventUnchecked,
  serializePersistedCanonicalEvent,
  type CanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { resolveHarnessLayout, type HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  replayClaim,
  replayRelease,
  replayRenew,
  replayStewardshipTransfer,
} from "../projection/rebuildable-task-projection-runtime.ts";
import {
  canonicalEventEntityRefs,
  TaskEventStoreError,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import {
  canonicalDocumentClaims,
  canonicalDocumentMode,
  canonicalDocumentRetirements,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import {
  listContentObjectDigests,
  persistContentObjects,
  readContentObject,
  readContentObjectRange,
  readVerifiedContentObject,
  rememberPersistedContentObjects,
  contentObjectSize,
} from "./content-objects.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import {
  closeSqliteEventStoresUnder,
  configureLedgerConnection,
  registerLedgerClose,
} from "./sqlite-ledger-connections.ts";
import { syncFile } from "../durable-file.ts";
import {
  REPLICATION_LOG_SQL,
  readReplicationPosition,
  readReplicationCommits,
  recordReplicationCommit,
} from "./replication-log.ts";

type SqliteRow = Record<string, import("node:sqlite").SQLOutputValue>;

function firstContentObject<T>(roots: readonly string[], read: (root: string) => T | null): T | null {
  for (const root of roots) {
    const result = read(root);
    if (result !== null) return result;
  }
  return null;
}
export function generationTwoActivationPath(input: HarnessLayoutInput): string {
  return `${sqliteLedgerPath(input, 2)}.activation.json`;
}
export function generationActivationCertificatePath(input: HarnessLayoutInput): string {
  return `${sqliteLedgerPath(input, 1)}.activation.json`;
}
export function preflightCanonicalGeneration(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId: string;
}): void {
  const layout = resolveHarnessLayout(input.rootInput),
    databasePath = sqliteLedgerPath(input.rootInput, 1),
    certificatePath = generationActivationCertificatePath(layout.rootDir),
    markerPath = `${databasePath}.import-source.json`;
  if (
    !localRuntimeStateFileSystem.exists(databasePath) ||
    !localRuntimeStateFileSystem.exists(markerPath) ||
    !localRuntimeStateFileSystem.exists(certificatePath)
  )
    throw new TaskEventStoreError(
      "invalid_store",
      "canonical generation is not activated; run operator conversion before attaching this repository",
    );
  const marker = JSON.parse(localRuntimeStateFileSystem.readText(markerPath)),
    certificate = JSON.parse(localRuntimeStateFileSystem.readText(certificatePath));
  if (
    certificate.schema !== "generation-activation/v1" ||
    certificate.repoId !== input.repoId ||
    certificate.sourceDigest !== marker.sourceDigest ||
    !Number.isSafeInteger(certificate.importedPrefixRevision) ||
    certificate.importedPrefixRevision < 0
  )
    throw new TaskEventStoreError("invalid_store", "generation activation certificate differs");
  const store = openSqliteEventStore({ repoId: input.repoId, databasePath, generation: 1, readOnly: true });
  try {
    if (store.revision() < certificate.importedPrefixRevision)
      throw new TaskEventStoreError("invalid_store", "generation revision precedes its activation certificate");
  } finally {
    store.close();
  }
}
export function activateEmptyCanonicalGeneration(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId: string;
}): void {
  if (readGenerationThreeActivation(input)) return;
  selectGenerationThree(input);
  const store = openUnactivatedGenerationThreeEventStore({ repoId: input.repoId, rootInput: input.rootInput });
  store.close();
  publishGenerationThreeActivation(input.rootInput, {
    schema: "generation-activation/v3",
    generation: 3,
    repoId: input.repoId,
    sourceCut: null,
    importedPrefixRevision: 0,
    acceptedCut: canonicalLedgerCut(input.repoId, null),
  });
}
/** Online attachment has exactly one accepted format. Old generations are offline inputs. */
export function resolveActiveGeneration(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId?: string;
}): 3 {
  return selectGenerationThree(input);
}
export function readGenerationTwoActivation(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId?: string;
}): GenerationTwoActivationV2 | null {
  const certificatePath = generationTwoActivationPath(input.rootInput);
  if (!localRuntimeStateFileSystem.exists(certificatePath)) return null;
  const certificate = JSON.parse(localRuntimeStateFileSystem.readText(certificatePath)) as GenerationTwoActivationV2;
  if (
    certificate.schema !== "generation-activation/v2" ||
    certificate.generation !== 2 ||
    typeof certificate.repoId !== "string" ||
    typeof certificate.sourceDigest !== "string" ||
    !Number.isSafeInteger(certificate.importedPrefixRevision) ||
    certificate.importedPrefixRevision < 0 ||
    (input.repoId !== undefined && certificate.repoId !== input.repoId)
  )
    throw new TaskEventStoreError("invalid_store", "generation 2 activation certificate differs");
  if (!localRuntimeStateFileSystem.exists(sqliteLedgerPath(input.rootInput, 2)))
    throw new TaskEventStoreError("invalid_store", "generation 2 activation names a missing ledger");
  return certificate;
}
/** Writer-side depth check; the ledger must still carry the imported prefix the certificate names. */
export function preflightGenerationTwoActivation(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId: string;
}): GenerationTwoActivationV2 | null {
  const certificate = readGenerationTwoActivation(input);
  if (certificate === null) return null;
  const store = openSqliteEventStore({
    repoId: certificate.repoId,
    databasePath: sqliteLedgerPath(input.rootInput, 2),
    generation: 2,
    readOnly: true,
  });
  try {
    if (store.revision() < certificate.importedPrefixRevision)
      throw new TaskEventStoreError("invalid_store", "generation 2 revision precedes its activation certificate");
  } finally {
    store.close();
  }
  return certificate;
}

export function sqliteContentObjectPath(
  input: HarnessLayoutInput,
  sha256: string,
  generation = SQLITE_LEDGER_GENERATION,
): string {
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error("content object hash is invalid");
  return path.join(
    path.dirname(sqliteLedgerPath(input, generation)),
    "objects",
    "sha256",
    sha256.slice(0, 2),
    sha256.slice(2),
  );
}

export function openSqliteEventStore(options: SqliteEventStoreOpenOptions): SqliteEventStore {
  return openSqliteEventStoreInternal(options, false);
}

/** Empty bootstrap and offline conversion are the only writers allowed to open an unactivated generation 3 file. */
export function openUnactivatedGenerationThreeEventStore(options: {
  readonly repoId: string;
  readonly rootInput: HarnessLayoutInput;
  readonly onOpenProgress?: (progress: { readonly applied: number; readonly total: number }) => void;
}): SqliteEventStore {
  return openSqliteEventStoreInternal({ ...options, generation: 3 }, true);
}

function openSqliteEventStoreInternal(
  options: SqliteEventStoreOpenOptions,
  allowUnactivatedGenerationThree: boolean,
): SqliteEventStore {
  if (!options.readOnly && options.repoId === undefined)
    throw new TaskEventStoreError("repo_mismatch", "mutable SQLite ledger opening requires repoId");
  const generation =
      options.generation ??
      (options.databasePath === undefined && options.rootInput !== undefined
        ? resolveActiveGeneration({ rootInput: options.rootInput, repoId: options.repoId })
        : SQLITE_LEDGER_GENERATION),
    databasePath = options.databasePath ?? sqliteLedgerPath(options.rootInput ?? process.cwd(), generation),
    ledgerObjectRoot = path.join(path.dirname(databasePath), "objects", "sha256"),
    objectRoot = options.contentObjectRoot ?? ledgerObjectRoot,
    objectRoots: readonly [string, ...string[]] = [
      objectRoot,
      ...(options.contentObjectFallbackRoots ?? (objectRoot === ledgerObjectRoot ? [] : [ledgerObjectRoot])),
    ],
    layout = options.rootInput === undefined ? null : resolveHarnessLayout(options.rootInput),
    canonicalDatabase =
      layout !== null && path.resolve(databasePath) === path.resolve(sqliteLedgerPath(options.rootInput!, 3)),
    canonicalProjectionPath =
      canonicalDatabase && !options.readOnly
        ? sqliteProjectionPath(layout!.rootDir, taskProjectionSchemaVersion)
        : undefined;
  if (options.conversionSourceGeneration !== undefined && ((generation !== 2 && generation !== 3) || options.readOnly))
    throw new TaskEventStoreError("invalid_store", "conversion requires a writable generation 2 or 3 destination");
  if (generation === 3 && options.conversionSourceGeneration === undefined) {
    if (canonicalDatabase && allowUnactivatedGenerationThree) {
      if (localRuntimeStateFileSystem.exists(`${databasePath}.activation.json`))
        readGenerationThreeActivationAtPath(databasePath, options.repoId, canonicalProjectionPath);
    } else if (canonicalDatabase) {
      const activation = readGenerationThreeActivationAtPath(databasePath, options.repoId, canonicalProjectionPath);
      if (!options.readOnly && !activation)
        throw new TaskEventStoreError("invalid_store", "generation 3 ledger has not been activated");
    } else if (localRuntimeStateFileSystem.exists(`${databasePath}.activation.json`)) {
      readGenerationThreeActivationAtPath(databasePath, options.repoId);
    }
  }
  if (!options.readOnly) localRuntimeStateFileSystem.mkdirp(path.dirname(databasePath));
  const db =
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ new DatabaseSync(
      sqliteDatabasePath(databasePath),
      {
        readOnly: options.readOnly ?? false,
      },
    );
  const MAX_LEDGER_PREPARED_STATEMENTS = 256;
  const statementCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const evictCachedSql = (key: string): void => {
    Reflect.apply(Map.prototype.delete, statementCache, [key]);
  };
  const isCacheableSql = (sql: string): boolean =>
    !/^\s*(?:PRAGMA|CREATE|DROP|ALTER|BEGIN|COMMIT|ROLLBACK)\b/iu.test(sql) && !/\bseed_event\b/u.test(sql);
  const prepareCached: SqlitePrepare = (sql) => {
    if (!isCacheableSql(sql)) {
      return /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.prepare(
        sql,
      );
    }
    const cached = statementCache.get(sql);
    if (cached !== undefined) {
      evictCachedSql(sql);
      statementCache.set(sql, cached);
      return cached;
    }
    const stmt =
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.prepare(sql);
    if (statementCache.size >= MAX_LEDGER_PREPARED_STATEMENTS) {
      const oldest = statementCache.keys().next().value;
      if (oldest !== undefined) evictCachedSql(oldest);
    }
    statementCache.set(sql, stmt);
    return stmt;
  };
  const execCached = (sql: string, values: readonly (string | number | null)[] = []): void => {
    const stmt = prepareCached(sql);
    Reflect.apply(stmt.run, stmt, values);
  };
  const query: SqliteQuery = (sql, values = []) => prepareCached(sql).all(...values);
  let hasOutbox = !options.readOnly,
    transactionDepth = 0,
    activeReadOnlyTransaction = false;
  const transaction = <A>(run: () => A, readOnly = false): A => {
    if (transactionDepth > 0) {
      if (!readOnly && activeReadOnlyTransaction)
        throw new Error("Cannot start an immediate write transaction inside a SQLite read snapshot");
      transactionDepth += 1;
      try {
        return run();
      } finally {
        transactionDepth -= 1;
      }
    }
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
      readOnly ? "BEGIN" : "BEGIN IMMEDIATE",
    );
    transactionDepth = 1;
    activeReadOnlyTransaction = readOnly;
    try {
      const result = run();
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
        "COMMIT",
      );
      return result;
    } catch (error) {
      // SQLite may already have rolled back on its own (I/O error, disk full); a failing ROLLBACK
      // must not replace the original error, which is the only record of the root cause.
      try {
        /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
          "ROLLBACK",
        );
      } catch (rollbackError) {
        consumeKnownError(rollbackError);
      }
      throw error;
    } finally {
      transactionDepth = 0;
      activeReadOnlyTransaction = false;
    }
  };
  let repoId: string, sqliteVersion: string, insertEvent: ReturnType<DatabaseSync["prepare"]>;
  try {
    configureLedgerConnection((sql) => {
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(sql);
    }, options.readOnly);
    if (options.offlineBaseBackupBuild && !options.readOnly)
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
        "PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; PRAGMA cache_size=-65536; PRAGMA temp_store=FILE",
      );
    if (!options.readOnly) {
      createSchema(db, query, options.repoId!, generation);
      ensureEventScalarGeneratedColumns(db);
      ensureSqliteMigrationControl(db);
    }
    const metadata = readMetadata(query);
    repoId = options.repoId ?? metadata.repoId;
    assertMetadata(query, repoId, generation);
    sqliteVersion = String(
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db
        .prepare("SELECT sqlite_version() AS version")
        .get()!.version,
    );
    insertEvent = prepareCached(
      "INSERT INTO event(revision, op_id, event_json, digest, occurred_at, recorded_at) " +
        "VALUES (?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    );
    // Expand/catch up declaration columns before event-query backfill can apply entity events.
    if (!options.readOnly) backfillSqliteDeclarationIndex(query, transaction);
    if (!options.readOnly)
      transaction(() => {
        const iterate: SqliteRowIterator = function* (sql, values = []) {
          let afterRevision = Number(values[0]);
          for (;;) {
            const rows = query(`${sql.replace("SELECT event_json", "SELECT revision, event_json")} LIMIT 256`, [
              afterRevision,
            ]);
            if (rows.length === 0) return;
            yield* rows;
            afterRevision = Number(rows.at(-1)!.revision);
            if (rows.length < 256) return;
          }
        };
        backfillDocumentHeads(query, iterate, options.onOpenProgress);
        backfillEventQueryRefs(query, iterate, options.onOpenProgress);
      });
    if (!options.readOnly) {
      ensureEventQueryIndexes(query);
    }
  } catch (error) {
    statementCache.clear();
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.close();
    throw error;
  }
  const hasScalarColumns = probeEventScalarGeneratedColumns(db);
  // All lease mutations share the store's transaction and the same repository ownership boundary.
  const persistWriterLease = (fence: SqliteWriterFence | null): void => {
    execCached(
      fence === null
        ? "DELETE FROM writer_lease WHERE repo_id=?"
        : "INSERT INTO writer_lease(repo_id, holder, epoch) VALUES (?, ?, ?) " +
            "ON CONFLICT(repo_id) DO UPDATE SET holder=excluded.holder, epoch=excluded.epoch",
      fence === null ? [repoId] : [fence.repoId, fence.holder, fence.epoch],
    );
  };

  const claimWriter = (fence: SqliteWriterFence): void =>
    transaction(() => {
      assertSqliteMigrationWritable(db);
      assertFenceShape(fence, repoId);
      const current = readWriter(prepareCached, repoId);
      if (current && fence.epoch < current.epoch)
        throw new TaskEventStoreError(
          "revision_conflict",
          `writer epoch ${fence.epoch} is stale; current is ${current.epoch}`,
        );
      if (current && fence.epoch === current.epoch && fence.holder !== current.holder)
        throw new TaskEventStoreError("revision_conflict", `writer epoch ${fence.epoch} belongs to another holder`);
      persistWriterLease(fence);
      recordReplicationCommit(query, null, fence);
    });

  const releaseWriter = (fence: SqliteWriterFence): void =>
    transaction(() => {
      assertFenceShape(fence, repoId);
      const current = readWriter(prepareCached, repoId);
      if (!current || current.holder !== fence.holder || current.epoch !== fence.epoch) return;
      persistWriterLease(null);
      recordReplicationCommit(query, null, null);
    });

  const outcome = (opId: string): SqliteCommandOutcome | null => readOutcome(prepareCached, query, opId);
  const appendCommand = (
    input: Parameters<SqliteEventStore["appendCommand"]>[0],
    eventBytes: readonly string[] = input.events.map((event) => serializePersistedCanonicalEvent(event)),
  ): SqliteCommandOutcome => {
    if (eventBytes.length !== input.events.length)
      throw new TaskEventStoreError("invalid_write_plan", "imported event bytes must match the event count");
    for (const [index, event] of input.events.entries()) {
      const bytes = eventBytes[index]!;
      if (serializeCanonicalEventUnchecked(event) === bytes) continue;
      const parsed = parseCanonicalEvent(bytes, { allowUnknownForwardFields: true });
      if (serializeCanonicalEventUnchecked(parsed) !== bytes || serializeCanonicalEventUnchecked(event) !== bytes)
        throw new TaskEventStoreError("invalid_write_plan", "imported event bytes do not match the supplied event");
    }
    if ((options.conversionSourceGeneration !== undefined) !== (input.historicalRecord !== undefined))
      throw new TaskEventStoreError("invalid_write_plan", "historical timestamps require an offline conversion writer");
    if (
      input.historicalRecord &&
      (input.historicalRecord.eventRecordedAt.length !== input.events.length ||
        [input.historicalRecord.recordedAt, ...input.historicalRecord.eventRecordedAt].some(
          (stamp) => !Number.isFinite(Date.parse(stamp)),
        ))
    )
      throw new TaskEventStoreError("invalid_write_plan", "historical acceptance timestamps are incomplete");
    persistContentObjects(objectRoots, input.events, input.blobs ?? [], {
      skipMissingObjects: Boolean(options.deferMissingObjects),
    });
    return transaction(() => {
      if (options.migrationImportRunId !== undefined) {
        const control = readSqliteMigrationControl(db);
        if (
          control?.runId !== options.migrationImportRunId ||
          control.role !== "target" ||
          !["prepared", "activation_failed"].includes(control.phase)
        )
          throw new TaskEventStoreError("invalid_write_plan", "migration import requires the prepared target run");
      } else assertSqliteMigrationWritable(db);
      assertFenceShape(input.fence, repoId);
      const prior = readOutcome(prepareCached, query, input.intent.opId);
      if (prior) {
        if (prior.intentDigest !== input.intent.intentDigest)
          throw new TaskEventStoreError(
            "op_conflict",
            `opId ${input.intent.opId} already names another command intent`,
          );
        return prior;
      }
      const writer = readWriter(prepareCached, repoId);
      if (writer && input.fence.epoch < writer.epoch)
        throw new TaskEventStoreError("revision_conflict", `writer epoch ${input.fence.epoch} is stale`);
      if (writer && input.fence.epoch === writer.epoch && input.fence.holder !== writer.holder)
        throw new TaskEventStoreError(
          "revision_conflict",
          `writer epoch ${input.fence.epoch} belongs to another holder`,
        );
      persistWriterLease(input.fence);
      if (input.rejectionCode && input.events.length)
        throw new TaskEventStoreError("invalid_write_plan", "a rejected command cannot append events");
      const head = readRevision(prepareCached);
      for (const [offset, event] of input.events.entries()) {
        const revision = head + offset + 1;
        if (event.workspaceRevision !== revision)
          throw new TaskEventStoreError(
            "revision_conflict",
            `workspace revision ${event.workspaceRevision} must equal ` + `allocated revision ${revision}`,
          );
        const eventJson = eventBytes[offset]!,
          digest = `sha256:${sha256Text(eventJson)}`;
        insertEvent.run(
          revision,
          event.opId,
          eventJson,
          digest,
          event.occurredAt,
          input.historicalRecord?.eventRecordedAt[offset] ?? null,
        );
        applyEventQueryRefs(query, event);
        applyDerivedGuards(db, event);
        applyDocumentHeads(query, event);
      }
      const firstRevision = input.events.length ? head + 1 : null,
        lastRevision = input.events.length ? head + input.events.length : null,
        status = input.rejectionCode ? "rejected" : "accepted_durable",
        recordedAt = input.historicalRecord?.recordedAt ?? new Date().toISOString(),
        memberOpIds = input.events.map((event) => event.opId);
      if (lastRevision !== null) {
        execCached("UPDATE ledger_meta SET revision=? WHERE singleton=1", [lastRevision]);
        if (input.recordGitOutbox !== false)
          query(
            "INSERT INTO git_outbox(singleton, pending_revision, pending_epoch, pending_holder, updated_at) VALUES (1, ?, ?, ?, ?) " +
              "ON CONFLICT(singleton) DO UPDATE SET pending_revision=excluded.pending_revision, pending_epoch=excluded.pending_epoch, pending_holder=excluded.pending_holder, updated_at=excluded.updated_at",
            [lastRevision, input.fence.epoch, input.fence.holder, recordedAt],
          );
        if (input.outboxBaselines) {
          for (const [logicalPath, baseline] of input.outboxBaselines)
            query(
              "INSERT INTO git_outbox_baseline(logical_path, fingerprint, preserve) VALUES (?, ?, ?) " +
                "ON CONFLICT(logical_path) DO UPDATE SET fingerprint=excluded.fingerprint, preserve=excluded.preserve",
              [logicalPath, baseline.fingerprint, baseline.preserve ? 1 : 0],
            );
        }
      }
      input.beforeOutcome?.();
      execCached(
        "INSERT INTO command_outcome(" +
          "op_id, status, first_revision, last_revision, intent_digest, " +
          "intent_summary, rejection_code, recorded_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          input.intent.opId,
          status,
          firstRevision,
          lastRevision,
          input.intent.intentDigest,
          input.intent.summary,
          input.rejectionCode ?? null,
          recordedAt,
        ],
      );
      recordReplicationCommit(query, input.intent.opId, input.fence);
      return {
        opId: input.intent.opId,
        status,
        firstRevision,
        lastRevision,
        intentDigest: input.intent.intentDigest,
        summary: input.intent.summary,
        rejectionCode: input.rejectionCode ?? null,
        recordedAt,
        memberOpIds,
      };
    });
  };
  return {
    databasePath,
    sqliteVersion,
    replicationPosition: () => readReplicationPosition(query),
    rotateReplicationHistory: (history?: string) =>
      transaction(() => {
        const nextHistory = history ?? String(query("SELECT lower(hex(randomblob(16))) AS history")[0]!.history);
        if (!/^[0-9a-f]{32}$/u.test(nextHistory))
          throw new TaskEventStoreError("invalid_write_plan", "replication history must be a 128-bit hexadecimal id");
        const revision = readRevision(prepareCached);
        query("UPDATE replication_state SET history=?,sequence=0 WHERE singleton=1", [nextHistory]);
        query("DELETE FROM replication_log");
        query("INSERT INTO replication_log(sequence,revision,outcome_op_id,writer_json) VALUES(0,?,NULL,NULL)", [
          revision,
        ]);
        return readReplicationPosition(query);
      }),
    pruneReplicationLog: (throughSequence) => {
      query(
        "DELETE FROM replication_log WHERE sequence<? AND sequence<(SELECT sequence FROM replication_state WHERE singleton=1)",
        [throughSequence],
      );
    },
    mergeReplicationLogRows: (rows, retentionWindowCommits) =>
      transaction(() => {
        const headSeq = readReplicationPosition(query).sequence,
          minSeq = Math.max(0, headSeq - retentionWindowCommits);
        for (const row of rows) {
          if (row.sequence < minSeq || row.sequence > headSeq) continue;
          query(
            "INSERT OR IGNORE INTO replication_log(sequence, revision, outcome_op_id, writer_json) VALUES (?, ?, ?, ?)",
            [row.sequence, row.revision, row.outcomeOpId, row.writerJson],
          );
        }
      }),
    replicationCommits: (after, limit) =>
      transaction(
        () => readReplicationCommits(query, after, limit, outcome, (from, count) => readEventRows(query, from, count)),
        true,
      ),
    applyReplicationCommit: (commit, blobs) => {
      return transaction(() => {
        assertSqliteMigrationWritable(db);
        const current = readReplicationPosition(query);
        // The remote stream can replay an acknowledged prefix, but cannot skip or cross histories.
        if (commit.position.history !== current.history)
          throw new TaskEventStoreError("revision_conflict", "replication history differs");
        if (commit.position.sequence <= current.sequence) return current;
        if (commit.position.sequence !== current.sequence + 1)
          throw new TaskEventStoreError("revision_conflict", "replication sequence gap");
        const supplied = new Map(blobs.map((blob) => [blob.sha256, blob]));
        let revision = current.revision;
        for (const row of commit.events) {
          if (row.revision !== ++revision)
            throw new TaskEventStoreError("revision_conflict", "replication revision gap");
          const event = JSON.parse(row.eventJson) as CanonicalEventV1;
          persistContentObjects(objectRoots, [event], supplied);
          insertEvent.run(row.revision, row.opId, row.eventJson, row.digest, row.occurredAt, row.recordedAt);
          applyEventQueryRefs(query, event);
          applyDerivedGuards(db, event);
          applyDocumentHeads(query, event);
        }
        if (revision !== commit.position.revision)
          throw new TaskEventStoreError("revision_conflict", "replication revision gap");
        query("UPDATE ledger_meta SET revision=? WHERE singleton=1", [commit.position.revision]);
        const result = commit.outcome;
        if (result)
          query(
            "INSERT INTO command_outcome(op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,recorded_at) VALUES(?,?,?,?,?,?,?,?)",
            [
              result.opId,
              result.status,
              result.firstRevision,
              result.lastRevision,
              result.intentDigest,
              result.summary,
              result.rejectionCode,
              result.recordedAt,
            ],
          );
        persistWriterLease(commit.writer);
        return recordReplicationCommit(query, result?.opId ?? null, commit.writer);
      });
    },
    claimWriter,
    releaseWriter,
    writerFence: () => {
      const writer = readWriter(prepareCached, repoId);
      return writer ? { repoId, ...writer } : null;
    },
    appendCommand,
    runWriteTransaction: (run) => transaction(run),
    beginReplicaSeedScratch: () => {
      query("PRAGMA temp_store=FILE");
      query("DROP TABLE IF EXISTS seed_event");
      query(
        "CREATE TEMP TABLE seed_event(ordinal INTEGER PRIMARY KEY, event_json TEXT NOT NULL, recorded_at TEXT NOT NULL)",
      );
    },
    insertReplicaSeedEvents: (rows) => {
      if (rows.length === 0) return;
      transaction(() => {
        for (const row of rows)
          query("INSERT INTO seed_event(ordinal, event_json, recorded_at) VALUES (?,?,?)", [
            row.ordinal,
            row.eventJson,
            row.recordedAt,
          ]);
      });
    },
    readReplicaSeedEventRange: (firstOrdinal, lastOrdinal) =>
      query("SELECT event_json, recorded_at FROM seed_event WHERE ordinal>=? AND ordinal<=? ORDER BY ordinal", [
        firstOrdinal,
        lastOrdinal,
      ]).map((row) => ({ eventJson: String(row.event_json), recordedAt: String(row.recorded_at) })),
    clearReplicaSeedScratch: () => {
      query("DROP TABLE IF EXISTS seed_event");
    },
    appendValidatedBundle: ({ events, intent, ...input }) => {
      const eventBytes = events.map(serializeCanonicalEventUnchecked),
        terminal = events.at(-1)!;
      return appendCommand(
        {
          ...input,
          events,
          intent: intent?.(eventBytes) ?? {
            opId: terminal.opId,
            intentDigest: `sha256:${sha256Text(JSON.stringify(eventBytes))}`,
            summary: terminal.type,
          },
        },
        eventBytes,
      );
    },
    outcome,
    readCommandOutcome: (opId) => readCommandOutcome(prepareCached, query, opId),
    outcomes: () => readOutcomes(db, query),
    metadata: () => readMetadata(query),
    eventRows: () => readEventRows(query),
    eventRowPage: (afterRevision, limit) => {
      const rows = readEventRows(query, afterRevision, limit);
      return { rows, done: (rows.at(-1)?.revision ?? afterRevision) >= readRevision(prepareCached) };
    },
    readContentObject: (sha256) => firstContentObject(objectRoots, (root) => readContentObject(root, sha256)),
    readVerifiedContentObject: (sha256) => readVerifiedContentObject(objectRoots, sha256),
    rememberContentObjects: (blobs) => rememberPersistedContentObjects(objectRoot, blobs),
    readContentObjectRange: (sha256, offset, maxBytes) =>
      firstContentObject(objectRoots, (root) => readContentObjectRange(root, sha256, offset, maxBytes)),
    readContentObjectSize: (sha256) => firstContentObject(objectRoots, (root) => contentObjectSize(root, sha256)),
    contentObjectDigests: () =>
      objectRoots.length === 1
        ? listContentObjectDigests(objectRoot)
        : [...new Set(objectRoots.flatMap(listContentObjectDigests))].sort(),
    revision: () => readRevision(prepareCached),
    events: () =>
      query("SELECT event_json FROM event ORDER BY revision").map(
        (row) => JSON.parse(String(row.event_json)) as CanonicalEventV1,
      ),
    event: (opId) => readEvent(query, "op_id", opId),
    eventById: (eventId) =>
      readEvent(
        query,
        hasScalarColumns ? "event_id" : "json_extract(event_json, '$.eventId')",
        eventId,
        "ORDER BY revision LIMIT 1",
      ),
    eventAtRevision: (revision) => readEvent(query, "revision", revision),
    eventsByRevisions: (revisions) => {
      if (revisions.length === 0) return new Map();
      const unique = [...new Set(revisions)];
      const rows =
        unique.length === 1
          ? query("SELECT revision, event_json FROM event WHERE revision=?", [unique[0]!])
          : query("SELECT revision, event_json FROM event WHERE revision IN (SELECT value FROM json_each(?))", [
              JSON.stringify(unique),
            ]);
      const result = new Map<number, CanonicalEventV1>();
      for (const row of rows) result.set(Number(row.revision), JSON.parse(String(row.event_json)) as CanonicalEventV1);
      return result;
    },
    firstEntityEvent: (ref) => {
      const row = query(
        "SELECT e.event_json FROM event_query_entity r JOIN event e ON e.revision=r.revision WHERE r.ref=? ORDER BY r.revision LIMIT 1",
        [ref],
      ).at(0);
      return row ? (JSON.parse(String(row.event_json)) as CanonicalEventV1) : null;
    },
    eventIdentity: (opId) => readEventIdentity(query, "op_id", opId),
    headIdentity: () =>
      eventIdentityFromRow(
        query(
          "SELECT revision, op_id, digest FROM event WHERE revision=(SELECT revision FROM ledger_meta WHERE singleton=1)",
        ).at(0),
      ),
    eventIdentityAtRevision: (revision) => readEventIdentity(query, "revision", revision),
    documentHead: (documentPath, includeTerminalPreimage) =>
      readDocumentHead(query, documentPath, includeTerminalPreimage),
    readDocumentRetirementRevision: (documentPath) => {
      const row = query("SELECT revision FROM document_head WHERE path=? AND sha256 IS NULL", [documentPath]).at(0);
      return row ? Number(row.revision) : null;
    },
    directoryClaims: () => readSqliteDirectoryClaims(query),
    documentHeads: () =>
      query("SELECT path, sha256, size, node_kind FROM document_head ORDER BY path").map((row) => ({
        path: String(row.path),
        sha256: row.sha256 === null ? null : String(row.sha256),
        size: row.size === null ? null : Number(row.size),
        nodeKind: row.node_kind === null ? null : (String(row.node_kind) as SqliteDocumentHead["nodeKind"]),
      })),
    eventsAfter: (revision, limit = 4096) =>
      query("SELECT event_json FROM event WHERE revision>? ORDER BY revision LIMIT ?", [revision, limit]).map(
        (row) => JSON.parse(String(row.event_json)) as CanonicalEventV1,
      ),
    eventsBefore: (revision, limit = 4096) =>
      query("SELECT event_json FROM event WHERE revision<? ORDER BY revision DESC LIMIT ?", [revision, limit]).map(
        (row) => JSON.parse(String(row.event_json)) as CanonicalEventV1,
      ),
    attachMigrationScanWatermarks: () =>
      new Map(
        query("SELECT migration, revision FROM attach_migration_scan_meta").map(
          (row) => [String(row.migration), Number(row.revision)] as const,
        ),
      ),
    recordAttachMigrationScanWatermarks: (watermarks) =>
      transaction(() => {
        for (const { migration, revision } of watermarks)
          query(
            "INSERT INTO attach_migration_scan_meta(migration, revision) VALUES (?, ?) " +
              "ON CONFLICT(migration) DO UPDATE SET revision=excluded.revision",
            [migration, revision],
          );
      }),
    queryEvents: (input) => queryEvents(query, input, hasScalarColumns),
    readEventWindow: (input) =>
      transaction(
        () =>
          readSqliteEventWindow(
            path.resolve(databasePath),
            readRevision(prepareCached),
            query,
            (sql, values) => prepareCached(sql).iterate(...values),
            input,
          ),
        true,
      ),
    readEntityDeclarations: (input) => transaction(() => readSqliteEntityDeclarations(query, input), true),
    gitOutboxState: () => {
      if (!hasOutbox)
        hasOutbox = query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='git_outbox' LIMIT 1").length > 0;
      if (!hasOutbox) {
        const writer = readWriter(prepareCached, repoId);
        return {
          pendingRevision: readRevision(prepareCached),
          pendingEpoch: writer?.epoch ?? 0,
          pendingHolder: writer?.holder ?? "",
          publishedRevision: 0,
          publishedCommitSha: null,
          baselines: new Map(),
        };
      }
      const row = query(
          "SELECT pending_revision, pending_epoch, pending_holder, published_revision, published_commit_sha FROM git_outbox WHERE singleton=1",
        ).at(0),
        baselines = new Map(
          query("SELECT logical_path, fingerprint, preserve FROM git_outbox_baseline").map((entry) => [
            String(entry.logical_path),
            { fingerprint: String(entry.fingerprint), preserve: Number(entry.preserve) === 1 },
          ]),
        );
      return {
        pendingRevision: row ? Number(row.pending_revision) : readRevision(prepareCached),
        pendingEpoch: row ? Number(row.pending_epoch) : 0,
        pendingHolder: row ? String(row.pending_holder) : "",
        publishedRevision: row ? Number(row.published_revision) : 0,
        publishedCommitSha: row && row.published_commit_sha !== null ? String(row.published_commit_sha) : null,
        baselines,
      };
    },
    markGitOutboxPublished: ({ revision, commitSha, settledPaths, clearBaselines }) =>
      transaction(() => {
        const now = new Date().toISOString();
        query(
          "INSERT INTO git_outbox(singleton, pending_revision, pending_epoch, pending_holder, published_revision, published_commit_sha, updated_at) " +
            "VALUES (1, ?, 0, '', ?, ?, ?) " +
            "ON CONFLICT(singleton) DO UPDATE SET " +
            "published_revision=MAX(published_revision, excluded.published_revision), " +
            "published_commit_sha=CASE WHEN excluded.published_revision>=published_revision THEN COALESCE(excluded.published_commit_sha, published_commit_sha) ELSE published_commit_sha END, " +
            "updated_at=excluded.updated_at",
          [revision, revision, commitSha, now],
        );
        if (clearBaselines)
          // A canonical append may advance the outbox while Git is publishing this cut.
          // Keep its durable baselines until the follower has reached that newer revision.
          query(
            "DELETE FROM git_outbox_baseline WHERE (SELECT pending_revision FROM git_outbox WHERE singleton=1)<=?",
            [revision],
          );
        else if (settledPaths?.length)
          for (const target of settledPaths) query("DELETE FROM git_outbox_baseline WHERE logical_path=?", [target]);
      }),
    readSnapshot: <A>(run: () => A): A => transaction(run, true),
    verifyRevisionContinuity: (throughRevision) => {
      if (!Number.isInteger(throughRevision) || throughRevision < 0)
        throw new TaskEventStoreError("invalid_store", "continuity check revision bound is invalid");
      if (throughRevision === 0) return { continuous: true };
      return transaction(() => {
        const minRow = query("SELECT MIN(revision) AS min_rev FROM event").at(0),
          maxRow = query("SELECT MAX(revision) AS max_rev FROM event").at(0),
          minRev = minRow?.min_rev === null || minRow?.min_rev === undefined ? null : Number(minRow.min_rev),
          maxRev = maxRow?.max_rev === null || maxRow?.max_rev === undefined ? null : Number(maxRow.max_rev);
        // Fast path: when the entire table is contiguous 1..M with M >= throughRevision,
        // COUNT(*) scans the small UNIQUE op_id covering index without reading event_json pages.
        if (minRev === 1 && maxRev !== null && maxRev >= throughRevision) {
          const totalCount = Number(query("SELECT COUNT(*) AS count FROM event").at(0)?.count ?? 0);
          if (totalCount === maxRev) return { continuous: true };
        }
        // Range aggregate handles tables with gaps above throughRevision or non-positive revisions.
        const rangeRow = query(
            "SELECT COUNT(*) AS count, MIN(revision) AS min_rev, MAX(revision) AS max_rev FROM event WHERE revision >= 1 AND revision <= ?",
            [throughRevision],
          ).at(0),
          rangeCount = Number(rangeRow?.count ?? 0),
          rangeMin = rangeRow?.min_rev === null || rangeRow?.min_rev === undefined ? null : Number(rangeRow.min_rev),
          rangeMax = rangeRow?.max_rev === null || rangeRow?.max_rev === undefined ? null : Number(rangeRow.max_rev);
        if (rangeCount === throughRevision && rangeMin === 1 && rangeMax === throughRevision)
          return { continuous: true };
        if (rangeCount === 0 || rangeMin === null)
          return { continuous: false, missingRange: { from: 1, to: throughRevision } };
        if (rangeMin > 1)
          return { continuous: false, missingRange: { from: 1, to: Math.min(throughRevision, rangeMin - 1) } };
        const gapRow = query(
          "SELECT revision, next_rev FROM (" +
            "SELECT revision, LEAD(revision) OVER (ORDER BY revision) AS next_rev " +
            "FROM event WHERE revision >= 1 AND revision <= ?" +
            ") WHERE next_rev IS NULL OR next_rev > revision + 1 ORDER BY revision LIMIT 1",
          [throughRevision],
        ).at(0);
        const beforeGap = gapRow ? Number(gapRow.revision) : 0,
          nextRev = gapRow?.next_rev === null || gapRow?.next_rev === undefined ? null : Number(gapRow.next_rev),
          from = beforeGap + 1,
          to = nextRev === null ? throughRevision : Math.min(throughRevision, nextRev - 1);
        return { continuous: false, missingRange: { from, to } };
      }, true);
    },
    close: registerLedgerClose(databasePath, db, () => {
      statementCache.clear();
    }),
  };
}

export function migrateEventsToSqlite(input: {
  readonly store: SqliteEventStore;
  readonly repoId: string;
  readonly events: readonly CanonicalEventV1[];
  readonly holder?: string;
  readonly epoch?: number;
  readonly verifyExact?: boolean;
  readonly beforeEvent?: (revision: number) => void;
}): { readonly migrated: number; readonly revision: number } {
  const fence = {
    repoId: input.repoId,
    holder: input.holder ?? "generation-migrator",
    epoch: input.epoch ?? 1,
  };
  input.store.claimWriter(fence);
  const existingRevision = input.store.revision();
  if (existingRevision > input.events.length)
    throw new TaskEventStoreError("invalid_store", "SQLite migration revision exceeds the source stream");
  for (const event of input.events.slice(existingRevision)) {
    input.beforeEvent?.(event.workspaceRevision);
    const eventJson = serializePersistedCanonicalEvent(event),
      intentDigest = `sha256:${sha256Text(eventJson)}` as const;
    input.store.appendCommand({
      fence,
      intent: { opId: event.opId, intentDigest, summary: event.type },
      events: [event],
    });
  }
  const revision = input.store.revision();
  if (input.verifyExact === false) return { migrated: revision - existingRevision, revision };
  const stored = input.store.events();
  if (stored.length !== input.events.length || stored.at(-1)?.workspaceRevision !== stored.length)
    throw new TaskEventStoreError("invalid_store", "SQLite migration count and maximum revision differ");
  for (const [index, event] of input.events.entries()) {
    const storedBytes = serializePersistedCanonicalEvent(stored[index]!),
      sourceBytes = serializePersistedCanonicalEvent(event);
    if (storedBytes !== sourceBytes)
      throw new TaskEventStoreError("invalid_store", `SQLite migration digest differs at revision ${index + 1}`);
  }
  return { migrated: revision - existingRevision, revision };
}
function createSchema(db: DatabaseSync, query: SqliteQuery, repoId: string, generation: number): void {
  /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(/* @gate-identity state-store/legacy.d5068e91042a38cf */ /* @gate-identity state-store/legacy.d2253cae197ef511 */ /* @gate-identity state-store/legacy.0d678c70eb1f4246 */ /* @gate-identity state-store/legacy.4a8e384c96b2e9ff */ /* @gate-identity state-store/legacy.06e334e7605fae0f */ /* @gate-identity state-store/legacy.93a85f801da561ac */ /* @gate-identity state-store/legacy.7354cb002c29c47c */ /* @gate-identity state-store/legacy.dcf25bb77d7445d4 */ /* @gate-identity state-store/legacy.01148556a80e2880 */ /* @gate-identity state-store/legacy.d595d265bebaa7e1 */ /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ `
    CREATE TABLE IF NOT EXISTS ledger_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), repo_id TEXT NOT NULL UNIQUE,
      generation INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS event (
      revision INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, event_json TEXT NOT NULL,
      digest TEXT NOT NULL, occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS event_event_id ON event(json_extract(event_json, '$.eventId'));
    CREATE INDEX IF NOT EXISTS event_type ON event(json_extract(event_json, '$.type'), revision DESC);
    CREATE INDEX IF NOT EXISTS event_actor_person
      ON event(json_extract(event_json, '$.actor.principal.personId'), revision DESC);
    CREATE INDEX IF NOT EXISTS event_actor_executor
      ON event(json_extract(event_json, '$.actor.executor.id'), revision DESC);
    CREATE INDEX IF NOT EXISTS event_occurred_at ON event(occurred_at, revision DESC);
    CREATE INDEX IF NOT EXISTS event_occurred_at_ms_revision
      ON event(${SQLITE_OCCURRED_AT_MS_SQL}, revision ASC);
    CREATE TABLE IF NOT EXISTS event_query_entity (
      revision INTEGER NOT NULL REFERENCES event(revision), ref TEXT NOT NULL, entity_id TEXT NOT NULL,
      PRIMARY KEY(revision, ref)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS event_query_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL CHECK(revision>=0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS document_head (
      path TEXT PRIMARY KEY, sha256 TEXT, size INTEGER, node_kind TEXT,
      revision INTEGER NOT NULL,
      CHECK(
        (sha256 IS NULL AND size IS NULL AND node_kind IS NULL)
        OR (sha256 IS NOT NULL AND size >= 0 AND node_kind IN ('file','symbolic-link'))
      )
    ) STRICT;
    CREATE TABLE IF NOT EXISTS document_head_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL CHECK(revision>=0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attach_migration_scan_meta (
      migration TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>=0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS command_outcome (
      op_id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('accepted_durable','rejected')),
      first_revision INTEGER, last_revision INTEGER, intent_digest TEXT NOT NULL,
      intent_summary TEXT NOT NULL, rejection_code TEXT,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      CHECK(
        (status='accepted_durable' AND rejection_code IS NULL)
        OR (status='rejected' AND rejection_code IS NOT NULL)
      )
    ) STRICT;
    CREATE INDEX IF NOT EXISTS command_outcome_revision ON command_outcome(last_revision, first_revision);
    CREATE TABLE IF NOT EXISTS writer_lease (
      repo_id TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lease_cas (
      task_id TEXT PRIMARY KEY, lease_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lease_interval (
      task_id TEXT NOT NULL, execution_id TEXT NOT NULL, acquired_revision INTEGER NOT NULL,
      released_revision INTEGER, holder_json TEXT NOT NULL, previous_holder_json TEXT,
      lease_expires_at TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY(task_id, execution_id, acquired_revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS git_outbox (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      pending_revision INTEGER NOT NULL DEFAULT 0 CHECK(pending_revision>=0),
      pending_epoch INTEGER NOT NULL DEFAULT 0 CHECK(pending_epoch>=0),
      pending_holder TEXT NOT NULL DEFAULT '',
      published_revision INTEGER NOT NULL DEFAULT 0 CHECK(published_revision>=0),
      published_commit_sha TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS git_outbox_baseline (
      logical_path TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      preserve INTEGER NOT NULL CHECK(preserve IN (0,1))
    ) STRICT;
    ${REPLICATION_LOG_SQL}
    ${SQLITE_DECLARATION_INDEX_DDL}
  `);
  /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.prepare(
    "INSERT OR IGNORE INTO ledger_meta(singleton, repo_id, generation, revision) " + "VALUES (1, ?, ?, 0)",
  ).run(repoId, generation);
  query(
    "INSERT OR IGNORE INTO git_outbox(singleton, pending_revision, pending_epoch, pending_holder, published_revision, published_commit_sha) VALUES (1, 0, 0, '', 0, NULL)",
  );
  query(
    "INSERT OR IGNORE INTO replication_log SELECT 0,revision,NULL,NULL FROM ledger_meta JOIN replication_state USING(singleton) WHERE sequence=0",
  );
  const meta = /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db
    .prepare("SELECT repo_id, generation FROM ledger_meta WHERE singleton=1")
    .get()!;
  if (meta.repo_id !== repoId || Number(meta.generation) !== generation)
    throw new TaskEventStoreError(
      "repo_mismatch",
      "SQLite ledger metadata belongs to another repository or generation",
    );
}
const EVENT_SCALAR_GENERATED_COLUMNS = [
  {
    name: "event_id",
    indexName: "event_scalar_event_id",
    ddl: "ALTER TABLE event ADD COLUMN event_id TEXT GENERATED ALWAYS AS (json_extract(event_json, '$.eventId')) VIRTUAL",
    index: "CREATE INDEX IF NOT EXISTS event_scalar_event_id ON event(event_id)",
  },
  {
    name: "event_type",
    indexName: "event_scalar_type",
    ddl: "ALTER TABLE event ADD COLUMN event_type TEXT GENERATED ALWAYS AS (json_extract(event_json, '$.type')) VIRTUAL",
    index: "CREATE INDEX IF NOT EXISTS event_scalar_type ON event(event_type, revision DESC)",
  },
  {
    name: "actor_person_id",
    indexName: "event_scalar_actor_person",
    ddl: "ALTER TABLE event ADD COLUMN actor_person_id TEXT GENERATED ALWAYS AS (json_extract(event_json, '$.actor.principal.personId')) VIRTUAL",
    index: "CREATE INDEX IF NOT EXISTS event_scalar_actor_person ON event(actor_person_id, revision DESC)",
  },
  {
    name: "actor_executor_id",
    indexName: "event_scalar_actor_executor",
    ddl: "ALTER TABLE event ADD COLUMN actor_executor_id TEXT GENERATED ALWAYS AS (json_extract(event_json, '$.actor.executor.id')) VIRTUAL",
    index: "CREATE INDEX IF NOT EXISTS event_scalar_actor_executor ON event(actor_executor_id, revision DESC)",
  },
] as const;

function probeEventScalarGeneratedColumns(db: DatabaseSync): boolean {
  const columns = new Set(
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ (
      db.prepare("PRAGMA table_xinfo(event)").all() as readonly { readonly name?: unknown }[]
    ).map((row) => String(row.name ?? "")),
  );
  if (!EVENT_SCALAR_GENERATED_COLUMNS.every((col) => columns.has(col.name))) return false;
  const indexes = new Set(
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='event'").all() as readonly {
        readonly name?: unknown;
      }[]
    ).map((row) => String(row.name ?? "")),
  );
  return EVENT_SCALAR_GENERATED_COLUMNS.every((col) => indexes.has(col.indexName));
}

function ensureEventScalarGeneratedColumns(db: DatabaseSync): void {
  if (probeEventScalarGeneratedColumns(db)) return;
  // Never run multi-gigabyte synchronous CREATE INDEX scans during attach on an already-populated
  // legacy ledger that already carries the legacy json_extract expression indexes; install the
  // Expand-Only VIRTUAL scalar columns and indexes immediately on fresh/empty ledgers.
  const hasExistingRows =
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db
      .prepare("SELECT 1 FROM event LIMIT 1")
      .get() !== undefined;
  if (hasExistingRows) return;
  const columns = new Set(
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ (
      db.prepare("PRAGMA table_xinfo(event)").all() as readonly { readonly name?: unknown }[]
    ).map((row) => String(row.name ?? "")),
  );
  for (const col of EVENT_SCALAR_GENERATED_COLUMNS) {
    if (!columns.has(col.name)) {
      /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
        col.ddl,
      );
    }
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(
      col.index,
    );
  }
}

function ensureEventQueryIndexes(query: SqliteQuery): void {
  query("CREATE INDEX IF NOT EXISTS event_query_entity_ref ON event_query_entity(ref, revision DESC)");
  query("CREATE INDEX IF NOT EXISTS event_query_entity_id ON event_query_entity(entity_id, revision DESC)");
}
type SqlitePrepare = (sql: string) => ReturnType<DatabaseSync["prepare"]>;
type SqliteQuery = (
  sql: string,
  values?: readonly (string | number | null)[],
) => Record<string, import("node:sqlite").SQLOutputValue>[];
type OpenProgress = (progress: { readonly applied: number; readonly total: number }) => void;
type SqliteRowIterator = (sql: string, values?: readonly (string | number | null)[]) => Iterable<SqliteRow>;
function assertMetadata(query: SqliteQuery, repoId: string, generation: number): void {
  const metadata = readMetadata(query);
  if (metadata.repoId !== repoId || metadata.generation !== generation)
    throw new TaskEventStoreError("repo_mismatch", "SQLite ledger belongs to another repository or generation");
}
function readEvent(
  query: SqliteQuery,
  column: "op_id" | "revision" | "event_id" | "json_extract(event_json, '$.eventId')",
  value: string | number,
  suffix = "",
): CanonicalEventV1 | null {
  const row = query(`SELECT event_json FROM event WHERE ${column}=? ${suffix}`, [value]).at(0);
  return row ? (JSON.parse(String(row.event_json)) as CanonicalEventV1) : null;
}
function queryEvents(
  query: SqliteQuery,
  input: {
    readonly type?: string;
    readonly entity?: string;
    readonly actor?: string;
    readonly after?: string;
    readonly before?: string;
    readonly revisionBound?: number;
    readonly limit: number;
  },
  hasScalarColumns = false,
): readonly CanonicalEventV1[] {
  const clauses: string[] = [],
    values: (string | number)[] = [];
  const equal = (expression: string, value: string | number) => {
    clauses.push(`${expression}=?`);
    values.push(value);
  };
  if (input.type !== undefined)
    equal(hasScalarColumns ? "event_type" : "json_extract(event_json, '$.type')", input.type);
  if (input.actor !== undefined) {
    clauses.push(
      hasScalarColumns
        ? "(actor_person_id=? OR actor_executor_id=?)"
        : "(json_extract(event_json, '$.actor.principal.personId')=? " +
            "OR json_extract(event_json, '$.actor.executor.id')=?)",
    );
    values.push(input.actor, input.actor);
  }
  if (input.after !== undefined) {
    clauses.push("occurred_at>=?");
    values.push(input.after);
  }
  if (input.before !== undefined) {
    clauses.push("occurred_at<=?");
    values.push(input.before);
  }
  if (input.revisionBound !== undefined) {
    clauses.push("revision<?");
    values.push(input.revisionBound);
  }
  if (input.entity !== undefined) {
    const fullRef = input.entity.includes("/");
    clauses.push(`revision IN (SELECT revision FROM event_query_entity WHERE ${fullRef ? "ref" : "entity_id"}=?)`);
    values.push(input.entity);
  }
  values.push(input.limit);
  return query(
    `SELECT event_json FROM event${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ` +
      "ORDER BY revision DESC LIMIT ?",
    values,
  ).map((row) => JSON.parse(String(row.event_json)) as CanonicalEventV1);
}
function readEventIdentity(
  query: SqliteQuery,
  column: "op_id" | "revision",
  value: string | number,
): SqliteEventIdentity | null {
  return eventIdentityFromRow(query(`SELECT revision, op_id, digest FROM event WHERE ${column}=?`, [value]).at(0));
}
function eventIdentityFromRow(row: SqliteRow | undefined): SqliteEventIdentity | null {
  return row
    ? { revision: Number(row.revision), opId: String(row.op_id), eventDigest: String(row.digest) as `sha256:${string}` }
    : null;
}
function applyDerivedGuards(db: DatabaseSync, event: CanonicalEventV1): void {
  if (event.schema !== "task-event/v1") return;
  if (event.type === "execution_started") replayClaim(db, event);
  if (event.type === "execution_stewardship_transferred") replayStewardshipTransfer(db, event);
  if (event.type === "lease_renewed") replayRenew(db, event);
  if (
    (event.type === "execution_submitted" && event.payload.supersedesSubmissionId === undefined) ||
    event.type === "lease_released" ||
    event.type === "task_completion_generation_retired"
  )
    replayRelease(db, event.taskId, event.payload.execution.executionId, event.workspaceRevision);
}
function applyDocumentHeads(query: SqliteQuery, event: CanonicalEventV1, updateWatermark = true): void {
  const upsert = (values: readonly (string | number | null)[]) =>
    query(
      "INSERT INTO document_head(path, sha256, size, node_kind, revision) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256, size=excluded.size, " +
        "node_kind=excluded.node_kind, revision=excluded.revision",
      values,
    );
  for (const claim of canonicalDocumentClaims(event))
    upsert([
      claim.path,
      claim.sha256,
      claim.size,
      documentNodeKind(canonicalDocumentMode(event, claim.path)),
      event.workspaceRevision,
    ]);
  for (const retirement of canonicalDocumentRetirements(event))
    upsert([retirement.path, null, null, null, event.workspaceRevision]);
  if (updateWatermark) updateDocumentHeadWatermark(query, event.workspaceRevision);
}
function updateDocumentHeadWatermark(query: SqliteQuery, revision: number): void {
  query(
    "INSERT INTO document_head_meta(singleton, revision) VALUES (1, ?) " +
      "ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision",
    [revision],
  );
}
function applyEventQueryRefs(query: SqliteQuery, event: CanonicalEventV1, updateWatermark = true): void {
  if (updateWatermark) applySqliteDeclarationIndex(query, event);
  for (const ref of canonicalEventEntityRefs(event))
    query("INSERT OR IGNORE INTO event_query_entity(revision, ref, entity_id) VALUES (?, ?, ?)", [
      event.workspaceRevision,
      ref,
      ref.slice(ref.lastIndexOf("/") + 1),
    ]);
  if (updateWatermark) updateEventQueryWatermark(query, event.workspaceRevision);
}
function updateEventQueryWatermark(query: SqliteQuery, revision: number): void {
  query(
    "INSERT INTO event_query_meta(singleton, revision) VALUES (1, ?) " +
      "ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision",
    [revision],
  );
}
function backfillEventQueryRefs(query: SqliteQuery, iterate: SqliteRowIterator, onProgress?: OpenProgress): void {
  const indexed = Number(query("SELECT revision FROM event_query_meta WHERE singleton=1").at(0)?.revision ?? 0),
    head = Number(query("SELECT revision FROM ledger_meta WHERE singleton=1").at(0)!.revision);
  if (indexed > head) throw new TaskEventStoreError("invalid_store", "event query index is ahead of the ledger");
  if (indexed === head) return;
  const total = head - indexed;
  let count = 0,
    lastRevision = indexed;
  for (const row of iterate("SELECT event_json FROM event WHERE revision>? ORDER BY revision", [indexed])) {
    applyEventQueryRefs(query, JSON.parse(String(row.event_json)) as CanonicalEventV1, false);
    count += 1;
    lastRevision = Number(JSON.parse(String(row.event_json)).workspaceRevision);
    if (count % 256 === 0) onProgress?.({ applied: count, total });
  }
  if (lastRevision !== head)
    throw new TaskEventStoreError(
      "invalid_store",
      `event query backfill ended at revision ${lastRevision}, expected ${head}`,
    );
  updateEventQueryWatermark(query, head);
  onProgress?.({ applied: count, total });
}
function backfillDocumentHeads(query: SqliteQuery, iterate: SqliteRowIterator, onProgress?: OpenProgress): void {
  const indexed = Number(query("SELECT revision FROM document_head_meta WHERE singleton=1").at(0)?.revision ?? 0),
    head = Number(query("SELECT revision FROM ledger_meta WHERE singleton=1").at(0)!.revision);
  if (indexed > head) throw new TaskEventStoreError("invalid_store", "document head index is ahead of the ledger");
  if (indexed === head) return;
  const total = head - indexed;
  let count = 0,
    lastRevision = indexed;
  for (const row of iterate("SELECT event_json FROM event WHERE revision>? ORDER BY revision", [indexed])) {
    applyDocumentHeads(query, JSON.parse(String(row.event_json)) as CanonicalEventV1, false);
    count += 1;
    lastRevision = Number(JSON.parse(String(row.event_json)).workspaceRevision);
    if (count % 256 === 0) onProgress?.({ applied: count, total });
  }
  if (lastRevision !== head)
    throw new TaskEventStoreError(
      "invalid_store",
      `document head backfill ended at revision ${lastRevision}, expected ${head}`,
    );
  updateDocumentHeadWatermark(query, head);
  onProgress?.({ applied: count, total });
}
function readDocumentHead(
  query: SqliteQuery,
  documentPath: string,
  includeTerminalPreimage = false,
): SqliteDocumentHead | "retired" | undefined {
  const row = query("SELECT sha256, size, node_kind, revision FROM document_head WHERE path=?", [documentPath]).at(0);
  if (!row) return undefined;
  if (row.sha256 === null) {
    if (includeTerminalPreimage) {
      // A terminal Decision both claims its latest bytes and leaves the working set. Its
      // exact accepting event still owns the replacement base; an older blob cannot authorize it.
      const accepted = query("SELECT event_json FROM event WHERE revision=?", [Number(row.revision)]).at(0),
        event = accepted ? (JSON.parse(String(accepted.event_json)) as CanonicalEventV1) : null,
        claim =
          event?.schema === "decision-event/v1"
            ? event.payload.decisionDocumentClaim.path === documentPath
              ? event.payload.decisionDocumentClaim
              : event.type === "decision_review_recorded"
                ? event.payload.carriedDocumentClaims?.find((candidate) => candidate.path === documentPath)?.candidate
                : undefined
            : undefined;
      if (claim) return { sha256: claim.sha256, size: claim.size, nodeKind: "file" };
    }
    return "retired";
  }
  return {
    sha256: String(row.sha256),
    size: Number(row.size),
    nodeKind: String(row.node_kind) as SqliteDocumentHead["nodeKind"],
  };
}

function assertFenceShape(fence: SqliteWriterFence, repoId: string): void {
  if (fence.repoId !== repoId || !fence.holder || !Number.isSafeInteger(fence.epoch) || fence.epoch < 1)
    throw new TaskEventStoreError("invalid_write_plan", "SQLite writer fence is invalid");
}

function readWriter(
  prepare: SqlitePrepare,
  repoId: string,
): { readonly holder: string; readonly epoch: number } | null {
  const row = prepare("SELECT holder, epoch FROM writer_lease WHERE repo_id=?").get(repoId);
  return row ? { holder: String(row.holder), epoch: Number(row.epoch) } : null;
}

function readMetadata(query: SqliteQuery): SqliteLedgerMetadata {
  const row = query("SELECT repo_id, generation, revision FROM ledger_meta WHERE singleton=1").at(0)!;
  return { repoId: String(row.repo_id), generation: Number(row.generation), revision: Number(row.revision) };
}

function readEventRows(query: SqliteQuery, afterRevision = 0, limit = -1): readonly SqliteEventRow[] {
  return query(
    "SELECT revision, op_id, event_json, digest, occurred_at, recorded_at FROM event WHERE revision > ? ORDER BY revision LIMIT ?",
    [afterRevision, limit],
  ).map((row) => ({
    revision: Number(row.revision),
    opId: String(row.op_id),
    eventJson: String(row.event_json),
    occurredAt: String(row.occurred_at),
    recordedAt: String(row.recorded_at),
    digest: String(row.digest) as `sha256:${string}`,
  }));
}

function readOutcomes(_db: DatabaseSync, query: SqliteQuery): readonly SqliteCommandOutcome[] {
  const rows = query(
      "SELECT outcome.rowid AS outcome_rowid, outcome.*, event.op_id AS member_op_id " +
        "FROM command_outcome outcome LEFT JOIN event " +
        "ON event.revision BETWEEN outcome.first_revision AND outcome.last_revision " +
        "ORDER BY outcome.rowid, event.revision",
    ),
    outcomes = new Map<number, SqliteCommandOutcome>();
  for (const row of rows) {
    const rowid = Number(row.outcome_rowid),
      current = outcomes.get(rowid),
      memberOpIds = row.member_op_id === null ? [] : [String(row.member_op_id)];
    if (current) {
      outcomes.set(rowid, { ...current, memberOpIds: [...current.memberOpIds, ...memberOpIds] });
      continue;
    }
    outcomes.set(rowid, outcomeFromRow(row, memberOpIds));
  }
  return [...outcomes.values()];
}

function readOutcome(prepare: SqlitePrepare, query: SqliteQuery, opId: string): SqliteCommandOutcome | null {
  const row = prepare(
    "SELECT op_id, status, first_revision, last_revision, intent_digest, " +
      "intent_summary, rejection_code, recorded_at " +
      "FROM command_outcome WHERE op_id=?",
  ).get(opId);
  if (!row) return null;
  return outcomeFromRow(row, outcomeMemberOpIds(query, row));
}

function outcomeFromRow(row: Record<string, unknown>, memberOpIds: readonly string[]): SqliteCommandOutcome {
  return {
    opId: String(row.op_id),
    status: row.status as SqliteCommandOutcome["status"],
    firstRevision: row.first_revision === null ? null : Number(row.first_revision),
    lastRevision: row.last_revision === null ? null : Number(row.last_revision),
    intentDigest: String(row.intent_digest) as `sha256:${string}`,
    summary: String(row.intent_summary),
    rejectionCode: row.rejection_code === null ? null : String(row.rejection_code),
    recordedAt: String(row.recorded_at),
    memberOpIds,
  };
}

function readCommandOutcome(prepare: SqlitePrepare, query: SqliteQuery, opId: string): SqliteCommandOutcome | null {
  const direct = readOutcome(prepare, query, opId);
  if (direct !== null) return direct;
  const event = query("SELECT revision FROM event WHERE op_id=?", [opId]).at(0);
  if (!event) return null;
  const revision = Number(event.revision),
    parent = query(
      "SELECT op_id FROM command_outcome " +
        "WHERE first_revision<=? AND last_revision>=? ORDER BY last_revision LIMIT 1",
      [revision, revision],
    ).at(0);
  return parent ? readOutcome(prepare, query, String(parent.op_id)) : null;
}

function outcomeMemberOpIds(query: SqliteQuery, row: Record<string, unknown>): readonly string[] {
  if (row.first_revision === null || row.last_revision === null) return [];
  const firstRevision = Number(row.first_revision),
    lastRevision = Number(row.last_revision);
  return query("SELECT op_id FROM event WHERE revision BETWEEN ? AND ? ORDER BY revision", [
    firstRevision,
    lastRevision,
  ]).map((event) => String(event.op_id));
}

function readRevision(prepare: SqlitePrepare): number {
  return Number(prepare("SELECT revision FROM ledger_meta WHERE singleton=1").get()!.revision);
}

export interface SqliteWalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

/**
 * Close all in-process handles on `databasePath`, run `PRAGMA wal_checkpoint(TRUNCATE)` with
 * `synchronous=FULL`, close the connection in `finally`, and fsync the main file when no frames
 * remain blocked. Ensures Windows releases every SQLite handle before snapshot cloning.
 */
export function checkpointSqliteLedgerAtPath(databasePath: string): SqliteWalCheckpointResult {
  closeSqliteEventStoresUnder(path.dirname(databasePath));
  const db =
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ new DatabaseSync(
      sqliteDatabasePath(databasePath),
    );
  let result: SqliteWalCheckpointResult;
  try {
    configureLedgerConnection(
      (sql) =>
        /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.exec(sql),
      false,
    );
    const row = /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db
      .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
      .get() as { readonly busy?: number; readonly log?: number; readonly checkpointed?: number } | undefined;
    result = {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  } finally {
    /* @gate-identity state-store/task.source.storage.src.store.sqlite-event-store.sqlite-database */ db.close();
  }
  if (result.busy === 0) syncFile(databasePath);
  return result;
}
