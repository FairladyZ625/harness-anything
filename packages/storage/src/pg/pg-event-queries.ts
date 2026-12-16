import type { PoolClient } from "pg";
import {
  FLEET_RECENT_DISPATCH_LIMIT,
  FLEET_RECENT_EVENT_LIMIT,
  FLEET_RECENT_TASK_LIMIT,
  fleetEventSummary,
  type FleetNodeActivity,
  type FleetRecentDispatch,
  type FleetRecentTask,
} from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { assertPgEventReadIndexReady, pgDefaultEventSummaryGate } from "./pg-event-read-index-migration.ts";
import { pinnedReadCut } from "./pg-read-savepoint.ts";
import { assertPgProjectionSchemaVersion } from "./pg-projection-schema.ts";
import type { AgentRuntimeEventV1, CanonicalEventV1 } from "@harness-anything/kernel";
import { normalizeHistoricalEvent } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { withReviewerQualifiedDispatchKey } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";
import { isAgentRuntimeEvent } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  assertRuntimeEventTypes,
  privateRuntimeEventTypes,
  publicRuntimeDispatch,
} from "@harness-anything/kernel/internal/domain/runtime-public-query.ts";
import type { EventListRow } from "@harness-anything/kernel/internal/domain/event-list.ts";
import {
  canonicalEventSummary,
  canonicalEventFleetSummary,
  type CanonicalEventSummary,
} from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import { isTaskEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { resolveConfirmedRepoCut, withPostgresTransaction, type PostgresScopeClaims } from "../postgres/transaction.ts";
import { getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { PgTaskProjectionSourceOptions, PgTaskProjectionSource, PgProjectionCut } from "./pg-task-source.ts";

/** SQLite event_index keeps accepted bytes unless the registered reviewer-key transform changes a dispatch. */
export function eventIndexEvent<Event extends CanonicalEventV1>(event: Event): Event {
  return withReviewerQualifiedDispatchKey(event) === event ? event : (normalizeHistoricalEvent(event) as Event);
}

function parseDefaultEventSummaryRow(summaryJson: string): CanonicalEventSummary {
  return canonicalEventSummary(JSON.parse(summaryJson) as CanonicalEventV1);
}

export function pgEventQueries(options: PgTaskProjectionSourceOptions) {
  const claims: PostgresScopeClaims = options.scope,
    readers = [...(options.scope.readers ?? [])],
    repoId = options.repoId;
  const readCanonicalEvents: PgTaskProjectionSource["readCanonicalEvents"] = (afterRevision, pageLimit) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        if (!validateStorageReadWindow(pageLimit, storageReadPolicy.defaultValue.pageSizes.standard, afterRevision))
          throw new Error("canonical event page requires a non-negative revision and a limit from 1 to 500");
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          events = await readEventsInTransaction(
            client,
            claims,
            readers,
            repoId,
            "revision > $6",
            [afterRevision],
            "LIMIT $7",
            [pageLimit],
          );
        return { ...cut, events };
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readScheduleEvents: PgTaskProjectionSource["readScheduleEvents"] = (scheduleId, limitPerSchedule) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          events =
            limitPerSchedule === undefined
              ? await readEventsInTransaction(
                  client,
                  claims,
                  readers,
                  repoId,
                  scheduleId === undefined
                    ? "event_schema = 'schedule-event/v1'"
                    : "event_schema = 'schedule-event/v1' AND event_entity_id = $6",
                  scheduleId === undefined ? [] : [scheduleId],
                )
              : (
                  await client.query<{ event_json: string }>(
                    `SELECT event_json FROM (
                    SELECT event_json,revision,
                      ROW_NUMBER() OVER (PARTITION BY event_entity_id ORDER BY revision DESC) AS schedule_order
                    FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
                      AND (cardinality($5::text[])=0 OR readers && $5::text[])
                      AND revision <= $6 AND event_schema='schedule-event/v1'
                      ${scheduleId === undefined ? "" : "AND event_entity_id = $8"}
                      AND event_type IN ('schedule_occurrence_claimed','schedule_occurrence_dispatched',
                        'schedule_dispatch_failed','schedule_run_settled','schedule_occurrences_missed')
                  ) ranked WHERE schedule_order <= $7 ORDER BY revision`,
                    [
                      claims.tenantId,
                      claims.projectId,
                      repoId,
                      claims.policyEpoch,
                      readers,
                      cut.watermark,
                      limitPerSchedule,
                      ...(scheduleId === undefined ? [] : [scheduleId]),
                    ],
                  )
                ).rows.map(({ event_json }) => eventIndexEvent(JSON.parse(event_json) as CanonicalEventV1));
        return { ...cut, events };
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readReckoningEvents: PgTaskProjectionSource["readReckoningEvents"] = ({ type, after, before }) =>
    withPostgresTransaction(
      options.pool,
      (client) =>
        readEventsInTransaction(
          client,
          claims,
          readers,
          repoId,
          "event_type = $6 AND occurred_at >= $7 AND occurred_at <= $8",
          [type, after, before],
        ),
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readScheduleOutputEvents: PgTaskProjectionSource["readScheduleOutputEvents"] = (runtimeSessionIds) =>
    withPostgresTransaction(
      options.pool,
      (client) =>
        runtimeSessionIds.length === 0
          ? Promise.resolve([])
          : readEventsInTransaction(
              client,
              claims,
              readers,
              repoId,
              "executor_id = ANY($6::text[]) AND event_schema = ANY($7::text[])",
              [
                runtimeSessionIds.map((id) => `runtime-session:${id}`),
                ["fact-event/v1", "decision-event/v1", "task-event/v1"],
              ],
            ),
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readRuntimeSessionEvents: PgTaskProjectionSource["readRuntimeSessionEvents"] = (
    runtimeSessionId,
    afterRevision,
    limit,
  ) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        if (!validateStorageReadWindow(limit, undefined, afterRevision))
          throw new Error("runtime session event page requires a non-negative revision and a positive limit");
        const events = await readEventsInTransaction(
          client,
          claims,
          readers,
          repoId,
          "revision > $6 AND event_type <> ALL($7::text[]) AND runtime_session_id = $8",
          [afterRevision, privateRuntimeEventTypes, runtimeSessionId],
          "LIMIT $9",
          [limit],
        );
        return events
          .filter((event): event is AgentRuntimeEventV1 => isAgentRuntimeEvent(event))
          .map((event) => (event.type === "runtime_dispatch_requested" ? publicRuntimeDispatch(event) : event));
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readRuntimeSessionEventsByType: PgTaskProjectionSource["readRuntimeSessionEventsByType"] = (
    runtimeSessionId,
    types,
    queryOptions,
  ) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        const requested = assertRuntimeEventTypes(types),
          maxRevision = queryOptions?.maxRevision,
          afterRevision = queryOptions?.afterRevision,
          filter = queryOptions?.filter,
          windowed =
            afterRevision !== undefined ||
            queryOptions?.limit !== undefined ||
            queryOptions?.order !== undefined ||
            filter !== undefined,
          limit = windowed ? (queryOptions?.limit ?? 500) : queryOptions?.limit,
          order = queryOptions?.order === "desc" ? "DESC" : "ASC";
        if (maxRevision !== undefined && (!Number.isSafeInteger(maxRevision) || maxRevision < 0))
          throw new Error("runtime session event read maxRevision must be a non-negative safe integer");
        if (afterRevision !== undefined && (!Number.isSafeInteger(afterRevision) || afterRevision < 0))
          throw new Error("runtime session event read afterRevision must be a non-negative safe integer");
        if (maxRevision !== undefined && afterRevision !== undefined && maxRevision < afterRevision)
          throw new Error("runtime session event read maxRevision must not precede afterRevision");
        if (limit !== undefined && !validateStorageReadWindow(limit, storageReadPolicy.defaultValue.pageSizes.standard))
          throw new Error("runtime session event read limit must be between 1 and 500");
        const requestOpId =
            filter === "control_receipt" &&
            typeof queryOptions?.requestOpId === "string" &&
            queryOptions.requestOpId.length > 0
              ? queryOptions.requestOpId
              : null,
          privateTypes =
            filter === "control_receipt" || filter === "applied_steer_receipt"
              ? privateRuntimeEventTypes.filter((type) => type !== "runtime_session_provider_bound")
              : privateRuntimeEventTypes,
          predicates: string[] = [],
          predicateValues: unknown[] = [];
        if (windowed) {
          predicates.push(`revision > $${6 + predicateValues.length}`);
          predicateValues.push(afterRevision ?? 0);
        }
        predicates.push(`runtime_session_id = $${6 + predicateValues.length}`);
        predicateValues.push(runtimeSessionId);
        predicates.push(`event_type = ANY($${6 + predicateValues.length}::text[])`);
        predicateValues.push(requested);
        predicates.push(`event_type <> ALL($${6 + predicateValues.length}::text[])`);
        predicateValues.push(privateTypes);
        if (maxRevision !== undefined) {
          predicates.push(`revision <= $${6 + predicateValues.length}::bigint`);
          predicateValues.push(maxRevision);
        }
        if (filter === "control_request") {
          predicates.push("event_schema = 'agent-runtime-event/v1' AND runtime_control_kind IS NOT NULL");
        } else if (filter === "cancel_control_request") {
          predicates.push("event_schema = 'agent-runtime-event/v1' AND runtime_control_kind = 'cancel'");
        } else if (filter === "control_receipt") {
          if (requestOpId !== null) {
            predicates.push(
              `event_schema = 'agent-runtime-event/v1' AND runtime_control_receipt_req_op_id = $${6 + predicateValues.length}`,
            );
            predicateValues.push(requestOpId);
          } else {
            predicates.push("event_schema = 'agent-runtime-event/v1' AND runtime_control_receipt_status IS NOT NULL");
          }
        } else if (filter === "applied_steer_receipt") {
          predicates.push(
            "event_schema = 'agent-runtime-event/v1' AND runtime_control_receipt_status = 'applied_versioned'",
          );
        }
        const rows = await readEventRowsInTransaction(
          client,
          claims,
          readers,
          repoId,
          predicates.join(" AND "),
          predicateValues,
          order,
          limit,
        );
        return rows
          .map(({ event_json }) => eventIndexEvent(JSON.parse(event_json) as CanonicalEventV1))
          .filter((event): event is AgentRuntimeEventV1 => isAgentRuntimeEvent(event))
          .map((event) => (event.type === "runtime_dispatch_requested" ? publicRuntimeDispatch(event) : event));
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readEventList: PgTaskProjectionSource["readEventList"] = (query) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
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
        await assertPgEventReadIndexReady(client, claims, repoId, 6);
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          values: unknown[] = [claims.tenantId, claims.projectId, repoId, claims.policyEpoch, readers, cut.watermark],
          where = [
            "event.tenant_id=$1 AND event.project_id=$2 AND event.repo_id=$3 AND event.policy_epoch=$4",
            "(cardinality($5::text[])=0 OR event.readers && $5::text[])",
            "event.revision <= $6 AND event.event_type <> 'ci_run_observed'",
          ],
          add = (predicate: (parameter: number) => string, value: unknown) => {
            values.push(value);
            where.push(predicate(values.length));
          };
        if (query.afterRevision !== undefined)
          add((parameter) => `event.revision > $${parameter}`, query.afterRevision);
        if (query.revisionBound !== undefined)
          add((parameter) => `event.revision < $${parameter}`, query.revisionBound);
        if (query.type !== undefined) add((parameter) => `event.event_type = $${parameter}`, query.type);
        if (query.after !== undefined) add((parameter) => `event.occurred_at >= $${parameter}`, query.after);
        if (query.before !== undefined) add((parameter) => `event.occurred_at <= $${parameter}`, query.before);
        if (query.actor !== undefined)
          add((parameter) => `event.actor_refs @> ARRAY[$${parameter}]::text[]`, query.actor);
        if (query.entity !== undefined) add((parameter) => `ref.entity_ref = $${parameter}`, query.entity);
        if (query.actorPersonId !== undefined)
          add((parameter) => `event.actor_person_id = $${parameter}`, query.actorPersonId);
        if (query.nodeId !== undefined) add((parameter) => `event.fleet_node_id = $${parameter}`, query.nodeId);
        values.push(query.limit + 1);
        // A scalar ref/revision range drives entity pages, including bare-id suffixes. Return
        // only the stored descriptor: submission event_json can contain an entire artifact set.
        const from =
            query.entity === undefined
              ? "ha_events AS event"
              : `ha_events AS event JOIN ha_event_entity_refs AS ref
            ON (ref.tenant_id,ref.project_id,ref.repo_id,ref.policy_epoch,ref.revision)
              = (event.tenant_id,event.project_id,event.repo_id,event.policy_epoch,event.revision)`,
          rows = await client.query<{ list_row: string }>(
            `SELECT event.list_row FROM ${from} WHERE ${where.join(" AND ")}
            ORDER BY ${query.entity === undefined ? "event" : "ref"}.revision ${order === "asc" ? "ASC" : "DESC"} LIMIT $${values.length}`,
            values,
          ),
          selected = rows.rows.map(({ list_row }) => JSON.parse(list_row) as EventListRow);
        const result = selected.slice(0, query.limit),
          hasMore = selected.length > query.limit;
        return { rows: result, hasMore, nextCursor: hasMore && result.length ? String(result.at(-1)!.revision) : null };
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readEventWitnessBatch: PgTaskProjectionSource["readEventWitnessBatch"] = (revisions) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          rows = await readEventRowsInTransaction(
            client,
            claims,
            readers,
            repoId,
            "revision = ANY($6::bigint[]) AND revision <= $7",
            [[...new Set(revisions)], cut.watermark],
          );
        const witnesses = new Map(
          rows.map(({ event_json }) => {
            const { workspaceRevision, occurredAt, actor, source } = JSON.parse(event_json) as CanonicalEventV1;
            return [workspaceRevision, { workspaceRevision, occurredAt, actor, source }] as const;
          }),
        );
        return revisions.map((revision) => witnesses.get(revision) ?? null);
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readEventSummaries: PgTaskProjectionSource["readEventSummaries"] = (
    afterRevision,
    limit,
    fields,
    beforeRevision,
    order,
  ) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        if (
          !validateStorageReadWindow(
            limit,
            storageReadPolicy.defaultValue.pageSizes.summaries,
            afterRevision,
            beforeRevision,
          )
        )
          throw new Error("event summary page requires a non-negative revision and a limit from 1 to 2048");
        const scanOrder = order ?? (beforeRevision === undefined ? "asc" : "desc");
        if (scanOrder !== "asc" && scanOrder !== "desc")
          throw new Error("event summary page order must be asc or desc");
        const cut = await readCutInTransaction(client, claims, readers, repoId);
        if (typeof fields === "object" && "taskIds" in fields) {
          const taskIds = [...new Set(fields.taskIds)].filter((taskId) => taskId.length > 0);
          if (taskIds.length === 0) return { ...cut, events: [], hasMore: false };
          await assertPgEventReadIndexReady(client, claims, repoId);
          await pgDefaultEventSummaryGate(client, claims, repoId);
          const selected: CanonicalEventSummary[] = [];
          for (const taskId of taskIds) {
            const result = await client.query<{ revision: string; summary_json: string }>(
              `SELECT revision::text AS revision, default_summary_json AS summary_json
               FROM ha_events
               WHERE tenant_id = $1 AND project_id = $2 AND repo_id = $3 AND policy_epoch = $4
                 AND event_type <> 'ci_run_observed'
                 AND canonical_task_id IS NOT NULL
                 AND canonical_task_id = $6
                 AND (cardinality($5::text[]) = 0 OR readers && $5::text[])
                 AND revision > $7 AND revision <= $8
                 AND ($10::text IS NULL OR actor_person_id=$10)
                 AND ($11::text IS NULL OR fleet_node_id=$11)
               ORDER BY ha_events.revision DESC LIMIT $9`,
              [
                claims.tenantId,
                claims.projectId,
                repoId,
                claims.policyEpoch,
                readers,
                taskId,
                afterRevision,
                cut.watermark,
                limit + 1,
                fields.actorPersonId ?? null,
                fields.nodeId ?? null,
              ],
            );
            selected.push(...result.rows.map(({ summary_json }) => parseDefaultEventSummaryRow(summary_json)));
          }
          selected.sort((left, right) => right.workspaceRevision - left.workspaceRevision);
          return { ...cut, events: selected.slice(0, limit).reverse(), hasMore: selected.length > limit };
        }
        if (fields === "fleet" || typeof fields === "object") {
          const nodeIds = typeof fields === "object" ? fields.fleetNodeIds : null;
          if (nodeIds !== null) await assertPgEventReadIndexReady(client, claims, repoId, 7);
          const fleetActivity =
            nodeIds === null
              ? undefined
              : await readPgFleetNodeActivity(client, options.scope, repoId, cut.watermark, nodeIds);
          // The fleet overview renders only a bounded header. `summary_json` is the fleet summary
          // computed in JS at write time (and backfilled for old rows): parsing a whole event with
          // jsonb would reject legal NUL bytes in provider strings, and shipping whole bodies would
          // charge one large historical event to a fixed page.
          const ready = await client.query(
            `SELECT 1 FROM ha_event_summary_state
             WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND ready
             LIMIT 1`,
            [claims.tenantId, claims.projectId, claims.policyEpoch, repoId],
          );
          if (!ready.rowCount) {
            // During the current/previous upgrade window, preserve the existing event reader
            // until this repo's bounded summary projection has been certified.
            // The node-activity guard above already proved index v7 in this snapshot.
            // Redacted header-only reads still require the ordinary event index check.
            const readRows = nodeIds === null ? readEventRowsInTransaction : readIndexedEventRows,
              rawRows = await readRows(
                client,
                claims,
                readers,
                repoId,
                beforeRevision === undefined
                  ? "revision > $6 AND revision <= $7"
                  : "revision > $6 AND revision < $7 AND revision <= $8",
                beforeRevision === undefined
                  ? [afterRevision, cut.watermark]
                  : [afterRevision, beforeRevision, cut.watermark],
                scanOrder === "asc" ? "ASC" : "DESC",
                limit,
              ),
              rows = scanOrder === "desc" ? rawRows.toReversed() : rawRows;
            return {
              ...cut,
              events: rows.map(({ event_json }) =>
                canonicalEventFleetSummary(JSON.parse(event_json) as CanonicalEventV1),
              ),
              ...(fleetActivity === undefined ? {} : { fleetActivity }),
            };
          }
          const upperPredicate = beforeRevision === undefined ? "" : "AND revision < $9",
            sqlOrder = scanOrder === "asc" ? "ASC" : "DESC",
            params = [
              claims.tenantId,
              claims.projectId,
              repoId,
              claims.policyEpoch,
              readers,
              afterRevision,
              cut.watermark,
              limit,
              ...(beforeRevision === undefined ? [] : [beforeRevision]),
            ],
            result = await client.query<PgFleetHeaderRow>(
              `SELECT summary_json, fleet_node_id,
                      COALESCE(fleet_source_json, (ha_read_index_json(event_json)->'source')::text) AS fleet_source_json,
                      COALESCE(actor_person_id, ha_read_index_json(event_json)#>>'{actor,principal,personId}') AS actor_person_id
               FROM ha_events
               WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$4
                 AND event_type <> 'ci_run_observed'
                 AND summary_json IS NOT NULL
                 AND (cardinality($5::text[]) = 0 OR readers && $5::text[])
                 AND revision <= $7 AND revision > $6 ${upperPredicate}
               ORDER BY revision ${sqlOrder} LIMIT $8`,
              params,
            ),
            rows = scanOrder === "desc" ? result.rows.toReversed() : result.rows;
          return {
            ...cut,
            events: rows.map(pgFleetHeader),
            ...(fleetActivity === undefined ? {} : { fleetActivity }),
          };
        }
        await assertPgEventReadIndexReady(client, claims, repoId);
        await pgDefaultEventSummaryGate(client, claims, repoId);
        const upperPredicate = beforeRevision === undefined ? "" : "AND revision < $9",
          sqlOrder = scanOrder === "asc" ? "ASC" : "DESC",
          result = await client.query<{ revision: string; summary_json: string }>(
            `SELECT revision::text AS revision, default_summary_json AS summary_json
             FROM ha_events
             WHERE tenant_id = $1 AND project_id = $2 AND repo_id = $3 AND policy_epoch = $4
               AND event_type <> 'ci_run_observed'
               AND (cardinality($5::text[]) = 0 OR readers && $5::text[])
               AND revision > $6 AND revision <= $7 ${upperPredicate}
             ORDER BY ha_events.revision ${sqlOrder} LIMIT $8`,
            [
              claims.tenantId,
              claims.projectId,
              repoId,
              claims.policyEpoch,
              readers,
              afterRevision,
              cut.watermark,
              limit,
              ...(beforeRevision === undefined ? [] : [beforeRevision]),
            ],
          ),
          rows = scanOrder === "desc" ? result.rows.toReversed() : result.rows;
        return {
          ...cut,
          events: rows.map(({ summary_json }) => parseDefaultEventSummaryRow(summary_json)),
        };
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readOperation: PgTaskProjectionSource["readOperation"] = (opId) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          rows = await readEventRowsInTransaction(client, claims, readers, repoId, "op_id = $6 AND revision <= $7", [
            opId,
            cut.watermark,
          ]);
        return rows[0]
          ? {
              event: eventIndexEvent(JSON.parse(rows[0].event_json) as CanonicalEventV1),
              watermark: cut.watermark,
            }
          : null;
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  const readTaskOperation: PgTaskProjectionSource["readTaskOperation"] = (opId) =>
    withPostgresTransaction(
      options.pool,
      async (client) => {
        const cut = await readCutInTransaction(client, claims, readers, repoId),
          rows = await readEventRowsInTransaction(client, claims, readers, repoId, "op_id = $6 AND revision <= $7", [
            opId,
            cut.watermark,
          ]);
        if (!rows[0]) return null;
        const event = JSON.parse(rows[0].event_json) as CanonicalEventV1;
        return isTaskEvent(event) ? { event, watermark: cut.watermark } : null;
      },
      claims,
      { isolationLevel: "repeatable read" },
    );
  return {
    readCanonicalEvents,
    readScheduleEvents,
    readReckoningEvents,
    readScheduleOutputEvents,
    readRuntimeSessionEvents,
    readRuntimeSessionEventsByType,
    readEventList,
    readEventWitness: async (revision: number) => (await readEventWitnessBatch([revision]))[0]!,
    readEventWitnessBatch,
    readEventSummaries,
    readOperation,
    readTaskOperation,
  };
}

async function readEventsInTransaction(
  client: import("pg").PoolClient,
  claims: PostgresScopeClaims,
  readers: readonly string[],
  repoId: string,
  predicate: string,
  predicateValues: readonly unknown[] = [],
  suffix = "",
  suffixValues: readonly unknown[] = [],
): Promise<CanonicalEventV1[]> {
  return (
    await readEventRowsInTransaction(
      client,
      claims,
      readers,
      repoId,
      predicate,
      predicateValues,
      "ASC",
      undefined,
      suffix,
      suffixValues,
    )
  ).map(({ event_json }) => eventIndexEvent(JSON.parse(event_json) as CanonicalEventV1));
}

interface PgEventRow {
  readonly revision: string;
  readonly op_id: string;
  readonly event_json: string;
}

export async function readEventRowsInTransaction(
  ...args: Parameters<typeof readIndexedEventRows>
): Promise<PgEventRow[]> {
  const [client, claims, , repoId] = args;
  await assertPgEventReadIndexReady(client, claims, repoId);
  return readIndexedEventRows(...args);
}

async function readIndexedEventRows(
  client: import("pg").PoolClient,
  claims: PostgresScopeClaims,
  readers: readonly string[],
  repoId: string,
  predicate: string,
  predicateValues: readonly unknown[] = [],
  order: "ASC" | "DESC" = "ASC",
  limit?: number,
  suffix = "",
  suffixValues: readonly unknown[] = [],
): Promise<PgEventRow[]> {
  const parameters = [claims.tenantId, claims.projectId, repoId, claims.policyEpoch, readers, ...predicateValues];
  if (limit !== undefined) parameters.push(limit);
  parameters.push(...suffixValues);
  const limitClause = limit === undefined ? "" : `LIMIT $${6 + predicateValues.length}`;
  return (
    await client.query<PgEventRow>(
      `SELECT revision::text, op_id, event_json FROM ha_events
       WHERE tenant_id = $1 AND project_id = $2 AND repo_id = $3 AND policy_epoch = $4
         AND event_type <> 'ci_run_observed'
         AND (cardinality($5::text[]) = 0 OR readers && $5::text[])
         AND revision <= (SELECT watermark FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$4 AND projection_name='task/v1') AND ${predicate}
       ORDER BY ha_events.revision ${order} ${suffix} ${limitClause}`,
      parameters,
    )
  ).rows;
}

export async function readCutInTransaction(
  client: import("pg").PoolClient,
  claims: PostgresScopeClaims,
  readers: readonly string[],
  repoId: string,
): Promise<PgProjectionCut> {
  const pinned = pinnedReadCut(client, claims, readers, repoId);
  if (pinned) return pinned;
  // The head and projection may each be absent independently (including by reader visibility).
  const {
    rows: [row],
  } = await client.query<{ watermark: string | null; schema_version: number | null; revision: string | null }>(
    `SELECT watermark::text,schema_version,h.revision::text
       FROM (VALUES (1)) AS anchor(n)
       LEFT JOIN (SELECT watermark,schema_version FROM ha_projection_meta
                  WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1') m ON true
       LEFT JOIN ha_repo_heads h ON h.tenant_id=$1 AND h.project_id=$2 AND h.policy_epoch=$3 AND h.repo_id=$4
         AND (cardinality($5::text[])=0 OR h.readers && $5::text[])`,
    [claims.tenantId, claims.projectId, claims.policyEpoch, repoId, readers],
  );
  assertPgProjectionSchemaVersion(row?.schema_version ?? undefined);
  const watermark = Number(row?.watermark ?? 0),
    headRevision = Number(row?.revision ?? 0),
    confirmed =
      row?.revision == null
        ? null
        : await resolveConfirmedRepoCut(client, { ...claims, readers: [...readers] }, repoId),
    sourceRevision = Math.min(headRevision, confirmed?.confirmedRevision ?? 0);
  if (watermark > headRevision)
    throw new Error(`projection watermark ${watermark} exceeds ledger head ${headRevision}`);
  if (watermark > sourceRevision)
    throw Object.assign(new Error("sync_replication_unconfirmed"), { code: "sync_replication_unconfirmed" });
  return { status: watermark === sourceRevision ? "ready" : "pending", watermark, sourceRevision };
}

function attributionPredicates(repoParameter: number) {
  const scope = `e.tenant_id=$1 AND e.project_id=$2 AND e.policy_epoch=$3 AND e.repo_id=$${repoParameter}
    AND e.fleet_task_id=ha_task_snapshots.task_id
    AND (cardinality($4::text[])=0 OR e.readers && $4::text[])`;
  return {
    origin: `FROM ha_events e WHERE ${scope}
      AND event_type IN ('task_created','task_bootstrapped') ORDER BY revision LIMIT 1`,
    latest: `FROM ha_events e WHERE ${scope} AND actor_person_id IS NOT NULL ORDER BY revision DESC LIMIT 1`,
  };
}

// Scalar fallback for dialects without LATERAL.
export function pgTaskAttributionColumns(repoParameter: number): string {
  const { origin, latest } = attributionPredicates(repoParameter);
  return `(SELECT fleet_node_id ${origin}) AS origin_node_id,
    (SELECT occurred_at ${origin}) AS origin_at,
    (SELECT fleet_node_id ${latest}) AS latest_node_id,
    (SELECT actor_person_id ${latest}) AS latest_person_id,
    (SELECT occurred_at ${latest}) AS latest_at`;
}

export function pgAttributedTaskPage(
  client: PoolClient,
  tasks: string,
  repoParameter: number,
  limitParameter: number | null,
  order = "task_id",
): string {
  // Count only the bounded candidates. The extra row carries cursor information but needs no event lookups.
  const page =
    limitParameter === null
      ? tasks
      : `SELECT candidates.*, count(*) OVER () > $${limitParameter}::int AS has_more
     FROM (${tasks} ORDER BY ${order} LIMIT ($${limitParameter}::int + 1)) candidates
     ORDER BY ${order} LIMIT $${limitParameter}`;
  if (!getClientDialectCapabilities(client).supportsLateralJoin)
    return `SELECT ha_task_snapshots.*, ${pgTaskAttributionColumns(repoParameter)}
            FROM (${page}) ha_task_snapshots ORDER BY ${order}`;
  const { origin, latest } = attributionPredicates(repoParameter);
  return `SELECT ha_task_snapshots.*, orig.fleet_node_id AS origin_node_id, orig.occurred_at AS origin_at,
      lat.fleet_node_id AS latest_node_id, lat.actor_person_id AS latest_person_id, lat.occurred_at AS latest_at
    FROM (${page}) ha_task_snapshots
    LEFT JOIN LATERAL (SELECT fleet_node_id, occurred_at ${origin}) orig ON true
    LEFT JOIN LATERAL (SELECT fleet_node_id, actor_person_id, occurred_at ${latest}) lat ON true
    ORDER BY ${order}`;
}

interface PgFleetHeaderRow {
  readonly summary_json: string;
  readonly fleet_node_id: string | null;
  readonly fleet_source_json: string | null;
  readonly actor_person_id: string | null;
}

function pgFleetHeader(row: PgFleetHeaderRow): CanonicalEventSummary {
  const header = canonicalEventSummary(JSON.parse(row.summary_json) as CanonicalEventV1);
  return {
    ...header,
    ...(row.fleet_source_json === null ? {} : { source: JSON.parse(row.fleet_source_json) as unknown }),
    nodeId: row.fleet_node_id,
    ...(row.actor_person_id === null
      ? {}
      : {
          actor: {
            ...header.actor,
            principal: { personId: row.actor_person_id },
          },
        }),
  };
}

// Limit each node's activity first, then hydrate tasks by their scoped primary key.
// A regular join can scan every task snapshot to decorate just ten activity rows.
async function readPgFleetNodeActivity(
  client: PoolClient,
  scope: PgProjectionScope,
  repoId: string,
  watermark: number,
  nodeIds: readonly string[],
): Promise<FleetNodeActivity[]> {
  const eventScope = `tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision <= $6
    AND (cardinality($5::text[])=0 OR readers && $5::text[])`;
  if (!getClientDialectCapabilities(client).supportsLateralJoin) {
    const activity: FleetNodeActivity[] = [];
    for (const nodeId of nodeIds) {
      const [tasksRes, dispatchesRes, eventsRes] = [
        await client.query<FleetRecentTask>(
          `SELECT a.task_id AS "taskId", t.task_title AS title,
             COALESCE(t.task_status,'unknown') AS "coordinationStatus",
             a.person_id AS "personId", a.updated_at AS "updatedAt"
           FROM (
             SELECT task_id,person_id,updated_at FROM ha_fleet_node_tasks
             WHERE ${eventScope} AND node_id=$7
             ORDER BY updated_at DESC,task_id LIMIT ${FLEET_RECENT_TASK_LIMIT}
           ) a
           JOIN ha_task_snapshots t ON t.tenant_id=$1 AND t.project_id=$2 AND t.policy_epoch=$3
             AND t.task_id=a.task_id AND (cardinality($5::text[])=0 OR t.readers && $5::text[])
           ORDER BY a.updated_at DESC,a.task_id`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, scope.readers ?? [], watermark, nodeId],
        ),
        await client.query<FleetRecentDispatch>(
          `SELECT d.dispatch_id AS "dispatchId", d.runtime_session_id AS "runtimeSessionId",
             d.fleet_task_id AS "taskId", t.task_title AS "taskTitle", d.agent_id AS "agentId",
             COALESCE(d.agent_label,d.agent_id) AS "agentLabel", d.actor_person_id AS "personId",
             COALESCE(s.runtime_outcome,
               CASE WHEN s.runtime_liveness IN ('live','stale') THEN 'running' ELSE 'unknown' END) AS status,
             d.dispatch_activity_at AS "startedAt"
           FROM (
             SELECT revision,dispatch_id,runtime_session_id,fleet_task_id,actor_person_id,agent_id,agent_label,dispatch_activity_at
             FROM ha_events WHERE ${eventScope} AND fleet_node_id=$7 AND event_type='runtime_dispatch_requested'
             ORDER BY dispatch_activity_at DESC,revision DESC LIMIT ${FLEET_RECENT_DISPATCH_LIMIT}
           ) d
           LEFT JOIN ha_task_snapshots t ON t.tenant_id=$1 AND t.project_id=$2 AND t.policy_epoch=$3
             AND t.task_id=d.fleet_task_id COLLATE "default" AND (cardinality($5::text[])=0 OR t.readers && $5::text[])
           LEFT JOIN ha_projection_values s ON s.tenant_id=$1 AND s.project_id=$2 AND s.policy_epoch=$3
             AND s.model='runtime-session' AND s.owner_id='' AND s.entity_id=d.runtime_session_id COLLATE "default"
             AND (cardinality($5::text[])=0 OR s.readers && $5::text[])
           ORDER BY d.dispatch_activity_at DESC,d.revision DESC`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, scope.readers ?? [], watermark, nodeId],
        ),
        await client.query<PgFleetHeaderRow>(
          `SELECT revision,summary_json,fleet_node_id,fleet_source_json,actor_person_id
           FROM ha_events WHERE ${eventScope} AND fleet_node_id=$7 AND event_type<>'ci_run_observed'
           ORDER BY revision DESC LIMIT ${FLEET_RECENT_EVENT_LIMIT}`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, scope.readers ?? [], watermark, nodeId],
        ),
      ];
      activity.push({
        nodeId,
        recentTasks: tasksRes.rows,
        recentDispatches: dispatchesRes.rows,
        recentEvents: eventsRes.rows.map((event) => fleetEventSummary(pgFleetHeader(event))),
      });
    }
    return activity;
  }
  const { rows } = await client.query<{
    node_id: string;
    tasks: FleetRecentTask[];
    dispatches: FleetRecentDispatch[];
    events: PgFleetHeaderRow[];
  }>(
    `SELECT nodes.id AS node_id, tasks.rows AS tasks, dispatches.rows AS dispatches, events.rows AS events
    FROM unnest($7::text[]) AS nodes(id)
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(json_build_object('taskId',a.task_id,'title',t.task_title,
        'coordinationStatus',COALESCE(t.task_status,'unknown'),'personId',a.person_id,'updatedAt',a.updated_at)
        ORDER BY a.updated_at DESC,a.task_id), '[]') AS rows
      FROM (
        SELECT task_id,person_id,updated_at
        FROM ha_fleet_node_tasks
        WHERE ${eventScope} AND node_id=nodes.id
        ORDER BY updated_at DESC,task_id LIMIT ${FLEET_RECENT_TASK_LIMIT}
      ) a CROSS JOIN LATERAL (
        SELECT task_title,task_status FROM ha_task_snapshots
        WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=a.task_id
          AND (cardinality($5::text[])=0 OR readers && $5::text[])
        LIMIT 1
      ) t
    ) tasks
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(json_build_object('dispatchId',d.dispatch_id,'runtimeSessionId',d.runtime_session_id,
        'taskId',d.fleet_task_id,'taskTitle',t.task_title,'agentId',d.agent_id,'agentLabel',COALESCE(d.agent_label,d.agent_id),
        'personId',d.actor_person_id,'status',COALESCE(s.runtime_outcome,
          CASE WHEN s.runtime_liveness IN ('live','stale') THEN 'running' ELSE 'unknown' END),
        'startedAt',d.dispatch_activity_at) ORDER BY d.dispatch_activity_at DESC,d.revision DESC), '[]') AS rows
      FROM (
        SELECT revision,dispatch_id,runtime_session_id,fleet_task_id,actor_person_id,agent_id,agent_label,dispatch_activity_at
        FROM ha_events WHERE ${eventScope} AND fleet_node_id=nodes.id AND event_type='runtime_dispatch_requested'
        ORDER BY dispatch_activity_at DESC,revision DESC LIMIT ${FLEET_RECENT_DISPATCH_LIMIT}
      ) d
      LEFT JOIN LATERAL (
        SELECT task_title FROM ha_task_snapshots
        WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
          AND task_id=d.fleet_task_id COLLATE "default" AND (cardinality($5::text[])=0 OR readers && $5::text[])
        LIMIT 1
      ) t ON true
      LEFT JOIN ha_projection_values s ON s.tenant_id=$1 AND s.project_id=$2 AND s.policy_epoch=$3
        AND s.model='runtime-session' AND s.owner_id='' AND s.entity_id=d.runtime_session_id COLLATE "default"
        AND (cardinality($5::text[])=0 OR s.readers && $5::text[])
    ) dispatches
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(e ORDER BY e.revision DESC), '[]') AS rows
      FROM (
        SELECT revision,summary_json,fleet_node_id,fleet_source_json,actor_person_id FROM ha_events WHERE ${eventScope} AND fleet_node_id=nodes.id AND event_type<>'ci_run_observed'
        ORDER BY revision DESC LIMIT ${FLEET_RECENT_EVENT_LIMIT}
      ) e
    ) events`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, scope.readers ?? [], watermark, nodeIds],
  );
  return rows.map((row) => ({
    nodeId: row.node_id,
    recentTasks: row.tasks,
    recentDispatches: row.dispatches,
    recentEvents: row.events.map((event) => fleetEventSummary(pgFleetHeader(event))),
  }));
}
