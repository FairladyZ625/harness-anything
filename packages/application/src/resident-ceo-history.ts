import {
  historyEntryTimestampMs,
  isResidentCeoConversationCause,
  latestHeartbeatTimestampFromEntries,
  mergeLegacyHistoryRecords,
  normalizeResidentCeoHistoryEntry,
  paginateResidentCeoHistoryRecords,
  parseResidentCeoHistoryCursor,
  RESIDENT_CEO_MAX_HEARTBEAT_HISTORY,
  type ResidentCeoHistoryEntry,
  type ResidentCeoHistoryPage,
  type ResidentCeoHistoryPageQuery,
  type ResidentCeoProfile,
  type SequencedResidentCeoHistoryRecord,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";

export interface ResidentCeoHistoryStore {
  readonly appendOrUpdate: (principalPersonId: string, entry: ResidentCeoHistoryEntry) => Promise<void>;
  readonly findByWakeId?: (principalPersonId: string, wakeId: string) => Promise<ResidentCeoHistoryEntry | null>;
  readonly importLegacyEntries?: (
    principalPersonId: string,
    entries: readonly ResidentCeoHistoryEntry[],
  ) => Promise<void>;
  readonly queryPage: (
    principalPersonId: string,
    query: ResidentCeoHistoryPageQuery & { readonly legacyEntries?: readonly ResidentCeoHistoryEntry[] },
  ) => Promise<ResidentCeoHistoryPage>;
  readonly latestHeartbeatAt?: (
    principalPersonId: string,
    legacyEntries?: readonly ResidentCeoHistoryEntry[],
  ) => Promise<number | null>;
}

export function stripLegacyResidentCeoHistory(profile: ResidentCeoProfile): ResidentCeoProfile {
  if (profile.history === undefined) return profile;
  const { history: _legacy, ...rest } = profile;
  return rest;
}

export function legacyFallbackEntriesFromProfile(
  profile: Pick<ResidentCeoProfile, "history" | "lastWake" | "model" | "runtimeInstanceId">,
): readonly ResidentCeoHistoryEntry[] | undefined {
  if (profile.history && profile.history.length > 0) return profile.history;
  if (profile.lastWake === null) return undefined;
  return [
    {
      wakeId: profile.lastWake.wakeId,
      cause: profile.lastWake.cause,
      requestedAt: profile.lastWake.requestedAt,
      completedAt: profile.lastWake.completedAt,
      status: profile.lastWake.status,
      runtimeSessionId: profile.lastWake.runtimeSessionId,
      ...(profile.lastWake.peerRequestId === undefined ? {} : { peerRequestId: profile.lastWake.peerRequestId }),
      requestText: null,
      responseText: null,
      detail: profile.lastWake.detail,
      execution: {
        model: profile.model,
        runtimeInstanceId: profile.runtimeInstanceId,
      },
    },
  ];
}

interface PrincipalMemoryBuckets {
  nextSeq: number;
  readonly conversations: SequencedResidentCeoHistoryRecord[];
  readonly heartbeats: SequencedResidentCeoHistoryRecord[];
}

export function createInMemoryResidentCeoHistoryStore(): ResidentCeoHistoryStore {
  const byPrincipal = new Map<string, PrincipalMemoryBuckets>();
  const bucketsFor = (principalPersonId: string): PrincipalMemoryBuckets => {
    let existing = byPrincipal.get(principalPersonId);
    if (!existing) {
      existing = { nextSeq: 1, conversations: [], heartbeats: [] };
      byPrincipal.set(principalPersonId, existing);
    }
    return existing;
  };
  const upsertBucketRecord = (buckets: PrincipalMemoryBuckets, rawEntry: ResidentCeoHistoryEntry): void => {
    const entry = normalizeResidentCeoHistoryEntry(rawEntry);
    const ms = historyEntryTimestampMs(entry.requestedAt);
    const target = isResidentCeoConversationCause(entry.cause) ? buckets.conversations : buckets.heartbeats;
    const index = target.findIndex((item) => item.entry.wakeId === entry.wakeId);
    if (index >= 0) {
      target[index] = { ...target[index]!, entry };
      return;
    }
    const seq = buckets.nextSeq;
    buckets.nextSeq += 1;
    target.push({ ms, seq, entry });
    if (!isResidentCeoConversationCause(entry.cause) && target.length > RESIDENT_CEO_MAX_HEARTBEAT_HISTORY) {
      target.splice(0, target.length - RESIDENT_CEO_MAX_HEARTBEAT_HISTORY);
    }
  };

  return {
    appendOrUpdate: async (principalPersonId, entry) => {
      upsertBucketRecord(bucketsFor(principalPersonId), entry);
    },
    findByWakeId: async (principalPersonId, wakeId) => {
      const buckets = byPrincipal.get(principalPersonId);
      if (!buckets) return null;
      for (let i = buckets.conversations.length - 1; i >= 0; i -= 1) {
        if (buckets.conversations[i]!.entry.wakeId === wakeId) return buckets.conversations[i]!.entry;
      }
      for (let i = buckets.heartbeats.length - 1; i >= 0; i -= 1) {
        if (buckets.heartbeats[i]!.entry.wakeId === wakeId) return buckets.heartbeats[i]!.entry;
      }
      return null;
    },
    importLegacyEntries: async (principalPersonId, entries) => {
      const buckets = bucketsFor(principalPersonId);
      for (const entry of entries) upsertBucketRecord(buckets, entry);
    },
    queryPage: async (principalPersonId, query) => {
      const buckets = bucketsFor(principalPersonId);
      const cursor = query.cursor !== undefined ? parseResidentCeoHistoryCursor(query.cursor) : null;
      const storeRecords =
        query.cause === "heartbeat"
          ? buckets.heartbeats
          : query.cause === "all"
            ? [...buckets.conversations, ...buckets.heartbeats]
            : buckets.conversations;
      const combined = mergeLegacyHistoryRecords(storeRecords, query.legacyEntries);
      return paginateResidentCeoHistoryRecords(combined, {
        limit: query.limit,
        cause: query.cause,
        cursor,
      });
    },
    latestHeartbeatAt: async (principalPersonId, legacyEntries) => {
      const buckets = byPrincipal.get(principalPersonId);
      const storeLatest = buckets ? latestHeartbeatTimestampFromEntries(buckets.heartbeats.map((r) => r.entry)) : null;
      const legacyLatest = legacyEntries ? latestHeartbeatTimestampFromEntries(legacyEntries) : null;
      if (storeLatest === null) return legacyLatest;
      if (legacyLatest === null) return storeLatest;
      return Math.max(storeLatest, legacyLatest);
    },
  };
}
