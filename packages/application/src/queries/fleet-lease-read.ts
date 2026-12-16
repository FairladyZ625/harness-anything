import {
  blockingOf,
  dispatchLifecycleSummary,
  workspaceTaskStatus,
  type LeaseV1,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { writeSourceNodeId } from "@harness-anything/kernel/internal/domain/write-source.ts";
import {
  projectionRead,
  runAsyncProjectionRead,
  runProjectionRead,
  type AsyncProjection,
} from "./projection-read-plan.ts";

export interface FleetLeaseQuery {
  readonly status: "active";
  readonly leaseOnly: true;
  readonly limit: number;
}

type Projection = Pick<
  TaskProjectionQueries,
  | "readTaskIndex"
  | "readTaskRelationsBySources"
  | "readTaskStatuses"
  | "readLatestRuntimeDispatchesByTaskIds"
  | "readDispatchLifecycle"
>;
const read = <T>(step: (p: Projection | AsyncProjection<Projection>) => T | Promise<T>) =>
  projectionRead<Projection, T>(step);
type ReadSourceTypes = (
  refs: readonly string[],
  types: readonly string[],
) => Promise<ReturnType<Projection["readTaskRelationsBySources"]>>;

export function lifecycleByDispatch(result: ReturnType<Projection["readDispatchLifecycle"]>) {
  const byId = new Map(result.status === "ready" ? result.rows.map((row) => [row.attempt.dispatchId, row]) : []);
  return (dispatchId: string) => {
    const row = byId.get(dispatchId);
    return dispatchLifecycleSummary(result.status === "ready" ? { ...result, rows: row ? [row] : [] } : result);
  };
}

// The fleet needs the effective lease and title, never a task snapshot or attribution.
// Only direct blockers can change a raw active task's displayed coordination status.
function* fleetLeases(filter: FleetLeaseQuery, onNode?: (id: string) => void, readSourceTypes?: ReadSourceTypes) {
  let cursor: string | undefined;
  const leases = [],
    dispatches = [];
  do {
    // Each nextCursor advances past the last indexed task ID, including expired reservations.
    const query = { ...filter, includeLease: filter.leaseOnly, ...(cursor ? { cursor } : {}) };
    const page = yield* read((p) => p.readTaskIndex(query));
    cursor = page.page?.nextCursor ?? undefined;
    const rows = page.rows.flatMap((row: (typeof page.rows)[number] & { readonly lease?: LeaseV1 | null }) =>
      row.lease ? [{ taskId: row.taskId, title: row.title, status: row.status, lease: row.lease }] : [],
    );
    if (!rows.length) continue;
    for (const { lease } of rows) {
      const nodeId = writeSourceNodeId(lease.source);
      if (nodeId !== null) onNode?.(nodeId);
    }
    const ids = rows.map((row) => row.taskId),
      refs = ids.map((id) => "task/" + id),
      edges = readSourceTypes
        ? (yield* read(() => readSourceTypes(refs, ["depends-on", "awaits"]))).rows
        : [
            ...(yield* read((p) => p.readTaskRelationsBySources(refs, "depends-on", true))).rows,
            ...(yield* read((p) => p.readTaskRelationsBySources(refs, "awaits", true))).rows,
          ],
      targets = [...new Set(edges.flatMap((edge) => /^task\/([^/]+)$/u.exec(edge.targetRef)?.[1] ?? []))],
      statuses = targets.length ? (yield* read((p) => p.readTaskStatuses(targets))).rows : [],
      blocking = blockingOf(
        [...rows, ...statuses.flatMap(({ taskId, status }) => (status === null ? [] : [{ taskId, status }]))],
        edges,
      );
    for (const [i, { taskId, title, status, lease }] of rows.entries()) {
      leases.push({
        taskId,
        title,
        coordinationStatus: workspaceTaskStatus({ status, blockingState: blocking[i]!.state }),
        leasePhase: lease.phase,
        leaseExpiresAt: lease.expiresAt,
        personId: lease.actor.principal.personId,
        executorId: lease.actor.executor?.id ?? null,
        nodeId: writeSourceNodeId(lease.source),
      });
    }
    const events = yield* read((p) => p.readLatestRuntimeDispatchesByTaskIds(ids));
    if (!events.length) continue;
    const dispatchIds = events.map((event) => event.payload.dispatchId),
      lifecycle = lifecycleByDispatch(
        yield* read((p) => p.readDispatchLifecycle({ by: "dispatch-batch", dispatchIds })),
      );
    for (const { payload, occurredAt } of events) {
      const state = lifecycle(payload.dispatchId);
      dispatches.push({
        dispatchId: payload.dispatchId,
        taskId: payload.taskId ?? "",
        runtimeSessionId: payload.runtimeSessionId,
        agentId: payload.agentId ?? null,
        agentName: payload.agentId ? (payload.agentName ?? payload.agentId) : null,
        startedAt: payload.startedAt ?? occurredAt,
        status: state.displayStatus,
        cancelRequestedAt: state.cancelRequestedAt,
      });
    }
  } while (cursor !== undefined);
  return { leases, dispatches };
}

export const readFleetLeases = (projection: Projection, filter: FleetLeaseQuery) =>
  runProjectionRead(fleetLeases(filter), projection);
export const readFleetLeasesAsync = (
  projection: AsyncProjection<Projection> & { readonly readTaskRelationsBySourceTypes: ReadSourceTypes },
  filter: FleetLeaseQuery,
  onNode?: (id: string) => void,
) => runAsyncProjectionRead(fleetLeases(filter, onNode, projection.readTaskRelationsBySourceTypes), projection);
