import { Worker } from "node:worker_threads";
import { tracingChannel } from "node:diagnostics_channel";
import path from "node:path";
import type { ReplicationPosition } from "./store/replication-log.ts";
import { prepareStorageWorkerContext } from "./storage-worker-context.ts";

export type BaseBackupSchema = "fleet-basebackup/v3" | "fleet-basebackup/v4";
export type BaseBackupFormat = "v3" | "v4";
export type BaseBackupObjectTier = "hot" | "cold";

export interface BaseBackupMetadata {
  readonly schema: BaseBackupSchema;
  readonly readerProfile: { readonly personId: string; readonly nodeId: string } | null;
  readonly repoId: string;
  readonly position: ReplicationPosition;
  readonly ledgerGeneration: number;
  readonly projectionSchema: number;
}
export type BaseBackupMode = "monolithic" | "split";
export interface BaseBackupObjectEntry {
  readonly sha256: string;
  readonly size: number;
  readonly tier?: BaseBackupObjectTier;
}
export interface BaseBackupArchive {
  readonly metadata: BaseBackupMetadata;
  readonly file: string;
  readonly size: number;
  readonly sha256: string;
  readonly mode?: BaseBackupMode;
  readonly objects?: readonly BaseBackupObjectEntry[];
  readonly objectCount?: number;
  readonly hotObjectCount?: number;
  readonly coldObjectCount?: number;
  readonly segmentRevision?: number;
}
export interface SqliteBaseBackupInput {
  readonly readerProfile?: BaseBackupMetadata["readerProfile"];
  readonly ledgerPath: string;
  readonly projectionPath: string;
  readonly directory: string;
  readonly mode?: BaseBackupMode;
  readonly format?: BaseBackupFormat;
  readonly hotSetThresholdBytes?: number;
  readonly replicaLogWindowCommits?: number;
}
export interface PostgresBaseBackupInput {
  readonly readerProfile?: BaseBackupMetadata["readerProfile"];
  readonly storage:
    | import("./storage-backend.ts").PostgresStorageBackendConfig
    | import("./storage-backend.ts").PGliteStorageBackendConfig;
  readonly repoId: string;
  readonly directory: string;
  readonly mode?: BaseBackupMode;
  readonly format?: BaseBackupFormat;
  readonly hotSetThresholdBytes?: number;
  /** A sealed prior PostgreSQL SQLite basebackup payload, when one is available for this repo. */
  readonly priorSqliteBaseBackupDirectory?: string;
  /** Center-owned rolling directory for the next sealed SQLite pair. */
  readonly sqliteBaseBackupCacheDirectory?: string;
  /** Publish hard links only after the archive has read the scratch files. */
  readonly deferSqliteBaseBackupCachePublish?: boolean;
}
export type BaseBackupInput = SqliteBaseBackupInput | PostgresBaseBackupInput;
/** Observational span lasts through archive completion, beyond the earlier writer-barrier release. */
export const fleetBaseBackupTrace = tracingChannel<{ repoId: string | null }>("harness.fleet.basebackup");

/** Call under the repo writer/projection barrier; release it once this resolves, not after complete. */
export function startBaseBackup(
  input: BaseBackupInput,
  signal?: AbortSignal,
): Promise<{
  readonly metadata: BaseBackupMetadata;
  readonly complete: Promise<BaseBackupArchive>;
}> {
  let pinned = false;
  let resolveComplete!: (archive: BaseBackupArchive) => void;
  let rejectComplete!: (error: Error) => void;
  const complete = new Promise<BaseBackupArchive>((resolve, reject) => {
    resolveComplete = resolve;
    rejectComplete = reject;
  });
  const trace = { repoId: "repoId" in input ? input.repoId : null };
  // Handlers and captured state exist before the worker can report its first message.
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const context = "storage" in input ? prepareStorageWorkerContext(input.storage, input.repoId) : undefined;
    const worker = new Worker(
      new URL(`./fleet-basebackup-worker${path.extname(import.meta.filename)}`, import.meta.url),
      {
        workerData: { ...input, storageContext: context?.context },
        transferList: context?.transferList,
      },
    );
    fleetBaseBackupTrace.start.publish(trace);
    const abort = () => {
      void worker.terminate();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const fail = (error: Error) => {
      if (pinned) rejectComplete(error);
      else reject(error);
    };
    let completed = false;
    worker.on(
      "message",
      (
        message: { kind: "pinned"; metadata: BaseBackupMetadata } | { kind: "complete"; archive: BaseBackupArchive },
      ) => {
        if (message.kind === "pinned") {
          trace.repoId = message.metadata.repoId;
          fleetBaseBackupTrace.asyncStart.publish(trace);
          pinned = true;
          resolve({ metadata: message.metadata, complete });
        } else {
          completed = true;
          resolveComplete(message.archive);
        }
      },
    );
    worker.on("error", fail);
    worker.on("exit", (code) => {
      context?.close();
      fleetBaseBackupTrace.end.publish(trace);
      signal?.removeEventListener("abort", abort);
      if (!completed) fail(new Error(`base backup worker exited before completion (${code})`));
    });
  });
}
