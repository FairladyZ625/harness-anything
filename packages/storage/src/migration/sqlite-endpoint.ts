import { localContentObjectFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { objectPath } from "../store/content-objects.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  canonicalEventContentClaims,
  canonicalLedgerCut,
} from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { recordStorageScopeSummary } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { sha256Bytes, sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { openSqliteEventStore, resolveActiveGeneration } from "../store/sqlite-event-store.ts";
import { sqliteDatabasePath, sqliteLedgerPath } from "../store/sqlite-ledger-layout.ts";
import { publishGenerationThreeActivation } from "../store/generation-three-activation.ts";
import { makeTaskProjection } from "../projection/rebuildable-task-projection.ts";
import { openReadOnlyFileHandle } from "../durable-file.ts";
import { readSqliteMigrationControl, ensureSqliteMigrationControl } from "./sqlite-control.ts";
import { assertMigrationValue, sameMigrationValue, validateStorageManifest } from "./manifest.ts";
import { auditMigrationProjection, migrationEventStream } from "./projection.ts";
import {
  MIGRATION_BLOB_BATCH_BYTES,
  MIGRATION_BLOB_BATCH_COUNT,
  MIGRATION_OUTCOME_BATCH_SIZE,
  createCanonicalStreamDigest,
  createMigrationBlobWriter,
  indexNdjsonFile,
  openNdjsonWriter,
  readNdjson,
  readVerifiedExportBlob,
  resolveExportPath,
  tupleFilesForIndex,
  type MigrationReplaySource,
} from "./stream-files.ts";
import {
  StorageMigrationError,
  type MigrationBlobEntry,
  type MigrationDocumentHead,
  type MigrationEndpoint,
  type MigrationEvent,
  type MigrationExportOptions,
  type MigrationOutcome,
  type MigrationTuple,
} from "./types.ts";
import type { PostgresEventStoreScope } from "../postgres/pg-event-store.ts";

export function openSqliteMigrationEndpoint(input: {
  readonly rootDir: string;
  readonly repoId: string;
  readonly scope: PostgresEventStoreScope;
  readonly role?: "source" | "target";
}): MigrationEndpoint {
  const databasePath = sqliteLedgerPath(input.rootDir, 3);
  if (
    input.role !== "target" &&
    (!existsSync(databasePath) ||
      !existsSync(`${databasePath}.activation.json`) ||
      resolveActiveGeneration({ rootInput: input.rootDir, repoId: input.repoId }) !== 3)
  )
    throw new StorageMigrationError(
      "storage_migration_source_not_active",
      "SQLite source must be the activated generation 3 authority",
    );
  const store = openSqliteEventStore({
      repoId: input.repoId,
      databasePath,
      generation: 3,
      conversionSourceGeneration: 2,
    }),
    db =
      /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ new DatabaseSync(
        sqliteDatabasePath(databasePath),
      );
  /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL",
  );
  ensureSqliteMigrationControl(db);
  const state = () => readSqliteMigrationControl(db),
    currentCut = () => canonicalLedgerCut(input.repoId, store.headIdentity()),
    hasOutcomeRows = () =>
      Boolean(
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db
          .prepare("SELECT 1 FROM command_outcome LIMIT 1")
          .get(),
      );

  const readTuple = async (options?: MigrationExportOptions): Promise<MigrationTuple> => {
    const scopeRow =
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db
          .prepare("SELECT scope_json FROM storage_migration_scope WHERE singleton=1")
          .get(),
      scope = scopeRow ? (JSON.parse(String(scopeRow.scope_json)) as PostgresEventStoreScope) : input.scope,
      exportDirectory = options?.exportDirectory,
      files = exportDirectory ? tupleFilesForIndex(0) : undefined,
      blobsWriter = exportDirectory ? openNdjsonWriter(resolveExportPath(exportDirectory, files!.blobs)) : null,
      eventsWriter = exportDirectory ? openNdjsonWriter(resolveExportPath(exportDirectory, files!.events)) : null,
      outcomesWriter = exportDirectory ? openNdjsonWriter(resolveExportPath(exportDirectory, files!.outcomes)) : null,
      documentHeadsWriter = exportDirectory
        ? openNdjsonWriter(resolveExportPath(exportDirectory, files!.documentHeads))
        : null,
      blobWriter = exportDirectory ? createMigrationBlobWriter(exportDirectory, files!.blobDirectory) : null;

    const abortWriters = () => {
      blobsWriter?.abort();
      eventsWriter?.abort();
      outcomesWriter?.abort();
      documentHeadsWriter?.abort();
    };

    try {
      const blobsDigest = createCanonicalStreamDigest(),
        eventsDigest = createCanonicalStreamDigest(),
        outcomesDigest = createCanonicalStreamDigest(),
        documentHeadsDigest = createCanonicalStreamDigest(),
        blobSizes = new Map<string, number>();
      let blobCount = 0,
        blobBytes = 0,
        eventCount = 0,
        outcomeCount = 0,
        documentHeadCount = 0,
        lastEvent: MigrationEvent | null = null;
      const scopeSummary = { hasReaders: false, hasNonZeroPolicyEpoch: false };
      recordStorageScopeSummary(scopeSummary, scope);

      // 1. Stream blobs one by one in canonical sha256 order.
      for (const sha256 of store.contentObjectDigests()) {
        const bytes = store.readContentObject(sha256);
        if (bytes === null || sha256Bytes(bytes) !== sha256)
          throw new StorageMigrationError("storage_migration_mismatch", `blob ${sha256} differs`);
        const entry: MigrationBlobEntry = {
          sha256,
          size: bytes.byteLength,
          readers: scope.readers,
          policyEpoch: scope.policyEpoch,
        };
        blobSizes.set(sha256, bytes.byteLength);
        blobsDigest.push(entry);
        blobCount++;
        blobBytes += bytes.byteLength;
        blobWriter?.stage(sha256, bytes);
        blobsWriter?.emit(entry);
      }
      blobWriter?.flush();

      // Iterate the revision index without retaining an entire page of large event bodies.
      const selectEvents =
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
          "SELECT revision, op_id, event_json, digest, occurred_at, recorded_at FROM event WHERE revision > 0 ORDER BY revision",
        );
      for (const source of selectEvents.iterate()) {
        const row: MigrationEvent = {
            revision: Number(source.revision),
            opId: String(source.op_id),
            eventJson: String(source.event_json),
            digest: String(source.digest) as `sha256:${string}`,
            occurredAt: String(source.occurred_at),
            recordedAt: String(source.recorded_at),
            readers: scope.readers,
            policyEpoch: scope.policyEpoch,
          },
          event = parseCanonicalEvent(row.eventJson);
        if (
          row.revision !== eventCount + 1 ||
          event.workspaceRevision !== row.revision ||
          event.opId !== row.opId ||
          event.occurredAt !== row.occurredAt ||
          row.digest !== `sha256:${sha256Text(row.eventJson)}`
        )
          throw new StorageMigrationError(
            "storage_migration_mismatch",
            `event bytes, digest or revision differ at ${eventCount + 1}`,
          );
        for (const claim of canonicalEventContentClaims(event as never)) {
          if (blobSizes.get(claim.sha256) !== claim.size)
            throw new StorageMigrationError("storage_migration_mismatch", `missing blob ${claim.sha256}`);
        }
        eventCount++;
        eventsDigest.push(row);
        eventsWriter?.emit(row);
        lastEvent = row;
      }

      const cut = canonicalLedgerCut(
        input.repoId,
        lastEvent ? { revision: lastEvent.revision, opId: lastEvent.opId, eventDigest: lastEvent.digest } : null,
      );
      assertMigrationValue(store.revision(), cut.revision, "SQLite persisted head differs from event sequence");

      // 3. Stream command outcomes in canonical op_id order.
      const covered = new Uint8Array(eventCount),
        selectOutcomes =
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "SELECT op_id, status, first_revision, last_revision, intent_digest, intent_summary, rejection_code, recorded_at FROM command_outcome WHERE op_id > ? ORDER BY op_id LIMIT ?",
          ),
        selectOutcomeFirst =
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "SELECT op_id, status, first_revision, last_revision, intent_digest, intent_summary, rejection_code, recorded_at FROM command_outcome ORDER BY op_id LIMIT ?",
          ),
        selectMemberOpIds =
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "SELECT op_id FROM event WHERE revision BETWEEN ? AND ? ORDER BY revision",
          );
      let lastOpId: string | null = null,
        coveredCount = 0;
      for (;;) {
        const rows = (
          lastOpId === null
            ? selectOutcomeFirst.all(MIGRATION_OUTCOME_BATCH_SIZE)
            : selectOutcomes.all(lastOpId, MIGRATION_OUTCOME_BATCH_SIZE)
        ) as Record<string, unknown>[];
        if (rows.length === 0) break;
        for (const row of rows) {
          const firstRevision = row.first_revision === null ? null : Number(row.first_revision),
            lastRevision = row.last_revision === null ? null : Number(row.last_revision),
            memberOpIds =
              firstRevision === null || lastRevision === null
                ? []
                : (selectMemberOpIds.all(firstRevision, lastRevision) as { op_id: string }[]).map((r) =>
                    String(r.op_id),
                  ),
            outcome: MigrationOutcome = {
              opId: String(row.op_id),
              status: row.status as MigrationOutcome["status"],
              firstRevision,
              lastRevision,
              intentDigest: String(row.intent_digest) as `sha256:${string}`,
              summary: String(row.intent_summary),
              rejectionCode: row.rejection_code === null ? null : String(row.rejection_code),
              recordedAt: String(row.recorded_at),
              memberOpIds,
              readers: scope.readers,
              policyEpoch: scope.policyEpoch,
            };
          if (firstRevision === null) {
            if (lastRevision !== null || memberOpIds.length > 0)
              throw new StorageMigrationError(
                "storage_migration_mismatch",
                `command ${outcome.opId} membership differs`,
              );
            if (outcome.status === "rejected" && !outcome.rejectionCode)
              throw new StorageMigrationError(
                "storage_migration_invalid",
                "rejected outcome has events or no rejection",
              );
          } else {
            if (outcome.status === "rejected")
              throw new StorageMigrationError(
                "storage_migration_invalid",
                "rejected outcome has events or no rejection",
              );
            if (lastRevision === null || firstRevision < 1 || lastRevision < firstRevision || lastRevision > eventCount)
              throw new StorageMigrationError(
                "storage_migration_mismatch",
                `command ${outcome.opId} membership differs`,
              );
            assertMigrationValue(
              memberOpIds.length,
              lastRevision - firstRevision + 1,
              `command ${outcome.opId} membership differs`,
            );
            for (let revision = firstRevision; revision <= lastRevision; revision++) {
              if (covered[revision - 1])
                throw new StorageMigrationError("storage_migration_invalid", "event belongs to multiple outcomes");
              covered[revision - 1] = 1;
              coveredCount++;
            }
          }
          outcomesDigest.push(outcome);
          outcomesWriter?.emit(outcome);
          outcomeCount++;
          lastOpId = outcome.opId;
        }
        if (rows.length < MIGRATION_OUTCOME_BATCH_SIZE) break;
      }
      if (coveredCount !== eventCount)
        throw new StorageMigrationError("storage_migration_invalid", "events are missing command outcomes");

      // 4. Stream document heads in canonical path order.
      const selectDocFirst =
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "SELECT path, sha256, size, node_kind, revision FROM document_head ORDER BY path LIMIT ?",
          ),
        selectDocNext =
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "SELECT path, sha256, size, node_kind, revision FROM document_head WHERE path > ? ORDER BY path LIMIT ?",
          );
      let lastPath: string | null = null;
      for (;;) {
        const rows = (
          lastPath === null
            ? selectDocFirst.all(MIGRATION_OUTCOME_BATCH_SIZE)
            : selectDocNext.all(lastPath, MIGRATION_OUTCOME_BATCH_SIZE)
        ) as Record<string, unknown>[];
        if (rows.length === 0) break;
        for (const row of rows) {
          const head: MigrationDocumentHead = {
            path: String(row.path),
            sha256: row.sha256 as string | null,
            size: row.size == null ? null : Number(row.size),
            nodeKind: row.node_kind as string | null,
            revision: Number(row.revision),
            readers: scope.readers,
            policyEpoch: scope.policyEpoch,
          };
          documentHeadsDigest.push(head);
          documentHeadsWriter?.emit(head);
          documentHeadCount++;
          lastPath = head.path;
        }
        if (rows.length < MIGRATION_OUTCOME_BATCH_SIZE) break;
      }

      blobsWriter?.commit();
      eventsWriter?.commit();
      outcomesWriter?.commit();
      documentHeadsWriter?.commit();

      const counts = {
          events: eventCount,
          outcomes: outcomeCount,
          blobs: blobCount,
          blobBytes,
          documentHeads: documentHeadCount,
        },
        digests = {
          events: eventsDigest.digest(),
          outcomes: outcomesDigest.digest(),
          blobs: blobsDigest.digest(),
          documentHeads: documentHeadsDigest.digest(),
        };

      const candidate = options?.verifiedWitnesses?.[0];
      let projectionWitness: MigrationTuple["projection"];
      if (
        candidate &&
        sameMigrationValue(
          {
            scope: candidate.scope,
            cut: candidate.cut,
            counts: candidate.counts,
            digests: candidate.digests,
            scopeSummary: candidate.scopeSummary,
          },
          { scope, cut, counts, digests, scopeSummary },
        )
      ) {
        projectionWitness = candidate.projection;
      } else {
        const replaySource: MigrationReplaySource = {
            revision: cut.revision,
            readHead: () => store.headIdentity(),
            readBatch: (after, limit) => store.eventRowPage(after, limit).rows.map((row) => JSON.parse(row.eventJson)),
            readEventsByRevisions: (revisions) => store.eventsByRevisions(revisions),
            readContentBlob: (sha256) => store.readContentObject(sha256),
          },
          projection = makeTaskProjection({
            rootDir: input.rootDir,
            eventStore: migrationEventStream(input.repoId, replaySource),
            now: () => "1970-01-01T00:00:00.000Z",
          });
        try {
          projection.catchUp?.();
          projectionWitness = await auditMigrationProjection(input.repoId, replaySource, projection, true);
        } finally {
          projection.close();
        }
      }

      return {
        scope,
        cut,
        counts,
        digests,
        scopeSummary,
        ...(files ? { files } : {}),
        projection: projectionWitness,
      };
    } catch (error) {
      abortWriters();
      throw error;
    }
  };

  return {
    id: `sqlite:${path.resolve(databasePath)}`,
    backend: "sqlite",
    state: async () => state(),
    marker: async (runId) =>
      !!(
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db
          .prepare("SELECT 1 FROM storage_activation_markers WHERE run_id=?")
          .get(runId)
      ),
    empty: async () => store.revision() === 0 && !hasOutcomeRows() && store.contentObjectDigests().length === 0,
    epoch: async () => store.writerFence()?.epoch ?? 0,
    export: async (_runId, options) => [await readTuple(options)],
    change: async (expected, next, activate) => {
      if (activate && !existsSync(`${databasePath}.activation.json`))
        publishGenerationThreeActivation(input.rootDir, {
          schema: "generation-activation/v3",
          repoId: input.repoId,
          generation: 3,
          sourceCut: null,
          // Cross-backend events are current canonical history, not a legacy generation prefix.
          importedPrefixRevision: 0,
          acceptedCut: next.cut,
        });
      /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.exec(
        "BEGIN IMMEDIATE",
      );
      try {
        assertMigrationValue(state(), expected, "SQLite migration state changed concurrently");
        if (["freezing", "prepared"].includes(next.phase) && next.epoch <= (store.writerFence()?.epoch ?? 0))
          throw new StorageMigrationError("storage_migration_conflict", "writer epoch advanced before takeover");
        if (next.role === "target" && next.phase === "prepared" && (store.revision() !== 0 || hasOutcomeRows()))
          throw new StorageMigrationError("storage_migration_target_not_empty", "target changed before prepare");
        if (next.phase === "freezing")
          assertMigrationValue(currentCut(), next.cut, "source changed before epoch takeover");
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
          "INSERT INTO storage_migration_control VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET record_json=excluded.record_json",
        ).run(JSON.stringify(next));
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
          "INSERT INTO writer_lease(repo_id,holder,epoch) VALUES(?,?,?) ON CONFLICT(repo_id) DO UPDATE SET holder=excluded.holder,epoch=excluded.epoch",
        ).run(input.repoId, `migration:${next.runId}`, next.epoch);
        if (activate)
          /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
            "INSERT INTO storage_activation_markers VALUES(?,?)",
          ).run(next.runId, JSON.stringify(next));
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.exec(
          "COMMIT",
        );
      } catch (error) {
        /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.exec(
          "ROLLBACK",
        );
        throw error;
      }
    },
    import: async (manifest, exportDirectory, options) => {
      if (!options?.manifestValidated) await validateStorageManifest(manifest, exportDirectory);
      const control = state();
      if (
        control?.runId !== manifest.runId ||
        control.role !== "target" ||
        !["prepared", "activation_failed"].includes(control.phase)
      )
        throw new StorageMigrationError("storage_migration_conflict", "SQLite import requires its prepared run");
      const tuple = manifest.tuples[0]!,
        files = tuple.files!,
        objectRoot = path.join(path.dirname(databasePath), "objects", "sha256");
      /* @gate-identity state-store/migration.source.storage.src.migration.sqlite-endpoint.sqlite-database */ db.prepare(
        "INSERT INTO storage_migration_scope VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET scope_json=excluded.scope_json",
      ).run(JSON.stringify(tuple.scope));

      // 1. Copy verified raw blobs into SQLite CAS in bounded batches.
      let pendingBlobs: { readonly path: string; readonly body: Uint8Array }[] = [],
        pendingBytes = 0;
      const flushBlobs = () => {
        if (pendingBlobs.length === 0) return;
        localContentObjectFileSystem.replaceMany(pendingBlobs);
        pendingBlobs = [];
        pendingBytes = 0;
      };
      for await (const blob of readNdjson<MigrationBlobEntry>(resolveExportPath(exportDirectory, files.blobs))) {
        const target = objectPath(objectRoot, blob.sha256);
        if (localContentObjectFileSystem.exists(target)) continue;
        const body = readVerifiedExportBlob(exportDirectory, files.blobDirectory, blob.sha256, blob.size);
        pendingBlobs.push({ path: target, body });
        pendingBytes += body.byteLength;
        if (pendingBlobs.length >= MIGRATION_BLOB_BATCH_COUNT || pendingBytes >= MIGRATION_BLOB_BATCH_BYTES)
          flushBlobs();
      }
      flushBlobs();

      // 2. Append command outcomes in ascending firstRevision order, reading only each outcome's events & blobs.
      const outcomes: MigrationOutcome[] = [];
      for await (const outcome of readNdjson<MigrationOutcome>(resolveExportPath(exportDirectory, files.outcomes)))
        outcomes.push(outcome);
      outcomes.sort((a, b) => (a.firstRevision ?? Infinity) - (b.firstRevision ?? Infinity));

      const eventsPath = resolveExportPath(exportDirectory, files.events),
        eventIndex = indexNdjsonFile(eventsPath),
        eventHandle = openReadOnlyFileHandle(eventsPath),
        importer = openSqliteEventStore({
          repoId: input.repoId,
          databasePath,
          generation: 3,
          conversionSourceGeneration: 2,
          migrationImportRunId: manifest.runId,
        });
      try {
        for (const outcome of outcomes) {
          const rows: MigrationEvent[] = [];
          if (outcome.firstRevision !== null && outcome.lastRevision !== null) {
            for (let revision = outcome.firstRevision; revision <= outcome.lastRevision; revision++) {
              const offset = eventIndex.offsets[revision - 1]!,
                length = eventIndex.lengths[revision - 1]!;
              rows.push(JSON.parse(eventHandle.read(offset, length).toString("utf8")) as MigrationEvent);
            }
          }
          const events = rows.map((row) => parseCanonicalEvent(row.eventJson)),
            claimedBlobs = new Map<string, number>();
          for (const event of events) {
            for (const claim of canonicalEventContentClaims(event as never)) claimedBlobs.set(claim.sha256, claim.size);
          }
          const outcomeBlobs = [...claimedBlobs.entries()].map(([sha256, size]) => ({
            sha256,
            size,
            mediaType: "application/octet-stream",
            body: readVerifiedExportBlob(exportDirectory, files.blobDirectory, sha256, size),
          }));
          importer.appendCommand({
            fence: { repoId: input.repoId, holder: `migration:${manifest.runId}`, epoch: control.epoch },
            intent: { opId: outcome.opId, intentDigest: outcome.intentDigest, summary: outcome.summary },
            events: events as never,
            blobs: outcomeBlobs,
            ...(outcome.rejectionCode ? { rejectionCode: outcome.rejectionCode } : {}),
            historicalRecord: { recordedAt: outcome.recordedAt, eventRecordedAt: rows.map((row) => row.recordedAt) },
          });
        }
      } finally {
        eventHandle.close();
        importer.close();
      }
      // Scope stays with the authority rather than its configuration. It is kept in the control record.
    },
    close: async () => {
      store.close();
      db.close();
    },
  };
}
