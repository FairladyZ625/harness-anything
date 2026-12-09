// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  compileRelationCreatedEvent,
  deriveRelationId,
  relationEventWritePlan,
  taskBootstrapWritePlan,
  type DecisionProjectionRow,
  type TaskBootstrapEventV1,
  type TaskProjectionQueries,
  type TaskRelationProjectionRow,
} from "@harness-anything/kernel";
import {
  makeTaskEventStore,
  makeTaskProjection,
  openPersistentWriterEpoch,
  withWriterEpochFenceDescriptor,
} from "@harness-anything/storage";
import { factRetirementAssessment } from "@harness-anything/application/internal/queries/task-completion-read.ts";
import { readRelationCycleWitnessAtCut } from "@harness-anything/application/commands";
import { createCloudWriterShard } from "../src/writer-cell/cloud-writer-shard.ts";
import { projectedTaskExists } from "../src/daemon-host/repo-cell-receipts.ts";
import { cellCodedError } from "../src/daemon-host/repo-cell-errors.ts";
import { allowOwner, cloudRequest, seedCloudTask } from "./fixtures/cloud-writer-shard.fixture.ts";
import { initRepo } from "./migration-import.fixtures.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";

const ACTOR = { principal: { personId: "person-w1-test" }, executor: null } as const;
const SOURCE = { kind: "node", nodeId: "node-w1-test" } as const;

test("RYW: freshly created parent task is immediately visible to parentTaskId amend, child creation, and blockedBy (depends-on) without projection.list()", async () => {
  await withTempStoreAsync(async (root) => {
    const rootDir = path.join(root, "repo"),
      stateRoot = path.join(root, "state");
    initRepo(rootDir);
    mkdirSync(stateRoot, { recursive: true });
    const repoId = "ryw-point-exists",
      store = makeTaskEventStore({ repoId, rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store });
    const authority = openPersistentWriterEpoch({ stateRoot, holderId: "shard-ryw" });
    try {
      const lease = authority.acquire(repoId),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot,
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        };
      // Seed an existing task, then immediately create a brand-new parent task and reference it.
      seedCloudTask(store, rootDir, "task_child_existing", "Existing child");
      projection.rebuild();

      // Immediately create parent task and apply synchronously in the same writer turn (RYW).
      seedCloudTask(store, rootDir, "task_parent_fresh", "Fresh parent");
      const freshEvent = store.readEvent(store.readHead()!.opId)! as TaskBootstrapEventV1;
      projection.apply(freshEvent, taskBootstrapWritePlan(freshEvent));

      let listCalls = 0;
      const guardedProjection = new Proxy(projection, {
        get(target, prop, receiver) {
          if (prop === "list") {
            return (...args: unknown[]) => {
              listCalls += 1;
              return Reflect.apply(target.list, target, args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      // 1. Immediate parentTaskId amend via CloudWriterShard referencing freshly created task_parent_fresh.
      const shard = createCloudWriterShard({
        repositories: new Map([
          [
            repoId,
            {
              store,
              projection: guardedProjection,
              withAppendFence: (op) => withWriterEpochFenceDescriptor(fence, op),
            },
          ],
        ]),
        authorizer: allowOwner,
        source: SOURCE,
        maxInFlight: 4,
      });
      const amendRes = await shard.handle(
        cloudRequest(
          repoId,
          {
            kind: "task-amend",
            taskId: "task_child_existing",
            patches: [{ field: "parentTaskId", value: "task_parent_fresh" }],
          },
          { idempotencyKey: "ryw-parent-amend-1" },
        ),
      );
      assert.equal(amendRes.status, 200, await amendRes.clone().text());
      assert.equal(listCalls, 0, "parentTaskId validation must NEVER invoke projection.list()");

      // 2. Immediate projectedTaskExists lookup for freshly created parent & child.
      assert.equal(projectedTaskExists({ projection: guardedProjection, cellCodedError }, "task_parent_fresh"), true);
      assert.equal(
        projectedTaskExists({ projection: guardedProjection, cellCodedError }, "task_does_not_exist"),
        false,
      );
      assert.equal(listCalls, 0, "projectedTaskExists must use O(1) readTaskExists without projection.list()");

      // 3. Immediate blockedBy (depends-on) relation referencing task_parent_fresh + cycle admission via WITH RECURSIVE.
      const headRev = store.readHead()!.revision;
      const depEvent = compileRelationCreatedEvent({
        record: {
          relation_id: deriveRelationId({
            source: "task/task_child_existing",
            target: "task/task_parent_fresh",
            type: "depends-on",
            direction: "directed",
          }),
          source: "task/task_child_existing",
          target: "task/task_parent_fresh",
          type: "depends-on",
          direction: "directed",
          origin: "declared",
          state: "active",
          rationale: "blockedBy fresh parent task",
          targetObservedVersion: freshEvent.workspaceRevision,
        },
        actor: ACTOR,
        source: SOURCE,
        opId: "op-ryw-blocked-by-1",
        occurredAt: "2026-12-09T12:00:00.000Z",
        workspaceRevision: headRev + 1,
      });
      const beforeCycle = readRelationCycleWitnessAtCut({
        projection: guardedProjection,
        headRevision: headRev,
        candidate: {
          relationId: depEvent.relationId,
          sourceRef: depEvent.payload.relation.source,
          targetRef: depEvent.payload.relation.target,
          relationType: "depends-on",
          direction: "directed",
          state: "active",
        },
      });
      assert.equal(beforeCycle, null);
      store.append({ event: depEvent, plan: relationEventWritePlan(depEvent), blobs: [] });
      projection.apply(depEvent, relationEventWritePlan(depEvent));

      // Reverse edge task_parent_fresh -> task_child_existing is immediately caught by SQLite WITH RECURSIVE admission!
      const reverseWitness = readRelationCycleWitnessAtCut({
        projection: guardedProjection,
        headRevision: headRev + 1,
        candidate: {
          relationId: "rel-reverse-cycle",
          sourceRef: "task/task_parent_fresh",
          targetRef: "task/task_child_existing",
          relationType: "depends-on",
          direction: "directed",
          state: "active",
        },
      });
      assert.ok(reverseWitness !== null, "WITH RECURSIVE admission must detect reverse cycle immediately");
      assert.deepEqual(reverseWitness.nodeRefs, [
        "task/task_parent_fresh",
        "task/task_child_existing",
        "task/task_parent_fresh",
      ]);
      assert.equal(listCalls, 0);
    } finally {
      authority.close();
      projection.close();
      await store.drain();
    }
  });
});

test("10,000-task SQLite DB: point readTaskExists reads O(1) rows vs O(N)=10,000 rows for full task_snapshot scan", async () => {
  await withTempStoreAsync(async (root) => {
    const rootDir = path.join(root, "repo-10k");
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId: "scale-10k", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store });
    try {
      seedCloudTask(store, rootDir, "task_seed_0", "Seed 0");
      projection.rebuild();
      const projectionPath = projection.path;
      projection.close();

      // Bulk-seed 10,000 synthetic task_snapshot rows directly into the rebuildable projection cache.
      const db = new DatabaseSync(projectionPath);
      try {
        db.exec("BEGIN IMMEDIATE");
        const insert = db.prepare(
          "INSERT OR REPLACE INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
        );
        for (let i = 0; i < 10_000; i += 1) {
          const id = `task_scale_${String(i).padStart(5, "0")}`;
          insert.run(
            id,
            1,
            JSON.stringify({ task: { taskId: id, status: "planned", pinned: false }, executions: [], reviews: [] }),
            "planned",
            "2026-12-09T12:00:00.000Z",
          );
        }
        db.exec("COMMIT");

        // Compare full table scan vs O(1) PK point lookup.
        const fullScanRows = db.prepare("SELECT task_id FROM task_snapshot").all().length;
        const pointHitRows = db
          .prepare("SELECT 1 AS present FROM task_snapshot WHERE task_id = ? LIMIT 1")
          .all("task_scale_09999").length;
        const pointMissRows = db
          .prepare("SELECT 1 AS present FROM task_snapshot WHERE task_id = ? LIMIT 1")
          .all("task_missing_99999").length;
        const plan = db
          .prepare("EXPLAIN QUERY PLAN SELECT 1 AS present FROM task_snapshot WHERE task_id = ? LIMIT 1")
          .all("task_scale_09999")
          .map((row) => String((row as { detail?: unknown }).detail ?? ""))
          .join(" | ");

        assert.ok(fullScanRows >= 10_000, `expected >= 10,000 rows, got ${fullScanRows}`);
        assert.equal(pointHitRows, 1, "O(1) PK point lookup must read exactly 1 row on hit");
        assert.equal(pointMissRows, 0, "O(1) PK point lookup must read 0 rows on miss");
        assert.match(plan, /SEARCH task_snapshot USING (?:COVERING )?INDEX sqlite_autoindex_task_snapshot_1/iu);
      } finally {
        db.close();
      }

      // Re-open projection and verify readTaskExists returns exact hit/miss on the 10k-task DB.
      const reopened = makeTaskProjection({ rootDir, eventStore: store });
      try {
        assert.equal(reopened.readTaskExists("task_scale_09999"), true);
        assert.equal(reopened.readTaskExists("task_missing_99999"), false);
      } finally {
        reopened.close();
      }
    } finally {
      await store.drain();
    }
  });
});

test("factRetirementAssessment converges cleanly on >= 600-edge hub task/decision/fact neighborhoods without returning unavailable", () => {
  const taskId = "task_hub_650",
    taskRef = `task/${taskId}`,
    decisionId = "dec_hub_650",
    claimRef = `decision/${decisionId}/C1`;

  const makeEdge = (
    relationId: string,
    sourceRef: string,
    targetRef: string,
    relationType: TaskRelationProjectionRow["relationType"],
  ): TaskRelationProjectionRow => ({
    relationId,
    sourceRef,
    targetRef,
    relationType,
    strength: "strong",
    direction: "directed",
    origin: "declared",
    rationale: "hub-edge",
    state: "active",
    freshness: "current",
    targetObservedVersion: 1,
    workspaceRevision: 1,
    ownerRef: sourceRef,
    sourcePath: "event:op-hub",
    recordIndex: 0,
  });

  // 650 outgoing edges from task + 650 incoming edges to task (1 derives + 649 relates)
  // + 650 evidenced-by edges from claim (including fact/F-PAGE2 on page 2!)
  // + 650 supersedes-fact edges on hub fact fact/F-SUPERSEDED (superceding edge on page 2!)
  const outgoingFromTask: TaskRelationProjectionRow[] = Array.from({ length: 650 }, (_, index) =>
    makeEdge(
      `rel_out_${String(index).padStart(4, "0")}`,
      taskRef,
      `fact/F-PROD-${String(index).padStart(4, "0")}`,
      "produces",
    ),
  );
  const incomingToTask: TaskRelationProjectionRow[] = [
    ...Array.from({ length: 649 }, (_, index) =>
      makeEdge(`rel_in_${String(index).padStart(4, "0")}`, `task/other_${index}`, taskRef, "relates"),
    ),
    makeEdge("rel_in_9999_derives", `${claimRef}`, taskRef, "derives"),
  ];
  const claimEvidenceEdges: TaskRelationProjectionRow[] = [
    ...Array.from({ length: 648 }, (_, index) =>
      makeEdge(`rel_ev_${String(index).padStart(4, "0")}`, claimRef, `fact/F-SUPERSEDED`, "relates"),
    ),
    makeEdge("rel_ev_9998_superseded", claimRef, "fact/F-SUPERSEDED", "evidenced-by"),
    makeEdge("rel_ev_9999_undischarged", claimRef, "fact/F-UNDISCHARGED-PAGE2", "evidenced-by"),
  ];
  const livenessForSuperseded: TaskRelationProjectionRow[] = [
    ...Array.from({ length: 649 }, (_, index) =>
      makeEdge(
        `rel_sup_${String(index).padStart(4, "0")}`,
        `fact/F-NEW-${index}`,
        "fact/F-SUPERSEDED",
        "supersedes-fact",
      ),
    ),
    makeEdge("rel_sup_9999_final", "fact/F-NEW-FINAL", "fact/F-SUPERSEDED", "supersedes-fact"),
  ];

  const pageCalls: Array<{ readonly key: string; readonly cursor: string | null }> = [];
  const paginate = (
    key: string,
    rows: readonly TaskRelationProjectionRow[],
    cursor: string | undefined,
    limit: number,
  ) => {
    pageCalls.push({ key, cursor: cursor ?? null });
    const start = cursor === undefined ? 0 : Number(cursor);
    const slice = rows.slice(start, start + limit);
    const nextCursor = start + slice.length < rows.length ? String(start + slice.length) : null;
    return {
      status: "ready" as const,
      rows: slice,
      watermark: 10,
      sourceRevision: 10,
      page: { limit, cursor: cursor ?? null, nextCursor },
    };
  };

  const decision: DecisionProjectionRow = {
    schema: "decision-row/v1",
    decisionId,
    ref: `decision/${decisionId}`,
    title: "Hub decision",
    state: "in_effect",
    workspaceRevision: 10,
    claims: [{ id: "C1", text: "Load-bearing claim", loadBearing: true, fulfillment: null }],
    chosen: [],
    rejected: [],
    relations: [],
  } as unknown as DecisionProjectionRow;

  const projection = {
    readRelationQuery: (query: {
      readonly source?: string;
      readonly target?: string;
      readonly relationType?: string;
      readonly limit?: number;
      readonly cursor?: string;
    }) => {
      const limit = query.limit ?? 500;
      if (query.source === taskRef) return paginate("task-out", outgoingFromTask, query.cursor, limit);
      if (query.target === taskRef) return paginate("task-in", incomingToTask, query.cursor, limit);
      if (query.source === claimRef) return paginate("claim-ev", claimEvidenceEdges, query.cursor, limit);
      if (query.target === "fact/F-SUPERSEDED" && query.relationType === "supersedes-fact")
        return paginate("fact-sup", livenessForSuperseded, query.cursor, limit);
      return paginate(`empty:${query.source ?? query.target ?? ""}`, [], query.cursor, limit);
    },
    readDecisions: (ids: readonly string[]) => ({
      status: "ready" as const,
      decisions: ids.includes(decisionId) ? [decision] : [],
      watermark: 10,
      sourceRevision: 10,
    }),
  } as unknown as TaskProjectionQueries;

  const result = factRetirementAssessment(projection, taskId, []);
  assert.ok(!("unavailable" in result), `650-edge hub must NOT return unavailable: ${JSON.stringify(result)}`);
  assert.deepEqual(
    result.undischarged.map((entry) => entry.factRef),
    ["fact/F-UNDISCHARGED-PAGE2"],
    "must paginate past 500 edges to detect both superseded and undischarged facts on page 2",
  );
  // Prove exact page termination (2 pages for 650 rows @ limit 500: cursor null -> cursor "500", no 3rd read).
  assert.deepEqual(
    pageCalls.filter((call) => call.key === "task-out").map((call) => call.cursor),
    [null, "500"],
  );
  assert.deepEqual(
    pageCalls.filter((call) => call.key === "task-in").map((call) => call.cursor),
    [null, "500"],
  );
  assert.deepEqual(
    pageCalls.filter((call) => call.key === "claim-ev").map((call) => call.cursor),
    [null, "500"],
  );
  assert.deepEqual(
    pageCalls.filter((call) => call.key === "fact-sup").map((call) => call.cursor),
    [null, "500"],
  );

  // Guard against repeated cursor (fail closed instead of looping forever).
  const cyclicCursorProjection = {
    readRelationQuery: () => ({
      status: "ready" as const,
      rows: [],
      watermark: 10,
      sourceRevision: 10,
      page: { limit: 500, cursor: "stuck", nextCursor: "stuck" },
    }),
    readDecisions: () => ({ status: "ready" as const, decisions: [], watermark: 10, sourceRevision: 10 }),
  } as unknown as TaskProjectionQueries;
  const stuckResult = factRetirementAssessment(cyclicCursorProjection, taskId, []);
  assert.ok("unavailable" in stuckResult, "repeated cursor must fail closed with unavailable");
});
