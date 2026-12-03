import type * as RuntimeStatus from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { RuntimeProviderUnreachable, TaskProjection } from "@harness-anything/kernel";
import { validateAgentRuntimeOverview, type AgentRuntimeOverviewResult } from "./agent-runtime-contract.ts";
import { repositoryReadData } from "./protocol/repository-read-frame.ts";
import { withEdgeReadModel } from "./fleet-edge-task-read.ts";
import { repositoryRuntimeReads } from "./repository-runtime-reads.ts";
import { readTaskRuntimeContext } from "./task-runtime-context-read.ts";
import { readEdgeViewBlob } from "./runtime-result-read.ts";
import { readTaskDispatches } from "./dispatch-read.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeSessionSelection } from "./runtime-spawn-types.ts";
import { taskDispatchesPayloadFromCell } from "@harness-anything/application/internal/queries/repo-cell-read-payloads.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";

const runtimeOverviewPageLimit = daemonProtocolFleetPolicy.defaultValue.fleet.overviewPageLimit;

export async function readFleetRuntimeSessionsPaged(readPage: (payload: JsonObject) => Promise<unknown>): Promise<
  readonly {
    readonly runtimeSessionId: string;
    readonly providerSessionId: string | null;
    readonly instanceId: string;
    readonly liveness: RuntimeStatus.RuntimeLiveness;
    readonly outcome: NonNullable<RuntimeStatus.RuntimeSession["outcome"]> | null;
    readonly providerUnreachable: RuntimeProviderUnreachable | null;
  }[]
> {
  const sessions: Array<{
    readonly runtimeSessionId: string;
    readonly providerSessionId: string | null;
    readonly instanceId: string;
    readonly liveness: RuntimeStatus.RuntimeLiveness;
    readonly outcome: NonNullable<RuntimeStatus.RuntimeSession["outcome"]> | null;
    readonly providerUnreachable: RuntimeProviderUnreachable | null;
  }> = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const result = await readPage({ limit: runtimeOverviewPageLimit, ...(cursor === null ? {} : { cursor }) });
    const issues = validateAgentRuntimeOverview(repositoryReadData(result));
    if (issues.length) throw cellCodedError("runtime_read_invalid", issues.join("; "));
    const overview = result as AgentRuntimeOverviewResult;
    if (!overview.page)
      throw cellCodedError("runtime_read_invalid", "A paged runtime overview omitted its page receipt.");
    sessions.push(
      ...overview.sessions.map(({ runtimeSessionId, providerSessionId, instanceId, liveness, activity }) => ({
        runtimeSessionId,
        providerSessionId,
        instanceId,
        liveness,
        outcome: activity.outcome,
        providerUnreachable: activity.providerUnreachable ?? null,
      })),
    );
    cursor = overview.page.nextCursor;
    if (cursor !== null && seen.has(cursor))
      throw cellCodedError("runtime_read_invalid", `Runtime overview repeated cursor ${cursor}.`);
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return sessions;
}

/**
 * The unsettled/point-read recovery input reads the replica projection by key or unsettled set.
 * Every selected field must survive: `providerUnreachable` is the center's persisted fault
 * classification, so dropping it here would make adoption silently clear a live fault.
 */
export function readEdgeRuntimeSessions(
  projection: Pick<TaskProjection, "readRuntimeSessions">,
  query?: import("@harness-anything/kernel").RuntimeSessionReadQuery,
): readonly RuntimeSessionSelection[] {
  return projection.readRuntimeSessions(query).map((session) => ({
    runtimeSessionId: session.runtimeSessionId,
    providerSessionId: session.providerSessionId,
    instanceId: session.instanceId,
    liveness: session.liveness,
    outcome: session.outcome,
    providerUnreachable: session.providerUnreachable ?? null,
  }));
}

export function createFleetEdgeRuntimeWorkQueue(onError: (error: unknown) => void) {
  let tail = Promise.resolve(),
    closed = false;
  const schedule = (work: () => void | Promise<void>): Promise<void> => {
    const scheduled = tail.then(() => {
      if (closed) return;
      return work();
    });
    tail = scheduled.then(
      () => undefined,
      (error: unknown) => onError(error),
    );
    return scheduled;
  };
  return {
    schedule,
    drain: () => tail,
    close: () => {
      closed = true;
    },
  };
}

export function readEdgeRuntimeRepository(
  input: {
    readonly viewRoot: string;
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
    readonly principalId: string | undefined;
  },
  method:
    | "repo.tasks.runtimeContext.read"
    | "repo.agentRuntime.overview"
    | "repo.agentRuntime.sessions.read"
    | "repo.task.dispatches",
  payload: JsonObject,
): JsonObject {
  return withEdgeReadModel({ ...input, includeEntries: false }, (projection, frame, view) => {
    const source = projection as TaskProjection;
    if (method === "repo.tasks.runtimeContext.read") {
      if (typeof payload.taskId !== "string" || !payload.taskId) throw new Error("Task context requires a task id");
      return {
        ...readTaskRuntimeContext(
          input.workspaceRoot,
          source,
          payload.taskId,
          typeof payload.excludeDispatchId === "string" ? payload.excludeDispatchId : null,
        ),
        ...frame,
      } as unknown as JsonObject;
    }
    if (method === "repo.task.dispatches") {
      return {
        ...readTaskDispatches({
          projection: source,
          rootDir: input.workspaceRoot,
          ...taskDispatchesPayloadFromCell({ cellCodedError, requiredCellText }, payload),
        }),
        ...frame,
      } as unknown as JsonObject;
    }
    const reads = repositoryRuntimeReads(
      source,
      {
        readContentBlob: (sha256) => readEdgeViewBlob(view, sha256),
      },
      undefined,
      input.workspaceRoot,
    );
    return {
      ...(method === "repo.agentRuntime.overview" ? reads.overview(payload) : reads.session(payload)),
      ...frame,
    } as unknown as JsonObject;
  });
}
