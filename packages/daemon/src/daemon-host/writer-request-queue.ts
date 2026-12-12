import { writerLifecyclePolicy } from "@harness-anything/kernel/internal/domain/writer-lifecycle-policy.ts";

export const REPO_WRITER_QUEUE_LIMIT = writerLifecyclePolicy.defaultValue.queueLimit;

interface WriteSlot {
  readonly state: Int32Array;
  readonly id: number;
  readonly requestId?: string;
  opId: string;
  readonly done: PromiseWithResolvers<void>;
  rollbackTimer?: ReturnType<typeof setTimeout>;
  slotTimer?: ReturnType<typeof setTimeout>;
}
interface Request {
  readonly requestId: string;
  readonly opId: string;
  readonly abort: AbortController;
  readonly staged: boolean;
  readonly slotTimeoutMs?: number | null;
  readonly run: (request: Request) => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
  readonly markDispatched: () => void;
  cancel: (reason: unknown) => void;
  cancelled?: unknown;
  dispatched: boolean;
  queuedTurns: number;
  detached: boolean;
  enteredTurn: boolean;
}

/** Admission bounds whole RPCs; the exclusive slot covers only their database write turns. */
export function createWriterRequestQueue(options: {
  readonly repoId: string;
  readonly rollbackGraceMs?: number;
  readonly abortInFlightOnClose?: boolean;
  readonly syncRepDrainGraceMs?: number;
  readonly requestTimeoutMs?: number;
  readonly slotTimeoutMs?: number;
  readonly terminateAborted: (error: Error) => Promise<void>;
  readonly warn?: (warning: { event: string; repoId: string; opId: string; code?: string }) => void;
  readonly onDepthChange?: (depth: number) => void;
}) {
  const pendingQueue: Request[] = [],
    requests = new Map<string, Request>(),
    slotQueue: { requestId?: string; resolve: (slot: WriteSlot) => void; reject: (error: unknown) => void }[] = [];
  let activeWriteSlot: WriteSlot | undefined,
    closed = false,
    sequence = 0;
  const takeSlot = (requestId?: string): WriteSlot => {
    const request = requestId ? requests.get(requestId) : undefined;
    if (request) {
      request.queuedTurns = Math.max(0, request.queuedTurns - 1);
      request.enteredTurn = true;
    }
    const state = new Int32Array(new SharedArrayBuffer(12)),
      id = (sequence = (sequence + 1) | 0);
    Atomics.store(state, 2, id);
    const slot: WriteSlot = {
        state,
        id,
        requestId,
        opId: (requestId && requests.get(requestId)?.opId) || `writer_turn_${id}`,
        done: Promise.withResolvers<void>(),
      },
      effectiveSlotTimeoutMs = request?.slotTimeoutMs !== undefined ? request.slotTimeoutMs : options.slotTimeoutMs;
    if (request?.staged && effectiveSlotTimeoutMs !== undefined && effectiveSlotTimeoutMs !== null) {
      slot.slotTimer = setTimeout(() => {
        if (activeWriteSlot === slot)
          cancelSlot(slot, queueError("writer_request_timeout", "Repository write timed out"));
      }, effectiveSlotTimeoutMs);
      slot.slotTimer.unref?.();
    }
    return (activeWriteSlot = slot);
  };
  const release = (id: number) => {
    const slot = activeWriteSlot;
    if (!slot || slot.id !== id) return;
    clearTimeout(slot.rollbackTimer);
    clearTimeout(slot.slotTimer);
    Atomics.compareExchange(slot.state, 0, 0, 1);
    Atomics.notify(slot.state, 0);
    activeWriteSlot = undefined;
    slot.done.resolve();
    pump();
  };
  const pump = () => {
    if (activeWriteSlot) return;
    const waiter = slotQueue.shift();
    if (waiter) {
      waiter.resolve(takeSlot(waiter.requestId));
      return;
    }
    if (closed) return;
    while (!activeWriteSlot && pendingQueue.length) {
      const request = pendingQueue.shift()!;
      if (!request.staged) takeSlot(request.requestId);
      void request
        .run(request)
        .then(
          (value) => (request.cancelled !== undefined ? request.reject(request.cancelled) : request.resolve(value)),
          (error: unknown) => {
            const cancelled =
              request.cancelled !== undefined &&
              (sameCancellation(error, request.cancelled) || errorCode(error) === "write_aborted_pre_commit");
            if (request.detached && !cancelled)
              (options.warn ?? ((warning) => console.warn(JSON.stringify(warning))))({
                event: "writer_detached_request_failed",
                repoId: options.repoId,
                opId: request.opId,
                code: errorCode(error) ?? "writer_request_failed",
              });
            request.reject(cancelled ? request.cancelled : error);
          },
        )
        .finally(() => {
          request.cleanup();
          if (requests.delete(request.requestId)) options.onDepthChange?.(requests.size);
          // Unstaged workers hold their slot through the receipt, including detached callers.
          if (activeWriteSlot?.requestId === request.requestId) release(activeWriteSlot.id);
        })
        .catch((error: unknown) => console.error("[writer-request-cleanup]", error));
    }
  };
  const cancelSlot = (slot: WriteSlot, reason: unknown) => {
    if (Atomics.load(slot.state, 2) !== slot.id) return;
    const previous = Atomics.compareExchange(slot.state, 1, 0, -1);
    Atomics.notify(slot.state, 0);
    const request = slot.requestId ? requests.get(slot.requestId) : undefined;
    if (previous === 1) {
      // Neither the underlying connection nor the exclusive turn belongs to this caller anymore.
      if (request) request.detached = true;
      request?.resolve({
        outcome: "indeterminate",
        code: "publication_indeterminate",
        opId: slot.opId,
        origin: "daemon",
      });
      return;
    }
    request?.abort.abort(reason);
    if (request && !request.dispatched) return;
    slot.rollbackTimer ??= setTimeout(() => {
      if (activeWriteSlot !== slot || Atomics.load(slot.state, 1) !== -1) return;
      void options.terminateAborted(
        queueError("writer_rollback_timeout", "Repository write did not roll back within its grace period"),
      );
    }, options.rollbackGraceMs ?? 5_000);
    slot.rollbackTimer.unref?.();
  };
  return {
    request: <T>(
      requestId: string,
      opId: string,
      signal: AbortSignal | undefined,
      staged: boolean,
      run: (request: Request) => Promise<T>,
      requestOptions?: { readonly requestTimeoutMs?: number | null; readonly slotTimeoutMs?: number | null },
    ): Promise<T> => {
      if (closed) return Promise.reject(queueError("daemon_closing", "Repository writer is closed"));
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (requests.size >= REPO_WRITER_QUEUE_LIMIT)
        return Promise.reject(
          queueError(
            "write_overloaded",
            "Repository writer queue is full while awaiting synchronous replication",
            true,
          ),
        );
      return new Promise<T>((resolve, reject) => {
        let requestTimer: ReturnType<typeof setTimeout> | undefined;
        const effectiveRequestTimeoutMs =
            requestOptions?.requestTimeoutMs !== undefined ? requestOptions.requestTimeoutMs : options.requestTimeoutMs,
          onAbort = () => request.cancel(signal!.reason),
          request: Request = {
            requestId,
            dispatched: false,
            queuedTurns: 0,
            detached: false,
            enteredTurn: false,
            opId,
            staged,
            slotTimeoutMs: requestOptions?.slotTimeoutMs,
            run,
            resolve: resolve as (value: unknown) => void,
            reject,
            abort: new AbortController(),
            markDispatched: () => {
              request.dispatched = true;
              if (effectiveRequestTimeoutMs === undefined || effectiveRequestTimeoutMs === null) return;
              requestTimer = setTimeout(
                () => request.cancel(queueError("writer_request_timeout", "Repository write timed out")),
                effectiveRequestTimeoutMs,
              );
              requestTimer.unref?.();
            },
            cleanup: () => {
              signal?.removeEventListener("abort", onAbort);
              clearTimeout(requestTimer);
            },
            cancel: (reason) => {
              if (!requests.has(requestId) || request.cancelled !== undefined) return;
              request.cancelled = reason;
              const index = pendingQueue.indexOf(request);
              if (index >= 0) {
                pendingQueue.splice(index, 1);
                if (requests.delete(requestId)) options.onDepthChange?.(requests.size);
                request.cleanup();
                reject(reason);
                return;
              }
              if (activeWriteSlot?.requestId === requestId) cancelSlot(activeWriteSlot, reason);
              else {
                // A queued turn owns no database work. Its raw RPC remains bounded until cleanup.
                if (!request.enteredTurn || request.queuedTurns > 0) {
                  request.detached = true;
                  reject(reason);
                }
                request.abort.abort(reason);
                for (const waiter of slotQueue.filter((entry) => entry.requestId === requestId)) {
                  slotQueue.splice(slotQueue.indexOf(waiter), 1);
                  waiter.reject(reason);
                }
              }
            },
          };
        requests.set(requestId, request);
        options.onDepthChange?.(requests.size);
        pendingQueue.push(request);
        signal?.addEventListener("abort", onAbort, { once: true });
        pump();
      });
    },
    queued: (requestId: string) => {
      const request = requests.get(requestId);
      if (!request) return;
      request.queuedTurns++;
      // Cancellation can arrive before the worker's queue notification reaches the host.
      if (request.cancelled !== undefined && activeWriteSlot?.requestId !== requestId) {
        request.detached = true;
        request.reject(request.cancelled);
      }
    },
    acquire: (requestId?: string): Promise<WriteSlot> => {
      if (closed && options.abortInFlightOnClose !== false)
        return Promise.reject(queueError("daemon_closing", "Repository writer is closed"));
      if (requestId) {
        const request = requests.get(requestId);
        if (!request)
          return Promise.reject(queueError("writer_request_inactive", "Repository writer request is no longer active"));
        if (request.cancelled !== undefined) return Promise.reject(request.cancelled);
      }
      if (!activeWriteSlot) return Promise.resolve(takeSlot(requestId));
      return new Promise((resolve, reject) => slotQueue.push({ requestId, resolve, reject }));
    },
    release,
    workerExited: (error: Error) => {
      for (const waiter of slotQueue.splice(0)) waiter.reject(error);
      if (activeWriteSlot) release(activeWriteSlot.id);
    },
    depth: () => requests.size,
    active: () => activeWriteSlot,
    close: async (): Promise<boolean> => {
      closed = true;
      const error = queueError("daemon_closing", "Repository writer is closed");
      if (options.abortInFlightOnClose !== false) for (const waiter of slotQueue.splice(0)) waiter.reject(error);
      const slot = activeWriteSlot;
      for (const request of [...requests.values()]) {
        if (request.dispatched && options.abortInFlightOnClose === false) continue;
        request.cancel(error);
      }
      if (!slot) return true;
      if (options.abortInFlightOnClose === false) {
        await slot.done.promise;
        return true;
      }
      if (!slot.requestId) cancelSlot(slot, error);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        slot.done.promise.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(
            () => resolve(false),
            Atomics.load(slot.state, 1) === 1
              ? (options.syncRepDrainGraceMs ?? 5_000)
              : (options.rollbackGraceMs ?? 5_000),
          );
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (!drained && Atomics.load(slot.state, 1) === 1)
        (options.warn ?? ((warning) => console.warn(JSON.stringify(warning))))({
          event: "writer_close_with_inflight_syncrep",
          repoId: options.repoId,
          opId: slot.opId,
        });
      return drained;
    },
  };
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function sameCancellation(error: unknown, reason: unknown): boolean {
  return (
    error === reason ||
    (error instanceof Error &&
      reason instanceof Error &&
      error.name === reason.name &&
      error.message === reason.message &&
      errorCode(error) === errorCode(reason))
  );
}

function queueError(code: string, message: string, retryable = false): Error {
  return Object.assign(new Error(message), { code, data: { retryable } });
}
