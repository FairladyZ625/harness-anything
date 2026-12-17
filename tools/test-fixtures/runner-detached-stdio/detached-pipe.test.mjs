// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import test from "node:test";

test("runner detached-stdio fixture leaks an inherited pipe to a detached child only when explicitly enabled", () => {
  const mode = process.env.HARNESS_RUNNER_DETACHED_STDIO_FIXTURE;
  if (!mode) return;
  const pidFile = process.env.HARNESS_RUNNER_DETACHED_PID_FILE;
  const childEnv = { ...process.env };
  delete childEnv.NODE_OPTIONS;
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000);"], {
    detached: true,
    env: childEnv,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  if (pidFile && sleeper.pid !== undefined) writeFileSync(pidFile, String(sleeper.pid), "utf8");
  sleeper.unref();
  if (mode === "fail") {
    assert.equal(1, 2, "detached-stdio fixture deliberate failure");
  }
});
