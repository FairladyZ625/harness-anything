// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { getExecutableEntityAction } from "../../src/domain/index.ts";
import { decisionFieldContracts, decisionAmendableFields } from "../../src/domain/entity-field-contracts.ts";

const compile = getExecutableEntityAction("decision-propose")?.execution?.compile;

test("Decision amendment field contracts declare replacement for mutable content", () => {
  for (const field of ["title", "appliesTo", "chosen", "rejected", "claims", "body"] as const) {
    assert.ok(decisionAmendableFields.includes(field), `${field} must be routed as amendable`);
    assert.ok(
      decisionFieldContracts[field].write.some(({ kind, operation }) => kind === "amend" && operation === "replace"),
      `${field} must declare the Decision amendment replace action`,
    );
  }
});

test("Decision proposal requires authored prose at admission", () => {
  assert.ok(compile);
  assert.throws(
    () =>
      compile({
        action: {
          title: "Decision",
          question: "Should prose be required before proposal?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["kernel"], productLines: [] },
          chosen: [{ id: "CH1", text: "Require prose" }],
          rejected: [{ id: "RJ1", text: "Defer prose", whyNot: "It delays validation" }],
          claims: [{ id: "C1", text: "Proposal admission enforces authored prose.", loadBearing: false }],
          fulfillments: [],
        },
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local",
        session: {
          runtime: "codex",
          sessionId: "decision-proposal-body-required",
          transcriptReachability: "by_session_id",
        },
        opId: "decision-proposal-body-required",
        occurredAt: "2026-09-01T00:00:00.000Z",
        workspaceRevision: 1,
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "body_placeholder");
      assert.match(error instanceof Error ? error.message : String(error), /--body or --body-file/u);
      return true;
    },
  );
});

test("Decision proposal validation reports every independent packet violation in one failure", () => {
  assert.ok(compile);
  assert.throws(
    () =>
      compile({
        action: {
          title: "Decision",
          question: "?".repeat(500),
          riskTier: "urgent",
          urgency: "eventual",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "charter",
          appliesTo: [],
          chosen: [{ id: "chosen", text: "" }],
          rejected: [{ id: "RJ1", text: "Reject", whyNot: "" }],
          claims: [{ id: "claim", text: "", loadBearing: "yes" }],
          fulfillments: [{ claimId: "missing", mode: "later" }],
        },
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local",
        session: { kind: "unavailable", reason: "test" },
        opId: "decision-validation-aggregate",
        occurredAt: "2026-09-01T00:00:00.000Z",
        workspaceRevision: 1,
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "invalid_command");
      const message = error instanceof Error ? error.message : String(error);
      for (const expected of [
        "question must be 1..499 code points",
        "riskTier must be low, medium, or high",
        "urgency must be low, medium, or high",
        "decisionClass must be ordinary or standing_policy",
        "appliesTo must carry modules, productLines, and optional actions",
        "chosen\\[0\\]\\.id must be a CH id",
        "rejected\\[0\\]\\.whyNot must be 1\\.\\.199 code points",
        "claims\\[0\\]\\.id must be a C id",
        "fulfillments\\[0\\]\\.mode must be one of evidenced, delivered, standing_policy",
      ])
        assert.match(message, new RegExp(expected, "u"));
      return true;
    },
  );
});

test("a rejected Decision packet names the failing entry path and the violated limit", () => {
  assert.ok(compile);
  const base = {
    title: "Decision",
    question: "Should the packet validate?",
    riskTier: "medium",
    urgency: "medium",
    vertical: "software/coding",
    preset: "standard-task",
    decisionClass: "ordinary",
    appliesTo: { modules: ["kernel"], productLines: [] },
    chosen: [{ id: "CH1", text: "Use events" }],
    claims: [],
    fulfillments: [],
  } as const;
  const input = (action: Record<string, unknown>) => ({
    action: { ...base, ...action },
    actor: { principal: { personId: "person-owner" }, executor: null },
    source: "local",
    session: { kind: "unavailable", reason: "test" },
    opId: "decision-validation-entry-path",
    occurredAt: "2026-09-01T00:00:00.000Z",
    workspaceRevision: 1,
  });
  assert.throws(
    () => compile(input({ rejected: [{ id: "RJ1", text: "Rewrite files", whyNot: "x".repeat(200) }] })),
    (error: unknown) => {
      assert.match(
        error instanceof Error ? error.message : String(error),
        /rejected\[0\]\.whyNot must be 1\.\.199 code points/u,
      );
      return true;
    },
  );
  assert.throws(
    () =>
      compile(
        input({
          rejected: [{ id: "RJ1", text: "Rewrite files", whyNot: "It loses event history" }],
          claims: [{ id: "C1", text: "The task provides evidence.", loadBearing: true, extra: "nope" }],
        }),
      ),
    (error: unknown) => {
      assert.match(
        error instanceof Error ? error.message : String(error),
        /claims\[0\] has unsupported fields: extra/u,
      );
      return true;
    },
  );
});

test("shared choice validation lists every accepted value", () => {
  const fulfill = getExecutableEntityAction("decision-claim-fulfill")?.execution?.compile;
  assert.ok(fulfill);
  assert.throws(
    () =>
      fulfill({
        action: { decisionId: "dec_1", claimId: "C1", mode: "later" },
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local",
        session: { kind: "unavailable", reason: "test" },
        opId: "decision-choice-candidates",
        occurredAt: "2026-09-01T00:00:00.000Z",
        workspaceRevision: 1,
      }),
    /mode is invalid; expected one of: evidenced, delivered, standing_policy\./u,
  );
});
