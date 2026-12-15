import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { format } from "node:util";
import { main as runCli } from "../../src/index.ts";

let inProcessCliQueue: Promise<unknown> = Promise.resolve();

type CaptureBuffers = {
  readonly stdout: string[];
  readonly stderr: string[];
};

const cliCaptureStore = new AsyncLocalStorage<CaptureBuffers>();

function isNodeTestSerializedFrame(chunk: string | Uint8Array): boolean {
  if (typeof chunk === "string") return false;
  // node:test child-worker IPC writes V8-serialized event frames (magic 0xff 0x0f) directly to process.stdout.
  return chunk.byteLength >= 2 && chunk[0] === 0xff && chunk[1] === 0x0f;
}

export type InProcessCliResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type InProcessCliOptions = {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * When true, `process.env` is replaced verbatim with `env` (stripping any ambient keys not
   * present in `env`) for the duration of the call, matching `spawn(..., { env })` isolation.
   */
  readonly replaceEnv?: boolean;
  /** Temporarily switch `process.cwd()` for commands that resolve relative to cwd (e.g. offline commands). */
  readonly cwd?: string;
  /** Optional wall-clock timeout matching `spawnSync(..., { timeout })`. */
  readonly timeoutMs?: number;
};

/**
 * Invokes the real CLI entrypoint (`packages/cli/src/index.ts#main`) in-process,
 * capturing stdout/stderr and isolating `process.env`, `process.cwd()`, and `process.exitCode`
 * per call so CLI tests avoid hundreds of ~1s Node V8 subprocess cold starts.
 */
export function runCliInProcessWithOptions(options: InProcessCliOptions): Promise<InProcessCliResult> {
  const task = inProcessCliQueue.then(async () => {
    const envOverrides = options.env ?? {};
    const previousEnv = new Map<string, string | undefined>();
    if (options.replaceEnv) {
      for (const key of Object.keys(process.env)) {
        previousEnv.set(key, process.env[key]);
        if (!(key in envOverrides) || envOverrides[key] === undefined) {
          delete process.env[key];
        }
      }
    }
    for (const [key, value] of Object.entries(envOverrides)) {
      if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    const previousCwd = options.cwd !== undefined ? process.cwd() : null;
    const previousExitCode = process.exitCode;
    if (options.cwd !== undefined) process.chdir(options.cwd);

    const originalLog = console.log;
    const originalError = console.error;
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    const capture: CaptureBuffers = { stdout: [], stderr: [] };

    const captureWrite = (
      stream: "stdout" | "stderr",
      fallback: typeof process.stdout.write,
    ): typeof process.stdout.write =>
      ((
        chunk: string | Uint8Array,
        encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
        cb?: (error?: Error | null) => void,
      ) => {
        const active = cliCaptureStore.getStore();
        if (active !== capture || (stream === "stdout" && isNodeTestSerializedFrame(chunk))) {
          return fallback(chunk, encodingOrCb as BufferEncoding, cb);
        }
        active[stream].push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
        if (callback) callback(null);
        return true;
      }) as typeof process.stdout.write;

    console.log = (...args: unknown[]) => {
      const active = cliCaptureStore.getStore();
      if (active !== capture) {
        originalLog(...args);
        return;
      }
      active.stdout.push(`${format(...args)}\n`);
    };
    console.error = (...args: unknown[]) => {
      const active = cliCaptureStore.getStore();
      if (active !== capture) {
        originalError(...args);
        return;
      }
      active.stderr.push(`${format(...args)}\n`);
    };
    process.stdout.write = captureWrite("stdout", originalStdoutWrite);
    process.stderr.write = captureWrite("stderr", originalStderrWrite);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cliPromise = cliCaptureStore.run(capture, () => runCli(options.argv));
      const status =
        options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? await Promise.race([
              cliPromise,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  reject(
                    new Error(
                      `CLI in-process command timed out after ${options.timeoutMs}ms: ${options.argv.join(" ")}`,
                    ),
                  );
                }, options.timeoutMs);
              }),
            ])
          : await cliPromise;
      return { status, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      process.exitCode = previousExitCode;
      if (previousCwd !== null && existsSync(previousCwd)) process.chdir(previousCwd);
      for (const [key, prev] of previousEnv) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
  });
  inProcessCliQueue = task.catch(() => undefined);
  return task;
}

/**
 * Invokes the real CLI entrypoint (`packages/cli/src/index.ts#main`) in-process,
 * capturing stdout/stderr and isolating `process.env` per call so L1 CLI tests avoid
 * dozens of 1.5s Node V8 subprocess cold starts.
 */
export function runCliInProcess(
  argv: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
): Promise<InProcessCliResult> {
  return runCliInProcessWithOptions({ argv, env: envOverrides });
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
