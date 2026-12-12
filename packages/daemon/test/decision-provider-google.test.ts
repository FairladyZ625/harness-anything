// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { decisionProviderAdapterRegistry } from "../src/daemon-host/decision-providers/adapters.ts";

test("Google Decisions sends only type and instructions for noul", async () => {
  await decisionProviderAdapterRegistry.google.invoke({
    apiKey: "test",
    baseUrl: null,
    model: "gemini-decision-1",
    state: ["Review clean."],
    question: { type: "noul", instructions: "Ship?", criteria: { true: "ready", false: "blocked" } },
    timeoutMs: 1000,
    postJson: async ({ body }) => {
      const { questions } = body as { questions: { decision: Record<string, unknown> } };
      assert.ok(!("criteria" in questions.decision));
      assert.deepEqual(questions.decision, { type: "noul", instructions: "Ship?" });
      return { status: 200, rawBody: JSON.stringify({ answers: { decision: { type: "noul", noul: 0.88 } } }) };
    },
  });
});
