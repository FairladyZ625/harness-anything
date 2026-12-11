// harness-test-tier: integration
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { contractPgEventSummaryIndex } from "../../src/pg/pg-event-read-index-migration.ts";
import { ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { migrateStorage } from "../../src/migration/engine.ts";
import { bundle, eventAt } from "../store/task-event-store.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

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
