import type { ResidentCeoDelegationBinding } from "./resident-ceo-delegation-lifecycle.ts";

export const RESIDENT_CEO_MAX_HISTORY = 100;
export const RESIDENT_CEO_DEFAULT_HISTORY_PAGE_LIMIT = 50;
export const RESIDENT_CEO_MAX_HEARTBEAT_HISTORY = 100;
export const RESIDENT_CEO_MAX_HISTORY_REQUEST_CHARS = 4_000;
export const RESIDENT_CEO_MAX_HISTORY_RESPONSE_CHARS = 16_000;
export const RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS = 2_000;

export const residentCeoWakeCauses = ["heartbeat", "peer-request", "human-chat", "delegation"] as const;
export const residentCeoWakeStatuses = ["running", "succeeded", "failed"] as const;
export const residentCeoHistoryCauseFilters = ["human-chat", "peer-request", "heartbeat", "delegation", "all"] as const;

export type ResidentCeoWakeCause = (typeof residentCeoWakeCauses)[number];
export type ResidentCeoWakeStatus = (typeof residentCeoWakeStatuses)[number];
export type ResidentCeoHistoryCauseFilter = (typeof residentCeoHistoryCauseFilters)[number];

export interface ResidentCeoHistoryExecutionSummary {
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheHitRate?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly toolCallCount?: number;
  readonly model?: string;
  readonly runtimeInstanceId?: string;
  readonly permissionMode?: string | null;
  readonly sessionRotated?: boolean;
  readonly rotationReason?: "idle_ttl" | "max_input_tokens" | "max_turns" | "manual_reset" | null;
  readonly sessionTurnCount?: number;
}

export interface ResidentCeoHistoryEntry extends ResidentCeoDelegationBinding {
  readonly wakeId: string;
  readonly cause: ResidentCeoWakeCause;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly status: ResidentCeoWakeStatus;
  readonly runtimeSessionId: string | null;
  readonly peerRequestId?: string | null;
  readonly fromPersonId?: string | null;
  readonly peerSummary?: string | null;
  readonly requestText: string | null;
  readonly responseText: string | null;
  readonly detail: string | null;
  readonly errorCode?: string;
  readonly proposalId?: string | null;
  readonly execution?: ResidentCeoHistoryExecutionSummary | null;
}

export interface ResidentCeoHistoryCursor {
  readonly v: 1;
  readonly ms: number;
  readonly seq: number;
  readonly wakeId: string;
}

export interface ResidentCeoHistoryPageQuery {
  readonly limit?: number;
  readonly cause?: ResidentCeoHistoryCauseFilter;
  readonly cursor?: string;
}

export interface ResidentCeoHistoryPage {
  readonly entries: readonly ResidentCeoHistoryEntry[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface SequencedResidentCeoHistoryRecord {
  readonly ms: number;
  readonly seq: number;
  readonly entry: ResidentCeoHistoryEntry;
}

export function isResidentCeoWakeCause(value: unknown): value is ResidentCeoWakeCause {
  return typeof value === "string" && (residentCeoWakeCauses as readonly string[]).includes(value);
}

export function isResidentCeoHistoryCauseFilter(value: unknown): value is ResidentCeoHistoryCauseFilter {
  return typeof value === "string" && (residentCeoHistoryCauseFilters as readonly string[]).includes(value);
}

export function isResidentCeoConversationCause(cause: ResidentCeoWakeCause): boolean {
  return cause !== "heartbeat";
}

export function matchesResidentCeoHistoryCause(
  entryCause: ResidentCeoWakeCause,
  filterCause: ResidentCeoHistoryCauseFilter | undefined,
): boolean {
  if (filterCause === undefined) return isResidentCeoConversationCause(entryCause);
  if (filterCause === "all") return true;
  return entryCause === filterCause;
}

export function clampResidentCeoHistoryLimit(limit: number | undefined): number {
  if (limit !== undefined && Number.isSafeInteger(limit) && limit >= 1) {
    return Math.min(limit, RESIDENT_CEO_MAX_HISTORY);
  }
  return RESIDENT_CEO_DEFAULT_HISTORY_PAGE_LIMIT;
}

export function historyEntryTimestampMs(requestedAt: string): number {
  const parsed = Date.parse(requestedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function decodeUtf8CodePoint(bytes: readonly number[], index: number): readonly [number, number] | null {
  const b0 = bytes[index]!;
  if (b0 <= 0x7f) return [b0, 1];
  const len = b0 >= 0xc2 && b0 <= 0xdf ? 2 : b0 >= 0xe0 && b0 <= 0xef ? 3 : b0 >= 0xf0 && b0 <= 0xf4 ? 4 : 0;
  if (len === 0 || index + len > bytes.length) return null;
  const b1 = bytes[index + 1]!;
  if ((b1 & 0xc0) !== 0x80) return null;
  if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) return null;
  if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) return null;
  let cp = b0 & (0x7f >> len);
  for (let k = 1; k < len; k += 1) {
    const bk = bytes[index + k]!;
    if ((bk & 0xc0) !== 0x80) return null;
    cp = (cp << 6) | (bk & 0x3f);
  }
  return [cp, len];
}

function decodePercentUtf8(encoded: string): string | null {
  if (!encoded.includes("%")) return encoded;
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    const code = encoded.charCodeAt(i);
    if (code !== 0x25) {
      if (code >= 0x80) {
        for (const byte of new TextEncoder().encode(encoded[i]!)) bytes.push(byte);
      } else {
        bytes.push(code);
      }
      continue;
    }
    const hex = encoded.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/u.test(hex)) return null;
    bytes.push(Number.parseInt(hex, 16));
    i += 2;
  }
  let decoded = "";
  for (let i = 0; i < bytes.length; ) {
    const step = decodeUtf8CodePoint(bytes, i);
    if (step === null) return null;
    decoded += String.fromCodePoint(step[0]);
    i += step[1];
  }
  return decoded;
}

export function encodeResidentCeoHistoryCursor(cursor: Omit<ResidentCeoHistoryCursor, "v">): string {
  return `v1:${cursor.ms}:${cursor.seq}:${encodeURIComponent(cursor.wakeId)}`;
}

export function parseResidentCeoHistoryCursor(raw: string): ResidentCeoHistoryCursor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("v1:")) return null;
  const parts = trimmed.split(":");
  if (parts.length !== 4) return null;
  const ms = Number(parts[1]);
  const seq = Number(parts[2]);
  if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(seq)) return null;
  const encodedWakeId = parts[3] ?? "";
  if (encodedWakeId.length === 0) return null;
  const wakeId = decodePercentUtf8(encodedWakeId);
  if (wakeId === null || wakeId.length === 0) return null;
  return { v: 1, ms, seq, wakeId };
}

export function compareSequencedHistoryRecords(
  left: Pick<SequencedResidentCeoHistoryRecord, "ms" | "seq">,
  right: Pick<SequencedResidentCeoHistoryRecord, "ms" | "seq">,
): number {
  if (left.ms !== right.ms) return left.ms - right.ms;
  return left.seq - right.seq;
}

export function boundHistoryText(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
}

export function normalizeResidentCeoHistoryEntry(entry: ResidentCeoHistoryEntry): ResidentCeoHistoryEntry {
  return {
    ...(entry.delegationId === undefined ? {} : { delegationId: entry.delegationId }),
    ...(entry.rootDelegationVersion === undefined ? {} : { rootDelegationVersion: entry.rootDelegationVersion }),
    ...(entry.caller === undefined ? {} : { caller: entry.caller }),
    wakeId: entry.wakeId,
    cause: entry.cause,
    requestedAt: entry.requestedAt,
    completedAt: entry.completedAt,
    status: entry.status,
    runtimeSessionId: entry.runtimeSessionId,
    ...(entry.peerRequestId === undefined ? {} : { peerRequestId: entry.peerRequestId }),
    ...(entry.fromPersonId === undefined ? {} : { fromPersonId: entry.fromPersonId }),
    ...(entry.peerSummary === undefined
      ? {}
      : { peerSummary: boundHistoryText(entry.peerSummary, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS) }),
    requestText: boundHistoryText(entry.requestText, RESIDENT_CEO_MAX_HISTORY_REQUEST_CHARS),
    responseText: boundHistoryText(entry.responseText, RESIDENT_CEO_MAX_HISTORY_RESPONSE_CHARS),
    detail: boundHistoryText(entry.detail, RESIDENT_CEO_MAX_HISTORY_DETAIL_CHARS),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(entry.proposalId === undefined ? {} : { proposalId: entry.proposalId }),
    ...(entry.execution === undefined ? {} : { execution: entry.execution }),
  };
}

/**
 * Paginate sequenced Resident CEO history records in reverse-chronological windows while returning
 * each page ordered chronologically (oldest -> newest) for IM timeline and CLI display.
 */
export function paginateResidentCeoHistoryRecords(
  records: readonly SequencedResidentCeoHistoryRecord[],
  query: {
    readonly limit?: number;
    readonly cause?: ResidentCeoHistoryCauseFilter;
    readonly cursor?: ResidentCeoHistoryCursor | null;
  },
): ResidentCeoHistoryPage {
  const limit = clampResidentCeoHistoryLimit(query.limit);
  const sorted = [...records].sort(compareSequencedHistoryRecords);
  const cursor = query.cursor ?? null;
  const bound =
    cursor === null
      ? null
      : (() => {
          const matched = sorted.find((item) => item.entry.wakeId === cursor.wakeId);
          return matched ? { ms: matched.ms, seq: matched.seq } : { ms: cursor.ms, seq: cursor.seq };
        })();
  const filtered = sorted.filter((item) => {
    if (!matchesResidentCeoHistoryCause(item.entry.cause, query.cause)) return false;
    if (bound === null) return true;
    return item.ms < bound.ms || (item.ms === bound.ms && item.seq < bound.seq);
  });
  const hasMore = filtered.length > limit;
  const pageItems = hasMore ? filtered.slice(filtered.length - limit) : filtered;
  const oldest = pageItems[0];
  const nextCursor =
    hasMore && oldest !== undefined
      ? encodeResidentCeoHistoryCursor({ ms: oldest.ms, seq: oldest.seq, wakeId: oldest.entry.wakeId })
      : null;
  return {
    entries: pageItems.map((item) => item.entry),
    nextCursor,
    hasMore,
  };
}

export function mergeLegacyHistoryRecords(
  storeRecords: readonly SequencedResidentCeoHistoryRecord[],
  legacyEntries: readonly ResidentCeoHistoryEntry[] | undefined,
): readonly SequencedResidentCeoHistoryRecord[] {
  if (!legacyEntries || legacyEntries.length === 0) return storeRecords;
  const existingWakeIds = new Set(storeRecords.map((item) => item.entry.wakeId));
  const merged = [...storeRecords];
  for (let index = 0; index < legacyEntries.length; index += 1) {
    const entry = normalizeResidentCeoHistoryEntry(legacyEntries[index]!);
    if (existingWakeIds.has(entry.wakeId)) continue;
    existingWakeIds.add(entry.wakeId);
    merged.push({
      ms: historyEntryTimestampMs(entry.requestedAt),
      seq: -1_000_000 + index,
      entry,
    });
  }
  return merged;
}

export function latestHeartbeatTimestampFromEntries(entries: readonly ResidentCeoHistoryEntry[]): number | null {
  let latest: number | null = null;
  for (const entry of entries) {
    if (entry.cause !== "heartbeat" || entry.status !== "succeeded") continue;
    const parsed = Date.parse(entry.completedAt ?? entry.requestedAt);
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) latest = parsed;
  }
  return latest;
}
