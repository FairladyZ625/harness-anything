// harness-test-tier: contract
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import type {
  TaskLifecycleSnapshot,
  TaskProjection,
  TaskProjectionQueries,
  TaskRelationProjectionRead,
} from "@harness-anything/kernel";
import type { DaemonTaskSnapshotListResult } from "@harness-anything/application/internal/queries/task-query-types.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { openRepoReadClient } from "../src/daemon-host/repo-read-pool.ts";
import { closeAllRepoReadRuntimes, executeRepoReadRequest } from "../src/daemon-host/repo-read-worker.ts";
import { makeTaskQueryReadModel } from "../src/daemon-host/task-query-read.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  serializeWriterError,
  type RepoWriterRequestV1,
} from "../src/daemon-host/repo-writer-protocol.ts";
import { deliveryRepository } from "./fixtures/task-delivery-repository.ts";

class InProcessReadWorker extends EventEmitter {
  readDispatches = 0;
  private readonly createRuntime: Parameters<typeof executeRepoReadRequest>[1];
  constructor(createRuntime: Parameters<typeof executeRepoReadRequest>[1]) {
    super();
    this.createRuntime = createRuntime;
  }
  ref() {}
  unref() {}
  postMessage(request: RepoWriterRequestV1) {
    const payload = request.payload as { readonly method?: string };
    if (payload.method !== "close" && payload.method !== "closeReader") this.readDispatches += 1;
    void executeRepoReadRequest(request, this.createRuntime)
      .then((value) => {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          requestId: request.requestId,
          outcome: "ok",
          value,
        });
      })
      .catch((error) => {
        this.emit("message", {
          schema: "harness-repo-writer-receipt/v1",
          protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
          requestId: request.requestId,
          outcome: "error",
          error: serializeWriterError(error),
        });
      });
  }
  terminate() {
    this.emit("exit", 0);
    return Promise.resolve(0);
  }
}

function makeListProjectionForSnapshots(
  baseProjection: TaskProjectionQueries,
  snapshots: readonly TaskLifecycleSnapshot[],
): TaskProjection {
  const uniqueSnapshots = snapshots.map((snapshot, index) => {
    const taskId = `task-s3-delivery-${String(index).padStart(2, "0")}`;
    return {
      ...snapshot,
      decisionRelations: [],
      task: snapshot.task ? { ...snapshot.task, taskId, title: `Delivery Task ${index}` } : null,
      executions: snapshot.executions.map((execution, execIndex) => ({
        ...execution,
        taskId,
        executionId: `exec-${index}-${execIndex}`,
      })),
    };
  });
  const byTaskId = new Map(uniqueSnapshots.map((snapshot) => [snapshot.task!.taskId, snapshot] as const));
  const emptyRelations = (status: "ready" = "ready"): TaskRelationProjectionRead => ({
    status,
    watermark: 1,
    sourceRevision: 1,
    rows: [],
    page: null,
  });
  return {
    getEntity: baseProjection.getEntity,
    readPresetSnapshot: baseProjection.readPresetSnapshot,
    read: (taskId: string) => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      packagePath: `tasks/${taskId}`,
      snapshot: byTaskId.get(taskId)!,
    }),
    readTaskIndex: () => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: uniqueSnapshots.map((snapshot) => ({
        taskId: snapshot.task!.taskId,
        supersededBy: null,
        title: snapshot.task!.title,
        status: snapshot.task!.status,
        pinned: snapshot.task!.pinned,
        parentTaskId: snapshot.task!.metadata?.parentTaskId ?? null,
        workKind: snapshot.task!.metadata?.workKind ?? null,
        riskTier: snapshot.task!.metadata?.riskTier ?? null,
        urgency: snapshot.task!.metadata?.urgency ?? null,
        taskClass: snapshot.task!.taskClass,
        packageDisposition: snapshot.task!.packageDisposition ?? "active",
        packagePath: `tasks/${snapshot.task!.taskId}`,
        updatedAt: "2026-12-03T00:00:00.000Z",
      })),
      page: null,
      warnings: [],
    }),
    list: () => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: uniqueSnapshots.map((snapshot) => ({
        taskId: snapshot.task!.taskId,
        packagePath: `tasks/${snapshot.task!.taskId}`,
        generation: "v1" as const,
        workspaceRevision: 1,
        createdAt: "2026-12-01T00:00:00.000Z",
        completedAt: null,
        updatedAt: "2026-12-03T00:00:00.000Z",
        snapshot,
      })),
      page: null,
      warnings: [],
    }),
    readTaskDependencyClosure: () => emptyRelations(),
    readTaskRelationsByTargets: () => emptyRelations(),
    readTaskRelationsBySources: () => emptyRelations(),
    readTaskStatuses: (taskIds?: readonly string[]) => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      rows: (taskIds ?? [...byTaskId.keys()]).map((taskId) => ({
        taskId,
        status: byTaskId.get(taskId)?.task?.status ?? null,
      })),
    }),
    readDecisions: () => ({
      status: "ready" as const,
      watermark: 1,
      sourceRevision: 1,
      decisions: [],
    }),
    listPinnedEntities: () => [],
  } as unknown as TaskProjection;
}

test("repo.tasks.list executes SQLite read worker exactly once across all Git delivery shapes and matches synchronous closeoutReadiness", async (t) => {
  const { root, projection: baseProjection, snapshots } = deliveryRepository(t, 4);
  const projection = makeListProjectionForSnapshots(baseProjection, snapshots);

  // Reference synchronous ground truth (outside DB read worker)
  const expected = makeTaskQueryReadModel({
    rootDir: root,
    projection,
    readPinnedEntities: projection.listPinnedEntities,
    judgments: repoCellTaskQueryJudgmentsFor(projection),
  }).guiTasks({});

  let worker!: InProcessReadWorker;
  const factory = () => {
    worker = new InProcessReadWorker(
      () =>
        ({
          read: () =>
            makeTaskQueryReadModel({
              rootDir: root,
              projection,
              readPinnedEntities: projection.listPinnedEntities,
              judgments: repoCellTaskQueryJudgmentsFor(projection),
            }).guiTasks({}),
          close: async () => {},
        }) as never,
    );
    queueMicrotask(() =>
      worker.emit("message", {
        schema: "harness-repo-writer-status/v1",
        protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
        kind: "attach-progress",
        progress: { phase: "ready", applied: null, total: null, watermark: null },
      }),
    );
    return worker as unknown as Worker;
  };

  const client = openRepoReadClient(
    {
      repoId: "s3-single-pass-delivery" as never,
      rootDir: root as never,
      ownerId: "test",
    },
    factory,
  );
  try {
    const actual = await client.request<DaemonTaskSnapshotListResult>("read", ["repo.tasks.list", {}]);
    assert.equal(
      worker.readDispatches,
      1,
      "repo.tasks.list with 11 submitted/delivered tasks must execute the DB read worker at most 1 time (zero MissingGitFactsError reruns)",
    );
    assert.deepEqual(expected.invalidRows, []);
    assert.deepEqual(actual.invalidRows, []);
    assert.equal(actual.rows.length, expected.rows.length);
    assert.equal(actual.rows.length, 11);
    assert.deepEqual(
      actual.rows.map((row) => ({
        taskId: row.taskId,
        closeoutAssessment: row.closeoutAssessment,
        deliveryStage: row.deliveryStage,
        board: row.board,
        visibility: row.visibility,
        capabilities: row.capabilities,
        phase: row.phase,
        risk: row.risk,
      })),
      expected.rows.map((row) => ({
        taskId: row.taskId,
        closeoutAssessment: row.closeoutAssessment,
        deliveryStage: row.deliveryStage,
        board: row.board,
        visibility: row.visibility,
        capabilities: row.capabilities,
        phase: row.phase,
        risk: row.risk,
      })),
    );
  } finally {
    await client.close();
    worker?.emit("exit", 0);
    await closeAllRepoReadRuntimes();
  }
});
