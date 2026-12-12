// harness-test-tier: fast
// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { setActiveLocale } from "../src/renderer/i18n/core.ts";
import { CommandPalette, type PaletteEntry } from "../src/renderer/components/CommandPalette.tsx";
import { TaskPreviewDrawer } from "../src/renderer/components/TaskPreviewDrawer.tsx";
import { AgentCard } from "../src/renderer/components/runtime/AgentCard.tsx";
import { ProviderInspector } from "../src/renderer/components/runtime/RuntimeInspector.tsx";
import { SessionInspector } from "../src/renderer/components/sessions/SessionInspector.tsx";
import { DecisionsView } from "../src/renderer/views/DecisionsView.tsx";
import type { DecisionJudgmentConsent, DecisionRow, EventEntry, TaskRow } from "../src/renderer/model/types.ts";
import type { RuntimeDockRow } from "../src/renderer/components/runtime/useRuntimeWorkspace.ts";
import type { SessionRow } from "../src/renderer/sessions-model.ts";
import type { AgentRuntimeSessionDto } from "@harness-anything/daemon/protocol";
import {
  AGENT_ID,
  DECISION_ID,
  FIXTURE_AGENT_DETAIL,
  FIXTURE_AGENT_ROW,
  FIXTURE_DECISIONS,
  FIXTURE_DOCK_ROW,
  FIXTURE_FACTS,
  FIXTURE_INSTANCE,
  FIXTURE_RELATIONS,
  FIXTURE_SESSION_DTO,
  FIXTURE_SQUAD_ROW,
  FIXTURE_TASKS,
  TASK_A_ID,
  fixtureTaskRow,
} from "./entityIdGateFixtures.ts";

/**
 * W6 Goal 第三个合取项(`task_be076d3ac25b87b79be09b02dd`)原判「只显示前 N 条必须显形」;
 * 2026-08-25 泽宇裁决升格为「不许要求用户点击显形」,站点改为**完整渲染**:
 * 命令面板、任务预览抽屉的事件流、provider/agent/session inspector 会话段、判定历史。
 * 每条断言改成两个方向:全量行在 DOM 里 + 「再显示」按钮不存在(负向断言防倒退)。
 */

const noop = () => undefined;

function paletteEntries(total: number): PaletteEntry[] {
  return Array.from({ length: total }, (_, index) => ({
    ref: `task/task_${String(index).padStart(6, "0")}`,
    label: `Task ${index}`,
    entity: "task" as const,
  }));
}

function taskWithEvents(total: number): TaskRow {
  const events: EventEntry[] = Array.from({ length: total }, (_, index) => ({
    at: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
    projectId: "repo-g10",
    taskId: TASK_A_ID,
    summary: `事件 ${index}`,
  }));
  return { ...fixtureTaskRow(TASK_A_ID, "W6 截断显形"), events };
}

function dockRows(total: number): RuntimeDockRow[] {
  return Array.from({ length: total }, (_, index) => ({
    ...FIXTURE_DOCK_ROW,
    runtimeSessionId: `session-${index}`,
    dispatchId: `dispatch-${index}`,
    agentId: AGENT_ID,
  }));
}
/** 会话页 sibling 行(SessionRow):同组轮次行,整组渲染不分批。 */
function siblingRows(total: number): SessionRow[] {
  return Array.from({ length: total }, (_, index) => ({
    kind: "round" as const,
    roundIndex: total - index,
    runtimeSessionId: `session-${index}`,
    dispatchId: `dispatch_${String(index).padStart(24, "0")}`,
    agentId: AGENT_ID,
    agentName: "G10 Agent",
    squadId: null,
    instanceId: FIXTURE_SESSION_DTO.instanceId,
    taskId: TASK_A_ID,
    taskTitle: "G10 探针任务甲",
    startedAt: `2026-08-20T0${index % 10}:00:00.000Z`,
    status: "running" as const,
    delegation: null,
  }));
}

function sessionDtos(total: number): AgentRuntimeSessionDto[] {
  return Array.from({ length: total }, (_, index) => ({
    ...FIXTURE_SESSION_DTO,
    runtimeSessionId: `session-${index}`,
  }));
}

function decisionWithConsents(total: number): DecisionRow {
  const consents = Array.from({ length: total }, (_, index) => ({
    schema: "decision-judgment-consent/v1",
    consentId: `consent-${index}`,
    decisionId: DECISION_ID,
    action: "accept",
    targetState: "in_effect",
    machineDigest: `sha256:${String(index).repeat(4)}`,
    actor: { kind: "agent", id: AGENT_ID },
    source: { kind: "cli" },
    consentedAt: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
  })) as unknown as DecisionJudgmentConsent[];
  return { ...FIXTURE_DECISIONS[0], decisionId: DECISION_ID, judgmentConsents: consents };
}

function renderDecisions(decisions: DecisionRow[]): string {
  return renderToStaticMarkup(
    createElement(DecisionsView, {
      decisions,
      tasks: FIXTURE_TASKS,
      relations: FIXTURE_RELATIONS,
      facts: FIXTURE_FACTS,
      onJudge: () => Promise.resolve({ state: "success", kind: "accept", opId: "op-w6", hint: "fixture" } as never),
      mutationFeedback: noop,
      onCheckReceipt: noop,
      relationState: "ready",
      coverageRows: [],
    }),
  );
}

describe("W6 Goal 第三项:命令面板保留完整搜索并限制 DOM", () => {
  beforeAll(() => setActiveLocale("en-US"));

  it("命令面板对 5 万条目只挂载视口附近 DOM", () => {
    const markup = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        entries: paletteEntries(50_000),
        onSelect: noop,
        onClose: noop,
      }),
    );
    expect(markup.match(/>Task \d+</gu)?.length ?? 0).toBeGreaterThan(0);
    expect(markup.match(/>Task \d+</gu)!.length).toBeLessThanOrEqual(30);
    expect(markup).not.toContain('data-testid="command-palette-more"');
    expect(markup).not.toContain("remaining");
  });

  it("命令面板小结果集同样没有批量按钮", () => {
    const markup = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        entries: paletteEntries(7),
        onSelect: noop,
        onClose: noop,
      }),
    );
    expect(markup).not.toContain('data-testid="command-palette-more"');
    expect(markup).not.toContain("remaining");
  });

  it("任务预览抽屉的事件流完整渲染全部事件", () => {
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(TaskPreviewDrawer, {
          task: taskWithEvents(10),
          tasks: FIXTURE_TASKS,
          relations: FIXTURE_RELATIONS,
          onClose: noop,
          onOpenDetail: noop,
          onPreviewTask: noop,
          onSetPin: noop,
        }),
      ),
    );
    expect(markup.match(/事件 \d+/gu)).toHaveLength(10);
    expect(markup).toContain('data-testid="task-preview-pin-toggle"');
    expect(markup).not.toContain('data-testid="task-preview-events-more"');
    expect(markup).not.toContain("remaining");
  });

  it("provider inspector 的会话段完整渲染全部会话", () => {
    const markup = renderToStaticMarkup(
      createElement(ProviderInspector, {
        instance: FIXTURE_INSTANCE as never,
        sessions: sessionDtos(12),
        onOpenSession: noop,
      }),
    );
    expect(markup.match(/session-\d+/gu)).toHaveLength(12);
    expect(markup).not.toContain('data-testid="runtime-inspector-sessions-more"');
    expect(markup).not.toContain("remaining");
  });

  it("agent 详情的最近会话段完整渲染全部会话(原 inspector 段并入详情)", () => {
    const markup = renderToStaticMarkup(
      createElement(AgentCard, {
        detail: FIXTURE_AGENT_DETAIL,
        row: FIXTURE_AGENT_ROW,
        squads: [FIXTURE_SQUAD_ROW],
        instances: [],
        busy: false,
        onSave: noop,
        onDispatch: noop,
        onSelectRuntime: noop,
        sessions: dockRows(12),
        onOpenSession: noop,
      }),
    );
    expect(markup.match(/data-testid="agent-session-/gu)).toHaveLength(12);
    expect(markup).not.toContain('data-testid="runtime-inspector-related-more"');
    expect(markup).not.toContain("remaining");
  });

  // 会话页右栏归会话页重构(task_1994d52c):2026-08-25 裁决同样适用——同伴会话
  // 整段渲染,不再分批;此处断言与 provider/agent inspector 同构。
  it("session inspector 的同伴会话段完整渲染全部行", () => {
    const rows = siblingRows(13);
    const markup = renderToStaticMarkup(
      createElement(SessionInspector, {
        row: rows[0],
        siblings: rows.slice(1),
        squadNames: new Map(),
        onSelectSession: noop,
        onOpenTask: noop,
        onSelectEntity: noop,
      }),
    );
    expect(markup.match(/>G10 Agent</gu)).toHaveLength(12);
    expect(markup).not.toContain('data-testid="runtime-inspector-siblings-more"');
    expect(markup).not.toContain("remaining");
  });

  it("canonical 判定历史完整渲染全部 consents", () => {
    const markup = renderDecisions([decisionWithConsents(20)]);
    expect(markup.match(/consent-\d+/gu)).toHaveLength(20);
    expect(markup).not.toContain('data-testid="decisions-history-more"');
    expect(markup).not.toContain("remaining");
    // 终态沉底折叠(视觉基线 §1.4):历史默认收起成一行计数,details 不带 open;
    // 全部条目仍在 DOM(完整渲染裁决不变),点开即见。(本文件 locale=en-US)
    expect(markup).toContain("<details");
    expect(markup).not.toContain("<details open");
    expect(markup).toMatch(/canonical judgment history/i);
    expect(markup).toMatch(/20 entries/);
  });

  it("判定历史不满一批时也没有批量按钮", () => {
    const markup = renderDecisions([decisionWithConsents(3)]);
    expect(markup.match(/consent-\d+/gu)).toHaveLength(3);
    expect(markup).not.toContain('data-testid="decisions-history-more"');
    expect(markup).not.toContain("remaining");
  });
});
