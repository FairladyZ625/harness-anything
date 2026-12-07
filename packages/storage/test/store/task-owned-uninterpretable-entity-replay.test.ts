// harness-test-tier: contract
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { requireEntityKindContract } from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import {
  applyTransition,
  emptyTaskLifecycleSnapshot,
  normalizeTaskLifecycleCommand,
  reduceTaskEvent,
  type TaskEventV1,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { implementer, lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { interpretEmbeddedReplayProjections } from "../../src/projection/entity-declaration-replay.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { withTempStoreAsync } from "./helpers.ts";

function forwardCompatibleMemoryEventStore(events: readonly PersistedCanonicalEventV1[]) {
  return {
    readHead: () => ({
      revision: events.at(-1)?.workspaceRevision ?? 0,
      eventDigest:
        events.length === 0
          ? null
          : `sha256:${sha256Text(serializePersistedCanonicalEvent(events.at(-1)!, { allowUnknownForwardFields: true }))}`,
    }),
    readBatch: (cursor: string | null, maxItems: number) => {
      const start = cursor === null ? 0 : Number(cursor),
        slice = events.slice(start, start + maxItems);
      return {
        sourceRevision: events.at(-1)?.workspaceRevision ?? 0,
        events: slice,
        cursor: start + slice.length >= events.length ? null : String(start + slice.length),
        done: start + slice.length >= events.length,
        accessedItems: slice.length,
        prefetchContent: () => new Map(),
      };
    },
    readContentBlob: () => null,
  };
}

function buildReviewAndReturnEvents(options: {
  readonly taskId: string;
  readonly executionId: string;
  readonly reviewId: string;
  readonly returnReviewId?: string;
  readonly extraReviewField?: Readonly<Record<string, unknown>>;
  readonly extraExecutionField?: Readonly<Record<string, unknown>>;
}): readonly PersistedCanonicalEventV1[] {
  const base = lifecycleFixture({
    taskId: options.taskId,
    executionId: options.executionId,
    reviewId: options.reviewId,
  }).events.slice(0, 4);

  const submitted = base[2] as Extract<TaskEventV1, { readonly type: "execution_submitted" }>,
    reviewed = base[3] as Extract<TaskEventV1, { readonly type: "review_recorded" }>;

  const mutatedSubmitted = options.extraExecutionField
      ? ({
          ...submitted,
          payload: {
            ...submitted.payload,
            execution: { ...submitted.payload.execution, ...options.extraExecutionField },
          },
        } as unknown as TaskEventV1)
      : submitted,
    mutatedReviewed =
      options.extraReviewField || options.extraExecutionField
        ? ({
            ...reviewed,
            payload: {
              ...reviewed.payload,
              ...(options.extraReviewField
                ? { review: { ...reviewed.payload.review, ...options.extraReviewField } }
                : {}),
              ...(options.extraExecutionField
                ? { execution: { ...reviewed.payload.execution, ...options.extraExecutionField } }
                : {}),
            },
          } as unknown as TaskEventV1)
        : reviewed;

  const prefix: readonly TaskEventV1[] = [base[0]!, base[1]!, mutatedSubmitted, mutatedReviewed];
  let snapshot = emptyTaskLifecycleSnapshot();
  for (const event of prefix) snapshot = reduceTaskEvent(snapshot, event);

  const rework = applyTransition(
    snapshot,
    {
      ...normalizeTaskLifecycleCommand(
        { workspaceId: "workspace-1", actor: implementer, source: "local", expectedRevision: 4 },
        {
          type: "ReworkTask",
          taskId: options.taskId,
          executionId: options.executionId,
          reviewId: options.reviewId,
          reason: "follow up on review findings",
        },
      ),
      eventId: "event-5",
      workspaceRevision: 5,
      occurredAt: "2026-08-11T00:04:00.000Z",
    },
    {
      actorBinding: implementer,
      capability: "task-rework@v1",
      capabilityRef: "cap-rework",
    },
  ).event as Extract<TaskEventV1, { readonly type: "submission_returned" }>;

  const finalReturn: TaskEventV1 =
    options.returnReviewId === undefined
      ? rework
      : {
          ...rework,
          payload: { ...rework.payload, reviewId: options.returnReviewId },
        };

  return [...prefix, finalReturn] as readonly PersistedCanonicalEventV1[];
}

test("uninterpretable embedded review preserves task_id so subsequent submission_returned replays cleanly", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const events = buildReviewAndReturnEvents({
      taskId: "task-future-review",
      executionId: "exec-future-review",
      reviewId: "review-future-1",
      extraReviewField: { futureDecisionChecks: [{ decisionId: "dec_1", verdict: "pass" }] },
    });

    const projection = makeTaskProjection({ rootDir, eventStore: forwardCompatibleMemoryEventStore(events) });
    projection.catchUp();

    const read = projection.read("task-future-review");
    assert.equal(read.snapshot.task?.status, "active");
    assert.equal(read.snapshot.task?.currentNode, "implementation");
    assert.equal(read.snapshot.task?.iteration, 1);
    assert.deepEqual(
      read.snapshot.reviews.map(({ reviewId }) => reviewId),
      ["review-future-1"],
    );
    assert.equal(read.snapshot.executions[0]?.state, "changes_requested");
    projection.close();

    const db = new DatabaseSync(projection.path);
    try {
      const rows = db
        .prepare(
          "SELECT entity_id, task_id, freshness, current_version, value_json FROM entity_projection WHERE entity_kind = 'review' AND entity_id = ?",
        )
        .all("review-future-1") as readonly {
        readonly entity_id: string;
        readonly task_id: string;
        readonly freshness: string;
        readonly current_version: string | number | null;
        readonly value_json: string;
      }[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.task_id, "task-future-review");
      assert.equal(rows[0]!.freshness, "unknown");
      assert.equal(rows[0]!.current_version, null);
      assert.deepEqual(JSON.parse(rows[0]!.value_json).futureDecisionChecks, [
        { decisionId: "dec_1", verdict: "pass" },
      ]);
    } finally {
      db.close();
    }
  });
});

test("uninterpretable embedded execution preserves task_id and updates in place without duplicating rows", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const events = buildReviewAndReturnEvents({
      taskId: "task-future-exec",
      executionId: "exec-future-2",
      reviewId: "review-current-2",
      extraExecutionField: { futureExecutionMetadata: { lane: "canary" } },
    });

    const projection = makeTaskProjection({ rootDir, eventStore: forwardCompatibleMemoryEventStore(events) });
    projection.catchUp();

    const read = projection.read("task-future-exec");
    assert.equal(read.snapshot.task?.status, "active");
    assert.equal(read.snapshot.executions.length, 1);
    assert.equal(read.snapshot.executions[0]?.state, "changes_requested");
    projection.close();

    const db = new DatabaseSync(projection.path);
    try {
      const rows = db
        .prepare(
          "SELECT entity_id, task_id, freshness, current_version, value_json FROM entity_projection WHERE entity_kind = 'execution' AND entity_id = ?",
        )
        .all("exec-future-2") as readonly {
        readonly entity_id: string;
        readonly task_id: string;
        readonly freshness: string;
        readonly current_version: string | number | null;
        readonly value_json: string;
      }[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.task_id, "task-future-exec");
      assert.equal(rows[0]!.freshness, "unknown");
      assert.equal(rows[0]!.current_version, null);
      assert.deepEqual(JSON.parse(rows[0]!.value_json).futureExecutionMetadata, { lane: "canary" });
    } finally {
      db.close();
    }
  });
});

test("negative control: submission_returned with a missing reviewId still fails replay", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const events = buildReviewAndReturnEvents({
      taskId: "task-missing-review",
      executionId: "exec-missing-review",
      reviewId: "review-future-3",
      returnReviewId: "review-does-not-exist",
      extraReviewField: { futureDecisionChecks: [] },
    });

    const projection = makeTaskProjection({ rootDir, eventStore: forwardCompatibleMemoryEventStore(events) });
    try {
      assert.throws(() => projection.catchUp(), /replayed return order is incomplete/);
    } finally {
      projection.close();
    }
  });
});

test("negative control: non-task-owned embedded entity still passes null ownerId when uninterpretable", () => {
  const scheduleContract = requireEntityKindContract("schedule");
  const incompatible: { readonly entityId: string; readonly ownerId: string | null }[] = [];
  const projections = interpretEmbeddedReplayProjections(
    scheduleContract,
    {
      schema: "schedule-event/v1",
      type: "schedule_created",
      opId: "op-schedule-future",
      workspaceRevision: 10,
      taskId: "task-should-not-own-schedule",
      payload: {
        schedule: {
          schema: "schedule/v1",
          scheduleId: "sched-future-1",
          futureScheduleField: true,
        },
      },
    },
    (entityId, _value, ownerId) => {
      incompatible.push({ entityId, ownerId });
    },
  );
  assert.deepEqual(projections, []);
  assert.deepEqual(incompatible, [{ entityId: "sched-future-1", ownerId: null }]);
});
