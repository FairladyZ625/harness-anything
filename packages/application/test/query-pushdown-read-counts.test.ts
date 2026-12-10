// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskIndexProjectionRow, TaskProjection, TaskProjectionListQuery } from "@harness-anything/kernel";
import { taskListPayload } from "../src/queries/task-list-read.ts";
import { workListFromProjection } from "../src/queries/work-read.ts";

const cut = { status: "ready" as const, watermark: 9, sourceRevision: 9, warnings: [] };

function row(
  taskId: string,
  parentTaskId: string | null,
  options: Partial<Pick<TaskIndexProjectionRow, "status" | "taskClass" | "packageDisposition">> = {},
): TaskIndexProjectionRow {
  return {
    taskId,
    title: taskId,
    status: options.status ?? "planned",
    pinned: false,
    parentTaskId,
    workKind: null,
    riskTier: null,
    urgency: null,
    taskClass: options.taskClass ?? "standard",
    packageDisposition: options.packageDisposition ?? "active",
    packagePath: `tasks/${taskId}`,
    supersededBy: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as TaskIndexProjectionRow;
}

/** An index fake with the storage contract; `honorSubtree: false` models a backend that ignores the filter. */
function indexFake(rows: readonly TaskIndexProjectionRow[], honorSubtree = true) {
  const calls: TaskProjectionListQuery[] = [];
  const descendants = (roots: readonly string[]) => {
    const members = new Set(roots);
    for (const id of members)
      for (const candidate of rows) if (candidate.parentTaskId === id) members.add(candidate.taskId);
    return members;
  };
  const readTaskIndex = (query: TaskProjectionListQuery = {}) => {
    calls.push(query);
    const subtree = honorSubtree && query.subtreeRootTaskIds ? descendants(query.subtreeRootTaskIds) : null;
    const scope = query.scopeRootTaskId ? descendants([query.scopeRootTaskId]) : null;
    const matched = rows
      .filter(
        (candidate) =>
          (subtree === null || subtree.has(candidate.taskId)) &&
          (scope === null || scope.has(candidate.taskId)) &&
          (!query.activePackagesOnly || candidate.packageDisposition === "active") &&
          (query.parentTaskId === undefined || candidate.parentTaskId === query.parentTaskId) &&
          (!query.workRootsOnly ||
            candidate.taskClass === "work" ||
            (candidate.parentTaskId === null && rows.some((child) => child.parentTaskId === candidate.taskId))),
      )
      .toSorted((left, right) => left.taskId.localeCompare(right.taskId));
    return { ...cut, rows: matched, page: null };
  };
  return { calls, projection: { readTaskIndex } as unknown as TaskProjection };
}

function forest(works: number): TaskIndexProjectionRow[] {
  const rows: TaskIndexProjectionRow[] = [];
  for (let index = 0; index < works; index += 1) {
    const id = `work-${String(index).padStart(4, "0")}`;
    rows.push(row(id, null, { taskClass: "work" }));
    rows.push(row(`${id}-archived`, id, { packageDisposition: "archived" }));
    rows.push(row(`${id}-leaf`, `${id}-archived`, { status: index % 3 === 0 ? "done" : "active" }));
    rows.push(row(`${id}-nested`, id, { taskClass: "work" }));
    rows.push(row(`${id}-nested-leaf`, `${id}-nested`));
  }
  for (let index = 0; index < 300; index += 1)
    rows.push(row(`history-${String(index)}`, null, { taskClass: "work", packageDisposition: "archived" }));
  return rows;
}

test("work list reads the roots and one batched subtree, constant in the number of Works", () => {
  for (const works of [5, 500]) {
    const { calls, projection } = indexFake(forest(works));
    const list = workListFromProjection(projection, { all: true, limit: 5_000 });
    assert.equal(calls.length, 2, `${String(works)} works`);
    assert.deepEqual(calls[1]?.subtreeRootTaskIds?.length, works * 2);
    assert.equal(list.count, works * 2);
    const first = list.rows.find(({ taskId }) => taskId === "work-0001");
    assert.equal(first?.taskCount, 4);
  }
});

test("work list rows equal the superset read when a backend ignores the subtree filter", () => {
  const rows = forest(40);
  const pushed = workListFromProjection(indexFake(rows).projection, { all: true, limit: 500 });
  const superset = workListFromProjection(indexFake(rows, false).projection, { all: true, limit: 500 });
  assert.deepEqual(pushed, superset);
});

test("task list --depth reads only the parent's subtree and renders the same tree", () => {
  const rows = forest(60);
  const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });
  const payloadOf = (honorSubtree: boolean) => {
    const fake = indexFake(rows, honorSubtree);
    const { payload } = taskListPayload(
      {
        readTaskIndex: fake.projection.readTaskIndex,
        readTaskChildCounts: () => ({}),
        rootThreshold: 5,
      },
      {},
      { parentTaskId: "work-0007", depth: "all" },
      codedError,
    );
    return { payload, calls: fake.calls };
  };
  const pushed = payloadOf(true),
    superset = payloadOf(false);
  assert.deepEqual(pushed.calls, [{ activePackagesOnly: true, subtreeRootTaskIds: ["work-0007"] }]);
  assert.deepEqual(pushed.payload, superset.payload);
  assert.equal((pushed.payload as { readonly count?: number }).count, 2);
});
