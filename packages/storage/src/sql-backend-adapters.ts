import type { LedgerEventStorePort, TaskProjectionPort, TaskProjectionReaderPort } from "@harness-anything/kernel";
import type { PgQueryConnectionOptions, PgTaskQueryReader } from "./pg/pg-task-query-reader.ts";
import type { PostgresStorageBackendConfig } from "./storage-backend.ts";
import type { PersistentWriterEpoch } from "./writer-epoch-contract.ts";
import type { PostgresTaskProjectionFactoryOptions } from "./projection/rebuildable-task-projection-factory.ts";

export type SqlTaskQueryReaderOpener = (
  options: Omit<PgQueryConnectionOptions, "scope"> & {
    readonly storage: PostgresStorageBackendConfig;
    readonly requireRuntimeRole?: boolean;
    readonly epochAuthority?: boolean;
  },
) => PgTaskQueryReader;

export type ExternalWriterEpochOpener = (options: {
  readonly stateRoot: string;
  readonly storage: PostgresStorageBackendConfig;
  readonly holderId?: string;
  readonly now?: () => string;
  readonly initialEpochFloor?: number;
}) => PersistentWriterEpoch;

export type ExternalTaskProjectionFactory = (options: PostgresTaskProjectionFactoryOptions) => TaskProjectionPort;

export interface SqlBackendAdapters {
  readonly createSqlTaskQueryReader?: SqlTaskQueryReaderOpener;
  readonly openPgWriterEpoch?: ExternalWriterEpochOpener;
  readonly makePgTaskProjection?: ExternalTaskProjectionFactory;
}

type RegisteredAdapters = {
  createSqlTaskQueryReader?: SqlTaskQueryReaderOpener;
  openPgWriterEpoch?: ExternalWriterEpochOpener;
  makePgTaskProjection?: ExternalTaskProjectionFactory;
};
const adapters: Record<"postgres", RegisteredAdapters> = { postgres: {} };

/** Register PostgreSQL runtime adapters without coupling SQLite entrypoints to external drivers. */
export function registerSqlBackendAdapters(next: SqlBackendAdapters, backend: "postgres" = "postgres"): void {
  const target = adapters[backend];
  if (next.createSqlTaskQueryReader) target.createSqlTaskQueryReader = next.createSqlTaskQueryReader;
  if (next.openPgWriterEpoch) target.openPgWriterEpoch = next.openPgWriterEpoch;
  if (next.makePgTaskProjection) target.makePgTaskProjection = next.makePgTaskProjection;
}

export function requireSqlTaskQueryReader(backend: "postgres" = "postgres"): SqlTaskQueryReaderOpener {
  if (!adapters[backend].createSqlTaskQueryReader) {
    throw new Error(
      'SQL query reader for "postgres" is not registered; import "@harness-anything/storage" or "@harness-anything/storage/pg"',
    );
  }
  return adapters[backend].createSqlTaskQueryReader;
}

export function requireExternalWriterEpochOpener(backend: "postgres" = "postgres"): ExternalWriterEpochOpener {
  if (!adapters[backend].openPgWriterEpoch) {
    throw new Error(
      'Writer epoch authority for "postgres" is not registered; import "@harness-anything/storage" or "@harness-anything/storage/pg"',
    );
  }
  return adapters[backend].openPgWriterEpoch;
}

export function requireExternalTaskProjectionFactory(backend: "postgres" = "postgres"): ExternalTaskProjectionFactory {
  if (!adapters[backend].makePgTaskProjection) {
    throw new Error(
      'Task projection factory for "postgres" is not registered; import "@harness-anything/storage" or "@harness-anything/storage/pg"',
    );
  }
  return adapters[backend].makePgTaskProjection;
}

export type { LedgerEventStorePort, TaskProjectionReaderPort };
