import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { createTextDigestAccumulator } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { resolvePgContentBlobRow } from "../postgres/pg-blob-read.ts";
import type { PostgresEventStoreScope } from "../postgres/pg-event-store.ts";
import { ensurePgProjectionSchema, PG_PROJECTION_AUDIT_TABLES } from "../pg/pg-projection-schema.ts";
import {
  mergeRawProjectionColumns,
  pgProjectionRawSelectSql,
  pgProjectionRowSource,
} from "../pg/pg-projection-stored-rows.ts";
import { rebuildPgProjectionStream, type PgProjectionRebuildStreamBatch } from "../pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import { assertMigrationValue } from "./manifest.ts";
import { MIGRATION_EVENT_BATCH_SIZE, feedCanonicalJson } from "./stream-files.ts";

const EXCLUDE_COLUMNS = ["updated_at", "state_digest"] as const;
const AUDIT_FETCH_BATCH = 2_000;
const AUDIT_WIDE_FETCH_BATCH = 500;
const MASK_64 = (1n << 64n) - 1n;

interface TableMultisetDigest {
  readonly count: number;
  readonly sum: string;
  readonly xor: string;
}

function withoutExcluded(row: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  const excluded = new Set<string>(columns),
    next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) if (!excluded.has(key)) next[key] = value;
  return next;
}

function normalizeStoredRow(
  table: string,
  raw: Record<string, unknown>,
  resolvedTerm?: string | null,
): Record<string, unknown> {
  const excluded = new Set<string>(EXCLUDE_COLUMNS),
    next: Record<string, unknown> = {};
  if (table === "ha_decision_read_status") excluded.add("generation");
  if (table === "ha_decision_positions") excluded.add("term_slot");
  for (const [key, value] of Object.entries(raw)) {
    if (!excluded.has(key)) next[key] = value;
  }
  if (table === "ha_decision_positions") next.term = resolvedTerm ?? null;
  return next;
}

async function digestTable(
  client: PoolClient,
  table: string,
  scope: PostgresEventStoreScope,
): Promise<TableMultisetDigest> {
  const capabilities = getClientDialectCapabilities(client),
    source = await pgProjectionRowSource(client, table, {
      capabilities,
      excludeColumns: capabilities.supportsExtendedJsonb ? EXCLUDE_COLUMNS : [],
    }),
    cursorName = `ha_audit_${randomUUID().replaceAll("-", "")}`,
    whereSql = "projection.tenant_id=$1 AND projection.project_id=$2 AND projection.policy_epoch=$3",
    params = [scope.tenantId, scope.projectId, scope.policyEpoch],
    extraSelect =
      !capabilities.supportsExtendedJsonb && table === "ha_decision_positions"
        ? ", dictionary.term AS resolved_term"
        : "",
    querySql = `SELECT (${source.rowExpr}) AS row_value${pgProjectionRawSelectSql(source.rawColumns)}${extraSelect} FROM ${source.fromSql} WHERE ${whereSql}`;

  // Order-independent 256-bit modular sum + XOR multiset hash over per-row canonical SHA-256 digests:
  // O(1) memory regardless of table size while catching any added, deleted, duplicated, or mutated row.
  let count = 0;
  const sum = [0n, 0n, 0n, 0n],
    xor = [0n, 0n, 0n, 0n];

  const fetchBatchSize = table === "ha_projection_values" ? AUDIT_WIDE_FETCH_BATCH : AUDIT_FETCH_BATCH;
  await client.query(`DECLARE "${cursorName}" NO SCROLL CURSOR FOR ${querySql}`, params);
  try {
    for (;;) {
      const page = await client.query<
        Record<string, unknown> & { row_value: Record<string, unknown>; resolved_term?: string | null }
      >(`FETCH ${fetchBatchSize} FROM "${cursorName}"`);
      if (page.rows.length === 0) break;
      for (const entry of page.rows) {
        const merged = mergeRawProjectionColumns(entry.row_value, entry, source.rawColumns),
          normalized = capabilities.supportsExtendedJsonb
            ? withoutExcluded(merged, EXCLUDE_COLUMNS)
            : normalizeStoredRow(table, merged, entry.resolved_term),
          rowAcc = createTextDigestAccumulator("sha256");
        feedCanonicalJson(rowAcc.feed, normalized);
        const digestHex = rowAcc.digest().slice("sha256:".length),
          digest = Buffer.from(digestHex, "hex");
        let carry = 0n;
        for (let index = 3; index >= 0; index--) {
          const word = digest.readBigUInt64BE(index * 8),
            added = sum[index]! + word + carry;
          sum[index] = added & MASK_64;
          carry = added >> 64n;
          xor[index] = xor[index]! ^ word;
        }
        count++;
      }
      if (page.rows.length < fetchBatchSize) break;
    }
  } finally {
    await client.query(`CLOSE "${cursorName}"`);
  }

  const formatWords = (words: readonly bigint[]) => words.map((word) => word.toString(16).padStart(16, "0")).join("");
  return { count, sum: formatWords(sum), xor: formatWords(xor) };
}

async function digestProjectionTables(
  client: PoolClient,
  scope: PostgresEventStoreScope,
): Promise<Record<string, TableMultisetDigest>> {
  const result: Record<string, TableMultisetDigest> = {};
  for (const table of PG_PROJECTION_AUDIT_TABLES) result[table] = await digestTable(client, table, scope);
  return result;
}

/** A same-dialect replay compares complete model values, including models without public lists.
 * Allocation slots resolve to exact words; unused dictionary addresses have no search meaning.
 * Every posting column remains. Wall-clock timestamps and the lazily computed digest are excluded.
 * The management transaction owns an isolated schema; the source is read by its granted login.
 * Both replay and table comparison stream in bounded batches so large repositories stay in O(1) RAM.
 */
export async function auditPgProjectionRows(
  admin: Pool,
  reader: Pool,
  input: {
    readonly scope: PostgresEventStoreScope;
    readonly repoId: string;
    readonly cutRevision: number;
    readonly blobStore?: ContentBlobStore;
  },
): Promise<void> {
  const actual = await withPostgresTransaction(
      reader,
      (client) => digestProjectionTables(client, input.scope),
      input.scope,
      { isolationLevel: "repeatable read" },
    ),
    schema = `ha_replay_${randomUUID().replaceAll("-", "")}`;
  await withPostgresTransaction(
    admin,
    async (client) => {
      await client.query(`CREATE SCHEMA "${schema}"`);
      // Read-index DDL and replay triggers must own their event table too. Resolving
      // ha_events through the public fallback would change the source's triggers.
      await client.query(
        /* @gate-identity state-store/migration.source.storage.src.migration.postgres-projection-audit.postgres-database */ `CREATE TABLE "${schema}".ha_events (LIKE ha_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
      );
      await client.query(
        `INSERT INTO "${schema}".ha_events SELECT * FROM ha_events
          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision<=$5`,
        [input.scope.tenantId, input.scope.projectId, input.scope.policyEpoch, input.repoId, input.cutRevision],
      );
      // Event triggers must resolve the replay's own derived ref index as well.
      await client.query(
        /* @gate-identity state-store/migration.source.storage.src.migration.postgres-projection-audit.postgres-database */ `CREATE TABLE "${schema}".ha_event_entity_refs (LIKE ha_event_entity_refs INCLUDING ALL)`,
      );
      await client.query(
        `INSERT INTO "${schema}".ha_event_entity_refs SELECT * FROM ha_event_entity_refs
          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision<=$5`,
        [input.scope.tenantId, input.scope.projectId, input.scope.policyEpoch, input.repoId, input.cutRevision],
      );
      await client.query(`SET LOCAL search_path TO "${schema}", public`);
      await ensurePgProjectionSchema(client, { indexBuild: "isolated", skipEventReadIndexes: true });
      async function* replayBatches(): AsyncGenerator<PgProjectionRebuildStreamBatch> {
        let afterRevision = 0;
        for (;;) {
          const page = await client.query<{ revision: string; event_json: string; readers: string[] }>(
            `SELECT revision, event_json, readers FROM "${schema}".ha_events
              WHERE revision > $1 ORDER BY revision LIMIT $2`,
            [afterRevision, MIGRATION_EVENT_BATCH_SIZE],
          );
          if (page.rows.length === 0) break;
          const readersByRevision = new Map<number, readonly string[]>(),
            events = page.rows.map((row) => {
              const rev = Number(row.revision);
              readersByRevision.set(rev, row.readers);
              return parseCanonicalEvent(row.event_json);
            });
          yield {
            events,
            readEventReaders: (event) => readersByRevision.get(event.workspaceRevision) ?? input.scope.readers,
          };
          afterRevision = Number(page.rows.at(-1)!.revision);
          if (page.rows.length < MIGRATION_EVENT_BATCH_SIZE) break;
        }
      }
      const readBlobs = async (sha256s: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>> => {
        const blobs = new Map<string, Uint8Array>();
        if (sha256s.length === 0) return blobs;
        const result = await client.query<{
          sha256: string;
          size: string;
          body: Buffer | null;
          storage_backend: string | null;
        }>(
          "SELECT sha256, size, body, storage_backend FROM public.ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256 = ANY($3::text[])",
          [input.scope.tenantId, input.scope.projectId, [...sha256s]],
        );
        for (const row of result.rows)
          blobs.set(row.sha256, await resolvePgContentBlobRow(row, input.scope, input.blobStore));
        return blobs;
      };
      await rebuildPgProjectionStream(client, input.scope, {
        batches: replayBatches(),
        sourceRevision: input.cutRevision,
        readContentBlob: async (sha256) => (await readBlobs([sha256])).get(sha256) ?? null,
        readContentBlobs: readBlobs,
        blobStore: input.blobStore,
        skipDefaultEventSummaries: true,
      });
      const expected = await digestProjectionTables(client, input.scope);
      assertMigrationValue(actual, expected, "complete PostgreSQL projection rows differ from canonical replay");
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    },
    input.scope,
    { rollbackOnly: () => true },
  );
}
