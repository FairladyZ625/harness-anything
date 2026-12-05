// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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
    await Promise.all([awaitChildReady(child), awaitChildReady(sibling)]);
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
  return 'setInterval(() => {}, 1000000); process.stdout.write("ready\\n");';
}

function ignoreTermScript(): string {
  return 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000000); process.stdout.write("ready\\n");';
}

const CHILD_READY_TIMEOUT_MS = 10_000;

function awaitChildReady(child: ChildProcess): Promise<void> {
  const stdout = child.stdout;
  if (!stdout) throw new Error("The escalation fixture did not open a readiness pipe.");
  return new Promise<void>((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(`Escalation child ${String(child.pid)} did not report ready within ${CHILD_READY_TIMEOUT_MS}ms.`),
      );
    }, CHILD_READY_TIMEOUT_MS);
    const onData = (chunk: Buffer | string) => {
      buffered += String(chunk);
      if (!buffered.includes("ready")) return;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Escalation child ${String(child.pid)} exited before readiness (code=${String(code)}, signal=${String(signal)}).`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      stdout.off("error", onError);
      child.off("error", onError);
      child.off("exit", onExit);
      stdout.destroy();
    };
    stdout.on("data", onData);
    stdout.once("error", onError);
    child.once("error", onError);
    child.once("exit", onExit);
  });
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
