import { randomUUID } from "node:crypto";
import path from "node:path";
import { Worker, type MessagePort, type WorkerOptions } from "node:worker_threads";
import { type applyLedgerBackupRetention, type LedgerBackupRetentionPolicyV1 } from "@harness-anything/storage";
import { DEFAULT_BACKUP_EXECUTION_LIMIT_MS } from "@harness-anything/kernel";
import { writerLifecyclePolicy } from "@harness-anything/kernel/internal/domain/writer-lifecycle-policy.ts";
import { labelWorkerMemory } from "../writer-cell/daemon-diagnostics-memory.ts";

export interface BackupVerification {
  readonly rootDir: string;
  readonly backupDir: string;
  readonly backupRoot: string;
  readonly now: string;
  readonly policy: LedgerBackupRetentionPolicyV1;
}
export interface BackupVerificationResult {
  readonly reusedSnapshot: boolean;
  readonly bytes: number;
  readonly backupMs: number;
  readonly captureMs: number;
  /** Files the writer-held capture copied: the ones that changed after the pre-cut stage. */
  readonly captureCopiedFiles: number;
  readonly drillMs: number;
  readonly cleanupMs: number;
  readonly retention: ReturnType<typeof applyLedgerBackupRetention>;
}
export type BackupWorkerMessage =
  | { readonly id?: number; readonly kind: "prepared" }
  | { readonly id?: number; readonly kind: "captured" }
  | { readonly id?: number; readonly kind: "aborted" }
  | { readonly id?: number; readonly kind: "result"; readonly result: BackupVerificationResult }
  | {
      readonly id?: number;
      readonly kind: "error";
      readonly name: string;
      readonly message: string;
      readonly code?: string;
    };

export type BackupWorkerInbound =
  | { readonly kind: "close" }
  | { readonly id: number; readonly kind: "run"; readonly input: BackupVerification }
  | { readonly id: number; readonly kind: "capture" }
  | { readonly id: number; readonly kind: "abort" };

export interface ScheduleBackupWorkerLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (message: BackupWorkerMessage) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
  ref?(): void;
  unref?(): void;
}

export interface ScheduleBackupWorkerPool {
  executeBackup(
    input: BackupVerification,
    runSnapshot: <T>(work: () => T | PromiseLike<T>, signal?: AbortSignal) => Promise<T>,
    executionLimitMs?: number,
  ): Promise<BackupVerificationResult>;
  close(): Promise<void>;
}

interface SerializedBackupError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

interface QueuedBackupJob {
  readonly input: BackupVerification;
  readonly runSnapshot: <T>(work: () => T | PromiseLike<T>, signal?: AbortSignal) => Promise<T>;
  readonly executionLimitMs: number;
  readonly expiresAt: number;
  readonly resolve: (result: BackupVerificationResult) => void;
  readonly reject: (error: Error) => void;
  deadline: ReturnType<typeof setTimeout> | null;
  active: InFlightBackupJob | null;
  finished: boolean;
}

interface InFlightBackupJob {
  readonly id: number;
  readonly worker: ScheduleBackupWorkerLike;
  readonly prepared: PromiseWithResolvers<void>;
  readonly captured: PromiseWithResolvers<void>;
  readonly workerDone: PromiseWithResolvers<void>;
  readonly captureDone: PromiseWithResolvers<void>;
  readonly grantAborter: AbortController;
  readonly settled: Promise<void>;
  readonly markSettled: () => void;
  captureSent: boolean;
  workerFinished: boolean;
  result: BackupVerificationResult | undefined;
  failure: Error | undefined;
}

const SCHEDULE_BACKUP_BRIDGE_SCHEMA = "harness-schedule-backup-bridge/v1";
const mapDelete = Map.prototype.delete;

type ScheduleBackupBridgeWorkerMessage =
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "start";
      readonly jobId: string;
      readonly input: BackupVerification;
      readonly executionLimitMs: number;
    }
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "capture";
      readonly jobId: string;
    }
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "snapshot-error";
      readonly jobId: string;
      readonly error: SerializedBackupError;
    };

type ScheduleBackupBridgeHostMessage =
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "prepared";
      readonly jobId: string;
    }
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "captured";
      readonly jobId: string;
      readonly error?: SerializedBackupError;
    }
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "result";
      readonly jobId: string;
      readonly result: BackupVerificationResult;
    }
  | {
      readonly schema: typeof SCHEDULE_BACKUP_BRIDGE_SCHEMA;
      readonly kind: "error";
      readonly jobId: string;
      readonly error: SerializedBackupError;
    };

function serializeBackupError(error: unknown): SerializedBackupError {
  const value = error instanceof Error ? error : new Error(String(error));
  const code =
    typeof (value as Error & { code?: unknown }).code === "string"
      ? (value as Error & { code: string }).code
      : undefined;
  return {
    name: value.name,
    message: value.message,
    ...(code !== undefined ? { code } : {}),
  };
}

function deserializeBackupError(payload: SerializedBackupError): Error {
  const error = new Error(payload.message) as Error & { code?: string };
  error.name = payload.name;
  if (payload.code !== undefined) error.code = payload.code;
  return error;
}

function backupWorkerUrl(): URL {
  return new URL(`./schedule-builtin-executor${path.extname(import.meta.filename)}`, import.meta.url);
}

function backupWorkerOptions(pooled: boolean): WorkerOptions {
  return {
    name: "schedule-backup",
    workerData: pooled ? { kind: "ledger-backup-verification", pooled: true } : { kind: "ledger-backup-verification" },
    execArgv: process.execArgv.filter(
      (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
    ),
  };
}

function armBackupExecutionDeadline(
  executionLimitMs: number,
  onTimeout: (timeoutError: Error) => Pick<ScheduleBackupWorkerLike, "terminate"> | null,
  onTerminateError: (error: Error) => void,
): ReturnType<typeof setTimeout> {
  const deadline = setTimeout(() => {
    const timeoutError = new Error(`backup worker exceeded ${executionLimitMs}ms execution limit`);
    const activeWorker = onTimeout(timeoutError);
    if (!activeWorker) return;
    // Reject capture only after exit: releasing the writer while a worker can still
    // copy live source would let a later capture overlap an abandoned executor.
    void activeWorker.terminate().catch((error: unknown) => {
      onTerminateError(error instanceof Error ? error : new Error(String(error)));
    });
  }, executionLimitMs);
  deadline.unref?.();
  return deadline;
}

function spawnDefaultBackupWorker(url: URL, options: WorkerOptions): ScheduleBackupWorkerLike {
  const created = new Worker(url, options);
  return created instanceof Worker ? labelWorkerMemory(created, "schedule-backup") : created;
}

/** Creates a bounded concurrency-1 warm schedule-backup worker pool with `.unref()` idle eviction and crash recovery. */
export function createScheduleBackupWorkerPool(options?: {
  readonly idleTimeoutMs?: number;
  readonly createWorker?: (url: URL, workerOptions: WorkerOptions) => ScheduleBackupWorkerLike;
}): ScheduleBackupWorkerPool {
  const idleTimeoutMs = options?.idleTimeoutMs ?? writerLifecyclePolicy.defaultValue.idleTimeoutMs;
  const createWorker = options?.createWorker ?? spawnDefaultBackupWorker;
  const workerUrl = backupWorkerUrl();

  let worker: ScheduleBackupWorkerLike | null = null;
  let liveWorkerExits: readonly Promise<void>[] = [];
  let inFlight: InFlightBackupJob | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 0;
  let closing: Promise<void> | null = null;
  const queue: QueuedBackupJob[] = [];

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
    current.postMessage({ kind: "close" } satisfies BackupWorkerInbound);
  };

  const armIdleEviction = (): void => {
    clearIdleTimer();
    if (!worker || inFlight !== null || queue.length > 0 || closing !== null) return;
    worker.unref?.();
    idleTimer = setTimeout(evictIdleWorker, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const failJobState = (job: InFlightBackupJob, error: Error): void => {
    if (!job.failure) job.failure = error;
    job.workerFinished = true;
    job.prepared.reject(job.failure);
    job.captured.reject(job.failure);
    if (!job.captureSent) {
      job.grantAborter.abort(job.failure);
      job.captureDone.resolve();
    }
    job.workerDone.resolve();
  };

  const handleWorkerTerminated = (current: ScheduleBackupWorkerLike, error: Error): void => {
    if (worker === current) {
      clearIdleTimer();
      worker = null;
    }
    if (inFlight !== null && inFlight.worker === current) {
      failJobState(inFlight, error);
    }
  };

  const ensureWorker = (): ScheduleBackupWorkerLike => {
    if (worker) return worker;
    const current = createWorker(workerUrl, backupWorkerOptions(true));
    const exited = Promise.withResolvers<void>();
    liveWorkerExits = [...liveWorkerExits, exited.promise];
    worker = current;
    current.on("message", (message: BackupWorkerMessage) => {
      if (inFlight === null || inFlight.worker !== current) return;
      if (message.id !== undefined && message.id !== inFlight.id) return;
      if (message.kind === "prepared") {
        inFlight.prepared.resolve();
      } else if (message.kind === "captured") {
        inFlight.captured.resolve();
      } else if (message.kind === "aborted") {
        inFlight.prepared.resolve();
        inFlight.captured.reject(inFlight.failure ?? new Error("backup capture aborted"));
        inFlight.workerFinished = true;
        inFlight.workerDone.resolve();
      } else if (message.kind === "result") {
        inFlight.prepared.resolve();
        inFlight.captured.resolve();
        inFlight.result = message.result;
        inFlight.workerFinished = true;
        inFlight.workerDone.resolve();
      } else if (message.kind === "error") {
        failJobState(inFlight, deserializeBackupError(message));
      }
    });
    current.once("error", (error: Error) => {
      handleWorkerTerminated(current, error);
    });
    current.once("exit", (code: number) => {
      liveWorkerExits = liveWorkerExits.filter((entry) => entry !== exited.promise);
      exited.resolve();
      handleWorkerTerminated(current, new Error(`backup worker exited ${code} without a result`));
    });
    return current;
  };

  const pump = (): void => {
    if (inFlight !== null || queue.length === 0 || closing !== null) return;
    clearIdleTimer();
    let job: QueuedBackupJob | undefined;
    while (queue.length > 0) {
      const candidate = queue.shift()!;
      if (candidate.finished) continue;
      if (Date.now() >= candidate.expiresAt) {
        if (candidate.deadline !== null) {
          clearTimeout(candidate.deadline);
          candidate.deadline = null;
        }
        candidate.finished = true;
        candidate.reject(new Error(`backup worker exceeded ${candidate.executionLimitMs}ms execution limit`));
        continue;
      }
      job = candidate;
      break;
    }
    if (!job) {
      armIdleEviction();
      return;
    }
    const current = ensureWorker();
    const id = ++nextRequestId;
    const prepared = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    const workerDone = Promise.withResolvers<void>();
    const captureDone = Promise.withResolvers<void>();
    const grantAborter = new AbortController();
    const settled = Promise.withResolvers<void>();

    const jobState: InFlightBackupJob = {
      id,
      worker: current,
      prepared,
      captured,
      workerDone,
      captureDone,
      grantAborter,
      settled: settled.promise,
      markSettled: settled.resolve,
      captureSent: false,
      workerFinished: false,
      result: undefined,
      failure: undefined,
    };
    job.active = jobState;
    inFlight = jobState;
    current.ref?.();

    const capture = prepared.promise.then(() =>
      job.runSnapshot(() => {
        if (jobState.failure) throw jobState.failure;
        jobState.captureSent = true;
        current.postMessage({ id, kind: "capture" } satisfies BackupWorkerInbound);
        return captured.promise;
      }, grantAborter.signal),
    );
    void capture.then(
      () => {
        jobState.captureDone.resolve();
      },
      (error: unknown) => {
        const normalized = error instanceof Error ? error : new Error(String(error));
        if (!jobState.failure) jobState.failure = normalized;
        if (!jobState.captureSent && !jobState.workerFinished && worker === current) {
          current.postMessage({ id, kind: "abort" } satisfies BackupWorkerInbound);
        }
        jobState.captureDone.resolve();
      },
    );

    current.postMessage({ id, kind: "run", input: job.input } satisfies BackupWorkerInbound);

    void Promise.allSettled([
      jobState.captureDone.promise,
      prepared.promise,
      captured.promise,
      workerDone.promise,
    ]).then(() => {
      if (job.deadline !== null) {
        clearTimeout(job.deadline);
        job.deadline = null;
      }
      job.finished = true;
      job.active = null;
      if (inFlight === jobState) inFlight = null;
      if (jobState.failure) job.reject(jobState.failure);
      else if (jobState.result !== undefined) job.resolve(jobState.result);
      else job.reject(new Error("backup worker completed without a result"));
      jobState.markSettled();
      if (closing === null && queue.length > 0) pump();
      else if (closing === null) armIdleEviction();
    });
  };

  return {
    executeBackup(
      input,
      runSnapshot,
      executionLimitMs = DEFAULT_BACKUP_EXECUTION_LIMIT_MS,
    ): Promise<BackupVerificationResult> {
      return new Promise<BackupVerificationResult>((resolve, reject) => {
        const job: QueuedBackupJob = {
          input,
          runSnapshot,
          executionLimitMs,
          expiresAt: Date.now() + executionLimitMs,
          resolve,
          reject,
          deadline: null,
          active: null,
          finished: false,
        };
        job.deadline = armBackupExecutionDeadline(
          executionLimitMs,
          (timeoutError) => {
            if (job.finished) return null;
            const active = job.active;
            if (active === null) {
              job.finished = true;
              job.deadline = null;
              const index = queue.indexOf(job);
              if (index >= 0) queue.splice(index, 1);
              job.reject(timeoutError);
              return null;
            }
            if (inFlight !== active || active.workerFinished) return null;
            if (!active.failure) active.failure = timeoutError;
            if (worker === active.worker) {
              clearIdleTimer();
              worker = null;
            }
            if (!active.captureSent) {
              active.grantAborter.abort(active.failure);
            }
            return active.worker;
          },
          (error) => {
            if (job.active) handleWorkerTerminated(job.active.worker, error);
          },
        );
        const enqueueBackup = (): void => {
          if (job.finished) return;
          queue.push(job);
          pump();
        };
        if (closing) void closing.then(enqueueBackup);
        else enqueueBackup();
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      closing = (async () => {
        clearIdleTimer();
        while (queue.length > 0) {
          const queued = queue.shift()!;
          if (queued.deadline !== null) {
            clearTimeout(queued.deadline);
            queued.deadline = null;
          }
          queued.finished = true;
          const closedError = new Error("schedule backup worker pool closed") as Error & { code?: string };
          closedError.code = "schedule_backup_pool_closed";
          queued.reject(closedError);
        }
        if (inFlight !== null) await inFlight.settled;
        const current = worker;
        if (current) {
          worker = null;
          current.unref?.();
          current.postMessage({ kind: "close" } satisfies BackupWorkerInbound);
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

const defaultScheduleBackupPool = createScheduleBackupWorkerPool();
const attachedBackupBridgeHosts = new WeakSet<object>();

let bridgedBackupRunner: ScheduleBackupWorkerPool["executeBackup"] | null = null;

export function isScheduleBackupBridgeMessage(message: unknown): boolean {
  return (
    message !== null &&
    typeof message === "object" &&
    (message as { schema?: unknown }).schema === SCHEDULE_BACKUP_BRIDGE_SCHEMA
  );
}

/**
 * Main-thread bridge endpoint for `repo-orchestration` worker threads: forwards backup jobs from every
 * SQLite shard and dedicated PG orchestration worker into the daemon's single concurrency-1 backup pool.
 */
export function attachScheduleBackupHostBridge(
  host: Pick<Worker, "on" | "once" | "postMessage">,
  pool: ScheduleBackupWorkerPool = defaultScheduleBackupPool,
): void {
  if (attachedBackupBridgeHosts.has(host)) return;
  attachedBackupBridgeHosts.add(host);
  let hostExited = false;
  const activeSnapshots = new Map<string, PromiseWithResolvers<void>>();
  host.on("message", (raw: unknown) => {
    if (!isScheduleBackupBridgeMessage(raw)) return;
    const message = raw as ScheduleBackupBridgeWorkerMessage;
    if (message.kind === "capture") {
      const pending = activeSnapshots.get(message.jobId);
      if (pending) {
        mapDelete.call(activeSnapshots, message.jobId);
        pending.resolve();
      }
      return;
    }
    if (message.kind === "snapshot-error") {
      const pending = activeSnapshots.get(message.jobId);
      if (pending) {
        mapDelete.call(activeSnapshots, message.jobId);
        pending.reject(deserializeBackupError(message.error));
      }
      return;
    }
    if (message.kind !== "start") return;
    const { jobId, input, executionLimitMs } = message;
    void pool
      .executeBackup(
        input,
        (work, signal) => {
          if (hostExited) return Promise.reject(new Error("RepoOrchestrationWorker exited during schedule backup"));
          if (signal?.aborted) {
            const reason = signal.reason;
            return Promise.reject(reason instanceof Error ? reason : new Error(String(reason ?? "backup aborted")));
          }
          const captureGranted = Promise.withResolvers<void>();
          let grantAccepted = false;
          const onAbort = (): void => {
            if (activeSnapshots.get(jobId) === captureGranted) {
              mapDelete.call(activeSnapshots, jobId);
            }
            const reason = signal?.reason;
            captureGranted.reject(
              reason instanceof Error ? reason : new Error(String(reason ?? "backup capture aborted")),
            );
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          activeSnapshots.set(jobId, captureGranted);
          host.postMessage({
            schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
            kind: "prepared",
            jobId,
          } satisfies ScheduleBackupBridgeHostMessage);
          return captureGranted.promise
            .then(() => {
              signal?.removeEventListener("abort", onAbort);
              grantAccepted = true;
              return work();
            })
            .then(
              (value) => {
                if (!hostExited) {
                  host.postMessage({
                    schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
                    kind: "captured",
                    jobId,
                  } satisfies ScheduleBackupBridgeHostMessage);
                }
                return value;
              },
              (error: unknown) => {
                signal?.removeEventListener("abort", onAbort);
                if (activeSnapshots.get(jobId) === captureGranted) {
                  mapDelete.call(activeSnapshots, jobId);
                }
                if (!hostExited && grantAccepted) {
                  host.postMessage({
                    schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
                    kind: "captured",
                    jobId,
                    error: serializeBackupError(error),
                  } satisfies ScheduleBackupBridgeHostMessage);
                }
                throw error;
              },
            );
        },
        executionLimitMs,
      )
      .then(
        (result) => {
          if (!hostExited) {
            host.postMessage({
              schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
              kind: "result",
              jobId,
              result,
            } satisfies ScheduleBackupBridgeHostMessage);
          }
        },
        (error: unknown) => {
          if (!hostExited) {
            host.postMessage({
              schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
              kind: "error",
              jobId,
              error: serializeBackupError(error),
            } satisfies ScheduleBackupBridgeHostMessage);
          }
        },
      );
  });
  host.once("exit", () => {
    hostExited = true;
    const exitError = new Error("RepoOrchestrationWorker exited during schedule backup");
    for (const pending of activeSnapshots.values()) pending.reject(exitError);
    activeSnapshots.clear();
  });
}

/**
 * Creates a worker-side bridge runner bound to one MessagePort. Each orchestration worker installs one
 * runner for its lifetime via `installScheduleBackupWorkerBridge`.
 */
export function createScheduleBackupBridgeRunner(port: Pick<MessagePort, "on" | "postMessage">): {
  readonly executeBackup: ScheduleBackupWorkerPool["executeBackup"];
  readonly close: () => void;
} {
  const jobs = new Map<
    string,
    {
      readonly runSnapshot: <T>(work: () => T | PromiseLike<T>) => Promise<T>;
      captured: PromiseWithResolvers<void> | null;
      capturedSettled: boolean;
      terminalError: Error | null;
      readonly resolve: (result: BackupVerificationResult) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  const listener = (raw: unknown): void => {
    if (!isScheduleBackupBridgeMessage(raw)) return;
    const message = raw as ScheduleBackupBridgeHostMessage;
    const job = jobs.get(message.jobId);
    if (!job) return;
    if (message.kind === "prepared") {
      void job
        .runSnapshot(async () => {
          if (job.capturedSettled) {
            throw job.terminalError ?? new Error("schedule backup ended before capture started");
          }
          const captured = Promise.withResolvers<void>();
          job.captured = captured;
          port.postMessage({
            schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
            kind: "capture",
            jobId: message.jobId,
          } satisfies ScheduleBackupBridgeWorkerMessage);
          await captured.promise;
        })
        .catch((error: unknown) => {
          if (!job.capturedSettled) {
            port.postMessage({
              schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
              kind: "snapshot-error",
              jobId: message.jobId,
              error: serializeBackupError(error),
            } satisfies ScheduleBackupBridgeWorkerMessage);
          }
        });
      return;
    }
    if (message.kind === "captured") {
      job.capturedSettled = true;
      if (job.captured) {
        if (message.error) job.captured.reject(deserializeBackupError(message.error));
        else job.captured.resolve();
      }
      return;
    }
    mapDelete.call(jobs, message.jobId);
    const terminalError =
      message.kind === "error"
        ? deserializeBackupError(message.error)
        : new Error("schedule backup ended before capture settled");
    if (!job.capturedSettled) {
      job.capturedSettled = true;
      job.terminalError = terminalError;
      if (job.captured) {
        job.captured.reject(terminalError);
      }
    }
    if (message.kind === "result") job.resolve(message.result);
    else job.reject(terminalError);
  };
  port.on("message", listener);
  return {
    executeBackup: (input, runSnapshot, executionLimitMs = DEFAULT_BACKUP_EXECUTION_LIMIT_MS) =>
      new Promise<BackupVerificationResult>((resolve, reject) => {
        const jobId = randomUUID();
        jobs.set(jobId, { runSnapshot, captured: null, capturedSettled: false, terminalError: null, resolve, reject });
        port.postMessage({
          schema: SCHEDULE_BACKUP_BRIDGE_SCHEMA,
          kind: "start",
          jobId,
          input,
          executionLimitMs,
        } satisfies ScheduleBackupBridgeWorkerMessage);
      }),
    close: () => {
      for (const job of jobs.values()) {
        const closedError = new Error("schedule backup bridge closed");
        if (!job.capturedSettled) {
          job.capturedSettled = true;
          job.terminalError = closedError;
          job.captured?.reject(closedError);
        }
        job.reject(closedError);
      }
      jobs.clear();
    },
  };
}

/**
 * Worker-thread bridge endpoint installed once inside `repo-orchestration-worker.ts` so every repository
 * backup across all shards routes through the main thread's single concurrency-1 warm pool.
 */
export function installScheduleBackupWorkerBridge(port: Pick<MessagePort, "on" | "postMessage">): () => void {
  const runner = createScheduleBackupBridgeRunner(port);
  const previous = bridgedBackupRunner;
  bridgedBackupRunner = runner.executeBackup;
  return () => {
    bridgedBackupRunner = previous;
    runner.close();
  };
}

/** Drains any in-flight schedule-backup execution and waits for active/idle-evicting workers to exit. */
export function closeScheduleBackupWorkers(): Promise<void> {
  return defaultScheduleBackupPool.close();
}

// A builtin owns physical worker resources, not a renewable Schedule lease. Its lifetime is bounded by the
// Settings `storage.backupExecutionLimitMs` execution limit (the supplied successful runs took about 8.5 minutes).

/**
 * Only live-source capture holds the writer queue: the worker stages the bulk copy before it reports
 * `prepared`, so the held capture is a stat walk plus changed files. All validation reads the frozen payload.
 * Default executions route through the daemon's single concurrency-1 warm pool (or main-thread bridge).
 */
export function finishLedgerBackup(
  input: BackupVerification,
  runSnapshot: <T>(work: () => T | PromiseLike<T>) => Promise<T>,
  spawnWorker: new (url: string | URL, options: WorkerOptions) => Worker = Worker,
  executionLimitMs: number = DEFAULT_BACKUP_EXECUTION_LIMIT_MS,
): Promise<BackupVerificationResult> {
  if (spawnWorker === Worker) {
    if (bridgedBackupRunner !== null) {
      return bridgedBackupRunner(input, runSnapshot, executionLimitMs);
    }
    return defaultScheduleBackupPool.executeBackup(input, runSnapshot, executionLimitMs);
  }
  const prepared = Promise.withResolvers<void>(),
    captured = Promise.withResolvers<void>(),
    finished = Promise.withResolvers<BackupVerificationResult>(),
    worker = new spawnWorker(backupWorkerUrl(), backupWorkerOptions(false));
  worker.on("message", (message: BackupWorkerMessage) => {
    if (message.kind === "prepared") prepared.resolve();
    else if (message.kind === "captured") captured.resolve();
    else if (message.kind === "result") finished.resolve(message.result);
    else if (message.kind === "error") fail(deserializeBackupError(message));
  });
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure = error;
    prepared.reject(error);
    captured.reject(error);
    finished.reject(error);
  };
  worker.once("error", fail);
  worker.once("exit", (code) => {
    fail(failure ?? new Error(`backup worker exited ${code} without a result`));
  });
  const deadline = armBackupExecutionDeadline(
    executionLimitMs,
    (timeoutError) => {
      failure = timeoutError;
      return worker;
    },
    fail,
  );
  const capture = prepared.promise.then(() =>
    runSnapshot(() => {
      if (failure) throw failure;
      worker.postMessage({ kind: "capture" });
      return captured.promise;
    }),
  );
  worker.postMessage(input);
  return Promise.all([capture, captured.promise, finished.promise])
    .then(([, , result]) => result)
    .finally(() => {
      clearTimeout(deadline);
      return worker.terminate();
    });
}
