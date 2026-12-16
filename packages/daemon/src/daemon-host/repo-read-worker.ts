import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { supportsPooledReadRuntimeCache } from "@harness-anything/storage";
import type { RepoCellBinding } from "./repo-cell-types.ts";
import { makeRepoReadRuntime } from "./repo-read-runtime.ts";
import { isPoisonedReaderError } from "./pg-reader-poison.ts";
import { withBorrowedReplicaGeneration } from "../fleet-sync/fleet/replica-generation.ts";
import { withReadWorkerDeliveryDeferral } from "./task-delivery-containment-async.ts";
import type { RepoReadPayload, RepoWriterRequestV1 } from "./repo-writer-protocol.ts";

export const PG_READ_RUNTIME_CACHE_CAPACITY = storageReadPolicy.defaultValue.pageSizes.sessions;
/** Per-worker SQLite read-runtime LRU capacity (8 repos/worker, 32 max across 4 workers; dec_25C40712521008951E7EBDF56B/CH1). */
export const SQLITE_READ_RUNTIME_CACHE_CAPACITY = storageReadPolicy.defaultValue.readRuntimeCache.sqliteMaxPerWorker;

interface CachedReadRuntime {
  readonly key: string;
  readonly readerId: string | undefined;
  readonly runtime: ReturnType<typeof makeRepoReadRuntime>;
}

const pgRuntimes = new Map<string, CachedReadRuntime>();
const sqliteRuntimes: CachedReadRuntime[] = [];
let frame: RepoReadPayload;

type ReadRuntimeFactory = (input: Parameters<typeof makeRepoReadRuntime>[0]) => ReturnType<typeof makeRepoReadRuntime>;

function isPostgresConfig(config: RepoReadPayload["config"]): boolean {
  return supportsPooledReadRuntimeCache(config.storage);
}

function dropCachedRuntime(key: string): void {
  pgRuntimes.delete(key);
}

function markEvictionCloseFailure(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const record = err as Error & { data?: Record<string, unknown> };
  const existingData = record.data && typeof record.data === "object" && !Array.isArray(record.data) ? record.data : {};
  record.data = { ...existingData, evictionCloseFailed: true };
  return err;
}

export async function closeAllRepoReadRuntimes(): Promise<void> {
  const runtimes: ReturnType<typeof makeRepoReadRuntime>[] = [];
  for (const cached of sqliteRuntimes.splice(0)) runtimes.push(cached.runtime);
  for (const cached of pgRuntimes.values()) runtimes.push(cached.runtime);
  pgRuntimes.clear();
  const outcomes = await Promise.allSettled(runtimes.map((current) => current.close()));
  const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (failure) throw failure.reason;
}

async function closeReaderRuntimes(readerId: string | undefined, config: RepoReadPayload["config"]): Promise<void> {
  const runtimes: ReturnType<typeof makeRepoReadRuntime>[] = [];
  const exactKey = readerId === undefined ? JSON.stringify([undefined, config]) : null;
  for (let index = sqliteRuntimes.length - 1; index >= 0; index--) {
    const entry = sqliteRuntimes[index]!;
    if (readerId !== undefined ? entry.readerId !== readerId : entry.key !== exactKey) continue;
    sqliteRuntimes.splice(index, 1);
    runtimes.push(entry.runtime);
  }
  if (readerId !== undefined) {
    for (const [key, entry] of [...pgRuntimes.entries()]) {
      if (entry.readerId !== readerId) continue;
      dropCachedRuntime(key);
      runtimes.push(entry.runtime);
    }
  } else if (exactKey !== null) {
    const entry = pgRuntimes.get(exactKey);
    if (entry) {
      dropCachedRuntime(exactKey);
      runtimes.push(entry.runtime);
    }
  }
  if (runtimes.length === 0) return;
  const outcomes = await Promise.allSettled(runtimes.map((current) => current.close()));
  const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (failure) throw failure.reason;
}

/** Executed by the existing worker request handler, with its shared receipt/error boundary. */
export async function executeRepoReadRequest(
  request: RepoWriterRequestV1,
  createRuntime: ReadRuntimeFactory = makeRepoReadRuntime,
  maxPgRuntimes: number = PG_READ_RUNTIME_CACHE_CAPACITY,
  maxSqliteRuntimes: number = SQLITE_READ_RUNTIME_CACHE_CAPACITY,
): Promise<unknown> {
  frame = request.payload as RepoReadPayload;
  if (frame.method === "close") {
    await closeAllRepoReadRuntimes();
    return;
  }
  if (frame.method === "closeReader") {
    const targetReaderId = frame.readerId ?? (typeof frame.args[0] === "string" ? frame.args[0] : undefined);
    await closeReaderRuntimes(targetReaderId, frame.config);
    return;
  }
  const key = JSON.stringify([frame.readerId, frame.config]);
  const postgres = isPostgresConfig(frame.config);
  const runtimeInput = {
    ...frame.config,
    now: () => frame.now ?? new Date().toISOString(),
    fleetCursorSecret: () => frame.cursorSecret,
    runtimeInstances: () => frame.runtimeInstances ?? [],
    fleetRuntimeInstances: () => frame.fleetRuntimeInstances ?? [],
    edgeConfig: () => frame.edge?.config ?? null,
  };
  let activeRuntime: ReturnType<typeof makeRepoReadRuntime> | null = null;
  try {
    if (postgres) {
      const cached = pgRuntimes.get(key);
      if (cached) {
        dropCachedRuntime(key);
        pgRuntimes.set(key, cached);
        activeRuntime = cached.runtime;
      } else {
        const limit = Math.max(1, maxPgRuntimes);
        while (pgRuntimes.size >= limit) {
          const oldestKey = pgRuntimes.keys().next().value;
          if (oldestKey === undefined) break;
          const evicted = pgRuntimes.get(oldestKey);
          dropCachedRuntime(oldestKey);
          try {
            await evicted?.runtime.close();
          } catch (closeError) {
            throw markEvictionCloseFailure(closeError);
          }
        }
        activeRuntime = createRuntime(runtimeInput);
        pgRuntimes.set(key, { key, readerId: frame.readerId, runtime: activeRuntime });
      }
    } else {
      const existingIndex = sqliteRuntimes.findIndex((entry) => entry.key === key);
      if (existingIndex >= 0) {
        const [cached] = sqliteRuntimes.splice(existingIndex, 1);
        sqliteRuntimes.push(cached!);
        activeRuntime = cached!.runtime;
      } else {
        const limit = Math.max(1, maxSqliteRuntimes);
        while (sqliteRuntimes.length >= limit) {
          const evicted = sqliteRuntimes.shift();
          try {
            await evicted?.runtime.close();
          } catch (closeError) {
            throw markEvictionCloseFailure(closeError);
          }
        }
        activeRuntime = createRuntime(runtimeInput);
        sqliteRuntimes.push({ key, readerId: frame.readerId, runtime: activeRuntime });
      }
    }
    return await withBorrowedReplicaGeneration(frame.edge?.pin, () =>
      withReadWorkerDeliveryDeferral(() => executeRead(request, activeRuntime!)),
    );
  } catch (error) {
    if (isPoisonedReaderError(error)) await discardRuntime(postgres, key, activeRuntime);
    throw error;
  }
}

async function discardRuntime(
  postgres: boolean,
  key: string,
  expected: ReturnType<typeof makeRepoReadRuntime> | null,
): Promise<{ readonly closed: boolean; readonly error?: unknown }> {
  let current: ReturnType<typeof makeRepoReadRuntime> | null = null;
  if (postgres) {
    const cached = pgRuntimes.get(key) ?? null;
    if (cached && (expected === null || cached.runtime === expected)) {
      dropCachedRuntime(key);
      current = cached.runtime;
    }
  } else {
    const index = sqliteRuntimes.findIndex((entry) => entry.key === key);
    if (index >= 0) {
      const cached = sqliteRuntimes[index]!;
      if (expected === null || cached.runtime === expected) {
        sqliteRuntimes.splice(index, 1);
        current = cached.runtime;
      }
    }
  }
  if (!current) return { closed: true };
  try {
    await current.close();
    return { closed: true };
  } catch (error) {
    return { closed: false, error };
  }
}

function executeRead(request: RepoWriterRequestV1, reader: ReturnType<typeof makeRepoReadRuntime>): unknown {
  const args = frame.args;
  // Live policy resolution stays on the host's asynchronous authority port. Query sessions
  // receive its completed decisions, never a provider object or refresh callback.
  const binding: RepoCellBinding | undefined = request.binding
    ? { ...request.binding, identityAuthorization: undefined }
    : undefined;
  let value: unknown;
  switch (frame.method) {
    case "read":
      value = reader.read(args[0] as never, args[1] as never, binding, args[2] as number | undefined);
      break;
    case "run":
      value = reader.run(
        args[0] as never,
        binding!,
        args[1] as import("./repo-cell-types.ts").RepoCellStatus | undefined,
      );
      break;
    case "explainBasis":
      value = reader.explainBasis(args[0] as never, binding);
      break;
    case "readNodeAutoClaimAssignments":
      value = reader.readNodeAutoClaimAssignments(binding);
      break;
    case "readNodeAutoClaimTaskBasis":
      value = reader.readNodeAutoClaimTaskBasis(
        args[0] as import("./node-auto-claim-basis.ts").NodeAutoClaimTaskBasisQuery,
      );
      break;
    case "readFleetLeases":
      value = reader.readFleetLeases(
        args[0] as import("@harness-anything/application/queries").FleetLeaseQuery,
        binding,
      );
      break;
    case "readHomeSummary":
      value = reader.readHomeSummary(args[0] as import("./home/home-overview-types.ts").RepoHomeSummaryQuery, binding);
      break;
    case "readNodeAutoDispatchCandidates":
      value = reader.readNodeAutoDispatchCandidates(args[0] as import("./node-auto-dispatch.ts").NodeAutoDispatchQuery);
      break;
    case "observeTail":
      value = reader.observeTail(args[0] as never, args[1] as never, binding);
      break;
    case "readSession":
      value = reader.readSession(String(args[0]));
      break;
    case "readSettlementSession":
      value = reader.readSettlementSession(String(args[0]));
      break;
    case "canAttach":
      value = reader.canAttach(args[0] as never);
      break;
    case "readDispatchLifecycle":
      value = reader.readDispatchLifecycle(args[0] as import("@harness-anything/kernel").DispatchLifecycleQuery);
      break;
    case "readEventWitness":
      value = reader.readEventWitness(Number(args[0]));
      break;
    case "readPeerRequest":
      value = reader.readPeerRequest(String(args[0]), binding);
      break;
    case "taskIdForDocumentPath":
      value = reader.taskIdForDocumentPath(String(args[0]));
      break;
    case "readTaskAuthorizationMetadata":
      value = reader.readTaskAuthorizationMetadata(args[0] as readonly string[]);
      break;
    case "readTaskAuthorizationAncestry":
      value = reader.readTaskAuthorizationAncestry(args[0] as readonly string[]);
      break;
    case "inFlightWork":
      value = reader.inFlightWork(Number(args[0]));
      break;
    case "scheduleOccurrenceSettlementOwner":
      value = reader.scheduleOccurrenceSettlementOwner(args[0] as string | undefined);
      break;
    default:
      throw new Error(`Unknown repository read operation ${frame.method}.`);
  }
  return value;
}
