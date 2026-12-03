import { RegionDragHandle, RegionLayoutControls } from "../primitives/page-regions.tsx";
import { useEffect, useMemo } from "react";
import { FileText } from "@phosphor-icons/react";
import { DocReader } from "../DocReader.tsx";
import { HtmlArtifactPreview } from "../HtmlArtifactPreview.tsx";
import { buildDocTree, projectedDocuments } from "../../model/docTree.ts";
import type { TaskRow } from "../../model/types.ts";
import { useTaskDocumentListQuery, useTaskDocumentQuery, useTaskSubmissionArtifactsQuery } from "../../task-data.ts";
import { BinaryArtifactPanel } from "../BinaryArtifactPanel.tsx";
import { DocTree } from "./DocTree.tsx";
import { isHtmlDocument } from "../../entity-locator-renderer.ts";

interface TaskDocumentSidebarProps {
  readonly task: TaskRow;
  readonly activeDoc: string;
  readonly onActiveDocChange: (path: string) => void;
  readonly onOpenDoc: (path: string) => void;
}

export function TaskDocumentSidebar(props: TaskDocumentSidebarProps) {
  const task = props.task;
  const activeDoc = props.activeDoc;
  const onActiveDocChange = props.onActiveDocChange;
  const onOpenDoc = props.onOpenDoc;
  const archived = task.visibility.archived;
  const documentList = useTaskDocumentListQuery(task.projectId, task.taskId);
  const frozen = useTaskSubmissionArtifactsQuery(task.projectId, task.taskId, archived);
  const projected = useMemo(
    () =>
      projectedDocuments(
        documentList.data?.status === "ready"
          ? documentList.data.documents.map((document) => ({
              path: document.path,
              ...(document.uncommitted ? { uncommitted: true } : {}),
            }))
          : [],
      ),
    [documentList.data],
  );
  const documents = useMemo(() => {
    if (!archived || !frozen.data) return projected;
    const seen = new Set(projected.map((document) => document.path));
    return [
      ...projected,
      ...projectedDocuments(
        frozen.data.artifacts
          .filter((artifact) => !seen.has(artifact.path))
          .map((artifact) => ({ path: artifact.path })),
      ),
    ];
  }, [archived, frozen.data, projected]);
  const tree = useMemo(() => buildDocTree(documents), [documents]);
  const listReady = documentList.data?.status === "ready" || (archived && frozen.data !== undefined);

  useEffect(() => {
    if (!listReady) return;
    if (documents.length === 0) {
      if (activeDoc !== "") onActiveDocChange("");
      return;
    }
    if (!documents.some((document) => document.path === activeDoc)) onActiveDocChange(documents[0]!.path);
  }, [activeDoc, documents, listReady, onActiveDocChange]);

  // 头部行不随树滚动(控件要一直在);树体在窗内自己滚,展开大树不扩大外层区域。
  return (
    <nav
      aria-label="任务包文件"
      className="flex min-h-0 min-w-0 flex-col border-b border-border bg-surface @min-[1100px]:border-r @min-[1100px]:border-b-0"
      data-testid="task-document-tree"
    >
      {/* 区域标题由把手簇渲染(区域 spec 的「任务文件」);头部行只剩把手与布局控件。 */}
      <div className="flex shrink-0 items-center gap-1 px-2 py-1">
        <RegionDragHandle />
        <span className="ml-auto shrink-0">
          <RegionLayoutControls />
        </span>
      </div>
      {archived && frozen.data ? (
        <p data-testid="archived-submission-artifacts" className="px-3 ui-micro text-text-faint">
          已归档交付 · 账本 blob
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3" data-testid="task-document-tree-scroll">
        {tree.length === 0 ? (
          <p className="border border-dashed border-border px-2 py-3 ui-meta leading-5 text-text-faint">
            {documentList.isPending || (archived && frozen.isPending)
              ? "正在读取任务包文件清单…"
              : documentList.isError || frozen.isError
                ? `文件清单读取失败：${(frozen.error ?? documentList.error)?.message ?? ""}`
                : archived
                  ? "归档交付没有可读取的提交产物。"
                  : "投影没有返回任务包文件。"}
          </p>
        ) : (
          <DocTree nodes={tree} activeDoc={activeDoc} onSelectDoc={onOpenDoc} />
        )}
      </div>
    </nav>
  );
}

export function TaskFilesTab({
  task,
  activeDoc,
  onOpenDoc,
}: {
  readonly task: TaskRow;
  readonly activeDoc: string;
  /** 包内相对链接的导航出口(task_89d324b5):正文里点 `artifacts/x.md` 直接切到该文件。 */
  readonly onOpenDoc?: (path: string) => void;
}) {
  // 任务编号与文件路径不在这里复读:页头面包屑已有任务身份,树选中态已指明当前文件。
  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col" data-testid="task-files-tab">
      <TaskFileBody
        repoId={task.projectId}
        taskId={task.taskId}
        path={activeDoc || null}
        packagePath={task.packagePath ?? null}
        archived={task.visibility.archived}
        onOpenDoc={onOpenDoc}
      />
    </section>
  );
}

interface TaskFileBodyProps {
  readonly repoId: string;
  readonly taskId: string;
  readonly path: string | null;
  /** 台账上的任务包路径(`tasks/<pkg>`);相对链接据此落回包内。 */
  readonly packagePath: string | null;
  readonly archived: boolean;
  readonly onOpenDoc?: (path: string) => void;
}

function TaskFileBody({ repoId, taskId, path, packagePath, archived, onOpenDoc }: TaskFileBodyProps) {
  const frozen = useTaskSubmissionArtifactsQuery(repoId, taskId, archived && path !== null);
  const artifact = path === null ? undefined : frozen.data?.artifacts.find((candidate) => candidate.path === path);
  const waitingForFrozen = archived && (path?.startsWith("artifacts/") ?? false) && frozen.isPending;
  const document = useTaskDocumentQuery(repoId, taskId, artifact || waitingForFrozen ? null : path);
  if (!path) return <FileEmpty text="先从左侧选择一个任务包文件。" />;
  if (archived && path.startsWith("artifacts/") && frozen.isPending) return <FileEmpty text="正在读取归档交付…" />;
  if (artifact) {
    if (artifact.encoding !== "utf8")
      return (
        <div data-testid="archived-submission-artifact-binary" className="ui-meta text-text-faint">
          二进制交付 {artifact.size} 字节（{artifact.encoding}）。使用 ha task artifact read --out 导出。
        </div>
      );
    return (
      <DocReader
        content={artifact.body}
        status={{ testId: "task-document-status", text: "已归档交付 · 账本 blob" }}
        packageBasePath={packagePath !== null ? `${packagePath}/${path}` : null}
        onOpenPackageDoc={onOpenDoc}
      />
    );
  }
  if (document.isPending) return <FileEmpty text="正在读取文档投影…" />;
  if (document.isError) return <p className="ui-meta text-danger">文档读取失败：{document.error.message}</p>;
  if (document.data.status !== "ready") return <FileEmpty text="文档投影尚未追平。" />;
  // 二进制产物没有正文:把空 body 交给 DocReader 就是一张白页,读者分不清「不是文本」和
  // 「空文件」。改为如实报出媒体类型、字节数、内容地址与取字节的路径。
  if (document.data.contentKind === "binary")
    return (
      <BinaryArtifactPanel repoId={repoId} taskId={taskId} path={path} packagePath={packagePath} read={document.data} />
    );
  // 工作树实时内容优先(task_e5defe69):未提交的编辑是真实工作,必须可见并被标注,
  // 而不是把读者留在已提交的旧文里;文件只在投影里(磁盘上已删)时如实回落到投影文。
  const uncommitted = document.data.uncommitted,
    body = uncommitted && document.data.worktreeBody !== null ? document.data.worktreeBody : document.data.body;
  if (document.data.blobSha256 === null && document.data.worktreeBody === null)
    return <FileEmpty text="该文件尚未物化。" />;
  const content = isHtmlDocument(path) ? (
    <HtmlArtifactPreview fillAvailable content={body} path={path} />
  ) : (
    <DocReader
      content={body}
      status={{
        testId: "task-document-status",
        text: uncommitted ? "L2 · 工作树未提交" : `L2 · ${document.data.status}`,
        warn: uncommitted,
      }}
      packageBasePath={packagePath !== null && path !== null ? `${packagePath}/${path}` : null}
      onOpenPackageDoc={onOpenDoc}
    />
  );
  return (
    <>
      {uncommitted && (
        <p
          data-testid="task-document-uncommitted"
          className={[
            "mb-3 border border-status-blocked/40 bg-status-blocked/10",
            "px-2.5 py-1.5 ui-micro text-status-blocked",
          ].join(" ")}
        >
          工作树内容尚未提交:以下为磁盘当前内容,与已提交投影不同。
        </p>
      )}
      <div className="min-h-0 flex-1">{content}</div>
    </>
  );
}

function FileEmpty({ text }: { readonly text: string }) {
  return (
    <div
      className={[
        "flex min-h-56 flex-col items-center justify-center gap-2",
        "border border-dashed border-border-strong px-6 text-center",
      ].join(" ")}
    >
      <FileText weight="duotone" className="text-2xl text-text-faint" />
      <p className="ui-meta text-text-faint">{text}</p>
    </div>
  );
}
