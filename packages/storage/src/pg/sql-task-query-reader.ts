import type { PostgresStorageBackendConfig } from "../storage-backend.ts";
import { resolvePostgresEventStoreScope } from "./backend.ts";
import { createPgTaskQueryReader, type PgQueryConnectionOptions } from "./pg-task-query-reader.ts";
import { makePgTaskProjection } from "./pg-task-projection.ts";
import { openPgWriterEpoch } from "../postgres/pg-writer-epoch.ts";
import { registerSqlBackendAdapters } from "../sql-backend-adapters.ts";

registerSqlBackendAdapters({
  createSqlTaskQueryReader,
  openPgWriterEpoch,
  makePgTaskProjection,
});

/** Select the physical owner once; callers retain the same synchronous query port. */
export function createSqlTaskQueryReader(
  options: Omit<PgQueryConnectionOptions, "scope"> & {
    readonly storage: PostgresStorageBackendConfig;
    readonly requireRuntimeRole?: boolean;
    readonly epochAuthority?: boolean;
  },
) {
  const { storage, requireRuntimeRole, epochAuthority, ...connection } = options,
    common = { ...connection, scope: resolvePostgresEventStoreScope(storage.scope) };
  return createPgTaskQueryReader({
    ...common,
    connectionString: storage.connectionString,
    authorityConnectionString: epochAuthority ? storage.authorityConnectionString : undefined,
    blobStore: storage.blobStore,
    requireRuntimeRole,
  });
}
