import {
  assertPostgresClaims,
  type PostgresScopeClaims,
} from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "./scope-schema.ts";
import {
  dialectCurrentWalLsnSql,
  dialectUpsertValuesSql,
  ensurePoolDialectCapabilities,
  getClientDialectCapabilities,
  setClientDialectCapabilities,
} from "./dialect.ts";
import { AsyncLocalStorage } from "node:async_hooks";

export type { PostgresScopeClaims } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";

export interface PostgresTransactionOptions<T = unknown> {
  /** Keep every statement in a read transaction on one committed snapshot. */
  readonly isolationLevel?: "repeatable read";
  readonly readOnly?: boolean;
  readonly onCommitStarted?: () => void;
  /** A replay may have acquired a row lock; discard its lock WAL instead of synchronously committing it. */
  readonly rollbackOnly?: (result: T) => boolean;
  readonly onSyncRepInterrupted?: (notice: SyncRepNotice) => void;
}

interface SyncRepNotice {
  readonly code?: string;
  readonly routine?: string;
  readonly file?: string;
  readonly message?: string;
}

export function isSyncRepWaitInterruptedNotice(notice: SyncRepNotice): boolean {
  return (
    notice.routine === "SyncRepWaitForLSN" ||
    notice.file === "syncrep.c" ||
    ((notice.code === "01000" || notice.code === "57P01") && /synchronous replication/iu.test(notice.message ?? ""))
  );
}

class SyncRepWaitInterruptedError extends Error {
  readonly code = "sync_rep_wait_canceled";
  readonly notice: SyncRepNotice;
  constructor(notice: SyncRepNotice) {
    super("PostgreSQL synchronous replication wait was interrupted");
    this.notice = notice;
  }
}

interface TransactionWork {
  readonly pending: (() => Promise<void>)[];
  readonly claims?: PostgresScopeClaims;
  readSnapshot?: object;
}
const committedWork = new WeakMap<PoolClient, TransactionWork | undefined>();
const poolStatementTimeouts = new WeakMap<Pool, string>();
const clientStatementTimeouts = new WeakMap<PoolClient, string>();
const commitGuard = new AsyncLocalStorage<() => Promise<void>>();

function normalizeStatementTimeoutMs(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? String(Math.ceil(value)) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? String(Math.ceil(parsed)) : undefined;
  }
  return undefined;
}

/** Identity of the immutable snapshot shared by the owner and its savepoint readers. */
export function postgresReadSnapshot(client: PoolClient): object | undefined {
  return committedWork.get(client)?.readSnapshot;
}

/** Bind the request's CAS to every real transaction owner, including maintenance and epoch writes. */
export function withPostgresCommitGuard<T>(guard: () => Promise<void>, operation: () => Promise<T>): Promise<T> {
  return commitGuard.run(guard, operation);
}

/** The guard may fail while rollback is still legal; only then mark COMMIT as started. */
export async function commitPostgresTransaction(client: PoolClient, onStarted?: () => void): Promise<void> {
  await commitGuard.getStore()?.();
  onStarted?.();
  await client.query("COMMIT");
}

/** Register connection-local work that must never run before a successful COMMIT. */
export function afterPostgresCommit(client: PoolClient, operation: () => Promise<void>): void {
  const work = committedWork.get(client);
  if (!work) throw new Error("PostgreSQL commit work requires an owned transaction");
  work.pending.push(operation);
}

/** Savepoint readers defer their commit work to the physical snapshot owner. */
export function borrowPostgresCommitWork(client: PoolClient, owner: PoolClient): PoolClient {
  const pending = committedWork.get(owner);
  if (!pending) throw new Error("PostgreSQL borrowed read requires an owned transaction");
  committedWork.set(client, pending);
  setClientDialectCapabilities(client, getClientDialectCapabilities(owner));
  return client;
}

/**
 * Create a pg Pool without forwarding `statement_timeout` in the startup packet
 * (PgBouncer transaction-pool compatible); positive finite timeouts are enforced
 * transaction-locally inside `withPostgresTransaction`.
 */
export function createPostgresPool(connectionString: string, options: Omit<PoolConfig, "connectionString"> = {}): Pool {
  const { statement_timeout, ...poolOptions } = options;
  const pool = new Pool({ ...poolOptions, connectionString });
  const timeoutMs = normalizeStatementTimeoutMs(statement_timeout);
  if (timeoutMs !== undefined) {
    poolStatementTimeouts.set(pool, timeoutMs);
    pool.on("connect", (client) => {
      clientStatementTimeouts.set(client, timeoutMs);
    });
  }
  return pool;
}

/**
 * Run one async driver transaction. Scope claims are transaction-local, so commit/rollback clears them
 * before the checked-out connection returns to the pool.
 */
export async function withPostgresTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
  claims?: PostgresScopeClaims,
  options?: PostgresTransactionOptions<T>,
): Promise<T> {
  const client = await pool.connect();
  let returned = false,
    commitStarted = false,
    interrupted: SyncRepNotice | undefined,
    connectionError: Error | undefined;
  // The pool removes its idle error listener while a client is checked out. A disconnect can
  // reject the query AND emit a client error before rollback/release has returned it to the pool.
  const onConnectionError = (error: Error) => {
    connectionError ??= error;
  };
  client.on("error", onConnectionError);
  const onNotice = (notice: SyncRepNotice) => {
    if (isSyncRepWaitInterruptedNotice(notice)) {
      interrupted = notice;
      options?.onSyncRepInterrupted?.(notice);
    }
  };
  client.on("notice", onNotice);
  const inherited = committedWork.get(client),
    pending = inherited?.pending ?? [];
  // A borrowed BEGIN is a no-op. Only the physical owner can guarantee stable reads,
  // and a writable repeatable-read transaction still sees its own writes.
  const work: TransactionWork = {
    pending,
    claims: claims && { ...claims },
    readSnapshot: inherited
      ? inherited.readSnapshot
      : options?.readOnly && options.isolationLevel === "repeatable read"
        ? {}
        : undefined,
  };
  committedWork.set(client, work);
  try {
    if (!inherited) await ensurePoolDialectCapabilities(pool, client);
    await client.query(
      `${options?.isolationLevel ? `BEGIN ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}` : "BEGIN"}${options?.readOnly ? " READ ONLY" : ""}`,
    );
    // Borrowed readers inherit the physical owner's transaction-local settings.
    // A changed scope must still be installed inside its restoring savepoint.
    const outer = inherited?.claims;
    const shouldSetClaims =
      claims !== undefined &&
      (!outer ||
        outer.tenantId !== claims.tenantId ||
        outer.projectId !== claims.projectId ||
        outer.policyEpoch !== claims.policyEpoch);
    const statementTimeout = inherited
      ? undefined
      : (poolStatementTimeouts.get(pool) ?? clientStatementTimeouts.get(client));
    if (shouldSetClaims) await setPostgresClaims(client, claims, statementTimeout);
    else if (statementTimeout !== undefined)
      await client.query("SELECT set_config('statement_timeout', $1, true)", [statementTimeout]);
    let result: T;
    try {
      result = await operation(client);
    } finally {
      // Deferred commit work can start a different transaction on this same connection.
      work.readSnapshot = undefined;
    }
    if (connectionError) throw connectionError;
    if (options?.rollbackOnly?.(result)) {
      await client.query("ROLLBACK");
      return result;
    }
    await commitPostgresTransaction(client, () => {
      commitStarted = true;
      options?.onCommitStarted?.();
    });
    if (interrupted) throw new SyncRepWaitInterruptedError(interrupted);
    if (connectionError) throw connectionError;
    for (const operation of inherited ? [] : pending) {
      await operation();
      if (interrupted) throw new SyncRepWaitInterruptedError(interrupted);
    }
    return result;
  } catch (error) {
    if (commitStarted) {
      client.release(error instanceof Error ? error : new Error(String(error)));
      returned = true;
      throw error;
    }
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
      returned = true;
      throw new AggregateError(
        [error, ...(connectionError && connectionError !== error ? [connectionError] : []), rollbackError],
        "PostgreSQL transaction and rollback both failed.",
      );
    }
    throw error;
  } finally {
    committedWork.set(client, undefined);
    if (!returned) client.release();
    client.removeListener("error", onConnectionError);
    client.removeListener("notice", onNotice);
  }
}

async function setPostgresClaims(
  client: PoolClient,
  claims: PostgresScopeClaims,
  statementTimeout?: string,
): Promise<void> {
  assertPostgresClaims(claims);
  const names = POSTGRES_SCOPE_SCHEMA_CONTRACT.claims;
  if (statementTimeout !== undefined) {
    await client.query(
      "SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true), set_config('statement_timeout', $7, true)",
      [
        names.tenantId,
        claims.tenantId,
        names.projectId,
        claims.projectId,
        names.policyEpoch,
        String(claims.policyEpoch),
        statementTimeout,
      ],
    );
    return;
  }
  await client.query("SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)", [
    names.tenantId,
    claims.tenantId,
    names.projectId,
    claims.projectId,
    names.policyEpoch,
    String(claims.policyEpoch),
  ]);
}

export interface ConfirmedRepoCut {
  readonly history: string;
  readonly confirmedRevision: number;
  readonly confirmedSequence: number;
}

/** One memory-only statement, after the WAL-bearing transaction has been synchronously committed. */
export async function advanceConfirmedRepoCut(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  cut: ConfirmedRepoCut,
): Promise<void> {
  const capabilities = getClientDialectCapabilities(client);
  if (!capabilities.supportsOnConflict) {
    const mergeSql = dialectUpsertValuesSql(capabilities, {
      table: "ha_repo_sync_watermarks",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "repo_id", valueSql: "$4::text" },
        { name: "replication_history", valueSql: "$5::text" },
        { name: "confirmed_revision", valueSql: "$6::bigint" },
        { name: "confirmed_sequence", valueSql: "$7::bigint" },
        { name: "readers", valueSql: "$8::text[]" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
      ],
      conflictColumns: ["tenant_id", "project_id", "repo_id"],
      updates: [
        { column: "replication_history", valueSql: "EXCLUDED.replication_history" },
        {
          column: "confirmed_revision",
          valueSql:
            "CASE WHEN ha_repo_sync_watermarks.replication_history=EXCLUDED.replication_history THEN GREATEST(ha_repo_sync_watermarks.confirmed_revision,EXCLUDED.confirmed_revision) ELSE EXCLUDED.confirmed_revision END",
        },
        {
          column: "confirmed_sequence",
          valueSql:
            "CASE WHEN ha_repo_sync_watermarks.replication_history=EXCLUDED.replication_history THEN GREATEST(ha_repo_sync_watermarks.confirmed_sequence,EXCLUDED.confirmed_sequence) ELSE EXCLUDED.confirmed_sequence END",
        },
        { column: "readers", valueSql: "EXCLUDED.readers" },
        { column: "policy_epoch", valueSql: "EXCLUDED.policy_epoch" },
        { column: "updated_at", valueSql: "clock_timestamp()" },
      ],
    });
    await client.query("BEGIN");
    try {
      await setPostgresClaims(client, scope);
      await client.query(mergeSql, [
        scope.tenantId,
        scope.projectId,
        String(scope.policyEpoch),
        repoId,
        cut.history,
        cut.confirmedRevision,
        cut.confirmedSequence,
        scope.readers,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    return;
  }
  await client.query(
    `WITH claims AS MATERIALIZED (
       SELECT set_config('ha.tenant_id',$1,true), set_config('ha.project_id',$2,true),
              set_config('ha.policy_epoch',$3,true)
     ) INSERT INTO ha_repo_sync_watermarks
       (tenant_id,project_id,repo_id,replication_history,confirmed_revision,confirmed_sequence,readers,policy_epoch)
     SELECT $1,$2,$4,$5,$6,$7,$8::text[],$3::bigint FROM claims
     ON CONFLICT (tenant_id,project_id,repo_id) DO UPDATE SET
       replication_history=EXCLUDED.replication_history,
       confirmed_revision=CASE WHEN ha_repo_sync_watermarks.replication_history=EXCLUDED.replication_history
         THEN GREATEST(ha_repo_sync_watermarks.confirmed_revision,EXCLUDED.confirmed_revision)
         ELSE EXCLUDED.confirmed_revision END,
       confirmed_sequence=CASE WHEN ha_repo_sync_watermarks.replication_history=EXCLUDED.replication_history
         THEN GREATEST(ha_repo_sync_watermarks.confirmed_sequence,EXCLUDED.confirmed_sequence)
         ELSE EXCLUDED.confirmed_sequence END,
       readers=EXCLUDED.readers,policy_epoch=EXCLUDED.policy_epoch,updated_at=clock_timestamp()`,
    [
      scope.tenantId,
      scope.projectId,
      String(scope.policyEpoch),
      repoId,
      cut.history,
      cut.confirmedRevision,
      cut.confirmedSequence,
      scope.readers,
    ],
  );
}

/** Expansion-window maintenance on an owned, scoped repeatable-read transaction. */
export async function backfillConfirmedLegacyOutcomes(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
): Promise<void> {
  const keys = [scope.tenantId, scope.projectId, repoId],
    lsnSql = dialectCurrentWalLsnSql(getClientDialectCapabilities(client));
  await client.query("SET LOCAL synchronous_commit = on");
  await client.query(
    `UPDATE ha_command_outcomes o SET replication_sequence=p.sequence FROM ha_replication_positions p
     WHERE o.tenant_id=$1 AND o.project_id=$2 AND o.repo_id=$3 AND o.replication_sequence IS NULL
       AND p.tenant_id=o.tenant_id AND p.project_id=o.project_id AND p.repo_id=o.repo_id AND p.last_op_id=o.op_id`,
    keys,
  );
  await client.query(
    `WITH proof AS MATERIALIZED (SELECT ha_is_lsn_sync_confirmed(${lsnSql}) AS confirmed)
     UPDATE ha_command_outcomes SET replication_sequence=0
     WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND replication_sequence IS NULL
       AND (SELECT confirmed FROM proof)`,
    keys,
  );
}

/** A snapshot's visible prefix; NULL outcomes never stand in for sequence zero. */
export async function resolveConfirmedRepoCut(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
): Promise<ConfirmedRepoCut | null> {
  const row = (
    await client.query<{
      revision: string;
      replication_history: string;
      max_seq: string;
      readers: string[];
      policy_epoch: string;
      wm_history: string | null;
      wm_rev: string | null;
      wm_seq: string | null;
      can_write: boolean;
    }>(
      `WITH snap AS MATERIALIZED (
       SELECT h.revision,h.replication_history,h.readers,h.policy_epoch,
         COALESCE((SELECT MAX(p.sequence) FROM ha_replication_positions p
           WHERE p.tenant_id=h.tenant_id AND p.project_id=h.project_id AND p.repo_id=h.repo_id),0) AS max_seq,
         w.replication_history AS wm_history,w.confirmed_revision AS wm_rev,w.confirmed_sequence AS wm_seq
       FROM ha_repo_heads h LEFT JOIN ha_repo_sync_watermarks w USING(tenant_id,project_id,repo_id)
       WHERE h.tenant_id=$1 AND h.project_id=$2 AND h.repo_id=$3
     ) SELECT *, has_table_privilege(current_user,'ha_repo_sync_watermarks','INSERT')
         AND has_table_privilege(current_user,'ha_repo_sync_watermarks','UPDATE') AS can_write FROM snap`,
      [scope.tenantId, scope.projectId, repoId],
    )
  ).rows[0];
  if (!row) return null;
  const hot =
    row.wm_history === row.replication_history &&
    Number(row.wm_rev) >= Number(row.revision) &&
    Number(row.wm_seq) >= Number(row.max_seq);
  // PostgreSQL checks function EXECUTE even for an unselected CASE branch. An absent head
  // or an already proven watermark must not require the cold-recovery privilege at all.
  const lsnSql = dialectCurrentWalLsnSql(getClientDialectCapabilities(client));
  const confirmed =
    hot ||
    (await client.query<{ confirmed: boolean }>(`SELECT ha_is_lsn_sync_confirmed(${lsnSql}) AS confirmed`)).rows[0]!
      .confirmed;
  if (confirmed) {
    const cut = {
      history: row.replication_history,
      confirmedRevision: Number(row.revision),
      confirmedSequence: Number(row.max_seq),
    };
    if (!hot && row.can_write) {
      const ownerScope = { ...scope, readers: row.readers, policyEpoch: Number(row.policy_epoch) };
      // NULL discovery is expansion/cold-recovery maintenance, not a hot-read invariant:
      // every supported writer advances the head/history or replication tail (including
      // v_prev rejections). Outcome reads and replay independently reject unknown sequences.
      // Even with the partial NULL index, PostgreSQL can choose a history-sized heap scan.
      const { has_null_outcomes } = (
        await client.query<{ has_null_outcomes: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2
           AND repo_id=$3 AND replication_sequence IS NULL) AS has_null_outcomes`,
          [scope.tenantId, scope.projectId, repoId],
        )
      ).rows[0]!;
      if (has_null_outcomes)
        afterPostgresCommit(client, async () => {
          await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
          await setPostgresClaims(client, ownerScope);
          await backfillConfirmedLegacyOutcomes(client, ownerScope, repoId);
          await commitPostgresTransaction(client);
        });
      afterPostgresCommit(client, () => advanceConfirmedRepoCut(client, ownerScope, repoId, cut));
    }
    return cut;
  }
  if (row.wm_history === row.replication_history)
    return {
      history: row.replication_history,
      confirmedRevision: Number(row.wm_rev),
      confirmedSequence: Number(row.wm_seq),
    };
  throw new TaskEventStoreError("publication_indeterminate", "sync_replication_unconfirmed");
}
