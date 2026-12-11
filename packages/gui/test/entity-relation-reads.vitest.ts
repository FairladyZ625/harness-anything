import { mockRpcBridge } from "./mock-rpc-bridge.ts";
// @vitest-environment happy-dom
// harness-test-tier: fast
//
// 切片 A:详情面按焦点实体读关系。这里挂真实 App / 真实组件,断言桥上真正发出的 selector:
//   1. factDetail 的详情栏发 fact entity 页读;邻域画布在切片 B 之前仍保留完整图输入(F-1);
//   2. decisionDetail 只发 entity 页读,不再排空全量 relations;
//   3. TaskRelationsTab / TaskEvidenceTab 按实体读,不发 `{repoId, limit:500}`;
//   4. 阴性对照:关系图(领地)视图仍发完整图读。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "../src/renderer/App.tsx";
import { DEFAULT_TASK_FILTERS } from "../src/renderer/model/taskFilters.ts";
import { setActiveLocale } from "../src/renderer/i18n/core.ts";
import { TaskRelationsTab } from "../src/renderer/components/taskDetail/TaskRelationsTab.tsx";
import { TaskEvidenceTab } from "../src/renderer/components/taskDetail/TaskDetailSections.tsx";
import { FactDetailRoute } from "../src/renderer/views/EntityDetailView.tsx";
import { projectedTaskFields } from "./task-projection-fields.ts";
import type { TaskRow } from "../src/renderer/model/types.ts";

const REPO_ID = "canonical";
const AT = "2026-08-29T00:00:00.000Z";

type RecordedCall = { readonly method: string; readonly payload: Record<string, unknown> | null };

function taskRow(taskId: string): Record<string, unknown> {
  return {
    taskId,
    generation: "v1",
    workspaceRevision: 1,
    createdAt: AT,
    completedAt: null,
    updatedAt: AT,
    packagePath: `tasks/${taskId}-probe`,
    coordinationStatus: "planned",
    snapshotAvailability: { consents: "known", gateWitnesses: "known" },
    closeoutAssessment: { readiness: "not_required", gates: [] },
    blockingAssessment: { taskId, state: "clear", blockers: [], warnings: [] },
    placement: {
      productLines: ["desktop"],
      spawningDecisionIds: [],
      parentTaskId: null,
      origin: "native",
      engine: "kernel/task-lifecycle/v1",
      packageDisposition: "active",
      provenance: [{ kind: "l2", ref: `tasks/${taskId}-probe/INDEX.md` }],
    },
    executionEvidence: [],
    board: { columnId: "open", rank: 3 },
    visibility: { archived: false, noise: false },
    capabilities: [{ id: "start", available: true, reason: null }],
    risk: { flagged: false },
    phase: { index: 0, reason: null, steps: ["planned", "active", "in_review", "done"] },
    snapshot: {
      revision: 1,
      task: {
        schema: "task/v2",
        taskId,
        title: `Probe ${taskId}`,
        taskClass: "standard",
        status: "planned",
        graph: "D>K",
        currentNode: "implementation",
        iteration: 0,
        createdBy: { principal: { personId: "person-probe" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
        metadata: {
          idempotencyKey: null,
          parentTaskId: null,
          workKind: "feat",
          riskTier: "low",
          urgency: "low",
          verticalId: "software/coding",
          presetId: "standard-task",
          profileId: "baseline",
          moduleKey: null,
          slug: taskId,
          surfaces: [],
          fromLegacyId: null,
        },
      },
      executions: [],
      reviews: [],
      consents: [],
      gateWitnesses: [],
      edgesTaken: [],
      lease: null,
      decisionRelations: [],
    },
  };
}

const EMPTY_GRAPH = { ok: true, edges: [], coverageRows: [], factAnchors: [], facts: [], warnings: [] };
const PAGE = { limit: 500, cursor: null, nextCursor: null };

/** 以某个视图(可带焦点实体)启动,等价于「会话停在这个页面」。 */
function startOnView(view: string, focusedEntityRef: string | null = null) {
  window.localStorage.setItem(
    `harness-view-history:${REPO_ID}`,
    JSON.stringify({
      schema: "gui-view-history/v1",
      history: {
        entries: [
          {
            view,
            selectedId: null,
            previewId: null,
            focusedEntityRef,
            taskFilters: { ...DEFAULT_TASK_FILTERS },
            drill: null,
          },
        ],
        index: 0,
      },
    }),
  );
}

const mounted: { root: Root; container: HTMLElement }[] = [];

async function mountApp(view: string, focusedEntityRef: string | null = null) {
  const calls: RecordedCall[] = [];
  const bridge: Record<string, (payload?: Record<string, unknown> | null) => Promise<unknown>> = {
    getSystemStatus: async () => ({
      schema: "gui-system-status/v1",
      ok: true,
      observedAt: AT,
      // Full `gui-system-status/v1` daemon shape: `build` is required by the daemon contract.
      daemon: {
        daemonId: "daemon-probe",
        pid: 1,
        startedAt: AT,
        protocolVersion: { major: 1, minor: 0 },
        uptimeMs: 1,
        endpoint: "sock",
        build: { version: "probe", commitSha: null },
        activeControl: null,
      },
      repos: [
        {
          repoId: REPO_ID,
          displayName: "Probe",
          canonicalRoot: "/tmp/probe",
          authoredBranch: "main",
          registrationState: "enabled",
          mode: "local",
          connectionId: "local",
          cellState: "attached",
          generation: 1,
          queueDepth: 0,
          lockState: "not_applicable",
          recoveryMs: null,
          lastError: null,
          unavailableReason: null,
        },
      ],
    }),
    getTasks: async () => ({
      ok: true,
      status: "ready",
      rows: [taskRow("task_probe")],
      invalidRows: [],
      watermark: 1,
      sourceRevision: 1,
      warnings: [],
    }),
    getWorkspaceSummary: async () => ({
      schema: "daemon.workspace-summary/v1",
      ok: true,
      status: "ready",
      tasks: { lastChangedAt: null, total: 1, byStatus: { planned: 1 } },
      decisions: {
        total: 0,
        inboxCount: 0,
        byState: { proposed: 0, in_effect: 0, rejected: 0, deferred: 0, superseded: 0, outcome_retired: 0 },
        groups: [
          { id: "proposed", states: ["proposed"], count: 0, decisionIds: [] },
          { id: "in_effect", states: ["in_effect"], count: 0, decisionIds: [] },
          { id: "rejected", states: ["rejected"], count: 0, decisionIds: [] },
          { id: "deferred", states: ["deferred"], count: 0, decisionIds: [] },
          { id: "retired", states: ["superseded", "outcome_retired"], count: 0, decisionIds: [] },
        ],
      },
      watermark: 1,
      sourceRevision: 1,
      warnings: [],
    }),
    getCatalogSnapshot: async () => ({
      schema: "gui-catalog-snapshot/v2",
      ok: true,
      status: "ready",
      repoId: REPO_ID,
      observedAt: AT,
      catalogDigest: "probe-digest--------------------------",
      defaults: { verticalId: "software/coding", presetId: "standard-task", profileId: "baseline", locale: "zh-CN" },
      presets: [],
      templates: [],
      scaffolds: { task: [], repository: [] },
      bundledAgents: [],
    }),
    getAgenda: async () => ({
      ok: true,
      status: "ready",
      inFlight: [],
      pinnedEntities: [],
      pinnedEntityOverflow: 0,
      awaitingRestart: [],
      awaitingRework: [],
      awaitingAdjudication: [],
      underReview: [],
      awaitingYou: [],
      answeredForYou: [],
      decisionReviewInProgress: [],
      awaitingDecisionReview: [],
      awaitingDecision: [],
      waitingOnOthers: [],
      dispatchable: [],
      summary: "",
      page: { sourceLimit: 100, cursor: null, nextCursor: null },
      watermark: 1,
      sourceRevision: 1,
    }),
    // 关系读:记录 selector;entity 页回空页,完整图/facet 回空形状。
    getRelationGraph: async (payload) => {
      calls.push({ method: "getRelationGraph", payload: payload ?? null });
      return payload?.facet === undefined
        ? { ...EMPTY_GRAPH, page: PAGE }
        : { ...EMPTY_GRAPH, facet: payload.facet, page: PAGE };
    },
    getDecisions: async (payload) => {
      calls.push({ method: "getDecisions", payload: payload ?? null });
      return payload?.projection === "summary"
        ? { ok: true, projection: "summary", decisions: [], warnings: [] }
        : { ok: true, decisions: [], warnings: [] };
    },
  };
  Object.defineProperty(window, "harness", {
    configurable: true,
    value: mockRpcBridge(
      new Proxy(bridge, {
        get(target, method: string) {
          if (method in target) return target[method];
          return async (payload?: Record<string, unknown> | null) => {
            calls.push({ method, payload: payload ?? null });
            return { ok: true };
          };
        },
      }),
      {
        "daemon.gui.system.read": "getSystemStatus",
        "repo.tasks.list": "getTasks",
        "repo.workspace.summary.read": "getWorkspaceSummary",
        "repo.agenda.read": "getAgenda",
        "repo.triadic.relationGraph": "getRelationGraph",
        "repo.decisions.list": "getDecisions",
        "repo.agentRuntime.overview": "getAgentRuntimeOverview",
        "repo.gui.catalog.snapshot": "getCatalogSnapshot",
      },
    ),
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  startOnView(view, focusedEntityRef);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(App)));
  });
  for (let index = 0; index < 8; index += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return { calls: () => calls.slice() };
}

const graphCalls = (calls: readonly RecordedCall[]) =>
  calls.filter(({ method }) => method === "getRelationGraph").map(({ payload }) => payload ?? {});
const fullGraphCalls = (calls: readonly RecordedCall[]) =>
  graphCalls(calls).filter((payload) => payload.entity === undefined && payload.facet === undefined);
const entityCalls = (calls: readonly RecordedCall[]) =>
  graphCalls(calls).filter((payload) => typeof payload.entity === "string");

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  setActiveLocale("zh-CN");
});

afterEach(() => {
  while (mounted.length > 0) {
    const { root, container } = mounted.pop()!;
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  Reflect.deleteProperty(window, "harness");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("详情面按焦点实体读关系", () => {
  it("factDetail 的详情栏发 fact entity 页读,邻域画布保留完整图输入(切片 B 前)", async () => {
    const { calls } = await mountApp("factDetail", "fact/F-ABC12345");
    expect(entityCalls(calls())).toContainEqual({ repoId: REPO_ID, entity: "fact/F-ABC12345", limit: 500 });
    // 画布要保住 ±2 跳可见行为,所以完整图输入仍在(评审 F-1 的最小修法);详情栏不用它。
    expect(fullGraphCalls(calls())).toContainEqual({ repoId: REPO_ID, limit: 500 });
  });

  it("decisionDetail 只发 decision 的 entity 页读,不触发全量 relations", async () => {
    const { calls } = await mountApp("decisionDetail", "decision/dec-1");
    await vi.waitFor(() => {
      expect(entityCalls(calls())).toContainEqual({ repoId: REPO_ID, entity: "decision/dec-1", limit: 500 });
    });
    expect(entityCalls(calls())).toContainEqual({ repoId: REPO_ID, entity: "decision/dec-1", limit: 500 });
    expect(fullGraphCalls(calls())).toEqual([]);
  });

  it("阴性对照:关系图(领地)视图仍取完整图", async () => {
    const { calls } = await mountApp("graph");
    expect(fullGraphCalls(calls())).toContainEqual({ repoId: REPO_ID, limit: 500 });
    expect(entityCalls(calls())).toEqual([]);
  });
});

describe("TaskRelationsTab", () => {
  const task: TaskRow = {
    taskId: "task-bound",
    title: "Bound task",
    projectId: REPO_ID,
    coordinationStatus: "active",
    rawStatus: "active",
    freshness: "fresh",
    packageDisposition: "active",
    closeoutReadiness: "not_required",
    engine: "local",
    source: "local-document",
    lastKnownAt: AT,
    gates: [],
    docs: [],
    ...projectedTaskFields("active"),
  };

  it("按 task 实体读并排空该实体的页,不读完整关系图", async () => {
    const calls: Record<string, unknown>[] = [];
    viStubRelationGraph(async (payload) => {
      calls.push(payload);
      return payload.cursor === undefined
        ? {
            ...EMPTY_GRAPH,
            edges: [
              {
                relationId: "rel-1",
                sourceRef: "task/task-bound",
                targetRef: "task/task-other",
                relationType: "depends-on",
                direction: "directed",
                strength: "strong",
                origin: "declared",
                state: "active",
                current: true,
                rationale: "fixture",
                ownerRef: "task/task-bound",
                sourcePath: "event:fixture",
                recordIndex: 0,
              },
            ],
            page: { limit: 500, cursor: null, nextCursor: "entity-next" },
          }
        : { ...EMPTY_GRAPH, page: { limit: 500, cursor: "entity-next", nextCursor: null } };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskRelationsTab, { task, onOpenSession: () => undefined }),
          ),
        );
      });
      for (let index = 0; index < 8; index += 1)
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      expect(calls).toEqual([
        { repoId: REPO_ID, entity: "task/task-bound", limit: 500 },
        { repoId: REPO_ID, entity: "task/task-bound", limit: 500, cursor: "entity-next" },
      ]);
    } finally {
      await act(async () => root.unmount());
      Reflect.deleteProperty(window, "harness");
    }
  });
});

function viStubRelationGraph(
  read: (payload: { readonly cursor?: string } & Record<string, unknown>) => Promise<unknown>,
) {
  Object.defineProperty(window, "harness", {
    configurable: true,
    value: mockRpcBridge(
      {
        getRelationGraph: read,
        getAgentRuntimeOverview: async () => ({ ok: true, sessions: [] }),
      },
      {
        "daemon.gui.system.read": "getSystemStatus",
        "repo.tasks.list": "getTasks",
        "repo.workspace.summary.read": "getWorkspaceSummary",
        "repo.agenda.read": "getAgenda",
        "repo.triadic.relationGraph": "getRelationGraph",
        "repo.decisions.list": "getDecisions",
        "repo.agentRuntime.overview": "getAgentRuntimeOverview",
        "repo.gui.catalog.snapshot": "getCatalogSnapshot",
      },
    ),
  });
}

function uiTask(taskId: string, title: string): TaskRow {
  return {
    taskId,
    title,
    projectId: REPO_ID,
    coordinationStatus: "active",
    rawStatus: "active",
    freshness: "fresh",
    packageDisposition: "active",
    closeoutReadiness: "not_required",
    engine: "local",
    source: "local-document",
    lastKnownAt: AT,
    gates: [],
    docs: [],
    ...projectedTaskFields("active"),
  };
}

function edgeRow(
  relationId: string,
  sourceRef: string,
  targetRef: string,
  relationType = "relates",
): Record<string, unknown> {
  return {
    relationId,
    workspaceRevision: 1,
    sourceRef,
    targetRef,
    relationType,
    direction: "directed",
    strength: "strong",
    origin: "declared",
    state: "active",
    targetObservedVersion: 1,
    currentTargetVersion: 1,
    freshness: "current",
    rationale: "fixture",
    ownerRef: sourceRef,
    sourcePath: "event:fixture",
    recordIndex: 0,
    current: true,
  };
}

function factGraphRow(ref: string): Record<string, unknown> {
  return {
    schema: "task-fact-row/v1",
    ref,
    factId: ref.replace(/^fact\//u, ""),
    statement: `statement ${ref}`,
    source: "fixture",
    observedAt: AT,
    confidence: "high",
    memoryClass: "semantic",
    memoryTags: [],
    provenance: [],
    liveness: "standing",
    invalidated: false,
    archived: false,
  };
}

async function mountElement(element: ReturnType<typeof createElement>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, element));
  });
  for (let index = 0; index < 10; index += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return { container };
}

describe("factDetail 邻域保留 ±2 跳(F-1 回归)", () => {
  it("focus → A → B 的第二跳节点在画布上可见", async () => {
    const focus = "fact/F-ABC12345";
    const secondHop = "task/task-neighbor-b";
    const calls: Record<string, unknown>[] = [];
    Object.defineProperty(window, "harness", {
      configurable: true,
      value: mockRpcBridge(
        {
          getRelationGraph: async (payload: Record<string, unknown>) => {
            calls.push(payload);
            if (payload.entity === focus)
              return {
                ...EMPTY_GRAPH,
                edges: [edgeRow("rel-focus-a", focus, "task/task-neighbor-a")],
                facts: [factGraphRow(focus)],
                page: PAGE,
              };
            if (payload.entity !== undefined) return { ...EMPTY_GRAPH, page: PAGE };
            if (payload.facet !== undefined) return { ...EMPTY_GRAPH, facet: payload.facet, page: PAGE };
            // 完整图:焦点 → A、A → B。画布只有拿到这份输入才能铺出第二跳。
            return {
              ...EMPTY_GRAPH,
              edges: [
                edgeRow("rel-focus-a", focus, "task/task-neighbor-a"),
                edgeRow("rel-a-b", "task/task-neighbor-a", secondHop),
              ],
              facts: [factGraphRow(focus)],
              page: PAGE,
            };
          },
          getAgentRuntimeOverview: async () => ({ ok: true, sessions: [] }),
        },
        {
          "daemon.gui.system.read": "getSystemStatus",
          "repo.tasks.list": "getTasks",
          "repo.workspace.summary.read": "getWorkspaceSummary",
          "repo.agenda.read": "getAgenda",
          "repo.triadic.relationGraph": "getRelationGraph",
          "repo.decisions.list": "getDecisions",
          "repo.agentRuntime.overview": "getAgentRuntimeOverview",
          "repo.gui.catalog.snapshot": "getCatalogSnapshot",
        },
      ),
    });
    const { container } = await mountElement(
      createElement(FactDetailRoute, {
        repoId: REPO_ID,
        factRef: focus,
        tasks: [uiTask("task-neighbor-a", "Neighbor A"), uiTask("task-neighbor-b", "Neighbor B")],
        decisions: [],
      }),
    );
    expect(calls.some((payload) => payload.entity === focus)).toBe(true);
    expect(calls.some((payload) => payload.entity === undefined && payload.facet === undefined)).toBe(true);
    const chipText = [...container.querySelectorAll("[data-testid='ego-chip']")]
      .map((chip) => chip.textContent ?? "")
      .join("\n");
    expect(chipText).toContain("Neighbor B");
  });
});

describe("TaskEvidenceTab 按实体读,不排空全量关系图(F-2)", () => {
  it("先读 task 实体,再逐个读 owned fact 实体;不发 {repoId, limit:500}", async () => {
    const taskRef = "task/task-bound";
    const firstFact = "fact/F-ONE11111";
    const secondFact = "fact/F-TWO22222";
    const calls: Record<string, unknown>[] = [];
    Object.defineProperty(window, "harness", {
      configurable: true,
      value: mockRpcBridge(
        {
          getRelationGraph: async (payload: Record<string, unknown>) => {
            calls.push(payload);
            if (payload.entity === taskRef)
              return {
                ...EMPTY_GRAPH,
                edges: [
                  edgeRow("rel-p1", taskRef, firstFact, "produces"),
                  edgeRow("rel-p2", taskRef, secondFact, "produces"),
                ],
                facts: [factGraphRow(firstFact), factGraphRow(secondFact)],
                page: PAGE,
              };
            if (payload.entity === firstFact)
              return {
                ...EMPTY_GRAPH,
                edges: [edgeRow("rel-e1", "decision/dec-1/C1", firstFact, "evidenced-by")],
                facts: [factGraphRow(firstFact)],
                coverageRows: [
                  {
                    decisionRef: "decision/dec-1",
                    claimRef: "decision/dec-1/C1",
                    status: "covered",
                    covered: true,
                    fulfillment: "delivered",
                    relationPath: ["rel-e1"],
                  },
                ],
                page: PAGE,
              };
            if (payload.entity !== undefined) return { ...EMPTY_GRAPH, page: PAGE };
            if (payload.facet !== undefined) return { ...EMPTY_GRAPH, facet: payload.facet, page: PAGE };
            throw new Error(`TaskEvidenceTab must not issue the complete graph read: ${JSON.stringify(payload)}`);
          },
          getDecisions: async () => ({ ok: true, decisions: [], warnings: [] }),
          getAgentRuntimeOverview: async () => ({ ok: true, sessions: [] }),
        },
        {
          "daemon.gui.system.read": "getSystemStatus",
          "repo.tasks.list": "getTasks",
          "repo.workspace.summary.read": "getWorkspaceSummary",
          "repo.agenda.read": "getAgenda",
          "repo.triadic.relationGraph": "getRelationGraph",
          "repo.decisions.list": "getDecisions",
          "repo.agentRuntime.overview": "getAgentRuntimeOverview",
          "repo.gui.catalog.snapshot": "getCatalogSnapshot",
        },
      ),
    });
    const { container } = await mountElement(
      createElement(TaskEvidenceTab, { task: uiTask("task-bound", "Bound task") }),
    );
    expect(calls.map((payload) => payload.entity)).toEqual(expect.arrayContaining([taskRef, firstFact, secondFact]));
    expect(calls.filter((payload) => payload.entity === undefined && payload.facet === undefined)).toEqual([]);
    expect(container.textContent).toContain(`statement ${firstFact}`);
  });
});
