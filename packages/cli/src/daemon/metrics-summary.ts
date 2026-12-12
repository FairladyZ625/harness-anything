import { addDuration, createDurationHistogram, durationPercentile, type DurationHistogram } from "./slo-metrics.ts";

const EXACT_SAMPLE_LIMIT = 4_096;
const SILENT_INTERVAL_MS = 3_600_000;
const BUCKET_MS = 60_000;
const MAX_MINUTE_BUCKETS = 10_081; // 7d + 1

interface StreamingTiming {
  sampleCount: number;
  missingCount: number;
  maxMs: number | null;
  exact: number[] | null;
  histogram: DurationHistogram | null;
}

interface CommandAggregate {
  readonly method: string | null;
  readonly durationMs: StreamingTiming;
  readonly serviceMs: StreamingTiming;
  readonly dispatchDelayMs: StreamingTiming;
}

function createTiming(): StreamingTiming {
  return { sampleCount: 0, missingCount: 0, maxMs: null, exact: [], histogram: null };
}

function recordTiming(timing: StreamingTiming, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    timing.missingCount += 1;
    return;
  }
  timing.sampleCount += 1;
  timing.maxMs = timing.maxMs === null ? value : Math.max(timing.maxMs, value);
  if (timing.exact !== null) {
    timing.exact.push(value);
    if (timing.exact.length > EXACT_SAMPLE_LIMIT) {
      const histogram = createDurationHistogram();
      for (const sample of timing.exact) addDuration(histogram, sample);
      timing.histogram = histogram;
      timing.exact = null;
    }
    return;
  }
  addDuration(timing.histogram!, value);
}

function finalizeTiming(timing: StreamingTiming) {
  if (timing.exact !== null) {
    const sorted = [...timing.exact].sort((left, right) => left - right);
    const percentile = (q: number) => (sorted.length === 0 ? null : sorted[Math.ceil(q * sorted.length) - 1]!);
    return {
      sampleCount: timing.sampleCount,
      missingCount: timing.missingCount,
      lowSample: timing.sampleCount < 20,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: sorted.at(-1) ?? null,
    };
  }
  const histogram = timing.histogram!;
  return {
    sampleCount: timing.sampleCount,
    missingCount: timing.missingCount,
    lowSample: timing.sampleCount < 20,
    p50Ms: durationPercentile(histogram, 0.5)?.upperMs ?? null,
    p95Ms: durationPercentile(histogram, 0.95)?.upperMs ?? null,
    maxMs: timing.maxMs,
  };
}

export interface TimingSummary {
  readonly sampleCount: number;
  readonly missingCount: number;
  readonly lowSample: boolean;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
}

export interface CommandLatencySummary {
  readonly command: string;
  readonly method: string | null;
  readonly durationMs: TimingSummary;
  readonly serviceMs: TimingSummary;
  readonly dispatchDelayMs: TimingSummary;
}

export interface RequestWindowMetricsResult {
  readonly since: string | null;
  readonly until: string | null;
  readonly requestCount: number;
  readonly excludedAwaitRequests: number;
  readonly coverage: {
    readonly firstObservedAt: string | null;
    readonly lastObservedAt: string | null;
    readonly observedSpanMs: number;
    readonly leadingUnobservedMs: number;
    readonly trailingUnobservedMs: number;
    readonly continuity: "unknown";
    readonly silentIntervals: readonly { readonly from: string; readonly to: string; readonly durationMs: number }[];
    readonly note: string;
  };
  readonly latency: {
    readonly byCommand: readonly CommandLatencySummary[];
    readonly note: string;
  };
}

export interface RequestWindowMetricsAccumulator {
  add(record: Readonly<Record<string, unknown>>): void;
  finish(): RequestWindowMetricsResult;
}

/**
 * Bounded-memory streaming accumulator for `ha daemon metrics`.
 * Retains exact samples up to 4,096 per command/metric and spills to constant-memory
 * logarithmic histograms + 1-minute silent-interval buckets above that threshold.
 */
export function createRequestWindowMetricsAccumulator(
  sinceMs: number,
  untilMs: number,
): RequestWindowMetricsAccumulator {
  const groups = new Map<string, CommandAggregate>();
  let requestCount = 0;
  let excludedAwaitRequests = 0;
  let firstObservedMs: number | null = null;
  let lastObservedMs: number | null = null;
  let exactTimestamps: number[] | null = [];
  let bucketMinMs: Float64Array | null = null;
  let bucketMaxMs: Float64Array | null = null;
  const spanMs = Math.max(0, untilMs - sinceMs);
  const bucketCount = Math.min(MAX_MINUTE_BUCKETS, Math.max(1, Math.ceil(spanMs / BUCKET_MS) + 1));
  const bucketWidthMs = spanMs > 0 ? Math.max(BUCKET_MS, Math.ceil(spanMs / (bucketCount - 1 || 1))) : BUCKET_MS;

  const recordTimestampInBuckets = (atMs: number) => {
    const index = Math.min(bucketCount - 1, Math.max(0, Math.floor((atMs - sinceMs) / bucketWidthMs)));
    const currentMin = bucketMinMs![index]!;
    if (Number.isNaN(currentMin) || atMs < currentMin) bucketMinMs![index] = atMs;
    const currentMax = bucketMaxMs![index]!;
    if (Number.isNaN(currentMax) || atMs > currentMax) bucketMaxMs![index] = atMs;
  };

  const addTimestamp = (atMs: number) => {
    if (firstObservedMs === null || atMs < firstObservedMs) firstObservedMs = atMs;
    if (lastObservedMs === null || atMs > lastObservedMs) lastObservedMs = atMs;
    if (exactTimestamps !== null) {
      exactTimestamps.push(atMs);
      if (exactTimestamps.length > EXACT_SAMPLE_LIMIT) {
        bucketMinMs = new Float64Array(bucketCount).fill(Number.NaN);
        bucketMaxMs = new Float64Array(bucketCount).fill(Number.NaN);
        for (const ts of exactTimestamps) recordTimestampInBuckets(ts);
        exactTimestamps = null;
      }
      return;
    }
    recordTimestampInBuckets(atMs);
  };

  const computeSilentIntervals = (): { from: string; to: string; durationMs: number }[] => {
    const intervals: { from: string; to: string; durationMs: number }[] = [];
    if (exactTimestamps !== null) {
      const sorted = [...exactTimestamps].sort((left, right) => left - right);
      for (let i = 1; i < sorted.length; i += 1) {
        const prior = sorted[i - 1]!,
          current = sorted[i]!;
        if (current - prior > SILENT_INTERVAL_MS) {
          intervals.push({ from: iso(prior)!, to: iso(current)!, durationMs: current - prior });
        }
      }
      return intervals;
    }
    let previousMax = Number.NaN;
    for (let i = 0; i < bucketCount; i += 1) {
      const min = bucketMinMs![i]!;
      if (Number.isNaN(min)) continue;
      if (!Number.isNaN(previousMax) && min - previousMax > SILENT_INTERVAL_MS) {
        intervals.push({ from: iso(previousMax)!, to: iso(min)!, durationMs: min - previousMax });
      }
      previousMax = bucketMaxMs![i]!;
    }
    return intervals;
  };

  return {
    add(record) {
      const atMs = typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
      if (record.schema !== "daemon-request-log/v1" || !Number.isFinite(atMs) || atMs < sinceMs || atMs > untilMs)
        return;
      requestCount += 1;
      addTimestamp(atMs);
      if (record.method === "repo.agentRuntime.sessions.await" || record.wait === true) {
        excludedAwaitRequests += 1;
        return;
      }
      const command = typeof record.command === "string" ? record.command : "<no command>";
      let group = groups.get(command);
      if (!group) {
        group = {
          method: typeof record.method === "string" ? record.method : null,
          durationMs: createTiming(),
          serviceMs: createTiming(),
          dispatchDelayMs: createTiming(),
        };
        groups.set(command, group);
      }
      recordTiming(group.durationMs, record.durationMs);
      recordTiming(group.serviceMs, record.serviceMs);
      recordTiming(group.dispatchDelayMs, record.dispatchDelayMs);
    },
    finish() {
      const byCommand = [...groups]
        .map(([command, aggregate]) => ({
          command,
          method: aggregate.method,
          durationMs: finalizeTiming(aggregate.durationMs),
          serviceMs: finalizeTiming(aggregate.serviceMs),
          dispatchDelayMs: finalizeTiming(aggregate.dispatchDelayMs),
        }))
        .sort(
          (left, right) =>
            right.durationMs.sampleCount - left.durationMs.sampleCount || (left.command < right.command ? -1 : 1),
        );
      return {
        since: iso(sinceMs),
        until: iso(untilMs),
        requestCount,
        excludedAwaitRequests,
        coverage: {
          firstObservedAt: iso(firstObservedMs),
          lastObservedAt: iso(lastObservedMs),
          observedSpanMs: firstObservedMs === null || lastObservedMs === null ? 0 : lastObservedMs - firstObservedMs,
          leadingUnobservedMs: firstObservedMs === null ? untilMs - sinceMs : firstObservedMs - sinceMs,
          trailingUnobservedMs: lastObservedMs === null ? untilMs - sinceMs : untilMs - lastObservedMs,
          continuity: "unknown" as const,
          silentIntervals: computeSilentIntervals(),
          note: "Retained completed requests only. Silent intervals may be inactivity or lost retention; no full-window traffic estimate. CLI/GUI source and in-flight requests are unmeasured.",
        },
        latency: {
          byCommand,
          note: "Daemon timings per command, not CLI end-to-end latency. Commands sharing one RPC method are never pooled. Service includes handler-internal waiting; queue wait inside the handler is not separately measured. P95 uses nearest-rank; fewer than 20 samples is low sample.",
        },
      };
    },
  };
}

/** Request-log statistics shared by the native CLI and the usage audit. No IO or persistent state. */
export function requestWindowMetrics(
  records: readonly Readonly<Record<string, unknown>>[],
  sinceMs: number,
  untilMs: number,
): RequestWindowMetricsResult {
  const accumulator = createRequestWindowMetricsAccumulator(sinceMs, untilMs);
  for (const record of records) accumulator.add(record);
  return accumulator.finish();
}

function iso(atMs: number | null): string | null {
  return atMs === null ? null : new Date(atMs).toISOString();
}
