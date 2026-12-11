// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

test("ha_runtime_unsettled keeps forced RLS and the scope policy under a non-owner role", async () => {
  const fixture = await pgRuntimeFixture();
  try {
    const relation = (
      await fixture.adminPool.query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='ha_runtime_unsettled'::regclass",
      )
    ).rows[0];
    assert.deepEqual(relation, { relrowsecurity: true, relforcerowsecurity: true });
    const policies = (
      await fixture.adminPool.query(
        "SELECT polname, polqual IS NOT NULL AS has_using, polwithcheck IS NOT NULL AS has_check FROM pg_policy WHERE polrelid='ha_runtime_unsettled'::regclass",
      )
    ).rows;
    assert.ok(
      policies.some(
        (policy) => policy.polname === "ha_runtime_unsettled_scope_policy" && policy.has_using && policy.has_check,
      ),
    );

    // Scope isolation under a real non-owner role, not just the query's own WHERE.
    await fixture.adminPool.query(
      "INSERT INTO ha_runtime_unsettled(tenant_id,project_id,policy_epoch,readers,entity_id,value) VALUES ('t','p',0,'{}','session-1','{}')",
    );
    const client = await fixture.pool.connect();
    try {
      await client.query(
        "SELECT set_config('ha.tenant_id','other',false), set_config('ha.project_id','other',false), set_config('ha.policy_epoch','0',false)",
      );
      assert.equal((await client.query("SELECT count(*)::int AS count FROM ha_runtime_unsettled")).rows[0].count, 0);
      await assert.rejects(
        () =>
          client.query(
            "INSERT INTO ha_runtime_unsettled(tenant_id,project_id,policy_epoch,readers,entity_id,value) VALUES ('t','p',0,'{}','session-2','{}')",
          ),
        /row-level security policy/u,
      );
      await client.query("SELECT set_config('ha.tenant_id','t',false), set_config('ha.project_id','p',false)");
      assert.equal((await client.query("SELECT count(*)::int AS count FROM ha_runtime_unsettled")).rows[0].count, 1);
    } finally {
      client.release();
    }
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
