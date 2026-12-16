import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { receiveMessageOnPort, MessageChannel, type MessagePort } from "node:worker_threads";
import { openPgQueryEndpoint } from "./pg-query-host.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import type { ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import type { PgTaskQueryMethod, PgTaskQueryMethods } from "./pg-task-query-contract.ts";
import type { PostgresTaskEventStoreRequest, PostgresTaskEventStoreResult } from "../postgres/pg-task-event-store.ts";
import type { LeaseV1 } from "@harness-anything/kernel";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import type { PgEpochRequest } from "../postgres/pg-epoch-transaction.ts";
import type { WriterEpochLease } from "../writer-epoch-contract.ts";
import type { PgRelationCycleRefreshPage } from "./pg-relation-cycle-audit.ts";
export type { PgTaskQueryMethods } from "./pg-task-query-contract.ts";

/** The daemon request owns its phase across all of its SQL RPCs. SQL response state stays private. */
export interface StorageWriteRequest {
  readonly state: Int32Array;
  readonly id: number;
  readonly onOperation?: (opId: string) => void;
}
interface PgReadScope {
  readonly repoId: string;
  active: boolean;
  session?: {
    readonly identity: object;
    readonly read: (
      op: "canonical" | "query",
      method: string | undefined,
      args: readonly unknown[],
      now?: string,
    ) => unknown;
    readonly finish: (rollback?: boolean) => void;
  };
}

const readScopes = new AsyncLocalStorage<PgReadScope>();

/** A synchronous status/receipt read owns its snapshot only until the callback returns. */
export function withPgReadSnapshot<T>(repoId: string, read: () => T): T {
  finishPgReads();
  const scope: PgReadScope = { repoId, active: true };
  return readScopes.run(scope, () => {
    let succeeded = false;
    try {
      const result = read();
      succeeded = true;
      return result;
    } finally {
      scope.active = false;
      scope.session?.finish(!succeeded);
    }
  });
}

export function finishPgReads(): void {
  readScopes.getStore()?.session?.finish();
}

const writeRequests = new AsyncLocalStorage<StorageWriteRequest & { active: boolean }>();

export function activeStorageWriteRequest(): StorageWriteRequest | undefined {
  const request = writeRequests.getStore();
  return request?.active ? request : undefined;
}

/** A commit-isolate turn is synchronous; cancellation state still belongs to its original host request. */
export function withStorageWriteRequestSync<T>(request: StorageWriteRequest, operation: () => T): T {
  const bound = bindStorageWriteRequest(request);
  try {
    finishPgReads();
    return readScopes.exit(() => writeRequests.run(bound, operation));
  } finally {
    bound.active = false;
  }
}

function bindStorageWriteRequest(request: StorageWriteRequest) {
  if (request.state.length !== 3 || !(request.state.buffer instanceof SharedArrayBuffer))
    throw new TypeError("Storage write request state must be a shared Int32Array[3]");
  return { ...request, active: true };
}

export async function withStorageWriteRequest<T>(
  request: StorageWriteRequest,
  operation: () => Promise<T>,
  exclusiveRepoId?: string,
): Promise<T> {
  const bound = bindStorageWriteRequest(request);
  try {
    finishPgReads();
    if (!exclusiveRepoId) return await readScopes.exit(() => writeRequests.run(bound, operation));
    const scope: PgReadScope = { repoId: exclusiveRepoId, active: true };
    return await writeRequests.run(bound, () =>
      readScopes.run(scope, async () => {
        let succeeded = false;
        try {
          const result = await operation();
          succeeded = true;
          return result;
        } finally {
          scope.active = false;
          scope.session?.finish(!succeeded);
        }
      }),
    );
  } finally {
    // Detached publication callbacks may inherit the async context, but no longer own this request.
    bound.active = false;
  }
}

export interface PgTaskQueryReaderOptions {
  readonly connectionString: string;
  readonly authorityConnectionString?: string;
  readonly blobStore?: ContentBlobStoreConfig;
  readonly requireRuntimeRole?: boolean;
  readonly authoredRoot?: string;
  readonly scope: PgProjectionScope;
  readonly repoId: string;
  readonly path?: string;
  readonly startupTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
  /** PostgreSQL server and connection deadlines for standalone read-only hosts. */
  readonly statementTimeoutMs?: number;
  readonly preCommitTimeoutMs?: number;
  readonly rollbackGraceMs?: number;
  /** SQL RPC state for standalone cancellation. Daemon requests bind their separate state with withStorageWriteRequest. */
  readonly state?: Int32Array;
  readonly now?: () => string;
}

export interface PgTaskQueryReader {
  readonly path: string;
  readonly readOne: (method: PgTaskQueryMethod, args: readonly unknown[]) => unknown;
  readonly withSession: <A>(
    read: (queries: PgTaskQueryMethods) => A,
    options?: { readonly omitDocumentBody?: boolean },
  ) => A;
  readonly isClosed: () => boolean;
  readonly close: () => void;
  readonly executeCanonical: (request: PostgresTaskEventStoreRequest) => PostgresTaskEventStoreResult;
  readonly readContentBlobRange: (sha256: string, offset: number, maxBytes: number) => Uint8Array | null;
  readonly readContentBlobSize: (sha256: string) => number | null;
  readonly changeLease: (
    operation: "reserve" | "activate" | "renew" | "release",
    expected: LeaseV1,
    now: string,
    expiresAt?: string,
  ) => LeaseV1;
  readonly rebuild: () => void;
  readonly warmIndexes: (maxItems?: number) => import("./pg-entity-declaration-catchup.ts").EntityIndexPage;
  /** One-time artifact timeline expansion; returns the number of backfilled rows (0 when ready). */
  readonly backfillArtifactTimeline: () => number;
  /** Refold the dispatch lifecycle model when the projection has no current lifecycle cursor. */
  readonly backfillDispatchLifecycle: () => number;
  readonly backfillInbox: () => number;
  readonly backfillPeerRequests: () => number;
  readonly backfillKbDocuments: () => number;
  readonly maintainRelationCycleAuditPage: () => PgRelationCycleRefreshPage;
  readonly writerEpoch: (request: PgEpochRequest) => WriterEpochLease | number | null;
  readonly replication: (operation: "head" | "page" | "slots", payload?: unknown) => unknown;
}

/** Internal endpoint: a logical PG session or an injected transport. */
export interface PgQueryEndpoint {
  postMessage(value: unknown): void;
  terminate(): void | Promise<number>;
  unref(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}
export type PgQueryConnectionOptions = Omit<
  PgTaskQueryReaderOptions,
  "connectionString" | "authorityConnectionString" | "blobStore" | "requireRuntimeRole"
>;
export type PgQueryConnector = (
  input: PgQueryConnectionOptions & {
    readonly path: string;
    readonly ready: Int32Array;
    readonly state: Int32Array;
    readonly responsePort: MessagePort;
    readonly requestPort: MessagePort;
  },
) => PgQueryEndpoint;

interface WorkerResponse {
  readonly id: number;
  readonly fatal?: boolean;
  readonly result?: unknown;
  readonly error?: {
    readonly name: string;
    readonly message: string;
    readonly fields?: Readonly<Record<string, unknown>>;
  };
}

const DEFAULT_STARTUP_TIMEOUT_MS = storageReadPolicy.defaultValue.deadlines.startup;
const DEFAULT_QUERY_TIMEOUT_MS = storageReadPolicy.defaultValue.deadlines.query;

/**
 * Synchronous query facade for the asynchronous PG driver. A session is one worker-owned
 * repeatable-read transaction; each port method is one RPC, not one RPC per returned row.
 */
export function createPgTaskQueryReader(options: PgTaskQueryReaderOptions): PgTaskQueryReader;
export function createPgTaskQueryReader(
  options: PgQueryConnectionOptions,
  connect: PgQueryConnector,
): PgTaskQueryReader;
export function createPgTaskQueryReader(
  options: PgTaskQueryReaderOptions | PgQueryConnectionOptions,
  connect?: PgQueryConnector,
): PgTaskQueryReader {
  if (options.state && (options.state.length !== 3 || !(options.state.buffer instanceof SharedArrayBuffer)))
    throw new TypeError("PostgreSQL request state must be a shared Int32Array[3]");
  const postgres = options as PgTaskQueryReaderOptions;
  const path = options.path ?? "postgres:task-projection",
    startupTimeoutMs = checkedTimeout(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, "startup"),
    queryTimeoutMs = checkedTimeout(options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, "query"),
    preCommitTimeoutMs = checkedTimeout(options.preCommitTimeoutMs ?? queryTimeoutMs, "pre-commit"),
    rollbackGraceMs = checkedTimeout(options.rollbackGraceMs ?? 5_000, "rollback grace"),
    { port1, port2 } = new MessageChannel(),
    ready = new Int32Array(new SharedArrayBuffer(12)),
    state = options.state ?? new Int32Array(new SharedArrayBuffer(12)),
    worker: PgQueryEndpoint =
      connect?.({ ...options, path, ready, state, responsePort: port2, requestPort: port1 }) ??
      openPgQueryEndpoint(postgres, path, ready, state, port1, port2);
  let requestId = 0,
    activeSession = false,
    closed = false,
    cleanlyClosed = false,
    exited = false,
    terminated = false;
  let lifecycleError: Error | undefined;
  // EventEmitter errors arrive after a synchronous caller yields. Consume them here even
  // when a fatal response or the bounded wait has already invalidated the reader.
  worker.on("error", (error) => {
    lifecycleError = error;
    closed = true;
    port1.close();
  });
  worker.on("exit", (code) => {
    exited = true;
    if (!closed)
      lifecycleError = Object.assign(new Error(`PostgreSQL task query worker exited (${code})`), {
        code: "pg_query_worker_exited",
      });
    closed = true;
    port1.close();
  });
  worker.unref();
  let startup: WorkerResponse;
  try {
    startup = waitForWorker(ready, port1, 0, startupTimeoutMs, worker, "PostgreSQL task query worker failed to start", {
      rollbackGraceMs,
    });
  } catch (error) {
    closed = true;
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "pg_query_worker_timeout" || error.code === "pg_query_worker_protocol_error")
    )
      terminated = true;
    port1.close();
    throw error;
  }
  if (startup.error) {
    closed = true;
    if (Atomics.load(ready, 1) !== 1) {
      terminated = true;
      void Promise.resolve(worker.terminate()).catch(consumeKnownError);
    }
    port1.close();
    throw restoreError(startup.error);
  }

  // Match the runtime pool and the complete immutable authorization scope of the worker.
  const identity = {
    repoId: options.repoId,
    connectionString: postgres.connectionString,
    scope: structuredClone(options.scope),
    statementTimeoutMs: options.statementTimeoutMs,
    queryTimeoutMs,
    rollbackGraceMs,
  };
  let snapshot: PgReadScope | undefined;
  const finish = (rollback = false) => {
    const scope = snapshot;
    if (!scope) return;
    snapshot = undefined;
    scope.session = undefined;
    if (!closed) request("end", rollback || scope !== readScopes.getStore() ? "rollback" : undefined);
  };
  const request = <Result>(
    op:
      | "single"
      | "begin"
      | "query"
      | "end"
      | "close"
      | "canonical"
      | "lease"
      | "rebuild"
      | "warm-indexes"
      | "artifact-backfill"
      | "dispatch-lifecycle-backfill"
      | "inbox-backfill"
      | "peer-request-backfill"
      | "kb-document-backfill"
      | "relation-cycle-maintenance"
      | "epoch"
      | "replication",
    method?: string,
    args?: readonly unknown[],
    now?: string,
  ): Result => {
    if (closed && op !== "close") throw new Error("PostgreSQL task query reader is closed", { cause: lifecycleError });
    if (op !== "end" && op !== "query" && !(op === "canonical" && method === "snapshot")) {
      finishPgReads();
      finish();
    }
    const id = ++requestId;
    const bound = writeRequests.getStore(),
      owner = bound?.active && !(op === "end" && method === "rollback") ? bound : undefined;
    if (owner && Atomics.load(owner.state, 2) !== owner.id) {
      if (op === "end") request("end", "rollback");
      throw Object.assign(new Error("Storage write request no longer owns its slot"), { code: "write_request_stale" });
    }
    // Never overwrite the worker's terminal (-1) signal between requests.
    Atomics.compareExchange(state, 0, 1, 0);
    Atomics.compareExchange(state, 0, 2, 0);
    // The previous response has settled; no old cancellation may pass the new request's id fence.
    Atomics.compareExchange(state, 1, Atomics.load(state, 1), 0);
    Atomics.store(state, 2, id);
    const write =
      op === "canonical"
        ? ["append", "reject", "prune", "record-attach-migration-watermarks"].includes(
            (args![0] as PostgresTaskEventStoreRequest).operation,
          )
        : !["single", "begin", "query", "end", "close", "replication"].includes(op);
    if (Atomics.load(state, 0) !== -1)
      worker.postMessage({
        id,
        op,
        ...(method ? { method } : {}),
        ...(args ? { args } : {}),
        ...(op === "query" || op === "single" ? { now: now ?? options.now?.() } : {}),
        ...(owner ? { writeRequest: { state: owner.state, id: owner.id } } : {}),
      });
    let response: WorkerResponse;
    try {
      response = waitForWorker(
        state,
        port1,
        id,
        write ? preCommitTimeoutMs : queryTimeoutMs,
        worker,
        "PostgreSQL task query worker timed out",
        write || owner ? { rollbackGraceMs, owner, isWrite: write } : undefined,
      );
    } catch (error) {
      closed = true;
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "pg_query_worker_timeout" || error.code === "pg_query_worker_protocol_error")
      )
        terminated = true;
      port1.close();
      throw error;
    }
    if (response.fatal) {
      lifecycleError = response.error ? restoreError(response.error) : undefined;
      closed = true;
      port1.close();
      if (Atomics.load(state, 1) !== 1 && (!owner || Atomics.load(owner.state, 1) !== 1)) {
        terminated = true;
        void Promise.resolve(worker.terminate()).catch(consumeKnownError);
      }
    }
    if (response.error) throw restoreError(response.error);
    return response.result as Result;
  };

  // Only uninterrupted reads in this repo's exclusive turn or a synchronous read callback
  // can borrow a transaction. Any other RPC ends it before the operation is sent.
  function readAtSnapshot<Result>(
    op: "single" | "canonical",
    method: string | undefined,
    args: readonly unknown[],
  ): Result {
    const scope = readScopes.getStore();
    if (
      !scope?.active ||
      scope.repoId !== identity.repoId ||
      connect ||
      options.state ||
      postgres.authorityConnectionString
    )
      return request(op, method, args);
    if (closed) throw new Error("PostgreSQL task query reader is closed", { cause: lifecycleError });
    if (!scope.session || !isDeepStrictEqual(scope.session.identity, identity)) {
      request("begin", "snapshot");
      snapshot = scope;
      scope.session = { identity, read: request, finish };
    }
    try {
      return (
        op === "single"
          ? scope.session.read("query", method, args, options.now?.() ?? new Date().toISOString())
          : scope.session.read("canonical", "snapshot", args)
      ) as Result;
    } catch (error) {
      scope.session?.finish(true);
      throw error;
    }
  }

  const sessionQuery = (method: string, args: readonly unknown[]) => {
    if (!activeSession) throw new Error("PostgreSQL query methods require an active reader session");
    return request("query", method, args);
  };
  const queries = new Proxy(
    { path },
    {
      get(target, property) {
        if (property === "path") return target.path;
        if (typeof property !== "string") return undefined;
        return (...args: readonly unknown[]) => sessionQuery(property, args);
      },
    },
  ) as unknown as PgTaskQueryMethods;

  return {
    path,
    readOne: (method, args) => {
      if (activeSession) throw new Error("PostgreSQL task query sessions cannot be nested");
      return readAtSnapshot("single", method, args);
    },
    executeCanonical: (value) => {
      if (activeSession) throw new Error("canonical operations cannot run inside a projection read session");
      if (value.operation === "head" || value.operation === "event" || value.operation === "outcome")
        return readAtSnapshot("canonical", undefined, [value]);
      const owner = writeRequests.getStore();
      if (owner?.active) {
        if (value.operation === "append") owner.onOperation?.(value.bundle.event.opId);
        if (value.operation === "reject") owner.onOperation?.(value.rejection.opId);
      }
      return request("canonical", undefined, [value]);
    },
    readContentBlobRange: (sha256, offset, maxBytes) =>
      request("canonical", undefined, [{ operation: "content-range", sha256, offset, maxBytes }]) as Uint8Array | null,
    readContentBlobSize: (sha256) =>
      request("canonical", undefined, [{ operation: "content-size", sha256 }]) as number | null,
    changeLease: (...args) => {
      if (activeSession) throw new Error("lease writes cannot run inside a projection read session");
      return request("lease", undefined, args);
    },
    rebuild: () => {
      if (activeSession) throw new Error("rebuild cannot run inside a projection read session");
      request("rebuild");
    },
    warmIndexes: (maxItems = 64) => {
      if (activeSession) throw new Error("index catch-up cannot run inside a projection read session");
      return request("warm-indexes", undefined, [maxItems]);
    },
    backfillArtifactTimeline: () => {
      if (activeSession) throw new Error("artifact backfill cannot run inside a projection read session");
      return request("artifact-backfill");
    },
    backfillDispatchLifecycle: () => {
      if (activeSession) throw new Error("dispatch lifecycle backfill cannot run inside a projection read session");
      return request("dispatch-lifecycle-backfill");
    },
    backfillInbox: () => {
      if (activeSession) throw new Error("inbox backfill cannot run inside a projection read session");
      return request("inbox-backfill");
    },
    backfillPeerRequests: () => {
      if (activeSession) throw new Error("peer request backfill cannot run inside a projection read session");
      return request("peer-request-backfill");
    },
    backfillKbDocuments: () => {
      if (activeSession) throw new Error("kb document backfill cannot run inside a projection read session");
      return request("kb-document-backfill");
    },
    maintainRelationCycleAuditPage: () => {
      if (activeSession) throw new Error("relation cycle maintenance cannot run inside a projection read session");
      return request("relation-cycle-maintenance");
    },
    writerEpoch: (value) => request("epoch", undefined, [value]),
    replication: (operation, payload) => request("replication", operation, [payload]),
    withSession: (read, sessionOptions) => {
      if (closed) throw new Error("PostgreSQL task query reader is closed", { cause: lifecycleError });
      if (activeSession) throw new Error("PostgreSQL task query sessions cannot be nested");
      request("begin");
      activeSession = true;
      let succeeded = false;
      try {
        const projection = sessionOptions?.omitDocumentBody
          ? new Proxy(queries, {
              get(target, property, receiver) {
                if (property === "readDocument" || property === "readDocumentHistory")
                  return (path: string) => sessionQuery(property, [path, true]);
                return Reflect.get(target, property, receiver);
              },
            })
          : queries;
        const result = read(projection);
        succeeded = true;
        return result;
      } finally {
        activeSession = false;
        if (!closed) request("end", succeeded ? undefined : "rollback");
      }
    },
    isClosed: () => closed || Atomics.load(state, 0) === -1,
    close: () => {
      if (!closed && activeSession) throw new Error("cannot close PostgreSQL task query reader during a session");
      try {
        if (!closed) {
          request("close");
          cleanlyClosed = true;
        }
      } finally {
        closed = true;
        port1.close();
        if (!cleanlyClosed && !exited && !terminated && Atomics.load(state, 1) !== 1 && Atomics.load(ready, 1) !== 1) {
          terminated = true;
          void Promise.resolve(worker.terminate()).catch(consumeKnownError);
        }
      }
    },
  };
}

function checkedTimeout(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000)
    throw new RangeError(`PostgreSQL task query ${label} timeout must be between 1 and 300000 ms`);
  return value;
}

function waitForWorker(
  state: Int32Array,
  port: MessagePort,
  requestId: number,
  waitMs: number,
  worker: PgQueryEndpoint,
  timeoutMessage: string,
  write?: { readonly rollbackGraceMs: number; readonly owner?: StorageWriteRequest; readonly isWrite?: boolean },
): WorkerResponse {
  const deadline = performance.now() + waitMs,
    shared = state.length === 3;
  let rollbackDeadline: number | undefined;
  for (;;) {
    const status = Atomics.load(state, 0);
    if (status !== 0 && status !== 2) break;
    const owner = write?.owner,
      rpcPhase = shared ? Atomics.load(state, 1) : 0,
      ownerPhase = owner ? Atomics.load(owner.state, 1) : 0;
    if (rpcPhase === 1) {
      // SyncRep may take arbitrarily long. The host can detach the caller, never the connection.
      Atomics.wait(state, 0, status, 1_000);
      continue;
    }
    if (write && (rpcPhase === -1 || ownerPhase === -1)) {
      Atomics.compareExchange(state, 1, 0, -1);
      rollbackDeadline ??= performance.now() + write.rollbackGraceMs;
    }
    const remaining = (rollbackDeadline ?? deadline) - performance.now();
    if (remaining > 0) {
      Atomics.wait(state, 0, status, remaining);
      continue;
    }
    if (shared && rollbackDeadline === undefined) {
      // A read can own cold-recovery maintenance. Win abort before terminating,
      // or retain the connection if its physical commit won this exact race.
      const previous = Atomics.compareExchange(state, 1, 0, -1);
      if (previous === 1) continue;
      if (write && write.isWrite !== false) {
        if (owner) Atomics.compareExchange(owner.state, 1, 0, -1);
        continue;
      }
    }
    void worker.terminate();
    throw Object.assign(new Error(timeoutMessage), { code: "pg_query_worker_timeout" });
  }
  const committing =
    (shared && Atomics.load(state, 1) === 1) ||
    (write?.owner !== undefined && Atomics.load(write.owner.state, 1) === 1);
  let response: WorkerResponse | undefined;
  // Drain already delivered responses, giving a terminal failure precedence over a
  // successful response sent immediately before the connection died.
  for (let entry = receiveMessageOnPort(port); entry; entry = receiveMessageOnPort(port)) {
    response = entry.message as WorkerResponse;
    if (response.fatal) {
      if (committing && response.error)
        return {
          ...response,
          error: { ...response.error, fields: { ...response.error.fields, code: "publication_indeterminate" } },
        };
      return response;
    }
  }
  if (!response || response.id !== requestId) {
    if (!committing) void worker.terminate();
    throw Object.assign(new Error("PostgreSQL task query worker returned an invalid response"), {
      code: committing ? "publication_indeterminate" : "pg_query_worker_protocol_error",
    });
  }
  return response;
}

function restoreError(error: NonNullable<WorkerResponse["error"]>): Error {
  const restored = Object.assign(new Error(error.message), error.fields ?? {});
  restored.name = error.name;
  return restored;
}

export { waitForWorker as waitForPgQueryWorker, restoreError as restorePgQueryError };
