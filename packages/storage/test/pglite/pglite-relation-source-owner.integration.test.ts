// harness-test-tier: integration
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { readVersionedRelationsInTransaction } from "../../src/pg/pg-relation-queries.ts";
import { createPGliteStorageBackend } from "../../src/pglite/storage-backend.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { explainNodes, tracedPgReads } from "../postgres/pg-explain.fixture.ts";

const scope = { tenantId: "owner", projectId: "awaits", policyEpoch: 1, readers: ["one"] };
const NOISE_EDGES = 150;

test("pglite answered-awaits pages filter the source owner before LIMIT and probe owners by primary key", async (context) => {
  if (Number(process.versions.node.split(".")[0]) < 26) {
    context.skip("PGlite integration requires Node.js 26 or newer.");
    return;
  }
  const backend = await createPGliteStorageBackend({ repoId: "owner", storage: { backend: "pglite", scope } });
  const pool = backend.pool as unknown as Pool;
  try {
    const task = (taskId: string, personId: string, readers = scope.readers) =>
      pool.query(
        `INSERT INTO ha_task_snapshots(tenant_id,project_id,policy_epoch,readers,task_id,workspace_revision,snapshot)
         VALUES($1,$2,$3,$4,$5,1,$6)`,
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          readers,
          taskId,
          { task: { taskId, createdBy: { principal: { personId }, executor: null } }, executions: [] },
        ],
      );
    const decision = (decisionId: string, personId: string) =>
      pool.query(
        `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,readers,decision_id,workspace_revision,value)
         VALUES($1,$2,$3,$4,$5,1,$6)`,
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          scope.readers,
          decisionId,
          { decisionId, proposer: { principal: { personId }, executor: null } },
        ],
      );
    const edge = (relationId: string, source: string) =>
      pool.query(
        `INSERT INTO ha_relations(tenant_id,project_id,policy_epoch,readers,relation_id,source_ref,target_ref,
           relation_type,relation_state,workspace_revision,value,freshness)
         VALUES($1,$2,$3,$4,$5,$6,'person/owner','awaits','retired',1,$7,'current')`,
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          scope.readers,
          relationId,
          source,
          {
            id: relationId,
            revision: 1,
            source,
            target: "person/owner",
            type: "awaits",
            state: "retired",
            direction: "directed",
            origin: "declared",
            strength: "strong",
            rationale: "question: fixture",
            targetObservedVersion: null,
            sourcePath: "fixture",
            recordIndex: 0,
          },
        ],
      );
    for (let index = 0; index < NOISE_EDGES; index += 1) {
      const id = String(index).padStart(3, "0");
      await task(`task_noise_${id}`, `person-noise-${String(index % 7)}`);
      await edge(`rel_${id}`, `task/task_noise_${id}`);
    }
    await task("task_mine", "person-owner");
    await task("task_mine_hidden", "person-owner", ["someone-else"]);
    await decision("dec_mine", "person-owner");
    await decision("dec_noise", "person-noise-0");
    await edge("rel_900_mine_task", "task/task_mine");
    await edge("rel_901_mine_decision", "decision/dec_mine");
    await edge("rel_902_noise_decision", "decision/dec_noise");
    await edge("rel_903_hidden_owner_task", "task/task_mine_hidden");
    await edge("rel_904_claim_anchor", "decision/dec_mine/CH1");
    await pool.query("ANALYZE");

    const plans: { readonly sql: string; readonly plan: unknown }[] = [];
    const traced = tracedPgReads(pool, plans, (sql) => sql.includes("owner_task"));
    const read = (database: Pool, sourceOwnerPersonId?: string) =>
      withPostgresTransaction(
        database,
        async (client) => {
          await client.query("SET LOCAL enable_seqscan = off");
          return readVersionedRelationsInTransaction(client, scope, scope.readers, {
            relationType: "awaits",
            state: "retired",
            limit: 51,
            ...(sourceOwnerPersonId === undefined ? {} : { sourceOwnerPersonId }),
          });
        },
        scope,
      );
    const global = await read(pool);
    assert.equal(global.length, 51);
    assert.equal(
      global.some(({ sourceRef }) => sourceRef === "task/task_mine"),
      false,
      "the pre-pushdown global page is filled by other people's edges",
    );
    const owned = await read(traced, "person-owner");
    assert.deepEqual(
      owned.map(({ relationId }) => relationId),
      ["rel_900_mine_task", "rel_901_mine_decision"],
      "an owner task the reader cannot see never qualifies its edge",
    );
    const nodes = plans.flatMap(({ plan }) => explainNodes(plan));
    console.log(`EXPLAIN ANALYZE (pglite answeredForYou page): ${JSON.stringify(plans.map(({ plan }) => plan))}`);
    const scans = nodes.filter((node) => typeof node["Relation Name"] === "string");
    for (const relation of ["ha_task_snapshots", "ha_decisions"])
      assert.ok(
        scans.some(
          (node) =>
            node["Relation Name"] === relation &&
            /Index/u.test(String(node["Node Type"])) &&
            node["Index Name"] !== undefined,
        ),
        `${relation} owner probe must be an index scan: ${JSON.stringify(scans)}`,
      );
    assert.equal(
      scans.some((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] !== "ha_relations"),
      false,
      JSON.stringify(scans),
    );
  } finally {
    await backend.close();
  }
});
