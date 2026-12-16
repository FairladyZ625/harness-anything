import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDurableTempFilePath, removeFileDurably } from "@harness-anything/storage";
import { toAgentRuntimeInstanceView } from "../agent-entities.ts";
import type { FleetRuntimeInstanceSummary } from "./command-protocol.ts";
import { writeCenterDurableJsonAsync } from "./center-transport.ts";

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
  readonly writeDurable?: (file: string, value: readonly FleetNodeSessionFact[]) => Promise<void>;
}) {
  const sessionDir = path.dirname(input.file);
  const tempPrefix = `${path.basename(input.file)}.`;
  if (existsSync(sessionDir)) {
    for (const entry of readdirSync(sessionDir)) {
      if (entry.startsWith(tempPrefix) && isDurableTempFilePath(entry))
        removeFileDurably(path.join(sessionDir, entry), undefined, false);
    }
  }
  const rows = new Map<string, FleetNodeSessionFact>(
      (existsSync(input.file) ? (JSON.parse(readFileSync(input.file, "utf8")) as FleetNodeSessionFact[]) : []).map(
        (row) => [row.nodeId, row],
      ),
    ),
    writeDurable = input.writeDurable ?? writeCenterDurableJsonAsync,
    empty = (nodeId: string): FleetNodeSessionFact => ({
      nodeId,
      buildCommit: null,
      lastRepoId: null,
      lastOnlineAt: null,
      lastFailure: null,
    });
  let revision = 0;
  let settledRevision = 0;
  let pumping = false;
  let idle: Promise<void> = Promise.resolve();
  let wakeIdle: (() => void) | undefined;
  const markBusy = (): void => {
    if (wakeIdle) return;
    idle = new Promise((resolve) => {
      wakeIdle = resolve;
    });
  };
  const markIdle = (): void => {
    const wake = wakeIdle;
    wakeIdle = undefined;
    wake?.();
  };
  const startDurableWrite = (
    snapshot: readonly FleetNodeSessionFact[],
  ): { readonly promise: Promise<void> } | { readonly failed: true } => {
    try {
      return { promise: Promise.resolve(writeDurable(input.file, snapshot)) };
    } catch {
      // The next hello schedules another flush. A full disk must not wedge the session table.
      return { failed: true };
    }
  };
  // A second hello during an in-flight write must not chain the next flush onto the
  // promise that is still waiting for that write: the callback would wait on itself.
  const writeSnapshot = (): void => {
    const ticket = revision;
    const snapshot = [...rows.values()];
    const started = startDurableWrite(snapshot);
    const promise = "promise" in started ? started.promise : Promise.resolve();
    void promise
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (revision !== ticket) {
          writeSnapshot();
          return;
        }
        settledRevision = ticket;
        pumping = false;
        if (revision !== settledRevision) {
          pumping = true;
          writeSnapshot();
          return;
        }
        markIdle();
      });
  };
  const queueFlush = (): void => {
    revision += 1;
    if (pumping) return;
    pumping = true;
    markBusy();
    queueMicrotask(writeSnapshot);
  };
  const flush = (): Promise<void> => idle;
  const write = (nodeId: string, patch: Partial<FleetNodeSessionFact>): void => {
    rows.set(nodeId, { ...(rows.get(nodeId) ?? empty(nodeId)), ...patch });
    queueFlush();
  };
  const runtimeInstances = (): readonly FleetRuntimeInstanceSummary[] =>
    [...rows.values()].flatMap((row) => row.runtimeInstances ?? []);
  const unregister = input.host ? registerHostFleetRuntimeReader(input.host, runtimeInstances) : () => undefined;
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
      queueFlush();
    },
    runtimeInstances,
    flush,
    close: unregister,
    snapshot(knownNodes: readonly string[], connectedNodes: ReadonlySet<string>): readonly FleetNodeSessionStatus[] {
      return [...new Set([...rows.keys(), ...knownNodes])].map((nodeId) => ({
        ...(rows.get(nodeId) ?? empty(nodeId)),
        connected: connectedNodes.has(nodeId),
      }));
    },
  };
}
