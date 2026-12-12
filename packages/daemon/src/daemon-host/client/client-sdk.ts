export interface DaemonEventCursor {
  readonly repoId: string;
  readonly generation: number;
  readonly workspaceRevision: number;
  readonly eventSequence: number;
}

export interface DaemonEventSnapshot<TEvent> {
  readonly cursor: DaemonEventCursor;
  readonly snapshotHighWatermark: number;
  readonly events: readonly TEvent[];
}

export type DaemonEventResumeResult<TEvent> =
  | { readonly kind: "replay"; readonly events: readonly TEvent[]; readonly cursor: DaemonEventCursor }
  | {
      readonly kind: "resync";
      readonly reason: "repository_changed" | "generation_changed" | "gap_unavailable";
    };

export type DaemonEventGapReplayResult =
  | { readonly kind: "replay"; readonly cursor: DaemonEventCursor }
  | {
      readonly kind: "resync";
      readonly reason: "repository_changed" | "generation_changed" | "gap_unavailable";
    };

export interface DaemonEventReadPage<TEvent extends { readonly workspaceRevision: number }> {
  readonly cursor: DaemonEventCursor;
  readonly snapshotHighWatermark: number;
  readonly events: readonly TEvent[];
  readonly hasMore: boolean;
}

export type DaemonEventPageReader<TEvent extends { readonly workspaceRevision: number }> = (
  afterRevision: number,
  limit: number,
) => Promise<DaemonEventReadPage<TEvent>>;

export type DaemonEventFollowResult =
  | { readonly kind: "stopped"; readonly cursor: DaemonEventCursor }
  | { readonly kind: "resync"; readonly reason: "repository_changed" | "generation_changed" | "gap_unavailable" };

const firstIndex = 1;

export function daemonReconnectDelayMs(attempt: number): number {
  if (!Number.isSafeInteger(attempt) || attempt < firstIndex)
    throw new RangeError("attempt must be a positive safe integer");
  return Math.min(100 * 2 ** Math.min(attempt - 1, 10), 5_000);
}

export function waitForDaemonReconnect(attempt: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, daemonReconnectDelayMs(attempt));
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function resumeDaemonEvents<TEvent extends { readonly cursor: DaemonEventCursor }>(
  previous: DaemonEventCursor,
  snapshot: DaemonEventSnapshot<TEvent>,
): DaemonEventResumeResult<TEvent> {
  if (previous.repoId !== snapshot.cursor.repoId) return { kind: "resync", reason: "repository_changed" };
  if (previous.generation !== snapshot.cursor.generation) return { kind: "resync", reason: "generation_changed" };
  let cursor = previous;
  const events: TEvent[] = [];
  for (const event of snapshot.events) {
    const next = event.cursor;
    if (next.repoId !== previous.repoId || next.generation !== previous.generation)
      return { kind: "resync", reason: next.repoId !== previous.repoId ? "repository_changed" : "generation_changed" };
    if (next.eventSequence <= cursor.eventSequence) continue;
    if (
      next.eventSequence !== cursor.eventSequence + 1 ||
      next.workspaceRevision < cursor.workspaceRevision ||
      next.workspaceRevision > snapshot.snapshotHighWatermark
    )
      return { kind: "resync", reason: "gap_unavailable" };
    events.push(event);
    cursor = next;
  }
  if (cursor.eventSequence !== snapshot.snapshotHighWatermark) return { kind: "resync", reason: "gap_unavailable" };
  return { kind: "replay", events, cursor };
}

export async function replayDaemonEventGap<TEvent extends { readonly workspaceRevision: number }>(input: {
  readonly cursor: DaemonEventCursor;
  readonly readPage: DaemonEventPageReader<TEvent>;
  readonly pageSize: number;
  readonly onEvent: (event: TEvent, cursor: DaemonEventCursor) => void | Promise<void>;
}): Promise<DaemonEventGapReplayResult> {
  if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1)
    throw new RangeError("pageSize must be a positive safe integer");
  let cursor = input.cursor,
    highWatermark: number | undefined;
  for (;;) {
    const page = await input.readPage(cursor.workspaceRevision, input.pageSize);
    if (page.cursor.repoId !== input.cursor.repoId) return { kind: "resync", reason: "repository_changed" };
    if (page.cursor.generation !== input.cursor.generation) return { kind: "resync", reason: "generation_changed" };
    if (!Number.isSafeInteger(page.snapshotHighWatermark) || page.snapshotHighWatermark < 0)
      return { kind: "resync", reason: "gap_unavailable" };
    highWatermark ??= page.snapshotHighWatermark;
    if (highWatermark < cursor.eventSequence) return { kind: "resync", reason: "gap_unavailable" };
    let advanced = false;
    for (const event of page.events) {
      const revision = event.workspaceRevision;
      if (!Number.isSafeInteger(revision) || revision < 0) return { kind: "resync", reason: "gap_unavailable" };
      if (revision <= cursor.eventSequence) continue;
      if (revision > highWatermark) break;
      if (revision !== cursor.eventSequence + 1) return { kind: "resync", reason: "gap_unavailable" };
      cursor = { ...cursor, workspaceRevision: revision, eventSequence: revision };
      advanced = true;
      await input.onEvent(event, cursor);
    }
    if (cursor.eventSequence === highWatermark) return { kind: "replay", cursor };
    if (!advanced || !page.hasMore) return { kind: "resync", reason: "gap_unavailable" };
  }
}

export interface DaemonEventClient {
  request(
    method: "repo.events.read",
    params: {
      repo: { repoId: string };
      payload: {
        afterRevision: number;
        limit: number;
        waitMs: number;
        cursor: { repoId: string; generation: number; workspaceRevision: number; eventSequence: number };
      };
    },
    timeout: number,
  ): Promise<unknown>;
  close(): void;
}

export interface DaemonReceipt {
  readonly evidence: string;
  readonly data?: { readonly schema: "receipt-data/v1" } & (
    | { readonly format: "json"; readonly value: Readonly<Record<string, unknown>> }
    | { readonly format: "text"; readonly value: string }
  );
}

class DaemonEventClientError extends Error {
  readonly code: string | undefined;
  constructor(code: string | undefined) {
    super(code ?? "daemon_error");
    this.code = code;
  }
}

export async function followDaemonEvents<TEvent extends { readonly workspaceRevision: number }>(input: {
  readonly cursor: DaemonEventCursor;
  readonly signal: AbortSignal;
  readonly connect: () => Promise<DaemonEventClient>;
  readonly pageSize?: number;
  readonly onEvent: (event: TEvent, cursor: DaemonEventCursor) => void | Promise<void>;
}): Promise<DaemonEventFollowResult> {
  let cursor = input.cursor,
    retries = 0;
  const signal = input.signal;
  while (!signal.aborted) {
    let client: DaemonEventClient | undefined,
      live = false,
      delivering = false;
    const close = () => {
      client?.close();
      client = undefined;
    };
    const runSession = async (): Promise<DaemonEventFollowResult | undefined> => {
      try {
        client = await input.connect();
        signal.addEventListener("abort", close, { once: true });
        while (!signal.aborted) {
          const result = await replayDaemonEventGap<TEvent>({
            cursor,
            pageSize: input.pageSize ?? 64,
            readPage: async (afterRevision, limit) => {
              signal.throwIfAborted();
              const response = (await client!.request(
                "repo.events.read",
                {
                  repo: { repoId: cursor.repoId },
                  payload: { afterRevision, limit, waitMs: live ? 25000 : 0, cursor: { ...cursor } },
                },
                30000,
              )) as DaemonEventReadPage<TEvent> & { ok: boolean; code?: string };
              if (!response.ok) throw new DaemonEventClientError(response.code);
              if (!response.cursor || !Array.isArray(response.events)) throw new Error("Missing cursor page");
              live = false;
              retries = 0;
              return response;
            },
            onEvent: async (event, next) => {
              signal.throwIfAborted();
              delivering = true;
              await input.onEvent(event, next);
              cursor = next;
              delivering = false;
            },
          });
          if (result.kind === "resync") return result;
          live = true;
        }
        return undefined;
      } finally {
        signal.removeEventListener("abort", close);
        close();
      }
    };
    const outcome = await runSession().then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (outcome.ok) {
      if (outcome.result !== undefined) return outcome.result;
    } else {
      const error = outcome.error;
      if (delivering) throw error;
      if (signal.aborted) break;
      if ((error as { name?: string })?.name === "AbortError") break;
      const code = (error as { code?: string })?.code;
      if (code === "generation_changed" || code === "repository_changed") return { kind: "resync", reason: code };
      if (code === "invalid_cursor" || code === "stream_resync_required")
        return { kind: "resync", reason: "gap_unavailable" };
      if (
        !code ||
        ![
          "daemon_closed",
          "daemon_unavailable",
          "daemon_response_timeout",
          "ECONNREFUSED",
          "ECONNRESET",
          "ENOENT",
          "EPIPE",
          "ETIMEDOUT",
        ].includes(code)
      )
        throw error;
    }
    await waitForDaemonReconnect(++retries, signal);
  }
  return { kind: "stopped", cursor };
}
