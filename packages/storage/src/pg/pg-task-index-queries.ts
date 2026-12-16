import { effectiveLeaseValue } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import { taskAttribution } from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import { assertPgTaskParentIndexReady } from "./pg-task-parent-index.ts";
import type {
  TaskProjectionListQuery,
  TaskProjectionQueries,
  TaskLifecycleSnapshot,
  TaskIndexProjectionRow,
} from "@harness-anything/kernel";
import type { PoolClient } from "pg";
import { withPostgresTransaction } from "../postgres/transaction.ts";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  getClientDialectCapabilities,
  type PgDialectCapabilities,
} from "../postgres/dialect.ts";
import { pgAttributedTaskPage, readCutInTransaction } from "./pg-event-queries.ts";
import type { PgTaskProjectionSourceOptions, PgTaskProjectionSource } from "./pg-task-source.ts";
import type { AsyncQueries } from "./pg-runtime-dispatch-queries.ts";
import { checkedPageLimit } from "./pg-query-page.ts";

export type PgTaskIndexQueries = AsyncQueries<
  | "readTaskIndex"
  | "readTaskAncestorIndex"
  | "readTaskChildCounts"
  | "readTaskStatuses"
  | "readTaskExists"
  | "readTaskByIdempotencyKey"
  | "readForTaskContractMigration"
  | "readTaskIdsForTaskContractMigration"
>;

/** Presentation status is derived from the indexed task scalars and parent key.  Keeping the
 * recursive member walk parameterized makes the planner use the parent index for each frontier
 * instead of flattening a repository-wide join. OFFSET 0 also keeps the child-existence
 * check correlated: a hashed EXISTS subplan scans all parents even for a one-row page. */
export const presentationStatusSql = (
  readersParameter: number,
  capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
) => `CASE
  WHEN task_status IN ('done','cancelled') THEN task_status
  WHEN task_class = 'work' OR (parent_task_id IS NULL AND EXISTS (
    SELECT 1 FROM ha_task_snapshots child WHERE child.tenant_id=ha_task_snapshots.tenant_id
      AND child.project_id=ha_task_snapshots.project_id AND child.policy_epoch=ha_task_snapshots.policy_epoch
      AND (cardinality($${readersParameter}::text[])=0 OR child.readers && $${readersParameter}::text[])
      AND child.parent_task_id=ha_task_snapshots.task_id OFFSET 0
  )) THEN COALESCE((WITH RECURSIVE members(task_id,status) AS (
    SELECT child.task_id, child.task_status FROM ha_task_snapshots child
      WHERE child.tenant_id=ha_task_snapshots.tenant_id AND child.project_id=ha_task_snapshots.project_id
        AND child.policy_epoch=ha_task_snapshots.policy_epoch
        AND (cardinality($${readersParameter}::text[])=0 OR child.readers && $${readersParameter}::text[])
        AND child.parent_task_id=ha_task_snapshots.task_id AND child.task_id<>ha_task_snapshots.task_id
    ${
      capabilities.supportsLateralJoin
        ? `UNION SELECT child.task_id, child.task_status FROM members parent CROSS JOIN LATERAL (
      SELECT child.task_id, child.task_status FROM ha_task_snapshots child
       WHERE child.tenant_id=ha_task_snapshots.tenant_id AND child.project_id=ha_task_snapshots.project_id
         AND child.policy_epoch=ha_task_snapshots.policy_epoch
         AND (cardinality($${readersParameter}::text[])=0 OR child.readers && $${readersParameter}::text[])
         AND child.parent_task_id=parent.task_id AND child.task_id<>ha_task_snapshots.task_id OFFSET 0
    ) child`
        : `UNION SELECT child.task_id, child.task_status FROM members parent
      JOIN ha_task_snapshots child
        ON child.tenant_id=ha_task_snapshots.tenant_id AND child.project_id=ha_task_snapshots.project_id
        AND child.policy_epoch=ha_task_snapshots.policy_epoch
        AND (cardinality($${readersParameter}::text[])=0 OR child.readers && $${readersParameter}::text[])
        AND child.parent_task_id=parent.task_id AND child.task_id<>ha_task_snapshots.task_id`
    }
  ) SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM members WHERE status NOT IN ('done','cancelled')) THEN
      CASE WHEN EXISTS (SELECT 1 FROM members) THEN CASE WHEN EXISTS (SELECT 1 FROM members WHERE status='done') THEN 'done' ELSE 'cancelled' END END
    WHEN task_status='planned' AND EXISTS (SELECT 1 FROM members WHERE status NOT IN ('planned','cancelled')) THEN 'active' END), task_status)
  ELSE task_status END`;

/** Resolve a scope through the narrow parent index before reading task payload rows. */
export async function readScopedTaskIds(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
  readers: readonly string[],
  rootTaskId: string,
  ancestorsOnly = false,
): Promise<string[]> {
  const visible = `tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
    AND (cardinality($4::text[])=0 OR readers && $4::text[])`,
    childVisible = `child.tenant_id=$1 AND child.project_id=$2 AND child.policy_epoch=$3
    AND (cardinality($4::text[])=0 OR child.readers && $4::text[])`,
    parentVisible = `parent.tenant_id=$1 AND parent.project_id=$2 AND parent.policy_epoch=$3
    AND (cardinality($4::text[])=0 OR parent.readers && $4::text[])`,
    capabilities = getClientDialectCapabilities(client),
    selection = ancestorsOnly
      ? "SELECT task_id FROM ancestors"
      : "SELECT task_id FROM descendants UNION SELECT task_id FROM ancestors";
  const result = await client.query<{ task_id: string }>(
    capabilities.supportsLateralJoin
      ? `WITH RECURSIVE descendants(task_id) AS (
           SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=$5
           UNION SELECT child.task_id FROM descendants parent CROSS JOIN LATERAL (
             SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND parent_task_id=parent.task_id OFFSET 0
           ) child
         ), ancestors(task_id,parent_id) AS (
           SELECT task_id,parent_task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=$5
           UNION SELECT parent.task_id,parent.parent_task_id FROM ancestors child CROSS JOIN LATERAL (
             SELECT task_id,parent_task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=child.parent_id OFFSET 0
           ) parent
         )
         ${selection}`
      : `WITH RECURSIVE descendants(task_id) AS (
           SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=$5
           UNION SELECT child.task_id FROM descendants parent
             JOIN ha_task_snapshots child ON ${childVisible} AND child.parent_task_id=parent.task_id
         ), ancestors(task_id,parent_id) AS (
           SELECT task_id,parent_task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=$5
           UNION SELECT parent.task_id,parent.parent_task_id FROM ancestors child
             JOIN ha_task_snapshots parent ON ${parentVisible} AND parent.task_id=child.parent_id
         )
         ${selection}`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, readers, rootTaskId],
  );
  return result.rows.map(({ task_id }) => task_id);
}

/** Every root's descendants through the parent index in one recursive statement; no ancestors. */
async function readSubtreeTaskIds(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
  readers: readonly string[],
  rootTaskIds: readonly string[],
): Promise<string[]> {
  if (rootTaskIds.length === 0) return [];
  const visible = `tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
    AND (cardinality($4::text[])=0 OR readers && $4::text[])`,
    childVisible = `child.tenant_id=$1 AND child.project_id=$2 AND child.policy_epoch=$3
    AND (cardinality($4::text[])=0 OR child.readers && $4::text[])`;
  const result = await client.query<{ task_id: string }>(
    getClientDialectCapabilities(client).supportsLateralJoin
      ? `WITH RECURSIVE descendants(task_id) AS (
           SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=ANY($5::text[])
           UNION SELECT child.task_id FROM descendants parent CROSS JOIN LATERAL (
             SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND parent_task_id=parent.task_id OFFSET 0
           ) child
         ) SELECT task_id FROM descendants`
      : `WITH RECURSIVE descendants(task_id) AS (
           SELECT task_id FROM ha_task_snapshots WHERE ${visible} AND task_id=ANY($5::text[])
           UNION SELECT child.task_id FROM descendants parent
             JOIN ha_task_snapshots child ON ${childVisible} AND child.parent_task_id=parent.task_id
         ) SELECT task_id FROM descendants`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, readers, [...new Set(rootTaskIds)]],
  );
  return result.rows.map(({ task_id }) => task_id);
}

export function pgTaskIndexQueries(
  options: PgTaskProjectionSourceOptions,
  source: Pick<PgTaskProjectionSource, "read" | "list">,
  now: () => string,
): PgTaskIndexQueries {
  const { scope } = options,
    readers = [...(scope.readers ?? [])],
    // Keep the reader array at $4 for every query shape. Raw index reads can skip
    // presentationStatusSql, so omitting this predicate when readers is empty left
    // a parameter hole before taskIds and made valid point reads fail at bind time.
    readerVisibility = " AND (cardinality($4::text[])=0 OR readers && $4::text[])",
    parameters = [scope.tenantId, scope.projectId, scope.policyEpoch, readers];
  const read = <Result>(operation: (client: PoolClient) => Promise<Result>) =>
    withPostgresTransaction(options.pool, operation, scope, { isolationLevel: "repeatable read" });
  const rows = async (client: PoolClient, predicate = "true", values: readonly unknown[] = []) =>
    (
      await client.query<{ task_id: string; snapshot: TaskLifecycleSnapshot; package_path: string | null }>(
        `SELECT task_id,snapshot,package_path FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2
       AND policy_epoch=$3${readerVisibility} AND ${predicate} ORDER BY task_id`,
        [...parameters, ...values],
      )
    ).rows;
  return {
    readForTaskContractMigration: source.read,
    readTaskIdsForTaskContractMigration: () =>
      read(async (client) => (await rows(client)).map(({ task_id }) => task_id)),
    readTaskExists: (id) =>
      read(async (client) => {
        const result = await client.query<{ readonly present: number }>(
          `SELECT 1 AS present FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2
           AND policy_epoch=$3${readerVisibility} AND task_id=$5 LIMIT 1`,
          [...parameters, id],
        );
        return result.rows.length > 0;
      }),
    readTaskByIdempotencyKey: (key) =>
      read(async (client) => {
        const row = (await rows(client, "snapshot #>>'{task,metadata,idempotencyKey}'=$5", [key]))[0];
        return row?.snapshot.task
          ? { taskId: row.task_id, status: row.snapshot.task.status, packagePath: row.package_path }
          : null;
      }),
    readTaskStatuses: (ids) =>
      read(async (client) => ({
        ...(await readCutInTransaction(client, scope, readers, options.repoId)),
        rows: (
          await rows(client, ids === undefined ? "true" : "task_id=ANY($5::text[])", ids === undefined ? [] : [ids])
        ).map(({ task_id, snapshot }) => ({ taskId: task_id, status: snapshot.task?.status ?? null })),
      })),
    readTaskChildCounts: (ids) =>
      read(async (client) => {
        if (ids.length === 0) return {};
        await assertPgTaskParentIndexReady(client, scope);
        const result = await client.query<{ parent_id: string; count: string }>(
          `SELECT parent_task_id AS parent_id,count(*)::text FROM ha_task_snapshots
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3${readerVisibility}
         AND task_package_disposition='active'
         AND parent_task_id=ANY($5::text[]) GROUP BY parent_task_id`,
          [...parameters, ids],
        );
        return Object.fromEntries(result.rows.map(({ parent_id, count }) => [parent_id, Number(count)]));
      }),
    readTaskAncestorIndex: (taskId) => taskIndex(true)({ scopeRootTaskId: taskId }),
    readTaskIndex: taskIndex(false),
  };
  function taskIndex(ancestorsOnly: boolean): PgTaskIndexQueries["readTaskIndex"] {
    return (query: TaskProjectionListQuery & { readonly includeLease?: boolean } = {}) =>
      read(async (client) => {
        await assertPgTaskParentIndexReady(client, scope);
        const cut = await readCutInTransaction(client, scope, readers, options.repoId),
          values: unknown[] = [...parameters],
          where = ["tenant_id=$1", "project_id=$2", "policy_epoch=$3", readerVisibility.slice(5)],
          presentation = query.presentationStatus
            ? presentationStatusSql(4, getClientDialectCapabilities(client))
            : "task_status";
        let scopedTaskIds: string[] | undefined;
        if (query.scopeRootTaskId !== undefined) {
          scopedTaskIds = await readScopedTaskIds(client, scope, readers, query.scopeRootTaskId, ancestorsOnly);
          values.push(scopedTaskIds);
          where.push(`task_id=ANY($${values.length}::text[])`);
        }
        if (query.subtreeRootTaskIds !== undefined) {
          values.push(await readSubtreeTaskIds(client, scope, readers, query.subtreeRootTaskIds));
          where.push(`task_id=ANY($${values.length}::text[])`);
        }
        if (query.status !== undefined) {
          values.push(query.status);
          where.push(`${presentation}=$${values.length}`);
        }
        if (query.search !== undefined) {
          const search = query.search.replace(/[\\%_]/gu, "\\$&");
          values.push(`${search}%`, `%${search}%`);
          where.push(
            `(task_id ILIKE $${values.length - 1} ESCAPE '\\' OR task_title ILIKE $${values.length} ESCAPE '\\')`,
          );
        }
        if (query.taskIds !== undefined) {
          values.push(query.taskIds);
          where.push(`task_id=ANY($${values.length}::text[])`);
        }
        // Stored trace keys (pg-trace-index.ts): leakproof equality, one partial index per key.
        if (query.submissionCommitShas !== undefined) {
          values.push(query.submissionCommitShas);
          where.push(
            `(latest_submission_commit_sha=ANY($${values.length}::text[]) OR submission_commit_sha=ANY($${values.length}::text[]) OR external_commit_sha=ANY($${values.length}::text[]))`,
          );
        }
        if (query.changedAfterRevision !== undefined) {
          values.push(query.changedAfterRevision);
          where.push(`workspace_revision>$${values.length}`);
        }
        if (query.updatedAfter !== undefined) {
          values.push(query.updatedAfter);
          where.push(`updated_at>=$${values.length}::timestamptz`);
        }
        if (query.updatedBefore !== undefined) {
          values.push(query.updatedBefore);
          where.push(`updated_at<=$${values.length}::timestamptz`);
        }
        if (query.parentTaskId !== undefined) {
          if (query.parentTaskId === null) where.push("parent_task_id IS NULL");
          else {
            values.push(query.parentTaskId);
            where.push(`parent_task_id=$${values.length}`);
          }
        }
        for (const [column, value] of [
          ["task_work_kind", query.workKind],
          ["task_risk_tier", query.riskTier],
          ["task_urgency", query.urgency],
          ["task_slug", query.slug],
        ] as const)
          if (value !== undefined) {
            values.push(value);
            where.push(`${column}=$${values.length}`);
          }
        if (query.openOnly === true) where.push("task_status NOT IN ('done','cancelled')");
        if (query.leaseOnly) where.push("task_lease_phase IS NOT NULL AND task_lease_phase <> 'released'");
        if (query.activePackagesOnly === true) where.push("task_package_disposition='active'");
        if (query.workRootsOnly === true)
          where.push(`(task_class='work' OR (parent_task_id IS NULL AND EXISTS (
            SELECT 1 FROM ha_task_snapshots child WHERE child.tenant_id=ha_task_snapshots.tenant_id
              AND child.project_id=ha_task_snapshots.project_id AND child.policy_epoch=ha_task_snapshots.policy_epoch
              AND (cardinality($4::text[])=0 OR child.readers && $4::text[]) AND child.parent_task_id=ha_task_snapshots.task_id
          )))`);
        // The task index has always been task-id ordered.  `pinnedFirst` belongs to the
        // snapshot list contract and is intentionally ignored here so callers can share
        // paging options without changing index order or cursor shape.
        if (query.cursor !== undefined) {
          const cursor = decodeTaskIndexCursor(query.cursor, 1);
          values.push(cursor[0]);
          where.push(`task_id>$${values.length}`);
        }
        const paged = query.limit !== undefined || query.cursor !== undefined,
          pageSize = paged ? checkedPageLimit(query.limit ?? 100) : null;
        const fields = query.withAttribution
            ? ",snapshot,raw_lease"
            : query.leaseOnly && query.includeLease
              ? ",raw_lease"
              : "",
          tasks = `SELECT task_id,task_title,task_status,task_pinned,parent_task_id,task_work_kind,task_risk_tier,
             task_urgency,task_class,task_superseded_by,task_package_disposition,package_path,updated_at::text,
             ${query.submissionCommitShas === undefined ? "" : "COALESCE(latest_submission_commit_sha,submission_commit_sha) AS submission_commit_sha,external_commit_sha,"}
             ${presentation} AS presentation_status${fields} FROM ha_task_snapshots
             WHERE ${where.join(" AND ")}`,
          sql = query.withAttribution
            ? pgAttributedTaskPage(
                client,
                tasks,
                values.push(options.repoId),
                pageSize === null ? null : values.push(pageSize),
              )
            : `${tasks} ORDER BY task_id${pageSize === null ? "" : ` LIMIT $${values.push(pageSize + 1)}`}`;
        const result = await client.query<
          {
            task_id: string;
            task_title: string | null;
            task_status: string | null;
            task_pinned: boolean | null;
            parent_task_id: string | null;
            task_work_kind: string | null;
            task_risk_tier: string | null;
            task_urgency: string | null;
            task_class: string | null;
            task_superseded_by: string | null;
            task_package_disposition: string | null;
            package_path: string | null;
            updated_at: string;
            presentation_status: string | null;
            has_more?: boolean;
            submission_commit_sha?: string | null;
            external_commit_sha?: string | null;
          } & PgIndexAttribution
        >(sql, values);
        const visible = pageSize === null ? result.rows : result.rows.slice(0, pageSize),
          at = now(),
          rows = visible.flatMap((row) => indexRow(row, at));
        return {
          ...cut,
          schema: "task-index-projection/v1" as const,
          page:
            pageSize === null
              ? null
              : {
                  limit: pageSize!,
                  cursor: query.cursor ?? null,
                  nextCursor:
                    (result.rows[0]?.has_more ?? result.rows.length > pageSize) && rows.at(-1)
                      ? encodeTaskIndexCursor([rows.at(-1)!.taskId])
                      : null,
                },
          warnings: [],
          rows,
        } satisfies ReturnType<TaskProjectionQueries["readTaskIndex"]>;
      });
  }
}

interface PgIndexAttribution {
  readonly snapshot?: TaskLifecycleSnapshot;
  readonly raw_lease?: TaskLifecycleSnapshot["lease"];
  readonly origin_node_id?: string | null;
  readonly latest_node_id?: string | null;
  readonly latest_person_id?: string | null;
  readonly latest_at?: string | null;
  readonly origin_at?: string | null;
}

function indexRow(
  row: {
    readonly task_id: string;
    readonly task_title: string | null;
    readonly task_status: string | null;
    readonly task_pinned: boolean | null;
    readonly parent_task_id: string | null;
    readonly task_work_kind: string | null;
    readonly task_risk_tier: string | null;
    readonly task_urgency: string | null;
    readonly task_class: string | null;
    readonly task_superseded_by: string | null;
    readonly task_package_disposition: string | null;
    readonly package_path: string | null;
    readonly updated_at: string;
    readonly presentation_status: string | null;
    readonly submission_commit_sha?: string | null;
    readonly external_commit_sha?: string | null;
  } & PgIndexAttribution,
  now: string,
): ReturnType<TaskProjectionQueries["readTaskIndex"]>["rows"] {
  if (
    row.task_status === null ||
    row.task_title === null ||
    row.task_class === null ||
    row.presentation_status === null
  )
    return [];
  return [
    {
      ...(row.raw_lease !== undefined && !row.snapshot ? { lease: effectiveLeaseValue(row.raw_lease, now) } : {}),
      ...(row.snapshot
        ? taskAttribution(
            { ...row.snapshot, lease: effectiveLeaseValue(row.raw_lease ?? null, now) },
            row.origin_node_id ?? null,
            row.latest_node_id ?? null,
            row.latest_person_id ?? null,
            row.latest_at ?? null,
            row.origin_at ?? null,
          )
        : {}),
      taskId: row.task_id,
      supersededBy: row.task_superseded_by,
      title: row.task_title,
      status: row.presentation_status as TaskIndexProjectionRow["status"],
      pinned: row.task_pinned === true,
      parentTaskId: row.parent_task_id,
      workKind: row.task_work_kind as TaskIndexProjectionRow["workKind"],
      riskTier: row.task_risk_tier as TaskIndexProjectionRow["riskTier"],
      urgency: row.task_urgency as TaskIndexProjectionRow["urgency"],
      taskClass: row.task_class as TaskIndexProjectionRow["taskClass"],
      packageDisposition: (row.task_package_disposition ?? "active") as TaskIndexProjectionRow["packageDisposition"],
      packagePath: row.package_path,
      ...(row.submission_commit_sha === undefined
        ? {}
        : {
            submissionCommitShas: [
              ...new Set(
                [row.submission_commit_sha, row.external_commit_sha].filter(
                  (sha): sha is string => typeof sha === "string" && sha !== "",
                ),
              ),
            ],
          }),
      updatedAt: new Date(row.updated_at).toISOString(),
    },
  ];
}

function encodeTaskIndexCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

function decodeTaskIndexCursor(value: string, expected: number): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("query cursor is invalid");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== expected ||
    parsed.some((part) => typeof part !== "string" || part.length === 0)
  )
    throw new Error("query cursor is invalid");
  return parsed;
}
