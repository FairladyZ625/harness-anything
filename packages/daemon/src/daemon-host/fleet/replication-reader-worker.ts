import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { parentPort } from "node:worker_threads";
import { openSqliteEventStore, sqliteLedgerPath } from "@harness-anything/storage/sqlite";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { ReplicationRead } from "./replication-reader.ts";

const mapDelete = Map.prototype.delete;
const stores = new Map<string, { rootDir: string; ledger: ReturnType<typeof openSqliteEventStore> }>();
function release(repoId: string) {
  stores.get(repoId)?.ledger.close();
  mapDelete.call(stores, repoId);
}

async function readReplica(query: ReplicationRead) {
  if (query.kind === "documents") {
    const { inspectMissingReplicaDocumentHeadBlobs } = await import("./replica-document-heal.ts");
    return inspectMissingReplicaDocumentHeadBlobs(query.generation);
  }
  if (query.kind === "cut") {
    const { generation, repoId } = query;
    const ledger = openSqliteEventStore({
      databasePath: generation.ledgerPath,
      repoId,
      generation: generation.metadata.ledgerGeneration,
      readOnly: true,
    });
    try {
      const position = ledger.replicationPosition();
      return {
        position,
        tipPresent: position.revision === 0 || ledger.eventIdentityAtRevision(position.revision) !== null,
        writerEpoch: ledger.writerFence()?.epoch ?? 0,
      };
    } finally {
      ledger.close();
    }
  }
  const { repoId, rootDir, after, limit } = query;
  let entry = stores.get(repoId);
  if (entry?.rootDir !== rootDir) {
    release(repoId);
    if (stores.size >= storageReadPolicy.defaultValue.readRuntimeCache.sqliteMaxPerWorker)
      release(stores.keys().next().value!);
    entry = {
      rootDir,
      ledger: openSqliteEventStore({
        databasePath: sqliteLedgerPath(rootDir),
        rootInput: rootDir,
        repoId,
        readOnly: true,
      }),
    };
  }
  mapDelete.call(stores, repoId);
  stores.set(repoId, entry);
  return entry.ledger.replicationCommits(after, limit);
}

parentPort!.on(
  "message",
  async (message: { close: true } | { release: string } | { id: number; query: ReplicationRead }) => {
    if ("close" in message) {
      for (const repoId of stores.keys()) release(repoId);
      parentPort!.close();
      return;
    }
    if ("release" in message) return release(message.release);
    const { id, query } = message;
    try {
      parentPort!.postMessage({ id, value: await readReplica(query) });
    } catch (error) {
      consumeKnownError(error);
      parentPort!.postMessage({
        id,
        failure: {
          message: error instanceof Error ? error.message : String(error),
          code: typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
        },
      });
    }
  },
);
