/**
 * Poisoned-reader classification for synchronous PostgreSQL task query workers.
 * A timed-out or exited PostgreSQL query worker sets `closed` permanently; callers must drop that handle.
 */
const POISONED_READER_CODES = new Set([
  "pg_query_worker_timeout",
  "pg_query_worker_exited",
  "pg_query_worker_protocol_error",
]);

export function isPoisonedReaderError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (("code" in error && typeof error.code === "string" && POISONED_READER_CODES.has(error.code)) ||
      error.message.includes("PostgreSQL task query reader is closed"))
  );
}

export function readerIsClosed(reader: object | null): boolean {
  if (reader === null) return false;
  const isClosed = (reader as { readonly isClosed?: unknown }).isClosed;
  return typeof isClosed === "function" && isClosed.call(reader) === true;
}

export function closeReaderQuietly(reader: { readonly close?: () => unknown } | null): {
  readonly closed: boolean;
  readonly error?: unknown;
} {
  if (reader === null) return { closed: true };
  const close = reader.close;
  if (typeof close !== "function") return { closed: true };
  return releaseReaderQuietly(() => close.call(reader));
}

/** Close or drain a retired handle. A secondary close failure must not replace the read error that caused it. */
export function releaseReaderQuietly(release: () => unknown): {
  readonly closed: boolean;
  readonly error?: unknown;
} {
  try {
    const pending = release();
    if (isPromise(pending)) {
      void pending.then(
        () => undefined,
        (error: unknown) => error,
      );
    }
    return { closed: true };
  } catch (error) {
    return { closed: false, error };
  }
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}
