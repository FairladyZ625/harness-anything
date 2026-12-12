import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { supportsPooledReadRuntimeCache } from "@harness-anything/storage";
import {
  createPostgresPool,
  resolvePostgresEventStoreScope,
  withPgProjectionReadSession,
  type PgProjectionReadSession,
} from "@harness-anything/storage/pg/read-only";
import {
  workspaceSummaryFromProjectionRead,
  workTopologyFromAsyncProjection,
} from "@harness-anything/application/queries";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import { replicaGenerationReaders } from "../fleet-sync/fleet/replica-generation.ts";
import type { RepoCellOpenInput } from "./repo-cell-types.ts";
import type { RepoCellBinding } from "./repo-cell-types.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";
import { completeDecisionListReadiness } from "./decision-readiness-async.ts";
import { completeTaskDeliveryDiff } from "./task-delivery-diff-async.ts";
import {
  completeDeferredDeliveryEnvelopeAsync,
  isDeferredDeliveryEnvelope,
} from "./task-delivery-containment-async.ts";
import type { DaemonGuiReadResultMap } from "./protocol/daemon-protocol-results.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  deserializeWriterError,
  serializableRepoCellBinding,
  type RepoWriterReceiptV1,
  type RepoWriterStatusV1,
  type RepoWriterRequestV1,
  type RepoReadPayload,
  type SerializedWriterErrorV1,
} from "./repo-writer-protocol.ts";

// Process-wide budgets, shared across repositories. Each reader caches a bounded multi-repo LRU (dec_25C40712521008951E7EBDF56B/CH1).
export const REPO_READ_WORKERS = 4;
export const REPO_READ_QUEUE_LIMIT = storageReadPolicy.defaultValue.pageSizes.sessions;
const SQLITE_WARM_LRU_LIMIT = storageReadPolicy.defaultValue.readRuntimeCache.sqliteMaxPerWorker;
const PG_WARM_LRU_LIMIT = storageReadPolicy.defaultValue.pageSizes.sessions;
const pgProjectionPools = new Map<string, { readonly pool: ReturnType<typeof createPostgresPool>; owners: number }>();
const mapDelete = Map.prototype.delete;
export type RepoReadWorkerFactory = (
  url: URL,
  options: {
    readonly execArgv: string[];
    readonly name?: string;
    readonly transferList?: import("node:worker_threads").MessagePort[];
    readonly workerData: {
      readonly schema: string;
      readonly protocolVersion: number;
      readonly role: "reader";
      readonly config: RepoReadPayload["config"] & { readonly ownerId: string };
    };
  },
) => Worker;
export type RepoPgReadSessionRunner = <Result>(
  input: {
    readonly scope: ReturnType<typeof resolvePostgresEventStoreScope>;
    readonly repoId: string;
    readonly signal: AbortSignal;
    readonly deadlineAt: number;
  },
  read: (projection: PgProjectionReadSession) => Promise<Result>,
) => Promise<Result>;
type Owner = { readonly slots: Slot[] };
type Job = {
  readonly createWorker?: RepoReadWorkerFactory;
  readonly owner: Owner;
  readonly completion: Promise<void>;
  readonly request: RepoWriterRequestV1;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly settled: () => void;
  readonly detachAbort?: () => void;
};
type SlotClose = {
  readonly owner: Owner;
  readonly readerId: string;
  readonly config: RepoReadPayload["config"];
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
};
type Slot = {
  worker: Worker | null;
  createWorker?: RepoReadWorkerFactory | typeof Worker;
  ready: boolean;
  starting: Job | null;
  job: Job | null;
  owner: Owner | null;
  stopping: Promise<void> | null;
  lastUsedSeq: number;
  readonly warmSqliteReaders: string[];
  readonly warmPgReaders: string[];
  readonly touchedReaders: string[];
  readonly pendingCloses: SlotClose[];
};
const slots: Slot[] = Array.from({ length: REPO_READ_WORKERS }, () => ({
  worker: null,
  ready: false,
  starting: null,
  job: null,
  owner: null,
  stopping: null,
  lastUsedSeq: 0,
  warmSqliteReaders: [],
  warmPgReaders: [],
  touchedReaders: [],
  pendingCloses: [],
}));
const queue: Job[] = [];
let dispatchSeq = 0;

function addUnique<T>(list: T[], item: T): void {
  if (!list.includes(item)) list.push(item);
}

function spliceItem<T>(list: T[], item: T): void {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
}

function retainPgProjectionPool(connectionString: string): {
  readonly pool: ReturnType<typeof createPostgresPool>;
  readonly release: () => Promise<void>;
} {
  let entry = pgProjectionPools.get(connectionString);
  if (!entry) {
    entry = {
      pool: createPostgresPool(connectionString, {
        max: REPO_READ_WORKERS,
        statement_timeout: storageReadPolicy.defaultValue.deadlines.query,
        connectionTimeoutMillis: storageReadPolicy.defaultValue.deadlines.query,
      }),
      owners: 0,
    };
    // pg removes a disconnected idle client before emitting this event.
    entry.pool.on("error", consumeKnownError);
    pgProjectionPools.set(connectionString, entry);
  }
  entry.owners++;
  const retained = entry;
  return {
    pool: retained.pool,
    release: async () => {
      if (--retained.owners !== 0) return;
      mapDelete.call(pgProjectionPools, connectionString);
      await retained.pool.end();
    },
  };
}

/** The writer request/receipt envelope carries whole read operations, never callbacks or per-row RPCs. */
export function openRepoReadClient(
  input: RepoCellOpenInput,
  createWorker?: RepoReadWorkerFactory,
  runPgReadSession?: RepoPgReadSessionRunner,
) {
  const owner: Owner = { slots: [] };
  const readerId = randomUUID(),
    outstanding = new Set<Promise<void>>(),
    config: RepoReadPayload["config"] = {
      repoId: input.repoId,
      rootDir: input.rootDir,
      userRoot: input.userRoot ?? input.runtimeDaemonRoute?.userRoot ?? daemonUserRoot(),
      storage: input.storage,
      mode: input.mode,
      ledgerMode: input.ledgerMode,
      authoredBranch: input.authoredBranch,
    };
  let closed = false;
  let closing: Promise<void> | undefined;
  let pgPoolLease: ReturnType<typeof retainPgProjectionPool> | undefined;
  return {
    request: <T>(
      method: string,
      args: readonly unknown[],
      binding?: RepoCellBinding,
      signal?: AbortSignal,
    ): Promise<T> => {
      if (closed) return Promise.reject(readError("repo_unavailable", "Repository reader is closed."));
      if (signal?.aborted) return Promise.reject(readAborted());
      const dispatchOnce = (): Promise<unknown> => {
        if (closed) return Promise.reject(readError("repo_unavailable", "Repository reader is closed."));
        if (signal?.aborted) return Promise.reject(readAborted());
        if (
          method === "read" &&
          (args[0] === "repo.workspace.summary.read" || args[0] === "repo.work.topology.read") &&
          args[2] === undefined &&
          input.mode !== "remote-edge" &&
          supportsPooledReadRuntimeCache(input.storage) &&
          input.storage !== undefined &&
          "connectionString" in input.storage
        ) {
          const deadlineAt = Date.now() + storageReadPolicy.defaultValue.deadlines.query,
            readSignal = signal
              ? AbortSignal.any([signal, AbortSignal.timeout(storageReadPolicy.defaultValue.deadlines.query)])
              : AbortSignal.timeout(storageReadPolicy.defaultValue.deadlines.query),
            sessionInput = {
              scope: resolvePostgresEventStoreScope(input.storage.scope),
              repoId: input.repoId,
              signal: readSignal,
              deadlineAt,
            },
            read = async (projection: PgProjectionReadSession) => {
              if (args[0] === "repo.workspace.summary.read")
                return workspaceSummaryFromProjectionRead(await projection.readWorkspaceSummary());
              const payload = (args[1] ?? {}) as Readonly<Record<string, unknown>>;
              return workTopologyFromAsyncProjection(projection, {
                workRootTaskId: requiredCellText(payload.workRootTaskId, "workRootTaskId"),
              });
            };
          if (runPgReadSession) return runPgReadSession(sessionInput, read);
          const { pool } = (pgPoolLease ??= retainPgProjectionPool(input.storage.connectionString));
          if (pool.waitingCount >= REPO_READ_QUEUE_LIMIT)
            return Promise.reject(readError("read_overloaded", "Repository read queue is full; retry the read.", true));
          return withPgProjectionReadSession(pool, sessionInput, read).catch((error: unknown) => {
            if (signal?.aborted && readSignal.reason === signal.reason && error === signal.reason) throw readAborted();
            throw error;
          });
        }
        if (queue.length >= REPO_READ_QUEUE_LIMIT && slots.every((slot) => slot.job || slot.starting || slot.stopping))
          return Promise.reject(readError("read_overloaded", "Repository read queue is full; retry the read.", true));
        const requestId = randomUUID(),
          now = input.now?.(),
          runtimeInstances = input.runtimeInstances?.(),
          fleetRuntimeInstances = input.fleetRuntimeInstances?.();
        // The receiver and collector live on the host. Worker-local Maps cannot protect its files.
        const userRoot = input.userRoot ?? input.runtimeDaemonRoute?.userRoot ?? daemonUserRoot(),
          edgeConfig = input.mode === "remote-edge" ? readFleetEdgeConfig(userRoot, input.repoId) : undefined,
          replicaRoot = edgeConfig
            ? path.resolve(edgeConfig.viewRoot, "repos", input.repoId, "views", edgeConfig.nodeId)
            : undefined,
          replicaPin = replicaRoot ? replicaGenerationReaders(replicaRoot).acquire() : null;
        const detailPayload =
            method === "read" && args[0] === "repo.agentRuntime.tokenUsageDetail"
              ? (args[1] as Readonly<Record<string, unknown>> | undefined)
              : undefined,
          cursorSecret =
            detailPayload !== undefined && (detailPayload.limit !== undefined || detailPayload.cursor !== undefined)
              ? input.fleetCursorSecret?.()
              : undefined;
        const payload: RepoReadPayload = {
          config,
          readerId,
          method,
          args,
          now,
          ...(cursorSecret !== undefined ? { cursorSecret } : {}),
          runtimeInstances,
          ...(fleetRuntimeInstances !== undefined ? { fleetRuntimeInstances } : {}),
          ...(edgeConfig !== undefined
            ? {
                edge: {
                  config: edgeConfig,
                  ...(replicaRoot ? { pin: { root: replicaRoot, generation: replicaPin?.generation ?? null } } : {}),
                },
              }
            : {}),
        };
        let settled!: () => void;
        const completion = new Promise<void>((resolve) => {
          settled = resolve;
        });
        return new Promise<unknown>((resolve, reject) => {
          let listener: ReturnType<typeof addAbortListener> | undefined;
          const detachAbort = () => {
            listener?.[Symbol.dispose]();
            listener = undefined;
          };
          const job: Job = {
            owner,
            completion,
            createWorker,
            request: {
              schema: "harness-repo-writer-request/v1",
              protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
              requestId,
              method: "read",
              payload,
              ...(binding ? { binding: serializableRepoCellBinding(binding) } : {}),
              writerEpoch: null,
            },
            resolve,
            reject,
            detachAbort,
            settled: () => {
              detachAbort();
              settled();
            },
          };
          const abort = () => {
            const index = queue.indexOf(job);
            if (index < 0) return;
            queue.splice(index, 1);
            // Release an unstarted reservation. A worker already booting can become a warm reader.
            const reserved = slots.find((slot) => slot.starting === job && slot.worker === null);
            if (reserved) void stop(reserved);
            reject(readAborted(replicaPin?.release));
            job.settled();
          };
          queue.push(job);
          if (signal?.aborted) abort();
          else {
            if (signal) listener = addAbortListener(signal, abort);
            pump();
          }
        }).finally(() => replicaPin?.release());
      };
      const requestDone = Promise.withResolvers<void>();
      outstanding.add(requestDone.promise);
      return (async (): Promise<T> => {
        try {
          const value = await dispatchOnce();
          if (isDeferredDeliveryEnvelope(value)) {
            return (await completeDeferredDeliveryEnvelopeAsync(value, signal)) as T;
          }
          if (method === "read" && args[0] === "repo.tasks.deliveryDiff.read") {
            return (await completeTaskDeliveryDiff(
              input.rootDir,
              value as DaemonGuiReadResultMap["repo.tasks.deliveryDiff.read"],
              signal,
            )) as T;
          }
          if (method === "read" && args[0] === "repo.decisions.list") {
            return (await completeDecisionListReadiness(
              input.repoId,
              input.rootDir,
              value as DaemonGuiReadResultMap["repo.decisions.list"],
              signal,
            )) as T;
          }
          return value as T;
        } finally {
          outstanding.delete(requestDone.promise);
          requestDone.resolve();
        }
      })();
    },
    close: () => {
      if (closing) return closing;
      closed = true;
      for (let index = queue.length - 1; index >= 0; index--) {
        const job = queue[index]!;
        if (job.owner !== owner) continue;
        queue.splice(index, 1);
        job.reject(readError("repo_unavailable", "Repository reader is closed."));
        job.settled();
      }
      return (closing = (async () => {
        await Promise.all(outstanding);
        await pgPoolLease?.release();
        // Broadcast targeted closeReader(readerId) to every slot this owner ever touched
        // (queued cleanly behind any in-flight job on that slot) so handles never leak when
        // another repo ran on the same slot (dec_25C40712521008951E7EBDF56B/CH1).
        await Promise.all(
          [...owner.slots].map(async (slot) => {
            if (slot.stopping) {
              await slot.stopping;
              spliceItem(owner.slots, slot);
              return;
            }
            if (slot.starting?.owner === owner && slot.worker === null) {
              await stop(slot);
              spliceItem(owner.slots, slot);
              return;
            }
            if (slot.worker !== null && !slot.ready && slot.owner === owner) {
              if (slot.job) await slot.job.completion;
              if (slot.stopping) await slot.stopping;
              else if (!slot.ready && slot.owner === owner) await stop(slot);
              spliceItem(owner.slots, slot);
              return;
            }
            if (!slot.worker || !slot.ready || !slot.touchedReaders.includes(readerId)) {
              spliceItem(owner.slots, slot);
              return;
            }
            await queueSlotClose(slot, owner, readerId, config);
          }),
        );
      })());
    },
  };
}

function slotMatchesJob(slot: Slot, job: Job): boolean {
  if (slot.owner === job.owner) return true;
  return slot.createWorker === (job.createWorker ?? Worker);
}

function selectIdleSlot(compatible: readonly Slot[], readerId: string | undefined, isPostgres: boolean): Slot {
  const warmListOf = (slot: Slot) => (isPostgres ? slot.warmPgReaders : slot.warmSqliteReaders);
  if (readerId !== undefined) {
    const warm = compatible.find((slot) => warmListOf(slot).includes(readerId));
    if (warm) return warm;
  }
  let best = compatible[0]!;
  let bestWarmCount = warmListOf(best).length;
  for (let index = 1; index < compatible.length; index++) {
    const candidate = compatible[index]!;
    const candidateWarmCount = warmListOf(candidate).length;
    if (
      candidateWarmCount < bestWarmCount ||
      (candidateWarmCount === bestWarmCount && candidate.lastUsedSeq < best.lastUsedSeq)
    ) {
      best = candidate;
      bestWarmCount = candidateWarmCount;
    }
  }
  return best;
}

function touchSlotWarmReader(slot: Slot, readerId: string | undefined, isPostgres: boolean): void {
  if (readerId === undefined) return;
  addUnique(slot.touchedReaders, readerId);
  const warmList = isPostgres ? slot.warmPgReaders : slot.warmSqliteReaders;
  const capacity = isPostgres ? PG_WARM_LRU_LIMIT : SQLITE_WARM_LRU_LIMIT;
  spliceItem(warmList, readerId);
  warmList.push(readerId);
  while (warmList.length > capacity) warmList.shift();
}

function dispatchReadJob(slot: Slot, job: Job, readerId: string | undefined, isPostgres: boolean): void {
  job.detachAbort?.();
  slot.job = job;
  slot.owner = job.owner;
  slot.lastUsedSeq = ++dispatchSeq;
  addUnique(job.owner.slots, slot);
  touchSlotWarmReader(slot, readerId, isPostgres);
  const worker = slot.worker!;
  worker.ref();
  void Promise.resolve()
    .then(() => worker.postMessage(job.request))
    .then(undefined, (error: unknown) => {
      if (slot.worker === worker) fail(slot, error instanceof Error ? error : new Error(String(error)));
    });
}

function evictionCloseFailed(error: SerializedWriterErrorV1 | undefined): boolean {
  return error?.data?.evictionCloseFailed === true;
}

function pump(): void {
  // Drain targeted closeReader requests on ready idle slots before admitting new reads.
  for (const slot of slots) {
    if (!slot.ready || slot.job || slot.stopping || slot.pendingCloses.length === 0) continue;
    const closeTask = slot.pendingCloses.shift()!;
    dispatchClose(slot, closeTask);
  }
  // A starting worker cannot own work: an already ready reader may become free before its
  // modules finish loading. Keep those jobs in FIFO order, preferring an idle slot that
  // already has job.readerId warm, otherwise the compatible idle slot with fewest warm readers.
  while (queue.length > 0) {
    const idleReady = slots.filter(
      (slot) => slot.ready && !slot.job && !slot.stopping && slot.pendingCloses.length === 0,
    );
    if (idleReady.length === 0) break;
    const job = queue[0]!;
    const compatible = idleReady.filter((slot) => slotMatchesJob(slot, job));
    if (compatible.length === 0) {
      for (const slot of idleReady) void stop(slot);
      break;
    }
    const payload = job.request.payload as RepoReadPayload;
    const isPostgres = supportsPooledReadRuntimeCache(payload.config.storage);
    const chosen = selectIdleSlot(compatible, payload.readerId, isPostgres);
    queue.shift();
    dispatchReadJob(chosen, job, payload.readerId, isPostgres);
  }
  for (const slot of slots) {
    if (slot.worker || slot.starting || slot.stopping) continue;
    const job = queue.find((candidate) => !slots.some((reader) => reader.starting === candidate));
    if (!job) break;
    slot.starting = job;
    slot.owner = job.owner;
    addUnique(job.owner.slots, slot);
    void Promise.resolve()
      .then(() => {
        if (slot.starting !== job || slot.stopping || !queue.includes(job)) return;
        const worker = (job.createWorker ?? ((url, options) => new Worker(url, options)))(
          new URL(`./repo-reader-worker${path.extname(import.meta.filename)}`, import.meta.url),
          {
            name: "repo-reader",
            workerData: {
              schema: "harness-repo-writer-bootstrap/v1",
              protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
              role: "reader",
              config: { ...(job.request.payload as RepoReadPayload).config, ownerId: "repository-reader" },
            },
            execArgv: process.execArgv.filter(
              (arg) => arg === "--experimental-strip-types" || arg === "--enable-source-maps",
            ),
          },
        );
        labelWorkerMemory(worker, "repo-reader");
        slot.worker = worker;
        slot.createWorker = job.createWorker ?? Worker;
        worker.on("message", (receipt: RepoWriterReceiptV1 | RepoWriterStatusV1) => {
          if (slot.worker !== worker) return;
          if (receipt.schema === "harness-repo-writer-status/v1") {
            if (receipt.kind === "attach-progress") {
              slot.starting = null;
              slot.ready = true;
              pump();
              if (!slot.job) worker.unref();
            }
            return;
          }
          const active = slot.job;
          if (!active || receipt.requestId !== active.request.requestId) return;
          slot.job = null;
          if (receipt.outcome === "ok") active.resolve(receipt.value);
          else {
            // Only terminate the worker on an unrecoverable eviction close failure; ordinary
            // query errors must never wipe other cached repos in this worker's LRU.
            if (evictionCloseFailed(receipt.error)) void stop(slot);
            active.reject(deserializeWriterError(receipt.error!));
          }
          active.settled();
          pump();
          if (!slot.job) worker.unref();
        });
        worker.on("error", (error) => {
          if (slot.worker === worker) fail(slot, error);
        });
        worker.on("exit", (code) => {
          if (slot.worker !== worker) return;
          slot.worker = null;
          fail(slot, readError("read_worker_exited", `Repository reader exited (${code}).`));
        });
      })
      .then(undefined, (error: unknown) => fail(slot, error instanceof Error ? error : new Error(String(error))));
  }
}

function queueSlotClose(slot: Slot, owner: Owner, readerId: string, config: RepoReadPayload["config"]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    slot.pendingCloses.push({ owner, readerId, config, resolve, reject });
    pump();
  });
}

function dispatchClose(slot: Slot, closeTask: SlotClose): void {
  const worker = slot.worker!;
  const completion = Promise.withResolvers<void>();
  const request: RepoWriterRequestV1 = {
    schema: "harness-repo-writer-request/v1",
    protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
    requestId: randomUUID(),
    method: "read",
    payload: {
      config: closeTask.config,
      readerId: closeTask.readerId,
      method: "closeReader",
      args: [],
    } satisfies RepoReadPayload,
    writerEpoch: null,
  };
  slot.job = {
    owner: closeTask.owner,
    completion: completion.promise,
    request,
    resolve: () => {
      spliceItem(slot.warmSqliteReaders, closeTask.readerId);
      spliceItem(slot.warmPgReaders, closeTask.readerId);
      spliceItem(slot.touchedReaders, closeTask.readerId);
      spliceItem(closeTask.owner.slots, slot);
      if (slot.owner === closeTask.owner) slot.owner = null;
      closeTask.resolve();
    },
    reject: (error) => {
      // Quarantine a failed closeReader before the receipt handler pumps queued reads.
      void stop(slot).then(
        () => closeTask.reject(error),
        () => closeTask.reject(error),
      );
    },
    settled: () => {
      completion.resolve();
    },
  };
  worker.ref();
  void Promise.resolve()
    .then(() => worker.postMessage(request))
    .then(undefined, (error: unknown) => {
      if (slot.worker === worker) fail(slot, error instanceof Error ? error : new Error(String(error)));
    });
}

function fail(slot: Slot, error: Error): void {
  const queued = slot.starting ? queue.indexOf(slot.starting) : -1,
    job = slot.job ?? (queued >= 0 ? queue.splice(queued, 1)[0] : null);
  slot.job = null;
  job?.reject(error);
  job?.settled();
  void stop(slot);
}
function stop(slot: Slot): Promise<void> {
  if (slot.stopping) return slot.stopping;
  const worker = slot.worker;
  slot.worker = null;
  slot.ready = false;
  slot.starting = null;
  slot.owner = null;
  slot.warmSqliteReaders.length = 0;
  slot.warmPgReaders.length = 0;
  slot.touchedReaders.length = 0;
  const pendingCloses = slot.pendingCloses.splice(0);
  slot.stopping = (worker ? worker.terminate().then(() => undefined) : Promise.resolve()).then(
    () => {
      slot.stopping = null;
      for (const closeTask of pendingCloses) {
        spliceItem(closeTask.owner.slots, slot);
        closeTask.resolve();
      }
      pump();
    },
    (error: unknown) => {
      slot.stopping = null;
      const err = error instanceof Error ? error : new Error(String(error));
      for (const closeTask of pendingCloses) {
        spliceItem(closeTask.owner.slots, slot);
        closeTask.reject(err);
      }
      pump();
      throw err;
    },
  );
  return slot.stopping;
}
function readError(code: string, message: string, retryable = false): Error {
  return Object.assign(new Error(message), { code, data: { retryable } });
}
function readAborted(releasePin?: () => void): unknown {
  try {
    releasePin?.();
  } catch (error) {
    return error;
  }
  return readError("read_aborted", "Repository read was cancelled before execution.");
}
