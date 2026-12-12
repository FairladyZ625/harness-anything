// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("JSON command stdout remains parseable while timing receipt carries wall-clock fields", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { beginCliTiming, finishCliTiming } from "./packages/cli/src/cli/timing.ts"; beginCliTiming(); process.stdout.write(JSON.stringify({ ok: true })); finishCliTiming(["ha", "task", "show", "x", "--json"], 0);',
    ],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, HA_CLI_TIMING: "1" } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
  const receipt = JSON.parse(result.stderr);
  assert.equal(receipt.schema, "ha-cli-timing/v2");
  assert.ok(receipt.wallClock.stepSeconds >= 0);
  assert.ok(receipt.wallClock.taskElapsedSeconds >= 0);
});
