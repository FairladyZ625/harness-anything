import { createRequire } from "node:module";
import { extname } from "node:path";
import type { Pool } from "pg";
import type { ContentBlobStore, ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import { executePostgresRead, type HeadRow } from "../postgres/pg-event-store.ts";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import { pgAggregateQueries, type PgAggregateQueries } from "./pg-aggregate-queries.ts";
import { pgCoreReadQueries, type PgCoreReadQueries } from "./pg-core-reads.ts";
import { pgDispatchLifecycleQueries, type PgDispatchLifecycleQueries } from "./pg-dispatch-lifecycle.ts";
import { pgEventQueries, readCutInTransaction } from "./pg-event-queries.ts";
import { pgGraphQueries, type PgGraphQueries } from "./pg-graph-queries.ts";
import { pgReadSessionPool } from "./pg-read-savepoint.ts";
import { pgRelationPortQueries, type PgRelationPortQueries } from "./pg-relation-port-queries.ts";
import { pgRuntimeDispatchQueries, type PgRuntimeDispatchQueries } from "./pg-runtime-dispatch-queries.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { pgTaskEventQueries, type PgTaskEventQueries } from "./pg-task-event-queries.ts";
import { pgTaskIndexQueries, type PgTaskIndexQueries } from "./pg-task-index-queries.ts";
import { pgValueQueries, type PgValueQueries } from "./pg-value-queries.ts";

export { createPostgresPool } from "../postgres/transaction.ts";
export { resolvePostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
export type { ContentBlobStore, ContentBlobStoreConfig };

const loadAdjacent = createRequire(import.meta.url);

/** Load the S3 blob store lazily so unconfigured read hosts stay off the AWS SDK / child_process closure. */
export function openReadOnlyContentBlobStore(config: ContentBlobStoreConfig): ContentBlobStore {
  const mod = loadAdjacent(`../postgres/s3-content-blob-store${extname(import.meta.filename)}`) as {
    readonly createContentBlobStore: (input: ContentBlobStoreConfig) => ContentBlobStore;
  };
  return mod.createContentBlobStore(config);
}

class DocumentMetadataPending extends Error {
  readonly code = "projection_pending";
}

type PgEventReadQueries = ReturnType<typeof pgEventQueries>;

export type PgProjectionReadSession = PgCoreReadQueries &
  PgAggregateQueries &
  PgTaskIndexQueries &
  PgRelationPortQueries &
  PgValueQueries &
  PgEventReadQueries &
  PgRuntimeDispatchQueries &
  PgDispatchLifecycleQueries &
  PgTaskEventQueries &
  PgGraphQueries & {
    readonly path: string;
    readonly readDocumentWithoutBody: (
      logicalPath: string,
      history?: boolean,
    ) => ReturnType<PgValueQueries["readDocument"]>;
    readonly readCanonicalHead: () => Promise<{
      readonly revision: number;
      readonly opId: string;
      readonly eventDigest: `sha256:${string}`;
    } | null>;
    readonly readContentBlob: (sha256: string) => Promise<Uint8Array | null>;
    readonly readContentBlobRange: (sha256: string, offset: number, maxBytes: number) => Promise<Uint8Array | null>;
    readonly readContentBlobSize: (sha256: string) => Promise<number | null>;
  };

/** Each request owns one repeatable-read snapshot; overlapping session queries serialize per client. */
export function withPgProjectionReadSession<Result>(
  pool: Pool,
  options: {
    readonly scope: PgProjectionScope;
    readonly repoId: string;
    readonly signal: AbortSignal;
    readonly deadlineAt: number;
    readonly blobStore?: ContentBlobStore;
    /** All-or-nothing projections abort on the first error and share the original reader cut. */
    readonly pinCut?: boolean;
  },
  read: (projection: PgProjectionReadSession) => Promise<Result>,
): Promise<Result> {
  const { signal, deadlineAt, scope, repoId, blobStore } = options;
  const eventScope = { ...scope, readers: [...new Set(scope.readers ?? [])].sort() };
  return withPostgresTransaction(
    pool,
    async (client) => {
      signal.throwIfAborted();
      await client.query("SELECT set_config('statement_timeout', $1, true)", [
        String(Math.max(1, deadlineAt - Date.now())),
      ]);
      const pinned = options.pinCut
        ? {
            scope,
            repoId,
            cut: await readCutInTransaction(client, scope, scope.readers ?? [], repoId),
            abortOnError: true,
          }
        : undefined;
      const sessionPool = pgReadSessionPool(
        () => {
          signal.throwIfAborted();
          return client;
        },
        () => pinned,
      );
      const sourceOptions = {
        pool: sessionPool,
        scope,
        repoId,
        ownsPool: false,
      };
      const core = pgCoreReadQueries(sourceOptions);
      const projection: PgProjectionReadSession = {
        path: "postgres:read-session",
        ...core,
        ...pgAggregateQueries(sourceOptions),
        ...pgTaskIndexQueries(sourceOptions, { read: core.read, list: core.list }, () => new Date().toISOString()),
        ...pgRelationPortQueries(sourceOptions),
        ...pgValueQueries(sourceOptions),
        ...pgEventQueries(sourceOptions),
        ...pgRuntimeDispatchQueries(sourceOptions),
        ...pgDispatchLifecycleQueries(sourceOptions),
        ...pgTaskEventQueries(sourceOptions),
        ...pgGraphQueries(sourceOptions),
        readDocumentWithoutBody: (logicalPath, history = false) =>
          withPostgresTransaction(
            sessionPool,
            async (txClient) => {
              const cut = await readCutInTransaction(txClient, scope, [...(scope.readers ?? [])], repoId);
              const rows = await txClient.query<{ document_metadata: string | null }>(
                `SELECT COALESCE(document_metadata, ha_document_metadata_from_value(value)) AS document_metadata
                  FROM ha_projection_values
                  WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id='' AND entity_id=$5
                  AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
                [
                  scope.tenantId,
                  scope.projectId,
                  scope.policyEpoch,
                  history ? "document-history" : "document",
                  logicalPath,
                  scope.readers ?? [],
                ],
              );
              const row = rows.rows[0];
              if (row?.document_metadata === null)
                throw new DocumentMetadataPending("Document metadata backfill is pending; retry after migration.");
              return {
                ...cut,
                document: row ? { ...JSON.parse(row.document_metadata!), body: "" } : null,
              };
            },
            scope,
            { isolationLevel: "repeatable read", readOnly: true },
          ),
        readCanonicalHead: async () => {
          const row = (await executePostgresRead(sessionPool, eventScope, "head", { repoId })) as HeadRow | null;
          return !row || Number(row.revision) === 0
            ? null
            : {
                revision: Number(row.revision),
                opId: row.head_op_id!,
                eventDigest: row.head_event_digest as `sha256:${string}`,
              };
        },
        readContentBlob: async (sha256) => {
          const body = (await executePostgresRead(
            sessionPool,
            eventScope,
            "content-blob",
            { sha256 },
            { blobStore, signal },
          )) as string | null;
          return body === null ? null : Uint8Array.from(Buffer.from(body, "base64"));
        },
        readContentBlobRange: (sha256, offset, maxBytes) =>
          executePostgresRead(
            sessionPool,
            eventScope,
            "content-blob-range",
            { sha256, offset, maxBytes },
            { blobStore, signal },
          ) as Promise<Uint8Array | null>,
        readContentBlobSize: (sha256) =>
          executePostgresRead(sessionPool, eventScope, "content-blob-size", { sha256 }) as Promise<number | null>,
      };
      return await read(projection);
    },
    scope,
    { isolationLevel: "repeatable read", readOnly: true },
  );
}
