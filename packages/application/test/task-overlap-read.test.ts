// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskIndexProjectionRow, TaskProjectionListQuery } from "@harness-anything/kernel";
import {
  findCrossTaskSurfaceOverlaps,
  MAX_OVERLAP_CANDIDATE_TASKS,
  type TaskOverlapProjection,
} from "../src/queries/index.ts";
import {
  findConcurrentTaskSurfaceOverlaps,
  MAX_COMMITTED_BUNDLE_PATHS,
  readReceiptOverlapCandidates,
} from "../src/queries/task-overlap-read.ts";
import { extractDeclaredWritePaths } from "../src/queries/file-trace-read.ts";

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
      Record<
        string,
        readonly {
          readonly schema: string;
          readonly iteration: number;
          readonly state: string;
          readonly submission?: { readonly changedFiles?: readonly string[] } | null;
        }[]
      >
    >;
    batchDocuments?: boolean;
  } = {},
) {
  const statusReads: TaskProjectionListQuery[] = [];
  const relationReads: string[] = [];
  const batchPaths: string[][] = [];
  const documentReads: string[] = [];
  const snapshotReads: string[][] = [];
  const snapshotQueries: TaskProjectionListQuery[] = [];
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
      snapshotQueries.push(query);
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
      relationReads.push("sources");
      return { ...cut, rows: options.edges?.filter((edge) => refs.includes(edge.sourceRef)) ?? [] };
    },
    readTaskRelationsByTargets: (refs: readonly string[], type: string) => {
      assert.equal(type, "depends-on");
      relationReads.push("targets");
      return { ...cut, rows: options.edges?.filter((edge) => refs.includes(edge.targetRef)) ?? [] };
    },
    readDocument: (path: string) => {
      documentReads.push(path);
      return { ...cut, document: options.plans?.[path.split("/")[1]!] ?? null };
    },
    ...(options.batchDocuments === false
      ? {}
      : {
          readDocumentBatch: (paths: readonly string[]) => {
            batchPaths.push([...paths]);
            return paths.map((path) => ({ ...cut, document: options.plans?.[path.split("/")[1]!] ?? null }));
          },
        }),
  } as unknown as TaskOverlapProjection;
  return { projection, statusReads, relationReads, batchPaths, documentReads, snapshotReads, snapshotQueries };
}

test("surface overlap reads canonical plans when the projection only exposes readDocument", () => {
  const { projection, batchPaths, documentReads } = fixture([task("self"), task("peer")], {
    plans: {
      self: { blobSha256: "single-self", body: plan("src/shared.ts") },
      peer: { blobSha256: "single-peer", body: plan("src/shared.ts") },
    },
    batchDocuments: false,
  });

  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });

  assert.deepEqual(result.overlaps, [
    {
      taskId: "peer",
      title: "peer",
      status: "active",
      paths: ["src/shared.ts"],
      confidence: "high",
    },
  ]);
  assert.deepEqual(documentReads, ["tasks/self/task_plan.md", "tasks/peer/task_plan.md"]);
  assert.deepEqual(batchPaths, []);
});

test("concurrent active surface overlap is symmetric and shares bounded reads", () => {
  const { projection, batchPaths, statusReads, snapshotReads, relationReads } = fixture(
    [task("left"), task("right"), task("clear")],
    {
      plans: {
        left: { blobSha256: "concurrent-left", body: plan("src/shared.ts") },
        right: { blobSha256: "concurrent-right", body: plan("src/shared.ts") },
        clear: { blobSha256: "concurrent-clear", body: plan("src/other.ts") },
      },
    },
  );

  const result = findConcurrentTaskSurfaceOverlaps(projection);

  assert.deepEqual(
    result.overlaps.map(({ taskId, targetTaskId, paths, confidence }) => [taskId, targetTaskId, paths, confidence]),
    [
      ["left", "right", ["src/shared.ts"], "high"],
      ["right", "left", ["src/shared.ts"], "high"],
    ],
  );
  assert.equal(result.truncated, false);
  assert.equal(statusReads.length, 3);
  assert.deepEqual(relationReads, ["sources", "targets"]);
  assert.equal(batchPaths.length, 1);
  assert.deepEqual(snapshotReads, []);
});

test("concurrent overlap reuses agenda candidates and committed snapshots", () => {
  const { projection, batchPaths, statusReads, snapshotQueries, relationReads } = fixture(
    [task("left"), task("right")],
    {
      plans: {
        right: { blobSha256: "agenda-right", body: plan("src/shared.ts") },
      },
    },
  );

  const result = findConcurrentTaskSurfaceOverlaps(projection, {
    candidates: [
      {
        ...task("left"),
        status: "submitted",
        snapshot: {
          task: { iteration: 2 },
          executions: [
            {
              schema: "execution/v1",
              iteration: 2,
              state: "submitted",
              submission: { changedFiles: ["src/shared.ts"] },
            },
          ],
        } as never,
      },
      { ...task("right"), status: "active" },
    ],
    truncated: false,
    reads: [cut],
  });

  assert.deepEqual(
    result.overlaps.map(({ taskId, targetTaskId }) => [taskId, targetTaskId]),
    [
      ["left", "right"],
      ["right", "left"],
    ],
  );
  assert.equal(statusReads.length, 0);
  assert.deepEqual(snapshotQueries, []);
  assert.deepEqual(relationReads, ["sources", "targets"]);
  assert.deepEqual(batchPaths, [["tasks/left/task_plan.md", "tasks/right/task_plan.md"]]);
});

test("concurrent overlap adds no reads for a single agenda candidate", () => {
  const { projection, statusReads, relationReads, batchPaths, snapshotQueries } = fixture([task("only")]);

  const result = findConcurrentTaskSurfaceOverlaps(projection, {
    candidates: [task("only")],
    truncated: false,
    reads: [cut],
  });

  assert.deepEqual(result.overlaps, []);
  assert.deepEqual(result.reads, []);
  assert.equal(statusReads.length, 0);
  assert.deepEqual(relationReads, []);
  assert.deepEqual(batchPaths, []);
  assert.deepEqual(snapshotQueries, []);
});

test("concurrent overlap includes submitted bundle paths and in-review task plans", () => {
  const { projection, snapshotQueries } = fixture(
    [task("active"), task("submitted", "submitted"), task("review", "in_review")],
    {
      plans: {
        active: { blobSha256: "mixed-active", body: plan("packages/active.ts") },
        submitted: { blobSha256: "mixed-submitted", body: plan("packages/submitted.ts") },
        review: { blobSha256: "mixed-review", body: plan("packages/shared.ts") },
      },
      executions: {
        submitted: [
          {
            schema: "execution/v1",
            iteration: 2,
            state: "submitted",
            submission: { changedFiles: ["packages/shared.ts"] },
          },
        ],
      },
    },
  );

  const result = findConcurrentTaskSurfaceOverlaps(projection);

  assert.deepEqual(
    result.overlaps.map(({ taskId, targetTaskId, status, paths }) => [taskId, targetTaskId, status, paths]),
    [
      ["submitted", "review", "submitted", ["packages/shared.ts"]],
      ["review", "submitted", "in_review", ["packages/shared.ts"]],
    ],
  );
  assert.deepEqual(snapshotQueries, [{ taskIds: ["submitted", "review"], decisionRelationsOnly: true, limit: 2 }]);
});

test("concurrent surface overlap skips relation and document reads without two active candidates", () => {
  const { projection, batchPaths, documentReads, relationReads, statusReads } = fixture([task("only")]);

  const result = findConcurrentTaskSurfaceOverlaps(projection);

  assert.deepEqual(result.overlaps, []);
  assert.equal(result.truncated, false);
  assert.equal(statusReads.length, 3);
  assert.deepEqual(relationReads, []);
  assert.deepEqual(batchPaths, []);
  assert.deepEqual(documentReads, []);
  assert.equal(result.reads.length, 3);
});

test("concurrent surface overlap caps symmetric alerts and reports truncation", () => {
  const tasks = Array.from({ length: 9 }, (_, index) => task(`pair-${index}`));
  const plans = Object.fromEntries(
    tasks.map(({ taskId }) => [taskId, { blobSha256: `digest-${taskId}`, body: plan("src/shared.ts") }]),
  );
  const { projection } = fixture(tasks, { plans });

  const result = findConcurrentTaskSurfaceOverlaps(projection);

  assert.equal(result.overlaps.length, 64);
  assert.equal(result.truncated, true);
  for (const overlap of result.overlaps) {
    assert.ok(
      result.overlaps.some(
        ({ taskId, targetTaskId }) => taskId === overlap.targetTaskId && targetTaskId === overlap.taskId,
      ),
    );
  }
});

test("concurrent surface overlap caps paths per pair and reports truncation", () => {
  const paths = Array.from({ length: 10 }, (_, index) => `src/shared-${index}.ts`);
  const { projection } = fixture([task("left"), task("right")], {
    plans: {
      left: { blobSha256: "concurrent-paths-left", body: plan(...paths) },
      right: { blobSha256: "concurrent-paths-right", body: plan(...paths) },
    },
  });

  const result = findConcurrentTaskSurfaceOverlaps(projection);

  assert.equal(result.overlaps.length, 2);
  assert.equal(result.overlaps[0]?.paths.length, 8);
  assert.equal(result.truncated, true);
});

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

test("submitted bundle paths join declared surfaces and keep manifest matches low confidence", () => {
  const { projection, batchPaths, snapshotQueries } = fixture(
    [task("self", "active"), task("bundle", "submitted"), task("manifest", "in_review"), task("clear")],
    {
      plans: {
        self: { blobSha256: "bundle-self", body: plan("src/shared.ts", "package.json") },
        bundle: { blobSha256: "bundle-plan", body: plan("docs/only.md") },
        manifest: { blobSha256: "manifest-plan", body: plan("docs/manifest.md") },
        clear: { blobSha256: "bundle-clear", body: plan("src/other.ts") },
      },
      executions: {
        bundle: [
          {
            schema: "execution/v1",
            iteration: 2,
            state: "submitted",
            submission: { changedFiles: ["src/shared.ts"] },
          },
        ],
        manifest: [
          {
            schema: "execution/v1",
            iteration: 2,
            state: "submitted",
            submission: { changedFiles: ["package.json"] },
          },
        ],
        clear: [
          {
            schema: "execution/v1",
            iteration: 2,
            state: "submitted",
            submission: { changedFiles: ["src/different.ts"] },
          },
        ],
      },
    },
  );
  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.deepEqual(snapshotQueries, [{ taskIds: ["bundle", "manifest"], decisionRelationsOnly: true, limit: 2 }]);
  assert.deepEqual(
    result.overlaps.map(({ taskId, confidence, paths }) => [taskId, confidence, paths]),
    [
      ["bundle", "high", ["src/shared.ts"]],
      ["manifest", "low", ["package.json"]],
    ],
  );
  assert.equal(result.truncated, false);
  assert.deepEqual(batchPaths, [
    ["tasks/self/task_plan.md", "tasks/clear/task_plan.md", "tasks/bundle/task_plan.md", "tasks/manifest/task_plan.md"],
  ]);
});

test("committed bundle path inspection is capped and reports truncation", () => {
  const beyondBudget = `src/file-${String(MAX_COMMITTED_BUNDLE_PATHS)}.ts`;
  const { projection } = fixture([task("self"), task("bundle", "submitted")], {
    plans: {
      self: { blobSha256: "bundle-cap-self", body: plan(beyondBudget) },
      bundle: { blobSha256: "bundle-cap-peer", body: plan("docs/readme.md") },
    },
    executions: {
      bundle: [
        {
          schema: "execution/v1",
          iteration: 2,
          state: "submitted",
          submission: {
            changedFiles: [
              ...Array.from({ length: MAX_COMMITTED_BUNDLE_PATHS }, (_, index) => `src/file-${String(index)}.ts`),
              beyondBudget,
            ],
          },
        },
      ],
    },
  });
  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.deepEqual(result.overlaps, []);
  assert.equal(result.truncated, true);
});

test("submitted bundle snapshot reads share the 64-task candidate ceiling", () => {
  const peers = Array.from({ length: MAX_OVERLAP_CANDIDATE_TASKS + 1 }, (_, index) =>
    task(`submitted-${String(index)}`, "submitted"),
  );
  const { projection, snapshotQueries, batchPaths } = fixture([task("self", "planned"), ...peers], {
    plans: Object.fromEntries([
      ["self", { blobSha256: "candidate-self", body: plan("src/shared.ts") }],
      ...peers.map((row) => [row.taskId, { blobSha256: row.taskId, body: plan("docs/only.md") }]),
    ]),
    executions: Object.fromEntries(
      peers.map((row) => [
        row.taskId,
        [{ schema: "execution/v1", iteration: 2, state: "submitted", submission: { changedFiles: [] } }],
      ]),
    ),
  });
  const result = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.equal(result.truncated, true);
  assert.deepEqual(snapshotQueries, [
    {
      taskIds: peers.slice(0, MAX_OVERLAP_CANDIDATE_TASKS).map(({ taskId }) => taskId),
      decisionRelationsOnly: true,
      limit: MAX_OVERLAP_CANDIDATE_TASKS,
    },
  ]);
  assert.equal(
    batchPaths[0]?.length,
    MAX_OVERLAP_CANDIDATE_TASKS + 1,
    "the bounded batch includes self plus candidates",
  );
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

test("plan parsing caches are bound to one projection instance and never leak across repositories", () => {
  // Two repositories may expose the same blob digest key while their projections differ (tenant
  // scoped content addressing, corrupted or forged rows). A module-global cache would serve the
  // first repository's parsed paths to the second.
  const tenantA = fixture([task("self"), task("peer")], {
    plans: {
      self: { blobSha256: "tenant-shared-digest", body: plan("tenant-a/secret.ts") },
      peer: { blobSha256: "tenant-a-peer", body: plan("tenant-a/secret.ts") },
    },
  });
  const tenantB = fixture([task("self"), task("peer")], {
    plans: {
      self: { blobSha256: "tenant-shared-digest", body: plan("tenant-b/own.ts") },
      peer: { blobSha256: "tenant-b-peer", body: plan("tenant-b/own.ts") },
    },
  });
  const overlapsOf = (projection: TaskOverlapProjection) =>
    findCrossTaskSurfaceOverlaps({ projection, taskId: "self" }).overlaps.map(({ taskId, paths }) => [taskId, paths]);
  assert.deepEqual(overlapsOf(tenantA.projection), [["peer", ["tenant-a/secret.ts"]]]);
  assert.deepEqual(overlapsOf(tenantB.projection), [["peer", ["tenant-b/own.ts"]]]);
  // Interleaved concurrent readers keep their own answers.
  const both = [tenantA.projection, tenantB.projection, tenantA.projection, tenantB.projection].map((projection) =>
    findConcurrentTaskSurfaceOverlaps(projection).overlaps.map(({ paths }) => paths[0]),
  );
  assert.deepEqual(both, [
    ["tenant-a/secret.ts", "tenant-a/secret.ts"],
    ["tenant-b/own.ts", "tenant-b/own.ts"],
    ["tenant-a/secret.ts", "tenant-a/secret.ts"],
    ["tenant-b/own.ts", "tenant-b/own.ts"],
  ]);
});

test("the per-repository plan cache stays bounded by recency", () => {
  let reads = 0;
  const counted = (blobSha256: string, path: string) => ({
    blobSha256,
    get body() {
      reads++;
      return plan(path);
    },
  });
  const plans: Record<string, { readonly blobSha256: string; readonly body: string }> = {
    self: counted("bounded-self", "src/a.ts"),
    peer: counted("bounded-peer", "src/a.ts"),
  };
  const { projection } = fixture([task("self"), task("peer")], { plans });
  findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.equal(reads, 2);
  // Push 4 pages worth of other digests through the same repository cache, evicting the peer.
  for (let index = 0; index < MAX_OVERLAP_CANDIDATE_TASKS * 4; index += 1) {
    plans.peer = counted(`bounded-filler-${String(index)}`, "src/a.ts");
    findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  }
  reads = 0;
  plans.peer = counted("bounded-peer", "src/a.ts");
  findCrossTaskSurfaceOverlaps({ projection, taskId: "self" });
  assert.equal(reads, 1, "the self digest stayed hot; the evicted peer digest is parsed again");
});

test("indexed surface matching is equivalent to the pairwise prefix scan", () => {
  const reference = (left: readonly string[], right: readonly string[]) => {
    const rank = { low: 1, medium: 2, high: 3 } as const;
    const paths = new Set<string>();
    let confidence: keyof typeof rank | undefined;
    for (const own of left)
      for (const other of right) {
        const match =
          own.endsWith("/") && other.startsWith(own)
            ? { path: other, confidence: "medium" as const }
            : other.endsWith("/") && own.startsWith(other)
              ? { path: own, confidence: "medium" as const }
              : own === other
                ? { path: own, confidence: own === "package.json" ? ("low" as const) : ("high" as const) }
                : undefined;
        if (match === undefined) continue;
        paths.add(match.path);
        if (confidence === undefined || rank[match.confidence] > rank[confidence]) confidence = match.confidence;
      }
    return confidence === undefined ? [] : [[paths.size ? [...paths] : [], confidence]];
  };
  const pool = [
    "src/a.ts",
    "src/b.ts",
    "src/a/",
    "src/a/x.ts",
    "src/",
    "src/ab.ts",
    "lib/c/d/e.ts",
    "lib/c/",
    "lib/c/d/",
    "package.json",
  ];
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const sample = () => pool.filter(() => next() < 0.35);
  for (let round = 0; round < 200; round += 1) {
    const left = sample(),
      right = sample();
    const toPlan = (paths: readonly string[]) =>
      plan(...paths.map((path) => (path.endsWith("/") ? path + "**" : path)));
    const { projection } = fixture([task("self"), task("peer")], {
      plans: {
        self: { blobSha256: `eq-self-${String(round)}`, body: toPlan(left) },
        peer: { blobSha256: `eq-peer-${String(round)}`, body: toPlan(right) },
      },
    });
    const actual = findCrossTaskSurfaceOverlaps({ projection, taskId: "self" }).overlaps.map(
      ({ paths, confidence }) => [paths, confidence],
    );
    const declared = (paths: readonly string[]) => extractDeclaredWritePaths(toPlan(paths));
    assert.deepEqual(actual, reference(declared(left), declared(right)), JSON.stringify({ left, right }));
  }
});
