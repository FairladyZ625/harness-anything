// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionEventDraftV1 } from "../../src/domain/decision-event-types.ts";
import { readDecisionDocumentState } from "../../src/projection/decision-event-projection.ts";
import { compileDecisionWrite } from "@harness-anything/kernel";
import {
  compareDecisionIds,
  decisionLegacyId,
  readDecisionRows,
} from "../../src/projection/decision-projection-reads.ts";
import { listDecisionRowsPage, reduceDecisionEvent } from "../../src/projection/decision-event-projection.ts";
import { encodePageCursor } from "../../src/projection/task-query-projection.ts";
import { accepted, decisionProjectionDatabase, proposal } from "./relation-graph-projection.fixtures.ts";

test("action-only standing policies survive acceptance and are filtered before pagination", () => {
  const db = decisionProjectionDatabase();
  db.exec(
    "CREATE TABLE pinned_entities (entity_ref TEXT PRIMARY KEY, pinned_at TEXT NOT NULL, pinned_by TEXT NOT NULL)",
  );
  try {
    const appliesTo = { modules: [], productLines: [], actions: ["pr-merge", "*", "task-submit"] };
    for (const [decisionId, standingPolicy] of [
      ["dec_E1", false],
      ["dec_ACTION", true],
    ] as const) {
      const revision = standingPolicy ? 3 : 1;
      const draft = proposal(revision, decisionId);
      const proposed = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: standingPolicy ? { ...draft, payload: { ...draft.payload, appliesTo } } : draft,
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      });
      reduceDecisionEvent(db, proposed.event);
      const accept = accepted(revision + 1, decisionId);
      const applied = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: { ...accept, payload: { ...accept.payload, standingPolicy } },
        currentDecision: readDecisionDocumentState(db, decisionId),
        currentRelations: [],
        currentDocument: { blobSha256: proposed.event.payload.decisionDocumentClaim.sha256, body: proposed.body },
      });
      reduceDecisionEvent(db, applied.event);
      if (standingPolicy) assert.match(applied.body, /"actions":\["pr-merge","\*","task-submit"\]/u);
    }
    const { rows, page } = listDecisionRowsPage(db, {
      state: "in_effect",
      decisionClass: "standing_policy",
      withBody: false,
      limit: 1,
    });
    assert.deepEqual(
      rows.map(({ decisionId, appliesTo }) => [decisionId, appliesTo]),
      [["dec_ACTION", appliesTo]],
    );
    assert.equal(page?.nextCursor, null);
  } finally {
    db.close();
  }
});

test("decision pages preserve localeCompare order for mixed ids across cursor boundaries", (t) => {
  const db = decisionProjectionDatabase(),
    decisionIds = [
      "dec_E2_shape-a",
      "dec_E2_shape-A",
      "dec_E2_shape_a",
      "dec_E1_shape",
      "dec_E10_shape",
      "dec_a-",
      "dec_a_",
      "dec_Ab",
      "dec_aD",
      "dec_10",
      "dec_2",
      "dec__",
    ];
  try {
    for (const [index, decisionId] of decisionIds.entries()) {
      const event = proposal(index + 1, decisionId);
      reduceDecisionEvent(
        db,
        compileDecisionWrite({
          decisionReviewRequirement: "off",
          event,
          currentDecision: null,
          currentRelations: [],
          currentDocument: null,
        }).event,
      );
    }

    const expected = [...decisionIds].sort(compareDecisionIds),
      visited: string[] = [];
    let cursor: string | undefined;
    do {
      const page = listDecisionRowsPage(db, { limit: 2, ...(cursor ? { cursor } : {}) });
      visited.push(...page.rows.map(({ decisionId }) => decisionId));
      cursor = page.page?.nextCursor ?? undefined;
    } while (cursor !== undefined);

    assert.deepEqual(visited, expected);
    db.exec("PRAGMA reverse_unordered_selects = ON");
    const requested = ["dec_Ab", "dec_missing", "dec_E1_shape", "dec_Ab"];
    assert.deepEqual(
      readDecisionRows(db, requested, false).map((row) => row.decisionId),
      ["dec_Ab", "dec_E1_shape", "dec_Ab"],
    );
    const prepare = t.mock.method(db, "prepare");
    const review = listDecisionRowsPage(db, {}, "review");
    assert.deepEqual(
      review.rows.map((row) => row.decisionId),
      expected,
    );
    const sql = prepare.mock.calls.find(({ arguments: [query] }) => query.includes("requested_decisions"))
      ?.arguments[0];
    prepare.mock.restore();
    assert.ok(sql);
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all();
    assert.equal(
      plan.some(({ parent, detail }) => parent === 0 && String(detail).includes("TEMP B-TREE FOR ORDER BY")),
      false,
      "sort narrow keys only, never the hydrated decision payload",
    );
    for (const cursorId of ["dec_E2_shape-a", "dec_a_"]) {
      const offset = expected.indexOf(cursorId),
        page = listDecisionRowsPage(db, { limit: 3, cursor: encodePageCursor([cursorId]) });
      assert.notEqual(offset, -1);
      assert.deepEqual(
        page.rows.map(({ decisionId }) => decisionId),
        expected.slice(offset + 1, offset + 4),
      );
    }
  } finally {
    db.close();
  }
});

test("historical Decision amendments replay when a legacy appended claim carries fulfillment", () => {
  const db = decisionProjectionDatabase(),
    decisionId = "dec_LEGACY_AMENDMENT";
  try {
    const proposalDraft = {
        ...proposal(1, decisionId),
        payload: {
          ...proposal(1, decisionId).payload,
          claims: [{ id: "C1", text: "The original claim remains valid.", loadBearing: true }],
        },
      },
      compiledProposal = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: proposalDraft,
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      }),
      proposalEvent = compiledProposal.event;
    reduceDecisionEvent(db, proposalEvent);
    const current = readDecisionDocumentState(db, decisionId);
    assert.ok(current);
    const legacyAmendment = {
      schema: "decision-event/v1" as const,
      eventId: "event-2",
      workspaceRevision: 2,
      opId: "op-2",
      decisionId,
      type: "decision_amended" as const,
      actor: proposalEvent.actor,
      source: "local" as const,
      occurredAt: "2026-08-13T00:00:02.000Z",
      payload: {
        next: {
          title: current.title,
          decisionClass: current.decisionClass,
          chosen: current.chosen,
          rejected: current.rejected,
          claims: [
            ...current.claims,
            {
              id: "C2",
              text: "The historical amendment carried fulfillment.",
              loadBearing: false,
              fulfillment: "standing_policy",
            },
          ],
        },
        fields: ["claims"],
        body: null,
      },
    } as unknown as DecisionEventDraftV1;
    const compiledAmendment = compileDecisionWrite({
      decisionReviewRequirement: "off",
      event: legacyAmendment,
      currentDecision: current,
      currentRelations: [],
      currentDocument: { blobSha256: proposalEvent.payload.decisionDocumentClaim.sha256, body: compiledProposal.body },
    });
    assert.doesNotThrow(() => reduceDecisionEvent(db, compiledAmendment.event));
    assert.deepEqual(
      readDecisionDocumentState(db, decisionId)?.appliesTo,
      current.appliesTo,
      "historical amendment snapshots cannot reset the scope",
    );
    assert.deepEqual(readDecisionDocumentState(db, decisionId)?.claims.at(-1), {
      id: "C2",
      text: "The historical amendment carried fulfillment.",
      loadBearing: false,
      fulfillment: "standing_policy",
    });
  } finally {
    db.close();
  }
});

test("legacy alias equality keeps the canonical Number spelling across indexed and unpaged reads", () => {
  const db = decisionProjectionDatabase(),
    ids = ["dec_E9007199254740992_a", "dec_E9007199254740993_b"];
  try {
    for (const [index, id] of ids.entries())
      reduceDecisionEvent(
        db,
        compileDecisionWrite({
          decisionReviewRequirement: "off",
          event: proposal(index + 1, id),
          currentDecision: null,
          currentRelations: [],
          currentDocument: null,
        }).event,
      );
    for (const legacyId of ["E9007199254740992", "E9007199254740993"]) {
      const expected = ids.filter((id) => decisionLegacyId(id) === legacyId).sort(compareDecisionIds);
      assert.deepEqual(
        listDecisionRowsPage(db, { legacyId }).rows.map((row) => row.decisionId),
        expected,
      );
      assert.deepEqual(
        listDecisionRowsPage(db, { legacyId, limit: 10 }).rows.map((row) => row.decisionId),
        expected,
      );
    }
  } finally {
    db.close();
  }
});
