// harness-test-tier: integration
import assert from "node:assert/strict";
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
export async function waitForDaemonProcessExit(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (daemonProcessAlive(pid)) {
    assert.ok(Date.now() < deadline, `fixture daemon ${pid} did not exit within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
