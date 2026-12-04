import type { Pool } from "pg";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import type { ContentBlobStore } from "./content-blob-store.ts";
import { withPostgresTransaction } from "./transaction.ts";

export interface MigratePgContentBlobsOptions {
  readonly pool: Pool;
  readonly scope: PostgresEventStoreScope;
  readonly blobStore: ContentBlobStore;
  readonly batchSize?: number;
  readonly parallelism?: number;
  readonly minBytes?: number;
  readonly cursor?: string;
  readonly dryRun?: boolean;
  readonly verifyOnly?: boolean;
  readonly signal?: AbortSignal;
}

export interface MigratePgContentBlobsResult {
  readonly scanned: number;
  readonly migrated: number;
  readonly verified: number;
  readonly failed: readonly { readonly sha256: string; readonly message: string }[];
  readonly cursor?: string;
}

interface InlineBlobRow {
  readonly sha256: string;
  readonly size: string | number;
  readonly body: Buffer;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return value;
}

async function readBatch(options: MigratePgContentBlobsOptions, after: string | undefined): Promise<InlineBlobRow[]> {
  return withPostgresTransaction(
    options.pool,
    async (client) => {
      const result = await client.query<InlineBlobRow>(
        `SELECT sha256, size, body
           FROM ha_content_blobs
          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
            AND storage_backend='pg' AND body IS NOT NULL AND size >= $4
            AND ($5::text IS NULL OR sha256 > $5)
          ORDER BY sha256
          LIMIT $6`,
        [
          options.scope.tenantId,
          options.scope.projectId,
          options.scope.policyEpoch,
          options.minBytes ?? 0,
          after ?? null,
          options.batchSize ?? 1,
        ],
      );
      return result.rows;
    },
    options.scope,
    { readOnly: true },
  );
}

async function switchToS3(options: MigratePgContentBlobsOptions, row: InlineBlobRow): Promise<boolean> {
  return withPostgresTransaction(
    options.pool,
    async (client) => {
      const result = await client.query(
        `UPDATE ha_content_blobs
            SET storage_backend='s3', body=NULL
          WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND sha256=$4
            AND storage_backend='pg' AND body IS NOT NULL AND body=$5 AND size=$6`,
        [options.scope.tenantId, options.scope.projectId, options.scope.policyEpoch, row.sha256, row.body, row.size],
      );
      return result.rowCount === 1;
    },
    options.scope,
  );
}

async function verifyObject(options: MigratePgContentBlobsOptions, row: InlineBlobRow): Promise<void> {
  const address = { tenantId: options.scope.tenantId, projectId: options.scope.projectId, sha256: row.sha256 },
    size = Number(row.size);
  if (!Number.isSafeInteger(size) || size < 0 || row.body.byteLength !== size) {
    throw new Error(`PostgreSQL blob ${row.sha256} has an inconsistent stored size`);
  }
  const stat = await options.blobStore.stat(address, { signal: options.signal });
  if (!stat) throw new Error(`S3 blob ${row.sha256} is missing after upload`);
  if (stat.size !== size || stat.sha256 !== row.sha256) {
    throw new Error(
      `S3 blob ${row.sha256} stat mismatch: expected ${size} bytes and ${row.sha256}, got ${stat.size} bytes and ${stat.sha256}`,
    );
  }
  const body = await options.blobStore.get(address, { expectedSize: size, signal: options.signal });
  if (!body || body.byteLength !== size || sha256Bytes(body) !== row.sha256) {
    throw new Error(`S3 blob ${row.sha256} failed byte-count or SHA-256 verification`);
  }
}

async function migrateRow(
  options: MigratePgContentBlobsOptions,
  row: InlineBlobRow,
): Promise<MigratePgContentBlobsResult["failed"][number] | undefined> {
  try {
    if (!options.verifyOnly) {
      await options.blobStore.put(
        { tenantId: options.scope.tenantId, projectId: options.scope.projectId, sha256: row.sha256 },
        row.body,
        { signal: options.signal },
      );
    }
    await verifyObject(options, row);
    if (!options.verifyOnly && !(await switchToS3(options, row))) {
      throw new Error(`PostgreSQL blob ${row.sha256} changed before its S3 pointer could be switched`);
    }
  } catch (error) {
    return { sha256: row.sha256, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function migratePgContentBlobsToS3(
  options: MigratePgContentBlobsOptions,
): Promise<MigratePgContentBlobsResult> {
  const batchSize = positiveInteger(options.batchSize ?? 1, "batchSize"),
    parallelism = positiveInteger(options.parallelism ?? 4, "parallelism"),
    minBytes = options.minBytes ?? 0;
  if (!Number.isSafeInteger(minBytes) || minBytes < 0)
    throw new TypeError("minBytes must be a non-negative safe integer");
  if (options.blobStore.backend !== "s3") throw new TypeError("S3 blobStore is required for PostgreSQL blob migration");

  let cursor = options.cursor,
    scanned = 0,
    switched = 0,
    verified = 0;
  const failed: { sha256: string; message: string }[] = [];
  for (;;) {
    options.signal?.throwIfAborted();
    const rows = await readBatch({ ...options, batchSize, parallelism, minBytes }, cursor);
    if (rows.length === 0) break;
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(parallelism, rows.length) }, async () => {
      for (;;) {
        options.signal?.throwIfAborted();
        const index = nextIndex++;
        if (index >= rows.length) return;
        scanned += 1;
        if (options.dryRun) continue;
        const failure = await migrateRow(options, rows[index]!);
        if (failure) {
          failed.push(failure);
          continue;
        }
        verified += 1;
        if (!options.verifyOnly) switched += 1;
      }
    });
    await Promise.all(workers);
    cursor = rows.at(-1)!.sha256;
  }
  return {
    scanned,
    migrated: switched,
    verified,
    failed,
    ...(cursor === undefined || failed.length > 0 || options.dryRun || options.verifyOnly ? {} : { cursor }),
  };
}
