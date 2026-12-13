import { extname } from "node:path";
import {
  getEnvironmentData,
  isMainThread,
  postMessageToThread,
  setEnvironmentData,
  Worker,
  type MessagePort,
} from "node:worker_threads";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import type { PgQueryEndpoint, PgTaskQueryReaderOptions } from "./pg-task-query-reader.ts";
import type { PgQuerySessionInput } from "./pg-task-query-worker.ts";

type Config = Pick<PgTaskQueryReaderOptions, "connectionString" | "authorityConnectionString" | "statementTimeoutMs">;
export type PgHostData = Config & { readonly count: Int32Array };
export type PgHostSession = Omit<PgQuerySessionInput, "requestPort">;
const register = "harness.storage.pg.open";
interface Open {
  readonly type: typeof register;
  readonly config: Config;
  readonly session: PgHostSession;
}
const hosts = new Map<string, { worker: Worker; count: Int32Array }>();

// Only attachment goes through the parent. Once transferred, each port talks directly
// to the host even while the caller or the daemon's main thread is in Atomics.wait.
function attach({ config, session }: Open) {
  const key = JSON.stringify([config.connectionString, config.authorityConnectionString, config.statementTimeoutMs]);
  let host = hosts.get(key);
  if (host) {
    // Reserve before transferring the port. Zero is terminal, including in the
    // interval before Node dispatches the Worker's asynchronous exit event.
    for (;;) {
      const n = Atomics.load(host.count, 0);
      if (n <= 0) {
        host = undefined;
        break;
      }
      if (Atomics.compareExchange(host.count, 0, n, n + 1) === n) break;
    }
  }
  if (!host) {
    const count = new Int32Array(new SharedArrayBuffer(4));
    count[0] = 1;
    const worker = new Worker(new URL(`./pg-query-host-worker${extname(import.meta.filename)}`, import.meta.url), {
      name: "pg-query-host",
      workerData: { ...config, count } satisfies PgHostData,
      execArgv: process.execArgv.filter(
        (arg) => arg === "--experimental-strip-types" || arg === "--enable-source-maps",
      ),
    });
    host = { worker, count };
    hosts.set(key, host);
    const evict = () => {
      Atomics.store(count, 0, 0);
      if (hosts.get(key)?.worker === worker) hosts.delete(key);
    };
    // The host publishes the original failure to its ports before the deferred error event.
    worker.once("error", evict);
    worker.once("exit", evict);
    worker.unref();
  }
  host.worker.postMessage(session, [session.responsePort]);
}

if (isMainThread && !getEnvironmentData(register)) {
  setEnvironmentData(register, true);
  process.on("workerMessage", (message: Open) => {
    if (message?.type === register) attach(message);
  });
}

export function openPgQueryEndpoint(
  {
    connectionString,
    authorityConnectionString,
    statementTimeoutMs,
    blobStore,
    requireRuntimeRole,
    authoredRoot,
    scope,
    repoId,
  }: PgTaskQueryReaderOptions,
  path: string,
  ready: Int32Array,
  state: Int32Array,
  requestPort: MessagePort,
  responsePort: MessagePort,
): PgQueryEndpoint {
  const open: Open = {
    type: register,
    config: { connectionString, authorityConnectionString, statementTimeoutMs },
    session: { blobStore, requireRuntimeRole, authoredRoot, scope, repoId, path, ready, state, responsePort },
  };
  // A standalone worker whose parent does not load storage owns its own registry.
  if (isMainThread || !getEnvironmentData(register)) attach(open);
  else void postMessageToThread(0, open, [responsePort]).catch(consumeKnownError);
  // Closing the local end also cancels the peer on abrupt caller-thread exit.
  return {
    postMessage: (value) => requestPort.postMessage(value),
    terminate: () => requestPort.close(),
    unref: () => requestPort.unref(),
    on: requestPort.on.bind(requestPort),
  };
}
