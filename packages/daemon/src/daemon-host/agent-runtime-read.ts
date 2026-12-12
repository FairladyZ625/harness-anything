import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  latestRuntimeActivityAt,
  publicRuntimeSession,
  publicRuntimeInstallation,
  runtimeSessionMissingOutcomeEvidence,
  dispatchLifecycleSummary,
  dispatchPermissionEvidence,
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  type AgentDefinitionSnapshot,
  type AgentRuntimeEventV1,
  type CanonicalEventStore,
  type RuntimeInstallation,
  type RuntimeSession,
  type TaskProjection,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import type { AgentRuntimeAttemptChainDto } from "./runtime-attempt-contract.ts";
import {
  agentRuntimeSessionGroupStatusWords,
  agentRuntimeUnattributedGroupKeys,
  coded,
  type AgentRuntimeEventsResult,
  type AgentRuntimeInstallationDto,
  type AgentRuntimeOverviewResult,
  type AgentRuntimeSessionDto,
  type AgentRuntimeSessionGroupMembersResult,
  type AgentRuntimeSessionGroupsResult,
  type AgentRuntimeSessionGroupStatus,
  type AgentRuntimeSessionResult,
  type AgentRuntimeUnattributedGroupKey,
} from "./agent-runtime-contract.ts";
import { redactAgentDefinitionSnapshot } from "./agent-runtime-snapshot.ts";
import {
  buildAgentRuntimeSessionGroups,
  latestDispatchStartedAt,
  latestEntityNames,
  runtimeTaskLabels,
  selectAgentRuntimeSessionGroupMembers,
} from "./agent-runtime-session-groups.ts";
import { runtimeKindForInstallation } from "../runtime-engine/runtime-inventory.ts";
import { isRuntimeKindId } from "../runtime-engine/runtime-inventory.ts";
import type { TaskDispatchRow } from "./protocol/daemon-protocol.contract.ts";
import { readRuntimeSessionContextOccupancy } from "./context-occupancy.ts";
import { readDispatchProgressInfo } from "./dispatch-stream.ts";
import {
  readHostProcessTable,
  summarizeDescendantProcesses,
  type HostProcessTableResult,
} from "../runtime-engine/runtime-process-summary.ts";
import { runtimeSessionSettlement } from "./runtime-settlement.ts";
import { candidateSample, resolveUniquePrefix } from "./unique-id-prefix.ts";
import { writeSourceNodeId } from "@harness-anything/kernel/internal/domain/write-source.ts";
import { readCollaboratorLiveFloor } from "@harness-anything/application/internal/queries/collaborator-reads.ts";

/** Attach is an interactive stream: both writer and query entry points consume processAlive.
 * Installation support is transport inventory, never an alternative process/lifecycle judgment. */
export function readRuntimeCanAttach(projection: TaskProjectionQueries, session: RuntimeSession): boolean {
  const read = projection.readDispatchLifecycle({ by: "session", runtimeSessionId: session.runtimeSessionId });
  return (
    read.status === "ready" &&
    read.rows.some(({ policy }) => policy.processAlive) &&
    Boolean(projection.readRuntimeInstallation(session.installationId)?.effectiveCapabilities.includes("attach"))
  );
}

export function makeAgentRuntimeReadModel(input: {
  readonly readDispatch?: (taskId: string, dispatchId: string) => { readonly runtimeSessionId: string } | null;
  readonly readDispatches?: (input: {
    readonly sessions: readonly RuntimeSession[];
    readonly events: readonly Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>[];
    readonly shallow?: boolean;
  }) => readonly TaskDispatchRow[];
  readonly readAttemptChain?: (runtimeSessionId: string) => AgentRuntimeAttemptChainDto | undefined;
  readonly projection: TaskProjection;
  readonly store: Pick<CanonicalEventStore, "readContentBlob">;
  /** Harness root holding dispatch streams; without it no session reports context occupancy. */
  readonly rootDir?: string;
  /** Explicit exact-count requests scan the remaining set; ordinary pages use P+1 lookahead. */
  readonly includeRemainingCount?: boolean;
  readonly now?: () => string;
  readonly readProcessTable?: () => HostProcessTableResult;
}) {
  const installationDto = (raw: RuntimeInstallation): AgentRuntimeInstallationDto => {
    const installation = publicRuntimeInstallation(raw);
    return {
      installationId: installation.installationId,
      kindId: isRuntimeKindId(installation.kindId) ? installation.kindId : runtimeKindForInstallation(raw).kindId,
      protocolFamily: installation.protocolFamily,
      version: installation.version,
      attachCapability: installation.effectiveCapabilities.includes("attach") ? "supported" : "unsupported",
      lastObservedAt: installation.lastObservedAt,
    };
  };
  // Detail-only reads opt into the expensive joins: the attempt chain and the context-fill
  // probe each cost their own read, and list reads repeat per member.
  const sessionDto = (
    session: RuntimeSession,
    installation: RuntimeInstallation | null | undefined,
    definition: { readonly snapshot: AgentDefinitionSnapshot | null; readonly persisted: boolean },
    detail: {
      readonly attemptChain?: boolean;
      readonly context?: boolean;
      readonly controlReceipts?: readonly import("./agent-runtime-contract.ts").AgentRuntimeControlReceiptDto[];
      readonly getProcessTable?: () => HostProcessTableResult;
    },
    dispatch: Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }> | null,
  ): AgentRuntimeSessionDto => {
    const observedSession = publicRuntimeSession(session),
      lifecycle = dispatchLifecycleSummary(
        input.projection.readDispatchLifecycle({ by: "session", runtimeSessionId: session.runtimeSessionId }),
      ),
      eventPermission = dispatchPermissionEvidence(dispatch?.payload),
      permissions = {
        effectivePermissionMode:
          lifecycle.effectivePermissionMode !== "unknown"
            ? lifecycle.effectivePermissionMode
            : eventPermission.effectivePermissionMode,
        requestedPermissionMode: lifecycle.requestedPermissionMode ?? eventPermission.requestedPermissionMode,
        permissionModeSource:
          lifecycle.permissionModeSource !== "unknown"
            ? lifecycle.permissionModeSource
            : eventPermission.permissionModeSource,
      },
      providerUnreachable = lifecycle.policy?.processAlive ? (session.providerUnreachable ?? null) : null,
      sessionEvents = input.projection.readRuntimeSessionEventsByType(session.runtimeSessionId, [
        "runtime_session_started",
        "runtime_session_outcome_observed",
      ]),
      startedEvent = sessionEvents.findLast((event) => event.type === "runtime_session_started"),
      outcome = sessionEvents.findLast(
        (event): event is Extract<AgentRuntimeEventV1, { type: "runtime_session_outcome_observed" }> =>
          event.type === "runtime_session_outcome_observed",
      ),
      controlReceipts = detail.controlReceipts ?? [],
      metrics = outcome?.payload.runtimeMetrics,
      occupancy =
        detail.context === true && input.rootDir !== undefined
          ? readRuntimeSessionContextOccupancy(input.projection, input.rootDir, session.runtimeSessionId)
          : null,
      attemptChain = detail.attemptChain === true ? input.readAttemptChain?.(session.runtimeSessionId) : undefined,
      progressInfo =
        input.rootDir !== undefined && dispatch !== null
          ? readDispatchProgressInfo(input.rootDir, dispatch.payload.dispatchId)
          : null,
      progressSummary =
        progressInfo && dispatch
          ? buildSessionProgressSummary({
              progressInfo,
              fallbackStartedAt: startedEvent?.occurredAt ?? dispatch.occurredAt ?? observedSession.lastObservedAt,
              settledAt:
                lifecycle.policy?.attemptSettled || observedSession.outcome !== null
                  ? (outcome?.occurredAt ?? observedSession.lastObservedAt)
                  : null,
              processAlive: lifecycle.policy?.processAlive === true,
              now: input.now,
              getProcessTable: detail.getProcessTable ?? (() => (input.readProcessTable ?? readHostProcessTable)()),
            })
          : undefined,
      installationError = installation
        ? null
        : {
            code: "runtime_installation_not_found" as const,
            hint: `Runtime installation ${session.installationId} was not found.`,
          };
    return {
      runtimeSessionId: session.runtimeSessionId,
      nodeId: writeSourceNodeId(startedEvent?.source) ?? writeSourceNodeId(dispatch?.source),
      providerSessionId: session.providerSessionId,
      instanceId: session.instanceId,
      installationId: session.installationId,
      kindId: installation
        ? runtimeKindForInstallation(installation).kindId
        : historicalRuntimeKindId(session, definition.snapshot),
      ...(installationError ? { installationState: "missing" as const, installationError } : {}),
      ...(metrics
        ? {
            metrics: {
              inputTokens: metrics.inputTokens,
              cacheReadTokens: metrics.cacheReadTokens,
              outputTokens: metrics.outputTokens,
              totalTokens: metrics.totalTokens,
              toolCallCount: metrics.toolCallCount,
              usageUnavailable: metrics.usageUnavailable,
              compacted: null,
            },
          }
        : {}),
      ...(occupancy ? { context: occupancy } : {}),
      definitionSnapshotRef: session.definitionSnapshotRef,
      definitionSnapshot: definition.snapshot,
      definitionSnapshotPersisted: definition.persisted,
      liveness: observedSession.liveness,
      lifecycle,
      // Previous-version display word; removed 2026-12-07. All current consumers use lifecycle.
      semanticState:
        lifecycle.displayStatus === "unknown" ||
        lifecycle.displayStatus === "blocked" ||
        lifecycle.displayStatus === "lost"
          ? "unavailable"
          : lifecycle.displayStatus,
      ...permissions,
      attachCapability: "unsupported",
      streamCursor: null,
      associations: session.taskBindings.map((binding) => {
        const lease = input.projection.currentLease(binding.taskId),
          actor = lease?.actor;
        return {
          taskId: binding.taskId,
          executionId: binding.executionId,
          holder: actor ? { personId: actor.principal.personId, executorId: actor.executor?.id ?? null } : null,
          lease: lease ? { phase: lease.phase, expiresAt: lease.expiresAt } : null,
        };
      }),
      ...(attemptChain ? { attemptChain } : {}),
      ...(controlReceipts.length > 0 ? { controlReceipts } : {}),
      ...(progressSummary ? { progressSummary } : {}),
      activity: {
        lastObservedAt:
          progressInfo && lifecycle.policy?.processAlive && !lifecycle.policy.attemptSettled
            ? latestRuntimeActivityAt([observedSession.lastObservedAt, progressInfo.lastObservedAt])
            : observedSession.lastObservedAt,
        outcome: observedSession.outcome,
        exitCode: observedSession.exitCode,
        resultRef: observedSession.resultRef,
        missingEvidence: runtimeSessionMissingOutcomeEvidence(observedSession),
        ...(observedSession.reasonCode ? { reasonCode: observedSession.reasonCode } : {}),
        ...(observedSession.cancelledBy ? { cancelledBy: observedSession.cancelledBy } : {}),
        ...(providerUnreachable === null ? {} : { providerUnreachable }),
      },
    };
  };
  const definitionFor = (
    dispatch: Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }> | null | undefined,
  ): { readonly snapshot: AgentDefinitionSnapshot | null; readonly persisted: boolean } => ({
    snapshot:
      dispatch?.payload.definitionSnapshot === undefined
        ? null
        : redactAgentDefinitionSnapshot(dispatch.payload.definitionSnapshot),
    persisted: dispatch !== null && dispatch !== undefined,
  });
  // Git-style short-id resolution for `ha runtime status <id>`: an exact id reads directly; a
  // unique prefix reads that session; ambiguity lists the candidates instead of guessing.
  const readRuntimeSessionById = (runtimeSessionId: string | null): RuntimeSession | null => {
    if (runtimeSessionId === null) return null;
    const exact = input.projection.readRuntimeSession(runtimeSessionId);
    if (exact !== null) return exact;
    // CLI status accepts the dispatch id printed by `ha task dispatches` as well. A full id is an
    // indexed lookup; only a genuine short-id prefix scans that prefix's bounded id range.
    if (runtimeSessionId.startsWith("dispatch")) {
      const exactDispatch = input.projection.readRuntimeDispatchById(runtimeSessionId)?.event;
      if (exactDispatch) return input.projection.readRuntimeSession(exactDispatch.payload.runtimeSessionId);
      const rows = input.projection.readRuntimeDispatchByDispatchIdPrefix(runtimeSessionId, 100),
        match = resolveUniquePrefix(
          runtimeSessionId,
          rows.map(({ event }) => event.payload.dispatchId),
        );
      if (match.matched) {
        const dispatch = rows.find(({ event }) => event.payload.dispatchId === match.id)!.event;
        return input.projection.readRuntimeSession(dispatch.payload.runtimeSessionId);
      }
      if (match.candidates.length > 1)
        throw coded(
          "runtime_session_ambiguous_id",
          `Dispatch id ${runtimeSessionId} is ambiguous (${candidateSample(match.candidates)}). Use a longer prefix or the full id.`,
        );
    }
    // Primary-key order makes every prefix match adjacent to the prefix, so one keyset page is
    // enough to tell a unique short id from an ambiguous one. The page limit bounds the read;
    // the full session history is never materialized for a status lookup.
    const candidates = input.projection
      .readRuntimeSessionPage({ limit: 8, afterRuntimeSessionId: runtimeSessionId })
      .rows.map(({ runtimeSessionId: candidate }) => candidate)
      .filter((candidate) => candidate.startsWith(runtimeSessionId));
    if (candidates.length === 1) return input.projection.readRuntimeSession(candidates[0]!);
    if (candidates.length > 1)
      throw coded(
        "runtime_session_ambiguous_id",
        `Runtime session id ${runtimeSessionId} is a prefix of at least ${String(candidates.length)} sessions ` +
          `(${candidateSample(candidates)}). Use a longer prefix or the full id.`,
      );
    return null;
  };
  return {
    overview: (payload: Readonly<Record<string, unknown>>): AgentRuntimeOverviewResult => {
      const query = overviewQuery(payload),
        active =
          query.scope === null && query.limit === null && query.taskId === null
            ? activeLifecycleSessions(input.projection)
            : null,
        cut = active ?? input.projection.readCut();
      const paged =
        query.limit === null
          ? null
          : input.projection.readRuntimeSessionPage({
              ...(query.taskId === null ? {} : { taskId: query.taskId }),
              limit: query.limit,
              includeRemainingCount: input.includeRemainingCount === true,
              ...(query.afterRuntimeSessionId === null ? {} : { afterRuntimeSessionId: query.afterRuntimeSessionId }),
            });
      const sessions =
        paged?.rows ??
        (query.scope !== null
          ? readCollaboratorLiveFloor(input.projection, query.scope).map(({ session }) => session)
          : query.taskId
            ? input.projection.readRuntimeSessionsForTask(query.taskId)
            : // The unscoped, unpaged overview is the `ha runtime status` default: list what is
              // still running, not every session ever. Scoped reads keep full task history;
              // explicit paging stays the deliberate history lane.
              active!.sessions);
      const installationIds = new Set(sessions.map(({ installationId }) => installationId));
      const installations = input.projection.readRuntimeInstallations();
      const installationsById = new Map(
        installations.map((installation) => [installation.installationId, installation]),
      );
      // One indexed lookup per returned session, never a walk over every dispatch ever recorded:
      // the full-history read parsed the whole set on every overview request (F-28FB7113).
      const dispatchEventFor = (session: RuntimeSession) =>
        input.projection.readRuntimeDispatch(session.runtimeSessionId, session.definitionSnapshotRef);
      const getProcessTable = onceProcessTable(input.readProcessTable ?? readHostProcessTable);
      return {
        ok: true,
        status: cut.status,
        installations: installations
          .filter((installation) => !query.taskId || installationIds.has(installation.installationId))
          .map(installationDto),
        instances: [],
        sessions: sessions.map((session) => {
          const dispatch = dispatchEventFor(session) ?? null;
          return sessionDto(
            session,
            installationsById.get(session.installationId),
            definitionFor(dispatch),
            { getProcessTable },
            dispatch,
          );
        }),
        ...(paged === null
          ? {}
          : {
              page: {
                limit: query.limit!,
                cursor: query.cursor,
                nextCursor:
                  paged.nextRuntimeSessionId === null ? null : runtimeSessionCursor(paged.nextRuntimeSessionId),
                remainingCount: paged.remainingCount,
              },
            }),
        watermark: cut.watermark,
        sourceRevision: cut.sourceRevision,
      };
    },
    sessionGroups: (payload: Readonly<Record<string, unknown>>): AgentRuntimeSessionGroupsResult => {
      const query = sessionGroupsQuery(payload),
        inputs = readSessionGroupInputs(query.since, query.unsettledOnly);
      return buildAgentRuntimeSessionGroups({
        ...inputs,
        query,
      });
    },
    sessionGroupMembers: (payload: Readonly<Record<string, unknown>>): AgentRuntimeSessionGroupMembersResult => {
      const query = sessionGroupMembersQuery(payload),
        inputs = readSessionGroupInputs(query.since, false),
        selected = selectAgentRuntimeSessionGroupMembers({
          ...inputs,
          query,
          groupKey: query.groupKey,
        }),
        installations = input.projection.readRuntimeInstallations(),
        installationsById = new Map(installations.map((installation) => [installation.installationId, installation])),
        dispatchEventFor = (session: RuntimeSession) =>
          inputs.dispatchEvents.findLast(
            (event) =>
              event.payload.runtimeSessionId === session.runtimeSessionId &&
              event.payload.definitionSnapshotRef === session.definitionSnapshotRef,
          ) ??
          inputs.dispatchEvents.findLast((event) => event.payload.runtimeSessionId === session.runtimeSessionId) ??
          input.projection.readRuntimeDispatch?.(session.runtimeSessionId, session.definitionSnapshotRef) ??
          null;
      const getProcessTable = onceProcessTable(input.readProcessTable ?? readHostProcessTable);
      return {
        ok: true,
        status: inputs.cut.status,
        groupKey: query.groupKey,
        groupBy: query.groupBy,
        dispatches: selected.dispatches,
        sessions: selected.sessions.map((session) => {
          const dispatch = dispatchEventFor(session);
          return sessionDto(
            session,
            installationsById.get(session.installationId),
            definitionFor(dispatch),
            { getProcessTable },
            dispatch,
          );
        }),
        watermark: inputs.cut.watermark,
        sourceRevision: inputs.cut.sourceRevision,
      };
    },
    session: (payload: Readonly<Record<string, unknown>>): AgentRuntimeSessionResult => {
      const cut = input.projection.readCut(),
        target = runtimeSessionTarget(payload),
        runtimeSessionIdValue =
          target.runtimeSessionId ?? input.readDispatch?.(target.taskId!, target.dispatchId!)?.runtimeSessionId ?? null;
      const session = readRuntimeSessionById(runtimeSessionIdValue);
      if (!session)
        throw coded(
          "runtime_session_not_found",
          target.runtimeSessionId === null
            ? `Runtime dispatch ${target.dispatchId} for task ${target.taskId} has no projected session.`
            : `Runtime session ${runtimeSessionIdValue} was not found.`,
        );
      const dispatch = input.projection.readRuntimeDispatch(session.runtimeSessionId, session.definitionSnapshotRef),
        receiptsRead = readSessionControlReceipts(input.projection, session.runtimeSessionId, target),
        dto = sessionDto(
          session,
          input.projection.readRuntimeInstallation(session.installationId),
          definitionFor(dispatch),
          {
            attemptChain: true,
            context: true,
            getProcessTable: onceProcessTable(input.readProcessTable ?? readHostProcessTable),
            ...(receiptsRead ? { controlReceipts: receiptsRead.receipts } : {}),
          },
          dispatch,
        ),
        result = resultFor(session);
      return {
        ok: true,
        status: cut.status,
        session: dto,
        result,
        settlement: runtimeSessionSettlement(
          input.projection.readDispatchLifecycle({ by: "session", runtimeSessionId: session.runtimeSessionId }),
          dto,
          result?.text ?? null,
        ),
        ...(receiptsRead ? { controlReceiptsPage: receiptsRead.page } : {}),
        watermark: cut.watermark,
        sourceRevision: cut.sourceRevision,
      };
    },
    events: (payload: Readonly<Record<string, unknown>>): AgentRuntimeEventsResult => {
      const runtimeSessionIdValue = requiredRuntimeReadField(payload, "runtimeSessionId"),
        after = lifecycleCursor(requiredRuntimeReadField(payload, "afterCursor")),
        source = input.projection.readCut().watermark;
      if (after > source)
        throw coded("invalid_cursor", `Lifecycle cursor lifecycle:${after} is ahead of lifecycle:${source}.`);
      const matching = input.projection.readRuntimeSessionEvents(runtimeSessionIdValue, after, 65),
        selected = matching.slice(0, 64),
        done = selected.length === matching.length,
        end = done ? source : selected.at(-1)!.workspaceRevision;
      return {
        ok: true,
        runtimeSessionId: runtimeSessionIdValue,
        events: selected.map((event) => ({
          cursor: `lifecycle:${event.workspaceRevision}`,
          runtimeSessionId: runtimeSessionIdValue,
          type: event.type,
          occurredAt: event.occurredAt,
        })),
        cursor: `lifecycle:${end}`,
        sourceCursor: `lifecycle:${source}`,
        done,
      };
    },
  };
  function readSessionGroupInputs(since: string, unsettledOnly: boolean) {
    const active = unsettledOnly ? activeLifecycleSessions(input.projection) : null,
      cut = active ?? input.projection.readCut();
    const sessions =
        active?.sessions ??
        input.projection
          // The home aggregate asks for the current in-flight set: PG serves it from a
          // write-maintained current-set table so settled history (and its dead index entries)
          // never enters the read.
          .readRuntimeSessions({
            activitySince: since,
          }),
      // In-flight aggregation reads one newest dispatch per live session, never the session's
      // dispatch history. The full page (not unsettledOnly) still reads the history it renders.
      windowedDispatchEvents = unsettledOnly
        ? sessions.flatMap((session) => {
            const latest = input.projection.readLatestRuntimeDispatchBySession(session.runtimeSessionId);
            return latest === null ? [] : [latest];
          })
        : sessions.flatMap((session) => input.projection.readRuntimeDispatchEventsBySession(session.runtimeSessionId)),
      dispatchStartedAt = latestDispatchStartedAt(windowedDispatchEvents),
      // The in-flight aggregation needs the same grouping fields (reviewTarget, agent/squad)
      // as the full page; a shallow row keeps those bounded and drops the task-snapshot,
      // document and delivered/blocked derivations that made this read follow history.
      dispatches =
        input.readDispatches?.({
          sessions,
          events: windowedDispatchEvents,
          ...(unsettledOnly ? { shallow: true } : {}),
        }) ?? [],
      taskIds = [
        ...new Set([
          ...sessions.flatMap((session) => session.taskBindings.map(({ taskId }) => taskId)),
          ...dispatches.flatMap((dispatch) => (dispatch.taskId ? [dispatch.taskId] : [])),
        ]),
      ],
      taskLabels = runtimeTaskLabels(input.projection, taskIds),
      // One entity listing per kind, not one getEntity per member: each getEntity opened its
      // own withDatabase, so a 400-member read paid 400 SQLite opens for two small tables.
      entityNames = new Map<string, ReadonlyMap<string, string>>();
    const entityLabel = (kind: "agent" | "squad", id: string): string | null => {
      if (cut.status !== "ready") return null;
      let names = entityNames.get(kind);
      if (names === undefined) {
        names = latestEntityNames(input.projection.listEntities(kind));
        entityNames.set(kind, names);
      }
      return names.get(id) ?? null;
    };
    return {
      sessions,
      dispatches,
      dispatchEvents: windowedDispatchEvents,
      dispatchStartedAt,
      taskLabels,
      entityLabel,
      cut,
    };
  }
  function resultFor(session: RuntimeSession): AgentRuntimeSessionResult["result"] {
    if (session.resultRef === null) return null;
    const match = /^artifact:runtime-result\/sha256\/([0-9a-f]{64})$/u.exec(session.resultRef);
    if (!match) throw coded("runtime_result_ref_invalid", `Runtime result reference ${session.resultRef} is invalid.`);
    const bytes = input.store.readContentBlob(match[1]!);
    if (!bytes) throw coded("content_not_ready", `Runtime result ${session.resultRef} is unavailable.`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw coded("runtime_result_invalid", `Runtime result ${session.resultRef} is not UTF-8 text.`);
    }
    return { ref: session.resultRef, text };
  }
}

function onceProcessTable(readTable: () => HostProcessTableResult): () => HostProcessTableResult {
  let cached: HostProcessTableResult | undefined;
  return () => {
    if (cached === undefined) cached = readTable();
    return cached;
  };
}

function buildSessionProgressSummary(input: {
  readonly progressInfo: NonNullable<ReturnType<typeof readDispatchProgressInfo>>;
  readonly fallbackStartedAt: string;
  readonly settledAt: string | null;
  readonly processAlive: boolean;
  readonly now?: () => string;
  readonly getProcessTable: () => HostProcessTableResult;
}): import("./agent-runtime-contract.ts").AgentRuntimeSessionProgressSummaryDto | undefined {
  const { progressInfo } = input;
  const parsedNow = input.now ? Date.parse(input.now()) : Date.now(),
    nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now(),
    startedMs = Date.parse(progressInfo.startedAt),
    effectiveStartedMs = Number.isFinite(startedMs) ? startedMs : Date.parse(input.fallbackStartedAt),
    settledMs = input.settledAt !== null ? Date.parse(input.settledAt) : Number.NaN,
    endMs = Number.isFinite(settledMs) && settledMs >= effectiveStartedMs ? settledMs : nowMs,
    elapsedSec = Number.isFinite(effectiveStartedMs) ? Math.max(0, Math.floor((endMs - effectiveStartedMs) / 1000)) : 0,
    wsMs =
      progressInfo.lastWorkspaceActivityAt !== null ? Date.parse(progressInfo.lastWorkspaceActivityAt) : Number.NaN,
    sinceLastWorktreeChangeSec = Number.isFinite(wsMs) ? Math.max(0, Math.floor((nowMs - wsMs) / 1000)) : null,
    activeChildProcesses =
      input.processAlive && progressInfo.process !== null
        ? summarizeDescendantProcesses(progressInfo.process.pid, input.getProcessTable())
        : { available: true, processes: [] };
  return {
    elapsedSec,
    sinceLastWorktreeChangeSec,
    recentCommands: progressInfo.recentCommands,
    suspectedPollingLoop: progressInfo.suspectedPollingLoop,
    activeChildProcesses,
  };
}

function historicalRuntimeKindId(
  session: RuntimeSession,
  definition: AgentDefinitionSnapshot | null,
): AgentRuntimeSessionDto["kindId"] {
  const kindId = definition?.kindId ?? session.kindId;
  if (isRuntimeKindId(kindId)) return kindId;
  throw coded("invalid_result", `Runtime session ${session.runtimeSessionId} has an unsupported runtime kind.`);
}

function sessionGroupsQuery(payload: Readonly<Record<string, unknown>>): {
  readonly groupBy: "task" | "squad" | "agent" | "day";
  readonly since: string;
  readonly tokens: readonly string[];
  readonly agentId: string | null;
  readonly squadId: string | null;
  readonly personId: string | null;
  readonly nodeId: string | null;
  readonly status: readonly AgentRuntimeSessionGroupStatus[];
  readonly sessionIds: readonly string[];
  /** Read only sessions whose canonical outcome is still unset; aggregate "in flight" readers. */
  readonly unsettledOnly: boolean;
  readonly limit: number;
} {
  const keys = Object.keys(payload),
    groupBy = payload.groupBy,
    since = payload.since,
    query = payload.query,
    agentId = payload.agentId,
    squadId = payload.squadId,
    personId = payload.personId,
    nodeId = payload.nodeId,
    status = payload.status,
    sessionIds = payload.sessionIds,
    unsettledOnly = payload.unsettledOnly,
    limit = payload.limit;
  if (
    keys.some(
      (key) =>
        ![
          "groupBy",
          "since",
          "query",
          "agentId",
          "squadId",
          "personId",
          "nodeId",
          "status",
          "sessionIds",
          "unsettledOnly",
          "limit",
        ].includes(key),
    ) ||
    (groupBy !== undefined && !["task", "squad", "agent", "day"].includes(String(groupBy))) ||
    (since !== undefined && (typeof since !== "string" || !Number.isFinite(Date.parse(since)))) ||
    (query !== undefined && typeof query !== "string") ||
    (agentId !== undefined && (typeof agentId !== "string" || !agentId)) ||
    (squadId !== undefined && (typeof squadId !== "string" || !squadId)) ||
    (personId !== undefined && (typeof personId !== "string" || !personId)) ||
    (nodeId !== undefined && (typeof nodeId !== "string" || !nodeId)) ||
    (status !== undefined && !isSessionGroupStatusSelection(status)) ||
    (sessionIds !== undefined &&
      (!Array.isArray(sessionIds) || sessionIds.some((id) => typeof id !== "string" || !id))) ||
    (unsettledOnly !== undefined && typeof unsettledOnly !== "boolean") ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 1_000))
  )
    throw coded(
      "invalid_request",
      "Agent runtime session groups accept groupBy, ISO since, text query, exact agent/squad/person/node ids, " +
        "unsettledOnly, status among " +
        `${agentRuntimeSessionGroupStatusWords.join(", ")}, and limit 1..1000.`,
    );
  return {
    groupBy: groupBy === "squad" || groupBy === "agent" || groupBy === "day" ? groupBy : "task",
    since: typeof since === "string" ? new Date(since).toISOString() : "1970-01-01T00:00:00.000Z",
    tokens: typeof query === "string" ? query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean) : [],
    agentId: typeof agentId === "string" ? agentId : null,
    squadId: typeof squadId === "string" ? squadId : null,
    personId: typeof personId === "string" ? personId : null,
    nodeId: typeof nodeId === "string" ? nodeId : null,
    status: status === undefined ? [] : (status as readonly AgentRuntimeSessionGroupStatus[]),
    sessionIds: sessionIds === undefined ? [] : [...new Set(sessionIds as readonly string[])],
    unsettledOnly: unsettledOnly === true,
    limit: typeof limit === "number" ? limit : 200,
  };
}

function sessionGroupMembersQuery(payload: Readonly<Record<string, unknown>>) {
  const { groupKey, ...rest } = payload,
    validKeys: readonly string[] = Object.values(agentRuntimeUnattributedGroupKeys);
  if (typeof groupKey !== "string" || !validKeys.includes(groupKey))
    throw coded(
      "invalid_request",
      `Agent runtime session group members require groupKey among ${validKeys.join(", ")}.`,
    );
  const resolvedGroupKey = groupKey as AgentRuntimeUnattributedGroupKey;
  const parsed = sessionGroupsQuery({
    ...rest,
    ...(rest.groupBy === undefined && resolvedGroupKey === agentRuntimeUnattributedGroupKeys.noSquad
      ? { groupBy: "squad" }
      : {}),
  });
  return { ...parsed, groupKey: resolvedGroupKey };
}

/**
 * A status selection is a non-empty array of the group status words. An empty array is rejected
 * rather than read as "no filter": the caller that sends one meant to narrow and would otherwise
 * be handed every session back without being told why.
 */
function isSessionGroupStatusSelection(value: unknown): boolean {
  const words: readonly string[] = agentRuntimeSessionGroupStatusWords;
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((entry) => typeof entry === "string" && words.includes(entry));
}

function overviewQuery(payload: Readonly<Record<string, unknown>>): {
  readonly taskId: string | null;
  readonly limit: number | null;
  readonly cursor: string | null;
  readonly afterRuntimeSessionId: string | null;
  readonly scope: Parameters<typeof readCollaboratorLiveFloor>[1] | null;
} {
  const hasScope = payload.scopePersonId !== undefined || payload.filterNodeId !== undefined;
  const hasPage = payload.limit !== undefined;
  const validWidth =
    !hasPage ||
    (typeof payload.limit === "number" &&
      validateStorageReadWindow(payload.limit, storageReadPolicy.defaultValue.pageSizes.sessions));
  if (
    (hasScope &&
      (payload.taskId !== undefined ||
        hasPage ||
        [payload.scopePersonId, payload.filterNodeId].some(
          (field) => field !== undefined && (typeof field !== "string" || !field.trim()),
        ))) ||
    (payload.taskId !== undefined && (typeof payload.taskId !== "string" || !payload.taskId)) ||
    !validWidth ||
    (payload.cursor !== undefined && (!hasPage || typeof payload.cursor !== "string" || !payload.cursor))
  ) {
    throw coded(
      "invalid_request",
      "Agent runtime overview accepts optional taskId and a limit/cursor page of at most 64 sessions.",
    );
  }
  const cursor = typeof payload.cursor === "string" ? payload.cursor : null;
  return {
    taskId: typeof payload.taskId === "string" ? payload.taskId : null,
    limit: typeof payload.limit === "number" ? payload.limit : null,
    cursor,
    afterRuntimeSessionId: cursor === null ? null : runtimeSessionIdFromCursor(cursor),
    scope: hasScope
      ? {
          ...(typeof payload.scopePersonId === "string" ? { scopePersonId: payload.scopePersonId } : {}),
          ...(typeof payload.filterNodeId === "string" ? { filterNodeId: payload.filterNodeId } : {}),
        }
      : null,
  };
}
function runtimeSessionCursor(runtimeSessionId: string): string {
  return `runtime-session:${encodeURIComponent(runtimeSessionId)}`;
}
function runtimeSessionIdFromCursor(cursor: string): string {
  const match = /^runtime-session:(.+)$/u.exec(cursor);
  if (!match) throw coded("invalid_cursor", `Invalid runtime session cursor: ${cursor}.`);
  try {
    const runtimeSessionId = decodeURIComponent(match[1]!);
    if (!runtimeSessionId) throw new Error("empty");
    return runtimeSessionId;
  } catch {
    throw coded("invalid_cursor", `Invalid runtime session cursor: ${cursor}.`);
  }
}
function requiredRuntimeReadField(payload: Readonly<Record<string, unknown>>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || !value) throw coded("invalid_request", `Agent runtime ${field} is required.`);
  return value;
}
const CONTROL_RECEIPTS_DEFAULT_LIMIT = 500;
const CONTROL_RECEIPTS_MAX_LIMIT = 500;

function readSessionControlReceipts(
  projection: TaskProjection,
  runtimeSessionId: string,
  target: ReturnType<typeof runtimeSessionTarget>,
): {
  readonly receipts: readonly import("./agent-runtime-contract.ts").AgentRuntimeControlReceiptDto[];
  readonly page: import("./agent-runtime-contract.ts").AgentRuntimeControlReceiptsPageDto;
} | null {
  const requested =
    target.includeControlReceipts ||
    target.controlReceiptRequestOpId !== null ||
    target.controlReceiptsCursor !== null ||
    target.controlReceiptsLimit !== null;
  if (!requested) return null;
  const types = ["runtime_session_provider_bound", "runtime_session_liveness_changed"] as const;
  if (target.controlReceiptRequestOpId !== null) {
    const events = projection.readRuntimeSessionEventsByType(runtimeSessionId, types, {
      filter: "control_receipt",
      requestOpId: target.controlReceiptRequestOpId,
      limit: 1,
    });
    return {
      receipts: mapControlReceiptEvents(events),
      page: { cursor: null, nextCursor: null, hasMore: false },
    };
  }
  const limit = target.controlReceiptsLimit ?? CONTROL_RECEIPTS_DEFAULT_LIMIT,
    maxRevision = projection.readCut().watermark,
    query = {
      filter: "control_receipt",
      ...(target.controlReceiptsAfterRevision === null ? {} : { afterRevision: target.controlReceiptsAfterRevision }),
      maxRevision,
      limit,
    } as const,
    pageEvents = projection.readRuntimeSessionEventsByType(runtimeSessionId, types, query),
    last = pageEvents.at(-1),
    hasMore =
      last !== undefined &&
      projection.readRuntimeSessionEventsByType(runtimeSessionId, types, {
        filter: "control_receipt",
        afterRevision: last.workspaceRevision,
        maxRevision,
        limit: 1,
      }).length > 0;
  return {
    receipts: mapControlReceiptEvents(pageEvents),
    page: {
      cursor: target.controlReceiptsCursor,
      nextCursor: hasMore && last !== undefined ? `receipt:${last.workspaceRevision}` : null,
      hasMore,
    },
  };
}

function mapControlReceiptEvents(
  events: readonly AgentRuntimeEventV1[],
): readonly import("./agent-runtime-contract.ts").AgentRuntimeControlReceiptDto[] {
  return events.flatMap((event) =>
    (event.type === "runtime_session_liveness_changed" || event.type === "runtime_session_provider_bound") &&
    event.payload.controlReceipt
      ? [{ ...event.payload.controlReceipt, occurredAt: event.occurredAt }]
      : [],
  );
}

function receiptCursor(value: string): number {
  const match = /^receipt:(\d+)$/u.exec(value),
    revision = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(revision)) throw coded("invalid_cursor", `Invalid control receipt cursor: ${value}.`);
  return revision;
}

function runtimeSessionTarget(payload: Readonly<Record<string, unknown>>): {
  readonly runtimeSessionId: string | null;
  readonly taskId: string | null;
  readonly dispatchId: string | null;
  readonly includeControlReceipts: boolean;
  readonly controlReceiptRequestOpId: string | null;
  readonly controlReceiptsCursor: string | null;
  readonly controlReceiptsAfterRevision: number | null;
  readonly controlReceiptsLimit: number | null;
} {
  const keys = Object.keys(payload);
  if (
    keys.some(
      (key) =>
        ![
          "runtimeSessionId",
          "taskId",
          "dispatchId",
          "includeControlReceipts",
          "controlReceiptRequestOpId",
          "controlReceiptsCursor",
          "controlReceiptsLimit",
        ].includes(key),
    )
  )
    throw coded("invalid_request", "Agent runtime session reads accept runtimeSessionId or taskId plus dispatchId.");
  const runtimeSessionId = payload.runtimeSessionId,
    taskId = payload.taskId,
    dispatchId = payload.dispatchId,
    includeControlReceipts = payload.includeControlReceipts,
    controlReceiptRequestOpId = payload.controlReceiptRequestOpId,
    controlReceiptsCursor = payload.controlReceiptsCursor,
    controlReceiptsLimit = payload.controlReceiptsLimit;
  if (runtimeSessionId !== undefined && (typeof runtimeSessionId !== "string" || !runtimeSessionId))
    throw coded("invalid_request", "Agent runtime runtimeSessionId must be non-empty when supplied.");
  if (taskId !== undefined && (typeof taskId !== "string" || !taskId))
    throw coded("invalid_request", "Agent runtime taskId must be non-empty when supplied.");
  if (dispatchId !== undefined && (typeof dispatchId !== "string" || !dispatchId))
    throw coded("invalid_request", "Agent runtime dispatchId must be non-empty when supplied.");
  if (includeControlReceipts !== undefined && typeof includeControlReceipts !== "boolean")
    throw coded("invalid_request", "Agent runtime includeControlReceipts must be a boolean when supplied.");
  if (
    controlReceiptRequestOpId !== undefined &&
    (typeof controlReceiptRequestOpId !== "string" || !controlReceiptRequestOpId.trim())
  )
    throw coded("invalid_request", "Agent runtime controlReceiptRequestOpId must be non-empty when supplied.");
  if (controlReceiptsCursor !== undefined && (typeof controlReceiptsCursor !== "string" || !controlReceiptsCursor))
    throw coded("invalid_request", "Agent runtime controlReceiptsCursor must be a non-empty string when supplied.");
  if (
    controlReceiptsLimit !== undefined &&
    (!Number.isSafeInteger(controlReceiptsLimit) ||
      Number(controlReceiptsLimit) < 1 ||
      Number(controlReceiptsLimit) > CONTROL_RECEIPTS_MAX_LIMIT)
  )
    throw coded(
      "invalid_request",
      `Agent runtime controlReceiptsLimit must be an integer between 1 and ${CONTROL_RECEIPTS_MAX_LIMIT}.`,
    );
  if (
    controlReceiptRequestOpId !== undefined &&
    (controlReceiptsCursor !== undefined || controlReceiptsLimit !== undefined)
  )
    throw coded(
      "invalid_request",
      "Agent runtime controlReceiptRequestOpId cannot be combined with controlReceiptsCursor or controlReceiptsLimit.",
    );
  if (runtimeSessionId === undefined && (taskId === undefined || dispatchId === undefined))
    throw coded("invalid_request", "Agent runtime session reads require runtimeSessionId or taskId plus dispatchId.");
  if (runtimeSessionId !== undefined && (taskId !== undefined || dispatchId !== undefined))
    throw coded(
      "invalid_request",
      "Agent runtime session reads cannot mix runtimeSessionId with taskId or dispatchId.",
    );
  const cursor = typeof controlReceiptsCursor === "string" ? controlReceiptsCursor : null;
  return {
    runtimeSessionId: typeof runtimeSessionId === "string" ? runtimeSessionId : null,
    taskId: typeof taskId === "string" ? taskId : null,
    dispatchId: typeof dispatchId === "string" ? dispatchId : null,
    includeControlReceipts: includeControlReceipts === true,
    controlReceiptRequestOpId: typeof controlReceiptRequestOpId === "string" ? controlReceiptRequestOpId.trim() : null,
    controlReceiptsCursor: cursor,
    controlReceiptsAfterRevision: cursor === null ? null : receiptCursor(cursor),
    controlReceiptsLimit: typeof controlReceiptsLimit === "number" ? controlReceiptsLimit : null,
  };
}
function lifecycleCursor(value: string): number {
  const match = /^lifecycle:(\d+)$/u.exec(value),
    revision = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(revision)) throw coded("invalid_cursor", `Invalid lifecycle cursor: ${value}.`);
  return revision;
}

/** Active groups are an indexed current set, including backoff and ruling waits. */
function activeLifecycleSessions(projection: TaskProjection) {
  const sessions: RuntimeSession[] = [];
  let cursor: string | undefined;
  for (;;) {
    const read = projection.readDispatchLifecycle({
      by: "active",
      limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (read.status === "pending") return { ...read, sessions: [] };
    for (const row of read.rows) {
      const session = projection.readRuntimeSession(row.attempt.runtimeSessionId);
      if (session !== null) sessions.push(session);
    }
    if (read.nextCursor === null)
      return { status: read.status, watermark: read.watermark, sourceRevision: read.sourceRevision, sessions };
    if (cursor !== undefined && read.nextCursor <= cursor)
      throw coded("invalid_cursor", "Lifecycle active cursor did not advance.");
    cursor = read.nextCursor;
  }
}
