import type { PoolClient } from "pg";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

export const PG_TASK_SNAPSHOT_BUFFER_MAX_ENTRIES = 20_000;
const PG_TASK_SNAPSHOT_FLUSH_CHUNK = 100;

/** One `ha_task_snapshots` row as the replay writers left it; JSON columns stay serialized. */
export interface PgBufferedTaskSnapshotRow {
  readonly taskId: string;
  readonly readers: readonly string[];
  readonly workspaceRevision: number;
  readonly snapshot: string;
  readonly rawLease: string | null;
  readonly packagePath: string | null;
  readonly generation: string;
  readonly createdAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
  readonly latestSubmissionCommitSha: string | null;
}

export interface PgTaskSnapshotWrite {
  readonly taskId: string;
  readonly readers: readonly string[];
  readonly workspaceRevision: number;
  /** `JSON.stringify(snapshot)`, as bound to the `::jsonb` parameter. */
  readonly snapshot: string;
  readonly occurredAt: string;
  readonly latestSubmissionCommitSha?: string | null;
}

export interface PgTaskEventWrite {
  readonly rawLease: string | null;
  readonly packagePath: string | null;
  readonly completed: boolean;
}

const COLUMNS = [
  ["readers", "text[]"],
  ["task_id", "text"],
  ["workspace_revision", "bigint"],
  ["snapshot", "jsonb"],
  ["raw_lease", "jsonb"],
  ["package_path", "text"],
  ["generation", "text"],
  ["created_at", "timestamptz"],
  ["completed_at", "timestamptz"],
  ["updated_at", "timestamptz"],
  ["latest_submission_commit_sha", "text"],
] as const;

function columnValues(row: PgBufferedTaskSnapshotRow): unknown[] {
  return [
    [...row.readers],
    row.taskId,
    row.workspaceRevision,
    row.snapshot,
    row.rawLease,
    row.packagePath,
    row.generation,
    row.createdAt,
    row.completedAt,
    row.updatedAt,
    row.latestSubmissionCommitSha,
  ];
}

function unsetWeakMap<Key extends WeakKey, Value>(map: WeakMap<Key, Value>, key: Key): boolean {
  return Reflect.apply(WeakMap.prototype.delete, map, [key]) as boolean;
}

function readersMatch(rowReaders: readonly string[], queryReaders: readonly string[]): boolean {
  if (queryReaders.length === 0) return true;
  return rowReaders.some((reader) => queryReaders.includes(reader));
}

function snapshotTask(row: PgBufferedTaskSnapshotRow): Record<string, unknown> | null {
  const task = (JSON.parse(row.snapshot) as { readonly task?: unknown }).task;
  return task !== null && typeof task === "object" && !Array.isArray(task) ? (task as Record<string, unknown>) : null;
}

/** Text form of `snapshot #>> '{task,<field>}'`. */
function taskText(task: Record<string, unknown> | null, field: string): string | null {
  const value = task?.[field];
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Write-back buffer for `ha_task_snapshots` during `rebuildPgProjectionStream`. The replay writers
 * (task events, bootstrap, preset upgrade, migration import, pin) read and rewrite each row here
 * with the conflict rules of their SQL statements, and the final row is written once. Every replay
 * read of the table goes through this buffer. After an overflow flush, rows that are not in memory
 * are read through from PostgreSQL and become buffer-owned again.
 */
export class PgTaskSnapshotBuffer {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
  readonly maxEntries: number;
  private readonly rows = new Map<string, PgBufferedTaskSnapshotRow>();
  private flushed = false;
  private written = 0;

  constructor(
    scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
    maxEntries = PG_TASK_SNAPSHOT_BUFFER_MAX_ENTRIES,
  ) {
    this.tenantId = scope.tenantId;
    this.projectId = scope.projectId;
    this.policyEpoch = scope.policyEpoch;
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.rows.size;
  }

  /** Rows written to PostgreSQL by flushes so far. */
  get rowsWritten(): number {
    return this.written;
  }

  matchesScope(scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">): boolean {
    return (
      scope.tenantId === this.tenantId && scope.projectId === this.projectId && scope.policyEpoch === this.policyEpoch
    );
  }

  async load(client: PoolClient, taskId: string): Promise<PgBufferedTaskSnapshotRow | null> {
    const buffered = this.rows.get(taskId);
    if (buffered) return buffered;
    if (!this.flushed) return null;
    const stored = (
      await client.query<{
        readonly readers: string[];
        readonly workspace_revision: string;
        readonly snapshot: string;
        readonly raw_lease: string | null;
        readonly package_path: string | null;
        readonly generation: string;
        readonly created_at: string | null;
        readonly completed_at: string | null;
        readonly updated_at: string;
        readonly latest_submission_commit_sha: string | null;
      }>(
        `SELECT readers, workspace_revision::text, snapshot::text, raw_lease::text, package_path, generation,
                created_at::text, completed_at::text, updated_at::text, latest_submission_commit_sha
         FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4`,
        [this.tenantId, this.projectId, this.policyEpoch, taskId],
      )
    ).rows[0];
    if (!stored) return null;
    const row: PgBufferedTaskSnapshotRow = {
      taskId,
      readers: stored.readers,
      workspaceRevision: Number(stored.workspace_revision),
      snapshot: stored.snapshot,
      rawLease: stored.raw_lease,
      packagePath: stored.package_path,
      generation: stored.generation,
      createdAt: stored.created_at,
      completedAt: stored.completed_at,
      updatedAt: stored.updated_at,
      latestSubmissionCommitSha: stored.latest_submission_commit_sha,
    };
    this.rows.set(taskId, row);
    return row;
  }

  store(row: PgBufferedTaskSnapshotRow): void {
    this.rows.set(row.taskId, row);
  }

  async readSnapshot(
    client: PoolClient,
    taskId: string,
  ): Promise<{ readonly snapshot: unknown; readonly rawLease: unknown } | null> {
    const row = await this.load(client, taskId);
    return row
      ? { snapshot: JSON.parse(row.snapshot), rawLease: row.rawLease === null ? null : JSON.parse(row.rawLease) }
      : null;
  }

  /** Final in-memory task states for the rebuild digest, before the terminal flush clears rows. */
  digestSnapshots(): TaskLifecycleSnapshot[] {
    return [...this.rows.values()].map(
      ({ snapshot }) => jsonbOrderedValue(JSON.parse(snapshot)) as TaskLifecycleSnapshot,
    );
  }

  /** `reduceAndStoreTaskSnapshot` upsert: COALESCE keeps package path, creation and completion times. */
  async applyTaskEvent(client: PoolClient, write: PgTaskSnapshotWrite & PgTaskEventWrite): Promise<void> {
    const old = await this.load(client, write.taskId);
    if (!old) {
      this.store({
        taskId: write.taskId,
        readers: [...write.readers],
        workspaceRevision: write.workspaceRevision,
        snapshot: write.snapshot,
        rawLease: write.rawLease,
        packagePath: write.packagePath,
        generation: "v1",
        createdAt: write.occurredAt,
        completedAt: write.completed ? write.occurredAt : null,
        updatedAt: write.occurredAt,
        latestSubmissionCommitSha: write.latestSubmissionCommitSha ?? null,
      });
      return;
    }
    if (!(old.workspaceRevision < write.workspaceRevision)) return;
    this.store({
      ...old,
      readers: [...write.readers],
      workspaceRevision: write.workspaceRevision,
      snapshot: write.snapshot,
      rawLease: write.rawLease,
      packagePath: write.packagePath ?? old.packagePath,
      generation: "v1",
      createdAt: old.createdAt ?? write.occurredAt,
      completedAt: old.completedAt ?? (write.completed ? write.occurredAt : null),
      updatedAt: write.occurredAt,
      latestSubmissionCommitSha:
        write.latestSubmissionCommitSha === undefined ? old.latestSubmissionCommitSha : write.latestSubmissionCommitSha,
    });
  }

  /** `storeTaskBootstrap` (generation v1) and migration task import (generation v0) upserts. */
  async applyInitialization(
    client: PoolClient,
    write: PgTaskSnapshotWrite & {
      readonly packagePath: string;
      readonly createdAt: string;
      readonly generation: "v0" | "v1";
    },
  ): Promise<void> {
    const old = await this.load(client, write.taskId);
    if (!old) {
      this.store({
        taskId: write.taskId,
        readers: [...write.readers],
        workspaceRevision: write.workspaceRevision,
        snapshot: write.snapshot,
        rawLease: null,
        packagePath: write.packagePath,
        generation: write.generation,
        createdAt: write.createdAt,
        completedAt: null,
        updatedAt: write.occurredAt,
        latestSubmissionCommitSha: write.latestSubmissionCommitSha ?? null,
      });
      return;
    }
    if (!(old.workspaceRevision < write.workspaceRevision)) return;
    this.store({
      ...old,
      workspaceRevision: write.workspaceRevision,
      snapshot: write.snapshot,
      packagePath: write.packagePath,
      generation: write.generation,
      // The v1 statement COALESCEs creation time; the v0 statement leaves it untouched.
      createdAt: write.generation === "v1" ? (old.createdAt ?? write.createdAt) : old.createdAt,
      updatedAt: write.occurredAt,
      latestSubmissionCommitSha:
        write.latestSubmissionCommitSha === undefined ? old.latestSubmissionCommitSha : write.latestSubmissionCommitSha,
    });
  }

  /** Preset upgrade and migrated execution: `UPDATE ... WHERE workspace_revision < $revision`. */
  async applySnapshotUpdate(client: PoolClient, write: PgTaskSnapshotWrite): Promise<void> {
    const old = await this.load(client, write.taskId);
    if (!old || !(old.workspaceRevision < write.workspaceRevision)) return;
    this.store({
      ...old,
      readers: [...write.readers],
      workspaceRevision: write.workspaceRevision,
      snapshot: write.snapshot,
      updatedAt: write.occurredAt,
      latestSubmissionCommitSha:
        write.latestSubmissionCommitSha === undefined ? old.latestSubmissionCommitSha : write.latestSubmissionCommitSha,
    });
  }

  /** `storeEntityPin`: jsonb_set on an object task (extended JSONB) or the merge fallback. */
  async applyPin(client: PoolClient, taskId: string, pinned: boolean, extendedJsonb: boolean): Promise<void> {
    const old = await this.load(client, taskId);
    if (!old) return;
    const snapshot = JSON.parse(old.snapshot) as Record<string, unknown>;
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) return;
    const task = snapshot.task,
      isObject = task !== null && typeof task === "object" && !Array.isArray(task);
    if (extendedJsonb && !isObject) return;
    this.store({
      ...old,
      snapshot: JSON.stringify({ ...snapshot, task: { ...(isObject ? (task as object) : {}), pinned } }),
    });
  }

  /** Same value as `CASE WHEN snapshot #>>'{task,packageDisposition}'='archived' THEN 'archived' ELSE snapshot #>>'{task,status}' END`. */
  async materializationState(client: PoolClient, taskId: string): Promise<{ readonly state: string | null } | null> {
    const row = await this.load(client, taskId);
    if (!row) return null;
    const task = snapshotTask(row);
    return { state: taskText(task, "packageDisposition") === "archived" ? "archived" : taskText(task, "status") };
  }

  async packagePath(client: PoolClient, taskId: string): Promise<string | null> {
    return (await this.load(client, taskId))?.packagePath ?? null;
  }

  /** Version witness rows: `workspace_revision` of each visible task. */
  async witnessRevisions(
    client: PoolClient,
    taskIds: readonly string[],
    readers: readonly string[],
  ): Promise<ReadonlyMap<string, number>> {
    const result = new Map<string, number>();
    for (const taskId of taskIds) {
      const row = await this.load(client, taskId);
      if (row && readersMatch(row.readers, readers)) result.set(taskId, row.workspaceRevision);
    }
    return result;
  }

  /** Tasks in the packages whose status is done/cancelled or whose package is archived. */
  async terminalTaskIdsInPackages(client: PoolClient, packages: readonly string[]): Promise<readonly string[]> {
    const wanted = new Set(packages),
      ids: string[] = [];
    if (this.flushed) {
      const stored = await client.query<{ task_id: string }>(
        `SELECT task_id FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
         AND package_path=ANY($4::text[])`,
        [this.tenantId, this.projectId, this.policyEpoch, [...wanted]],
      );
      for (const { task_id } of stored.rows) await this.load(client, task_id);
    }
    for (const row of this.rows.values()) {
      if (row.packagePath === null || !wanted.has(row.packagePath)) continue;
      const task = snapshotTask(row),
        status = taskText(task, "status");
      if (
        status === "done" ||
        status === "cancelled" ||
        (taskText(task, "packageDisposition") ?? "active") === "archived"
      )
        ids.push(row.taskId);
    }
    return ids;
  }

  async listTaskIds(client: PoolClient): Promise<readonly string[]> {
    const ids = new Set(this.rows.keys());
    if (this.flushed) {
      const stored = await client.query<{ task_id: string }>(
        "SELECT task_id FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
        [this.tenantId, this.projectId, this.policyEpoch],
      );
      for (const { task_id } of stored.rows) ids.add(task_id);
    }
    return [...ids];
  }

  async flushIfNeeded(client: PoolClient): Promise<void> {
    if (this.rows.size >= this.maxEntries) await this.flush(client);
  }

  /** Buffer-owned rows are the authoritative final rows, so the upsert is unconditional. */
  async flush(client: PoolClient): Promise<void> {
    const rows = [...this.rows.values()],
      capabilities = getClientDialectCapabilities(client),
      updates = COLUMNS.filter(([name]) => name !== "task_id").map(([name]) => name);
    if (capabilities.supportsOnConflict) {
      for (let offset = 0; offset < rows.length; offset += PG_TASK_SNAPSHOT_FLUSH_CHUNK) {
        const chunk = rows.slice(offset, offset + PG_TASK_SNAPSHOT_FLUSH_CHUNK),
          params: unknown[] = [this.tenantId, this.projectId, this.policyEpoch],
          tuples: string[] = [];
        for (const row of chunk) {
          const base = params.length;
          tuples.push(
            `($1::text,$2::text,$3::bigint,${COLUMNS.map(([, cast], index) => `$${base + index + 1}::${cast}`).join(",")})`,
          );
          params.push(...columnValues(row));
        }
        await client.query(
          `INSERT INTO ha_task_snapshots (tenant_id,project_id,policy_epoch,${COLUMNS.map(([name]) => name).join(",")})
           VALUES ${tuples.join(",")}
           ON CONFLICT (tenant_id,project_id,policy_epoch,task_id) DO UPDATE SET
             ${updates.map((name) => `${name} = excluded.${name}`).join(", ")}`,
          params,
        );
      }
    } else {
      const sql = dialectUpsertValuesSql(capabilities, {
        table: "ha_task_snapshots",
        columns: [
          { name: "tenant_id", valueSql: "$1::text" },
          { name: "project_id", valueSql: "$2::text" },
          { name: "policy_epoch", valueSql: "$3::bigint" },
          ...COLUMNS.map(([name, cast], index) => ({ name, valueSql: `$${index + 4}::${cast}` })),
        ],
        conflictColumns: ["tenant_id", "project_id", "policy_epoch", "task_id"],
        updates: updates.map((column) => ({ column, valueSql: `excluded.${column}` })),
      });
      for (const row of rows)
        await client.query(sql, [this.tenantId, this.projectId, this.policyEpoch, ...columnValues(row)]);
    }
    this.written += rows.length;
    this.rows.clear();
    this.flushed = true;
  }
}

/** PostgreSQL's jsonb object keys sort by UTF-8 byte length, then bytewise C collation. */
function jsonbOrderedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbOrderedValue);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([left], [right]) => {
    const leftBytes = Buffer.from(left),
      rightBytes = Buffer.from(right);
    return leftBytes.byteLength - rightBytes.byteLength || Buffer.compare(leftBytes, rightBytes);
  });
  return Object.fromEntries(entries.map(([key, entry]) => [key, jsonbOrderedValue(entry)]));
}

const activeClientBuffers = new WeakMap<PoolClient, PgTaskSnapshotBuffer>();

export function attachPgTaskSnapshotBuffer(client: PoolClient, buffer: PgTaskSnapshotBuffer): void {
  activeClientBuffers.set(client, buffer);
}

export function detachPgTaskSnapshotBuffer(client: PoolClient): void {
  unsetWeakMap(activeClientBuffers, client);
}

export function getActivePgTaskSnapshotBuffer(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
): PgTaskSnapshotBuffer | null {
  const buffer = activeClientBuffers.get(client);
  return buffer && buffer.matchesScope(scope) ? buffer : null;
}
