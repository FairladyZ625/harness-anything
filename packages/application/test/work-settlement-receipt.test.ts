// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskProjection } from "@harness-anything/kernel";
import {
  readWork,
  workSettlementReceiptFromProjection,
  workWatchSnapshotFromProjection,
} from "../src/queries/work-read.ts";

const rows = [
  {
    taskId: "work-1",
    title: "Work",
    status: "active",
    taskClass: "work",
    parentTaskId: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    packagePath: "tasks/work-1",
  },
  {
    taskId: "group-1",
    title: "Group",
    status: "active",
    taskClass: "standard",
    parentTaskId: "work-1",
    updatedAt: "2026-12-01T00:00:00.000Z",
    packagePath: "tasks/group-1",
  },
  {
    taskId: "task-z",
    title: "Z",
    status: "done",
    taskClass: "standard",
    parentTaskId: "group-1",
    updatedAt: "2026-12-03T00:00:00.000Z",
    packagePath: "tasks/task-z",
  },
  {
    taskId: "task-a",
    title: "A",
    status: "blocked",
    taskClass: "standard",
    parentTaskId: "work-1",
    updatedAt: "2026-12-02T00:00:00.000Z",
    packagePath: "tasks/task-a",
  },
] as const;

type TestRow = Omit<(typeof rows)[number], "taskId" | "status"> & {
  taskId: string;
  status: "active" | "planned" | "done" | "blocked" | "cancelled";
};

function projection(taskRows: readonly TestRow[] = rows): TaskProjection {
  const cut = { status: "ready" as const, watermark: 8, sourceRevision: 8, warnings: [] as string[] };
  return {
    readTaskIndex: ({ scopeRootTaskId } = {}) => ({
      schema: "task-index-projection/v1",
      ...cut,
      rows: scopeRootTaskId === "work-1" ? [...taskRows] : [],
      page: null,
    }),
    list: ({ taskIds } = {}) => ({
      ...cut,
      rows: taskRows
        .filter((row) => taskIds?.includes(row.taskId))
        .map((row) => ({
          ...cut,
          packagePath: row.packagePath,
          generation: "v1" as const,
          workspaceRevision: 8,
          createdAt: null,
          completedAt: null,
          updatedAt: row.updatedAt,
          snapshot: {
            task: {
              ...row,
              schema: "task/v2",
              taskId: row.taskId,
              taskClass: row.taskClass,
              metadata: { parentTaskId: row.parentTaskId },
              presetSnapshotDigest: null,
            },
            executions: [],
            reviews: [],
          },
        })),
    }),
    read: (taskId: string) => {
      const row = taskRows.find((candidate) => candidate.taskId === taskId);
      return {
        ...cut,
        packagePath: row?.packagePath ?? null,
        snapshot: {
          task: row
            ? {
                ...row,
                schema: "task/v2",
                taskId,
                taskClass: row.taskClass,
                metadata: { parentTaskId: row.parentTaskId },
                presetSnapshotDigest: null,
              }
            : null,
          executions: [],
          reviews: [],
        },
      };
    },
  } as unknown as TaskProjection;
}

test("Work settlement receipt contains sorted executable leaves and complete stable fields", () => {
  const read = projection(),
    receipt = workSettlementReceiptFromProjection(read, "work-1");
  assert.deepEqual(
    receipt.tasks.map(({ taskId }) => taskId),
    ["task-a", "task-z"],
  );
  assert.deepEqual(receipt.work.counts, { open: 1, done: 1, blocked: 1, cancelled: 0 });
  assert.equal(receipt.work.settled, false);
  assert.deepEqual(receipt.tasks[0], {
    taskId: "task-a",
    title: "A",
    status: "blocked",
    branch: null,
    deliveryHeadSha: null,
    commitSha: null,
    latestReviewVerdict: null,
    closeoutPath: "tasks/task-a/closeout.md",
    artifactRefs: [],
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
  assert.throws(() => workSettlementReceiptFromProjection(read, "absent"), /Work root task not found: absent/u);
});

test("Work receipt read preserves the canonical task_not_found error for absent roots", () => {
  const cell = {
    input: { repoId: "repo-1" },
    projection: { readTaskExists: () => false },
    cellCodedError: (code: string) => Object.assign(new Error("missing"), { code }),
    requiredCellText: (value: unknown) => String(value),
  };
  assert.throws(
    () => readWork(cell as never, { kind: "work-receipt", taskId: "absent" }, {} as never),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "task_not_found",
  );
});

test("An empty Work settles only when its root is terminal", () => {
  for (const status of ["active", "planned", "done", "cancelled"] as const) {
    const receipt = workSettlementReceiptFromProjection(projection([{ ...rows[0], status }]), "work-1");
    assert.deepEqual(receipt.tasks, []);
    assert.equal(receipt.work.settled, status === "done" || status === "cancelled", status);
  }
});

test("Work watch reads every latest dispatch across the public lifecycle page limit", () => {
  const leaves = Array.from({ length: 101 }, (_, index) => ({
    ...rows[3],
    taskId: `task-${index}`,
  }));
  const read = projection([rows[0], ...leaves]);
  Object.assign(read, {
    readLatestRuntimeDispatchesByTaskIds: (taskIds: readonly string[]) =>
      taskIds.map((taskId) => ({ payload: { taskId, dispatchId: `dispatch-${taskId}` } })),
    readDispatchLifecycle: (query: { by: string; dispatchIds: readonly string[] }) => {
      assert.equal(query.by, "dispatch-batch");
      assert.deepEqual(new Set(query.dispatchIds), new Set(leaves.map(({ taskId }) => `dispatch-${taskId}`)));
      return { status: "ready", watermark: 8, sourceRevision: 8, rows: [] };
    },
  });
  assert.equal(workWatchSnapshotFromProjection(read, "work-1").tasks.length, leaves.length);
});
