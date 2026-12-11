import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  prepareStorageWorkerContext,
  requiresStorageWorkerContext,
  supportsPooledReadRuntimeCache,
  type StorageWorkerContext,
} from "@harness-anything/storage";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import { replicaGenerationReaders } from "../fleet-sync/fleet/replica-generation.ts";
import type { RepoCellOpenInput } from "./repo-cell-types.ts";
import type { RepoCellBinding } from "./repo-cell-types.ts";
import { completeDecisionListReadiness } from "./decision-readiness-async.ts";
import { completeTaskDeliveryDiff } from "./task-delivery-diff-async.ts";
import {
  createEmptyMutableGitFacts,
  isGitFactsNeeded,
  resolveGitQuestionsAsync,
  type SerializedGitFacts,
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
const MAX_GIT_FACT_ROUNDS = 6;
export type RepoReadWorkerFactory = (
  url: URL,
  options: {
    readonly execArgv: string[];
    readonly name?: string;
    readonly transferList?: import("node:worker_threads").MessagePort[];
    readonly workerData: { readonly storageContext?: StorageWorkerContext } & {
      readonly schema: string;
      readonly protocolVersion: number;
      readonly role: "reader";
      readonly config: RepoReadPayload["config"] & { readonly ownerId: string };
    };
  },
) => Worker;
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
  contextOwner: Owner | null;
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
  contextOwner: null,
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

/** The writer request/receipt envelope carries whole read operations, never callbacks or per-row RPCs. */
export function openRepoReadClient(input: RepoCellOpenInput, createWorker?: RepoReadWorkerFactory) {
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
  return {
    request: <T>(
      method: string,
      args: readonly unknown[],
      binding?: RepoCellBinding,
      signal?: AbortSignal,
    ): Promise<T> => {
      if (closed) return Promise.reject(readError("repo_unavailable", "Repository reader is closed."));
      if (signal?.aborted) return Promise.reject(readAborted());
      const dispatchOnce = (gitFacts?: SerializedGitFacts): Promise<unknown> => {
        if (closed) return Promise.reject(readError("repo_unavailable", "Repository reader is closed."));
        if (signal?.aborted) return Promise.reject(readAborted());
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
          ...(gitFacts !== undefined ? { gitFacts } : {}),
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
          let gitFacts: ReturnType<typeof createEmptyMutableGitFacts> | undefined;
          let value = await dispatchOnce();
          for (let round = 0; round < MAX_GIT_FACT_ROUNDS && isGitFactsNeeded(value); round++) {
            gitFacts ??= createEmptyMutableGitFacts();
            await resolveGitQuestionsAsync(value.questions, gitFacts, signal);
            value = await dispatchOnce(gitFacts);
          }
          if (isGitFactsNeeded(value)) {
            throw readError("git_facts_unresolved", "Repository read exceeded Git fact resolution rounds.");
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
            if (slot.contextOwner === owner || (slot.worker !== null && !slot.ready && slot.owner === owner)) {
              if (slot.job) await slot.job.completion;
              if (slot.stopping) await slot.stopping;
              else if (slot.contextOwner === owner || (!slot.ready && slot.owner === owner)) await stop(slot);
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
  // Network PG carries scope in the request config. Only embedded PGlite
  // transfers a repository-specific capability into the worker.
  return (
    slot.createWorker === (job.createWorker ?? Worker) &&
    slot.contextOwner === null &&
    !requiresStorageWorkerContext((job.request.payload as RepoReadPayload).config.storage)
  );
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
    if (slot.contextOwner === closeTask.owner) {
      void stop(slot).then(closeTask.resolve, closeTask.reject);
      continue;
    }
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
        const config = (job.request.payload as RepoReadPayload).config,
          context = prepareStorageWorkerContext(config.storage, config.repoId);
        let worker: Worker;
        try {
          worker = (job.createWorker ?? ((url, options) => new Worker(url, options)))(
            new URL(`./repo-reader-worker${path.extname(import.meta.filename)}`, import.meta.url),
            {
              name: "repo-reader",
              workerData: {
                storageContext: context.context,
                schema: "harness-repo-writer-bootstrap/v1",
                protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
                role: "reader",
                config: { ...(job.request.payload as RepoReadPayload).config, ownerId: "repository-reader" },
              },
              transferList: context.transferList,
              execArgv: process.execArgv.filter(
                (arg) => arg === "--experimental-strip-types" || arg === "--enable-source-maps",
              ),
            },
          );
        } catch (error) {
          context.close();
          throw error;
        }
        labelWorkerMemory(worker, "repo-reader");
        worker.once("exit", context.close);
        // Only transferred physical capabilities bind a worker to its creating client.
        // Other readers maintain a bounded per-worker LRU and close via targeted closeReader.
        slot.contextOwner = context.context === undefined ? null : job.owner;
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
  slot.contextOwner = null;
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
