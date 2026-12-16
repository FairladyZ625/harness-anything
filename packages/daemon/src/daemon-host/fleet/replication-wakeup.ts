import { watch, existsSync, type FSWatcher } from "node:fs";
import path from "node:path";
import { consumeKnownError, resolveHarnessLayout } from "@harness-anything/kernel";
import { writerReplicationSequence } from "../repo-writer-protocol.ts";
import type { ReplicationPosition } from "@harness-anything/storage";

/** Shared reconcile for every idle stream of one repository. */
export const REPLICATION_RECONCILE_MS = 10_000;
/** One shared timer per repository when no ledger watch and no injected listener are armed. */
export const REPLICATION_DEGRADED_POLL_MS = 50;
/** Wake channel. The payload is only `{repoId, headRevision}` and never WAL or event JSON. */
export const REPLICATION_WAKE_CHANNEL = "harness_replication_wakeup";
export const REPLICATION_WAKE_MAX_BYTES = 512;

export interface ReplicationWakeHint {
  readonly repoId: string;
  readonly headRevision: number;
}

export interface ReplicationWakeStats {
  readonly sqlReads: number;
  readonly hintsPublished: number;
  readonly hintsCoalesced: number;
  readonly hintsDropped: number;
  readonly reconciles: number;
  readonly openStores: number;
}

export type ReplicationWakeReason = "advanced" | "keepalive" | "external";

interface WakeStore {
  replicationPosition(): ReplicationPosition;
  close(): void;
}

export interface ReplicationWakeHubOptions {
  readonly reconcileMs?: number;
  readonly degradedPollMs?: number;
  readonly schedule?: (run: () => void) => void;
  readonly startInterval?: (run: () => void, ms: number) => () => void;
  readonly watchLedger?: (
    rootDir: string,
    onChange: () => void,
    onError?: () => void,
  ) => { readonly armed: number; readonly close: () => void };
  readonly subscribe?: (onPayload: (payload: string) => void) => () => void;
}

interface Waiter {
  readonly repoId: string;
  readonly afterSequence: number;
  readonly relocated: () => boolean;
  readonly finish: (reason: ReplicationWakeReason) => void;
}

const emptyHead = (sequence = 0): ReplicationPosition => ({ history: "", sequence, revision: sequence });

function forget<K>(bag: { delete(key: K): boolean }, key: K): boolean {
  const drop = bag.delete.bind(bag);
  return drop(key);
}

export function encodeReplicationWakeHint(hint: ReplicationWakeHint): string | null {
  if (!validHint(hint)) return null;
  const encoded = JSON.stringify({ repoId: hint.repoId, headRevision: hint.headRevision });
  return Buffer.byteLength(encoded) <= REPLICATION_WAKE_MAX_BYTES ? encoded : null;
}

export function parseReplicationWakeHint(payload: string): ReplicationWakeHint | null {
  if (typeof payload !== "string" || Buffer.byteLength(payload) > REPLICATION_WAKE_MAX_BYTES) return null;
  const value = readJsonValue(payload);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, "repoId") || !Object.hasOwn(record, "headRevision"))
    return null;
  const hint = { repoId: record.repoId, headRevision: record.headRevision };
  return validHint(hint) ? hint : null;
}

function readJsonValue(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return { failed: true };
  }
}

function validHint(hint: { readonly repoId: unknown; readonly headRevision: unknown }): hint is ReplicationWakeHint {
  return (
    typeof hint.repoId === "string" &&
    hint.repoId.length > 0 &&
    typeof hint.headRevision === "number" &&
    Number.isSafeInteger(hint.headRevision) &&
    hint.headRevision >= 0
  );
}

export function watchLedgerFiles(
  rootDir: string,
  onChange: () => void,
  onError?: () => void,
  watchFn: typeof watch = watch,
): { readonly armed: number; readonly close: () => void } {
  const ledger = path.join(resolveHarnessLayout(rootDir).localRoot, "store", "generations", "3", "ledger.sqlite");
  const wal = `${ledger}-wal`;
  const directory = path.dirname(ledger);
  const watchers: FSWatcher[] = [];
  let walWatcher: FSWatcher | null = null;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    for (const watcher of watchers) watcher.close();
    watchers.length = 0;
    walWatcher?.close();
    walWatcher = null;
  };
  const armWal = (): void => {
    if (closed || walWatcher !== null || !existsSync(wal)) return;
    const watcher = watchFn(wal, (eventType) => {
      if (eventType === "rename") {
        watcher.close();
        if (walWatcher === watcher) walWatcher = null;
        if (existsSync(wal)) armWal();
      }
      onChange();
    });
    watcher.unref?.();
    watcher.on("error", () => {
      watcher.close();
      if (walWatcher === watcher) walWatcher = null;
    });
    walWatcher = watcher;
  };
  const attach = (target: string, onEvent: () => void): void => {
    const watcher = watchFn(target, () => onEvent());
    watcher.unref?.();
    watcher.on("error", () => {
      close();
      onError?.();
    });
    watchers.push(watcher);
  };
  if (!existsSync(directory)) return { armed: 0, close };
  try {
    attach(directory, () => {
      try {
        armWal();
      } catch (error) {
        consumeKnownError(error);
      }
      onChange();
    });
    if (existsSync(ledger)) attach(ledger, onChange);
    armWal();
  } catch {
    close();
    return { armed: 0, close };
  }
  return { armed: watchers.length + (walWatcher ? 1 : 0), close };
}

function defaultWatch(
  rootDir: string,
  onChange: () => void,
  onError?: () => void,
): { readonly armed: number; readonly close: () => void } {
  return watchLedgerFiles(rootDir, onChange, onError);
}

export function createReplicationWakeHub(options: ReplicationWakeHubOptions = {}) {
  const reconcileMs = options.reconcileMs ?? REPLICATION_RECONCILE_MS;
  const degradedPollMs = options.degradedPollMs ?? REPLICATION_DEGRADED_POLL_MS;
  const schedule = options.schedule ?? ((run: () => void) => queueMicrotask(run));
  const startInterval =
    options.startInterval ??
    ((run: () => void, ms: number) => {
      const timer = setInterval(run, ms);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  const watchLedger = options.watchLedger ?? defaultWatch;
  const stores = new Map<string, { readonly store: WakeStore; refs: number }>();
  const readers = new Map<string, () => ReplicationPosition>();
  const caches = new Map<string, ReplicationPosition>();
  const dirty = new Map<string, boolean>();
  const scheduled = new Set<string>();
  const dropNext = new Set<string>();
  const watches = new Map<string, { readonly close: () => void }>();
  const degraded = new Map<string, () => void>();
  const waiters = new Set<Waiter>();
  const freshThisTurn = new Set<string>();
  let freshClearArmed = false;
  let sqlReads = 0;
  let hintsPublished = 0;
  let hintsCoalesced = 0;
  let hintsDropped = 0;
  let reconciles = 0;
  let closed = false;
  const unsubscribe = options.subscribe?.((payload) => ingestPayload(payload)) ?? (() => undefined);
  const stopReconcile = startInterval(() => {
    if (closed) return;
    reconciles += 1;
    for (const repoId of readers.keys()) {
      dirty.set(repoId, true);
      tryReadThrough(repoId);
    }
  }, reconcileMs);

  function readThrough(repoId: string): ReplicationPosition {
    const read = readers.get(repoId);
    if (!read) return caches.get(repoId) ?? emptyHead();
    sqlReads += 1;
    const head = read();
    caches.set(repoId, head);
    dirty.set(repoId, false);
    wakeMatched(repoId);
    return head;
  }

  function tryReadThrough(repoId: string): ReplicationPosition {
    try {
      return readThrough(repoId);
    } catch (error) {
      consumeKnownError(error);
      return caches.get(repoId) ?? emptyHead();
    }
  }

  function wakeMatched(repoId: string): void {
    for (const waiter of waiters) {
      if (waiter.repoId !== repoId) continue;
      const head = caches.get(repoId);
      if (waiter.relocated() || (head !== undefined && head.sequence > waiter.afterSequence)) {
        forget(waiters, waiter);
        waiter.finish("advanced");
      }
    }
  }

  function scheduleFreshClear(): void {
    if (freshClearArmed) return;
    freshClearArmed = true;
    queueMicrotask(() => {
      freshThisTurn.clear();
      freshClearArmed = false;
    });
  }

  function ensureRead(repoId: string, force: boolean): void {
    const shared = caches.has(repoId) && !dirty.get(repoId) && freshThisTurn.has(repoId);
    if (shared) return;
    if (!force && caches.has(repoId) && !dirty.get(repoId)) return;
    readThrough(repoId);
    freshThisTurn.add(repoId);
    scheduleFreshClear();
  }

  function scheduleReread(repoId: string): boolean {
    if (closed) return false;
    dirty.set(repoId, true);
    if (scheduled.has(repoId)) return false;
    scheduled.add(repoId);
    schedule(() => {
      forget(scheduled, repoId);
      if (!closed && dirty.get(repoId)) tryReadThrough(repoId);
    });
    return true;
  }

  function startDegradedPoll(repoId: string): void {
    if (closed || degraded.has(repoId) || !stores.has(repoId)) return;
    if (options.subscribe || degradedPollMs <= 0) return;
    degraded.set(
      repoId,
      startInterval(() => scheduleReread(repoId), degradedPollMs),
    );
  }

  function arm(repoId: string, rootDir: string): void {
    if (watches.has(repoId) || degraded.has(repoId)) return;
    const onWatchError = (): void => {
      const current = watches.get(repoId);
      if (current) {
        current.close();
        forget(watches, repoId);
      }
      startDegradedPoll(repoId);
    };
    const armed = watchLedger(rootDir, () => scheduleReread(repoId), onWatchError);
    if (armed.armed > 0) {
      watches.set(repoId, armed);
      return;
    }
    armed.close();
    startDegradedPoll(repoId);
  }

  function disarm(repoId: string): void {
    watches.get(repoId)?.close();
    forget(watches, repoId);
    degraded.get(repoId)?.();
    forget(degraded, repoId);
  }

  function publishHint(hint: ReplicationWakeHint): void {
    if (closed || !validHint(hint)) {
      hintsDropped += 1;
      return;
    }
    if (forget(dropNext, hint.repoId)) {
      hintsDropped += 1;
      return;
    }
    hintsPublished += 1;
    if (!scheduleReread(hint.repoId)) hintsCoalesced += 1;
  }

  function ingestPayload(payload: string): void {
    const hint = parseReplicationWakeHint(payload);
    if (!hint) {
      hintsDropped += 1;
      return;
    }
    publishHint(hint);
  }

  function observeHead(repoId: string, read: () => ReplicationPosition): ReplicationPosition {
    readers.set(repoId, read);
    ensureRead(repoId, false);
    return caches.get(repoId) ?? emptyHead();
  }

  function waitForAdvance(input: {
    readonly repoId: string;
    readonly afterSequence: number;
    readonly force: boolean;
    readonly keepaliveMs: number;
    readonly waitSignal: AbortSignal;
    readonly registerExternalWake?: (wake: () => void) => () => void;
    readonly relocated: () => boolean;
  }): Promise<ReplicationWakeReason> {
    return new Promise((resolve) => {
      if (closed || input.waitSignal.aborted) {
        resolve("external");
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined = undefined;
      let unregister: (() => void) | undefined = undefined;
      const waiter: Waiter = {
        repoId: input.repoId,
        afterSequence: input.afterSequence,
        relocated: input.relocated,
        finish: (reason) => finish(reason),
      };
      const finish = (reason: ReplicationWakeReason): void => {
        if (settled) return;
        settled = true;
        forget(waiters, waiter);
        if (timer) clearTimeout(timer);
        const cleanup = unregister;
        unregister = undefined;
        cleanup?.();
        input.waitSignal.removeEventListener("abort", onAbort);
        resolve(reason);
      };
      const onAbort = (): void => finish("external");
      const advanced = (): boolean => {
        if (input.relocated()) return true;
        const head = caches.get(input.repoId);
        return head !== undefined && head.sequence > input.afterSequence;
      };
      ensureRead(input.repoId, input.force || !caches.has(input.repoId));
      if (advanced()) {
        resolve("advanced");
        return;
      }
      waiters.add(waiter);
      input.waitSignal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (dirty.get(input.repoId)) tryReadThrough(input.repoId);
        finish(advanced() ? "advanced" : "keepalive");
      }, input.keepaliveMs);
      timer.unref?.();
      const registeredUnregister = input.registerExternalWake?.(() => {
        dirty.set(input.repoId, true);
        tryReadThrough(input.repoId);
        finish(advanced() ? "advanced" : "external");
      });
      if (settled) {
        registeredUnregister?.();
      } else {
        unregister = registeredUnregister;
      }
    });
  }

  return {
    publishHint,
    ingestPayload,
    dropNextHint(repoId: string): void {
      dropNext.add(repoId);
    },
    bindReader(repoId: string, read: () => ReplicationPosition): void {
      readers.set(repoId, read);
    },
    observeHead,
    waitForAdvance,
    acquireStore<T extends WakeStore>(repoId: string, rootDir: string, open: () => T): T {
      const existing = stores.get(repoId);
      if (existing) {
        existing.refs += 1;
        return existing.store as T;
      }
      const store = open();
      stores.set(repoId, { store, refs: 1 });
      readers.set(repoId, () => store.replicationPosition());
      arm(repoId, rootDir);
      return store;
    },
    releaseStore(repoId: string): void {
      const slot = stores.get(repoId);
      if (!slot) return;
      slot.refs -= 1;
      if (slot.refs > 0) return;
      slot.store.close();
      forget(stores, repoId);
      forget(readers, repoId);
      forget(caches, repoId);
      forget(dirty, repoId);
      disarm(repoId);
    },
    peekStore(repoId: string): WakeStore | undefined {
      return stores.get(repoId)?.store;
    },
    stats(): ReplicationWakeStats {
      return {
        sqlReads,
        hintsPublished,
        hintsCoalesced,
        hintsDropped,
        reconciles,
        openStores: stores.size,
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      stopReconcile();
      unsubscribe();
      for (const repoId of [...watches.keys(), ...degraded.keys()]) disarm(repoId);
      for (const waiter of waiters) waiter.finish("external");
      waiters.clear();
      for (const slot of stores.values()) slot.store.close();
      stores.clear();
    },
  };
}

export type ReplicationWakeHub = ReturnType<typeof createReplicationWakeHub>;

export function createWriteReplicationSequence(
  readHead: (repoId: string) => Pick<ReplicationPosition, "revision" | "sequence">,
  hub: Pick<ReplicationWakeHub, "publishHint">,
) {
  return (repoId: string, receipt: unknown): number | null => {
    if (!receipt || typeof receipt !== "object" || !("outcome" in receipt) || receipt.outcome !== "applied")
      return null;
    const sequence = writerReplicationSequence in receipt ? receipt[writerReplicationSequence] : undefined;
    const head =
      typeof sequence === "number" &&
      Number.isSafeInteger(sequence) &&
      sequence > 0 &&
      "revision" in receipt &&
      typeof receipt.revision === "number"
        ? { revision: receipt.revision, sequence }
        : readHead(repoId);
    hub.publishHint({ repoId, headRevision: head.revision });
    return head.sequence;
  };
}
