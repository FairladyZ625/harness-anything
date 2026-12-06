// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { renderAgendaSummary } from "../src/queries/agenda-summary.ts";

const emptyGroups = {
  pinnedEntities: [],
  pinnedEntityOverflow: 0,
  awaitingYou: [],
  answeredForYou: [],
  attentionItems: [],
  inFlight: [],
  surfaceOverlaps: [],
  surfaceOverlapsTruncated: false,
  awaitingRestart: [],
  awaitingRework: [],
  awaitingAdjudication: [],
  underReview: [],
  decisionReviewInProgress: [],
  awaitingDecisionReview: [],
  awaitingDecision: [],
  awaitingRuling: [],
  waitingOnOthers: [],
  dispatchable: [],
  todos: [],
} as Parameters<typeof renderAgendaSummary>[0];

test("agenda summary omits empty overlap section and renders alert paths and truncation", () => {
  const empty = renderAgendaSummary(emptyGroups);
  assert.doesNotMatch(empty, /在制写面重叠/u);

  const rendered = renderAgendaSummary({
    ...emptyGroups,
    surfaceOverlaps: [
      {
        taskId: "task_left",
        title: "Left",
        targetTaskId: "task_right",
        targetTitle: "Right",
        paths: ["packages/shared.ts"],
        confidence: "high",
      },
    ],
    surfaceOverlapsTruncated: true,
  });
  assert.match(rendered, /task_left Left ↔ task_right Right（high: packages\/shared\.ts）/u);
  assert.match(rendered, /在制写面重叠已截断/u);
});
