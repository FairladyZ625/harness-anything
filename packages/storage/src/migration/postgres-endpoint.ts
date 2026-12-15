import { auditPgProjectionRows } from "./postgres-projection-audit.ts";
import { postgresStorageMigrationSchema } from "./postgres-schema.ts";
import {
  dialectUpsertDoNothingSql,
  dialectUpsertValuesSql,
  getClientDialectCapabilities,
} from "../postgres/dialect.ts";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { isMigrationImportEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { recordStorageScopeSummary } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { sha256Bytes, sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { documentNodeKind } from "../document-node-kind.ts";
import {
  canonicalDocumentClaims,
  canonicalDocumentMode,
  canonicalDocumentRetirements,
  contentClaims,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { resolveConfirmedRepoCut, withPostgresTransaction } from "../postgres/transaction.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { resolvePgContentBlobRow } from "../postgres/pg-blob-read.ts";
import type { PostgresEventStoreScope } from "../postgres/pg-event-store.ts";
import { createPgTaskProjectionSource } from "../pg/pg-task-source.ts";
import { assertMigrationValue, sameMigrationValue } from "./manifest.ts";
import { auditMigrationProjection, withMigrationTempDir } from "./projection.ts";
import { createMigrationGrant } from "./postgres-grant.ts";
import { loadPgMigrationManifest } from "./postgres-import.ts";
import {
  MIGRATION_BLOB_BATCH_BYTES,
  MIGRATION_BLOB_BATCH_COUNT,
  MIGRATION_EVENT_BATCH_SIZE,
  MIGRATION_OUTCOME_BATCH_SIZE,
  createCanonicalStreamDigest,
  createMigrationBlobWriter,
  openNdjsonReplaySource,
  openNdjsonWriter,
  resolveExportPath,
  tupleFilesForIndex,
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
  type StorageMigrationRecord,
} from "./types.ts";

export async function openPgMigrationEndpoint(input: {
  readonly pool: Pool;
  readonly repoId: string;
  readonly scope: PostgresEventStoreScope;
  readonly backend?: "postgres";
  readonly identity?: string;
  readonly blobStore?: ContentBlobStore;
  /** Mint in the healthy phase; the caller owns cleanup after synchronous replication recovers. */
  readonly preparedGrant?: Awaited<ReturnType<typeof createMigrationGrant>>;
}): Promise<MigrationEndpoint> {
  if ((await input.pool.query<{ replica: boolean }>("SELECT pg_is_in_recovery() AS replica")).rows[0]!.replica)
    throw new StorageMigrationError("storage_migration_primary_required", "migration requires the PostgreSQL primary");
  await withPostgresTransaction(input.pool, async (client) => {
    for (const statement of postgresStorageMigrationSchema(getClientDialectCapabilities(client)))
      await client.query(statement);
  });
  const { pool, repoId, scope } = input,
    backend = input.backend ?? "postgres",
    identity = (
      await pool.query<{ identity: string }>(
        "SELECT current_database() || ':' || COALESCE(inet_server_addr()::text,'embedded') || ':' || COALESCE(inet_server_port()::text,'0') AS identity",
      )
    ).rows[0]!.identity,
    key = [scope.tenantId, scope.projectId, repoId],
    transact = <T>(f: (client: PoolClient) => Promise<T>) => withPostgresTransaction(pool, f, scope),
    authority = async (client: PoolClient, lock = false) =>
      (
        await client.query<{
          migration_control: StorageMigrationRecord | null;
          activation_markers: Record<string, unknown>;
          writer_epoch: string;
        }>(`SELECT * FROM ha_repo_writer_epochs WHERE repo_id=$1${lock ? " FOR UPDATE" : ""}`, [repoId])
      ).rows[0],
    head = async (client: PoolClient, lock = false) =>
      (
        await client.query<{
          tenant_id: string;
          project_id: string;
          writer_epoch: string;
          revision: string;
          head_op_id: string;
          head_event_digest: string;
        }>(`SELECT * FROM ha_repo_heads WHERE repo_id=$1 ORDER BY tenant_id,project_id${lock ? " FOR UPDATE" : ""}`, [
          repoId,
        ])
      ).rows.sort((a, b) =>
        compareTupleOrder(
          { tenantId: a.tenant_id, projectId: a.project_id },
          { tenantId: b.tenant_id, projectId: b.project_id },
        ),
      );

  const exportTuples = async (runId: string, options?: MigrationExportOptions): Promise<readonly MigrationTuple[]> => {
    const scopes = (
      await pool.query<{ tenant_id: string; project_id: string; policy_epoch: string; readers: string[] }>(
        "SELECT tenant_id,project_id,policy_epoch,readers FROM ha_repo_heads WHERE repo_id=$1 ORDER BY tenant_id,project_id",
        [repoId],
      )
    ).rows
      .map((row) => ({
        tenantId: row.tenant_id,
        projectId: row.project_id,
        policyEpoch: Number(row.policy_epoch),
        readers: row.readers,
      }))
      .sort(compareTupleOrder);
    if (scopes.length === 0) return [];
    if (input.preparedGrant)
      assertMigrationValue(input.preparedGrant.runId, runId, "prepared PostgreSQL read grant belongs to another run");
    const grant =
        input.preparedGrant ?? (backend === "postgres" ? await createMigrationGrant(pool, runId, scopes) : null),
      reader = grant?.pool ?? pool,
      tuples: MigrationTuple[] = [];
    try {
      for (let tupleIndex = 0; tupleIndex < scopes.length; tupleIndex++) {
        const tupleScope = scopes[tupleIndex]!,
          tupleKey = [tupleScope.tenantId, tupleScope.projectId, repoId],
          verifyTuple = options?.verifyDirectory
            ? options.verifyTuples?.find(
                (candidate) =>
                  candidate.scope.tenantId === tupleScope.tenantId &&
                  candidate.scope.projectId === tupleScope.projectId,
              )
            : undefined,
          needsScratchDir = options?.exportDirectory === undefined && verifyTuple === undefined,
          files = tupleFilesForIndex(tupleIndex);

        const persistExport = options?.exportDirectory !== undefined;
        const exportOneTuple = async (stageDir: string | null) => {
          const blobsWriter =
              stageDir && persistExport ? openNdjsonWriter(resolveExportPath(stageDir, files.blobs), true) : null,
            eventsWriter = stageDir ? openNdjsonWriter(resolveExportPath(stageDir, files.events), persistExport) : null,
            outcomesWriter =
              stageDir && persistExport ? openNdjsonWriter(resolveExportPath(stageDir, files.outcomes), true) : null,
            documentHeadsWriter =
              stageDir && persistExport
                ? openNdjsonWriter(resolveExportPath(stageDir, files.documentHeads), true)
                : null,
            blobWriter = stageDir ? createMigrationBlobWriter(stageDir, files.blobDirectory) : null,
            eventOffsets: number[] = [],
            eventLengths: number[] = [];

          const abortWriters = () => {
            blobsWriter?.abort();
            eventsWriter?.abort();
            outcomesWriter?.abort();
            documentHeadsWriter?.abort();
          };

          let scanResult: {
            readonly completeHead: boolean;
            readonly cut: MigrationTuple["cut"];
            readonly counts: MigrationTuple["counts"];
            readonly digests: MigrationTuple["digests"];
            readonly scopeSummary: MigrationTuple["scopeSummary"];
            readonly headIdentity: {
              readonly revision: number;
              readonly opId: string;
              readonly eventDigest: `sha256:${string}`;
            } | null;
          };

          try {
            scanResult = await withPostgresTransaction(
              reader,
              async (client) => {
                const confirmed = await resolveConfirmedRepoCut(client, tupleScope, repoId);
                if (!confirmed)
                  throw new StorageMigrationError("storage_migration_conflict", "repository head is missing");
                const persisted = (
                    await client.query<{ revision: string; head_digest: string | null }>(
                      "SELECT revision,head_digest FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
                      tupleKey,
                    )
                  ).rows[0]!,
                  completeHead = Number(persisted.revision) === confirmed.confirmedRevision;

                const eventsDigest = createCanonicalStreamDigest(),
                  outcomesDigest = createCanonicalStreamDigest(),
                  blobsDigest = createCanonicalStreamDigest(),
                  documentHeadsDigest = createCanonicalStreamDigest(),
                  claimedBlobSizes = new Map<string, number>(),
                  eventOpIds: string[] = [],
                  documentHeads = new Map<string, MigrationDocumentHead>(),
                  scopeSummary = { hasReaders: false, hasNonZeroPolicyEpoch: false };
                recordStorageScopeSummary(scopeSummary, tupleScope);
                let lastEvent: MigrationEvent | null = null,
                  outcomeCount = 0,
                  blobCount = 0,
                  blobBytes = 0,
                  documentHeadCount = 0;
                const noteScope = (row: { readonly readers: readonly string[]; readonly policyEpoch: number }) =>
                  recordStorageScopeSummary(scopeSummary, row);

                // 1. Stream events in bounded revision pages.
                let afterRevision = 0;
                for (;;) {
                  const page = await client.query<Record<string, unknown>>(
                    "SELECT *, COALESCE(recorded_at_text,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) AS stamp FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND revision>$4 AND revision<=$5 ORDER BY revision LIMIT $6",
                    [...tupleKey, afterRevision, confirmed.confirmedRevision, MIGRATION_EVENT_BATCH_SIZE],
                  );
                  if (page.rows.length === 0) break;
                  for (const raw of page.rows) {
                    const row: MigrationEvent = {
                        revision: Number(raw.revision),
                        opId: String(raw.op_id),
                        eventJson: String(raw.event_json),
                        occurredAt: String(raw.occurred_at),
                        recordedAt: String(raw.stamp),
                        digest: raw.event_digest as `sha256:${string}`,
                        readers: raw.readers as string[],
                        policyEpoch: Number(raw.policy_epoch),
                      },
                      index = eventOpIds.length,
                      event = parseCanonicalEvent(row.eventJson);
                    if (
                      row.revision !== index + 1 ||
                      event.workspaceRevision !== row.revision ||
                      event.opId !== row.opId ||
                      event.occurredAt !== row.occurredAt ||
                      row.digest !== `sha256:${sha256Text(row.eventJson)}`
                    )
                      throw new StorageMigrationError(
                        "storage_migration_mismatch",
                        `event bytes, digest or revision differ at ${index + 1}`,
                      );
                    for (const claim of contentClaims(event)) {
                      const prev = claimedBlobSizes.get(claim.sha256);
                      if (prev !== undefined && prev !== claim.size)
                        throw new StorageMigrationError(
                          "storage_migration_mismatch",
                          `conflicting blob size for ${claim.sha256}`,
                        );
                      claimedBlobSizes.set(claim.sha256, claim.size);
                    }
                    if (!completeHead) {
                      for (const claim of canonicalDocumentClaims(event))
                        documentHeads.set(claim.path, {
                          path: claim.path,
                          sha256: claim.sha256,
                          size: claim.size,
                          nodeKind: documentNodeKind(
                            isMigrationImportEvent(event) ? canonicalDocumentMode(event, claim.path) : "100644",
                          ),
                          revision: row.revision,
                          readers: row.readers,
                          policyEpoch: row.policyEpoch,
                        });
                      for (const { path: retiredPath } of canonicalDocumentRetirements(event))
                        documentHeads.set(retiredPath, {
                          path: retiredPath,
                          sha256: null,
                          size: null,
                          nodeKind: null,
                          revision: row.revision,
                          readers: row.readers,
                          policyEpoch: row.policyEpoch,
                        });
                    }
                    eventOpIds.push(row.opId);
                    eventsDigest.push(row);
                    noteScope(row);
                    if (eventsWriter) {
                      const written = eventsWriter.emit(row);
                      eventOffsets.push(written.offset);
                      eventLengths.push(written.length);
                    }
                    lastEvent = row;
                  }
                  afterRevision = lastEvent!.revision;
                  if (page.rows.length < MIGRATION_EVENT_BATCH_SIZE) break;
                }

                const headIdentity = lastEvent
                    ? { revision: lastEvent.revision, opId: lastEvent.opId, eventDigest: lastEvent.digest }
                    : null,
                  derived = canonicalLedgerCut(repoId, headIdentity);
                assertMigrationValue(
                  confirmed.confirmedRevision,
                  derived.revision,
                  "PostgreSQL persisted head revision differs",
                );
                if (derived.revision > 0 && completeHead)
                  assertMigrationValue(
                    persisted.head_digest,
                    derived.headDigest,
                    "PostgreSQL persisted headDigest differs",
                  );

                // 2. Stream command outcomes via a server-side cursor in canonical C-collation op_id order.
                const covered = new Uint8Array(eventOpIds.length),
                  outcomeCursor = `ha_mig_outcomes_${randomUUID().replaceAll("-", "")}`;
                let coveredCount = 0;
                await client.query(
                  `DECLARE "${outcomeCursor}" NO SCROLL CURSOR FOR SELECT *, COALESCE(recorded_at_text,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS stamp FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND replication_sequence IS NOT NULL AND replication_sequence<=$4 ORDER BY op_id COLLATE "C"`,
                  [...tupleKey, confirmed.confirmedSequence],
                );
                try {
                  for (;;) {
                    const page = await client.query<Record<string, unknown>>(
                      `FETCH ${MIGRATION_OUTCOME_BATCH_SIZE} FROM "${outcomeCursor}"`,
                    );
                    if (page.rows.length === 0) break;
                    for (const raw of page.rows) {
                      const outcome: MigrationOutcome = {
                        opId: String(raw.op_id),
                        status: raw.status as "accepted_durable" | "rejected",
                        firstRevision: raw.first_revision == null ? null : Number(raw.first_revision),
                        lastRevision: raw.last_revision == null ? null : Number(raw.last_revision),
                        intentDigest: raw.intent_digest as `sha256:${string}`,
                        summary: String(raw.intent_summary),
                        rejectionCode: raw.rejection_code as string | null,
                        recordedAt: String(raw.stamp),
                        memberOpIds: raw.member_op_ids as string[],
                        readers: raw.readers as string[],
                        policyEpoch: Number(raw.policy_epoch),
                      };
                      if (outcome.firstRevision === null) {
                        if (outcome.lastRevision !== null || outcome.memberOpIds.length > 0)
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
                        if (
                          outcome.lastRevision === null ||
                          outcome.firstRevision < 1 ||
                          outcome.lastRevision < outcome.firstRevision ||
                          outcome.lastRevision > eventOpIds.length
                        )
                          throw new StorageMigrationError(
                            "storage_migration_mismatch",
                            `command ${outcome.opId} membership differs`,
                          );
                        assertMigrationValue(
                          outcome.memberOpIds,
                          eventOpIds.slice(outcome.firstRevision - 1, outcome.lastRevision),
                          `command ${outcome.opId} membership differs`,
                        );
                        for (let rev = outcome.firstRevision; rev <= outcome.lastRevision; rev++) {
                          if (covered[rev - 1])
                            throw new StorageMigrationError(
                              "storage_migration_invalid",
                              "event belongs to multiple outcomes",
                            );
                          covered[rev - 1] = 1;
                          coveredCount++;
                        }
                      }
                      outcomesDigest.push(outcome);
                      outcomesWriter?.emit(outcome);
                      noteScope(outcome);
                      outcomeCount++;
                    }
                    if (page.rows.length < MIGRATION_OUTCOME_BATCH_SIZE) break;
                  }
                } finally {
                  await client.query(`CLOSE "${outcomeCursor}"`);
                }
                if (coveredCount !== eventOpIds.length)
                  throw new StorageMigrationError("storage_migration_invalid", "events are missing command outcomes");

                // 3. Stream content blobs in byte-bounded batches in canonical sha256 order.
                // At a complete head, stream every persisted blob (matching SQLite CAS export, including
                // historical unreferenced blobs) while verifying every event-claimed blob exists and matches.
                // Behind an unconfirmed tail, restrict to confirmed-prefix claims so unconfirmed blobs never leak.
                let verifiedBlobCount = 0;
                const exportBlobBatch = async (batchHashes: readonly string[]) => {
                  const blobRows = await client.query<{
                    sha256: string;
                    size: string;
                    body: Buffer | null;
                    storage_backend: string | null;
                    readers: string[];
                    policy_epoch: string;
                  }>(
                    "SELECT sha256, size, body, storage_backend, readers, policy_epoch FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
                    [tupleScope.tenantId, tupleScope.projectId, batchHashes],
                  );
                  const byHash = new Map(blobRows.rows.map((row) => [row.sha256, row]));
                  for (const sha256 of batchHashes) {
                    const row = byHash.get(sha256);
                    if (!row) throw new StorageMigrationError("storage_migration_mismatch", `missing blob ${sha256}`);
                    const expectedSize = claimedBlobSizes.get(sha256),
                      size = Number(row.size),
                      body = await resolvePgContentBlobRow(row, tupleScope, input.blobStore);
                    if (
                      (expectedSize !== undefined && size !== expectedSize) ||
                      body.byteLength !== size ||
                      sha256Bytes(body) !== sha256
                    )
                      throw new StorageMigrationError("storage_migration_mismatch", `blob ${sha256} differs`);
                    if (expectedSize !== undefined) verifiedBlobCount++;
                    const entry: MigrationBlobEntry = {
                      sha256,
                      size,
                      readers: row.readers,
                      policyEpoch: Number(row.policy_epoch),
                    };
                    blobsDigest.push(entry);
                    noteScope(entry);
                    blobCount++;
                    blobBytes += size;
                    blobWriter?.stage(sha256, body);
                    blobsWriter?.emit(entry);
                  }
                };
                if (completeHead) {
                  const blobCursor = `ha_mig_blobs_${randomUUID().replaceAll("-", "")}`;
                  await client.query(
                    `DECLARE "${blobCursor}" NO SCROLL CURSOR FOR SELECT sha256, size FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 ORDER BY sha256 COLLATE "C"`,
                    [tupleScope.tenantId, tupleScope.projectId],
                  );
                  try {
                    let batchHashes: string[] = [],
                      batchEstimatedBytes = 0;
                    for (;;) {
                      const page = await client.query<{ sha256: string; size: string }>(
                        `FETCH ${MIGRATION_OUTCOME_BATCH_SIZE} FROM "${blobCursor}"`,
                      );
                      if (page.rows.length === 0) break;
                      for (const meta of page.rows) {
                        const estSize = Number(meta.size);
                        if (
                          batchHashes.length > 0 &&
                          (batchHashes.length >= MIGRATION_BLOB_BATCH_COUNT ||
                            batchEstimatedBytes + estSize > MIGRATION_BLOB_BATCH_BYTES)
                        ) {
                          await exportBlobBatch(batchHashes);
                          batchHashes = [];
                          batchEstimatedBytes = 0;
                        }
                        batchHashes.push(meta.sha256);
                        batchEstimatedBytes += estSize;
                      }
                      if (page.rows.length < MIGRATION_OUTCOME_BATCH_SIZE) break;
                    }
                    if (batchHashes.length > 0) await exportBlobBatch(batchHashes);
                  } finally {
                    await client.query(`CLOSE "${blobCursor}"`);
                  }
                  if (verifiedBlobCount !== claimedBlobSizes.size) {
                    const presentRows = await client.query<{ sha256: string }>(
                      "SELECT sha256 FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
                      [tupleScope.tenantId, tupleScope.projectId, [...claimedBlobSizes.keys()]],
                    );
                    const present = new Set(presentRows.rows.map((row) => row.sha256));
                    const missing = [...claimedBlobSizes.keys()].find((hash) => !present.has(hash)) ?? "unknown";
                    throw new StorageMigrationError("storage_migration_mismatch", `missing blob ${missing}`);
                  }
                } else {
                  const sortedBlobHashes = [...claimedBlobSizes.keys()].sort();
                  let cursor = 0;
                  while (cursor < sortedBlobHashes.length) {
                    const batchHashes: string[] = [];
                    let batchEstimatedBytes = 0;
                    while (cursor < sortedBlobHashes.length) {
                      const hash = sortedBlobHashes[cursor]!,
                        estSize = claimedBlobSizes.get(hash) ?? 0;
                      if (
                        batchHashes.length > 0 &&
                        (batchHashes.length >= MIGRATION_BLOB_BATCH_COUNT ||
                          batchEstimatedBytes + estSize > MIGRATION_BLOB_BATCH_BYTES)
                      )
                        break;
                      batchHashes.push(hash);
                      batchEstimatedBytes += estSize;
                      cursor++;
                    }
                    await exportBlobBatch(batchHashes);
                  }
                }
                blobWriter?.flush();

                // 4. Hash/write document heads in canonical path order.
                // At a complete head, stream ha_document_heads directly (matching SQLite document_head export);
                // keep the event-derived map as fallback only for confirmed-prefix exports.
                if (completeHead) {
                  const docHeadCursor = `ha_mig_doc_heads_${randomUUID().replaceAll("-", "")}`;
                  await client.query(
                    `DECLARE "${docHeadCursor}" NO SCROLL CURSOR FOR SELECT path, sha256, size, node_kind, revision, readers, policy_epoch FROM ha_document_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 ORDER BY path COLLATE "C"`,
                    tupleKey,
                  );
                  try {
                    for (;;) {
                      const page = await client.query<{
                        path: string;
                        sha256: string | null;
                        size: string | null;
                        node_kind: string | null;
                        revision: string;
                        readers: string[];
                        policy_epoch: string;
                      }>(`FETCH ${MIGRATION_OUTCOME_BATCH_SIZE} FROM "${docHeadCursor}"`);
                      if (page.rows.length === 0) break;
                      for (const raw of page.rows) {
                        const docHead: MigrationDocumentHead = {
                          path: String(raw.path),
                          sha256: raw.sha256,
                          size: raw.size == null ? null : Number(raw.size),
                          nodeKind: raw.node_kind,
                          revision: Number(raw.revision),
                          readers: raw.readers,
                          policyEpoch: Number(raw.policy_epoch),
                        };
                        documentHeadsDigest.push(docHead);
                        documentHeadsWriter?.emit(docHead);
                        noteScope(docHead);
                        documentHeadCount++;
                      }
                      if (page.rows.length < MIGRATION_OUTCOME_BATCH_SIZE) break;
                    }
                  } finally {
                    await client.query(`CLOSE "${docHeadCursor}"`);
                  }
                } else {
                  const sortedHeads = [...documentHeads.values()].sort((a, b) =>
                    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
                  );
                  for (const docHead of sortedHeads) {
                    documentHeadsDigest.push(docHead);
                    documentHeadsWriter?.emit(docHead);
                    noteScope(docHead);
                    documentHeadCount++;
                  }
                }

                return {
                  completeHead,
                  cut: derived,
                  headIdentity,
                  counts: {
                    events: eventOpIds.length,
                    outcomes: outcomeCount,
                    blobs: blobCount,
                    blobBytes,
                    documentHeads: documentHeadCount,
                  },
                  digests: {
                    events: eventsDigest.digest(),
                    outcomes: outcomesDigest.digest(),
                    blobs: blobsDigest.digest(),
                    documentHeads: documentHeadsDigest.digest(),
                  },
                  scopeSummary,
                };
              },
              tupleScope,
              { isolationLevel: "repeatable read" },
            );

            blobsWriter?.commit();
            eventsWriter?.commit();
            outcomesWriter?.commit();
            documentHeadsWriter?.commit();
          } catch (error) {
            abortWriters();
            throw error;
          }

          if (verifyTuple) {
            assertMigrationValue(
              {
                scope: tupleScope,
                cut: scanResult.cut,
                counts: scanResult.counts,
                digests: scanResult.digests,
                scopeSummary: scanResult.scopeSummary,
              },
              {
                scope: verifyTuple.scope,
                cut: verifyTuple.cut,
                counts: verifyTuple.counts,
                digests: verifyTuple.digests,
                scopeSummary: verifyTuple.scopeSummary,
              },
              "event/blob/outcome bytes, cut or complete projection reconciliation differs",
            );
          }

          const witnessCandidate = options?.verifiedWitnesses?.find(
            (candidate) =>
              candidate.scope.tenantId === tupleScope.tenantId && candidate.scope.projectId === tupleScope.projectId,
          );
          let projectionWitness: MigrationTuple["projection"];
          if (
            witnessCandidate &&
            sameMigrationValue(
              {
                scope: witnessCandidate.scope,
                cut: witnessCandidate.cut,
                counts: witnessCandidate.counts,
                digests: witnessCandidate.digests,
                scopeSummary: witnessCandidate.scopeSummary,
              },
              {
                scope: tupleScope,
                cut: scanResult.cut,
                counts: scanResult.counts,
                digests: scanResult.digests,
                scopeSummary: scanResult.scopeSummary,
              },
            )
          ) {
            projectionWitness = witnessCandidate.projection;
          } else {
            const replayRoot = stageDir ?? options!.verifyDirectory!,
              replayFiles = verifyTuple?.files ?? files,
              replaySource = openNdjsonReplaySource({
                eventsFilePath: resolveExportPath(replayRoot, replayFiles.events),
                exportDirectory: replayRoot,
                blobDirectory: replayFiles.blobDirectory,
                head: scanResult.headIdentity,
                ...(stageDir ? { index: { offsets: eventOffsets, lengths: eventLengths } } : {}),
              });
            try {
              // The current projection is comparable only at the complete head. A confirmed prefix
              // has its own canonical replay witness; reading the latest projection would leak the tail.
              if (!scanResult.completeHead) {
                projectionWitness = await auditMigrationProjection(repoId, replaySource);
              } else {
                await auditPgProjectionRows(pool, reader, {
                  scope: tupleScope,
                  repoId,
                  cutRevision: scanResult.cut.revision,
                  blobStore: input.blobStore,
                });
                const projection = createPgTaskProjectionSource({
                  pool: reader,
                  repoId,
                  scope: { ...tupleScope, readers: [] },
                  now: () => "1970-01-01T00:00:00.000Z",
                });
                try {
                  projectionWitness = await auditMigrationProjection(repoId, replaySource, projection);
                } finally {
                  await projection.close();
                }
              }
            } finally {
              replaySource.close();
            }
          }

          tuples.push({
            scope: tupleScope,
            cut: scanResult.cut,
            counts: scanResult.counts,
            digests: scanResult.digests,
            scopeSummary: scanResult.scopeSummary,
            ...(options?.exportDirectory ? { files } : {}),
            projection: projectionWitness,
          });
        };

        if (needsScratchDir)
          await withMigrationTempDir("ha-pg-migration-stage-", (scratchDir) => exportOneTuple(scratchDir));
        else await exportOneTuple(options?.exportDirectory ?? null);
      }
      return tuples;
    } finally {
      if (!input.preparedGrant) await grant?.close();
    }
  };

  return {
    id: `${backend}:${input.identity ?? identity}:${repoId}`,
    backend,
    state: () => transact(async (client) => (await authority(client))?.migration_control ?? null),
    marker: (runId) => transact(async (client) => Boolean((await authority(client))?.activation_markers[runId])),
    empty: () =>
      transact(async (client) => {
        const heads = await head(client);
        if (heads.some((row) => Number(row.revision) !== 0)) return false;
        if ((await client.query("SELECT 1 FROM ha_events WHERE repo_id=$1 LIMIT 1", [repoId])).rows.length > 0)
          return false;
        return (
          (await client.query("SELECT 1 FROM ha_command_outcomes WHERE repo_id=$1 LIMIT 1", [repoId])).rows.length === 0
        );
      }),
    epoch: () =>
      transact(async (client) =>
        Math.max(
          Number((await authority(client))?.writer_epoch ?? 0),
          ...(await head(client)).map((row) => Number(row.writer_epoch)),
        ),
      ),
    export: exportTuples,
    change: (expected, next, activate) =>
      transact(async (client) => {
        const capabilities = getClientDialectCapabilities(client),
          doNothing = dialectUpsertDoNothingSql(capabilities);
        await client.query("SET LOCAL synchronous_commit=on");
        await client.query(`INSERT INTO ha_repo_writer_epochs(repo_id) VALUES($1) ${doNothing}`, [repoId]);
        const control = (await authority(client, true))!;
        assertMigrationValue(
          control.migration_control,
          expected,
          "PostgreSQL repository authority changed concurrently",
        );
        await client.query(
          dialectUpsertValuesSql(capabilities, {
            table: "ha_repo_heads",
            columns: [
              { name: "tenant_id", valueSql: "$1::text" },
              { name: "project_id", valueSql: "$2::text" },
              { name: "repo_id", valueSql: "$3::text" },
              { name: "readers", valueSql: "$4::text[]" },
              { name: "policy_epoch", valueSql: "$5::bigint" },
            ],
            conflictColumns: ["tenant_id", "project_id", "repo_id"],
          }),
          [...key, scope.readers, scope.policyEpoch],
        );
        const rows = await head(client, true);
        if (
          ["freezing", "prepared"].includes(next.phase) &&
          next.epoch <= Math.max(Number(control.writer_epoch), ...rows.map((row) => Number(row.writer_epoch)))
        )
          throw new StorageMigrationError("storage_migration_conflict", "writer epoch advanced before takeover");
        if (next.role === "target" && next.phase === "prepared") {
          if (
            rows.some((row) => Number(row.revision) !== 0) ||
            (await client.query("SELECT 1 FROM ha_command_outcomes WHERE repo_id=$1 LIMIT 1", [repoId])).rows.length
          )
            throw new StorageMigrationError("storage_migration_target_not_empty", "target changed before prepare");
        }
        if (next.phase === "freezing") {
          assertMigrationValue(
            rows.map((row) => ({
              tenantId: row.tenant_id,
              projectId: row.project_id,
              cut: canonicalLedgerCut(
                repoId,
                Number(row.revision) === 0
                  ? null
                  : {
                      opId: row.head_op_id,
                      revision: Number(row.revision),
                      eventDigest: row.head_event_digest as `sha256:${string}`,
                    },
              ),
            })),
            next.tupleCuts,
            "source changed before epoch takeover",
          );
        }
        if (capabilities.supportsExtendedJsonb) {
          await client.query(
            "UPDATE ha_repo_writer_epochs SET migration_control=$2::jsonb,writer_epoch=$3,writer_holder_id=$4,writer_issued_at=NULL,continuity_floor_epoch=$3,continuity_epoch=$3,activation_markers=CASE WHEN $5 THEN activation_markers || jsonb_build_object($6::text,$2::jsonb) ELSE activation_markers END WHERE repo_id=$1",
            [repoId, JSON.stringify(next), next.epoch, `migration:${next.runId}`, !!activate, next.runId],
          );
        } else {
          const nextMarkers = activate
            ? { ...(control.activation_markers ?? {}), [next.runId]: next }
            : (control.activation_markers ?? {});
          await client.query(
            "UPDATE ha_repo_writer_epochs SET migration_control=$2::jsonb,writer_epoch=$3,writer_holder_id=$4,writer_issued_at=NULL,continuity_floor_epoch=$3,continuity_epoch=$3,activation_markers=$5::jsonb WHERE repo_id=$1",
            [repoId, JSON.stringify(next), next.epoch, `migration:${next.runId}`, JSON.stringify(nextMarkers)],
          );
        }
        await client.query("UPDATE ha_repo_heads SET writer_epoch=$2,writer_holder_id=$3 WHERE repo_id=$1", [
          repoId,
          next.epoch,
          `migration:${next.runId}`,
        ]);
      }),
    import: (manifest, exportDirectory, options) =>
      loadPgMigrationManifest({
        pool,
        repoId,
        manifest,
        exportDirectory,
        authority,
        manifestValidated: options?.manifestValidated,
        blobStore: input.blobStore,
      }),
    close: async () => {},
  };
}

function compareTupleOrder(
  left: Pick<PostgresEventStoreScope, "tenantId" | "projectId">,
  right: Pick<PostgresEventStoreScope, "tenantId" | "projectId">,
): number {
  const a = `${left.tenantId}\0${left.projectId}`,
    b = `${right.tenantId}\0${right.projectId}`;
  return a < b ? -1 : a > b ? 1 : 0;
}
