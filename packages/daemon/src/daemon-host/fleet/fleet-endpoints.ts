import type { FleetEdgeConfig, FleetEdgeEndpoint } from "../client/fleet-edge-config.ts";

export const FLEET_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function fleetTransportErrorCode(error: unknown): string | null {
  const code =
    typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && FLEET_TRANSPORT_ERROR_CODES.has(code) ? code : null;
}

export function isFleetTransportError(error: unknown): boolean {
  return fleetTransportErrorCode(error) !== null;
}

/** The legacy host/port pair remains the preferred endpoint when no priority is supplied. */
export function fleetConfigEndpoints(
  config: Pick<FleetEdgeConfig, "host" | "port" | "servername" | "endpoints">,
): readonly FleetEdgeEndpoint[] {
  const primary: FleetEdgeEndpoint = {
    host: config.host,
    port: config.port,
    ...(config.servername ? { servername: config.servername } : {}),
    priority: 0,
  };
  const candidates = [primary, ...(config.endpoints ?? [])];
  const seen = new Set<string>();
  return candidates
    .filter((endpoint) => {
      const key = `${endpoint.host}\u0000${endpoint.port}\u0000${endpoint.servername ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((left, right) => left.priority - right.priority);
}

/** Mutable per-operation health state. It rotates only after a transport failure. */
export class FleetEndpointSelector {
  readonly endpoints: readonly FleetEdgeEndpoint[];
  private index = 0;
  private fallbackSuccesses = 0;
  constructor(endpoints: readonly FleetEdgeEndpoint[]) {
    if (endpoints.length === 0) throw new Error("Fleet endpoint selection requires at least one endpoint.");
    this.endpoints = [...endpoints].sort((left, right) => left.priority - right.priority);
  }
  current(): FleetEdgeEndpoint {
    if (this.index !== 0 && this.fallbackSuccesses >= this.endpoints.length) {
      this.index = 0;
      this.fallbackSuccesses = 0;
    }
    return this.endpoints[this.index]!;
  }
  reportFailure(error: unknown): void {
    if (!isFleetTransportError(error) || this.endpoints.length < 2) return;
    this.fallbackSuccesses = 0;
    const next = this.index + 1;
    if (next < this.endpoints.length) this.index = next;
    else if (this.index === 0) this.index = 1;
  }
  reportSuccess(): void {
    if (this.index !== 0) this.fallbackSuccesses += 1;
  }
}
