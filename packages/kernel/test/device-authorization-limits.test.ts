// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { validateDeviceAuthorizationLimits } from "../src/domain/device-authorization-limits.ts";

test("device limits normalize fixed allowlists and forbidden actions", () => {
  assert.deepEqual(
    validateDeviceAuthorizationLimits({
      forbiddenActions: ["task-complete", "task-review-consent", "task-complete"],
      allowedRepositories: ["repo-b", "repo-a"],
      allowedWorkRefs: ["work/release"],
    }),
    {
      forbiddenActions: ["task-complete", "task-review-consent"],
      allowedRepositories: ["repo-a", "repo-b"],
      allowedWorkRefs: ["work/release"],
    },
  );
});

test("device limits reject unknown shapes and malformed action or scope identifiers", () => {
  for (const value of [
    null,
    { forbiddenActions: "task-complete", allowedRepositories: [], allowedWorkRefs: [] },
    { forbiddenActions: ["Task Complete"], allowedRepositories: [], allowedWorkRefs: [] },
    { forbiddenActions: [], allowedRepositories: ["../repo"], allowedWorkRefs: [] },
    { forbiddenActions: [], allowedRepositories: [], allowedWorkRefs: ["task/task_1"] },
  ])
    assert.throws(() => validateDeviceAuthorizationLimits(value));
});
