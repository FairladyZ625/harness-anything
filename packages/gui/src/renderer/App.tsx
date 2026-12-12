import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageEntryBoundary } from "./components/primitives/EntryBoundary.tsx";
import { pageEntryIdentity } from "./components/primitives/page-entry-identity.ts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DecisionState, TaskRow } from "./model/types.ts";
import type { CenterSwitchInput, PromoteFromEdgeInput } from "../api/center-settings-contract.ts";
import type { WorkspaceSummaryRead } from "../api/renderer-dto.ts";
import { ThemeProvider } from "./theme.tsx";
import { FleetVersionWarningBanner } from "./components/FleetVersionWarningBanner.tsx";
import { GuiBuildWarningBanner } from "./components/GuiBuildWarningBanner.tsx";
import { HomeView } from "./views/HomeView.tsx";
import { decisionDetailLocation } from "./navigation/decisionReviewRoutes.ts";
const TodosView = lazy(() => import("./views/TodosView.tsx").then(({ TodosView }) => ({ default: TodosView })));
const LiveFloorView = lazy(() =>
  import("./views/LiveFloorView.tsx").then(({ LiveFloorView }) => ({ default: LiveFloorView })),
);
const OverviewView = lazy(() =>
  import("./views/OverviewView.tsx").then(({ OverviewView }) => ({ default: OverviewView })),
);
const AgendaView = lazy(() => import("./views/AgendaView.tsx").then(({ AgendaView }) => ({ default: AgendaView })));
const BoardView = lazy(() => import("./views/BoardView.tsx").then(({ BoardView }) => ({ default: BoardView })));
const AttestationPoolView = lazy(() =>
  import("./views/AttestationPoolView.tsx").then(({ AttestationPoolView }) => ({ default: AttestationPoolView })),
);
const FactDetailRoute = lazy(() =>
  import("./views/EntityDetailView.tsx").then(({ FactDetailRoute }) => ({ default: FactDetailRoute })),
);
const DecisionDetailRoute = lazy(() =>
  import("./components/decisionDetail/DecisionDetailView.tsx").then(({ DecisionDetailRoute }) => ({
    default: DecisionDetailRoute,
  })),
);
const FreshnessView = lazy(() =>
  import("./views/FreshnessView.tsx").then(({ FreshnessView }) => ({ default: FreshnessView })),
);
const CadenceView = lazy(() => import("./views/CadenceView.tsx").then(({ CadenceView }) => ({ default: CadenceView })));
const EntityWorkspace = lazy(() =>
  import("./components/EntityWorkspace.tsx").then(({ EntityWorkspace }) => ({ default: EntityWorkspace })),
);
const PresetsView = lazy(() => import("./views/PresetsView.tsx").then(({ PresetsView }) => ({ default: PresetsView })));
const EntitiesView = lazy(() =>
  import("./views/EntitiesView.tsx").then(({ EntitiesView }) => ({ default: EntitiesView })),
);
const SettingsView = lazy(() =>
  import("./views/SettingsView.tsx").then(({ SettingsView }) => ({ default: SettingsView })),
);
const IdentityAccessView = lazy(() =>
  import("./views/IdentityAccessView.tsx").then(({ IdentityAccessView }) => ({ default: IdentityAccessView })),
);
const SystemView = lazy(() => import("./views/SystemView.tsx").then(({ SystemView }) => ({ default: SystemView })));
const DaemonObserveView = lazy(() =>
  import("./views/DaemonObserveView.tsx").then(({ DaemonObserveView }) => ({ default: DaemonObserveView })),
);
const TaskDetailEntry = lazy(() =>
  import("./views/task-detail-entry.tsx").then(({ TaskDetailEntry }) => ({ default: TaskDetailEntry })),
);
const CollaborationView = lazy(() =>
  import("./views/CollaborationView.tsx").then(({ CollaborationView }) => ({ default: CollaborationView })),
);
import { useFleetOverview } from "./collaboration-data.ts";
import { displayedRepoMode } from "./components/RepoModeBadge.tsx";
import { collaborationSummaryOf } from "./model/collaboration.ts";
const TaskPreviewDrawer = lazy(() =>
  import("./components/TaskPreviewDrawer.tsx").then(({ TaskPreviewDrawer }) => ({ default: TaskPreviewDrawer })),
);
import { AppSidebar } from "./components/AppSidebar.tsx";
import type { LedgerStatusBarInput } from "./components/sidebar/SystemStatusPanel.tsx";
const CommandPalette = lazy(() =>
  import("./components/CommandPalette.tsx").then(({ CommandPalette }) => ({ default: CommandPalette })),
);
import { useEntityNavigation } from "./navigation/useEntityNavigation.ts";
import { workTargetOf } from "./navigation/entityRoutes.ts";
import { isWorkContainer, workIndexOf } from "./model/work-collections.ts";
import { useAppShortcuts } from "./navigation/useAppShortcuts.ts";
import { applyTaskFilters, DEFAULT_TASK_FILTERS, type TaskFilters } from "./model/taskFilters.ts";
import { useMemberScopeContext } from "./use-member-scope-lens.ts";
import { adaptProjectionRows } from "./task-adapter.ts";
import { deriveAttestationLanes, type AttestationPoolTabId } from "./model/attestation-pool.ts";
import {
  invalidateLedgerDependents,
  invalidateLedgerDependentsForCutChange,
  invalidationTopicsForEventType,
  mergeTaskRows,
  useActiveTasksQuery,
  useRecentTerminalTasksQuery,
  useCollaboratorTaskList,
  useTasksQuery,
  useTaskWipQuery,
  useWorkIndexQuery,
} from "./task-data.ts";
import { harnessClient } from "./api-client.ts";
import { t } from "./i18n/index.tsx";
import { useAgendaQuery } from "./agenda-data.ts";
import {
  FULL_RELATION_GRAPH_VIEWS,
  FULL_TRIADIC_PROJECTION_VIEWS,
  triadicQueryKeys,
  useActiveEdgesQuery,
  useDecisionSummaryQuery,
  useRuntimePlaneQuery,
  useTriadicProjectionQuery,
} from "./triadic-data.ts";
import { useSearchIndex } from "./search-index-data.ts";
import { useFavorites } from "./model/favorites.ts";
import { useProjectOrder } from "./project-order-preferences.ts";
import { useAppRuntimeHealth } from "./model/use-app-runtime-health.ts";
const SessionsView = lazy(() =>
  import("./views/SessionsView.tsx").then(({ SessionsView }) => ({ default: SessionsView })),
);
const SchedulesView = lazy(() =>
  import("./views/SchedulesView.tsx").then(({ SchedulesView }) => ({ default: SchedulesView })),
);
const ArtifactsView = lazy(() =>
  import("./views/ArtifactsView.tsx").then(({ ArtifactsView }) => ({ default: ArtifactsView })),
);
const AgentSquadView = lazy(() =>
  import("./views/AgentSquadView.tsx").then(({ AgentSquadView }) => ({ default: AgentSquadView })),
);
import { useRuntimeAuthTerminal } from "./useRuntimeAuthTerminal.ts";
import { ActionError } from "./components/runtime/ActionError.tsx";
const ProvidersView = lazy(() =>
  import("./views/ProvidersView.tsx").then(({ ProvidersView }) => ({ default: ProvidersView })),
);
const ResidentCeoView = lazy(() =>
  import("./views/ResidentCeoView.tsx").then(({ ResidentCeoView }) => ({ default: ResidentCeoView })),
);
const TokenUsageView = lazy(() =>
  import("./views/TokenUsageView.tsx").then(({ TokenUsageView }) => ({ default: TokenUsageView })),
);
import { useTaskActions } from "./task-actions.ts";
import { useDecisionActions } from "./decision-actions.ts";
import { selectActiveRepoId, useSystemStatusQuery } from "./system-data.ts";
import { useCatalogSnapshot } from "./catalog-data.ts";
import { adaptRepoProject } from "./model/project-adapter.ts";
const TerminalRoute = lazy(() =>
  import("./views/TerminalRoute.tsx").then(({ TerminalRoute }) => ({ default: TerminalRoute })),
);
import type { TerminalLaunchTask } from "./views/TerminalView.tsx";
const BrowserView = lazy(() => import("./views/BrowserView.tsx").then(({ BrowserView }) => ({ default: BrowserView })));
import { GlobalScopeBanner, NavigationHistoryBar } from "./components/NavigationHistoryBar.tsx";
import { useAppLocation } from "./navigation/useAppLocation.ts";
import { useProjectSwitch } from "./navigation/useProjectSwitch.ts";
import { navLabel } from "./navigation/navConfig.tsx";
import { useWorkspaceSummaryQuery } from "./workspace-summary-data.ts";
import { workspaceTitleIndex } from "./model/workspace-readable.ts";
import { WorkspaceSummaryPending } from "./components/WorkspaceSummaryPending.tsx";
const WorkView = lazy(() => import("./views/WorkView.tsx").then(({ WorkView }) => ({ default: WorkView })));
const LivingDossierView = lazy(() =>
  import("./views/LivingDossierView.tsx").then(({ LivingDossierView }) => ({ default: LivingDossierView })),
);
const WorkspaceView = lazy(() =>
  import("./views/WorkspaceView.tsx").then(({ WorkspaceView }) => ({ default: WorkspaceView })),
);
import { combineWorkspaceScopePages, useWorkspaceScopeQuery } from "./workspace-scope-data.ts";
import { prewarmRuntimeInstanceCatalog } from "./runtime-instance-data.ts";
import { FirstRunGuide } from "./components/FirstRunGuide.tsx";
import { useEdgeJoinEntry } from "./edge-join-entry.tsx";
import { LocalDocLayer } from "./local-doc/LocalDocLayer.tsx";
import { useLocalDocOpener } from "./local-doc/local-doc-context.ts";
import { useEntityKindOptions, useGovernedEntityRows } from "./entity-kind-data.ts";
import { guiHostBridge, guiTransport } from "./gui-transport.ts";
import { hostProjectWindowApi, useProjectWindowHost, useProjectWindowTitle } from "./project-window-host.ts";
import { DaemonStartupGate } from "./components/DaemonStartupGate.tsx";
import { AuroraBackdrop, LiquidFilterDef } from "./components/GlassFoundation.tsx";
import { RepositoryReadNotice } from "./components/RepositoryReadNotice.tsx";
import { extractReplicaSyncProgress, isLedgerUnavailableError } from "./repository-read-frame.ts";
import { requestAccountLogin } from "./account-login-request.ts";
import { appMainSurface } from "./app-main-surface.ts";
import { CollaboratorFilters, useCollaboratorFilters } from "./components/CollaboratorFilters.tsx";
type DecisionPoolGroupId = WorkspaceSummaryRead["decisions"]["groups"][number]["id"];
function AppShell() {
  const desktopOnly = guiTransport().capabilities().nativeFiles?.status === "unavailable";
  // 一个项目一个窗口(task_ca1ee6b9e8f83c89cb376e5f07):本窗口若是「在新窗口打开」
  // 开出的,preload 已带来初始项目作选仓种子(非启用仓由 selectActiveRepoId 回落默认)。
  const [activeRepoId, setActiveRepoId] = useState<string | null>(
    () => hostProjectWindowApi()?.initialProjectId ?? null,
  );
  const [decisionPoolGroup, setDecisionPoolGroup] = useState<DecisionPoolGroupId>("proposed");
  const queryClient = useQueryClient();
  const systemQuery = useSystemStatusQuery();
  const enabledRepos = useMemo(
    () => systemQuery.data?.repos.filter((repo) => repo.registrationState === "enabled") ?? [],
    [systemQuery.data?.repos],
  );
  useEffect(() => {
    const next = selectActiveRepoId(systemQuery.data?.repos ?? [], activeRepoId);
    if (next !== activeRepoId) setActiveRepoId(next);
  }, [activeRepoId, systemQuery.data?.repos]);
  // 当前项目上报主进程 + 「在新窗口打开」入口(浏览器壳为 null)。
  const openProjectInNewWindow = useProjectWindowHost(activeRepoId);
  const projectId = activeRepoId ?? "unselected";
  // Stable callbacks for CollaborationView / OfflineBreakGlassPanel so 10s system-status polling
  // re-renders never reset in-progress break-glass confirmations or discard pending receipts.
  const handleCenterSwitch = useCallback(async (input: CenterSwitchInput) => {
    const api = guiHostBridge()?.centerSettings?.centerSwitch;
    if (!api) return { ok: false as const, code: "bridge_unavailable" };
    return api(input);
  }, []);
  const handlePromoteFromEdge = useCallback(async (input: PromoteFromEdgeInput) => {
    const api = guiHostBridge()?.centerSettings?.promoteFromEdge;
    if (!api) return { ok: false as const, code: "bridge_unavailable" };
    return api(input);
  }, []);
  const handleReadEdgeLocalState = useCallback(async (targetRepoId: string) => {
    const api = guiHostBridge()?.centerSettings?.edgeLocalState;
    if (!api) return { ok: false as const, code: "bridge_unavailable" };
    return api({ repoId: targetRepoId });
  }, []);
  const handleCenterChanged = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["fleet-overview", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["center", "fleet-status"] });
    void queryClient.invalidateQueries({ queryKey: ["system"] });
  }, [projectId, queryClient]);
  const [settingsInitialTab, setSettingsInitialTab] = useState<"repositories" | "repository" | "updates" | undefined>(
    undefined,
  );
  // 已注册 kind 清单(内核内建 + 本仓 vertical 声明):图筛选、命令面板与实体页同源于此。
  const entityKinds = useEntityKindOptions(projectId);
  const governedEntities = useGovernedEntityRows(projectId);
  const declaredKinds = useMemo(() => entityKinds.map(({ kind }) => kind), [entityKinds]);
  const tasksQuery = useTasksQuery(activeRepoId);
  // 首屏活跃切片:四个非终态的状态下推窄读(一行 SQL 过滤,十几行),把「当前在
  // 做什么」抢到完整水化(几百毫秒)之前渲染;台账切面未读完期间才读,ready 后停读。
  const activeTasksQuery = useActiveTasksQuery(
    activeRepoId,
    activeRepoId !== null && tasksQuery.data?.status !== "ready",
  );
  const workspaceSummaryQuery = useWorkspaceSummaryQuery(activeRepoId);
  // `task/<id>` → 标题索引(常驻任务列表投影,不另发读面):总览最近变化的路径行用它
  // 显示任务标题,与工作页的标题索引同一 helper。
  const taskTitles = useMemo(
    () =>
      workspaceTitleIndex({
        tasks: (tasksQuery.data?.rows ?? []).map(({ taskId, snapshot }) => ({
          taskId,
          title: snapshot.task?.title ?? "",
        })),
        facts: [],
        decisions: [],
      }),
    [tasksQuery.data],
  );

  // 侧栏左下角系统运行区的第一行输入:全部来自上面两条既有查询,tasksQuery 探针优先提供最新同步进度。
  const ledgerErrors = [tasksQuery.error, workspaceSummaryQuery.error].filter(
    (error): error is Error => error instanceof Error,
  );
  const ledgerReadError = ledgerErrors[0];
  const ledgerStatusError =
    ledgerErrors.find((error) => !("code" in error && error.code === "authentication_required")) ?? ledgerReadError;
  const ledgerReadCode =
    ledgerStatusError && "code" in ledgerStatusError && typeof ledgerStatusError.code === "string"
      ? ledgerStatusError.code
      : undefined;
  const ledgerUnavailable = ledgerErrors.some(isLedgerUnavailableError);
  const ledgerStatusBar: LedgerStatusBarInput = {
    revision: tasksQuery.data?.sourceRevision ?? null,
    refreshedAgoSec:
      tasksQuery.dataUpdatedAt > 0 ? Math.max(0, Math.round((Date.now() - tasksQuery.dataUpdatedAt) / 1_000)) : null,
    connected: !tasksQuery.isRefetchError && !tasksQuery.isError && !workspaceSummaryQuery.isError,
    refreshing: tasksQuery.isFetching,
    empty: workspaceSummaryQuery.isSuccess === true && workspaceSummaryQuery.data.tasks.total === 0,
    error: workspaceSummaryQuery.isError || tasksQuery.isError ? (ledgerStatusError?.message ?? "") : null,
    errorCode: ledgerReadCode,
    syncProgress: extractReplicaSyncProgress(ledgerStatusError),
  };
  const refreshLedger = useCallback(() => {
    void tasksQuery.refetch();
    void workspaceSummaryQuery.refetch();
  }, [tasksQuery, workspaceSummaryQuery]);
  const lastLedgerCut = useRef<{
    readonly repoId: string;
    readonly watermark: number;
    readonly sourceRevision: number;
  } | null>(null);
  const lastRecoveredCut = useRef<string | null>(null);
  const catalogQuery = useCatalogSnapshot(activeRepoId);
  const taskActions = useTaskActions(projectId);
  const decisionActions = useDecisionActions(projectId);
  // 应用位置由视图导航历史栈持有(REQ-GUI-01):view/selectedId/previewId/
  // focusedEntityRef/taskFilters/drill 全部从 location 派生,变更走 navigate()
  // (推栈)或 updateLocation()(原地改)。与图内 FocusHistoryBar 并存:那是
  // 聚光灯的实体焦点微历史,这是跨视图的应用位置历史。
  // 它在三元读取之前解析:读哪个切面由「现在挂载的是哪个界面」决定。
  const { location, navigate, updateLocation, back, forward, closePreview, canBack, canForward } =
    useAppLocation(projectId);
  const { view, selectedId, previewId, focusedEntityRef, taskFilters, drill } = location;
  const mainSurface = appMainSurface(view, ledgerUnavailable);
  const pendingBoard = view === "board" && tasksQuery.data?.status !== "ready";
  const terminalTasksQuery = useRecentTerminalTasksQuery(activeRepoId, pendingBoard);
  const taskWipQuery = useTaskWipQuery(activeRepoId, view === "board" || view === "overview");
  // 侧栏置顶工作、总览、议程和研发态势消费 `ha agenda` 同一条 repo.agenda.read 投影；
  // 侧栏跨视图常驻，因此读面也随仓库常驻，不建立第二份 pin 状态。
  // 工作根与任务所属工作只读 daemon 工作索引(dec_5F7E74F1):关系图领地、看板泳道、工作列表、
  // 重点工作、面包屑与「根任务即工作」的跳转判定都从这一份来,renderer 不另立规则。
  const workIndexQuery = useWorkIndexQuery(activeRepoId);
  const works = useMemo(() => workIndexOf(workIndexQuery.data), [workIndexQuery.data]);
  // 执行概况页签的会话组读面(sessionGroups)由 CadenceView 自带:query key 并入
  // sessionGroupsAll 家族,与会话页共享缓存与台账 cut 的失效扇出。
  const setTaskFilters = useCallback((next: TaskFilters) => updateLocation({ taskFilters: next }), [updateLocation]);
  // 总池 Tab 走 AppLocation(可寻址、刷新不丢),与看板筛选同一「原地改,不推栈」路径。
  const setPoolTab = useCallback((tab: AttestationPoolTabId) => updateLocation({ poolTab: tab }), [updateLocation]);
  // 看板 memo 的比较键里不能有每次渲染都换的函数引用(W9):pin 写通道与
  // mutation feedback 查询在这里收敛为稳定引用,顺着各视图传到每张卡片。
  const handleSetPin = useCallback(
    (task: Pick<TaskRow, "taskId">, pinned: boolean) => {
      void taskActions.setTaskPin(task, pinned);
    },
    [taskActions.setTaskPin],
  );
  // 置顶区非任务实体的取消置顶(task_9ba495de):与 `ha unpin <ref>` 同一条 entity-unpin
  // 写路;回执落定后直接扇出台账派生读(agenda/工作区摘要都消费 pin 投影),失败显式
  // 记日志不吞——置顶区没有逐行反馈位可挂。
  const handleUnpinEntity = useCallback(
    (entityRef: string) => {
      const eventType = entityRef.startsWith("task/")
        ? "task_unpinned"
        : entityRef.startsWith("decision/") || entityRef.startsWith("fact/")
          ? "decision_unpinned"
          : "agenda_unpinned";
      const taskId = entityRef.startsWith("task/") ? entityRef.slice("task/".length) : undefined;
      harnessClient
        .unpinEntity({ repoId: projectId, entityRef })
        .then(() =>
          invalidateLedgerDependents(queryClient, projectId, {
            topics: [...invalidationTopicsForEventType(eventType), "agenda", "workspace"],
            ...(taskId ? { taskId } : {}),
          }),
        )
        .catch((error: unknown) => console.error(`[unpinEntity] ${entityRef} failed:`, error));
    },
    [projectId, queryClient],
  );
  const feedbackOf = useCallback((taskId: string) => taskActions.feedback.get(taskId), [taskActions.feedback]);
  const [projectSwitcherOpen, setProjectSwitcherOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [setupGuide, setSetupGuide] = useState<"provider" | "agent" | null>(null);
  // placement 不再由 renderer 二次推导:repo.tasks.list 的 row.placement 已带
  // daemon 侧由同一批 active derives 边算出的 productLines/
  // spawningDecisionIds(F-84CF0391),所以任务行适配不再依赖任何三元读取。
  const tasks = useMemo(() => {
    const roots = new Map(taskWipQuery.data?.roots.map((root) => [root.taskId, root]));
    // 行集 = 完整切面(水化中渐进成形)∪ 活跃切片;完整切面未落地的那一小段首屏
    // 只有切片行,freshness 诚实地按 pending(尚未读完)标记。
    return adaptProjectionRows(
      mergeTaskRows(
        tasksQuery.data?.rows,
        pendingBoard && terminalTasksQuery.data !== undefined
          ? [...(activeTasksQuery.data ?? []), ...terminalTasksQuery.data]
          : activeTasksQuery.data,
      ),
      projectId,
      tasksQuery.data?.status ?? "pending",
      works,
    ).map((task) => {
      const rootAssessment = roots.get(task.taskId);
      return rootAssessment ? { ...task, rootAssessment } : task;
    });
  }, [
    projectId,
    taskWipQuery.data,
    tasksQuery.data,
    activeTasksQuery.data,
    terminalTasksQuery.data,
    pendingBoard,
    works,
  ]);
  const activeRepo = systemQuery.data?.repos.find((repo) => repo.repoId === activeRepoId);
  // 窗口标题「项目名 — Harness Anything」:Dock/任务栏/⌘` 切窗口可辨认。
  useProjectWindowTitle(activeRepo?.displayName ?? null);
  // 协作页舰队拓扑(task_8ce646d94):repo.fleet.overview.read 一条 typed read,挂统一
  // 节奏常量自持轮询(见 collaboration-data.ts:半数事实是 daemon 级状态,cut 覆盖不到)。
  const fleetOverview = useFleetOverview(activeRepoId, activeRepo !== undefined);
  const effectiveTopology = fleetOverview.overview?.effectiveMode;
  const project = adaptRepoProject(
    projectId,
    activeRepo,
    catalogQuery.data?.defaults.presetId,
    tasks[0]?.lastKnownAt ?? systemQuery.data?.observedAt ?? new Date(0).toISOString(),
  );
  const { favorites, toggleFavorite } = useFavorites(projectId);
  // 项目置顶顺序(业主 2026-10-11):App 唯一实例,切换器与项目管理页同一条顺序。
  const { pinned: pinnedRepoIds, togglePin: toggleProjectPin } = useProjectOrder();
  // 终端链接(W2)的文档落点:本机文档预览浮层的既有打开入口,repo 相对路径在
  // TerminalView 侧解析成绝对路径后从这里进浮层,存在性由只读桥打开时校验。
  const { openLocalDocument } = useLocalDocOpener();

  const projectTasks = useMemo(() => tasks.filter((t) => t.projectId === projectId), [tasks, projectId]);
  const executableTasks = useMemo(() => projectTasks.filter((task) => !isWorkContainer(task)), [projectTasks]);
  const activeTaskCount = useMemo(
    () =>
      tasksQuery.data?.status === "ready" && workIndexQuery.data?.status === "ready"
        ? executableTasks.filter((task) => task.coordinationStatus === "active" && task.packageDisposition === "active")
            .length
        : undefined,
    [tasksQuery.data?.status, workIndexQuery.data?.status, executableTasks],
  );
  const memberScope = useMemberScopeContext({
    repoId: activeRepoId,
    rootDir: activeRepo?.canonicalRoot ?? undefined,
    tasks: projectTasks,
    fleetNodes: fleetOverview.overview?.nodes,
    collaborative:
      activeRepo?.mode === "remote-edge" || effectiveTopology === "center"
        ? true
        : effectiveTopology === "local"
          ? false
          : undefined,
    view,
  });
  const poolFilter = useCollaboratorFilters(memberScope);
  const { filterPersonId, ...poolFilters } = poolFilter.query;
  const selectedPoolScope =
    filterPersonId !== undefined && filterPersonId === memberScope.currentPersonId
      ? { ...poolFilters, involvement: "mine" as const }
      : poolFilter.query;
  const activePoolScope =
    view === "decisionPool"
      ? selectedPoolScope
      : memberScope.scopePersonId === null
        ? {}
        : { scopePersonId: memberScope.scopePersonId };
  const poolScoped = Object.keys(activePoolScope).length > 0;
  const poolTasksQuery = useCollaboratorTaskList(activeRepoId, { ...activePoolScope, attestationOnly: true });
  const poolTasks = useMemo(
    () =>
      adaptProjectionRows(poolTasksQuery.data?.rows ?? [], projectId, poolTasksQuery.data?.status ?? "pending", works),
    [poolTasksQuery.data, projectId, works],
  );
  const poolDecisionBadge = useQuery({
    queryKey: [...triadicQueryKeys.decisions(projectId, ["proposed"]), activePoolScope],
    queryFn: () => harnessClient.getDecisions({ repoId: projectId, ...activePoolScope, state: "proposed" }),
    enabled: activeRepoId !== null && poolScoped,
  });
  const ownRead = memberScope.scopePersonId === null || memberScope.scopePersonId === memberScope.currentPersonId;
  const agendaQuery = useAgendaQuery(
    memberScope.identityPending ? null : activeRepoId,
    memberScope.scopePersonId,
    memberScope.currentPersonId,
  );
  const overviewWorkIndex = useWorkIndexQuery(
    view === "overview" && memberScope.scopePersonId !== null ? activeRepoId : null,
    memberScope.scopePersonId,
  );
  const workspaceScopeQuery = useWorkspaceScopeQuery(
    activeRepoId,
    location.scopeRootTaskId ?? null,
    memberScope.scopePersonId,
  );
  const workspaceScope = useMemo(
    () => combineWorkspaceScopePages(workspaceScopeQuery.data?.pages ?? []),
    [workspaceScopeQuery.data?.pages],
  );
  // 总览紧凑协作入口的摘要(折算在 model/collaboration.ts;未选中仓没有仓库视角,不给入口)。
  const collaborationSummary = activeRepo === undefined ? null : collaborationSummaryOf(executableTasks);
  /** task 详情「打开终端」→ 终端页进页即建绑定会话;requestId 让同一请求只消费一次。 */
  const [terminalLaunch, setTerminalLaunch] = useState<TerminalLaunchTask | null>(null);
  const runtimeAuthTerminal = useRuntimeAuthTerminal(projectId, view);
  // 预览抽屉点开的收口记录(execution/review/…):一次性聚焦意图,随任务详情
  // 消费;离开该任务的详情位即清空,不滞留成下次打开的隐性初始页签。
  const [recordFocus, setRecordFocus] = useState<{ taskId: string; recordRef: string } | null>(null);
  useEffect(() => {
    if (recordFocus !== null && selectedId !== recordFocus.taskId) setRecordFocus(null);
  }, [recordFocus, selectedId]);
  // 总览产物速览架点开的产物文档(task_15b1bb96):同一模式的一次性聚焦意图——
  // 任务详情以它为初始 activeDoc(文件页签);离开该任务的详情位即清空,不滞留成
  // 下次打开的隐性初始文档。工作根没有任务详情位,落工作页时同样立即清空。
  const [docFocus, setDocFocus] = useState<{ taskId: string; docPath: string } | null>(null);
  useEffect(() => {
    if (docFocus !== null && selectedId !== docFocus.taskId) setDocFocus(null);
  }, [docFocus, selectedId]);
  const selected = useMemo(() => tasks.find((t) => t.taskId === selectedId) ?? null, [tasks, selectedId]);
  // 根任务即工作:选中位落在工作根(跨仓深链、历史恢复时任务行尚未到)就原地换成工作页。
  const selectedWorkRootId = selected !== null && isWorkContainer(selected) ? selected.taskId : null;
  const boardFilters = useMemo(
    () => (memberScope.scopePersonId === null ? taskFilters : { ...taskFilters, person: memberScope.scopePersonId }),
    [memberScope.scopePersonId, taskFilters],
  );
  const filteredBoardTasks = useMemo(
    () => applyTaskFilters(executableTasks, boardFilters, favorites),
    [executableTasks, boardFilters, favorites],
  );
  const changeBoardFilters = useCallback(
    (next: TaskFilters) =>
      setTaskFilters(memberScope.scopePersonId === null ? next : { ...next, person: taskFilters.person }),
    [memberScope.scopePersonId, setTaskFilters, taskFilters.person],
  );
  const previewTasks = view === "board" ? filteredBoardTasks : projectTasks;
  const previewTask = useMemo(
    () => previewTasks.find((task) => task.taskId === previewId) ?? null,
    [previewId, previewTasks],
  );
  const previewExcluded =
    previewId !== null && previewTask === null && projectTasks.some((task) => task.taskId === previewId);
  useEffect(() => {
    if (previewExcluded) updateLocation({ previewId: null });
  }, [previewExcluded, updateLocation]);

  // ----------------------------------------------------------------三元读取分层
  // 窄面也按真实消费者挂载:任务详情/⌘K 需要决策标题,其余页面不背景读它们。
  // 事实切面由当前消费者决定启用(⌘K 打开或左栏有搜索输入,见 useSearchIndex);
  // 完整投影同样由挂载的视图决定(裁决 2026-08-29;fact F-9E166C6B:根级全量重取
  // 曾占 GUI 收到字节的 99.13%)。看板徽章不再读任何三元切面:行内
  // placement.spawningDecisionIds 已是同一批 derives 边的结果。
  const fullProjectionMounted = FULL_TRIADIC_PROJECTION_VIEWS.has(view);
  // 完整关系图只归渲染它的视图(领地/总池/工作页/失真预警);详情面按焦点实体读。
  const fullGraphProjectionMounted = FULL_RELATION_GRAPH_VIEWS.has(view);
  // 完整投影视图已经包含 decisions,不再并发读窄面;其余消费者(研发态势、任务详情、
  // 命令面板)只读摘要，不建立第二份全量投影。
  const decisionSummary = useDecisionSummaryQuery(activeRepoId, {
    enabled: !fullProjectionMounted && (view === "cadence" || selectedId !== null || paletteOpen),
  });
  const focusedDecisionId = focusedEntityRef?.startsWith("decision/") ? focusedEntityRef.split("/")[1] : null;
  const focusedDecisionGroup = focusedDecisionId
    ? workspaceSummaryQuery.data?.decisions.groups.find(({ decisionIds }) => decisionIds.includes(focusedDecisionId))
    : undefined;
  const activeDecisionPoolGroup = focusedDecisionGroup?.id ?? decisionPoolGroup;
  const decisionPoolStates =
    view === "decisionPool"
      ? (workspaceSummaryQuery.data?.decisions.groups.find(({ id }) => id === activeDecisionPoolGroup)?.states ?? [
          "proposed",
        ])
      : undefined;
  const triadicQuery = useTriadicProjectionQuery(activeRepoId, {
    enabled: fullProjectionMounted,
    graphEnabled: fullGraphProjectionMounted,
    // Start the default proposed read with the summary request. Waiting for summary first
    // serializes two independent daemon reads on the decision pool's first mount.
    decisionsEnabled: true,
    decisionStates: decisionPoolStates as ReadonlyArray<Exclude<DecisionState, "unknown">> | undefined,
    decisionScope: view === "decisionPool" || view === "freshness" ? activePoolScope : undefined,
  });
  // 运行时平面(agent/schedule 行 + agent→task 派发边):只有关系图页读取;
  // 三条既有读(agent 目录/Schedule 列表/关系图切面)与各自入口共享
  // 缓存,不另立读方法。
  const graphRuntimeMounted = view === "graph";
  const runtimePlane = useRuntimePlaneQuery(activeRepoId, { enabled: graphRuntimeMounted });
  // 任务预览抽屉与会话页渲染的是关系边本身;任务详情的关系/证据页签各自按焦点实体读,
  // 不再需要 App 预取边切面。完整图已在缓存里(刚从图/决策视图过来)就直接用它。
  const edgeSurfaceMounted = previewTask !== null || view === "sessions";
  const activeEdges = useActiveEdgesQuery(activeRepoId, edgeSurfaceMounted && !triadicQuery.graphAvailable);

  const decisionReadError = fullProjectionMounted ? triadicQuery.decisionError : null;
  const decisions = triadicQuery.decisions;
  const facts = triadicQuery.facts;
  const coverageRows = triadicQuery.coverageRows;
  const factAnchors = triadicQuery.factAnchors;
  /** 完整投影视图用的关系集合:只在那些视图挂载时有值。 */
  const relations = triadicQuery.relations;
  /** 边级界面用的关系集合:完整图可用时是全量边,否则是 active 边切面。 */
  const edgeRelations = triadicQuery.graphAvailable ? triadicQuery.relations : activeEdges.relations;
  /** chrome 的决策标题/命令面板:完整投影在场就复用,否则用常驻窄面。 */
  const chromeDecisions = fullProjectionMounted ? decisions : decisionSummary.decisions;

  useEffect(() => {
    if (!activeRepoId || !tasksQuery.data) return;
    const cut = `${activeRepoId}:${tasksQuery.data.watermark}:${tasksQuery.data.sourceRevision}`;
    const nextCut = {
      repoId: activeRepoId,
      watermark: tasksQuery.data.watermark,
      sourceRevision: tasksQuery.data.sourceRevision,
    };
    const previous = lastLedgerCut.current;
    if (previous !== null && previous.repoId !== activeRepoId) {
      lastRecoveredCut.current = null;
    }
    if (previous === null) {
      lastLedgerCut.current = nextCut;
    } else if (
      previous.repoId !== nextCut.repoId ||
      previous.watermark !== nextCut.watermark ||
      previous.sourceRevision !== nextCut.sourceRevision
    ) {
      lastLedgerCut.current = nextCut;
      if (previous.repoId !== activeRepoId) {
        void invalidateLedgerDependents(queryClient, activeRepoId, { fullResync: true });
      } else {
        void invalidateLedgerDependentsForCutChange(queryClient, activeRepoId, previous, nextCut);
      }
    }
    // 等在途请求落定后再判恢复:TanStack Query 对无缓存数据的在途 fetch 调用 invalidateQueries
    // 会复用旧 retryer promise,必须等发布前的滞后 replica_syncing 回执落定后再补拉一次真实读。
    if (workspaceSummaryQuery.isFetching || agendaQuery.isFetching) return;
    const needsRecovery =
      isLedgerUnavailableError(workspaceSummaryQuery.error) || isLedgerUnavailableError(agendaQuery.error);
    if (needsRecovery && lastRecoveredCut.current !== cut) {
      lastRecoveredCut.current = cut;
      void invalidateLedgerDependents(queryClient, activeRepoId, { fullResync: true });
    }
  }, [
    activeRepoId,
    agendaQuery.error,
    agendaQuery.isFetching,
    queryClient,
    tasksQuery.data?.sourceRevision,
    tasksQuery.data?.watermark,
    workspaceSummaryQuery.error,
    workspaceSummaryQuery.isFetching,
  ]);

  useEffect(() => {
    if (!systemQuery.isSuccess || !tasksQuery.isSuccess) return;
    // Runtime installation discovery may execute provider version/model probes on its first read.
    // Start it only after the primary workspace is ready, then retain the result for Agent/Provider.
    void prewarmRuntimeInstanceCatalog(queryClient);
  }, [queryClient, systemQuery.isSuccess, tasksQuery.isSuccess]);

  // The badge is the pool's own pending census: the daemon's canonical decision inbox
  // count plus the task-side lanes derived from the same projection rows the pool renders.
  // 决策侧与池内「决策待裁」域计数同读面同判据(workspace summary 的 kernel proposed
  // 判定),角标与域 tab 共享同一 query 缓存,结构性相等。
  const poolBadgeCount = useMemo(() => {
    if (poolTasksQuery.data?.status !== "ready" || (poolScoped && poolDecisionBadge.data === undefined))
      return undefined;
    const lanes = deriveAttestationLanes(poolTasks);
    return (
      (poolScoped
        ? (poolDecisionBadge.data?.decisions.length ?? 0)
        : (workspaceSummaryQuery.data?.decisions.inboxCount ?? 0)) +
      lanes.gates.length +
      lanes.consents.length +
      lanes.breakGlass.length
    );
  }, [
    poolTasks,
    poolScoped,
    poolTasksQuery.data,
    poolDecisionBadge.data,
    workspaceSummaryQuery.data?.decisions.inboxCount,
  ]);

  // 系统运行区输入(派生收敛在 model/use-app-runtime-health.ts;读面不变)。
  // 换代挂载的全局进度直接数同一个 systemQuery.repos,不新增读面或轮询。
  const runtimeHealth = useAppRuntimeHealth({
    repoKey: activeRepoId,
    daemon: systemQuery.data
      ? {
          ok: !systemQuery.isError,
          observedAt: systemQuery.data.observedAt,
          uptimeMs: systemQuery.data.daemon.uptimeMs,
        }
      : null,
    repo: activeRepo ?? null,
    projection: tasksQuery.data
      ? {
          watermark: tasksQuery.data.watermark,
          sourceRevision: tasksQuery.data.sourceRevision,
          status: tasksQuery.data.status,
          // 同一读面亲口报的隔离行数:非 0 时行集相对 watermark 不完整,侧栏必须说「不完整」
          // 而不是「落后 0 revisions」(2026-10-25 看板 92 / 台账 4,469)。
          isolatedRows: tasksQuery.data.invalidRows.length,
          // 切面仍带游标 = 水化在 `HYDRATION_PAGE_BUDGET` 处截断,行集只是「已读到的页」。
          // 这个事实只能由切面自己给: `status === "pending"` 同时表示「投影落后」,而落后时
          // 行集相对所报 watermark 仍是完整的——两个缺陷不能互相推断。
          hydrating: (tasksQuery.data.page?.nextCursor ?? null) !== null,
        }
      : null,
    projectionLoading: tasksQuery.isLoading,
    mount:
      enabledRepos.length === 0
        ? null
        : {
            attached: enabledRepos.filter((repo) => repo.cellState === "attached").length,
            total: enabledRepos.length,
          },
    projectTasks,
  });

  // 切仓策略(业主 2026-10-11:切回项目直接回到它上次停留的位置):useViewHistory
  const { openProject, goto } = useProjectSwitch({
    projectId,
    navigate,
    switchProject: setActiveRepoId,
    leaveProject: async () => {
      if (activeRepoId) await queryClient.cancelQueries({ predicate: (query) => query.queryKey[1] === activeRepoId });
    },
    onProjectOpened: () => setProjectSwitcherOpen(false),
  });
  const edgeJoin = useEdgeJoinEntry(openProject);
  // 实体导航出口(可寻址路由 + 最近访问)集中在此 hook;跨仓跳转先切仓再续导航。
  const {
    recentRefs,
    resetRecentRefs,
    openTaskPreview,
    openTaskDetail,
    openWork,
    navigateToEntity,
    navigateToDecision,
    focusEntityInGraph,
    focusEntityInWorkspace,
    openDecisionInPool,
    selectRuntimeEntity,
  } = useEntityNavigation({
    navigate,
    updateLocation,
    previewId,
    activeRepoId,
    enabledRepoIds: enabledRepos.map((repo) => repo.repoId),
    openInRepo: (repoId, continueInRepo) => {
      void openProject(repoId, undefined, continueInRepo);
    },
    onRepoUnavailable: () => {
      navigate({ view: "home" });
      setProjectSwitcherOpen(true);
    },
    declaredKinds,
    isWorkRoot: works.isWorkRoot,
  });

  // 最近访问是「当前仓」的邻域记录:切仓即清空,不在新仓里展示旧仓实体。
  useEffect(() => {
    resetRecentRefs();
  }, [projectId, resetRecentRefs]);

  useEffect(() => {
    if (selectedWorkRootId === null) return;
    // selectedId 落在工作根有两种含义:已经在该工作页时是「根任务详情分区打开」
    // (一条可后退的历史条目,WorkspaceView 的下钻推栈),不动;跨页深链(works 读面
    // 落地前后路由判定不一致)才归位到工作页落地。
    if (view === "workspace" && (location.scopeRootTaskId ?? null) === selectedWorkRootId) return;
    updateLocation({ ...workTargetOf(selectedWorkRootId), selectedId: null, previewId: null });
  }, [selectedWorkRootId, view, location.scopeRootTaskId, updateLocation]);

  // Task 详情三处落点(列表选中、工作页根任务、预览反向)共用同一份布线;组合细节
  // 在 views/task-detail-entry,App 只声明依赖。
  const renderTaskDetail = (
    task: TaskRow,
    framing: { readonly onBack: () => void; readonly fromViewLabel: string; readonly embedded?: boolean },
  ) => (
    <TaskDetailEntry
      task={task}
      framing={framing}
      wires={{
        projectId,
        connectionId: activeRepo?.connectionId ?? null,
        projectName: project.name,
        tasks,
        decisions: chromeDecisions,
        onSelect: openTaskDetail,
        onOpenWork: openWork,
        onNavigateDecision: navigateToDecision,
        onNavigateEntity: navigateToEntity,
        onFocusGraph: focusEntityInGraph,
        getMutationFeedback: feedbackOf,
        onProgress: (target, input) => taskActions.appendProgress(target, input),
        onSubmit: (target) => taskActions.submitTask(target),
        onComplete: (target) => taskActions.completeTask(target),
        onConsentReview: (target, reviewId) => taskActions.consentReview(target, reviewId),
        onAttest: taskActions.attestGate,
        onSetPin: handleSetPin,
        onOpenTerminal: (target) => {
          setTerminalLaunch({ requestId: crypto.randomUUID(), taskId: target.taskId, title: target.title });
          goto("terminal");
        },
        focusedEntityRef,
        recordFocus,
        docFocus,
      }}
    />
  );

  // ⌘K 命令面板(REQ-GUI-01)与关系图左栏共用统一实体索引(search-index-data):
  // 事实条目在 ⌘K 打开或左栏有搜索输入时才读,声明实体一并进搜索范围。
  const {
    entries: paletteEntries,
    onSearchActiveChange,
    facts: paletteFacts,
  } = useSearchIndex(activeRepoId, paletteOpen, projectTasks, chromeDecisions, governedEntities);
  useAppShortcuts({
    onTogglePalette: () => setPaletteOpen((open) => !open),
    // Ctrl+` = 终端页进出(PLT-TerminalWorkspace W0):不在终端页→压栈进入;
    // 在终端页→回上一视图(栈底无上一视图时回总览,保证快捷键总能离开)。
    onToggleTerminal: () => {
      if (view !== "terminal") goto("terminal");
      else if (canBack) back();
      else goto("overview");
    },
    onBack: back,
    onForward: forward,
  });

  useEffect(() => {
    if (!activeRepoId || !setupGuide) return;
    const destination = setupGuide === "provider" ? "providers" : "agentSquad";
    if (view !== destination)
      navigate({
        view: destination,
        focusedEntityRef: null,
        selectedId: null,
        previewId: null,
      });
  }, [activeRepoId, navigate, setupGuide, view]);

  // 首次运行并入 Settings → 仓库与连接(PLT-EdgeGUI-W3):无启用仓库时一次性把应用
  // 带到该页的「添加仓库/添加连接」空态,不再弹独立首次运行对话框。
  const landedOnEmptyState = useRef(false);
  useEffect(() => {
    if (!systemQuery.isSuccess || enabledRepos.length > 0 || landedOnEmptyState.current) return;
    landedOnEmptyState.current = true;
    if (view !== "settings") goto("settings");
  }, [enabledRepos.length, goto, systemQuery.isSuccess, view]);

  return (
    <LocalDocLayer mode={activeRepo?.mode ?? "local"}>
      <div className="relative z-1 flex h-dvh flex-col overflow-hidden md:flex-row">
        <AppSidebar
          project={project}
          repos={systemQuery.data?.repos ?? []}
          activeRepoId={activeRepoId}
          effectiveRepoMode={displayedRepoMode(activeRepo?.mode ?? null, effectiveTopology)}
          view={view}
          hasSelection={selected !== null}
          activeTaskCount={activeTaskCount}
          poolBadgeCount={poolBadgeCount}
          agenda={agendaQuery.data}
          projectSwitcherOpen={projectSwitcherOpen}
          onProjectSwitcherToggle={() => setProjectSwitcherOpen((open) => !open)}
          onOpenProject={(repoId) => {
            void openProject(repoId);
          }}
          onOpenProjectInNewWindow={openProjectInNewWindow}
          onOpenProjectManager={() => {
            setProjectSwitcherOpen(false);
            goto("home");
          }}
          onJoinCenter={() => {
            setProjectSwitcherOpen(false);
            edgeJoin.open();
          }}
          pinnedRepoIds={pinnedRepoIds}
          onToggleProjectPin={toggleProjectPin}
          onNavigate={goto}
          pinnedWork={(agendaQuery.data?.pinnedEntities ?? []).flatMap((item) =>
            item.kind === "task" ? [{ taskId: item.ref.replace(/^task\//u, ""), title: item.title }] : [],
          )}
          onUnpinWork={ownRead ? (taskId) => handleSetPin({ taskId }, false) : undefined}
          onOpenPinned={openTaskDetail}
          ledgerStatus={ledgerStatusBar}
          onRefreshLedger={refreshLedger}
          health={runtimeHealth}
          onOpenSystem={() => goto("system")}
        />
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {desktopOnly ? (
            <div
              data-testid="browser-capability-notice"
              className="border-b border-border px-3 py-1 ui-meta text-text-muted"
            >
              本机文件仅桌面版可用。
            </div>
          ) : null}
          <NavigationHistoryBar
            canBack={canBack}
            canForward={canForward}
            onBack={back}
            onForward={forward}
            scopeLens={
              memberScope.canUseGlobalLens && memberScope.currentPersonId
                ? {
                    value: memberScope.scopePersonId,
                    currentPersonId: memberScope.currentPersonId,
                    members: memberScope.lensMembers,
                    onChange: memberScope.setScopePersonId,
                  }
                : null
            }
          />
          {memberScope.canUseGlobalLens && memberScope.selectedPersonId && (
            <GlobalScopeBanner
              personId={memberScope.selectedPersonId}
              currentPersonId={memberScope.currentPersonId}
              peopleById={memberScope.peopleById}
              onExit={() => memberScope.setScopePersonId(null)}
            />
          )}
          <FleetVersionWarningBanner
            upgradeRequired={
              fleetOverview.overview?.nodes.some(
                (node) =>
                  node.lastFailure.kind === "value" &&
                  /^(?:edge_upgrade_required|protocol_version_unsupported)\s/u.test(node.lastFailure.text),
              ) ?? false
            }
            onOpenUpdates={() => {
              setSettingsInitialTab("updates");
              goto("settings");
            }}
          />
          <GuiBuildWarningBanner
            guiCommit={systemQuery.data?.guiBuild?.commit}
            daemonCommit={systemQuery.data?.daemon.build.commitSha}
          />
          <RepositoryReadNotice
            repoId={activeRepoId}
            onLogin={() => {
              goto("identityAccess");
              requestAccountLogin();
            }}
          />
          {activeRepoId &&
            (selected ||
              (view === "workspace" && location.scopeRootTaskId) ||
              ([
                "decisionDetail",
                "factDetail",
                "entities",
                "agentSquad",
                "schedules",
                "providers",
                "sessions",
              ].includes(view) &&
                focusedEntityRef)) && (
              <Suspense fallback={null}>
                <TodosView
                  key={`attached:${selected?.taskId ?? location.scopeRootTaskId ?? focusedEntityRef}`}
                  repoId={projectId}
                  targetRef={
                    selected
                      ? `task/${selected.taskId}`
                      : view === "workspace"
                        ? `task/${location.scopeRootTaskId}`
                        : focusedEntityRef!.split("/").slice(0, 2).join("/")
                  }
                  onNavigateEntity={navigateToEntity}
                />
              </Suspense>
            )}
          <PageEntryBoundary
            key={projectId}
            identity={pageEntryIdentity(projectId, location)}
            className="flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden"
          >
            <div className="content-viewport flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {/* The account recovery surface must stay reachable when a business read failed:
                  a ledger-level unavailable state elsewhere must not swallow its sign-in entry. */}
              {runtimeAuthTerminal.error && <ActionError>{runtimeAuthTerminal.error}</ActionError>}
              <Suspense
                fallback={
                  <div className="min-h-0 flex-1 p-3 ui-meta text-text-muted" role="status" aria-busy="true">
                    {t("agentRuntime.loading")}
                  </div>
                }
              >
                {mainSurface === "account" ? (
                  <IdentityAccessView
                    key={activeRepoId ?? "local"}
                    repos={systemQuery.data?.repos ?? []}
                    repoId={activeRepoId ?? undefined}
                    rootDir={activeRepo?.canonicalRoot ?? undefined}
                  />
                ) : mainSurface === "ledger-unavailable" ? (
                  <WorkspaceSummaryPending error={ledgerReadError} />
                ) : selected && selectedWorkRootId === null ? (
                  renderTaskDetail(selected, {
                    // 详情的局部返回与全局后退是同一能力:弹栈回上一位置(业主
                    // 2026-10-11)。原地清 selectedId 会在栈里留下与上一条目相同的
                    onBack: back,
                    fromViewLabel: navLabel(view),
                  })
                ) : decisionReadError ? (
                  <WorkspaceSummaryPending error={decisionReadError} />
                ) : view === "liveFloor" ? (
                  <LiveFloorView
                    repoId={projectId}
                    scopePersonId={memberScope.scopePersonId}
                    viewerPersonId={memberScope.currentPersonId}
                    tasks={tasks}
                    works={works}
                    onOpenTask={openTaskDetail}
                    onNavigateEntity={navigateToEntity}
                  />
                ) : view === "home" ? (
                  <HomeView
                    repos={systemQuery.data?.repos ?? []}
                    currentRepoId={activeRepoId}
                    pinnedRepoIds={pinnedRepoIds}
                    onToggleProjectPin={toggleProjectPin}
                    onOpenProject={(repoId, targetView) => {
                      void openProject(repoId, targetView);
                    }}
                    onJoinCenter={edgeJoin.open}
                  />
                ) : view === "todos" ? (
                  <TodosView
                    key={focusedEntityRef ?? "todos"}
                    repoId={projectId}
                    focusedEntityRef={focusedEntityRef}
                    onNavigateEntity={navigateToEntity}
                    selectedPersonId={memberScope.selectedPersonId}
                    currentPersonId={memberScope.currentPersonId}
                    members={memberScope.lensMembers}
                  />
                ) : view === "overview" ? (
                  workspaceSummaryQuery.data && !memberScope.identityPending ? (
                    <OverviewView
                      connectionId={activeRepo?.connectionId ?? null}
                      repoId={projectId}
                      agenda={agendaQuery.data}
                      works={memberScope.scopePersonId === null ? workIndexQuery.data : overviewWorkIndex.data}
                      titles={taskTitles}
                      workspaceSummary={workspaceSummaryQuery.data}
                      activeTaskCount={activeTaskCount}
                      health={runtimeHealth}
                      tasks={poolTasks}
                      collaboration={collaborationSummary}
                      onNavigateEntity={navigateToEntity}
                      onOpenTask={(taskId, docPath) => {
                        if (docPath) setDocFocus({ taskId, docPath });
                        openTaskDetail(taskId);
                      }}
                      onOpenSearch={() => setPaletteOpen(true)}
                      onOpenSessions={() => goto("sessions")}
                      onOpenWorks={() => goto("work")}
                      onOpenTasks={() => goto("board")}
                      onOpenCollaboration={() => goto("collaboration")}
                      onOpenPool={() => goto("decisionPool")}
                      onOpenSignoffs={(taskId) =>
                        // 人签落点与堵点直达同一可寻址路由:总池任务收口域 + 任务焦点。
                        navigate({
                          view: "decisionPool",
                          poolTab: "taskCloseout",
                          focusedEntityRef: `task/${taskId}`,
                          selectedId: null,
                          previewId: null,
                          drill: null,
                        })
                      }
                      onUnpin={ownRead ? (taskId) => handleSetPin({ taskId }, false) : undefined}
                      onUnpinEntity={ownRead ? handleUnpinEntity : undefined}
                      scopePersonId={memberScope.scopePersonId}
                      viewerPersonId={memberScope.currentPersonId}
                    />
                  ) : (
                    <WorkspaceSummaryPending error={workspaceSummaryQuery.error} />
                  )
                ) : view === "agenda" ? (
                  <AgendaView
                    repoId={projectId}
                    agenda={agendaQuery.data}
                    agendaError={agendaQuery.error instanceof Error ? agendaQuery.error.message : null}
                    onNavigateEntity={navigateToEntity}
                    onFocusGraph={focusEntityInGraph}
                  />
                ) : view === "dossier" ? (
                  <LivingDossierView
                    repoId={projectId}
                    works={projectTasks
                      .filter((task) => isWorkContainer(task))
                      .map((work) => ({
                        workId: work.taskId,
                        title: work.title,
                        status: work.canonicalStatus ?? work.coordinationStatus,
                      }))}
                    onOpenWork={openWork}
                  />
                ) : view === "work" ? (
                  <WorkView
                    tasks={tasks}
                    repoId={projectId}
                    ready={tasksQuery.data?.status === "ready"}
                    onOpenTask={openTaskDetail}
                    onNavigateEntity={navigateToEntity}
                    catalog={catalogQuery.data}
                    catalogError={catalogQuery.error instanceof Error ? catalogQuery.error.message : null}
                    daemonState={runtimeHealth.daemon.state}
                    onRefreshLedger={refreshLedger}
                    agenda={agendaQuery.data}
                    scopePersonId={memberScope.scopePersonId}
                    currentPersonId={memberScope.currentPersonId}
                    knownMembers={memberScope.memberOptions}
                    knownNodes={memberScope.nodeOptions}
                    nodeOwners={memberScope.nodeOwners}
                    peopleById={memberScope.peopleById}
                  />
                ) : view === "workspace" ? (
                  workspaceScope ? (
                    <WorkspaceView
                      key={workspaceScope.root.taskId}
                      scope={workspaceScope}
                      repoId={projectId}
                      connectionId={activeRepo?.connectionId ?? null}
                      projectName={project.name}
                      tasks={projectTasks}
                      decisions={decisions}
                      facts={facts}
                      relations={relations}
                      onNavigateEntity={navigateToEntity}
                      onSetTaskPin={ownRead ? handleSetPin : undefined}
                      onAttest={(task, gateId, mode) => {
                        void taskActions.attestGate(task, gateId, mode);
                      }}
                      onConsent={(task, reviewId) => {
                        void taskActions.consentReview(task, reviewId);
                      }}
                      feedback={feedbackOf}
                      onLoadMore={() => {
                        void workspaceScopeQuery.fetchNextPage();
                      }}
                      loadingMore={workspaceScopeQuery.isFetchingNextPage}
                      onOpenTask={openTaskDetail}
                      onPreviewTask={openTaskPreview}
                      // 根任务详情分区(业主 2026-10-11 全局导航):下钻推栈使 selectedId
                      // 落在工作根,后退弹栈回本页、前进重开;页签离开走原地改。
                      rootTaskOpen={selectedId === workspaceScope.root.taskId}
                      onOpenRootTask={() =>
                        navigate({ selectedId: workspaceScope.root.taskId, previewId: null, focusedEntityRef: null })
                      }
                      onCloseRootTask={() => updateLocation({ selectedId: null })}
                      renderRootTask={() => {
                        const root = tasks.find(({ taskId }) => taskId === workspaceScope.root.taskId);
                        // 根任务详情的局部返回与全局后退是同一能力:弹栈(与任务详情页同构)。
                        return root
                          ? renderTaskDetail(root, {
                              onBack: back,
                              fromViewLabel: navLabel("workspace"),
                              embedded: true,
                            })
                          : null;
                      }}
                    />
                  ) : (
                    <WorkspaceSummaryPending error={workspaceScopeQuery.error} />
                  )
                ) : view === "board" ? (
                  <BoardView
                    tasks={filteredBoardTasks}
                    allTasks={executableTasks}
                    wipSnapshot={taskWipQuery.data}
                    filters={boardFilters}
                    onFiltersChange={changeBoardFilters}
                    personFilterLocked={memberScope.scopePersonId !== null}
                    onSelect={openTaskPreview}
                    drill={drill}
                    favorites={favorites}
                    onToggleFavorite={toggleFavorite}
                    onStartTask={taskActions.startTask}
                    mutationFeedback={feedbackOf}
                    onSetPin={handleSetPin}
                    isolatedRows={tasksQuery.data?.invalidRows.length ?? 0}
                    hydrating={(tasksQuery.data?.page?.nextCursor ?? null) !== null}
                    currentPersonId={memberScope.currentPersonId}
                    knownMembers={memberScope.memberOptions}
                    knownNodes={memberScope.nodeOptions}
                    nodeOwners={memberScope.nodeOwners}
                    peopleById={memberScope.peopleById}
                  />
                ) : view === "collaboration" ? (
                  // 协作页舰队拓扑(task_8ce646d94):节点/通道/详情/事件全部来自
                  // repo.fleet.overview.read,daemon 侧 join,页面不再从任务列表推导。
                  <CollaborationView
                    repoId={projectId}
                    mode={activeRepo?.mode ?? "local"}
                    overview={fleetOverview.overview}
                    overviewError={fleetOverview.error}
                    overviewLoading={fleetOverview.loading}
                    onOpenTask={openTaskDetail}
                    onNavigateEntity={navigateToEntity}
                    canManageFleetNodes={memberScope.canManageFleetNodes}
                    actorPersonId={memberScope.currentPersonId}
                    peopleById={memberScope.peopleById}
                    onOpenNodeBoard={(nodeId) =>
                      navigate({
                        view: "board",
                        selectedId: null,
                        previewId: null,
                        focusedEntityRef: null,
                        drill: null,
                        taskFilters: { ...DEFAULT_TASK_FILTERS, node: nodeId },
                      })
                    }
                    onOpenNodeSessions={(nodeId) =>
                      navigate({
                        view: "sessions",
                        selectedId: null,
                        previewId: null,
                        focusedEntityRef: null,
                        drill: null,
                        sessionNodeId: nodeId,
                        sessionRange: "all",
                      })
                    }
                    onUnregisterNode={async (input) => {
                      const base = guiHostBridge()?.fleetAdmin;
                      if (!base) {
                        return { ok: false, code: "bridge_unavailable", message: "fleetAdmin bridge unavailable" };
                      }
                      const fleetAdmin =
                        activeRepoId && typeof base.forRepository === "function"
                          ? base.forRepository(activeRepoId)
                          : base;
                      const res = await fleetAdmin.unregisterNode(input);
                      if (res.ok === true && input.confirm === true) {
                        void queryClient.invalidateQueries({ queryKey: ["fleet-overview", projectId] });
                      }
                      return res;
                    }}
                    onCenterSwitch={handleCenterSwitch}
                    onPromoteFromEdge={handlePromoteFromEdge}
                    onReadEdgeLocalState={handleReadEdgeLocalState}
                    onCenterChanged={handleCenterChanged}
                  />
                ) : view === "graph" ? (
                  <EntityWorkspace
                    repoId={projectId}
                    entityKinds={entityKinds}
                    governedEntities={governedEntities}
                    focusedEntityRef={focusedEntityRef}
                    tasks={projectTasks}
                    relations={relations}
                    decisions={decisions}
                    facts={facts}
                    coverageRows={coverageRows}
                    factAnchors={factAnchors}
                    agents={runtimePlane.agents}
                    schedules={runtimePlane.schedules}
                    runtimeRelations={runtimePlane.relations}
                    onNavigateEntity={navigateToEntity}
                    onSetTaskPin={(task, pinned) => {
                      void taskActions.setTaskPin(task, pinned);
                    }}
                    onOpenDecisionPool={openDecisionInPool}
                    onFocusEntityChange={focusEntityInWorkspace}
                    recentRefs={recentRefs}
                    entries={paletteEntries}
                    relationState={triadicQuery.relationState}
                    onOpenPalette={() => setPaletteOpen(true)}
                    onSearchActiveChange={onSearchActiveChange}
                  />
                ) : view === "decisionDetail" ? (
                  <DecisionDetailRoute
                    repoId={projectId}
                    decisionId={decisionDetailLocation(focusedEntityRef)?.decisionId ?? null}
                    reviewLocation={decisionDetailLocation(focusedEntityRef)}
                    decisions={decisions}
                    tasks={projectTasks}
                    loading={triadicQuery.isPending}
                    onBack={back}
                    projectName={project.name}
                    fromViewLabel={navLabel(view)}
                    onNavigateDecision={navigateToDecision}
                    onNavigateTask={openTaskDetail}
                    onNavigateEntity={navigateToEntity}
                    onFocusGraph={focusEntityInGraph}
                    onOpenPool={openDecisionInPool}
                    onLocate={(ref) => updateLocation({ focusedEntityRef: ref })}
                    onJudge={decisionActions.judge}
                    judgeFeedback={(() => {
                      const id = decisionDetailLocation(focusedEntityRef)?.decisionId;
                      return id ? decisionActions.feedback.get(id) : undefined;
                    })()}
                    onCheckReceipt={() => {
                      const id = decisionDetailLocation(focusedEntityRef)?.decisionId;
                      if (id) void decisionActions.checkReceipt(id);
                    }}
                  />
                ) : view === "factDetail" ? (
                  <FactDetailRoute
                    repoId={projectId}
                    factRef={focusedEntityRef?.startsWith("fact/") ? focusedEntityRef : null}
                    tasks={tasks}
                    decisions={decisions}
                    onNavigateEntity={navigateToEntity}
                    onNavigateDecision={navigateToDecision}
                    onNavigateTask={openTaskDetail}
                    onFocusGraph={focusEntityInGraph}
                  />
                ) : view === "decisionPool" ? (
                  workspaceSummaryQuery.data ? (
                    <AttestationPoolView
                      repoId={projectId}
                      scopeControl={
                        <>
                          <CollaboratorFilters options={memberScope} selection={poolFilter} />
                          {poolTasksQuery.error ? (
                            <p role="alert">{poolTasksQuery.error.message}</p>
                          ) : poolTasksQuery.data?.status !== "ready" ? (
                            <p role="status">{t("views.agenda.tasksPending")}</p>
                          ) : null}
                        </>
                      }
                      decisions={decisions}
                      summary={
                        poolScoped
                          ? {
                              ...workspaceSummaryQuery.data.decisions,
                              inboxCount: poolDecisionBadge.data?.decisions.length ?? 0,
                            }
                          : workspaceSummaryQuery.data.decisions
                      }
                      facts={facts}
                      relations={relations}
                      coverageRows={coverageRows}
                      relationState={triadicQuery.relationState}
                      onPropose={decisionActions.propose}
                      proposalFeedback={decisionActions.feedback.get("proposal")}
                      onJudge={decisionActions.judge}
                      mutationFeedback={(decisionId) => decisionActions.feedback.get(decisionId)}
                      onCheckReceipt={(key) => {
                        void decisionActions.checkReceipt(key);
                      }}
                      tasks={poolTasks}
                      onAttest={taskActions.attestGate}
                      taskFeedback={feedbackOf}
                      onConsentReview={(task, reviewId) => taskActions.consentReview(task, reviewId)}
                      onNavigateTask={openTaskDetail}
                      poolTab={location.poolTab ?? "decisions"}
                      onPoolTabChange={setPoolTab}
                      focusedDecisionId={focusedDecisionId}
                      decisionsLoading={triadicQuery.decisionsPending}
                      decisionGroup={activeDecisionPoolGroup}
                      onDecisionGroupChange={setDecisionPoolGroup}
                      onFocusGraph={focusEntityInGraph}
                      onNavigateDecision={navigateToDecision}
                      onNavigateEntity={navigateToEntity}
                    />
                  ) : (
                    <WorkspaceSummaryPending error={workspaceSummaryQuery.error} />
                  )
                ) : view === "freshness" ? (
                  <FreshnessView
                    decisions={decisions}
                    coverageRows={coverageRows}
                    relationState={triadicQuery.relationState}
                    onNavigateEntity={navigateToEntity}
                  />
                ) : view === "cadence" ? (
                  <CadenceView
                    repoId={projectId}
                    collaborator={memberScope}
                    projectName={project.name}
                    works={works}
                    tasks={projectTasks}
                    agenda={agendaQuery.data}
                    decisions={decisionSummary.decisions}
                    onNavigateEntity={navigateToEntity}
                    onOpenPool={() =>
                      // 堵点直达的总池出口:决策待裁域(与总览收件箱同一条可寻址路由)。
                      navigate({
                        view: "decisionPool",
                        poolTab: "decisions",
                        focusedEntityRef: null,
                        selectedId: null,
                        previewId: null,
                        drill: null,
                      })
                    }
                  />
                ) : view === "presets" ? (
                  <PresetsView
                    repoId={projectId}
                    // G7:preset/<id> 深链接落目录页内详情(与 task 详情同构,推栈回撤原路返回)。
                    focusedPresetId={
                      focusedEntityRef?.startsWith("preset/") ? focusedEntityRef.slice("preset/".length) : null
                    }
                    onOpenPreset={(presetId) =>
                      navigate({ focusedEntityRef: `preset/${presetId}`, selectedId: null, previewId: null })
                    }
                    onExitDetail={back}
                    projectName={project.name}
                  />
                ) : view === "entities" ? (
                  <EntitiesView
                    repoId={projectId}
                    collaborator={memberScope}
                    // 实体页深链接 entitydoc/<kind>:落目录页内详情(与 preset/<id> 同构,
                    // 推栈回撤原路返回)。声明实体的 <kind>/<id> 也落这里(见 entityRoutes)。
                    focusedRef={focusedEntityRef}
                    onOpenEntityDoc={(kind) =>
                      navigate({ focusedEntityRef: `entitydoc/${kind}`, selectedId: null, previewId: null })
                    }
                    onOpenEntityRef={(ref) => navigateToEntity(ref)}
                    onExitDetail={back}
                    onOpenView={goto}
                    projectName={project.name}
                  />
                ) : view === "sessions" ? (
                  <SessionsView
                    repoId={projectId}
                    remoteEdge={activeRepo?.mode === "remote-edge"}
                    relations={edgeRelations}
                    works={works}
                    focusedEntityRef={focusedEntityRef}
                    onSelectEntity={selectRuntimeEntity}
                    // 窄容器返回键走全局弹栈;栈底(孤立深链条目)无处可退时原地清引用回列表。
                    onBack={() => (canBack ? back() : updateLocation({ focusedEntityRef: null }))}
                    // W5:「编排」段随入口撤销;session → task 的出口改指 Task 详情(派工链所在)。
                    // 会话产出的产物行经同一落点进任务详情的文件页签(复用一次性聚焦意图,不新造读面)。
                    onOpenTask={openTaskDetail}
                    onOpenTaskDoc={(taskId, docPath) => {
                      setDocFocus({ taskId, docPath });
                      openTaskDetail(taskId);
                    }}
                    scopePersonId={memberScope.scopePersonId}
                    currentPersonId={memberScope.currentPersonId}
                    nodeFilter={location.sessionNodeId ?? null}
                    onNodeFilterChange={(nodeId) => updateLocation({ sessionNodeId: nodeId })}
                    sessionRange={location.sessionRange ?? null}
                    onSessionRangeChange={(range) => updateLocation({ sessionRange: range })}
                    knownMembers={memberScope.memberOptions}
                    knownNodes={memberScope.nodeOptions}
                    nodeOwners={memberScope.nodeOwners}
                    peopleById={memberScope.peopleById}
                  />
                ) : view === "schedules" ? (
                  <SchedulesView
                    repoId={projectId}
                    collaborator={memberScope}
                    focusedEntityRef={focusedEntityRef}
                    onSelectEntity={selectRuntimeEntity}
                    onFocusSchedule={(ref) => updateLocation({ focusedEntityRef: ref })}
                    onFocusGraph={focusEntityInGraph}
                    onBack={back}
                  />
                ) : view === "artifacts" ? (
                  <ArtifactsView repoId={projectId} onNavigateTask={openTaskDetail} collaborator={memberScope} />
                ) : view === "agentSquad" ? (
                  <AgentSquadView
                    repoId={projectId}
                    tasks={projectTasks.map(({ taskId, title, activeExecutionId }) => ({
                      taskId,
                      title,
                      heldLease: activeExecutionId !== undefined,
                    }))}
                    focusedEntityRef={focusedEntityRef}
                    onSelectEntity={selectRuntimeEntity}
                    onBack={() => (canBack ? back() : updateLocation({ focusedEntityRef: null }))}
                    onFocusGraph={focusEntityInGraph}
                  />
                ) : view === "providers" ? (
                  <ProvidersView
                    repoId={projectId}
                    focusedEntityRef={focusedEntityRef}
                    onSelectEntity={selectRuntimeEntity}
                    onBack={() => (canBack ? back() : updateLocation({ focusedEntityRef: null }))}
                    onOpenAuthTerminal={(instanceId, sessionId) => {
                      setTerminalLaunch(null);
                      runtimeAuthTerminal.open(instanceId, sessionId);
                      goto("terminal");
                    }}
                  />
                ) : view === "residentCeo" ? (
                  <ResidentCeoView repoId={projectId} onNavigateEntity={navigateToEntity} />
                ) : view === "tokenUsage" ? (
                  <TokenUsageView
                    repoId={projectId}
                    // tokenAgent/<id> · tokenSquad/<id>:详情推栈,前进后退原路返回(与 schedule 同构)。
                    focusedEntityRef={focusedEntityRef}
                    onFocusMember={(ref) => navigate({ focusedEntityRef: ref })}
                    onSelectEntity={selectRuntimeEntity}
                    onOpenTask={openTaskDetail}
                    remoteEdge={activeRepo?.mode === "remote-edge"}
                    collaborator={memberScope}
                  />
                ) : view === "terminal" ? (
                  <TerminalRoute
                    repoId={projectId}
                    daemonGeneration={activeRepo?.generation ?? null}
                    tasks={projectTasks}
                    launchTask={terminalLaunch}
                    attachSession={runtimeAuthTerminal.attachSession}
                    onSessionExit={runtimeAuthTerminal.onSessionExit}
                    repoRoot={activeRepo?.canonicalRoot ?? null}
                    navigate={navigate}
                    onNavigateEntity={navigateToEntity}
                    onOpenDocument={openLocalDocument}
                  />
                ) : view === "browser" ? (
                  <BrowserView initialUrl={location.browserUrl} />
                ) : view === "system" ? (
                  <SystemView
                    activeRepoId={activeRepoId}
                    onNavigateEntity={navigateToEntity}
                    onOpenObserve={(repoId) =>
                      navigate({
                        view: "daemonObserve",
                        focusedEntityRef: `daemonRepo/${repoId}`,
                        selectedId: null,
                        previewId: null,
                      })
                    }
                  />
                ) : view === "daemonObserve" ? (
                  <DaemonObserveView
                    repoId={
                      focusedEntityRef?.startsWith("daemonRepo/")
                        ? focusedEntityRef.slice("daemonRepo/".length)
                        : activeRepoId
                    }
                    repos={systemQuery.data?.repos ?? []}
                    onBack={back}
                    onNavigateEntity={navigateToEntity}
                  />
                ) : (
                  <SettingsView
                    repoId={activeRepoId}
                    repos={systemQuery.data?.repos ?? []}
                    onOpenProject={(repoId) => {
                      void openProject(repoId);
                    }}
                    onJoinCenter={edgeJoin.open}
                    initialTab={settingsInitialTab}
                  />
                )}
              </Suspense>
            </div>
          </PageEntryBoundary>
        </main>
        {edgeSurfaceMounted &&
        !triadicQuery.graphAvailable &&
        (activeEdges.hasNextPage || activeEdges.relationState === "error") ? (
          <aside className="glass glass-overlay fixed bottom-4 left-4 z-50 rounded p-3" role="status">
            <span>{activeEdges.relationState === "error" ? "关系读取失败。" : "还有关系分页待加载。"}</span>
            {activeEdges.hasNextPage ? (
              <button disabled={activeEdges.isFetching} onClick={() => void activeEdges.fetchNextPage()}>
                加载更多关系
              </button>
            ) : null}
          </aside>
        ) : null}
        {!previewExcluded && (
          <Suspense fallback={null}>
            <TaskPreviewDrawer
              task={previewTask}
              tasks={previewTasks}
              relations={edgeRelations}
              // 抽屉单层(业主 2026-10-17):开抽屉推栈一次、层内换卡原地替换;关闭走 closePreview 一次回列表。
              onClose={closePreview}
              onOpenDetail={openTaskDetail}
              onPreviewTask={openTaskPreview}
              onSetPin={handleSetPin}
              onOpenRecord={(taskId, recordRef) => {
                setRecordFocus({ taskId, recordRef });
                openTaskDetail(taskId);
              }}
            />
          </Suspense>
        )}
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            entries={paletteEntries}
            factsIncomplete={paletteFacts.hasNextPage}
            factsLoading={paletteFacts.isFetching}
            factsError={paletteFacts.isError}
            onLoadFacts={() => void paletteFacts.fetchNextPage()}
            onSelect={navigateToEntity}
            onClose={() => setPaletteOpen(false)}
          />
        </Suspense>
        {setupGuide ? (
          <FirstRunGuide
            stage={setupGuide}
            onNext={() => setSetupGuide("agent")}
            onFinish={() => setSetupGuide(null)}
          />
        ) : null}
        {edgeJoin.wizard}
      </div>
    </LocalDocLayer>
  );
}

export function App() {
  return (
    <>
      {/* S2 视觉基础:环境光给玻璃层提供可折射的背景,#liquid 供放大层折射引用,
          两者均为 fixed/absolute 装饰面,不参与页面布局结构。 */}
      <AuroraBackdrop />
      <LiquidFilterDef />
      <ThemeProvider>
        {/* 本机文档浮层(task_89d324b5)挂在 AppShell 内:它需要当前仓的连接模式 ——
            纯展示(remote-proxy)仓本机无文件,项目外本机文件链接禁用并提示
            (PLT-EdgeGUI-W3);其余模式照常读取。 */}
        <DaemonStartupGate>
          <AppShell />
        </DaemonStartupGate>
      </ThemeProvider>
    </>
  );
}
