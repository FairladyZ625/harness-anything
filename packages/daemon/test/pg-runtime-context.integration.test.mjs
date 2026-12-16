// harness-test-tier: integration
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { sha256Text } from "@harness-anything/kernel";
import { createPgTaskProjectionSource } from "../../storage/src/pg/pg-task-source.ts";
import { createPgTaskQueryReader } from "../../storage/src/pg/pg-task-query-reader.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { QUERY_SETTINGS_BASE } from "../../storage/test/postgres/pg-task-event-parity.fixture.ts";
import { readAuthoredNode } from "../../storage/src/authored-node-read.ts";
import { pgReadinessCount, reportPgVersion } from "../../storage/test/postgres/pg-explain.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { readTaskRuntimeContext } from "../src/daemon-host/task-runtime-context-read.ts";
import { READ_WORK_ID, READ_WORK_LEAF_ID as taskId } from "./fixtures/g38-read-ledger.mjs";
import { rebuildReadProjection, seedPgReadLedger } from "./fixtures/g38-read-pg-seed.mjs";

const scope = { tenantId: "g38", projectId: "read", policyEpoch: 0, readers: [] },
  repoId = "g38-read",
  taskRef = `task/${taskId}`,
  dispatchId = `dispatch_${sha256Text("read-work-leaf-dispatch").slice(0, 24)}`;

async function seed({ pool, adminPool: db }, root) {
  await seedPgReadLedger(
    { pool, scope, repoId, readAuthoredDocument: (logical) => readAuthoredNode(path.join(root, "harness", logical)) },
    "task-history",
    512,
  );
  await rebuildReadProjection(db);
  const digest = "sha256:" + "b".repeat(64);
  await db.query(
    `UPDATE ha_task_snapshots SET package_path='tasks/leaf',
       snapshot=jsonb_set(snapshot,'{task,presetSnapshotDigest}',to_jsonb($2::text)) ||
         '{"executions":[{"executionId":"prior","iteration":1},{"executionId":"execution-work-leaf","iteration":2}]}'::jsonb
       WHERE task_id=$1`,
    [taskId, digest],
  );
  await db.query("UPDATE ha_task_snapshots SET package_path='tasks/work' WHERE task_id=$1", [READ_WORK_ID]);
  await db.query(
    `UPDATE ha_decisions SET value=value || jsonb_build_object('state','in_effect','claims',$1::jsonb,
       'decisionClass', CASE WHEN decision_id='dec_TEXT_ONLY' THEN 'standing_policy' ELSE 'ordinary' END,
       'appliesTo','{"modules":["packages/daemon"],"productLines":[]}'::jsonb)`,
    [
      JSON.stringify(
        Array.from({ length: 6 }, (_, i) => ({ id: `C${i + 1}`, text: `claim ${i + 1}`, loadBearing: i === 5 })),
      ),
    ],
  );
  for (const [id, source, target, type] of [
    ["a", taskRef, "person/owner", "assigned-to"],
    ["b", "decision/dec_E2/CH1", taskRef, "derives"],
    ["c", "decision/dec_E10/CH1", taskRef, "derives"],
    ["d", "decision/dec_E10/C1", "fact/F-11111111", "evidenced-by"],
    ["e", "decision/dec_E2/C6", "fact/F-22222222", "evidenced-by"],
    ["f", "decision/dec_E2/C1", "fact/F-11111111", "evidenced-by"],
  ]) {
    const value = {
      id,
      source,
      target,
      type,
      state: "active",
      direction: "directed",
      origin: "declared",
      strength: "strong",
      sourcePath: "fixture",
      recordIndex: 0,
      revision: 1,
      targetObservedVersion: null,
      rationale: "assigned-to: expiresAt=2030-01-01T00:00:00Z",
    };
    await db.query(
      `INSERT INTO ha_relations (tenant_id,project_id,policy_epoch,relation_id,source_ref,target_ref,
      relation_type,relation_state,workspace_revision,value,freshness)
      VALUES ('g38','read',0,$1,$2,$3,$4,'active',1,$5,'current')`,
      [id, source, target, type, value],
    );
  }
  const put = (model, id, value) =>
    db.query(
      `INSERT INTO ha_projection_values
    (tenant_id,project_id,policy_epoch,model,entity_id,workspace_revision,value)
    VALUES ('g38','read',0,$1,$2,1,$3)`,
      [model, id, JSON.stringify(value)],
    );
  await put("preset", digest, { profile: { outputShape: "repository-diff" } });
  for (const [name, body] of [
    ["tasks/work/task_plan.md", "# Work\n\n## Goal\n\nMaintain quality."],
    ["tasks/leaf/task_plan.md", "Modify `packages/daemon/src/example.ts`."],
    [
      `tasks/leaf/artifacts/rulings/${dispatchId}.md`,
      JSON.stringify({ schema: "worker-escalation/v1", taskId, dispatchId, question: "Ship?" }),
    ],
    [
      `tasks/leaf/artifacts/rulings/${dispatchId}.resolution.md`,
      JSON.stringify({
        schema: "worker-escalation-resolution/v1",
        taskId,
        dispatchId,
        answer: "Proceed",
        answeredAt: "2026-11-04T00:00:00Z",
      }),
    ],
    [
      `tasks/leaf/artifacts/dispatches/${dispatchId}.json`,
      JSON.stringify({ schema: "runtime-dispatch/v1", lastConclusion: "Verified", exitHead: "abcd" }),
    ],
  ])
    await put("document", name, {
      body,
      path: name,
      workspaceRevision: 1,
      blobSha256: sha256Text(body),
      size: Buffer.byteLength(body),
      mediaType: "text/markdown",
    });
  await db.query(`INSERT INTO ha_projection_values (tenant_id,project_id,policy_epoch,model,entity_id,workspace_revision,value)
      SELECT 'g38','read',0,'other','history-'||n,1,'{}' FROM generate_series(1,4000) n`);
  await db.query("ANALYZE");
}

test("runtime context preserves the complete v3 response within one bounded PostgreSQL read session", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-context-")),
    fixture = await pgRuntimeFixture(),
    stats = new Int32Array(new SharedArrayBuffer(5 * 4));
  let reader, worker;
  try {
    mkdirSync(path.join(root, "harness"));
    writeFileSync(path.join(root, "harness/harness.yaml"), QUERY_SETTINGS_BASE);
    await reportPgVersion(fixture.pool, "runtime-context");
    await seed(fixture, root);
    await fixture.adminPool.query("ALTER DATABASE postgres SET log_parameter_max_length = 0");
    await fixture.adminPool.query("ALTER DATABASE postgres SET log_statement = 'all'");
    const log = path.join(fixture.root, "postgres.log");
    reader = createPgTaskQueryReader({ scope, repoId }, ({ responsePort, ready, state, path }) => {
      worker = new Worker(new URL("./fixtures/runtime-context-pg-worker.mjs", import.meta.url), {
        workerData: {
          connectionString: fixture.connectionString,
          scope,
          repoId,
          responsePort,
          ready,
          state,
          path,
          stats,
        },
        transferList: [responsePort],
        execArgv: [],
      });
      return worker;
    });
    const measure = () => {
      stats.fill(0, 0, 4);
      const calls = {},
        sql = {},
        start = performance.now();
      const value = reader.withSession((projection) =>
        readTaskRuntimeContext(
          root,
          new Proxy(projection, {
            get(target, key) {
              const method = target[key];
              if (typeof method !== "function") return method;
              return (...args) => {
                const before = stats[0];
                const result = method(...args);
                calls[key] = (calls[key] ?? 0) + 1;
                sql[key] = (sql[key] ?? 0) + stats[0] - before;
                return result;
              };
            },
          }),
          taskId,
        ),
      );
      return {
        value,
        ms: performance.now() - start,
        calls,
        sql,
        rpc: Object.values(calls).reduce((a, b) => a + b, 0),
        queries: stats[0],
        cuts: stats[1],
        savepoints: stats[2],
        claims: stats[3],
      };
    };
    const offset = statSync(log).size;
    const { value, ...counts } = measure();
    counts.readiness = pgReadinessCount(readFileSync(log).subarray(offset).toString());
    const times = Array.from({ length: 7 }, () => {
      const warm = measure();
      assert.deepEqual(warm.value, value);
      return warm.ms;
    }).sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ counts, times, hash: sha256Text(JSON.stringify(value)) }));
    // Frozen complete JSON of the unoptimized reader for this deterministic fixture.
    assert.equal(sha256Text(JSON.stringify(value)), "09521e3266f98ff5c68f58a36cd0268269b5caa8fa757e053a4b31c6a83fa893");
    assert.match(value.causalContext, /<standing-policy /u);
    assert.match(value.causalContext, /fact\/F-22222222.*fact\/F-11111111/su);
    assert.match(value.causalContext, /Maintain quality/u);
    assert.equal(value.snapshot.task.assignment.assignee.personId, "owner");
    assert.equal(value.worktree.branch, taskId);
    assert.equal(value.snapshot.workspace.state, "bound");
    assert.equal(value.continuationContext.lastConclusion, "Verified");
    assert.match(value.escalationContext, /Ship\?/u);
    assert.match(value.reviewerNote, /closeout-reviewer/u);
    // Original trace: 47 projection RPCs, 384 SQL statements, 44 cut reads.
    assert.equal(counts.cuts, 1);
    assert.equal(counts.readiness, 1);
    assert.ok(counts.rpc <= 18, JSON.stringify(counts));
    assert.ok(counts.queries <= 110);
    stats[4] = 1;
    assert.deepEqual(measure().value, value);
    stats[4] = 0;
    const cut = reader.withSession((projection) => projection.readCut());
    await fixture.adminPool.query("UPDATE ha_projection_meta SET watermark=watermark-1");
    assert.deepEqual(
      reader.withSession((projection) => projection.readCut()),
      {
        ...cut,
        status: "pending",
        watermark: cut.watermark - 1,
      },
      "the next session must resolve its own cut",
    );
    const result = once(worker, "message", { signal: AbortSignal.timeout(10000) });
    reader.close();
    const [scans] = await result;
    t.diagnostic(JSON.stringify(scans));
    // The existing event visibility subquery also reads the single-row watermark table.
    for (const table of ["ha_task_snapshots", "ha_projection_values", "ha_events"]) {
      const accesses = scans.filter(([name]) => name === table);
      assert.ok(accesses.length > 0, `missing EXPLAIN for ${table}`);
      assert.ok(
        accesses.every(([, type]) => type !== "Seq Scan"),
        JSON.stringify(accesses),
      );
    }
    await verifyReaderScope(fixture);
  } finally {
    reader?.close();
    await worker?.terminate();
    await fixture.pool.end();
    await fixture.close();
    removeTempRepository(root);
  }
});

async function verifyReaderScope({ pool, adminPool }) {
  await adminPool.query("UPDATE ha_repo_heads SET readers=ARRAY['leaf-reader']");
  await adminPool.query("UPDATE ha_projection_meta SET readers=ARRAY['leaf-reader']");
  await adminPool.query("UPDATE ha_task_snapshots SET readers=ARRAY['leaf-reader'] WHERE task_id=$1", [taskId]);
  const leaf = "tasks/leaf/task_plan.md";
  await adminPool.query("UPDATE ha_projection_values SET readers=ARRAY['leaf-reader'] WHERE entity_id=$1", [leaf]);
  const scoped = createPgTaskProjectionSource({ pool, repoId, scope: { ...scope, readers: ["leaf-reader"] } });
  const index = await scoped.readTaskAncestorIndex(taskId);
  assert.deepEqual(
    index.rows.map((row) => row.taskId),
    [taskId],
    "stop at an invisible parent",
  );
  const metadata = await scoped.readDocumentMetadataBatch([leaf, "tasks/work/task_plan.md", leaf]);
  assert.deepEqual(
    metadata.map(({ document }) => document?.path ?? null),
    [leaf, null, leaf],
  );
  assert.deepEqual(await scoped.readEventWitnessBatch([1, 2, 1]), [null, null, null]);
}
