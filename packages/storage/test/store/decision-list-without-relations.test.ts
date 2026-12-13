// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { compileDecisionWrite, deriveRelationId } from "@harness-anything/kernel";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import type { DocumentState } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { listPgDecisionRows } from "../../src/pg/pg-decision-list.ts";
import {
  listDecisionRowsPage,
  readDecisionDocumentState,
  reduceDecisionEvent,
} from "../../src/projection/decision-event-projection.ts";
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
    assert.equal(skipped[0]!.materializationState, undefined);
    assert.equal("materializationState" in skipped[0]!, false);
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
    assert.equal(defaultRows[0]!.materializationState, "materialized");
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 2: explicit withRelations: true still hydrates relations.
    executedSql.length = 0;
    const explicitTrue = listDecisionRowsPage(instrument(), { withRelations: true }).rows;
    assert.equal(explicitTrue[0]!.relations.length, 1);
    assert.equal(explicitTrue[0]!.materializationState, "materialized");
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 3: withBody: true overrides withRelations: false.
    executedSql.length = 0;
    const withBody = listDecisionRowsPage(instrument(), { withBody: true, withRelations: false }).rows;
    assert.ok(withBody[0]!.body?.body.length);
    assert.equal(withBody[0]!.relations.length, 1);
    assert.equal(withBody[0]!.materializationState, "materialized");
    assert.equal(
      executedSql.some((sql) => /\brelation_edge\b/u.test(sql)),
      true,
    );

    // Negative control 4: selection === "review" overrides withRelations: false.
    executedSql.length = 0;
    const reviewRows = listDecisionRowsPage(instrument(), { withRelations: false }, "review").rows;
    assert.equal(reviewRows[0]!.relations.length, 1);
    assert.equal(reviewRows[0]!.materializationState, "materialized");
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
    assert.equal(skippedPg.decisions[0]!.materializationState, undefined);
    assert.equal("materializationState" in skippedPg.decisions[0]!, false);

    // Negative control 1: omitted withRelations still queries ha_relations and ha_projection_values.
    executedSql.length = 0;
    const defaultPg = await listPgDecisionRows(client, scope, "repo-1", {});
    assert.equal(defaultPg.decisions[0]!.relations.length, 1);
    assert.equal(defaultPg.decisions[0]!.materializationState, "materialized");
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
    assert.equal(withBodyPg.decisions[0]!.materializationState, "materialized");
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
    assert.equal(reviewPg.decisions[0]!.materializationState, "materialized");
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

test("SQLite and PG withRelations: false omit materializationState for terminal dematerialized decisions without document or materialization hold", async () => {
  const db = decisionProjectionDatabase();
  db.exec(
    "CREATE TABLE IF NOT EXISTS pinned_entities (entity_ref TEXT PRIMARY KEY, pinned_at TEXT NOT NULL, pinned_by TEXT NOT NULL)",
  );
  try {
    const buildDematerialized = (
      decisionId: string,
      terminal: "rejected" | "in_effect_ordinary" | "outcome_retired",
      startRevision: number,
    ) => {
      const proposedDraft = proposal(startRevision, decisionId);
      const proposed = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: proposedDraft,
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      });
      const proposedState = reduceDecisionDocument(null, proposed.event);
      const proposedClaim = proposed.event.payload.decisionDocumentClaim;
      reduceDecisionEvent(db, proposed.event);

      const proposedDoc = { blobSha256: proposedClaim.sha256, body: proposed.body };
      let settled: typeof proposed;
      let finalRevision: number;

      if (terminal === "rejected") {
        finalRevision = startRevision + 1;
        settled = compileDecisionWrite({
          decisionReviewRequirement: "off",
          event: {
            ...proposedDraft,
            eventId: `event-${finalRevision}`,
            opId: `op-${finalRevision}`,
            workspaceRevision: finalRevision,
            type: "decision_rejected" as const,
            actor: { principal: { personId: "arbiter" }, executor: null },
            payload: { reason: "Retired without keeping a materialized document." },
          },
          currentDecision: proposedState,
          currentRelations: [],
          currentDocument: proposedDoc,
        });
        reduceDecisionEvent(db, settled.event);
      } else {
        const acceptRevision = startRevision + 1;
        const acceptedWrite = compileDecisionWrite({
          decisionReviewRequirement: "off",
          event: {
            ...proposedDraft,
            eventId: `event-${acceptRevision}`,
            opId: `op-${acceptRevision}`,
            workspaceRevision: acceptRevision,
            type: "decision_accepted" as const,
            actor: { principal: { personId: "arbiter" }, executor: null },
            payload: {
              rationale: "Accepted ordinary decision that later converged.",
              judgmentOnlyRationale: "Accepted ordinary decision for dematerialized fast-path coverage.",
            },
          },
          currentDecision: proposedState,
          currentRelations: [],
          currentDocument: proposedDoc,
        });
        reduceDecisionEvent(db, acceptedWrite.event);

        if (terminal === "outcome_retired") {
          const acceptedState = reduceDecisionDocument(proposedState, acceptedWrite.event);
          const acceptedClaim = acceptedWrite.event.payload.decisionDocumentClaim;
          finalRevision = acceptRevision + 1;
          settled = compileDecisionWrite({
            decisionReviewRequirement: "off",
            event: {
              ...proposedDraft,
              eventId: `event-${finalRevision}`,
              opId: `op-${finalRevision}`,
              workspaceRevision: finalRevision,
              type: "decision_retired" as const,
              actor: { principal: { personId: "arbiter" }, executor: null },
              payload: { reason: "Outcome retired without keeping a materialized document." },
            },
            currentDecision: acceptedState,
            currentRelations: [],
            currentDocument: { blobSha256: acceptedClaim.sha256, body: acceptedWrite.body },
          });
          reduceDecisionEvent(db, settled.event);
        } else {
          settled = acceptedWrite;
          finalRevision = acceptRevision;
        }
      }

      const settledClaim = settled.event.payload.decisionDocumentClaim;
      const historyDoc = {
        path: settledClaim.path,
        blobSha256: settledClaim.sha256,
        size: settledClaim.size,
        mediaType: settledClaim.mediaType,
        workspaceRevision: finalRevision,
        body: settled.body,
      } as DocumentState;
      // Intentionally leave `document` and `materialization_hold` empty to model a dematerialized terminal decision.
      db.prepare("INSERT INTO document_history(path, workspace_revision, value_json) VALUES(?, ?, ?)").run(
        historyDoc.path,
        historyDoc.workspaceRevision,
        JSON.stringify(historyDoc),
      );
      refreshDecisionListReview(db, decisionId);
      const reviewSummaryRow = db
        .prepare("SELECT review_summary_json FROM decision WHERE decision_id = ?")
        .get(decisionId) as { readonly review_summary_json: string | null };
      const reviewSummary = reviewSummaryRow.review_summary_json
        ? JSON.parse(reviewSummaryRow.review_summary_json)
        : null;
      const pgValue = Object.fromEntries(
        Object.entries(readDecisionDocumentState(db, decisionId)!).filter(([key]) => key !== "materializationState"),
      );
      return {
        decisionId,
        revision: finalRevision,
        state: pgValue,
        historyDoc,
        reviewSummary,
      };
    };

    const fixtures = [
      buildDematerialized("dec_TERM_ORD_01", "in_effect_ordinary", 1),
      buildDematerialized("dec_TERM_REJ_01", "rejected", 4),
      buildDematerialized("dec_TERM_RET_01", "outcome_retired", 7),
    ];

    const sqliteSql: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    const instrumentSqlite = () =>
      new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              sqliteSql.push(sql);
              return originalPrepare(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    const scope = { tenantId: "t1", projectId: "p1", policyEpoch: 1, readers: ["r1"] };
    const pgSql: string[] = [];
    const pgClient = {
      query: async (sql: string, params?: readonly unknown[]) => {
        pgSql.push(sql);
        if (sql.includes("FROM ha_decision_read_status")) return { rows: [{ pending: "0" }] };
        if (sql.includes("FROM ha_decisions")) {
          const withReview = sql.includes("review_summary");
          return {
            rows: fixtures.map((item) => ({
              decision_id: item.decisionId,
              workspace_revision: String(item.revision),
              value: item.state,
              ...(withReview
                ? {
                    review_summary: {
                      review: item.reviewSummary,
                      blobSha256: item.historyDoc.blobSha256,
                      evidenceCount: 0,
                    },
                  }
                : {}),
            })),
          };
        }
        if (sql.includes("ha_relations")) return { rows: [] };
        if (sql.includes("ha_projection_values")) {
          const models = (params?.[3] as readonly string[] | undefined) ?? [];
          if (!models.includes("document-history")) return { rows: [] };
          return {
            rows: fixtures.map((item) => ({
              entity_id: item.historyDoc.path,
              model: "document-history",
              value: JSON.stringify(item.historyDoc),
            })),
          };
        }
        throw new Error(`Unexpected SQL in mock PG client: ${sql}`);
      },
    } as unknown as PoolClient;

    // Fast path: skips document/hold/relation queries and omits materializationState rather than misreporting "materialized".
    const skippedSqlite = listDecisionRowsPage(instrumentSqlite(), { withBody: false, withRelations: false }).rows;
    const skippedPg = await listPgDecisionRows(pgClient, scope, "repo-1", { withBody: false, withRelations: false });
    assert.equal(skippedSqlite.length, 3);
    assert.deepEqual(skippedPg.decisions, skippedSqlite);
    for (const row of [...skippedSqlite, ...skippedPg.decisions]) {
      assert.notEqual(row.materializationState, "materialized");
      assert.equal(row.materializationState, undefined);
      assert.equal("materializationState" in row, false);
    }
    assert.equal(
      sqliteSql.some((sql) => /\b(relation_edge|LEFT JOIN document|materialization_hold)\b/u.test(sql)),
      false,
    );
    assert.equal(
      pgSql.some((sql) => sql.includes("ha_relations") || sql.includes("ha_projection_values")),
      false,
    );

    // Hydrated controls: default, explicit withRelations: true, withBody: true, and review still report dematerialized_terminal.
    for (const [filters, selection] of [
      [{}, undefined],
      [{ withRelations: true }, undefined],
      [{ withBody: true, withRelations: false }, undefined],
      [{ withRelations: false }, "review"],
    ] as const) {
      const hydratedSqlite =
        selection === "review"
          ? listDecisionRowsPage(instrumentSqlite(), filters, "review").rows
          : listDecisionRowsPage(instrumentSqlite(), filters).rows;
      const hydratedPg =
        selection === "review"
          ? (await listPgDecisionRows(pgClient, scope, "repo-1", filters, "review")).decisions
          : (await listPgDecisionRows(pgClient, scope, "repo-1", filters)).decisions;
      assert.deepEqual(hydratedPg, hydratedSqlite);
      for (const row of [...hydratedSqlite, ...hydratedPg]) {
        assert.equal(row.materializationState, "dematerialized_terminal");
      }
    }
  } finally {
    db.close();
  }
});
