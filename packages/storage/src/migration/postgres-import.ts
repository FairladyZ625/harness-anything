import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { canonicalEventEntityRefs } from "@harness-anything/kernel";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import { advanceConfirmedRepoCut, afterPostgresCommit, withPostgresTransaction } from "../postgres/transaction.ts";
import { rebuildPgProjectionStream, type PgProjectionRebuildStreamBatch } from "../pg/pg-task-event-materialize.ts";
import { validateStorageManifest } from "./manifest.ts";
import {
  MIGRATION_BLOB_BATCH_BYTES,
  MIGRATION_BLOB_BATCH_COUNT,
  MIGRATION_EVENT_BATCH_SIZE,
  MIGRATION_OUTCOME_BATCH_SIZE,
  readNdjson,
  readVerifiedExportBlob,
  resolveExportPath,
} from "./stream-files.ts";
import {
  StorageMigrationError,
  type MigrationBlobEntry,
  type MigrationDocumentHead,
  type MigrationEvent,
  type MigrationOutcome,
  type StorageMigrationManifest,
  type StorageMigrationRecord,
} from "./types.ts";

const PG_EVENT_SQL_CHUNK = 100;
const PG_OUTCOME_SQL_CHUNK = 100;
const PG_DOC_HEAD_SQL_CHUNK = 100;
const PG_BLOB_SQL_CHUNK = 32;

export async function loadPgMigrationManifest(input: {
  readonly pool: Pool;
  readonly repoId: string;
  readonly manifest: StorageMigrationManifest;
  readonly exportDirectory: string;
  readonly manifestValidated?: boolean;
  readonly authority: (
    client: PoolClient,
    lock?: boolean,
  ) => Promise<
    | {
        readonly migration_control: StorageMigrationRecord | null;
        readonly activation_markers: Record<string, unknown>;
        readonly writer_epoch: string;
      }
    | undefined
  >;
}): Promise<void> {
  const { pool, repoId, manifest, exportDirectory, authority } = input;
  if (!input.manifestValidated) await validateStorageManifest(manifest, exportDirectory);
  const requirePrepared = async (client: PoolClient) => {
    const current = (await authority(client, true))?.migration_control;
    if (
      current?.runId !== manifest.runId ||
      current.role !== "target" ||
      !["prepared", "activation_failed"].includes(current.phase)
    )
      throw new StorageMigrationError("storage_migration_conflict", "PostgreSQL import requires prepared target");
    return current;
  };

  for (const tuple of manifest.tuples) {
    const s = tuple.scope,
      k = [s.tenantId, s.projectId, repoId],
      files = tuple.files!;

    // 1. Initialize scoped head under the prepared migration fence.
    // Intermediate idempotent data-loading batches use synchronous_commit = off;
    // the final cut commit (step 6) runs with synchronous_commit = on, flushing the entire WAL stream.
    await withPostgresTransaction(
      pool,
      async (client) => {
        await client.query("SET LOCAL synchronous_commit = off");
        const current = await requirePrepared(client),
          capabilities = getClientDialectCapabilities(client);
        await client.query(
          dialectUpsertValuesSql(capabilities, {
            table: "ha_repo_heads",
            columns: [
              { name: "tenant_id", valueSql: "$1::text" },
              { name: "project_id", valueSql: "$2::text" },
              { name: "repo_id", valueSql: "$3::text" },
              { name: "readers", valueSql: "$4::text[]" },
              { name: "policy_epoch", valueSql: "$5::bigint" },
              { name: "migration_control", valueSql: "$6::jsonb" },
              { name: "writer_epoch", valueSql: "$7::bigint" },
              { name: "writer_holder_id", valueSql: "$8::text" },
            ],
            conflictColumns: ["tenant_id", "project_id", "repo_id"],
          }),
          [...k, s.readers, s.policyEpoch, JSON.stringify(current), current.epoch, `migration:${manifest.runId}`],
        );
      },
      s,
    );

    // 2. Import content blobs in bounded transactions (<= 64 blobs and <= 16 MiB raw bytes per batch).
    let blobBatch: { readonly entry: MigrationBlobEntry; readonly body: Uint8Array }[] = [],
      blobBatchBytes = 0;
    const flushBlobBatch = async () => {
      if (blobBatch.length === 0) return;
      const items = blobBatch;
      blobBatch = [];
      blobBatchBytes = 0;
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query("SET LOCAL synchronous_commit = off");
          await requirePrepared(client);
          const capabilities = getClientDialectCapabilities(client);
          if (capabilities.supportsOnConflict) {
            for (let offset = 0; offset < items.length; offset += PG_BLOB_SQL_CHUNK) {
              const chunk = items.slice(offset, offset + PG_BLOB_SQL_CHUNK),
                values: string[] = [],
                params: unknown[] = [];
              for (const { entry, body } of chunk) {
                const base = params.length;
                values.push(
                  `($${base + 1}::text,$${base + 2}::text,$${base + 3}::text,$${base + 4}::bigint,$${base + 5}::bytea,$${base + 6}::text[],$${base + 7}::bigint)`,
                );
                params.push(
                  s.tenantId,
                  s.projectId,
                  entry.sha256,
                  entry.size,
                  Buffer.from(body.buffer, body.byteOffset, body.byteLength),
                  entry.readers,
                  entry.policyEpoch,
                );
              }
              await client.query(
                `INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES ${values.join(",")} ON CONFLICT (tenant_id,project_id,sha256) DO NOTHING`,
                params,
              );
            }
          } else {
            const sql = dialectUpsertValuesSql(capabilities, {
              table: "ha_content_blobs",
              columns: [
                { name: "tenant_id", valueSql: "$1::text" },
                { name: "project_id", valueSql: "$2::text" },
                { name: "sha256", valueSql: "$3::text" },
                { name: "size", valueSql: "$4::bigint" },
                { name: "body", valueSql: "$5::bytea" },
                { name: "readers", valueSql: "$6::text[]" },
                { name: "policy_epoch", valueSql: "$7::bigint" },
              ],
              conflictColumns: ["tenant_id", "project_id", "sha256"],
            });
            for (const { entry, body } of items)
              await client.query(sql, [
                s.tenantId,
                s.projectId,
                entry.sha256,
                entry.size,
                Buffer.from(body.buffer, body.byteOffset, body.byteLength),
                entry.readers,
                entry.policyEpoch,
              ]);
          }
        },
        s,
      );
    };
    for await (const entry of readNdjson<MigrationBlobEntry>(resolveExportPath(exportDirectory, files.blobs))) {
      const body = readVerifiedExportBlob(exportDirectory, files.blobDirectory, entry.sha256, entry.size);
      if (
        blobBatch.length > 0 &&
        (blobBatch.length >= MIGRATION_BLOB_BATCH_COUNT ||
          blobBatchBytes + body.byteLength > MIGRATION_BLOB_BATCH_BYTES)
      )
        await flushBlobBatch();
      blobBatch.push({ entry, body });
      blobBatchBytes += body.byteLength;
    }
    await flushBlobBatch();

    // 3. Import events in bounded transactions (500 rows per tx, 100 rows per multi-row INSERT on PG).
    let eventBatch: MigrationEvent[] = [],
      lastEvent: MigrationEvent | null = null;
    const flushEventBatch = async () => {
      if (eventBatch.length === 0) return;
      const items = eventBatch;
      eventBatch = [];
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query("SET LOCAL synchronous_commit = off");
          await requirePrepared(client);
          const capabilities = getClientDialectCapabilities(client);
          if (capabilities.supportsOnConflict) {
            for (let offset = 0; offset < items.length; offset += PG_EVENT_SQL_CHUNK) {
              const chunk = items.slice(offset, offset + PG_EVENT_SQL_CHUNK),
                values: string[] = [],
                params: unknown[] = [];
              for (const row of chunk) {
                const event = parseCanonicalEvent(row.eventJson),
                  base = params.length;
                values.push(
                  `($${base + 1}::text,$${base + 2}::text,$${base + 3}::text,$${base + 4}::bigint,$${base + 5}::text,$${base + 6}::text,$${base + 7}::text,$${base + 8}::text,$${base + 9}::text,$${base + 10}::text,$${base + 11}::text[],$${base + 12}::text[],$${base + 13}::text[],$${base + 14}::bigint,$${base + 15}::text::timestamptz,$${base + 15}::text)`,
                );
                params.push(
                  ...k,
                  row.revision,
                  row.opId,
                  event.eventId,
                  event.type,
                  row.eventJson,
                  row.digest,
                  row.occurredAt,
                  [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
                  canonicalEventEntityRefs(event),
                  row.readers,
                  row.policyEpoch,
                  row.recordedAt,
                );
              }
              await client.query(
                `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,actor_refs,entity_refs,readers,policy_epoch,recorded_at,recorded_at_text) VALUES ${values.join(",")} ON CONFLICT (tenant_id,project_id,repo_id,revision) DO NOTHING`,
                params,
              );
            }
          } else {
            const sql = dialectUpsertValuesSql(capabilities, {
              table: "ha_events",
              columns: [
                { name: "tenant_id", valueSql: "$1::text" },
                { name: "project_id", valueSql: "$2::text" },
                { name: "repo_id", valueSql: "$3::text" },
                { name: "revision", valueSql: "$4::bigint" },
                { name: "op_id", valueSql: "$5::text" },
                { name: "event_id", valueSql: "$6::text" },
                { name: "event_type", valueSql: "$7::text" },
                { name: "event_json", valueSql: "$8::text" },
                { name: "event_digest", valueSql: "$9::text" },
                { name: "occurred_at", valueSql: "$10::text" },
                { name: "actor_refs", valueSql: "$11::text[]" },
                { name: "entity_refs", valueSql: "$12::text[]" },
                { name: "readers", valueSql: "$13::text[]" },
                { name: "policy_epoch", valueSql: "$14::bigint" },
                { name: "recorded_at", valueSql: "$15::text::timestamptz" },
                { name: "recorded_at_text", valueSql: "$15::text" },
              ],
              conflictColumns: ["tenant_id", "project_id", "repo_id", "revision"],
            });
            for (const row of items) {
              const event = parseCanonicalEvent(row.eventJson);
              await client.query(sql, [
                ...k,
                row.revision,
                row.opId,
                event.eventId,
                event.type,
                row.eventJson,
                row.digest,
                row.occurredAt,
                [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
                canonicalEventEntityRefs(event),
                row.readers,
                row.policyEpoch,
                row.recordedAt,
              ]);
            }
          }
        },
        s,
      );
    };
    for await (const row of readNdjson<MigrationEvent>(resolveExportPath(exportDirectory, files.events))) {
      eventBatch.push(row);
      lastEvent = row;
      if (eventBatch.length >= MIGRATION_EVENT_BATCH_SIZE) await flushEventBatch();
    }
    await flushEventBatch();

    // 4. Import final document heads in bounded transactions.
    let docHeadBatch: MigrationDocumentHead[] = [];
    const flushDocHeadBatch = async () => {
      if (docHeadBatch.length === 0) return;
      const items = docHeadBatch;
      docHeadBatch = [];
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query("SET LOCAL synchronous_commit = off");
          await requirePrepared(client);
          const capabilities = getClientDialectCapabilities(client);
          if (capabilities.supportsOnConflict) {
            for (let offset = 0; offset < items.length; offset += PG_DOC_HEAD_SQL_CHUNK) {
              const chunk = items.slice(offset, offset + PG_DOC_HEAD_SQL_CHUNK),
                values: string[] = [],
                params: unknown[] = [];
              for (const row of chunk) {
                const base = params.length;
                values.push(
                  `($${base + 1}::text,$${base + 2}::text,$${base + 3}::text,$${base + 4}::text,$${base + 5}::text,$${base + 6}::bigint,$${base + 7}::text,$${base + 8}::bigint,$${base + 9}::text[],$${base + 10}::bigint)`,
                );
                params.push(
                  ...k,
                  row.path,
                  row.sha256,
                  row.size,
                  row.nodeKind,
                  row.revision,
                  row.readers,
                  row.policyEpoch,
                );
              }
              await client.query(
                `INSERT INTO ha_document_heads(tenant_id,project_id,repo_id,path,sha256,size,node_kind,revision,readers,policy_epoch) VALUES ${values.join(",")} ON CONFLICT (tenant_id,project_id,repo_id,path) DO UPDATE SET sha256=EXCLUDED.sha256,size=EXCLUDED.size,node_kind=EXCLUDED.node_kind,revision=EXCLUDED.revision,readers=EXCLUDED.readers,policy_epoch=EXCLUDED.policy_epoch`,
                params,
              );
            }
          } else {
            const sql = dialectUpsertValuesSql(capabilities, {
              table: "ha_document_heads",
              columns: [
                { name: "tenant_id", valueSql: "$1::text" },
                { name: "project_id", valueSql: "$2::text" },
                { name: "repo_id", valueSql: "$3::text" },
                { name: "path", valueSql: "$4::text" },
                { name: "sha256", valueSql: "$5::text" },
                { name: "size", valueSql: "$6::bigint" },
                { name: "node_kind", valueSql: "$7::text" },
                { name: "revision", valueSql: "$8::bigint" },
                { name: "readers", valueSql: "$9::text[]" },
                { name: "policy_epoch", valueSql: "$10::bigint" },
              ],
              conflictColumns: ["tenant_id", "project_id", "repo_id", "path"],
              updates: [
                { column: "sha256", valueSql: "EXCLUDED.sha256" },
                { column: "size", valueSql: "EXCLUDED.size" },
                { column: "node_kind", valueSql: "EXCLUDED.node_kind" },
                { column: "revision", valueSql: "EXCLUDED.revision" },
                { column: "readers", valueSql: "EXCLUDED.readers" },
                { column: "policy_epoch", valueSql: "EXCLUDED.policy_epoch" },
              ],
            });
            for (const row of items)
              await client.query(sql, [
                ...k,
                row.path,
                row.sha256,
                row.size,
                row.nodeKind,
                row.revision,
                row.readers,
                row.policyEpoch,
              ]);
          }
        },
        s,
      );
    };
    for await (const row of readNdjson<MigrationDocumentHead>(
      resolveExportPath(exportDirectory, files.documentHeads),
    )) {
      docHeadBatch.push(row);
      if (docHeadBatch.length >= MIGRATION_OUTCOME_BATCH_SIZE) await flushDocHeadBatch();
    }
    await flushDocHeadBatch();

    // 5. Import command outcomes in bounded transactions.
    let outcomeBatch: MigrationOutcome[] = [];
    const flushOutcomeBatch = async () => {
      if (outcomeBatch.length === 0) return;
      const items = outcomeBatch;
      outcomeBatch = [];
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query("SET LOCAL synchronous_commit = off");
          await requirePrepared(client);
          const capabilities = getClientDialectCapabilities(client);
          if (capabilities.supportsOnConflict) {
            for (let offset = 0; offset < items.length; offset += PG_OUTCOME_SQL_CHUNK) {
              const chunk = items.slice(offset, offset + PG_OUTCOME_SQL_CHUNK),
                values: string[] = [],
                params: unknown[] = [];
              for (const o of chunk) {
                const base = params.length;
                values.push(
                  `($${base + 1}::text,$${base + 2}::text,$${base + 3}::text,$${base + 4}::text,$${base + 5}::text,$${base + 6}::bigint,$${base + 7}::bigint,$${base + 8}::text,$${base + 9}::text,$${base + 10}::text,$${base + 11}::text::timestamptz,$${base + 12}::text[],$${base + 13}::text[],$${base + 14}::bigint,$${base + 11}::text,0::bigint)`,
                );
                params.push(
                  ...k,
                  o.opId,
                  o.status,
                  o.firstRevision,
                  o.lastRevision,
                  o.intentDigest,
                  o.summary,
                  o.rejectionCode,
                  o.recordedAt,
                  o.memberOpIds,
                  o.readers,
                  o.policyEpoch,
                );
              }
              await client.query(
                `INSERT INTO ha_command_outcomes(tenant_id,project_id,repo_id,op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,recorded_at,member_op_ids,readers,policy_epoch,recorded_at_text,replication_sequence) VALUES ${values.join(",")} ON CONFLICT (tenant_id,project_id,repo_id,op_id) DO NOTHING`,
                params,
              );
            }
          } else {
            const sql = dialectUpsertValuesSql(capabilities, {
              table: "ha_command_outcomes",
              columns: [
                { name: "tenant_id", valueSql: "$1::text" },
                { name: "project_id", valueSql: "$2::text" },
                { name: "repo_id", valueSql: "$3::text" },
                { name: "op_id", valueSql: "$4::text" },
                { name: "status", valueSql: "$5::text" },
                { name: "first_revision", valueSql: "$6::bigint" },
                { name: "last_revision", valueSql: "$7::bigint" },
                { name: "intent_digest", valueSql: "$8::text" },
                { name: "intent_summary", valueSql: "$9::text" },
                { name: "rejection_code", valueSql: "$10::text" },
                { name: "recorded_at", valueSql: "$11::text::timestamptz" },
                { name: "member_op_ids", valueSql: "$12::text[]" },
                { name: "readers", valueSql: "$13::text[]" },
                { name: "policy_epoch", valueSql: "$14::bigint" },
                { name: "recorded_at_text", valueSql: "$11::text" },
                { name: "replication_sequence", valueSql: "0::bigint" },
              ],
              conflictColumns: ["tenant_id", "project_id", "repo_id", "op_id"],
            });
            for (const o of items)
              await client.query(sql, [
                ...k,
                o.opId,
                o.status,
                o.firstRevision,
                o.lastRevision,
                o.intentDigest,
                o.summary,
                o.rejectionCode,
                o.recordedAt,
                o.memberOpIds,
                o.readers,
                o.policyEpoch,
              ]);
          }
        },
        s,
      );
    };
    for await (const outcome of readNdjson<MigrationOutcome>(resolveExportPath(exportDirectory, files.outcomes))) {
      outcomeBatch.push(outcome);
      if (outcomeBatch.length >= MIGRATION_OUTCOME_BATCH_SIZE) await flushOutcomeBatch();
    }
    await flushOutcomeBatch();

    // 6. Commit head cut + rebuild projection streaming from NDJSON and verified raw CAS blobs.
    await withPostgresTransaction(
      pool,
      async (client) => {
        await requirePrepared(client);
        const history = randomUUID();
        await client.query("SET LOCAL synchronous_commit = on");
        await client.query(
          "UPDATE ha_repo_heads SET revision=$4,head_op_id=$5,head_event_digest=$6,head_digest=$7,replication_history=$8 WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
          [
            ...k,
            tuple.cut.revision,
            lastEvent?.opId ?? null,
            lastEvent?.digest ?? null,
            lastEvent ? tuple.cut.headDigest : null,
            history,
          ],
        );
        afterPostgresCommit(client, () =>
          advanceConfirmedRepoCut(client, s, repoId, {
            history,
            confirmedRevision: tuple.cut.revision,
            confirmedSequence: 0,
          }),
        );
        const eventsFile = resolveExportPath(exportDirectory, files.events);
        async function* replayBatches(): AsyncGenerator<PgProjectionRebuildStreamBatch> {
          let batchEvents: ReturnType<typeof parseCanonicalEvent>[] = [],
            readersByRevision = new Map<number, readonly string[]>();
          for await (const row of readNdjson<MigrationEvent>(eventsFile)) {
            readersByRevision.set(row.revision, row.readers);
            batchEvents.push(parseCanonicalEvent(row.eventJson));
            if (batchEvents.length >= MIGRATION_EVENT_BATCH_SIZE) {
              const events = batchEvents,
                readers = readersByRevision;
              batchEvents = [];
              readersByRevision = new Map();
              yield {
                events,
                readEventReaders: (event) => readers.get(event.workspaceRevision) ?? s.readers,
              };
            }
          }
          if (batchEvents.length > 0) {
            const events = batchEvents,
              readers = readersByRevision;
            yield {
              events,
              readEventReaders: (event) => readers.get(event.workspaceRevision) ?? s.readers,
            };
          }
        }
        await rebuildPgProjectionStream(client, s, {
          batches: replayBatches(),
          sourceRevision: tuple.cut.revision,
          readContentBlob: (sha256) => readVerifiedExportBlob(exportDirectory, files.blobDirectory, sha256),
        });
      },
      s,
    );
  }
}
