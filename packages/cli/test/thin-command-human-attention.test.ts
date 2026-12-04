// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";

test("attention people parses principal and window filters into a JSON read action", () => {
  const parsed = parseThinCommand([
    "attention",
    "people",
    "--person",
    "person-alice",
    "--window-days",
    "7",
    "--window-days",
    "30",
    "--json",
  ]);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  if (parsed.ok) {
    assert.equal(parsed.command.method, "repo.task.read");
    assert.deepEqual(parsed.command.action, {
      kind: "human-attention",
      personId: "person-alice",
      windowDays: [7, 30],
    });
  }
  assert.equal(parseThinCommand(["attention", "people", "--window-days", "0"]).ok, false);
});

test("attention people renders backlog buckets and time windows", () => {
  const rendered = renderCliReceipt({
    ok: true,
    command: "human-attention",
    outcome: "applied",
    evidence: JSON.stringify({
      schema: "human-attention/v1",
      generatedAt: "2026-12-04T12:00:00.000Z",
      people: [
        {
          personId: "alice",
          backlog: { awaits: 2, peerRequest: 1, adjudicationReview: 0, inbox: 3 },
          windows: [
            {
              days: 7,
              interventions: 4,
              interventionsPerDay: 4 / 7,
              interventionsPerWeek: 4,
              responseWaitMs: { median: 1000, p90: 2000, samples: 2 },
              responseIntervalMs: { median: 500, p90: 750, samples: 3 },
              approvalIntervalMs: { median: 400, p90: 600, samples: 2 },
            },
          ],
        },
      ],
    }),
  });
  assert.match(rendered.text, /alice: awaits=2 peerRequest=1 adjudicationReview=0 inbox=3/u);
  assert.match(rendered.text, /7d interventions=4/u);
  assert.match(rendered.text, /waitP90Ms=2000/u);
});
