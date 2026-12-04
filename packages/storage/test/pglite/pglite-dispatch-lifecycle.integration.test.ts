// harness-test-tier: integration
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  isDispatchLifecycleInput,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import {
  runtimeEventContentClaims,
  type AgentRuntimeEventV1,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { backfillPgDispatchLifecycle, projectPgDispatchLifecycle } from "../../src/pg/pg-dispatch-lifecycle.ts";
import { createPGliteStorageBackend } from "../../src/pglite/storage-backend.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { canonicalEventWritePlan, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { withTempStoreAsync } from "../store/helpers.ts";
import {
  appendTaskTerminalLifecycleHistory,
  history,
  requested,
  snapshot,
  taskTerminalLifecycleHistory,
} from "../store/dispatch-lifecycle.fixtures.ts";
import { pgliteIntegrationSuite } from "./pglite-runtime.fixture.ts";

const LIFECYCLE_MODELS = [
  "dispatch-lifecycle-group",
  "dispatch-lifecycle-session",
  "dispatch-lifecycle-dispatch",
  "dispatch-lifecycle-active",
  "dispatch-lifecycle-execution",
  "dispatch-lifecycle-task",
  "dispatch-lifecycle-task-lease",
];

function append(store: ReturnType<typeof makeTaskEventStore>, event: AgentRuntimeEventV1): void {
  store.append({
    event,
    plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
    blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
  });
}

function rowsOf(read: ReturnType<typeof snapshot>) {
  return Object.fromEntries(
    Object.entries(read).map(([key, page]) => [key, page.status === "ready" ? page.rows : page.status]),
  );
}

pgliteIntegrationSuite("PGlite dispatch lifecycle", () => {
  test("a projection without the lifecycle model is pending, then refolded by the same reducer", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const repoId = "pglite-dispatch-lifecycle",
        scope = { tenantId: "t", projectId: "p", policyEpoch: 1 },
        storage = { backend: "pglite" as const, dataDir: join(rootDir, "database"), scope },
        open = () => {
          const store = makeTaskEventStore({ repoId, rootDir, storage });
          return { store, projection: makeTaskProjection({ rootDir, eventStore: store, storage }) };
        };
      const first = open();
      let online: ReturnType<typeof snapshot>;
      try {
        for (const event of history()) append(first.store, event);
        online = snapshot(first.projection);
        assert.ok(online.active.status === "ready");
        const agy = online.active.rows.find(({ attempt }) => attempt.dispatchId === "dispatch-a2")!;
        assert.equal(agy.attempt.kindId, "agy");
        assert.equal(agy.policy.processAlive, true);
        assert.equal(agy.policy.canSteer, false);
        assert.deepEqual(
          online.active.rows.map((row) => [row.attemptGroupId, row.attempt.dispatchId, row.policy.capacityDisposition]),
          [
            ["dispatch-a", "dispatch-a2", "busy"],
            ["dispatch-b", "dispatch-b", "recovering"],
          ],
        );
        // Admission is refused by the center writer, not by storage: a canonical event the reducer
        // rejects (here a second admission into the running group, as legacy ledgers contain)
        // still appends and replays, and the fold leaves the lifecycle unchanged on both backends.
        append(first.store, requested("dispatch-a3", "session-a3", "dispatch-a"));
        const after = snapshot(first.projection);
        assert.deepEqual(rowsOf(after), rowsOf(online));
        online = after;
      } finally {
        first.projection.close();
        await first.store.drain();
      }

      // Simulate a projection written before this cut: every lifecycle value is absent.
      const backend = await createPGliteStorageBackend({ repoId, storage });
      try {
        await backend.pool.query("DELETE FROM ha_projection_values WHERE model = ANY($1::text[])", [LIFECYCLE_MODELS]);
        await backend.pool.query("UPDATE ha_projection_meta SET dispatch_lifecycle_version=0");
        const read = await backend.projection.readDispatchLifecycle({ by: "active", limit: 10 });
        assert.equal(read.status, "pending", "a missing lifecycle model is never a ready empty page");
      } finally {
        await backend.close();
      }

      const second = open();
      try {
        assert.deepEqual(snapshot(second.projection), online, "the upgrade refolds the same state");
      } finally {
        second.projection.close();
        await second.store.drain();
      }
    });
  });

  test("terminal task events close stopped historical groups, clean dispatch-lifecycle-task, and refold on v5 upgrade", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const repoId = "pglite-dispatch-lifecycle-terminal",
        scope = { tenantId: "t", projectId: "p", policyEpoch: 1 },
        storage = { backend: "pglite" as const, dataDir: join(rootDir, "database"), scope },
        open = () => {
          const store = makeTaskEventStore({ repoId, rootDir, storage });
          return { store, projection: makeTaskProjection({ rootDir, eventStore: store, storage }) };
        };
      const first = open();
      let active: ReturnType<typeof first.projection.readDispatchLifecycle>;
      try {
        appendTaskTerminalLifecycleHistory(first.store);
        active = first.projection.readDispatchLifecycle({ by: "active", limit: 20 });
        assert.ok(active.status === "ready");
        assert.deepEqual(
          active.rows.map((row) => [row.attemptGroupId, row.groupPhase, row.attempt.stopProof]),
          [
            ["d-live", "running", "unproven"],
            ["d-live-rev", "running", "unproven"],
            ["d-nonterm", "waiting_backoff", "proven_stopped"],
          ],
        );
      } finally {
        first.projection.close();
        await first.store.drain();
      }

      const backend = await createPGliteStorageBackend({ repoId, storage });
      try {
        const taskIndexRows = await backend.pool.query<{ entity_id: string; owner_id: string }>(
          "SELECT entity_id, owner_id FROM ha_projection_values WHERE model='dispatch-lifecycle-task' ORDER BY entity_id",
        );
        assert.deepEqual(taskIndexRows.rows, [
          { entity_id: "d-live", owner_id: "task-live" },
          { entity_id: "d-live-rev", owner_id: "task-live-rev" },
          { entity_id: "d-nonterm", owner_id: "task-nonterm" },
        ]);

        // Simulate a stale v10 PG projection before backfill refolds to v11.
        await backend.pool.query("DELETE FROM ha_projection_values WHERE model = 'dispatch-lifecycle-task'");
        await backend.pool.query("UPDATE ha_projection_meta SET dispatch_lifecycle_version=10");
        assert.equal((await backend.projection.readDispatchLifecycle({ by: "active", limit: 10 })).status, "pending");
      } finally {
        await backend.close();
      }

      const second = open();
      try {
        assert.deepEqual(second.projection.readDispatchLifecycle({ by: "active", limit: 20 }), active);
        const closed = second.projection.readDispatchLifecycle({
          by: "dispatch",
          dispatchIds: [
            "d-done",
            "d-cancel",
            "d-supersede",
            "d-retire",
            "d-replace",
            "d-archive",
            "d-orphan-rev",
            "d-arch-rev",
            "d-unk",
          ],
        });
        assert.deepEqual(
          second.projection.readDispatchLifecycle({
            by: "dispatch-batch",
            dispatchIds: [
              ...Array.from({ length: 101 }, (_, index) => `missing-${index}`),
              "d-done",
              "d-cancel",
              "d-supersede",
              "d-retire",
              "d-replace",
              "d-archive",
              "d-orphan-rev",
              "d-arch-rev",
              "d-unk",
            ],
          }),
          closed,
        );
        assert.ok(closed.status === "ready");
        assert.deepEqual(
          closed.rows.map((row) => [row.attemptGroupId, row.groupPhase, row.ruling, row.successor.admissible]),
          [
            ["d-done", "closed", null, false],
            ["d-cancel", "closed", null, false],
            ["d-supersede", "closed", null, false],
            ["d-retire", "closed", null, false],
            ["d-replace", "closed", null, false],
            ["d-archive", "closed", null, false],
            ["d-orphan-rev", "closed", null, false],
            ["d-arch-rev", "closed", null, false],
            ["d-unk", "closed", null, false],
          ],
        );
      } finally {
        second.projection.close();
        await second.store.drain();
      }
    });
  });

  test("backfill selects only lifecycle inputs in bounded revision pages and batches all seven models", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      const repoId = "pglite-dispatch-lifecycle-paged",
        scope = { tenantId: "t", projectId: "p", policyEpoch: 1 },
        storage = { backend: "pglite" as const, dataDir: join(rootDir, "database"), scope },
        backend = await createPGliteStorageBackend({ repoId, storage });
      try {
        const template = history()[0]!,
          historical = taskTerminalLifecycleHistory(),
          unrelated = historical.find((event) => event.schema === "task-event/v1" && !isDispatchLifecycleInput(event))!,
          prefix = Array.from({ length: 501 }, (_, index) => ({
            ...template,
            payload: {
              ...template.payload,
              dispatchId: `paged-dispatch-${index}`,
              runtimeSessionId: `paged-session-${index}`,
            },
          })),
          wrongSchema = { ...template, schema: "task-event/v1" },
          events = [...prefix.flatMap((event) => [unrelated, event]), wrongSchema, ...historical].map(
            (event, index) => ({
              ...event,
              workspaceRevision: index + 1,
              opId: `paged-op-${index}`,
              eventId: `paged-event-${index}`,
            }),
          ),
          selected = events.filter(isDispatchLifecycleInput),
          revisions = selected.map((event) => event.workspaceRevision),
          readers = ["person-reader"];
        await withPostgresTransaction(
          backend.pool,
          async (client) => {
            await client.query(
              "INSERT INTO ha_repo_heads (tenant_id, project_id, repo_id, policy_epoch) VALUES ($1,$2,$3,$4)",
              [scope.tenantId, scope.projectId, repoId, scope.policyEpoch],
            );
            await client.query(
              `INSERT INTO ha_events
               (tenant_id,project_id,repo_id,policy_epoch,readers,revision,op_id,event_id,event_type,event_digest,occurred_at,event_json)
             SELECT $1,$2,$3,$4,$5, (event->>'workspaceRevision')::bigint, event->>'opId', event->>'eventId',
                    event->>'type', 'fixture', event->>'occurredAt', event::text
             FROM jsonb_array_elements($6::jsonb) AS event`,
              [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, readers, JSON.stringify(events)],
            );
            await client.query(
              `INSERT INTO ha_projection_meta (tenant_id,project_id,policy_epoch,schema_version,dispatch_lifecycle_version)
             VALUES ($1,$2,$3,1,$4)`,
              [scope.tenantId, scope.projectId, scope.policyEpoch, DISPATCH_LIFECYCLE_MODEL_VERSION - 1],
            );
            for (const event of selected) await projectPgDispatchLifecycle(client, { ...scope, readers }, event);
          },
          scope,
        );
        const readModels = async () =>
          (
            await backend.pool.query<{ model: string }>(
              `SELECT model,entity_id,owner_id,workspace_revision,readers,value FROM ha_projection_values
             WHERE model = ANY($1::text[]) ORDER BY model,entity_id,owner_id`,
              [LIFECYCLE_MODELS],
            )
          ).rows;
        const expected = await readModels();
        assert.deepEqual([...new Set(expected.map(({ model }) => model))].sort(), [...LIFECYCLE_MODELS].sort());

        const pages: number[][] = [],
          cursorParams: unknown[] = [],
          projectionQueries: { sql: string; parameterCount: number }[] = [];
        const folded = await withPostgresTransaction(
          backend.pool,
          async (client) => {
            const query = t.mock.method(
              client,
              "query",
              new Proxy(client.query, {
                async apply(target, thisArg, args: [string, unknown[]?]) {
                  const [sql, values] = args,
                    result = await Reflect.apply(target, thisArg, args);
                  if (sql.includes("FROM ha_events")) {
                    pages.push(result.rows.map((row: { revision: string | number }) => Number(row.revision)));
                    cursorParams.push(values?.[3]);
                  }
                  if (sql.includes("ha_projection_values")) {
                    projectionQueries.push({ sql, parameterCount: values?.length ?? 0 });
                  }
                  return result;
                },
              }),
            );
            try {
              return await backfillPgDispatchLifecycle(client, scope, repoId);
            } finally {
              query.mock.restore();
            }
          },
          scope,
        );
        assert.deepEqual(
          pages.map((page) => page.length),
          [500, revisions.length - 500, 0],
        );
        assert.deepEqual(pages.flat(), revisions, "SQL excludes noise and returns each matching revision exactly once");
        assert.deepEqual(cursorParams.map(Number), [0, revisions[499], revisions.at(-1)]);
        assert.equal(folded, revisions.length);
        assert.match(projectionQueries[0]!.sql, /^DELETE FROM ha_projection_values/);
        const writes = projectionQueries.slice(1);
        assert.ok(writes.length > 0 && writes.length < expected.length);
        for (const { sql, parameterCount } of writes) {
          assert.match(sql, /^INSERT INTO ha_projection_values/);
          assert.ok(parameterCount > 9, "a buffered INSERT writes multiple rows");
        }
        assert.deepEqual(await readModels(), expected);
        const version = await backend.pool.query<{ dispatch_lifecycle_version: number }>(
          "SELECT dispatch_lifecycle_version FROM ha_projection_meta",
        );
        assert.deepEqual(version.rows, [{ dispatch_lifecycle_version: DISPATCH_LIFECYCLE_MODEL_VERSION }]);
      } finally {
        await backend.close();
      }
    });
  });
});
