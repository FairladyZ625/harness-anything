// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import * as storage from "@harness-anything/storage";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import { proposal } from "../store/relation-graph-projection.fixtures.ts";
import { listPgDecisionRows } from "../../src/pg/pg-decision-list.ts";
import { assertDecisionSearchEdges } from "./decision-search-edges.fixture.ts";
import {
  assertPgAuditSkipsUnusedEventReadIndexesAndSummaries,
  assertPgDecisionDocumentSearchTriggerPathFilter,
  assertPgDecisionSearchRebuildBitForBitParity,
} from "./pg-decision-search-rebuild-parity.fixture.ts";
import { join } from "node:path";
import {
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  isDispatchLifecycleInput,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import {
  runtimeEventContentClaims,
  type AgentRuntimeEventV1,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { backfillPgDispatchLifecycle, projectPgDispatchLifecycle } from "../../src/pg/pg-dispatch-lifecycle.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { canonicalEventWritePlan, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import {
  appendTaskTerminalLifecycleHistory,
  history,
  requested,
  snapshot,
  taskTerminalLifecycleHistory,
} from "../store/dispatch-lifecycle.fixtures.ts";
import { ARTIFACT_TIMELINE_COUNT_CAP } from "@harness-anything/kernel";
import {
  artifactRetirementEntry,
  backfillPgArtifactDocuments,
  flushPgArtifactDocuments,
  projectPgArtifactDocument,
  readPgArtifactTimeline,
} from "../../src/pg/pg-artifact-timeline.ts";
import { docBundle } from "../store/task-event-store.fixtures.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-decision-management", () => {
  test(
    "Decision readiness distinguishes pristine scopes from unknown backfill without read-side writes",
    { timeout: 300_000 },
    async (t) => {
      const fixture = await pgRuntimeFixture();
      const pool = new Pool({
        connectionString: fixture.connectionString,
        options: "-c default_transaction_read_only=on",
      });
      try {
        const scope = { tenantId: "empty-decision", projectId: "empty-decision", policyEpoch: 1, readers: ["alice"] };
        const sourceFor = (selected = scope) =>
          storage.createPgStorageBackend({ pool, repoId: "empty-decision", scope: selected }).projection;
        const source = sourceFor();
        const manage = <T>(run: (client: import("pg").PoolClient) => Promise<T>) =>
          storage.withPostgresTransaction(fixture.adminPool, run, scope);
        const assertEmpty = async (projection: typeof source) => {
          for (const filters of [{}, { state: "proposed" as const, limit: 1 }, { search: "needle", limit: 1 }]) {
            const result = await projection.listDecisions(filters);
            assert.equal(result.status, "ready");
            assert.equal(result.watermark, 0);
            assert.equal(result.sourceRevision, 0);
            assert.deepEqual(result.decisions, []);
          }
          assert.deepEqual(await projection.listDecisionAgendaPage({ state: "proposed", limit: 1 }), {
            status: "ready",
            watermark: 0,
            sourceRevision: 0,
            decisions: [],
            page: { limit: 1, cursor: null, nextCursor: null },
          });
        };
        const assertPending = async () => {
          for (const filters of [{}, { state: "proposed" as const, limit: 1 }, { search: "needle", limit: 1 }])
            await assert.rejects(() => source.listDecisions(filters), { code: "projection_pending" });
          await assert.rejects(() => source.listDecisionAgendaPage({ state: "proposed", limit: 1 }), {
            code: "projection_pending",
          });
        };
        await t.test(
          "a new native PG backend serves empty lists, search and agenda before the first event",
          async () => {
            await assertEmpty(source);
            await assertEmpty(sourceFor());
            assert.equal((await manage((client) => client.query("SELECT * FROM ha_decision_read_status"))).rowCount, 0);
          },
        );
        // Fully populated scalar/search fields do not establish management completion
        // when an older scope has no summary, even if the reader cannot see its owner.
        await manage(async (client) => {
          await client.query(
            `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,decision_id,workspace_revision,readers,value)
            VALUES($1,$2,$3,'dec_existing',1,ARRAY['bob'],$4::jsonb)`,
            [
              scope.tenantId,
              scope.projectId,
              scope.policyEpoch,
              JSON.stringify(reduceDecisionDocument(null, proposal(1, "dec_existing"))),
            ],
          );
          await client.query("UPDATE ha_decisions SET search_ready=true");
          await client.query("DELETE FROM ha_decision_read_status");
        });
        await t.test(
          "an older nonempty scope with no summary stays pending regardless of filters or ACL",
          assertPending,
        );
        await t.test("another tenant, project or policy epoch remains empty and ready", async () => {
          for (const other of [
            { ...scope, tenantId: "another-tenant" },
            { ...scope, projectId: "another-project" },
            { ...scope, policyEpoch: 2 },
          ])
            await assertEmpty(sourceFor(other));
        });
        await t.test("an explicit unknown summary is pending even without owners", async () => {
          await manage(async (client) => {
            await client.query("DELETE FROM ha_decisions");
            await client.query(
              "INSERT INTO ha_decision_read_status(tenant_id,project_id,policy_epoch) VALUES($1,$2,$3)",
              [scope.tenantId, scope.projectId, scope.policyEpoch],
            );
          });
          await assertPending();
          await manage((client) => client.query("UPDATE ha_decision_read_status SET scalar_pending=0"));
          await assert.rejects(() => source.listDecisions({ search: "needle", limit: 1 }), {
            code: "projection_pending",
          });
          await manage((client) => client.query("UPDATE ha_decision_read_status SET search_pending=0"));
          await assertEmpty(source);
        });
      } finally {
        await pool.end();
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  test("public management backfill completes a previous-writer Decision search expansion", async () => {
    const backfill = storage.backfillPgDecisionSearchPage;
    assert.equal(typeof backfill, "function", "deployment must import the management entry from the public package");
    const fixture = await pgRuntimeFixture();
    try {
      const scope = { tenantId: "public-decision-upgrade", projectId: "public-decision-upgrade", policyEpoch: 1 };
      const value = { ...reduceDecisionDocument(null, proposal(1, "dec_template")), title: "needle" };
      await storage.withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,decision_id,workspace_revision,value)
          SELECT $1,$2,$3,'dec_'||n,1,$4::jsonb||jsonb_build_object('decisionId','dec_'||n) FROM generate_series(1,130)n`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, JSON.stringify(value)],
          );
        },
        scope,
      );
      await storage.withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          const keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
          await client.query(
            `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest)
          VALUES($1,$2,$3,'public-decision-upgrade',130,'fixture','fixture','fixture')`,
            keys,
          );
          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
          VALUES($1,$2,$3,5,130,130)`,
            keys,
          );
        },
        scope,
      );
      const source = storage.createPgTaskProjectionSource({
        pool: fixture.pool,
        scope,
        repoId: "public-decision-upgrade",
        ownsPool: false,
      });
      assert.deepEqual(
        (await source.readDecisions(["dec_1", "dec_2", "dec_1"], false)).decisions.map(
          (decision) => decision.decisionId,
        ),
        ["dec_1", "dec_2"],
      );
      assert.deepEqual(
        (await source.readDecisions(["dec_2", "dec_1", "dec_2"], false)).decisions.map(
          (decision) => decision.decisionId,
        ),
        ["dec_2", "dec_1"],
      );
      await assert.rejects(() => source.listDecisions({ search: "needle", limit: 1 }), { code: "projection_pending" });
      const manage = <T>(run: (client: import("pg").PoolClient) => Promise<T>) =>
        storage.withPostgresTransaction(fixture.adminPool, run, scope);
      const rollback = new Error("interrupt public backfill");
      await assert.rejects(
        manage(async (client) => {
          assert.deepEqual(await backfill(client, scope), { processed: 64, done: false });
          throw rollback;
        }),
        (e) => e === rollback,
      );
      assert.equal(
        (await manage((client) => client.query("SELECT count(*)::integer AS n FROM ha_decisions WHERE search_ready")))
          .rows[0]!.n,
        0,
      );
      const pages = [];
      for (;;) {
        const page = await storage.withPostgresTransaction(
          fixture.adminPool,
          (client) => backfill(client, scope),
          scope,
        );
        pages.push(page.processed);
        if (page.done) break;
      }
      assert.deepEqual(pages, [64, 64, 2, 0]);
      const count = async () =>
        (await manage((client) => client.query("SELECT scalar_pending,search_pending FROM ha_decision_read_status")))
          .rows[0]!;
      assert.deepEqual(await count(), { scalar_pending: "0", search_pending: "0" });
      assert.equal((await source.listDecisions({ search: "needle", limit: 1 })).decisions.length, 1);
      // An expanded database serving the previous writer already has a ready search index.
      await manage((client) =>
        client.query("UPDATE ha_decisions SET list_summary=NULL,review_summary=NULL WHERE decision_id='dec_1'"),
      );
      assert.deepEqual(await count(), { scalar_pending: "0", search_pending: "0" });
      assert.equal((await source.listDecisions({})).decisions.length, 130);
      await assert.rejects(() => source.listDecisions({}, "summary"), { code: "projection_pending" });
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 1, done: false });
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 0, done: true });
      assert.equal((await source.listDecisions({}, "summary")).decisions.length, 130);
      await manage((client) => client.query("UPDATE ha_decisions SET value=value WHERE decision_id='dec_1'"));
      assert.deepEqual(await count(), { scalar_pending: "0", search_pending: "1" });
      await assert.rejects(
        manage(async (client) => {
          await backfill(client, scope);
          throw rollback;
        }),
        (e) => e === rollback,
      );
      assert.equal((await count()).search_pending, "1");
      await manage((client) => client.query("DELETE FROM ha_decisions WHERE decision_id='dec_1'"));
      assert.equal((await count()).search_pending, "0");
      // An old installation can have fully ready owners but no summary. Its first
      // page only initializes unknown state; it must not scan while holding that key.
      await manage((client) => client.query("DELETE FROM ha_decision_read_status"));
      assert.deepEqual(
        await manage((client) =>
          backfill(
            new Proxy(client, {
              get(target, key) {
                if (key !== "query") return Reflect.get(target, key);
                return (...args: unknown[]) => {
                  assert.ok(
                    !String(args[0]).includes("SELECT EXISTS("),
                    "initialization must commit before history scan",
                  );
                  return Reflect.apply(target.query, target, args);
                };
              },
            }),
            scope,
          ),
        ),
        { processed: 0, done: false },
      );
      // Pin completion after its scan and observe the previous writer waiting on
      // the publication row, then release it without losing the pending transition.
      const peers = new Pool({
        host: "127.0.0.1",
        port: fixture.port,
        user: "postgres",
        database: fixture.database,
        max: 2,
      });
      const locked = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>(),
        pidReady = Promise.withResolvers<number>();
      const management = manage(async (client) => {
        assert.deepEqual(await backfill(client, scope), { processed: 0, done: true });
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const writer = storage.withPostgresTransaction(
        peers,
        async (client) => {
          pidReady.resolve((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
          await client.query("UPDATE ha_decisions SET value=value WHERE decision_id='dec_2'");
        },
        scope,
      );
      try {
        const pid = await pidReady.promise;
        for (;;) {
          const state = (await peers.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0];
          if (state?.wait_event_type === "Lock") break;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        release.resolve();
        await management;
        await writer;
        await peers.end();
      }
      assert.equal((await count()).search_pending, "1");
      await assert.rejects(() => source.listDecisions({ search: "needle", limit: 1 }), { code: "projection_pending" });
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 1, done: false });
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 0, done: true });
      // Commit a real previous-writer transition after management's empty snapshot.
      // It must not wait on a management scan lock, nor be overwritten by completion.
      let raced = false;
      const page = await manage((client) =>
        backfill(
          new Proxy(client, {
            get(target, key) {
              if (key !== "query") {
                const value: unknown = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
              }
              return async (...args: unknown[]) => {
                const result = await Reflect.apply(target.query, target, args);
                if (!raced && typeof args[0] === "string" && args[0].includes("SELECT EXISTS(")) {
                  raced = true;
                  await storage.withPostgresTransaction(
                    fixture.pool,
                    async (writer) => {
                      await writer.query("SET LOCAL statement_timeout='1s'");
                      await writer.query("UPDATE ha_decisions SET value=value WHERE decision_id='dec_2'");
                    },
                    scope,
                  );
                }
                return result;
              };
            },
          }),
          scope,
        ),
      );
      assert.ok(raced);
      assert.deepEqual(page, { processed: 0, done: false });
      assert.equal((await count()).search_pending, "1");
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 1, done: false });
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 0, done: true });
      // Schema installation itself must grant the previous runtime before its new
      // trigger becomes active, without waiting for the later reader grant step.
      await fixture.adminPool.query("REVOKE ALL ON ha_decision_read_status FROM ha_runtime,ha_migrator");
      const owner = await fixture.adminPool.connect();
      try {
        await owner.query("SET ROLE ha_schema_owner");
        await storage.ensurePgProjectionSchema(owner);
      } finally {
        await owner.query("RESET ROLE");
        owner.release();
      }
      await storage.withPostgresTransaction(
        fixture.pool,
        (client) => client.query("UPDATE ha_decisions SET value=value WHERE decision_id='dec_2'"),
        scope,
      );
      assert.equal((await count()).search_pending, "1");
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 1, done: false });
      const other = { ...scope, projectId: "other-project" };
      const isolated = await storage.withPostgresTransaction(
        fixture.pool,
        (client) => client.query("SELECT * FROM ha_decision_read_status"),
        other,
      );
      assert.equal(isolated.rowCount, 0);
      assert.deepEqual(await manage((client) => backfill(client, scope)), { processed: 0, done: true });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("PostgreSQL Decision summaries select one page without fetching big authored documents", async (t) => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "decision-summary-scale", projectId: "decision-summary-scale", policyEpoch: 1 },
      keys = [scope.tenantId, scope.projectId, scope.policyEpoch],
      state = reduceDecisionDocument(null, proposal(1, "dec_TEMPLATE"));
    try {
      await storage.withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,decision_id,workspace_revision,value)
             SELECT $1,$2,$3,'dec_'||lpad(n::text,4,'0'),1,$4::jsonb FROM generate_series(1,1000)n`,
            [...keys, JSON.stringify(state)],
          );
          await client.query(
            `INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,model,entity_id,workspace_revision,value)
             SELECT $1,$2,$3,'document','decisions/decision-dec_'||lpad(n::text,4,'0')||'/decision.md',
             1,json_build_object('body', repeat('authored body ',4096))::text FROM generate_series(1,1000)n`,
            keys,
          );
          await client.query("UPDATE ha_decision_read_status SET scalar_pending=0");
        },
        scope,
      );
      await storage.withPostgresTransaction(
        fixture.pool,
        async (client) => {
          const queries: string[] = [],
            counted = new Proxy(client, {
              get(target, key) {
                if (key !== "query") return Reflect.get(target, key);
                return (...args: unknown[]) => {
                  queries.push(String(args[0]));
                  return Reflect.apply(target.query, target, args);
                };
              },
            }),
            start = performance.now(),
            result = await listPgDecisionRows(counted, scope, "decision-summary-scale", {}, "summary");
          t.diagnostic(
            JSON.stringify({ rows: result.decisions.length, elapsedMs: performance.now() - start, queries }),
          );
          assert.equal(result.decisions.length, 1000);
          assert.deepEqual(result.decisions[0]?.chosen, [{ id: "CH1", text: "Use events" }]);
          assert.equal(queries.length, 1, "readiness and the page share one query");
          assert.match(queries[0]!, /SELECT decision_id,workspace_revision,list_summary AS value/u);
          assert.ok(queries.every((sql) => !/ha_(projection_values|relations|content_blobs)/u.test(sql)));
        },
        scope,
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-decision-search-edges", () => {
  test("PG positions retain SQLite's complete Unicode61 literal phrase contract", async () => {
    const fixture = await pgRuntimeFixture();
    try {
      await assertDecisionSearchEdges(fixture.adminPool, "postgres");
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("rebuildPgDecisionSearchAll matches per-decision refreshPgDecisionSearch bit-for-bit on PG and openGauss fallback", async () => {
    await assertPgDecisionSearchRebuildBitForBitParity(pgRuntimeFixture);
  });

  test("ha_decision_document_search_invalidate/delete triggers filter non-decision document paths", async () => {
    await assertPgDecisionDocumentSearchTriggerPathFilter(pgRuntimeFixture);
  });

  test("auditPgProjectionRows skips unused event read indexes and default event summaries while keeping full parity", async () => {
    await assertPgAuditSkipsUnusedEventReadIndexesAndSummaries(pgRuntimeFixture);
  });
});

describe("pg-dispatch-lifecycle", () => {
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

  test("PostgreSQL dispatch lifecycle invariants", async (t) => {
    const fixture = await pgRuntimeFixture();
    const clearTables = async () => {
      await fixture.adminPool.query(
        "TRUNCATE ha_projection_values, ha_task_snapshots, ha_projection_meta, ha_events, ha_repo_heads, ha_content_blobs, ha_command_outcomes CASCADE",
      );
    };
    try {
      await t.test(
        "a projection without the lifecycle model is pending, then refolded by the same reducer",
        async () => {
          await clearTables();
          const rootDir = join(fixture.root, "workspace-1"),
            repoId = "pg-dispatch-lifecycle",
            scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
            storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope },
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
              online.active.rows.map((row) => [
                row.attemptGroupId,
                row.attempt.dispatchId,
                row.policy.capacityDisposition,
              ]),
              [
                ["dispatch-a", "dispatch-a2", "busy"],
                ["dispatch-b", "dispatch-b", "recovering"],
              ],
            );
            append(first.store, requested("dispatch-a3", "session-a3", "dispatch-a"));
            const after = snapshot(first.projection);
            assert.deepEqual(rowsOf(after), rowsOf(online));
            online = after;
          } finally {
            first.projection.close();
            await first.store.drain();
          }

          const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
          await fixture.adminPool.query("DELETE FROM ha_projection_values WHERE model = ANY($1::text[])", [
            LIFECYCLE_MODELS,
          ]);
          await fixture.adminPool.query("UPDATE ha_projection_meta SET dispatch_lifecycle_version=0");
          const read = await backend.projection.readDispatchLifecycle({ by: "active", limit: 10 });
          assert.equal(read.status, "pending");

          const second = open();
          try {
            assert.deepEqual(snapshot(second.projection), online);
          } finally {
            second.projection.close();
            await second.store.drain();
          }
        },
      );

      await t.test(
        "terminal task events close stopped historical groups, clean dispatch-lifecycle-task, and refold on upgrade",
        async () => {
          await clearTables();
          const rootDir = join(fixture.root, "workspace-2"),
            repoId = "pg-dispatch-lifecycle-terminal",
            scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
            storage = { backend: "postgres" as const, connectionString: fixture.connectionString, scope },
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

          const taskIndexRows = await fixture.adminPool.query<{ entity_id: string; owner_id: string }>(
            "SELECT entity_id, owner_id FROM ha_projection_values WHERE model='dispatch-lifecycle-task' ORDER BY entity_id",
          );
          assert.deepEqual(taskIndexRows.rows, [
            { entity_id: "d-live", owner_id: "task-live" },
            { entity_id: "d-live-rev", owner_id: "task-live-rev" },
            { entity_id: "d-nonterm", owner_id: "task-nonterm" },
          ]);

          const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
          await fixture.adminPool.query("DELETE FROM ha_projection_values WHERE model = 'dispatch-lifecycle-task'");
          await fixture.adminPool.query("UPDATE ha_projection_meta SET dispatch_lifecycle_version=10");
          assert.equal((await backend.projection.readDispatchLifecycle({ by: "active", limit: 10 })).status, "pending");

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
        },
      );

      await t.test(
        "backfill selects only lifecycle inputs in bounded revision pages and batches all seven models",
        async () => {
          await clearTables();
          const repoId = "pg-dispatch-lifecycle-paged",
            scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
            template = history()[0]!,
            historical = taskTerminalLifecycleHistory(),
            unrelated = historical.find(
              (event) => event.schema === "task-event/v1" && !isDispatchLifecycleInput(event),
            )!,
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
            fixture.pool,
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
              await fixture.adminPool.query<{ model: string }>(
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
            fixture.pool,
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
          assert.deepEqual(pages.flat(), revisions);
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
          const version = await fixture.adminPool.query<{ dispatch_lifecycle_version: number }>(
            "SELECT dispatch_lifecycle_version FROM ha_projection_meta",
          );
          assert.deepEqual(version.rows, [{ dispatch_lifecycle_version: DISPATCH_LIFECYCLE_MODEL_VERSION }]);
        },
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-artifact-timeline", () => {
  const base = { tenantId: "t", projectId: "p", policyEpoch: 1 },
    html = { mediaType: "text/html", policyId: "opaque-textual-whole-file/v1", size: 7 },
    markdown = { mediaType: "text/markdown", policyId: "markdown-body-replaceable/v1", size: 9 };

  const byCodePoint = (left: string, right: string): number => {
    const leftPoints = [...left],
      rightPoints = [...right];
    for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
      const leftPoint = leftPoints[index]!.codePointAt(0)!,
        rightPoint = rightPoints[index]!.codePointAt(0)!;
      if (leftPoint !== rightPoint) return leftPoint - rightPoint;
    }
    return leftPoints.length - rightPoints.length;
  };

  test("PostgreSQL artifact timeline index invariants", async (t) => {
    const fixture = await pgRuntimeFixture();
    const clearTables = async () => {
      await fixture.adminPool.query(
        "TRUNCATE ha_artifact_documents, ha_artifact_counts, ha_projection_values, ha_task_snapshots, ha_projection_meta, ha_events, ha_repo_heads, ha_content_blobs, ha_command_outcomes CASCADE",
      );
    };
    try {
      const client = fixture.adminPool;

      await t.test(
        "readers isolate rows and totals, the relative path is package-relative, and readiness gates a partial index",
        async () => {
          await clearTables();
          const scopeA = { ...base, readers: ["a"] },
            scopeB = { ...base, readers: ["b"] },
            scopeAll = { ...base, readers: [] as string[] };
          await projectPgArtifactDocument(
            client,
            scopeA,
            "tasks/pkg-a/artifacts/a.html",
            html,
            "2026-08-01T00:00:00.000Z",
          );
          await projectPgArtifactDocument(
            client,
            scopeB,
            "tasks/pkg-a/artifacts/b.html",
            html,
            "2026-08-02T00:00:00.000Z",
          );
          const pageA = await readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 10 });
          assert.deepEqual(
            pageA.rows.map(({ relative }) => relative),
            ["artifacts/a.html"],
          );
          assert.deepEqual(pageA.counts, { html: 1, md: 0, raw: 0 });
          const pageB = await readPgArtifactTimeline(client, scopeB, { kind: "html", limit: 10 });
          assert.deepEqual(
            pageB.rows.map(({ relative }) => relative),
            ["artifacts/b.html"],
          );
          assert.deepEqual(pageB.counts, { html: 1, md: 0, raw: 0 });
          const pageAll = await readPgArtifactTimeline(client, scopeAll, { kind: "html", limit: 10 });
          assert.equal(pageAll.rows.length, 2);
          assert.deepEqual(pageAll.counts, { html: 2, md: 0, raw: 0 });

          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,schema_version,watermark,source_revision,artifact_index_version)
             VALUES ('t','p',1,'{}','task/v1',5,1,1,0)`,
          );
          await assert.rejects(() => readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 1 }), {
            code: "projection_pending",
          });

          await clearTables();
          await client.query(
            `INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,revision,head_op_id,head_event_digest,head_digest,policy_epoch,readers) VALUES ('t','p','repo',1,'op-1','sha256:x','sha256:x',1,'{}')`,
          );
          await client.query(
            `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,policy_epoch,readers)
             VALUES ('t','p','repo',1,'op-1','ev-1','doc_submitted','{}','sha256:x','2026-08-03T00:00:00.000Z',1,'{}')`,
          );
          await client.query(
            `INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,model,entity_id,owner_id,workspace_revision,value,document_metadata,readers)
             VALUES ('t','p',1,'document','tasks/pkg-a/artifacts/old.html','',1,$1,$2,$3)`,
            [
              "x",
              JSON.stringify({
                path: "tasks/pkg-a/artifacts/old.html",
                size: 9,
                mediaType: "text/html",
                policyId: "opaque-textual-whole-file/v1",
              }),
              ["a"],
            ],
          );
          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,schema_version,watermark,source_revision,artifact_index_version)
             VALUES ('t','p',1,'{}','task/v1',5,1,1,0)`,
          );
          assert.equal(await backfillPgArtifactDocuments(client, base, "repo"), 1);
          const backfilled = await readPgArtifactTimeline(client, scopeA, { kind: "html", limit: 10 });
          assert.deepEqual(
            backfilled.rows.map(({ relative }) => relative),
            ["artifacts/old.html"],
          );
          assert.deepEqual(backfilled.counts, { html: 1, md: 0, raw: 0 });
          assert.equal((await readPgArtifactTimeline(client, scopeB, { kind: "html", limit: 10 })).rows.length, 0);
        },
      );

      await t.test(
        "catch-up backfills a pre-index projection before serving and a cold rebuild discards dirty rows",
        async () => {
          await clearTables();
          const rootDir = join(fixture.root, "workspace-timeline"),
            repoId = "pg-artifact-timeline",
            storage = {
              backend: "postgres" as const,
              connectionString: fixture.connectionString,
              materialize: false,
              scope: { tenantId: "t", projectId: "p", policyEpoch: 1 },
            },
            target = "tasks/task-artifact-fixture/artifacts/parity.md",
            open = () => {
              const store = makeTaskEventStore({ repoId, rootDir, storage }),
                projection = makeTaskProjection({ rootDir, eventStore: store, storage });
              return { store, projection };
            };
          const first = open();
          try {
            first.store.append(docBundle(first.store, "# Parity artifact\n", 1, "artifact-one", target));
            const page = first.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
            assert.deepEqual(
              page.rows.map(({ relative }) => relative),
              ["artifacts/parity.md"],
            );
            assert.deepEqual(page.counts, { html: 0, md: 1, raw: 0 });
          } finally {
            first.projection.close();
            await first.store.drain();
          }
          await client.query(
            `INSERT INTO ha_artifact_documents
             (tenant_id, project_id, policy_epoch, all_readers, reader, readers, path, package_dir, relative, kind, sort_ms, occurred_at, size_bytes)
           VALUES ('t','p',1,true,'','{}','tasks/task-x/artifacts/bogus.html','task-x','artifacts/bogus.html','html',-1,'2026-08-01T00:00:00.000Z',7)`,
          );
          await client.query("UPDATE ha_artifact_counts SET total=99 WHERE kind='md'");
          await client.query("UPDATE ha_projection_meta SET artifact_index_version=0");
          const second = open();
          try {
            second.projection.catchUp();
            const repaired = second.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
            assert.deepEqual(
              repaired.rows.map(({ relative }) => relative),
              ["artifacts/parity.md"],
            );
            assert.deepEqual(repaired.counts, { html: 0, md: 1, raw: 0 });
            assert.equal(second.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 0);
          } finally {
            second.projection.close();
            await second.store.drain();
          }
          await client.query(
            `INSERT INTO ha_artifact_documents
             (tenant_id, project_id, policy_epoch, all_readers, reader, readers, path, package_dir, relative, kind, sort_ms, occurred_at, size_bytes)
           VALUES ('t','p',1,true,'','{}','tasks/task-x/artifacts/bogus.html','task-x','artifacts/bogus.html','html',-1,'2026-08-01T00:00:00.000Z',7)`,
          );
          await client.query("UPDATE ha_artifact_counts SET total=99 WHERE kind='md'");
          const third = open();
          try {
            assert.equal(third.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 1);
            third.projection.rebuild();
            const rebuilt = third.projection.readArtifactTimelinePage({ kind: "md", limit: 10 });
            assert.deepEqual(
              rebuilt.rows.map(({ relative }) => relative),
              ["artifacts/parity.md"],
            );
            assert.deepEqual(rebuilt.counts, { html: 0, md: 1, raw: 0 });
            assert.equal(third.projection.readArtifactTimelinePage({ kind: "html", limit: 10 }).rows.length, 0);
          } finally {
            third.projection.close();
            await third.store.drain();
          }
        },
      );

      await t.test("retirement, reclassification, sparse readers, binary/non-BMP order, and union cap", async () => {
        await clearTables();
        const scope = { ...base, readers: ["a"] },
          target = "tasks/pkg-a/artifacts/report.html";
        await projectPgArtifactDocument(client, scope, target, html, "2026-08-01T00:00:00.000Z");
        await projectPgArtifactDocument(client, scope, target, markdown, "2026-08-02T00:00:00.000Z");
        assert.deepEqual((await readPgArtifactTimeline(client, scope, { kind: "html", limit: 10 })).counts, {
          html: 0,
          md: 1,
          raw: 0,
        });
        await flushPgArtifactDocuments(client, scope, [artifactRetirementEntry(target)!]);
        assert.deepEqual((await readPgArtifactTimeline(client, scope, { kind: "md", limit: 10 })).counts, {
          html: 0,
          md: 0,
          raw: 0,
        });

        await clearTables();
        const occurredAt = "2026-08-01T00:00:00.000Z",
          names = ["Z.html", "a.html", "Ä.html", "ä.html", "A.html", "z.html"];
        for (const name of names)
          await projectPgArtifactDocument(
            client,
            { ...base, readers: [] },
            `tasks/pkg-a/artifacts/${name}`,
            html,
            occurredAt,
          );
        const seen: string[] = [];
        let cursor: { occurredAt: string; relative: string; packageDir: string } | undefined;
        for (let page = 0; page < names.length + 1; page += 1) {
          const read = await readPgArtifactTimeline(
            client,
            { ...base, readers: [] },
            { kind: "html", limit: 2, ...(cursor ? { after: cursor } : {}) },
          );
          seen.push(...read.rows.map(({ relative }) => relative));
          if (!read.hasMore) break;
          const last = read.rows.at(-1)!;
          cursor = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
        }
        assert.deepEqual(seen, names.map((name) => `artifacts/${name}`).sort(byCodePoint));

        await clearTables();
        await projectPgArtifactDocument(
          client,
          { ...base, readers: ["*"] },
          "tasks/pkg-a/artifacts/star.html",
          html,
          "2026-08-01T00:00:00.000Z",
        );
        await projectPgArtifactDocument(
          client,
          { ...base, readers: ["a"] },
          "tasks/pkg-a/artifacts/a.html",
          html,
          "2026-08-02T00:00:00.000Z",
        );
        const literalStar = await readPgArtifactTimeline(
          client,
          { ...base, readers: ["*"] },
          { kind: "html", limit: 10 },
        );
        assert.deepEqual(
          literalStar.rows.map(({ relative }) => relative),
          ["artifacts/star.html"],
        );
        assert.deepEqual(literalStar.counts, { html: 1, md: 0, raw: 0 });

        await clearTables();
        const entries = Array.from({ length: ARTIFACT_TIMELINE_COUNT_CAP + 1 }, (_, index) => ({
          path: `tasks/pkg-a/artifacts/doc-${String(index).padStart(4, "0")}.html`,
          readers: ["a"],
          kind: "html" as const,
          sortMs: -Date.parse(occurredAt),
          occurredAt,
          sizeBytes: 7,
        }));
        await flushPgArtifactDocuments(client, { ...base, readers: ["a"] }, entries);
        assert.equal(
          (await readPgArtifactTimeline(client, { ...base, readers: ["a"] }, { kind: "html", limit: 1 })).counts.html,
          ARTIFACT_TIMELINE_COUNT_CAP + 1,
        );
        assert.equal(
          (await readPgArtifactTimeline(client, { ...base, readers: ["a", "b"] }, { kind: "html", limit: 1 })).counts
            .html,
          ARTIFACT_TIMELINE_COUNT_CAP,
        );

        await clearTables();
        const nonBmp = [
          { name: "a.html", reader: "r1" },
          { name: "\uE000.html", reader: "r1" },
          { name: "\uFFFF.html", reader: "r2" },
          { name: "\u{10000}.html", reader: "r1" },
        ];
        for (const document of nonBmp)
          await projectPgArtifactDocument(
            client,
            { ...base, readers: [document.reader] },
            `tasks/pkg-a/artifacts/${document.name}`,
            html,
            occurredAt,
          );
        const nonBmpSeen: string[] = [];
        let nbCursor: { occurredAt: string; relative: string; packageDir: string } | undefined;
        for (let page = 0; page < nonBmp.length; page += 1) {
          const read = await readPgArtifactTimeline(
            client,
            { ...base, readers: ["r1", "r2"] },
            { kind: "html", limit: 2, ...(nbCursor ? { after: nbCursor } : {}) },
          );
          nonBmpSeen.push(...read.rows.map(({ relative }) => relative));
          if (!read.hasMore) break;
          const last = read.rows.at(-1)!;
          nbCursor = { occurredAt: last.occurredAt, relative: last.relative, packageDir: last.packageDir };
        }
        assert.deepEqual(nonBmpSeen, nonBmp.map(({ name }) => `artifacts/${name}`).sort(byCodePoint));
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
