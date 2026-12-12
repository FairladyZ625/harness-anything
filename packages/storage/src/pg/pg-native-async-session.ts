import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import path from "node:path";
import { dialectRuntimeRoleUnsafeQuery, ensurePoolDialectCapabilities } from "../postgres/dialect.ts";
import { createContentBlobStore } from "../postgres/s3-content-blob-store.ts";
import { pgEpochTransactions, type PgEpochRequest } from "../postgres/pg-epoch-transaction.ts";
import type { ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import type { PostgresTaskEventStoreRequest, PostgresTaskEventStoreResult } from "../postgres/pg-task-event-store.ts";
import { withPostgresTransaction, createPostgresPool } from "../postgres/transaction.ts";
import type { WriterEpochLease } from "../writer-epoch-contract.ts";
import { createPgStorageBackend } from "./backend.ts";
import { initializePgTerminalMaterialization } from "./pg-query-model-materialize.ts";
import { maintainPgRelationCycleAuditPage } from "./pg-relation-cycle-audit.ts";
import { readAuthoredNode } from "../authored-node-read.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { verifyPostgresRuntimeSchema } from "./pg-schema-migration.ts";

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

export function openPgNativeAsyncSession(options: PgNativeAsyncSessionOptions): PgNativeAsyncSession {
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
      : null,
    blobStore = options.blobStore ? createContentBlobStore(options.blobStore) : undefined,
    backend = createPgStorageBackend({
      pool,
      repoId: options.repoId,
      scope,
      blobStore,
      admitLiveRelationCycles: true,
      ...(options.authoredRoot
        ? {
            readAuthoredDocument: (logicalPath) => {
              const node = readAuthoredNode(path.join(options.authoredRoot!, ...logicalPath.split("/")));
              return node ? { ...node, nodeKind: node.mode === "120000" ? "symbolic-link" : "file" } : null;
            },
          }
        : {}),
    }),
    eventStore = backend.eventStore,
    epochs = authority ? pgEpochTransactions(authority) : null;
  let closed = false,
    failure: Error | undefined;
  let closing: Promise<void> | undefined;
  const assertOpen = () => {
    if (failure) throw failure;
    if (closed) throw Object.assign(new Error("PostgreSQL native session closed"), { code: "pg_query_worker_exited" });
  };
  const onPoolError = (error: Error) => {
    failure ??= error;
  };
  pool.on("error", onPoolError);
  authority?.on("error", onPoolError);
  const initialize = async () => {
    const client = await pool.connect();
    try {
      const capabilities = await ensurePoolDialectCapabilities(pool, client);
      const durability = (await client.query<{ synchronous_commit: string }>("SHOW synchronous_commit")).rows[0];
      if (!durability || !["on", "remote_apply"].includes(durability.synchronous_commit))
        throw Object.assign(new Error("PostgreSQL runtime requires synchronous_commit=on or remote_apply"), {
          code: "pg_synchronous_commit_unsafe",
        });
      if (options.requireRuntimeRole) {
        const role = (await client.query<{ unsafe: boolean }>(dialectRuntimeRoleUnsafeQuery(capabilities))).rows[0];
        if (!role || role.unsafe)
          throw Object.assign(new Error("PostgreSQL runtime requires a non-owner role without BYPASSRLS"), {
            code: "pg_runtime_role_unsafe",
          });
        await verifyPostgresRuntimeSchema(client, capabilities);
      }
    } finally {
      client.release();
    }
    for (;;) {
      const page = await withPostgresTransaction(
        pool,
        (client) => maintainPgRelationCycleAuditPage(client, scope),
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
        await initializePgTerminalMaterialization(
          client,
          scope,
          Number(metadata.rows[0]?.watermark ?? 0),
          undefined,
          blobStore,
        );
      },
      scope,
    );
  };
  const ready = initialize();
  return {
    canonical: async (request) => {
      assertOpen();
      await ready;
      assertOpen();
      return eventStore.execute(request);
    },
    epoch: async (request) => {
      assertOpen();
      await ready;
      assertOpen();
      if (!epochs) throw new Error("PG epoch authority is unavailable without an authority connection");
      return epochs.execute(request);
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        await Promise.allSettled([ready]);
        try {
          await epochs?.close();
        } finally {
          try {
            await blobStore?.close?.();
          } finally {
            pool.removeListener("error", onPoolError);
            authority?.removeListener("error", onPoolError);
            await Promise.all([authority?.end(), pool.end()]);
          }
        }
      })()),
  };
}
