// Consolidated test case bodies from packages/storage/test/store/task-query-projection.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { TASK_INDEX_TABLES_SQL } from "../../src/projection/projection-tables.ts";
import {
  createFactProjectionTables,
  type FactProjectionRow,
  readFactAnchorRows,
  searchFactRowsPage,
} from "../../src/projection/fact-event-projection.ts";
import {
  deriveRelationId,
  type EntityRelationRecord,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { createRelationGraphProjectionTables } from "../../src/projection/relation-graph-projection.ts";
import {
  createTaskRelationProjectionTable,
  readTaskRelationNeighborhoodRows,
  readTaskRelationPage,
  type TaskRelationQuery,
} from "../../src/projection/task-query-projection.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import {
  type CanonicalEventV1,
  type DocEventV1,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { TaskV2 } from "@harness-anything/kernel/internal/domain/task.ts";
import { OPAQUE_TEXTUAL_POLICY_ID } from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  compileScheduleDefinitionEvent,
  compileScheduleDeletedEvent,
  compileScheduleRunEvent,
} from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { compileEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { createScheduleV1, type ScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import { type CanonicalWriteBundle, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { compileSettingsChangedEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import {
  readSettingsFacet,
  repositorySettings,
  type SettingsV1,
  writeRepositorySettingsFacet,
} from "@harness-anything/kernel/internal/domain/settings.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createTaskQueryProjectionCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  let case18!: Wave15CaseFn;
  let meta0!: string;

  const actor = { principal: { personId: "person-query" }, executor: null } as const;

  /** In-memory canonical event stream: the same port shape the git-backed store exposes, so the
   * projection's real cold catch-up (batching, prefetch, drain) runs against synthetic events. */
  function memoryEventStore(events: readonly CanonicalEventV1[], content = new Map<string, Uint8Array>()) {
    return {
      readHead: () =>
        events.length === 0
          ? null
          : {
              revision: events.length,
              eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(events.at(-1)!))}`,
            },
      readBatch: (cursor: string | null, maxItems: number) => {
        const start = cursor === null ? 0 : Number(cursor),
          slice = events.slice(start, start + maxItems);
        return {
          sourceRevision: events.length,
          events: slice,
          cursor: start + slice.length >= events.length ? null : String(start + slice.length),
          done: start + slice.length >= events.length,
          accessedItems: slice.length,
          prefetchContent: () => new Map(content),
        };
      },
      readContentBlob: (sha256: string) => content.get(sha256) ?? null,
    };
  }

  interface Fixture {
    readonly events: readonly TaskEventV1[];
    readonly tasks: readonly TaskV2[];
  }

  /** 6 tasks across statuses and update times; task 2 and 4 own depends-on relations. */
  function taskFixture(): Fixture {
    const events: TaskEventV1[] = [];
    let revision = 0;
    const statuses = ["planned", "active", "active", "blocked", "done", "planned"] as const;
    const tasks: TaskV2[] = [];
    for (let index = 0; index < statuses.length; index += 1) {
      const taskId = `task_query_${String(index).padStart(2, "0")}`,
        base: TaskV2 = {
          schema: "task/v2",
          taskId,
          title: `Query ${index}`,
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          pinned: false,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: null,
        };
      revision += 1;
      events.push(envelope(base, revision, `task_created`, { task: base }, `2026-08-1${index}T00:00:00.000Z`));
      if (statuses[index] !== "planned") {
        revision += 1;
        const transitioned = { ...base, status: statuses[index] };
        events.push(
          envelope(
            base,
            revision,
            "task_transitioned",
            {
              task: transitioned,
              mutation: { command: "transition" as const, reason: "fixture status", fields: ["status"] },
              documentClaims: [],
            },
            `2026-08-2${index}T00:00:00.000Z`,
          ),
        );
        tasks.push(transitioned);
      } else tasks.push(base);
    }
    for (const [source, target] of [
      ["task_query_02", "task_query_03"],
      ["task_query_04", "task_query_05"],
    ] as const) {
      const owner = tasks.find((task) => task.taskId === source)!,
        basis = {
          source: `task/${source}`,
          target: `task/${target}`,
          type: "depends-on" as const,
          direction: "directed" as const,
        },
        relation: EntityRelationRecord = {
          relation_id: deriveRelationId(basis),
          ...basis,
          strength: "strong",
          origin: "declared",
          rationale: "fixture dependency",
          state: "active",
        },
        related = { ...owner, relations: [...(owner.relations ?? []), relation] };
      revision += 1;
      events.push(
        envelope(
          owner,
          revision,
          "task_relation_added",
          {
            task: related,
            mutation: { command: "relate" as const, reason: relation.rationale, fields: [relation.relation_id] },
            documentClaims: [],
          },
          "2026-08-25T00:00:00.000Z",
        ),
      );
      tasks[tasks.indexOf(owner)] = related;
    }
    return { events, tasks };
  }

  function envelope(
    task: TaskV2,
    revision: number,
    type: TaskEventV1["type"],
    payload: Record<string, unknown>,
    occurredAt: string,
  ): TaskEventV1 {
    return {
      schema: "task-event/v1",
      eventId: `event-${revision}`,
      workspaceRevision: revision,
      opId: `op-${type}-${revision}`,
      taskId: task.taskId,
      type,
      actor,
      source: "local",
      occurredAt,
      payload: payload as never,
    } as TaskEventV1;
  }

  case0 = async () => {
    const fixture = taskFixture();
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      projection.catchUp();
      const full = projection.list();
      assert.equal(full.rows.length, 6);
      assert.equal(full.page, undefined);
      const index = projection.readTaskIndex();
      assert.equal(index.schema, "task-index-projection/v1");
      assert.deepEqual(
        index.rows.map(({ taskId, title, status, parentTaskId, pinned }) => ({
          taskId,
          title,
          status,
          parentTaskId,
          pinned,
        })),
        full.rows.map(({ taskId, snapshot }) => ({
          taskId,
          title: snapshot.task!.title,
          status: snapshot.task!.status,
          parentTaskId: snapshot.task!.metadata?.parentTaskId ?? null,
          pinned: snapshot.task!.pinned,
        })),
      );
      // First page of 2, then follow cursors to exhaustion.
      let page = projection.list({ limit: 2 }),
        rows = [...page.rows];
      while (page.page?.nextCursor) {
        page = projection.list({ limit: 2, cursor: page.page.nextCursor });
        rows = [...rows, ...page.rows];
      }
      assert.equal(page.page?.nextCursor, null);
      assert.deepEqual(
        rows.map(({ taskId, snapshot, updatedAt }) => ({ taskId, status: snapshot.task?.status, updatedAt })),
        full.rows.map(({ taskId, snapshot, updatedAt }) => ({ taskId, status: snapshot.task?.status, updatedAt })),
      );
      assert.deepEqual(
        JSON.stringify(rows),
        JSON.stringify(full.rows),
        "paged rows must serialize identically to the unparameterized rows",
      );
      // Status filter equals the post-filter over the full read.
      for (const status of ["planned", "active", "blocked", "done"] as const) {
        assert.deepEqual(
          projection.list({ status }).rows.map((row) => row.taskId),
          full.rows.filter((row) => row.snapshot.task?.status === status).map((row) => row.taskId),
        );
      }
      // Time windows filter on the update timestamp with inclusive bounds.
      assert.deepEqual(
        projection.list({ updatedAfter: "2026-08-20T00:00:00.000Z" }).rows.map((row) => row.taskId),
        full.rows.filter((row) => row.updatedAt >= "2026-08-20T00:00:00.000Z").map((row) => row.taskId),
      );
      assert.deepEqual(
        projection
          .list({ updatedAfter: "2026-08-14T00:00:00.000Z", updatedBefore: "2026-08-20T00:00:00.000Z" })
          .rows.map((row) => row.taskId),
        full.rows
          .filter((row) => row.updatedAt >= "2026-08-14T00:00:00.000Z" && row.updatedAt <= "2026-08-20T00:00:00.000Z")
          .map((row) => row.taskId),
      );
      // Revision deltas use a strict boundary over the monotonic projected revision.
      assert.deepEqual(
        projection.list({ changedAfterRevision: 7 }).rows.map((row) => row.taskId),
        full.rows.filter((row) => row.workspaceRevision > 7).map((row) => row.taskId),
      );
      assert.deepEqual(projection.list({ changedAfterRevision: full.watermark }).rows, []);
      assert.deepEqual(
        projection.list({ status: "active", limit: 1 }).rows.map((row) => row.taskId),
        ["task_query_01"],
      );
    });
  };

  case1 = async () => {
    const taskId = "task_query_legacy_dispatch",
      task: TaskV2 = {
        schema: "task/v2",
        taskId,
        title: "Legacy dispatch replay",
        taskClass: "standard",
        status: "planned",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "implementation",
        iteration: 0,
        pinned: false,
        createdBy: actor,
        completionGateIds: [],
        presetSnapshotDigest: null,
      },
      created = envelope(task, 1, "task_created", { task }, "2026-10-29T00:00:00.000Z"),
      dispatchBody = JSON.stringify({ dispatchId: "dispatch-legacy", parentRuntimeSessionId: "runtime-parent" }),
      dispatchDigest = sha256Text(dispatchBody),
      dispatchWrite: DocEventV1 = {
        schema: "doc-event/v1",
        eventId: "event-legacy-dispatch-write",
        workspaceRevision: 2,
        opId: "op-legacy-dispatch-write",
        type: "documents_written",
        actor,
        source: "local",
        occurredAt: "2026-10-29T00:00:01.000Z",
        payload: {
          executionId: null,
          baseLedgerSha: { repoId: "projection-fixture", revision: 1, headDigest: `sha256:${"a".repeat(64)}` },
          changes: [
            {
              path: `tasks/${taskId}-legacy-dispatch/artifacts/dispatches/dispatch-legacy.json`,
              baseBlobSha256: null,
              candidate: {
                sha256: dispatchDigest,
                size: Buffer.byteLength(dispatchBody),
                mediaType: "application/json",
              },
              policyId: OPAQUE_TEXTUAL_POLICY_ID,
              regionProofs: [],
            },
          ],
        },
      },
      completedTask = { ...task, status: "done" } as TaskV2,
      completed = envelope(
        completedTask,
        3,
        "task_completed",
        {
          task: completedTask,
          siblingResolution: {
            sourceTaskId: "task_source",
            rationale: "The sibling task completed this work.",
            factRef: "fact/F-6A41C67E",
          },
          documentClaims: [],
        },
        "2026-10-29T00:00:02.000Z",
      ),
      events = [created, dispatchWrite, completed] as unknown as readonly CanonicalEventV1[];
    assert.equal(dispatchWrite.payload.changes[0]?.candidate?.mediaType, "application/json");
    assert.equal(dispatchBody.includes("parentRuntimeSessionId"), true);

    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({
        rootDir,
        eventStore: memoryEventStore(events, new Map([[dispatchDigest, Buffer.from(dispatchBody)]])),
      });
      try {
        const rebuilt = projection.rebuild(),
          taskList = projection.list();
        assert.equal(rebuilt.watermark, 3);
        assert.equal(taskList.rows.find((row) => row.taskId === taskId)?.snapshot.task?.status, "done");
        assert.equal(
          projection.readDocument(`tasks/${taskId}-legacy-dispatch/artifacts/dispatches/dispatch-legacy.json`).document
            ?.body,
          dispatchBody,
        );
      } finally {
        projection.close();
      }
    });
  };

  case2 = async () => {
    const events = taskFixture().events.slice(0, 3);
    await withTempStoreAsync(async (rootDir) => {
      const progress: Array<{ readonly applied: number; readonly total: number; readonly watermark: number }> = [],
        projection = makeTaskProjection({
          rootDir,
          eventStore: memoryEventStore(events),
          catchUpLimit: 1,
          onProgress: (round) => progress.push({ ...round, total: round.total ?? -1 }),
        });
      projection.catchUp();
      assert.deepEqual(progress, [
        { applied: 1, total: 3, watermark: 1 },
        { applied: 2, total: 3, watermark: 2 },
        { applied: 3, total: 3, watermark: 3 },
      ]);
      projection.close();

      const quiet = makeTaskProjection({
        rootDir,
        projectionPath: path.join(rootDir, ".harness/cache/task-quiet.sqlite"),
        eventStore: memoryEventStore(events),
        catchUpLimit: 1,
      });
      assert.equal(quiet.catchUp().watermark, 3);
      quiet.close();
    });
  };

  case3 = async () => {
    const event = taskFixture().events[0]!;
    await withTempStoreAsync(async (rootDir) => {
      let reads = 0;
      const progress: number[] = [],
        projection = makeTaskProjection({
          rootDir,
          eventStore: {
            readHead: () => ({
              revision: 1,
              eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}`,
            }),
            readBatch: () => {
              reads += 1;
              if (reads === 4) throw new Error("stop stalled catch-up fixture");
              return {
                sourceRevision: 1,
                events: [],
                cursor: String(reads),
                done: false,
                accessedItems: 1,
                prefetchContent: () => new Map<string, Uint8Array | null>(),
              };
            },
            readContentBlob: () => null,
          },
          onProgress: ({ watermark }) => progress.push(watermark),
        });
      assert.throws(() => projection.catchUp(), /stop stalled catch-up fixture/u);
      assert.equal(reads, 4);
      assert.deepEqual(progress, []);
      projection.close();
    });
  };

  case4 = async () => {
    const fixture = taskFixture(),
      historical = fixture.events.slice(0, -1),
      newEvent = fixture.events.at(-1)!;
    let sourceEvents = historical,
      accessedItems = 0;
    const cursors: string[] = [];
    const eventStore = {
      readHead: () =>
        sourceEvents.length === 0
          ? null
          : {
              revision: sourceEvents.length,
              eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(sourceEvents.at(-1)!))}`,
            },
      readBatch: (cursor: string | null, maxItems: number) => {
        const start = cursor === null ? 0 : Number(cursor),
          slice = sourceEvents.slice(start, start + maxItems);
        cursors.push(cursor ?? "null");
        accessedItems += slice.length;
        return {
          sourceRevision: sourceEvents.length,
          events: slice,
          cursor: start + slice.length >= sourceEvents.length ? null : String(start + slice.length),
          done: start + slice.length >= sourceEvents.length,
          accessedItems: slice.length,
          prefetchContent: () => new Map<string, Uint8Array | null>(),
        };
      },
      readContentBlob: () => null,
    };
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore });
      for (const event of historical) projection.apply(event, taskLifecycleWritePlan(event));
      sourceEvents = fixture.events;
      projection.catchUp();
      assert.equal(projection.readCut().watermark, fixture.events.length);
      assert.equal(accessedItems, 1);
      assert.deepEqual(cursors, [String(historical.length)]);
      assert.equal(newEvent.workspaceRevision, fixture.events.length);
      projection.close();
    });
  };

  case5 = async () => {
    const fixture = taskFixture(),
      eventStore = {
        readHead: () => ({
          revision: fixture.events.length,
          eventDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(fixture.events.at(-1)!))}`,
        }),
        readBatch: (cursor: string | null, maxItems: number) => {
          const start = Number(cursor ?? 0),
            events = fixture.events.slice(start, start + maxItems);
          return {
            sourceRevision: fixture.events.length,
            events,
            cursor: String(start + events.length),
            done: start + events.length >= fixture.events.length,
            accessedItems: events.length,
            prefetchContent: () => new Map<string, Uint8Array | null>(),
          };
        },
        readContentBlob: () => null,
      };
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore, catchUpLimit: 1 });
      let yielded = false;
      const turn = new Promise<void>((resolve) =>
        setImmediate(() => {
          yielded = true;
          resolve();
        }),
      );
      await projection.catchUpAsync!();
      assert.equal(yielded, true);
      await turn;
      projection.close();
    });
  };

  case6 = async () => {
    const fixture = taskFixture();
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) }),
        requested = [
          ...fixture.tasks.map(({ taskId }) => taskId),
          ...Array.from({ length: 494 }, (_, index) => `task_missing_${String(index).padStart(3, "0")}`),
        ];
      projection.catchUp();
      const batch = projection.readTaskRuntimeBatch({ taskIds: requested });
      assert.equal(batch.status, "ready");
      assert.equal(batch.taskIds.length, 500);
      assert.deepEqual(
        batch.rows.map(({ taskId }) => taskId),
        fixture.tasks.map(({ taskId }) => taskId).sort(),
      );
      assert.equal(batch.page.nextCursor, null);
      const first = projection.readTaskRuntimeBatch({ taskIds: requested.slice(0, 4), limit: 2 }),
        second = projection.readTaskRuntimeBatch({
          taskIds: requested.slice(0, 4),
          limit: 2,
          cursor: first.page.nextCursor!,
        });
      assert.deepEqual([...first.taskIds, ...second.taskIds], requested.slice(0, 4).sort());
      assert.equal(second.page.nextCursor, null);
      assert.throws(() => projection.readTaskRuntimeBatch({ taskIds: [...requested, "task_over_limit"] }), /1\.\.500/u);
    });
  };

  case7 = async () => {
    const fixture = taskFixture();
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      projection.catchUp();
      // The stored snapshot no longer hosts legacy task.relations (normalized via
      // currentTaskForWrite), so the expectation derives from the event payloads —
      // the same replay input the Relation projection consumes.
      const expected = fixture.events
        .filter((event) => event.type === "task_relation_added")
        .flatMap((event) => {
          const task = event.payload.task as (typeof fixture.tasks)[number] & {
            readonly relations?: readonly EntityRelationRecord[];
          };
          return (task.relations ?? []).map((relation, recordIndex) => {
            const targetTaskId = relation.target.slice("task/".length),
              targetVersion = Math.max(
                ...fixture.events
                  .filter((candidate) => candidate.taskId === targetTaskId)
                  .map(({ workspaceRevision }) => workspaceRevision),
              );
            return {
              relationId: relation.relation_id,
              workspaceRevision: event.workspaceRevision,
              sourceRef: relation.source,
              targetRef: relation.target,
              relationType: relation.type,
              direction: relation.direction,
              strength: relation.strength,
              origin: relation.origin,
              state: relation.state,
              targetObservedVersion: targetVersion,
              currentTargetVersion: targetVersion,
              freshness: "current" as const,
              rationale: relation.rationale,
              ownerRef: `task/${task.taskId}`,
              sourcePath: `event:${event.opId}`,
              recordIndex,
            };
          });
        });
      const projected = projection.readTaskRelations();
      assert.equal(projected.status, "ready");
      assert.deepEqual(
        [...projected.rows].sort((left, right) => left.relationId.localeCompare(right.relationId)),
        expected.sort((left, right) => left.relationId.localeCompare(right.relationId)),
      );
      // Narrow pages over the event-backed edges concatenate to the same set, ordered by relation id.
      let page = projection.readRelationQuery({ limit: 1 }),
        rows = [...page.rows];
      while (page.page?.nextCursor) {
        page = projection.readRelationQuery({ limit: 1, cursor: page.page.nextCursor });
        rows = [...rows, ...page.rows];
      }
      assert.deepEqual(rows, projected.rows);
      // Freshness is computed per row from entity witnesses, so that path pages in memory after
      // filtering and must not bind a LIMIT value the SQL does not carry (ERR_SQLITE_ERROR otherwise).
      let freshPage = projection.readRelationQuery({ freshness: "current", limit: 1 }),
        freshRows = [...freshPage.rows];
      assert.equal(freshPage.page?.limit, 1);
      while (freshPage.page?.nextCursor) {
        freshPage = projection.readRelationQuery({
          freshness: "current",
          limit: 1,
          cursor: freshPage.page.nextCursor,
        });
        freshRows = [...freshRows, ...freshPage.rows];
      }
      assert.deepEqual(freshRows, projected.rows);
      assert.deepEqual(projection.readRelationQuery({ freshness: "orphaned", limit: 1 }).rows, []);
      // Entity/type filters narrow against the indexed columns.
      assert.deepEqual(
        projection.readRelationQuery({ entity: "task/task_query_03" }).rows.map((row) => row.relationId),
        projected.rows
          .filter((row) => row.sourceRef === "task/task_query_03" || row.targetRef === "task/task_query_03")
          .map((row) => row.relationId),
      );
      assert.deepEqual(
        projection.readRelationQuery({ relationType: "depends-on", state: "active" }).rows,
        projected.rows,
      );
      const neighborhood = projection.readTaskRelationNeighborhood({
        seed: "task/task_query_03",
        direction: "incoming",
        relationTypes: ["depends-on"],
        maxDepth: 1,
        maxNodes: 2,
        state: "active",
      });
      assert.deepEqual(
        neighborhood.rows.map(({ sourceRef, targetRef }) => [sourceRef, targetRef]),
        [["task/task_query_02", "task/task_query_03"]],
      );
      assert.deepEqual(
        { status: neighborhood.status, watermark: neighborhood.watermark, sourceRevision: neighborhood.sourceRevision },
        { status: projected.status, watermark: projected.watermark, sourceRevision: projected.sourceRevision },
      );
      assert.throws(
        () =>
          projection.readTaskRelationNeighborhood({
            seed: "task/task_query_03",
            direction: "incoming",
            relationTypes: ["depends-on"],
            maxDepth: 1,
            maxNodes: 1,
            state: "active",
          }),
        /relation neighborhood node budget 1 exceeded/u,
      );
      assert.throws(
        () =>
          projection.readTaskRelationNeighborhood({
            seed: "task/task_query_03",
            direction: "incoming",
            relationTypes: [],
            maxDepth: 1,
            maxNodes: 2,
          }),
        /relation neighborhood types requires at least one ref/u,
      );
      assert.deepEqual(projection.readRelationQuery({ updatedAfter: "2026-08-26T00:00:00.000Z" }).rows, []);
    });
  };

  case8 = async () => {
    const fixture = taskFixture();
    await withTempStoreAsync(async (rootDir) => {
      const projection = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      projection.catchUp();
      const center = projection.readRelationQuery();
      assert.ok(center.rows.length > 0, "fixture must project at least one relation edge");
      // An edge replica materializes the relation tables without the event log beside them.
      const replica = new DatabaseSync(":memory:");
      try {
        createRelationGraphProjectionTables(replica);
        createTaskRelationProjectionTable(replica);
        // Relation freshness is a stored column computed by the center, so the replica copies it
        // with each edge and never recomputes it; task_snapshot rides along as the replica's core table.
        replica.exec(TASK_INDEX_TABLES_SQL);
        replica.exec(`ATTACH '${projection.path.replace(/'/gu, "''")}' AS centerdb`);
        replica.exec(
          "INSERT INTO relation_edge(relation_id, source_ref, target_ref, relation_type, state, target_observed_version, owner_ref, workspace_revision, updated_at, row_json, freshness, current_target_version) " +
            "SELECT relation_id, source_ref, target_ref, relation_type, state, target_observed_version, owner_ref, workspace_revision, updated_at, row_json, freshness, current_target_version FROM centerdb.relation_edge",
        );
        replica.exec(
          "INSERT INTO task_relation SELECT relation_id, task_id, source_ref, target_ref, relation_type, direction, strength, origin, state, rationale, owner_ref, source_path, record_index, workspace_revision, updated_at FROM centerdb.task_relation",
        );
        replica.exec(
          "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) " +
            "SELECT task_id, workspace_revision, snapshot_json, status, updated_at FROM centerdb.task_snapshot",
        );
        const page = readTaskRelationPage(replica, {});
        assert.deepEqual(page.rows, center.rows);
        // updated_at drives the updatedAfter/Before filters; it must resolve identically with no
        // event log beside the tables, which is the edge replica's standing condition.
        const updatedAfter = "2026-01-01T00:00:00.000Z";
        assert.deepEqual(
          readTaskRelationPage(replica, { updatedAfter }).rows,
          projection.readRelationQuery({ updatedAfter }).rows,
        );
        assert.ok(
          readTaskRelationPage(replica, { updatedAfter }).rows.length > 0,
          "fixture relations must be newer than the filter to prove the column carries real timestamps",
        );
      } finally {
        replica.close();
      }
      projection.close();
    });
  };

  case9 = () => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      createTaskRelationProjectionTable(db);
      const insert = db.prepare(
        "INSERT INTO relation_edge(relation_id, source_ref, target_ref, relation_type, state, owner_ref, row_json, workspace_revision, updated_at, freshness, current_target_version) VALUES (?, ?, ?, 'relates', 'active', ?, ?, 1, '2026-10-06T00:00:00.000Z', 'current', NULL)",
      );
      for (const [id, source, target] of [
        ["rel-own", "decision/dec_focus", "task/t1"],
        ["rel-claim", "decision/dec_focus/CH1", "fact/F-1"],
        ["rel-incoming-claim", "task/t2", "decision/dec_focus/C2"],
        ["rel-sibling", "decision/dec_other/CH1", "fact/F-2"],
        ["rel-foreign", "task/t3", "fact/F-3"],
      ])
        insert.run(
          id,
          source,
          target,
          source.startsWith("decision/") ? source.split("/").slice(0, 2).join("/") : source,
          JSON.stringify({
            direction: "directed",
            strength: "strong",
            origin: "declared",
            rationale: "fixture",
            sourcePath: "fixture",
            recordIndex: 0,
          }),
        );
      const ids = (query: TaskRelationQuery) => readTaskRelationPage(db, query).rows.map((row) => row.relationId);
      assert.deepEqual(ids({ entity: "decision/dec_focus" }), ["rel-claim", "rel-incoming-claim", "rel-own"]);
      // Pagination still terminates: one row per page and the last page's cursor is consumed.
      const first = readTaskRelationPage(db, { entity: "decision/dec_focus", limit: 2 });
      assert.equal(first.page?.nextCursor === null, false);
      const second = readTaskRelationPage(db, {
        entity: "decision/dec_focus",
        limit: 2,
        cursor: first.page!.nextCursor!,
      });
      assert.deepEqual(
        second.rows.map((row) => row.relationId),
        ["rel-own"],
      );
      assert.equal(second.page?.nextCursor, null);
    } finally {
      db.close();
    }
  };

  case10 = () => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      const insert = db.prepare(
        "INSERT INTO relation_edge(relation_id, source_ref, target_ref, relation_type, state, owner_ref, row_json, workspace_revision, updated_at, freshness) VALUES (?, ?, ?, 'depends-on', 'active', ?, ?, 1, '2026-10-06T00:00:00.000Z', 'current')",
      );
      for (const [id, source, target] of [
        ["rel-a", "task/a", "task/b"],
        ["rel-b", "task/b", "task/c"],
      ])
        insert.run(
          id,
          source,
          target,
          source,
          JSON.stringify({
            direction: "directed",
            strength: "strong",
            origin: "declared",
            rationale: "fixture",
            sourcePath: "fixture",
            recordIndex: 0,
          }),
        );
      assert.throws(
        () =>
          readTaskRelationNeighborhoodRows(db, {
            seed: "task/a",
            direction: "outgoing",
            relationTypes: ["depends-on"],
            maxDepth: 1,
            maxNodes: 10,
            state: "active",
          }),
        /relation neighborhood depth limit 1 exceeded/u,
      );
    } finally {
      db.close();
    }
  };

  case11 = async () => {
    const fixture = taskFixture();
    await withTempStoreAsync(async (rootDir) => {
      const first = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      first.catchUp();
      const bytes = JSON.stringify(first.list());
      first.close();
      const reopened = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      assert.equal(JSON.stringify(reopened.list()), bytes);
      reopened.close();
      const rebuilt = makeTaskProjection({ rootDir, eventStore: memoryEventStore(fixture.events) });
      rebuilt.rebuild();
      assert.equal(JSON.stringify(rebuilt.list()), bytes);
      assert.equal(JSON.stringify(rebuilt.readTaskRelations().rows), JSON.stringify(first.readTaskRelations().rows));
    });
  };

  case12 = () => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      createFactProjectionTables(db);
      db.exec(
        "CREATE TABLE document (path TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, value_json TEXT NOT NULL)",
      );
      const insertFact = db.prepare(
        "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare("INSERT INTO fact_fts(fact_id, statement, evidence_source) VALUES (?, ?, ?)");
      db.exec("BEGIN");
      for (let index = 0; index < 40; index += 1) {
        const taskId = `task-${index % 4}`,
          factId = `F-${String(index).padStart(8, "0")}`,
          ref = `fact/${factId}`;
        const row: Omit<FactProjectionRow, "state"> = {
          schema: "fact-row/v1",
          ref,
          taskId,
          factId,
          statement: `fixture observation ${index}`,
          evidenceSource: "query fixture",
          observedAt: `2026-08-${String(10 + (index % 6)).padStart(2, "0")}T00:00:00.000Z`,
          confidence: index % 2 === 0 ? "high" : "low",
          memoryClass: "semantic",
          memoryTags: [],
          provenance: [{ runtime: "human", sessionId: "query", boundAt: "2026-08-10T00:00:00.000Z" }],
          actor: { principal: { personId: "query" }, executor: null },
          source: "local",
          occurredAt: "2026-08-10T00:00:00.000Z",
          workspaceRevision: index + 1,
        };
        insertFact.run(
          taskId,
          factId,
          ref,
          row.statement,
          row.evidenceSource,
          row.observedAt,
          row.confidence,
          row.memoryClass,
          `op-${index}`,
          index + 1,
          JSON.stringify(row),
        );
        insertFts.run(factId, row.statement, row.evidenceSource);
      }
      // fact/1 supersedes fact/0: the liveness computation must still see it through the narrowed fetch.
      db.prepare("INSERT INTO relation_edge VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'current', NULL)").run(
        "rel_sup_0",
        "fact/F-00000001",
        "fact/F-00000000",
        "supersedes-fact",
        "active",
        "fact/F-00000001",
        41,
        "2026-08-10T00:00:00.000Z",
        JSON.stringify({
          relationId: "rel_sup_0",
          sourceRef: "fact/F-00000001",
          targetRef: "fact/F-00000000",
          relationType: "supersedes-fact",
          direction: "directed",
          strength: "strong",
          origin: "declared",
          state: "active",
          rationale: "fixture",
          ownerRef: "fact/F-00000001",
          sourcePath: "event:op-41",
          recordIndex: 0,
        }),
      );
      db.exec("COMMIT");
      const full = searchFactRowsPage(db, {}).rows;
      assert.equal(full.length, 40);
      assert.equal(full.find((row) => row.ref === "fact/F-00000000")?.state, "superseded_fact");
      let page = searchFactRowsPage(db, { limit: 7 }),
        rows = [...page.rows!];
      while (page.page?.nextCursor) {
        page = searchFactRowsPage(db, { limit: 7, cursor: page.page!.nextCursor });
        rows = [...rows, ...page.rows!];
      }
      assert.deepEqual(rows, full, "paged fact search must concatenate to the full ordered result");
      assert.deepEqual(
        searchFactRowsPage(db, { observedAfter: "2026-08-13T00:00:00.000Z" }).rows,
        full.filter((row) => row.observedAt >= "2026-08-13T00:00:00.000Z"),
      );
      assert.deepEqual(
        searchFactRowsPage(db, { refs: ["fact/F-00000000", "fact/F-00000001"] }).rows!.map((row) => row.ref),
        ["fact/F-00000001", "fact/F-00000000"].sort(
          (left, right) => full.findIndex((row) => row.ref === left) - full.findIndex((row) => row.ref === right),
        ),
      );
      assert.deepEqual(
        readFactAnchorRows(db, ["fact/F-00000000"]).map((row) => row.factRef),
        ["fact/F-00000000"],
      );
      assert.deepEqual(readFactAnchorRows(db, []).length, 0);
      assert.equal(searchFactRowsPage(db, { query: "observation 39" }).rows.length, 1);
    } finally {
      db.close();
    }
  };

  case13 = () => {
    const db = new DatabaseSync(":memory:");
    try {
      createRelationGraphProjectionTables(db);
      createFactProjectionTables(db);
      db.exec(
        "CREATE TABLE document (path TEXT PRIMARY KEY, workspace_revision INTEGER NOT NULL, value_json TEXT NOT NULL)",
      );
      const insertFact = db.prepare(
          "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ),
        insertFts = db.prepare("INSERT INTO fact_fts(fact_id, statement, evidence_source) VALUES (?, ?, ?)");
      db.exec("BEGIN");
      for (let index = 0; index < 2000; index += 1) {
        const factId = `F-${String(index).padStart(8, "0")}`,
          ref = `fact/${factId}`,
          row = {
            schema: "fact-row/v1",
            ref,
            taskId: "task-scale",
            factId,
            statement: `scale observation ${index}`,
            evidenceSource: "scale",
            observedAt: "2026-08-18T00:00:00.000Z",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
            provenance: [],
            actor: { principal: { personId: "scale" }, executor: null },
            source: "local",
            occurredAt: "2026-08-18T00:00:00.000Z",
            workspaceRevision: index + 1,
          };
        insertFact.run(
          "task-scale",
          factId,
          ref,
          row.statement,
          row.evidenceSource,
          row.observedAt,
          row.confidence,
          row.memoryClass,
          `op-${index}`,
          index + 1,
          JSON.stringify(row),
        );
        insertFts.run(factId, row.statement, row.evidenceSource);
      }
      db.prepare("INSERT INTO relation_edge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', NULL)").run(
        "rel-scale",
        "fact/F-00000001",
        "fact/F-00000000",
        "supersedes-fact",
        "active",
        null,
        "fact/F-00000001",
        2001,
        "2026-08-10T00:00:00.000Z",
        JSON.stringify({
          relationId: "rel-scale",
          sourceRef: "fact/F-00000001",
          targetRef: "fact/F-00000000",
          relationType: "supersedes-fact",
          state: "active",
        }),
      );
      // Unrelated active edges: a liveness read that scans the edge table pays for every one of them.
      const insertEdge = db.prepare("INSERT INTO relation_edge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', NULL)");
      for (let index = 0; index < 3000; index += 1)
        insertEdge.run(
          `rel-unrelated-${index}`,
          "task/task-scale",
          `fact/F-${String(index % 2000).padStart(8, "0")}`,
          "produces",
          "active",
          null,
          `fact/F-${String(index % 2000).padStart(8, "0")}`,
          3000 + index,
          "2026-08-10T00:00:00.000Z",
          JSON.stringify({ relationId: `rel-unrelated-${index}`, relationType: "produces", state: "active" }),
        );
      db.exec("COMMIT");
      const original = db.prepare;
      let rowsRead = 0;
      db.prepare = ((...args: Parameters<typeof original>) => {
        const statement = original.apply(db, args);
        const all = statement.all.bind(statement),
          get = statement.get.bind(statement);
        statement.all = (...values: unknown[]) => {
          const result = all(...values);
          rowsRead += Array.isArray(result) ? result.length : 0;
          return result;
        };
        statement.get = (...values: unknown[]) => {
          const result = get(...values);
          rowsRead += result === undefined ? 0 : 1;
          return result;
        };
        return statement;
      }) as typeof db.prepare;
      // Unpaged: every fact is decoded, which is past the old 900-target cut-off.
      const rows = searchFactRowsPage(db, {}).rows;
      assert.equal(rows.length, 2000);
      assert.equal(rows.find((row) => row.factId === "F-00000000")?.invalidated, true);
      assert.equal(rows.find((row) => row.factId === "F-00000001")?.invalidated, false);
      console.log(JSON.stringify({ factCount: 2000, unrelatedEdges: 3000, sqlRowsRead: rowsRead }));
      // 2,000 fact rows plus the one supersedes edge; reading the 3,000 unrelated edges would exceed this.
      assert.ok(rowsRead <= 2000 + 50, `liveness read ${rowsRead} rows`);
    } finally {
      db.close();
    }
  };

  case14 = () => {
    // Both tables hold a 60-hop depends-on chain plus unrelated depends-on and relates edges. A read that
    // lets the type or state index drive visits every edge of that type or state on each call; the cycle
    // check on relation relate makes one such call per hop, and entity import makes one per write.
    const queries: readonly TaskRelationQuery[] = [
      { source: "task/chain-30", relationType: "depends-on", state: "active" },
      { target: "task/chain-30", state: "active" },
      { entity: "task/chain-30", state: "active" },
    ];
    const shapes = [200, 5000].map((unrelated) => {
      const db = new DatabaseSync(":memory:");
      try {
        createRelationGraphProjectionTables(db);
        createTaskRelationProjectionTable(db);
        const edge = db.prepare("INSERT INTO relation_edge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', NULL)"),
          mirror = db.prepare("INSERT INTO task_relation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        let revision = 0;
        const add = (source: string, target: string, type: string) => {
          revision += 1;
          const id = `rel-${String(revision).padStart(8, "0")}`;
          edge.run(
            id,
            source,
            target,
            type,
            "active",
            null,
            source,
            revision,
            `2026-08-${String(10 + (revision % 6)).padStart(2, "0")}T00:00:00.000Z`,
            JSON.stringify({ relationId: id }),
          );
          mirror.run(
            id,
            source.slice(5),
            source,
            target,
            type,
            "directed",
            "hard",
            "authored",
            "active",
            "",
            source,
            "",
            0,
            revision,
            "",
          );
        };
        db.exec("BEGIN");
        for (let hop = 0; hop < 60; hop += 1) add(`task/chain-${hop}`, `task/chain-${hop + 1}`, "depends-on");
        for (let index = 0; index < unrelated; index += 1) {
          add(`task/other-${index}`, `task/other-${index + 1}`, "depends-on");
          add(`task/other-${index}`, "task/hub", "relates");
        }
        db.exec("COMMIT");
        const original = db.prepare,
          statements: string[] = [];
        db.prepare = ((sql: string) => {
          statements.push(sql);
          return original.call(db, sql);
        }) as typeof db.prepare;
        return queries.map((query) => {
          statements.length = 0;
          const rows = readTaskRelationPage(db, query).rows.map((row) => `${row.sourceRef}>${row.targetRef}`),
            sql = statements.find((statement) => statement.includes("FROM relation_edge"))!,
            values = [
              ...(query.entity === undefined
                ? []
                : [
                    query.entity,
                    query.entity,
                    `${query.entity}/`,
                    `${query.entity}0`,
                    `${query.entity}/`,
                    `${query.entity}0`,
                  ]),
              ...(query.source === undefined ? [] : [query.source]),
              ...(query.target === undefined ? [] : [query.target]),
              ...(query.relationType === undefined ? [] : [query.relationType]),
              ...(query.state === undefined ? [] : [query.state]),
            ],
            plan = (original.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[])
              .map(({ detail }) => detail)
              .filter(
                (detail) => /\b(task_relation|relation_edge)\b/u.test(detail) && !/\(relation_id=\?\)/u.test(detail),
              );
          return { rows, plan };
        });
      } finally {
        db.close();
      }
    });
    for (const [index, query] of queries.entries()) {
      const [small, large] = [shapes[0]![index]!, shapes[1]![index]!];
      assert.deepEqual(large.rows, small.rows, JSON.stringify(query));
      // relation_edge is the one source the page reads, so every plan must search it by endpoint.
      assert.ok(small.plan.length >= 1, `${JSON.stringify(query)} plan: ${small.plan.join("; ")}`);
      for (const detail of [...small.plan, ...large.plan])
        assert.match(
          detail,
          // An endpoint read drives the source/target index. The entity selector adds a prefix
          // range for the entity's sub-refs (`decision/<id>/<claim>`), so equality and range
          // predicates are both accepted — what must not happen is a scan keyed on type/state.
          /^SEARCH \w+ USING (?:COVERING )?INDEX \w+ \((?:source_ref|target_ref)[=<>]/u,
          JSON.stringify(query) + " " + detail,
        );
    }
    assert.deepEqual(
      shapes[1]!.map(({ rows }) => rows),
      [
        ["task/chain-30>task/chain-31"],
        ["task/chain-29>task/chain-30"],
        ["task/chain-29>task/chain-30", "task/chain-30>task/chain-31"],
      ],
    );
  };

  {
    // Consolidated from packages/storage/test/store/schedule-projection.test.ts

    const actor = { principal: { personId: "person-schedule" }, executor: null } as const;

    case15 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const eventStore = makeTaskEventStore({ repoId: "schedule-projection", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore }),
          schedule = baseSchedule(),
          active = {
            occurrenceId: "occurrence-1",
            kind: "scheduled" as const,
            scheduledFor: "2026-08-26T10:30:00.000Z",
            claimedAt: "2026-08-26T10:30:01.000Z",
            nodeId: "edge-a",
            claimFence: "revision-2",
            attemptIndex: 0,
          },
          created = compileScheduleDefinitionEvent(input(1, "schedule_created", schedule)),
          claimed = compileScheduleRunEvent(
            input(2, "schedule_occurrence_claimed", {
              ...schedule,
              status: { ...schedule.status, automaticEvaluatedThrough: active.scheduledFor, activeRun: active },
            }),
          ),
          dispatched = compileScheduleRunEvent(
            input(3, "schedule_occurrence_dispatched", {
              ...schedule,
              status: {
                ...schedule.status,
                automaticEvaluatedThrough: active.scheduledFor,
                activeRun: { ...active, dispatchId: "dispatch-1", runtimeSessionId: "runtime-session-1" },
              },
            }),
          ),
          settledSchedule: ScheduleV1 = {
            ...schedule,
            status: {
              ...schedule.status,
              automaticEvaluatedThrough: active.scheduledFor,
              activeRun: null,
              lastRun: {
                occurrenceId: active.occurrenceId,
                scheduledFor: active.scheduledFor,
                endedAt: "2026-08-26T10:31:00.000Z",
                outcome: "succeeded",
                nodeId: active.nodeId,
                claimFence: active.claimFence,
                attemptIndex: active.attemptIndex,
                dispatchId: "dispatch-1",
                runtimeSessionId: "runtime-session-1",
              },
            },
          },
          settled = compileScheduleRunEvent(input(4, "schedule_run_settled", settledSchedule));

        for (const bundle of [created, claimed, dispatched, settled] as readonly CanonicalWriteBundle[]) {
          eventStore.append(bundle);
          assert.deepEqual(projection.apply(bundle.event, bundle.plan).metrics, {
            storeTransactions: 1,
            reducedItems: 1,
          });
        }

        // Version 42 installs task metadata & execution order expression indexes in place.
        assert.equal(taskProjectionSchemaVersion, 42);
        assert.equal(projection.readCut().status, "ready");
        const definition = projection.readDocument("schedules/schedule-heartbeat.json").document,
          row = projection.getEntity("schedule", "schedule-heartbeat"),
          digest = projection.readStateDigest();
        assert.ok(definition);
        assert.equal(definition.body, created.blobs[0].body);
        assert.equal(Object.hasOwn(JSON.parse(definition.body) as object, "status"), false);
        assert.deepEqual(row?.value, settledSchedule);
        assert.deepEqual(
          row === null
            ? null
            : { kind: row.kind, id: row.id, ownerId: row.ownerId, workspaceRevision: row.workspaceRevision },
          { kind: "schedule", id: "schedule-heartbeat", ownerId: null, workspaceRevision: 4 },
        );

        const rebuilt = projection.rebuild();
        assert.equal(rebuilt.watermark, 4);
        assert.deepEqual(projection.readDocument("schedules/schedule-heartbeat.json").document, definition);
        assert.deepEqual(projection.getEntity("schedule", "schedule-heartbeat"), row);
        assert.equal(projection.readStateDigest(), digest);
        assert.equal(eventStore.read().revision, 4);

        const pin = compileEntityPinEvent({
          entityRef: "schedule/schedule-heartbeat",
          pinned: true,
          opId: "schedule-pin",
          eventId: "schedule-pin-event",
          workspaceRevision: 5,
          actor,
          source: "local",
          occurredAt: "2026-08-26T10:32:00.000Z",
        });
        eventStore.append(pin);
        projection.apply(pin.event, pin.plan);
        assert.equal(projection.listPinnedEntities().length, 1);
        assert.equal(projection.listPinnedEntities(actor.principal.personId).length, 1);

        const deleted = compileScheduleDeletedEvent({
          ...input(6, "schedule_deleted", settledSchedule),
          baseBlobSha256: created.blobs[0].sha256,
          reason: "No longer required",
        });
        eventStore.append(deleted);
        projection.apply(deleted.event, deleted.plan);
        assert.equal(projection.readDocument("schedules/schedule-heartbeat.json").document, null);
        assert.equal(projection.getEntity("schedule", "schedule-heartbeat"), null);
        assert.deepEqual(projection.listPinnedEntities(), []);
        assert.deepEqual(projection.listPinnedEntities(actor.principal.personId), []);
        assert.deepEqual(
          eventStore.read().events.map(({ type }) => type),
          [
            "schedule_created",
            "schedule_occurrence_claimed",
            "schedule_occurrence_dispatched",
            "schedule_run_settled",
            "entity_pinned",
            "schedule_deleted",
          ],
        );
        const rebuiltAfterDelete = projection.rebuild();
        assert.equal(rebuiltAfterDelete.watermark, 6);
        assert.equal(projection.readDocument("schedules/schedule-heartbeat.json").document, null);
        assert.equal(projection.getEntity("schedule", "schedule-heartbeat"), null);
        assert.deepEqual(projection.listPinnedEntities(), []);
        assert.deepEqual(projection.listPinnedEntities(actor.principal.personId), []);
      });
    };

    function baseSchedule(): ScheduleV1 {
      return createScheduleV1({
        scheduleId: "schedule-heartbeat",
        name: "Repository heartbeat",
        mode: "detect",
        spec: {
          trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: "2026-08-26T10:00:00.000Z" },
          target: { kind: "agent", agentId: "codex" },
          mission: "Check repository health.",
        },
        actor,
        occurredAt: "2026-08-26T10:00:00.000Z",
      });
    }

    function input<T extends string>(revision: number, type: T, schedule: ScheduleV1) {
      return {
        type,
        schedule,
        eventId: `event-schedule-${revision}`,
        opId: `op-schedule-${revision}`,
        workspaceRevision: revision,
        actor,
        source: "local" as const,
        occurredAt: `2026-08-26T10:${String(revision).padStart(2, "0")}:00.000Z`,
      };
    }

    function initRepo(rootDir: string): void {
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Schedule Projection Test");
      git(rootDir, "config", "user.email", "schedule-projection@example.invalid");
      git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
    }

    function git(rootDir: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
  }

  {
    // Consolidated from packages/storage/test/store/settings-projection.test.ts

    const actor = { principal: { personId: "person-settings" }, executor: null } as const;
    const rebuildTitle =
      "Settings publication commits harness.yaml and cold rebuild restores its entity and document projections";

    meta0 = rebuildTitle;
    case16 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const original = initRepo(rootDir),
          eventStore = makeTaskEventStore({ repoId: "settings-projection", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore }),
          settings = {
            ...readSettingsFacet(original),
            defaultPreset: "strict-task",
            reviewIndependence: "principal" as const,
            locale: "zh-CN" as const,
          },
          candidate = writeRepositorySettingsFacet(original, settings),
          bundle = compileSettingsChangedEvent({
            settings,
            baseDocumentBody: original,
            candidateDocumentBody: candidate,
            eventId: "event-settings-1",
            opId: "op-settings-1",
            workspaceRevision: 1,
            actor,
            source: "local",
            occurredAt: "2026-08-27T01:00:00.000Z",
          });

        try {
          eventStore.append(bundle);
          projection.apply(bundle.event, bundle.plan);
          await eventStore.settlePendingMaterialization();
          assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), candidate);
          assert.deepEqual(projection.getEntity("settings", "repository")?.value, repositorySettings(settings));
          assert.equal(projection.readDocument("harness.yaml").document?.body, candidate);

          const liveRow = projection.getEntity("settings", "repository"),
            liveDocument = projection.readDocument("harness.yaml").document;
          projection.close();
          const cold = makeTaskProjection({
            rootDir,
            eventStore,
            projectionPath: path.join(rootDir, ".harness/cache/settings-cold.sqlite"),
          });
          try {
            assert.equal(cold.rebuild().watermark, 1);
            assert.deepEqual(cold.getEntity("settings", "repository"), liveRow);
            assert.deepEqual(cold.readDocument("harness.yaml").document, liveDocument);
          } finally {
            cold.close();
          }
        } finally {
          projection.close();
          await eventStore.drain();
        }
      });
    };

    case17 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const original = initRepo(rootDir),
          eventStore = makeTaskEventStore({ repoId: "settings-ownership", rootDir }),
          settings = { ...readSettingsFacet(original), locale: "zh-CN" } as SettingsV1,
          ownedCandidate = writeRepositorySettingsFacet(original, settings),
          trespassing = ownedCandidate
            .replace("authoredRoot: harness", "authoredRoot: elsewhere")
            .replace("wipLimit: 60", "wipLimit: 1")
            .replace("enabled: true", "enabled: false"),
          bundle = compileSettingsChangedEvent({
            settings,
            baseDocumentBody: original,
            candidateDocumentBody: trespassing,
            eventId: "event-settings-trespass",
            opId: "op-settings-trespass",
            workspaceRevision: 1,
            actor,
            source: "local",
            occurredAt: "2026-08-27T01:00:00.000Z",
          });

        try {
          assert.throws(() => eventStore.append(bundle), /exact harness\.yaml claim and write plan/u);
          assert.equal(eventStore.read().revision, 0);
          assert.equal(eventStore.readCommandOutcome(bundle.event.opId), null);
          assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), original);
        } finally {
          await eventStore.drain();
        }
      });
    };

    case18 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        const original = initRepo(rootDir),
          store = makeTaskEventStore({ repoId: "settings-canonical-base", rootDir }),
          settings = { ...readSettingsFacet(original), locale: "zh-CN" } as SettingsV1,
          candidate = writeRepositorySettingsFacet(original, settings),
          first = compileSettingsChangedEvent({
            settings,
            baseDocumentBody: original,
            candidateDocumentBody: candidate,
            eventId: "settings-first",
            opId: "settings-first",
            workspaceRevision: 1,
            actor,
            source: "local",
            occurredAt: "2026-08-27T01:00:00.000Z",
          });
        try {
          store.append(first);
          assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), original);
          assert.equal(store.append(first).revision, 1, "an exact accepted replay bypasses obsolete base checks");
          const edited = original.replace("wipLimit: 60", "wipLimit: 1"),
            authoredCandidate = writeRepositorySettingsFacet(edited, settings),
            authored = compileSettingsChangedEvent({
              settings,
              baseDocumentBody: edited,
              candidateDocumentBody: authoredCandidate,
              eventId: "settings-authored",
              opId: "settings-authored",
              workspaceRevision: 2,
              actor,
              source: "local",
              occurredAt: "2026-08-27T01:01:00.000Z",
            });
          writeFileSync(path.join(rootDir, "harness/harness.yaml"), edited);
          assert.equal(
            store.append(authored).revision,
            2,
            "a Settings event may declare the live authored bytes as its base",
          );
          await store.settlePendingMaterialization();
          assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), authoredCandidate);
          const stale = compileSettingsChangedEvent({
            settings,
            baseDocumentBody: edited,
            candidateDocumentBody: authoredCandidate,
            eventId: "settings-stale",
            opId: "settings-stale",
            workspaceRevision: 3,
            actor,
            source: "local",
            occurredAt: "2026-08-27T01:02:00.000Z",
          });
          assert.throws(
            () => store.append(stale),
            (error: unknown) => (error as { code?: string }).code === "revision_conflict",
          );
          assert.equal(store.read().revision, 2);
          assert.equal(store.readCommandOutcome(stale.event.opId), null);
          assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), authoredCandidate);
        } finally {
          await store.drain();
        }
      });
    };

    function initRepo(rootDir: string): string {
      const body = [
        "schema: harness-anything/v1",
        "name: fixture",
        "layout:",
        "  authoredRoot: harness",
        "  localRoot: .harness",
        "  contextRoot: harness/context",
        "  governanceRoot: harness/governance",
        "settings:",
        "  defaultVertical: software/coding",
        "  defaultPreset: standard-task",
        "  defaultProfile: baseline",
        "  locale: en-US",
        "  tasks:",
        "    wipLimit: 60",
        "  e2eProbe:",
        "    enabled: true",
        "  scaffolds:",
        "    task: governance/task-scaffold.json",
        "    repository: governance/repository-scaffold.json",
        "",
      ].join("\n");
      mkdirSync(path.join(rootDir, "harness"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness/harness.yaml"), body);
      git(rootDir, "init", "--quiet");
      git(rootDir, "config", "user.name", "Settings Projection Test");
      git(rootDir, "config", "user.email", "settings-projection@example.invalid");
      git(rootDir, "config", "gc.auto", "0");
      git(rootDir, "config", "maintenance.auto", "false");
      git(rootDir, "add", "harness/harness.yaml");
      git(rootDir, "commit", "--quiet", "-m", "fixture base");
      return body;
    }

    function git(rootDir: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
    meta0,
  };
}
