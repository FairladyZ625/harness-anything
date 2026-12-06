// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  missingReviewDecisionChecks,
  reviewDecisionLinks,
  validateReviewDecisionChecks,
} from "../../src/domain/review.ts";
import type { CoverageRelation } from "../../src/domain/decision-coverage.ts";

const taskId = "task_review";
const decisionRef = "decision/dec_live";
const clause1 = `${decisionRef}/CH1`;
const clause2 = `${decisionRef}/CH2`;
const live = { decisionId: "dec_live", state: "in_effect", chosen: [{ id: "CH1" }, { id: "CH2" }] };

function derives(sourceRef: string): CoverageRelation {
  return {
    sourceRef,
    targetRef: `task/${taskId}`,
    relationId: sourceRef,
    relationType: "derives",
    state: "active",
    strength: "strong",
    freshness: "current",
  };
}

test("linked clauses require separate checks and a whole Decision covers every chosen clause", () => {
  const checks = [{ ref: clause1, status: "satisfied" }] as const;
  const links = reviewDecisionLinks([derives(clause2), derives(decisionRef), derives(clause1)], taskId);
  assert.deepEqual(missingReviewDecisionChecks(links, [live], []), [clause1, clause2]);
  assert.deepEqual(missingReviewDecisionChecks(links, [live], checks), [clause2]);
  assert.deepEqual(
    missingReviewDecisionChecks(
      links,
      [live],
      [...checks, { ref: clause2, status: "not_applicable", rationale: "This delivery has no affected consumers." }],
    ),
    [],
  );
  assert.deepEqual(missingReviewDecisionChecks(reviewDecisionLinks([derives(clause1)], taskId), [live], []), [clause1]);
  assert.deepEqual(
    missingReviewDecisionChecks(reviewDecisionLinks([derives(decisionRef)], taskId), [{ ...live, chosen: [] }], []),
    [decisionRef],
  );
});

test("no current effective relation requires a coverage check", () => {
  assert.deepEqual(missingReviewDecisionChecks([], [live], []), []);
  assert.deepEqual(
    reviewDecisionLinks(
      [
        { ...derives(clause1), state: "retired" },
        { ...derives(clause2), targetRef: "task/task_other" },
      ],
      taskId,
    ),
    [],
  );
  assert.deepEqual(
    missingReviewDecisionChecks(
      reviewDecisionLinks([derives(clause1)], taskId),
      [{ ...live, state: "superseded" }],
      [],
    ),
    [],
  );
});

test("decisionChecks require explicit statuses and a reason for not_applicable", () => {
  const satisfied = { ref: clause1, status: "satisfied" };
  assert.deepEqual(validateReviewDecisionChecks([satisfied]), []);
  assert.deepEqual(
    validateReviewDecisionChecks([{ ref: clause2, status: "not_applicable", rationale: "Out of scope." }]),
    [],
  );
  for (const invalid of [
    [{ ref: clause2, status: "not_applicable" }],
    [{ ref: clause2, status: "not_applicable", rationale: " " }],
    [{ ref: clause2, status: "done" }],
    [{ ...satisfied, ref: "task/task_review" }],
    [satisfied, satisfied],
  ])
    assert.ok(validateReviewDecisionChecks(invalid).length > 0, JSON.stringify(invalid));
});
