import { createReadStream, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { localContentObjectFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { createTextDigestAccumulator, sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel";
import { objectPath } from "../store/content-objects.ts";
import { openDurableFileWriter, openReadOnlyFileHandle } from "../durable-file.ts";
import { StorageMigrationError, type MigrationEvent, type MigrationTuple, type MigrationTupleFiles } from "./types.ts";

export const MIGRATION_EVENT_BATCH_SIZE = 500;
export const MIGRATION_OUTCOME_BATCH_SIZE = 500;
export const MIGRATION_BLOB_BATCH_COUNT = 64;
export const MIGRATION_BLOB_BATCH_BYTES = 16 * 1024 * 1024;

export interface MigrationReplaySource {
  readonly revision: number;
  readonly readHead: () => {
    readonly revision: number;
    readonly opId: string;
    readonly eventDigest: `sha256:${string}`;
  } | null;
  readonly readBatch: (afterRevision: number, limit: number) => readonly CanonicalEventV1[];
  readonly readEventsByRevisions?: (revisions: readonly number[]) => ReadonlyMap<number, CanonicalEventV1>;
  readonly readContentBlob: (sha256: string) => Uint8Array | null;
}

export function tupleFilesForIndex(index: number): MigrationTupleFiles {
  return {
    events: `tuples/${index}/events.ndjson`,
    outcomes: `tuples/${index}/outcomes.ndjson`,
    blobs: `tuples/${index}/blobs.ndjson`,
    documentHeads: `tuples/${index}/document-heads.ndjson`,
    blobDirectory: "blobs",
  };
}

export function stripTupleFiles(tuples: readonly MigrationTuple[]): readonly Omit<MigrationTuple, "files">[] {
  return tuples.map(({ files: _files, ...rest }) => rest);
}

export function resolveExportPath(exportDirectory: string, relativePath: string): string {
  if (!relativePath || path.isAbsolute(relativePath))
    throw new StorageMigrationError("storage_migration_invalid", `invalid export path ${relativePath}`);
  const root = path.resolve(exportDirectory),
    resolved = path.resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`))
    throw new StorageMigrationError("storage_migration_invalid", `export path escapes root: ${relativePath}`);
  return resolved;
}

export function migrationBlobPath(exportDirectory: string, blobDirectory: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/u.test(sha256))
    throw new StorageMigrationError("storage_migration_invalid", `invalid blob sha256 ${sha256}`);
  return objectPath(resolveExportPath(exportDirectory, blobDirectory), sha256);
}

export function readVerifiedExportBlob(
  exportDirectory: string,
  blobDirectory: string,
  sha256: string,
  expectedSize?: number,
): Uint8Array {
  const target = migrationBlobPath(exportDirectory, blobDirectory, sha256);
  if (!localContentObjectFileSystem.exists(target))
    throw new StorageMigrationError("storage_migration_mismatch", `missing exported blob ${sha256}`);
  const bytes = localContentObjectFileSystem.readBytes(target);
  if (sha256Bytes(bytes) !== sha256 || (expectedSize !== undefined && bytes.byteLength !== expectedSize))
    throw new StorageMigrationError("storage_migration_mismatch", `blob ${sha256} differs`);
  return bytes;
}

/** Deterministic streaming canonical JSON hash: never constructs a giant intermediate JSON string. */
export function feedCanonicalJson(feed: (chunk: string) => void, value: unknown): void {
  if (value === null || value === undefined) {
    feed("null");
    return;
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    feed(JSON.stringify(value));
    return;
  }
  if (value instanceof Uint8Array) {
    feed('"__bytes__:');
    feed(sha256Bytes(value));
    feed('"');
    return;
  }
  if (Array.isArray(value)) {
    feed("[");
    for (let index = 0; index < value.length; index++) {
      if (index > 0) feed(",");
      feedCanonicalJson(feed, value[index]);
    }
    feed("]");
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>,
      keys = Object.keys(record).sort();
    feed("{");
    let first = true;
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      if (!first) feed(",");
      first = false;
      feed(JSON.stringify(key));
      feed(":");
      feedCanonicalJson(feed, entry);
    }
    feed("}");
    return;
  }
  feed(JSON.stringify(String(value)));
}

export function createCanonicalStreamDigest() {
  const acc = createTextDigestAccumulator("sha256");
  return {
    push(value: unknown): void {
      feedCanonicalJson(acc.feed, value);
      acc.feed("\n");
    },
    digest(): `sha256:${string}` {
      return acc.digest() as `sha256:${string}`;
    },
  };
}

export function createMigrationBlobWriter(exportDirectory: string, blobDirectory: string) {
  let pending: { readonly path: string; readonly body: Uint8Array }[] = [],
    pendingBytes = 0;
  const flush = () => {
    if (pending.length === 0) return;
    localContentObjectFileSystem.replaceMany(pending);
    pending = [];
    pendingBytes = 0;
  };
  return {
    stage(sha256: string, bytes: Uint8Array): void {
      const target = migrationBlobPath(exportDirectory, blobDirectory, sha256);
      const stamp = localContentObjectFileSystem.fileStamp(target);
      if (stamp !== null && stamp.size === bytes.byteLength) {
        const existing = localContentObjectFileSystem.readBytes(target);
        if (existing.byteLength === bytes.byteLength && sha256Bytes(existing) === sha256) return;
      }
      if (pendingBytes + bytes.byteLength > MIGRATION_BLOB_BATCH_BYTES) flush();
      pending.push({ path: target, body: bytes });
      pendingBytes += bytes.byteLength;
      if (pending.length >= MIGRATION_BLOB_BATCH_COUNT || pendingBytes >= MIGRATION_BLOB_BATCH_BYTES) flush();
    },
    flush,
  };
}

export function openNdjsonWriter(filePath: string, durable = true) {
  const writer = openDurableFileWriter(filePath, 0o600, durable);
  return {
    emit(record: unknown): { readonly offset: number; readonly length: number } {
      const offset = writer.offset,
        line = `${JSON.stringify(record)}\n`,
        length = writer.emit(line);
      return { offset, length };
    },
    commit(): void {
      writer.commit();
    },
    abort(): void {
      writer.abort();
    },
  };
}

async function* readNdjsonLines(filePath: string): AsyncGenerator<string> {
  if (!existsSync(filePath))
    throw new StorageMigrationError("storage_migration_mismatch", `missing exported file ${path.basename(filePath)}`);
  const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 256 * 1024 }),
    lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.length > 0) yield line;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function parseNdjsonLine<T>(line: string, filePath: string): T {
  try {
    return JSON.parse(line) as T;
  } catch {
    throw new StorageMigrationError("storage_migration_mismatch", `corrupt NDJSON line in ${path.basename(filePath)}`);
  }
}

export async function* readNdjson<T>(filePath: string): AsyncGenerator<T> {
  for await (const line of readNdjsonLines(filePath)) yield parseNdjsonLine<T>(line, filePath);
}

/** The byte budget admits one oversized row so existing large records remain importable. */
export async function* readNdjsonBatches<T>(filePath: string, maxRows: number): AsyncGenerator<readonly T[]> {
  const maxBytes = 4 * 1024 * 1024;
  let batch: T[] = [],
    bytes = 0;
  for await (const line of readNdjsonLines(filePath)) {
    const lineBytes = Buffer.byteLength(line);
    if (batch.length > 0 && (batch.length === maxRows || bytes + lineBytes > maxBytes)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(parseNdjsonLine<T>(line, filePath));
    bytes += lineBytes;
  }
  if (batch.length > 0) yield batch;
}

export interface NdjsonLineIndex {
  readonly offsets: readonly number[];
  readonly lengths: readonly number[];
}

export function indexNdjsonFile(filePath: string): NdjsonLineIndex {
  const handle = openReadOnlyFileHandle(filePath),
    offsets: number[] = [],
    lengths: number[] = [],
    chunkSize = 64 * 1024;
  try {
    const fileSize = handle.size();
    let position = 0,
      lineStart = 0;
    while (position < fileSize) {
      const chunk = handle.read(position, Math.min(chunkSize, fileSize - position));
      if (chunk.byteLength === 0) break;
      let cursor = 0;
      while (cursor < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, cursor);
        if (newline === -1) break;
        const lineEnd = position + newline,
          lineLength = lineEnd - lineStart;
        if (lineLength > 0) {
          offsets.push(lineStart);
          lengths.push(lineLength);
        }
        lineStart = lineEnd + 1;
        cursor = newline + 1;
      }
      position += chunk.byteLength;
    }
    if (lineStart < fileSize) {
      offsets.push(lineStart);
      lengths.push(fileSize - lineStart);
    }
    return { offsets, lengths };
  } finally {
    handle.close();
  }
}

/** Synchronous bounded-memory replay source backed by an indexed `events.ndjson` and CAS blob directory. */
export function openNdjsonReplaySource(input: {
  readonly eventsFilePath: string;
  readonly exportDirectory: string;
  readonly blobDirectory: string;
  readonly head: {
    readonly revision: number;
    readonly opId: string;
    readonly eventDigest: `sha256:${string}`;
  } | null;
  readonly index?: NdjsonLineIndex;
}): MigrationReplaySource & { readonly close: () => void } {
  const index = input.index ?? indexNdjsonFile(input.eventsFilePath),
    handle = openReadOnlyFileHandle(input.eventsFilePath),
    total = index.offsets.length;
  const readLine = (zeroBasedIndex: number): CanonicalEventV1 | null => {
    if (zeroBasedIndex < 0 || zeroBasedIndex >= total) return null;
    const raw = handle.read(index.offsets[zeroBasedIndex]!, index.lengths[zeroBasedIndex]!).toString("utf8"),
      row = JSON.parse(raw) as MigrationEvent;
    return JSON.parse(row.eventJson) as CanonicalEventV1;
  };
  return {
    revision: input.head?.revision ?? 0,
    readHead: () => input.head,
    readBatch: (afterRevision, limit) => {
      const events: CanonicalEventV1[] = [],
        start = Math.max(0, afterRevision),
        end = Math.min(total, start + limit);
      for (let cursor = start; cursor < end; cursor++) {
        const event = readLine(cursor);
        if (event !== null) events.push(event);
      }
      return events;
    },
    readEventsByRevisions: (revisions) => {
      const map = new Map<number, CanonicalEventV1>();
      for (const revision of revisions) {
        const event = readLine(revision - 1);
        if (event !== null) map.set(revision, event);
      }
      return map;
    },
    readContentBlob: (sha256) => {
      const target = migrationBlobPath(input.exportDirectory, input.blobDirectory, sha256);
      if (!localContentObjectFileSystem.exists(target)) return null;
      const bytes = localContentObjectFileSystem.readBytes(target);
      if (sha256Bytes(bytes) !== sha256)
        throw new StorageMigrationError("storage_migration_mismatch", `blob ${sha256} differs`);
      return bytes;
    },
    close: () => handle.close(),
  };
}
