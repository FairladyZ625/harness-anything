import type { Pool, PoolClient } from "pg";
import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "./dialect.ts";
import { withPostgresTransaction } from "./transaction.ts";

export interface AttachMigrationWatermarkEntry {
  readonly migration: string;
  readonly revision: number;
}

const ATTACH_MIGRATION_WATERMARKS_TABLE = "ha_attach_migration_watermarks";

/**
 * Checks in-transaction whether `ha_attach_migration_watermarks` exists and the current role holds the
 * required table privilege. Checking the catalog before querying avoids triggering `42P01` or missing-grant
 * `42501` during an online expand window (dec_659E15CF) while ensuring real RLS policy violations (`42501`
 * when table privileges are granted) and DB errors still propagate directly.
 */
async function hasAttachMigrationWatermarksAccess(client: PoolClient, mode: "read" | "write"): Promise<boolean> {
  const sql =
    mode === "read"
      ? "SELECT CASE WHEN to_regclass($1) IS NULL THEN false " +
        "ELSE has_table_privilege(current_user, $1, 'SELECT') END AS allowed"
      : "SELECT CASE WHEN to_regclass($1) IS NULL THEN false " +
        "ELSE has_table_privilege(current_user, $1, 'INSERT') " +
        "AND has_table_privilege(current_user, $1, 'UPDATE') END AS allowed";
  const row = (await client.query<{ readonly allowed: boolean }>(sql, [ATTACH_MIGRATION_WATERMARKS_TABLE])).rows[0];
  return row?.allowed === true;
}

/**
 * Reads persisted attach-migration scan watermarks for one scoped repository.
 * During an online expand window (dec_659E15CF) before `ha migrate pg` creates the table or grants
 * `ha_runtime` privileges, returns `[]` so `applyAttachMigrations` falls back to scanning.
 */
export async function executePostgresReadAttachMigrationWatermarks(
  pool: Pool,
  scope: PostgresEventStoreScope,
  repoId: string,
): Promise<readonly (readonly [string, number])[]> {
  return withPostgresTransaction(
    pool,
    async (client) => {
      if (!(await hasAttachMigrationWatermarksAccess(client, "read"))) return [];
      const result = await client.query<{
        readonly migration_name: string;
        readonly scanned_revision: string | number;
      }>(
        "SELECT migration_name, scanned_revision FROM ha_attach_migration_watermarks " +
          "WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
        [scope.tenantId, scope.projectId, repoId],
      );
      return result.rows.map((row) => [row.migration_name, Number(row.scanned_revision)] as const);
    },
    scope,
    { isolationLevel: "repeatable read" },
  );
}

/**
 * Monotonically advances attach-migration scan watermarks for one scoped repository.
 * Uses `GREATEST(existing, EXCLUDED)` so concurrent or replayed attach scans never regress watermarks,
 * skips cleanly during the expand window (missing table or missing table privilege), and surfaces
 * active RLS policy violations or database errors directly.
 */
export async function executePostgresRecordAttachMigrationWatermarks(
  pool: Pool,
  scope: PostgresEventStoreScope,
  repoId: string,
  watermarks: readonly AttachMigrationWatermarkEntry[],
): Promise<void> {
  if (watermarks.length === 0) return;
  for (const entry of watermarks) {
    if (!entry.migration || !Number.isSafeInteger(entry.revision) || entry.revision < 0)
      throw new TaskEventStoreError("invalid_write_plan", "attach migration watermark entry is invalid");
  }
  await withPostgresTransaction(
    pool,
    async (client) => {
      if (!(await hasAttachMigrationWatermarksAccess(client, "write"))) return;
      const capabilities = getClientDialectCapabilities(client),
        upsertSql = dialectUpsertValuesSql(capabilities, {
          table: ATTACH_MIGRATION_WATERMARKS_TABLE,
          columns: [
            { name: "tenant_id", valueSql: "$1::text" },
            { name: "project_id", valueSql: "$2::text" },
            { name: "repo_id", valueSql: "$3::text" },
            { name: "migration_name", valueSql: "$4::text" },
            { name: "scanned_revision", valueSql: "$5::bigint" },
            { name: "readers", valueSql: "$6::text[]" },
            { name: "policy_epoch", valueSql: "$7::bigint" },
          ],
          conflictColumns: ["tenant_id", "project_id", "repo_id", "migration_name"],
          updates: [
            {
              column: "scanned_revision",
              valueSql: "GREATEST(ha_attach_migration_watermarks.scanned_revision, EXCLUDED.scanned_revision)",
            },
            { column: "readers", valueSql: "EXCLUDED.readers" },
            { column: "policy_epoch", valueSql: "EXCLUDED.policy_epoch" },
            { column: "updated_at", valueSql: "clock_timestamp()" },
          ],
        });
      for (const entry of watermarks) {
        await client.query(upsertSql, [
          scope.tenantId,
          scope.projectId,
          repoId,
          entry.migration,
          entry.revision,
          scope.readers,
          scope.policyEpoch,
        ]);
      }
    },
    scope,
  );
}
