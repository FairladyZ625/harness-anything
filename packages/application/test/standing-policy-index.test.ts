// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { buildStandingPolicyIndex, matchStandingPolicyDiff } from "../src/queries/standing-policy-index.ts";
import type { StandingPolicyIndexRow } from "../src/queries/standing-policy-index.ts";

function policy(
  decisionId: string,
  modules: readonly string[],
  options: Partial<StandingPolicyIndexRow> = {},
): StandingPolicyIndexRow {
  return {
    decisionId,
    title: `${decisionId} title`,
    question: "How should this repository boundary work?",
    state: "in_effect",
    decisionClass: "standing_policy",
    appliesTo: { modules, productLines: [] },
    chosen: [{ id: "CH1", text: "Keep the storage boundary isolated." }],
    claims: [{ id: "C1", text: "The merge strategy preserves isolated changes." }],
    ...options,
  };
}

test("standing-policy index reports exact path, module-prefix, and topic keyword matches", () => {
  const index = buildStandingPolicyIndex([
      policy("dec_EXACT", ["packages/application/src/queries/policy.ts"]),
      policy("dec_MODULE", ["packages/application/src/queries"]),
      policy("dec_TOPIC", [], { title: "Keep isolated merge strategy for this policy" }),
    ]),
    result = matchStandingPolicyDiff(index, ["packages/application/src/queries/policy.ts"]);

  assert.deepEqual(
    result.hits.map(({ decisionId, matchReason }) => [decisionId, matchReason]),
    [
      ["dec_EXACT", "explicit_path"],
      ["dec_MODULE", "module_prefix"],
      ["dec_TOPIC", "topic_keyword"],
    ],
  );
  assert.deepEqual(result.hits[0]?.matchedPaths, ["packages/application/src/queries/policy.ts"]);
  assert.deepEqual(result.hits[1]?.matchedModules, ["packages/application/src/queries"]);
  assert.ok(result.hits[2]?.matchedTopics.includes("policy"));
});

test("standing-policy index excludes superseded and draft rows and reports matching superseded exclusions", () => {
  const index = buildStandingPolicyIndex([
      policy("dec_ACTIVE", ["packages/application/src"]),
      policy("dec_SUPERSEDED", ["packages/application/src"], { state: "superseded" }),
      policy("dec_DRAFT", ["packages/application/src"], { state: "draft" }),
      policy("dec_ORDINARY", ["packages/application/src"], { decisionClass: "ordinary" }),
    ]),
    result = matchStandingPolicyDiff(index, ["packages/application/src/index.ts"]);

  assert.deepEqual(
    result.hits.map(({ decisionId }) => decisionId),
    ["dec_ACTIVE"],
  );
  assert.equal(result.supersededFiltered, true);
  assert.equal(result.filteredSupersededCount, 1);
});

test("standing-policy index deterministically ranks exact paths, module specificity, and topic hits before top-N", () => {
  const rows = [
      policy("dec_TOPIC_B", [], { title: "Isolated merge boundary" }),
      policy("dec_MODULE_B", ["packages/application/src"]),
      policy("dec_MODULE_A", ["packages/application/src/queries"]),
      policy("dec_EXACT_B", ["packages/application/src/queries/policy.ts"]),
      policy("dec_EXACT_A", ["packages/application/src/queries/policy.ts"]),
      policy("dec_TOPIC_A", [], { title: "Policy merge boundary" }),
    ],
    result = matchStandingPolicyDiff(buildStandingPolicyIndex(rows), ["packages/application/src/queries/policy.ts"], {
      limit: 4,
    });

  assert.deepEqual(
    result.hits.map(({ decisionId }) => decisionId),
    ["dec_EXACT_A", "dec_EXACT_B", "dec_MODULE_A", "dec_MODULE_B"],
  );
  assert.equal(result.truncated, true);
});

test("empty diff returns a shared zero-result without inspecting policy rows", () => {
  const result = matchStandingPolicyDiff(buildStandingPolicyIndex([]), []);

  assert.deepEqual(result, {
    hits: [],
    supersededFiltered: false,
    filteredSupersededCount: 0,
    truncated: false,
  });
});
