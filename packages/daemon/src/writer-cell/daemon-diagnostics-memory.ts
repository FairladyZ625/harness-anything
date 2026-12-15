import { randomUUID } from "node:crypto";
import { BroadcastChannel, getEnvironmentData, setEnvironmentData, threadId, type Worker } from "node:worker_threads";

const workerRoles = new WeakMap<Worker, string>(),
  workerRoleSync = new WeakMap<Worker, (role: string) => void>();

const KNOWN_WORKER_ROLES = new Set([
  "diagnostics",
  "stack-collector",
  "workspace-monitor",
  "repo-reader",
  "repo-writer",
  "repo-orchestration",
  "fleet-mirror-mat",
  "replica-install",
  "replica-obj-gc",
  "replica-reader",
  "fleet-basebackup",
  "fleet-claims",
  "pg-query-host",
  "schedule-backup",
  "nested-memory",
]);
const CUSTOM_ROLE_CAP = 32;

/** Map raw worker labels/threadNames into a bounded canonical role name. */
function normalizeWorkerRole(rawRole: string | null | undefined): string {
  const trimmed = rawRole?.trim() ?? "";
  if (!trimmed || trimmed === "worker" || trimmed === "WorkerThread") return "unknown";
  if (/^repo-orchestration(?:-\d+)?$/u.test(trimmed)) return "repo-orchestration";
  return trimmed;
}

/** Role metadata works throughout Node 24, before Worker.threadName was introduced. */
export function labelWorkerMemory(worker: Worker, role: string): Worker {
  workerRoles.set(worker, role);
  workerRoleSync.get(worker)?.(role);
  return worker;
}

const channelKey = "harness-daemon-memory-ledger";
type Heap = { heapTotal: number; heapUsed: number; external: number };
type Isolate = {
  threadId: number;
  role: string;
  sampledAt: number | null;
  heap: Heap | null;
  sampleError: string | null;
};
type RoleChurnDelta = { spawnCount: number; exitCount: number };
type WorkerRoleChurn = { spawnCount: number; exitCount: number; activeCount: number };
type WorkerChurnSnapshot = {
  spawnCount: number;
  exitCount: number;
  activeCount: number;
  byRole: Record<string, WorkerRoleChurn>;
};
type Inventory = { parent: number; isolates: Isolate[]; churnDelta?: Record<string, RoleChurnDelta> };

/** Keep churn tracking O(fixed roles) by folding overflow dynamic names into 'other'. */
function churnRoleKey(byRole: ReadonlyMap<string, unknown>, rawRole: string | null | undefined): string {
  const normalized = normalizeWorkerRole(rawRole);
  if (byRole.has(normalized) || KNOWN_WORKER_ROLES.has(normalized) || byRole.size < CUSTOM_ROLE_CAP) {
    return normalized;
  }
  return "other";
}

/** Return or initialize the bounded per-role churn bucket for a worker role. */
function churnBucketFor<T extends RoleChurnDelta>(
  byRole: Map<string, T>,
  rawRole: string | null | undefined,
  init: () => T,
): T {
  const key = churnRoleKey(byRole, rawRole);
  let entry = byRole.get(key);
  if (!entry) {
    entry = init();
    byRole.set(key, entry);
  }
  return entry;
}

let activeLedgerChannel: string | null = null;

/** Observe children where they are created, including workers created inside writer/diagnostics isolates.
 * getHeapStatistics schedules a V8 sample on that isolate; a stalled worker stays explicitly unsampled
 * or stale. No wait for it can block the main heartbeat or the independent diagnostic socket.
 */
export function observeWorkerMemory(channelName = getEnvironmentData(channelKey) as string | undefined) {
  const isLedgerRoot = channelName !== undefined && channelName === activeLedgerChannel,
    children = new Map<Worker, Isolate>(),
    sampling = new Set<Worker>(),
    inventories = new Map<number, Isolate[]>(),
    churnByRole = new Map<string, RoleChurnDelta>();
  let channel: BroadcastChannel | null = null,
    hasRemoteObserver = false,
    closed = false,
    totalSpawns = 0,
    totalExits = 0;
  const recordRoleDelta = (rawRole: string | null | undefined, spawnDelta: number, exitDelta: number): void => {
    const entry = churnBucketFor(churnByRole, rawRole, () => ({ spawnCount: 0, exitCount: 0 }));
    if (isLedgerRoot) {
      entry.spawnCount = Math.max(0, entry.spawnCount + spawnDelta);
      entry.exitCount = Math.max(0, entry.exitCount + exitDelta);
      totalSpawns = Math.max(0, totalSpawns + spawnDelta);
      totalExits = Math.max(0, totalExits + exitDelta);
    } else {
      entry.spawnCount += spawnDelta;
      entry.exitCount += exitDelta;
      totalSpawns += spawnDelta;
      totalExits += exitDelta;
    }
  };
  const attachChannel = (): void => {
    if (channel || !channelName || closed) return;
    channel = new BroadcastChannel(channelName);
    channel.onmessage = ({ data }: { data: Inventory | "sample" }) => {
      if (closed) return;
      if (data === "sample") {
        if (!isLedgerRoot) refresh();
        return;
      }
      // Only the ledger root aggregates peer inventories and churn deltas; non-root workers
      // only report their own direct children and must never retain or re-broadcast peer deltas.
      if (!isLedgerRoot) return;
      hasRemoteObserver = true;
      inventories.set(data.parent, data.isolates);
      if (data.churnDelta) {
        for (const [role, delta] of Object.entries(data.churnDelta)) {
          recordRoleDelta(role, delta.spawnCount, delta.exitCount);
        }
      }
    };
    channel.unref();
  };
  const sendInventory = (): void => {
    if (closed) return;
    for (const [worker, row] of children) row.role = workerRoles.get(worker) ?? row.role;
    const inventory: Inventory = {
      parent: threadId,
      isolates: [...children.values()],
      ...(!isLedgerRoot && churnByRole.size > 0 ? { churnDelta: Object.fromEntries(churnByRole) } : {}),
    };
    inventories.set(threadId, inventory.isolates);
    // Only non-root workers with spawned descendants report inventories over BroadcastChannel;
    // the ledger root already tracks direct workers in-process and avoids waking idle workers
    // (which otherwise triggers Node's lazy BroadcastChannel MessageEvent / undici load).
    if (!isLedgerRoot && channel) {
      channel.postMessage(inventory);
      churnByRole.clear();
      totalSpawns = 0;
      totalExits = 0;
    }
  };
  const refresh = (): void => {
    if (closed) return;
    sendInventory();
    for (const [worker, row] of children) {
      if (sampling.has(worker)) continue;
      sampling.add(worker);
      void worker
        .getHeapStatistics()
        .then(
          (heap) => {
            if (closed || !children.has(worker)) return;
            row.heap = {
              heapTotal: heap.total_heap_size,
              heapUsed: heap.used_heap_size,
              external: heap.external_memory,
            };
            row.sampledAt = Date.now();
            row.sampleError = null;
            sendInventory();
          },
          (error: unknown) => {
            if (closed || !children.has(worker)) return;
            row.sampleError = error instanceof Error ? error.message : String(error);
            sendInventory();
          },
        )
        .finally(() => sampling.delete(worker))
        .catch((error: unknown) => console.error("[worker-memory-sample]", error));
    }
  };
  const created = (worker: Worker): void => {
    if (closed) return;
    if (!isLedgerRoot) attachChannel();
    let churnRole = normalizeWorkerRole(workerRoles.get(worker) ?? worker.threadName),
      exited = false;
    recordRoleDelta(churnRole, 1, 0);
    const row: Isolate = {
      threadId: worker.threadId,
      role: workerRoles.get(worker) ?? worker.threadName ?? "worker",
      sampledAt: null,
      heap: null,
      sampleError: null,
    };
    children.set(worker, row);
    workerRoleSync.set(worker, (nextRawRole: string) => {
      if (closed || exited) return;
      row.role = nextRawRole;
      const nextRole = normalizeWorkerRole(nextRawRole);
      if (nextRole === churnRole) return;
      recordRoleDelta(churnRole, -1, 0);
      recordRoleDelta(nextRole, 1, 0);
      churnRole = nextRole;
      sendInventory();
    });
    worker.once("exit", () => {
      if (closed) return;
      exited = true;
      recordRoleDelta(churnRole, 0, 1);
      children.delete(worker);
      sampling.delete(worker);
      sendInventory();
    });
    refresh();
  };
  if (channelName) {
    if (isLedgerRoot) attachChannel();
    process.on("worker", created);
  }
  return {
    sample: () => {
      if (closed) return;
      if (hasRemoteObserver) channel?.postMessage("sample");
      refresh();
    },
    churnSnapshot: (): WorkerChurnSnapshot => {
      const byRole: Record<string, WorkerRoleChurn> = {};
      const activeByRole = new Map<string, number>();
      const visited = new Set<number>([threadId]),
        parents = [threadId];
      for (let index = 0; index < parents.length; index++) {
        for (const row of inventories.get(parents[index]!) ?? []) {
          if (visited.has(row.threadId)) continue;
          visited.add(row.threadId);
          parents.push(row.threadId);
          const key = churnRoleKey(churnByRole, row.role);
          activeByRole.set(key, (activeByRole.get(key) ?? 0) + 1);
        }
      }
      let activeCount = 0;
      for (const [role, counts] of churnByRole) {
        const active = activeByRole.get(role) ?? 0;
        if (counts.spawnCount === 0 && counts.exitCount === 0 && active === 0) continue;
        activeCount += active;
        byRole[role] = { spawnCount: counts.spawnCount, exitCount: counts.exitCount, activeCount: active };
      }
      for (const [role, active] of activeByRole) {
        if (!byRole[role] && active > 0) {
          activeCount += active;
          byRole[role] = { spawnCount: active, exitCount: 0, activeCount: active };
        }
      }
      return { spawnCount: totalSpawns, exitCount: totalExits, activeCount, byRole };
    },
    snapshot: (main: NodeJS.MemoryUsage) => {
      const isolates: Isolate[] = [],
        visited = new Set<number>([threadId]),
        parents = [threadId];
      // Only reachable live children count: a retiring parent removes its complete subtree.
      for (let index = 0; index < parents.length; index++) {
        for (const row of inventories.get(parents[index]!) ?? []) {
          if (visited.has(row.threadId)) continue;
          visited.add(row.threadId);
          parents.push(row.threadId);
          isolates.push(row);
        }
      }
      for (const parent of inventories.keys()) if (!visited.has(parent)) inventories.delete(parent);
      const total: Heap = { heapTotal: 0, heapUsed: 0, external: 0 },
        byRole = new Map<string, { active: number; sampled: number } & Heap>();
      for (const row of isolates) {
        let role = byRole.get(row.role);
        if (!role) {
          role = { active: 0, sampled: 0, heapTotal: 0, heapUsed: 0, external: 0 };
          byRole.set(row.role, role);
        }
        role.active++;
        if (!row.heap) continue;
        role.sampled++;
        for (const key of ["heapTotal", "heapUsed", "external"] as const) {
          total[key] += row.heap[key];
          role[key] += row.heap[key];
        }
      }
      return {
        rss: main.rss,
        mainThread: {
          heapTotal: main.heapTotal,
          heapUsed: main.heapUsed,
          external: main.external,
          arrayBuffers: main.arrayBuffers,
        },
        workers: {
          active: isolates.length,
          sampled: isolates.filter((row) => row.heap !== null).length,
          ...total,
          byRole: Object.fromEntries(byRole),
          isolates,
        },
        // arrayBuffers is a subset of external (Node process.memoryUsage contract), never an addend.
        // Shared backing stores and allocator/code pages also prevent interpreting this as RSS attribution.
        allThreads: {
          heapTotal: main.heapTotal + total.heapTotal,
          heapUsed: main.heapUsed + total.heapUsed,
          external: main.external + total.external,
        },
      };
    },
    close: () => {
      closed = true;
      process.off("worker", created);
      channel?.close();
      channel = null;
    },
  };
}

/** Must start before spawning the observer itself, so its isolate is also included. */
export function openDaemonMemoryLedger() {
  const previous = getEnvironmentData(channelKey),
    name = `harness-memory-${randomUUID()}`;
  setEnvironmentData(channelKey, name);
  activeLedgerChannel = name;
  let ledger: ReturnType<typeof observeWorkerMemory>;
  try {
    ledger = observeWorkerMemory(name);
  } finally {
    activeLedgerChannel = null;
  }
  return {
    ...ledger,
    close: () => {
      ledger.close();
      setEnvironmentData(channelKey, previous);
    },
  };
}
