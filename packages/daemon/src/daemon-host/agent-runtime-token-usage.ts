import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";
import {
  compareRuntimeDispatchPageKeys,
  runtimeDispatchPageTimeKey,
} from "@harness-anything/kernel/internal/domain/runtime-public-query.ts";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  resolveTokenUsageOutcome,
  type TokenUsageOutcomeEvidence,
} from "@harness-anything/kernel/internal/domain/token-usage-outcome.ts";
import type { TaskProjection } from "@harness-anything/kernel";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  dispatchLifecycleSummary,
  type DispatchLifecycleSummary,
  type DispatchLifecycleView,
} from "@harness-anything/kernel";
import {
  agentRuntimeTokenUsageRanges,
  buildTokenUsageBucketLadder,
  cursorSecretBytesOrNull,
  isValidTokenUsageDetailCursor,
  planTokenUsageWindow,
  readTokenUsageDetailPage,
  tokenUsageBucketIndexOf,
  tokenUsageOutcomeEvidenceFromRow,
  type AgentRuntimeTokenUsageBucket,
  type AgentRuntimeTokenUsageCacheWriteProvenance,
  type AgentRuntimeTokenUsageCost,
  type AgentRuntimeTokenUsageCounters,
  type AgentRuntimeTokenUsageDetailResult,
  type AgentRuntimeTokenUsageMember,
  type AgentRuntimeTokenUsageMemberIdentity,
  type AgentRuntimeTokenUsageRange,
  type AgentRuntimeTokenUsageReporting,
  type AgentRuntimeTokenUsageSessionRow,
  type AgentRuntimeTokenUsageTotals,
  type TokenUsageDetailProjection,
} from "@harness-anything/application/internal/queries/token-usage-detail-read.ts";
import { coded } from "./agent-runtime-contract.ts";
import { isValidDispatchStreamId, readDispatchStreamSummary } from "./dispatch-stream.ts";
import type { DispatchStreamSummary } from "./dispatch-stream.ts";
import {
  sessionOutcomeFields,
  tokenUsageInsightLimits,
  tokenUsageInsights,
  tokenUsageOutcomeWords,
  validTokenUsageInsights,
} from "./agent-runtime-token-usage-insights.ts";
import type {
  AgentRuntimeTokenUsageInsights,
  AgentRuntimeTokenUsageOutcome,
  AgentRuntimeTokenUsageSessionOutcomes,
  TokenUsageDispatchFact,
} from "./agent-runtime-token-usage-insights.ts";
import { cacheWriteTokensOfUsage } from "./runtime-spawn-provider-stream.ts";
import { workRootWalk } from "@harness-anything/application/internal/queries/workspace-scope-read.ts";
import type { WorkRuleTask } from "@harness-anything/application/internal/queries/workspace-scope-read.ts";
import {
  modelPriceOf,
  modelPricingFingerprint,
  modelPricingVersion,
  usageCostUsd,
} from "../runtime-engine/agent-runtime-model-pricing.ts";
import {
  collaboratorTokenUsageResult,
  validateCollaboratorTokenUsage,
  type CollaboratorTokenUsageResult,
} from "./collaborator-token-usage-read.ts";

export { agentRuntimeTokenUsageRanges, tokenUsageInsightLimits, tokenUsageOutcomeWords, tokenUsageSessionBinCeilings };
export type {
  AgentRuntimeTokenUsageBucket,
  AgentRuntimeTokenUsageCacheWriteProvenance,
  AgentRuntimeTokenUsageCost,
  AgentRuntimeTokenUsageCounters,
  AgentRuntimeTokenUsageDetailResult,
  AgentRuntimeTokenUsageMember,
  AgentRuntimeTokenUsageMemberIdentity,
  AgentRuntimeTokenUsageOutcome,
  AgentRuntimeTokenUsageOutcomeRow,
  AgentRuntimeTokenUsageRange,
  AgentRuntimeTokenUsageReporting,
  AgentRuntimeTokenUsageSessionBin,
  AgentRuntimeTokenUsageSessionRow,
  AgentRuntimeTokenUsageSessionStats,
  AgentRuntimeTokenUsageTaskRow,
  AgentRuntimeTokenUsageTopSession,
  AgentRuntimeTokenUsageTotals,
  AgentRuntimeTokenUsageTrendSeries,
  AgentRuntimeTokenUsageUnreportedProvider,
  AgentRuntimeTokenUsageWorkRow,
};
import { tokenUsageSessionBinCeilings } from "./agent-runtime-token-usage-insights.ts";
import type {
  AgentRuntimeTokenUsageOutcomeRow,
  AgentRuntimeTokenUsageSessionBin,
  AgentRuntimeTokenUsageSessionStats,
  AgentRuntimeTokenUsageTaskRow,
  AgentRuntimeTokenUsageTopSession,
  AgentRuntimeTokenUsageTrendSeries,
  AgentRuntimeTokenUsageUnreportedProvider,
  AgentRuntimeTokenUsageWorkRow,
} from "./agent-runtime-token-usage-insights.ts";

export interface AgentRuntimeTokenUsageAgentRow
  extends AgentRuntimeTokenUsageTotals,
    AgentRuntimeTokenUsageSessionOutcomes {
  readonly agentId: string;
  readonly agentName: string;
}
export interface AgentRuntimeTokenUsageSquadRow
  extends AgentRuntimeTokenUsageTotals,
    AgentRuntimeTokenUsageSessionOutcomes {
  readonly squadId: string;
  readonly squadName: string;
}
/** Consumption per model as the dispatch declared it; at most `tokenUsageInsightLimits.models` rows. */
export interface AgentRuntimeTokenUsageModelRow
  extends AgentRuntimeTokenUsageTotals,
    AgentRuntimeTokenUsageSessionOutcomes {
  readonly model: string;
}
export type AgentRuntimeTokenUsageResult = {
  readonly ok: true;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly range: AgentRuntimeTokenUsageRange;
  /** Inclusive lower bound of the window: local midnight on the daemon's clock. */
  readonly since: string;
  readonly bucketMs: number;
  readonly totals: AgentRuntimeTokenUsageTotals;
  readonly previous: {
    readonly since: string;
    readonly until: string;
    readonly totals: AgentRuntimeTokenUsageTotals;
  };
  readonly buckets: readonly AgentRuntimeTokenUsageBucket[];
  readonly agents: readonly AgentRuntimeTokenUsageAgentRow[];
  readonly squads: readonly AgentRuntimeTokenUsageSquadRow[];
  readonly models: readonly AgentRuntimeTokenUsageModelRow[];
  readonly tasks: AgentRuntimeTokenUsageInsights["tasks"];
  readonly works: AgentRuntimeTokenUsageInsights["works"];
  readonly sessions: AgentRuntimeTokenUsageInsights["sessions"];
  readonly outcomes: AgentRuntimeTokenUsageInsights["outcomes"];
  readonly trend: AgentRuntimeTokenUsageInsights["trend"];
  readonly unreported: AgentRuntimeTokenUsageInsights["unreported"];
  readonly pricing: { readonly version: string };
  readonly watermark: number;
  readonly sourceRevision: number;
};

type UsageAccumulator = {
  name: string;
  sessions: Set<string>;
  usageReportedDispatches: number;
  usageUnavailableDispatches: number;
  cacheWriteUnreportedDispatches: number;
  cacheWriteUnitemizedDispatches: number;
  counters: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    totalTokens: number;
    toolCallCount: number;
    costUsd: number;
    unpricedTokens: number;
  };
};

type EffectiveRuntimeMetrics = {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly toolCallCount: number;
  readonly usageUnavailable?: boolean;
  readonly raw?: Readonly<Record<string, unknown>>;
};

type TokenUsageProjection = TokenUsageDetailProjection & Partial<Pick<TaskProjection, "readTaskIndex">>;
type DispatchProjectionRow = ReturnType<TaskProjection["readRuntimeDispatchPage"]>["rows"][number];

function dispatchCost(
  model: string | null,
  metrics: {
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens?: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  } | null,
): { costUsd: number; unpricedTokens: number } {
  if (metrics === null) return { costUsd: 0, unpricedTokens: 0 };
  const price = modelPriceOf(model);
  if (price === null) return { costUsd: 0, unpricedTokens: metrics.totalTokens };
  return {
    costUsd: usageCostUsd(price, { ...metrics, cacheWriteTokens: metrics.cacheWriteTokens ?? 0 }),
    unpricedTokens: 0,
  };
}

function compareSessionOrder(
  left: { readonly startedAt: string; readonly dispatchId: string },
  right: { readonly startedAt: string; readonly dispatchId: string },
): number {
  return (
    Date.parse(right.startedAt) - Date.parse(left.startedAt) ||
    Buffer.compare(Buffer.from(left.dispatchId), Buffer.from(right.dispatchId))
  );
}

type TaskLookup = ((taskId: string) => WorkRuleTask | undefined) & {
  readonly preload?: (taskIds: Iterable<string>) => void;
};

function resolveDispatchLifecycles(
  projection: Pick<TaskProjection, "readDispatchLifecycle">,
  dispatchIds: readonly string[],
): ReadonlyMap<string, DispatchLifecycleSummary> {
  const summaries = new Map<string, DispatchLifecycleSummary>();
  for (let offset = 0; offset < dispatchIds.length; offset += DISPATCH_LIFECYCLE_PAGE_LIMIT) {
    const chunk = dispatchIds.slice(offset, offset + DISPATCH_LIFECYCLE_PAGE_LIMIT),
      read = projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: chunk });
    if (read.status === "pending") {
      const pendingSummary = dispatchLifecycleSummary(read);
      for (const dispatchId of chunk) summaries.set(dispatchId, pendingSummary);
      continue;
    }
    const viewsByDispatch = new Map<string, DispatchLifecycleView>();
    for (const view of read.rows) viewsByDispatch.set(view.attempt.dispatchId, view);
    for (const dispatchId of chunk) {
      const view = viewsByDispatch.get(dispatchId);
      summaries.set(
        dispatchId,
        dispatchLifecycleSummary({
          status: "ready",
          watermark: read.watermark,
          sourceRevision: read.sourceRevision,
          rows: view === undefined ? [] : [view],
          nextCursor: null,
        }),
      );
    }
  }
  return summaries;
}

function resolveLiveDispatchEntry(
  rootDir: string,
  row: DispatchProjectionRow,
  header: UsageHeader,
  lifecycle: DispatchLifecycleSummary,
  projection?: TokenUsageProjection,
): {
  readonly header: UsageHeader;
  readonly metrics: EffectiveRuntimeMetrics | null;
  readonly endedAt: string | null;
  readonly lifecycle: DispatchLifecycleSummary;
  readonly evidence: TokenUsageOutcomeEvidence | undefined;
} {
  const projectionEvidence = tokenUsageOutcomeEvidenceFromRow(row, lifecycle.displayStatus, projection);
  if (row.metrics != null && row.endedAt != null) {
    return {
      header,
      metrics: row.metrics,
      endedAt: row.endedAt,
      lifecycle,
      evidence: projectionEvidence,
    };
  }
  const summary = readDispatchStreamSummary(rootDir, header.dispatchId),
    metrics: EffectiveRuntimeMetrics | null = summary?.runtimeMetrics ?? row.metrics ?? null,
    terminalPayload = summary?.terminalOutcome?.payload,
    lostReason = summary?.records.findLast(
      (record): record is { readonly kind: "process_lost"; readonly reason: string } =>
        record.kind === "process_lost" && typeof record.reason === "string",
    )?.reason,
    evidence: TokenUsageOutcomeEvidence | undefined =
      projectionEvidence !== undefined || summary !== null
        ? {
            reasonCode: projectionEvidence?.reasonCode ?? terminalPayload?.reasonCode ?? null,
            classification:
              projectionEvidence?.classification ??
              terminalPayload?.attempt?.classification ??
              summary?.attemptOutcome?.classification ??
              null,
            reason:
              projectionEvidence?.reason ??
              terminalPayload?.attempt?.reason ??
              summary?.terminalOutcome?.reason ??
              summary?.attemptOutcome?.reason ??
              null,
            stalledAt: summary?.stalledAt ?? null,
            lossReason: lostReason ?? null,
          }
        : undefined;
  return {
    header,
    metrics,
    endedAt: (summary === null ? null : exitOccurredAt(summary)) ?? row.endedAt ?? null,
    lifecycle,
    evidence,
  };
}

/** Stream window dispatches from the indexed canonical runtime dispatch page; only in-window
 * matching dispatches are visited with O(1) cursor progression and batched lifecycle lookups. */
function windowDispatches(
  projection: TokenUsageProjection,
  query: {
    readonly startedAtGte: string;
    readonly startedAtLte?: string;
    readonly agentId?: string;
    readonly squadId?: string;
    readonly personId?: string;
    readonly order?: "asc" | "desc";
    readonly maxRevision?: number;
  },
  pick: (header: UsageHeader) => boolean,
  visit: (row: DispatchProjectionRow, header: UsageHeader, lifecycle: DispatchLifecycleSummary) => void,
): void {
  const minMs = Date.parse(query.startedAtGte),
    maxMs = query.startedAtLte === undefined ? null : Date.parse(query.startedAtLte),
    compareKeys =
      (query.order ?? "asc") === "asc"
        ? compareRuntimeDispatchPageKeys
        : (
            left: { readonly startedAt: string; readonly dispatchId: string },
            right: { readonly startedAt: string; readonly dispatchId: string },
          ) =>
            runtimeDispatchPageTimeKey(right.startedAt) - runtimeDispatchPageTimeKey(left.startedAt) ||
            Buffer.compare(Buffer.from(left.dispatchId), Buffer.from(right.dispatchId));
  let cursor: { readonly startedAt: string; readonly dispatchId: string } | undefined;
  for (;;) {
    const page = projection.readRuntimeDispatchPage({
      ...query,
      ...(cursor ? { cursor } : {}),
      limit: storageReadPolicy.defaultValue.pageSizes.standard,
    });
    const matched: Array<{ readonly row: DispatchProjectionRow; readonly header: UsageHeader }> = [];
    for (const row of page.rows) {
      const header = projectedHeader(row),
        startedMs = Date.parse(header.startedAt);
      if (
        !Number.isFinite(startedMs) ||
        (Number.isFinite(minMs) && startedMs < minMs) ||
        (maxMs !== null && Number.isFinite(maxMs) && startedMs > maxMs) ||
        (query.personId !== undefined && row.event.actor.principal.personId !== query.personId) ||
        !pick(header)
      )
        continue;
      matched.push({ row, header });
    }
    if (matched.length > 0) {
      const lifecycles = resolveDispatchLifecycles(
        projection,
        matched.map(({ header }) => header.dispatchId),
      );
      for (const { row, header } of matched) visit(row, header, lifecycles.get(header.dispatchId)!);
    }
    if (page.done) break;
    if (!page.nextCursor || (cursor !== undefined && compareKeys(page.nextCursor, cursor) <= 0))
      throw new Error("runtime dispatch page is incomplete without a next cursor");
    cursor = page.nextCursor;
  }
}

type UsageHeader = ReturnType<typeof projectedHeader>;

// Only a live stream read needs a filesystem layout. Keep the same dispatch id
// check for settled rows without constructing an unused eventStreamRef.
function projectedHeader(row: DispatchProjectionRow) {
  const payload = row.event.payload;
  if (!isValidDispatchStreamId(payload.dispatchId)) throw new Error("dispatch id is invalid");
  return {
    dispatchId: payload.dispatchId,
    runtimeSessionId: payload.runtimeSessionId,
    instanceId: payload.instanceId,
    startedAt: payload.startedAt ?? row.event.occurredAt,
    taskId: payload.taskId ?? null,
    ...(payload.agentId ? { agentId: payload.agentId } : {}),
    ...(payload.agentName ? { agentName: payload.agentName } : {}),
    ...(payload.squadId ? { squadId: payload.squadId } : {}),
    ...(payload.kindId ? { kindId: payload.kindId } : {}),
    ...(payload.definitionSnapshot.model ? { model: payload.definitionSnapshot.model } : {}),
  };
}

export function readAgentRuntimeTokenUsage(input: {
  readonly repoId?: string;
  readonly rootDir: string;
  readonly now: string;
  readonly range: AgentRuntimeTokenUsageRange;
  readonly entityLabel: (squadId: string) => string | null;
  readonly taskOf: TaskLookup;
  readonly projection: TokenUsageProjection;
  readonly cut: {
    readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
    readonly watermark: number;
    readonly sourceRevision: number;
  };
}): AgentRuntimeTokenUsageResult {
  const now = new Date(input.now);
  if (!Number.isFinite(now.getTime())) throw new Error(`Agent runtime token usage now is invalid: ${input.now}.`);
  const { sinceMs, bucketMs, previousSinceMs, previousUntilMs } = planTokenUsageWindow(now, input.range),
    buckets = buildTokenUsageBucketLadder(sinceMs, now.getTime(), bucketMs),
    key = JSON.stringify([
      input.repoId,
      input.rootDir,
      input.range,
      sinceMs,
      previousSinceMs,
      buckets.length,
      modelPricingVersion,
      modelPricingFingerprint,
    ]),
    cacheable = input.repoId !== undefined && input.cut.status === "ready",
    cached = usageCache.get(input.projection);
  if (
    cached &&
    (cached.revision !== input.cut.sourceRevision || cached.watermark !== input.cut.watermark || !cacheable)
  )
    Reflect.apply(WeakMap.prototype.delete, usageCache, [input.projection]);
  else if (cached && cached.key === key && previousUntilMs > cached.lower && previousUntilMs <= cached.upper)
    return renderUsage(cached, input.rootDir, previousUntilMs);
  const live: LiveRow[] = [],
    previousCosts: number[] = [];
  let lower = -Infinity,
    upper = Infinity;
  const agents = new Map<string, UsageAccumulator>(),
    squads = new Map<string, UsageAccumulator>(),
    models = new Map<string, UsageAccumulator>(),
    fleet = new Map<string, UsageAccumulator>(),
    previous = new Map<string, UsageAccumulator>(),
    facts: Fact[] = [],
    startedMs = (header: UsageHeader): number => Date.parse(header.startedAt);
  let pending = input.cut.status === "pending";
  windowDispatches(
    input.projection,
    { startedAtGte: new Date(previousSinceMs).toISOString() },
    (candidate) => {
      const ms = startedMs(candidate);
      if (ms >= sinceMs) return true;
      if (ms < previousUntilMs) {
        lower = Math.max(lower, ms);
        return true;
      }
      upper = Math.min(upper, ms);
      return false;
    },
    (row, header, lifecycle) => {
      const prior = startedMs(header) < sinceMs;
      const mutable = cacheable && (row.metrics == null || row.endedAt == null);
      if (mutable) live.push({ row, header, lifecycle, index: prior ? -1 : facts.length });
      const { metrics, endedAt, evidence } = mutable
        ? {
            metrics: null,
            endedAt: null,
            evidence: tokenUsageOutcomeEvidenceFromRow(row, lifecycle.displayStatus, input.projection),
          }
        : resolveLiveDispatchEntry(input.rootDir, row, header, lifecycle, input.projection);
      pending ||= lifecycle.status === "pending";
      if (prior) {
        if (mutable && !previousCosts.length) previousCosts.push(previous.get("")?.counters.costUsd ?? 0);
        if (previousCosts.length)
          previousCosts.push(mutable ? -live.length : dispatchCost(header.model ?? null, metrics).costUsd);
        accumulate(previous, "", "", header, metrics, lifecycle);
        return;
      }
      const cost = dispatchCost(header.model ?? null, metrics);
      accumulateBucket(buckets, header.startedAt, header.model ?? null, metrics, sinceMs, bucketMs, lifecycle, cost);
      accumulate(fleet, "", "", header, metrics, lifecycle, cost);
      if (header.agentId)
        accumulate(agents, header.agentId, header.agentName ?? header.agentId, header, metrics, lifecycle, cost);
      if (header.squadId)
        accumulate(
          squads,
          header.squadId,
          input.entityLabel(header.squadId) ?? header.squadId,
          header,
          metrics,
          lifecycle,
          cost,
        );
      if (header.model) accumulate(models, header.model, header.model, header, metrics, lifecycle, cost);
      facts.push({
        ...sessionRowOf(header, metrics, endedAt, lifecycle, evidence),
        ...(mutable ? { usage: "pending" as const } : {}),
        agentId: header.agentId ?? null,
        agentName: header.agentName ?? null,
        squadId: header.squadId ?? null,
        kindId: header.kindId ?? null,
        instanceId: header.instanceId,
        bucketIndex: tokenUsageBucketIndexOf(buckets.length, header.startedAt, sinceMs, bucketMs),
      });
    },
  );
  if (input.taskOf.preload) {
    const taskIds = new Set<string>();
    for (const fact of facts) if (fact.taskId !== null) taskIds.add(fact.taskId);
    if (taskIds.size > 0) input.taskOf.preload(taskIds);
  }
  const { sessionOutcome, ...insights } = tokenUsageInsights({
      facts,
      bucketCount: buckets.length,
      taskOf: input.taskOf,
      workOf: (taskId) => workRootWalk(taskId, input.taskOf),
    }),
    rowOf = (accumulator: UsageAccumulator) => ({
      ...countersOf(accumulator),
      ...sessionOutcomesOf(accumulator, sessionOutcome),
    });
  const base: AgentRuntimeTokenUsageResult = {
    ok: true,
    status: pending ? "pending" : "ready",
    range: input.range,
    since: new Date(sinceMs).toISOString(),
    bucketMs,
    totals: countersOf(fleet.get("") ?? emptyAccumulator()),
    previous: {
      since: new Date(previousSinceMs).toISOString(),
      until: new Date(previousUntilMs).toISOString(),
      totals: countersOf(previous.get("") ?? emptyAccumulator()),
    },
    buckets,
    agents: [...agents].map(([agentId, row]) => ({ agentId, agentName: row.name, ...rowOf(row) })).sort(compareRows),
    squads: [...squads].map(([squadId, row]) => ({ squadId, squadName: row.name, ...rowOf(row) })).sort(compareRows),
    models: [...models]
      .map(([model, row]) => ({ model, ...rowOf(row) }))
      .sort(compareRows)
      .slice(0, live.length ? undefined : tokenUsageInsightLimits.models),
    ...insights,
    pricing: { version: modelPricingVersion },
    watermark: input.cut.watermark,
    sourceRevision: input.cut.sourceRevision,
  };
  if (!cacheable) return base;
  const entry: UsageEntry = {
    key,
    lower,
    upper,
    watermark: input.cut.watermark,
    revision: input.cut.sourceRevision,
    base,
    live,
    previousCosts,
    overlay: live.some((item) => item.index >= 0) ? prepareOverlay(facts, live, input.taskOf, base) : null,
  };
  if (
    !pending &&
    Buffer.byteLength(JSON.stringify(entry)) <= storageReadPolicy.defaultValue.watermarkReadCache.maxEntryBytes
  )
    usageCache.set(input.projection, entry);
  return renderUsage(entry, input.rootDir, previousUntilMs);
}

/** Member-scoped detail read: paginated reads delegate pure snapshot/paging orchestration to
 * `@harness-anything/application` (dec_7C93DEBCFB2D1A94C6FA07AAAD/CH1,CH3); unpaginated local
 * callers retain live `.jsonl` stream reads and the exact 12-key baseline wire shape (F10). */
export function readAgentRuntimeTokenUsageDetail(input: {
  readonly rootDir: string;
  readonly repoId?: string;
  readonly now: string;
  readonly range: AgentRuntimeTokenUsageRange;
  readonly member: AgentRuntimeTokenUsageMemberIdentity;
  readonly personId?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly cursorSecret?: string | Buffer | Uint8Array;
  readonly maxUnpaginatedSessions?: number;
  readonly maxWindowSessions?: number;
  readonly entityLabel: (squadId: string) => string | null;
  readonly projection: TokenUsageProjection;
  readonly cut: {
    readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
    readonly watermark: number;
    readonly sourceRevision: number;
  };
}): AgentRuntimeTokenUsageDetailResult {
  if (input.limit !== undefined || input.cursor !== undefined) {
    return readTokenUsageDetailPage({
      repoId: input.repoId ?? "local",
      now: input.now,
      range: input.range,
      member: input.member,
      ...(input.personId === undefined ? {} : { personId: input.personId }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(input.cursorSecret === undefined ? {} : { cursorSecret: input.cursorSecret }),
      ...(input.maxWindowSessions === undefined ? {} : { maxWindowSessions: input.maxWindowSessions }),
      pricing: {
        version: modelPricingVersion,
        fingerprint: modelPricingFingerprint,
        costOf: dispatchCost,
      },
      entityLabel: input.entityLabel,
      projection: input.projection,
      cut: input.cut,
    });
  }

  const now = new Date(input.now),
    nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error(`Agent runtime token usage now is invalid: ${input.now}.`);
  const { sinceMs, bucketMs } = planTokenUsageWindow(now, input.range),
    member = input.member,
    memberQuery = member.kind === "agent" ? { agentId: member.agentId } : { squadId: member.squadId },
    personQuery = input.personId === undefined ? {} : { personId: input.personId },
    pickMember =
      member.kind === "agent"
        ? (header: UsageHeader) => header.agentId === member.agentId
        : (header: UsageHeader) => header.squadId === member.squadId,
    buckets = buildTokenUsageBucketLadder(sinceMs, nowMs, bucketMs),
    totals = new Map<string, UsageAccumulator>(),
    sessions: AgentRuntimeTokenUsageSessionRow[] = [],
    sessionCeiling = input.maxUnpaginatedSessions;
  let pending = input.cut.status === "pending";
  let memberName: string | null = null;
  windowDispatches(
    input.projection,
    {
      ...memberQuery,
      ...personQuery,
      startedAtGte: new Date(sinceMs).toISOString(),
      order: "desc",
      maxRevision: input.cut.watermark,
    },
    pickMember,
    (row, matchedHeader, matchedLifecycle) => {
      if (sessionCeiling !== undefined && sessions.length >= sessionCeiling)
        throw coded(
          "resource_exhausted",
          `Unpaginated token usage detail exceeds ${sessionCeiling} sessions; request paged results with limit and cursor.`,
        );
      const { header, metrics, endedAt, lifecycle, evidence } = resolveLiveDispatchEntry(
        input.rootDir,
        row,
        matchedHeader,
        matchedLifecycle,
        input.projection,
      );
      pending ||= lifecycle.status === "pending";
      if (memberName === null && member.kind === "agent") memberName = header.agentName ?? member.agentId;
      accumulate(totals, "", "", header, metrics, lifecycle);
      accumulateBucket(buckets, header.startedAt, header.model ?? null, metrics, sinceMs, bucketMs, lifecycle);
      sessions.push(sessionRowOf(header, metrics, endedAt, lifecycle, evidence));
    },
  );
  sessions.sort(compareSessionOrder);
  return {
    ok: true,
    status: pending ? "pending" : "ready",
    range: input.range,
    since: new Date(sinceMs).toISOString(),
    bucketMs,
    member:
      member.kind === "agent"
        ? { kind: "agent", agentId: member.agentId, agentName: memberName ?? member.agentId }
        : {
            kind: "squad",
            squadId: member.squadId,
            squadName: input.entityLabel(member.squadId) ?? member.squadId,
          },
    totals: countersOf(totals.get("") ?? emptyAccumulator()),
    buckets,
    sessions,
    pricing: { version: modelPricingVersion },
    watermark: input.cut.watermark,
    sourceRevision: input.cut.sourceRevision,
  };
}

export function agentRuntimeTokenUsageHandler(context: {
  readonly repoId?: string;
  readonly rootDir: string;
  readonly now: () => string;
  readonly projection: Pick<
    TaskProjection,
    "readCut" | "getEntity" | "readRuntimeDispatchPage" | "readTaskIndex" | "readDispatchLifecycle"
  > &
    TokenUsageProjection;
  readonly range: AgentRuntimeTokenUsageRange;
}): AgentRuntimeTokenUsageResult {
  const cut = context.projection.readCut();
  return readAgentRuntimeTokenUsage({
    repoId: context.repoId ?? context.rootDir,
    rootDir: context.rootDir,
    now: context.now(),
    range: context.range,
    entityLabel: entityLabelOf(cut, context.projection),
    taskOf: taskOf(cut, context.projection),
    cut,
    projection: context.projection,
  });
}

export function agentRuntimeTokenUsageDetailHandler(context: {
  readonly rootDir: string;
  readonly repoId?: string;
  readonly now: () => string;
  readonly projection: Pick<
    TaskProjection,
    "readCut" | "getEntity" | "readRuntimeDispatchPage" | "readTaskIndex" | "readDispatchLifecycle"
  > &
    TokenUsageProjection;
  readonly range: AgentRuntimeTokenUsageRange;
  readonly member: AgentRuntimeTokenUsageMemberIdentity;
  readonly limit?: number;
  readonly cursor?: string;
  readonly cursorSecret?: string | Buffer | Uint8Array;
  readonly maxUnpaginatedSessions?: number;
}): AgentRuntimeTokenUsageDetailResult {
  const nowIso = context.now(),
    nowMs = Date.parse(nowIso),
    repoId = context.repoId ?? "local";
  if (!Number.isFinite(nowMs)) throw new Error(`Agent runtime token usage now is invalid: ${nowIso}.`);
  const maxLimit = storageReadPolicy.defaultValue.pageSizes.standard;
  if (context.limit !== undefined && (!positiveInteger(context.limit) || context.limit > maxLimit))
    throw coded("invalid_command", `Token usage detail limit must be an integer from 1 to ${maxLimit}.`);
  if (context.limit !== undefined || context.cursor !== undefined) {
    const secretBytes = cursorSecretBytesOrNull(context.cursorSecret);
    if (secretBytes === null)
      throw coded("cursor_secret_unconfigured", "Token usage detail cursor signing secret is not configured.");
    if (
      context.cursor !== undefined &&
      !isValidTokenUsageDetailCursor(context.cursor, {
        repoId,
        nowMs,
        cursorSecret: secretBytes,
        pricingVersion: modelPricingVersion,
        pricingFingerprint: modelPricingFingerprint,
      })
    )
      throw coded("invalid_cursor", "Token usage detail cursor is invalid.");
  }
  const cut = context.projection.readCut();
  return readAgentRuntimeTokenUsageDetail({
    rootDir: context.rootDir,
    repoId,
    now: nowIso,
    range: context.range,
    member: context.member,
    ...(context.limit === undefined ? {} : { limit: context.limit }),
    ...(context.cursor === undefined ? {} : { cursor: context.cursor }),
    ...(context.cursorSecret === undefined ? {} : { cursorSecret: context.cursorSecret }),
    ...(context.maxUnpaginatedSessions === undefined ? {} : { maxUnpaginatedSessions: context.maxUnpaginatedSessions }),
    entityLabel: entityLabelOf(cut, context.projection),
    cut,
    projection: context.projection,
  });
}

export function agentRuntimeTokenUsageRangeOf(
  value: Readonly<Record<string, unknown>>,
): AgentRuntimeTokenUsageRange | null {
  if (value.range === undefined) return "today";
  return agentRuntimeTokenUsageRanges.includes(value.range as AgentRuntimeTokenUsageRange)
    ? (value.range as AgentRuntimeTokenUsageRange)
    : null;
}

export function agentRuntimeTokenUsageMemberOf(
  value: Readonly<Record<string, unknown>>,
): AgentRuntimeTokenUsageMemberIdentity | null {
  const fields = Object.keys(value).filter((field) => !["range", "limit", "cursor"].includes(field));
  if (fields.length !== 1 || !["agentId", "squadId"].includes(fields[0] ?? "")) return null;
  const id = typeof value[fields[0]!] === "string" && value[fields[0]!] !== "" ? (value[fields[0]!] as string) : null;
  return id === null ? null : fields[0] === "agentId" ? { kind: "agent", agentId: id } : { kind: "squad", squadId: id };
}

export function agentRuntimeTokenUsageReadHandlers(context: {
  readonly rootDir: string;
  readonly input?: {
    readonly repoId: string;
    readonly fleetCursorSecret?: () => string | Buffer | Uint8Array | undefined;
  };
  readonly cursorSecret?: string | Buffer | Uint8Array | (() => string | Buffer | Uint8Array | undefined);
  readonly now: () => string;
  readonly projection: Pick<
    TaskProjection,
    | "readCut"
    | "getEntity"
    | "readRuntimeDispatchPage"
    | "readTaskIndex"
    | "readDispatchLifecycle"
    | "readRuntimeSessionEventsByType"
    | "readTaskSubmissionOperation"
    | "readTaskOperation"
    | "readTaskCompletion"
    | "readEventList"
    | "readRuntimeDispatchesByAttemptGroup"
  >;
  readonly cellCodedError: (code: string, text: string) => Error;
}): {
  readonly "repo.agentRuntime.tokenUsage": (
    payload: Readonly<Record<string, unknown>>,
  ) => AgentRuntimeTokenUsageResult | CollaboratorTokenUsageResult;
  readonly "repo.agentRuntime.tokenUsageDetail": (
    payload: Readonly<Record<string, unknown>>,
    binding?: import("./repo-cell-types.ts").RepoCellBinding,
  ) => AgentRuntimeTokenUsageDetailResult;
} {
  return {
    "repo.agentRuntime.tokenUsage": (payload) => {
      const range = agentRuntimeTokenUsageRangeOf(payload);
      if (range === null)
        throw context.cellCodedError("invalid_command", "Token usage range must be today, 7d or 30d.");
      const { scopePersonId, filterPersonId, filterNodeId } = payload;
      const groupBy =
        payload.groupBy ??
        (scopePersonId !== undefined || filterPersonId !== undefined
          ? "person"
          : filterNodeId !== undefined
            ? "node"
            : null);
      if (groupBy === "person" || groupBy === "node") {
        const { sinceMs } = planTokenUsageWindow(new Date(context.now()), range);
        return collaboratorTokenUsageResult(
          context.projection,
          {
            startedAtGte: new Date(sinceMs).toISOString(),
            ...(typeof scopePersonId === "string" ? { scopePersonId } : {}),
            ...(typeof filterPersonId === "string" ? { filterPersonId } : {}),
            ...(typeof filterNodeId === "string" ? { filterNodeId } : {}),
          },
          groupBy,
        );
      }
      return agentRuntimeTokenUsageHandler({ ...context, repoId: context.input?.repoId ?? context.rootDir, range });
    },
    "repo.agentRuntime.tokenUsageDetail": (payload, binding) => {
      const range = agentRuntimeTokenUsageRangeOf(payload),
        member = agentRuntimeTokenUsageMemberOf(payload),
        repoId = context.input?.repoId ?? "local";
      if (range === null)
        throw context.cellCodedError("invalid_command", "Token usage range must be today, 7d or 30d.");
      if (member === null)
        throw context.cellCodedError(
          "invalid_command",
          "Token usage detail requires exactly one of agentId or squadId.",
        );
      const limit = payload.limit === undefined ? undefined : payload.limit,
        maxLimit = storageReadPolicy.defaultValue.pageSizes.standard;
      if (limit !== undefined && (!positiveInteger(limit) || limit > maxLimit))
        throw context.cellCodedError(
          "invalid_command",
          `Token usage detail limit must be an integer from 1 to ${maxLimit}.`,
        );
      const nowIso = context.now(),
        nowMs = Date.parse(nowIso),
        cursor = payload.cursor === undefined ? undefined : payload.cursor;
      let cursorSecret: Buffer | undefined;
      if (limit !== undefined || cursor !== undefined) {
        const rawSecret = context.cursorSecret ?? context.input?.fleetCursorSecret,
          resolvedSecret = cursorSecretBytesOrNull(typeof rawSecret === "function" ? rawSecret() : rawSecret);
        if (resolvedSecret === null)
          throw context.cellCodedError(
            "cursor_secret_unconfigured",
            "Token usage detail cursor signing secret is not configured.",
          );
        cursorSecret = resolvedSecret;
        if (
          cursor !== undefined &&
          (typeof cursor !== "string" ||
            !Number.isFinite(nowMs) ||
            !isValidTokenUsageDetailCursor(cursor, {
              repoId,
              nowMs,
              cursorSecret,
              pricingVersion: modelPricingVersion,
              pricingFingerprint: modelPricingFingerprint,
            }))
        )
          throw context.cellCodedError("invalid_cursor", "Token usage detail cursor is invalid.");
      }
      const isRemoteFleetRead =
        binding?.fleetReplicaPrincipal !== undefined ||
        (typeof binding?.source === "object" &&
          binding.source !== null &&
          "kind" in binding.source &&
          binding.source.kind === "node");
      return agentRuntimeTokenUsageDetailHandler({
        rootDir: context.rootDir,
        now: context.now,
        projection: context.projection,
        repoId,
        range,
        member,
        ...(limit === undefined ? {} : { limit }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(cursorSecret === undefined ? {} : { cursorSecret }),
        ...(isRemoteFleetRead ? { maxUnpaginatedSessions: maxLimit } : {}),
      });
    },
  };
}

function entityLabelOf(
  cut: { readonly status: string },
  projection: Pick<TaskProjection, "getEntity">,
): (squadId: string) => string | null {
  const labels = new Map<string, string | null>();
  return (squadId) => {
    if (cut.status !== "ready") return null;
    if (!labels.has(squadId)) {
      const value = projection.getEntity("squad", squadId)?.value;
      labels.set(squadId, typeof value?.name === "string" && value.name ? value.name : null);
    }
    return labels.get(squadId) ?? null;
  };
}

function taskOf(cut: { readonly status: string }, projection: Pick<TaskProjection, "readTaskIndex">): TaskLookup {
  const tasks = new Map<string, WorkRuleTask | undefined>(),
    batchLimit = storageReadPolicy.defaultValue.pageSizes.standard;
  const preload = (taskIds: Iterable<string>): void => {
    if (cut.status !== "ready") return;
    let pendingIds = [...new Set(taskIds)].filter((taskId) => !tasks.has(taskId));
    while (pendingIds.length > 0) {
      const nextParents = new Set<string>();
      for (let offset = 0; offset < pendingIds.length; offset += batchLimit) {
        const batch = pendingIds.slice(offset, offset + batchLimit),
          rows = projection.readTaskIndex({ taskIds: batch }).rows,
          byId = new Map(rows.map((row) => [row.taskId, row]));
        for (const taskId of batch) {
          const task = byId.get(taskId);
          tasks.set(taskId, task);
          if (task && task.taskClass !== "work" && task.parentTaskId !== null && !tasks.has(task.parentTaskId))
            nextParents.add(task.parentTaskId);
        }
      }
      pendingIds = [...nextParents];
    }
  };
  const lookup: ((taskId: string) => WorkRuleTask | undefined) & {
    preload?: (taskIds: Iterable<string>) => void;
  } = (taskId: string): WorkRuleTask | undefined => {
    if (cut.status !== "ready") return undefined;
    if (!tasks.has(taskId)) tasks.set(taskId, projection.readTaskIndex({ taskIds: [taskId] }).rows[0]);
    return tasks.get(taskId);
  };
  lookup.preload = preload;
  return lookup;
}

type MutableBucket = ReturnType<typeof buildTokenUsageBucketLadder>[number];

function accumulateBucket(
  buckets: readonly MutableBucket[],
  startedAt: string,
  model: string | null,
  metrics: EffectiveRuntimeMetrics | null,
  sinceMs: number,
  bucketMs: number,
  lifecycle: DispatchLifecycleSummary,
  price = dispatchCost(model, metrics),
): void {
  const bucket = buckets[tokenUsageBucketIndexOf(buckets.length, startedAt, sinceMs, bucketMs)];
  if (bucket === undefined) return;
  bucket.dispatchCount += 1;
  if (metrics) {
    bucket.inputTokens += metrics.inputTokens;
    bucket.cacheReadTokens += metrics.cacheReadTokens;
    bucket.cacheWriteTokens += metrics.cacheWriteTokens ?? 0;
    bucket.outputTokens += metrics.outputTokens;
    bucket.totalTokens += metrics.totalTokens;
    bucket.toolCallCount += metrics.toolCallCount;
    bucket.costUsd += price.costUsd;
  }
  const provenance = cacheWriteProvenanceOf(metrics);
  if (provenance === "unreported") bucket.cacheWriteUnreportedDispatches += 1;
  else if (provenance === "unitemized") bucket.cacheWriteUnitemizedDispatches += 1;
  const usage = usageOf(metrics, lifecycle);
  if (usage === "unavailable") bucket.usageUnavailableDispatches += 1;
  else if (usage === "reported") bucket.usageReportedDispatches += 1;
}

function accumulate(
  map: Map<string, UsageAccumulator>,
  key: string,
  name: string,
  header: UsageHeader,
  metrics: EffectiveRuntimeMetrics | null,
  lifecycle: DispatchLifecycleSummary,
  cost = dispatchCost(header.model ?? null, metrics),
): void {
  const accumulator = map.get(key) ?? { ...emptyAccumulator(), name };
  accumulator.sessions.add(header.runtimeSessionId);
  if (metrics) {
    accumulator.counters.inputTokens += metrics.inputTokens;
    accumulator.counters.cacheReadTokens += metrics.cacheReadTokens;
    accumulator.counters.cacheWriteTokens += metrics.cacheWriteTokens ?? 0;
    accumulator.counters.outputTokens += metrics.outputTokens;
    accumulator.counters.totalTokens += metrics.totalTokens;
    accumulator.counters.toolCallCount += metrics.toolCallCount;
    accumulator.counters.costUsd += cost.costUsd;
    accumulator.counters.unpricedTokens += cost.unpricedTokens;
  }
  const usage = usageOf(metrics, lifecycle);
  if (usage === "unavailable") accumulator.usageUnavailableDispatches += 1;
  else if (usage === "reported") accumulator.usageReportedDispatches += 1;
  const provenance = cacheWriteProvenanceOf(metrics);
  if (provenance === "unreported") accumulator.cacheWriteUnreportedDispatches += 1;
  else if (provenance === "unitemized") accumulator.cacheWriteUnitemizedDispatches += 1;
  map.set(key, accumulator);
}

function usageOf(
  metrics: EffectiveRuntimeMetrics | null,
  lifecycle: DispatchLifecycleSummary,
): AgentRuntimeTokenUsageSessionRow["usage"] {
  if (metrics) return metrics.usageUnavailable === true ? "unavailable" : "reported";
  return lifecycle.policy?.attemptSettled ? "unavailable" : "pending";
}

function sessionRowOf(
  header: UsageHeader,
  metrics: EffectiveRuntimeMetrics | null,
  endedAt: string | null,
  lifecycle: DispatchLifecycleSummary,
  evidence?: TokenUsageOutcomeEvidence,
): AgentRuntimeTokenUsageSessionRow {
  const startedMs = Date.parse(header.startedAt),
    endedMs = endedAt === null ? Number.NaN : Date.parse(endedAt),
    durationMs = Number.isFinite(startedMs) && Number.isFinite(endedMs) ? Math.max(0, endedMs - startedMs) : null;
  return {
    dispatchId: header.dispatchId,
    runtimeSessionId: header.runtimeSessionId,
    taskId: header.taskId,
    model: header.model ?? null,
    startedAt: header.startedAt,
    endedAt,
    durationMs,
    outcome: lifecycle.status === "pending" ? "unknown" : resolveTokenUsageOutcome(lifecycle.displayStatus, evidence),
    inputTokens: metrics?.inputTokens ?? 0,
    cacheReadTokens: metrics?.cacheReadTokens ?? 0,
    cacheWriteTokens: metrics?.cacheWriteTokens ?? 0,
    outputTokens: metrics?.outputTokens ?? 0,
    totalTokens: metrics?.totalTokens ?? 0,
    toolCallCount: metrics?.toolCallCount ?? 0,
    usage: usageOf(metrics, lifecycle),
  };
}

function cacheWriteProvenanceOf(metrics: EffectiveRuntimeMetrics | null): "unreported" | "unitemized" | null {
  if (metrics === null || metrics.usageUnavailable === true) return null;
  if (metrics.cacheWriteTokens !== undefined) return null;
  return metrics.raw !== undefined && cacheWriteTokensOfUsage(metrics.raw) !== null ? "unitemized" : "unreported";
}

function exitOccurredAt(summary: DispatchStreamSummary): string | null {
  let endedAt: string | null = null;
  for (const record of summary.records)
    if (record.kind === "process_exit" && typeof record.occurredAt === "string") endedAt = record.occurredAt;
  return endedAt;
}

function countersOf(accumulator: UsageAccumulator): AgentRuntimeTokenUsageTotals {
  return {
    sessionCount: accumulator.sessions.size,
    ...accumulator.counters,
    usageReportedDispatches: accumulator.usageReportedDispatches,
    usageUnavailableDispatches: accumulator.usageUnavailableDispatches,
    cacheWriteUnreportedDispatches: accumulator.cacheWriteUnreportedDispatches,
    cacheWriteUnitemizedDispatches: accumulator.cacheWriteUnitemizedDispatches,
  };
}

function emptyAccumulator(): UsageAccumulator {
  return {
    name: "",
    sessions: new Set<string>(),
    counters: {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      toolCallCount: 0,
      costUsd: 0,
      unpricedTokens: 0,
    },
    usageReportedDispatches: 0,
    usageUnavailableDispatches: 0,
    cacheWriteUnreportedDispatches: 0,
    cacheWriteUnitemizedDispatches: 0,
  };
}

function sessionOutcomesOf(
  accumulator: UsageAccumulator,
  sessionOutcome: ReadonlyMap<string, AgentRuntimeTokenUsageOutcome>,
): AgentRuntimeTokenUsageSessionOutcomes {
  let succeededSessions = 0,
    failedSessions = 0,
    cancelledSessions = 0;
  for (const id of accumulator.sessions) {
    const outcome = sessionOutcome.get(id);
    if (outcome === "succeeded") succeededSessions++;
    else if (outcome === "failed") failedSessions++;
    else if (outcome === "cancelled") cancelledSessions++;
  }
  return { succeededSessions, failedSessions, cancelledSessions };
}

type MemberRow = AgentRuntimeTokenUsageAgentRow | AgentRuntimeTokenUsageSquadRow | AgentRuntimeTokenUsageModelRow;
function compareRows(left: MemberRow, right: MemberRow): number {
  const keyOf = (row: MemberRow): string =>
    "agentId" in row ? row.agentId : "squadId" in row ? row.squadId : row.model;
  return right.totalTokens - left.totalTokens || keyOf(left).localeCompare(keyOf(right));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonNegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const nonNegativeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const positiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const isoTimestamp = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const nullableNonEmptyString = (value: unknown): value is string | null => value === null || nonEmptyString(value);

const totalsFields = [
  "sessionCount",
  "inputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "outputTokens",
  "totalTokens",
  "toolCallCount",
  "usageReportedDispatches",
  "usageUnavailableDispatches",
  "cacheWriteUnreportedDispatches",
  "cacheWriteUnitemizedDispatches",
  "unpricedTokens",
];

function hasTotalsFields(value: Record<string, unknown>): boolean {
  return totalsFields.every((field) => nonNegativeInteger(value[field])) && nonNegativeNumber(value.costUsd);
}
function validTotals(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 13 && hasTotalsFields(value);
}
function validBucket(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 13 &&
    isoTimestamp(value.bucketStart) &&
    nonNegativeInteger(value.dispatchCount) &&
    ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "totalTokens", "toolCallCount"].every(
      (field) => nonNegativeInteger(value[field]),
    ) &&
    [
      "usageReportedDispatches",
      "usageUnavailableDispatches",
      "cacheWriteUnreportedDispatches",
      "cacheWriteUnitemizedDispatches",
    ].every((field) => nonNegativeInteger(value[field])) &&
    nonNegativeNumber(value.costUsd)
  );
}
function validMember(value: unknown): boolean {
  return (
    isRecord(value) &&
    ((value.kind === "agent" &&
      Object.keys(value).length === 3 &&
      nonEmptyString(value.agentId) &&
      nonEmptyString(value.agentName)) ||
      (value.kind === "squad" &&
        Object.keys(value).length === 3 &&
        nonEmptyString(value.squadId) &&
        nonEmptyString(value.squadName)))
  );
}
function validSessionRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 15 &&
    nonEmptyString(value.dispatchId) &&
    nonEmptyString(value.runtimeSessionId) &&
    nullableNonEmptyString(value.taskId) &&
    nullableNonEmptyString(value.model) &&
    isoTimestamp(value.startedAt) &&
    nullableNonEmptyString(value.endedAt) &&
    (value.durationMs === null || nonNegativeInteger(value.durationMs)) &&
    tokenUsageOutcomeWords.includes(value.outcome as AgentRuntimeTokenUsageOutcome) &&
    ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "totalTokens", "toolCallCount"].every(
      (field) => nonNegativeInteger(value[field]),
    ) &&
    ["reported", "unavailable", "pending"].includes(String(value.usage))
  );
}
function sharedResultFields(value: Record<string, unknown>): boolean {
  return (
    value.ok === true &&
    ["ready", "pending"].includes(String(value.status)) &&
    agentRuntimeTokenUsageRanges.includes(value.range as AgentRuntimeTokenUsageRange) &&
    isoTimestamp(value.since) &&
    positiveInteger(value.bucketMs) &&
    validTotals(value.totals) &&
    Array.isArray(value.buckets) &&
    value.buckets.every(validBucket) &&
    isRecord(value.pricing) &&
    Object.keys(value.pricing).length === 1 &&
    nonEmptyString(value.pricing.version) &&
    nonNegativeInteger(value.watermark) &&
    nonNegativeInteger(value.sourceRevision)
  );
}

export function validateAgentRuntimeTokenUsage(value: unknown): readonly string[] {
  if (isRecord(value) && value.groupBy !== undefined) return validateCollaboratorTokenUsage(value);
  const validRow = (row: unknown, keys: number, ...labels: readonly string[]): boolean =>
    isRecord(row) &&
    Object.keys(row).length === keys &&
    labels.every((label) => nonEmptyString(row[label])) &&
    hasTotalsFields(row) &&
    sessionOutcomeFields.every((field) => nonNegativeInteger(row[field]));
  return isRecord(value) &&
    Object.keys(value).length === 20 &&
    sharedResultFields(value) &&
    isRecord(value.previous) &&
    Object.keys(value.previous).length === 3 &&
    isoTimestamp(value.previous.since) &&
    isoTimestamp(value.previous.until) &&
    validTotals(value.previous.totals) &&
    Array.isArray(value.agents) &&
    value.agents.every((row) => validRow(row, 18, "agentId", "agentName")) &&
    Array.isArray(value.squads) &&
    value.squads.every((row) => validRow(row, 18, "squadId", "squadName")) &&
    Array.isArray(value.models) &&
    value.models.length <= tokenUsageInsightLimits.models &&
    value.models.every((row) => validRow(row, 17, "model")) &&
    validTokenUsageInsights(value, (value.buckets as readonly unknown[]).length)
    ? []
    : ["agent runtime token usage is invalid"];
}

function validDetailPage(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    positiveInteger(value.limit) &&
    value.limit <= storageReadPolicy.defaultValue.pageSizes.standard &&
    nullableNonEmptyString(value.cursor) &&
    nullableNonEmptyString(value.nextCursor)
  );
}

export function validateAgentRuntimeTokenUsageDetail(value: unknown): readonly string[] {
  const hasPage = isRecord(value) && Object.hasOwn(value, "page");
  return isRecord(value) &&
    Object.keys(value).length === (hasPage ? 13 : 12) &&
    sharedResultFields(value) &&
    validMember(value.member) &&
    Array.isArray(value.sessions) &&
    value.sessions.every(validSessionRow) &&
    (!hasPage || validDetailPage(value.page))
    ? []
    : ["agent runtime token usage detail is invalid"];
}

export function serializeAgentRuntimeTokenUsage(value: unknown): string {
  const errors = validateAgentRuntimeTokenUsage(value);
  if (errors.length) throw new Error(errors.join("; "));
  return `${JSON.stringify(value)}\n`;
}

export function serializeAgentRuntimeTokenUsageDetail(value: unknown): string {
  const errors = validateAgentRuntimeTokenUsageDetail(value);
  if (errors.length) throw new Error(errors.join("; "));
  return `${JSON.stringify(value)}\n`;
}

// A projection object belongs to one reader generation. Keep one bounded window
// per generation, so rollback, eviction and detach cannot resurrect an older cut.
type LiveRow = { row: DispatchProjectionRow; header: UsageHeader; lifecycle: DispatchLifecycleSummary; index: number };
type UsageEntry = {
  key: string;
  lower: number;
  upper: number;
  watermark: number;
  revision: number;
  base: AgentRuntimeTokenUsageResult;
  live: LiveRow[];
  previousCosts: number[];
  overlay: ReturnType<typeof prepareOverlay> | null;
};
const usageCache = new WeakMap<TokenUsageProjection, UsageEntry>();
type Writable<T> = { -readonly [K in keyof T]: Writable<T[K]> };
type MutableUsage = Writable<AgentRuntimeTokenUsageResult>;
type Fact = TokenUsageDispatchFact & { readonly squadId: string | null };
const providerKey = (f: { kindId: string | null; instanceId: string }) => (f.kindId ?? "unknown") + "\0" + f.instanceId;
function addDuration(a: number | null, b: number | null) {
  return b === null ? a : (a ?? 0) + b;
}

// Membership, attribution and lifecycle outcomes are fixed at a cut. Live
// metrics can only increase a zero contribution. Keep the leaderboard plus
// every candidate that can enter it, including series hidden in "other".
function prepareOverlay(facts: Fact[], live: LiveRow[], taskOf: TaskLookup, base: AgentRuntimeTokenUsageResult) {
  const indexes = new Set(live.map((item) => item.index));
  const current = live.filter((item) => item.index >= 0);
  const dynamic = current.map((item) => facts[item.index]!);
  const activeSessions = new Set(dynamic.map((f) => f.runtimeSessionId));
  const sessions = new Map<
    string,
    { latest: Fact; start: string; tokens: number; tools: number; duration: number | null; reported: boolean }
  >();
  const works = new Map<string, WorkRuleTask | null>();
  const workOf = (id: string) => {
    if (!works.has(id)) works.set(id, workRootWalk(id, taskOf));
    return works.get(id) ?? null;
  };
  const taskGroups = new Map<string, Fact[]>(),
    workGroups = new Map<string, Fact[]>();
  const providers = new Map<string, AgentRuntimeTokenUsageUnreportedProvider>();
  for (const f of dynamic) {
    if (f.taskId) {
      taskGroups.set(f.taskId, []);
      const work = workOf(f.taskId);
      if (work) workGroups.set(work.taskId, []);
    }
    providers.set(providerKey(f), { kindId: f.kindId ?? "unknown", instanceId: f.instanceId, dispatchCount: 0 });
  }
  const series = (kind: "agents" | "models") => {
    const key = (f: Fact) => (kind === "agents" ? f.agentId : f.model);
    const needed = new Set([...dynamic.map(key), ...base.trend[kind].map((s) => s.key)]);
    const rows = new Map<string, Writable<AgentRuntimeTokenUsageTrendSeries>>();
    for (const f of facts) {
      const id = key(f);
      if (id === null || !needed.has(id) || f.bucketIndex < 0) continue;
      const row = rows.get(id) ?? {
        key: id,
        name: kind === "agents" ? (f.agentName ?? id) : id,
        totalTokens: new Array<number>(base.buckets.length).fill(0),
      };
      row.totalTokens[f.bucketIndex]! += f.totalTokens;
      rows.set(id, row);
    }
    return [...rows.values()];
  };
  // Preserve IEEE-754 addition order when a running attempt precedes a priced
  // settlement. Store only numeric suffixes; a negative slot denotes a live cost.
  const costs = new Map<string, number[]>();
  for (const [index, f] of facts.entries()) {
    const session = sessions.get(f.runtimeSessionId) ?? {
      latest: f,
      start: f.startedAt,
      tokens: 0,
      tools: 0,
      duration: null,
      reported: false,
    };
    const delta = Date.parse(f.startedAt) - Date.parse(session.latest.startedAt);
    if (delta > 0 || (delta === 0 && f.dispatchId > session.latest.dispatchId)) session.latest = f;
    if (Date.parse(f.startedAt) < Date.parse(session.start)) session.start = f.startedAt;
    session.tokens += f.totalTokens;
    session.tools += f.toolCallCount;
    session.duration = addDuration(session.duration, f.durationMs);
    session.reported ||= f.usage === "reported";
    sessions.set(f.runtimeSessionId, session);
    const work = f.taskId ? workOf(f.taskId) : null;
    if (f.taskId) taskGroups.get(f.taskId)?.push(f);
    if (work) workGroups.get(work.taskId)?.push(f);
    const provider = providers.get(providerKey(f));
    if (provider && f.usage === "unavailable")
      providers.set(providerKey(f), { ...provider, dispatchCount: provider.dispatchCount + 1 });
    const cost = indexes.has(index) ? -index - 1 : dispatchCost(f.model, f).costUsd;
    if (cost !== 0) {
      for (const key of costKeys(f, work?.taskId)) {
        if (!key) continue;
        const seq = costs.get(key) ?? [0];
        if (cost > 0 && seq.length === 1) seq[0]! += cost;
        else seq.push(cost);
        costs.set(key, seq);
      }
    }
  }
  const sizes: number[] = [],
    active = [];
  let duration = 0,
    tools = 0;
  for (const [id, s] of sessions) {
    tools += s.tools;
    duration += s.duration ?? 0;
    if (activeSessions.has(id))
      active.push({ id, ...s, title: s.latest.taskId === null ? null : (taskOf(s.latest.taskId)?.title ?? null) });
    else if (s.reported) sizes.push(s.tokens);
  }
  sizes.sort((a, b) => a - b);
  const summarize = (group: Fact[]) => tokenUsageInsights({ facts: group, taskOf, workOf, bucketCount: 0 });
  return {
    tasks: [...taskGroups.values()].map((group) => summarize(group).tasks[0]!),
    works: [...workGroups.values()].map((group) => summarize(group).works[0]!),
    series: { agents: series("agents"), models: series("models") },
    providers: [...providers.values()],
    active,
    duration,
    tools,
    slots: dynamic.map((f, i) => ({
      index: current[i]!.index,
      bucket: f.bucketIndex,
      work: f.taskId ? workOf(f.taskId)?.taskId : undefined,
    })),
    costs: [...costs].filter(([, seq]) => seq.length > 1),
    sizes,
    count: sessions.size,
  };
}

function costKeys(f: Fact, work?: string) {
  return [
    "*",
    "b" + f.bucketIndex,
    f.agentId && "a" + f.agentId,
    f.squadId && "s" + f.squadId,
    f.model && "m" + f.model,
    f.taskId && "t" + f.taskId,
    work && "w" + work,
  ];
}

function overlayCounters(
  target: Writable<AgentRuntimeTokenUsageTotals> | MutableBucket,
  item: LiveRow,
  metrics: EffectiveRuntimeMetrics | null,
) {
  if (item.lifecycle.policy?.attemptSettled) target.usageUnavailableDispatches--;
  const usage = usageOf(metrics, item.lifecycle);
  if (usage === "reported") target.usageReportedDispatches++;
  if (usage === "unavailable") target.usageUnavailableDispatches++;
  if (!metrics) return;
  target.inputTokens += metrics.inputTokens;
  target.outputTokens += metrics.outputTokens;
  target.cacheReadTokens += metrics.cacheReadTokens;
  target.cacheWriteTokens += metrics.cacheWriteTokens ?? 0;
  target.totalTokens += metrics.totalTokens;
  target.toolCallCount += metrics.toolCallCount;
  const provenance = cacheWriteProvenanceOf(metrics);
  if (provenance === "unreported") target.cacheWriteUnreportedDispatches++;
  if (provenance === "unitemized") target.cacheWriteUnitemizedDispatches++;
  if ("unpricedTokens" in target)
    target.unpricedTokens += dispatchCost(item.header.model ?? null, metrics).unpricedTokens;
}

function renderUsage(entry: UsageEntry, rootDir: string, until: number): AgentRuntimeTokenUsageResult {
  const result = structuredClone(entry.base) as MutableUsage;
  result.previous.until = new Date(until).toISOString();
  const data = entry.overlay;
  if (!entry.live.length) return result;
  const agents = new Map(result.agents.map((r) => [r.agentId, r])),
    squads = new Map(result.squads.map((r) => [r.squadId, r])),
    models = new Map(result.models.map((r) => [r.model, r]));
  const tasks = new Map(result.tasks.map((r) => [r.taskId, r])),
    works = new Map(result.works.map((r) => [r.workId, r]));
  const providers = new Map(result.unreported.map((r) => [providerKey(r), r]));
  const active = new Map(data?.active.map((s) => [s.id, { ...s }]));
  const series = structuredClone(data?.series);
  const trends = {
    agents: new Map(series?.agents.map((r) => [r.key, r])),
    models: new Map(series?.models.map((r) => [r.key, r])),
  };
  for (const row of data?.tasks ?? []) tasks.set(row.taskId, { ...row });
  for (const row of data?.works ?? []) works.set(row.workId, { ...row });
  for (const row of data?.providers ?? []) providers.set(providerKey(row), { ...row });
  const costs = new Map<number, number>(),
    previous: number[] = [];
  const slots = new Map(data?.slots.map((slot) => [slot.index, slot]));
  let duration = data?.duration ?? 0,
    tools = data?.tools ?? 0;
  for (const [i, item] of entry.live.entries()) {
    const {
      header: h,
      metrics,
      endedAt,
      lifecycle,
      evidence,
    } = resolveLiveDispatchEntry(rootDir, item.row, item.header, item.lifecycle);
    const price = dispatchCost(h.model ?? null, metrics).costUsd;
    if (item.index < 0) {
      overlayCounters(result.previous.totals, item, metrics);
      previous[i] = price;
      continue;
    }
    const slot = slots.get(item.index)!;
    costs.set(item.index, price);
    const fact = sessionRowOf(h, metrics, endedAt, lifecycle, evidence);
    const amount = fact.totalTokens;
    overlayCounters(result.totals, item, metrics);
    if (slot.bucket >= 0) overlayCounters(result.buckets[slot.bucket]!, item, metrics);
    if (h.agentId) overlayCounters(agents.get(h.agentId)!, item, metrics);
    if (h.squadId) overlayCounters(squads.get(h.squadId)!, item, metrics);
    if (h.model) overlayCounters(models.get(h.model)!, item, metrics);
    if (h.taskId) tasks.get(h.taskId)!.totalTokens += amount;
    if (slot.work) works.get(slot.work)!.totalTokens += amount;
    if (fact.usage === "unavailable") providers.get(providerKey({ ...h, kindId: h.kindId ?? null }))!.dispatchCount++;
    for (const kind of ["agents", "models"] as const) {
      const key = kind === "agents" ? h.agentId : h.model;
      if (key && slot.bucket >= 0) trends[kind].get(key)!.totalTokens[slot.bucket]! += amount;
    }
    const session = active.get(h.runtimeSessionId)!;
    result.outcomes.find((row) => row.outcome === session.latest.outcome)!.totalTokens += amount;
    session.tokens += amount;
    session.tools += fact.toolCallCount;
    session.reported ||= fact.usage === "reported";
    if (session.duration === null && fact.durationMs !== null) result.sessions.timedSessions++;
    session.duration = addDuration(session.duration, fact.durationMs);
    duration += fact.durationMs ?? 0;
    tools += fact.toolCallCount;
  }
  if (entry.previousCosts.length)
    result.previous.totals.costUsd = entry.previousCosts.reduce((sum, n) => sum + (n < 0 ? previous[-n - 1]! : n), 0);
  result.models.sort(compareRows).splice(tokenUsageInsightLimits.models);
  if (!data || !series) return result;
  for (const [key, seq] of data.costs) {
    const id = key.slice(1);
    const target =
      key === "*"
        ? result.totals
        : key[0] === "a"
          ? agents.get(id)
          : key[0] === "s"
            ? squads.get(id)
            : key[0] === "m"
              ? models.get(id)
              : key[0] === "t"
                ? tasks.get(id)
                : key[0] === "w"
                  ? works.get(id)
                  : result.buckets[Number(id)];
    if (target) target.costUsd = seq.reduce((sum, n) => sum + (n < 0 ? costs.get(-n - 1)! : n), 0);
  }
  result.agents.sort(compareRows);
  result.squads.sort(compareRows);
  result.tasks = [...tasks.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || a.taskId.localeCompare(b.taskId))
    .slice(0, tokenUsageInsightLimits.tasks);
  result.works = [...works.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || a.workId.localeCompare(b.workId))
    .slice(0, tokenUsageInsightLimits.works);
  result.unreported = [...providers.values()]
    .filter((p) => p.dispatchCount > 0)
    .sort(
      (a, b) =>
        b.dispatchCount - a.dispatchCount ||
        a.kindId.localeCompare(b.kindId) ||
        a.instanceId.localeCompare(b.instanceId),
    )
    .slice(0, tokenUsageInsightLimits.unreportedProviders);
  for (const kind of ["agents", "models"] as const) {
    const total = (r: AgentRuntimeTokenUsageTrendSeries) => r.totalTokens.reduce((a, b) => a + b, 0);
    const named = series[kind]
      .filter((r) => total(r) > 0)
      .sort((a, b) => total(b) - total(a) || a.key!.localeCompare(b.key!))
      .slice(0, tokenUsageInsightLimits.trendSeries);
    const rest = result.buckets.map((b, i) => b.totalTokens - named.reduce((sum, r) => sum + r.totalTokens[i]!, 0));
    if (rest.some((n) => n > 0)) named.push({ key: null, name: "", totalTokens: rest });
    result.trend[kind] = named;
  }
  const stats = result.sessions,
    top = new Map(stats.top.map((s) => [s.runtimeSessionId, s]));
  const sizes: number[] = [];
  for (const s of active.values()) {
    const f = s.latest;
    if (s.tokens > 0)
      top.set(s.id, {
        runtimeSessionId: s.id,
        agentId: f.agentId,
        agentName: f.agentName,
        taskId: f.taskId,
        taskTitle: s.title,
        model: f.model,
        startedAt: s.start,
        durationMs: s.duration,
        outcome: f.outcome,
        totalTokens: s.tokens,
        toolCallCount: s.tools,
      });
    if (s.reported) {
      sizes.push(s.tokens);
      const bin = stats.distribution.find((b) => b.ceiling === null || s.tokens < b.ceiling)!;
      bin.sessionCount++;
      bin.totalTokens += s.tokens;
    }
  }
  for (const s of data.active)
    if (s.reported) {
      const bin = stats.distribution.find((b) => b.ceiling === null || s.tokens < b.ceiling)!;
      bin.sessionCount--;
      bin.totalTokens -= s.tokens;
    }
  stats.top = [...top.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || a.runtimeSessionId.localeCompare(b.runtimeSessionId))
    .slice(0, tokenUsageInsightLimits.topSessions);
  stats.reportedSessions = data.sizes.length + sizes.length;
  stats.averageTokens = stats.reportedSessions
    ? Math.round(stats.distribution.reduce((sum, b) => sum + b.totalTokens, 0) / stats.reportedSessions)
    : 0;
  stats.averageToolCalls = Math.round(tools / data.count);
  stats.averageDurationMs = stats.timedSessions ? Math.round(duration / stats.timedSessions) : null;
  const rank = (share: number) => {
    const i = Math.max(0, Math.ceil(stats.reportedSessions * share) - 1),
      start = Math.max(0, i - sizes.length);
    return (
      data.sizes
        .slice(start, i + 1)
        .concat(sizes)
        .sort((a, b) => a - b)[i - start] ?? 0
    );
  };
  stats.medianTokens = rank(0.5);
  stats.p90Tokens = rank(0.9);
  stats.maxTokens = rank(1);
  return result;
}
