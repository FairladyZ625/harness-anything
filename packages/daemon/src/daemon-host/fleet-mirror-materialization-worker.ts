import path from "node:path";
import { isMainThread, parentPort, Worker, type WorkerOptions } from "node:worker_threads";
import { consumeKnownError } from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { registerReplicaGenerationCacheCloser } from "../fleet-sync/fleet/replica-generation.ts";
import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";
import {
  applyFleetMirrorCut,
  closeFleetMirrorCaches,
  type FleetConflictTrigger,
  type FleetMirrorApplyResult,
} from "./fleet-edge-mirror.ts";

export interface FleetMirrorMaterializationInput {
  readonly viewRoot: string;
  readonly repoId: string;
  readonly workspaceRoot: string;
  readonly trigger?: FleetConflictTrigger | "replica-confirmed";
  readonly viewId?: string;
  readonly changedPaths?: readonly string[];
}

type WorkerConstructor = new (url: string | URL, options: WorkerOptions) => Worker;
type WorkerRequest =
  | (FleetMirrorMaterializationInput & { readonly kind: "materialize" })
  | { readonly kind: "close-caches"; readonly viewDir?: string };
type WorkerResponse =
  | { readonly kind: "result"; readonly result: FleetMirrorApplyResult }
  | {
      readonly kind: "error";
      readonly name: string;
      readonly message: string;
      readonly code?: string;
      readonly dirtyPaths?: readonly string[];
    };

interface PooledMaterializationWorker {
  readonly worker: Worker;
  readonly generation: number;
  busy: boolean;
  dead: boolean;
  lastRepoId: string | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  active: {
    readonly resolve: (result: FleetMirrorApplyResult) => void;
    readonly reject: (error: Error) => void;
  } | null;
  terminating: Promise<void> | null;
}

const setDelete = Set.prototype.delete;
const materializationWorkerConcurrency = daemonRuntimePolicy.defaultValue.daemon.mirrorMaterializationConcurrency;
export const MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS =
  daemonRuntimePolicy.defaultValue.daemon.mirrorMaterializationIdleTimeoutMs;
const materializationWorkerUrl = new URL(
  `./fleet-mirror-materialization-worker${path.extname(import.meta.filename)}`,
  import.meta.url,
);

function workerExecArgv(): string[] {
  return process.execArgv.filter(
    (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
  );
}

function reconstructWorkerError(message: Extract<WorkerResponse, { readonly kind: "error" }>): Error {
  const error = new Error(message.message) as Error & { code?: string; dirtyPaths?: readonly string[] };
  error.name = message.name;
  if (message.code) error.code = message.code;
  if (message.dirtyPaths) error.dirtyPaths = message.dirtyPaths;
  return error;
}

export function createFleetMirrorMaterializationWorkerPool(
  options: {
    readonly concurrency?: number;
    readonly idleTimeoutMs?: number;
    readonly pooled?: boolean;
    readonly spawnWorker?: WorkerConstructor;
  } = {},
) {
  const pooled = options.pooled !== false;
  const concurrency = Math.max(1, options.concurrency ?? materializationWorkerConcurrency);
  const idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? MATERIALIZATION_WORKER_IDLE_TIMEOUT_MS);
  const spawnWorker = options.spawnWorker ?? Worker;
  const pool: PooledMaterializationWorker[] = [];
  const inFlight = new Set<{ readonly generation: number; readonly settled: Promise<void> }>();
  const retiring = new Set<{ readonly generation: number; readonly done: Promise<void> }>();
  const waiting: Array<{ readonly generation: number; readonly start: () => void }> = [];
  let activeSlots = 0;
  let closingGeneration = 0;

  function withSlot<T>(generation: number, work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        activeSlots += 1;
        void Promise.resolve()
          .then(work)
          .finally(() => {
            activeSlots -= 1;
            const next = waiting.shift();
            if (next) next.start();
          })
          .then(resolve, reject);
      };
      if (activeSlots < concurrency) start();
      else waiting.push({ generation, start });
    });
  }

  function hasQueuedGeneration(generation: number): boolean {
    return waiting.some((item) => item.generation === generation);
  }

  function removeFromPool(entry: PooledMaterializationWorker): void {
    const index = pool.indexOf(entry);
    if (index >= 0) pool.splice(index, 1);
  }

  function retireEntry(entry: PooledMaterializationWorker): Promise<void> {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.dead = true;
    removeFromPool(entry);
    if (entry.terminating === null) {
      entry.terminating = Promise.resolve(entry.worker.terminate()).then(
        () => undefined,
        () => undefined,
      );
      const tracked = { generation: entry.generation, done: entry.terminating };
      retiring.add(tracked);
      entry.terminating = entry.terminating.finally(() => {
        setDelete.call(retiring, tracked);
      });
    }
    return entry.terminating;
  }

  function failEntry(entry: PooledMaterializationWorker, error: Error): void {
    const active = entry.active;
    entry.active = null;
    void retireEntry(entry);
    active?.reject(error);
  }

  function spawnEntry(generation: number): PooledMaterializationWorker {
    const worker = new spawnWorker(materializationWorkerUrl, {
      name: "fleet-mirror-mat",
      workerData: { kind: "fleet-mirror-materialization" },
      execArgv: workerExecArgv(),
    });
    if (spawnWorker === Worker) labelWorkerMemory(worker, "fleet-mirror-mat");
    const entry: PooledMaterializationWorker = {
      worker,
      generation,
      busy: true,
      dead: false,
      lastRepoId: null,
      idleTimer: null,
      active: null,
      terminating: null,
    };
    worker.on("message", (message: WorkerResponse) => {
      const active = entry.active;
      if (!active) return;
      entry.active = null;
      if (message.kind === "result") active.resolve(message.result);
      else active.reject(reconstructWorkerError(message));
    });
    worker.on("error", (error) => {
      failEntry(entry, error instanceof Error ? error : new Error(String(error)));
    });
    worker.on("exit", (code) => {
      failEntry(entry, new Error(`fleet mirror materialization worker exited ${code} without a result`));
    });
    pool.push(entry);
    return entry;
  }

  function acquireEntry(repoId: string, generation: number): PooledMaterializationWorker {
    let chosen: PooledMaterializationWorker | undefined;
    for (let index = pool.length - 1; index >= 0; index -= 1) {
      const candidate = pool[index]!;
      if (candidate.busy || candidate.dead || candidate.generation !== generation) continue;
      if (candidate.lastRepoId === repoId) {
        chosen = candidate;
        break;
      }
      if (chosen === undefined) chosen = candidate;
    }
    if (!chosen) return spawnEntry(generation);
    if (chosen.idleTimer !== null) {
      clearTimeout(chosen.idleTimer);
      chosen.idleTimer = null;
    }
    chosen.busy = true;
    chosen.worker.ref?.();
    return chosen;
  }

  function releaseEntry(entry: PooledMaterializationWorker): Promise<void> | undefined {
    entry.busy = false;
    if (entry.dead || !pooled) return retireEntry(entry);
    if (entry.generation !== closingGeneration) {
      if (!hasQueuedGeneration(entry.generation)) return retireEntry(entry);
      entry.worker.unref?.();
      return undefined;
    }
    removeFromPool(entry);
    pool.push(entry);
    entry.worker.unref?.();
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy && !entry.dead) void retireEntry(entry);
    }, idleTimeoutMs);
    entry.idleTimer.unref?.();
    return undefined;
  }

  function materialize(input: FleetMirrorMaterializationInput): Promise<FleetMirrorApplyResult> {
    const requestGeneration = closingGeneration;
    const operation = withSlot(requestGeneration, () => {
      const entry = acquireEntry(input.repoId, requestGeneration);
      entry.lastRepoId = input.repoId;
      const request = new Promise<FleetMirrorApplyResult>((resolve, reject) => {
        entry.active = { resolve, reject };
        void Promise.resolve()
          .then(() => entry.worker.postMessage({ kind: "materialize", ...input } satisfies WorkerRequest))
          .then(undefined, (error: unknown) => {
            failEntry(entry, error instanceof Error ? error : new Error(String(error)));
          });
      });
      return request.finally(() => releaseEntry(entry));
    });
    const tracked = {
      generation: requestGeneration,
      settled: operation.then(
        () => undefined,
        () => undefined,
      ),
    };
    inFlight.add(tracked);
    return operation.finally(() => {
      setDelete.call(inFlight, tracked);
    });
  }

  function closeCaches(viewDir?: string): void {
    const message: WorkerRequest = viewDir === undefined ? { kind: "close-caches" } : { kind: "close-caches", viewDir };
    for (const entry of [...pool]) {
      if (entry.dead) continue;
      void Promise.resolve()
        .then(() => entry.worker.postMessage(message))
        .then(undefined, (error: unknown) => {
          failEntry(entry, error instanceof Error ? error : new Error(String(error)));
        });
    }
  }

  async function close(): Promise<void> {
    const closeCutoff = closingGeneration;
    closingGeneration += 1;
    const pendingInFlight = [...inFlight].filter((item) => item.generation <= closeCutoff).map((item) => item.settled);
    const terminations: Promise<void>[] = [];
    for (const entry of [...pool]) {
      if (entry.generation <= closeCutoff && !entry.busy && !hasQueuedGeneration(entry.generation)) {
        terminations.push(retireEntry(entry));
      }
    }
    if (pendingInFlight.length > 0) await Promise.allSettled(pendingInFlight);
    for (const entry of [...pool]) {
      if (entry.generation <= closeCutoff) terminations.push(retireEntry(entry));
    }
    for (const item of retiring) {
      if (item.generation <= closeCutoff) terminations.push(item.done);
    }
    await Promise.allSettled(terminations);
  }

  return {
    materialize,
    closeCaches,
    close,
    size: () => pool.length,
  };
}

const defaultMaterializationPool = createFleetMirrorMaterializationWorkerPool();

if (isMainThread) {
  registerReplicaGenerationCacheCloser((viewDir) => {
    defaultMaterializationPool.closeCaches(viewDir);
  });
}

export function closeFleetMirrorMaterializationWorkers(): Promise<void> {
  return defaultMaterializationPool.close();
}

export function applyFleetMirrorCutInWorker(
  input: FleetMirrorMaterializationInput,
  spawnWorker: WorkerConstructor = Worker,
): Promise<FleetMirrorApplyResult> {
  if (spawnWorker === Worker) return defaultMaterializationPool.materialize(input);
  return runIsolatedMaterializationWorker(input, spawnWorker);
}

function runIsolatedMaterializationWorker(
  input: FleetMirrorMaterializationInput,
  spawnWorker: WorkerConstructor,
): Promise<FleetMirrorApplyResult> {
  const pool = createFleetMirrorMaterializationWorkerPool({
    pooled: false,
    spawnWorker,
  });
  return pool.materialize(input).finally(() => pool.close());
}

if (!isMainThread) {
  parentPort?.on("message", (message: WorkerRequest) => {
    if (message.kind === "close-caches") {
      closeFleetMirrorCaches(message.viewDir);
      return;
    }
    try {
      const { viewRoot, repoId, workspaceRoot, trigger = "replica-confirmed", viewId, changedPaths } = message;
      const result = applyFleetMirrorCut(viewRoot, repoId, workspaceRoot, trigger, {
        ...(viewId !== undefined ? { viewId } : {}),
        changedPaths,
      });
      parentPort?.postMessage({ kind: "result", result } satisfies WorkerResponse);
    } catch (error) {
      consumeKnownError(error);
      const value = error instanceof Error ? error : new Error(String(error));
      parentPort?.postMessage({
        kind: "error",
        name: value.name,
        message: value.message,
        ...(typeof (value as Error & { code?: unknown }).code === "string"
          ? { code: (value as Error & { code: string }).code }
          : {}),
        ...(Array.isArray((value as Error & { dirtyPaths?: unknown }).dirtyPaths)
          ? { dirtyPaths: (value as Error & { dirtyPaths: readonly string[] }).dirtyPaths }
          : {}),
      } satisfies WorkerResponse);
    }
  });
}
