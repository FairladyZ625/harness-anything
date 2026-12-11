import {
  attributeEntityActionCriterion,
  dispatchLifecycleSummary,
  type CanonicalSquadRun,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { writeSourceNodeId } from "@harness-anything/kernel/internal/domain/write-source.ts";
import {
  projectionRead,
  runAsyncProjectionRead,
  runProjectionRead,
  type AsyncProjection,
  type ProjectionReadPlan,
} from "./projection-read-plan.ts";
import {
  activePhase,
  compareRunSummaries,
  listQuery,
  matchesRunQuery,
  runInActivityWindow,
  squadReadError,
} from "./squad-run-list.ts";
import {
  isAvailableSquadRunDetail,
  type SquadRunReadResult,
  type SquadRunsListResult,
  type SquadRunSummaryDto,
  type SquadRunTurnStatus,
} from "./squad-run-types.ts";

type SquadCanonicalProjection = Pick<
  TaskProjectionQueries,
  | "readCut"
  | "read"
  | "readSquadRun"
  | "readSquadRuns"
  | "readRuntimeSession"
  | "readRuntimeDispatch"
  | "readRuntimeSessionEventsByType"
  | "readDispatchLifecycle"
>;
type SquadCanonicalPort = SquadCanonicalProjection & {
  readonly readResult: (ref: string) => string;
};
const readSquad = <Result>(
  step: (port: SquadCanonicalPort | AsyncProjection<SquadCanonicalPort>) => Result | Promise<Result>,
) => projectionRead<SquadCanonicalPort, Result>(step);

function squadCriterionError(code: string, message: string, actionId: string, criterionRef: string): Error {
  return attributeEntityActionCriterion(squadReadError(code, message), actionId, criterionRef, []);
}

function* squadStatePlan(id: string): ProjectionReadPlan<SquadCanonicalPort, CanonicalSquadRun> {
  if (!/^squad_[a-f0-9]{24}$/u.test(id))
    throw squadCriterionError("invalid_squad_run_id", "Use the canonical Squad run handle.", "status", "squad/run-id");
  const row = yield* readSquad((port) => port.readSquadRun(id));
  if (!row)
    throw squadCriterionError(
      "squad_run_not_found",
      `Squad run ${id} does not exist at this cut.`,
      "status",
      "squad/run-present",
    );
  return row.state as unknown as CanonicalSquadRun;
}

function* squadAttemptPlan(runtimeSessionId: string | null, includeResult = true) {
  const session = runtimeSessionId ? yield* readSquad((port) => port.readRuntimeSession(runtimeSessionId)) : null;
  const dispatch = runtimeSessionId ? yield* readSquad((port) => port.readRuntimeDispatch(runtimeSessionId)) : null;
  const events = runtimeSessionId
    ? yield* readSquad((port) =>
        port.readRuntimeSessionEventsByType(runtimeSessionId, ["runtime_session_outcome_observed"]),
      )
    : [];
  const outcome = events.findLast((row) => row.type === "runtime_session_outcome_observed");
  const metrics =
    outcome?.schema === "agent-runtime-event/v1" && outcome.type === "runtime_session_outcome_observed"
      ? outcome.payload.runtimeMetrics
      : null;
  const display = runtimeSessionId
    ? dispatchLifecycleSummary(
        yield* readSquad((port) => port.readDispatchLifecycle({ by: "session", runtimeSessionId })),
      ).displayStatus
    : null;
  const status: SquadRunTurnStatus | null = display === "blocked" ? "unknown" : display;
  const resultText =
    includeResult && session?.resultRef ? yield* readSquad((port) => port.readResult(session.resultRef!)) : null;
  return {
    status,
    startedAt: dispatch?.payload.startedAt ?? dispatch?.occurredAt ?? null,
    endedAt: session?.outcome ? session.lastObservedAt : null,
    tokenUsage: { input: metrics?.inputTokens ?? null, output: metrics?.outputTokens ?? null },
    toolCallCount: metrics?.toolCallCount ?? null,
    compacted: null,
    resultText,
  };
}

function* squadIdentityPlan(run: CanonicalSquadRun) {
  const subject = run.subject;
  if (subject.kind !== "task")
    return {
      executionId: null,
      iteration: null,
      currentIteration: null,
      runRevision: run.runRevision,
      acceptedRevision: run.acceptedRevision,
      acceptedAt: run.acceptedAt,
      owner: run.owner,
    };
  const snapshot = (yield* readSquad((port) => port.read(subject.taskId))).snapshot;
  return {
    executionId: subject.executionId,
    iteration: snapshot.executions.find((e) => e.executionId === subject.executionId)?.iteration ?? null,
    currentIteration: snapshot.task?.iteration ?? null,
    runRevision: run.runRevision,
    acceptedRevision: run.acceptedRevision,
    acceptedAt: run.acceptedAt,
    owner: run.owner,
  };
}

function* squadSummaryPlan(run: CanonicalSquadRun): ProjectionReadPlan<SquadCanonicalPort, SquadRunSummaryDto> {
  const identity = yield* squadIdentityPlan(run);
  let runningCount = 0;
  for (const entry of [...run.leaderTurns, ...run.workerAttempts]) {
    if (!entry.runtimeSessionId) continue;
    const lifecycle = yield* readSquad((port) =>
      port.readDispatchLifecycle({ by: "session", runtimeSessionId: entry.runtimeSessionId! }),
    );
    if (dispatchLifecycleSummary(lifecycle).displayStatus === "running") runningCount += 1;
  }
  return {
    ...identity,
    squadRunId: run.squadRunId,
    squadId: run.squadId,
    subject: run.subject,
    mission: run.mission,
    phase: run.phase,
    leaderTurnCount: run.leaderTurns.length,
    workerAttemptCount: run.workerAttempts.length,
    runningCount,
    latestActivityAt: run.acceptedAt,
  };
}

function* squadReadPlan(id: string): ProjectionReadPlan<SquadCanonicalPort, SquadRunReadResult> {
  const run = yield* squadStatePlan(id),
    cut = yield* readSquad((port) => port.readCut()),
    identity = yield* squadIdentityPlan(run),
    leaderTurns = [];
  for (const turn of run.leaderTurns) {
    leaderTurns.push({ ...turn, ...(yield* squadAttemptPlan(turn.runtimeSessionId)) });
  }
  const workerAttempts = [];
  for (const worker of run.workerAttempts) {
    const { resultText: _resultText, ...observed } = yield* squadAttemptPlan(worker.runtimeSessionId, false);
    workerAttempts.push({
      attemptId: worker.attemptId,
      workerId: worker.workerId,
      leaderTurnId: worker.leaderTurnId,
      dispatchId: worker.dispatchId,
      runtimeSessionId: worker.runtimeSessionId,
      rejection: worker.rejection,
      taskId: worker.taskId,
      executionId: worker.executionId,
      worktree:
        worker.branch !== null && worker.baseSha !== null ? { branch: worker.branch, baseSha: worker.baseSha } : null,
      ...observed,
    });
  }
  return {
    ok: true,
    ...cut,
    run: {
      ...identity,
      squadRunId: run.squadRunId,
      squadId: run.squadId,
      subject: run.subject,
      mission: run.mission,
      phase: run.phase,
      error: run.error,
      currentLeaderRuntimeSessionId: run.currentLeaderRuntimeSessionId,
      leaderTurns,
      workerAttempts,
    },
  };
}

function* squadListPlan(
  payload: Readonly<Record<string, unknown>>,
): ProjectionReadPlan<SquadCanonicalPort, SquadRunsListResult> {
  const { personId, nodeId, ...listPayload } = payload,
    query = listQuery(listPayload),
    rawRuns = (yield* readSquad((port) => port.readSquadRuns()))
      .map((row) => row.state as unknown as CanonicalSquadRun)
      .filter(
        ({ owner }) =>
          (personId === undefined || owner.personId === personId) &&
          (nodeId === undefined || writeSourceNodeId(owner.source) === nodeId),
      ),
    summaries: SquadRunSummaryDto[] = [];
  for (const run of rawRuns) summaries.push(yield* squadSummaryPlan(run));
  const rows = summaries
    .filter((run) => activePhase(run.phase) || query.since === null || runInActivityWindow(run, query.since))
    .filter((run) => matchesRunQuery(run, query.tokens))
    .sort(compareRunSummaries);
  return {
    ok: true,
    ...(yield* readSquad((port) => port.readCut())),
    runs: rows.slice(0, query.limit),
    totals: { runs: rows.length },
    truncated: rows.length > query.limit,
  };
}

function* squadStatusPlan(id: string): ProjectionReadPlan<SquadCanonicalPort, Record<string, unknown>> {
  const run = yield* squadStatePlan(id),
    detail = (yield* squadReadPlan(id)).run;
  return {
    ...detail,
    status: run.phase,
    runRevision: run.runRevision,
    ...(isAvailableSquadRunDetail(detail) ? { executionId: detail.executionId } : {}),
    subject: run.subject,
    ownerDispatchId: run.ownerDispatchId,
    owner: run.owner,
    acceptedAt: run.acceptedAt,
    acceptedRevision: run.acceptedRevision,
    workerCallbackCount: run.workerCallbackCount,
    pendingLeaderCallbackCount: run.pendingLeaderCallbackCount,
    ...(activePhase(run.phase) ? {} : { exitCode: run.phase === "converged" ? 0 : 1 }),
    summary: `squad-run ${run.squadId}: ${run.phase}${run.error === null ? "" : ` — ${run.error}`}`,
  };
}

/** Repository reads have no coordinator, dispatch stream, process or filesystem dependency. */
export function makeSquadCanonicalReader(input: {
  readonly projection: TaskProjectionQueries;
  readonly readResult: (ref: string) => string;
}) {
  const port: SquadCanonicalPort = {
    readCut: () => input.projection.readCut(),
    read: (taskId) => input.projection.read(taskId),
    readSquadRun: (id) => input.projection.readSquadRun(id),
    readSquadRuns: () => input.projection.readSquadRuns(),
    readRuntimeSession: (id) => input.projection.readRuntimeSession(id),
    readRuntimeDispatch: (id) => input.projection.readRuntimeDispatch(id),
    readRuntimeSessionEventsByType: (id, types) => input.projection.readRuntimeSessionEventsByType(id, types),
    readDispatchLifecycle: (query) => input.projection.readDispatchLifecycle(query),
    readResult: input.readResult,
  };
  return {
    read: (id: string): SquadRunReadResult => runProjectionRead(squadReadPlan(id), port),
    list: (payload: Readonly<Record<string, unknown>>): SquadRunsListResult =>
      runProjectionRead(squadListPlan(payload), port),
    status: (id: string): Record<string, unknown> => runProjectionRead(squadStatusPlan(id), port),
  };
}

export function makeAsyncSquadCanonicalReader(input: {
  readonly projection: AsyncProjection<SquadCanonicalProjection>;
  readonly readResult: (ref: string) => Promise<string>;
}) {
  const port: AsyncProjection<SquadCanonicalPort> = {
    readCut: () => input.projection.readCut(),
    read: (taskId) => input.projection.read(taskId),
    readSquadRun: (id) => input.projection.readSquadRun(id),
    readSquadRuns: () => input.projection.readSquadRuns(),
    readRuntimeSession: (id) => input.projection.readRuntimeSession(id),
    readRuntimeDispatch: (id) => input.projection.readRuntimeDispatch(id),
    readRuntimeSessionEventsByType: (id, types) => input.projection.readRuntimeSessionEventsByType(id, types),
    readDispatchLifecycle: (query) => input.projection.readDispatchLifecycle(query),
    readResult: input.readResult,
  };
  return {
    read: (id: string): Promise<SquadRunReadResult> => runAsyncProjectionRead(squadReadPlan(id), port),
    list: (payload: Readonly<Record<string, unknown>>): Promise<SquadRunsListResult> =>
      runAsyncProjectionRead(squadListPlan(payload), port),
    status: (id: string): Promise<Record<string, unknown>> => runAsyncProjectionRead(squadStatusPlan(id), port),
  };
}
