// harness-test-tier: integration
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, type TestContext } from "node:test";
import { daemonProcessAlive, readDaemonPid } from "@harness-anything/daemon/internal/daemon-singleton";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

/** Register ownership before launching: test failures must not skip daemon teardown. */
export function ownDaemonFixture(
  input: {
    readonly parent: string;
    readonly userRoot: string;
    readonly daemonId: string;
    readonly env: NodeJS.ProcessEnv;
  },
  context?: TestContext,
): void {
  const cleanup = async () => {
    const pid = readDaemonPid(input.userRoot, input.daemonId);
    if (pid !== null) {
      const stopped = await runCliInProcessWithOptions({
        argv: ["daemon", "stop", "--user-root", input.userRoot, "--daemon-id", input.daemonId, "--json"],
        env: input.env,
        replaceEnv: true,
        timeoutMs: 10_000,
      });
      assert.equal(stopped.status, 0, `${stopped.stderr}\n${stopped.stdout}`);
      // A successful stop can still be draining. Keep its files until the process has exited.
      const deadline = Date.now() + 10_000;
      while (daemonProcessAlive(pid)) {
        assert.ok(Date.now() < deadline, `fixture daemon ${pid} did not exit; preserving ${input.parent}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    removeTempRepository(input.parent);
  };
  if (context) context.after(cleanup);
  else after(cleanup);
}

/** Block synchronously until a stopped fixture daemon has exited before removing its files on Windows. */
export function waitForDaemonProcessExitSync(pid: number, timeoutMs = 10_000): void {
  const deadline = Date.now() + timeoutMs;
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (daemonProcessAlive(pid)) {
    assert.ok(Date.now() < deadline, `fixture daemon ${pid} did not exit within ${timeoutMs}ms`);
    Atomics.wait(waitBuffer, 0, 0, 20);
  }
}

/**
 * Wait asynchronously until a stopped fixture daemon has exited. Unlike `Atomics.wait`, yielding
 * to the event loop lets libuv reap a child daemon launched in-process (Linux SIGCHLD) so
 * `process.kill(pid, 0)` does not keep observing a zombie process.
 */
export async function waitForDaemonProcessExit(
  pid: number,
  timeoutMs = 10_000,
  evidence?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (daemonProcessAlive(pid)) {
    if (Date.now() >= deadline)
      assert.fail(`fixture daemon ${pid} did not exit within ${timeoutMs}ms${evidence ? `\n${evidence()}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** What a stuck stop left behind; the fixture deletes these files right after the failure. */
export function daemonStopEvidence(
  pid: number,
  userRoot: string,
  daemonId: string,
  stopped: { readonly status: number | null; readonly stdout: string; readonly stderr: string },
): string {
  const read = (file: string): string => {
      try {
        return readFileSync(file, "utf8").trimEnd();
      } catch (error) {
        return `(unreadable: ${error instanceof Error ? error.message : String(error)})`;
      }
    },
    tail = (file: string): string => `--- ${file}\n${read(file).split("\n").slice(-20).join("\n")}`,
    logs = path.join(userRoot, "logs");
  return [
    `daemon stop: exit ${stopped.status}\n${stopped.stdout}\n${stopped.stderr}`,
    // A zombie here means the daemon did exit and its parent never reaped it.
    ...(process.platform === "linux"
      ? [`process: ${/^State:.*$/mu.exec(read(`/proc/${pid}/status`))?.[0] ?? "gone"}`]
      : []),
    tail(path.join(logs, `daemon-${daemonId}-lifecycle.jsonl`)),
    tail(path.join(logs, `daemon-${daemonId}.log`)),
  ].join("\n");
}
