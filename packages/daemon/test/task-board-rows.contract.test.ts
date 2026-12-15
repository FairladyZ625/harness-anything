// harness-test-tier: contract
import test, { describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { emptyCompletionContract, completionSnapshot } from "../../kernel/test/domain/completion.fixtures.ts";
import {
  blockingOf,
  closeoutReadiness,
  taskBoardPlacement,
  taskCapabilities,
  taskPhase,
  taskRisk,
  taskVisibility,
  type TaskProjection,
  type TaskProjectionListQuery,
  reduceTaskEvent,
  type TaskEventV1,
  type FrozenGateRequirement,
} from "@harness-anything/kernel";
import { archiveTasks } from "../src/daemon-host/repo-cell-task-maintenance.ts";
import type {
  RepoTaskAction,
  RepoCellOperationalContext,
  RepoCellBinding,
} from "../src/daemon-host/repo-cell-types.ts";
import {
  actionForDaemonMethod,
  interactiveRpcMethods,
  parseDaemonRpcParams,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { generatedTaskActionProtocolDeclarations } from "@harness-anything/preset/internal/preset-command-contract";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { centerWitnessAction, runTaskWitnessAction } from "@harness-anything/application/commands";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

type TaskBoardRowInput = Parameters<typeof taskBoardPlacement>[0];
import { canonicalRoot, validateDaemonTaskSnapshotList } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";

/**
 * The positive control 4.2 deletes its renderer judgments against. Each mirror below is the GUI
 * predicate it replaces, restated verbatim with the file, line and frozen exemption key it stands
 * for, and asserted equal to the new `repo.tasks.list` field on every row of one snapshot cut. If a
 * mirror and a field disagree, the field is not a substitute and the exemption may not be deleted.
 */

/** packages/gui/src/renderer/task-actions.ts:74-84 — gui-status-044 / 045 / 046. */
const guiIsTaskStartable = (row: BoardRow): boolean =>
  row.origin === "native" &&
  row.packageDisposition === "active" &&
  row.canonicalStatus === "planned" &&
  row.blocking === "clear";

/** packages/gui/src/renderer/graph/territoryProgress.ts:88-105 — gui-status-023 … 028. */
const guiStatusBucket = (status: string): string => {
  if (status === "done" || status === "active" || status === "blocked") return status;
  if (status === "in_review") return "in_review";
  // submitted and planned share the renderer's open bucket: the triage cut is open work.
  if (status === "planned" || status === "submitted") return "planned";
  return "unknown";
};

/** packages/gui/src/renderer/graph/territoryProgress.ts:216-230 — gui-status-029. */
const guiStatusWeight = (status: string): number => {
  switch (status) {
    case "blocked":
      return 0;
    // A cut awaiting the owner's triage outranks active work: the CEO gate is the lane's
    // critical path once a worker has submitted (kernel boardRankOrder).
    case "submitted":
      return 1;
    case "active":
      return 2;
    case "in_review":
      return 3;
    case "planned":
      return 4;
    case "done":
      return 5;
    default:
      return 6;
  }
};

/** packages/gui/src/api/view-model.ts:86-88 — gui-status-001. The board column a bucket falls in. */
const guiBoardColumnOfBucket: Readonly<Record<string, string | null>> = {
  planned: "open",
  active: "open",
  // A cut awaiting the owner's triage sits in the open column — the CEO gate is not the
  // reviewer gate.
  submitted: "open",
  blocked: "blocked",
  in_review: "in_review",
  done: "terminal",
  unknown: null,
};

/** packages/gui/src/api/view-model.ts:113-115 and :128-130 — gui-status-003 / 004. */
const guiKeepsRow = (row: BoardRow): boolean => row.packageDisposition === "active";

/** packages/gui/src/renderer/model/taskFilters.ts:48-52 — gui-status-033 / 034. */
const guiIsTaskArchiveNoise = (row: BoardRow): boolean =>
  row.packageDisposition !== "active" || row.coordinationStatus === "cancelled";

test("board.columnId and board.rank equal the renderer's bucket and sort weight on every row", () => {
  const rows = boardRows();
  assert.equal(rows.length, 7, "the cut must exercise every column");
  for (const row of rows) {
    const bucket = guiStatusBucket(row.coordinationStatus);
    assert.equal(row.board.rank, guiStatusWeight(row.coordinationStatus), `${row.taskId} rank`);
    // cancelled is the one deliberate correction: the renderer buckets it as `unknown`
    // (territoryProgress.ts:104), the kernel calls it terminal (lifecycle-status.ts:18).
    const expected = row.coordinationStatus === "cancelled" ? "terminal" : guiBoardColumnOfBucket[bucket];
    assert.equal(row.board.columnId, expected, `${row.taskId} column`);
  }
  process.stdout.write(
    `[BOARD] ${rows.map((row) => `${row.taskId}=${row.coordinationStatus}->${row.board.columnId}/${row.board.rank}`).join(" ")}\n`,
  );
});

test("visibility equals the renderer's archive-noise judgments on every row", () => {
  const rows = boardRows();
  for (const row of rows) {
    assert.equal(row.visibility.archived, !guiKeepsRow(row), `${row.taskId} archived`);
    // noise (gui-status-034) covers the archived half and the cancelled half: a
    // cancelled task with an active package is noise without being archived.
    assert.equal(row.visibility.noise, guiIsTaskArchiveNoise(row), `${row.taskId} noise`);
  }
  const cancelled = rows.find((row) => row.coordinationStatus === "cancelled")!;
  assert.equal(guiIsTaskArchiveNoise(cancelled), true);
  assert.equal(cancelled.visibility.archived, false, "archived and noise stay two different answers");
  process.stdout.write(
    `[VISIBILITY] ${rows.map((row) => `${row.taskId}=${row.visibility.archived}/${row.visibility.noise}`).join(" ")}\n`,
  );
});

test("capabilities.start.available equals isTaskStartable on every row", () => {
  const rows = boardRows();
  for (const row of rows)
    assert.equal(capability(row, "start").available, guiIsTaskStartable(row), `${row.taskId} start`);
  assert.equal(
    rows.filter((row) => guiIsTaskStartable(row)).length,
    1,
    "negative control: the assertion must separate startable rows from the rest",
  );
  // The kernel adds `canStartExecution` (no active lease, current round) to the renderer's four
  // conditions. That only bites on a planned row already holding a lease; the cut has none.
  assert.deepEqual(
    rows.filter((row) => row.canonicalStatus === "planned" && row.snapshot.lease !== null).map((row) => row.taskId),
    [],
  );
  process.stdout.write(
    `[CAPABILITIES] ${rows.map((row) => `${row.taskId}=${row.capabilities.map((c) => `${c.id}:${c.available ? "yes" : (c.reason ?? "?")}`).join(",")}`).join(" | ")}\n`,
  );
});

test("phase and risk equal the renderer predicates on every row", () => {
  const rows = boardRows();
  for (const row of rows) {
    const stepFlow = ["planned", "active", "submitted", "in_review", "done"];
    assert.deepEqual(row.phase.steps, stepFlow, `${row.taskId} phase steps`);
    assert.equal(
      row.phase.index,
      stepFlow.indexOf(row.coordinationStatus) < 0 ? null : stepFlow.indexOf(row.coordinationStatus),
    );
    assert.equal(row.phase.reason === "blocked_overlay", row.coordinationStatus === "blocked");
    assert.equal(row.phase.reason === "terminal_cancelled", row.coordinationStatus === "cancelled");
    assert.equal(
      row.risk.flagged,
      row.closeoutAssessment.readiness === "missing" || row.closeoutAssessment.readiness === "failed",
      `${row.taskId} risk`,
    );
  }
  assert.equal(
    rows.some(({ risk }) => risk.flagged),
    true,
    "negative control: the cut contains a risk row",
  );
  process.stdout.write(
    `[PHASE/RISK] ${rows.map((row) => `${row.taskId}=${row.phase.index ?? row.phase.reason}/${row.risk.flagged}`).join(" ")}\n`,
  );
});

test("the projected rows are admissible on the wire and carry no free-text reason", () => {
  const result = read().guiTasks();
  const projection = projectionStub();
  assert.equal(projection.read, undefined, "list fixture has no single-task read");
  assert.equal(projection.readDocument, undefined, "list fixture has no document read");
  assert.equal(projection.readRelationQuery, undefined, "list fixture has no per-task relation read");
  assert.equal(result.rows.length, 7, "all rows survive without document or per-task relation reads");
  assert.ok(result.rows.every((row) => !Object.hasOwn(row, "completionNext")));
  assert.deepEqual(result.invalidRows, []);
  assert.deepEqual(validateDaemonTaskSnapshotList(result), []);
  const tampered = {
    ...result,
    rows: result.rows.map((row, index) =>
      index === 0
        ? { ...row, capabilities: row.capabilities.map((c) => ({ ...c, reason: "该任务已归档，无法操作" })) }
        : row,
    ),
  };
  assert.notDeepEqual(validateDaemonTaskSnapshotList(tampered), [], "prose in reason must be rejected");
});

test("no capability, column or archived flag is recomputed outside the kernel judgment", () => {
  // CH4's negative criterion, asserted on the shipped rows rather than by reading source: the
  // daemon's own output is byte-identical to calling the kernel judgment on the same input.
  const rows = boardRows();
  for (const row of rows) {
    const recomputed = {
      board: kernelBoard(row),
      visibility: kernelVisibility(row),
      capabilities: kernelCapabilities(row),
      phase: taskPhase(kernelInput(row)),
      risk: taskRisk(kernelInput(row)),
    };
    assert.deepEqual(
      {
        board: row.board,
        visibility: row.visibility,
        capabilities: row.capabilities,
        phase: row.phase,
        risk: row.risk,
      },
      recomputed,
    );
  }
});

type BoardRow = ReturnType<ReturnType<typeof read>["guiTasks"]>["rows"][number] & {
  readonly canonicalStatus: string;
  readonly blocking: string;
  readonly packageDisposition: string;
  readonly origin: string;
};

function kernelInput(row: BoardRow): TaskBoardRowInput {
  return {
    snapshot: row.snapshot,
    blockingState: row.blockingAssessment.state,
    packageDisposition: row.placement.packageDisposition,
    origin: row.placement.origin,
    closeoutReadiness: row.closeoutAssessment.readiness,
  };
}

const kernelBoard = (row: BoardRow) => taskBoardPlacement(kernelInput(row));
const kernelVisibility = (row: BoardRow) => taskVisibility(kernelInput(row));
const kernelCapabilities = (row: BoardRow) => taskCapabilities(kernelInput(row));

function capability(row: BoardRow, id: string) {
  return row.capabilities.find((entry) => entry.id === id)!;
}

function boardRows(): readonly BoardRow[] {
  return read()
    .guiTasks()
    .rows.map((row) => ({
      ...row,
      canonicalStatus: row.snapshot.task!.status,
      blocking: row.blockingAssessment.state,
      packageDisposition: row.placement.packageDisposition,
      origin: row.placement.origin,
    }));
}

function read() {
  return makeTaskQueryReadModel({
    rootDir: canonicalRoot(process.cwd()),
    projection: projectionStub(),
    readPinnedEntities: () => [],
    judgments: { closeout: closeoutReadiness, blocking: blockingOf },
  });
}

const cut = { status: "ready" as const, watermark: 7, sourceRevision: 7 };

const dependsOnEdge = {
  relationId: "rel_board_blocked",
  sourceRef: "task/task_blocked",
  targetRef: "task/task_planned",
  relationType: "depends-on" as const,
  direction: "directed" as const,
  strength: "strong" as const,
  freshness: "current" as const,
  origin: "declared" as const,
  state: "active" as const,
  rationale: "Board fixture blocker",
  ownerRef: "task/task_blocked",
  sourcePath: "events/task.json",
  recordIndex: 0,
};

/**
 * One snapshot cut with a row per board column plus an archived package: planned, planned-behind-a
 * -dependency, active-with-lease, in_review-with-a-submitted-execution, done, cancelled, archived.
 */
function fixtureRows() {
  return [
    taskRow("task_planned", "planned"),
    taskRow("task_blocked", "planned"),
    taskRow("task_active", "active", { lease: heldLease() }),
    taskRow("task_in_review", "in_review", { executions: [submittedExecution()] }),
    taskRow("task_done", "done"),
    taskRow("task_cancelled", "cancelled"),
    taskRow("task_archived", "in_review", { packageDisposition: "archived" }),
  ];
}

function projectionStub(): TaskProjection {
  const rows = fixtureRows();
  const statuses = rows.map((row) => {
    const task = row.snapshot.task;
    return { taskId: task.taskId, status: task.status };
  });
  return {
    readTaskIndex: () => ({ ...cut, rows: rows.map(({ taskId }) => ({ taskId })), page: null, warnings: [] }),
    list: (query: TaskProjectionListQuery = {}) => ({
      ...cut,
      rows: rows.filter((row) => query.taskIds === undefined || query.taskIds.includes(row.taskId)),
      warnings: [],
    }),
    readTaskDependencyClosure: (sourceRefs: readonly string[]) => ({
      ...cut,
      rows: [dependsOnEdge].filter((edge) => sourceRefs.includes(edge.sourceRef)),
    }),
    readTaskRelationsByTargets: () => ({ ...cut, rows: [] }),
    readTaskRelationsBySources: () => ({ ...cut, rows: [] }),
    readTaskStatuses: () => ({ ...cut, rows: statuses }),
    readDecisions: () => ({ ...cut, decisions: [] }),
  } as unknown as TaskProjection;
}

function heldLease() {
  return {
    schema: "lease/v1",
    taskId: "task_active",
    executionId: "execution-active",
    actor: { principal: { personId: "person-owner" }, executor: null },
    source: "local",
    phase: "held",
    expiresAt: "2026-09-03T00:00:00.000Z",
    ttlMs: 900_000,
    version: 1,
  };
}

function submittedExecution() {
  return {
    schema: "execution/v1",
    executionId: "execution-review",
    taskId: "task_in_review",
    nodeId: "implementation",
    iteration: 0,
    state: "submitted",
    gateRuns: [],
    actor: { principal: { personId: "person-owner" }, executor: null },
    claimedAt: "2026-09-01T00:00:00.000Z",
    submittedAt: "2026-09-01T01:00:00.000Z",
    closedAt: null,
    submission: {
      completionClaim: "Board fixture submission",
      deliverables: ["fixture"],
      outputs: ["fixture"],
      verificationNotes: ["fixture"],
      knownGaps: [],
      residualRisks: [],
      commitSha: "a".repeat(40),
      completionContract: emptyCompletionContract,
    },
  };
}

function taskRow(
  taskId: string,
  status: string,
  overrides: {
    readonly lease?: unknown;
    readonly executions?: readonly unknown[];
    readonly packageDisposition?: string;
  } = {},
) {
  return {
    taskId,
    packagePath: null,
    generation: "v1",
    workspaceRevision: 7,
    createdAt: null,
    completedAt: null,
    updatedAt: "2026-08-30T00:00:00.000Z",
    snapshot: {
      revision: 7,
      task: {
        schema: "task/v2",
        taskId,
        title: taskId,
        taskClass: "standard",
        status,
        graph: {},
        currentNode: status === "in_review" ? "review" : "implementation",
        iteration: 0,
        createdBy: { principal: { personId: "person-owner" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
        packageDisposition: overrides.packageDisposition ?? "active",
      },
      executions: overrides.executions ?? [],
      reviews: [],
      edgesTaken: [],
      lease: overrides.lease ?? null,
      decisionRelations: [],
      consents: [],
      gateWitnesses: [],
    },
  };
}

describe("task-archive-selection", () => {
  const binding = { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" } as const,
    cellCodedError = (code: string, message: string) => Object.assign(new Error(message), { code }),
    /** Minimal cell for the selection phase only: `read` throws with the task id
     * so the selected ids surface through the error, and any attempt to run the
     * wide query-read assembly would miss the method entirely. */
    selectionCell = (indexQueries: unknown[], rows: readonly { taskId: string; updatedAt: string }[]) => ({
      cellCodedError,
      projection: {
        readTaskIndex: (query: unknown = {}) => {
          indexQueries.push(query);
          return { rows };
        },
        read: (taskId: string) => {
          throw new Error(`SURFACE-READ:${taskId}`);
        },
      },
    }),
    archive = (cell: ReturnType<typeof selectionCell>, action: Partial<RepoTaskAction>) =>
      archiveTasks(
        cell as never,
        { kind: "task-archive", reason: "Retire", ...action } as RepoTaskAction,
        binding as never,
      );

  test("archive selection pushes the status filter into one task index scan", () => {
    const indexQueries: unknown[] = [],
      cell = selectionCell(indexQueries, [
        { taskId: "task_recent", updatedAt: "2026-09-10T00:00:00.000Z" },
        { taskId: "task_old", updatedAt: "2026-08-01T00:00:00.000Z" },
      ]);

    assert.throws(
      () => archive(cell, { filter: "state:done", before: "2026-09-01T00:00:00.000Z" }),
      /SURFACE-READ:task_old/u,
    );
    assert.deepEqual(indexQueries, [{ status: "done" }]);
  });

  test("archive selection scans unfiltered when no state filter is given", () => {
    const indexQueries: unknown[] = [],
      cell = selectionCell(indexQueries, [{ taskId: "task_any", updatedAt: "2026-08-01T00:00:00.000Z" }]);

    assert.throws(() => archive(cell, {}), /SURFACE-READ:task_any/u);
    assert.deepEqual(indexQueries, [{}]);
  });

  test("archive selection keeps rejecting non-ISO before bounds", () => {
    const indexQueries: unknown[] = [],
      cell = selectionCell(indexQueries, []);

    assert.throws(() => archive(cell, { filter: "state:done", before: "not-a-date" }), /ISO-compatible/u);
    assert.deepEqual(indexQueries, []);
  });
});

describe("task-rework-gui-protocol", () => {
  test("GUI show/rework facets consume the CLI's generated payload and canonical action", () => {
    for (const [method, kind] of [
      ["repo.task.show", "task-show"],
      ["repo.task.rework", "task-rework"],
    ] as const) {
      const facet = interactiveRpcMethods.find((entry) => entry.method === method)!;
      assert.ok(facet);
      if (kind === "task-rework") {
        const fields = generatedTaskActionProtocolDeclarations.find((entry) => entry.id === "rework")!.input.fields;
        assert.deepEqual(
          Object.keys((facet.params.fields.payload as { fields: object }).fields).sort(),
          fields.map((field) => field.field).sort(),
        );
      }
      const payload = {
        taskId: "task-one",
        ...(kind === "task-rework"
          ? {
              takeover: true,
              executionId: "execution-one",
              submissionDigest: `sha256:${"a".repeat(64)}`,
              reason: "Arrange this round.",
            }
          : {}),
      };
      assert.deepEqual(actionForDaemonMethod(method, payload), { kind, ...payload });
      assert.equal(parseDaemonRpcParams(method, { repo: { repoId: "repo-one" }, payload }).ok, true);
      assert.equal(
        parseDaemonRpcParams(method, {
          repo: { repoId: "repo-one" },
          payload: { ...payload, principal: "pretend-owner" },
        }).ok,
        false,
      );
    }
  });

  test("GUI admits task-show metadata and rework outcomes only on their own receipt, preserving transport closure", async () => {
    const { validateDaemonGuiCommandReceipt } = await import(
      "../src/daemon-host/protocol/daemon-protocol-validate-results.ts"
    );
    const receipt = {
      schema: "command-receipt/v2",
      ok: true,
      command: "task-show",
      outcome: "applied",
      opId: "read:task-one",
      revision: 3,
      visibility: "center",
      evidence: "{}",
      proof: { committedRevision: 3, appliedCut: 3, durable: true, canonicalVisible: true, worktreeVisible: null },
    };
    assert.deepEqual(validateDaemonGuiCommandReceipt({ ...receipt, assignmentRevision: 2 }), []);
    assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...receipt, assignmentRevision: -1 }), []);
    assert.notDeepEqual(
      validateDaemonGuiCommandReceipt({ ...receipt, command: "task-start", assignmentRevision: 2 }),
      [],
    );
    for (const outcome of ["applied", "no_changes", "pending", "indeterminate", "op_rejected"]) {
      const continued = { ...receipt, command: "task-rework", continuation: { outcome, code: "original-code" } };
      assert.deepEqual(validateDaemonGuiCommandReceipt(continued), []);
      assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...continued, command: "task-start" }), []);
    }
    for (const continuation of [null, "applied", { outcome: "succeeded" }])
      assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...receipt, command: "task-rework", continuation }), []);
    assert.notDeepEqual(validateDaemonGuiCommandReceipt({ ...receipt, undeclared: true }), []);
  });

  // dec_9C43012EBB2754D7112F618F0D and dec_13B7B846B56BFA192533011B91:
  // aliases expose existing actions without widening their closed transport payload.
  test("agenda archive, incident dismissal and escalation resolution use canonical actions", () => {
    for (const [method, kind, payload] of [
      ["repo.task.archive", "task-archive", { taskIds: ["task-one", "task-two"], reason: "Received" }],
      [
        "repo.agentRuntime.incidentDismiss",
        "runtime-incident-dismiss",
        { dispatchId: "dispatch-one", reason: "Handled" },
      ],
      [
        "repo.task.escalationResolve",
        "task-escalation-resolve",
        { taskId: "task-one", dispatchId: "dispatch-one", answer: "Keep scope" },
      ],
    ] as const) {
      assert.ok(
        interactiveRpcMethods.some((entry) => entry.method === method),
        method,
      );
      assert.deepEqual(actionForDaemonMethod(method, payload), { kind, ...payload });
      assert.equal(parseDaemonRpcParams(method, { repo: { repoId: "repo-one" }, payload }).ok, true);
      for (const bad of [{ ...payload, principal: "pretend-owner" }, {}])
        assert.equal(parseDaemonRpcParams(method, { repo: { repoId: "repo-one" }, payload: bad }).ok, false);
    }
  });
});

describe("task-witness-binding", () => {
  const requirement: FrozenGateRequirement = {
    gateId: "lint",
    appliesTo: "code",
    witness: {
      ...completionSnapshot.completion.sources["research/check"],
      adapterId: "research/check",
      adapterOptions: {},
    },
  };

  function fixture(t: TestContext) {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-witness-binding-"));
    const now = "2026-10-18T00:00:00.000Z";
    t.after(() => removeTempRepository(rootDir));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: rootDir, encoding: "utf8" }).trim();
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
    const commitSha = git("rev-parse", "HEAD");
    let snapshot = lifecycleFixture({ gates: [requirement], complete: false }).snapshot;
    snapshot = {
      ...snapshot,
      executions: snapshot.executions.map((execution) => ({
        ...execution,
        submission: { ...execution.submission!, commitSha },
      })),
    };
    let stale = false,
      fenceCalls = 0;
    const events: TaskEventV1[] = [],
      published: RepoCellBinding[] = [];
    const binding: RepoCellBinding = {
      actor: snapshot.task!.createdBy,
      source: { kind: "node", nodeId: "edge-a" },
      writerEpoch: 7,
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: "/fixture",
        repoId: "workspace-1",
        holderId: "center",
        epoch: 7,
      },
      withWriterEpochFence: <T>(operation: () => T): T => {
        if (stale) throw Object.assign(new Error("stale fixture writer"), { code: "writer_epoch_stale" });
        fenceCalls += 1;
        return operation();
      },
    };
    const cell = {
      rootDir,
      input: { repoId: "workspace-1" },
      now: () => now,
      requiredCellText: (value: unknown) => String(value),
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      operationId: () => `operation-${snapshot.revision + 1}`,
      projectionReady: () => true,
      projection: {
        read: () => ({ snapshot, packagePath: null }),
        list: ({ status }: { status: string }) => ({
          rows: snapshot.task!.status === status ? [{ taskId: snapshot.task!.taskId, snapshot }] : [],
        }),
        getEntity: () => ({ value: { status: { activeRun: { claimFence: 9 } } } }),
        apply: (event: TaskEventV1) => {
          snapshot = reduceTaskEvent(snapshot, event);
        },
      },
      store: {
        readHead: () => ({ revision: snapshot.revision }),
        append: ({ event }: { event: TaskEventV1 }) =>
          binding.withWriterEpochFence!(() => {
            events.push(event);
            return {};
          }),
      },
      publicPublication: () => ({}),
      receiptProof: () => ({}),
      lifecycleReceipt: () => ({ outcome: "applied", opId: "fixture", revision: snapshot.revision }),
      publishGateWitness: (...args: Parameters<RepoCellOperationalContext["publishGateWitness"]>) => {
        published.push(args[4]);
        return { outcome: "applied", opId: "witness", revision: snapshot.revision };
      },
    } as unknown as RepoCellOperationalContext;
    const action = {
      kind: "task-witness-claim",
      taskId: snapshot.task!.taskId,
      executionId: snapshot.executions[0]!.executionId,
      gateId: "lint",
      [centerWitnessAction]: true,
    };
    const sourceBinding: RepoCellBinding = {
      ...binding,
      actor: {
        principal: binding.actor.principal,
        executor: { kind: "agent", id: "completion-source:research/check" },
      },
    };
    return {
      cell,
      binding,
      sourceBinding,
      action,
      events,
      published,
      snapshot: () => snapshot,
      fenceCalls: () => fenceCalls,
      stale: () => {
        stale = true;
      },
    };
  }

  for (const existing of [false, true]) {
    test(`generic gate claims preserve the caller binding for ${existing ? "an existing" : "a new"} claim`, (t) => {
      const f = fixture(t);
      if (existing) runTaskWitnessAction(f.cell, f.action, f.sourceBinding);
      const receipt = runTaskWitnessAction(f.cell, f.action, f.sourceBinding);
      assert.equal(f.events.length, existing ? 1 : 1);
      assert.equal(f.events[0]!.source, f.binding.source);
      assert.equal(f.published.length, 0);
      assert.equal(receipt.outcome, existing ? "no_changes" : "applied");
    });
  }

  test("a rejected writer append cannot record a generic gate claim, and transport cannot claim", (t) => {
    const f = fixture(t);
    f.stale();
    assert.throws(() => runTaskWitnessAction(f.cell, { ...f.action, kind: "task-witness-claim" }, f.sourceBinding), {
      code: "writer_epoch_stale",
    });
    assert.equal(f.events.length, 0);
    assert.equal(f.snapshot().executions[0]!.gateRuns.length, 0);
    assert.equal(f.published.length, 0);
    assert.throws(() => runTaskWitnessAction(f.cell, { ...f.action, [centerWitnessAction]: false }, f.binding), {
      code: "actor_unauthorized",
    });
  });
});
