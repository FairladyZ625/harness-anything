// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskIndexProjectionRow, TaskProjectionListQuery } from "@harness-anything/kernel";
import {
  findCrossTaskSurfaceOverlaps,
  MAX_OVERLAP_CANDIDATE_TASKS,
  type TaskOverlapProjection,
} from "../src/queries/index.ts";
import { readReceiptOverlapCandidates } from "../src/queries/task-overlap-read.ts";

const cut = { status: "ready" as const, watermark: 7, sourceRevision: 7 };
const plan = (...paths: string[]) => "## Execution Surface\n" + paths.join("\n");

function task(
  taskId: string,
  status: TaskIndexProjectionRow["status"] = "active",
  parentTaskId: string | null = null,
  taskClass: TaskIndexProjectionRow["taskClass"] = "standard",
) {
  return { taskId, status, parentTaskId, taskClass, title: taskId, packagePath: "tasks/" + taskId };
}

function fixture(
  rows: readonly ReturnType<typeof task>[],
  options: {
    plans?: Readonly<Record<string, { readonly blobSha256: string; readonly body: string }>>;
    edges?: readonly { readonly sourceRef: string; readonly targetRef: string; readonly state: string }[];
    executions?: Readonly<
      Record<string, readonly { readonly schema: string; readonly iteration: number; readonly state: string }[]>
    >;
  } = {},
) {
  const statusReads: TaskProjectionListQuery[] = [];
  const batchPaths: string[][] = [];
  const snapshotReads: string[][] = [];
  const projection = {
    readTaskIndex: (query: TaskProjectionListQuery = {}) => {
      const matching = rows.filter(
        (row) =>
          (query.status === undefined || row.status === query.status) &&
          (query.taskIds === undefined || query.taskIds.includes(row.taskId)),
      );
      if (query.status !== undefined) statusReads.push(query);
      return { ...cut, rows: matching.slice(0, query.limit) };
    },
    list: (query: TaskProjectionListQuery = {}) => {
      snapshotReads.push([...(query.taskIds ?? [])]);
      return {
        ...cut,
        rows: (query.taskIds ?? []).map((taskId) => ({
          taskId,
          snapshot: { task: { iteration: 2 }, executions: options.executions?.[taskId] ?? [] },
        })),
      };
    },
    readTaskRelationsBySources: (refs: readonly string[], type: string) => {
      assert.equal(type, "depends-on");
      return { ...cut, rows: options.edges?.filter((edge) => refs.includes(edge.sourceRef)) ?? [] };
    },
    readTaskRelationsByTargets: (refs: readonly string[], type: string) => {
      assert.equal(type, "depends-on");
      return { ...cut, rows: options.edges?.filter((edge) => refs.includes(edge.targetRef)) ?? [] };
    },
    readDocumentBatch: (paths: readonly string[]) => {
      batchPaths.push([...paths]);
      return paths.map((path) => ({ ...cut, document: options.plans?.[path.split("/")[1]!] ?? null }));
    },
  } as unknown as TaskOverlapProjection;
  return { projection, statusReads, batchPaths, snapshotReads };
}

test("surface overlap reports exact files, containing directories and hotspot matches in confidence order", () => {
  const { projection, batchPaths } = fixture(
    [
      task("self", "planned"),
      task("manifest"),
      task("prefix", "submitted"),
      task("exact", "in_review"),
      task("sibling"),
    ],
    {
      plans: {
        self: { blobSha256: "self-a", body: plan("service/api/Foo.java", "crates/core/**", "package.json") },
        manifest: { blobSha256: "manifest-a", body: plan("package.json") },
        prefix: { blobSha256: "prefix-a", body: plan("crates/core/src/lib.rs", "package.json") },
        exact: { blobSha256: "exact-a", body: plan("service/api/Foo.java", "package.json") },
        sibling: { blobSha256: "sibling-a", body: plan("crates/core-other/src/lib.rs") },
      },
    },
  );
  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.deepEqual(
    result.overlaps.map(({ taskId, confidence, paths }) => [taskId, confidence, paths]),
    [
      ["exact", "high", ["service/api/Foo.java", "package.json"]],
      ["prefix", "medium", ["crates/core/src/lib.rs", "package.json"]],
      ["manifest", "low", ["package.json"]],
    ],
  );
  assert.equal(result.truncated, false);
  assert.equal(batchPaths.length, 1);
  assert.equal(batchPaths[0]?.length, 5);
});

test("the status reads share a 64 plus one budget and the sentinel plan is never loaded", () => {
  const limit = MAX_OVERLAP_CANDIDATE_TASKS;
  const active = Array.from({ length: limit - 1 }, (_, n) => task("active-" + n));
  const subject = task("self", "planned");
  const sixtyFourth = task("submitted-0", "submitted");
  const sentinel = task("submitted-1", "submitted");
  const belowSentinel = task("review", "in_review");
  const atLimit = fixture([subject, ...active, sixtyFourth]);
  assert.equal(
    findCrossTaskSurfaceOverlaps({ projection: atLimit.projection, taskId: "self", planMarkdown: plan("src/a.ts") })
      .truncated,
    false,
  );
  const overLimit = fixture([subject, ...active, sixtyFourth, sentinel, belowSentinel]);
  const result = findCrossTaskSurfaceOverlaps({
    projection: overLimit.projection,
    taskId: "self",
    planMarkdown: plan("src/a.ts"),
  });
  assert.equal(result.truncated, true);
  assert.deepEqual(overLimit.statusReads, [
    { status: "active", activePackagesOnly: true, limit: 65 },
    { status: "submitted", activePackagesOnly: true, limit: 2 },
  ]);
  assert.equal(overLimit.batchPaths[0]?.length, limit);
  assert.equal(overLimit.batchPaths[0]?.at(-1), "tasks/submitted-0/task_plan.md");
});

test("receipt candidate reads use a smaller 12 plus one advisory budget", () => {
  const rows = [task("self"), ...Array.from({ length: 14 }, (_, index) => task("peer-" + index))];
  const { projection, statusReads } = fixture(rows);
  const result = readReceiptOverlapCandidates(projection, "2026-09-01T00:00:00.000Z");

  assert.equal(result.candidates.length, 12);
  assert.equal(result.truncated, true);
  assert.deepEqual(statusReads, [{ status: "active", activePackagesOnly: true, limit: 13 }]);
});

test("the digest cache reuses parsing across plan paths and observes a changed canonical plan", () => {
  let firstBodyReads = 0;
  let changedBodyReads = 0;
  const sharedPlan = {
    blobSha256: "shared-original",
    get body() {
      firstBodyReads++;
      return plan("src/a.ts");
    },
  };
  const plans = { self: sharedPlan, first: sharedPlan, second: sharedPlan };
  const { projection, batchPaths } = fixture([task("self", "planned"), task("first"), task("second")], { plans });
  const read = () => findCrossTaskSurfaceOverlaps({ projection, taskId: "self" }).overlaps.map((entry) => entry.taskId);
  assert.deepEqual(read(), ["first", "second"]);
  assert.deepEqual(read(), ["first", "second"]);
  assert.equal(firstBodyReads, 1);
  plans.second = {
    blobSha256: "shared-changed",
    get body() {
      changedBodyReads++;
      return plan("src/b.ts");
    },
  };
  assert.deepEqual(read(), ["first"]);
  assert.equal(changedBodyReads, 1);
  assert.equal(batchPaths.length, 3);
});

test("work roots, transitively related lineage and active dependencies are excluded before the plan batch", () => {
  const ref = (id: string) => "task/" + id;
  const edge = (source: string, target: string, state = "active") => ({
    sourceRef: ref(source),
    targetRef: ref(target),
    state,
  });
  const rows = [
    task("work", "active", null, "work"),
    task("ancestor"),
    task("parent", "planned", "ancestor"),
    task("self", "active", "parent"),
    task("child", "planned", "self"),
    task("grandchild", "active", "child"),
    task("source"),
    task("target"),
    task("retired"),
    task("live", "blocked"),
    task("submitted", "blocked"),
    task("stale", "blocked"),
    task("merged", "blocked"),
    task("no-execution", "blocked"),
  ];
  const execution = (state: string, iteration = 2) => ({ schema: "execution/v1", iteration, state });
  const { projection, batchPaths, snapshotReads } = fixture(rows, {
    plans: Object.fromEntries(rows.map((row) => [row.taskId, { blobSha256: "all-match", body: plan("src/a.ts") }])),
    edges: [edge("source", "self"), edge("self", "target"), edge("self", "retired", "retired")],
    executions: {
      live: [execution("active")],
      submitted: [execution("submitted")],
      merged: [execution("accepted")],
      stale: [execution("submitted", 1)],
    },
  });
  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.deepEqual(
    result.overlaps.map((entry) => entry.taskId),
    ["retired", "live", "submitted"],
  );
  assert.deepEqual(batchPaths, [
    [
      "tasks/self/task_plan.md",
      "tasks/retired/task_plan.md",
      "tasks/live/task_plan.md",
      "tasks/submitted/task_plan.md",
    ],
  ]);
  assert.deepEqual(snapshotReads, [["live", "submitted", "stale", "merged", "no-execution"]]);
});
