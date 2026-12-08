// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { INITIAL_SETTINGS_V1 } from "@harness-anything/kernel";
import { selectReviewRoutingNode, type ReviewRoutingNode } from "../src/commands/review-routing.ts";

const available = (nodeId: string, overrides: Partial<ReviewRoutingNode> = {}): ReviewRoutingNode => ({
  nodeId,
  connected: true,
  reviewAllowed: true,
  enabledInstances: ["strong"],
  ...overrides,
});

test("review routing keeps the unset-policy path on its existing owner", () => {
  assert.equal(selectReviewRoutingNode(INITIAL_SETTINGS_V1, [available("trusted")], "worker"), null);
});

test("review routing selects the first connected eligible allowlisted node", () => {
  const settings = {
      ...INITIAL_SETTINGS_V1,
      reviewRouting: {
        allowedReviewerNodes: ["worker", "offline", "restricted", "trusted"],
      },
    } as typeof INITIAL_SETTINGS_V1,
    nodes = [
      available("worker"),
      available("offline", { connected: false }),
      available("restricted", { reviewAllowed: false }),
      available("trusted"),
    ];
  assert.deepEqual(selectReviewRoutingNode(settings, nodes, "worker"), { nodeId: "trusted", connected: true });
});

test("review routing preserves an offline allowlisted destination for a pending dispatch", () => {
  const settings = {
    ...INITIAL_SETTINGS_V1,
    reviewRouting: { allowedReviewerNodes: ["offline"] },
  } as typeof INITIAL_SETTINGS_V1;
  assert.deepEqual(selectReviewRoutingNode(settings, [available("offline", { connected: false })]), {
    nodeId: "offline",
    connected: false,
  });
});

test("review routing requires the configured instance to be enabled on the target", () => {
  const settings = {
      ...INITIAL_SETTINGS_V1,
      reviewRouting: {
        allowedReviewerNodes: ["wrong-instance", "trusted"],
        defaultInstance: "strong",
      },
    } as typeof INITIAL_SETTINGS_V1,
    nodes = [available("wrong-instance", { enabledInstances: ["local"] }), available("trusted")];
  assert.deepEqual(selectReviewRoutingNode(settings, nodes), { nodeId: "trusted", connected: true });
});
