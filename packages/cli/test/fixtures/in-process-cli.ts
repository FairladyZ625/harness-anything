import assert from "node:assert/strict";
import { main as runCli } from "../../src/index.ts";

let inProcessCliQueue: Promise<unknown> = Promise.resolve();

/**
 * Invokes the real CLI entrypoint (`packages/cli/src/index.ts#main`) in-process,
 * capturing stdout/stderr and isolating `process.env` per call so L1 CLI tests avoid
 * dozens of 1.5s Node V8 subprocess cold starts.
 */
export function runCliInProcess(
  argv: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const task = inProcessCliQueue.then(async () => {
    const previousEnv = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(envOverrides)) {
      previousEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    const originalLog = console.log;
    const originalError = console.error;
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    console.log = (...args: unknown[]) => {
      stdoutChunks.push(`${args.join(" ")}\n`);
    };
    console.error = (...args: unknown[]) => {
      stderrChunks.push(`${args.join(" ")}\n`);
    };
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const status = await runCli(argv);
      return { status, stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
    } finally {
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      for (const [key, prev] of previousEnv) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
  });
  inProcessCliQueue = task.catch(() => undefined);
  return task;
}

export async function runCliJsonInProcess(
  root: string,
  userRoot: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string | undefined>> = {},
): Promise<Record<string, unknown>> {
  const result = await runCliInProcess(["--root", root, "--json", ...args], {
    HARNESS_ACTOR: "agent:harness-test",
    HARNESS_DAEMON_USER_ROOT: userRoot,
    HARNESS_DAEMON_ENDPOINT: undefined,
    HARNESS_DAEMON_REPO_ID: undefined,
    HARNESS_TASK_BOUND: undefined,
    ...extraEnv,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}
