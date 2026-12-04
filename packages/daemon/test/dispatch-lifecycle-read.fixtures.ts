import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  dispatchLifecycleAddress,
  dispatchLifecycleView,
  dispatchLifecycleSummary,
  reduceDispatchLifecycle,
  type AgentRuntimeEventV1,
  type DispatchLifecycleGroup,
  type DispatchLifecycleRead,
  type DispatchLifecycleView,
  type TaskEventV1,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import {
  dispatchLifecycleTaskId,
  isDispatchLifecycleInput,
  taskLeaseAfter,
  type DispatchLifecycleInput,
  type DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";

export const emptyDispatchLifecycleRead = async (): Promise<DispatchLifecycleRead> => ({
  status: "ready",
  watermark: 0,
  sourceRevision: 0,
  rows: [],
  nextCursor: null,
});

/** Small read-port fixture for tests whose stream is the source of observations. */
export function lifecycleReadFor(
  entries: readonly {
    readonly runtimeSessionId: string;
    readonly dispatchId: string;
    readonly instanceId?: string;
    readonly kindId?: string;
    readonly owner?: string;
    readonly deliveryRegistered?: boolean;
    readonly currentDispatchId?: string;
    readonly ruling?: boolean;
    readonly attemptSettled?: boolean;
    readonly groupSettled?: boolean;
    readonly process?: "unobserved" | "alive" | "unknown" | "exited";
    readonly stopProof?: "unproven" | "proven_stopped";
    readonly outcome?: "succeeded" | "failed" | "unknown" | "cancelled" | "stopped" | null;
    readonly effectivePermissionMode?: "read-only" | "workspace-write" | "bypass" | "unknown";
    readonly requestedPermissionMode?: "read-only" | "workspace-write" | "bypass" | null;
    readonly permissionModeSource?: "dispatch" | "agent" | "instance" | "default" | "unknown";
  }[],
) {
  const views = lifecycleFixtureViews(entries);
  return async (query: LifecycleFixtureQuery): Promise<DispatchLifecycleRead> => selectLifecycleViews(views, query);
}

export function lifecycleReadForSync(entries: Parameters<typeof lifecycleReadFor>[0]) {
  const views = lifecycleFixtureViews(entries);
  return (query: LifecycleFixtureQuery) => selectLifecycleViews(views, query);
}

function lifecycleFixtureViews(entries: Parameters<typeof lifecycleReadFor>[0]): DispatchLifecycleView[] {
  return entries.map((entry) => {
    const attemptSettled = entry.attemptSettled ?? false,
      groupSettled = entry.groupSettled ?? attemptSettled,
      owner = entry.owner ?? "local",
      process = entry.process ?? (attemptSettled ? "exited" : "unknown"),
      stopProof = entry.stopProof ?? (attemptSettled ? "proven_stopped" : "unproven"),
      phase = attemptSettled ? "closed" : "running",
      outcome = entry.outcome ?? (attemptSettled ? "succeeded" : null),
      attempt = {
        dispatchId: entry.dispatchId,
        runtimeSessionId: entry.runtimeSessionId,
        instanceId: entry.instanceId ?? "worker",
        kindId: entry.kindId ?? "codex",
        fence: { owner, verified: true, token: 1, epoch: 1 },
        reservation: {
          reservationId: `reservation-${entry.dispatchId}`,
          instanceId: entry.instanceId ?? "worker",
          owner,
        },
        task: null,
        workspaceRef: null,
        phase,
        process,
        stopProof,
        outcome,
        effectivePermissionMode: entry.effectivePermissionMode ?? "unknown",
        requestedPermissionMode: entry.requestedPermissionMode ?? null,
        permissionModeSource: entry.permissionModeSource ?? "unknown",
        admittedRevision: 1,
        eventIds: [],
      };
    return dispatchLifecycleView(
      {
        attemptGroupId: entry.dispatchId,
        currentDispatchId: entry.currentDispatchId ?? entry.dispatchId,
        phase: entry.ruling
          ? "awaiting_ruling"
          : groupSettled
            ? "closed"
            : attemptSettled
              ? "waiting_backoff"
              : "running",
        attempts:
          entry.currentDispatchId && entry.currentDispatchId !== entry.dispatchId
            ? [
                attempt,
                {
                  ...attempt,
                  dispatchId: entry.currentDispatchId,
                  runtimeSessionId: `${entry.runtimeSessionId}-successor`,
                  phase: "running",
                  process: "alive",
                  stopProof: "unproven",
                  outcome: null,
                },
              ]
            : [attempt],
        successor: { admissible: !groupSettled, dueAt: null },
        ruling: entry.ruling ? { dispatchId: entry.dispatchId, status: "awaiting" } : null,
        delivery: {
          status: entry.deliveryRegistered ? "registered" : "unregistered",
          targetRef: null,
          targetDigest: null,
          registeredRevision: null,
        },
        revision: 1,
      } as DispatchLifecycleGroup,
      entry.dispatchId,
    );
  });
}

type LifecycleFixtureQuery = Parameters<TaskProjectionQueries["readDispatchLifecycle"]>[0];

function selectLifecycleViews(
  views: readonly DispatchLifecycleView[],
  query: LifecycleFixtureQuery,
): DispatchLifecycleRead {
  let rows: readonly DispatchLifecycleView[];
  if (query.by === "session") rows = views.filter(({ attempt }) => attempt.runtimeSessionId === query.runtimeSessionId);
  else if (query.by === "dispatch" || query.by === "dispatch-batch") {
    if (query.by === "dispatch" && query.dispatchIds.length > DISPATCH_LIFECYCLE_PAGE_LIMIT)
      throw new Error(`dispatch lifecycle point reads accept at most ${DISPATCH_LIFECYCLE_PAGE_LIMIT} ids`);
    rows = views.filter(({ attempt }) => query.dispatchIds.includes(attempt.dispatchId));
  } else if (query.by === "group") rows = views.filter(({ attemptGroupId }) => attemptGroupId === query.attemptGroupId);
  else rows = views.filter(({ attempt }) => query.instanceId === undefined || attempt.instanceId === query.instanceId);
  if (query.by === "active") rows = rows.filter(({ policy }) => !policy.groupSettled);
  return { status: "ready", watermark: 1, sourceRevision: 1, rows, nextCursor: null };
}

export function lifecycleSummaryFor(entry: Parameters<typeof lifecycleReadFor>[0][number]) {
  return dispatchLifecycleSummary({
    status: "ready",
    watermark: 1,
    sourceRevision: 1,
    rows: lifecycleFixtureViews([entry]),
    nextCursor: null,
  });
}

/** A test read port over accepted runtime and task events: the same kernel fold the projections run. */
export function dispatchLifecycleReadOf(events: () => readonly (AgentRuntimeEventV1 | TaskEventV1)[]) {
  return (query: LifecycleFixtureQuery): DispatchLifecycleRead => {
    const groups = new Map<string, DispatchLifecycleGroup>(),
      bySession = new Map<string, { readonly groupId: string; readonly dispatchId: string }>(),
      leases = new Map<string, DispatchTaskLease>();
    for (const event of events()) {
      if (!isDispatchLifecycleInput(event)) continue;
      const input = event as DispatchLifecycleInput,
        taskId = dispatchLifecycleTaskId(input),
        context = { taskLease: taskId === null ? null : (leases.get(taskId) ?? null) },
        address = dispatchLifecycleAddress(input, context);
      const groupIds =
        address === null
          ? []
          : address.by === "group"
            ? [address.attemptGroupId]
            : address.by === "session"
              ? [bySession.get(address.runtimeSessionId)?.groupId]
              : address.by === "task"
                ? [...groups.values()]
                    .filter(
                      (group) =>
                        group.phase !== "closed" &&
                        group.attempts.find(({ dispatchId }) => dispatchId === group.currentDispatchId)?.task
                          ?.taskId === address.taskId,
                    )
                    .map(({ attemptGroupId }) => attemptGroupId)
                : [...groups.values()]
                    .filter(
                      (group) =>
                        group.phase !== "closed" &&
                        address.executionIds.includes(
                          group.attempts.find(({ dispatchId }) => dispatchId === group.currentDispatchId)?.task
                            ?.executionId ?? "",
                        ),
                    )
                    .map(({ attemptGroupId }) => attemptGroupId);
      for (const id of groupIds) {
        const step = reduceDispatchLifecycle(id === undefined ? null : (groups.get(id) ?? null), input, context);
        if (step.kind !== "applied") continue;
        groups.set(step.group.attemptGroupId, step.group);
        for (const attempt of step.group.attempts)
          bySession.set(attempt.runtimeSessionId, {
            groupId: step.group.attemptGroupId,
            dispatchId: attempt.dispatchId,
          });
      }
      const lease = taskLeaseAfter(input);
      if (lease === null && taskId !== null) leases.delete(taskId);
      else if (lease && taskId !== null) leases.set(taskId, lease);
    }
    if (query.by === "active") {
      const active = [...groups.values()]
        .filter(
          (group) =>
            group.phase !== "closed" &&
            (query.instanceId === undefined || dispatchLifecycleView(group).attempt.instanceId === query.instanceId),
        )
        .sort((a, b) => (a.attemptGroupId < b.attemptGroupId ? -1 : 1))
        .filter((group) => query.cursor === undefined || group.attemptGroupId > query.cursor);
      const rows = active.slice(0, query.limit).map((group) => dispatchLifecycleView(group));
      return {
        status: "ready",
        watermark: 0,
        sourceRevision: 0,
        rows,
        nextCursor: active.length > query.limit ? (rows.at(-1)?.attemptGroupId ?? null) : null,
      };
    }
    const rows =
      query.by === "session"
        ? (() => {
            const address = bySession.get(query.runtimeSessionId),
              group = address === undefined ? undefined : groups.get(address.groupId);
            return address === undefined || group === undefined
              ? []
              : [dispatchLifecycleView(group, address.dispatchId)];
          })()
        : query.by === "dispatch" || query.by === "dispatch-batch"
          ? (() => {
              if (query.by === "dispatch" && query.dispatchIds.length > DISPATCH_LIFECYCLE_PAGE_LIMIT)
                throw new Error(`dispatch lifecycle point reads accept at most ${DISPATCH_LIFECYCLE_PAGE_LIMIT} ids`);
              return [...groups.values()].flatMap((group) =>
                group.attempts
                  .filter((attempt) => query.dispatchIds.includes(attempt.dispatchId))
                  .map((attempt) => dispatchLifecycleView(group, attempt.dispatchId)),
              );
            })()
          : query.by === "group"
            ? (() => {
                const group = groups.get(query.attemptGroupId);
                return group === undefined ? [] : [dispatchLifecycleView(group)];
              })()
            : [];
    return { status: "ready", watermark: 0, sourceRevision: 0, rows, nextCursor: null };
  };
}

let revision = 0;
/** A minimal accepted runtime event; the lifecycle fold reads only these fields. */
export function lifecycleEvent(
  type: "R" | "S" | "L" | "X" | "O",
  runtimeSessionId: string,
  options: {
    readonly instanceId: string;
    readonly source: AgentRuntimeEventV1["source"];
    readonly liveness?: "live" | "unknown";
    readonly dispatchId?: string;
    readonly attemptGroupId?: string;
    readonly taskId?: string;
    readonly executionId?: string;
    readonly role?: "implementer" | "reviewer";
    readonly cwd?: string;
  },
): AgentRuntimeEventV1 {
  revision += 1;
  const types = {
    R: "runtime_dispatch_requested",
    S: "runtime_session_started",
    L: "runtime_session_liveness_changed",
    X: "runtime_session_exited",
    O: "runtime_session_outcome_observed",
  } as const;
  return {
    schema: "agent-runtime-event/v1",
    eventId: `lifecycle-${revision}`,
    workspaceRevision: revision,
    opId: `lifecycle-op-${revision}`,
    type: types[type],
    actor: { principal: { personId: "owner" }, executor: null },
    source: options.source,
    occurredAt: "2026-11-08T00:00:00.000Z",
    payload: {
      runtimeSessionId,
      ...(type === "R"
        ? {
            dispatchId: options.dispatchId ?? `dispatch-${runtimeSessionId}`,
            instanceId: options.instanceId,
            kindId: "codex",
            ...(options.attemptGroupId === undefined ? {} : { attemptGroupId: options.attemptGroupId }),
            ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
            ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
            ...(options.role === undefined ? {} : { role: options.role }),
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          }
        : {}),
      ...(type === "S" ? { launchGeneration: 1 } : {}),
      ...(type === "L" ? { liveness: options.liveness ?? "live" } : {}),
      ...(type === "O" ? { outcome: "succeeded", exitCode: 0, resultRef: "artifact:none", result: null } : {}),
    },
  } as unknown as AgentRuntimeEventV1;
}
