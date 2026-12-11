import { hash } from "node:crypto";
import type { FleetFrameV1 } from "./command-protocol.ts";
import type { FleetPeer, FleetPeerOptions } from "./peer.ts";

export type FleetPoolOptions = Omit<FleetPeerOptions, "repoId">;

export interface FleetConnectionPool {
  acquire(options: FleetPoolOptions): Promise<FleetPeer>;
  readonly handshakeCount: number;
  drainIdle(): void;
  close(): void;
}

export interface FleetConnectionPoolOptions {
  readonly idleTtlMs?: number;
  readonly maxIdlePerKey?: number;
}

const DEFAULT_IDLE_TTL_MS = 30_000;
const DEFAULT_MAX_IDLE_PER_KEY = 8;

interface PoolEntry {
  readonly peer: FleetPeer;
  refs: number;
  dead: boolean;
  active: number;
  chain: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

function poolKey(options: FleetPoolOptions): string {
  return JSON.stringify([
    options.nodeId,
    options.hostname ?? "",
    String(options.port),
    options.servername ?? "",
    options.spkiSha256 ?? "",
    options.spkiPinOnly === true,
    hash("sha256", options.ca),
    hash("sha256", options.credential),
    options.buildCommit,
    options.sessionCapabilities,
  ]);
}

function forget<K>(bag: { delete(key: K): boolean }, key: K): boolean {
  const drop = bag.delete.bind(bag);
  return drop(key);
}

function connectionDead(error: unknown): boolean {
  // Only a parsed remote error consumed a whole frame and kept the FIFO stream aligned.
  // Any other failure (AbortError, TimeoutError, socket error, etc.) may leave an orphaned
  // or late frame queued on the socket; evict and redial instead.
  return !(error instanceof Error && error.name === "FleetRemoteError");
}

/**
 * Post-hello TLS sessions for one center address. Frames on a session stay in FIFO order.
 * A session that already has a frame in flight is left alone: the next RPC opens another
 * handshake, so one hung call cannot stall the others. An idle session stays shared.
 * When that shared socket dies, a later RPC opens another handshake. The call that saw
 * the dead socket still fails, so a frame that might have landed is not sent twice.
 * `close` on a holder drops its ref and leaves that socket up for a later RPC.
 */
export function createFleetConnectionPool(
  connect: (options: FleetPoolOptions) => Promise<FleetPeer>,
  poolOptions: FleetConnectionPoolOptions = {},
): FleetConnectionPool {
  const idleTtlMs = poolOptions.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const maxIdlePerKey = poolOptions.maxIdlePerKey ?? DEFAULT_MAX_IDLE_PER_KEY;
  const sockets = new Map<string, PoolEntry[]>();
  const inflight = new Map<string, Promise<PoolEntry>>();
  let handshakeCount = 0;
  let closed = false;

  const clearIdleTimer = (entry: PoolEntry): void => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };

  const evict = (key: string, entry: PoolEntry): void => {
    if (entry.dead) return;
    entry.dead = true;
    clearIdleTimer(entry);
    const list = sockets.get(key);
    if (list) {
      const kept = list.filter((item) => item !== entry);
      if (kept.length === 0) forget(sockets, key);
      else sockets.set(key, kept);
    }
    entry.peer.close();
  };

  const markBusy = (entry: PoolEntry): void => {
    clearIdleTimer(entry);
    entry.peer.ref?.();
  };

  const markIdle = (key: string, entry: PoolEntry): void => {
    if (entry.dead || entry.active > 0) return;
    entry.peer.unref?.();
    const idleList = (sockets.get(key) ?? []).filter((item) => !item.dead && item.active === 0);
    let excess = idleList.length - maxIdlePerKey;
    if (excess > 0) {
      for (const candidate of idleList) {
        if (excess <= 0) break;
        if (candidate === entry) continue;
        evict(key, candidate);
        excess -= 1;
      }
      if (excess > 0) {
        evict(key, entry);
        return;
      }
    }
    if (entry.dead || idleTtlMs <= 0 || entry.idleTimer !== undefined) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (!entry.dead && entry.active === 0) evict(key, entry);
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  };

  const pickIdle = (key: string): PoolEntry | undefined =>
    (sockets.get(key) ?? []).find((entry) => !entry.dead && entry.active === 0);

  const dialEntry = (key: string, options: FleetPoolOptions): Promise<PoolEntry> => {
    if (closed) return Promise.reject(new Error("Fleet connection pool is closed"));
    const idle = pickIdle(key);
    if (idle) return Promise.resolve(idle);
    let pending = inflight.get(key);
    if (!pending) {
      handshakeCount += 1;
      const { readAccessToken, onFrame, signal, ...handshakeOptions } = options;
      void readAccessToken;
      void onFrame;
      void signal;
      pending = connect(handshakeOptions).then((peer) => {
        if (closed) {
          peer.close();
          throw new Error("Fleet connection pool is closed");
        }
        const created: PoolEntry = {
          peer,
          refs: 0,
          dead: false,
          active: 0,
          chain: Promise.resolve(),
          idleTimer: undefined,
        };
        const list = sockets.get(key);
        if (list) list.push(created);
        else sockets.set(key, [created]);
        markIdle(key, created);
        return created;
      });
      inflight.set(key, pending);
      void pending.then(
        () => {
          if (inflight.get(key) === pending) forget(inflight, key);
        },
        () => {
          if (inflight.get(key) === pending) forget(inflight, key);
        },
      );
    }
    return pending.then((created) => {
      if (created.dead || closed || created.active > 0) return dialEntry(key, options);
      return created;
    });
  };

  const facade = (key: string, entry: PoolEntry, options: FleetPoolOptions): FleetPeer => {
    let spent = false;
    let bound = entry;
    const runSerial = <T>(operation: (held: PoolEntry) => Promise<T>): Promise<T> => {
      if (bound.dead) return followLive(operation);
      const current = bound;
      current.active += 1;
      markBusy(current);
      const invoke = (): Promise<T> => (current.dead ? followLive(operation) : operation(current));
      const result = current.chain.then(invoke, invoke).finally(() => {
        current.active -= 1;
        if (current.active === 0 && !current.dead) markIdle(key, current);
      });
      current.chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };
    const followLive = <T>(operation: (held: PoolEntry) => Promise<T>): Promise<T> =>
      dialEntry(key, options).then((fresh) => {
        if (fresh !== bound) {
          bound.refs = Math.max(0, bound.refs - 1);
          fresh.refs += 1;
          bound = fresh;
        }
        return runSerial(operation);
      });
    const guard = async <T>(held: PoolEntry, operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (connectionDead(error)) evict(key, held);
        throw error;
      }
    };
    return {
      ...entry.peer,
      messageId: () => bound.peer.messageId(),
      send: (frame, signal, rejectedAccessToken) =>
        runSerial((held) => guard(held, () => held.peer.send(frame, signal, rejectedAccessToken, options))),
      next: (responseTimeoutMs, signal) =>
        runSerial((held) => guard(held, () => held.peer.next(responseTimeoutMs, signal ?? options.signal, options))),
      // The shared socket keeps the first handshake's wait. This holder's own
      // wait has to win, or a later write inherits a short read wait.
      request: (frame: FleetFrameV1, responseTimeoutMs?: number | null) =>
        runSerial((held) =>
          guard(held, () =>
            held.peer.request(
              frame,
              responseTimeoutMs === undefined ? (options.timeoutMs ?? 5_000) : responseTimeoutMs,
              options,
            ),
          ),
        ),
      close: () => {
        if (spent) return;
        spent = true;
        bound.refs = Math.max(0, bound.refs - 1);
      },
    };
  };

  return {
    get handshakeCount() {
      return handshakeCount;
    },
    async acquire(options: FleetPoolOptions): Promise<FleetPeer> {
      const key = poolKey(options);
      const entry = await dialEntry(key, options);
      entry.refs += 1;
      return facade(key, entry, options);
    },
    drainIdle(): void {
      for (const [key, list] of [...sockets.entries()]) {
        for (const entry of [...list]) {
          if (!entry.dead && entry.active === 0) evict(key, entry);
        }
      }
    },
    close(): void {
      closed = true;
      for (const list of sockets.values()) {
        for (const entry of list) {
          entry.dead = true;
          clearIdleTimer(entry);
          entry.peer.close();
        }
      }
      sockets.clear();
    },
  };
}
