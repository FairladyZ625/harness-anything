// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { compileDecisionWrite, deriveRelationId } from "@harness-anything/kernel";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import type { DocumentState } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { listPgDecisionRows } from "../../src/pg/pg-decision-list.ts";
import { listDecisionRowsPage, reduceDecisionEvent } from "../../src/projection/decision-event-projection.ts";
import { refreshDecisionListReview } from "../../src/projection/decision-projection-reducer.ts";
import { decisionProjectionDatabase, proposal } from "./relation-graph-projection.fixtures.ts";

function buildFixture() {
  const db = decisionProjectionDatabase();
  const decisionId = "dec_HOTPATH_01";
  const baseDraft = proposal(1, decisionId);
  const relationId = deriveRelationId({
    source: `decision/${decisionId}`,
    target: "task/task_00000000000000000000000001",
    type: "derives",
    direction: "directed",
  });
  const compiled = compileDecisionWrite({
    decisionReviewRequirement: "off",
    event: {
      ...baseDraft,
      payload: {
        ...baseDraft.payload,
        decisionClass: "standing_policy",
        appliesTo: { modules: ["packages/daemon"], productLines: ["core"] },
        relations: [
          {
            relation_id: relationId,
            source: `decision/${decisionId}`,
            target: "task/task_00000000000000000000000001",
            type: "derives",
            strength: "strong",
            direction: "directed",
            origin: "declared",
            rationale: "Tracks decision linkage for negative-control hydration assertions.",
            state: "active",
          },
        ],
      },
    },
    currentDecision: null,
    currentRelations: [],
    currentDocument: null,
  });
  const state = reduceDecisionDocument(null, compiled.event);
  const claim = compiled.event.payload.decisionDocumentClaim;
  const document = {
    path: claim.path,
    blobSha256: claim.sha256,
    size: claim.size,
    mediaType: claim.mediaType,
    workspaceRevision: 1,
    body: compiled.body,
  } as DocumentState;

  reduceDecisionEvent(db, compiled.event);
  db.prepare("INSERT INTO document(path, workspace_revision, value_json) VALUES(?, ?, ?)").run(
    claim.path,
    1,
    JSON.stringify(document),
  );
  refreshDecisionListReview(db, decisionId);
  const reviewSummaryRow = db
    .prepare("SELECT review_summary_json FROM decision WHERE decision_id = ?")
    .get(decisionId) as { readonly review_summary_json: string };
  const reviewSummary = JSON.parse(reviewSummaryRow.review_summary_json);
  const pgRelationRow = {
    id: relationId,
    source: `decision/${decisionId}`,
    target: "task/task_00000000000000000000000001",
    type: "derives",
    direction: "directed",
    strength: "strong",
    origin: "declared",
    rationale: "Tracks decision linkage for negative-control hydration assertions.",
    state: "active",
  };
  return { db, decisionId, state, document, reviewSummary, pgRelationRow };
}

test("SQLite listDecisionRowsPage skips relation_edge and document joins only when withRelations === false without body or review", () => {
  const { db, decisionId } = buildFixture();
  try {
    const executedSql: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    // Use a fresh Proxy per invocation so the WeakMap prepared-statement cache cannot mask SQL capture across cases.
    const instrument = () =>
      new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              executedSql.push(sql);
              return originalPrepare(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    const skipped = listDecisionRowsPage(instrument(), { withBody: false, withRelations: false }).rows;
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]!.decisionId, decisionId);
    assert.deepEqual(skipped[0]!.relations, []);
    assert.equal(skipped[0]!.body, null);
    assert.equal(skipped[0]!.materializationState, "materialized");
    assert.equal("listReview" in skipped[0]!, false);
    assert.ok(Array.isArray(skipped[0]!.capabilities));
    assert.equal(typeof skipped[0]!.claimsOpen, "boolean");
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      false,
      "withRelations: false must skip relation_edge subquery in SQLite",
    );
    assert.equal(
      executedSql.some((sql) => /\bLEFT JOIN document\b/u.test(sql)),
      false,
      "withRelations: false must skip document LEFT JOIN in SQLite",
    );
    assert.equal(
      executedSql.some((sql) => /\bmaterialization_hold\b/u.test(sql)),
      false,
      "withRelations: false must skip materialization_hold lookup in SQLite",
    );

    // Negative control 1: omitted withRelations still hydrates relations.
    executedSql.length = 0;
    const defaultRows = listDecisionRowsPage(instrument(), {}).rows;
    assert.equal(defaultRows[0]!.relations.length, 1);
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 2: explicit withRelations: true still hydrates relations.
    executedSql.length = 0;
    const explicitTrue = listDecisionRowsPage(instrument(), { withRelations: true }).rows;
    assert.equal(explicitTrue[0]!.relations.length, 1);
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 3: withBody: true overrides withRelations: false.
    executedSql.length = 0;
    const withBody = listDecisionRowsPage(instrument(), { withBody: true, withRelations: false }).rows;
    assert.ok(withBody[0]!.body?.body.length);
    assert.equal(withBody[0]!.relations.length, 1);
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 4: selection === "review" overrides withRelations: false.
    executedSql.length = 0;
    const reviewRows = listDecisionRowsPage(instrument(), { withRelations: false }, "review").rows;
    assert.equal(reviewRows[0]!.relations.length, 1);
    assert.ok(reviewRows[0]!.listReview?.digest);
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );
  } finally {
    db.close();
  }
});

test("PG listPgDecisionRows skips ha_relations and ha_projection_values queries on withRelations: false and matches SQLite output", async () => {
  const { db, decisionId, state, document, reviewSummary, pgRelationRow } = buildFixture();
  try {
    const scope = { tenantId: "t1", projectId: "p1", policyEpoch: 1, readers: ["r1"] };
    const executedSql: string[] = [];
    const client = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes("FROM ha_decision_read_status")) return { rows: [{ pending: "0" }] };
        if (sql.includes("FROM ha_decisions")) {
          const withReview = sql.includes("review_summary");
          return {
            rows: [
              {
                decision_id: decisionId,
                workspace_revision: "1",
                value: state,
                ...(withReview
                  ? {
                      review_summary: {
                        review: reviewSummary,
                        blobSha256: document.blobSha256,
                        evidenceCount: 0,
                      },
                    }
                  : {}),
              },
            ],
          };
        }
        if (sql.includes("ha_relations")) return { rows: [{ value: pgRelationRow }] };
        if (sql.includes("ha_projection_values")) {
          return {
            rows: [
              {
                entity_id: document.path,
                model: "document",
                value: JSON.stringify(document),
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL in mock PG client: ${sql}`);
      },
    } as unknown as PoolClient;

    const skippedPg = await listPgDecisionRows(client, scope, "repo-1", { withBody: false, withRelations: false });
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_relations")),
      false,
      "withRelations: false must issue 0 ha_relations queries in PG",
    );
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_projection_values")),
      false,
      "withRelations: false must issue 0 ha_projection_values queries in PG",
    );
    const skippedSqlite = listDecisionRowsPage(db, { withBody: false, withRelations: false }).rows;
    assert.deepEqual(skippedPg.decisions, skippedSqlite);
    assert.deepEqual(skippedPg.decisions[0]!.relations, []);
    assert.equal(skippedPg.decisions[0]!.body, null);
    assert.equal(skippedPg.decisions[0]!.materializationState, "materialized");

    // Negative control 1: omitted withRelations still queries ha_relations and ha_projection_values.
    executedSql.length = 0;
    const defaultPg = await listPgDecisionRows(client, scope, "repo-1", {});
    assert.equal(defaultPg.decisions[0]!.relations.length, 1);
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_relations")),
      true,
    );
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_projection_values")),
      true,
    );

    // Negative control 2: withBody: true overrides withRelations: false.
    executedSql.length = 0;
    const withBodyPg = await listPgDecisionRows(client, scope, "repo-1", { withBody: true, withRelations: false });
    assert.ok(withBodyPg.decisions[0]!.body?.body.length);
    assert.equal(withBodyPg.decisions[0]!.relations.length, 1);
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_relations")),
      true,
    );
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_projection_values")),
      true,
    );

    // Negative control 3: selection === "review" overrides withRelations: false.
    executedSql.length = 0;
    const reviewPg = await listPgDecisionRows(client, scope, "repo-1", { withRelations: false }, "review");
    assert.equal(reviewPg.decisions[0]!.relations.length, 1);
    assert.deepEqual(reviewPg.decisions[0]!.listReview, reviewSummary);
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_relations")),
      true,
    );
    assert.equal(
      executedSql.some((sql) => sql.includes("ha_projection_values")),
      true,
    );
  } finally {
    db.close();
  }
});
