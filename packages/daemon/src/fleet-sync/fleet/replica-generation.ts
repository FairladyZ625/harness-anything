import { Worker, type WorkerOptions } from "node:worker_threads";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { consumeKnownError } from "@harness-anything/kernel";
import { writerLifecyclePolicy } from "@harness-anything/kernel/internal/domain/writer-lifecycle-policy.ts";
import {
  listLedgerClaimedContentObjects,
  removeFileDurably,
  sha256File,
  syncDirectory,
  writeFileDurably,
} from "@harness-anything/storage";
import type { BaseBackupMetadata } from "@harness-anything/storage";
import { BASE_BACKUP_ARCHIVE_ROOT } from "@harness-anything/storage";
import { isInterruptedObjectStagingName } from "./object-staging-layout.ts";
import { ReplicationError } from "./protocol.ts";

export interface ReplicaGeneration {
  readonly id: string;
  readonly rootDir: string;
  readonly ledgerPath: string;
  readonly projectionPath: string;
  readonly contentObjectRoot?: string;
  readonly metadata: BaseBackupMetadata;
}

export interface ReplicaQuarantine {
  readonly schema: "fleet-replica-quarantine/v1";
  readonly quarantinedAt: string;
  readonly reason: "authorization_denied";
}

const REPLICA_QUARANTINE_FILE = ".quarantine.json";
const DEFAULT_QUARANTINE_GRACE_MS = 24 * 60 * 60 * 1000;

export function replicaSharedObjectRoot(root: string): string {
  return path.join(root, "objects", "sha256");
}

function replicaViewRoot(generation: ReplicaGeneration): string {
  const generationsDir = path.dirname(generation.rootDir);
  return path.basename(generationsDir) === "generations" ? path.dirname(generationsDir) : generation.rootDir;
}

export function replicaObjectRoots(generation: ReplicaGeneration): readonly [string, string] {
  return [
    generation.contentObjectRoot ?? replicaSharedObjectRoot(replicaViewRoot(generation)),
    path.join(
      generation.rootDir,
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      String(generation.metadata.ledgerGeneration),
      "objects",
      "sha256",
    ),
  ];
}

export type ReplicaStagingPhase = "unpacking" | "hydrating" | "flushing" | "ready";

export interface ReplicaStagingCheckpoint {
  readonly schema: "fleet-replica-staging/v1";
  readonly sha256: string;
  readonly size: number;
  readonly repoId: string;
  readonly ledgerGeneration: number;
  readonly phase: ReplicaStagingPhase;
  readonly updatedAt: string;
}

export interface ReplicaInstallProgress {
  readonly phase: ReplicaStagingPhase;
  readonly skippedObjects: number;
}

export interface InstallReplicaGenerationInput {
  readonly root: string;
  readonly archive: string;
  readonly metadata: BaseBackupMetadata;
  readonly sha256: string;
  readonly size: number;
  readonly quotaBytes: number;
  readonly stagedObjectsDir?: string;
  readonly preunpackedDir?: string;
  readonly onProgress?: (progress: ReplicaInstallProgress) => void;
}

export function replicaGenerationAt(root: string, id: string, metadata: BaseBackupMetadata): ReplicaGeneration {
  const rootDir = path.join(root, "generations", id);
  return {
    id,
    rootDir,
    metadata,
    contentObjectRoot: replicaSharedObjectRoot(root),
    ledgerPath: path.join(
      rootDir,
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      String(metadata.ledgerGeneration),
      "ledger.sqlite",
    ),
    projectionPath: path.join(rootDir, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
  };
}

// The base-backup schema marks a generation pointer; readers judge the rest of its metadata (a missing
// reader profile is an authorization refusal, not an absent replica).
const isGenerationPointer = (value: unknown): value is { id: string; metadata: BaseBackupMetadata } =>
  value !== null &&
  typeof value === "object" &&
  typeof (value as { id?: unknown }).id === "string" &&
  /^[A-Za-z0-9-]+$/u.test((value as { id: string }).id) &&
  ((value as { metadata?: { schema?: unknown } | null }).metadata?.schema === "fleet-basebackup/v3" ||
    (value as { metadata?: { schema?: unknown } | null }).metadata?.schema === "fleet-basebackup/v4");

/** A pointer of any other shape (the retired cut/pull replica's current.json) names no generation. */
function readRetainedGeneration(root: string): ReplicaGeneration | null {
  const pointer = path.join(root, "current.json");
  if (!existsSync(pointer)) return null;
  const current: unknown = JSON.parse(readFileSync(pointer, "utf8"));
  return isGenerationPointer(current) ? replicaGenerationAt(root, current.id, current.metadata) : null;
}

export function readReplicaGeneration(root: string): ReplicaGeneration | null {
  requireReplicaRead(root);
  return readRetainedGeneration(root);
}

export function replicaQuarantinePresent(root: string): boolean {
  return existsSync(path.join(root, REPLICA_QUARANTINE_FILE));
}

export function readReplicaQuarantine(root: string): ReplicaQuarantine | null {
  if (!replicaQuarantinePresent(root)) return null;
  return JSON.parse(readFileSync(path.join(root, REPLICA_QUARANTINE_FILE), "utf8")) as ReplicaQuarantine;
}

export function quarantineReplicaView(root: string, now = new Date()): void {
  const marker = path.join(root, REPLICA_QUARANTINE_FILE);
  if (existsSync(marker)) return;
  /* @gate-identity state-store/task.replica-generation */ mkdirSync(root, { recursive: true });
  writeFileDurably(
    marker,
    JSON.stringify({
      schema: "fleet-replica-quarantine/v1",
      quarantinedAt: now.toISOString(),
      reason: "authorization_denied",
    }),
  );
  invalidateReplicaObjectGcState(root);
}

export function clearReplicaQuarantine(root: string): void {
  if (replicaQuarantinePresent(root)) {
    removeFileDurably(path.join(root, REPLICA_QUARANTINE_FILE));
    invalidateReplicaObjectGcState(root);
  }
}

export async function collectExpiredQuarantinedReplica(
  root: string,
  options: { readonly graceMs?: number; readonly nowMs?: number } = {},
): Promise<boolean> {
  const quarantine = readReplicaQuarantine(root);
  if (!quarantine) return false;
  const graceMs = options.graceMs ?? DEFAULT_QUARANTINE_GRACE_MS;
  if (!((options.nowMs ?? Date.now()) - Date.parse(quarantine.quarantinedAt) >= graceMs)) return false;
  const readers = replicaGenerationReaders(root);
  // A suspended read may still hold an SQLite handle or need the shared object tree.
  // The next reconnect can retry after the last pin is released.
  if (readers.hasPins()) return false;
  revokeReplicaView(root);
  await readers.collect();
  await removeStagingDirectory(path.join(root, "generations"));
  await removeStagingDirectory(path.join(root, ".deleting"));
  await removeStagingDirectory(path.join(root, "staging"));
  await removeStagingDirectory(replicaSharedObjectRoot(root));
  invalidateReplicaObjectGcState(root);
  return true;
}

// What the retired cut/pull replica kept in a view directory and in its repository directory.
const RETIRED_VIEW_ENTRIES = [
  "cuts",
  ".staging",
  "read-model.sqlite",
  "read-model.sqlite-wal",
  "read-model.sqlite-shm",
  ".replica-pull.lock",
];
const RETIRED_REPOSITORY_ENTRIES = [
  "cas",
  "manifests.sqlite",
  "manifests.sqlite-wal",
  "manifests.sqlite-shm",
  ".mirror-round.lock",
];

/** Withdraw the durable generation pointer before collecting its files. */
export function revokeReplicaView(root: string): void {
  const pointer = path.join(root, "current.json");
  if (!existsSync(pointer)) return;
  closeReplicaGenerationCaches(root);
  /* @gate-identity state-store/task.replica-generation */ rmSync(pointer);
  syncDirectory(root);
}

export function updateReplicaGenerationPosition(root: string, position: BaseBackupMetadata["position"]): void {
  const pointer = path.join(root, "current.json");
  if (!existsSync(pointer)) throw new Error("replica generation is unavailable");
  const current = JSON.parse(readFileSync(pointer, "utf8")) as { id: string; metadata: BaseBackupMetadata };
  writeFileDurably(pointer, JSON.stringify({ id: current.id, metadata: { ...current.metadata, position } }));
  scheduleReplicaContentObjectCollection(root, {
    generationId: current.id,
    ledgerGeneration: current.metadata.ledgerGeneration,
  });
}

/** The caller has decoded metadata; this verifies bytes and stages the generation off the main thread. */
export async function installReplicaGeneration(
  input: InstallReplicaGenerationInput,
  signal?: AbortSignal,
): Promise<ReplicaGeneration> {
  signal?.throwIfAborted();
  const { onProgress, ...workerInput } = input;
  return new Promise<ReplicaGeneration>((resolve, reject) => {
    const worker = new Worker(
      new URL(`./replica-install-worker${path.extname(import.meta.filename)}`, import.meta.url),
      { name: "replica-install", workerData: workerInput },
    );
    let settled = false;
    const abort = () => {
      void worker.terminate();
      if (!settled) {
        settled = true;
        reject(signal?.reason instanceof Error ? signal.reason : new Error("replica install aborted"));
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.on(
      "message",
      (
        message:
          | { readonly kind: "progress"; readonly phase: ReplicaStagingPhase; readonly skippedObjects: number }
          | { readonly kind: "complete"; readonly generation: ReplicaGeneration; readonly skippedObjects: number },
      ) => {
        if (message.kind === "progress") {
          onProgress?.({ phase: message.phase, skippedObjects: message.skippedObjects });
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", abort);
        closeReplicaGenerationCaches(input.root);
        resolve(message.generation);
      },
    );
    worker.on("error", (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      reject(new Error(`replica install worker exited before completion (${code})`));
    });
  });
}

/**
 * One pin registry per replica root in this process: the receiver that installs and collects
 * generations and the edge reads that open them share it. A pinned generation outlives a newer
 * install; the last release of a superseded generation collects it.
 */
const generationReaders = new Map<string, ReturnType<typeof createGenerationReaders>>();
const replicaGenerationCacheClosers = new Set<(root: string) => void>();
export function registerReplicaGenerationCacheCloser(closer: (root: string) => void): void {
  replicaGenerationCacheClosers.add(closer);
}
function closeReplicaGenerationCaches(root: string): void {
  for (const close of replicaGenerationCacheClosers) close(root);
}
export interface BorrowedReplicaGeneration {
  readonly root: string;
  readonly generation: ReplicaGeneration | null;
}
let borrowedGeneration: BorrowedReplicaGeneration | undefined;

/** A query worker borrows the receiver owner's pin for one synchronous query, including nested blob reads. */
export function withBorrowedReplicaGeneration<T>(pin: BorrowedReplicaGeneration | undefined, read: () => T): T {
  const previous = borrowedGeneration;
  borrowedGeneration = pin;
  try {
    return read();
  } finally {
    borrowedGeneration = previous;
  }
}
export function replicaGenerationReaders(root: string) {
  const key = path.resolve(root);
  let readers = generationReaders.get(key);
  if (!readers) generationReaders.set(key, (readers = createGenerationReaders(key)));
  return readers;
}

export function requireReplicaRead(root: string): void {
  if (replicaQuarantinePresent(root))
    throw new ReplicationError("The local replica is quarantined.", "authorization_denied");
}

/** Runs a read against the current generation (null before the first install) while it is pinned. */
export function withReplicaGeneration<T>(root: string, read: (generation: ReplicaGeneration | null) => T): T;
export function withReplicaGeneration<T>(
  root: string,
  read: (generation: ReplicaGeneration | null) => Promise<T>,
): Promise<T>;
export function withReplicaGeneration<T>(
  root: string,
  read: (generation: ReplicaGeneration | null) => T | Promise<T>,
): T | Promise<T> {
  requireReplicaRead(root);
  if (borrowedGeneration?.root === path.resolve(root)) {
    const result = read(borrowedGeneration.generation);
    if (result instanceof Promise) return result.then((value) => (requireReplicaRead(root), value));
    requireReplicaRead(root);
    return result;
  }
  const pin = replicaGenerationReaders(root).acquire();
  try {
    const result = read(pin?.generation ?? null);
    if (result instanceof Promise)
      return result.then((value) => (requireReplicaRead(root), value)).finally(() => pin?.release());
    requireReplicaRead(root);
    pin?.release();
    return result;
  } catch (error) {
    pin?.release();
    throw error;
  }
}

const STAGING_CHECKPOINT_FILE = "extract.checkpoint.json";
const SHA256_STAGING_DIR_RE = /^([0-9a-f]{64})\.staging$/u;

export function readResumableStagingCheckpoint(stagingDir: string, dirName: string): ReplicaStagingCheckpoint | null {
  const match = SHA256_STAGING_DIR_RE.exec(dirName);
  if (!match) return null;
  const checkpointPath = path.join(stagingDir, STAGING_CHECKPOINT_FILE);
  if (!existsSync(checkpointPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(checkpointPath, "utf8")) as Partial<ReplicaStagingCheckpoint>;
    if (
      parsed.schema !== "fleet-replica-staging/v1" ||
      parsed.sha256 !== match[1] ||
      typeof parsed.size !== "number" ||
      !Number.isFinite(parsed.size) ||
      parsed.size <= 0 ||
      typeof parsed.repoId !== "string" ||
      parsed.repoId.length === 0 ||
      typeof parsed.ledgerGeneration !== "number" ||
      !Number.isInteger(parsed.ledgerGeneration) ||
      (parsed.phase !== "unpacking" &&
        parsed.phase !== "hydrating" &&
        parsed.phase !== "flushing" &&
        parsed.phase !== "ready")
    ) {
      return null;
    }
    return parsed as ReplicaStagingCheckpoint;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}

/** Staging directory mutation primitives owned by `task.replica-generation`. */
export async function prepareStagingDirectory(directory: string): Promise<void> {
  await /* @gate-identity state-store/task.replica-generation */ mkdir(directory, { recursive: true });
}

export async function removeStagingDirectory(directory: string): Promise<void> {
  await /* @gate-identity state-store/task.replica-generation */ rm(directory, { recursive: true, force: true });
}

export async function installStagedObjects(
  stagedObjectsDir: string,
  targetObjectsDir: string,
  quota: { remainingBytes: number },
  verifyInlineObjects = false,
): Promise<number> {
  if (!existsSync(stagedObjectsDir)) return 0;
  let skipped = 0;
  for (const prefixEntry of readdirSync(stagedObjectsDir, { withFileTypes: true })) {
    if (!prefixEntry.isDirectory() || !/^[0-9a-f]{2}$/u.test(prefixEntry.name)) continue;
    const srcPrefix = path.join(stagedObjectsDir, prefixEntry.name);
    const dstPrefix = path.join(targetObjectsDir, prefixEntry.name);
    /* @gate-identity state-store/task.replica-generation */ mkdirSync(dstPrefix, { recursive: true });
    for (const objEntry of readdirSync(srcPrefix, { withFileTypes: true })) {
      if (!objEntry.isFile() || !/^[0-9a-f]{62}$/u.test(objEntry.name)) continue;
      const srcFile = path.join(srcPrefix, objEntry.name);
      const dstFile = path.join(dstPrefix, objEntry.name);
      const size = statSync(srcFile).size;
      const sourceDigest = verifyInlineObjects ? sha256File(srcFile) : null;
      if (sourceDigest !== null && sourceDigest !== `sha256:${prefixEntry.name}${objEntry.name}`)
        throw new Error("base backup content object digest differs");
      if (quota.remainingBytes < size) {
        throw new Error("base backup exceeds disk quota");
      }
      quota.remainingBytes -= size;
      const existing = statSync(dstFile, { throwIfNoEntry: false });
      if (existing?.isFile() && existing.size === size) {
        if (sourceDigest !== null && sha256File(dstFile) !== sourceDigest)
          throw new Error("shared content object digest differs from verified backup object");
        skipped += 1;
        continue;
      }
      try {
        /* @gate-identity state-store/task.replica-generation */ renameSync(srcFile, dstFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        consumeKnownError(error);
        const temporary = `${dstFile}.tmp-${randomUUID()}`;
        try {
          /* @gate-identity state-store/task.replica-generation */ copyFileSync(srcFile, temporary);
          /* @gate-identity state-store/task.replica-generation */ renameSync(temporary, dstFile);
        } finally {
          await removeStagingDirectory(temporary);
        }
      }
    }
    syncDirectory(dstPrefix);
  }
  if (existsSync(targetObjectsDir)) {
    syncDirectory(targetObjectsDir);
    syncDirectory(path.dirname(targetObjectsDir));
  }
  return skipped;
}

export function publishStagingGeneration(input: {
  readonly root: string;
  readonly temporary: string;
  readonly checkpointPath: string;
  readonly generationDir: string;
  readonly generationId: string;
  readonly metadata: BaseBackupMetadata;
}): void {
  closeReplicaGenerationCaches(input.root);
  if (existsSync(input.checkpointPath)) {
    /* @gate-identity state-store/task.replica-generation */ rmSync(input.checkpointPath, { force: true });
  }
  // Publication cannot yield between making the directory collectible and publishing its pointer.
  /* @gate-identity state-store/task.replica-generation */ renameSync(input.temporary, input.generationDir);
  syncDirectory(path.dirname(input.generationDir));
  writeFileDurably(
    path.join(input.root, "current.json"),
    JSON.stringify({ id: input.generationId, metadata: input.metadata }),
  );
}

const DEFAULT_OBJECT_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
const OBJECT_GC_BATCH_SIZE = 64;
const QUARANTINE_EPOCH_RE = /^epoch-(?<quarantinedAt>\d+)-\d+-[0-9a-f-]+$/u;
const OBJECT_GC_COOLDOWN_MS = 5 * 60 * 1000;

export interface ReplicaObjectGcOptions {
  readonly graceMs?: number;
  readonly nowMs?: number;
}

export interface ReplicaObjectGcSweepSummary {
  readonly removed: number;
  readonly sweepClean: boolean;
  readonly nextDueAtMs: number | null;
  readonly generationId: string | null;
  readonly ledgerGeneration: number | null;
  readonly deletingMtimeMs: number | null;
  readonly quarantineMtimeMs: number | null;
}

export type ReplicaObjectGcWorkerInbound =
  | { readonly kind: "close" }
  | { readonly id: number; readonly kind: "collect"; readonly root: string; readonly options?: ReplicaObjectGcOptions };

export type ReplicaObjectGcWorkerOutbound =
  | { readonly id: number; readonly kind: "result"; readonly result: ReplicaObjectGcSweepSummary }
  | {
      readonly id: number;
      readonly kind: "error";
      readonly name: string;
      readonly message: string;
      readonly code?: string;
    };

export interface ReplicaObjectGcWorkerLike {
  postMessage(message: ReplicaObjectGcWorkerInbound): void;
  on(event: "message", listener: (message: ReplicaObjectGcWorkerOutbound) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
  ref?(): void;
  unref?(): void;
}

export interface ReplicaObjectGcWorkerPool {
  collect(root: string, options?: ReplicaObjectGcOptions): Promise<number>;
  collectDetailed(root: string, options?: ReplicaObjectGcOptions): Promise<ReplicaObjectGcSweepSummary>;
  close(): Promise<void>;
}

interface ObjectGcCleanState {
  readonly generationId: string;
  readonly ledgerGeneration: number;
  readonly nextDueAtMs: number;
  readonly deletingMtimeMs: number | null;
  readonly quarantineMtimeMs: number | null;
}

interface QueuedObjectGcJob {
  readonly root: string;
  readonly options?: ReplicaObjectGcOptions;
  readonly resolve: (summary: ReplicaObjectGcSweepSummary) => void;
  readonly reject: (error: Error) => void;
}

function canSkipReplicaObjectGcStateless(root: string): boolean {
  return (
    (!existsSync(replicaSharedObjectRoot(root)) && !existsSync(path.join(root, ".quarantine"))) ||
    !existsSync(path.join(root, "current.json")) ||
    replicaQuarantinePresent(root)
  );
}

function emptySweepSummary(removed = 0): ReplicaObjectGcSweepSummary {
  return {
    removed,
    sweepClean: false,
    nextDueAtMs: null,
    generationId: null,
    ledgerGeneration: null,
    deletingMtimeMs: null,
    quarantineMtimeMs: null,
  };
}

function directoryMtimeMs(directory: string): number | null {
  const stats = statSync(directory, { throwIfNoEntry: false });
  return stats ? stats.mtimeMs : null;
}

function hasDeletingEntries(root: string): boolean {
  const deleting = path.join(root, ".deleting");
  return existsSync(deleting) && readdirSync(deleting).length > 0;
}

function extraGenerationEntriesPresent(root: string, currentId: string): boolean {
  const generations = path.join(root, "generations");
  return (
    hasDeletingEntries(root) ||
    (existsSync(generations) &&
      readdirSync(generations, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() && entry.name !== currentId,
      ))
  );
}

function reconstructWorkerError(message: Extract<ReplicaObjectGcWorkerOutbound, { readonly kind: "error" }>): Error {
  const error = new Error(message.message) as Error & { code?: string };
  error.name = message.name;
  if (message.code !== undefined) error.code = message.code;
  return error;
}

/** Creates a bounded concurrency-1 warm worker pool with `.unref()` idle eviction and crash respawn. */
export function createReplicaObjectGcWorkerPool(options?: {
  readonly idleTimeoutMs?: number;
  readonly createWorker?: (url: URL, workerOptions: WorkerOptions) => ReplicaObjectGcWorkerLike;
}): ReplicaObjectGcWorkerPool {
  const idleTimeoutMs = options?.idleTimeoutMs ?? writerLifecyclePolicy.defaultValue.idleTimeoutMs;
  const createWorker =
    options?.createWorker ?? ((url: URL, workerOptions: WorkerOptions) => new Worker(url, workerOptions));
  const workerUrl = new URL(`./replica-object-gc-worker${path.extname(import.meta.filename)}`, import.meta.url);

  let worker: ReplicaObjectGcWorkerLike | null = null;
  let liveWorkerExits: readonly Promise<void>[] = [];
  let inFlight: {
    readonly id: number;
    readonly resolve: (summary: ReplicaObjectGcSweepSummary) => void;
    readonly reject: (error: Error) => void;
    readonly settled: Promise<void>;
    readonly markSettled: () => void;
  } | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 0;
  let closing: Promise<void> | null = null;
  const queue: QueuedObjectGcJob[] = [];

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const evictIdleWorker = (): void => {
    clearIdleTimer();
    if (!worker || inFlight !== null || queue.length > 0) return;
    const current = worker;
    worker = null;
    current.unref?.();
    current.postMessage({ kind: "close" });
  };

  const armIdleEviction = (): void => {
    clearIdleTimer();
    if (!worker || inFlight !== null || queue.length > 0) return;
    worker.unref?.();
    idleTimer = setTimeout(evictIdleWorker, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const handleWorkerTerminated = (current: ReplicaObjectGcWorkerLike, error: Error): void => {
    if (worker !== current) return;
    clearIdleTimer();
    worker = null;
    if (inFlight !== null) {
      const job = inFlight;
      inFlight = null;
      job.reject(error);
      job.markSettled();
    }
    if (queue.length > 0 && closing === null) pump();
  };

  const ensureWorker = (): ReplicaObjectGcWorkerLike => {
    if (worker) return worker;
    const current = createWorker(workerUrl, { name: "replica-obj-gc" });
    const exited = Promise.withResolvers<void>();
    liveWorkerExits = [...liveWorkerExits, exited.promise];
    worker = current;
    current.on("message", (message: ReplicaObjectGcWorkerOutbound) => {
      if (worker !== current || inFlight === null || message.id !== inFlight.id) return;
      const job = inFlight;
      inFlight = null;
      if (message.kind === "result") job.resolve(message.result);
      else job.reject(reconstructWorkerError(message));
      job.markSettled();
      if (closing === null && queue.length > 0) pump();
      else if (closing === null) armIdleEviction();
    });
    current.once("error", (error: Error) => {
      handleWorkerTerminated(current, error);
    });
    current.once("exit", (code: number) => {
      liveWorkerExits = liveWorkerExits.filter((entry) => entry !== exited.promise);
      exited.resolve();
      handleWorkerTerminated(current, new Error(`replica object GC worker exited with code ${code}`));
    });
    return current;
  };

  const pump = (): void => {
    if (inFlight !== null || queue.length === 0 || closing !== null) return;
    clearIdleTimer();
    const job = queue.shift()!;
    const current = ensureWorker();
    const id = ++nextRequestId;
    const settled = Promise.withResolvers<void>();
    inFlight = {
      id,
      resolve: job.resolve,
      reject: job.reject,
      settled: settled.promise,
      markSettled: settled.resolve,
    };
    current.ref?.();
    current.postMessage({ id, kind: "collect", root: job.root, options: job.options });
  };

  const collectDetailed = (
    root: string,
    collectOptions?: ReplicaObjectGcOptions,
  ): Promise<ReplicaObjectGcSweepSummary> => {
    if (canSkipReplicaObjectGcStateless(root)) return Promise.resolve(emptySweepSummary(0));
    const submitSweep = (): Promise<ReplicaObjectGcSweepSummary> =>
      new Promise<ReplicaObjectGcSweepSummary>((resolve, reject) => {
        queue.push({ root, options: collectOptions, resolve, reject });
        pump();
      });
    return closing ? closing.then(submitSweep) : submitSweep();
  };

  return {
    collect: (root, collectOptions) => collectDetailed(root, collectOptions).then((summary) => summary.removed),
    collectDetailed,
    close(): Promise<void> {
      if (closing) return closing;
      closing = (async () => {
        clearIdleTimer();
        while (queue.length > 0) {
          const closedError = new Error("replica object GC worker pool closed") as Error & { code?: string };
          closedError.code = "replica_object_gc_pool_closed";
          queue.shift()!.reject(closedError);
        }
        if (inFlight !== null) await inFlight.settled;
        const current = worker;
        if (current) {
          worker = null;
          current.unref?.();
          current.postMessage({ kind: "close" });
        }
        while (liveWorkerExits.length > 0) {
          await Promise.all(liveWorkerExits);
        }
      })().finally(() => {
        closing = null;
      });
      return closing;
    },
  };
}

const defaultObjectGcPool = createReplicaObjectGcWorkerPool();
const objectGcInFlight = new Map<string, Promise<void> | undefined>();
const objectGcLastStarted = new Map<string, number>();
const objectGcSkipCheckedAt = new Map<string, number | undefined>();
const objectGcCleanState = new Map<string, ObjectGcCleanState | undefined>();
const objectGcInvalidationEpoch = new Map<string, number>();

function invalidateReplicaObjectGcState(root: string): void {
  const key = path.resolve(root);
  objectGcInvalidationEpoch.set(key, (objectGcInvalidationEpoch.get(key) ?? 0) + 1);
  objectGcCleanState.set(key, undefined);
  objectGcSkipCheckedAt.set(key, undefined);
}

registerReplicaGenerationCacheCloser(invalidateReplicaObjectGcState);

/** Waits for any scheduled replica object GC sweep (and its clean-state update) to settle. */
export async function waitForScheduledReplicaObjectGc(root?: string): Promise<void> {
  if (root !== undefined) {
    await objectGcInFlight.get(path.resolve(root));
    return;
  }
  await Promise.all([...objectGcInFlight.values()].filter((entry): entry is Promise<void> => entry !== undefined));
}

/** Drains any in-flight replica object GC sweep and closes the warm pooled worker cleanly. */
export async function closeReplicaObjectGcWorkers(): Promise<void> {
  await defaultObjectGcPool.close();
  await waitForScheduledReplicaObjectGc();
  objectGcCleanState.clear();
  objectGcLastStarted.clear();
  objectGcSkipCheckedAt.clear();
  objectGcInvalidationEpoch.clear();
}

function matchedCleanSweepState(
  key: string,
  nowMs: number,
  hint?: { readonly generationId?: string; readonly ledgerGeneration?: number },
): ObjectGcCleanState | null {
  const clean = objectGcCleanState.get(key);
  if (!clean || nowMs >= clean.nextDueAtMs) return null;
  if (hint?.generationId !== undefined && hint.generationId !== clean.generationId) return null;
  if (hint?.ledgerGeneration !== undefined && hint.ledgerGeneration !== clean.ledgerGeneration) return null;
  if (hint?.generationId === undefined) {
    const retained = readRetainedGeneration(key);
    if (
      !retained ||
      retained.id !== clean.generationId ||
      retained.metadata.ledgerGeneration !== clean.ledgerGeneration
    ) {
      return null;
    }
  }
  const lastChecked = objectGcSkipCheckedAt.get(key);
  if (lastChecked !== undefined && nowMs - lastChecked < OBJECT_GC_COOLDOWN_MS) return clean;
  if (
    directoryMtimeMs(path.join(key, ".deleting")) !== clean.deletingMtimeMs ||
    directoryMtimeMs(path.join(key, ".quarantine")) !== clean.quarantineMtimeMs
  ) {
    return null;
  }
  objectGcSkipCheckedAt.set(key, nowMs);
  return clean;
}

/** Schedules replica CAS collection at cutover and retries it on later replica progress. */
export function scheduleReplicaContentObjectCollection(
  root: string,
  options?: { readonly generationId?: string; readonly ledgerGeneration?: number; readonly nowMs?: number },
): void {
  const key = path.resolve(root);
  const nowMs = options?.nowMs ?? Date.now();
  if (objectGcInFlight.get(key)) return;
  if (nowMs - (objectGcLastStarted.get(key) ?? 0) < OBJECT_GC_COOLDOWN_MS) return;
  if (matchedCleanSweepState(key, nowMs, options) !== null) return;
  if (canSkipReplicaObjectGcStateless(key)) return;
  const startEpoch = objectGcInvalidationEpoch.get(key) ?? 0;
  objectGcLastStarted.set(key, nowMs);
  const settled = defaultObjectGcPool
    .collectDetailed(key, options?.nowMs !== undefined ? { nowMs } : undefined)
    .then(
      (summary) => {
        const currentEpoch = objectGcInvalidationEpoch.get(key) ?? 0;
        const nextClean =
          summary.sweepClean &&
          currentEpoch === startEpoch &&
          summary.generationId !== null &&
          summary.ledgerGeneration !== null &&
          summary.nextDueAtMs !== null
            ? {
                generationId: summary.generationId,
                ledgerGeneration: summary.ledgerGeneration,
                nextDueAtMs: summary.nextDueAtMs,
                deletingMtimeMs: summary.deletingMtimeMs,
                quarantineMtimeMs: summary.quarantineMtimeMs,
              }
            : undefined;
        objectGcCleanState.set(key, nextClean);
        objectGcSkipCheckedAt.set(key, nextClean ? nowMs : undefined);
      },
      (error: unknown) => {
        objectGcCleanState.set(key, undefined);
        objectGcSkipCheckedAt.set(key, undefined);
        if ((error as { readonly code?: unknown } | null)?.code === "replica_object_gc_pool_closed") return;
        process.emitWarning(error instanceof Error ? error : new Error(String(error)), "replica_content_gc_failed");
      },
    )
    .finally(() => {
      if (objectGcInFlight.get(key) === settled) objectGcInFlight.set(key, undefined);
    });
  objectGcInFlight.set(key, settled);
}

function replicaLedgerPaths(root: string): string[] {
  const paths: string[] = [];
  const visit = (directory: string): void => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name === "ledger.sqlite") paths.push(full);
    }
  };
  visit(path.join(root, "generations"));
  visit(path.join(root, ".deleting"));
  return paths;
}

/** Collects old shared objects without changing the replica's canonical history. */
export function collectReplicaContentObjects(root: string, options?: ReplicaObjectGcOptions): Promise<number> {
  return defaultObjectGcPool.collect(root, options);
}

interface QuarantinedObjectCandidate {
  readonly sha256: string;
  readonly quarantined: string;
  readonly live: string;
  readonly epochPath: string;
  readonly expired: boolean;
}

interface LiveObjectCandidate {
  readonly sha256: string;
  readonly target: string;
  readonly prefixPath: string;
  readonly prefixName: string;
  readonly entryName: string;
}

function collectQuarantinedObjectCandidates(
  quarantineRoot: string,
  objectRoot: string,
  graceMs: number,
  nowMs: number,
): QuarantinedObjectCandidate[] {
  if (!existsSync(quarantineRoot)) return [];
  const candidates: QuarantinedObjectCandidate[] = [];
  for (const epoch of readdirSync(quarantineRoot, { withFileTypes: true })) {
    if (!epoch.isDirectory()) continue;
    const quarantinedAt = QUARANTINE_EPOCH_RE.exec(epoch.name)?.groups?.quarantinedAt;
    if (quarantinedAt === undefined) continue;
    const expired = nowMs - Number(quarantinedAt) >= graceMs;
    const epochPath = path.join(quarantineRoot, epoch.name);
    for (const prefix of readdirSync(epochPath, { withFileTypes: true })) {
      if (!prefix.isDirectory() || !/^[0-9a-f]{2}$/u.test(prefix.name)) continue;
      for (const entry of readdirSync(path.join(epochPath, prefix.name), { withFileTypes: true })) {
        if (!entry.isFile() || !/^[0-9a-f]{62}$/u.test(entry.name)) continue;
        candidates.push({
          sha256: `${prefix.name}${entry.name}`,
          quarantined: path.join(epochPath, prefix.name, entry.name),
          live: path.join(objectRoot, prefix.name, entry.name),
          epochPath,
          expired,
        });
      }
    }
  }
  return candidates;
}

interface LiveObjectScan {
  readonly candidates: LiveObjectCandidate[];
  readonly earliestWithinGraceExpiryMs: number | null;
}

function collectGraceExpiredLiveObjects(objectRoot: string, graceMs: number, nowMs: number): LiveObjectScan {
  if (!existsSync(objectRoot)) return { candidates: [], earliestWithinGraceExpiryMs: null };
  const candidates: LiveObjectCandidate[] = [];
  let earliestWithinGraceExpiryMs: number | null = null;
  for (const prefix of readdirSync(objectRoot, { withFileTypes: true })) {
    if (!prefix.isDirectory() || !/^[0-9a-f]{2}$/u.test(prefix.name)) continue;
    const prefixPath = path.join(objectRoot, prefix.name);
    for (const entry of readdirSync(prefixPath, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[0-9a-f]{62}$/u.test(entry.name)) continue;
      const target = path.join(prefixPath, entry.name);
      const stats = statSync(target, { throwIfNoEntry: false });
      // Rename and hard-link reuse may preserve mtime when publishing a new live object.
      if (!stats) continue;
      const latestTimestampMs = Math.max(stats.mtimeMs, stats.ctimeMs);
      if (nowMs - latestTimestampMs < graceMs) {
        const expiresAtMs = latestTimestampMs + graceMs;
        if (earliestWithinGraceExpiryMs === null || expiresAtMs < earliestWithinGraceExpiryMs) {
          earliestWithinGraceExpiryMs = expiresAtMs;
        }
        continue;
      }
      candidates.push({
        sha256: `${prefix.name}${entry.name}`,
        target,
        prefixPath,
        prefixName: prefix.name,
        entryName: entry.name,
      });
    }
  }
  return { candidates, earliestWithinGraceExpiryMs };
}

export async function collectReplicaContentObjectsInProcessWithSummary(
  root: string,
  options?: {
    readonly graceMs?: number;
    readonly nowMs?: number;
    readonly listClaimedContentObjects?: (ledgerPath: string) => Promise<readonly string[]>;
  },
): Promise<ReplicaObjectGcSweepSummary> {
  const current = readRetainedGeneration(root);
  if (current === null) return emptySweepSummary(0);
  const generations = path.join(root, "generations");
  const receiverStaging = path.join(root, "staging");
  const stagingPresent = () =>
    (existsSync(generations) &&
      readdirSync(generations, { withFileTypes: true }).some((entry) => entry.name.endsWith(".staging"))) ||
    (existsSync(receiverStaging) && readdirSync(receiverStaging).length > 0);
  if (replicaQuarantinePresent(root) || stagingPresent()) return emptySweepSummary(0);
  const cutStillCurrent = () => {
    const latest = readRetainedGeneration(root);
    return (
      latest?.id === current.id &&
      latest.metadata.ledgerGeneration === current.metadata.ledgerGeneration &&
      latest.metadata.position.history === current.metadata.position.history &&
      latest.metadata.position.sequence === current.metadata.position.sequence &&
      latest.metadata.position.revision === current.metadata.position.revision &&
      !replicaQuarantinePresent(root) &&
      !stagingPresent()
    );
  };
  const graceMs = options?.graceMs ?? DEFAULT_OBJECT_GRACE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const objectRoot = replicaSharedObjectRoot(root);
  const quarantineRoot = path.join(root, ".quarantine");
  // Capture directory mtime before scanning so any concurrent mutation mismatches the main-thread O(1) stat probe.
  const quarantineMtimeBefore = directoryMtimeMs(quarantineRoot);
  // Enumerate local quarantine and grace-expired live candidates before scanning retained SQLite
  // ledgers so steady-state sweeps with no candidates do zero `LIKE '%sha256%'` preads.
  const quarantinedObjects = collectQuarantinedObjectCandidates(quarantineRoot, objectRoot, graceMs, nowMs);
  const liveScan = collectGraceExpiredLiveObjects(objectRoot, graceMs, nowMs);
  const liveCandidates = liveScan.candidates;
  const nextDueAtMs =
    liveScan.earliestWithinGraceExpiryMs === null
      ? nowMs + graceMs
      : Math.min(liveScan.earliestWithinGraceExpiryMs, nowMs + graceMs);
  const buildCleanSummary = (): ReplicaObjectGcSweepSummary => {
    const deletingMtimeBefore = directoryMtimeMs(path.join(root, ".deleting"));
    const sweepClean =
      quarantinedObjects.length === 0 && !extraGenerationEntriesPresent(root, current.id) && cutStillCurrent();
    return {
      removed: 0,
      sweepClean,
      nextDueAtMs: sweepClean ? nextDueAtMs : null,
      generationId: current.id,
      ledgerGeneration: current.metadata.ledgerGeneration,
      deletingMtimeMs: sweepClean ? deletingMtimeBefore : null,
      quarantineMtimeMs: sweepClean ? quarantineMtimeBefore : null,
    };
  };
  if (quarantinedObjects.length === 0 && liveCandidates.length === 0) return buildCleanSummary();

  const referenced = new Set<string>();
  const ledgerPaths = new Set([current.ledgerPath, ...replicaLedgerPaths(root)]);
  const listClaims = options?.listClaimedContentObjects ?? listLedgerClaimedContentObjects;
  for (const ledgerPath of ledgerPaths) for (const sha256 of await listClaims(ledgerPath)) referenced.add(sha256);
  if (!cutStillCurrent()) return emptySweepSummary(0);

  let mutations = 0,
    removed = 0;
  const changedDirectories = new Set<string>();
  const syncObjectDirectories = (): void => {
    if (changedDirectories.size === 0) return;
    for (const directory of changedDirectories) syncDirectory(directory);
    if (existsSync(objectRoot)) {
      syncDirectory(objectRoot);
      syncDirectory(path.dirname(objectRoot));
    }
    if (existsSync(quarantineRoot)) syncDirectory(quarantineRoot);
    syncDirectory(root);
  };
  const canMutate = () => mutations < OBJECT_GC_BATCH_SIZE && cutStillCurrent();

  // A quarantine epoch records the observed ledger generation and time. Restore newly claimed
  // objects as soon as the next sweep observes them. Release requires the full quarantine period.
  for (const item of quarantinedObjects) {
    const restore = referenced.has(item.sha256);
    if (restore ? existsSync(item.live) : !item.expired) continue;
    if (!canMutate()) {
      syncObjectDirectories();
      return emptySweepSummary(removed);
    }
    if (restore) {
      /* @gate-identity state-store/task.replica-generation */
      mkdirSync(path.dirname(item.live), { recursive: true });
      /* @gate-identity state-store/task.replica-generation */
      renameSync(item.quarantined, item.live);
      changedDirectories.add(path.dirname(item.live));
    } else {
      removeFileDurably(item.quarantined, undefined, false);
      removed += 1;
    }
    mutations += 1;
    changedDirectories.add(path.dirname(item.quarantined));
    changedDirectories.add(item.epochPath);
  }

  const epochPath = path.join(quarantineRoot, `epoch-${nowMs}-${current.metadata.ledgerGeneration}-${randomUUID()}`);
  for (const candidate of liveCandidates) {
    if (referenced.has(candidate.sha256)) continue;
    if (!canMutate()) {
      syncObjectDirectories();
      return emptySweepSummary(removed);
    }
    const stats = statSync(candidate.target, { throwIfNoEntry: false });
    // Re-check stat after the async ledger scan in case a concurrent publish replaced or removed the file.
    if (!stats || nowMs - Math.max(stats.mtimeMs, stats.ctimeMs) < graceMs) continue;
    const destination = path.join(epochPath, candidate.prefixName, candidate.entryName);
    /* @gate-identity state-store/task.replica-generation */
    mkdirSync(path.dirname(destination), { recursive: true });
    /* @gate-identity state-store/task.replica-generation */
    renameSync(candidate.target, destination);
    changedDirectories.add(candidate.prefixPath);
    changedDirectories.add(path.dirname(destination));
    changedDirectories.add(epochPath);
    mutations += 1;
  }
  syncObjectDirectories();
  return mutations === 0 ? buildCleanSummary() : emptySweepSummary(removed);
}

export async function collectReplicaContentObjectsInProcess(
  root: string,
  options?: {
    readonly graceMs?: number;
    readonly nowMs?: number;
    readonly listClaimedContentObjects?: (ledgerPath: string) => Promise<readonly string[]>;
  },
): Promise<number> {
  return (await collectReplicaContentObjectsInProcessWithSummary(root, options)).removed;
}

function createGenerationReaders(root: string) {
  const pins = new Map<string, number>();
  let pendingDeletion: Promise<void> = Promise.resolve();
  const collect = (): Promise<void> => {
    const current = readRetainedGeneration(root),
      directory = path.join(root, "generations");
    if (!existsSync(directory)) return pendingDeletion;
    // Staging belongs to an install in flight; only unpinned generations other than the published one
    // go (all of them once a revocation withdrew the pointer).
    const superseded = readdirSync(directory, { withFileTypes: true }).filter(
      (entry) =>
        entry.isDirectory() && entry.name !== current?.id && !entry.name.endsWith(".staging") && !pins.get(entry.name),
    );
    if (superseded.length === 0) return pendingDeletion;
    closeReplicaGenerationCaches(root);
    // Move superseded generations out of the live namespace synchronously (O(1) rename), then
    // recursively unlink them asynchronously so cutover and pin release never block the event loop.
    const trashRoot = path.join(root, ".deleting");
    /* @gate-identity state-store/task.replica-generation */ mkdirSync(trashRoot, { recursive: true });
    const pending: string[] = [];
    for (const entry of superseded) {
      const source = path.join(directory, entry.name);
      const destination = path.join(trashRoot, `${entry.name}-${randomUUID()}`);
      /* @gate-identity state-store/task.replica-generation */ renameSync(source, destination);
      pending.push(destination);
    }
    syncDirectory(directory);
    syncDirectory(trashRoot);
    pendingDeletion = pendingDeletion.then(() =>
      Promise.all(pending.map((directoryPath) => removeStagingDirectory(directoryPath))).then(() => {
        invalidateReplicaObjectGcState(root);
      }),
    );
    return pendingDeletion;
  };
  /**
   * Removes corrupt/unrecognized staging and retired cut/pull artifacts, while preserving valid
   * resumable `<sha256>.staging` directories across daemon restarts unless `preserveResumable` is false.
   * A reconnect (`preserveResumable`) also keeps `staging/<uuid>-objects` so the next receiver can
   * reuse objects already fsynced there. Revoke and explicit resync pass `preserveResumable: false`
   * and delete those directories with the rest of staging.
   */
  const discardStaging = async (options?: { readonly preserveResumable?: boolean }): Promise<void> => {
    const preserveResumable = options?.preserveResumable !== false;
    const directory = path.join(root, "generations");
    if (existsSync(directory))
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.endsWith(".staging")) continue;
        const stagingDir = path.join(directory, entry.name);
        if (preserveResumable && readResumableStagingCheckpoint(stagingDir, entry.name) !== null) continue;
        await /* @gate-identity state-store/task.replica-generation */ rm(stagingDir, {
          recursive: true,
          force: true,
        });
      }
    const receiverStaging = path.join(root, "staging");
    const retainedObjectDirs =
      preserveResumable && existsSync(receiverStaging)
        ? readdirSync(receiverStaging, { withFileTypes: true }).filter(
            (entry) => entry.isDirectory() && isInterruptedObjectStagingName(entry.name),
          )
        : [];
    if (retainedObjectDirs.length === 0) {
      await removeStagingDirectory(receiverStaging);
    } else {
      const newest = retainedObjectDirs
        .map((entry) => ({ name: entry.name, modifiedAt: statSync(path.join(receiverStaging, entry.name)).mtimeMs }))
        .sort((left, right) => right.modifiedAt - left.modifiedAt || right.name.localeCompare(left.name))[0]!;
      const retained = new Set([newest.name]);
      for (const entry of readdirSync(receiverStaging, { withFileTypes: true })) {
        if (retained.has(entry.name)) continue;
        await removeStagingDirectory(path.join(receiverStaging, entry.name));
      }
    }
    // Wait for background generation unlinks under `.deleting` before removing `.deleting` itself;
    // on Windows concurrent rmdir of parent and child raises EPERM.
    await pendingDeletion.catch(consumeKnownError);
    await removeStagingDirectory(path.join(root, ".deleting"));
    invalidateReplicaObjectGcState(root);
    // An edge upgraded in place still holds the retired layout under the same view path.
    const pointer = path.join(root, "current.json");
    if (existsSync(pointer) && readRetainedGeneration(root) === null)
      await /* @gate-identity state-store/task.replica-generation */ rm(pointer, { force: true });
    for (const name of RETIRED_VIEW_ENTRIES)
      await /* @gate-identity state-store/task.replica-generation */ rm(path.join(root, name), {
        recursive: true,
        force: true,
      });
    const repository = path.dirname(path.dirname(root));
    for (const name of RETIRED_REPOSITORY_ENTRIES)
      await /* @gate-identity state-store/task.replica-generation */ rm(path.join(repository, name), {
        recursive: true,
        force: true,
      });
  };
  return {
    hasPins: () => pins.size > 0,
    retainedGeneration: () => readRetainedGeneration(root),
    acquire(): { readonly generation: ReplicaGeneration; readonly release: () => void } | null {
      const current = readReplicaGeneration(root);
      if (current === null) return null;
      pins.set(current.id, (pins.get(current.id) ?? 0) + 1);
      let released = false;
      return {
        generation: current,
        release: () => {
          if (released) return;
          released = true;
          const remaining = pins.get(current.id)! - 1;
          if (remaining > 0) {
            pins.set(current.id, remaining);
            return;
          }
          pins.delete(current.id);
          if (readRetainedGeneration(root)?.id !== current.id) void collect();
        },
      };
    },
    collect,
    discardStaging,
  };
}
