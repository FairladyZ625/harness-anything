import { setTimeout as delay } from "node:timers/promises";

type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

/** Single exponential full-jitter backoff calculator shared by daemon retry and fallback paths. */
export function exponentialBackoffMs(options: {
  readonly attempt: number;
  readonly baseMs: number;
  readonly maxMs: number;
  readonly random?: number;
}): number {
  const ceiling = Math.min(Math.max(0, options.maxMs), Math.max(0, options.baseMs) * 2 ** Math.max(0, options.attempt));
  return ceiling <= 0 ? 0 : Math.floor((options.random ?? Math.random()) * ceiling) + 1;
}

/** The callers declare retryable outcomes and a bounded delay, and own the operation identity. */
export async function runDaemonRetry<T>(options: {
  readonly run: () => Promise<T>;
  readonly retryDelay: (settled: Attempt<T>, attempt: number) => number | null;
  readonly signal?: AbortSignal;
}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    const settled = await raceLifetime(options.run(), options.signal).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const next = options.retryDelay(settled, attempt);
    if (next === null) {
      if (settled.ok) return settled.value;
      throw settled.error;
    }
    try {
      await delay(next, undefined, options.signal ? { signal: options.signal } : {});
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      throw error;
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

const TRANSIENT_NETWORK_CODES = [
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ERR_TLS",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
] as const;

export function retryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function transientNetworkFailure(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor !== null && cursor !== undefined; depth += 1) {
    if (cursor instanceof TypeError && /fetch failed|network/iu.test(cursor.message)) return true;
    const code =
      typeof cursor === "object" && "code" in cursor ? (cursor as { readonly code?: unknown }).code : undefined;
    if (typeof code === "string" && TRANSIENT_NETWORK_CODES.some((token) => code.includes(token))) return true;
    cursor = typeof cursor === "object" && "cause" in cursor ? (cursor as { readonly cause?: unknown }).cause : null;
  }
  return false;
}

/** A request that ignores cancellation cannot extend its caller's lifetime. */
export function raceLifetime<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
