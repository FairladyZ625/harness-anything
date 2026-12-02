import { EventEmitter } from "node:events";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { Pool } from "pg";
import { startPgQuerySession } from "../../src/pg/pg-task-query-worker.ts";

const data = workerData as {
  readonly mode: "commit-then-hung-query" | "precommit-host-abort";
  readonly repoId: string;
  readonly path: string;
  readonly scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number };
  readonly ready: Int32Array;
  readonly state: Int32Array;
  readonly ownerState: Int32Array;
  readonly responsePort: MessagePort;
};

const neverResolve = new Promise<never>(() => {});

const client = Object.assign(new EventEmitter(), {
  async query(sql: string) {
    if (sql.includes("server_version_num"))
      return {
        rows: [
          {
            version_text: "PostgreSQL 16.0",
            server_version: "16.0",
            server_version_num: 160000,
            sql_compatibility: null,
            has_pg_lsn: true,
            has_xid8: true,
            has_wal_flush_lsn: true,
            has_xlog_location: false,
            has_current_setting_2arg: true,
            has_gen_random_uuid: true,
            has_starts_with: true,
            has_cardinality: true,
            has_to_regclass: true,
            has_row_security_active: true,
            has_jsonb_to_recordset: true,
            has_jsonb_build_object: true,
            has_jsonb_set: true,
            has_transaction_timeout: true,
            has_rolbypassrls: true,
            has_stat_rep_flush_lsn: true,
            has_stat_rep_receiver_flush: true,
            has_pg_policies: true,
            has_pg_rlspolicies: false,
          },
        ],
      };
    if (
      Atomics.load(data.ready, 0) === 1 &&
      data.mode === "precommit-host-abort" &&
      sql.includes("ha_relation_cycle")
    ) {
      // Simulate host-side pre-commit abort arriving on ownerState while worker awaits PG before COMMIT.
      Atomics.compareExchange(data.ownerState, 1, 0, -1);
      Atomics.notify(data.ownerState, 0);
      return await neverResolve;
    }
    if (sql === "SHOW synchronous_commit") return { rows: [{ synchronous_commit: "on" }] };
    if (sql.includes("SELECT backfill_cursor,backfill_complete"))
      return { rows: [{ backfill_complete: true, backfill_cursor: null }] };
    if (sql.includes("FROM ha_projection_meta")) return { rows: [{ watermark: "0", schema_version: 5 }] };
    if (
      Atomics.load(data.ready, 0) === 1 &&
      data.mode === "commit-then-hung-query" &&
      sql.includes("ha_task_snapshots")
    )
      return await neverResolve;
    return { rows: [], rowCount: 0 };
  },
  release() {},
});

startPgQuerySession(
  {
    repoId: data.repoId,
    path: data.path,
    scope: data.scope,
    ready: data.ready,
    state: data.state,
    requestPort: parentPort!,
    responsePort: data.responsePort,
  },
  { connect: async () => client } as unknown as Pool,
  null,
  { ownsPools: false },
);
