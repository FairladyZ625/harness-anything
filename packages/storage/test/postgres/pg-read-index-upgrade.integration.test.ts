// harness-test-tier: integration
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { Pool, type PoolClient } from "pg";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { taskLifecycleWritePlan, type CanonicalEventV1, canonicalEventEntityRefs } from "@harness-anything/kernel";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { canonicalEventWritePlan, type CanonicalWriteBundle } from "../../src/store/task-event-store.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { grantPgProjectionRuntimeAccess } from "../../src/pg/pg-projection-schema.ts";
import { rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { backfillPgEntityDeclarationPage } from "../../src/pg/pg-entity-declaration-catchup.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../../src/postgres/scope-schema.ts";
import { eventAt, bundle } from "../store/task-event-store.fixtures.ts";
import { appendBootstrapQueryFixture } from "./query-bootstrap.fixture.ts";
import { appendQueryParityFixtures } from "./pg-query-parity.fixture.ts";
import { appendRuntimeQueryFixtures } from "./pg-runtime-query-parity.fixture.ts";
import { appendGraphQueryFixtures } from "./pg-complete-query-parity.fixture.ts";
import { runtimeProviderEvents } from "../runtime-provider-bytes.assertions.ts";
import { compileFactWrite } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  canonicalEventFleetSummary,
  canonicalEventSummary,
} from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  backfillPgDefaultEventSummaries,
  backfillPgDefaultEventSummariesPage,
  contractPgEventSummaryIndex,
} from "../../src/pg/pg-event-read-index-migration.ts";
import { fact } from "../store/relation-graph-projection.fixtures.ts";
import path from "node:path";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import {
  createPgTaskProjectionSource,
  ensurePgProjectionSchema,
  materializePgProjectionEvents,
} from "../../src/pg/index.ts";
import { putPgProjectionValue, deletePgProjectionValue } from "../../src/pg/pg-projection-values.ts";
import { v5Documents, v5PutDocument } from "./pg-v5-document-client.fixture.ts";
import { readFileSync } from "node:fs";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-read-index-upgrade", () => {
  test(
    "external PG release sequence upgrades populated read indexes before reader handoff",
    { timeout: 300_000 },
    async (t) => {
      const fixture = await pgRuntimeFixture(),
        repoId = "read-index-upgrade",
        scope = { tenantId: "upgrade", projectId: "upgrade", policyEpoch: 1, readers: [] },
        roles = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles,
        { eventStore, projection } = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
        events: CanonicalEventV1[] = [],
        blobs = new Map<string, Uint8Array>(),
        keys = [scope.tenantId, scope.projectId, scope.policyEpoch],
        manage = <T>(operation: (client: PoolClient) => Promise<T>) =>
          withPostgresTransaction(fixture.adminPool, operation, scope),
        append = async (candidate: CanonicalWriteBundle) => {
          await eventStore.append(candidate, events.length, { repoId, holderId: "upgrade", epoch: 1 });
          events.push(candidate.event);
          for (const blob of candidate.blobs)
            blobs.set(blob.sha256, typeof blob.body === "string" ? new TextEncoder().encode(blob.body) : blob.body);
        },
        read = async () => ({
          cut: await projection.readCut(),
          sessions: await projection.readRuntimeSessions({ unsettledOnly: true }),
          task: await projection.readRuntimeSessionsForTask("task-parity"),
          pins: await projection.listPinnedEntities(),
          intervals: await projection.readLeaseIntervals("task-parity"),
          fact: await projection.readFactGraph("F-11111111"),
          dispatches: await projection.readRuntimeDispatchesBySession("runtime-query-session"),
          event: await projection.readTaskEventExists("task-parity"),
        });
      try {
        const lifecycle = lifecycleFixture({ taskId: "task-parity", executionId: "execution-parity" });
        for (const event of lifecycle.events) await append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
        await appendBootstrapQueryFixture(append, () => events.length + 1, lifecycle.events[0]!.actor);
        await appendQueryParityFixtures(append, () => events.length + 1);
        await appendGraphQueryFixtures(append, () => events.length + 1);
        await appendRuntimeQueryFixtures(append, () => events.length + 1);
        const template = runtimeProviderEvents()[0]!;
        assert.equal(template.type, "runtime_session_started");
        if (template.type !== "runtime_session_started") throw new Error("invalid start fixture");
        for (let n = 0; n < 130; n++) {
          const event = {
            ...template,
            eventId: `upgrade-start-${n}`,
            opId: `upgrade-start-${n}`,
            workspaceRevision: events.length + 1,
            payload: {
              ...template.payload,
              runtimeSessionId: `upgrade-session-${n}`,
              taskBinding: { taskId: "task-parity", executionId: "execution-parity" },
            },
          };
          await append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId), blobs: [] });
        }
        const before = await read();
        assert.equal(before.cut.status, "ready");
        assert.ok(before.sessions.length >= 130 && before.pins.length > 0 && before.intervals.length > 0);
        const original = await manage(
          async (client) =>
            (
              await client.query<{ value: string }>(
                "SELECT value FROM ha_projection_values WHERE model='runtime-session' ORDER BY entity_id",
              )
            ).rows,
        );
        // Populated previous-writer state: canonical bytes and generation 5 stay intact;
        // only the newly derived fields/task bindings and declaration watermark are absent.
        await manage(async (client) => {
          await client.query(`UPDATE ha_projection_values SET read_index_version=0,
          runtime_liveness=NULL,runtime_outcome=NULL,order_at=NULL,order_revision=NULL,
          execution_id=NULL,interval_open=NULL,fact_edge=NULL`);
          await client.query(`UPDATE ha_events SET read_index_version=0,event_schema=NULL,
          runtime_session_id=NULL,dispatch_key=NULL,task_index_id=NULL,runtime_session_present=false,runtime_session_unsettled=false`);
          await client.query("DELETE FROM ha_runtime_session_tasks");
          await client.query("DELETE FROM ha_entity_declaration_heads");
          await client.query(
            `REVOKE ALL ON ha_runtime_session_tasks,ha_entity_declaration_heads FROM "${roles.runtime}","${roles.migration}"`,
          );
          await client.query("UPDATE ha_projection_meta SET entity_declaration_watermark=0");
        });
        await assert.rejects(
          withPostgresTransaction(
            fixture.pool,
            (client) => client.query("SELECT 1 FROM ha_runtime_session_tasks LIMIT 0"),
            scope,
          ),
          { code: "42501" },
        );
        // Phase 1 installs expansion only; it must not silently backfill legacy rows.
        await manage(async (client) => {
          await client.query(`SET LOCAL ROLE "${roles.schemaOwner}"`);
          await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
          await grantPgProjectionRuntimeAccess(client);
        });
        for (const operation of [
          () => projection.readRuntimeSessions({ unsettledOnly: true }),
          () => projection.listPinnedEntities(),
          () => projection.readLeaseIntervals("task-parity"),
          () => projection.readFactGraph("F-11111111"),
          () => projection.readTaskEventExists("task-parity"),
        ])
          await assert.rejects(operation(), { code: "projection_pending" });

        const countPending = () =>
            manage(async (client) =>
              Number(
                (
                  await client.query<{ count: string }>(
                    "SELECT count(*) FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND ((model='runtime-session' AND read_index_version<3) OR (model IN ('pin','lease-interval','relation-write') AND read_index_version=0))",
                    keys,
                  )
                ).rows[0]!.count,
              ),
            ),
          batch = (client: PoolClient, kind: "projection" | "event") =>
            client.query<{ processed: number }>(
              kind === "projection"
                ? "SELECT ha_backfill_projection_read_indexes($1,$2,$3) AS processed"
                : "SELECT ha_backfill_event_read_indexes($1,$2,$3,$4) AS processed",
              kind === "projection" ? keys : [...keys, repoId],
            );
        const first = await manage(async (client) => (await batch(client, "projection")).rows[0]!.processed);
        assert.equal(first, 64);
        const remainder = await countPending(),
          interrupted = new Error("rollback read-index batch");
        await assert.rejects(
          manage(async (client) => {
            await batch(client, "projection");
            throw interrupted;
          }),
          (error) => error === interrupted,
        );
        assert.equal(await countPending(), remainder);
        // Previous binary's original-column update uses the actual runtime login.
        await withPostgresTransaction(
          fixture.pool,
          async (client) => {
            await client.query(
              "UPDATE ha_projection_values SET value=value WHERE model='runtime-session' AND entity_id='upgrade-session-129'",
            );
            assert.equal(
              (
                await client.query<{ read_index_version: number }>(
                  "SELECT read_index_version FROM ha_projection_values WHERE model='runtime-session' AND entity_id='upgrade-session-129'",
                )
              ).rows[0]!.read_index_version,
              3,
            );
          },
          scope,
        );
        const pages: Record<string, number[]> = { projection: [first], event: [] };
        for (const kind of ["projection", "event"] as const) {
          for (;;) {
            const processed = await manage(async (client) => (await batch(client, kind)).rows[0]!.processed);
            pages[kind]!.push(processed);
            assert.ok(processed >= 0 && processed <= 64);
            if (processed === 0) break;
          }
        }
        assert.equal(await countPending(), 0);
        await manage(async (client) => {
          assert.equal(
            (
              await client.query(
                "SELECT 1 FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND read_index_version<5 LIMIT 1",
                [...keys, repoId],
              )
            ).rows.length,
            0,
          );
          assert.deepEqual(
            (
              await client.query<{ value: string }>(
                "SELECT value FROM ha_projection_values WHERE model='runtime-session' ORDER BY entity_id",
              )
            ).rows,
            original,
          );
        });
        for (;;) {
          const page = await backfillPgEntityDeclarationPage(fixture.pool, scope, repoId, 64);
          assert.ok(page.processed <= 64);
          if (page.watermark === page.sourceRevision) break;
        }
        assert.deepEqual(await read(), before, "direct current reads after documented handoff");
        await manage((client) =>
          rebuildPgProjection(client, scope, {
            events,
            sourceRevision: events.length,
            readContentBlob: (sha256) => blobs.get(sha256) ?? null,
          }),
        );
        assert.deepEqual(await read(), before, "cold canonical replay preserves the upgraded read results");
        await t.diagnostic(
          `READ_INDEX_RELEASE ${JSON.stringify({ events: events.length, pages, rollback: true, directRead: true, coldReplay: true })}`,
        );
      } finally {
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );

  test("Decision expansion resumes 64-owner batches and repairs an interrupted concurrent index", async () => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "decision-upgrade", projectId: "decision-upgrade", policyEpoch: 1 },
      manage = <T>(f: (client: PoolClient) => Promise<T>) => withPostgresTransaction(fixture.adminPool, f, scope),
      keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
    try {
      await manage(async (client) => {
        await client.query(
          `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,decision_id,workspace_revision,value)
          SELECT $1,$2,$3,'dec_upgrade_'||n,1,'{"state":"proposed"}'::jsonb FROM generate_series(1,130)n`,
          keys,
        );
        // Previous-generation state has original columns but no derived ordering keys.
        await client.query("UPDATE ha_decisions SET decision_sort_key=NULL");
      });
      const batch = () =>
          manage(
            async (client) =>
              (
                await client.query<{ processed: number }>(
                  "SELECT ha_backfill_decision_indexes($1,$2,$3) AS processed",
                  keys,
                )
              ).rows[0]!.processed,
          ),
        pending = () =>
          manage(async (client) =>
            Number(
              (
                await client.query<{ n: string }>(
                  "SELECT count(*) AS n FROM ha_decisions WHERE decision_sort_key IS NULL",
                )
              ).rows[0]!.n,
            ),
          );
      assert.equal(await batch(), 64);
      const rollback = new Error("interrupt decision index page");
      await assert.rejects(
        manage(async (client) => {
          await client.query("SELECT ha_backfill_decision_indexes($1,$2,$3)", keys);
          throw rollback;
        }),
        (e) => e === rollback,
      );
      assert.equal(await pending(), 66);
      assert.equal(await batch(), 64);
      assert.equal(await batch(), 2);
      assert.equal(await batch(), 0);
      await manage(async (client) => {
        await client.query(
          "UPDATE ha_decisions SET value=jsonb_set(value,'{state}','\"in_effect\"') WHERE decision_id='dec_upgrade_1'",
        );
        assert.equal(
          (await client.query("SELECT decision_state FROM ha_decisions WHERE decision_id='dec_upgrade_1'")).rows[0]!
            .decision_state,
          "in_effect",
        );
      });
      const admin = await fixture.adminPool.connect();
      try {
        await admin.query("DROP INDEX ha_decisions_state_order");
        // PostgreSQL itself produces the invalid artifact left by a failed concurrent build.
        await assert.rejects(
          admin.query("CREATE UNIQUE INDEX CONCURRENTLY ha_decisions_state_order ON ha_decisions(decision_state)"),
          { code: "23505" },
        );
        assert.equal(
          (await admin.query("SELECT indisvalid FROM pg_index WHERE indexrelid='ha_decisions_state_order'::regclass"))
            .rows[0]!.indisvalid,
          false,
        );
        await ensurePgProjectionSchema(admin);
        assert.equal(
          (await admin.query("SELECT indisvalid FROM pg_index WHERE indexrelid='ha_decisions_state_order'::regclass"))
            .rows[0]!.indisvalid,
          true,
        );
        await assertOnlineIndexDml(admin, fixture.port, fixture.database, keys);
        assert.equal(
          (await admin.query("SELECT to_regclass('ha_events_summary_pending') AS pending")).rows[0]!.pending,
          null,
          "an empty ledger has no summary work and skips the pending index",
        );
        const repoId = "summary-upgrade",
          { eventStore } = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
          event = eventAt(1);
        await eventStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] }, 0, {
          repoId,
          holderId: "upgrade",
          epoch: 1,
        });
        // A populated previous writer has completed v5, but predates fleet summaries.
        // UPDATE on an empty event table would let the global contraction skip this build.
        await admin.query(
          "UPDATE ha_events SET summary_json=NULL,read_index_version=5 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
          keys,
        );
        assert.deepEqual((await admin.query("SELECT read_index_version,summary_json FROM ha_events")).rows, [
          { read_index_version: 5, summary_json: null },
        ]);
        await assertOnlineIndexDml(admin, fixture.port, fixture.database, keys, true);
        const repositories = await admin.query<{
          tenant_id: string;
          project_id: string;
          policy_epoch: string;
          repo_id: string;
        }>("SELECT tenant_id,project_id,policy_epoch,repo_id FROM ha_repo_heads");
        for (const repo of repositories.rows) {
          const parameters = [repo.tenant_id, repo.project_id, repo.policy_epoch, repo.repo_id];
          while (
            (await admin.query("SELECT ha_backfill_event_read_indexes($1,$2,$3,$4) AS processed", parameters)).rows[0]!
              .processed > 0
          ) {
            // Each committed page advances pending rows; processed=0 publishes this repo's readiness.
          }
        }
        await ensurePgProjectionSchema(admin);
        assert.equal(
          (await admin.query("SELECT to_regclass('ha_events_summary_pending') AS pending")).rows[0]!.pending,
          null,
          "all repositories backfilled and ready contract the pending index",
        );
      } finally {
        admin.release();
      }
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  /** Pin a real concurrent build at PostgreSQL's writer wait, then commit a new writer.
   * No desktop/system services or timed scheduling participate in this test.
   */
  async function assertOnlineIndexDml(
    admin: PoolClient,
    port: number,
    database: string,
    keys: readonly unknown[],
    summary = false,
  ) {
    const index = summary ? "ha_events_summary_pending" : "ha_decisions_state_order";
    const peers = new Pool({ host: "127.0.0.1", port, user: "postgres", database, max: 2 }),
      blocker = await peers.connect(),
      observer = await peers.connect(),
      entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    let holding = false;
    await admin.query(`DROP INDEX IF EXISTS ${index}`);
    const pid = (await admin.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const proxy = new Proxy(admin, {
      get(target, key) {
        if (key === "query")
          return async (sql: string, ...args: unknown[]) => {
            if (sql.startsWith(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}`)) {
              entered.resolve();
              await resume.promise;
            }
            return Reflect.apply(target.query, target, [sql, ...args]);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await admin.query("SET statement_timeout=15000");
    const build = ensurePgProjectionSchema(proxy);
    const insert = async (client: PoolClient, id: string, writerScope = keys) => {
      if (summary) {
        await client.query(
          `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers)
           VALUES($1,$2,$3,'online-'||$4,'{}') ON CONFLICT DO NOTHING`,
          [...writerScope, id],
        );
        return client.query(
          `INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,readers)
           VALUES($1,$2,$3,'online-'||$4,1,$4,$4,'task_created',$5,'sha256:x','2026-11-05T00:00:00Z','{}')`,
          [...writerScope, id, JSON.stringify({ ...eventAt(1), opId: id, eventId: id })],
        );
      }
      return client.query(
        `INSERT INTO ha_decisions
         (tenant_id,project_id,policy_epoch,decision_id,workspace_revision,value)
         VALUES($1,$2,$3,$4,1,'{"state":"proposed"}'::jsonb)`,
        [...writerScope, id],
      );
    };
    try {
      await Promise.race([
        entered.promise,
        build.then(() => {
          throw new Error(`concurrent build did not reach ${index}`);
        }),
      ]);
      await blocker.query("BEGIN");
      holding = true;
      await insert(blocker, "dec_online_blocker");
      resume.resolve();
      for (;;) {
        const phase = (await observer.query("SELECT phase FROM pg_stat_progress_create_index WHERE pid=$1", [pid]))
          .rows[0]?.phase;
        if (phase === "waiting for writers before build") break;
        await yieldTurn();
      }
      await observer.query("SET statement_timeout=2000");
      // Independent repositories share the physical table, not the repository-epoch
      // authority row. Keep row contention out of the test for table-wide DDL locks.
      await insert(observer, "dec_online_new_writer", [keys[0], `${String(keys[1])}-online`, keys[2]]);
      await observer.query("RESET statement_timeout");
      await blocker.query("COMMIT");
      holding = false;
      await build;
      process.stdout.write(
        `ONLINE_INDEX_DML ${JSON.stringify({ index, phase: "waiting for writers before build", newWriterCommitted: true })}\n`,
      );
    } finally {
      resume.resolve();
      try {
        if (holding) await blocker.query("ROLLBACK");
        await build;
      } finally {
        blocker.release();
        observer.release();
        await peers.end();
        await admin.query("RESET statement_timeout");
      }
    }
  }
});

describe("pg-default-summary-upgrade", () => {
  test("default readiness is independent of legacy fleet readiness through interrupted backfill", async (t) => {
    const fixture = await pgRuntimeFixture(),
      repoId = "default-readiness",
      scope = { tenantId: "readiness", projectId: "readiness", policyEpoch: 1, readers: [] },
      keys = [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
      backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
      events = [1, 2, 3, 4, 5].map(eventAt),
      append = (index: number) =>
        backend.eventStore.append(
          { event: events[index]!, plan: taskLifecycleWritePlan(events[index]!), blobs: [] },
          index,
          { repoId, holderId: "readiness-writer", epoch: 1 },
        ),
      pending = () =>
        fixture.adminPool.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND default_summary_json IS NULL",
          keys,
        ),
      assertPending = async (stage: string) => {
        for (const fields of [undefined, { taskIds: events.map((event) => event.taskId) }])
          await t.test(`${stage}/${fields ? "workspace" : "default"}`, async () => {
            await assert.rejects(backend.projection.readEventSummaries(0, 20, fields), { code: "projection_pending" });
          });
      };
    try {
      for (const index of [0, 1, 2]) await append(index);
      await fixture.adminPool.query(
        "UPDATE ha_events SET default_summary_json=NULL WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
        keys,
      );
      // A completed legacy fleet migration is not a default-summary completion proof.
      assert.equal(
        (
          await fixture.adminPool.query<{ processed: number }>(
            "SELECT ha_backfill_event_read_indexes($1,$2,$3,$4) AS processed",
            keys,
          )
        ).rows[0]!.processed,
        0,
      );
      assert.equal(
        (
          await fixture.adminPool.query<{ ready: boolean }>(
            "SELECT ready FROM ha_event_summary_state WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
            keys,
          )
        ).rows[0]!.ready,
        true,
      );
      await assertPending("legacy fleet ready with NULL defaults");
      const page = await withPostgresTransaction(
        fixture.pool,
        (client) => backfillPgDefaultEventSummariesPage(client, scope, repoId, 1),
        scope,
      );
      assert.deepEqual(page, { processed: 1, done: false });
      await assertPending("one committed page");

      const interrupted = new Error("interrupt backfill before commit");
      await assert.rejects(
        withPostgresTransaction(
          fixture.pool,
          async (client) => {
            assert.deepEqual(await backfillPgDefaultEventSummariesPage(client, scope, repoId, 1), {
              processed: 1,
              done: false,
            });
            // Both writer generations commit while a management page is still in flight.
            await append(3);
            const previous = events[4]!,
              body = serializePersistedCanonicalEvent(previous).trimEnd();
            await fixture.adminPool.query(
              `INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,revision,op_id,event_id,event_type,event_json,
            event_digest,occurred_at,actor_refs,entity_refs,readers)
           SELECT tenant_id,project_id,policy_epoch,repo_id,5,$5,$6,$7,$8,$9,$10,actor_refs,$11,readers
           FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision=4`,
              [
                ...keys,
                previous.opId,
                previous.eventId,
                previous.type,
                body,
                `sha256:${sha256Text(body)}`,
                previous.occurredAt,
                canonicalEventEntityRefs(previous),
              ],
            );
            await fixture.adminPool.query(
              "UPDATE ha_repo_heads SET revision=5,head_op_id=$5 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
              [...keys, previous.opId],
            );
            await fixture.adminPool.query(
              "UPDATE ha_projection_meta SET watermark=5,source_revision=5 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'",
              keys.slice(0, 3),
            );
            throw interrupted;
          },
          scope,
        ),
        (error) => error === interrupted,
      );
      assert.equal((await pending()).rows[0]!.count, 2, "only the committed historical page may persist");
      await assertPending("rollback with current and previous writers committed");
      await fixture.adminPool.query(
        "UPDATE ha_event_summary_state SET ready=false WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
        keys,
      );
      await backfillPgDefaultEventSummaries(fixture.pool, scope, repoId);
      await backfillPgDefaultEventSummaries(fixture.pool, scope, repoId);
      assert.equal((await pending()).rows[0]!.count, 0);
      await t.test("default completion does not publish fleet readiness", async () => {
        assert.equal(
          (
            await fixture.adminPool.query<{ ready: boolean }>(
              "SELECT ready FROM ha_event_summary_state WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
              keys,
            )
          ).rows[0]!.ready,
          false,
        );
      });
      for (const fields of [undefined, { taskIds: events.map((event) => event.taskId) }])
        assert.deepEqual(
          (await backend.projection.readEventSummaries(0, 20, fields)).events,
          events.map(canonicalEventSummary),
        );
      t.diagnostic(
        "legacy-ready NULL defaults and partial/rollback states refused; resumed defaults ready with fleet=false; both writer generations retained",
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test(
    "external PostgreSQL upgrade drains default summaries before workspace reads",
    { timeout: 120_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        repoId = "default-summary-upgrade",
        scope = { tenantId: "default-summary", projectId: "default-summary", policyEpoch: 1, readers: [] },
        summaryReadBytes: { readonly default: number[]; readonly workspace: number[] } = { default: [], workspace: [] },
        queryTrace: { readonly kind: string; readonly bytes: number; readonly sql: string }[] = [],
        tracedPool = new Proxy(fixture.pool, {
          get(target, property) {
            if (property !== "connect") {
              const value: unknown = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(connection, key) {
                  if (key === "query")
                    return async (...args: unknown[]) => {
                      const sql = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string }).text ?? ""),
                        result = await Reflect.apply(connection.query, connection, args);
                      if (/^\s*(?:SELECT|WITH)\b/iu.test(sql) && /\bFROM ha_events\b/u.test(sql)) {
                        const kind = sql.includes("default_summary_json AS summary_json")
                            ? sql.includes("canonical_task_id = $6")
                              ? "workspace"
                              : "default"
                            : "ancillary",
                          bytes = Buffer.byteLength(JSON.stringify((result as { rows: unknown[] }).rows));
                        queryTrace.push({ kind, bytes, sql });
                      }
                      return result;
                    };
                  const value: unknown = Reflect.get(connection, key);
                  return typeof value === "function" ? value.bind(connection) : value;
                },
              });
            };
          },
        }),
        { eventStore, projection } = createPgStorageBackend({ pool: tracedPool as typeof fixture.pool, repoId, scope }),
        event = eventAt(1);
      try {
        const readSummaryPage = async (
          afterRevision: number,
          limit: number,
          fields?: { readonly taskIds: readonly string[] } | "fleet",
        ) => {
          const traceStart = queryTrace.length,
            page = await projection.readEventSummaries(afterRevision, limit, fields),
            current = queryTrace.slice(traceStart);
          queryTrace.length = traceStart;
          for (const { kind, bytes, sql } of current) {
            assert.doesNotMatch(sql, /\bevent_json\b/u, "serving summary SQL must not select canonical bodies");
            if (kind !== "ancillary") summaryReadBytes[kind as "default" | "workspace"].push(bytes);
          }
          return page;
        };
        await eventStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] }, 0, {
          repoId,
          holderId: "upgrade",
          epoch: 1,
        });
        await fixture.adminPool.query(
          "UPDATE ha_events SET summary_json=NULL,default_summary_json=NULL,read_index_version=5 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );

        let processed = 0;
        do {
          processed = (
            await fixture.adminPool.query<{ processed: number }>(
              "SELECT ha_backfill_event_read_indexes($1,$2,$3,$4) AS processed",
              [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
            )
          ).rows[0]!.processed;
        } while (processed > 0);

        await backfillPgDefaultEventSummaries(fixture.adminPool, scope, repoId);
        const pending = await fixture.adminPool.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND default_summary_json IS NULL",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );
        assert.equal(pending.rows[0]!.count, 0);
        assert.equal((await projection.readEventSummaries(0, 10)).events.length, 1);

        // Previous binaries still insert only original event columns. The upgrade trigger writes the
        // default summary during that insert, so every serving read remains independent of body size.
        const previousEvent = { ...eventAt(2), workspaceRevision: 200 },
          previousBody = serializePersistedCanonicalEvent(previousEvent).trimEnd(),
          largeEvents = [3200, 32000].map(
            (length, index) =>
              compileFactWrite({
                event: {
                  ...fact(index + 3),
                  eventId: `old-writer-${index}`,
                  opId: `old-writer-op-${index}`,
                  workspaceRevision: index + 3,
                  taskId: index === 0 ? "task-small-body" : "task-large-body",
                  payload: { ...fact(index + 3).payload, statement: "x".repeat(length) },
                },
              }).event,
          );
        for (const [index, oldEvent] of [previousEvent, ...largeEvents].entries()) {
          const revision = index + 2,
            body = index === 0 ? previousBody : serializePersistedCanonicalEvent(oldEvent).trimEnd();
          await fixture.adminPool.query(
            `INSERT INTO ha_events
             (tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,summary_json,event_digest,occurred_at,
              actor_refs,entity_refs,readers,policy_epoch)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
            [
              scope.tenantId,
              scope.projectId,
              repoId,
              revision,
              oldEvent.opId,
              oldEvent.eventId,
              oldEvent.type,
              body,
              JSON.stringify(canonicalEventFleetSummary(oldEvent)),
              `sha256:${sha256Text(body)}`,
              oldEvent.occurredAt,
              [oldEvent.actor.principal.personId, ...(oldEvent.actor.executor ? [oldEvent.actor.executor.id] : [])],
              canonicalEventEntityRefs(oldEvent),
              scope.readers,
              scope.policyEpoch,
            ],
          );
        }
        const insertedSummaries = await fixture.adminPool.query<{
          event_id: string;
          default_summary_json: string | null;
        }>(
          "SELECT event_id,default_summary_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision >= 2 ORDER BY revision",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );
        assert.equal(insertedSummaries.rows.length, 3);
        assert.ok(insertedSummaries.rows.every(({ default_summary_json }) => default_summary_json !== null));
        summaryReadBytes.default.length = 0;
        summaryReadBytes.workspace.length = 0;
        await fixture.adminPool.query(
          "UPDATE ha_repo_heads SET revision=$5,head_op_id=$6,head_event_digest=$7,head_digest=$8 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
          [
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            repoId,
            4,
            largeEvents[1]!.opId,
            `sha256:${sha256Text(serializePersistedCanonicalEvent(largeEvents[1]!).trimEnd())}`,
            `sha256:${sha256Text(serializePersistedCanonicalEvent(largeEvents[1]!).trimEnd())}`,
          ],
        );
        await fixture.adminPool.query(
          "UPDATE ha_projection_meta SET watermark=$4,source_revision=$4 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'",
          [scope.tenantId, scope.projectId, scope.policyEpoch, 4],
        );

        // The unrelated previous-writer row must not block task reads, and 3.2KB/32KB old-writer
        // bodies must produce identical SQL result sizes on default, workspace and observe-tail reads.
        const taskPage = await readSummaryPage(0, 10, { taskIds: [event.taskId] });
        assert.deepEqual(
          taskPage.events.map(({ eventId }) => eventId),
          [event.eventId],
        );
        const defaultPage = await readSummaryPage(0, 10);
        assert.deepEqual(
          defaultPage.events.find(({ eventId }) => eventId === previousEvent.eventId),
          canonicalEventSummary(previousEvent),
        );
        const expectedLarge = largeEvents.map((oldEvent) => canonicalEventSummary(oldEvent));
        assert.deepEqual(
          defaultPage.events.filter(({ eventId }) => largeEvents.some((oldEvent) => oldEvent.eventId === eventId)),
          expectedLarge,
        );
        const largeDefault = await readSummaryPage(2, 10),
          largeTask = await readSummaryPage(2, 10, { taskIds: [largeEvents[0]!.taskId] }),
          repeatedDefault = await readSummaryPage(2, 10),
          repeatedTask = await readSummaryPage(2, 10, { taskIds: [largeEvents[0]!.taskId] });
        assert.deepEqual(largeDefault.events, expectedLarge);
        assert.deepEqual(largeTask.events, [expectedLarge[0]]);
        assert.deepEqual(repeatedDefault, largeDefault);
        assert.deepEqual(repeatedTask, largeTask);

        summaryReadBytes.default.length = 0;
        summaryReadBytes.workspace.length = 0;
        const smallDefault = await readSummaryPage(2, 1),
          largeDefaultPage = await readSummaryPage(3, 1),
          smallWorkspace = await readSummaryPage(2, 1, { taskIds: [largeEvents[0]!.taskId!] }),
          largeWorkspace = await readSummaryPage(2, 1, { taskIds: [largeEvents[1]!.taskId!] });
        assert.deepEqual(smallDefault.events, [expectedLarge[0]]);
        assert.deepEqual(largeDefaultPage.events, [expectedLarge[1]]);
        assert.deepEqual(smallWorkspace.events, [expectedLarge[0]]);
        assert.deepEqual(largeWorkspace.events, [expectedLarge[1]]);
        await readSummaryPage(2, 1);
        await readSummaryPage(3, 1);
        await readSummaryPage(2, 1, { taskIds: [largeEvents[0]!.taskId!] });
        await readSummaryPage(2, 1, { taskIds: [largeEvents[1]!.taskId!] });
        const bodySizes = await fixture.adminPool.query<{ readonly revision: number; readonly bytes: number }>(
          "SELECT revision,octet_length(event_json)::integer AS bytes FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision IN (3,4) ORDER BY revision",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );
        assert.equal(bodySizes.rows.length, 2);
        assert.ok(bodySizes.rows[1]!.bytes - bodySizes.rows[0]!.bytes >= 28_000);
        assert.equal(
          new Set(summaryReadBytes.default).size,
          1,
          `default summary SQL bytes changed across body sizes/repeats: ${summaryReadBytes.default.join(",")}`,
        );
        assert.equal(
          new Set(summaryReadBytes.workspace).size,
          1,
          `workspace summary SQL bytes changed across body sizes/repeats: ${summaryReadBytes.workspace.join(",")}`,
        );
        const tailSqlPage = await readSummaryPage(2, 65);
        assert.deepEqual(tailSqlPage.events, expectedLarge);
        const tailSqlBytes = summaryReadBytes.default.at(-1)!;
        const repeatedTailSqlPage = await readSummaryPage(2, 65);
        assert.deepEqual(repeatedTailSqlPage, tailSqlPage);
        assert.equal(
          summaryReadBytes.default.at(-1),
          tailSqlBytes,
          "repeated tail projection SQL results must stay bounded",
        );
        assert.ok(
          tailSqlBytes >= summaryReadBytes.default[0]!,
          "a multi-row tail page may be larger than a single-row page, but must not depend on body size",
        );
        // The daemon observe-tail adapter delegates to this bounded projection query; its mode and
        // cursor behavior are covered by packages/daemon/test/g38-event-summary-bounded.integration.test.mjs.

        // The trigger is the compatibility writer for a previous binary, so exercise the less common
        // summary shapes at that boundary too. The stored projection must remain byte-for-byte
        // equivalent after JSON decoding to the kernel authority, including UTF-16 clipping.
        const richEvent = {
          schema: "fact-event/v1",
          eventId: "old-writer-rich",
          workspaceRevision: 5,
          opId: "old-writer-rich-op",
          factId: "F-RICH0001",
          type: "fact_recorded",
          actor: { principal: { personId: "rich-principal" }, executor: null },
          source: "local",
          occurredAt: "2026-08-13T00:00:00.123456Z",
          payload: {
            statement: `${"汉".repeat(279)}😀`,
            text: `nul-\u0000-${"x".repeat(300)}`,
            title: "",
            runtimeSessionId: "",
            instanceId: "instance-rich",
            entityKind: "fact",
            entityId: "F-RICH0001",
            witness: { gateId: "", result: "passed" },
            review: { verdict: "approved" },
            documentClaims: [{ path: "facts/F-RICH0001.md" }, { path: "" }],
            subject: { kind: "task", taskId: "subject-task" },
          },
        } as const;
        const richBody = JSON.stringify(richEvent);
        await fixture.adminPool.query(
          `INSERT INTO ha_events
           (tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,summary_json,event_digest,occurred_at,
            actor_refs,entity_refs,readers,policy_epoch)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            scope.tenantId,
            scope.projectId,
            repoId,
            5,
            richEvent.opId,
            richEvent.eventId,
            richEvent.type,
            richBody,
            JSON.stringify(canonicalEventFleetSummary(richEvent as never)),
            `sha256:${sha256Text(richBody)}`,
            richEvent.occurredAt,
            [richEvent.actor.principal.personId],
            [],
            scope.readers,
            scope.policyEpoch,
          ],
        );
        const richRow = await fixture.adminPool.query<{ default_summary_json: string }>(
          "SELECT default_summary_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND revision=5",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );
        assert.deepEqual(
          canonicalEventSummary(JSON.parse(richRow.rows[0]!.default_summary_json)),
          canonicalEventSummary(richEvent as never),
        );
        for (const payload of [
          { ignored: { statement: "nested-decoy" }, statement: "correct-statement" },
          { statement: "__ha_summary_text__", text: "correct-text", title: "__ha_summary_statement__" },
          { statement: `${"😀".repeat(139)}x😀`, documentClaims: [{ path: "nul-\u0000.md" }] },
          { statement: `${"x".repeat(279)}\ud800`, text: "literal-\\u0000", witness: {}, review: {} },
        ]) {
          const candidate = { ...richEvent, payload },
            stored = await fixture.adminPool.query<{ source: string }>(
              "SELECT ha_default_summary_source($1) AS source",
              [JSON.stringify(candidate)],
            );
          assert.deepEqual(
            canonicalEventSummary(JSON.parse(stored.rows[0]!.source)),
            canonicalEventSummary(candidate as never),
            "old-writer source must preserve the kernel summary, including nested keys and JSON escapes",
          );
        }
        console.log(
          "DEFAULT_SUMMARY_READ_BYTES",
          JSON.stringify({
            body: bodySizes.rows.map(({ bytes }) => bytes),
            default: summaryReadBytes.default,
            workspace: summaryReadBytes.workspace,
          }),
        );
        await backfillPgDefaultEventSummaries(fixture.adminPool, scope, repoId);
        const remaining = await fixture.adminPool.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4 AND default_summary_json IS NULL",
          [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
        );
        assert.equal(remaining.rows[0]!.count, 0);
      } finally {
        await fixture.pool.end();
        await fixture.close();
      }
    },
  );
});

describe("pg-fleet-summary-upgrade", () => {
  test("PostgreSQL fleet summary upgrade, rebuild, migration and index contraction", async (t) => {
    const fixture = await pgRuntimeFixture();
    const clearTables = async () => {
      await fixture.adminPool.query(
        "TRUNCATE ha_event_summary_state, ha_projection_meta, ha_projection_values, ha_task_snapshots, ha_events, ha_repo_heads, ha_content_blobs, ha_command_outcomes CASCADE",
      );
    };
    try {
      await t.test(
        "a completed-v5 old database is backfilled by the existing event upgrade call before fleet reads",
        async () => {
          await clearTables();
          const scope = { tenantId: "t", projectId: "p", policyEpoch: 0, readers: [] },
            backend = createPgStorageBackend({ pool: fixture.pool, repoId: "summary-upgrade", scope });
          await fixture.adminPool.query(
            "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,revision,policy_epoch,readers) VALUES ('t','p','summary-upgrade',0,0,'{}')",
          );
          for (let revision = 1; revision <= 65; revision += 1) {
            const event = {
              eventId: `event-${revision}`,
              workspaceRevision: revision,
              opId: `op-${revision}`,
              schema: "task-event/v1",
              type: "task_created",
              occurredAt: "2026-11-05T00:00:00.000Z",
              actor: { principal: { personId: "p" }, executor: null },
              source: "local",
              payload: { task: { taskId: `task_${revision}`, title: `t${revision}`, status: "active" } },
            };
            await fixture.adminPool.query(
              `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,policy_epoch,readers)
             VALUES ('t','p','summary-upgrade',$1,$2,$3,'task_created',$4,'sha256:x','2026-11-05T00:00:00.000Z',0,'{}')`,
              [revision, `op-${revision}`, `event-${revision}`, JSON.stringify(event)],
            );
          }
          await fixture.adminPool.query(
            "UPDATE ha_repo_heads SET revision=65, head_op_id='op-65', head_event_digest='sha256:x', head_digest='sha256:y' WHERE repo_id='summary-upgrade'",
          );
          await fixture.adminPool.query(
            "INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,schema_version,watermark,source_revision) VALUES ('t','p',0,'{}','task/v1',5,65,65)",
          );
          await fixture.adminPool.query("UPDATE ha_events SET summary_json=NULL, read_index_version=5");
          await fixture.adminPool.query("DELETE FROM ha_event_summary_state");
          assert.equal((await backend.projection.readEventSummaries(0, 100, "fleet")).events.length, 65);
          const first = (
            await fixture.adminPool.query(
              "SELECT ha_backfill_event_read_indexes('t','p',0,'summary-upgrade') AS processed",
            )
          ).rows[0].processed;
          assert.equal(first, 64);
          assert.equal((await backend.projection.readEventSummaries(0, 100, "fleet")).events.length, 65);
          let processed = first;
          while (processed > 0)
            processed = (
              await fixture.adminPool.query(
                "SELECT ha_backfill_event_read_indexes('t','p',0,'summary-upgrade') AS processed",
              )
            ).rows[0].processed;
          assert.equal(
            (await fixture.adminPool.query("SELECT count(*)::int AS count FROM ha_events WHERE summary_json IS NULL"))
              .rows[0].count,
            0,
          );
          assert.equal((await backend.projection.readEventSummaries(0, 100, "fleet")).events.length, 65);
        },
      );

      await t.test("cold rebuild restores readiness and fleet reads", async () => {
        await clearTables();
        const repoId = "fleet-rebuild",
          scope = { tenantId: "t", projectId: "p", policyEpoch: 0, readers: [] },
          backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
        await backend.eventStore.append(bundle(eventAt(1)), 0, { repoId, holderId: "seed", epoch: 1 });
        await fixture.adminPool.query("SELECT ha_backfill_event_read_indexes($1,$2,$3,$4)", [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          repoId,
        ]);
        const before = await backend.projection.readEventSummaries(0, 100, "fleet");
        await withPostgresTransaction(
          fixture.pool,
          (client) =>
            rebuildPgProjection(client, scope, {
              events: [eventAt(1)],
              sourceRevision: 1,
            }),
          scope,
        );
        assert.equal(
          (await fixture.adminPool.query("SELECT ready FROM ha_event_summary_state WHERE repo_id=$1", [repoId])).rows[0]
            ?.ready,
          true,
        );
        assert.deepEqual(await backend.projection.readEventSummaries(0, 100, "fleet"), before);
      });

      await t.test(
        "finishing one scope or repo retains the global pending index until every scope is ready",
        async () => {
          await clearTables();
          const scope = { tenantId: "t", projectId: "p", policyEpoch: 0, readers: [] },
            stores = [
              createPgStorageBackend({ pool: fixture.pool, repoId: "first", scope }),
              createPgStorageBackend({ pool: fixture.pool, repoId: "second", scope }),
              createPgStorageBackend({ pool: fixture.pool, repoId: "third", scope: { ...scope, tenantId: "other" } }),
            ],
            identities = [
              ["t", "first"],
              ["t", "second"],
              ["other", "third"],
            ];
          const ensure = () =>
              withPostgresTransaction(fixture.adminPool, (client) =>
                ensurePgProjectionSchema(client, { indexBuild: "isolated" }),
              ),
            index = async () =>
              (await fixture.adminPool.query("SELECT to_regclass('ha_events_summary_pending')::text AS name")).rows[0]
                .name;
          for (let i = 0; i < stores.length; i++)
            await stores[i]!.eventStore.append(bundle({ ...eventAt(i + 1), workspaceRevision: 1 }), 0, {
              repoId: identities[i]![1]!,
              holderId: "seed",
              epoch: 1,
            });
          await fixture.adminPool.query("UPDATE ha_events SET summary_json=NULL");
          await fixture.adminPool.query("DELETE FROM ha_event_summary_state");
          await ensure();
          assert.equal(await index(), "ha_events_summary_pending");
          for (let i = 0; i < identities.length; i++) {
            const [tenant, repo] = identities[i]!;
            assert.equal(
              (
                await fixture.adminPool.query("SELECT ha_backfill_event_read_indexes($1,'p',0,$2) AS processed", [
                  tenant,
                  repo,
                ])
              ).rows[0].processed,
              1,
            );
            assert.equal(
              (
                await fixture.adminPool.query("SELECT ha_backfill_event_read_indexes($1,'p',0,$2) AS processed", [
                  tenant,
                  repo,
                ])
              ).rows[0].processed,
              0,
            );
            assert.equal(await index(), "ha_events_summary_pending", "page transactions never perform global DDL");
            if (i === 0) {
              await fixture.adminPool.query("CREATE ROLE summary_index_scope NOBYPASSRLS");
              await fixture.adminPool.query(
                "GRANT SELECT ON ha_events,ha_repo_heads,ha_event_summary_state TO summary_index_scope",
              );
              await withPostgresTransaction(
                fixture.adminPool,
                async (client) => {
                  await client.query("SET LOCAL ROLE summary_index_scope");
                  assert.equal(await contractPgEventSummaryIndex(client, { indexBuild: "isolated" }), false);
                },
                scope,
              );
              assert.equal(await index(), "ha_events_summary_pending");
            }
            await ensure();
            assert.equal(await index(), i === identities.length - 1 ? null : "ha_events_summary_pending");
          }
          assert.equal((await stores[0]!.projection.readEventSummaries(0, 100, "fleet")).events.length, 1);
        },
      );

      await t.test("migration import publishes fleet readiness on the activated target without reopening", async () => {
        await clearTables();
        const targetFixture = await pgRuntimeFixture();
        try {
          const repoId = "fleet-import",
            scope = { tenantId: "t", projectId: "p", policyEpoch: 0, readers: [] },
            source = createPgStorageBackend({ pool: fixture.pool, repoId, scope }),
            target = createPgStorageBackend({ pool: targetFixture.pool, repoId, scope });
          await source.eventStore.append(bundle(eventAt(1)), 0, { repoId, holderId: "seed", epoch: 1 });
          await fixture.adminPool.query("SELECT ha_backfill_event_read_indexes($1,$2,$3,$4)", [
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            repoId,
          ]);
          const before = await source.projection.readEventSummaries(0, 100, "fleet"),
            endpoint = (adminPool: typeof fixture.adminPool, identity: string) =>
              openPgMigrationEndpoint({ pool: adminPool, repoId, scope, backend: "postgres", identity });
          await migrateStorage({
            repoId,
            runId: "fleet-import",
            source: await endpoint(fixture.adminPool, "source"),
            target: await endpoint(targetFixture.adminPool, "target"),
            exportDirectory: path.join(fixture.root, "export"),
          });
          assert.equal(
            (await targetFixture.adminPool.query("SELECT ready FROM ha_event_summary_state WHERE repo_id=$1", [repoId]))
              .rows[0]?.ready,
            true,
          );
          assert.deepEqual(await target.projection.readEventSummaries(0, 100, "fleet"), before);
        } finally {
          await targetFixture.pool.end();
          await targetFixture.close();
        }
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-document-metadata-upgrade", () => {
  test("populated v5 upgrades online with bounded backfill and previous/current readers and writers", async (t) => {
    const fixture = await pgRuntimeFixture(),
      scope = { tenantId: "tenant-upgrade", projectId: "project-upgrade", policyEpoch: 1, readers: ["reader-a"] },
      document = (
        id: string,
        revision = 1,
        body = 'old\u0000 body with \\"body\\":\\"not a field\\", and surrogate \ud800',
      ) => ({
        path: `docs/${id}.md`,
        blobSha256: `sha256:${id}-${revision}`,
        body,
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
        policyId: "document/v1",
        workspaceRevision: revision,
      }),
      transaction = <T>(operation: (client: import("pg").PoolClient) => Promise<T>) =>
        withPostgresTransaction(fixture.pool, operation, scope),
      backfill = (afterOwner = "", afterEntity = "") =>
        transaction(
          async (client) =>
            (
              await client.query<{ processed: number; next_owner: string; next_entity: string }>(
                "SELECT * FROM ha_backfill_document_metadata($1,$2,$3,$4,$5)",
                [scope.tenantId, scope.projectId, scope.policyEpoch, afterOwner, afterEntity],
              )
            ).rows[0]!,
        ),
      pending = () =>
        transaction(async (client) =>
          Number(
            (
              await client.query<{ count: string }>(
                "SELECT count(*) FROM ha_projection_values WHERE model='document' AND document_metadata IS NULL",
              )
            ).rows[0]!.count,
          ),
        ),
      source = createPgTaskProjectionSource({ pool: fixture.pool, repoId: "upgrade", scope });
    try {
      // Recreate the actual previous layout, not a cold rebuild in the new generation.
      await fixture.adminPool.query(
        "DROP TRIGGER IF EXISTS ha_document_metadata_previous_writer ON ha_projection_values",
      );
      await fixture.adminPool.query("ALTER TABLE ha_projection_values DROP COLUMN IF EXISTS document_metadata");
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO ha_projection_meta (tenant_id,project_id,policy_epoch,readers,schema_version)
          VALUES ($1,$2,$3,$4::text[],5)`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, scope.readers],
        );
        for (let index = 0; index < 130; index++)
          await v5PutDocument(client, scope, document(String(index).padStart(3, "0")));
      });
      assert.deepEqual(await source.readCut(), { status: "ready", watermark: 0, sourceRevision: 0 });
      assert.equal((await transaction((client) => v5Documents(client, scope))).length, 130);

      // Schema owner expands first. No rewrite/backfill or projection-generation switch in this transaction.
      const admin = await fixture.adminPool.connect();
      try {
        await admin.query(`SET ROLE "${POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner}"`);
        await ensurePgProjectionSchema(admin, { indexBuild: "isolated" });
      } finally {
        await admin.query("RESET ROLE");
        admin.release();
      }
      assert.equal(await pending(), 130);
      await assert.rejects(source.readDocuments("docs/"), { code: "projection_pending" });
      assert.equal((await transaction((client) => v5Documents(client, scope))).length, 130);
      await transaction((client) => materializePgProjectionEvents(client, scope, { revision: 0, events: [] }));
      const first = await backfill();
      assert.equal(first.processed, 64);
      assert.equal(await pending(), 66);

      // Rollback of one batch leaves the previous committed cut usable; resume starts at NULL rows.
      const interrupted = new Error("interrupted migration batch");
      await assert.rejects(
        transaction(async (client) => {
          await client.query("SELECT * FROM ha_backfill_document_metadata($1,$2,$3,$4,$5)", [
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            first.next_owner,
            first.next_entity,
          ]);
          throw interrupted;
        }),
        (error) => error === interrupted,
      );
      assert.equal(await pending(), 66);
      const large = document("large", 2, "LARGE_BODY_SENTINEL".repeat(2 ** 21)),
        current = document("current", 2);
      await Promise.all([
        transaction(async (client) => {
          await v5PutDocument(client, scope, document("000", 3, "previous update after backfill\u0000"));
          await v5PutDocument(client, scope, document("129", 3, "previous update before backfill"));
          await v5PutDocument(client, scope, document("001-previous-insert", 3, "insert behind cursor"));
          await v5PutDocument(client, scope, large);
          await client.query("DELETE FROM ha_projection_values WHERE model='document' AND entity_id='docs/128.md'");
        }),
        transaction((client) => putPgProjectionValue(client, scope, "document", current.path, "", 2, current)),
      ]);
      await assert.rejects(source.readDocuments(""), { code: "projection_pending" });
      const batches: number[] = [];
      let cursor = first;
      for (;;) {
        const batch = await backfill(cursor.next_owner, cursor.next_entity);
        batches.push(batch.processed);
        assert.ok(batch.processed >= 0 && batch.processed <= 64);
        if (batch.processed === 0) break;
        cursor = batch;
      }
      assert.equal(await pending(), 0);
      const delta = await source.readDocuments("docs/", { limit: 500, afterRevision: 1, includeHistory: true });
      assert.ok(delta.documents.length > 0);
      assert.ok(delta.documents.every((row) => row.retired === false));
      assert.ok(
        delta.documents.every(
          (row) =>
            row.path === large.path ||
            row.path === current.path ||
            row.path === "docs/000.md" ||
            row.path === "docs/129.md" ||
            row.path === "docs/001-previous-insert.md",
        ),
      );
      const previous = await transaction((client) => v5Documents(client, scope)),
        parse = JSON.parse;
      JSON.parse = (value, reviver) => {
        assert.ok(!value.includes("LARGE_BODY_SENTINEL"), "metadata reads must not parse document bodies");
        return parse(value, reviver);
      };
      try {
        const listed = (await source.readDocuments("")).documents;
        assert.deepEqual(
          listed.map(({ path }) => path),
          previous.map(({ path }) => path),
        );
        assert.equal(listed.find(({ path }) => path === large.path)!.size, large.size);
        assert.equal(
          listed.find(({ path }) => path === "docs/128.md"),
          undefined,
        );
        assert.equal((await source.readDocumentMetadata(large.path)).document!.workspaceRevision, 2);
        const hidden = createPgTaskProjectionSource({
          pool: fixture.pool,
          repoId: "upgrade",
          scope: { ...scope, readers: ["reader-b"] },
        });
        assert.deepEqual((await hidden.readDocuments("")).documents, []);
        assert.equal((await source.readReplicaBasis(null)).documents.length, previous.length);
      } finally {
        JSON.parse = parse;
      }
      assert.equal((await source.readDocument(large.path)).document!.body, large.body);
      assert.equal(previous.find(({ path }) => path === "docs/000.md")!.body, "previous update after backfill\u0000");
      await transaction((client) => v5PutDocument(client, scope, document("000", 1, "stale")));
      assert.equal((await source.readDocument("docs/000.md")).document!.workspaceRevision, 3);

      // Contract phase, after the dated previous-writer window: current writes no longer need the trigger.
      await fixture.adminPool.query("DROP TRIGGER ha_document_metadata_previous_writer ON ha_projection_values");
      await fixture.adminPool.query(
        "DROP FUNCTION ha_document_metadata_previous_writer(), ha_backfill_document_metadata(text,text,bigint,text,text), ha_document_metadata_from_value(text)",
      );
      await transaction((client) =>
        putPgProjectionValue(client, scope, "document", current.path, "", 4, document("current", 4)),
      );
      await transaction((client) => deletePgProjectionValue(client, scope, "document", large.path));
      assert.equal((await source.readDocumentMetadata(current.path)).document!.workspaceRevision, 4);
      assert.ok(!(await source.readDocuments("")).documents.some(({ path }) => path === large.path));
      await t.diagnostic(
        `v5-online-upgrade: initial=130 firstBatch=64 resumedBatches=${JSON.stringify(batches)} largeBytes=${large.size}; old/new read/write and contract passed`,
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-event-ref-upgrade", () => {
  test("previous event schema upgrades table, RLS and grants before exposing the ref trigger", async () => {
    const fixture = await pgRuntimeFixture(),
      roles = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles,
      scope = { tenantId: "old-refs", projectId: "old-refs", policyEpoch: 1, readers: ["reader-a"] },
      repoId = "previous",
      keys = [scope.tenantId, scope.projectId, scope.policyEpoch, repoId],
      source = createPgStorageBackend({ pool: fixture.pool, scope, repoId }).projection,
      previousInsert = (revision: number) =>
        withPostgresTransaction(
          fixture.pool,
          async (client) => {
            // Frozen previous wire columns: the old writer knows neither list_row nor the ref table.
            const event = eventAt(revision),
              bytes = JSON.stringify(event);
            await client.query(
              `INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,revision,op_id,event_id,
                event_type,event_json,event_digest,occurred_at,entity_refs,actor_refs,readers)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'sha256:fixture',$10,$11,$12,$13)`,
              [
                ...keys,
                revision,
                event.opId,
                event.eventId,
                event.type,
                bytes,
                event.occurredAt,
                canonicalEventEntityRefs(event),
                [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
                scope.readers,
              ],
            );
            await client.query(
              `UPDATE ha_repo_heads SET revision=$5,head_op_id=$6,head_event_digest='sha256:fixture',
                head_digest='sha256:fixture' WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4`,
              [...keys, revision, event.opId],
            );
            return bytes;
          },
          scope,
        );
    try {
      // Restore the actual prior objects, including its trigger, before any data is written.
      // DROP removes all modern table grants too; column-only version simulation cannot do that.
      await fixture.adminPool.query("DROP TRIGGER ha_event_entity_ref_fields ON ha_events");
      await fixture.adminPool.query("DROP FUNCTION ha_event_entity_ref_fields()");
      await fixture.adminPool.query("DROP TABLE ha_event_entity_refs");
      await fixture.adminPool.query("ALTER TABLE ha_events DROP COLUMN list_row");
      await fixture.adminPool.query("DROP INDEX ha_events_read_index_pending_v6");
      await fixture.adminPool.query(
        readFileSync(new URL("./fixtures/event-read-index-v5.sql", import.meta.url), "utf8"),
      );
      await fixture.adminPool.query(
        "INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers) VALUES($1,$2,$3,$4,$5)",
        [...keys, scope.readers],
      );
      const original = await previousInsert(1);
      assert.equal(
        (await fixture.adminPool.query("SELECT to_regclass('ha_event_entity_refs') AS name")).rows[0].name,
        null,
      );
      assert.equal(
        (await fixture.adminPool.query("SELECT read_index_version FROM ha_events")).rows[0].read_index_version,
        5,
      );

      const admin = await fixture.adminPool.connect();
      let observedTrigger = false;
      try {
        await admin.query(`SET ROLE "${roles.schemaOwner}"`);
        const observe = new Proxy(admin, {
          get(target, key) {
            if (key === "query")
              return async (sql: string, ...args: unknown[]) => {
                const result = await Reflect.apply(target.query, target, [sql, ...args]);
                if (sql.startsWith("CREATE OR REPLACE TRIGGER ha_event_entity_ref_fields ")) {
                  // There is no grant call or write pause between installing this trigger and old writers.
                  await previousInsert(2);
                  await withPostgresTransaction(
                    fixture.pool,
                    async (client) => {
                      assert.equal(
                        (await client.query("SELECT read_index_version FROM ha_events WHERE revision=2")).rows[0]
                          .read_index_version,
                        5,
                        "the v6 marker is installed only after ref maintenance; window writes remain pending",
                      );
                    },
                    scope,
                  );
                  observedTrigger = true;
                }
                return result;
              };
            const value: unknown = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        await ensurePgProjectionSchema(observe);
        await grantPgProjectionRuntimeAccess(admin);
        await ensurePgProjectionSchema(admin);
      } finally {
        await admin.query("RESET ROLE");
        admin.release();
      }
      assert.equal(observedTrigger, true);
      const acl = await fixture.adminPool.query(
        `SELECT rolname,rolbypassrls,(has_table_privilege(rolname,'ha_event_entity_refs','SELECT')
          AND has_table_privilege(rolname,'ha_event_entity_refs','INSERT')
          AND has_table_privilege(rolname,'ha_event_entity_refs','DELETE')) AS allowed,
          has_table_privilege(rolname,'ha_event_entity_refs','UPDATE') AS updates
         FROM pg_roles WHERE rolname=ANY($1) ORDER BY rolname`,
        [[roles.runtime, roles.migration]],
      );
      assert.equal(acl.rows.length, 2);
      assert.ok(acl.rows.every((row) => row.allowed && !row.rolbypassrls && !row.updates));
      assert.deepEqual(
        (
          await fixture.adminPool.query(
            "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE relname='ha_event_entity_refs'",
          )
        ).rows,
        [{ relrowsecurity: true, relforcerowsecurity: true }],
      );

      await fixture.adminPool.query(`REVOKE INSERT ON ha_event_entity_refs FROM "${roles.runtime}"`);
      await assert.rejects(previousInsert(3), { code: "42501" });
      const retry = await fixture.adminPool.connect();
      try {
        await retry.query(`SET ROLE "${roles.schemaOwner}"`);
        await ensurePgProjectionSchema(retry);
      } finally {
        await retry.query("RESET ROLE");
        retry.release();
      }
      await previousInsert(3);
      await fixture.adminPool.query(`REVOKE SELECT ON ha_event_entity_refs FROM "${roles.runtime}"`);
      await assert.rejects(
        withPostgresTransaction(fixture.pool, (client) => client.query("SELECT 1 FROM ha_event_entity_refs"), scope),
        { code: "42501" },
      );
      const grant = await fixture.adminPool.connect();
      try {
        await grant.query(`SET ROLE "${roles.schemaOwner}"`);
        await grantPgProjectionRuntimeAccess(grant);
      } finally {
        await grant.query("RESET ROLE");
        grant.release();
      }
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          for (const expected of [2, 0])
            assert.equal(
              (await client.query("SELECT ha_backfill_event_read_indexes($1,$2,$3,$4) AS processed", keys)).rows[0]
                .processed,
              expected,
            );
          assert.equal(
            (await client.query("SELECT event_json FROM ha_events WHERE revision=1")).rows[0].event_json,
            original,
          );
          await client.query(
            `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,readers,projection_name,
            schema_version,watermark,source_revision) VALUES($1,$2,$3,$4,'task/v1',5,3,3)`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, scope.readers],
          );
        },
        scope,
      );
      assert.deepEqual(
        (await source.readEventList({ limit: 10 })).rows.map((row) => row.revision),
        [3, 2, 1],
      );
      assert.deepEqual(
        (await source.readEventList({ entity: eventAt(1).taskId, limit: 10 })).rows.map((row) => row.revision),
        [1],
      );
      for (const foreign of [
        { ...scope, tenantId: "other" },
        { ...scope, projectId: "other" },
        { ...scope, policyEpoch: 2 },
      ])
        await withPostgresTransaction(
          fixture.pool,
          async (client) => {
            assert.equal((await client.query("SELECT 1 FROM ha_event_entity_refs")).rows.length, 0);
          },
          foreign,
        );
      await withPostgresTransaction(
        fixture.adminPool,
        async (client) => {
          await client.query(`SET LOCAL ROLE "${roles.migration}"`);
          assert.equal((await client.query("SELECT 1 FROM ha_event_entity_refs")).rows.length, 6);
        },
        scope,
      );
      const currentScope = { tenantId: "current-refs", projectId: "current-refs", policyEpoch: 1 },
        current = createPgStorageBackend({ pool: fixture.pool, scope: currentScope, repoId: "current" });
      await current.eventStore.append(bundle(eventAt(1)), 0, { repoId: "current", holderId: "writer", epoch: 1 });
      assert.equal((await current.projection.readEventList({ limit: 10 })).rows.length, 1);
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
