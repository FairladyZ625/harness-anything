import type { PoolClient } from "pg";
import {
  OPAQUE_TEXTUAL_POLICY_ID,
  RAW_ARTIFACT_POLICY_ID,
} from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { ENTITY_CONTENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/entity-owned-content.ts";
import { docByteLength, type DocumentState } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import { canonicalJson } from "../projection/iso-timestamp-sql.ts";
import { deletePgProjectionValue, getPgProjectionValue, putPgProjectionValue } from "./pg-projection-values.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

export const PG_DOCUMENT_POINTER_BUFFER_MAX_ENTRIES = 100_000;
/** Verified-version memo; clearing it only costs repeated reads. */
const PG_DOCUMENT_VERIFIED_MEMO_MAX = 50_000;
/** Body materialization batch: at most this many rows and bytes per blob read and INSERT. */
export const PG_DOCUMENT_FLUSH_MAX_ROWS = 100;
export const PG_DOCUMENT_FLUSH_MAX_BYTES = 4 * 1024 * 1024;

export type PgDocumentModel = "document" | "document-history";

/** Batched content read: returns the bytes of every visible object among `sha256s`. */
export type PgReadContentBlobs = (sha256s: readonly string[]) => Promise<ReadonlyMap<string, Uint8Array>>;

/**
 * Document metadata without its body. `workspaceRevision` is the value's own revision; the row's
 * `workspace_revision` column is kept separately on the entry because settlement moves it alone.
 */
export interface PgDocumentPointer {
  readonly path: string;
  readonly blobSha256: string;
  readonly size: number;
  readonly mediaType: string;
  readonly policyId: string | undefined;
  readonly workspaceRevision: number;
  /** Replay reads that compared the blob length with the claim (`readDocumentClaim`). */
  readonly requireExactSize: boolean;

  /** Rows read back from PostgreSQL were validated when first written. */
  readonly verified: boolean;
}

interface PutEntry {
  readonly kind: "put";
  readonly model: PgDocumentModel;
  readonly path: string;
  readonly rowRevision: number;
  readonly readers: readonly string[];
  readonly pointer: PgDocumentPointer;
}

interface DeleteEntry {
  readonly kind: "delete";
  readonly model: PgDocumentModel;
  readonly path: string;
}

type Entry = PutEntry | DeleteEntry;

export interface PgDocumentPointerStats {
  /** Blob read calls issued (each call is one batch). */
  readonly blobBatchReads: number;
  /** Blobs requested across those calls. */
  readonly blobsRead: number;
  /** Document rows written by flushes. */
  readonly rowsWritten: number;
  /** Largest number of rows written by one INSERT. */
  readonly largestBatchRows: number;
}

function unsetMap<Key, Value>(map: Map<Key, Value>, key: Key): boolean {
  return Reflect.apply(Map.prototype.delete, map, [key]) as boolean;
}

function unsetSet<Value>(set: Set<Value>, member: Value): boolean {
  return Reflect.apply(Set.prototype.delete, set, [member]) as boolean;
}

function unsetWeakMap<Key extends WeakKey, Value>(map: WeakMap<Key, Value>, key: Key): boolean {
  return Reflect.apply(WeakMap.prototype.delete, map, [key]) as boolean;
}

function entryKey(model: PgDocumentModel, path: string): string {
  return `${model}\u0000${path}`;
}

function twoSegmentPrefix(path: string): string | null {
  const first = path.indexOf("/");
  if (first <= 0) return null;
  const second = path.indexOf("/", first + 1);
  if (second <= first + 1) return null;
  return path.slice(0, second + 1);
}

function readersMatch(rowReaders: readonly string[], queryReaders: readonly string[] | undefined): boolean {
  if (!queryReaders || queryReaders.length === 0) return true;
  return rowReaders.some((reader) => queryReaders.includes(reader));
}

function verificationKey(pointer: PgDocumentPointer): string {
  return `${pointer.blobSha256}\u0000${pointer.requireExactSize ? pointer.size : ""}\u0000${pointer.policyId ?? ""}`;
}

/** The body exactly as the unbuffered writers decode it; throws their errors for missing or invalid bytes. */
export function documentBody(pointer: PgDocumentPointer, bytes: Uint8Array | null | undefined): string {
  if (!bytes || (pointer.requireExactSize && bytes.byteLength !== pointer.size))
    throw new Error(`projection document blob ${pointer.blobSha256} is unavailable`);

  if (pointer.policyId === RAW_ARTIFACT_POLICY_ID || pointer.policyId === ENTITY_CONTENT_POLICY_ID) return "";
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: pointer.policyId === OPAQUE_TEXTUAL_POLICY_ID }).decode(
    bytes,
  );
}

/** The stored `DocumentState` value for a pointer and its body. */
export function documentValue(pointer: PgDocumentPointer, body: string): Record<string, unknown> {
  return {
    path: pointer.path,
    blobSha256: pointer.blobSha256,
    size: pointer.size,
    mediaType: pointer.mediaType,
    policyId: pointer.policyId,
    workspaceRevision: pointer.workspaceRevision,
    body,
  };
}

/** Fall back to one read per object when the caller only supplied a single-object reader. */
export function batchedContentReader(
  readContentBlobs: PgReadContentBlobs | undefined,
  readContentBlob: ((sha256: string) => Uint8Array | null | Promise<Uint8Array | null>) | undefined,
): PgReadContentBlobs {
  if (readContentBlobs) return readContentBlobs;
  return async (sha256s) => {
    const result = new Map<string, Uint8Array>();
    for (const sha256 of sha256s) {
      const bytes = await readContentBlob?.(sha256);
      if (bytes) result.set(sha256, bytes);
    }
    return result;
  };
}

/**
 * Write-back buffer for `document` and `document-history` rows of `ha_projection_values` during
 * `rebuildPgProjectionStream`. During replay it keeps only path pointers (blob SHA-256, size,
 * media type, policy, revisions, readers); no document body stays in memory. A flush reads bodies
 * through `readContentBlobs` in batches of at most 100 rows and 4 MiB and writes each surviving
 * row once. Pointers that are replaced before the flush are still read in bounded batches and
 * decoded, so a missing or invalid blob fails the rebuild as it did when every version was written.
 */
export class PgDocumentPointerBuffer {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
  readonly maxEntries: number;
  private readonly readContentBlobs: PgReadContentBlobs;
  private readonly entries = new Map<string, Entry>();
  private readonly byPrefix = new Map<string, Set<string>>();
  private readonly pendingVerification = new Map<string, PgDocumentPointer>();
  private pendingVerificationBytes = 0;
  private readonly verified = new Set<string>();
  private flushed = false;
  private stats = { blobBatchReads: 0, blobsRead: 0, rowsWritten: 0, largestBatchRows: 0 };

  constructor(
    scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
    readContentBlobs: PgReadContentBlobs,
    maxEntries = PG_DOCUMENT_POINTER_BUFFER_MAX_ENTRIES,
  ) {
    this.tenantId = scope.tenantId;
    this.projectId = scope.projectId;
    this.policyEpoch = scope.policyEpoch;
    this.readContentBlobs = readContentBlobs;
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get statistics(): PgDocumentPointerStats {
    return { ...this.stats };
  }

  matchesScope(scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">): boolean {
    return (
      scope.tenantId === this.tenantId && scope.projectId === this.projectId && scope.policyEpoch === this.policyEpoch
    );
  }

  /** Visible pointer of one row, honoring the `readers && $readers` filter of `getPgProjectionValue`. */
  async get(
    client: PoolClient,
    model: PgDocumentModel,
    path: string,
    readers: readonly string[] | undefined,
  ): Promise<PgDocumentPointer | null> {
    const entry = this.entries.get(entryKey(model, path));
    if (entry) return entry.kind === "put" && readersMatch(entry.readers, readers) ? entry.pointer : null;
    if (!this.flushed) return null;
    const stored = await this.readStored(client, model, path, false);
    const row = stored[0];
    return row && readersMatch(row.readers, readers) ? row.pointer : null;
  }

  async put(
    client: PoolClient,
    scope: PgProjectionScope,
    model: PgDocumentModel,
    path: string,
    rowRevision: number,
    pointer: PgDocumentPointer,
  ): Promise<void> {
    const key = entryKey(model, path);
    let existing = this.entries.get(key);
    if (!existing && this.flushed) {
      await this.loadStored(client, model, path, false);
      existing = this.entries.get(key);
    }
    // Same fence as the row upsert: `WHERE workspace_revision <= excluded.workspace_revision`.
    if (existing?.kind === "put" && existing.rowRevision > rowRevision) {
      this.supersede(pointer);
      return;
    }
    if (existing?.kind === "put" && existing.pointer !== pointer) this.supersede(existing.pointer, model, path);
    this.entries.set(key, { kind: "put", model, path, rowRevision, readers: [...(scope.readers ?? [])], pointer });
    this.index(key, path);
    await this.verifyIfNeeded();
  }

  async erase(model: PgDocumentModel, path: string): Promise<void> {
    const key = entryKey(model, path),
      existing = this.entries.get(key);
    if (existing?.kind === "put") this.supersede(existing.pointer, model, path);
    if (this.flushed) this.entries.set(key, { kind: "delete", model, path });
    else {
      unsetMap(this.entries, key);
      this.unindex(key, path);
    }
    await this.verifyIfNeeded();
  }

  /** `UPDATE ... SET workspace_revision=$revision` for rows under a prefix (or one exact path) with a lower revision. */
  async refreshRevision(client: PoolClient, prefix: string, subtree: boolean, revision: number): Promise<void> {
    for (const entry of await this.collect(client, "document", prefix, subtree))
      if (entry.rowRevision < revision)
        this.entries.set(entryKey(entry.model, entry.path), { ...entry, rowRevision: revision });
  }

  /** Visible rows of one model under a prefix (or one exact path), without a readers filter. */
  async list(
    client: PoolClient,
    model: PgDocumentModel,
    prefix: string,
    subtree: boolean,
  ): Promise<readonly { readonly path: string; readonly pointer: PgDocumentPointer }[]> {
    return (await this.collect(client, model, prefix, subtree)).map(({ path, pointer }) => ({ path, pointer }));
  }

  async flushIfNeeded(client: PoolClient): Promise<void> {
    if (this.entries.size >= this.maxEntries) await this.flush(client);
  }

  async flush(client: PoolClient): Promise<void> {
    await this.verifyPending();
    const deletes: DeleteEntry[] = [],
      puts: PutEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.kind === "delete") deletes.push(entry);
      else puts.push(entry);
    }
    for (const entry of deletes)
      await client.query(
        "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND entity_id=$5 AND owner_id=''",
        [this.tenantId, this.projectId, this.policyEpoch, entry.model, entry.path],
      );
    puts.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    let batch: PutEntry[] = [],
      batchBytes = 0;
    for (const entry of puts) {
      if (
        batch.length > 0 &&
        (batch.length >= PG_DOCUMENT_FLUSH_MAX_ROWS || batchBytes + entry.pointer.size > PG_DOCUMENT_FLUSH_MAX_BYTES)
      ) {
        await this.writeBatch(client, batch);
        batch = [];
        batchBytes = 0;
      }
      batch.push(entry);
      batchBytes += entry.pointer.size;
    }
    if (batch.length > 0) await this.writeBatch(client, batch);
    this.entries.clear();
    this.byPrefix.clear();
    this.flushed = true;
  }

  private async readBlobs(sha256s: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>> {
    const unique = [...new Set(sha256s)];
    this.stats.blobBatchReads++;
    this.stats.blobsRead += unique.length;
    return this.readContentBlobs(unique);
  }

  private async writeBatch(client: PoolClient, batch: readonly PutEntry[]): Promise<void> {
    const bytes = await this.readBlobs(batch.map(({ pointer }) => pointer.blobSha256)),
      rows = batch.map((entry) => {
        const value = documentValue(entry.pointer, documentBody(entry.pointer, bytes.get(entry.pointer.blobSha256))),
          { body: _body, ...metadata } = value;
        this.remember(verificationKey(entry.pointer));
        return { entry, serialized: canonicalJson(value), metadata: canonicalJson(metadata) };
      }),
      capabilities = getClientDialectCapabilities(client);
    if (capabilities.supportsOnConflict) {
      const params: unknown[] = [this.tenantId, this.projectId, this.policyEpoch],
        values: string[] = [];
      for (const { entry, serialized, metadata } of rows) {
        const base = params.length;
        values.push(
          `($1::text,$2::text,$3::bigint,$${base + 1}::text[],$${base + 2}::text,$${base + 3}::text,''::text,$${base + 4}::bigint,$${base + 5}::text,$${base + 6}::text)`,
        );
        params.push([...entry.readers], entry.model, entry.path, entry.rowRevision, serialized, metadata);
      }
      await client.query(
        `INSERT INTO ha_projection_values
           (tenant_id,project_id,policy_epoch,readers,model,entity_id,owner_id,workspace_revision,value,document_metadata)
         VALUES ${values.join(",")}
         ON CONFLICT (tenant_id,project_id,policy_epoch,model,owner_id,entity_id)
         DO UPDATE SET readers = excluded.readers, workspace_revision = excluded.workspace_revision,
           value = excluded.value, document_metadata = excluded.document_metadata`,
        params,
      );
    } else {
      const sql = dialectUpsertValuesSql(capabilities, {
        table: "ha_projection_values",
        columns: [
          { name: "tenant_id", valueSql: "$1::text" },
          { name: "project_id", valueSql: "$2::text" },
          { name: "policy_epoch", valueSql: "$3::bigint" },
          { name: "readers", valueSql: "$4::text[]" },
          { name: "model", valueSql: "$5::text" },
          { name: "entity_id", valueSql: "$6::text" },
          { name: "owner_id", valueSql: "''::text" },
          { name: "workspace_revision", valueSql: "$7::bigint" },
          { name: "value", valueSql: "$8::text" },
          { name: "document_metadata", valueSql: "$9::text" },
        ],
        conflictColumns: ["tenant_id", "project_id", "policy_epoch", "model", "owner_id", "entity_id"],
        updates: [
          { column: "readers", valueSql: "excluded.readers" },
          { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
          { column: "value", valueSql: "excluded.value" },
          { column: "document_metadata", valueSql: "excluded.document_metadata" },
        ],
      });
      for (const { entry, serialized, metadata } of rows)
        await client.query(sql, [
          this.tenantId,
          this.projectId,
          this.policyEpoch,
          [...entry.readers],
          entry.model,
          entry.path,
          entry.rowRevision,
          serialized,
          metadata,
        ]);
    }
    this.stats.rowsWritten += rows.length;
    this.stats.largestBatchRows = Math.max(this.stats.largestBatchRows, rows.length);
  }

  /** Validate a claim the replay read but did not store (the unbuffered writers decoded it immediately). */
  async verify(pointer: PgDocumentPointer): Promise<void> {
    this.supersede(pointer);
    await this.verifyIfNeeded();
  }

  private remember(key: string): void {
    if (this.verified.size >= PG_DOCUMENT_VERIFIED_MEMO_MAX) this.verified.clear();
    this.verified.add(key);
  }

  /** Queue a replaced pointer for validation unless the same version still lives in the other model. */
  private supersede(pointer: PgDocumentPointer, model?: PgDocumentModel, path?: string): void {
    if (pointer.verified) return;
    if (model !== undefined && path !== undefined) {
      const other = this.entries.get(entryKey(model === "document" ? "document-history" : "document", path));
      if (other?.kind === "put" && other.pointer === pointer) return;
    }
    const key = verificationKey(pointer);
    if (this.verified.has(key) || this.pendingVerification.has(key)) return;
    this.pendingVerification.set(key, pointer);
    this.pendingVerificationBytes += pointer.size;
  }

  private async verifyIfNeeded(): Promise<void> {
    if (
      this.pendingVerification.size >= PG_DOCUMENT_FLUSH_MAX_ROWS ||
      this.pendingVerificationBytes >= PG_DOCUMENT_FLUSH_MAX_BYTES
    )
      await this.verifyPending();
  }

  private async verifyPending(): Promise<void> {
    let batch: [string, PgDocumentPointer][] = [],
      bytes = 0;
    const verify = async () => {
      if (batch.length === 0) return;
      const read = await this.readBlobs(batch.map(([, pointer]) => pointer.blobSha256));
      for (const [key, pointer] of batch) {
        documentBody(pointer, read.get(pointer.blobSha256));
        this.remember(key);
      }
      batch = [];
      bytes = 0;
    };
    for (const item of this.pendingVerification) {
      if (
        batch.length > 0 &&
        (batch.length >= PG_DOCUMENT_FLUSH_MAX_ROWS || bytes + item[1].size > PG_DOCUMENT_FLUSH_MAX_BYTES)
      )
        await verify();
      batch.push(item);
      bytes += item[1].size;
    }
    await verify();
    this.pendingVerification.clear();
    this.pendingVerificationBytes = 0;
  }

  private index(key: string, path: string): void {
    const prefix = twoSegmentPrefix(path);
    if (prefix === null) return;
    let keys = this.byPrefix.get(prefix);
    if (!keys) {
      keys = new Set();
      this.byPrefix.set(prefix, keys);
    }
    keys.add(key);
  }

  private unindex(key: string, path: string): void {
    const prefix = twoSegmentPrefix(path),
      keys = prefix === null ? undefined : this.byPrefix.get(prefix);
    if (!keys) return;
    unsetSet(keys, key);
    if (keys.size === 0) unsetMap(this.byPrefix, prefix!);
  }

  /** Live put entries under a prefix, after loading the PostgreSQL rows of that range once flushed. */
  private async collect(
    client: PoolClient,
    model: PgDocumentModel,
    prefix: string,
    subtree: boolean,
  ): Promise<readonly PutEntry[]> {
    if (this.flushed) await this.loadStored(client, model, prefix, subtree);
    const matches = (path: string) => (subtree ? path.startsWith(prefix) : path === prefix);
    if (!subtree) {
      const entry = this.entries.get(entryKey(model, prefix));
      return entry?.kind === "put" ? [entry] : [];
    }
    const prefix2 = twoSegmentPrefix(prefix),
      candidates =
        prefix2 !== null && prefix.startsWith(prefix2)
          ? [...(this.byPrefix.get(prefix2) ?? [])].map((key) => this.entries.get(key))
          : [...this.entries.values()];
    const result: PutEntry[] = [];
    for (const entry of candidates)
      if (entry?.kind === "put" && entry.model === model && matches(entry.path)) result.push(entry);
    result.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return result;
  }

  /** Make PostgreSQL rows of a range buffer-owned so later moves and refreshes see them. */
  private async loadStored(
    client: PoolClient,
    model: PgDocumentModel,
    prefix: string,
    subtree: boolean,
  ): Promise<void> {
    for (const row of await this.readStored(client, model, prefix, subtree)) {
      const key = entryKey(model, row.path);
      if (this.entries.has(key)) continue;
      this.entries.set(key, { kind: "put", model, ...row });
      this.index(key, row.path);
    }
  }

  private async readStored(
    client: PoolClient,
    model: PgDocumentModel,
    prefix: string,
    subtree: boolean,
  ): Promise<readonly Omit<PutEntry, "kind" | "model">[]> {
    const stored = subtree
      ? await client.query<{
          entity_id: string;
          readers: string[];
          workspace_revision: string;
          document_metadata: string;
        }>(
          `SELECT entity_id, readers, workspace_revision::text, document_metadata FROM ha_projection_values
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id=''
             AND entity_id COLLATE "C">=$5 AND entity_id COLLATE "C"<$6`,
          [this.tenantId, this.projectId, this.policyEpoch, model, prefix, `${prefix.slice(0, -1)}0`],
        )
      : await client.query<{
          entity_id: string;
          readers: string[];
          workspace_revision: string;
          document_metadata: string;
        }>(
          `SELECT entity_id, readers, workspace_revision::text, document_metadata FROM ha_projection_values
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id='' AND entity_id=$5`,
          [this.tenantId, this.projectId, this.policyEpoch, model, prefix],
        );
    return stored.rows.map((row) => {
      const metadata = JSON.parse(row.document_metadata) as {
        readonly blobSha256: string;
        readonly size: number;
        readonly mediaType: string;
        readonly policyId?: string;
        readonly workspaceRevision: number;
      };
      return {
        path: row.entity_id,
        rowRevision: Number(row.workspace_revision),
        readers: row.readers,
        pointer: {
          path: row.entity_id,
          blobSha256: metadata.blobSha256,
          size: metadata.size,
          mediaType: metadata.mediaType,
          policyId: metadata.policyId,
          workspaceRevision: metadata.workspaceRevision,
          requireExactSize: false,
          verified: true,
        },
      };
    });
  }
}

interface DocumentClaim {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
  readonly policyId?: string;
}

/** A document value with or without its body; both carry the metadata the artifact index needs. */
export type PgDocumentHandle = PgDocumentPointer | DocumentState;

/**
 * Document row operations used by query-model replay. Without an active buffer they read the blob
 * and write the row immediately (the live path); with one they record pointers only.
 */
export interface PgDocumentOps {
  readonly buffered: boolean;
  /** A canonical document claim: missing bytes fail; the stored size is the claimed size. */
  fromClaim(claim: DocumentClaim, policyId: string | undefined): Promise<PgDocumentHandle>;
  /** A historical claim re-read for retirement: the bytes must also match the claimed size. */
  fromExactClaim(claim: DocumentClaim): Promise<PgDocumentHandle>;
  get(model: PgDocumentModel, path: string): Promise<PgDocumentHandle | null>;
  put(model: PgDocumentModel, path: string, handle: PgDocumentHandle): Promise<void>;
  drop(model: PgDocumentModel, path: string): Promise<void>;
}

export function pgDocumentOps(
  client: PoolClient,
  scope: PgProjectionScope,
  revision: number,
  readContentBlob: ((sha256: string) => Uint8Array | null | Promise<Uint8Array | null>) | undefined,
): PgDocumentOps {
  const buffer = getActivePgDocumentPointerBuffer(client, scope);
  if (buffer)
    return {
      buffered: true,
      fromClaim: async (claim, policyId) => ({
        path: claim.path,
        blobSha256: claim.sha256,
        size: docByteLength(claim.size),
        mediaType: claim.mediaType,
        policyId,
        workspaceRevision: revision,
        requireExactSize: false,
        verified: false,
      }),
      fromExactClaim: async (claim) => {
        const pointer: PgDocumentPointer = {
          path: claim.path,
          blobSha256: claim.sha256,
          size: claim.size,
          mediaType: claim.mediaType,
          policyId: claim.policyId ?? "document",
          workspaceRevision: revision,
          requireExactSize: true,
          verified: false,
        };
        // Some callers only branch on the claim; validate it like the immediate read did.
        await buffer.verify(pointer);
        return pointer;
      },
      get: (model, path) => buffer.get(client, model, path, scope.readers),
      put: (model, path, handle) => buffer.put(client, scope, model, path, revision, handle as PgDocumentPointer),
      drop: (model, path) => buffer.erase(model, path),
    };
  const read = async (claim: DocumentClaim, pointer: PgDocumentPointer) =>
    documentValue(pointer, documentBody(pointer, await readContentBlob?.(claim.sha256))) as unknown as DocumentState;
  return {
    buffered: false,
    fromClaim: (claim, policyId) =>
      read(claim, {
        path: claim.path,
        blobSha256: claim.sha256,
        size: docByteLength(claim.size),
        mediaType: claim.mediaType,
        policyId,
        workspaceRevision: revision,
        requireExactSize: false,
        verified: false,
      }),
    fromExactClaim: (claim) =>
      read(claim, {
        path: claim.path,
        blobSha256: claim.sha256,
        size: claim.size,
        mediaType: claim.mediaType,
        policyId: claim.policyId ?? "document",
        workspaceRevision: revision,
        requireExactSize: true,
        verified: false,
      }),
    get: (model, path) => getPgProjectionValue<DocumentState>(client, scope, model, path),
    put: (model, path, handle) => putPgProjectionValue(client, scope, model, path, "", revision, handle),
    drop: (model, path) => deletePgProjectionValue(client, scope, model, path),
  };
}

const activeClientBuffers = new WeakMap<PoolClient, PgDocumentPointerBuffer>();

export function attachPgDocumentPointerBuffer(client: PoolClient, buffer: PgDocumentPointerBuffer): void {
  activeClientBuffers.set(client, buffer);
}

export function detachPgDocumentPointerBuffer(client: PoolClient): void {
  unsetWeakMap(activeClientBuffers, client);
}

export function getActivePgDocumentPointerBuffer(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
): PgDocumentPointerBuffer | null {
  const buffer = activeClientBuffers.get(client);
  return buffer && buffer.matchesScope(scope) ? buffer : null;
}
