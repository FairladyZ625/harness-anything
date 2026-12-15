// harness-test-tier: integration
import test, { after, describe, before } from "node:test";
import { relationCycleAuditCases } from "./relation-cycle-audit.fixture.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";
import { PG_RELATION_CYCLE_TABLES } from "../../src/pg/pg-relation-cycle-audit.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import assert from "node:assert/strict";
import { Pool } from "pg";
import {
  findRelationCycleWitnesses,
  type RelationCycleEdge,
} from "@harness-anything/kernel/internal/domain/relation-cycle.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import {
  admitPgRelationEdge,
  materializePgProjectionEvent,
  materializePgProjectionEvents,
  type PgProjectionScope,
} from "../../src/pg/index.ts";
import { compileRelationCreatedEvent } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { deriveRelationId } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { readVersionedRelationsInTransaction } from "../../src/pg/pg-relation-queries.ts";
import { explainNodes, tracedPgReads } from "./pg-explain.fixture.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-relation-cycle-audit", () => {
  let fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>;
  before(async () => {
    fixture = await pgRuntimeFixture();
  });
  after(async () => {
    if (fixture) {
      await fixture.pool.end();
      await fixture.close();
    }
  });
  for (const [name, run] of Object.entries(
    relationCycleAuditCases(async (_root, scope, repoId) => {
      // Cases use disjoint scopes; cost pairs reopen the same scope on the one managed server.
      await withPostgresTransaction(
        fixture.pool,
        async (client) => {
          for (const table of ["ha_relations", ...PG_RELATION_CYCLE_TABLES])
            await client.query(`DELETE FROM ${table} WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3`, [
              scope.tenantId,
              scope.projectId,
              scope.policyEpoch,
            ]);
        },
        scope,
      );
      return {
        pool: fixture.pool,
        projection: createPgTaskProjectionSource({ pool: fixture.pool, scope, repoId, ownsPool: false }),
        close: async () => {}, // The suite owns the server and closes it after every case has finished.
      };
    }),
  ))
    test(name, run);
});

describe("pg-relation-cycle-skew", () => {
  const SCOPE: PgProjectionScope & { readonly readers: readonly string[] } = {
    tenantId: "tenant-pg-skew",
    projectId: "project-pg-skew",
    policyEpoch: 1,
    readers: ["reader-pg-skew"],
  };

  function createBarrier(parties: number): () => Promise<void> {
    let arrived = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      arrived += 1;
      if (arrived >= parties) release();
      await gate;
    };
  }

  test("real PostgreSQL dual-session barrier: sharded pg_advisory_xact_lock closes A->B || B->A Write Skew and strips snapshot JSONB bloat", async () => {
    const fixture = await pgRuntimeFixture();
    const pool = new Pool({ connectionString: fixture.connectionString, max: 4 });
    try {
      // 1. Real dual-session barrier under PostgreSQL READ COMMITTED with FORCE RLS:
      //    Both sessions synchronize before locking, then attempt reverse edges A->B and B->A.
      const barrier = createBarrier(2);
      const results = await Promise.allSettled([
        withPostgresTransaction(
          pool,
          async (client) => {
            await barrier();
            await admitPgRelationEdge(client, SCOPE, {
              relationId: "pg_rel_a_b",
              sourceRef: "task/A",
              targetRef: "task/B",
              relationType: "depends-on",
              direction: "directed",
              state: "active",
              workspaceRevision: 1,
              occurredAt: "2026-12-09T12:00:00.000Z",
            });
          },
          SCOPE,
        ),
        withPostgresTransaction(
          pool,
          async (client) => {
            await barrier();
            await admitPgRelationEdge(client, SCOPE, {
              relationId: "pg_rel_b_a",
              sourceRef: "task/B",
              targetRef: "task/A",
              relationType: "depends-on",
              direction: "directed",
              state: "active",
              workspaceRevision: 2,
              occurredAt: "2026-12-09T12:00:01.000Z",
            });
          },
          SCOPE,
        ),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      assert.equal(fulfilled.length, 1, `expected exactly 1 committed transaction, got ${fulfilled.length}`);
      assert.equal(rejected.length, 1, `expected exactly 1 rejected transaction, got ${rejected.length}`);
      assert.equal((rejected[0]!.reason as { readonly code?: string }).code, "relation_cycle");

      // Verify committed DB rows have 0 cycles.
      const rows = await withPostgresTransaction(
        pool,
        async (client) =>
          (
            await client.query<{
              relation_id: string;
              source_ref: string;
              target_ref: string;
              relation_type: RelationCycleEdge["relationType"];
              direction: RelationCycleEdge["direction"];
              relation_state: RelationCycleEdge["state"];
            }>(
              `SELECT relation_id, source_ref, target_ref, relation_type, value->>'direction' AS direction, relation_state
               FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3`,
              [SCOPE.tenantId, SCOPE.projectId, SCOPE.policyEpoch],
            )
          ).rows,
        SCOPE,
      );
      assert.equal(rows.length, 1);
      assert.deepEqual(
        findRelationCycleWitnesses(
          rows.map((r) => ({
            relationId: r.relation_id,
            sourceRef: r.source_ref,
            targetRef: r.target_ref,
            relationType: r.relation_type,
            direction: r.direction,
            state: r.relation_state,
          })),
        ),
        [],
      );

      // 2. Real PostgreSQL ha_task_snapshots JSONB stripping + latest_submission_commit_sha trace query + hydration.
      const taskId = "task_pg_real_bloat";
      const baseEvents = lifecycleFixture({
        taskId,
        executionId: "exec_pg_001",
        reviewId: "rev_pg_001",
        complete: false,
      }).events;
      const created = baseEvents[0]! as Extract<TaskEventV1, { readonly type: "task_created" }>;
      const started = baseEvents[1]! as Extract<TaskEventV1, { readonly type: "execution_started" }>;
      const submitted = baseEvents[2]! as Extract<TaskEventV1, { readonly type: "execution_submitted" }>;
      const commitSha = "b".repeat(40);

      // This projection-only fixture writes revisions 10–12 directly. Keep the repository's
      // authoritative ledger head aligned so projection watermark validation sees a real source cut.
      await withPostgresTransaction(
        pool,
        async (client) => {
          await client.query(
            `INSERT INTO ha_repo_heads
               (tenant_id, project_id, policy_epoch, repo_id, revision, head_op_id, head_event_digest, head_digest, readers)
             VALUES ($1, $2, $3, $4, 12, 'op-pg-12', 'sha256:fixture-head', 'sha256:fixture-head', $5)
             ON CONFLICT (tenant_id, project_id, repo_id) DO UPDATE
               SET revision = 12, head_op_id = 'op-pg-12',
                   head_event_digest = 'sha256:fixture-head', head_digest = 'sha256:fixture-head'`,
            [SCOPE.tenantId, SCOPE.projectId, SCOPE.policyEpoch, "repo-pg-skew", SCOPE.readers],
          );
        },
        SCOPE,
      );

      await withPostgresTransaction(
        pool,
        async (client) => {
          await materializePgProjectionEvent(client, SCOPE, {
            event: { ...created, workspaceRevision: 10, eventId: "evt-pg-10", opId: "op-pg-10" },
            sourceRevision: 10,
            sourceHeadRevision: 10,
          });
          await materializePgProjectionEvent(client, SCOPE, {
            event: { ...started, workspaceRevision: 11, eventId: "evt-pg-11", opId: "op-pg-11" },
            sourceRevision: 11,
            sourceHeadRevision: 11,
          });
          await materializePgProjectionEvent(client, SCOPE, {
            event: {
              ...submitted,
              workspaceRevision: 12,
              eventId: "evt-pg-12",
              opId: "op-pg-12",
              payload: {
                ...submitted.payload,
                execution: {
                  ...submitted.payload.execution,
                  submission: { ...submitted.payload.execution.submission!, commitSha },
                },
              },
            },
            sourceRevision: 12,
            sourceHeadRevision: 12,
          });
        },
        SCOPE,
      );

      // Check raw ha_task_snapshots row has stripped executions/reviews and populated latest_submission_commit_sha.
      const rawRow = await withPostgresTransaction(
        pool,
        async (client) =>
          (
            await client.query<{
              snapshot: { executions: unknown[]; reviews: unknown[] };
              latest_submission_commit_sha: string | null;
            }>(
              `SELECT snapshot, latest_submission_commit_sha FROM ha_task_snapshots
               WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4`,
              [SCOPE.tenantId, SCOPE.projectId, SCOPE.policyEpoch, taskId],
            )
          ).rows[0]!,
        SCOPE,
      );
      assert.deepEqual(rawRow.snapshot.executions, []);
      assert.deepEqual(rawRow.snapshot.reviews, []);
      assert.equal(rawRow.latest_submission_commit_sha, commitSha);

      // Check PgTaskProjectionSource hydrates executions and finds task via submissionCommitShas & readTaskExists.
      const source = createPgTaskProjectionSource({ pool, scope: SCOPE, repoId: "repo-pg-skew" });
      const hydrated = await source.readSnapshot(taskId);
      assert.ok(hydrated !== null);
      assert.equal(hydrated.executions.length, 1);
      assert.equal(hydrated.executions[0]!.submission?.commitSha, commitSha);
      assert.equal(await source.readTaskExists(taskId), true);
      assert.equal(await source.readTaskExists("task_absent"), false);
      const byCommit = await source.readTaskIndex({ submissionCommitShas: [commitSha] });
      assert.deepEqual(
        byCommit.rows.map((r) => [r.taskId, r.submissionCommitShas]),
        [[taskId, [commitSha]]],
      );
    } finally {
      await pool.end();
      await fixture.close();
    }
  });

  function dependsOn(from: string, to: string, workspaceRevision: number) {
    const identity = {
      source: `task/task-live-${from.toLowerCase()}`,
      target: `task/task-live-${to.toLowerCase()}`,
      type: "depends-on" as const,
      direction: "directed" as const,
    };
    return compileRelationCreatedEvent({
      opId: `op-live-${from.toLowerCase()}-${to.toLowerCase()}`,
      workspaceRevision,
      actor: { principal: { personId: "person-live" }, executor: null },
      source: "local",
      occurredAt: "2026-12-09T12:00:00.000Z",
      record: {
        relation_id: deriveRelationId(identity),
        ...identity,
        origin: "declared",
        state: "active",
        rationale: "live cycle admission",
        targetObservedVersion: null,
      },
    });
  }

  test("live PostgreSQL append path: opted-in materialization rejects A->B || B->A while replay mirrors stock cycles", async () => {
    const fixture = await pgRuntimeFixture();
    const pool = new Pool({ connectionString: fixture.connectionString, max: 4 });
    const live = { ...SCOPE, tenantId: "tenant-pg-live" },
      replay = { ...SCOPE, tenantId: "tenant-pg-replay" };
    const project = (scope: typeof SCOPE, revision: number, from: string, to: string, admit: boolean) =>
      withPostgresTransaction(
        pool,
        (client) =>
          materializePgProjectionEvents(
            client,
            scope,
            { revision, events: [dependsOn(from, to, revision)] },
            undefined,
            {
              admitLiveRelationCycles: admit,
            },
          ),
        scope,
      );
    const relationCount = async (scope: typeof SCOPE) =>
      Number(
        (
          await withPostgresTransaction(
            pool,
            (client) =>
              client.query<{ n: string }>(
                "SELECT count(*) AS n FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
                [scope.tenantId, scope.projectId, scope.policyEpoch],
              ),
            scope,
          )
        ).rows[0]!.n,
      );
    try {
      // Seed membership sequentially so both racing sessions start from a warm projection.
      await project(live, 1, "X", "Y", true);
      const barrier = createBarrier(2);
      const raced = await Promise.allSettled([
        (async () => {
          await barrier();
          await project(live, 2, "A", "B", true);
        })(),
        (async () => {
          await barrier();
          await project(live, 3, "B", "A", true);
        })(),
      ]);
      const rejected = raced.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      assert.equal(rejected.length, 1, `expected exactly 1 rejected live append, got ${rejected.length}`);
      assert.equal((rejected[0]!.reason as { readonly code?: string }).code, "relation_cycle");
      assert.equal(await relationCount(live), 2);

      // Direct replay/parity callers keep the default and mirror an already-admitted stock cycle.
      await project(replay, 1, "A", "B", false);
      await project(replay, 2, "B", "C", false);
      await project(replay, 3, "C", "A", false);
      assert.equal(await relationCount(replay), 3);
    } finally {
      await pool.end();
      await fixture.close();
    }
  });
});

describe("pg-relation-source-owner", () => {
  const scope = { tenantId: "owner", projectId: "awaits", policyEpoch: 1, readers: ["one"] };
  const NOISE_EDGES = 150;

  test("PostgreSQL answered-awaits pages filter the source owner before LIMIT and probe owners by primary key", async () => {
    const fixture = await pgRuntimeFixture();
    try {
      const task = (taskId: string, personId: string, readers = scope.readers) =>
        fixture.adminPool.query(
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
        fixture.adminPool.query(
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
        fixture.adminPool.query(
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
      await fixture.adminPool.query("ANALYZE");

      const plans: { readonly sql: string; readonly plan: unknown }[] = [];
      const traced = tracedPgReads(fixture.pool, plans, (sql) => sql.includes("owner_task"));
      const read = (database: typeof fixture.pool, sourceOwnerPersonId?: string) =>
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
      const global = await read(fixture.pool);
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
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
