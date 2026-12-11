import { readDaemonRegistry, type DaemonRepoMode } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { authorizeTaskScopedRepositoryRead } from "../host-action-authorization.ts";
import type { RepoCell, RepoCellBinding, RepoCellStatus } from "../repo-cell-types.ts";
import type { DaemonAuthenticationContext } from "../transport/auth-context.ts";
import {
  deriveWatermarkPrincipalScopeKey,
  watermarkCutForStatus,
  type RepoWatermarkReadCache,
} from "../watermark-read-cache.ts";
import type {
  DaemonHomeMatter,
  DaemonHomeOverviewResult,
  DaemonHomeRepoOverview,
  RepoHomeSummary,
  RepoHomeSummaryRuntimeGroup,
} from "./home-overview-types.ts";

export interface HomeOverviewContext {
  readonly input: { readonly userRoot: string };
  readonly cells: ReadonlyMap<string, RepoCell>;
  readonly warming: ReadonlyMap<string, RepoCellStatus>;
  readonly unavailable: ReadonlyMap<string, RepoCellStatus>;
  readonly watermarkReadCache?: RepoWatermarkReadCache;
  readonly binding?: (
    rootDir: string,
    auth: DaemonAuthenticationContext,
    executor?: RepoCellBinding["actor"]["executor"],
    writerRepoId?: string,
    replicaRead?: boolean,
  ) => Promise<RepoCellBinding>;
  readonly authorizeRepoRead?: (input: {
    readonly repoId: string;
    readonly cell: RepoCell;
    readonly binding?: RepoCellBinding;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly now?: () => string;
}

interface HomeRepoDescriptor {
  readonly repoId: string;
  readonly displayName: string;
  readonly canonicalRoot?: string | null;
  readonly authoredBranch?: string | null;
  readonly connectionId?: string;
  readonly mode: DaemonRepoMode;
}

const NULL_ACTIVITY_FIELDS = {
  waitingCount: null,
  runningCount: null,
  deliveredCount: null,
  active: null,
  inReview: null,
  blocked: null,
  awaitingYou: null,
  decisionsInboxCount: null,
  awaitingReply: null,
  lastChangedAt: null,
  liveAgents: null,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const STALL_THRESHOLD_MS = 5 * 60 * 1000;

export async function readHomeOverview(input: {
  readonly context: HomeOverviewContext;
  readonly auth: DaemonAuthenticationContext;
  readonly timeoutMs?: number;
}): Promise<DaemonHomeOverviewResult> {
  const { context, auth, timeoutMs = 1200 } = input;
  const registry = readDaemonRegistry({ userRoot: context.input.userRoot });
  const observedAt = context.now ? context.now() : new Date().toISOString();
  const nowMs = Date.parse(observedAt);

  const results = new Array<DaemonHomeRepoOverview>(registry.repos.length);
  const attachedJobs: {
    readonly index: number;
    readonly repo: HomeRepoDescriptor;
    readonly cell: RepoCell;
  }[] = [];

  for (let index = 0; index < registry.repos.length; index++) {
    auth.connectionSignal?.throwIfAborted();
    const repo = registry.repos[index]!;
    if (repo.state === "disabled") {
      results[index] = {
        repoId: repo.repoId,
        displayName: repo.displayName,
        canonicalRoot: repo.canonicalRoot ?? null,
        authoredBranch: repo.authoredBranch ?? null,
        registrationState: "disabled",
        connectionId: repo.connectionId,
        mode: repo.mode,
        cellState: "not_loaded",
        status: "offline",
        unavailableReason: "disabled",
        ...NULL_ACTIVITY_FIELDS,
        topMatters: [],
        isQuiet: true,
        lastActivityAt: null,
      };
      continue;
    }

    const cell = context.cells.get(repo.repoId);
    const status = cell?.status() ?? context.warming.get(repo.repoId) ?? context.unavailable.get(repo.repoId);
    const cellState =
      status?.state === "attached" ? "attached" : status?.state === "warming" ? "warming" : "unavailable";

    if (!cell || cellState !== "attached") {
      const unavailableReason = status?.lastError ?? (cellState === "warming" ? "warming up" : "cell not attached");
      results[index] = {
        repoId: repo.repoId,
        displayName: repo.displayName,
        canonicalRoot: repo.canonicalRoot ?? null,
        authoredBranch: repo.authoredBranch ?? null,
        registrationState: "enabled",
        connectionId: repo.connectionId,
        mode: repo.mode,
        cellState,
        status: cellState === "warming" ? "warming" : "unavailable",
        unavailableReason,
        ...NULL_ACTIVITY_FIELDS,
        topMatters: [
          {
            key: `offline-${repo.repoId}`,
            tag: cellState === "warming" ? "预热中" : "不可达",
            text: unavailableReason,
            tone: cellState === "warming" ? "warning" : "danger",
          },
        ],
        isQuiet: false, // 离线/不可达仓库保持可见，不沉底折叠
        lastActivityAt: null,
      };
      continue;
    }

    attachedJobs.push({ index, repo, cell });
  }

  // Bounded per-repo read concurrency from SSoT (dec_25C40712521008951E7EBDF56B/CH1).
  const maxConcurrency = Math.max(1, storageReadPolicy.defaultValue.homeOverview.maxConcurrency);
  const workerCount = Math.min(maxConcurrency, attachedJobs.length);
  let nextJobIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextJobIndex < attachedJobs.length) {
        auth.connectionSignal?.throwIfAborted();
        const job = attachedJobs[nextJobIndex++]!;
        results[job.index] = await readAttachedRepoOverview({
          context,
          auth,
          cell: job.cell,
          repo: job.repo,
          nowMs,
          timeoutMs,
        });
      }
    }),
  );

  return {
    schema: "daemon.gui.home-overview/v1",
    ok: true,
    observedAt,
    repos: results,
  };
}

/** 已附着仓的聚合读;单仓失败降级为一行「异常」概览行并继续,不中断其余仓库。 */
async function readAttachedRepoOverview(input: {
  readonly context: HomeOverviewContext;
  readonly auth: DaemonAuthenticationContext;
  readonly cell: RepoCell;
  readonly repo: HomeRepoDescriptor;
  readonly nowMs: number;
  readonly timeoutMs: number;
}): Promise<DaemonHomeRepoOverview> {
  const { context, auth, cell, repo, nowMs, timeoutMs } = input;
  try {
    return await readSingleRepoOverviewWithTimeout({ context, auth, cell, repo, nowMs, timeoutMs });
  } catch (error) {
    if (auth.connectionSignal?.aborted) throw error;
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      repoId: repo.repoId,
      displayName: repo.displayName,
      canonicalRoot: repo.canonicalRoot ?? null,
      authoredBranch: repo.authoredBranch ?? null,
      registrationState: "enabled",
      connectionId: repo.connectionId,
      mode: repo.mode,
      cellState: "unavailable",
      status: "unavailable",
      unavailableReason: `读取异常: ${errorMsg}`,
      ...NULL_ACTIVITY_FIELDS,
      topMatters: [
        {
          key: `err-${repo.repoId}`,
          tag: "异常",
          text: `读取失败: ${errorMsg}`,
          tone: "danger",
        },
      ],
      isQuiet: false,
      lastActivityAt: null,
    };
  }
}

async function readSingleRepoOverviewWithTimeout(input: {
  readonly context: HomeOverviewContext;
  readonly auth: DaemonAuthenticationContext;
  readonly cell: RepoCell;
  readonly repo: HomeRepoDescriptor;
  readonly nowMs: number;
  readonly timeoutMs: number;
}): Promise<DaemonHomeRepoOverview> {
  const { context, auth, cell, repo, nowMs, timeoutMs } = input;
  const since24hMs = nowMs - DAY_MS;
  const since24hIso = new Date(since24hMs).toISOString();
  const abandoned = new AbortController();
  const signal = auth.connectionSignal ? AbortSignal.any([auth.connectionSignal, abandoned.signal]) : abandoned.signal;

  const fetchPromise = readAuthorizedCachedSummary({
    context,
    auth,
    cell,
    repo,
    since24hMs,
    since24hIso,
    signal,
  });

  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });

  const summary = await Promise.race([fetchPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
    abandoned.abort();
  });

  if (summary === null) {
    return {
      repoId: repo.repoId,
      displayName: repo.displayName,
      canonicalRoot: repo.canonicalRoot ?? null,
      authoredBranch: repo.authoredBranch ?? null,
      registrationState: "enabled",
      connectionId: repo.connectionId,
      mode: repo.mode,
      cellState: "attached",
      status: "unavailable",
      unavailableReason: `聚合读取超时 (> ${timeoutMs}ms)`,
      ...NULL_ACTIVITY_FIELDS,
      topMatters: [
        {
          key: `timeout-${repo.repoId}`,
          tag: "超时",
          text: `聚合读取超时 (> ${timeoutMs}ms)`,
          tone: "warning",
        },
      ],
      isQuiet: false,
      lastActivityAt: null,
    };
  }

  return assembleHomeRepoOverview(repo, summary, cell, nowMs);
}

/**
 * Auth-before-cache single-transaction projection read (dec_25C40712521008951E7EBDF56B/CH1):
 * authorization runs on every request before consulting `watermarkReadCache`, and warm hits
 * perform zero SQLite read-worker dispatches.
 */
async function readAuthorizedCachedSummary(input: {
  readonly context: HomeOverviewContext;
  readonly auth: DaemonAuthenticationContext;
  readonly cell: RepoCell;
  readonly repo: HomeRepoDescriptor;
  readonly since24hMs: number;
  readonly since24hIso: string;
  readonly signal: AbortSignal;
}): Promise<RepoHomeSummary> {
  const { context, auth, cell, repo, since24hMs, since24hIso, signal } = input;
  const statusBefore = cell.status();
  const rootDir = statusBefore.rootDir ?? repo.canonicalRoot ?? "";

  // 1. Auth BEFORE cache: resolve binding and verify repository read authorization first.
  const binding = context.binding
    ? await context.binding(rootDir, auth, undefined, undefined, repo.mode === "remote-edge")
    : undefined;
  signal.throwIfAborted();
  if (context.authorizeRepoRead) {
    await context.authorizeRepoRead({ repoId: repo.repoId, cell, binding, signal });
  } else if (binding !== undefined && repo.mode !== "remote-edge") {
    await authorizeTaskScopedRepositoryRead({
      kind: "repository-read",
      repoId: repo.repoId,
      cell,
      binding,
      target: null,
      signal,
    });
  }
  signal.throwIfAborted();

  // 2. Watermark cache lookup for the pure SQLite projection summary (1 tx on cold miss, 0 on warm hit).
  const cache = context.watermarkReadCache;
  const cutBefore = cache ? watermarkCutForStatus(cell.status()) : null;
  if (!cache || cutBefore === null) {
    return cell.readHomeSummary({ since24hIso }, binding, signal);
  }

  const principalScopeKey = deriveWatermarkPrincipalScopeKey(auth, binding);
  const entry = await cache.getOrLoad(
    {
      repoId: repo.repoId,
      generation: cutBefore.generation,
      watermark: cutBefore.watermark,
      method: "home.summary",
      principalScopeKey,
    },
    () => cell.readHomeSummary({ since24hIso }, binding, signal),
    {
      shouldCache: (result) => {
        const cutAfter = watermarkCutForStatus(cell.status());
        return (
          result.status === "ready" &&
          cutAfter !== null &&
          cutAfter.generation === cutBefore.generation &&
          cutAfter.watermark === cutBefore.watermark
        );
      },
    },
  );
  // Monotonic clock guard: if wall-clock moved earlier than the cached 24h window start, refresh once.
  if (entry.result.windowStartMs > since24hMs) {
    return cell.readHomeSummary({ since24hIso }, binding, signal);
  }
  return entry.result;
}

/**
 * Merges dynamic live runtime state and wall-clock windows OUTSIDE the watermark cache so
 * active/stopped agents and 24h/5m windows stay fresh on warm cache hits with zero SQLite reads.
 */
function assembleHomeRepoOverview(
  repo: HomeRepoDescriptor,
  summary: RepoHomeSummary,
  cell: RepoCell,
  nowMs: number,
): DaemonHomeRepoOverview {
  const since24hMs = nowMs - DAY_MS;

  // 1. 等你处理 (waitingCount)
  const awaitingYouList = summary.agenda.awaitingYou;
  const awaitingReworkList = summary.agenda.awaitingRework;
  const awaitingAdjudicationList = summary.agenda.awaitingAdjudication;
  const underReviewList = summary.agenda.underReview;
  const waitingCount =
    awaitingYouList.length + awaitingReworkList.length + awaitingAdjudicationList.length + underReviewList.length;

  // 2. Dynamic live runtime overlay (OUTSIDE watermark cache)
  const { liveAgents, runningCount, runningGroups } = overlayLiveRuntimeState(summary, cell);

  // 3. 刚交付 (deliveredCount): 24h 内完成(外层按当前 nowMs 再次窄化以兼容跨秒缓存命中)
  const recentDeliveredTasks = summary.deliveredTasks.filter((row) => {
    const ts = Date.parse(row.updatedAt);
    return Number.isFinite(ts) && ts >= since24hMs;
  });
  const deliveredCount = recentDeliveredTasks.length;
  const recentDelivered = recentDeliveredTasks.reduce<{
    readonly row: (typeof recentDeliveredTasks)[number];
    readonly ts: number;
  } | null>((best, row) => {
    const ts = Date.parse(row.updatedAt);
    return ts > (best?.ts ?? 0) ? { row, ts } : best;
  }, null);

  // 4. 最要紧的 1~3 件事 (topMatters)
  const matters: DaemonHomeMatter[] = [];

  for (const awaitRow of awaitingYouList) {
    if (matters.length >= 2) break;
    const text = awaitRow.question ? `${awaitRow.title} · ${awaitRow.question}` : `${awaitRow.title} 等待你的答复`;
    const taskId = awaitRow.sourceRef.startsWith("task/") ? awaitRow.sourceRef.replace(/^task\//, "") : undefined;
    matters.push({
      key: `await-${awaitRow.relationId}`,
      tag: "等你",
      text,
      tone: "danger",
      ref: awaitRow.sourceRef,
      ...(taskId === undefined ? {} : { taskId }),
    });
  }
  for (const rework of awaitingReworkList) {
    if (matters.length >= 2) break;
    matters.push({
      key: `rework-${rework.taskId}`,
      tag: "重做",
      text: `${rework.title} · 评审打回等待修复`,
      tone: "danger",
      taskId: rework.taskId,
    });
  }
  for (const adjudication of awaitingAdjudicationList) {
    if (matters.length >= 3) break;
    matters.push({
      key: `adjudicate-${adjudication.taskId}`,
      tag: "待签发",
      text: `${adjudication.title} · 历史提交切面待处理`,
      tone: "danger",
      taskId: adjudication.taskId,
    });
  }
  for (const review of underReviewList) {
    if (matters.length >= 3) break;
    matters.push({
      key: `review-${review.taskId}`,
      tag: "评审中",
      text: `${review.title} · 评审通过待你同意`,
      tone: "warning",
      taskId: review.taskId,
    });
  }

  const surfacedOverlapPairs = new Set<string>();
  const surfaceOverlaps: DaemonHomeMatter[] = [];
  for (const overlap of summary.agenda.surfaceOverlaps) {
    const pair = [overlap.taskId, overlap.targetTaskId].sort();
    const pairKey = pair.join("\0");
    if (surfacedOverlapPairs.has(pairKey)) continue;
    surfacedOverlapPairs.add(pairKey);
    if (surfaceOverlaps.length < 3) {
      surfaceOverlaps.push({
        key: `surface-overlap-${pair[0]}-${pair[1]}`,
        tag: "写面重叠",
        text: `${overlap.title} ↔ ${overlap.targetTitle} · ${overlap.paths.join(", ")}（${overlap.confidence}）`,
        tone: "warning",
        taskId: overlap.taskId,
      });
    }
  }
  const surfaceOverlapsTruncated =
    surfaceOverlaps.length < surfacedOverlapPairs.size || summary.agenda.surfaceOverlapsTruncated;
  for (const overlap of surfaceOverlaps) {
    if (matters.length >= 3) break;
    matters.push(overlap);
  }

  for (const group of runningGroups) {
    if (matters.length >= 3) break;
    const lastActivityMs = group.latestActivityAt ? Date.parse(group.latestActivityAt) : 0;
    const isStalled =
      group.latestStatus === "running" && lastActivityMs > 0 && nowMs - lastActivityMs > STALL_THRESHOLD_MS;
    const isFailedOrBlocked =
      group.latestStatus === "blocked" || group.latestStatus === "failed" || group.latestStatus === "lost" || isStalled;

    if (isFailedOrBlocked) {
      matters.push({
        key: `group-stalled-${group.key}`,
        tag: "卡住",
        text: `${group.label} · 运行停滞或异常`,
        tone: "warning",
        ...(group.taskId === undefined ? {} : { taskId: group.taskId }),
      });
    } else {
      const agentName = group.latestAgentName ?? "Agent";
      matters.push({
        key: `group-running-${group.key}`,
        tag: "在跑",
        text: `${group.label} · ${agentName} 正在执行`,
        tone: "active",
        ...(group.taskId === undefined ? {} : { taskId: group.taskId }),
      });
    }
  }

  if (matters.length < 3 && recentDelivered !== null) {
    matters.push({
      key: `delivered-${recentDelivered.row.taskId}`,
      tag: "刚交付",
      text: `${recentDelivered.row.title} 已完成交付`,
      tone: "done",
      taskId: recentDelivered.row.taskId,
    });
  }

  if (matters.length === 0 && waitingCount === 0 && runningCount === 0 && deliveredCount === 0) {
    matters.push({
      key: `ready-${repo.repoId}`,
      tag: "就绪",
      text: "全部就绪无待办",
      tone: "neutral",
    });
  }

  // 5. 最新活动时间
  let lastActivityAt: string | null = null;
  const candidateDates: number[] = [];
  for (const group of runningGroups) {
    if (group.latestActivityAt) candidateDates.push(Date.parse(group.latestActivityAt));
  }
  if (recentDelivered !== null) candidateDates.push(recentDelivered.ts);
  const validDates = candidateDates.filter((d) => Number.isFinite(d) && d > 0);
  if (validDates.length > 0) {
    lastActivityAt = new Date(Math.max(...validDates)).toISOString();
  }

  // 6. 是否静止仓库 (isQuiet)
  const isQuiet =
    waitingCount === 0 &&
    runningCount === 0 &&
    deliveredCount === 0 &&
    (!lastActivityAt || nowMs - Date.parse(lastActivityAt) > DAY_MS);

  const awaitingReply = {
    count: awaitingYouList.length,
    more: summary.agenda.awaitingReplyMore,
  };
  const awaitingYou = summary.workspace.submitted + summary.workspace.decisionsInboxCount + awaitingReply.count;

  return {
    repoId: repo.repoId,
    displayName: repo.displayName,
    canonicalRoot: repo.canonicalRoot ?? null,
    authoredBranch: repo.authoredBranch ?? null,
    registrationState: "enabled",
    connectionId: repo.connectionId,
    mode: repo.mode,
    cellState: "attached",
    status: "online",
    unavailableReason: null,
    waitingCount,
    runningCount,
    deliveredCount,
    active: summary.workspace.active,
    inReview: summary.workspace.inReview,
    blocked: summary.workspace.blocked,
    awaitingYou,
    decisionsInboxCount: summary.workspace.decisionsInboxCount,
    awaitingReply,
    lastChangedAt: summary.workspace.lastChangedAt,
    liveAgents,
    topMatters: matters.slice(0, 3),
    ...(surfaceOverlaps.length > 0 ? { surfaceOverlaps } : {}),
    ...(surfaceOverlapsTruncated ? { surfaceOverlapsTruncated: true as const } : {}),
    isQuiet,
    lastActivityAt,
  };
}

function overlayLiveRuntimeState(
  summary: RepoHomeSummary,
  cell: RepoCell,
): {
  readonly liveAgents: number;
  readonly runningCount: number;
  readonly runningGroups: readonly RepoHomeSummaryRuntimeGroup[];
} {
  const liveActivity = cell.liveRuntimeActivity;
  const liveSessionsSnapshot = cell.liveRuntimeSessions?.() ?? [];
  const liveStateById = new Map<string, { readonly processAlive: boolean; readonly outputAtMs: number }>();
  for (const entry of liveSessionsSnapshot) {
    liveStateById.set(entry.runtimeSessionId, { processAlive: entry.processAlive, outputAtMs: entry.outputAtMs });
  }
  const activityOf = (runtimeSessionId: string) =>
    liveActivity?.(runtimeSessionId) ?? liveStateById.get(runtimeSessionId) ?? null;

  const aliveSessionIds = new Set<string>();
  for (const runtimeSessionId of summary.runningSessionIds) {
    const observed = activityOf(runtimeSessionId);
    if (observed !== null && !observed.processAlive) continue;
    aliveSessionIds.add(runtimeSessionId);
  }
  for (const entry of liveSessionsSnapshot) {
    if (entry.processAlive) aliveSessionIds.add(entry.runtimeSessionId);
  }

  const runningGroups: RepoHomeSummaryRuntimeGroup[] = [];
  for (const group of summary.runtimeGroups) {
    let latestMs = group.latestActivityAt ? Date.parse(group.latestActivityAt) : 0;
    if (!Number.isFinite(latestMs)) latestMs = 0;

    if (group.runningSessionIds.length > 0) {
      const aliveGroupIds: string[] = [];
      for (const sid of group.runningSessionIds) {
        const observed = activityOf(sid);
        if (observed !== null && !observed.processAlive) continue;
        aliveGroupIds.push(sid);
        if (observed !== null && observed.outputAtMs > latestMs) latestMs = observed.outputAtMs;
      }
      if (aliveGroupIds.length === 0) continue;
      runningGroups.push({
        ...group,
        runningCount: aliveGroupIds.length,
        runningSessionIds: aliveGroupIds,
        latestActivityAt: latestMs > 0 ? new Date(latestMs).toISOString() : group.latestActivityAt,
      });
    } else if (group.runningCount > 0) {
      runningGroups.push(group);
    }
  }

  const groupRunningTotal = runningGroups.reduce((acc, g) => acc + g.runningCount, 0);
  const liveAgents =
    summary.runningSessionIds.length > 0 || liveSessionsSnapshot.length > 0 ? aliveSessionIds.size : groupRunningTotal;
  const runningCount = Math.max(liveAgents, groupRunningTotal);
  return { liveAgents, runningCount, runningGroups };
}
