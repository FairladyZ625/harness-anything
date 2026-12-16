// harness-test-tier: integration
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Pool } from "pg";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { readRuntimeSessions } from "../../src/projection/rebuildable-task-projection-runtime.ts";
import { explainNodes, pgTableRowsVisited, reportPgVersion, tracedPgReads } from "./pg-explain.fixture.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const scope = { tenantId: "tenant", projectId: "project", policyEpoch: 1, readers: ["a"] };
const repoId = "repo";
const provider = { providerSessionId: "native-1" };

// One active group, many historical session addresses and distinct provider IDs.
async function seed(db: Pool) {
  await db.query(`INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,readers,model,entity_id,workspace_revision,value)
    SELECT 'tenant','project',1,'{a}','runtime-session','s-'||n,n,
      json_build_object('runtimeSessionId','s-'||n,'providerSessionId','native-'||n,
        'outcome',CASE WHEN n=1 THEN NULL ELSE 'succeeded' END,'taskBindings','[]'::json,
        'lastObservedAt','2026-11-01T00:00:00Z')::text
    FROM generate_series(1,17525) n`);
  await db.query(`INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,readers,model,entity_id,workspace_revision,value)
    SELECT 'tenant','project',1,'{a}','dispatch-lifecycle-session','s-'||n,n,to_json('g-'||CASE WHEN n=2 THEN 1 ELSE n END)::text
    FROM generate_series(1,17525) n`);
  await db.query(`INSERT INTO ha_projection_values(tenant_id,project_id,policy_epoch,readers,model,entity_id,owner_id,workspace_revision,value)
    VALUES ('tenant','project',1,'{a}','dispatch-lifecycle-active','g-1','instance',1,
        '{"currentDispatchId":"d-1","attempts":[{"dispatchId":"previous","runtimeSessionId":"s-2"},{"dispatchId":"d-1","runtimeSessionId":"s-1"}]}'),
      ('tenant','project',1,'{a}','entity:todo','a','',1,'{"value":{"done":true}}'),
      ('tenant','project',1,'{a}','entity:todo','b','',1,'{"value":{"done":false}}')`);
  await db.query(`INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,readers,revision,head_op_id,head_event_digest,head_digest)
    VALUES ('tenant','project',1,'repo','{a}',8192,'op-8192','digest','digest')`);
  await db.query(`INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
    VALUES ('tenant','project',1,5,8192,8192)`);
  await db.query(`INSERT INTO ha_event_summary_state(tenant_id,project_id,policy_epoch,repo_id,ready)
    VALUES ('tenant','project',1,'repo',true)`);
  await db.query(`INSERT INTO ha_events(tenant_id,project_id,policy_epoch,repo_id,readers,revision,op_id,event_id,
      event_type,event_digest,occurred_at,entity_refs,event_json)
    SELECT 'tenant','project',1,'repo','{a}',n,'op-'||n,'e-'||n,kind,'digest','2026-11-01T00:00:00Z',
      ARRAY['task/'||id],json_build_object('schema',schema,'type',kind,'eventId','e-'||n,'opId','op-'||n,
        'workspaceRevision',n,'occurredAt','2026-11-01T00:00:00Z','source',json_build_object('kind','node','nodeId','edge'),
        'actor',json_build_object('principal',json_build_object('personId','alice')),
        'payload',CASE kind
          WHEN 'entity_migrated' THEN json_build_object('entity',json_build_object('kind','task',
            'task',json_build_object('taskId',id,'pinned',n=1)))
          WHEN 'entity_pinned' THEN json_build_object('entityRef','task/'||id)
          WHEN 'task_transitioned' THEN json_build_object('task',json_build_object('status','cancelled'))
          WHEN 'runtime_dispatch_requested' THEN json_build_object('runtimeSessionId','s-1','dispatchId','d-1')
          ELSE json_build_object('taskId',id) END)::text
    FROM (SELECT n,'t-'||CASE WHEN n=8191 THEN 8190 ELSE n END AS id,
      CASE WHEN n<=4096 THEN 'entity_migrated' WHEN n=8190 THEN 'entity_pinned'
        WHEN n=8191 THEN 'task_transitioned' WHEN n=8192 THEN 'runtime_dispatch_requested' ELSE 'task_progress' END AS kind,
      CASE WHEN n<=4096 THEN 'migration-import-event/v1' WHEN n=8190 THEN 'entity-pin-event/v1'
        WHEN n=8191 THEN 'task-event/v1' WHEN n=8192 THEN 'agent-runtime-event/v1' ELSE 'task-progress-event/v1' END AS schema
      FROM generate_series(1,8192) n) events`);
  await db.query("ANALYZE ha_projection_values, ha_events, ha_event_entity_refs");
}

test("runtime reads push scalar keys through forced row security", async (t) => {
  const pg = await pgRuntimeFixture();
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  await reportPgVersion(pg.pool, "rls-pushdown");
  await seed(pg.adminPool);
  const plans: unknown[] = [];
  const pool = tracedPgReads(pg.pool, plans, (sql) =>
    /ha_read_index_json|runtime_provider_session_id|read_index_version<[34]/u.test(sql),
  );
  const source = createPgTaskProjectionSource({ scope, repoId, pool, ownsPool: false });
  await withPostgresTransaction(
    pg.pool,
    async (client) => {
      const { rows } = await client.query(`SELECT current_user, rolsuper, rolbypassrls,
      (SELECT proleakproof FROM pg_proc WHERE oid='ha_read_index_json(text)'::regprocedure) AS leakproof,
      bool_and(relrowsecurity AND relforcerowsecurity AND row_security_active(c.oid)) AS enforced
      FROM pg_roles CROSS JOIN pg_class c WHERE rolname=current_user
        AND c.oid IN ('ha_projection_values'::regclass,'ha_events'::regclass)
      GROUP BY rolsuper,rolbypassrls`);
      t.diagnostic(JSON.stringify(rows));
      assert.deepEqual(rows, [
        { current_user: "ha_runtime", rolsuper: false, rolbypassrls: false, leakproof: false, enforced: true },
      ]);
    },
    scope,
  );

  await t.test("the previous selector and the scalar lookup use the same runtime identity", async () => {
    await withPostgresTransaction(
      pool,
      async (client) => {
        assert.equal(
          (await client.query("SELECT to_regclass('ha_projection_runtime_provider_session') IS NOT NULL AS present"))
            .rows[0].present,
          true,
        );
        const old = await client.query(
          `SELECT v.value FROM ha_projection_values v WHERE v.tenant_id=$1 AND v.project_id=$2 AND v.policy_epoch=$3
        AND v.model='runtime-session' AND v.owner_id='' AND (cardinality($4::text[])=0 OR v.readers && $4::text[])
        AND ha_read_index_json(v.value)->>'providerSessionId'=$5 ORDER BY v.entity_id,v.owner_id`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, scope.readers, provider.providerSessionId],
        );
        assert.equal(old.rows.length, 1);
      },
      scope,
    );
    plans.length = 0;
    assert.deepEqual(
      (await source.readRuntimeSessions(provider)).map((s) => s.runtimeSessionId),
      ["s-1"],
    );
    const nodes = explainNodes(plans);
    const scan = nodes.find((node) => node["Index Name"] === "ha_projection_runtime_provider_session_v2");
    assert.ok(scan, "provider lookup must seek the scalar index under RLS");
    assert.equal(scan["Node Type"], "Index Scan");
    assert.match(String(scan["Index Cond"]), /runtime_provider_session_id =/u);
    assert.doesNotMatch(String(scan.Filter), /ha_read_index_json/u);
    assert.equal(scan["Rows Removed by Filter"] ?? 0, 0);
    assert.equal(pgTableRowsVisited(plans, "ha_projection_values"), 1);
    assert.ok(nodes.some((node) => node["Index Name"] === "ha_projection_read_index_pending_v4"));
  });

  await t.test("only current attempts and matching event or entity rows need JSON", async () => {
    for (const query of [{ nonExitedOnly: true }, { nonExitedOnly: true, executionOwnerNodeId: "edge" }]) {
      plans.length = 0;
      assert.deepEqual(
        (await source.readRuntimeSessions(query)).map((s) => s.runtimeSessionId),
        ["s-1"],
      );
      const scans = explainNodes(plans).filter((node) => ["v", "address"].includes(String(node.Alias)));
      for (const alias of ["v", "address"])
        assert.ok(
          scans.some((node) => node.Alias === alias && String(node["Index Cond"]).includes("entity_id =")),
          alias,
        );
      assert.equal(pgTableRowsVisited(plans, "ha_projection_values"), 3);
    }
    plans.length = 0;
    assert.equal(await source.countEntities("todo", { done: true }), 1);
    assert.equal(pgTableRowsVisited(plans, "ha_projection_values"), 2);
    assert.equal((await source.readTaskImportedEvent("t-1"))?.workspaceRevision, 1);
    assert.deepEqual(
      (await source.listPinnedEntities("alice")).map((pin) => pin.entityRef),
      ["task/t-1"],
    );
    assert.equal((await source.readEventSummaries(0, 2, "fleet")).events.length, 2);
    const nodes = explainNodes(plans);
    assert.ok(nodes.some((node) => String(node["Index Cond"]).includes("task_index_id =")));
    assert.ok(
      nodes.some(
        (node) =>
          node["Index Name"] === "ha_events_migrated_task_pin" &&
          String(node["Index Cond"]).includes("actor_person_id ="),
      ),
    );
  });

  await t.test("a previous writer populates v4 and a v3 row blocks provider reads until backfill", async () => {
    await withPostgresTransaction(
      pg.pool,
      async (client) => {
        const { rows } = await client.query(`INSERT INTO ha_projection_values
        (tenant_id,project_id,policy_epoch,readers,model,entity_id,workspace_revision,value)
        VALUES ('tenant','project',1,'{a}','runtime-session','new',1,'{"runtimeSessionId":"new","providerSessionId":"native-1","outcome":"succeeded"}')
        RETURNING runtime_provider_session_id,read_index_version`);
        assert.deepEqual(rows, [{ runtime_provider_session_id: provider.providerSessionId, read_index_version: 4 }]);
        await client.query(`UPDATE ha_projection_values SET read_index_version=3,runtime_provider_session_id=NULL
        WHERE model='runtime-session' AND entity_id='s-1'`);
      },
      scope,
    );
    await assert.rejects(source.readRuntimeSessions(provider), { code: "projection_pending" });
    assert.equal((await source.readRuntimeSessions({ unsettledOnly: true })).length, 1);
    const backfill = await pg.adminPool.query(
      "SELECT ha_backfill_projection_read_indexes('tenant','project',1) AS processed",
    );
    assert.equal(backfill.rows[0].processed, 1);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE runtime_session(runtime_session_id TEXT PRIMARY KEY,value_json TEXT)");
      const insert = db.prepare("INSERT INTO runtime_session VALUES (?,?)");
      for (const row of (
        await pg.adminPool.query(`SELECT entity_id,value FROM ha_projection_values
        WHERE model='runtime-session' AND entity_id IN ('s-1','new')`)
      ).rows)
        insert.run(row.entity_id, row.value);
      for (const query of [
        provider,
        { ...provider, unsettledOnly: true },
        { ...provider, inFlightOnly: true },
        { providerSessionId: "absent" },
        { providerSessionId: "absent", inFlightOnly: true },
      ])
        assert.deepEqual(await source.readRuntimeSessions(query), readRuntimeSessions(db, query));
    } finally {
      db.close();
    }
  });
});
