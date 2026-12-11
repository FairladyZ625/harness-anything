import { createRequire } from "node:module";
import { extname } from "node:path";
import type { PGliteStorageBackendConfig, PostgresStorageBackendConfig } from "../storage-backend.ts";
import { resolvePostgresEventStoreScope } from "./backend.ts";
import {
  createPgTaskQueryReader,
  type PgQueryConnectionOptions,
  type PgTaskQueryReader,
} from "./pg-task-query-reader.ts";
import { makePgTaskProjection } from "./pg-task-projection.ts";
import { openPgWriterEpoch } from "../postgres/pg-writer-epoch.ts";
import { registerSqlBackendAdapters } from "../sql-backend-adapters.ts";

registerSqlBackendAdapters({
  createSqlTaskQueryReader,
  openPgWriterEpoch,
  makePgTaskProjection,
});

const loadAdjacent = createRequire(import.meta.url);
const sourceExtension = extname(import.meta.filename);
interface PgliteQueryOwnerModule {
  readonly createPGliteTaskQueryReader: (
    options: Omit<PgQueryConnectionOptions, "scope"> & {
      readonly scope: ReturnType<typeof resolvePostgresEventStoreScope>;
      readonly storage: PGliteStorageBackendConfig;
    },
  ) => PgTaskQueryReader;
  readonly preparePGliteWorkerContext: NonNullable<
    Parameters<typeof registerSqlBackendAdapters>[0]["pgliteWorkerContext"]
  >["prepare"];
  readonly installPGliteWorkerContext: NonNullable<
    Parameters<typeof registerSqlBackendAdapters>[0]["pgliteWorkerContext"]
  >["install"];
}
let pgliteOwner: PgliteQueryOwnerModule | undefined;

/** Load the embedded owner on first PGlite use. PostgreSQL and SQLite imports never evaluate it. */
export function ensurePgliteWorkerContext(): PgliteQueryOwnerModule {
  if (pgliteOwner) return pgliteOwner;
  pgliteOwner = loadAdjacent(`../pglite/query-owner${sourceExtension}`) as PgliteQueryOwnerModule;
  registerSqlBackendAdapters(
    {
      pgliteWorkerContext: {
        prepare: pgliteOwner.preparePGliteWorkerContext,
        install: pgliteOwner.installPGliteWorkerContext,
      },
    },
    "pglite",
  );
  return pgliteOwner;
}

/** Select the physical owner once; callers retain the same synchronous query port. */
export function createSqlTaskQueryReader(
  options: Omit<PgQueryConnectionOptions, "scope"> & {
    readonly storage: PostgresStorageBackendConfig | PGliteStorageBackendConfig;
    readonly requireRuntimeRole?: boolean;
    readonly epochAuthority?: boolean;
  },
) {
  const { storage, requireRuntimeRole, epochAuthority, ...connection } = options,
    common = { ...connection, scope: resolvePostgresEventStoreScope(storage.scope) };
  if (storage.backend === "pglite") {
    return ensurePgliteWorkerContext().createPGliteTaskQueryReader({ ...common, storage });
  }
  return createPgTaskQueryReader({
    ...common,
    connectionString: storage.connectionString,
    authorityConnectionString: epochAuthority ? storage.authorityConnectionString : undefined,
    blobStore: storage.blobStore,
    requireRuntimeRole,
  });
}
