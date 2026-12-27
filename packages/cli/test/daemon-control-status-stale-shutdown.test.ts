// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { writeDaemonStoppedMarker } from "@harness-anything/daemon/internal/client/daemon-autostart";
import { openDaemonLifecycleLog } from "@harness-anything/daemon/internal/lifecycle-log";
import { processStartedAfter } from "@harness-anything/daemon/internal/process-port";
import { status } from "../src/daemon/control-status.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("processStartedAfter detects PID reuse from an older lifecycle timestamp while retaining current processes", async () => {
  assert.equal(
    await processStartedAfter(process.pid, "2020-01-01T00:00:00.000Z"),
    true,
    "a process spawned years after a stale lifecycle timestamp must be recognized as a reused PID",
  );
  assert.equal(
    await processStartedAfter(process.pid, new Date(Date.now() + 60_000).toISOString()),
    false,
    "a process spawned before the lifecycle timestamp must not be treated as PID reuse",
  );
});

test("status ignores stale process_stopping without process_exit when the PID was recycled by a newer process", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-stale-stop-")),
    daemonId = "status-stale-stop";
  t.after(() => removeTempRepository(userRoot));

  // Simulate an old daemon that recorded process_stopping and crashed/SIGKILL'd without writing
  // process_exit, followed days later by the OS reassigning that PID to an unrelated process.
  const stale = openDaemonLifecycleLog({
    userRoot,
    daemonId,
    pid: process.pid,
    now: () => new Date("2020-01-01T00:00:00.000Z"),
  });
  stale.record({ event: "process_start" });
  stale.record({ event: "process_stopping", outcome: "stop_requested" });
  writeDaemonStoppedMarker(userRoot, daemonId);

  const result = await status(userRoot, daemonId, ["--root", userRoot]);
  assert.equal(result.code, "daemon_unavailable", JSON.stringify(result));
  assert.deepEqual(result.shuttingDownProcesses, []);
  assert.doesNotMatch(String(result.summary), /shutdown: pid=/u);
});

test("status still reports a genuinely draining process whose start time precedes process_stopping", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-live-stop-")),
    daemonId = "status-live-stop",
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited.catch(() => undefined);
    removeTempRepository(userRoot);
  });
  await once(child, "spawn");

  const lifecycle = openDaemonLifecycleLog({
    userRoot,
    daemonId,
    pid: child.pid!,
  });
  lifecycle.record({ event: "process_start" });
  lifecycle.record({ event: "process_stopping", outcome: "stop_requested" });
  writeDaemonStoppedMarker(userRoot, daemonId);

  const result = await status(userRoot, daemonId, ["--root", userRoot]);
  assert.equal(result.code, "daemon_stopping", JSON.stringify(result));
  assert.equal(Array.isArray(result.shuttingDownProcesses) && result.shuttingDownProcesses.length, 1);
  assert.match(String(result.summary), new RegExp(`shutdown: pid=${child.pid} state=stopping`, "u"));
});
