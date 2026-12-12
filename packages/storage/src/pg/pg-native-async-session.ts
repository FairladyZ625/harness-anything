import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import type { ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import type { PgEpochRequest } from "../postgres/pg-epoch-transaction.ts";
import type { PostgresTaskEventStoreRequest, PostgresTaskEventStoreResult } from "../postgres/pg-task-event-store.ts";
import { createPostgresPool, withPostgresTransaction } from "../postgres/transaction.ts";
import type { WriterEpochLease } from "../writer-epoch-contract.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

const loadAdjacent = createRequire(import.meta.url);

export interface PgNativeAsyncSessionOptions {
  readonly connectionString: string;
  readonly authorityConnectionString?: string;
  readonly blobStore?: ContentBlobStoreConfig;
  readonly requireRuntimeRole?: boolean;
  readonly authoredRoot?: string;
  readonly scope: PgProjectionScope;
  readonly repoId: string;
  readonly statementTimeoutMs?: number;
}

/** PostgreSQL event and writer-epoch operations on native pg.Pool promises. */
export interface PgNativeAsyncSession {
  readonly canonical: (request: PostgresTaskEventStoreRequest) => Promise<PostgresTaskEventStoreResult>;
  readonly epoch: (request: PgEpochRequest) => Promise<WriterEpochLease | number | null>;
  readonly close: () => Promise<void>;
}

export async function openPgNativeAsyncSession(options: PgNativeAsyncSessionOptions): Promise<PgNativeAsyncSession> {
  const statementTimeoutMs = options.statementTimeoutMs ?? storageReadPolicy.defaultValue.deadlines.query;
  const scope = { ...options.scope, readers: options.scope.readers ?? [] };
  const pool = createPostgresPool(options.connectionString, {
      max: 4,
      statement_timeout: statementTimeoutMs,
      connectionTimeoutMillis: statementTimeoutMs,
    }),
    authority = options.authorityConnectionString
      ? createPostgresPool(options.authorityConnectionString, {
          max: 1,
          statement_timeout: statementTimeoutMs,
          connectionTimeoutMillis: statementTimeoutMs,
        })
      : null;
  // An idle socket can fail between requests. pg evicts it before emitting on the pool.
  pool.on("error", consumeKnownError);
  authority?.on("error", consumeKnownError);
  const extension = extname(import.meta.filename),
    dialect = loadAdjacent(`../postgres/dialect${extension}`) as typeof import("../postgres/dialect.ts"),
    eventStoreModule = loadAdjacent(
      `../postgres/pg-task-event-store${extension}`,
    ) as typeof import("../postgres/pg-task-event-store.ts"),
    epochModule = loadAdjacent(
      `../postgres/pg-epoch-transaction${extension}`,
    ) as typeof import("../postgres/pg-epoch-transaction.ts"),
    { normalizePostgresRuntimeError, verifyPostgresRuntimeSchema } = loadAdjacent(
      `./pg-schema-migration${extension}`,
    ) as typeof import("./pg-schema-migration.ts"),
    materialization = loadAdjacent(
      `./pg-query-model-materialize${extension}`,
    ) as typeof import("./pg-query-model-materialize.ts"),
    relationAudit = loadAdjacent(
      `./pg-relation-cycle-audit${extension}`,
    ) as typeof import("./pg-relation-cycle-audit.ts"),
    blobStore = options.blobStore
      ? (
          loadAdjacent(
            `../postgres/s3-content-blob-store${extension}`,
          ) as typeof import("../postgres/s3-content-blob-store.ts")
        ).createContentBlobStore(options.blobStore)
      : undefined,
    readAuthoredDocument = options.authoredRoot
      ? (() => {
          const { readAuthoredNode } = loadAdjacent(
            `../authored-node-read${extension}`,
          ) as typeof import("../authored-node-read.ts");
          return (logicalPath: string) => {
            const node = readAuthoredNode(join(options.authoredRoot!, ...logicalPath.split("/")));
            return node
              ? { ...node, nodeKind: node.mode === "120000" ? ("symbolic-link" as const) : ("file" as const) }
              : null;
          };
        })()
      : undefined,
    { execute: canonical } = eventStoreModule.makePostgresTaskEventStore({
      pool,
      repoId: options.repoId,
      scope,
      blobStore,
      ...(readAuthoredDocument === undefined ? {} : { readAuthoredDocument }),
      project: (client, request) => {
        const { materializePgProjectionEvents } = loadAdjacent(
          `./pg-task-event-materialize${extension}`,
        ) as typeof import("./pg-task-event-materialize.ts");
        return materializePgProjectionEvents(client, scope, request, blobStore, { admitLiveRelationCycles: true });
      },
    }),
    epochs = authority ? epochModule.pgEpochTransactions(authority) : null,
    epoch = epochs?.execute;
  const rethrowRuntimeError = (error: unknown): never => {
    throw normalizePostgresRuntimeError(error);
  };
  try {
    const { dialectRuntimeRoleUnsafeQuery, ensurePoolDialectCapabilities } = dialect;
    const client = await pool.connect();
    try {
      const capabilities = await ensurePoolDialectCapabilities(pool, client);
      const durability = (await client.query<{ synchronous_commit: string }>("SHOW synchronous_commit")).rows[0];
      if (!durability || !["on", "remote_apply"].includes(durability.synchronous_commit)) {
        const error = new Error("PostgreSQL runtime requires synchronous_commit=on or remote_apply");
        Reflect.set(error, "code", "pg_synchronous_commit_unsafe");
        throw error;
      }
      if (options.requireRuntimeRole) {
        const role = (await client.query<{ unsafe: boolean }>(dialectRuntimeRoleUnsafeQuery(capabilities))).rows[0];
        if (!role || role.unsafe) {
          const error = new Error("PostgreSQL runtime requires a non-owner role without BYPASSRLS");
          Reflect.set(error, "code", "pg_runtime_role_unsafe");
          throw error;
        }
        await verifyPostgresRuntimeSchema(client, capabilities);
      }
    } finally {
      client.release();
    }
    for (;;) {
      const page = await withPostgresTransaction(
        pool,
        (client) => relationAudit.maintainPgRelationCycleAuditPage(client, scope),
        scope,
      );
      if (page.done) break;
    }
    await withPostgresTransaction(
      pool,
      async (client) => {
        const metadata = await client.query<{ watermark: string }>(
          "SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'",
          [scope.tenantId, scope.projectId, scope.policyEpoch],
        );
        await materialization.initializePgTerminalMaterialization(
          client,
          scope,
          Number(metadata.rows[0]?.watermark ?? 0),
          undefined,
          blobStore,
        );
      },
      scope,
    );
    return {
      canonical: (request) => canonical(request).catch(rethrowRuntimeError),
      epoch: async (request) => {
        if (!epoch)
          throw new Error("PG epoch authority is unavailable during a read session or without a management connection");
        return epoch(request).catch(rethrowRuntimeError);
      },
      close: async () => {
        try {
          await epochs?.close();
        } finally {
          try {
            await blobStore?.close?.();
          } finally {
            await Promise.all([authority?.end(), pool.end()]);
          }
        }
      },
    };
  } catch (error) {
    await Promise.allSettled([epochs?.close(), blobStore?.close?.(), authority?.end(), pool.end()]);
    throw normalizePostgresRuntimeError(error);
  }
}
