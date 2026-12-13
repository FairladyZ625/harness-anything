// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AGENT_HOST_ACCESS, resolveAgentHostAccess } from "@harness-anything/kernel";
import { agentRolePrompt } from "../src/daemon-host/agent-role-prompts.ts";

test("the undeclared hostAccess default resolves from the single Kernel constant", () => {
  assert.equal(DEFAULT_AGENT_HOST_ACCESS, "operator");
  assert.deepEqual(resolveAgentHostAccess(undefined), {
    hostAccess: "operator",
    hostAccessSource: "default",
  });
  for (const hostAccess of ["isolated", "operator", "bypass"] as const) {
    assert.deepEqual(resolveAgentHostAccess(hostAccess), { hostAccess, hostAccessSource: "declared" });
  }
  assert.match(agentRolePrompt(undefined), /Host access: operator/u);
});
