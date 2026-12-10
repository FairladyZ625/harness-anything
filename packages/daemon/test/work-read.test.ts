// harness-test-tier: fast
import test from "node:test";
import assert from "node:assert/strict";
import {
  renderWorkPayload,
  workIndexFromProjection,
  workListFromProjection,
  workReceiptLine,
  workShowFromProjection,
} from "@harness-anything/application/queries";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";

const task = (
  taskId: string,
  parentTaskId: string | null,
  status: "planned" | "active" | "blocked" | "done" | "cancelled",
  taskClass: "standard" | "work" = "standard",
  updatedAt = "2026-09-20T00:00:00.000Z",
  packageDisposition: "active" | "archived" = "active",
  supersededBy: string | null = null,
  presentedStatus: "planned" | "active" | "blocked" | "done" | "cancelled" | null = null,
) => ({
  taskId,
  parentTaskId,
  status,
  taskClass,
  title: `${taskId} title`,
  pinned: false,
  workKind: null,
  riskTier: null,
  urgency: null,
  packageDisposition,
  supersededBy,
  packagePath: `tasks/${taskId}`,
  updatedAt,
  presentedStatus,
});

const rows = [
  // The stubbed statuses are what the kernel's presentation SQL emits in production: a root whose
  // members started presents active, so a planned root here would be a stale contract.
  task("declared", null, "active", "work"),
  task("leaf-a", "declared", "active", "standard", "2026-09-22T00:00:00.000Z"),
  task("leaf-b", "declared", "done"),
  task("derived", null, "active"),
  task("derived-leaf", "derived", "blocked", "standard", "2026-09-21T00:00:00.000Z"),
  task("closed", null, "done", "work"),
  task("standalone", null, "active"),
];

test("Work list, index and show count archived descendants through their whole subtree", (context) => {
  const tree = receiptProjection([
    task("root", null, "active", "work"),
    task("group", "root", "active", "standard", undefined, "archived"),
    task("deep-planned", "group", "planned", "standard", undefined, "archived"),
    task("deep-done", "group", "done", "standard", undefined, "archived"),
    task("empty-work", "root", "planned", "work"),
  ]);
  const listed = workListFromProjection(tree, {}).rows.find(({ taskId }) => taskId === "root")!,
    indexed = workIndexFromProjection(tree).works.find(({ taskId }) => taskId === "root")!,
    shown = workShowFromProjection(tree, { taskId: "root" });
  context.diagnostic(
    JSON.stringify({
      list: [listed.status, listed.counts],
      index: [indexed.status, indexed.counts],
      show: [shown.root.status, shown.counts],
    }),
  );
  assert.equal(listed.counts.planned, 1);
  assert.deepEqual(listed.counts, { done: 1, executing: 0, pending: 0, blocked: 0, planned: 1, cancelled: 0 });
  assert.deepEqual(indexed.counts, listed.counts);
  assert.deepEqual(shown.counts, listed.counts);
  assert.equal(indexed.status, shown.root.status);
  assert.equal(listed.status, shown.root.status);
  assert.equal(listed.taskCount, shown.scope.descendantCount);
  assert.deepEqual(
    shown.openTasks.map(({ taskId }) => taskId),
    ["deep-planned"],
  );
});

test("Work presentation derives terminal status from executable leaves below open containers", () => {
  const tree = receiptProjection([
    task("completed-root", null, "active", "work"),
    task("completed-group", "completed-root", "active", "work"),
    task("completed-leaf", "completed-group", "done", "standard", undefined, "archived"),
    task("cancelled-root", null, "active", "work"),
    task("cancelled-group", "cancelled-root", "done"),
    task("cancelled-leaf", "cancelled-group", "cancelled"),
  ]);
  const listed = workListFromProjection(tree, { all: true }),
    indexed = workIndexFromProjection(tree);
  for (const [taskId, status] of [
    ["completed-root", "done"],
    ["cancelled-root", "cancelled"],
  ] as const) {
    const shown = workShowFromProjection(tree, { taskId });
    assert.equal(listed.rows.find((work) => work.taskId === taskId)?.status, status);
    assert.equal(indexed.works.find((work) => work.taskId === taskId)?.status, status);
    assert.equal(shown.root.status, status);
  }
  assert.equal(workListFromProjection(tree, {}).count, 0);
});

test("Work collections read archived descendants of a live root without loading unrelated history", () => {
  const selectedIds = new Set<string>();
  const tree = receiptProjection(
    [
      task("root", null, "active"),
      task("archived-group", "root", "active", "standard", undefined, "archived"),
      task("archived-leaf", "archived-group", "planned", "standard", undefined, "archived"),
      ...Array.from({ length: 128 }, (_, index) =>
        task(`historical-${index}`, null, "active", "work", undefined, "archived"),
      ),
    ],
    {},
    (selected) => {
      for (const row of selected) selectedIds.add(row.taskId);
    },
  );
  const list = workListFromProjection(tree, {});
  const index = workIndexFromProjection(tree);
  assert.deepEqual(
    list.rows.map(({ taskId }) => taskId),
    ["root"],
  );
  assert.equal(list.rows[0]?.counts.planned, 1);
  assert.equal(index.works[0]?.counts.planned, 1);
  assert.deepEqual([...selectedIds].sort(), ["archived-group", "archived-leaf", "root"]);
});

test("a deep forest of nested Work roots rolls up each leaf to every containing Work", () => {
  const size = 2_500;
  const nested = Array.from({ length: size }, (_, index) =>
    task(`work-${index}`, index === 0 ? null : `work-${index - 1}`, "active", "work"),
  );
  nested.push(task("archived-leaf", `work-${size - 1}`, "done", "standard", undefined, "archived"));
  const tree = receiptProjection(nested);
  const index = workIndexFromProjection(tree);
  assert.equal(index.works.length, size);
  assert.ok(index.works.every((row) => row.status === "done" && row.counts.done === 1));
  assert.equal(index.works.find((row) => row.taskId === "work-0")?.taskCount, size);
  assert.deepEqual(index.works.find((row) => row.taskId === "work-0")?.memberTaskIds, []);
  assert.deepEqual(index.works.find((row) => row.taskId === `work-${size - 1}`)?.memberTaskIds, ["archived-leaf"]);
  assert.equal(workShowFromProjection(tree, { taskId: "work-0" }).counts.done, 1);
});

function projection(plan: string | null = "# Work\n\n## Mission\n\n- Ship release two.\n- Keep the lanes green.\n") {
  return {
    readTaskIndex: () => ({ status: "ready", rows, watermark: 7, sourceRevision: 7, warnings: [] }),
    read: (taskId: string) => ({ packagePath: `tasks/${taskId}` }),
    readDocument: () => ({ document: plan === null ? null : { body: plan } }),
  } as never;
}

test("work list derives declared and parent-derived roots with leaf counts, newest activity first", () => {
  const open = workListFromProjection(projection(), {});
  assert.equal(open.schema, "work-list/v1");
  assert.deepEqual(
    open.rows.map(({ taskId, root, taskCount, lastActivityAt }) => ({ taskId, root, taskCount, lastActivityAt })),
    [
      { taskId: "declared", root: "declared", taskCount: 2, lastActivityAt: "2026-09-22T00:00:00.000Z" },
      { taskId: "derived", root: "derived", taskCount: 1, lastActivityAt: "2026-09-21T00:00:00.000Z" },
    ],
  );
  assert.deepEqual(open.rows[0]!.counts, { done: 1, executing: 1, pending: 0, blocked: 0, planned: 0, cancelled: 0 });
  assert.deepEqual(
    workListFromProjection(projection(), { all: true, limit: 2 }).rows.map(({ taskId }) => taskId),
    ["declared", "derived"],
  );
  assert.equal(workListFromProjection(projection(), { all: true }).count, 3);
});

test("work index assigns every task to the work root ha work list names; nested declared work owns its subtree", () => {
  const nested = [
    task("outer", null, "active"),
    task("group", "outer", "active"),
    task("group-leaf", "group", "planned"),
    task("inner", "group", "active", "work"),
    task("inner-leaf", "inner", "active"),
    task("inner-deep", "inner-leaf", "done"),
    task("lonely", null, "active"),
    task("orphan", "missing-parent", "active"),
    task("finished", null, "done", "work"),
  ];
  const index = workIndexFromProjection({
    readTaskIndex: () => ({ status: "ready", rows: nested, watermark: 3, sourceRevision: 3, warnings: [] }),
  } as never);
  assert.deepEqual(
    Object.fromEntries(index.works.map(({ taskId, root, memberTaskIds }) => [taskId, { root, memberTaskIds }])),
    {
      outer: { root: "derived", memberTaskIds: ["group", "group-leaf"] },
      inner: { root: "declared", memberTaskIds: ["inner-deep", "inner-leaf"] },
      finished: { root: "declared", memberTaskIds: [] },
    },
  );
  const listed = workListFromProjection(
    {
      readTaskIndex: () => ({ status: "ready", rows: nested, watermark: 3, sourceRevision: 3, warnings: [] }),
    } as never,
    { all: true },
  );
  assert.deepEqual(
    index.works.map(({ taskId }) => taskId),
    listed.rows.map(({ taskId }) => taskId),
  );
  assert.deepEqual(parseDaemonReadResult("repo.works.index", index), index);
  assert.throws(
    () => parseDaemonReadResult("repo.works.index", { ...index, works: [{ ...index.works[0], memberTaskIds: [1] }] }),
    /work index/u,
  );
});

test("work reads preserve explicit terminal and open childless root statuses", () => {
  const rows = [
    task("all-done", null, "done", "work"),
    task("done-group", "all-done", "done"),
    task("done-leaf", "done-group", "done"),
    task("cancelled-leaf", "all-done", "cancelled"),
    task("all-cancelled", null, "cancelled"),
    task("cancelled-leaf-a", "all-cancelled", "cancelled"),
    task("cancelled-leaf-b", "all-cancelled", "cancelled"),
    task("open", null, "active", "work"),
    task("open-leaf", "open", "active"),
    task("childless", null, "planned", "work"),
    task("closed", null, "done", "work"),
    task("closed-leaf", "closed", "cancelled"),
  ];
  const projection = {
    readTaskIndex: () => ({ status: "ready", rows, watermark: 4, sourceRevision: 4, warnings: [] }),
    read: (taskId: string) => ({ packagePath: `tasks/${taskId}` }),
    readDocument: () => ({ document: { body: "# Work\n\n## Mission\n\n- Ship.\n" } }),
  } as never;
  assert.deepEqual(
    workListFromProjection(projection, {}).rows.map(({ taskId }) => taskId),
    ["childless", "open"],
  );
  assert.deepEqual(
    workListFromProjection(projection, { all: true }).rows.map(({ taskId, status, root }) => ({
      taskId,
      status,
      root,
    })),
    [
      { taskId: "all-cancelled", status: "cancelled", root: "derived" },
      { taskId: "all-done", status: "done", root: "declared" },
      { taskId: "childless", status: "planned", root: "declared" },
      { taskId: "closed", status: "done", root: "declared" },
      { taskId: "open", status: "active", root: "declared" },
    ],
  );
  const index = workIndexFromProjection(projection);
  assert.deepEqual(Object.fromEntries(index.works.map(({ taskId, status }) => [taskId, status])), {
    "all-cancelled": "cancelled",
    "all-done": "done",
    childless: "planned",
    closed: "done",
    open: "active",
  });
  assert.deepEqual(parseDaemonReadResult("repo.works.index", index), index);
  const shown = workShowFromProjection(projection, { taskId: "all-done" });
  assert.equal(shown.root.status, "done");
  assert.match(renderWorkPayload(shown)!, /^work all-done \[done\] all-done title/u);
});

test("work show leaves a superseded leaf out of open tasks by its terminal status and counts it cancelled", () => {
  const retired = [
    task("declared", null, "planned", "work"),
    task("leaf-live", "declared", "planned"),
    task(
      "leaf-retired",
      "declared",
      "cancelled",
      "standard",
      "2026-09-20T00:00:00.000Z",
      "archived",
      "task_replacement",
    ),
  ];
  const projection = {
    readTaskIndex: () => ({ status: "ready", rows: retired, watermark: 3, sourceRevision: 3, warnings: [] }),
    read: (taskId: string) => ({ packagePath: `tasks/${taskId}` }),
    readDocument: () => ({ document: { body: "# Work\n\n## Mission\n\n- Ship.\n" } }),
  } as never;
  const shown = workShowFromProjection(projection, { taskId: "declared" });

  assert.deepEqual(
    shown.openTasks.map(({ taskId }) => taskId),
    ["leaf-live"],
  );
  assert.equal(shown.counts.planned, 1);
  assert.equal(shown.counts.cancelled, 1);
  assert.equal(shown.scope.descendantCount, 2);
  assert.equal(shown.scope.executableLeafCount, 2);
  assert.equal(shown.scope.archivedCount, 1);
  assert.doesNotMatch(renderWorkPayload(shown)!, /leaf-retired/u);
});

test("work show names the goal, subtree counts and open tasks, and the renderer points at the next commands", () => {
  const shown = workShowFromProjection(projection(), { taskId: "declared" });
  assert.equal(shown.goal, "Ship release two.");
  assert.deepEqual(
    shown.openTasks.map(({ taskId }) => taskId),
    ["leaf-a"],
  );
  assert.equal(workShowFromProjection(projection(null), { taskId: "declared" }).goal, null);
  const rendered = renderWorkPayload(shown)!;
  assert.match(rendered, /^work declared \[active\] declared title\ngoal: Ship release two\./u);
  assert.match(rendered, /- leaf-a \[active\] leaf-a title/u);
  assert.match(rendered, /next: ha task create --work declared --title <title> · ha agenda --work declared$/u);
  // The title sits beside the id: id, title, status, root, counts, activity.
  assert.match(
    renderWorkPayload(workListFromProjection(projection(), {}))!,
    /^works:\ndeclared\tdeclared title\tactive\tdeclared\t2 tasks/u,
  );
  assert.equal(renderWorkPayload({ schema: "other/v1" }), null);
});

// A create receipt must say where the task landed; a standalone create names the open work roots it
// could join, read from the same work-root rule `ha work list` uses. The rows are the kernel index
// shape, so this also pins that the receipt reads titles, not ids alone. `plans` maps a work root's
// task id to its task_plan.md body; a root without an entry has no readable plan.
function receiptProjection(
  rowsFor: typeof rows = rows,
  plans: Record<string, string> = {},
  observeRows: (selected: typeof rows) => void = () => {},
  dependencies: readonly (readonly [string, string, "active" | "retired"])[] = [],
) {
  const byId = new Map(rowsFor.map((row) => [row.taskId, row]));
  const cut = { status: "ready" as const, watermark: 7, sourceRevision: 7 };
  const edges = dependencies.map(([source, target, state]) => ({
    sourceRef: "task/" + source,
    targetRef: "task/" + target,
    state,
  }));
  return {
    read: (taskId: string) =>
      byId.has(taskId)
        ? {
            packagePath: `tasks/${taskId}`,
            ...cut,
            snapshot: { task: { ...byId.get(taskId), metadata: { parentTaskId: byId.get(taskId)!.parentTaskId } } },
          }
        : { ...cut, packagePath: null, snapshot: { task: null } },
    readTaskIndex: (
      query: {
        workRootsOnly?: boolean;
        openOnly?: boolean;
        limit?: number;
        presentationStatus?: boolean;
        parentTaskId?: string;
        activePackagesOnly?: boolean;
        scopeRootTaskId?: string;
        subtreeRootTaskIds?: readonly string[];
        status?: string;
        updatedAfter?: string;
        taskIds?: readonly string[];
      } = {},
    ) => {
      // Kernel contract (task-query-projection.ts): the SQL filters run on the raw event status,
      // `limit` pages the task-id order and never ranks, and `presentationStatus` only swaps the
      // displayed status for the subtree-derived one.
      const scope = new Set<string>();
      if (query.subtreeRootTaskIds !== undefined) {
        const pending = [...query.subtreeRootTaskIds];
        for (const id of pending) {
          if (scope.has(id)) continue;
          scope.add(id);
          for (const row of rowsFor) if (row.parentTaskId === id) pending.push(row.taskId);
        }
      }
      if (query.scopeRootTaskId !== undefined) {
        const pending = [query.scopeRootTaskId];
        for (const id of pending) {
          if (scope.has(id)) continue;
          scope.add(id);
          for (const row of rowsFor) if (row.parentTaskId === id) pending.push(row.taskId);
        }
        let ancestor = byId.get(query.scopeRootTaskId)?.parentTaskId;
        while (ancestor && !scope.has(ancestor)) {
          scope.add(ancestor);
          ancestor = byId.get(ancestor)?.parentTaskId;
        }
      }
      const matched = rowsFor
        .filter(
          (row) =>
            (query.scopeRootTaskId === undefined || scope.has(row.taskId)) &&
            (query.subtreeRootTaskIds === undefined || scope.has(row.taskId)) &&
            (query.status === undefined || row.status === query.status) &&
            (query.updatedAfter === undefined || row.updatedAt >= query.updatedAfter) &&
            (query.taskIds === undefined || query.taskIds.includes(row.taskId)) &&
            (!query.activePackagesOnly || row.packageDisposition === "active") &&
            (!query.workRootsOnly ||
              row.taskClass === "work" ||
              (row.parentTaskId === null && rowsFor.some((candidate) => candidate.parentTaskId === row.taskId))) &&
            (!query.openOnly || (row.status !== "done" && row.status !== "cancelled")) &&
            (query.parentTaskId === undefined || row.parentTaskId === query.parentTaskId),
        )
        .sort((left, right) => (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0))
        .map((row) =>
          query.presentationStatus === true && row.presentedStatus !== null
            ? { ...row, status: row.presentedStatus }
            : row,
        );
      const selected = query.limit === undefined ? matched : matched.slice(0, query.limit);
      observeRows(selected);
      return {
        status: "ready" as const,
        rows: selected,
        watermark: 7,
        sourceRevision: 7,
        warnings: [],
      };
    },
    readDocument: (documentPath: string) => {
      const taskId = /^tasks\/([^/]+)\/task_plan\.md$/u.exec(documentPath)?.[1] ?? "";
      return { ...cut, document: plans[taskId] === undefined ? null : { body: plans[taskId] } };
    },
    readTaskChildCounts: (ids: readonly string[]) =>
      Object.fromEntries(
        ids.map((id) => [
          id,
          rowsFor.filter((row) => row.parentTaskId === id && row.packageDisposition === "active").length,
        ]),
      ),
    readTaskRelationsBySources: (refs: readonly string[]) => ({
      ...cut,
      rows: edges.filter((edge) => refs.includes(edge.sourceRef)),
    }),
    readTaskRelationsByTargets: (refs: readonly string[]) => ({
      ...cut,
      rows: edges.filter((edge) => refs.includes(edge.targetRef)),
    }),
  } as never;
}

test("a create receipt names the work it landed under by id and title", () => {
  assert.equal(
    workReceiptLine(receiptProjection(), {
      ...rows[1]!,
      title: "专用迁移修复",
      metadata: { parentTaskId: "declared" },
    } as never),
    "\nwork: declared declared title",
  );
  // A new work root names itself with its title, so the line is recognizable without a second read.
  assert.equal(
    workReceiptLine(receiptProjection(), { ...rows[0]!, metadata: { parentTaskId: null } } as never),
    "\nwork: declared declared title (new work root; add tasks with --work declared)",
  );
});

test("a standalone create receipt lists the open work roots it could join", () => {
  assert.equal(
    workReceiptLine(receiptProjection(), { ...rows[6]!, metadata: { parentTaskId: null } } as never),
    [
      "\nwork: none (standalone task)",
      "candidate works:",
      "- declared declared title: ha task move standalone --parent declared",
      "- derived derived title: ha task move standalone --parent derived",
      "next: ha work list",
    ].join("\n"),
  );
});

test("a create receipt ranks three active or recent planned leaves by title and goal", () => {
  const recent = "2026-09-25T00:00:00.000Z";
  const now = Date.parse("2026-09-30T00:00:00.000Z");
  const row = (
    id: string,
    title: string,
    options: { status?: "active" | "planned"; parent?: string; at?: string } = {},
  ) => ({ ...task(id, options.parent ?? null, options.status ?? "active", "standard", options.at ?? recent), title });
  const subject = row("new", "Fix checksum replica migration", { parent: "container" });
  const candidates = [
    subject,
    row("container", subject.title),
    row("child", subject.title, { parent: "new" }),
    row("dependency", subject.title),
    row("dependent", subject.title),
    row("old", subject.title, { status: "planned", at: "2026-09-01T00:00:00.000Z" }),
    row("planned", "Review checksum replica", { status: "planned" }),
    row("active", "Checksum replica migration"),
    row("goal", "Backfill table"),
    row("weak", "Replica audit"),
    row("stop", "Fix configuration"),
  ];
  const rendered = workReceiptLine(
    receiptProjection(candidates, { goal: "## Goal\n\nPreserve checksum replica migration." }, undefined, [
      ["new", "dependency", "active"],
      ["dependent", "new", "active"],
      ["new", "goal", "retired"],
    ]),
    { ...subject, metadata: { parentTaskId: "container" } } as never,
    now,
    { overlapPlan: "## Goal\n\nPreserve ledger integrity." },
  );
  assert.deepEqual(
    rendered
      .match(/possible task overlaps:\n((?:- .+\n?)+)/u)?.[1]
      ?.trimEnd()
      .split("\n"),
    [
      "- active [active] Checksum replica migration",
      "- goal [active] Backfill table",
      "- planned [planned] Review checksum replica",
    ],
  );
});

test("receipt rendering skips overlap index reads without descriptive title or goal tokens", () => {
  const queries: { status?: string }[] = [];
  const base = receiptProjection();
  const projection = {
    ...base,
    readTaskIndex: (query: { status?: string } = {}) => {
      queries.push(query);
      return base.readTaskIndex(query);
    },
  } as never;

  const subject = { ...rows[6]!, metadata: { parentTaskId: null } } as never;
  workReceiptLine(projection, subject);
  workReceiptLine(projection, { ...rows[6]!, title: rows[6]!.taskId } as never, Date.now(), { overlapPlan: null });
  workReceiptLine(projection, { ...rows[6]!, title: "Fix" } as never, Date.now(), { overlapPlan: null });

  assert.ok(queries.every(({ status }) => status === undefined));
});

test("a submitted goal can match a peer title when the subject title only repeats its identifier", () => {
  const subject = task("new", null, "planned");
  const peer = { ...task("peer", null, "active"), title: "Checksum replica" };
  const receipt = workReceiptLine(
    receiptProjection([subject, peer]),
    { ...subject, title: subject.taskId } as never,
    Date.now(),
    { overlapPlan: "## Goal\n\nPreserve checksum integrity." },
  );
  assert.match(receipt, /possible task overlaps:\n- peer \[active\] Checksum replica/u);
});

test("a lone shared stop word does not add a create receipt overlap hint", () => {
  const subject = { ...task("new", null, "planned"), title: "Fix replica" };
  const peer = { ...task("peer", null, "active"), title: "Fix storage" };
  const receipt = workReceiptLine(
    receiptProjection([subject, peer], {
      new: "## Goal\n\nState the problem and the expected deliverable.",
      peer: "## Goal\n\nState the problem and the expected deliverable.",
    }),
    { ...subject, metadata: { parentTaskId: null } } as never,
    Date.now(),
    { overlapPlan: null },
  );
  assert.doesNotMatch(receipt, /possible task overlaps/u);
});

test("a landed receipt states the work's goal and offers move commands to closer works", () => {
  const line = workReceiptLine(
    receiptProjection(rows, {
      declared: "# Work\n\n## Goal\n\n- Ship release two.\n",
      derived: "# Work\n\n## Goal\n\n- Keep the release lanes green.\n",
    }),
    { ...rows[1]!, title: "keep release lanes green", metadata: { parentTaskId: "declared" } } as never,
  );
  assert.equal(
    line,
    [
      "\nwork: declared declared title",
      "goal: Ship release two.",
      "if this task does not belong to that work, move it now:",
      "- derived derived title: ha task move leaf-a --parent derived",
    ].join("\n"),
  );
});

test("receipt candidates rank works by title similarity and cap at three", () => {
  const candidate = (taskId: string, title: string, updatedAt: string) => ({
    ...task(taskId, null, "active", "work", updatedAt),
    title,
  });
  const rankedRows = [
    candidate("w_noise", "Unrelated storage rewrite", "2026-09-25T00:00:00.000Z"),
    candidate("w_close", "Receipt rendering pipeline", "2026-09-24T00:00:00.000Z"),
    candidate("w_closest", "Receipt candidate ranking", "2026-09-23T00:00:00.000Z"),
    candidate("w_mid", "Receipt deduplication", "2026-09-22T00:00:00.000Z"),
    candidate("w_also", "Guidance text appendix", "2026-09-21T00:00:00.000Z"),
  ];
  const line = workReceiptLine(receiptProjection(rankedRows), {
    ...rows[6]!,
    title: "receipt candidate ranking pipeline",
    metadata: { parentTaskId: null },
  } as never);
  assert.equal(
    line,
    [
      "\nwork: none (standalone task)",
      "candidate works:",
      "- w_closest Receipt candidate ranking: ha task move standalone --parent w_closest",
      "- w_close Receipt rendering pipeline: ha task move standalone --parent w_close",
      "- w_mid Receipt deduplication: ha task move standalone --parent w_mid",
      "next: ha work list",
    ].join("\n"),
  );
});

test("receipt candidates match CJK titles through character bigrams", () => {
  const cjkRows = [
    { ...task("w_cjk", null, "active", "work"), title: "编排器派工回退治理" },
    { ...task("w_other", null, "active", "work"), title: "storage rewrite" },
  ];
  const line = workReceiptLine(receiptProjection(cjkRows), {
    ...rows[6]!,
    title: "派工回退误拒修复",
    metadata: { parentTaskId: null },
  } as never);
  assert.match(
    line,
    /candidate works:\n- w_cjk 编排器派工回退治理: ha task move standalone --parent w_cjk\n- w_other storage rewrite: ha task move standalone --parent w_other/u,
  );
});

test("receipt candidates rank the whole open pool, so a late task id with the best title still tops three", () => {
  const candidate = (taskId: string, title: string) => ({ ...task(taskId, null, "active", "work"), title });
  // Eleven open roots with the closest title last in task-id order: a pool read through the index's
  // paging `limit` could never rank it, which is exactly the cut this ranking must not make.
  const rankedRows = [
    candidate("w_00", "Receipt storage rewrite"),
    candidate("w_01", "Receipt plumbing refactor"),
    candidate("w_02", "Receipt deduplication"),
    candidate("w_03", "Receipt guidance text"),
    candidate("w_04", "Receipt cleanup"),
    candidate("w_05", "Receipt archival"),
    candidate("w_06", "Receipt rendering"),
    candidate("w_07", "Receipt grouping"),
    candidate("w_08", "Receipt candidate merge"),
    candidate("w_09", "Unrelated storage rewrite"),
    candidate("w_10", "Receipt candidate ranking"),
  ];
  const line = workReceiptLine(receiptProjection(rankedRows), {
    ...rows[6]!,
    title: "receipt candidate ranking pipeline",
    metadata: { parentTaskId: null },
  } as never);
  assert.equal(
    line,
    [
      "\nwork: none (standalone task)",
      "candidate works:",
      "- w_10 Receipt candidate ranking: ha task move standalone --parent w_10",
      "- w_08 Receipt candidate merge: ha task move standalone --parent w_08",
      "- w_00 Receipt storage rewrite: ha task move standalone --parent w_00",
      "next: ha work list",
    ].join("\n"),
  );
});

test("a nested work create never offers the task itself or its own subtree as candidates", () => {
  const match = (taskId: string, parentTaskId: string | null) => ({
    ...task(taskId, parentTaskId, "active", "work"),
    title: "Receipt candidate ranking",
  });
  // The created nested work is itself an open declared root at receipt-render time, and by replay
  // it can have child works below it. Moving the task under itself or any descendant is always a
  // parent_cycle rejection, yet both match the task's own title perfectly and would rank first.
  const nestedRows = [
    match("w_outer", null),
    match("w_self", "w_outer"),
    match("w_inner", "w_self"),
    match("w_peer", null),
  ];
  const line = workReceiptLine(receiptProjection(nestedRows), {
    ...nestedRows[1]!,
    metadata: { parentTaskId: "w_outer" },
  } as never);
  assert.doesNotMatch(line, /ha task move w_self --parent w_self/u);
  assert.doesNotMatch(line, /ha task move w_self --parent w_inner/u);
  assert.match(line, /- w_peer Receipt candidate ranking: ha task move w_self --parent w_peer/u);
});

test("a replayed standalone receipt keeps the subtree the task grew after creation out of its candidates", () => {
  // The receipt re-renders on replay: by then the standalone task can have child works below it,
  // which turn it into a derived work root — its own subtree must still never pose as a candidate.
  const replayRows = [
    { ...task("solo", null, "active"), title: "Receipt candidate ranking" },
    { ...task("solo_work", "solo", "active", "work"), title: "Receipt candidate ranking" },
    { ...task("w_peer", null, "active", "work"), title: "Receipt candidate ranking" },
  ];
  const line = workReceiptLine(receiptProjection(replayRows), {
    ...replayRows[0]!,
    metadata: { parentTaskId: null },
  } as never);
  assert.doesNotMatch(line, /ha task move solo --parent solo/u);
  assert.doesNotMatch(line, /ha task move solo --parent solo_work/u);
  assert.match(line, /- w_peer Receipt candidate ranking: ha task move solo --parent w_peer/u);
});

test("receipt candidates skip works whose subtree finished, even while the root itself is still open", () => {
  // Raw status planned, but every member is terminal: the kernel presents this root done, and a
  // finished work must not be offered as a "move it now" target.
  const finished = {
    ...task("w_finished", null, "planned", "work", "2026-09-20T00:00:00.000Z", "active", null, "done"),
    title: "Receipt candidate ranking",
  };
  const openRows = [finished, { ...task("w_open", null, "active", "work"), title: "Receipt candidate ranking" }];
  const line = workReceiptLine(receiptProjection(openRows), {
    ...rows[6]!,
    title: "receipt candidate ranking",
    metadata: { parentTaskId: null },
  } as never);
  assert.doesNotMatch(line, /w_finished/u);
  assert.match(line, /- w_open Receipt candidate ranking: ha task move standalone --parent w_open/u);
});
