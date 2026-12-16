import type { Pool, PoolClient } from "pg";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { validateContentRange } from "../content-blob-range.ts";
import type { ContentBlobStore } from "./content-blob-store.ts";
import { withPostgresTransaction } from "./transaction.ts";

export interface PgContentBlobDualRow {
  readonly sha256: string;
  readonly size: string | number;
  readonly body: Buffer | null;
  readonly storage_backend?: string | null;
}

/**
 * Resolve bytes for a PG `ha_content_blobs` row that has ALREADY passed PG FORCE ROW LEVEL SECURITY.
 * Inline rows (`body IS NOT NULL`) return directly; external S3 rows (`body IS NULL`) fetch from
 * `blobStore` and fail closed if unconfigured, missing, size-mismatched, or SHA-256 corrupted.
 */
export async function resolvePgContentBlobRow(
  row: PgContentBlobDualRow,
  scope: { readonly tenantId: string; readonly projectId: string },
  blobStore?: ContentBlobStore,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const expectedSize = Number(row.size);
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
    throw new TaskEventStoreError("invalid_store", `content blob ${row.sha256} has invalid stored size`);
  }
  if (row.body !== null) {
    return Uint8Array.from(row.body);
  }
  const backend = row.storage_backend ?? "s3";
  if (backend !== "s3") {
    throw new TaskEventStoreError(
      "invalid_store",
      `content blob ${row.sha256} has NULL body with unsupported storage_backend "${backend}"`,
    );
  }
  if (!blobStore || blobStore.backend !== "s3") {
    throw new TaskEventStoreError(
      "invalid_store",
      `content blob ${row.sha256} is stored in backend "s3" but no S3 ContentBlobStore is configured`,
    );
  }
  const body = await blobStore.get(
    { tenantId: scope.tenantId, projectId: scope.projectId, sha256: row.sha256 },
    { expectedSize, signal },
  );
  if (body === null) {
    throw new TaskEventStoreError("invalid_store", `content blob ${row.sha256} is missing from S3 backend`);
  }
  return body;
}

/** Transaction-local S3 read-through for all projection consumers, including decision search.
 * Row visibility and storage backend checks still precede get(), even for a freshly uploaded SHA. */
export function withAppendedBlobs(
  store: ContentBlobStore,
  scope: { readonly tenantId: string; readonly projectId: string },
  blobs: ReadonlyMap<string, { readonly body: Uint8Array }>,
): ContentBlobStore {
  return {
    backend: store.backend,
    get: async (address, options) => {
      options?.signal?.throwIfAborted();
      const blob = blobs.get(address.sha256);
      if (
        blob &&
        address.tenantId === scope.tenantId &&
        address.projectId === scope.projectId &&
        options?.expectedSize === blob.body.byteLength
      )
        return blob.body;
      return store.get(address, options);
    },
    put: store.put.bind(store),
    getRange: store.getRange.bind(store),
    exists: store.exists.bind(store),
    stat: store.stat.bind(store),
  };
}

/**
 * Single-blob dual-read under an active RLS-scoped transaction client.
 * PG RLS is always checked first; returns `null` if invisible or absent without touching S3.
 */
export async function readPgContentBlobDual(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string },
  sha256: string,
  blobStore?: ContentBlobStore,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const row = (
    await client.query<{ readonly size: string; readonly body: Buffer | null; readonly storage_backend: string }>(
      "SELECT body, size, storage_backend FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
      [scope.tenantId, scope.projectId, sha256],
    )
  ).rows[0];
  if (!row) return null;
  return resolvePgContentBlobRow({ ...row, sha256 }, scope, blobStore, signal);
}

/**
 * Upload immutable content-addressed blobs to an external ContentBlobStore outside any PG
 * transaction or `ha_repo_heads FOR UPDATE` lock, with bounded concurrency.
 */
export async function uploadContentBlobsForClaimCheck(
  blobStore: ContentBlobStore,
  scope: { readonly tenantId: string; readonly projectId: string },
  blobs: readonly { readonly sha256: string; readonly body: Uint8Array }[],
  signal?: AbortSignal,
): Promise<void> {
  if (blobs.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(4, blobs.length);
  const runWorker = async (): Promise<void> => {
    for (;;) {
      signal?.throwIfAborted();
      const current = nextIndex;
      if (current >= blobs.length) return;
      nextIndex = current + 1;
      const blob = blobs[current]!;
      await blobStore.put({ tenantId: scope.tenantId, projectId: scope.projectId, sha256: blob.sha256 }, blob.body, {
        signal,
      });
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

/**
 * Application-layer reader gate for principal-facing reads of S3 rows (dec_7570523882C3EEB5122A2B2388 CH2).
 * PG RLS only isolates tenant/project/epoch; it does not compare `readers`. An empty caller reader set
 * is the existing unrestricted convention (`cardinality(readers)=0`). Inline rows keep their legacy
 * semantics (C1); S3 rows the caller cannot read are reported as absent, like RLS-invisible rows,
 * and no S3 request is issued.
 */
export function s3RowReadable(rowReaders: readonly string[], callerReaders: readonly string[] | undefined): boolean {
  if (!callerReaders || callerReaders.length === 0) return true;
  return rowReaders.some((reader) => callerReaders.includes(reader));
}

/**
 * Full content blob read for `executePostgresRead`: enforces PG FORCE ROW LEVEL SECURITY first and
 * releases the PG transaction/connection before performing any external S3 I/O.
 */
export async function readPgContentBlobBase64Dual(
  pool: Pool,
  scope: PostgresEventStoreScope,
  sha256: string,
  options: { readonly blobStore?: ContentBlobStore; readonly signal?: AbortSignal } = {},
): Promise<string | null> {
  const row = await withPostgresTransaction(
    pool,
    async (client) =>
      (
        await client.query<{
          readonly size: string;
          readonly body: Buffer | null;
          readonly storage_backend: string;
          readonly readers: readonly string[];
        }>(
          "SELECT size, body, storage_backend, readers FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, sha256],
        )
      ).rows[0] ?? null,
    scope,
    { isolationLevel: "repeatable read", readOnly: true },
  );
  if (!row) return null;
  if (row.body === null && !s3RowReadable(row.readers, scope.readers)) return null;
  const bytes = await resolvePgContentBlobRow({ ...row, sha256 }, scope, options.blobStore, options.signal);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/**
 * Bounded range read for `executePostgresRead`: enforces PG FORCE ROW LEVEL SECURITY first, slices
 * inline `bytea` server-side when `body IS NOT NULL`, or issues a native S3 `Range` read after
 * releasing the PG connection when `body IS NULL`.
 */
export async function readPgContentBlobRangeDual(
  pool: Pool,
  scope: PostgresEventStoreScope,
  input: { readonly sha256: string; readonly offset: number; readonly maxBytes: number },
  options: { readonly blobStore?: ContentBlobStore; readonly signal?: AbortSignal } = {},
): Promise<Uint8Array | null> {
  validateContentRange(input.offset, input.maxBytes);
  const row = await withPostgresTransaction(
    pool,
    async (client) =>
      (
        await client.query<{
          readonly size: string;
          readonly storage_backend: string;
          readonly body_is_null: boolean;
          readonly body: Buffer | null;
          readonly readers: readonly string[];
        }>(
          `SELECT size,
                  storage_backend,
                  readers,
                  body IS NULL AS body_is_null,
                  CASE WHEN body IS NULL THEN NULL
                       WHEN $4::bigint >= size THEN ''::bytea
                       ELSE substring(body FROM ($4::bigint + 1)::integer FOR LEAST($5::bigint, size - $4::bigint)::integer)
                  END AS body
             FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3`,
          [scope.tenantId, scope.projectId, input.sha256, input.offset, input.maxBytes],
        )
      ).rows[0] ?? null,
    scope,
    { isolationLevel: "repeatable read", readOnly: true },
  );
  if (!row) return null;
  if (!row.body_is_null && row.body !== null) return Uint8Array.from(row.body);
  if (!s3RowReadable(row.readers, scope.readers)) return null;
  const size = Number(row.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("stored content object size is invalid");
  if (row.storage_backend !== "s3") {
    throw new TaskEventStoreError(
      "invalid_store",
      `content blob ${input.sha256} has NULL body with unsupported storage_backend "${row.storage_backend}"`,
    );
  }
  if (!options.blobStore || options.blobStore.backend !== "s3") {
    throw new TaskEventStoreError(
      "invalid_store",
      `content blob ${input.sha256} is stored in backend "s3" but no S3 ContentBlobStore is configured`,
    );
  }
  if (input.offset >= size) return new Uint8Array(0);
  const bytes = await options.blobStore.getRange(
    { tenantId: scope.tenantId, projectId: scope.projectId, sha256: input.sha256 },
    input.offset,
    input.maxBytes,
    { expectedSize: size, signal: options.signal },
  );
  if (bytes === null) {
    throw new TaskEventStoreError("invalid_store", `content blob ${input.sha256} is missing from S3 backend`);
  }
  return bytes;
}
