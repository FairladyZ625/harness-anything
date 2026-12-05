import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { canonicalEventEntityRefs } from "@harness-anything/kernel";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { assertPostgresClaims } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { dialectUpsertSelectSql, dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { uploadContentBlobsForClaimCheck } from "../postgres/pg-blob-read.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../postgres/scope-schema.ts";
import { advanceConfirmedRepoCut, afterPostgresCommit, withPostgresTransaction } from "../postgres/transaction.ts";
import { pgDefaultEventSummaryEntry } from "../pg/pg-event-read-index-migration.ts";
import { rebuildPgProjectionStream, type PgProjectionRebuildStreamBatch } from "../pg/pg-task-event-materialize.ts";
import { validateStorageManifest } from "./manifest.ts";
import {
  MIGRATION_BLOB_BATCH_BYTES,
  MIGRATION_BLOB_BATCH_COUNT,
  MIGRATION_EVENT_BATCH_SIZE,
  MIGRATION_OUTCOME_BATCH_SIZE,
  readNdjsonBatches,
  readVerifiedExportBlob,
  resolveExportPath,
} from "./stream-files.ts";
import {
  StorageMigrationError,
  type MigrationBlobEntry,
  type MigrationDocumentHead,
  type MigrationEvent,
  type MigrationOutcome,
  type MigrationTuple,
  type StorageMigrationManifest,
  type StorageMigrationRecord,
} from "./types.ts";

const PG_BLOB_CHECK_CHUNK = 1_000;
const SCOPED_TYPES = {
  ...Object.fromEntries(
    Object.values(POSTGRES_SCOPE_SCHEMA_CONTRACT.columns)
      .filter((column) => column !== POSTGRES_SCOPE_SCHEMA_CONTRACT.columns.policyEpoch)
      .map((column) => [column, "text"]),
  ),
  [POSTGRES_SCOPE_SCHEMA_CONTRACT.columns.policyEpoch]: "bigint",
};
const REPO_COLUMNS = { ...SCOPED_TYPES, repo_id: "text" };
const REPO_KEY = Object.keys(REPO_COLUMNS);

interface MigrationBatchSpec {
  readonly table: string;
  readonly types: Readonly<Record<string, string>>;
  readonly conflictColumns: readonly string[];
  readonly updateColumns?: readonly string[];
}

/** Recordsets retain ragged text arrays and avoid growing the number of bind parameters with the batch. */
async function insertBatch(
  client: PoolClient,
  { table, types, conflictColumns, updateColumns }: MigrationBatchSpec,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<void> {
  if (rows.length === 0) return;
  const capabilities = getClientDialectCapabilities(client),
    columns = Object.keys(types),
    updates = updateColumns?.map((column) => ({ column, valueSql: `EXCLUDED.${column}` })),
    whereSql = updateColumns
      ?.map((column) => table + "." + column + " IS DISTINCT FROM EXCLUDED." + column)
      .join(" OR ");

  if (capabilities.supportsOnConflict) {
    // Send a single large row and non-null bytea values directly to avoid duplicating their payloads as JSON.
    const bindRows =
      rows.length === 1 ||
      !capabilities.supportsExtendedJsonb ||
      columns.some((column) => types[column] === "bytea" && rows.some((row) => row[column] !== null));
    const params: unknown[] = [];
    const selectSql = bindRows
      ? "SELECT * FROM (VALUES " +
        rows
          .map(
            (row) =>
              "(" + columns.map((column) => "$" + params.push(row[column]) + "::" + types[column]).join(",") + ")",
          )
          .join(",") +
        ") AS batch(" +
        columns.join(",") +
        ")"
      : "SELECT * FROM jsonb_to_recordset($1::jsonb) AS batch(" +
        columns.map((column) => column + " " + types[column]).join(",") +
        ")";
    await client.query(
      dialectUpsertSelectSql(capabilities, { table, columns, selectSql, conflictColumns, updates, whereSql }),
      bindRows ? params : [JSON.stringify(rows)],
    );
    return;
  }

  const sql = dialectUpsertValuesSql(capabilities, {
    table,
    columns: columns.map((name, index) => ({ name, valueSql: "$" + (index + 1) + "::" + types[name] })),
    conflictColumns,
    updates,
    whereSql,
  });
  for (const row of rows)
    await client.query(
      sql,
      columns.map((column) => row[column]),
    );
}

const EVENT_BATCH: MigrationBatchSpec = {
  table: "ha_events",
  types: {
    ...REPO_COLUMNS,
    revision: "bigint",
    op_id: "text",
    event_id: "text",
    event_type: "text",
    event_json: "text",
    event_digest: "text",
    occurred_at: "text",
    actor_refs: "text[]",
    entity_refs: "text[]",
    readers: "text[]",
    recorded_at: "timestamptz",
    recorded_at_text: "text",
    default_summary_json: "text",
  },
  conflictColumns: [...REPO_KEY, "revision"],
};
const DOCUMENT_BATCH: MigrationBatchSpec = {
  table: "ha_document_heads",
  types: {
    ...REPO_COLUMNS,
    path: "text",
    sha256: "text",
    size: "bigint",
    node_kind: "text",
    revision: "bigint",
    readers: "text[]",
  },
  conflictColumns: [...REPO_KEY, "path"],
  updateColumns: ["sha256", "size", "node_kind", "revision", "readers", "policy_epoch"],
};
const OUTCOME_BATCH: MigrationBatchSpec = {
  table: "ha_command_outcomes",
  types: {
    ...REPO_COLUMNS,
    op_id: "text",
    status: "text",
    first_revision: "bigint",
    last_revision: "bigint",
    intent_digest: "text",
    intent_summary: "text",
    rejection_code: "text",
    recorded_at: "timestamptz",
    member_op_ids: "text[]",
    readers: "text[]",
    recorded_at_text: "text",
    replication_sequence: "bigint",
  },
  conflictColumns: [...REPO_KEY, "op_id"],
};

export async function loadPgMigrationManifest(input: {
  readonly pool: Pool;
  readonly repoId: string;
  readonly manifest: StorageMigrationManifest;
  readonly exportDirectory: string;
  readonly manifestValidated?: boolean;
  readonly blobStore?: ContentBlobStore;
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
  const { pool, repoId, manifest, exportDirectory, authority, blobStore } = input;
  if (!input.manifestValidated) await validateStorageManifest(manifest, exportDirectory);
  // Keep the repository fence through every scoped batch and projection rebuild.
  await withPostgresTransaction(pool, async (client) => {
    const current = (await authority(client, true))?.migration_control;
    if (
      current?.runId !== manifest.runId ||
      current.role !== "target" ||
      !["prepared", "activation_failed"].includes(current.phase)
    )
      throw new StorageMigrationError("storage_migration_conflict", "PostgreSQL import requires prepared target");
    await client.query("SET LOCAL synchronous_commit = on");
    for (const tuple of manifest.tuples) await importTuple(client, repoId, tuple, current, exportDirectory, blobStore);
  });
}

async function importTuple(
  client: PoolClient,
  repoId: string,
  tuple: MigrationTuple,
  control: StorageMigrationRecord,
  exportDirectory: string,
  blobStore: ContentBlobStore | undefined,
): Promise<void> {
  const s = tuple.scope,
    files = tuple.files!,
    k = [s.tenantId, s.projectId, repoId],
    scopeColumns = { tenant_id: s.tenantId, project_id: s.projectId },
    repoColumns = { ...scopeColumns, repo_id: repoId },
    claims = POSTGRES_SCOPE_SCHEMA_CONTRACT.claims;
  assertPostgresClaims(s);
  await client.query("SELECT set_config($1,$2,true), set_config($3,$4,true), set_config($5,$6,true)", [
    claims.tenantId,
    s.tenantId,
    claims.projectId,
    s.projectId,
    claims.policyEpoch,
    String(s.policyEpoch),
  ]);

  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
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
      conflictColumns: REPO_KEY,
    }),
    [...k, s.readers, s.policyEpoch, JSON.stringify(control), control.epoch, "migration:" + control.runId],
  );

  const readBlob = (sha256: string, size?: number) =>
    readVerifiedExportBlob(exportDirectory, files.blobDirectory, sha256, size);
  const external = blobStore?.backend === "s3",
    blobSpec: MigrationBatchSpec = {
      table: "ha_content_blobs",
      types: {
        ...SCOPED_TYPES,
        sha256: "text",
        size: "bigint",
        body: "bytea",
        readers: "text[]",
        storage_backend: "text",
      },
      conflictColumns: [...Object.keys(SCOPE_COLUMNS), "sha256"],
    };
  let blobs: { readonly entry: MigrationBlobEntry; readonly body: Uint8Array }[] = [],
    blobBytes = 0;
  const flushBlobs = async () => {
    if (blobs.length === 0) return;
    if (external) {
      // Object uploads are content addressed; the SQL transaction owns visibility of their references.
      await uploadContentBlobsForClaimCheck(
        blobStore,
        s,
        blobs.map(({ entry, body }) => ({ sha256: entry.sha256, body })),
      );
    }
    await insertBatch(
      client,
      blobSpec,
      blobs.map(({ entry, body }) => ({
        ...scopeColumns,
        sha256: entry.sha256,
        size: entry.size,
        body: external ? null : Buffer.from(body.buffer, body.byteOffset, body.byteLength),
        readers: entry.readers,
        policy_epoch: entry.policyEpoch,
        storage_backend: external ? "s3" : "pg",
      })),
    );
    blobs = [];
    blobBytes = 0;
  };
  for await (const entries of readNdjsonBatches<MigrationBlobEntry>(
    resolveExportPath(exportDirectory, files.blobs),
    PG_BLOB_CHECK_CHUNK,
  )) {
    const existing = new Set(
      (
        await client.query<{ readonly sha256: string }>(
          "SELECT sha256 FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256 = ANY($3::text[])",
          [...k.slice(0, 2), entries.map((entry) => entry.sha256)],
        )
      ).rows.map((row) => row.sha256),
    );
    for (const entry of entries) {
      if (existing.has(entry.sha256)) continue;
      existing.add(entry.sha256);
      if (blobs.length >= MIGRATION_BLOB_BATCH_COUNT || blobBytes + entry.size > MIGRATION_BLOB_BATCH_BYTES)
        await flushBlobs();
      const body = readBlob(entry.sha256, entry.size);
      blobs.push({ entry, body });
      blobBytes += body.byteLength;
    }
  }
  await flushBlobs();

  // Older migrations could commit partial data before failure. Keep their contiguous-prefix fast path.
  const existing = (
    await client.query<{ readonly max_rev: string; readonly cnt: string }>(
      "SELECT COALESCE(MAX(revision), 0)::text AS max_rev, COUNT(*)::text AS cnt FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
      k,
    )
  ).rows[0]!;
  const skipThrough = existing.max_rev === existing.cnt ? Number(existing.max_rev) : 0;
  const eventsFile = resolveExportPath(exportDirectory, files.events);
  let lastEvent: MigrationEvent | undefined;
  for await (const events of readNdjsonBatches<MigrationEvent>(eventsFile, MIGRATION_EVENT_BATCH_SIZE)) {
    lastEvent = events.at(-1)!;
    await insertBatch(
      client,
      EVENT_BATCH,
      events
        .filter((row) => row.revision > skipThrough)
        .map((row) => {
          const event = parseCanonicalEvent(row.eventJson);
          return {
            ...repoColumns,
            revision: row.revision,
            op_id: row.opId,
            event_id: event.eventId,
            event_type: event.type,
            event_json: row.eventJson,
            event_digest: row.digest,
            occurred_at: row.occurredAt,
            actor_refs: [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
            entity_refs: canonicalEventEntityRefs(event),
            readers: row.readers,
            policy_epoch: row.policyEpoch,
            recorded_at: row.recordedAt,
            recorded_at_text: row.recordedAt,
            default_summary_json: pgDefaultEventSummaryEntry(event, row.revision).summaryJson,
          };
        }),
    );
  }

  for await (const heads of readNdjsonBatches<MigrationDocumentHead>(
    resolveExportPath(exportDirectory, files.documentHeads),
    MIGRATION_OUTCOME_BATCH_SIZE,
  )) {
    await insertBatch(
      client,
      DOCUMENT_BATCH,
      heads.map((row) => ({
        ...repoColumns,
        path: row.path,
        sha256: row.sha256,
        size: row.size,
        node_kind: row.nodeKind,
        revision: row.revision,
        readers: row.readers,
        policy_epoch: row.policyEpoch,
      })),
    );
  }

  for await (const outcomes of readNdjsonBatches<MigrationOutcome>(
    resolveExportPath(exportDirectory, files.outcomes),
    MIGRATION_OUTCOME_BATCH_SIZE,
  )) {
    const existing = new Set(
      (
        await client.query<{ readonly op_id: string }>(
          "SELECT op_id FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND op_id = ANY($4::text[])",
          [...k, outcomes.map((row) => row.opId)],
        )
      ).rows.map((row) => row.op_id),
    );
    await insertBatch(
      client,
      OUTCOME_BATCH,
      outcomes
        .filter((row) => !existing.has(row.opId))
        .map((row) => ({
          ...repoColumns,
          op_id: row.opId,
          status: row.status,
          first_revision: row.firstRevision,
          last_revision: row.lastRevision,
          intent_digest: row.intentDigest,
          intent_summary: row.summary,
          rejection_code: row.rejectionCode,
          recorded_at: row.recordedAt,
          member_op_ids: row.memberOpIds,
          readers: row.readers,
          policy_epoch: row.policyEpoch,
          recorded_at_text: row.recordedAt,
          replication_sequence: 0,
        })),
    );
  }

  const history = randomUUID();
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
  async function* replayBatches(): AsyncGenerator<PgProjectionRebuildStreamBatch> {
    for await (const rows of readNdjsonBatches<MigrationEvent>(eventsFile, MIGRATION_EVENT_BATCH_SIZE)) {
      const readers = new Map(rows.map((row) => [row.revision, row.readers]));
      yield {
        events: rows.map((row) => parseCanonicalEvent(row.eventJson)),
        readEventReaders: (event) => readers.get(event.workspaceRevision) ?? s.readers,
      };
    }
  }
  await rebuildPgProjectionStream(client, s, {
    batches: replayBatches(),
    sourceRevision: tuple.cut.revision,
    readContentBlob: readBlob,
    readContentBlobs: async (sha256s) => new Map(sha256s.map((sha256) => [sha256, readBlob(sha256)])),
    blobStore,
    skipDefaultEventSummaries: true,
  });
}
