import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  dispatchLifecycleSummary,
  type DispatchLifecycleRead,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { AgentRuntimeSessionGroupsResult } from "../agent-runtime-contract.ts";
import type { DaemonAgendaResult } from "../protocol/daemon-protocol-results.ts";
import type { RepoCellBinding } from "../repo-cell-types.ts";
import type { RepoHomeSummary, RepoHomeSummaryQuery, RepoHomeSummaryRuntimeGroup } from "./home-overview-types.ts";

type DispatchLifecycleRow = Extract<DispatchLifecycleRead, { readonly rows: readonly unknown[] }>["rows"][number];

/**
 * Pure single-transaction SQLite projection read for a repository's Home overview row
 * (dec_25C40712521008951E7EBDF56B/CH1). Collapses agenda, workspace summary, 24h delivered
 * index, and active runtime groups into one read-worker session with zero Git or FS probes.
 */
export function readRepoHomeSummaryFromProjection(input: {
  readonly projection: TaskProjectionQueries;
  readonly readAgenda: (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) => DaemonAgendaResult;
  readonly readSessionGroups: (payload: Readonly<Record<string, unknown>>) => AgentRuntimeSessionGroupsResult;
  readonly query: RepoHomeSummaryQuery;
  readonly binding?: RepoCellBinding;
}): RepoHomeSummary {
  const { projection, readAgenda, readSessionGroups, query, binding } = input;

  const { agendaPageLimit, deliveredLimit } = storageReadPolicy.defaultValue.homeOverview;

  // 1. Attention-only agenda slice (bounded page, viewer-scoped awaits when binding is present).
  const agenda = readAgenda({ attentionOnly: true, limit: agendaPageLimit }, binding);

  // 2. Pure workspace summary (task status counts, lastChangedAt, decisions inbox count).
  const workspaceRead = projection.readWorkspaceSummary();

  // 3. Recently delivered tasks from the scalar task index (no snapshot hydration, no Git/FS probes).
  const deliveredRead = projection.readTaskIndex({
    status: "done",
    updatedAfter: query.since24hIso,
    limit: deliveredLimit,
    presentationStatus: false,
  });

  // 4. Active runtime sessions & task groups (fast-path zero work when no active lifecycle rows exist).
  const activeRuntime = readActiveRuntimeSummary(projection, readSessionGroups);

  const windowStartMs = Number.isFinite(Date.parse(query.since24hIso)) ? Date.parse(query.since24hIso) : 0;
  const ready =
    workspaceRead.status === "ready" &&
    deliveredRead.status === "ready" &&
    agenda.status !== "pending" &&
    activeRuntime.status === "ready";

  return {
    watermark: workspaceRead.watermark,
    status: ready ? "ready" : "pending",
    windowStartMs,
    agenda: {
      awaitingYou: (agenda.awaitingYou ?? []).map((row) => ({
        relationId: row.relationId,
        sourceRef: row.sourceRef,
        title: row.title,
        ...(row.question === undefined ? {} : { question: row.question }),
      })),
      awaitingRework: (agenda.awaitingRework ?? []).map((row) => ({
        taskId: row.taskId,
        title: row.title,
      })),
      awaitingAdjudication: (agenda.awaitingAdjudication ?? []).map((row) => ({
        taskId: row.taskId,
        title: row.title,
      })),
      underReview: (agenda.underReview ?? []).map((row) => ({
        taskId: row.taskId,
        title: row.title,
      })),
      surfaceOverlaps: (agenda.surfaceOverlaps ?? []).map((overlap) => ({
        taskId: overlap.taskId,
        title: overlap.title,
        targetTaskId: overlap.targetTaskId,
        targetTitle: overlap.targetTitle,
        paths: [...overlap.paths],
        confidence: overlap.confidence,
      })),
      surfaceOverlapsTruncated: agenda.surfaceOverlapsTruncated === true,
      awaitingReplyMore: agenda.page?.nextCursor !== null && agenda.page?.nextCursor !== undefined,
    },
    workspace: {
      active: workspaceRead.summary.tasks.byStatus.active,
      submitted: workspaceRead.summary.tasks.byStatus.submitted,
      inReview: workspaceRead.summary.tasks.byStatus.in_review,
      blocked: workspaceRead.summary.tasks.byStatus.blocked,
      lastChangedAt: workspaceRead.summary.tasks.lastChangedAt,
      decisionsInboxCount: workspaceRead.summary.decisions.inboxCount,
    },
    deliveredTasks: deliveredRead.rows.map((row) => ({
      taskId: row.taskId,
      title: row.title || row.taskId,
      updatedAt: row.updatedAt,
    })),
    runtimeGroups: activeRuntime.groups,
    runningSessionIds: activeRuntime.runningSessionIds,
  };
}

function readActiveRuntimeSummary(
  projection: TaskProjectionQueries,
  readSessionGroups: (payload: Readonly<Record<string, unknown>>) => AgentRuntimeSessionGroupsResult,
): {
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly groups: readonly RepoHomeSummaryRuntimeGroup[];
  readonly runningSessionIds: readonly string[];
} {
  const rowsBySession = new Map<string, DispatchLifecycleRow[]>();
  let cursor: string | undefined;
  let watermark: number;
  let sourceRevision: number;
  for (;;) {
    const read = projection.readDispatchLifecycle({
      by: "active",
      limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (read.status === "pending") return { status: "pending", groups: [], runningSessionIds: [] };
    watermark = read.watermark;
    sourceRevision = read.sourceRevision;
    for (const row of read.rows) {
      const sid = row.attempt.runtimeSessionId;
      let list = rowsBySession.get(sid);
      if (list === undefined) {
        list = [];
        rowsBySession.set(sid, list);
      }
      list.push(row);
    }
    if (read.nextCursor === null || (cursor !== undefined && read.nextCursor <= cursor)) break;
    cursor = read.nextCursor;
  }

  if (rowsBySession.size === 0) {
    return { status: "ready", groups: [], runningSessionIds: [] };
  }

  const runningSessionIds: string[] = [];
  const runningSessionsByTask = new Map<string, string[]>();
  for (const [runtimeSessionId, rows] of rowsBySession) {
    const summary = dispatchLifecycleSummary({
      status: "ready",
      watermark,
      sourceRevision,
      rows,
      nextCursor: null,
    });
    if (summary.displayStatus !== "running") continue;
    runningSessionIds.push(runtimeSessionId);
    const session = projection.readRuntimeSession(runtimeSessionId);
    if (session) {
      for (const binding of session.taskBindings) {
        let ids = runningSessionsByTask.get(binding.taskId);
        if (ids === undefined) {
          ids = [];
          runningSessionsByTask.set(binding.taskId, ids);
        }
        if (!ids.includes(runtimeSessionId)) ids.push(runtimeSessionId);
      }
    }
  }

  const sessionGroups = readSessionGroups({ groupBy: "task", unsettledOnly: true });
  const groups: RepoHomeSummaryRuntimeGroup[] = [];
  for (const group of sessionGroups.groups ?? []) {
    if ((group.runningCount ?? 0) <= 0) continue;
    const mappedIds = group.taskId ? (runningSessionsByTask.get(group.taskId) ?? []) : [];
    const fallbackIds =
      mappedIds.length > 0
        ? mappedIds
        : group.latestRound?.runtimeSessionId && runningSessionIds.includes(group.latestRound.runtimeSessionId)
          ? [group.latestRound.runtimeSessionId]
          : [];
    groups.push({
      key: group.key,
      label: group.label,
      ...(group.taskId === undefined ? {} : { taskId: group.taskId }),
      runningCount: group.runningCount,
      runningSessionIds: fallbackIds,
      latestStatus: group.latestStatus,
      latestActivityAt: group.latestActivityAt ?? null,
      latestAgentName: group.latestRound?.agentName ?? null,
    });
  }

  return {
    status: sessionGroups.status === "pending" ? "pending" : "ready",
    groups,
    runningSessionIds,
  };
}
