import path from "node:path";
import { cellCodedError } from "../repo-cell-errors.ts";
import { Worker } from "node:worker_threads";
import type { SqliteEventStore } from "@harness-anything/storage/sqlite";
import type { ReplicationPosition } from "@harness-anything/storage";
import type { ReplicaGeneration } from "../../fleet-sync/fleet/replica-generation.ts";
import type { MissingReplicaDocumentHeadBlobs } from "./replica-document-heal.ts";

const mapDelete = Map.prototype.delete;

type Reads = {
  page: ReturnType<SqliteEventStore["replicationCommits"]>;
  cut: { writerEpoch: number; position: ReplicationPosition; tipPresent: boolean };
  documents: MissingReplicaDocumentHeadBlobs;
};
export type ReplicationRead =
  | { kind: "page"; repoId: string; rootDir: string; after: ReplicationPosition; limit: number }
  | { kind: "cut"; repoId: string; generation: ReplicaGeneration }
  | { kind: "documents"; generation: ReplicaGeneration };
type Reply = { id: number; value: Reads[keyof Reads] } | { id: number; failure: { message: string; code?: string } };

/** One lazy reader per listener. Streams share prepared statements but never cursors or results. */
export function createReplicationReader() {
  let worker: Worker | undefined,
    serial = 0,
    closed = false;
  const pending = new Map<number, { resolve: (value: Reads[keyof Reads]) => void; reject: (error: Error) => void }>();
  function start() {
    const current = new Worker(
      new URL(`./replication-reader-worker${path.extname(import.meta.filename)}`, import.meta.url),
      { name: "replica-reader" },
    );
    const fail = (error: Error) => {
      if (worker !== current) return;
      worker = undefined;
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
    current.on("message", (reply: Reply) => {
      const request = pending.get(reply.id);
      if (!request) return;
      mapDelete.call(pending, reply.id);
      if ("failure" in reply)
        request.reject(
          reply.failure.code
            ? cellCodedError(reply.failure.code, reply.failure.message)
            : new Error(reply.failure.message),
        );
      else request.resolve(reply.value);
    });
    current.once("error", fail);
    current.once("exit", (code) => fail(new Error(`Replication reader exited (${code})`)));
    return current;
  }
  return {
    async read<T extends ReplicationRead>(query: T): Promise<Reads[T["kind"]]> {
      if (closed) throw new Error("Replication reader is closed.");
      const current = (worker ??= start()),
        id = ++serial;
      const result = Promise.withResolvers<Reads[keyof Reads]>();
      current.postMessage({ id, query });
      pending.set(id, result);
      return (await result.promise) as Reads[T["kind"]];
    },
    release(repoId: string) {
      worker?.postMessage({ release: repoId });
    },
    async close() {
      closed = true;
      if (!worker) return;
      const exited = Promise.withResolvers<void>();
      worker.once("exit", () => exited.resolve());
      worker.postMessage({ close: true });
      await exited.promise;
    },
  };
}

/** Repoint and repair hold generation pins only for the requested inspection. */
export async function inspectReplica<T extends Exclude<ReplicationRead, { kind: "page" }>>(query: T) {
  const reader = createReplicationReader();
  try {
    return await reader.read(query);
  } finally {
    await reader.close();
  }
}

export function readCenterReplicationBatch<T>(input: {
  readonly head: ReplicationPosition;
  readonly after: ReplicationPosition;
  readonly retentionWindowCommits: number;
  readonly readCommits: (after: ReplicationPosition, limit: number) => T;
}): T | { readonly commits: []; readonly done: true; readonly head: ReplicationPosition } | null {
  // A slot beyond the retention cap has lost its suffix (max_slot_wal_keep_size): resync.
  if (input.head.sequence - input.after.sequence > input.retentionWindowCommits) return null;
  if (
    input.head.history === input.after.history &&
    input.head.sequence === input.after.sequence &&
    input.head.revision === input.after.revision
  )
    return { commits: [], done: true, head: input.head };
  return input.readCommits(input.after, 64);
}
