import type { CanonicalEventV1 } from "@harness-anything/kernel";

export type HumanAttentionBacklogBucket = "awaits" | "peerRequest" | "adjudicationReview" | "inbox";

export interface HumanAttentionPendingItem {
  readonly personId: string;
  readonly bucket: HumanAttentionBacklogBucket;
}

export interface HumanAttentionWindow {
  readonly days: number;
  readonly interventions: number;
  readonly interventionsPerDay: number;
  readonly interventionsPerWeek: number;
  readonly responseWaitMs: { readonly median: number | null; readonly p90: number | null; readonly samples: number };
  readonly responseIntervalMs: {
    readonly median: number | null;
    readonly p90: number | null;
    readonly samples: number;
  };
  readonly approvalIntervalMs: {
    readonly median: number | null;
    readonly p90: number | null;
    readonly samples: number;
  };
}

export interface HumanAttentionPersonSummary {
  readonly personId: string;
  readonly backlog: Readonly<Record<HumanAttentionBacklogBucket, number>>;
  readonly windows: readonly HumanAttentionWindow[];
}

export interface HumanAttentionSummary {
  readonly schema: "human-attention/v1";
  readonly generatedAt: string;
  readonly people: readonly HumanAttentionPersonSummary[];
}

interface WaitInterval {
  readonly personId: string;
  readonly startedAt: string;
  readonly endedAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKLOG_BUCKETS: readonly HumanAttentionBacklogBucket[] = [
  "awaits",
  "peerRequest",
  "adjudicationReview",
  "inbox",
];

/** Aggregate already-read ledger events and pending queue rows without changing any projection. */
export function readHumanAttention(input: {
  readonly events: readonly CanonicalEventV1[];
  readonly pending: readonly HumanAttentionPendingItem[];
  readonly now: string;
  readonly personId?: string;
  readonly personIds?: readonly string[];
  readonly windowDays?: readonly number[];
}): HumanAttentionSummary {
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error("human attention generatedAt must be a valid timestamp");
  const days = [...new Set(input.windowDays ?? [7, 30])].filter((value) => Number.isSafeInteger(value) && value > 0);
  if (!days.length) throw new Error("human attention requires at least one positive integer window");

  const humanEvents = input.events.flatMap((event) => {
    const actor = event.actor;
    return actor.executor === null && Number.isFinite(Date.parse(event.occurredAt))
      ? [{ personId: actor.principal.personId, event }]
      : [];
  });
  const waits = responseWaitIntervals(input.events),
    observedPeople = new Set<string>([
      ...humanEvents.map(({ personId }) => personId),
      ...input.pending.map(({ personId }) => personId),
      ...(input.personIds ?? []),
      ...waits.map(({ personId }) => personId),
    ]),
    personIds = input.personId === undefined ? observedPeople : new Set([input.personId]);

  const people = [...personIds].sort().map((personId) => {
    const backlog = Object.fromEntries(
      BACKLOG_BUCKETS.map((bucket) => [
        bucket,
        input.pending.filter((item) => item.personId === personId && item.bucket === bucket).length,
      ]),
    ) as Record<HumanAttentionBacklogBucket, number>;
    const windows = days.map((windowDays): HumanAttentionWindow => {
      const since = nowMs - windowDays * DAY_MS,
        events = humanEvents
          .filter(({ personId: actorId, event }) => {
            const timestamp = Date.parse(event.occurredAt);
            return actorId === personId && timestamp >= since && timestamp <= nowMs;
          })
          .sort((left, right) => Date.parse(left.event.occurredAt) - Date.parse(right.event.occurredAt)),
        timestamps = events.map(({ event }) => Date.parse(event.occurredAt)),
        intervals = timestamps.slice(1).map((timestamp, index) => timestamp - timestamps[index]!),
        approvalTimestamps = events
          .filter(({ event }) => event.type === "decision_accepted")
          .map(({ event }) => Date.parse(event.occurredAt)),
        approvalIntervals = approvalTimestamps
          .slice(1)
          .map((timestamp, index) => timestamp - approvalTimestamps[index]!),
        waitsForWindow = waits.flatMap((wait) => {
          if (wait.personId !== personId) return [];
          const startedAt = Date.parse(wait.startedAt),
            endedAt = Date.parse(wait.endedAt);
          return startedAt >= since && endedAt >= startedAt && endedAt <= nowMs ? [endedAt - startedAt] : [];
        });
      return {
        days: windowDays,
        interventions: events.length,
        interventionsPerDay: events.length / windowDays,
        interventionsPerWeek: (events.length * 7) / windowDays,
        responseWaitMs: distribution(waitsForWindow),
        responseIntervalMs: distribution(intervals),
        approvalIntervalMs: distribution(approvalIntervals),
      };
    });
    return { personId, backlog, windows };
  });
  return { schema: "human-attention/v1", generatedAt: new Date(nowMs).toISOString(), people };
}

function responseWaitIntervals(events: readonly CanonicalEventV1[]): WaitInterval[] {
  const openedAwaits = new Map<string, { personId: string; startedAt: string }>(),
    openedPeerRequests = new Map<string, { personId: string; startedAt: string }>(),
    openedInboxItems = new Map<string, { personId: string; startedAt: string }>(),
    intervals: WaitInterval[] = [];
  for (const event of events) {
    const payload = event.payload as Record<string, unknown>;
    if (event.schema === "relation-event/v1" && event.type === "relation_created") {
      const relation = payload.relation as Record<string, unknown> | undefined,
        target = typeof relation?.target === "string" ? /^person\/(.+)$/u.exec(relation.target)?.[1] : undefined;
      if (relation?.type === "awaits" && target && "relationId" in event)
        openedAwaits.set(event.relationId, { personId: target, startedAt: event.occurredAt });
    } else if (event.schema === "relation-event/v1" && event.type === "relation_retired") {
      const opened = openedAwaits.get(event.relationId);
      if (opened && event.actor.executor === null && event.actor.principal.personId === opened.personId)
        intervals.push({ ...opened, endedAt: event.occurredAt });
    } else if (event.schema === "peer-request-event/v1" && event.type === "peer_request_opened") {
      const request = payload.request as Record<string, unknown> | undefined,
        recipient = request?.to as Record<string, unknown> | undefined;
      if (typeof request?.requestId === "string" && typeof recipient?.personId === "string")
        openedPeerRequests.set(request.requestId, { personId: recipient.personId, startedAt: event.occurredAt });
    } else if (
      event.schema === "peer-request-event/v1" &&
      ["peer_request_answered", "peer_request_done", "peer_request_promoted", "peer_request_rejected"].includes(
        event.type,
      )
    ) {
      const opened = typeof payload.requestId === "string" ? openedPeerRequests.get(payload.requestId) : undefined;
      if (opened && event.actor.executor === null && event.actor.principal.personId === opened.personId)
        intervals.push({ ...opened, endedAt: event.occurredAt });
    } else if (event.schema === "agent-runtime-event/v1" && event.type === "inbox_item_enqueued") {
      const inboxId = typeof payload.inboxId === "string" ? /^person:(.+)$/u.exec(payload.inboxId)?.[1] : undefined,
        itemId = typeof payload.itemId === "string" ? payload.itemId : undefined;
      if (inboxId && itemId)
        openedInboxItems.set(`${inboxId}/${itemId}`, { personId: inboxId, startedAt: event.occurredAt });
    } else if (event.schema === "agent-runtime-event/v1" && event.type === "inbox_item_completed") {
      const key =
          typeof payload.inboxId === "string" && typeof payload.itemId === "string"
            ? `${payload.inboxId.slice("person:".length)}/${payload.itemId}`
            : undefined,
        opened = key === undefined ? undefined : openedInboxItems.get(key);
      if (opened && event.actor.executor === null && event.actor.principal.personId === opened.personId)
        intervals.push({ ...opened, endedAt: event.occurredAt });
    }
  }
  return intervals;
}

function distribution(values: readonly number[]): { median: number | null; p90: number | null; samples: number } {
  if (!values.length) return { median: null, p90: null, samples: 0 };
  const sorted = [...values].filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return { median: null, p90: null, samples: 0 };
  const middle = Math.floor(sorted.length / 2),
    median = sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return {
    median,
    p90: percentile(sorted, 0.9),
    samples: sorted.length,
  };
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]!;
}
