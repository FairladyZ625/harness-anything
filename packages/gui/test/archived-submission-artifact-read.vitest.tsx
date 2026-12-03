// harness-test-tier: integration
// @vitest-environment happy-dom
import { mockRpcBridge } from "./mock-rpc-bridge.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TaskDetailView } from "../src/renderer/views/TaskDetailView.tsx";
import type { TaskRow } from "../src/renderer/model/types.ts";
import { projectedTaskFields } from "./task-projection-fields.ts";
import { setActiveLocale } from "../src/renderer/i18n/core.ts";

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  setActiveLocale("zh-CN");
});
const mounted: Root[] = [];
afterEach(async () => {
  await act(async () => {
    for (const root of mounted.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const task: TaskRow = {
  taskId: "task-archived-read",
  title: "已归档调研",
  projectId: "repo-a",
  coordinationStatus: "done",
  rawStatus: "done",
  freshness: "fresh",
  packageDisposition: "archived",
  closeoutReadiness: "not_required",
  engine: "kernel/task-lifecycle/v1",
  origin: "native",
  source: "local-document",
  packagePath: "tasks/task-archived-read",
  gates: [],
  docs: [],
  ...projectedTaskFields("done", { archived: true }),
};

describe("已归档任务打开冻结的提交产物", () => {
  it("文件树和正文来自 submission blob，而不是空的工作副本", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);
    vi.stubGlobal("window", {
      harness: mockRpcBridge(
        {
          getTaskDocuments: vi.fn(async () => ({
            ok: true,
            status: "ready",
            taskId: task.taskId,
            documents: [],
          })),
          getTaskDocument: vi.fn(),
          getSubmissionArtifacts: vi.fn(async () => ({
            ok: true,
            schema: "task-submission-artifacts/v1",
            taskId: task.taskId,
            packagePath: task.packagePath,
            packageDisposition: "archived",
            executionId: "exe-archived",
            artifacts: [
              {
                path: "artifacts/research.md",
                ledgerPath: "tasks/task-archived-read/artifacts/research.md",
                revision: 4,
                blobSha256: "abc",
                size: 12,
                encoding: "utf8",
                body: "# Research\n\nFrozen delivery.\n",
              },
            ],
          })),
          showTask: vi.fn(async () => ({
            schema: "command-receipt/v2",
            ok: true,
            command: "task-show",
            outcome: "applied",
            opId: "read:task-archived-read",
            evidence: JSON.stringify({ reworkTargets: [], task: {} }),
          })),
          getTaskCompletion: vi.fn(async () => ({ ok: true, status: "ready", completionBlocker: null })),
        },
        {
          "repo.tasks.document.read": "getTaskDocument",
          "repo.tasks.completion.read": "getTaskCompletion",
          "repo.tasks.documents.list": "getTaskDocuments",
          "repo.tasks.submissionArtifacts.read": "getSubmissionArtifacts",
          "repo.task.show": "showTask",
        },
      ),
      document,
      localStorage: window.localStorage,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(TaskDetailView, {
            task,
            onBack: () => undefined,
            projectName: "Harness",
            onNavigateDecision: () => undefined,
            onNavigateEntity: () => undefined,
            initialTab: "files",
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector('[data-testid="archived-submission-artifacts"]')?.textContent).toContain(
      "已归档交付",
    );
    const treeText = () => document.querySelector('[data-testid="task-document-tree"]')?.textContent ?? "";
    if (!treeText().includes("research.md")) {
      const folder = [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("artifacts/"),
      );
      await act(async () => {
        folder?.click();
      });
    }
    expect(treeText()).toContain("research.md");
    expect(document.body.textContent).toContain("Frozen delivery.");
  });
});
