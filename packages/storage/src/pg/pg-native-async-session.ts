import { createRequire } from "node:module";
import { extname } from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { PgEpochRequest } from "../postgres/pg-epoch-transaction.ts";
import type { PostgresTaskEventStoreRequest } from "../postgres/pg-task-event-store.ts";
import { createPostgresPool } from "../postgres/transaction.ts";
import type { ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { restorePgQueryError } from "./pg-task-query-reader.ts";

const loadAdjacent = createRequire(import.meta.url);

/** The worker module stays off the static writer graph. It runs in-process only after a session opens. */
function startInProcessPgQuerySession(
  input: {
    readonly requestPort: MessagePort;
    readonly responsePort: MessagePort;
    readonly ready: Int32Array;
    readonly state: Int32Array;
    readonly scope: PgProjectionScope;
    readonly repoId: string;
    readonly path: string;
    readonly requireRuntimeRole?: boolean;
    readonly authoredRoot?: string;
    readonly blobStore?: ContentBlobStoreConfig;
  },
  pool: ReturnType<typeof createPostgresPool>,
  authority: ReturnType<typeof createPostgresPool> | null,
): { readonly close: () => Promise<void> } {
  const worker = loadAdjacent(`./pg-task-query-worker${extname(import.meta.filename)}`) as {
    startPgQuerySession: (
      input: object,
      pool: ReturnType<typeof createPostgresPool>,
      authority: ReturnType<typeof createPostgresPool> | null,
      options: { readonly ownsPools?: boolean; readonly admitLiveRelationCycles?: boolean },
    ) => { readonly close: () => Promise<void> };
  };
  return worker.startPgQuerySession(input, pool, authority, { ownsPools: true, admitLiveRelationCycles: true });
}

export interface PgNativeAsyncSessionOptions {
  readonly connectionString: string;
  readonly authorityConnectionString?: string;
  readonly blobStore?: ContentBlobStoreConfig;
  readonly requireRuntimeRole?: boolean;
  readonly authoredRoot?: string;
  readonly scope: PgProjectionScope;
  readonly repoId: string;
  readonly path?: string;
  readonly statementTimeoutMs?: number;
}

interface NativeResponse {
  readonly id: number;
  readonly fatal?: boolean;
  readonly result?: unknown;
  readonly error?: {
    readonly name: string;
    readonly message: string;
    readonly fields?: Readonly<Record<string, unknown>>;
  };
}

interface PendingResponse {
  readonly resolve: (response: NativeResponse) => void;
  readonly reject: (error: Error) => void;
}

/**
 * In-process PostgreSQL session. Queries are pg.Pool promises on this thread.
 * Callers await the reply port. Nothing on this path blocks with Atomics.wait.
 */
export interface PgNativeAsyncSession {
  readonly canonical: (request: PostgresTaskEventStoreRequest) => Promise<unknown>;
  readonly epoch: (request: PgEpochRequest) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

export function openPgNativeAsyncSession(options: PgNativeAsyncSessionOptions): PgNativeAsyncSession {
  const statementTimeoutMs = options.statementTimeoutMs ?? storageReadPolicy.defaultValue.deadlines.query;
  const pool = createPostgresPool(options.connectionString, {
      max: 4,
      statement_timeout: statementTimeoutMs,
      connectionTimeoutMillis: statementTimeoutMs,
    }),
    authority = options.authorityConnectionString
      ? createPostgresPool(options.authorityConnectionString, {
          max: 1,
          statement_timeout: statementTimeoutMs,
          connectionTimeoutMillis: statementTimeoutMs,
        })
      : null,
    { port1, port2 } = new MessageChannel(),
    ready = new Int32Array(new SharedArrayBuffer(12)),
    state = new Int32Array(new SharedArrayBuffer(12));
  port1.start();
  port2.start();
  port1.unref();
  port2.unref();
  const pending = new Map<number, PendingResponse>();
  const dropWaiter = pending.delete.bind(pending);
  let nextId = 0;
  let failed: Error | undefined;
  let readyGate: PendingResponse | undefined;
  const sessionClosed = () => {
    const error = new Error("PostgreSQL native session closed");
    Reflect.set(error, "code", "pg_query_worker_exited");
    return error;
  };
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyGate = {
      resolve: (response) => {
        if (response.error) reject(restorePgQueryError(response.error));
        else resolve();
      },
      reject,
    };
  });
  const fail = (error: Error) => {
    if (failed) return;
    failed = error;
    readyGate?.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  port1.on("message", (message: NativeResponse) => {
    if (message.fatal) {
      fail(message.error ? restorePgQueryError(message.error) : new Error("PostgreSQL native session failed"));
      return;
    }
    if (message.id === 0 && pending.has(0) === false) {
      readyGate?.resolve(message);
      readyGate = undefined;
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    dropWaiter(message.id);
    waiter.resolve(message);
  });
  port1.on("close", () => {
    if (!failed) fail(sessionClosed());
  });
  const session = startInProcessPgQuerySession(
    {
      requestPort: port2,
      responsePort: port2,
      ready,
      state,
      scope: options.scope,
      repoId: options.repoId,
      path: options.path ?? "postgres:native-async",
      ...(options.requireRuntimeRole === undefined ? {} : { requireRuntimeRole: options.requireRuntimeRole }),
      ...(options.authoredRoot === undefined ? {} : { authoredRoot: options.authoredRoot }),
      ...(options.blobStore === undefined ? {} : { blobStore: options.blobStore }),
    },
    pool,
    authority,
  );
  const request = async (op: "canonical" | "epoch", args: readonly unknown[]): Promise<unknown> => {
    await readyPromise;
    if (failed) throw failed;
    const id = ++nextId;
    const response = await new Promise<NativeResponse>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port1.postMessage({ id, op, args });
    });
    if (response.error) throw restorePgQueryError(response.error);
    return response.result;
  };
  return {
    canonical: (value) => request("canonical", [value]),
    epoch: (value) => request("epoch", [value]),
    close: async () => {
      failed ??= sessionClosed();
      await session.close();
    },
  };
}
