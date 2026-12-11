export class StressBlockedError extends Error {
  constructor(label, timeoutMs) {
    super(`${label} exceeded watchdog ${timeoutMs}ms`);
    this.name = "StressBlockedError";
    this.code = "stress_watchdog_timeout";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export async function withWatchdog(operation, { timeoutMs, label }) {
  const abort = new AbortController();
  let timeout;
  try {
    return await Promise.race([
      operation(abort.signal),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          abort.abort();
          reject(new StressBlockedError(label, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
