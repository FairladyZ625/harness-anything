import type { Pool } from "pg";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import type { PostgresAppendHooks, PostgresEventStoreScope } from "../postgres/pg-event-store.ts";
import { makePostgresTaskEventStore } from "../postgres/pg-task-event-store.ts";
import { createPgEntityStore, type PgEntityDeclarationStore } from "./pg-entity-store.ts";
import { materializePgProjectionEvents } from "./pg-task-event-materialize.ts";
import { createPgTaskProjectionSource, type PgTaskProjectionSource } from "./pg-task-source.ts";

export interface PgStorageBackendOptions {
  readonly pool: Pool;
  readonly repoId: string;
  readonly scope: PostgresEventStoreScope;
  /** Optional authored-tree capability used by document replacement admission. */
  readonly readAuthoredDocument?: PostgresAppendHooks["readAuthoredDocument"];
  /** Optional external content blob store (defaults to PG inline bytea when omitted). */
  readonly blobStore?: ContentBlobStore;
  /** Multi-session PostgreSQL writers close relation-cycle write skew in the append transaction. */
  readonly admitLiveRelationCycles?: boolean;
}

export { resolvePostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";

/** Shared PostgreSQL-dialect storage ports; callers retain ownership of the supplied pool. */
export function createPgStorageBackend(options: PgStorageBackendOptions): PgStorageBackend {
  const scope = { ...options.scope, readers: [...new Set(options.scope.readers)].sort() };
  if (!options.repoId || !scope.tenantId || !scope.projectId || !Number.isSafeInteger(scope.policyEpoch))
    throw new TypeError("PostgreSQL storage requires repo, tenant, project, and policy epoch scope");
  const eventStore = makePostgresTaskEventStore({
      pool: options.pool,
      repoId: options.repoId,
      scope,
      readAuthoredDocument: options.readAuthoredDocument,
      blobStore: options.blobStore,
      project: (client, input) =>
        materializePgProjectionEvents(client, scope, input, options.blobStore, {
          admitLiveRelationCycles: options.admitLiveRelationCycles === true,
        }),
    }),
    projection = createPgTaskProjectionSource({ pool: options.pool, repoId: options.repoId, scope }),
    entities = createPgEntityStore({ pool: options.pool, scope });
  return { eventStore, projection, entities };
}

export interface PgStorageBackend {
  readonly eventStore: ReturnType<typeof makePostgresTaskEventStore>;
  readonly projection: PgTaskProjectionSource;
  readonly entities: PgEntityDeclarationStore;
}
