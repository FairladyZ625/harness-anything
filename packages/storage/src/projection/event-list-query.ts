import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { DatabaseSync } from "node:sqlite";
import type {
  EventListPage,
  EventListQuery,
  EventListRow,
} from "@harness-anything/kernel/internal/domain/event-list.ts";
import { assertEventSummaryReadIndexReady } from "./event-summary-read-index.ts";
import { queryRows } from "./rebuildable-task-projection-sql.ts";

/** Shared center/replica list query; only descriptor rows cross this read boundary. */
export function readEventList(db: DatabaseSync, query: EventListQuery): EventListPage {
  if (
    !validateStorageReadWindow(
      query.limit,
      storageReadPolicy.defaultValue.pageSizes.standard,
      query.afterRevision,
      query.revisionBound,
    )
  )
    throw new Error("event list limit must be between 1 and 500 with valid revision bounds");
  const order = query.order ?? "desc";
  if (order !== "asc" && order !== "desc") throw new Error("event list order must be asc or desc");
  // A read-only connection may share a cache that a writer is still expanding; an incomplete
  // index must fail closed instead of returning a page that silently omits unfilled rows.
  assertEventSummaryReadIndexReady(db);
  const where: string[] = [],
    values: (string | number)[] = [];
  const add = (sql: string, ...args: (string | number)[]) => {
    where.push(sql);
    values.push(...args);
  };
  if (query.afterRevision !== undefined) add("event.workspace_revision > ?", query.afterRevision);
  if (query.revisionBound !== undefined) add("event.workspace_revision < ?", query.revisionBound);
  if (query.type !== undefined) add("event.event_type = ?", query.type);
  if (query.after !== undefined) add("event.occurred_at >= ?", query.after);
  if (query.before !== undefined) add("event.occurred_at <= ?", query.before);
  if (query.actor !== undefined)
    add("(event.actor_person_id = ? OR event.actor_executor_id = ?)", query.actor, query.actor);
  if (query.actorPersonId !== undefined) add("event.actor_person_id = ?", query.actorPersonId);
  if (query.nodeId !== undefined) add("event.source_node_id = ?", query.nodeId);
  // An entity filter drives from the ref index (ref, revision) so the page stops after k matches
  // instead of reading every historical event to test its JSON array.
  if (query.entity !== undefined) add("ref.entity_ref = ?", query.entity);
  // Date-window readers must seek from the occurred_at index before applying the revision
  // snapshot bound. Without the hint SQLite prefers the primary-key revision order needed by
  // ORDER BY and visits every historical row before it can discard old timestamps. The temporary
  // sort is bounded by the requested time window, while the index seek stays independent of the
  // repository's retained history.
  const eventSummary =
      query.after !== undefined || query.before !== undefined
        ? "event_summary AS event INDEXED BY event_summary_occurred_revision"
        : "event_summary AS event",
    from =
      query.entity === undefined
        ? eventSummary
        : "event_summary_entity_ref AS ref JOIN event_summary AS event ON event.workspace_revision = ref.workspace_revision";
  const selected = queryRows(
    db,
    `SELECT event.row_json FROM ${from} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY event.workspace_revision ${order === "asc" ? "ASC" : "DESC"} LIMIT ?`,
    ...values,
    query.limit + 1,
  ).map((row) => JSON.parse(String(row.row_json)) as EventListRow);
  const rows = selected.slice(0, query.limit),
    hasMore = selected.length > query.limit;
  return { rows, hasMore, nextCursor: hasMore && rows.length ? String(rows.at(-1)!.revision) : null };
}
