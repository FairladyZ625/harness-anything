import { openDaemonJsonRpcClientAt } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { resolveLocalDaemonTarget } from "@harness-anything/daemon/internal/client/local-daemon-target";
import {
  validateObserveTailResult,
  type ObserveTailCursor,
  type ObserveTailResult,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-results";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { createRequestWindowMetricsAccumulator } from "./metrics-summary.ts";
import { daemonOption } from "./control-support.ts";
import { firstCliCommandIndex } from "../cli/thin-command-help.ts";

const windows = { "15m": 900_000, "1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000 };

export function daemonMetricsArgsError(argv: readonly string[]): Error | undefined {
  const at = firstCliCommandIndex(argv),
    options = [...argv.slice(0, at), ...argv.slice(at + 2)];
  for (let index = 0; index < options.length; index += 1) {
    const flag = options[index];
    if (flag === "--json") continue;
    if (
      !["--window", "--root", "--repo", "--user-root", "--daemon-id"].includes(flag!) ||
      !options[index + 1] ||
      options[index + 1]!.startsWith("--")
    )
      return Object.assign(new Error(`Invalid metrics option ${flag}; use ha daemon metrics --help.`), {
        code: "invalid_field",
      });
    index += 1;
  }
  const window = daemonOption(argv, "--window") ?? "24h";
  if (!Object.hasOwn(windows, window))
    return Object.assign(new Error("Use --window 15m|1h|24h|7d."), { code: "invalid_field" });
  return undefined;
}

export function validateDaemonMetricsArgs(argv: readonly string[]): void {
  const error = daemonMetricsArgsError(argv);
  if (error) throw error;
}

export async function runDaemonMetrics(argv: readonly string[], userRoot: string, daemonId: string) {
  validateDaemonMetricsArgs(argv);
  const window = daemonOption(argv, "--window") ?? "24h";
  const target = await resolveLocalDaemonTarget({
    rootDir: daemonOption(argv, "--root") ?? process.cwd(),
    repoIdOverride: daemonOption(argv, "--repo"),
    userRoot,
    daemonId,
  });
  const client = await openDaemonJsonRpcClientAt(target.socketPath);
  try {
    const untilMs = Date.now(),
      sinceMs = untilMs - windows[window as keyof typeof windows];
    const streamed = await streamMetricsHistory(
      async (cursor) => {
        const result = await client.request("observe.tail", {
          repo: { repoId: target.repoId },
          payload: {
            kind: "repo-log",
            direction: "history",
            ...(cursor ? { cursor: cursor as unknown as JsonObject } : {}),
          },
        });
        if (result.ok === false && typeof result.code === "string" && typeof result.rejectionExplanation === "string")
          throw codedMetricsError(result.rejectionExplanation, result.code);
        const errors = validateObserveTailResult(result);
        if (errors.length) throw new Error(`Invalid observe.tail result: ${errors.join("; ")}`);
        return result as unknown as ObserveTailResult;
      },
      sinceMs,
      untilMs,
    );
    return {
      schema: "daemon-request-metrics/v1",
      ok: true,
      command: "daemon-metrics",
      repoId: target.repoId,
      window,
      source: "repo-log",
      history: streamed.history,
      ...streamed.metrics,
    };
  } finally {
    client.close();
  }
}

function codedMetricsError(message: string, code: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

/** Stream history pages directly into bounded-memory metrics without retaining raw records. */
export async function streamMetricsHistory(
  read: (cursor?: ObserveTailCursor) => Promise<ObserveTailResult>,
  sinceMs = Number.NEGATIVE_INFINITY,
  untilMs = Number.POSITIVE_INFINITY,
) {
  const accumulator = createRequestWindowMetricsAccumulator(sinceMs, untilMs);
  let cursor: ObserveTailCursor | undefined,
    pages = 0;
  while (true) {
    const page = await read(cursor);
    pages += 1;
    if (page.status !== "ready")
      throw codedMetricsError(
        `Metrics history ${page.status}: ${JSON.stringify(page.status === "gap" ? page.gap : page.status === "unavailable" ? page.unavailable : {})}`,
        "service_rejected",
      );
    let reachedWindowCutoff = false;
    for (const item of page.items) {
      const at = "at" in item ? item.at : undefined;
      const atMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
      if (!Number.isFinite(atMs) || atMs > untilMs) continue;
      if (atMs < sinceMs) {
        reachedWindowCutoff = true;
        continue;
      }
      accumulator.add(item as Readonly<Record<string, unknown>>);
    }
    if (reachedWindowCutoff)
      return {
        metrics: accumulator.finish(),
        history: { pages, retainedHistoryExhausted: false, windowCutoffReached: true, sourceCursor: page.sourceCursor },
      };
    if (page.done)
      return {
        metrics: accumulator.finish(),
        history: { pages, retainedHistoryExhausted: true, sourceCursor: page.sourceCursor },
      };
    if (page.historyCursor === null || JSON.stringify(page.historyCursor) === JSON.stringify(cursor))
      throw codedMetricsError("Metrics history cursor did not advance.", "service_rejected");
    cursor = page.historyCursor;
  }
}

/** History cursor moves backward; only the reader's done signal proves retained history exhausted. */
export async function readMetricsHistory(
  read: (cursor?: ObserveTailCursor) => Promise<ObserveTailResult>,
  sinceMs = Number.NEGATIVE_INFINITY,
  untilMs = Number.POSITIVE_INFINITY,
) {
  const records: Readonly<Record<string, unknown>>[] = [];
  let cursor: ObserveTailCursor | undefined,
    pages = 0;
  while (true) {
    const page = await read(cursor);
    pages += 1;
    if (page.status !== "ready")
      throw Object.assign(
        new Error(
          `Metrics history ${page.status}: ${JSON.stringify(page.status === "gap" ? page.gap : page.status === "unavailable" ? page.unavailable : {})}`,
        ),
        { code: "service_rejected" },
      );
    const datedItems = page.items.flatMap((item) => {
      const at = "at" in item ? item.at : undefined;
      const atMs = typeof at === "string" ? Date.parse(at) : Number.NaN;
      return Number.isFinite(atMs) && atMs <= untilMs ? [{ item, atMs }] : [];
    });
    records.push(...datedItems.filter(({ atMs }) => atMs >= sinceMs).map(({ item }) => ({ ...item })));
    if (datedItems.some(({ atMs }) => atMs < sinceMs))
      return {
        records,
        history: { pages, retainedHistoryExhausted: false, windowCutoffReached: true, sourceCursor: page.sourceCursor },
      };
    if (page.done)
      return { records, history: { pages, retainedHistoryExhausted: true, sourceCursor: page.sourceCursor } };
    if (page.historyCursor === null || JSON.stringify(page.historyCursor) === JSON.stringify(cursor))
      throw Object.assign(new Error("Metrics history cursor did not advance."), { code: "service_rejected" });
    cursor = page.historyCursor;
  }
}

export function renderDaemonMetrics(receipt: Awaited<ReturnType<typeof runDaemonMetrics>>): string {
  const { byCommand, note } = receipt.latency;
  const format = (label: string, timing: (typeof byCommand)[number]["durationMs"]) =>
    `  ${label}: n=${timing.sampleCount}, missing=${timing.missingCount}, P50=${timing.p50Ms ?? "unknown"}ms, P95=${timing.p95Ms ?? "unknown"}ms, max=${timing.maxMs ?? "unknown"}ms${timing.lowSample ? " (low sample)" : ""}`;
  return [
    `daemon metrics: ${receipt.repoId} ${receipt.window} [${receipt.since}, ${receipt.until}]`,
    `Completed requests=${receipt.requestCount}; await excluded from latency=${receipt.excludedAwaitRequests}`,
    `Observed ${receipt.coverage.firstObservedAt ?? "unknown"} to ${receipt.coverage.lastObservedAt ?? "unknown"}; span=${receipt.coverage.observedSpanMs}ms; continuity=unknown`,
    `Unobserved leading=${receipt.coverage.leadingUnobservedMs}ms, trailing=${receipt.coverage.trailingUnobservedMs}ms; silent intervals >1h=${receipt.coverage.silentIntervals.length}`,
    ...byCommand.flatMap((entry) => [
      `${entry.command} (${entry.method ?? "unknown method"})`,
      format("Duration", entry.durationMs),
      format("Service", entry.serviceMs),
      format("Dispatch delay", entry.dispatchDelayMs),
    ]),
    receipt.coverage.note,
    note,
  ].join("\n");
}
