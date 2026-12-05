// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { openDispatchStream, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { terminateRuntimeTree } from "../src/daemon-host/runtime-spawn-process.ts";
import { runtimeCancelStopOptions } from "../src/daemon-host/runtime-spawn-settlement.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const binding = { actor: { principal: { personId: "operator" }, executor: null }, source: "local" as const };
const dispatchId = "dispatch_4f0fb469ad12f71ee5934486";
const runtimeSessionId = "runtime_4f0fb469ad12f71ee5934486";

test("remote cancel waits the declared process-group grace before SIGKILL", () => {
  assert.equal(daemonRuntimePolicy.defaultValue.process.cancelForceKillGraceMs, 10_000);
  assert.deepEqual(runtimeCancelStopOptions(true), { graceMs: 10_000 });
  assert.equal(runtimeCancelStopOptions(false), undefined);
  assert.equal(daemonRuntimePolicy.defaultValue.process.terminationGraceMs, 500);
});

test("a child that ignores SIGTERM is force-killed with its own group, and a sibling stays alive", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-cancel-escalation-"));
  const child = spawnHold(process.platform === "win32" ? holdScript() : ignoreTermScript());
  const sibling = spawnHold(holdScript());
  try {
    await Promise.all([once(child.stdout!, "data"), once(sibling.stdout!, "data")]);
    openDispatchStream(rootDir, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId,
      instanceId: "instance-1",
      startedAt: "2026-12-03T02:13:00.000Z",
      dispatchOpId: "cancel-escalation",
      kindId: "codex",
      permissionMode: null,
      binding,
      cwd: rootDir,
      prompt: "ignore the soft stop",
      model: "test",
      reasoningEffort: null,
      fast: false,
    });
    const result = await terminateRuntimeTree(rootDir, dispatchId, child.pid!, { graceMs: 200 });
    assert.equal(pidAlive(child.pid!), false);
    assert.equal(pidAlive(sibling.pid!), true);
    const records = readDispatchStream(rootDir, dispatchId)?.records ?? [];
    if (process.platform !== "win32") {
      assert.equal(result.forceKilled, true);
      assert.ok(
        records.some(
          (record) => record.kind === "process_force_killed" && record.reasonCode === "owner_cancel_force_kill",
        ),
      );
    } else if (result.forceKilled) assert.ok(records.some((record) => record.kind === "process_force_killed"));
  } finally {
    killTree(child.pid);
    killTree(sibling.pid);
    removeTempRepository(rootDir);
  }
});

function holdScript(): string {
  return 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000000);';
}

function ignoreTermScript(): string {
  return 'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000000);';
}

function spawnHold(script: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  child.unref();
  if (!child.pid) throw new Error("The escalation fixture did not receive a pid.");
  return child;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The tree already exited.
  }
}
