// harness-test-tier: integration
// @vitest-environment happy-dom
import { mockRpcBridge } from "./mock-rpc-bridge.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TaskDetailView } from "../src/renderer/views/TaskDetailView.tsx";
import { TaskFilesTab } from "../src/renderer/components/taskDetail/TaskFilesTab.tsx";
import { taskQueryKeys } from "../src/renderer/task-data.ts";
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

async function preview(archived: boolean, name: string, truncated = false) {
  const path = `artifacts/${name}`;
  const binary = /\.(png|bin)$/u.test(name);
  const body = binary ? "AA==" : "report";
  const client = new QueryClient();
  const { projectId, taskId } = task;
  if (archived) {
    client.setQueryData(taskQueryKeys.submissionArtifacts(projectId, taskId), {
      artifacts: [{ path, body, size: binary ? 1 : 6, encoding: binary ? "base64" : "utf8", truncated }],
    });
  } else {
    client.setQueryData(taskQueryKeys.document(projectId, taskId, path), {
      status: "ready",
      body,
      blobSha256: "abc",
      worktreeBody: null,
      uncommitted: false,
      contentKind: binary ? "binary" : "text",
      bytes: binary ? body : null,
      mediaType: binary ? "image/png" : null,
    });
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  mounted.push(root);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TaskFilesTab task={{ ...task, visibility: { ...task.visibility, archived } }} activeDoc={path} />
      </QueryClientProvider>,
    ),
  );
  return host;
}

describe.each([false, true])("TaskFilesTab archived=%s", (archived) => {
  it.each(["report.html", "report.htm"])("%s → HtmlArtifactPreview", async (name) => {
    const host = await preview(archived, name);
    expect(host.querySelector('[data-testid="html-artifact-preview"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="doc-reader"]')).toBeNull();
  });
  it("PNG → BinaryDocumentPreview", async () => {
    const host = await preview(archived, "shot.png");
    expect(host.querySelector('[data-testid="document-binary-image"] img')?.getAttribute("src")).toBe(
      "data:image/png;base64,AA==",
    );
  });
  it("Markdown → DocReader", async () => {
    const host = await preview(archived, "report.md");
    expect(host.querySelector('[data-testid="doc-reader"]')?.textContent).toContain("report");
    expect(host.querySelector("webview")).toBeNull();
  });
});

describe("已归档任务打开冻结的提交产物", () => {
  it.each(["shot.png", "report.html", "unknown.bin"])("%s 截断或不支持时提示导出", async (name) => {
    const host = await preview(true, name, name !== "unknown.bin");
    expect(host.textContent).toContain("ha task artifact read --out");
    expect(host.querySelector("img, webview, [data-testid=doc-reader]")).toBeNull();
    expect(host.textContent).toContain(name === "unknown.bin" ? "不支持" : "截断");
  });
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
