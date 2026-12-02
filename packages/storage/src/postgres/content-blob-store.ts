import type { Pool } from "pg";
import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { validateContentRange } from "../content-blob-range.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "./dialect.ts";
import { withPostgresTransaction } from "./transaction.ts";

export type ContentBlobStorageBackend = "pg" | "s3";

export interface ContentBlobAddress {
  readonly tenantId: string;
  readonly projectId: string;
  readonly sha256: string;
}

export interface ContentBlobStat {
  readonly size: number;
  readonly sha256: string;
}

export interface ContentBlobStore {
  readonly backend: ContentBlobStorageBackend;
  put(address: ContentBlobAddress, body: Uint8Array, options?: { readonly signal?: AbortSignal }): Promise<void>;
  get(
    address: ContentBlobAddress,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null>;
  getRange(
    address: ContentBlobAddress,
    offset: number,
    maxBytes: number,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null>;
  stat(address: ContentBlobAddress, options?: { readonly signal?: AbortSignal }): Promise<ContentBlobStat | null>;
  exists(address: ContentBlobAddress, options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  close?(): Promise<void> | void;
}

export interface S3BlobStoreCredentialsConfig {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface S3BlobStoreCredentialsFromEnvConfig {
  readonly accessKeyIdEnv: string;
  readonly secretAccessKeyEnv: string;
  readonly sessionTokenEnv?: string;
}

export interface S3BlobStoreConfig {
  readonly backend: "s3";
  readonly bucket: string;
  readonly region: string;
  /** Optional custom S3-compatible endpoint URL (COS, OSS, R2, MinIO, Silo, local test server). */
  readonly endpoint?: string;
  /** Optional key prefix prepended before `<tenantId>/<projectId>/sha256/<aa>/<sha256>`. */
  readonly prefix?: string;
  /** Required by path-style S3-compatible servers (MinIO, Silo, local fixtures). */
  readonly forcePathStyle?: boolean;
  /** Static credentials; mutually exclusive with `credentialsFromEnv`. Omit to use AWS SDK default chain. */
  readonly credentials?: S3BlobStoreCredentialsConfig;
  /** Explicit environment variable names for credentials; mutually exclusive with `credentials`. */
  readonly credentialsFromEnv?: S3BlobStoreCredentialsFromEnvConfig;
  /** Bounded HTTP request timeout in milliseconds (defaults to 30000). */
  readonly requestTimeoutMs?: number;
}

export type ContentBlobStoreConfig = S3BlobStoreConfig;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeSafeKeySegment(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new TypeError(`ContentBlobStore ${label} must be a non-empty path-safe segment`);
  }
  return value;
}

export function normalizeContentBlobAddress(address: ContentBlobAddress): ContentBlobAddress {
  normalizeSafeKeySegment(address.tenantId, "tenantId");
  normalizeSafeKeySegment(address.projectId, "projectId");
  if (typeof address.sha256 !== "string" || !SHA256_HEX_PATTERN.test(address.sha256)) {
    throw new TypeError("ContentBlobStore sha256 must be a 64-character lowercase hex digest");
  }
  return address;
}

export function normalizeS3Prefix(prefix: string | undefined): string {
  if (prefix === undefined) return "";
  if (typeof prefix !== "string" || CONTROL_CHAR_PATTERN.test(prefix) || prefix.includes("\\")) {
    throw new TypeError("blobStore.prefix must be a valid key prefix string");
  }
  const trimmed = prefix.replace(/^\/+|\/+$/gu, "");
  if (trimmed.length === 0) return "";
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new TypeError("blobStore.prefix must not contain empty or relative path segments");
  }
  return segments.join("/");
}

/** Deterministic content-addressed key: `[<prefix>/]<tenantId>/<projectId>/sha256/<aa>/<sha256>`. */
export function formatS3ContentBlobKey(prefix: string | undefined, address: ContentBlobAddress): string {
  normalizeContentBlobAddress(address);
  const normalizedPrefix = normalizeS3Prefix(prefix),
    shard = address.sha256.slice(0, 2),
    tenant = encodeURIComponent(address.tenantId),
    project = encodeURIComponent(address.projectId),
    core = `${tenant}/${project}/sha256/${shard}/${address.sha256}`;
  return normalizedPrefix ? `${normalizedPrefix}/${core}` : core;
}

export function parseContentBlobStoreConfig(raw: unknown): ContentBlobStoreConfig {
  if (!plainRecord(raw)) throw new TypeError("blobStore must be a JSON object");
  if (raw.backend !== "s3") throw new TypeError(`blobStore.backend must be "s3" (got ${JSON.stringify(raw.backend)})`);
  const bucket = raw.bucket;
  if (
    typeof bucket !== "string" ||
    bucket.trim().length === 0 ||
    /\s/u.test(bucket) ||
    CONTROL_CHAR_PATTERN.test(bucket)
  ) {
    throw new TypeError("blobStore.bucket must be a non-empty bucket name without whitespace");
  }
  const region = raw.region;
  if (
    typeof region !== "string" ||
    region.trim().length === 0 ||
    /\s/u.test(region) ||
    CONTROL_CHAR_PATTERN.test(region)
  ) {
    throw new TypeError("blobStore.region must be a non-empty region name");
  }
  if (raw.endpoint !== undefined) {
    if (typeof raw.endpoint !== "string" || raw.endpoint.trim().length === 0) {
      throw new TypeError("blobStore.endpoint must be a valid http(s) URL");
    }
    let parsed: URL;
    try {
      parsed = new URL(raw.endpoint);
    } catch {
      throw new TypeError("blobStore.endpoint must be a valid http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TypeError("blobStore.endpoint must use http: or https: protocol");
    }
  }
  if (raw.prefix !== undefined) normalizeS3Prefix(raw.prefix as string);
  if (raw.forcePathStyle !== undefined && typeof raw.forcePathStyle !== "boolean") {
    throw new TypeError("blobStore.forcePathStyle must be boolean");
  }
  if (raw.requestTimeoutMs !== undefined) {
    const ceiling = storageReadPolicy.defaultValue.deadlines.query * 10;
    const ms = raw.requestTimeoutMs;
    if (!Number.isSafeInteger(ms) || !validateStorageReadWindow(ms as number, ceiling)) {
      throw new TypeError(`blobStore.requestTimeoutMs must be an integer between 1 and ${ceiling}`);
    }
  }
  if (raw.credentials !== undefined && raw.credentialsFromEnv !== undefined) {
    throw new TypeError("blobStore cannot specify both credentials and credentialsFromEnv");
  }
  if (raw.credentials !== undefined) {
    if (!plainRecord(raw.credentials)) throw new TypeError("blobStore.credentials must be an object");
    if (typeof raw.credentials.accessKeyId !== "string" || raw.credentials.accessKeyId.length === 0) {
      throw new TypeError("blobStore.credentials.accessKeyId must be a non-empty string");
    }
    if (typeof raw.credentials.secretAccessKey !== "string" || raw.credentials.secretAccessKey.length === 0) {
      throw new TypeError("blobStore.credentials.secretAccessKey must be a non-empty string");
    }
    if (
      raw.credentials.sessionToken !== undefined &&
      (typeof raw.credentials.sessionToken !== "string" || raw.credentials.sessionToken.length === 0)
    ) {
      throw new TypeError("blobStore.credentials.sessionToken must be a non-empty string");
    }
  }
  if (raw.credentialsFromEnv !== undefined) {
    if (!plainRecord(raw.credentialsFromEnv)) throw new TypeError("blobStore.credentialsFromEnv must be an object");
    if (
      typeof raw.credentialsFromEnv.accessKeyIdEnv !== "string" ||
      raw.credentialsFromEnv.accessKeyIdEnv.length === 0
    ) {
      throw new TypeError("blobStore.credentialsFromEnv.accessKeyIdEnv must be a non-empty string");
    }
    if (
      typeof raw.credentialsFromEnv.secretAccessKeyEnv !== "string" ||
      raw.credentialsFromEnv.secretAccessKeyEnv.length === 0
    ) {
      throw new TypeError("blobStore.credentialsFromEnv.secretAccessKeyEnv must be a non-empty string");
    }
    if (
      raw.credentialsFromEnv.sessionTokenEnv !== undefined &&
      (typeof raw.credentialsFromEnv.sessionTokenEnv !== "string" ||
        raw.credentialsFromEnv.sessionTokenEnv.length === 0)
    ) {
      throw new TypeError("blobStore.credentialsFromEnv.sessionTokenEnv must be a non-empty string");
    }
  }
  return raw as unknown as ContentBlobStoreConfig;
}

export interface PostgresInlineBlobStoreOptions {
  readonly pool?: Pool;
  readonly scope?: PostgresEventStoreScope;
}

/**
 * Default zero-dependency PostgreSQL inline bytea implementation of ContentBlobStore.
 * When `blobStore` is omitted, PG event/read paths keep exact legacy inline behavior without
 * external object storage dependencies. When given a `pool` + `scope`, direct port calls operate
 * under PG FORCE ROW LEVEL SECURITY on `ha_content_blobs`.
 */
export class PostgresInlineBlobStore implements ContentBlobStore {
  readonly backend = "pg" as const;
  readonly #pool: Pool | undefined;
  readonly #scope: PostgresEventStoreScope | undefined;

  constructor(options: PostgresInlineBlobStoreOptions = {}) {
    this.#pool = options.pool;
    this.#scope = options.scope;
  }

  #requirePoolAndScope(address: ContentBlobAddress): { readonly pool: Pool; readonly scope: PostgresEventStoreScope } {
    normalizeContentBlobAddress(address);
    if (!this.#pool || !this.#scope) {
      throw new TaskEventStoreError(
        "invalid_store",
        "PostgresInlineBlobStore direct calls require a PostgreSQL pool and scope",
      );
    }
    if (this.#scope.tenantId !== address.tenantId || this.#scope.projectId !== address.projectId) {
      throw new TaskEventStoreError("invalid_store", "PostgresInlineBlobStore address does not match the active scope");
    }
    return { pool: this.#pool, scope: this.#scope };
  }

  async put(address: ContentBlobAddress, body: Uint8Array, options?: { readonly signal?: AbortSignal }): Promise<void> {
    options?.signal?.throwIfAborted();
    const { pool, scope } = this.#requirePoolAndScope(address);
    if (sha256Bytes(body) !== address.sha256) {
      throw new TaskEventStoreError("invalid_write_plan", `content blob ${address.sha256} failed SHA-256 verification`);
    }
    await withPostgresTransaction(
      pool,
      async (client) => {
        const capabilities = getClientDialectCapabilities(client);
        await client.query(
          dialectUpsertValuesSql(capabilities, {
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
          }),
          [
            address.tenantId,
            address.projectId,
            address.sha256,
            body.byteLength,
            Buffer.from(body.buffer, body.byteOffset, body.byteLength),
            scope.readers,
            scope.policyEpoch,
          ],
        );
      },
      scope,
    );
  }

  async get(
    address: ContentBlobAddress,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    const { pool, scope } = this.#requirePoolAndScope(address);
    return withPostgresTransaction(
      pool,
      async (client) => {
        const row = (
          await client.query<{ readonly size: string; readonly body: Buffer | null }>(
            "SELECT size, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
            [address.tenantId, address.projectId, address.sha256],
          )
        ).rows[0];
        if (!row) return null;
        if (row.body === null) {
          throw new TaskEventStoreError(
            "invalid_store",
            `content blob ${address.sha256} is stored externally and requires an S3 ContentBlobStore`,
          );
        }
        const bytes = Uint8Array.from(row.body);
        if (options?.expectedSize !== undefined && bytes.byteLength !== options.expectedSize) {
          throw new TaskEventStoreError("invalid_store", `content blob ${address.sha256} size mismatch`);
        }
        return bytes;
      },
      scope,
      { isolationLevel: "repeatable read", readOnly: true },
    );
  }

  async getRange(
    address: ContentBlobAddress,
    offset: number,
    maxBytes: number,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    validateContentRange(offset, maxBytes);
    options?.signal?.throwIfAborted();
    const { pool, scope } = this.#requirePoolAndScope(address);
    return withPostgresTransaction(
      pool,
      async (client) => {
        const row = (
          await client.query<{ readonly body_is_null: boolean; readonly body: Buffer | null }>(
            `SELECT body IS NULL AS body_is_null,
                    CASE WHEN body IS NULL THEN NULL
                         WHEN $4::bigint >= size THEN ''::bytea
                         ELSE substring(body FROM ($4::bigint + 1)::integer FOR LEAST($5::bigint, size - $4::bigint)::integer)
                    END AS body
               FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3`,
            [address.tenantId, address.projectId, address.sha256, offset, maxBytes],
          )
        ).rows[0];
        if (!row) return null;
        if (row.body_is_null || row.body === null) {
          throw new TaskEventStoreError(
            "invalid_store",
            `content blob ${address.sha256} is stored externally and requires an S3 ContentBlobStore`,
          );
        }
        return Uint8Array.from(row.body);
      },
      scope,
      { isolationLevel: "repeatable read", readOnly: true },
    );
  }

  async stat(
    address: ContentBlobAddress,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ContentBlobStat | null> {
    options?.signal?.throwIfAborted();
    const { pool, scope } = this.#requirePoolAndScope(address);
    return withPostgresTransaction(
      pool,
      async (client) => {
        const row = (
          await client.query<{ readonly size: string }>(
            "SELECT size FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
            [address.tenantId, address.projectId, address.sha256],
          )
        ).rows[0];
        if (!row) return null;
        const size = Number(row.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("stored content object size is invalid");
        return { size, sha256: address.sha256 };
      },
      scope,
      { isolationLevel: "repeatable read", readOnly: true },
    );
  }

  async exists(address: ContentBlobAddress, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
    return (await this.stat(address, options)) !== null;
  }
}

export const POSTGRES_INLINE_BLOB_STORE: ContentBlobStore = Object.freeze(new PostgresInlineBlobStore());
