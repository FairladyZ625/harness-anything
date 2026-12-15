// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  type TaskProjection,
  emptyTaskLifecycleSnapshot,
  reduceTaskEvent,
  taskCompletionNext,
  type TaskProjectionListQuery,
  allowsTaskStatusMove,
  type TaskIndexProjectionRow,
} from "@harness-anything/kernel";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { readTaskCompletion } from "../src/daemon-host/task-completion-read.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { readyCut, eventEdge, projectionStub, protocolTaskRow } from "./task-query-read.fixtures.ts";
import { canonicalRoot } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";
import { presentationQueryFixture } from "../../storage/test/store/presentation-query.fixture.ts";
import { listTasks, type TaskQueryCell } from "../src/daemon-host/repo-cell-task-query.ts";
import {
  taskPresentationReads,
  workListFromProjection,
  renderTaskIndexPayload,
  selectTaskIndex,
} from "@harness-anything/application/queries";

test("single-task completion read carries the canonical next and validates its read cut", () => {
  const snapshot = reduceTaskEvent(
      {
        revision: 0,
        task: null,
        executions: [],
        reviews: [],
        consents: [],
        gateWitnesses: [],
        edgesTaken: [],
        lease: null,
      },
      lifecycleFixture().events[0]!,
    ),
    taskId = snapshot.task!.taskId,
    reads: string[] = [],
    projection = {
      read: (id: string) => {
        reads.push(id);
        return { ...readyCut, snapshot, packagePath: "tasks/task-1" };
      },
      readPresetSnapshot: () => ({ snapshot: null, status: "ready" }),
      readTaskChildCounts: () => ({}),
      getEntity: () => null,
      readDocument: (documentPath: string) => ({
        ...readyCut,
        document: {
          body: documentPath.endsWith("task-contract.json")
            ? JSON.stringify({
                documents: [
                  {
                    slot: "task.closeout",
                    path: "closeout.md",
                    templateRef: "template://planning/closeout@1",
                    locale: "en-US",
                  },
                ],
              })
            : "",
        },
      }),
      readRelationQuery: () => ({ ...readyCut, rows: [] }),
    } as unknown as TaskProjection,
    { completion: result } = readTaskCompletion(projection, taskId);
  const canonical = taskCompletionNext(snapshot, {
    closeout: "ready",
    closeoutPath: "tasks/task-1/closeout.md",
    eligibleDirtyPaths: [],
    projectionStatus: "ready",
  });
  assert.ok(reads.length > 0);
  assert.ok(
    reads.every((id) => id === taskId),
    "only the selected task is read",
  );
  assert.deepEqual(result.completionNext, canonical.next);
  assert.deepEqual(
    result.completionBlocker,
    canonical.blocker === null ? null : { code: canonical.blocker.code, gate: canonical.blocker.gate },
  );
  assert.equal(result.completionNext?.action, `ha task start ${taskId}`);
  assert.deepEqual(parseDaemonReadResult("repo.tasks.completion.read", result), result);
  assert.throws(
    () =>
      parseDaemonReadResult("repo.tasks.completion.read", {
        ...result,
        completionNext: { ...result.completionNext, readCut: { revision: "wrong" } },
      }),
    /completionNext/,
  );
  assert.throws(
    () =>
      parseDaemonReadResult("repo.tasks.completion.read", {
        ...result,
        completionBlocker: { code: "review_pending" },
      }),
    /completionBlocker/,
  );
  assert.throws(
    () => parseDaemonReadResult("repo.tasks.completion.read", { ...result, completionNext: null }),
    /completionBlocker/,
  );
  assert.throws(() => parseDaemonReadResult("repo.tasks.completion.read", { ok: true, taskId }));
  assert.deepEqual(
    parseDaemonReadResult("repo.tasks.completion.read", {
      ok: true,
      taskId,
      completionNext: null,
      completionBlocker: null,
      factRetirement: null,
    }),
    { ok: true, taskId, completionNext: null, completionBlocker: null, factRetirement: null },
  );
  const legacy = { ok: true, taskId, completionNext: null, completionBlocker: null };
  assert.deepEqual(parseDaemonReadResult("repo.tasks.completion.read", legacy), legacy);
  assert.throws(
    () =>
      parseDaemonReadResult("repo.tasks.completion.read", {
        ...legacy,
        factRetirement: { undischarged: [{ factRef: 1 }] },
      }),
    /factRetirement/,
  );
});

test("a ready submitted low-risk cut exposes ha task complete instead of a null next", () => {
  const submitted = lifecycleFixture({
      closeoutGates: { review: false, consent: false, factDisposition: false },
    })
      .events.slice(0, 3)
      .reduce(reduceTaskEvent, emptyTaskLifecycleSnapshot()),
    snapshot = {
      ...submitted,
      executions: submitted.executions.map((execution) =>
        execution.submission ? { ...execution, submission: { ...execution.submission, commitSha: null } } : execution,
      ),
    },
    taskId = snapshot.task!.taskId,
    projection = {
      read: () => ({ ...readyCut, snapshot, packagePath: "tasks/task-1" }),
      readPresetSnapshot: () => ({ snapshot: null, status: "ready" }),
      readTaskChildCounts: () => ({}),
      getEntity: () => null,
      readDocument: (documentPath: string) => ({
        ...readyCut,
        document: {
          body: documentPath.endsWith("task-contract.json")
            ? JSON.stringify({
                documents: [
                  {
                    slot: "task.closeout",
                    path: "closeout.md",
                    templateRef: "template://planning/closeout@1",
                    locale: "en-US",
                  },
                ],
              })
            : "",
        },
      }),
      readRelationQuery: () => ({ ...readyCut, rows: [] }),
    } as unknown as TaskProjection,
    { completion: result } = readTaskCompletion(projection, taskId);
  assert.equal(result.completionBlocker, null);
  assert.equal(result.completionNext?.action, `ha task complete ${taskId}`);
  assert.match(result.completionNext?.reason ?? "", /lifted independent review and consent/u);
  assert.deepEqual(parseDaemonReadResult("repo.tasks.completion.read", result), result);
});

describe("task-query-metadata", () => {
  test("task cards request decision metadata without the source document body", (t) => {
    const projection = projectionStub({ taskRows: [protocolTaskRow("task_event")], edges: [eventEdge] });
    const readDecisions = projection.readDecisions;
    let requests = 0;
    t.mock.method(projection, "readDecisions", (ids, withBody) => {
      assert.equal(withBody, false, "task listing must not request decision bodies");
      requests++;
      return readDecisions(ids, withBody);
    });
    const model = makeTaskQueryReadModel({
      rootDir: canonicalRoot(process.cwd()),
      projection,
      readPinnedEntities: () => [],
      judgments: {
        closeout: (() => ({ readiness: "missing", blocker: "execution", gates: [] })) as never,
        blocking: (() => []) as never,
      },
    });
    assert.equal(model.guiTasks({ limit: 1 }).rows.length, 1);
    assert.equal(requests, 1);
  });
});

describe("task-presentation-read", () => {
  function presentationFixture() {
    const snapshot = lifecycleFixture().snapshot;
    const rows = [
      { taskId: "a-root", status: "planned", parentTaskId: null, taskClass: "work" },
      { taskId: "b-leaf", status: "done", parentTaskId: "a-root", taskClass: "standard" },
      { taskId: "c-open", status: "planned", parentTaskId: null, taskClass: "standard" },
    ].map((row) => ({
      ...row,
      title: row.taskId,
      pinned: false,
      updatedAt: "2026-09-30T00:00:00.000Z",
      packageDisposition: "active",
      packagePath: null,
      workKind: null,
      riskTier: null,
      urgency: null,
    }));
    const { db, readIndex, readStatus } = presentationQueryFixture(snapshot, rows);
    const cut = { status: "ready", watermark: 7, sourceRevision: 7, warnings: [] };
    const projection = {
      readTaskIndex: (query: TaskProjectionListQuery = {}) => ({ ...cut, ...readIndex(query) }),
      read: (id: string, presentationStatus = false) => ({
        ...cut,
        packagePath: null,
        snapshot: {
          ...snapshot,
          task: {
            ...snapshot.task,
            ...rows.find((row) => row.taskId === id),
            ...(presentationStatus ? { status: readStatus(id) } : {}),
            metadata: { parentTaskId: rows.find((row) => row.taskId === id)?.parentTaskId ?? null },
          },
        },
      }),
      list: (query: TaskProjectionListQuery = {}) => {
        const index = projection.readTaskIndex(query);
        return {
          ...index,
          rows: index.rows.map((row) => ({
            ...row,
            snapshot: projection.read(row.taskId, query.presentationStatus).snapshot,
            workspaceRevision: 7,
          })),
          ...(index.page ? { page: index.page } : {}),
        };
      },
      readProgress: () => ({ ...cut, rows: [] }),
      readTaskChildCounts: () => ({ "a-root": 1 }),
      getEntity: () => null,
      readDocument: () => ({ document: null }),
      readPresetSnapshot: () => ({ snapshot: null }),
      readTaskCompletionContract: () => ({ ...cut, contract: null }),
    } as unknown as TaskProjection;
    return { projection, rows, db };
  }

  function taskList(projection: TaskProjection, status: "planned" | "done", limit = 1, cursor?: string) {
    const cell = {
      projection,
      taskListQueryFromAction: () => ({ status, limit, ...(cursor ? { cursor } : {}) }),
      readResult: (_id: string, payload: object) => payload,
      operationId: () => "read",
      input: { repoId: "repo" },
    } as unknown as TaskQueryCell;
    return listTasks(cell, { kind: "task-list" } as never, {} as never) as unknown as {
      rows: { taskId: string; status: string }[];
      page: { nextCursor: string | null };
    };
  }

  test("task list filters the work root's presented status before paging, leaving lifecycle state intact", () => {
    const { projection, db } = presentationFixture();
    test.after(() => db.close());
    const work = workListFromProjection(projection, { all: true }).rows[0]!;
    const planned = taskList(projection, "planned");
    assert.deepEqual(
      planned.rows.map(({ taskId }) => taskId),
      ["c-open"],
    );
    assert.equal(planned.page.nextCursor, null);
    const done = taskList(projection, "done");
    assert.equal(done.rows[0]!.taskId, work.taskId);
    assert.equal(done.rows[0]!.status, work.status);
    const last = taskList(projection, "done", 1, done.page.nextCursor!);
    assert.deepEqual(
      last.rows.map(({ taskId }) => taskId),
      ["b-leaf"],
    );
    assert.equal(last.page.nextCursor, null);
    assert.equal(projection.read("a-root").snapshot.task!.status, "planned");
    assert.equal(allowsTaskStatusMove(projection.read("a-root").snapshot, "active"), true);
  });

  test("presentation snapshots page on derived status and never mutate the raw snapshot", () => {
    const { projection, db } = presentationFixture();
    test.after(() => db.close());
    const reads = taskPresentationReads(projection);
    assert.equal(reads.read("a-root").snapshot.task!.status, "done");
    assert.equal(projection.read("a-root").snapshot.task!.status, "planned");
    const first = reads.list({ status: "done", limit: 1 });
    assert.deepEqual(
      first.rows.map(({ taskId }) => taskId),
      ["a-root"],
    );
    const last = reads.list({ status: "done", limit: 1, cursor: first.page!.nextCursor! });
    assert.deepEqual(
      last.rows.map(({ taskId }) => taskId),
      ["b-leaf"],
    );
    assert.equal(last.page!.nextCursor, null);
    assert.deepEqual(
      reads.list({ status: "planned", limit: 1 }).rows.map(({ taskId }) => taskId),
      ["c-open"],
    );
  });

  test("single task presentation does not open a repository-wide index", () => {
    const { projection, db } = presentationFixture();
    test.after(() => db.close());
    let indexReads = 0;
    const reads = taskPresentationReads({
      ...projection,
      readTaskIndex: (...args) => {
        indexReads += 1;
        return projection.readTaskIndex(...args);
      },
    });
    reads.read("a-root");
    assert.equal(indexReads, 0);
  });

  test("a page cursor survives the derived root set disappearing between pages", () => {
    const { projection, db } = presentationFixture();
    test.after(() => db.close());
    const reads = taskPresentationReads(projection);
    for (const method of ["list", "readTaskIndex"] as const) {
      const first = reads[method]({ limit: 1 });
      assert.equal(first.rows[0]!.taskId, "a-root");
      db.prepare("UPDATE task_snapshot SET status = 'planned' WHERE task_id = 'b-leaf'").run();
      const second = reads[method]({ limit: 1, cursor: first.page!.nextCursor! });
      assert.equal(second.rows[0]!.taskId, "b-leaf");
      const last = reads[method]({ limit: 1, cursor: second.page!.nextCursor! });
      assert.equal(last.rows[0]!.taskId, "c-open");
      assert.equal(last.page!.nextCursor, null);
      db.prepare("UPDATE task_snapshot SET status = 'done' WHERE task_id = 'b-leaf'").run();
    }
  });
});

describe("task-index-query", () => {
  test("task index expands bounded and full-depth subtrees with search context and pins", () => {
    const rows = [
        row("task_alpha", "Alpha", "root"),
        row("task_beta", "Beta needle", "root", true),
        row("task_match", "Deep match", "task_alpha"),
        row("task_hidden", "Hidden", "task_match"),
      ],
      shallow = selectTaskIndex(rows, { parentTaskId: "root", depth: 1 }),
      deepSearch = selectTaskIndex(rows, {
        parentTaskId: "root",
        depth: "all",
        filters: { search: "task_ma" },
      });
    assert.equal(shallow.mode, "tree");
    assert.deepEqual(
      shallow.rows.map(({ taskId, pinned, children }) => ({ taskId, pinned, children: children.length })),
      [
        { taskId: "task_alpha", pinned: false, children: 0 },
        { taskId: "task_beta", pinned: true, children: 0 },
      ],
    );
    assert.equal(deepSearch.mode, "tree");
    assert.deepEqual(deepSearch.rows, [
      {
        taskId: "task_alpha",
        title: "Alpha",
        status: "planned",
        pinned: false,
        children: [
          {
            taskId: "task_match",
            title: "Deep match",
            status: "planned",
            pinned: false,
            children: [],
          },
        ],
      },
    ]);
    assert.match(
      renderTaskIndexPayload({
        schema: "task-list/v2",
        mode: "tree",
        rows: shallow.rows,
        count: shallow.count,
        status: "ready",
        watermark: 4,
        sourceRevision: 4,
      })!,
      /📌 task_beta \[planned\] Beta needle/u,
    );
  });

  test("filtered task index pagination is keyset-equivalent", () => {
    const rows = [row("task_alpha", "Needle one", "root"), row("task_beta", "Needle two", "root")],
      first = selectTaskIndex(rows, {
        parentTaskId: "root",
        filters: { search: "needle" },
        limit: 1,
      });
    assert.equal(first.mode, "flat");
    assert.deepEqual(
      first.rows.map(({ taskId }) => taskId),
      ["task_alpha"],
    );
    assert.ok(first.page?.nextCursor);
    const second = selectTaskIndex(rows, {
      parentTaskId: "root",
      filters: { search: "needle" },
      limit: 1,
      cursor: first.page!.nextCursor!,
    });
    assert.deepEqual(
      second.rows.map(({ taskId }) => taskId),
      ["task_beta"],
    );
    assert.equal(second.page?.nextCursor, null);
  });

  test("task index text output explains how to continue a paged result", () => {
    const rendered = renderTaskIndexPayload({
      schema: "task-list/v2",
      mode: "flat",
      rows: [],
      count: 50,
      page: { limit: 50, cursor: null, nextCursor: "next-page" },
      status: "ready",
      watermark: 1,
      sourceRevision: 1,
    });
    assert.match(rendered ?? "", /more: use --cursor next-page/u);
  });

  test("a 200-node projection iterable is consumed once and all-depth expansion stays iterative", () => {
    const rows = Array.from({ length: 200 }, (_, index) =>
      row(
        `task_${String(index).padStart(3, "0")}`,
        `Node ${index}`,
        index === 0 ? "root" : `task_${String(index - 1).padStart(3, "0")}`,
      ),
    );
    let reads = 0;
    const source: Iterable<TaskIndexProjectionRow> = {
        *[Symbol.iterator]() {
          for (const value of rows) {
            reads += 1;
            yield value;
          }
        },
      },
      selected = selectTaskIndex(source, { parentTaskId: "root", depth: "all" });
    assert.equal(reads, 200);
    assert.equal(selected.mode, "tree");
    assert.equal(selected.count, 200);
  });

  function row(taskId: string, title: string, parentTaskId: string | null, pinned = false): TaskIndexProjectionRow {
    return {
      taskId,
      title,
      status: "planned",
      pinned,
      parentTaskId,
      workKind: "feat",
      riskTier: "medium",
      urgency: null,
      taskClass: "standard",
      packageDisposition: "active",
      packagePath: `tasks/${taskId}`,
      updatedAt: "2026-08-30T00:00:00.000Z",
    };
  }
});
