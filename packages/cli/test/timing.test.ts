// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const taskStart = String(Date.now() - 300_000);
function runVersion(json: boolean, diagnostics = false) {
  const result = spawnSync(process.execPath, ["packages/cli/src/index.ts", "version", ...(json ? ["--json"] : [])], {
    encoding: "utf8",
    env: {
      ...process.env,
      HARNESS_TASK_BOUND: "1",
      HA_TASK_STARTED_AT_EPOCH_MS: taskStart,
      HA_CLI_TIMING: diagnostics ? "1" : "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("real Worker CLI preserves version JSON and reports cumulative elapsed with and without diagnostics", () => {
  for (const diagnostics of [false, true]) {
    const result = runVersion(true, diagnostics);
    assert.equal(JSON.parse(result.stdout).command, "version");
    const receipt = JSON.parse(result.stderr);
    assert.equal(receipt.schema, diagnostics ? "ha-cli-timing/v2" : "ha-cli-wall-clock/v1");
    assert.ok(receipt.wallClock.stepSeconds >= 0);
    assert.ok(receipt.wallClock.taskElapsedSeconds >= 300 + receipt.wallClock.stepSeconds);
  }
});

test("real Worker CLI text mode ends with a wall-clock line", () => {
  const result = runVersion(false);
  assert.match(result.stdout, /^\d+\./u);
  assert.match(result.stderr, /^\[wall_clock: step=\d+s \| task_elapsed=\d+s\]\s*$/u);
});
