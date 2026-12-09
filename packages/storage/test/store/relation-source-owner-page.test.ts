// harness-test-tier: fast
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDecisionProjectionTables } from "../../src/projection/decision-event-projection.ts";
import { createRelationGraphProjectionTables } from "../../src/projection/relation-graph-projection.ts";
import { readTaskRelationPage } from "../../src/projection/task-query-projection.ts";

const NOISE_EDGES = 150;

function ownerFixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  createRelationGraphProjectionTables(db);
  createDecisionProjectionTables(db);
  db.exec("CREATE TABLE task_snapshot (task_id TEXT PRIMARY KEY, status TEXT, updated_at TEXT NOT NULL, snapshot_json TEXT NOT NULL)");
  const insertTask = db.prepare("INSERT INTO task_snapshot VALUES (?, 'planned', '2026-12-01T00:00:00.000Z', ?)"),
    insertDecision = db.prepare(
      "INSERT INTO decision(decision_id,decision_sort_key,state,title,question,risk_tier,urgency,vertical,preset,decision_class,applies_json,proposer_json,arbiter_json,proposed_at,decided_at,workspace_revision) VALUES (?, ?, 'proposed', 't', 'q', 'high', 'medium', 'v', 'p', 'ordinary', '{}', ?, NULL, '2026-12-01T00:00:00.000Z', NULL, 1)",
    ),
    insertEdge = db.prepare(
      "INSERT INTO relation_edge VALUES (?, ?, ?, 'awaits', 'retired', NULL, ?, 1, '2026-12-01T00:00:00.000Z', ?, 'current', NULL)",
    ),
    task = (taskId: string, personId: string) =>
      insertTask.run(taskId, JSON.stringify({ task: { taskId, createdBy: { principal: { personId }, executor: null } } })),
    edge = (relationId: string, sourceRef: string, personId: string) =>
      insertEdge.run(
        relationId,
        sourceRef,
        `person/${personId}`,
        sourceRef,
        JSON.stringify({
          direction: "directed",
          strength: "strong",
          origin: "declared",
          rationale: "question: fixture",
          sourcePath: "fixture",
          recordIndex: 0,
        }),
      );
  // Other people's answered asks sort before the reader's: a global LIMIT fills with them first.
  for (let index = 0; index < NOISE_EDGES; index += 1) {
    const id = String(index).padStart(3, "0");
    task(`task_noise_${id}`, `person-noise-${String(index % 7)}`);
    edge(`rel_${id}`, `task/task_noise_${id}`, "owner");
  }
  task("task_mine", "person-owner");
  insertDecision.run("dec_mine", "dec_mine", JSON.stringify({ principal: { personId: "person-owner" }, executor: null }));
  insertDecision.run("dec_noise", "dec_noise", JSON.stringify({ principal: { personId: "person-noise-0" }, executor: null }));
  edge("rel_900_mine_task", "task/task_mine", "someone");
  edge("rel_901_mine_decision", "decision/dec_mine", "someone");
  edge("rel_902_noise_decision", "decision/dec_noise", "someone");
  edge("rel_903_unknown_kind", "agent/person-owner", "someone");
  edge("rel_904_claim_anchor", "decision/dec_mine/CH1", "someone");
  edge("rel_905_missing_task", "task/task_absent", "someone");
  return db;
}

test("answered-awaits pages filter the source owner before LIMIT, so 150 foreign edges never starve the reader", () => {
  const db = ownerFixture();
  try {
    const page = { relationType: "awaits", state: "retired", limit: 50 } as const;
    // The pre-pushdown shape: a global page holds only other people's edges.
    const global = readTaskRelationPage(db, page);
    assert.equal(global.rows.length, 50);
    assert.equal(
      global.rows.some(({ sourceRef }) => sourceRef === "task/task_mine"),
      false,
    );
    const owned = readTaskRelationPage(db, { ...page, sourceOwnerPersonId: "person-owner" });
    assert.deepEqual(
      owned.rows.map(({ relationId }) => relationId),
      ["rel_900_mine_task", "rel_901_mine_decision"],
    );
    assert.equal(owned.page?.nextCursor, null);
    const noise = readTaskRelationPage(db, { ...page, limit: 500, sourceOwnerPersonId: "person-noise-0" });
    assert.equal(noise.rows.length, Math.ceil(NOISE_EDGES / 7) + 1);
    assert.equal(readTaskRelationPage(db, { ...page, sourceOwnerPersonId: "person-nobody" }).rows.length, 0);
  } finally {
    db.close();
  }
});

test("the source-owner page is driven by the type/state page index with primary-key owner probes", () => {
  const db = ownerFixture();
  try {
    let explained: readonly { readonly detail: string }[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("owner_task"))
        explained = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
          "awaits",
          "retired",
          "person-owner",
          "person-owner",
          "",
          51,
        ) as typeof explained;
      return statement;
    }) as typeof db.prepare;
    readTaskRelationPage(db, { relationType: "awaits", state: "retired", sourceOwnerPersonId: "person-owner", limit: 50 });
    const plan = explained.map(({ detail }) => detail);
    console.log(`EXPLAIN QUERY PLAN (sqlite answeredForYou page):\n${plan.join("\n")}`);
    assert.ok(
      plan.some((detail) => /relation_edge USING (COVERING )?INDEX relation_edge_type_state_page/u.test(detail)),
      plan.join("\n"),
    );
    assert.ok(plan.some((detail) => /SEARCH owner_task USING .*\(task_id=\?\)/u.test(detail)), plan.join("\n"));
    assert.ok(plan.some((detail) => /SEARCH owner_decision USING .*\(decision_id=\?\)/u.test(detail)), plan.join("\n"));
    assert.equal(
      plan.some((detail) => /^SCAN (relation_edge|owner_task|owner_decision)\b(?! USING)/u.test(detail)),
      false,
    );
    assert.equal(
      plan.some((detail) => /USE TEMP B-TREE FOR ORDER BY/u.test(detail)),
      false,
    );
  } finally {
    db.close();
  }
});
