// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { presentTaskList } from "../src/cli/task-list-presentation.ts";

test("task-list presentation marks declared and derived work roots from bounded rows without extra RPCs", () => {
  const parsed = parseThinCommand(["task", "list", "--limit", "10"]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const receipt = presentTaskList(
    {
      ok: true,
      rows: [
        { taskId: "work-1", title: "Wave 3", status: "active", taskClass: "work" },
        {
          taskId: "task-derived",
          title: "Derived work fixture",
          status: "planned",
          taskClass: "standard",
          rootAssessment: { isRoot: false, reason: "none", directChildCount: 1, threshold: 3 },
        },
        {
          taskId: "task-mid",
          title: "Mid-level child task",
          status: "planned",
          taskClass: "standard",
          rootAssessment: { isRoot: false, reason: "none", directChildCount: 1, threshold: 3 },
        },
        {
          taskId: "task-leaf",
          title: "Leaf task",
          status: "planned",
          taskClass: "standard",
          rootAssessment: { isRoot: false, reason: "none", directChildCount: 0, threshold: 3 },
        },
      ],
      workTaskIds: ["work-1", "task-derived"],
      count: 4,
      mode: "flat",
      watermark: 1,
      sourceRevision: 1,
      evidence: JSON.stringify({ rows: [] }),
    },
    parsed.command,
  );
  assert.match(String(receipt.summary), /\[work\] Wave 3/u);
  assert.match(String(receipt.summary), /\[work\] Derived work fixture/u);
  assert.doesNotMatch(String(receipt.summary), /\[work\] Mid-level child task/u);
  assert.doesNotMatch(String(receipt.summary), /\[work\] Leaf task/u);
});

test("task-list presentation marks nested declared work in tree mode and promotes its children under --tasks-only", () => {
  const treeParsed = parseThinCommand(["task", "list", "--parent", "task-derived-work", "--depth", "all"]);
  assert.equal(treeParsed.ok, true);
  if (!treeParsed.ok) return;
  const rawTree = {
    ok: true,
    mode: "tree",
    rows: [
      {
        taskId: "work-nested",
        title: "Builtin owner work",
        status: "planned",
        pinned: true,
        children: [
          {
            taskId: "child-1",
            title: "Builtin child task",
            status: "planned",
            pinned: false,
            children: [],
          },
        ],
      },
      {
        taskId: "child-2",
        title: "Derived child fixture",
        status: "planned",
        pinned: false,
        children: [],
      },
    ],
    workTaskIds: ["work-nested"],
    count: 3,
    watermark: 1,
    sourceRevision: 1,
    evidence: JSON.stringify({ rows: [], count: 3 }),
  };
  const rendered = presentTaskList(rawTree, treeParsed.command);
  assert.match(
    String(rendered.summary),
    /📌 work-nested \[planned\] \[work\] Builtin owner work\n {2}child-1 \[planned\] Builtin child task/u,
  );

  const tasksOnlyParsed = parseThinCommand([
    "task",
    "list",
    "--parent",
    "task-derived-work",
    "--depth",
    "all",
    "--tasks-only",
    "--json",
  ]);
  assert.equal(tasksOnlyParsed.ok, true);
  if (!tasksOnlyParsed.ok) return;
  const filtered = presentTaskList(rawTree, tasksOnlyParsed.command);
  assert.equal(filtered.count, 2);
  assert.deepEqual((filtered.rows as { title: string }[]).map((row) => row.title).sort(), [
    "Builtin child task",
    "Derived child fixture",
  ]);
});
