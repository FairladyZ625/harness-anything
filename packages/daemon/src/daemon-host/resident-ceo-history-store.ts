import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import {
  clampResidentCeoHistoryLimit,
  compareSequencedHistoryRecords,
  historyEntryTimestampMs,
  isResidentCeoConversationCause,
  isValidResidentCeoEntityId,
  latestHeartbeatTimestampFromEntries,
  mergeLegacyHistoryRecords,
  normalizeResidentCeoHistoryEntry,
  paginateResidentCeoHistoryRecords,
  parseResidentCeoHistoryCursor,
  RESIDENT_CEO_MAX_HEARTBEAT_HISTORY,
  type ResidentCeoHistoryCursor,
  type ResidentCeoHistoryEntry,
  type ResidentCeoHistoryPage,
  type SequencedResidentCeoHistoryRecord,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { ResidentCeoHistoryStore } from "@harness-anything/application/internal/commands/resident-ceo.ts";
import { writeFileDurably } from "@harness-anything/storage";

const HISTORY_META_SCHEMA = "resident-ceo-history-meta/v1" as const;
const HEARTBEAT_FILE_SCHEMA = "resident-ceo-heartbeats/v1" as const;
const CONVERSATION_SEGMENT_MAX_ENTRIES = 100;

interface SegmentMeta {
  readonly file: string;
  readonly minSeq: number;
  readonly maxSeq: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly count: number;
}

interface HistoryMetaFile {
  readonly schema: typeof HISTORY_META_SCHEMA;
  readonly nextSeq: number;
  readonly conversationSegments: readonly SegmentMeta[];
}

interface HeartbeatFile {
  readonly schema: typeof HEARTBEAT_FILE_SCHEMA;
  readonly records: readonly SequencedResidentCeoHistoryRecord[];
}

const historyWriteQueues: Array<{ readonly key: string; readonly tail: Promise<void> }> = [];

function principalHistoryDir(rootDir: string, principalPersonId: string): string {
  if (!isValidResidentCeoEntityId(principalPersonId)) {
    throw new Error(`Resident CEO principal id is invalid: ${principalPersonId}`);
  }
  return path.join(resolveHarnessLayout(rootDir).localRoot, "runtime", "resident-ceo", principalPersonId);
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function readMeta(baseDir: string): HistoryMetaFile {
  const filePath = path.join(baseDir, "meta.json");
  const parsed = readJsonIfExists<Partial<HistoryMetaFile>>(filePath);
  if (
    parsed &&
    parsed.schema === HISTORY_META_SCHEMA &&
    typeof parsed.nextSeq === "number" &&
    Number.isSafeInteger(parsed.nextSeq) &&
    parsed.nextSeq >= 1 &&
    Array.isArray(parsed.conversationSegments)
  ) {
    return {
      schema: HISTORY_META_SCHEMA,
      nextSeq: parsed.nextSeq,
      conversationSegments: parsed.conversationSegments,
    };
  }
  return { schema: HISTORY_META_SCHEMA, nextSeq: 1, conversationSegments: [] };
}

function writeMeta(baseDir: string, meta: HistoryMetaFile): void {
  writeFileDurably(path.join(baseDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, 0o600);
}

function readHeartbeats(baseDir: string): HeartbeatFile {
  const filePath = path.join(baseDir, "heartbeats.json");
  const parsed = readJsonIfExists<Partial<HeartbeatFile>>(filePath);
  if (parsed && parsed.schema === HEARTBEAT_FILE_SCHEMA && Array.isArray(parsed.records)) {
    return { schema: HEARTBEAT_FILE_SCHEMA, records: parsed.records };
  }
  return { schema: HEARTBEAT_FILE_SCHEMA, records: [] };
}

function writeHeartbeats(baseDir: string, records: readonly SequencedResidentCeoHistoryRecord[]): void {
  const payload: HeartbeatFile = { schema: HEARTBEAT_FILE_SCHEMA, records };
  writeFileDurably(path.join(baseDir, "heartbeats.json"), `${JSON.stringify(payload)}\n`, 0o600);
}

function readSegmentRecords(baseDir: string, segmentFile: string): SequencedResidentCeoHistoryRecord[] {
  const filePath = path.join(baseDir, "conversations", segmentFile);
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const records: SequencedResidentCeoHistoryRecord[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    records.push(JSON.parse(line) as SequencedResidentCeoHistoryRecord);
  }
  return records;
}

function writeSegmentRecords(
  baseDir: string,
  segmentFile: string,
  records: readonly SequencedResidentCeoHistoryRecord[],
): void {
  const body = records.map((record) => JSON.stringify(record)).join("\n");
  writeFileDurably(path.join(baseDir, "conversations", segmentFile), body.length > 0 ? `${body}\n` : "", 0o600);
}

function summarizeSegment(file: string, records: readonly SequencedResidentCeoHistoryRecord[]): SegmentMeta {
  let minSeq = records[0]!.seq;
  let maxSeq = records[0]!.seq;
  let minMs = records[0]!.ms;
  let maxMs = records[0]!.ms;
  for (const record of records) {
    if (record.seq < minSeq) minSeq = record.seq;
    if (record.seq > maxSeq) maxSeq = record.seq;
    if (record.ms < minMs) minMs = record.ms;
    if (record.ms > maxMs) maxMs = record.ms;
  }
  return { file, minSeq, maxSeq, minMs, maxMs, count: records.length };
}

function enqueuePrincipalWrite<T>(queueKey: string, task: () => T | Promise<T>): Promise<T> {
  const existingIndex = historyWriteQueues.findLastIndex((entry) => entry.key === queueKey);
  const previous = existingIndex >= 0 ? historyWriteQueues[existingIndex]!.tail : Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const record = { key: queueKey, tail: previous.then(() => current) };
  historyWriteQueues.push(record);
  return previous.then(task).finally(() => {
    release();
    const idx = historyWriteQueues.indexOf(record);
    if (idx >= 0) historyWriteQueues.splice(idx, 1);
  });
}

function segmentFileName(indexOneBased: number): string {
  return `seg-${String(indexOneBased).padStart(6, "0")}.jsonl`;
}

function findConversationSegmentForWake(
  baseDir: string,
  segments: readonly SegmentMeta[],
  wakeId: string,
  msHint?: number,
): {
  readonly segmentIndex: number;
  readonly records: SequencedResidentCeoHistoryRecord[];
  readonly entryIndex: number;
} | null {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    const isTail = i === segments.length - 1;
    if (!isTail && msHint !== undefined && (msHint < seg.minMs || msHint > seg.maxMs)) continue;
    const records = readSegmentRecords(baseDir, seg.file);
    const entryIndex = records.findIndex((item) => item.entry.wakeId === wakeId);
    if (entryIndex >= 0) return { segmentIndex: i, records, entryIndex };
  }
  return null;
}

function resolveEffectiveBound(
  baseDir: string,
  meta: HistoryMetaFile,
  heartbeats: HeartbeatFile,
  cursor: ResidentCeoHistoryCursor | null,
): { readonly ms: number; readonly seq: number } | null {
  if (cursor === null) return null;
  if (cursor.seq < 1) {
    const hbMatch = heartbeats.records.find((item) => item.entry.wakeId === cursor.wakeId);
    if (hbMatch) return { ms: hbMatch.ms, seq: hbMatch.seq };
    const convMatch = findConversationSegmentForWake(baseDir, meta.conversationSegments, cursor.wakeId);
    if (convMatch) {
      const rec = convMatch.records[convMatch.entryIndex]!;
      return { ms: rec.ms, seq: rec.seq };
    }
  }
  return { ms: cursor.ms, seq: cursor.seq };
}

export function openResidentCeoHistoryStore(input: { readonly rootDir: string }): ResidentCeoHistoryStore {
  const dirFor = (principalPersonId: string): string => principalHistoryDir(input.rootDir, principalPersonId);

  const upsertSingleEntry = (baseDir: string, rawEntry: ResidentCeoHistoryEntry): void => {
    const entry = normalizeResidentCeoHistoryEntry(rawEntry);
    const ms = historyEntryTimestampMs(entry.requestedAt);
    let meta = readMeta(baseDir);

    if (!isResidentCeoConversationCause(entry.cause)) {
      const hb = readHeartbeats(baseDir);
      const records = [...hb.records];
      const existingIndex = records.findIndex((item) => item.entry.wakeId === entry.wakeId);
      if (existingIndex >= 0) {
        records[existingIndex] = { ...records[existingIndex]!, entry };
      } else {
        const seq = meta.nextSeq;
        meta = { ...meta, nextSeq: seq + 1 };
        writeMeta(baseDir, meta);
        records.push({ ms, seq, entry });
      }
      const bounded =
        records.length > RESIDENT_CEO_MAX_HEARTBEAT_HISTORY
          ? records.slice(-RESIDENT_CEO_MAX_HEARTBEAT_HISTORY)
          : records;
      writeHeartbeats(baseDir, bounded);
      return;
    }

    const existing = findConversationSegmentForWake(baseDir, meta.conversationSegments, entry.wakeId, ms);
    if (existing !== null) {
      const seg = meta.conversationSegments[existing.segmentIndex]!;
      const updated = [...existing.records];
      updated[existing.entryIndex] = { ...updated[existing.entryIndex]!, entry };
      writeSegmentRecords(baseDir, seg.file, updated);
      return;
    }

    const seq = meta.nextSeq;
    const segments = [...meta.conversationSegments];
    const lastSegment = segments.at(-1);
    const nextRecord: SequencedResidentCeoHistoryRecord = { ms, seq, entry };
    if (lastSegment && lastSegment.count < CONVERSATION_SEGMENT_MAX_ENTRIES) {
      const updatedRecords = [...readSegmentRecords(baseDir, lastSegment.file), nextRecord];
      writeSegmentRecords(baseDir, lastSegment.file, updatedRecords);
      segments[segments.length - 1] = summarizeSegment(lastSegment.file, updatedRecords);
    } else {
      const file = segmentFileName(segments.length + 1);
      writeSegmentRecords(baseDir, file, [nextRecord]);
      segments.push(summarizeSegment(file, [nextRecord]));
    }
    writeMeta(baseDir, {
      schema: HISTORY_META_SCHEMA,
      nextSeq: seq + 1,
      conversationSegments: segments,
    });
  };

  return {
    appendOrUpdate: (principalPersonId, entry) => {
      const baseDir = dirFor(principalPersonId);
      return enqueuePrincipalWrite(baseDir, () => upsertSingleEntry(baseDir, entry));
    },

    findByWakeId: async (principalPersonId, wakeId) => {
      const baseDir = dirFor(principalPersonId);
      const hb = readHeartbeats(baseDir).records.find((item) => item.entry.wakeId === wakeId);
      if (hb) return hb.entry;
      const meta = readMeta(baseDir);
      const found = findConversationSegmentForWake(baseDir, meta.conversationSegments, wakeId);
      return found ? found.records[found.entryIndex]!.entry : null;
    },

    importLegacyEntries: (principalPersonId, rawEntries) => {
      const baseDir = dirFor(principalPersonId);
      return enqueuePrincipalWrite(baseDir, () => {
        if (rawEntries.length === 0) return;
        const meta = readMeta(baseDir);
        const hb = readHeartbeats(baseDir);
        const hbRecords = [...hb.records];
        const knownWakeIds = new Set<string>(hbRecords.map((item) => item.entry.wakeId));
        for (let i = meta.conversationSegments.length - 1; i >= 0; i -= 1) {
          for (const rec of readSegmentRecords(baseDir, meta.conversationSegments[i]!.file)) {
            knownWakeIds.add(rec.entry.wakeId);
          }
        }

        const newConversations: ResidentCeoHistoryEntry[] = [];
        const newHeartbeats: ResidentCeoHistoryEntry[] = [];
        for (const raw of rawEntries) {
          const entry = normalizeResidentCeoHistoryEntry(raw);
          if (knownWakeIds.has(entry.wakeId)) continue;
          knownWakeIds.add(entry.wakeId);
          if (isResidentCeoConversationCause(entry.cause)) newConversations.push(entry);
          else newHeartbeats.push(entry);
        }
        if (newConversations.length === 0 && newHeartbeats.length === 0) return;

        let nextSeq = meta.nextSeq;
        const segments = [...meta.conversationSegments];
        if (newConversations.length > 0) {
          const orderedConvs = newConversations
            .map((entry, idx) => ({ entry, ms: historyEntryTimestampMs(entry.requestedAt), idx }))
            .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
          let pendingRecords: SequencedResidentCeoHistoryRecord[] = [];
          let activeFile: string;
          const lastSeg = segments.at(-1);
          if (lastSeg && lastSeg.count < CONVERSATION_SEGMENT_MAX_ENTRIES) {
            activeFile = lastSeg.file;
            pendingRecords = readSegmentRecords(baseDir, activeFile);
            segments.pop();
          } else {
            activeFile = segmentFileName(segments.length + 1);
          }
          for (const item of orderedConvs) {
            if (pendingRecords.length >= CONVERSATION_SEGMENT_MAX_ENTRIES) {
              writeSegmentRecords(baseDir, activeFile, pendingRecords);
              segments.push(summarizeSegment(activeFile, pendingRecords));
              activeFile = segmentFileName(segments.length + 1);
              pendingRecords = [];
            }
            pendingRecords.push({ ms: item.ms, seq: nextSeq, entry: item.entry });
            nextSeq += 1;
          }
          if (pendingRecords.length > 0) {
            writeSegmentRecords(baseDir, activeFile, pendingRecords);
            segments.push(summarizeSegment(activeFile, pendingRecords));
          }
        }

        if (newHeartbeats.length > 0) {
          const orderedHbs = newHeartbeats
            .map((entry, idx) => ({ entry, ms: historyEntryTimestampMs(entry.requestedAt), idx }))
            .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
          for (const item of orderedHbs) {
            hbRecords.push({ ms: item.ms, seq: nextSeq, entry: item.entry });
            nextSeq += 1;
          }
          hbRecords.sort(compareSequencedHistoryRecords);
          const bounded =
            hbRecords.length > RESIDENT_CEO_MAX_HEARTBEAT_HISTORY
              ? hbRecords.slice(-RESIDENT_CEO_MAX_HEARTBEAT_HISTORY)
              : hbRecords;
          writeHeartbeats(baseDir, bounded);
        }

        writeMeta(baseDir, {
          schema: HISTORY_META_SCHEMA,
          nextSeq,
          conversationSegments: segments,
        });
      });
    },

    queryPage: async (principalPersonId, query): Promise<ResidentCeoHistoryPage> => {
      const baseDir = dirFor(principalPersonId);
      const limit = clampResidentCeoHistoryLimit(query.limit);
      const cursor = query.cursor !== undefined ? parseResidentCeoHistoryCursor(query.cursor) : null;
      const meta = readMeta(baseDir);
      const heartbeats = query.cause === "heartbeat" || query.cause === "all" ? readHeartbeats(baseDir) : null;
      const bound = resolveEffectiveBound(
        baseDir,
        meta,
        cursor !== null && cursor.seq < 1
          ? (heartbeats ?? readHeartbeats(baseDir))
          : { schema: HEARTBEAT_FILE_SCHEMA, records: [] },
        cursor,
      );

      const collected: SequencedResidentCeoHistoryRecord[] = [];
      if (heartbeats !== null) {
        collected.push(...heartbeats.records);
      }

      if (query.cause !== "heartbeat") {
        const segments = meta.conversationSegments;
        for (let i = segments.length - 1; i >= 0; i -= 1) {
          const seg = segments[i]!;
          if (bound !== null && seg.minMs > bound.ms) continue;
          const segRecords = readSegmentRecords(baseDir, seg.file);
          collected.push(...segRecords);
          const mergedSoFar = mergeLegacyHistoryRecords(collected, query.legacyEntries);
          const page = paginateResidentCeoHistoryRecords(mergedSoFar, {
            limit,
            cause: query.cause,
            cursor,
          });
          if (i > 0 && page.hasMore && page.entries.length > 0) {
            const oldestMs = historyEntryTimestampMs(page.entries[0]!.requestedAt);
            const allEarlierStrictlyOlder = segments.slice(0, i).every((olderSeg) => olderSeg.maxMs < oldestMs);
            if (allEarlierStrictlyOlder) return page;
          }
        }
      }

      const merged = mergeLegacyHistoryRecords(collected, query.legacyEntries);
      return paginateResidentCeoHistoryRecords(merged, {
        limit,
        cause: query.cause,
        cursor,
      });
    },

    latestHeartbeatAt: async (principalPersonId, legacyEntries) => {
      const baseDir = dirFor(principalPersonId);
      const heartbeats = readHeartbeats(baseDir);
      const storeLatest = latestHeartbeatTimestampFromEntries(heartbeats.records.map((item) => item.entry));
      const legacyLatest = legacyEntries ? latestHeartbeatTimestampFromEntries(legacyEntries) : null;
      if (storeLatest === null) return legacyLatest;
      if (legacyLatest === null) return storeLatest;
      return Math.max(storeLatest, legacyLatest);
    },
  };
}
