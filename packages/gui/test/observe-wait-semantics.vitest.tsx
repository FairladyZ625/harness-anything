// harness-test-tier: fast
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { observeLogRow } from "../src/renderer/daemon-observe-model.ts";
import { ObserveStatsState } from "../src/renderer/daemon-observe-stats.ts";
import { ObserveSlowOpsBoard } from "../src/renderer/components/observe/ObserveSlowOpsBoard.tsx";
import { ObserveSnifferStrip } from "../src/renderer/components/observe/ObserveSnifferStrip.tsx";
import { setActiveLocale } from "../src/renderer/i18n/core.ts";

// Fixed measurements from the retained conn-log: at is handler start, not completion.
// Records carry the post-#3627 shape: event + command (the conn-log writer resolves command,
// falling back to the method string for transport-only methods like the await below).
const records = [
  {
    event: "request",
    method: "repo.agentRuntime.sessions.await",
    command: "repo.agentRuntime.sessions.await",
    at: "2026-10-07T06:22:54.298Z",
    durationMs: 1067342,
    code: "provider_exit",
    wait: true,
  },
  {
    event: "request",
    method: "repo.task.run",
    command: "repo.task.run",
    at: "2026-10-07T06:41:25.396Z",
    durationMs: 22049,
  },
  {
    event: "request",
    method: "repo.task.run",
    command: "repo.task.run",
    at: "2026-10-07T06:45:16.203Z",
    durationMs: 12023,
  },
];
function statsFor(items: readonly Record<string, unknown>[]) {
  const state = new ObserveStatsState();
  items.forEach((record, seq) => state.ingest(observeLogRow({ ok: true, ...record }, seq)));
  return state.snapshot();
}

describe("等待耗时与执行耗时", () => {
  it("长 await 不占执行排行或分位；真实慢 run 和原始耗时保留", () => {
    const stats = statsFor(records);
    expect(stats.maxMs).toBe(22049);
    expect(stats.p50Ms).toBe(12023);
    expect(stats.ops.map((op) => op.command)).toEqual(["repo.task.run"]);
    expect(observeLogRow(records[0]!, 0).durationMs).toBe(1067342);
    expect(stats.waits[0]).toMatchObject({ command: records[0]!.command, maxMs: 1067342, count: 1 });
  });

  it.each(["zh-CN", "en-US"] as const)("%s: 等待单独可查，慢写不被宣称为锁异常", (locale) => {
    setActiveLocale(locale);
    const stats = statsFor(records);
    const board = renderToStaticMarkup(
      createElement(ObserveSlowOpsBoard, { testId: "slow", stats, onFocusCommand: () => {} }),
    );
    expect(board).toContain("repo.task.run");
    expect(board).toContain("repo.agentRuntime.sessions.await");
    expect(board).toContain(locale === "zh-CN" ? "等待耗时" : "Wait duration");
    const strip = renderToStaticMarkup(
      createElement(ObserveSnifferStrip, {
        testId: "sniff",
        stats,
        window: "1h",
        isLogPane: true,
        onFocusSmell: () => {},
      }),
    );
    expect(strip).toContain(locale === "zh-CN" ? "慢写请求" : "Slow write request");
    expect(strip).not.toMatch(/慢锁|锁争用|Contended|Lock holder/);
  });

  it.each(["zh-CN", "en-US"] as const)("%s: 慢写异味显示排队时占住队首的写请求", (locale) => {
    setActiveLocale(locale);
    const stats = statsFor([
        {
          event: "request",
          method: "repo.task.run",
          command: "task-create",
          at: "2026-11-08T03:17:30.800Z",
          durationMs: 574_247,
          queueMs: 569_956,
          queueHead: { requestId: "writer-request-head", command: "builtin:ledger-backup", executingMs: 592_000 },
          commandClass: "repo-write",
        },
      ]),
      strip = renderToStaticMarkup(
        createElement(ObserveSnifferStrip, {
          testId: "sniff",
          stats,
          window: "1h",
          isLogPane: true,
          onFocusSmell: () => {},
        }),
      );
    expect(strip).toContain("builtin:ledger-backup");
    expect(strip).toContain(locale === "zh-CN" ? "队首" : "head");
    expect(strip).toContain("592000ms");
  });

  it("等待失败仍计入异常，截图中的七条失败按真实错误码聚类", () => {
    const codes = [
      ...Array(4).fill("execution_credential_rejected"),
      ...Array(2).fill("unsupported_command"),
      "runtime_instance_disabled",
    ];
    const stats = statsFor(codes.map((code) => ({ ...records[0], ok: false, code })));
    expect(stats.anomalies).toBe(7);
    expect(stats.clusters.map((cluster) => cluster.count)).toEqual([4, 2, 1]);
    expect(stats.ops).toEqual([]);
    expect(stats.waits[0]!.count).toBe(7);
    expect(stats.volumes[0]!.count).toBe(7);
    expect(stats.lens.commands[0]!.value).toBe("repo.agentRuntime.sessions.await");
    expect(stats.windows["1h"].smells.map((smell) => smell.kind)).toEqual(["spike_failures"]);
  });

  it("attach 测量订阅建立，单独标注并保留慢建立异常", () => {
    setActiveLocale("zh-CN");
    const stats = statsFor([
      { event: "request", method: "repo.agentRuntime.attach", command: "repo.agentRuntime.attach", durationMs: 2000 },
    ]);
    expect(stats.maxMs).toBe(2000);
    expect(stats.waits).toEqual([]);
    const board = renderToStaticMarkup(
      createElement(ObserveSlowOpsBoard, { testId: "slow", stats, onFocusCommand: () => {} }),
    );
    expect(board).toContain("订阅建立耗时");
    expect(board).toContain("text-status-blocked");
  });

  it("只有长 await 时执行排行为空，等待仍可见且无慢写告警", () => {
    setActiveLocale("zh-CN");
    const stats = statsFor(records.slice(0, 1));
    expect(stats.maxMs).toBeNull();
    expect(stats.windows["1h"].smells).toEqual([]);
    const board = renderToStaticMarkup(
      createElement(ObserveSlowOpsBoard, { testId: "slow", stats, onFocusCommand: () => {} }),
    );
    expect(board).toContain("repo.agentRuntime.sessions.await");
    expect(board).not.toContain("text-status-blocked");
  });

  it("将 wait:true 的 repo.events.read 归入 waits 而不污染慢操作排行或分位，同步慢读仍入 ops", () => {
    const stats = statsFor([
      {
        event: "request",
        transport: "fleet-tls",
        method: "repo.events.read",
        command: "repo.events.read",
        at: "2026-12-15T01:00:00.000Z",
        durationMs: 25_050,
        wait: true,
      },
      {
        event: "request",
        transport: "fleet-tls",
        method: "repo.events.read",
        command: "repo.events.read",
        at: "2026-12-15T01:00:30.000Z",
        durationMs: 1_850,
      },
    ]);
    expect(stats.waits).toMatchObject([{ command: "repo.events.read", count: 1, maxMs: 25_050 }]);
    expect(stats.ops).toMatchObject([{ command: "repo.events.read", count: 1, maxMs: 1_850 }]);
    expect(stats.p50Ms).toBe(1_850);
    expect(stats.p95Ms).toBe(1_850);
    expect(stats.maxMs).toBe(1_850);
  });
});

it.each(["zh-CN", "en-US"] as const)(
  "%s: canonical slow writes reach the sniffer strip without commandClass",
  (locale) => {
    setActiveLocale(locale);
    const stats = statsFor([
      { event: "request", method: "repo.task.run", command: "task-submit", at: records[1]!.at, durationMs: 1_212_000 },
    ]);
    const strip = renderToStaticMarkup(
      createElement(ObserveSnifferStrip, {
        testId: "sniff",
        stats,
        window: "1h",
        isLogPane: true,
        onFocusSmell: () => {},
      }),
    );
    expect(stats.windows["1h"].writes.slowWrites).toBe(1);
    expect(strip).toContain('data-testid="sniff-smell"');
    expect(strip).toContain("task-submit");
    expect(strip).toContain(locale === "zh-CN" ? "慢写请求 1 条" : "1 slow write requests");
  },
);

describe("runtime write queue timing", () => {
  const spawn = {
    event: "request",
    method: "repo.agentRuntime.spawn",
    command: "agent-run",
    at: records[1]!.at,
  };
  const renderStrip = (stats: ReturnType<typeof statsFor>) =>
    renderToStaticMarkup(
      createElement(ObserveSnifferStrip, {
        testId: "sniff",
        stats,
        window: "15m",
        isLogPane: true,
        onFocusSmell: () => {},
      }),
    );

  it("keeps a long worktree preparation in total RPC times without a slow write alert", () => {
    setActiveLocale("en-US");
    const stats = statsFor([
      {
        ...spawn,
        durationMs: 18_810,
        queueMs: 0,
        phases: [
          { name: "write-prepare", startedAtMs: 100, endedAtMs: 18_895 },
          { name: "write-queue", startedAtMs: 18_895, endedAtMs: 18_895 },
          { name: "write-execution", startedAtMs: 18_895, endedAtMs: 18_910 },
        ],
      },
    ]);
    expect(stats.windows["15m"].writes.slowWrites).toBe(0);
    expect(stats.windows["15m"].smells.some(({ kind }) => kind === "slow_write_request")).toBe(false);
    expect(renderStrip(stats)).not.toContain('data-testid="sniff-smell"');
    const board = renderToStaticMarkup(
      createElement(ObserveSlowOpsBoard, { testId: "slow", stats, onFocusCommand: () => {} }),
    );
    expect(board).toContain("agent-run");
    expect(board).toContain("19s");
  });

  it("alerts on slow execution using the explicit execution time", () => {
    setActiveLocale("en-US");
    const stats = statsFor([{ ...spawn, durationMs: 18_810, writeExecutionMs: 1_200 }]);
    expect(stats.windows["15m"].writes.slowWrites).toBe(1);
    expect(stats.windows["15m"].smells).toContainEqual(
      expect.objectContaining({ kind: "slow_write_request", value: 1_200 }),
    );
    expect(renderStrip(stats)).toContain("1200ms");
  });

  it("alerts on time spent in the queue and shows the queue head", () => {
    setActiveLocale("en-US");
    const stats = statsFor([
      {
        ...spawn,
        durationMs: 1_562,
        queueMs: 1_500,
        writeExecutionMs: 12,
        queueHead: { requestId: "blocked-on-backup", command: "ledger-backup", executingMs: 500 },
      },
    ]);
    expect(stats.windows["15m"].writes.slowWrites).toBe(1);
    expect(stats.windows["15m"].smells).toContainEqual(
      expect.objectContaining({ kind: "slow_write_request", value: 1_512, queueMs: 1_500 }),
    );
    const strip = renderStrip(stats);
    expect(strip).toContain("queued 1500ms");
    expect(strip).toContain("executed 12ms");
    expect(strip).toContain("ledger-backup");
  });
});
