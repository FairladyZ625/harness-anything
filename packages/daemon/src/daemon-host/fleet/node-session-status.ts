import { existsSync, readFileSync } from "node:fs";
import { toAgentRuntimeInstanceView } from "../agent-entities.ts";
import type { FleetRuntimeInstanceSummary } from "./command-protocol.ts";
import { writeCenterDurableJson } from "./center-transport.ts";

export interface FleetNodeSessionFact {
  readonly nodeId: string;
  readonly buildCommit: string | null;
  readonly lastRepoId: string | null;
  /** Last time the transport observed a replication connection, never an ACK timestamp. */
  readonly lastOnlineAt: string | null;
  readonly lastFailure: { readonly code: string; readonly at: string; readonly message: string } | null;
  readonly runtimeInstances?: readonly FleetRuntimeInstanceSummary[];
}

export interface FleetNodeSessionStatus extends FleetNodeSessionFact {
  readonly connected: boolean;
}

const hostFleetRuntimeReaders = new WeakMap<object, Set<() => readonly FleetRuntimeInstanceSummary[]>>();

/** Read runtime instances reported by all active fleet centers attached to this host. */
export function readHostFleetRuntimeInstances(host: object): readonly FleetRuntimeInstanceSummary[] {
  const readers = hostFleetRuntimeReaders.get(host);
  if (!readers) return [];
  return [...readers].flatMap((read) => read());
}

function registerHostFleetRuntimeReader(
  host: object,
  reader: () => readonly FleetRuntimeInstanceSummary[],
): () => void {
  let readers = hostFleetRuntimeReaders.get(host);
  if (!readers) {
    readers = new Set();
    hostFleetRuntimeReaders.set(host, readers);
  }
  readers.add(reader);
  return () => {
    readers.delete(reader);
    if (readers.size === 0) hostFleetRuntimeReaders.delete(host);
  };
}

/** Center transport telemetry, independent of canonical events and replication ACKs.
 * One overwritten row per authenticated node; O(nodes) space and snapshot/write cost.
 * Live sockets are deliberately never persisted: reopening a center starts offline. */
export function createNodeSessionStatus(input: {
  readonly file: string;
  readonly now: () => string;
  readonly host?: object;
}) {
  const rows = new Map<string, FleetNodeSessionFact>(
      (existsSync(input.file) ? (JSON.parse(readFileSync(input.file, "utf8")) as FleetNodeSessionFact[]) : []).map(
        (row) => [row.nodeId, row],
      ),
    ),
    empty = (nodeId: string): FleetNodeSessionFact => ({
      nodeId,
      buildCommit: null,
      lastRepoId: null,
      lastOnlineAt: null,
      lastFailure: null,
    }),
    write = (nodeId: string, patch: Partial<FleetNodeSessionFact>): void => {
      rows.set(nodeId, { ...(rows.get(nodeId) ?? empty(nodeId)), ...patch });
      writeCenterDurableJson(input.file, [...rows.values()]);
    },
    runtimeInstances = (): readonly FleetRuntimeInstanceSummary[] =>
      [...rows.values()].flatMap((row) => row.runtimeInstances ?? []),
    unregister = input.host ? registerHostFleetRuntimeReader(input.host, runtimeInstances) : () => undefined;
  return {
    hello: (
      nodeId: string,
      buildCommit: string | null,
      reportedInstances?: readonly FleetRuntimeInstanceSummary[],
    ): void =>
      write(nodeId, {
        ...(buildCommit === null ? {} : { buildCommit }),
        ...(reportedInstances === undefined
          ? {}
          : { runtimeInstances: reportedInstances.map(toAgentRuntimeInstanceView) }),
      }),
    online(nodeId: string, repoId?: string): void {
      if (rows.has(nodeId))
        write(nodeId, { lastOnlineAt: input.now(), ...(repoId === undefined ? {} : { lastRepoId: repoId }) });
    },
    failure(nodeId: string, code: string, message: string): void {
      if (rows.has(nodeId)) write(nodeId, { lastFailure: { code, at: input.now(), message: message.slice(0, 4096) } });
    },
    removeNode(nodeId: string): void {
      rows.delete(nodeId);
      writeCenterDurableJson(input.file, [...rows.values()]);
    },
    runtimeInstances,
    close: unregister,
    snapshot(knownNodes: readonly string[], connectedNodes: ReadonlySet<string>): readonly FleetNodeSessionStatus[] {
      return [...new Set([...rows.keys(), ...knownNodes])].map((nodeId) => ({
        ...(rows.get(nodeId) ?? empty(nodeId)),
        connected: connectedNodes.has(nodeId),
      }));
    },
  };
}
