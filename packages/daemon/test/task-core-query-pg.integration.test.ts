// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { taskLifecycleWritePlan } from "@harness-anything/kernel";
import { taskListPayload } from "@harness-anything/application/internal/queries/task-list-read.ts";
import { taskShowFromProjection } from "@harness-anything/application/internal/queries/task-show-read.ts";
import type { TaskCoreQueryPorts } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { makeTaskEventStore } from "../../storage/src/store/task-event-store.ts";
import { makeTaskProjectionReader } from "../../storage/src/projection/rebuildable-task-projection.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";

const taskId = "task_stateless_core";

test("PostgreSQL list and show stay identical when checkout probes are omitted", async () => {
  const fixture = await pgRuntimeFixture();
  const rootDir = join(fixture.root, "workspace");
  mkdirSync(rootDir, { recursive: true });
  initRepo(rootDir);
  const repoId = "stateless-task-core";
  const storage = {
    backend: "postgres" as const,
    connectionString: fixture.connectionString,
    materialize: false,
    scope: { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 },
  };
  const pgStore = makeTaskEventStore({ repoId, rootDir, storage });
  const reader = makeTaskProjectionReader({ repoId, storage });
  try {
    const edge = { kind: "node", nodeId: "node-edge-a" } as const;
    for (const original of lifecycleFixture({ taskId, executionId: "execution-core" }).events) {
      const event = { ...original, source: edge };
      pgStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    }
    const show = (ports: TaskCoreQueryPorts) =>
      reader.withSession((projection) =>
        taskShowFromProjection(rootDir, projection, taskId, undefined, undefined, "include_done", ports, {}),
      );
    const absent = show({});
    const explicit = show({
      linkedWorktree: () => false,
      taskPlanPresent: () => false,
      readWorktreeSetupSucceeded: () => null,
    });
    assert.deepEqual(absent, explicit);
    assert.equal(absent.outcome, "applied");
    const evidence = JSON.parse(absent.evidence) as { workspace?: { kind?: string; state?: string } };
    if (evidence.workspace?.kind === "worktree") assert.notEqual(evidence.workspace.state, "materialized");
    const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });
    const [listed, listedAgain] = reader.withSession((projection) => {
      const reads = {
        readTaskIndex: projection.readTaskIndex.bind(projection),
        readTaskChildCounts: projection.readTaskChildCounts.bind(projection),
        rootThreshold: 4,
      };
      return [taskListPayload(reads, {}, {}, codedError), taskListPayload(reads, {}, {}, codedError)] as const;
    });
    assert.deepEqual(listed.payload, listedAgain.payload);
    assert.equal(listed.payload.schema, "task-list/v2");
    assert.equal(
      listed.read.rows.some((row) => row.taskId === taskId),
      true,
    );
  } finally {
    reader.close();
    await pgStore.drain();
    await fixture.pool.end();
    await fixture.close();
  }
});
