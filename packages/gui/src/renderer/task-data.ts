import { guiInteractionPolicy } from "../api/renderer-dto.ts";
import { useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { WorkIndexRead, WorkTopologyRead } from "../api/renderer-dto.ts";
import { harnessClient, type TaskListSuccess, type TaskQueryFacets } from "./api-client.ts";
import { agendaQueryKeys } from "./agenda-data.ts";
import { observeTailRequest, recordOf, stringOf } from "./daemon-observe-model.ts";
import { eventsQueryKeys } from "./overview-data.ts";
import { runtimeQueryKeys } from "./agent-runtime-client.ts";
import { LEDGER_PROBE_FOCUS_REFETCH, QUERY_PACING_MS } from "./query-pacing.ts";
import { workspaceSummaryQueryKeys } from "./workspace-summary-data.ts";
import { repositoryReadFrame } from "./repository-read-frame.ts";

export const TASK_LIST_PAGE_LIMIT = guiInteractionPolicy.defaultValue.pageSizes.tasks;

/**
 * 单次刷新的续读页预算(受控快读水化的上限保护,F-45297836):水化沿游标顺序补页,
 * 每页严格等上一页回来,单次刷新最多这么多个分页请求;预算耗尽时切面保持 pending,
 * 交回探针节拍(10s)继续——断网或坏游标最坏也只是「每个探针节拍一串有界请求」,
 * 不存在失控 drain。12 页 × 500 行 = 6,000 行,是当前台账规模(2,826)的两倍余量。
 */
export const HYDRATION_PAGE_BUDGET = guiInteractionPolicy.defaultValue.pages.taskHydration;

/**
 * 首屏活跃切片的状态集:daemon 台账状态词(taskStatusWords,daemon 协议词表)里的
 * 全部非终态。done/cancelled 是终态;unknown 不是 daemon 过滤词,认不出状态的行由
 * 完整切面兜住,切片不追。
 */
const ACTIVE_TASK_STATUSES = ["planned", "active", "submitted", "blocked", "in_review"] as const;

export const taskQueryKeys = {
  all: (repoId: string) => ["tasks", repoId] as const,
  list: (repoId: string) => ["tasks", repoId, "list"] as const,
  activeSlice: (repoId: string) => ["tasks", repoId, "active-slice"] as const,
  wip: (repoId: string) => ["tasks", repoId, "wip"] as const,
  works: (repoId: string) => ["tasks", repoId, "works"] as const,
  topology: (repoId: string, workRootTaskId: string) => ["tasks", repoId, "topology", workRootTaskId] as const,
  briefs: (repoId: string) => ["tasks", repoId, "briefs"] as const,
  document: (repoId: string, taskId: string, path: string) => ["tasks", repoId, taskId, "document", path] as const,
  documentList: (repoId: string, taskId: string) => ["tasks", repoId, taskId, "document-list"] as const,
  submissionArtifacts: (repoId: string, taskId: string) => ["tasks", repoId, taskId, "submission-artifacts"] as const,
  deliveryDiff: (repoId: string, taskId: string) => ["tasks", repoId, taskId, "delivery-diff"] as const,
  rework: (repoId: string, taskId: string) => ["tasks", repoId, taskId, "rework"] as const,
};

export function useTaskWipQuery(repoId: string | null, enabled: boolean) {
  const selectedRepoId = repoId ?? "unselected";
  return useQuery({
    queryKey: taskQueryKeys.wip(selectedRepoId),
    queryFn: () => harnessClient.getTaskWip({ repoId: selectedRepoId }),
    enabled: repoId !== null && enabled,
    staleTime: 10_000,
  });
}

/** 工作索引(daemon `repo.works.index`):工作根与任务所属工作,随台账切面换代(invalidateLedgerDependents)。 */
export function useWorkIndexQuery(
  repoId: string | null,
  scopePersonId: string | null = null,
): UseQueryResult<WorkIndexRead, Error> {
  const selectedRepoId = repoId ?? "unselected";
  return useQuery({
    queryKey: [...taskQueryKeys.works(selectedRepoId), ...(scopePersonId === null ? [] : [scopePersonId])],
    queryFn: () =>
      harnessClient.getWorkIndex({ repoId: selectedRepoId, ...(scopePersonId === null ? {} : { scopePersonId }) }),
    enabled: repoId !== null,
    staleTime: 10_000,
  });
}

/** One work's topology is refreshed by the same accepted-ledger-cut invalidation as task reads. */
export function useWorkTopologyQuery(
  repoId: string | null,
  workRootTaskId: string,
  enabled = true,
): UseQueryResult<WorkTopologyRead, Error> {
  const selectedRepoId = repoId ?? "unselected";
  return useQuery({
    queryKey: taskQueryKeys.topology(selectedRepoId, workRootTaskId),
    queryFn: () => harnessClient.getWorkTopology({ repoId: selectedRepoId, workRootTaskId }),
    enabled: repoId !== null && workRootTaskId.length > 0 && enabled,
    staleTime: 10_000,
  });
}

export function taskListQuery(repoId: string) {
  return {
    queryKey: taskQueryKeys.list(repoId),
    queryFn: () => readTaskList(repoId),
    staleTime: 10_000,
    refetchInterval: QUERY_PACING_MS.ledgerProbe,
    // This list is the one ledger probe: its interval and an immediate re-probe on focus are what
    // advance the cut, and a changed cut fans out to every dependent read (invalidateLedgerDependents).
    // Dependent reads therefore need neither their own timer nor their own focus refetch.
    refetchOnWindowFocus: LEDGER_PROBE_FOCUS_REFETCH,
  };
}

/**
 * 台账读取形态(W6 Goal 的演进版:支持 cursor/limit 的读面不得被消费成「失控 drain」)。
 *
 * 刷新先按缓存里的上一份切面决定第一读(游标续读 / 重启 / `changedAfterRevision` 增量),
 * 然后在**同一刷新内**沿游标顺序把剩余页拉完——受控快读水化(F-45297836:旧形态把
 * 续读交给探针节拍,6 页需多个周期)。每页严格等上一页回来,单次刷新的页请求
 * 上限是 `HYDRATION_PAGE_BUDGET`,这就是防失控 drain 的门;预算耗尽就带着 pending
 * 切面交回探针节拍继续。三种首读形态:
 *   - 上一份还带着 `page.nextCursor` → 沿游标续读下一页(cursor 就是续读状态,
 *     存在 react-query 缓存里,不需要模块级可变变量);
 *   - 没有上一份 → 读第一页,重新开始水化;
 *   - 上一份存在(ready 或 pending)→ 读一页 `changedAfterRevision` 增量;
 *     增量被截断时同样进入快读续读。
 *
 * 投影追赶中(cut pending)与 ready 同样走增量:daemon 报的 watermark 就是它已
 * 应用到的位置,rows 相对该水位完整,增量读从上一水位起即可;pending 期间不再
 * 每 10s 重读整页 500 行。`status` 原样透传,侧栏继续显示「正在追赶」。
 * 未读完的切面 `status` 一律是 `pending`,每行 freshness 落成 `stale-but-usable`
 * (task-adapter),所以"还没读完"在界面上是显形的。
 */
export async function readTaskList(
  repoId: string,
  previous?: TaskListSuccess,
  scope: Pick<
    TaskQueryFacets,
    "scopePersonId" | "filterPersonId" | "filterNodeId" | "involvement" | "attestationOnly"
  > = {},
): Promise<TaskListSuccess> {
  const resumeCursor = previous?.page?.nextCursor ?? null;
  let cut: TaskListSuccess;
  if (previous && resumeCursor !== null) {
    cut = joinLedgerCut(previous, await readTaskPage(repoId, { ...scope, cursor: resumeCursor }), "resume");
  } else if (!previous) {
    cut = joinLedgerCut(undefined, await readTaskPage(repoId, scope), "restart");
  } else {
    const delta = await readTaskPage(repoId, { ...scope, changedAfterRevision: previous.watermark });
    const regressed = delta.watermark < previous.watermark || delta.sourceRevision < previous.sourceRevision;
    cut = regressed
      ? joinLedgerCut(undefined, await readTaskPage(repoId, scope), "restart")
      : joinLedgerCut(previous, delta, "delta");
  }
  // 受控快读水化:沿游标顺序补完剩余页。终止条件:预算耗尽(pages 每轮严格 +1,
  // 上界 HYDRATION_PAGE_BUDGET)或读完成(nextCursor 为空);任何一页出错整个
  // 刷新失败,无内部重试,交回 react-query 的重试与下一探针节拍。
  for (let pages = 1; cut.page?.nextCursor != null && pages < HYDRATION_PAGE_BUDGET; pages += 1) {
    cut = joinLedgerCut(cut, await readTaskPage(repoId, { ...scope, cursor: cut.page.nextCursor }), "resume");
  }
  return cut;
}

type LedgerReadFacets = Omit<TaskQueryFacets, "limit">;

async function readTaskPage(repoId: string, facets: LedgerReadFacets): Promise<TaskListSuccess> {
  return harnessClient.getTasks({ repoId, ...facets, limit: TASK_LIST_PAGE_LIMIT });
}

/**
 * 把新读到的一页并进已有切面。不变量:**rows 相对所报 watermark 是完整的**——这是
 * 后续 `changedAfterRevision` 增量读正确的前提。原实现靠"整段读必须落在同一个 cut,
 * 否则抛错重来"保证它;跨刷新续读不可能落在同一个 cut,所以改成:
 *
 *   - 增量(`delta`)把水位锚定在**它自己那页的 cut**上,被截断也推进:截断的只是行
 *     集分页,(W_old, C1] 的变更行会在整条续读序列里到齐(首页截断的部分由后续页按
 *     id 覆盖),C1 之后落笔、游标已越过的行由下一轮增量补齐。旧口径要求增量"一页读完"
 *     才推进,投影重定基(explicit rebuild 把全部行 revision 重排)后 changed-since-旧锚点
 *     的行集永久超过一页,水位被钉死在重建中途的锚点,侧栏事件数与 cut 扇出一起冻结
 *     (2026-10-15 现场:侧栏 13,824,台账 175,911,不重启不恢复)。
 *   - 未读完(`resume`)只担保最老的那个水位:取 min。
 *   - 游标是不可变主键 task_id,续读期间任何已存在 task 的改动都不会被跳过;续读期间
 *     新建的 task 其 revision 必然大于所报水位,由随后的增量读补齐。
 *
 * **行集完整性是切面属性,不是单次读的属性。** `invalidRows` 是 daemon 按**这一页**判
 * 定并隔离的行,直接用 `read.invalidRows` 覆盖会把「整段切面缺了多少行」缩小成「最后一页
 * 缺了多少行」:按 500 行分页时第一页可能隔离 499 行、末页 468 行,报出去的就只剩 468;
 * 一个没有变更行的增量(`changedAfterRevision` 返回空)更是直接归零,于是 10s 探针节拍
 * 内界面又声称「落后 0 / 共 N」。所以这里按切面累加,且**只有 restart 能清零**——只有
 * 从零重读第一页时,上一份切面的行集才真的被丢弃。delta 与 resume 只增不减:它们读的是
 * 同一份行集的补充页,已经观察到的残缺不会因为这一页恰好干净而消失。
 */
export function joinLedgerCut(
  previous: TaskListSuccess | undefined,
  read: TaskListSuccess,
  mode: "restart" | "resume" | "delta",
): TaskListSuccess {
  const complete = (read.page?.nextCursor ?? null) === null;
  const base = mode === "restart" ? undefined : previous;
  const rows = new Map((base?.rows ?? []).map((row) => [row.taskId, row]));
  for (const row of read.rows) rows.set(row.taskId, row);
  const advanced = base === undefined || mode === "delta";
  const watermark = advanced ? read.watermark : Math.min(base.watermark, read.watermark);
  const sourceRevision = advanced ? read.sourceRevision : Math.min(base.sourceRevision, read.sourceRevision);
  return {
    ...repositoryReadFrame(advanced || read.watermark < base.watermark ? read : base),
    ok: true,
    status: complete ? read.status : "pending",
    warnings: read.warnings,
    invalidRows: mergedInvalidRows(base, read, mode),
    watermark,
    sourceRevision,
    rows: [...rows.values()].sort((left, right) => compareTaskId(left.taskId, right.taskId)),
    ...(complete || read.page === undefined ? {} : { page: read.page }),
  };
}

/**
 * 切面的隔离行集:按 `taskId` 去重累加,`restart` 从空集重来。同一 task 只留一条(首条
 * 诊断),因为界面的问题始终是「这份行集少了多少个 task」,重复诊断不改变这个数。
 *
 * 反过来,这一读**服出来了**的 task 必须从集合里移除:它不再缺失,留着就会让「不完整」
 * 永远粘住——版本门修复后重放一遍,被隔离的行会作为变更行回到 `read.rows`,此时仍报
 * 「4,380 行被隔离」就是新的假话。
 */
function mergedInvalidRows(
  base: TaskListSuccess | undefined,
  read: TaskListSuccess,
  mode: "restart" | "resume" | "delta",
): TaskListSuccess["invalidRows"] {
  if (mode === "restart" || base === undefined) return read.invalidRows;
  const served = new Set(read.rows.map((row) => row.taskId)),
    merged = new Map(base.invalidRows.filter((row) => !served.has(row.taskId)).map((row) => [row.taskId, row]));
  for (const row of read.invalidRows) if (!merged.has(row.taskId)) merged.set(row.taskId, row);
  return [...merged.values()];
}

/** 台账行序:daemon 的 keyset 分页按 task_id 升序发页,合并后必须还是同一个序。 */
function compareTaskId(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * 首屏还没有任何切面时,重试期间的失败原因。react-query 只在重试用尽后才给出 `error`,
 * 期间界面会一直停在「正在读取」;有切面后以 `error` 为准,不拿一次抖动盖掉已读到的数据。
 */
export function firstReadFailure(
  query: Pick<UseQueryResult<unknown, Error>, "data" | "failureReason">,
): Error | undefined {
  return query.data === undefined ? (query.failureReason ?? undefined) : undefined;
}

export function useTasksQuery(repoId: string | null) {
  const queryClient = useQueryClient(),
    selectedRepoId = repoId ?? "unselected",
    queryKey = taskQueryKeys.list(selectedRepoId);
  return useQuery({
    ...taskListQuery(selectedRepoId),
    queryFn: () => readTaskList(selectedRepoId, queryClient.getQueryData<TaskListSuccess>(queryKey)),
    enabled: repoId !== null,
  });
}

/**
 * 首屏合并:完整切面在前、活跃切片补缺。同 id 冲突时**完整切面的行胜出**——完整
 * 切面由探针增量持续更新,切片在切面 ready 后就停读,让切片胜出会把它覆盖的行
 * 冻结在停读那一刻。两侧都未落地时返回空数组,首屏行集随任一侧到达渐进成形。
 */
export function mergeTaskRows(
  ledgerRows: TaskListSuccess["rows"] | undefined,
  sliceRows: TaskListSuccess["rows"] | undefined,
): TaskListSuccess["rows"] {
  const rows = new Map((sliceRows ?? []).map((row) => [row.taskId, row]));
  for (const row of ledgerRows ?? []) rows.set(row.taskId, row);
  return [...rows.values()].sort((left, right) => compareTaskId(left.taskId, right.taskId));
}

/**
 * 首屏活跃切片(状态下推):每个非终态一页窄读并行发出,`status` 过滤下推进
 * daemon SQL,不把全量台账拉到前端再筛。它只是首屏加速器,不追自己的游标——
 * 非终态行数远小于一页;真超页的部分由紧接着的完整水化(单刷新内拉完)接住。
 */
export async function readActiveTaskSlice(repoId: string): Promise<TaskListSuccess["rows"]> {
  const pages = await Promise.all(
    ACTIVE_TASK_STATUSES.map((status) => harnessClient.getTasks({ repoId, status, limit: TASK_LIST_PAGE_LIMIT })),
  );
  return mergeTaskRows(
    undefined,
    pages.flatMap((page) => page.rows),
  );
}

/**
 * 首屏活跃切片查询:只在台账切面未读完(尚无切面或 pending)期间读取,ready 后
 * 停读(enabled=false),行集由完整切面接管(切片行集是它的子集)。自己不带
 * 计时器:挂载期间的重读由台账 cut 前进的扇出带进来;`staleTime: 0` 让重新启用
 * (切面回退重水化)时必定重读,不拿停读前的旧切片冒充。
 */
export function activeTasksQuery(
  repoId: string,
  hydrationPending: boolean,
): {
  readonly queryKey: ReturnType<typeof taskQueryKeys.activeSlice>;
  readonly queryFn: () => Promise<TaskListSuccess["rows"]>;
  readonly enabled: boolean;
  readonly staleTime: number;
} {
  return {
    queryKey: taskQueryKeys.activeSlice(repoId),
    queryFn: () => readActiveTaskSlice(repoId),
    enabled: hydrationPending,
    staleTime: 0,
  };
}

export function useActiveTasksQuery(
  repoId: string | null,
  hydrationPending: boolean,
): UseQueryResult<TaskListSuccess["rows"], Error> {
  return useQuery(activeTasksQuery(repoId ?? "unselected", repoId !== null && hydrationPending));
}

/** One recent page per terminal board column while the complete cut hydrates. */
export function useRecentTerminalTasksQuery(repoId: string | null, hydrationPending: boolean) {
  return useQuery({
    queryKey: [...taskQueryKeys.all(repoId ?? "unselected"), "recent-terminal"],
    queryFn: () => readRecentTerminalTasks(repoId!),
    enabled: repoId !== null && hydrationPending,
    staleTime: 0,
  });
}

export async function readRecentTerminalTasks(repoId: string, now = Date.now()): Promise<TaskListSuccess["rows"]> {
  const updatedAfter = new Date(now - 7 * 86_400_000).toISOString();
  const pages = await Promise.all(
    (["done", "cancelled"] as const).map((status) =>
      harnessClient.getTasks({ repoId, status, statusSource: "raw", updatedAfter, limit: TASK_LIST_PAGE_LIMIT }),
    ),
  );
  return pages.flatMap(({ rows }) => rows);
}

export function useCollaboratorTaskList(
  repoId: string | null,
  scope: Pick<TaskQueryFacets, "scopePersonId" | "filterPersonId" | "filterNodeId" | "involvement" | "attestationOnly">,
) {
  const queryClient = useQueryClient(),
    queryKey = [...taskQueryKeys.all(repoId ?? "unselected"), "collaborator", scope];
  return useQuery({
    queryKey,
    queryFn: () => {
      const previous = queryClient.getQueryData<TaskListSuccess>(queryKey);
      // A later full refresh must be able to remove tasks whose attribution or attestation changed.
      return readTaskList(repoId!, previous?.page?.nextCursor == null ? undefined : previous, scope);
    },
    refetchInterval: (query) => (query.state.data?.page?.nextCursor == null ? false : QUERY_PACING_MS.ledgerProbe),
    enabled: repoId !== null && Object.keys(scope).length > 0,
    staleTime: 4_000,
  });
}

export type LedgerInvalidationTopic =
  | "tasks"
  | "works"
  | "triadic"
  | "agenda"
  | "workspace"
  | "runtime"
  | "events"
  | "todos"
  | "artifacts"
  | "dossier"
  | "full_resync";

export interface LedgerInvalidationScope {
  readonly topics?: readonly (LedgerInvalidationTopic | string)[];
  readonly taskId?: string;
  readonly workRootTaskId?: string;
  readonly fullResync?: boolean;
}

export interface LedgerCutCursor {
  readonly watermark: number;
  readonly sourceRevision: number;
}

async function readChangedEventTypes(repoId: string, afterRevision: number): Promise<readonly string[] | null> {
  const page = await harnessClient.tailObservability(observeTailRequest(repoId, "events", "history", null)).then(
    (value) => value,
    () => null,
  );
  if (!page || page.status === "unavailable" || page.items.length === 0) return null;
  const parsed: { readonly type: string; readonly revision: number }[] = [];
  for (const item of page.items) {
    const source = recordOf(item),
      type = stringOf(source?.type),
      revision = source?.workspaceRevision;
    if (type !== null && typeof revision === "number" && Number.isSafeInteger(revision)) {
      parsed.push({ type, revision });
    }
  }
  if (parsed.length === 0) return null;
  const earliestRevision = Math.min(...parsed.map((entry) => entry.revision));
  if (page.historyCursor !== null && earliestRevision > afterRevision + 1) return null;
  const changed = parsed.filter((entry) => entry.revision > afterRevision).map((entry) => entry.type);
  return changed.length > 0 ? changed : null;
}

/**
 * 生产台账切面推进入口：常规前向切面推进时，从事件通道读取 `(previousCut.sourceRevision, nextCut]`
 * 的真实 canonical 事件类型，经 `invalidationTopicsForEventType` 映射后只失效受影响查询族；
 * 仅在切仓、回退/重建、历史窗口截断、事件读不可用或出现未知事件类型时回退到 `{ fullResync: true }`。
 */
export async function invalidateLedgerDependentsForCutChange(
  queryClient: QueryClient,
  repoId: string,
  previousCut: LedgerCutCursor | null,
  nextCut: LedgerCutCursor,
  readEvents: (repoId: string, afterRevision: number) => Promise<readonly string[] | null> = readChangedEventTypes,
): Promise<void> {
  if (
    previousCut === null ||
    nextCut.sourceRevision <= previousCut.sourceRevision ||
    nextCut.watermark < previousCut.watermark
  ) {
    await invalidateLedgerDependents(queryClient, repoId, { fullResync: true });
    return;
  }
  const eventTypes = await readEvents(repoId, previousCut.sourceRevision);
  if (!eventTypes || eventTypes.length === 0) {
    await invalidateLedgerDependents(queryClient, repoId, { fullResync: true });
    return;
  }
  const topics = [...new Set(eventTypes.flatMap((eventType) => invalidationTopicsForEventType(eventType)))];
  if (topics.length === 0 || topics.includes("full_resync")) {
    await invalidateLedgerDependents(queryClient, repoId, { fullResync: true });
    return;
  }
  await invalidateLedgerDependents(queryClient, repoId, { topics });
}

const KNOWN_INVALIDATION_TOPICS = new Set<string>([
  "tasks",
  "works",
  "triadic",
  "agenda",
  "workspace",
  "runtime",
  "events",
  "todos",
  "artifacts",
  "dossier",
]);

/**
 * 将 canonical 事件类型或通知主题映射到受影响的精细失效主题集合；
 * 未知事件或全量重同步一律回退到 `["full_resync"]`，确保不漏刷新。
 */
export function invalidationTopicsForEventType(eventType: string): readonly LedgerInvalidationTopic[] {
  const normalized = eventType.trim().toLowerCase();
  if (normalized === "" || normalized === "full_resync" || normalized === "resync") return ["full_resync"];
  if (normalized.startsWith("task_") || normalized.startsWith("task."))
    return ["tasks", "agenda", "workspace", "events"];
  if (normalized.startsWith("work_") || normalized.startsWith("work.")) return ["works", "workspace"];
  if (
    normalized.startsWith("runtime_") ||
    normalized.startsWith("runtime.") ||
    normalized.startsWith("dispatch_") ||
    normalized.startsWith("squad_") ||
    normalized.startsWith("session_")
  )
    return ["runtime", "events"];
  if (normalized.startsWith("artifact_") || normalized.startsWith("artifact.")) return ["artifacts"];
  if (
    normalized.startsWith("decision_") ||
    normalized.startsWith("fact_") ||
    normalized.startsWith("relation_") ||
    normalized.startsWith("triadic")
  )
    return ["triadic", "workspace"];
  if (normalized.startsWith("todo_") || normalized.startsWith("todo.")) return ["todos"];
  if (normalized.startsWith("dossier_") || normalized.startsWith("dossier.")) return ["dossier"];
  if (normalized.startsWith("agenda_") || normalized.startsWith("agenda.")) return ["agenda"];
  if (normalized.startsWith("event_") || normalized === "events") return ["events"];
  if (KNOWN_INVALIDATION_TOPICS.has(normalized)) return [normalized as LedgerInvalidationTopic];
  return ["full_resync"];
}

function invalidationsForTopic(
  queryClient: QueryClient,
  repoId: string,
  topic: Exclude<LedgerInvalidationTopic, "full_resync">,
  scope?: LedgerInvalidationScope,
): Promise<void>[] {
  switch (topic) {
    case "tasks":
      if (scope?.taskId) {
        return [
          queryClient.invalidateQueries({ queryKey: ["tasks", repoId, scope.taskId], refetchType: "active" }),
          queryClient.invalidateQueries({ queryKey: taskQueryKeys.wip(repoId), refetchType: "active" }),
          queryClient.invalidateQueries({ queryKey: taskQueryKeys.activeSlice(repoId), refetchType: "active" }),
          queryClient.invalidateQueries({ queryKey: taskQueryKeys.briefs(repoId), refetchType: "active" }),
        ];
      }
      return [
        queryClient.invalidateQueries({
          queryKey: taskQueryKeys.all(repoId),
          predicate: (query) => query.queryKey[2] !== "list",
          refetchType: "active",
        }),
      ];
    case "works":
      return [
        queryClient.invalidateQueries({ queryKey: taskQueryKeys.works(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: taskQueryKeys.briefs(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({
          queryKey: scope?.workRootTaskId
            ? taskQueryKeys.topology(repoId, scope.workRootTaskId)
            : ["tasks", repoId, "topology"],
          refetchType: "active",
        }),
      ];
    case "triadic":
      return [queryClient.invalidateQueries({ queryKey: ["triadic", repoId], refetchType: "active" })];
    case "agenda":
      return [queryClient.invalidateQueries({ queryKey: agendaQueryKeys.read(repoId), refetchType: "active" })];
    case "workspace":
      return [
        queryClient.invalidateQueries({ queryKey: workspaceSummaryQueryKeys.read(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: ["workspace-scope", repoId], refetchType: "active" }),
      ];
    case "runtime":
      return [
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.dispatchesAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.overviewAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.sessionAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.eventsAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.sessionGroupsAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.squadRunsAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.squadRunDetailAll(repoId), refetchType: "active" }),
        queryClient.invalidateQueries({
          queryKey: runtimeQueryKeys.relatedDispatchesAll(repoId),
          refetchType: "active",
        }),
      ];
    case "events":
      return [queryClient.invalidateQueries({ queryKey: eventsQueryKeys.recent(repoId), refetchType: "active" })];
    case "todos":
      return [queryClient.invalidateQueries({ queryKey: ["todos", repoId], refetchType: "active" })];
    case "artifacts":
      return [queryClient.invalidateQueries({ queryKey: ["artifacts", repoId], refetchType: "active" })];
    case "dossier":
      return [queryClient.invalidateQueries({ queryKey: ["dossier", repoId], refetchType: "active" })];
  }
}

/**
 * 台账切面变化时只重取「当前挂载的视图正在观察」的查询(task_9d53606292)。
 *
 * `refetchType: "active"` 是 react-query v5 的默认值,这里写死是把它钉成契约:
 * 无观察者的查询只标记为 stale,下次真正挂载时才读,绝不在后台替没人看的视图
 * 掏一次全量投影。传入 `scope.topics` 时按主题精细失效，仅在全量重同步或未知主题时
 * 回退到全部依赖查询族。
 */
export async function invalidateLedgerDependents(
  queryClient: QueryClient,
  repoId: string,
  scope?: LedgerInvalidationScope,
): Promise<void> {
  const requested = scope?.topics;
  if (
    scope?.fullResync !== true &&
    requested &&
    requested.length > 0 &&
    requested.every((topic) => topic !== "full_resync" && KNOWN_INVALIDATION_TOPICS.has(topic))
  ) {
    const uniqueTopics = [...new Set(requested)] as Exclude<LedgerInvalidationTopic, "full_resync">[];
    await Promise.all(uniqueTopics.flatMap((topic) => invalidationsForTopic(queryClient, repoId, topic, scope)));
    return;
  }
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: taskQueryKeys.all(repoId),
      predicate: (query) => query.queryKey[2] !== "list",
      refetchType: "active",
    }),
    queryClient.invalidateQueries({ queryKey: ["triadic", repoId], refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: agendaQueryKeys.read(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: workspaceSummaryQueryKeys.read(repoId), refetchType: "active" }),
    // 工作页读面(repo.workspace.scope.read)由 App 顶层常驻挂载,同一工作下从不卸载,又无
    // 自有计时器与聚焦重取,唯一刷新通道就是这份扇出;两段前缀覆盖所有 rootTaskId 的工作页。
    queryClient.invalidateQueries({ queryKey: ["workspace-scope", repoId], refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.dispatchesAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.overviewAll(repoId), refetchType: "active" }),
    // 会话页读面(session groups / squad runs / run 详情 / 选中 session / agent inspector 的
    // 相关派工)骑同一台探针:runtime 会话生命周期事件是 canonical 事件,同样推进这里的
    // cut,所以新派工与 running→succeeded 变化都由这次扇出带进挂载中的列表。
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.sessionAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.eventsAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.sessionGroupsAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.squadRunsAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.squadRunDetailAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.relatedDispatchesAll(repoId), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: eventsQueryKeys.recent(repoId), refetchType: "active" }),
    // 产物投影(repo.artifacts.list)同样由台账切面派生:总览速览架与产物页共用的这条
    // 缓存随 cut 失效,两处都不需要自己的轮询。
    queryClient.invalidateQueries({ queryKey: ["todos", repoId], refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: ["artifacts", repoId], refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: ["dossier", repoId], refetchType: "active" }),
  ]);
}

/** living explainer 的包内固定位置:任务包带这一页时,不带显式落点的入口都默认开在它上。 */
export const TASK_EXPLAINER_DOC = "artifacts/explainer.html";

export function taskDocumentQuery(repoId: string, taskId: string, path: string) {
  return {
    queryKey: taskQueryKeys.document(repoId, taskId, path),
    queryFn: () => harnessClient.getTaskDocument({ repoId, taskId, path }),
    staleTime: 10_000,
  };
}

export function useTaskDocumentQuery(repoId: string, taskId: string, path: string | null) {
  return useQuery({ ...taskDocumentQuery(repoId, taskId, path ?? ""), enabled: path !== null });
}

/** 任务包文档清单(repo.tasks.documents.list):合同槽位之外,artifacts/ 等子目录文件也在此列。 */
export function taskDocumentListQuery(repoId: string, taskId: string) {
  return {
    queryKey: taskQueryKeys.documentList(repoId, taskId),
    queryFn: () => harnessClient.getTaskDocuments({ repoId, taskId }),
    staleTime: 10_000,
  };
}

export function useTaskDocumentListQuery(repoId: string, taskId: string | null) {
  return useQuery({ ...taskDocumentListQuery(repoId, taskId ?? ""), enabled: taskId !== null });
}

export function useTaskSubmissionArtifactsQuery(repoId: string, taskId: string, enabled: boolean) {
  return useQuery({
    queryKey: taskQueryKeys.submissionArtifacts(repoId, taskId),
    queryFn: () => harnessClient.getSubmissionArtifacts({ repoId, taskId }),
    enabled,
    staleTime: 10_000,
  });
}

export function useTaskDeliveryDiffQuery(repoId: string, taskId: string | null) {
  return useQuery({
    queryKey: taskQueryKeys.deliveryDiff(repoId, taskId ?? ""),
    queryFn: () => harnessClient.getTaskDeliveryDiff({ repoId, taskId: taskId ?? "" }),
    enabled: taskId !== null,
    staleTime: 10_000,
  });
}

export function useTaskCompletionQuery(repoId: string, taskId: string) {
  return useQuery({
    queryKey: ["tasks", repoId, taskId, "completion"],
    queryFn: () => harnessClient.getTaskCompletion({ repoId, taskId }),
    staleTime: 10_000,
  });
}
