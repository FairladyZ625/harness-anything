import { pgReadSessionPool } from "./pg-read-savepoint.ts";
import { backfillPgEntityDeclarationPage } from "./pg-entity-declaration-catchup.ts";
import { readCutInTransaction } from "./pg-event-queries.ts";
import type { MessagePort } from "node:worker_threads";
import type { Pool, PoolClient } from "pg";
import { consumeKnownError } from "@harness-anything/kernel";
import { createPgTaskProjectionSource, type PgProjectionCut } from "./pg-task-source.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { PG_TASK_QUERY_METHODS } from "./pg-task-query-contract.ts";
import { createPgStorageBackend } from "./backend.ts";
import {
  makePostgresTaskEventStore,
  type PostgresTaskEventStoreRequest,
  type PostgresTaskEventStoreResult,
} from "../postgres/pg-task-event-store.ts";
import type { CanonicalEventV1, LeaseV1 } from "@harness-anything/kernel";
import { changePgLease } from "./pg-lease-cas.ts";
import { initializePgTerminalMaterialization } from "./pg-query-model-materialize.ts";
import { rebuildPgProjectionStream, type PgProjectionRebuildStreamBatch } from "./pg-task-event-materialize.ts";
import { backfillPgArtifactDocuments } from "./pg-artifact-timeline.ts";
import { backfillPgDispatchLifecycle } from "./pg-dispatch-lifecycle.ts";
import { backfillPgInbox } from "./pg-inbox.ts";
import { backfillPgPeerRequests } from "./pg-peer-request.ts";
import { backfillPgKbDocuments } from "./pg-kb-document.ts";
import { maintainPgRelationCycleAuditPage } from "./pg-relation-cycle-audit.ts";
import { pgQueryStartup } from "./pg-query-startup.ts";
import { withPostgresTransaction, withPostgresCommitGuard } from "../postgres/transaction.ts";
import { normalizePostgresRuntimeError } from "./pg-schema-migration.ts";
import { pgEpochTransactions, type PgEpochRequest } from "../postgres/pg-epoch-transaction.ts";
import { pgReplicationHead, pgReplicationPage } from "../postgres/pg-replication.ts";
import type { ReplicationPosition } from "../store/replication-log.ts";
import { pgSlotOperation } from "../postgres/pg-slot-operations.ts";
import type { ContentBlobStoreConfig } from "../postgres/content-blob-store.ts";
import { readPgContentBlobDual } from "../postgres/pg-blob-read.ts";
import { createContentBlobStore } from "../postgres/s3-content-blob-store.ts";
import path from "node:path";
import { readAuthoredNode } from "../authored-node-read.ts";

class DocumentMetadataPending extends Error {
  readonly code = "projection_pending";
}

export interface PgQuerySessionInput {
  readonly requestPort: MessagePort;
  readonly requireRuntimeRole?: boolean;
  readonly authoredRoot?: string;
  readonly blobStore?: ContentBlobStoreConfig;
  readonly scope: PgProjectionScope;
  readonly repoId: string;
  readonly path: string;
  readonly ready: Int32Array;
  readonly state: Int32Array;
  readonly responsePort: MessagePort;
}

interface PgQueryWorkerRequest {
  readonly id: number;
  readonly writeRequest?: { readonly state: Int32Array; readonly id: number };
  readonly op:
    | "single"
    | "begin"
    | "query"
    | "end"
    | "close"
    | "canonical"
    | "lease"
    | "rebuild"
    | "warm-indexes"
    | "artifact-backfill"
    | "dispatch-lifecycle-backfill"
    | "inbox-backfill"
    | "peer-request-backfill"
    | "kb-document-backfill"
    | "relation-cycle-maintenance"
    | "epoch"
    | "replication";
  readonly method?: string;
  readonly args?: readonly unknown[];
  readonly now?: string;
}

export { startWorker as startPgQuerySession };

function startWorker(
  input: PgQuerySessionInput,
  pool: Pool,
  authorityPool: Pool | null,
  options: {
    readonly ownsPools?: boolean;
    readonly startup?: ReturnType<typeof pgQueryStartup>;
    readonly admitLiveRelationCycles?: boolean;
    readonly beforeCommitCasHook?: () => Promise<void>;
    readonly afterCommitCasHook?: () => Promise<void>;
    readonly onClose?: () => void | Promise<void>;
    readonly onFailure?: (error: Error) => void;
    readonly readSessions?: {
      readonly begin: (client: PoolClient) => void;
      readonly beforeEnd: (client: PoolClient) => Promise<void>;
      readonly end: (client: PoolClient) => void;
    };
    readonly epochs?: ReturnType<typeof pgEpochTransactions>;
    readonly canonical?: <Result>(
      request: PostgresTaskEventStoreRequest,
      operation: () => Promise<Result>,
    ) => Promise<Result>;
  } = {},
): { readonly close: () => Promise<void>; readonly fail: (error: Error, processExiting?: boolean) => void } {
  const ownsPools = options.ownsPools !== false,
    epochs = options.epochs ?? (authorityPool ? pgEpochTransactions(authorityPool) : null);
  let blobStore: ReturnType<typeof createContentBlobStore> | undefined;
  let storage: ReturnType<typeof createPgStorageBackend>;
  let source: ReturnType<typeof createPgTaskProjectionSource> | null = null,
    sessionClient: PoolClient | null = null,
    sessionCut: PgProjectionCut | undefined,
    abortOnError = false;
  let ledger: ReturnType<typeof makePostgresTaskEventStore> | undefined;
  let snapshotHead: PostgresTaskEventStoreResult | undefined;
  let sessionEnd: ((rollback: boolean) => void) | undefined, sessionCompletion: Promise<boolean> | undefined;
  const pending = new Set<Promise<void>>();
  const requestOwners = new Set<NonNullable<PgQueryWorkerRequest["writeRequest"]>>();
  let queryNow: string | undefined;
  let stopped = false;

  const respond = (id: number, target: Int32Array, result?: unknown, error?: unknown) => {
    if (stopped) return;
    input.responsePort.postMessage({ id, ...(error === undefined ? { result } : { error: serializeError(error) }) });
    Atomics.store(target, 0, 1);
    Atomics.notify(target, 0);
  };

  const fail = (error: Error, processExiting = false) => {
    if (stopped) return;
    stopped = true;
    input.responsePort.postMessage({ id: -1, fatal: true, error: serializeError(error) });
    for (const target of [input.ready, input.state]) {
      Atomics.store(target, 0, -1);
      Atomics.notify(target, 0);
    }
    for (const owner of requestOwners) {
      if (Atomics.load(owner.state, 2) !== owner.id) continue;
      Atomics.store(owner.state, 0, -1);
      Atomics.notify(owner.state, 0);
    }
    input.responsePort.close();
    input.requestPort.close();
    options.onFailure?.(error);
    sessionEnd?.(true);
    if (!processExiting) void closeResources().catch(consumeKnownError);
  };
  const startup = options.startup ?? pgQueryStartup(pool, ownsPools, fail);
  const readPool = pgReadSessionPool(
    () => {
      if (!sessionClient) throw new Error("PostgreSQL query requested outside a reader session");
      return sessionClient;
    },
    () => ({ scope: input.scope, repoId: input.repoId, cut: sessionCut, abortOnError }),
  );
  const loadCut = (client: PoolClient) =>
    readCutInTransaction(client, input.scope, [...(input.scope.readers ?? [])], input.repoId);
  const initialize = async () => {
    blobStore = input.blobStore ? createContentBlobStore(input.blobStore) : undefined;
    storage = createPgStorageBackend({
      pool,
      repoId: input.repoId,
      scope: { ...input.scope, readers: input.scope.readers ?? [] },
      blobStore,
      admitLiveRelationCycles: options.admitLiveRelationCycles === true,
      readAuthoredDocument: input.authoredRoot
        ? (logical) => {
            const node = readAuthoredNode(path.join(input.authoredRoot!, ...logical.split("/")));
            return node ? { ...node, nodeKind: node.mode === "120000" ? "symbolic-link" : "file" } : null;
          }
        : undefined,
    });
    const borrowedReadOnly = await startup.verify(input.requireRuntimeRole === true, !!options.readSessions, pool);
    if (!borrowedReadOnly) {
      await startup.prepare(input.scope, pool);
      await withPostgresTransaction(
        pool,
        async (client) => {
          const metadata = await client.query<{ watermark: string }>(
            "SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'",
            [input.scope.tenantId, input.scope.projectId, input.scope.policyEpoch],
          );
          await initializePgTerminalMaterialization(
            client,
            input.scope,
            Number(metadata.rows[0]?.watermark ?? 0),
            undefined,
            blobStore,
          );
        },
        input.scope,
      );
    }
    source = createPgTaskProjectionSource({
      pool: readPool,
      scope: input.scope,
      repoId: input.repoId,
      path: input.path,
      ownsPool: false,
      now: () => queryNow ?? new Date().toISOString(),
    });
  };

  const finishSession = async (command: "COMMIT" | "ROLLBACK") => {
    if (sessionClient) await options.readSessions?.beforeEnd(sessionClient);
    sessionEnd?.(command === "ROLLBACK");
    await sessionCompletion;
    sessionEnd = undefined;
    sessionCompletion = undefined;
  };

  let closing: Promise<void> | undefined;
  const closeResources = () =>
    (closing ??= (async () => {
      // Disconnecting a socket does not interrupt a server-side row-lock wait.
      // Cancel our own maintenance query, then wait for its rollback and release.
      if (ownsPools) await startup.close();
      await Promise.allSettled([opening, ...pending]);
      await finishSession("ROLLBACK");
      await epochs?.close();
      await blobStore?.close?.();
      if (ownsPools) {
        await authorityPool?.end();
        await pool.end();
      }
      await options.onClose?.();
    })());
  const close = async () => {
    if (stopped) return closing;
    await closeResources();
    stopped = true;
    input.responsePort.close();
    input.requestPort.close();
  };

  const handle = async (request: PgQueryWorkerRequest) => {
    if (stopped || closing) return;
    try {
      if (request.op === "replication") {
        if (sessionClient) throw new Error("replication operations cannot nest in a query session");
        const scope = { ...input.scope, readers: input.scope.readers ?? [] },
          args = request.args?.[0] as { after: ReplicationPosition; limit: number } | undefined;
        const result = await withPostgresTransaction(
          pool,
          async (client) => {
            if (request.method === "head") return pgReplicationHead(client, scope, input.repoId);
            if (request.method === "slots")
              return pgSlotOperation(
                client,
                scope,
                input.repoId,
                request.args![0] as Parameters<typeof pgSlotOperation>[3],
              );
            if (request.method === "page" && args)
              return pgReplicationPage(client, scope, input.repoId, args.after, args.limit);
            throw new Error("unknown PG replication operation");
          },
          scope,
          { isolationLevel: "repeatable read" },
        );
        respond(request.id, input.state, result);
        return;
      }
      if (request.op === "epoch") {
        if (sessionClient || !epochs)
          throw new Error("PG epoch authority is unavailable during a read session or without a management connection");
        respond(request.id, input.state, await epochs.execute(request.args![0] as PgEpochRequest));
        return;
      }
      if (request.op === "lease") {
        if (sessionClient) throw new Error("lease writes cannot run inside a projection read session");
        const [operation, expected, now, expiresAt] = request.args as [
          "reserve" | "activate" | "renew" | "release",
          LeaseV1,
          string,
          string | undefined,
        ];
        respond(
          request.id,
          input.state,
          await changePgLease({
            pool,
            scope: { ...input.scope, readers: input.scope.readers ?? [] },
            repoId: input.repoId,
            operation,
            expected,
            now,
            expiresAt,
          }),
        );
        return;
      }
      if (request.op === "rebuild") {
        if (sessionClient) throw new Error("rebuild cannot run inside a projection read session");
        await withPostgresTransaction(
          pool,
          async (client) => {
            const keys = [input.scope.tenantId, input.scope.projectId, input.repoId];
            const head = (
              await client.query<{ revision: string }>(
                "SELECT revision FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 FOR UPDATE",
                keys,
              )
            ).rows[0];
            const pageSize = 5000;
            async function* batches(): AsyncGenerator<PgProjectionRebuildStreamBatch> {
              let after = "0";
              for (;;) {
                const { rows } = await client.query<{ revision: string; event_json: string; readers: string[] }>(
                  `SELECT revision,event_json,readers FROM ha_events
                    WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND revision>$4
                    ORDER BY revision ASC LIMIT $5`,
                  [...keys, after, pageSize],
                );
                if (rows.length === 0) return;
                after = rows.at(-1)!.revision;
                const readers = new Map<string, readonly string[]>();
                const events = rows.map((row) => {
                  const event = JSON.parse(row.event_json) as CanonicalEventV1;
                  readers.set(event.opId, row.readers);
                  return event;
                });
                yield { events, readEventReaders: (event) => readers.get(event.opId) ?? [] };
                if (rows.length < pageSize) return;
              }
            }
            await rebuildPgProjectionStream(client, input.scope, {
              batches: batches(),
              sourceRevision: Number(head?.revision ?? 0),
              readContentBlob: (sha256) => readPgContentBlobDual(client, input.scope, sha256, blobStore),
              blobStore,
            });
          },
          input.scope,
        );
        for (;;) {
          const page = await withPostgresTransaction(
            pool,
            (client) => maintainPgRelationCycleAuditPage(client, input.scope),
            input.scope,
          );
          if (page.done) break;
        }
        respond(request.id, input.state, null);
        return;
      }
      if (request.op === "warm-indexes") {
        if (sessionClient) throw new Error("index catch-up cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await backfillPgEntityDeclarationPage(pool, input.scope, input.repoId, Number(request.args?.[0] ?? 64)),
        );
        return;
      }
      if (request.op === "relation-cycle-maintenance") {
        if (sessionClient) throw new Error("relation cycle maintenance cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => maintainPgRelationCycleAuditPage(client, input.scope),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "artifact-backfill") {
        if (sessionClient) throw new Error("artifact backfill cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => backfillPgArtifactDocuments(client, input.scope, input.repoId),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "dispatch-lifecycle-backfill") {
        if (sessionClient) throw new Error("dispatch lifecycle backfill cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => backfillPgDispatchLifecycle(client, input.scope, input.repoId),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "inbox-backfill") {
        if (sessionClient) throw new Error("inbox backfill cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => backfillPgInbox(client, input.scope, input.repoId),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "peer-request-backfill") {
        if (sessionClient) throw new Error("peer request backfill cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => backfillPgPeerRequests(client, input.scope, input.repoId),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "kb-document-backfill") {
        if (sessionClient) throw new Error("kb document backfill cannot run inside a projection read session");
        respond(
          request.id,
          input.state,
          await withPostgresTransaction(
            pool,
            (client) => backfillPgKbDocuments(client, input.scope, input.repoId, blobStore),
            input.scope,
          ),
        );
        return;
      }
      if (request.op === "canonical") {
        const value = request.args![0] as PostgresTaskEventStoreRequest;
        const contentRead = value.operation === "content-range" || value.operation === "content-size";
        const snapshotStore =
          request.method === "snapshot" &&
          (value.operation === "head" || value.operation === "event" || value.operation === "outcome")
            ? ledger
            : undefined;
        if (sessionClient && !snapshotStore && !contentRead)
          throw new Error("canonical operations cannot run inside a projection read session");
        const backend = snapshotStore ? { eventStore: snapshotStore } : storage;
        const operation = () => backend.eventStore.execute(value);
        const readHead = snapshotStore && value.operation === "head";
        const result =
          readHead && snapshotHead !== undefined
            ? snapshotHead
            : await (options.canonical ? options.canonical(value, operation) : operation());
        if (readHead) snapshotHead = result;
        respond(request.id, input.state, result);
        return;
      }
      const reading = request.op === "single" || request.op === "query",
        method = reading && source && request.method ? Reflect.get(source, request.method) : undefined;
      if (reading) {
        if (
          !PG_TASK_QUERY_METHODS.includes(request.method as (typeof PG_TASK_QUERY_METHODS)[number]) ||
          typeof method !== "function"
        )
          throw Object.assign(
            new Error(`PostgreSQL task projection query is not implemented: ${request.method ?? ""}`),
            {
              code: "pg_query_not_implemented",
            },
          );
        queryNow = request.now;
      }
      const query = (cut: PgProjectionCut) =>
        request.method === "readCut" ? cut : method.apply(source, [...(request.args ?? [])]);
      if (request.op === "begin" || request.op === "single") {
        if (sessionClient) throw new Error("PostgreSQL query session is already active");
        const begun = Promise.withResolvers<void>(),
          ending = Promise.withResolvers<boolean>();
        let result: unknown;
        const completion = withPostgresTransaction(
          pool,
          async (client) => {
            if (stopped || closing) throw new Error("PostgreSQL query reader closed before its session began");
            sessionClient = client;
            client.on("error", fail);
            try {
              abortOnError = request.op === "single" || request.method === "snapshot";
              if (request.op === "begin" && request.method === "snapshot") {
                ledger = makePostgresTaskEventStore({
                  pool: readPool,
                  scope: { ...input.scope, readers: input.scope.readers ?? [] },
                  repoId: input.repoId,
                });
              } else sessionCut = await loadCut(client);
              options.readSessions?.begin(client);
              if (request.op === "single") {
                result = await query(sessionCut!);
                await options.readSessions?.beforeEnd(client);
                return false;
              }
              begun.resolve();
              return await ending.promise;
            } finally {
              options.readSessions?.end(client);
              client.removeListener("error", fail);
              abortOnError = false;
              ledger = undefined;
              snapshotHead = undefined;
              sessionCut = undefined;
              sessionClient = null;
            }
          },
          input.scope,
          { isolationLevel: "repeatable read", readOnly: true, rollbackOnly: (rollback) => rollback },
        );
        if (request.op === "single") {
          await completion;
          respond(request.id, input.state, result);
          return;
        }
        sessionEnd = ending.resolve;
        sessionCompletion = completion;
        // Startup failures settle begin; later failures are observed by finishSession.
        void sessionCompletion.catch(begun.reject);
        await begun.promise;
        respond(request.id, input.state, null);
        return;
      }
      if (request.op === "query") {
        if (!sessionClient) throw new Error("PostgreSQL query requested outside a reader session");
        sessionCut ??= await loadCut(sessionClient);
        if (
          request.args?.[1] === true &&
          (request.method === "readDocument" || request.method === "readDocumentHistory")
        ) {
          const rows = await sessionClient.query<{ document_metadata: string | null }>(
            `SELECT COALESCE(document_metadata, ha_document_metadata_from_value(value)) AS document_metadata
              FROM ha_projection_values
              WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model=$4 AND owner_id='' AND entity_id=$5
              AND (cardinality($6::text[])=0 OR readers && $6::text[])`,
            [
              input.scope.tenantId,
              input.scope.projectId,
              input.scope.policyEpoch,
              request.method === "readDocument" ? "document" : "document-history",
              request.args[0],
              input.scope.readers ?? [],
            ],
          );
          const row = rows.rows[0];
          if (row?.document_metadata === null)
            throw new DocumentMetadataPending("Document metadata backfill is pending; retry after migration.");
          respond(request.id, input.state, {
            ...sessionCut,
            document: row ? { ...JSON.parse(row.document_metadata!), body: "" } : null,
          });
          return;
        }
        respond(request.id, input.state, await query(sessionCut));
        return;
      }
      if (request.op === "end") {
        await finishSession(request.method === "rollback" ? "ROLLBACK" : "COMMIT");
        respond(request.id, input.state, null);
        return;
      }
      if (request.op === "close") {
        await closeResources();
        respond(request.id, input.state, null);
        stopped = true;
        input.responsePort.close();
        input.requestPort.close();
        return;
      }
      throw new Error(`unknown PostgreSQL task query operation: ${String(request.op)}`);
    } catch (error) {
      if (stopped) {
        consumeKnownError(error);
        return;
      }
      let failure = normalizePostgresRuntimeError(error);
      if (request.op === "begin" && sessionCompletion) {
        try {
          await finishSession("ROLLBACK");
        } catch (rollbackError) {
          if (rollbackError !== error)
            failure = new AggregateError(
              [error, rollbackError],
              "PostgreSQL query session failed to start and roll back.",
            );
          consumeKnownError(rollbackError);
        }
      }
      respond(request.id, input.state, undefined, failure);
      consumeKnownError(failure);
    }
  };

  const guardCommit = async (state: Int32Array, requestHooks: boolean, perRpcState?: Int32Array) => {
    if (requestHooks) await options.beforeCommitCasHook?.();
    const rpcPrevious = perRpcState ? Atomics.compareExchange(perRpcState, 1, 0, 1) : 0;
    const previous = rpcPrevious === -1 ? -1 : Atomics.compareExchange(state, 1, 0, 1);
    if (previous === -1) {
      if (perRpcState) Atomics.compareExchange(perRpcState, 1, 1, -1);
      throw Object.assign(new Error("PostgreSQL write aborted before commit"), {
        code: "write_aborted_pre_commit",
      });
    }
    // Startup and multi-transaction requests remain uncancellable after their first COMMIT.
    if (requestHooks) await options.afterCommitCasHook?.();
  };
  if (ownsPools) {
    pool.on("error", (error) => fail(error));
    authorityPool?.on("error", (error) => fail(error));
  }
  const opening = withPostgresCommitGuard(() => guardCommit(input.ready, false), initialize);
  void opening.then(
    () => {
      if (stopped || closing) return;
      respond(0, input.ready, null);
      input.requestPort.on("message", (request: PgQueryWorkerRequest) => {
        const owner = request.writeRequest;
        if (owner) requestOwners.add(owner);
        let settled = false;
        const propagateOwnerAbort = () => {
          if (settled || stopped || !owner) return;
          if (Atomics.load(owner.state, 1) === -1) {
            Atomics.compareExchange(input.state, 1, 0, -1);
            Atomics.compareExchange(input.state, 0, 0, 2);
            Atomics.notify(input.state, 0);
          }
        };
        if (owner) {
          const watchOwner = () => {
            if (settled || stopped) return;
            if (Atomics.load(owner.state, 1) === -1) {
              propagateOwnerAbort();
              return;
            }
            const waiter = Atomics.waitAsync(owner.state, 0, 0);
            if (waiter.async) {
              void waiter.value.then((status) => {
                if (settled || stopped) return;
                if (Atomics.load(owner.state, 1) === -1) propagateOwnerAbort();
                else if (status === "ok" && Atomics.load(owner.state, 0) === 0) watchOwner();
              });
            } else {
              propagateOwnerAbort();
            }
          };
          watchOwner();
        }
        // Logical reads can commit deferred cold-recovery writes. Bind their physical
        // owner at begin too: its async context survives until end resolves the session.
        const operation = withPostgresCommitGuard(
          async () => {
            if (owner) {
              if (Atomics.load(owner.state, 2) !== owner.id)
                throw Object.assign(new Error("Storage write request no longer owns its slot"), {
                  code: "write_request_stale",
                });
              await guardCommit(owner.state, true, input.state);
            } else {
              await guardCommit(input.state, true);
            }
          },
          () => handle(request),
        );
        if (request.op !== "close") pending.add(operation);
        void operation.then(
          () => {
            settled = true;
            pending.delete(operation);
            if (owner) {
              requestOwners.delete(owner);
              Atomics.notify(owner.state, 0);
            }
          },
          (error: unknown) => {
            settled = true;
            pending.delete(operation);
            if (owner) Atomics.notify(owner.state, 0);
            fail(error instanceof Error ? error : new Error(String(error)));
          },
        );
      });
    },
    async (error: unknown) => {
      if (stopped) {
        consumeKnownError(error);
        return;
      }
      let failure = normalizePostgresRuntimeError(error);
      try {
        await closeResources();
      } catch (closeError) {
        failure = new AggregateError([error, closeError], "PostgreSQL task query worker failed to start and close.");
        consumeKnownError(closeError);
      }
      respond(0, input.ready, undefined, failure);
      consumeKnownError(failure);
      input.responsePort.close();
      input.requestPort.close();
    },
  );
  return { close, fail };
}

function serializeError(value: unknown): {
  readonly name: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
} {
  if (!(value instanceof Error)) return { name: "Error", message: String(value), fields: {} };
  const fields: Record<string, unknown> = {};
  for (const key of [
    "code",
    "detail",
    "hint",
    "constraint",
    "severity",
    "schema",
    "table",
    "column",
    "position",
    "nextAction",
    "data",
  ])
    if (key in value) fields[key] = Reflect.get(value, key);
  return { name: value.name, message: value.message, fields };
}

export { serializeError as serializePgQueryError };
