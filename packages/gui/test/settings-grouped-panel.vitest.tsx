import { mockRpcBridge } from "./mock-rpc-bridge.ts";
// harness-test-tier: integration
// @vitest-environment happy-dom
// 设置页仓库面板的分组呈现:分组与逐项解释从 daemon catalog snapshot 的呈现元数据
// (settingsGroups + settingsFields 的 group/effect/defaultValue)派生;覆盖:
// ①分组按声明序渲染且每组有一句说明;②每个字段都有「改了会怎样」行;
// ③高级组默认折叠、可展开,搜索时自动展开;④当前值 ≠ 默认值时出现「已修改」标记,
// 恢复默认把草稿拨回默认值并随提交带出;⑤roles 按角色键粒度标记与恢复;
// ⑥页内搜索按名称/说明/后果过滤;⑦「只有你本人能保存」的提示常驻;
// ⑧枚举取值旁有人话解释;⑨门映射编辑面归托管配置与本地门组。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsView } from "../src/renderer/views/SettingsView.tsx";
import { catalogQueryKeys } from "../src/renderer/catalog-data.ts";
import { settingsQueryKeys } from "../src/renderer/settings-data.ts";
import { setActiveLocale } from "../src/renderer/i18n/core.ts";
import { gateAppliesTo, gateGovernanceFields } from "@harness-anything/kernel";
import {
  mappedSourceIds,
  sourceFields,
  governableSourceIds,
  settingsFieldsFace,
  settingsGroupsFace,
} from "./settings-catalog-snapshot.ts";

const REPO_ID = "settings-grouped-probe";
const AT = "2026-10-01T00:00:00.000Z";
const SETTINGS = {
  schema: "settings/v1" as const,
  settingsId: "repository" as const,
  defaultVertical: "software/coding",
  defaultPreset: "standard-task",
  defaultProfile: "baseline",
  reviewIndependence: "execution" as const,
  closeout: { profile: "standard" as const },
  locale: "zh-CN" as const,
  scaffolds: { task: "governance/task-scaffold.json", repository: "governance/repository-scaffold.json" },
};
/** daemon settings read 的 values 面:默认值态(没有「已修改」标记)。 */
const SETTINGS_VALUES = {
  defaultVertical: "software/coding",
  defaultPreset: "standard-task",
  defaultProfile: "baseline",
  roles: {},
  reviewIndependence: "execution",
  reviewReturnBudget: 2,
  taskScaffold: "governance/task-scaffold.json",
  repositoryScaffold: "governance/repository-scaffold.json",
  closeoutProfile: "standard",
  closeoutReview: false,
  closeoutConsent: false,
  closeoutFactDisposition: false,
  closeoutCodeDoc: false,
  agendaPinLimit: 30,
  wipLimit: 5,
  rootThreshold: 8,
  worktreeSetup: [],
  restoreDrillRetention: 3,
  locale: "zh-CN",
  overviewWatchedActivityDays: 3,
};
const SNAPSHOT = {
  schema: "gui-catalog-snapshot/v2" as const,
  ok: true as const,
  status: "ready" as const,
  repoId: REPO_ID,
  observedAt: AT,
  catalogDigest: "settings-grouped-digest-------------------",
  defaults: { verticalId: "software/coding", presetId: "standard-task", profileId: "baseline", locale: "zh-CN" },
  // settingsFields/settingsGroups 与 daemon gui-catalog 同一映射(契约字段 + 呈现元数据)。
  settingsFields: settingsFieldsFace(),
  settingsGroups: settingsGroupsFace(),
  presets: [
    {
      id: "standard-task",
      title: "Standard Task",
      description: "标准任务",
      verticalId: "software/coding",
      sourceKind: "bundled" as const,
      validity: "valid" as const,
      version: "3.0.0",
      kind: null,
      defaultProfile: "baseline",
      profiles: [{ id: "baseline", title: "Baseline" }],
      entrypoints: [],
      issues: [],
      shadows: null,
    },
  ],
  verticals: [
    {
      id: "software/coding",
      title: "Software / Coding",
      version: "1",
      source: "builtin" as const,
      available: true,
      valid: true,
      issues: [],
    },
  ],
  templates: [],
  scaffolds: { task: ["governance/task-scaffold.json"], repository: ["governance/repository-scaffold.json"] },
  bundledAgents: ["closeout-reviewer"],
  gateMappings: {
    adapters: [...mappedSourceIds, "none"],
    appliesTo: [...gateAppliesTo],
    adapterFields: sourceFields,
    governanceFields: [...gateGovernanceFields],
    governableAdapters: [...governableSourceIds],
  },
};
const AGENT_ROWS = [
  {
    id: "arch-reviewer",
    name: "Arch Reviewer",
    runtimes: [{ type: "codex" }],
    instance: null,
    permissionMode: null,
    role: "worker",
    layer: "installed",
  },
];
const mounted: { root: Root; container: HTMLElement }[] = [];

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
});

async function mountView(values: Record<string, unknown> = {}): Promise<HTMLElement> {
  const merged = { ...SETTINGS_VALUES, ...values },
    updateSettings = vi.fn(async (payload: Record<string, unknown>) => ({
      schema: "command-receipt/v2",
      ok: true,
      command: "settings-update",
      outcome: "applied",
      opId: String(payload.idempotencyKey),
      revision: 2,
    }));
  Object.defineProperty(window, "harness", {
    configurable: true,
    value: mockRpcBridge(
      {
        updateSettings,
        getSettings: async () => ({
          schema: "daemon.settings-read/v1",
          ok: true,
          settings: SETTINGS,
          values: merged,
          revision: 1,
          lastChanged: "initial",
          decisionPoints: [
            {
              pointId: "dispatch-stop-reason",
              bindingDigest: "b".repeat(64),
              bindingKey: "dispatch-stop-reason@bbbbbbbbbbbb",
              on: "dispatch.settled",
              revision: "1",
              question: {
                version: "pilot2-choice-v2",
                type: "choice",
                prompt: "Classify the settlement",
                options: [],
                criteria: {},
              },
              when: { outcome: ["stopped"] },
              input: [{ field: "report.body", maxLength: 2000, redactionRevision: "report-summary-v1" }],
              projectionSample: "report: Synthetic report [LOCAL_PATH]",
            },
          ],
        }),
      },
      { "repo.settings.read": "getSettings", "repo.settings.update": "updateSettings" },
    ),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsQueryKeys.read(REPO_ID), {
    schema: "daemon.settings-read/v1",
    ok: true,
    settings: SETTINGS,
    values: merged,
    revision: 1,
    lastChanged: "initial",
    decisionPoints: [
      {
        pointId: "dispatch-stop-reason",
        bindingDigest: "b".repeat(64),
        bindingKey: "dispatch-stop-reason@bbbbbbbbbbbb",
        on: "dispatch.settled",
        revision: "1",
        question: {
          version: "pilot2-choice-v2",
          type: "choice",
          prompt: "Classify the settlement",
          options: [],
          criteria: {},
        },
        when: { outcome: ["stopped"] },
        input: [{ field: "report.body", maxLength: 2000, redactionRevision: "report-summary-v1" }],
        projectionSample: "report: Synthetic report [LOCAL_PATH]",
      },
    ],
  });
  client.setQueryData(catalogQueryKeys.snapshot(REPO_ID), SNAPSHOT);
  client.setQueryData(["agents", REPO_ID], AGENT_ROWS);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SettingsView, { repoId: REPO_ID, repos: [], onOpenProject: () => {} }),
      ),
    );
  });
  for (let index = 0; index < 4; index += 1)
    await act(async () => {
      await Promise.resolve();
    });
  return container;
}

function input(container: HTMLElement, testId: string): HTMLInputElement {
  const element = container.querySelector(`[data-testid="${testId}"]`);
  expect(element, `${testId} 未渲染`).toBeTruthy();
  return element as HTMLInputElement;
}

function saveButton(container: HTMLElement): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "提交到仓库");
  expect(button, "提交按钮未渲染").toBeTruthy();
  return button!;
}

function lastUpdatePayload(): Record<string, unknown> {
  const bridge = window.harness as unknown as {
    readonly updateSettings: { readonly mock: { readonly calls: unknown[][] } };
  };
  const call = bridge.updateSettings.mock.calls.at(-1);
  expect(call, "settings update 未发出").toBeTruthy();
  return call![0] as Record<string, unknown>;
}

/** 面板里的区块标题(Section header 文本)按出现顺序。 */
function sectionTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll("section > div > span")].map((node) => node.textContent ?? "");
}

describe("设置页按用途分组并逐项解释", () => {
  it("命令拦截可读取、编辑、新增、删除并提交,恢复默认显式清空规则", async () => {
    const rule = { id: "release", pattern: "npm run release", agent: "worker" },
      container = await mountView({ runtimeCommandInterceptions: [rule] });
    expect(input(container, "command-interception-0-id").value).toBe("release");
    expect(input(container, "command-interception-0-pattern").value).toBe(rule.pattern);
    expect(input(container, "command-interception-0-agent").value).toBe("worker");
    const change = async (testId: string, value: string) =>
      act(async () => {
        const field = input(container, testId);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await change("command-interception-0-pattern", "^git push ");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="command-interception-add"]')!.click(),
    );
    await change("command-interception-1-id", "deploy");
    await change("command-interception-1-pattern", "npm run deploy");
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().runtimeCommandInterceptions).toEqual([
      { ...rule, pattern: "^git push " },
      { id: "deploy", pattern: "npm run deploy" },
    ]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="command-interception-0-remove"]')!.click(),
    );
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().runtimeCommandInterceptions).toEqual([{ id: "deploy", pattern: "npm run deploy" }]);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="settings-runtimeCommandInterceptions-restore"]')!
        .click(),
    );
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().runtimeCommandInterceptions).toEqual([]);
    expect(container.querySelector('[data-testid="settings-runtimeCommandInterceptions-modified"]')).toBeNull();
  });

  it("命令规则可切换到精确审核命令并保留规则范围", async () => {
    const rule = { id: "task-bridge", pattern: "^ha task-create", agent: "ceo" },
      container = await mountView({ runtimeCommandInterceptions: [rule] }),
      kind = container.querySelector<HTMLSelectElement>('[data-testid="command-interception-0-kind"]')!;
    expect(kind.value).toBe("pattern");
    await act(async () => {
      kind.value = "approvedCommand";
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(input(container, "command-interception-0-pattern").getAttribute("aria-label")).toBe("完整命令（精确匹配）");
    const change = async (testId: string, value: string) =>
      act(async () => {
        const field = input(container, testId);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await change("command-interception-0-pattern", '/opt/ha/bridge task-create \'{"title":"slice"}\'');
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().runtimeCommandInterceptions).toEqual([
      { id: rule.id, agent: rule.agent, approvedCommand: '/opt/ha/bridge task-create \'{"title":"slice"}\'' },
    ]);
  });

  it("分组按声明序渲染,每组有一句说明,每个字段带「改了会怎样」行", async () => {
    const container = await mountView();
    expect(sectionTitles(container)).toEqual([
      "仓库设置",
      "新任务默认值",
      "默认派工角色",
      "Agent 技能",
      "工人权限",
      "评审与收口",
      "判断点",
      "交付",
      "托管配置与本地门",
      "容量与议程",
      "任务工作区",
      "定时任务",
      "派工记录",
      "备份",
      "呈现",
    ]);
    // 页面只有设置分组:没有只显示内部标识的「归属」区块。
    expect(container.textContent).not.toContain("settings/repository");
    // 组说明:每组标题下有一句弱色说明。
    expect(container.textContent).toContain("新建任务时默认用什么");
    // 每个可见字段都有后果行:抽两个代表(普通组 + 展开后的高级组)。
    expect(container.textContent).toContain("改了会怎样：新任务会套用这个预设的计划模板");
    expect(container.textContent).toContain("改了会怎样：派工会先选这里指定的 Agent");
    // 「定时任务」组:补跑时限带名称、说明与后果三件文案。
    expect(container.textContent).toContain("定时任务补跑时限（毫秒）");
    expect(container.textContent).toContain("定时任务到点时如果没有机器醒着，晚多久之内还补跑这一次");
    expect(container.textContent).toContain("改了会怎样：调大：机器睡眠或后台服务重启后醒来，仍会补跑刚错过的那一次");
  });

  it("没改过的项也直接显示默认值:数值、枚举、开关、空集合与未设置各有写法", async () => {
    const container = await mountView();
    const note = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)?.textContent;
    expect(container.querySelector('[data-testid="settings-reviewReturnBudget-modified"]')).toBeNull();
    expect(note("settings-reviewReturnBudget-default")).toBe("默认值：2");
    expect(note("settings-reviewIndependence-default")).toBe("默认值：execution");
    expect(note("settings-closeoutReview-default")).toBe("默认值：关闭");
    expect(note("settings-roles-defaultWorker-default")).toBe("默认值：未设置");
  });

  it("怎么填这类机制细节收在可展开的帮助里,说明句只讲它管什么", async () => {
    const container = await mountView();
    const help = container.querySelector<HTMLDetailsElement>('[data-testid="settings-worktreeSetup-help"]')!;
    expect(help.open).toBe(false);
    expect(help.querySelector("summary")!.textContent).toBe("怎么填");
    expect(help.textContent).toContain("run: <命令>");
  });

  it("高级组(备份)默认折叠,展开后字段与后果行可见", async () => {
    const container = await mountView();
    expect(container.querySelector('[data-testid="settings-restoreDrillRetention-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="settings-restoreDrillRetention-modified"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-advanced-toggle"]')!.click();
    });
    expect(input(container, "settings-restoreDrillRetention-input").value).toBe("3");
    expect(container.textContent).toContain("改了会怎样：只保留最近这么多次成功的演练");
  });

  it("已退役的四项存储刷新设置不再渲染:高级组展开后只有恢复演练保留数", async () => {
    const container = await mountView();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-advanced-toggle"]')!.click();
    });
    for (const testId of [
      "settings-walFlushAdaptive-input",
      "settings-wal-flush-events",
      "settings-wal-flush-bytes",
      "settings-wal-flush-milliseconds",
    ])
      expect(container.querySelector(`[data-testid="${testId}"]`), testId).toBeNull();
    expect(container.textContent).not.toMatch(/WAL|存储引擎/u);
    const fields = settingsFieldsFace();
    expect(fields.filter(({ field }) => field.startsWith("walFlush"))).toEqual([]);
    expect(fields.filter((row) => row.group === "storage-backup").map(({ field }) => field)).toEqual([
      "storageBackupExecutionLimitMs",
      "fleetBackupEnabled",
      "fleetBackupRetentionCount",
      "fleetBackupEncryptionKeyEnv",
      "restoreDrillRetention",
    ]);
  });

  it("当前值 ≠ 默认值时出现「已修改」标记,恢复默认拨回默认值并随提交带出", async () => {
    const container = await mountView({ restoreDrillRetention: 5, reviewReturnBudget: 2 });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-advanced-toggle"]')!.click();
    });
    expect(container.querySelector('[data-testid="settings-restoreDrillRetention-modified"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="settings-reviewReturnBudget-modified"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-restoreDrillRetention-restore"]')!.click();
    });
    expect(input(container, "settings-restoreDrillRetention-input").value).toBe("3");
    await act(async () => {
      saveButton(container).click();
    });
    // 整表提交携带乐观并发令牌:settings read 的 singleton 行修订(不是 lastChanged 归因修订)。
    expect(lastUpdatePayload()).toMatchObject({ restoreDrillRetention: 3, expectedVersion: 1 });
  });

  it("closeout 覆写的默认值随 profile 走:standard 下显式 true 标记已修改,恢复回落 false", async () => {
    const container = await mountView({ closeoutReview: true });
    expect(container.querySelector('[data-testid="settings-closeoutReview-modified"]')).toBeTruthy();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-closeoutReview-restore"]')!.click();
    });
    await act(async () => {
      saveButton(container).click();
    });
    expect(lastUpdatePayload()).toMatchObject({ closeoutReview: false });
  });

  it("roles 按角色键粒度标记与恢复:恢复仅提交该键的 null 增量", async () => {
    const container = await mountView({ roles: { defaultReviewer: "closeout-reviewer" } });
    expect(container.querySelector('[data-testid="settings-roles-defaultReviewer-modified"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="settings-roles-defaultWorker-modified"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-roles-defaultReviewer-restore"]')!.click();
    });
    await act(async () => {
      saveButton(container).click();
    });
    expect(lastUpdatePayload().roles).toEqual({ defaultReviewer: null });
  });

  it("页内搜索按名称/说明/后果过滤:命中组显示、其余组隐藏,高级组搜索时自动展开", async () => {
    const container = await mountView();
    const search = input(container, "settings-search");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "评审");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 命中「评审与收口」组;新任务默认值组整组隐藏;高级组虽展开但无命中行,整组隐藏。
    expect(container.querySelector('[data-testid="settings-reviewIndependence-select"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="settings-vertical-select"]')).toBeNull();
    expect(container.querySelector('[data-testid="settings-restoreDrillRetention-input"]')).toBeNull();
    expect(sectionTitles(container)).not.toContain("新任务默认值");
    // 命中后果文案也能搜到该字段(「恢复演练」在高级组)。
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "恢复演练");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input(container, "settings-restoreDrillRetention-input").value).toBe("3");
  });

  it("「只有业主本人能保存」提示常驻,枚举取值带旁注人话,门映射编辑面在 托管平台组", async () => {
    const container = await mountView();
    expect(container.textContent).toContain("只有你本人能保存修改");
    const options = [
      ...container.querySelectorAll<HTMLSelectElement>('[data-testid="settings-reviewIndependence-select"] option'),
    ];
    expect(options.map((option) => option.textContent)).toEqual([
      "execution · 换一个会话即可，同一个人的另一个会话也能评审",
      "principal · 必须换人，只有另一个人名下的 Agent 才能评审",
    ]);
    expect(options.map((option) => option.value)).toEqual(["execution", "principal"]);
    expect(container.querySelector('[data-testid="settings-gates-import"]')).toBeTruthy();
  });
});

describe("Decision point settings", () => {
  it("enables a declared point with its server binding and replaces stale digests", async () => {
    const container = await mountView({ decisionsEnabledPoints: ["dispatch-stop-reason@aaaaaaaaaaaa"] });
    expect(container.textContent).toContain("aaaaaaaaaaaa → bbbbbbbbbbbb");
    expect(container.textContent).toContain("report: Synthetic report [LOCAL_PATH]");
    expect(container.querySelector('[data-testid="settings-decisionsEnabledPoints-input"]')).toBeNull();
    const reenable = container.querySelector<HTMLButtonElement>(
      '[data-testid="decision-point-reenable-dispatch-stop-reason"]',
    );
    expect(reenable).not.toBeNull();
    await act(async () => reenable!.click());
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().decisionsEnabledPoints).toEqual(["dispatch-stop-reason@bbbbbbbbbbbb"]);
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="dispatch-stop-reason"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle!.click());
    await act(async () => saveButton(container).click());
    expect(lastUpdatePayload().decisionsEnabledPoints).toEqual([]);
  });
});
