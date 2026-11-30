import path from "node:path";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { BaseBackupMetadata } from "./fleet-basebackup.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "./fleet-basebackup-layout.ts";
import {
  openSqliteEventStore,
  type SqliteEventRow,
  type SqliteCommandOutcome,
  type SqliteWriterFence,
} from "./store/sqlite-event-store.ts";
import {
  parseCanonicalEvent,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { canonicalEventContentClaims } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { openReplicaProjection } from "./replica-projection.ts";
import { removeFileDurably, writeFileDurably } from "./durable-file.ts";
import { sqliteDatabasePath } from "./store/sqlite-ledger-layout.ts";

/** Outcomes committed per SQLite transaction. Large enough that 300k commands finish in seconds. */
const SEED_OUTCOME_BATCH = 1500;
/** Event JSON retained while a TEMP insert transaction is open. Bounds the V8 heap, not the ledger. */
const SEED_EVENT_CHUNK = 48;

interface SeedCheckpoint {
  readonly processedOutcomes: number;
}

interface ParsedReplicaSeed {
  readonly events: readonly SqliteEventRow[];
  readonly outcomes: readonly SqliteCommandOutcome[];
  readonly writer: SqliteWriterFence;
}

interface PendingOutcome {
  readonly opId: string;
  readonly firstRevision: number | null;
  readonly lastRevision: number | null;
  readonly intentDigest: `sha256:${string}`;
  readonly summary: string;
  readonly rejectionCode: string | null;
  readonly recordedAt: string;
}

interface SeedBatch {
  readonly outcomes: readonly PendingOutcome[];
  readonly processedOutcomes: number;
  readonly append: boolean;
}

interface SeedEventRecord {
  readonly eventJson: string;
  readonly recordedAt: string;
}

export interface HydrateReplicaSeedOptions {
  /**
   * Commit outcomes until this many are durable, then return before replication publish.
   * The seed file and `canonical-seed.checkpoint.json` stay in place for a later resume.
   */
  readonly suspendAfterOutcomes?: number;
  /** Import every outcome, then return before replication publish and projection. */
  readonly suspendBeforePublish?: boolean;
}

function readSeedCheckpoint(checkpointPath: string): number {
  if (!existsSync(checkpointPath)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(checkpointPath, "utf8")) as Partial<SeedCheckpoint>;
    return typeof parsed.processedOutcomes === "number" &&
      Number.isInteger(parsed.processedOutcomes) &&
      parsed.processedOutcomes >= 0
      ? parsed.processedOutcomes
      : 0;
  } catch {
    return 0;
  }
}

function pendingOutcome(row: SqliteCommandOutcome): PendingOutcome {
  return {
    opId: row.opId,
    firstRevision: row.firstRevision,
    lastRevision: row.lastRevision,
    intentDigest: row.intentDigest,
    summary: row.summary,
    rejectionCode: row.rejectionCode,
    recordedAt: row.recordedAt,
  };
}

function replicaSeedBlobs(
  ledgerDir: string,
  claims: ReadonlyMap<string, { readonly sha256: string; readonly size: number }>,
  deferColdBlobs: boolean,
  deferredColdBlobSizes: Map<string, number>,
): { sha256: string; size: number; mediaType: string; body: Buffer }[] {
  const blobs: { sha256: string; size: number; mediaType: string; body: Buffer }[] = [];
  for (const claim of claims.values()) {
    const objectFile = path.join(ledgerDir, "objects", "sha256", claim.sha256.slice(0, 2), claim.sha256.slice(2));
    if (!existsSync(objectFile)) {
      if (deferColdBlobs) {
        deferredColdBlobSizes.set(claim.sha256, claim.size);
        continue;
      }
      blobs.push({
        sha256: claim.sha256,
        size: claim.size,
        mediaType: "application/octet-stream",
        body: readFileSync(objectFile),
      });
      continue;
    }
    const info = statSync(objectFile);
    if (!info.isFile() || info.size !== claim.size)
      throw new Error(`canonical seed object ${claim.sha256} is missing or the wrong size`);
  }
  return blobs;
}

type SeedNdjsonRecord =
  | { readonly kind: "header"; readonly schema: string; readonly writer: SqliteWriterFence }
  | { readonly kind: "event"; readonly row: SqliteEventRow }
  | { readonly kind: "outcome"; readonly row: SqliteCommandOutcome };

/** Runs only on the receiving edge, before its ordinary generation readers validate and publish. */
export async function hydrateReplicaSeed(
  rootDir: string,
  metadata: BaseBackupMetadata,
  options?: HydrateReplicaSeedOptions,
): Promise<void> {
  const ledgerPath = path.join(
      rootDir,
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      String(metadata.ledgerGeneration),
      "ledger.sqlite",
    ),
    ledgerDir = path.dirname(ledgerPath),
    ndjsonSeedPath = path.join(ledgerDir, "canonical-seed.ndjson"),
    jsonSeedPath = path.join(ledgerDir, "canonical-seed.json"),
    checkpointPath = path.join(ledgerDir, "canonical-seed.checkpoint.json");
  const activeSeedPath = existsSync(ndjsonSeedPath) ? ndjsonSeedPath : existsSync(jsonSeedPath) ? jsonSeedPath : null;
  if (activeSeedPath === null) return;
  const deferColdBlobs = metadata.schema === "fleet-basebackup/v4",
    deferredColdBlobSizes = new Map<string, number>(),
    startIndex = readSeedCheckpoint(checkpointPath),
    suspendAfter = options?.suspendAfterOutcomes,
    session = { suspended: false, writer: null as SqliteWriterFence | null },
    importer = openSqliteEventStore({
      repoId: metadata.repoId,
      databasePath: ledgerPath,
      generation: 3,
      conversionSourceGeneration: 2,
      deferMissingObjects: deferColdBlobs,
    });
  const ndjson = activeSeedPath === ndjsonSeedPath;
  let parsed: ParsedReplicaSeed | null = null;
  if (!ndjson) {
    parsed = JSON.parse(readFileSync(jsonSeedPath, "utf8")) as ParsedReplicaSeed;
    session.writer = parsed.writer;
  }
  const readRows = (outcome: PendingOutcome): readonly SeedEventRecord[] => {
    if (typeof outcome.firstRevision !== "number" || typeof outcome.lastRevision !== "number") return [];
    if (parsed)
      return parsed.events.slice(outcome.firstRevision - 1, outcome.lastRevision).map((row) => ({
        eventJson: row.eventJson,
        recordedAt: row.recordedAt,
      }));
    return importer.readReplicaSeedEventRange(outcome.firstRevision, outcome.lastRevision);
  };
  try {
    if (ndjson) importer.beginReplicaSeedScratch();
    const outcomeBatchLimit = (seen: number, pending: number): number =>
      suspendAfter === undefined
        ? SEED_OUTCOME_BATCH
        : Math.min(SEED_OUTCOME_BATCH, Math.max(0, suspendAfter - (seen - pending)));
    async function* seedBatches(): AsyncGenerator<SeedBatch> {
      const pending: PendingOutcome[] = [];
      let seen = 0;
      let skipFlushed = startIndex === 0;
      const yieldReady = (append: boolean): SeedBatch => ({
        outcomes: pending.splice(0),
        processedOutcomes: seen,
        append,
      });
      const consume = function* (row: SqliteCommandOutcome): Generator<SeedBatch> {
        if (seen < startIndex) {
          pending.push(pendingOutcome(row));
          seen += 1;
          if (pending.length >= SEED_OUTCOME_BATCH) yield yieldReady(false);
          return;
        }
        if (!skipFlushed) {
          skipFlushed = true;
          if (pending.length > 0) yield yieldReady(false);
        }
        if (suspendAfter !== undefined && seen >= suspendAfter) {
          session.suspended = true;
          return;
        }
        pending.push(pendingOutcome(row));
        seen += 1;
        if (pending.length >= outcomeBatchLimit(seen, pending.length)) yield yieldReady(true);
      };
      if (parsed) {
        for (const row of parsed.outcomes) {
          yield* consume(row);
          if (session.suspended) return;
        }
      } else {
        const chunk: { ordinal: number; eventJson: string; recordedAt: string }[] = [];
        let ordinal = 0;
        let outcomesStarted = false;
        const flushChunk = () => {
          if (chunk.length === 0) return;
          importer.insertReplicaSeedEvents(chunk.splice(0));
        };
        const reader = createInterface({
          input: createReadStream(ndjsonSeedPath, { encoding: "utf8" }),
          crlfDelay: Number.POSITIVE_INFINITY,
        });
        try {
          for await (const rawLine of reader) {
            const line = rawLine.trim();
            if (line.length === 0) continue;
            const record = JSON.parse(line) as SeedNdjsonRecord;
            if (record.kind === "header") {
              if (record.schema !== "canonical-seed-ndjson/v1")
                throw new Error(`unsupported canonical seed NDJSON schema: ${record.schema}`);
              if (session.writer) throw new Error("invalid canonical seed NDJSON record");
              session.writer = record.writer;
            } else if (record.kind === "event") {
              if (!session.writer) throw new Error("canonical seed NDJSON is missing its header");
              if (outcomesStarted) throw new Error("invalid canonical seed NDJSON record");
              ordinal += 1;
              chunk.push({ ordinal, eventJson: record.row.eventJson, recordedAt: record.row.recordedAt });
              if (chunk.length >= SEED_EVENT_CHUNK) flushChunk();
            } else if (record.kind === "outcome") {
              if (!session.writer) throw new Error("canonical seed NDJSON is missing its header");
              if (!outcomesStarted) {
                flushChunk();
                outcomesStarted = true;
              }
              yield* consume(record.row);
              if (session.suspended) return;
            } else throw new Error("invalid canonical seed NDJSON record");
          }
        } finally {
          reader.close();
          flushChunk();
        }
        if (!session.writer) throw new Error("canonical seed NDJSON is missing its header");
      }
      if (!skipFlushed && pending.length > 0) yield yieldReady(false);
      else if (pending.length > 0) yield yieldReady(true);
    }
    for await (const step of seedBatches()) {
      const apply = () => {
        for (const outcome of step.outcomes) {
          const rows = readRows(outcome),
            events = rows.map((row) => parseCanonicalEvent(row.eventJson, { allowUnknownForwardFields: true })),
            claims = new Map(
              events.flatMap((event) =>
                canonicalEventContentClaims(event as never).map((claim) => [claim.sha256, claim] as const),
              ),
            ),
            blobs = replicaSeedBlobs(ledgerDir, claims, deferColdBlobs, deferredColdBlobSizes);
          if (!step.append) continue;
          const writer = session.writer;
          if (!writer) throw new Error("canonical seed is missing its writer");
          importer.appendCommand(
            {
              fence: writer,
              intent: { opId: outcome.opId, intentDigest: outcome.intentDigest, summary: outcome.summary },
              events: events as never,
              rejectionCode: outcome.rejectionCode ?? undefined,
              blobs,
              historicalRecord: { recordedAt: outcome.recordedAt, eventRecordedAt: rows.map((row) => row.recordedAt) },
            },
            // Keep future event bytes verbatim. The receiving ledger is an archival copy and
            // must not force a newer edge to understand a schema it only needs to retain.
            events.map((event) => serializePersistedCanonicalEvent(event, { allowUnknownForwardFields: true })),
          );
        }
      };
      if (step.append) importer.runWriteTransaction(apply);
      else apply();
      if (step.append) writeFileDurably(checkpointPath, JSON.stringify({ processedOutcomes: step.processedOutcomes }));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    try {
      importer.clearReplicaSeedScratch();
    } finally {
      importer.close();
    }
  }
  if (session.suspended || options?.suspendBeforePublish) return;
  if (!session.writer) throw new Error("canonical seed is missing its writer");
  const database = /* @gate-identity state-store/task.replica-seed */ new DatabaseSync(sqliteDatabasePath(ledgerPath));
  try {
    /* @gate-identity state-store/task.replica-seed */ database.exec("BEGIN IMMEDIATE");
    /* @gate-identity state-store/task.replica-seed */ database
      .prepare("UPDATE replication_state SET history=?,sequence=? WHERE singleton=1")
      .run(metadata.position.history, metadata.position.sequence);
    /* @gate-identity state-store/task.replica-seed */ database.exec("DELETE FROM replication_log");
    /* @gate-identity state-store/task.replica-seed */ database
      .prepare("INSERT INTO replication_log(sequence,revision,outcome_op_id,writer_json) VALUES(?,?,NULL,?)")
      .run(metadata.position.sequence, metadata.position.revision, JSON.stringify(session.writer));
    /* @gate-identity state-store/task.replica-seed */ database.exec("COMMIT");
  } finally {
    database.close();
  }
  const model = openReplicaProjection({
    repoId: metadata.repoId,
    rootDir,
    ledgerPath,
    projectionPath: path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
    generation: 3,
    ...(deferredColdBlobSizes.size > 0 ? { deferredColdBlobSizes } : {}),
  });
  try {
    await model.projection.catchUpAsync?.();
  } finally {
    model.close();
  }
  if (existsSync(checkpointPath)) removeFileDurably(checkpointPath);
  removeFileDurably(activeSeedPath);
}
