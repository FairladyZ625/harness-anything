// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildConstitutionDigest,
  buildStandingPolicyIndex,
  matchStandingPoliciesByAction,
  matchStandingPolicyDiff,
  readConstitutionDigest,
} from "../src/queries/standing-policy-index.ts";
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

test("action lookup matches exact and wildcard bindings deterministically and filters inactive rows", () => {
  const rows = [
    policy("dec_WILDCARD", [], { appliesTo: { modules: [], productLines: [], actions: ["*"] } }),
    policy("dec_EXACT", [], {
      appliesTo: { modules: [], productLines: [], actionScopes: ["pr-merge", "task-submit"] },
    }),
    policy("dec_OTHER", [], { appliesTo: { modules: [], productLines: [], actions: ["doc-sync"] } }),
    policy("dec_DRAFT", [], { state: "draft", appliesTo: { modules: [], productLines: [], actions: ["pr-merge"] } }),
  ];
  assert.deepEqual(
    matchStandingPoliciesByAction("PR-MERGE", buildStandingPolicyIndex(rows)).map(({ decisionId }) => decisionId),
    ["dec_EXACT", "dec_WILDCARD"],
  );
  assert.deepEqual(matchStandingPoliciesByAction("runtime-run", buildStandingPolicyIndex([])), []);
});

test("constitution digest groups effective policies, filters inactive rows, and stays within its byte budget", () => {
  const rows = [
    policy("dec_B", [], {
      appliesTo: { modules: [], productLines: [], actions: ["runtime-run"] },
      chosen: [{ id: "CH1", text: "B" }],
    }),
    policy("dec_A", [], {
      appliesTo: { modules: [], productLines: [], actions: ["pr-merge"] },
      chosen: [{ id: "CH1", text: "A" }],
    }),
    policy("dec_DRAFT", [], { state: "draft", appliesTo: { modules: [], productLines: [], actions: ["pr-merge"] } }),
    policy("dec_SUPERSEDED", [], {
      state: "superseded",
      appliesTo: { modules: [], productLines: [], actions: ["pr-merge"] },
    }),
  ];
  const full = buildConstitutionDigest(rows);
  assert.deepEqual(
    full.groups.map(({ scope }) => scope),
    ["action:pr-merge", "action:runtime-run"],
  );
  assert.deepEqual(
    full.groups.flatMap(({ entries }) => entries.map(({ decisionId }) => decisionId)),
    ["dec_A", "dec_B"],
  );
  const bounded = buildConstitutionDigest(rows, { maxBytes: 180 });
  assert.ok(new TextEncoder().encode(JSON.stringify(bounded)).byteLength <= 180);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(buildConstitutionDigest([], { maxBytes: 180 }), {
    schema: "constitution-digest/v1",
    groups: [],
    truncated: false,
  });
  assert.throws(() => buildConstitutionDigest([], { maxBytes: 1 }), RangeError);
});

test("a digest groups action and product-line scopes and reports omitted Unicode summaries", () => {
  const rows = [
    policy("dec_MODULE", ["packages/kernel"]),
    policy("dec_PRODUCT", [], { appliesTo: { modules: [], productLines: ["storage"] } }),
    policy("dec_ACTION", [], {
      appliesTo: { modules: [], productLines: [], actions: ["task-submit", "pr-merge"] },
      chosen: [{ id: "CH1", text: "Action policy" }],
    }),
  ];
  const full = buildConstitutionDigest(rows);
  assert.deepEqual(full, buildConstitutionDigest([...rows].reverse()));
  assert.deepEqual(
    full.groups.map(({ category, scope }) => [category, scope]),
    [
      ["standing_policy", "action:pr-merge"],
      ["standing_policy", "action:task-submit"],
      ["standing_policy", "module:packages/kernel"],
      ["standing_policy", "product-line:storage"],
    ],
  );
  const longSummary = buildConstitutionDigest(
    [
      policy("dec_LONG", [], {
        appliesTo: { modules: [], productLines: [], actions: ["pr-merge"] },
        chosen: [{ id: "CH1", text: "合".repeat(1000) }],
      }),
    ],
    { maxBytes: 300 },
  );
  assert.ok(new TextEncoder().encode(JSON.stringify(longSummary)).byteLength <= 300);
  assert.ok(longSummary.groups[0]!.entries[0]!.summary.length < 1000);
  assert.equal(longSummary.truncated, true);
  assert.throws(() => buildConstitutionDigest(rows, { maxBytes: 1 }), RangeError);
});

test("digest read performs one bounded projection read and skips it for an empty limit", () => {
  const rows = [policy("dec_ACTION", [], { appliesTo: { modules: [], productLines: [], actions: ["task-submit"] } })];
  let calls = 0;
  const projection = {
    listDecisions: (filters: Record<string, unknown>) => {
      calls += 1;
      assert.deepEqual(filters, { state: "in_effect", decisionClass: "standing_policy", limit: 10, withBody: false });
      return { decisions: rows };
    },
  } as never;
  assert.deepEqual(readConstitutionDigest(projection, { limit: 10 }), buildConstitutionDigest(rows));
  assert.equal(calls, 1);
  assert.deepEqual(readConstitutionDigest(projection, { limit: 0 }), {
    schema: "constitution-digest/v1",
    groups: [],
    truncated: false,
  });
  assert.equal(calls, 1);
});
