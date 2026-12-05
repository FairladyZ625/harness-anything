import { performance } from "node:perf_hooks";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";

const connectionFailureCodes = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED"]);

export function isFleetRuntimeConnectionFailure(error: unknown): boolean {
  if (connectionFailureCodes.has(runtimeErrorCode(error) ?? "")) return true;
  return (
    error instanceof Error &&
    /Fleet response timeout|Fleet connection closed|Fleet stream ended mid-frame/u.test(error.message)
  );
}

/** This only gates the network attempt. Each caller keeps its own operation and error semantics. */
export function createFleetEdgeConnectionBackoff(
  onFailure: (error: unknown, delayMs: number) => void,
  now: () => number = () => performance.now(),
) {
  let outage: { error: unknown; retryAt: number; delayMs: number } | undefined;
  let inFlight: Promise<unknown> | undefined;
  return {
    run: async <T>(connect: () => Promise<T>): Promise<T> => {
      const previous = outage;
      if (previous && now() < previous.retryAt) throw previous.error;
      if (inFlight) return inFlight as Promise<T>;
      // Reserve the half-open attempt before calling the transport.
      if (previous) previous.retryAt = Infinity;
      const attempt = connect();
      inFlight = attempt;
      try {
        const result = await attempt;
        if (outage === previous) outage = undefined;
        return result;
      } catch (error) {
        if (outage === previous) {
          if (isFleetRuntimeConnectionFailure(error)) {
            const delayMs = Math.min(previous ? previous.delayMs * 2 : 2_000, 60_000);
            outage = { error, delayMs, retryAt: now() + delayMs };
            onFailure(error, delayMs);
          } else {
            outage = undefined;
          }
        }
        throw error;
      } finally {
        if (inFlight === attempt) inFlight = undefined;
      }
    },
    retryDelayMs: () => {
      if (!outage) return undefined;
      return Number.isFinite(outage.retryAt) ? Math.max(0, outage.retryAt - now()) : outage.delayMs;
    },
  };
}
