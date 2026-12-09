import {
  collaboratorTaskActivityAt,
  scopedPersonId,
  taskMatchesCollaboratorScope,
  type CollaboratorScope,
} from "@harness-anything/kernel/internal/domain/collaborator-scope.ts";
import type {
  TaskIndexProjectionRead,
  TaskIndexProjectionRow,
  TaskProjection,
  TaskProjectionQueries,
  TaskV2,
  WriteReceiptDraft as WriteReceipt,
} from "@harness-anything/kernel";
import { dispatchLifecycleSummary, isNativeExecution, isTerminalStatus, isWorkRoot } from "@harness-anything/kernel";
import type { QueryAction, QueryBinding, WorkQueryCell } from "./query-ports.ts";
import { requireSameProjectionCut, type ProjectionCut } from "./projection-cut.ts";
import { readReceiptOverlapCandidates, unrelatedCandidates } from "./task-overlap-read.ts";
import { presetSnapshotReader, taskWorktreeBinding } from "./task-workspace-read.ts";
import {
  taskChildren,
  workPresentationStatus,
  workRootOf,
  workSubtreeSummaries,
  workspaceStructureFromProjection,
  type WorkspaceScopeStatusCounts,
  type WorkspaceScopeTaskRow,
} from "./workspace-scope-read.ts";

/**
 * `ha work list|show` (dec_5F7E74F1): a work is one root task plus its parent-child subtree. A root is
 * declared (taskClass=work) or derived (a top-level task that has children). Both reads derive from
 * the task index at one cut and keep no state of their own.
 */
export interface WorkListRow {
  readonly taskId: string;
  readonly title: string;
  /** The Work presentation derived from its executable leaves and the root's own status. */
  readonly status: TaskIndexProjectionRow["status"];
  readonly root: "declared" | "derived";
  readonly parentTaskId: string | null;
  readonly taskCount: number;
  readonly counts: WorkspaceScopeStatusCounts;
  readonly lastActivityAt: string;
}

export function workListFromProjection(
  projection: TaskProjection,
  input: { readonly all?: boolean; readonly limit?: number },
) {
  const read = readWorkTasks(projection, {}),
    rows = workRows(read.rows, taskChildren(read.rows), {}).filter(
      (row) => input.all === true || !isTerminalStatus(row.status),
    );
  return {
    schema: "work-list/v1" as const,
    rows: rows.slice(0, input.limit ?? 50),
    count: rows.length,
    status: read.status,
    watermark: read.watermark,
    sourceRevision: read.sourceRevision,
  };
}

type WorkReceiptProjection = Pick<
  TaskProjection,
  | "read"
  | "readTaskIndex"
  | "readDocument"
  | "readDocumentBatch"
  | "readTaskChildCounts"
  | "readTaskRelationsBySources"
  | "readTaskRelationsByTargets"
>;

/** Create and replay receipts share work placement guidance and advisory leaf overlap hints. */
export function workReceiptLine(
  projection: WorkReceiptProjection,
  task: Pick<TaskV2, "taskId" | "title" | "taskClass" | "metadata">,
  now = Date.now(),
  options: { readonly overlapPlan?: string | null } = {},
): string {
  const parentTaskId = task.metadata?.parentTaskId ?? null,
    work = parentTaskId === null ? null : workRootOf(projection, parentTaskId),
    overlaps =
      task.taskClass === "work" || options.overlapPlan === undefined
        ? []
        : receiptOverlapLines(projection, task, parentTaskId, options.overlapPlan, now);
  if (work !== null) {
    const goal = workGoal(projection, work.taskId),
      candidates = candidateWorkLines(projection, task.taskId, task.title, work.taskId, true);
    return [
      `\nwork: ${work.taskId} ${work.title}`,
      ...(goal === null ? [] : [`goal: ${goal}`]),
      ...(candidates.length ? ["if this task does not belong to that work, move it now:", ...candidates] : []),
      ...overlaps,
    ].join("\n");
  }
  if (task.taskClass === "work")
    return `\nwork: ${task.taskId} ${task.title} (new work root; add tasks with --work ${task.taskId})`;
  const candidates = candidateWorkLines(projection, task.taskId, task.title, null, false);
  return [
    "\nwork: none (standalone task)",
    ...(candidates.length ? ["candidate works:", ...candidates] : []),
    ...overlaps,
    "next: ha work list",
  ].join("\n");
}

/** How many open works a receipt offers as move candidates; enough to choose, few enough to scan. */
const WORK_RECEIPT_CANDIDATE_LIMIT = 3,
  /** Title-screened works that earn a goal read, so relevance spans the pool while reads stay bounded. */
  WORK_RECEIPT_CANDIDATE_POOL = 8;

/**
 * Open, unfinished work roots a create could move to, most title/goal-similar first, each rendered
 * as the move command that re-hangs the task. The terminal filter runs on the presented status, so
 * a work whose subtree all finished never poses as a "move it now" target even while its raw root
 * status is still planned/active. `requireOverlap`
 * keeps a landed task's receipt quiet unless some other work actually shares words with the title;
 * a standalone create always hears the open roots. The pool is every open work root: the index's
 * `limit` pages by task id, so ranking a limited read would silently hide most of the ledger behind
 * its earliest ids. The task's own subtree never poses as a candidate — moving a task under itself
 * or a descendant is always a parent_cycle rejection, and the created task is itself a root at
 * receipt time (a nested work create) or by replay (a standalone task that grew child works), so a
 * self-subtree candidate would rank first on a perfect title match and always fail. The subtree is
 * excluded by walking children reads down from the task, not by widening the pool read: the pool
 * stays a roots-only read and the walk costs no rows at all for a childless task. Titles screen
 * first — no document reads — and only the shortlist reads task_plan.md goals for a repriced rank,
 * so goal-only matches surface without one document read per work root. Equal scores keep the
 * index's task-id order.
 */
function candidateWorkLines(
  projection: Pick<TaskProjection, "readTaskIndex" | "read" | "readDocument">,
  taskId: string,
  taskTitle: string,
  excludeTaskId: string | null,
  requireOverlap: boolean,
): string[] {
  const titleTokens = workReceiptTokens(taskTitle),
    excluded = new Set<string>(excludeTaskId === null ? [taskId] : [taskId, excludeTaskId]),
    below = [taskId];
  while (below.length) {
    for (const row of projection.readTaskIndex({
      parentTaskId: below.pop()!,
      activePackagesOnly: true,
      presentationStatus: true,
    }).rows)
      if (!excluded.has(row.taskId)) {
        excluded.add(row.taskId);
        below.push(row.taskId);
      }
  }
  const shortlist = projection
    .readTaskIndex({
      workRootsOnly: true,
      openOnly: true,
      activePackagesOnly: true,
      presentationStatus: true,
    })
    .rows.filter((row) => !excluded.has(row.taskId) && !isTerminalStatus(row.status))
    .map((row) => ({ row, titleScore: workReceiptOverlap(titleTokens, workReceiptTokens(row.title)) }))
    .sort((left, right) => right.titleScore - left.titleScore)
    .slice(0, WORK_RECEIPT_CANDIDATE_POOL);
  return shortlist
    .map(({ row, titleScore }) => ({
      row,
      score: titleScore + workReceiptOverlap(titleTokens, workReceiptTokens(workGoal(projection, row.taskId) ?? "")),
    }))
    .sort((left, right) => right.score - left.score)
    .filter((entry) => entry.score > 0 || !requireOverlap)
    .slice(0, WORK_RECEIPT_CANDIDATE_LIMIT)
    .map(({ row }) => `- ${row.taskId} ${row.title}: ha task move ${taskId} --parent ${row.taskId}`);
}

/** The work root's stated goal, from the same plan sections ha work show reads; null when unstated. */
function workGoal(projection: Pick<TaskProjection, "read" | "readDocument">, workTaskId: string): string | null {
  const packagePath = projection.read(workTaskId).packagePath;
  if (packagePath === null) return null;
  const plan = projection.readDocument(`${packagePath}/task_plan.md`).document;
  if (plan === null) return null;
  const goal = planGoalSummary(plan.body);
  return goal === null || goal.length <= 240 ? goal : `${goal.slice(0, 239)}…`;
}

/** Latin words plus CJK character bigrams: one token vocabulary over mixed-language titles and goals. */
function workReceiptTokens(text: string): Set<string> {
  const lowered = text.toLowerCase(),
    tokens = new Set<string>();
  for (const match of lowered.matchAll(/[a-z0-9][a-z0-9'.+-]*/gu)) tokens.add(match[0]);
  for (const match of lowered.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) tokens.add(run.slice(index, index + 2));
  }
  return tokens;
}

function workReceiptOverlap(left: Set<string>, right: Set<string>): number {
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared;
}

const RECEIPT_PLANNED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const RECEIPT_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
  "add",
  "change",
  "fix",
  "implement",
  "improve",
  "issue",
  "task",
  "title",
  "update",
  "use",
  "实现",
  "修复",
  "任务",
  "更新",
  "支持",
]);

function receiptOverlapLines(
  projection: WorkReceiptProjection,
  task: Pick<TaskV2, "taskId" | "title">,
  parentTaskId: string | null,
  plan: string | null,
  now: number,
): string[] {
  // A title that repeats the task identifier adds no description to compare.
  const ownTitle = receiptTitleTokens(task);
  const goalTokens = receiptOverlapTokens(planGoalSummary(plan ?? "") ?? "");
  const ownGoal = new Set([...goalTokens].filter((token) => !ownTitle.has(token)));
  if (ownTitle.size === 0 && ownGoal.size === 0) return [];

  const { candidates, reads } = readReceiptOverlapCandidates(
    projection,
    new Date(now - RECEIPT_PLANNED_WINDOW_MS).toISOString(),
  );
  const peers = candidates.filter((row) => row.taskId !== task.taskId && row.taskClass !== "work");
  if (peers.length === 0) return [];
  const childCounts = projection.readTaskChildCounts(peers.map((row) => row.taskId));
  const leaves = unrelatedCandidates(
    projection,
    { taskId: task.taskId, parentTaskId },
    peers.filter((row) => !childCounts[row.taskId]),
    reads,
  );
  if (leaves.length === 0) return [];

  const plans = leaves.flatMap(({ taskId, packagePath }) =>
    packagePath === null ? [] : [{ taskId, path: packagePath + "/task_plan.md" }],
  );
  const paths = plans.map(({ path }) => path);
  const planReads = projection.readDocumentBatch?.(paths) ?? paths.map((path) => projection.readDocument(path));
  const basis = reads[0]!;
  if (![...reads, ...planReads].every((read) => matchesReceiptCut(basis, read))) return [];
  const goals = new Map(
    plans.map(({ taskId }, index) => [taskId, planGoalSummary(planReads[index]?.document?.body ?? "")]),
  );
  const lines = leaves
    .map((row) => {
      const title = receiptTitleTokens(row);
      const goal = receiptOverlapTokens(goals.get(row.taskId) ?? "");
      // Scaffold goals can be identical across tasks. Each shared token needs a title anchor.
      return {
        row,
        score: workReceiptOverlap(ownTitle, new Set([...title, ...goal])) + workReceiptOverlap(ownGoal, title),
      };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || right.row.updatedAt.localeCompare(left.row.updatedAt))
    .slice(0, WORK_RECEIPT_CANDIDATE_LIMIT)
    .map(({ row }) => "- " + row.taskId + " [" + row.status + "] " + row.title);
  return lines.length === 0 ? [] : ["possible task overlaps:", ...lines];
}

function receiptTitleTokens({ taskId, title }: Pick<TaskV2, "taskId" | "title">): Set<string> {
  return receiptOverlapTokens(title.trim().toLowerCase() === taskId.toLowerCase() ? "" : title);
}

function matchesReceiptCut(basis: ProjectionCut, observed: ProjectionCut): boolean {
  return (
    basis.status === "ready" &&
    observed.status === basis.status &&
    observed.watermark === basis.watermark &&
    observed.sourceRevision === basis.sourceRevision
  );
}

function receiptOverlapTokens(text: string): Set<string> {
  return new Set([...workReceiptTokens(text)].filter((token) => !RECEIPT_STOP_WORDS.has(token)));
}

export interface WorkIndexRow extends WorkListRow {
  /** Tasks this work owns by `workRootOf`, the root excluded; a nested declared work owns its own subtree. */
  readonly memberTaskIds: readonly string[];
}

/**
 * Every work at one cut with the tasks that belong to it, for a reader that holds the whole task list but must
 * not re-derive the rule (the GUI): `ha work list --all`'s roots, each task assigned by `workRootOf`'s walk.
 */
export function workIndexFromProjection(projection: TaskProjection, scope: CollaboratorScope = {}) {
  return workIndexAtRead(readWorkTasks(projection, scope), scope);
}

export function readWorkTasks(projection: TaskProjection, scope: CollaboratorScope) {
  const attribution = hasWorkLens(scope) ? { withAttribution: true } : {},
    roots = projection.readTaskIndex({ activePackagesOnly: true, workRootsOnly: true, ...attribution }),
    rows = new Map<string, TaskIndexProjectionRow>();
  // A live Work may own archived descendants. One batched subtree read starting at the live roots
  // keeps standalone archive history out of the collection; the read count no longer grows with W.
  const subtree =
    roots.rows.length === 0
      ? null
      : projection.readTaskIndex({ subtreeRootTaskIds: roots.rows.map(({ taskId }) => taskId), ...attribution });
  if (subtree !== null) requireSameProjectionCut("work collection", [roots, subtree]);
  const children = taskChildren(subtree?.rows ?? []),
    outerFirst = roots.rows.toSorted(
      (left, right) => Number(left.parentTaskId !== null) - Number(right.parentTaskId !== null),
    );
  for (const root of outerFirst) {
    if (rows.has(root.taskId)) continue;
    const pending = [root];
    for (const row of pending) {
      if (rows.has(row.taskId)) continue;
      rows.set(row.taskId, row);
      for (const child of children.get(row.taskId) ?? []) pending.push(child);
    }
  }
  return { ...roots, rows: [...rows.values()] };
}

export function workIndexAtRead(read: TaskIndexProjectionRead, scope: CollaboratorScope) {
  const children = taskChildren(read.rows),
    works = workRows(read.rows, children, scope);
  return {
    schema: "daemon.work-index/v1" as const,
    ok: true as const,
    status: read.status,
    works: works.map((work): WorkIndexRow => {
      const memberTaskIds: string[] = [],
        pending = [...(children.get(work.taskId) ?? [])];
      for (let index = 0; index < pending.length; index += 1) {
        const row = pending[index]!;
        // Nested Work contributes to subtree totals, and owns its own swimlane membership.
        if (row.taskClass === "work") continue;
        for (const child of children.get(row.taskId) ?? []) pending.push(child);
        if (taskMatchesCollaboratorScope(scope, row)) memberTaskIds.push(row.taskId);
      }
      return { ...work, memberTaskIds: memberTaskIds.sort() };
    }),
    watermark: read.watermark,
    sourceRevision: read.sourceRevision,
    warnings: read.warnings,
  };
}

function hasWorkLens(scope: CollaboratorScope): boolean {
  return scopedPersonId(scope) !== undefined || scope.filterNodeId !== undefined;
}

/** The roots (declared, or a top-level task with children) with their subtree counts, newest activity first. */
function workRows(
  rows: readonly TaskIndexProjectionRow[],
  children: ReturnType<typeof taskChildren>,
  scope: CollaboratorScope,
): WorkListRow[] {
  const summaries = workSubtreeSummaries(rows, children, scope),
    scoped = hasWorkLens(scope),
    works: WorkListRow[] = [];
  for (const row of rows) {
    if (!isWorkRoot(row.taskClass, row.parentTaskId, children.get(row.taskId)?.length ?? 0)) continue;
    const { taskCount, counts, lastActivityAt } = summaries.get(row.taskId)!;
    if (taskCount === 0 && !taskMatchesCollaboratorScope(scope, row)) continue;
    works.push({
      taskId: row.taskId,
      title: row.title,
      status: workPresentationStatus(row.status, counts, scoped),
      root: row.taskClass === "work" ? "declared" : "derived",
      parentTaskId: row.parentTaskId,
      taskCount,
      counts,
      lastActivityAt: scoped
        ? (lastActivityAt ?? collaboratorTaskActivityAt(scope, row) ?? row.updatedAt)
        : lastActivityAt !== null && lastActivityAt > row.updatedAt
          ? lastActivityAt
          : row.updatedAt,
    });
  }
  return works.sort(
    (left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt) || left.taskId.localeCompare(right.taskId),
  );
}

export function workShowFromProjection(
  projection: TaskProjectionQueries,
  input: CollaboratorScope & { readonly taskId: string },
) {
  const scope = workspaceStructureFromProjection(projection, { ...input, rootTaskId: input.taskId, limit: 500 }),
    packagePath = projection.read(input.taskId).packagePath,
    plan = packagePath === null ? null : projection.readDocument(`${packagePath}/task_plan.md`).document;
  return {
    schema: "work-show/v1" as const,
    root: scope.root,
    goal: plan === null ? null : planGoalSummary(plan.body),
    counts: scope.counts,
    scope: scope.scope,
    groups: scope.groups,
    openTasks: scope.tasks.filter(({ status }) => !isTerminalStatus(status)),
    truncated: scope.page.nextCursor !== null,
    status: scope.status,
    watermark: scope.watermark,
    sourceRevision: scope.sourceRevision,
  };
}

export function workSettlementReceiptFromProjection(projection: TaskProjection, workId: string) {
  const read = projection.readTaskIndex({ scopeRootTaskId: workId }),
    root = read.rows.find((row) => row.taskId === workId);
  if (!root) throw new Error(`Work root task not found: ${workId}`);
  const children = taskChildren(read.rows),
    descendants: TaskIndexProjectionRow[] = [],
    pending = [...(children.get(workId) ?? [])];
  for (let index = 0; index < pending.length; index += 1) {
    const row = pending[index]!;
    descendants.push(row);
    pending.push(...(children.get(row.taskId) ?? []));
  }
  const leaves = descendants
      .filter((row) => row.taskClass !== "work" && !children.has(row.taskId))
      .sort((left, right) => left.taskId.localeCompare(right.taskId)),
    taskRead = leaves.length === 0 ? null : projection.list({ taskIds: leaves.map(({ taskId }) => taskId) });
  if (taskRead) requireSameProjectionCut("work settlement receipt", [read, taskRead]);
  const taskSnapshots = new Map(
      taskRead?.rows.map((task) => [task.snapshot.task?.taskId ?? "", task.snapshot] as const),
    ),
    readPresetSnapshot = presetSnapshotReader(projection);
  const tasks = leaves.map((row) => {
      const snapshot = taskSnapshots.get(row.taskId)!,
        task = snapshot.task,
        executions = snapshot.executions.filter(isNativeExecution).toSorted((a, b) => b.iteration - a.iteration),
        execution = executions[0],
        review = snapshot.reviews.toSorted(
          (a, b) => b.reviewedAt.localeCompare(a.reviewedAt) || b.reviewId.localeCompare(a.reviewId),
        )[0],
        submission = execution?.submission,
        branch = taskWorktreeBinding(task, readPresetSnapshot)?.branch ?? null;
      return {
        taskId: row.taskId,
        title: row.title,
        status: row.status,
        branch,
        deliveryHeadSha: submission?.riskTierAssessment?.deliveryHeadSha ?? null,
        commitSha: submission?.commitSha ?? null,
        latestReviewVerdict: review?.verdict ?? null,
        closeoutPath: row.packagePath === null ? null : `${row.packagePath}/closeout.md`,
        artifactRefs: [...new Set([...(submission?.outputs ?? []), ...(submission?.deliverables ?? [])])].sort(),
        updatedAt: row.updatedAt,
      };
    }),
    counts = {
      open: leaves.filter(({ status }) => !["done", "cancelled"].includes(status)).length,
      done: leaves.filter(({ status }) => status === "done").length,
      blocked: leaves.filter(({ status }) => status === "blocked").length,
      cancelled: leaves.filter(({ status }) => status === "cancelled").length,
    },
    settled = leaves.length === 0 ? isTerminalStatus(root.status) : counts.open === 0;
  return {
    schema: "work-settlement-receipt/v1" as const,
    work: { taskId: root.taskId, title: root.title, status: root.status, counts, settled },
    tasks,
    status: read.status,
    watermark: read.watermark,
    sourceRevision: read.sourceRevision,
    warnings: read.warnings,
  };
}

export function workWatchSnapshotFromProjection(projection: TaskProjection, workId: string) {
  const receipt = workSettlementReceiptFromProjection(projection, workId),
    taskIds = receipt.tasks.map(({ taskId }) => taskId),
    dispatches: ReturnType<TaskProjection["readLatestRuntimeDispatchesByTaskIds"]>[number][] = [];
  for (let offset = 0; offset < taskIds.length; offset += 500)
    dispatches.push(...projection.readLatestRuntimeDispatchesByTaskIds(taskIds.slice(offset, offset + 500)));
  const lifecycle = dispatches.length
      ? projection.readDispatchLifecycle({
          by: "dispatch-batch",
          dispatchIds: dispatches.map(({ payload }) => payload.dispatchId),
        })
      : null,
    lifecycleCut = lifecycle
      ? { status: lifecycle.status, watermark: lifecycle.watermark, sourceRevision: lifecycle.sourceRevision }
      : null,
    lifecycleByDispatch = new Map(
      lifecycle?.status === "ready"
        ? lifecycle.rows.map(
            (row) =>
              [
                row.attempt.dispatchId,
                dispatchLifecycleSummary({
                  status: "ready",
                  rows: [row],
                  watermark: lifecycle.watermark,
                  sourceRevision: lifecycle.sourceRevision,
                  nextCursor: null,
                }).displayStatus,
              ] as const,
          )
        : [],
    ),
    dispatchByTask = new Map(dispatches.map((event) => [event.payload.taskId, event.payload.dispatchId] as const));
  if (lifecycleCut) requireSameProjectionCut("work watch snapshot", [receipt, lifecycleCut]);
  const { schema: _schema, ...receiptFields } = receipt;
  return {
    schema: "work-watch-snapshot/v1" as const,
    ...receiptFields,
    tasks: receipt.tasks.map((task) => ({
      ...task,
      dispatchStatus: lifecycleByDispatch.get(dispatchByTask.get(task.taskId) ?? "") ?? null,
    })),
  };
}

/** Render the owner-facing work page from the same projection cut as work show. */
export function renderWorkExplainer(projection: TaskProjectionQueries, taskId: string): string {
  const payload = workShowFromProjection(projection, { taskId }),
    root = payload.root,
    open = payload.openTasks,
    goal = payload.goal ?? "No goal has been recorded in task_plan.md.",
    groups = payload.groups,
    counts = payload.counts;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(root.title)} | Work</title><style>body{margin:0;padding:24px;background:#faf7f0;color:#3d3833;font:16px/1.55 system-ui,sans-serif}main{max-width:1100px;margin:auto}header,section{border-top:1px solid #d8d0c4;padding:20px 0}h1{font-size:2rem;margin:0}h2{font-size:1.2rem}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #d8d0c4}small{color:#746e65}</style></head><body><main><header><h1>${escapeHtml(root.title)}</h1><p>${escapeHtml(workStatusSentence(root.status, counts, open.length))}</p><small>${escapeHtml(root.taskId)} · ${root.status} · ${payload.sourceRevision}</small></header><section id="goal"><h2>Goal</h2><p>${escapeHtml(goal)}</p></section><section id="board"><h2>Task groups</h2>${groups.length ? `<ul>${groups.map((row) => `<li>${escapeHtml(row.taskId)} · ${escapeHtml(row.status)} · ${escapeHtml(row.title)}</li>`).join("")}</ul>` : "<p>No task groups.</p>"}</section><section id="open-tasks"><h2>Open tasks (${open.length})</h2>${open.length ? `<ul>${open.map((row) => `<li>${escapeHtml(row.taskId)} · ${escapeHtml(row.status)} · ${escapeHtml(row.title)}</li>`).join("")}</ul>` : "<p>No open tasks.</p>"}</section><section id="counts"><h2>Leaf task counts</h2><table><tbody>${Object.entries(
    counts,
  )
    .map(([status, count]) => `<tr><th>${escapeHtml(status)}</th><td>${count}</td></tr>`)
    .join(
      "",
    )}</tbody></table></section><footer><small>Generated from the daemon work projection at revision ${payload.sourceRevision}.</small></footer></main></body></html>`;
}

function workStatusSentence(
  status: TaskIndexProjectionRow["status"],
  counts: WorkspaceScopeStatusCounts,
  openCount: number,
): string {
  return `${status}: ${openCount} open tasks; ${counts.done} done, ${counts.blocked} blocked, ${counts.executing} executing.`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/gu,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );
}

export function renderWorkPayload(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.schema === "work-list/v1") {
    // The title sits beside the id: a reader scanning the list must recognize the work before its
    // counts, and every other column stays in the order the JSON row declares it.
    const rows = (record.rows as readonly WorkListRow[]).map((row) =>
      [
        row.taskId,
        row.title,
        row.status,
        row.root,
        `${row.taskCount} tasks`,
        renderCounts(row.counts),
        row.lastActivityAt,
      ].join("\t"),
    );
    return [
      "works:",
      rows.join("\n") || "(none) — create one with ha work create --title <name> --decision <decision-id>",
      `count=${String(record.count)}  status=${String(record.status)}  sourceRevision=${String(record.sourceRevision)}`,
      "next: ha work show <task-id> · ha task create --work <task-id> --title <title>",
    ].join("\n");
  }
  if (record.schema !== "work-show/v1") return null;
  const root = record.root as WorkspaceScopeTaskRow,
    scope = record.scope as { readonly descendantCount: number; readonly executableLeafCount: number },
    open = record.openTasks as readonly WorkspaceScopeTaskRow[],
    groups = record.groups as readonly WorkspaceScopeTaskRow[];
  return [
    `work ${root.taskId} [${root.status}] ${root.title}`,
    `goal: ${typeof record.goal === "string" ? record.goal : "(task_plan.md states no Goal or Mission)"}`,
    `tasks: ${scope.descendantCount} in the subtree, ${scope.executableLeafCount} leaves — ${renderCounts(
      record.counts as WorkspaceScopeStatusCounts,
    )}`,
    ...(groups.length ? ["groups:", ...groups.map((row) => `- ${row.taskId} [${row.status}] ${row.title}`)] : []),
    "open tasks:",
    ...(open.length ? open.map((row) => `- ${row.taskId} [${row.status}] ${row.title}`) : ["- (none)"]),
    ...(record.truncated === true ? ["- …more leaves than one read returns; use ha task list --parent"] : []),
    `next: ha task create --work ${root.taskId} --title <title> · ha agenda --work ${root.taskId}`,
  ].join("\n");
}

function renderCounts(counts: WorkspaceScopeStatusCounts): string {
  return (Object.keys(counts) as (keyof WorkspaceScopeStatusCounts)[])
    .map((key) => `${key} ${counts[key]}`)
    .join(" · ");
}

export function readWork(cell: WorkQueryCell, action: QueryAction, binding: QueryBinding): WriteReceipt {
  const taskId = action.kind === "work-list" ? null : cell.requiredCellText(action.taskId, "taskId");
  if (taskId !== null && !cell.projection.readTaskExists(taskId))
    throw cell.cellCodedError("task_not_found", `No task ${taskId}; list works with ha work list.`);
  if (taskId !== null && !["work-receipt", "work-watch", "work-show"].includes(action.kind))
    throw cell.cellCodedError("unsupported_command", `Unsupported Work read: ${action.kind}.`);
  if (taskId !== null && ["work-receipt", "work-watch"].includes(action.kind)) {
    const root = cell.projection.readTaskIndex({ taskIds: [taskId] }).rows[0];
    if (
      !root ||
      !isWorkRoot(root.taskClass, root.parentTaskId, cell.projection.readTaskChildCounts([taskId])[taskId] ?? 0)
    )
      throw cell.cellCodedError("task_not_found", `No Work ${taskId}; list works with ha work list.`);
  }
  const payload =
      taskId === null
        ? workListFromProjection(cell.projection, {
            all: action.all === true,
            ...(action.limit === undefined ? {} : { limit: Number(action.limit) }),
          })
        : action.kind === "work-receipt"
          ? workSettlementReceiptFromProjection(cell.projection, taskId)
          : action.kind === "work-watch"
            ? workWatchSnapshotFromProjection(cell.projection, taskId)
            : workShowFromProjection(cell.projection, { taskId }),
    receipt = cell.readResult(
      cell.operationId(action, binding, cell.input.repoId, payload.sourceRevision),
      payload,
      payload.sourceRevision,
      null,
      payload,
    );
  return { ...receipt, ...payload } as WriteReceipt;
}

/**
 * The one-paragraph goal/mission statement of a task plan, if the plan declares one. Returns plain
 * compacted text — the caller's render line is the single XML-escape point, so this must not pre-escape.
 */
export function planGoalSummary(body: string): string | null {
  for (const heading of ["Goal", "Brief", "Mission"]) {
    const section = new RegExp(`^## ${heading}\\s*\\r?\\n([\\s\\S]*?)(?=^## |$)`, "mu").exec(body)?.[1],
      text = section
        ?.split(/\r?\n/u)
        .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/u, "").trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(" ");
    if (text) return text.replace(/\*\*/gu, "").replace(/\s+/gu, " ").trim();
  }
  return null;
}
