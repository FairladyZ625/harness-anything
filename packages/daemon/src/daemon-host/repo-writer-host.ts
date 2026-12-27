import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { daemonWriterSupportsCommitPhase } from "@harness-anything/storage";
import { MessageChannel, Worker } from "node:worker_threads";
import type { RepoWriterBootstrapV1 } from "./repo-writer-protocol.ts";
import { attachScheduleBackupHostBridge } from "./schedule-backup-worker.ts";

interface SharedOrchestrationHostEntry {
  readonly host: Worker;
  connections: number;
}

const SQLITE_ORCHESTRATION_SHARD_COUNT = daemonRuntimePolicy.defaultValue.daemon.sqliteOrchestrationShardCount;
const sharedShards: (SharedOrchestrationHostEntry | undefined)[] = Array.from({
  length: SQLITE_ORCHESTRATION_SHARD_COUNT,
});

/** Deterministic shard mapping by repoId so each SQLite repository retains single-owner thread affinity
 * while independent repositories attach and orchestrate concurrently across the bounded shard pool
 * (dec_25C40712521008951E7EBDF56B/CH3). */
export function repoOrchestrationShardIndex(
  repoId: string,
  shardCount: number = SQLITE_ORCHESTRATION_SHARD_COUNT,
): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < repoId.length; index += 1) {
    hash ^= repoId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  return (hash >>> 0) % shardCount;
}

/** SQLite shares a bounded repoId-sharded orchestration pool; a SQL COMMIT that can wait indefinitely owns a separate host turn. */
export function connectRepoWriterHost(
  writer: Worker,
  bootstrap: RepoWriterBootstrapV1,
  options: { readonly createHost?: () => Worker } = {},
): void {
  // A PG SyncRep wait cannot block preparation, runtime callbacks or writes for
  // other repositories. SQLite acceptance is bounded in-process WAL work, sharded
  // across a bounded pool keyed by repoId so one repo's open/Atomics.wait does not
  // freeze unrelated SQLite repos.
  const dedicated = daemonWriterSupportsCommitPhase(bootstrap.config.storage),
    shardIndex = dedicated ? -1 : repoOrchestrationShardIndex(bootstrap.config.repoId),
    createHost =
      options.createHost ??
      (() =>
        new Worker(
          new URL(`./repo-orchestration-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url),
          {
            name: dedicated ? "repo-orchestration" : `repo-orchestration-${shardIndex}`,
            execArgv: process.execArgv.filter(
              (arg) => arg === "--experimental-strip-types" || arg === "--enable-source-maps",
            ),
          },
        ));
  let sharedEntry: SharedOrchestrationHostEntry | undefined;
  let currentHost: Worker;
  if (dedicated) {
    currentHost = createHost();
  } else {
    let existing = sharedShards[shardIndex];
    if (!existing) {
      existing = { host: createHost(), connections: 0 };
      sharedShards[shardIndex] = existing;
    }
    existing.connections += 1;
    sharedEntry = existing;
    currentHost = existing.host;
  }
  attachScheduleBackupHostBridge(currentHost);
  const channel = new MessageChannel(),
    nativePost = writer.postMessage.bind(writer),
    commitState = new Int32Array(new SharedArrayBuffer(8)),
    syncState = new Int32Array(new SharedArrayBuffer(12));
  Atomics.store(commitState, 1, 1);
  Atomics.store(syncState, 2, 1);
  let writerExited = false;
  const wakeDisconnected = () => {
    Atomics.store(commitState, 1, 0);
    Atomics.compareExchange(commitState, 0, 0, -1);
    Atomics.notify(commitState, 0);
    Atomics.store(syncState, 2, 0);
    Atomics.compareExchange(syncState, 0, 0, -1);
    Atomics.notify(syncState, 0);
  };
  channel.port1.on("message", (message: { schema?: string; response?: import("node:worker_threads").MessagePort }) => {
    if (message.schema === "canonical-commit/v1") {
      if (writerExited) {
        wakeDisconnected();
        message.response?.close();
        return;
      }
      void new Promise<void>((resolve) => {
        nativePost(message, [message.response!]);
        resolve();
      }).catch((error: unknown) => {
        message.response?.close();
        failHost(error instanceof Error ? error : new Error(String(error)));
      });
    } else if (message.schema === "canonical-writer-crash/v1") {
      if (!writerExited) nativePost(message);
    } else writer.emit("message", message);
  });
  const cleanupHostListeners = () => {
    currentHost.off("error", hostFailure);
    currentHost.off("exit", hostExit);
  };
  const failHost = (error: Error) => {
    if (writerExited) return;
    wakeDisconnected();
    if (sharedEntry && sharedShards[shardIndex] === sharedEntry) sharedShards[shardIndex] = undefined;
    cleanupHostListeners();
    writer.emit("error", error);
    void writer.terminate?.();
  };
  const hostFailure = (error: Error) => failHost(error);
  const hostExit = (code: number) => {
    const error = new Error(`RepoOrchestrationWorker exited unexpectedly with code ${code}`) as Error & {
      code: string;
    };
    error.code = "repo_orchestration_exited";
    return failHost(error);
  };
  currentHost.on("error", hostFailure);
  currentHost.on("exit", hostExit);
  writer.once("exit", () => {
    writerExited = true;
    wakeDisconnected();
    channel.port1.close();
    cleanupHostListeners();
    if (dedicated) {
      void currentHost.terminate();
    } else if (sharedEntry) {
      sharedEntry.connections -= 1;
      if (sharedEntry.connections === 0) {
        if (sharedShards[shardIndex] === sharedEntry) sharedShards[shardIndex] = undefined;
        void currentHost.terminate();
      }
    }
  });
  writer.postMessage = (message: unknown, transferList) => {
    const schema = (message as { schema?: string } | null)?.schema;
    if (schema?.startsWith("harness-repo-writer-")) {
      writer.emit("orchestration-post", message);
      channel.port1.postMessage(message, transferList);
    } else nativePost(message, transferList);
  };
  currentHost.postMessage(
    {
      bootstrap: {
        ...bootstrap,
        commitState: commitState.buffer as SharedArrayBuffer,
        syncState: syncState.buffer as SharedArrayBuffer,
      },
      port: channel.port2,
    },
    [channel.port2],
  );
}
