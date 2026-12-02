// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openDispatchStream, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { launchNative } from "../src/daemon-host/runtime-spawn-process.ts";
import { runtimeWorkerProviderEnvironment } from "../src/daemon-host/runtime-worker-host.ts";
import { runtimePidIsAlive } from "../src/runtime-engine/runtime-process-liveness.ts";
import { terminateRuntimePid } from "../src/runtime-engine/runtime-process-signals.ts";
import { probeProcessGroup } from "../src/daemon-host/runtime/process-group-reconciler.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const operatorBinding = { actor: { principal: { personId: "operator" }, executor: null }, source: "local" as const };

async function runLingeringCodexFixture(
  name: string,
  providerSource: string,
  options: { readonly settleTimeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<{
  readonly exitCode: number | null;
  readonly lossReason?: string;
  readonly timedOut: boolean;
  readonly rootDir: string;
  readonly parent: string;
  readonly dispatchId: string;
  readonly runtimePid: number;
  readonly records: readonly Record<string, unknown>[];
  readonly grandchildPid: number | null;
  readonly cleanup: () => Promise<void>;
}> {
  const parent = mkdtempSync(path.join(tmpdir(), `ha-codex-reap-${name}-`)),
    rootDir = path.join(parent, "repo"),
    providerPath = path.join(parent, "provider.mjs"),
    grandchildPidPath = path.join(parent, "grandchild.pid"),
    dispatchId = `dispatch_${createHash("sha256").update(`reap:${name}`).digest("hex").slice(0, 24)}`,
    runtimeSessionId = `runtime_${createHash("sha256").update(`reap-rt:${name}`).digest("hex").slice(0, 24)}`;
  mkdirSync(rootDir);
  writeFileSync(providerPath, providerSource);
  openDispatchStream(rootDir, {
    dispatchId,
    taskId: null,
    executionId: null,
    runtimeSessionId,
    instanceId: "codex-reap-test",
    startedAt: new Date().toISOString(),
    dispatchOpId: `dispatch-op-${name}`,
    kindId: "codex",
    permissionMode: "bypass",
    binding: operatorBinding,
    cwd: rootDir,
    prompt: "finish turn cleanly",
    model: "test-model",
    reasoningEffort: null,
    fast: false,
  });
  const runtime = launchNative(
    {
      executablePath: process.execPath,
      args: [providerPath],
      env: {
        ...runtimeWorkerProviderEnvironment(process.env),
        GRANDCHILD_PID_PATH: grandchildPidPath,
        ...(options.env ?? {}),
      },
      cwd: rootDir,
      prompt: "finish turn cleanly",
      installation: { kindId: "codex" },
      protocolFamily: "codex",
      permissionMode: "bypass",
    } as never,
    { rootDir, dispatchId },
  );
  const cleanup = async (): Promise<void> => {
    try {
      await runtime.terminateTree?.();
    } finally {
      runtime.release?.();
      const leakedPid = existsSync(grandchildPidPath) ? Number(readFileSync(grandchildPidPath, "utf8").trim()) : null;
      if (leakedPid && Number.isInteger(leakedPid) && runtimePidIsAlive(leakedPid)) {
        try {
          terminateRuntimePid(leakedPid, "SIGKILL");
        } catch {
          // Best-effort cleanup of test fixture grandchild.
        }
      }
      removeTempRepository(parent);
    }
  };

  const settled = await new Promise<{
    readonly exitCode: number | null;
    readonly lossReason?: string;
    readonly timedOut: boolean;
  }>((resolve) => {
    const deadline = setTimeout(() => {
      resolve({ exitCode: null, timedOut: true });
    }, options.settleTimeoutMs ?? 12_000);
    runtime.onExit((code, lossReason) => {
      clearTimeout(deadline);
      resolve({ exitCode: code, ...(lossReason ? { lossReason } : {}), timedOut: false });
    });
  });

  const grandchildPid = existsSync(grandchildPidPath) ? Number(readFileSync(grandchildPidPath, "utf8").trim()) : null;
  return {
    ...settled,
    rootDir,
    parent,
    dispatchId,
    runtimePid: runtime.pid,
    records: readDispatchStream(rootDir, dispatchId)?.records ?? [],
    grandchildPid: grandchildPid && Number.isInteger(grandchildPid) ? grandchildPid : null,
    cleanup,
  };
}

async function waitForPidStopped(pid: number, timeoutMs = 5_000): Promise<boolean> {
  if (!runtimePidIsAlive(pid)) return true;
  const deadline = setTimeout(() => undefined, timeoutMs);
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!runtimePidIsAlive(pid)) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    return !runtimePidIsAlive(pid);
  } finally {
    clearTimeout(deadline);
  }
}

test(
  "Codex worker settles and reaps a grandchild still holding inherited stdout/stderr after turn.completed and child exit",
  { timeout: 25_000 },
  async () => {
    const result = await runLingeringCodexFixture(
      "post-exit-stdio-leak",
      `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
emit({ type: "thread.started", thread_id: "codex-reap-post-exit" });
const grandchild = spawn(
  process.execPath,
  ["-e", "const fs=require('node:fs');fs.writeFileSync(process.env.GRANDCHILD_PID_PATH,String(process.pid));setInterval(()=>{},1000)"],
  {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  },
);
grandchild.unref();
while (!existsSync(process.env.GRANDCHILD_PID_PATH)) await new Promise((r) => setTimeout(r, 15));
emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: "done" } });
emit({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } });
process.exit(0);
`,
      { settleTimeoutMs: 10_000 },
    );
    try {
      assert.equal(result.timedOut, false, "worker host must not hang waiting on grandchild stdout/stderr close");
      assert.equal(result.exitCode, 0);
      assert.ok(
        result.records.some((record) => record.kind === "process_exit" && record.exitCode === 0),
        `expected process_exit(0) in dispatch stream: ${JSON.stringify(result.records.slice(-5))}`,
      );
      assert.ok(result.grandchildPid !== null, "fixture must have recorded grandchild pid");
      if (process.platform === "win32") {
        assert.equal(
          await waitForPidStopped(result.grandchildPid),
          true,
          `grandchild ${result.grandchildPid} must be reaped after worker host exits`,
        );
        const identity = {
          pid: result.runtimePid,
          dispatch: { rootDir: result.rootDir, dispatchId: result.dispatchId },
        };
        assert.equal(probeProcessGroup(identity), "proven_stopped");
      }
    } finally {
      await result.cleanup();
    }
  },
);

test(
  "Codex worker settles and reaps a hung provider + grandchild tree after turn.completed grace window",
  { timeout: 25_000 },
  async () => {
    const providerPidFile = "provider.pid";
    const result = await runLingeringCodexFixture(
      "post-turn-provider-hang",
      `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
writeFileSync(path.join(process.cwd(), ${JSON.stringify(providerPidFile)}), String(process.pid));
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
emit({ type: "thread.started", thread_id: "codex-reap-post-turn" });
const grandchild = spawn(
  process.execPath,
  ["-e", "const fs=require('node:fs');fs.writeFileSync(process.env.GRANDCHILD_PID_PATH,String(process.pid));setInterval(()=>{},1000)"],
  {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  },
);
grandchild.unref();
while (!existsSync(process.env.GRANDCHILD_PID_PATH)) await new Promise((r) => setTimeout(r, 15));
emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: "delivered" } });
emit({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } });
// Provider itself remains stuck waiting on the lingering grandchild instead of exiting.
setInterval(() => {}, 1000);
`,
      { settleTimeoutMs: 12_000 },
    );
    try {
      assert.equal(result.timedOut, false, "worker host must settle after post-turn.completed grace window");
      assert.equal(result.exitCode, 0);
      assert.ok(
        result.records.some((record) => record.kind === "process_exit" && record.exitCode === 0),
        `expected process_exit(0) in dispatch stream: ${JSON.stringify(result.records.slice(-5))}`,
      );
      const providerPid = Number(readFileSync(path.join(result.rootDir, providerPidFile), "utf8").trim());
      assert.equal(
        await waitForPidStopped(providerPid),
        true,
        `hung provider ${providerPid} must be terminated when post-turn grace expires`,
      );
      assert.ok(result.grandchildPid !== null, "fixture must have recorded grandchild pid");
      if (process.platform === "win32") {
        assert.equal(
          await waitForPidStopped(result.grandchildPid),
          true,
          `grandchild ${result.grandchildPid} must be terminated when post-turn grace expires`,
        );
        const identity = {
          pid: result.runtimePid,
          dispatch: { rootDir: result.rootDir, dispatchId: result.dispatchId },
        };
        assert.equal(probeProcessGroup(identity), "proven_stopped");
      }
    } finally {
      await result.cleanup();
    }
  },
);

test(
  "Codex post-turn grace window allows valid disk writes after turn.completed before normal exit",
  { timeout: 25_000 },
  async () => {
    const markerName = "post-turn-flush.txt";
    const result = await runLingeringCodexFixture(
      "post-turn-valid-flush",
      `import { writeFileSync } from "node:fs";
import path from "node:path";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
emit({ type: "thread.started", thread_id: "codex-valid-flush" });
emit({ type: "item.completed", item: { id: "msg-1", type: "agent_message", text: "flushing" } });
emit({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } });
setTimeout(() => {
  writeFileSync(path.join(process.cwd(), ${JSON.stringify(markerName)}), "flushed-cleanly\\n");
  process.exit(0);
}, 250);
`,
      { settleTimeoutMs: 10_000 },
    );
    try {
      assert.equal(result.timedOut, false);
      assert.equal(result.exitCode, 0);
      const markerPath = path.join(result.rootDir, markerName);
      assert.equal(existsSync(markerPath), true, "valid post-turn.completed disk write must complete before reaping");
      assert.equal(readFileSync(markerPath, "utf8"), "flushed-cleanly\n");
    } finally {
      await result.cleanup();
    }
  },
);

test(
  "Codex worker preserves non-zero exit when turn.failed leaves a grandchild holding stdout",
  { timeout: 25_000 },
  async () => {
    const result = await runLingeringCodexFixture(
      "post-turn-failed-leak",
      `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
emit({ type: "thread.started", thread_id: "codex-reap-failed" });
const grandchild = spawn(
  process.execPath,
  ["-e", "const fs=require('node:fs');fs.writeFileSync(process.env.GRANDCHILD_PID_PATH,String(process.pid));setInterval(()=>{},1000)"],
  {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  },
);
grandchild.unref();
while (!existsSync(process.env.GRANDCHILD_PID_PATH)) await new Promise((r) => setTimeout(r, 15));
emit({ type: "turn.failed", error: { message: "provider failed" } });
process.exit(1);
`,
      { settleTimeoutMs: 10_000 },
    );
    try {
      assert.equal(result.timedOut, false, "worker host must not hang after turn.failed + child exit");
      assert.equal(result.exitCode, 1, "non-zero exit code must be preserved");
      assert.ok(result.grandchildPid !== null);
      if (process.platform === "win32") {
        assert.equal(await waitForPidStopped(result.grandchildPid), true);
      }
    } finally {
      await result.cleanup();
    }
  },
);
