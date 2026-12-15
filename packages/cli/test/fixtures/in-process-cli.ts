import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { main as runCli } from "../../src/index.ts";

let inProcessCliQueue: Promise<unknown> = Promise.resolve();

const WORKER_FLAG = "--in-process-cli-worker";
const WORKER_STARTUP_MIN_TIMEOUT_MS = 30_000;

type CaptureBuffers = {
  readonly stdout: string[];
  readonly stderr: string[];
};

type RefableChannel = {
  readonly ref?: () => void;
  readonly unref?: () => void;
};

type WorkerRunRequest = {
  readonly type: "run";
  readonly id: number;
  readonly argv: readonly string[];
  readonly envEntries: readonly (readonly [string, string | null])[];
  readonly replaceEnv: boolean;
  readonly cwd: string;
};

type WorkerReadyMessage = {
  readonly type: "ready";
};

type WorkerResultMessage =
  | {
      readonly type: "result";
      readonly id: number;
      readonly ok: true;
      readonly result: InProcessCliResult;
    }
  | {
      readonly type: "result";
      readonly id: number;
      readonly ok: false;
      readonly error: {
        readonly name: string;
        readonly message: string;
        readonly stack?: string;
      };
    };

type WarmWorkerHandle = {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
};

const cliCaptureStore = new AsyncLocalStorage<CaptureBuffers>();
let warmWorker: WarmWorkerHandle | null = null;
let nextWorkerRequestId = 1;
let exitHookRegistered = false;

function isNodeTestSerializedFrame(chunk: string | Uint8Array): boolean {
  if (typeof chunk === "string") return false;
  // node:test child-worker IPC writes V8-serialized event frames (magic 0xff 0x0f) directly to process.stdout.
  return chunk.byteLength >= 2 && chunk[0] === 0xff && chunk[1] === 0x0f;
}

function isWorkerReadyMessage(value: unknown): value is WorkerReadyMessage {
  return typeof value === "object" && value !== null && (value as { readonly type?: unknown }).type === "ready";
}

function isWorkerResultMessage(value: unknown): value is WorkerResultMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly type?: unknown }).type === "result" &&
    typeof (value as { readonly id?: unknown }).id === "number"
  );
}

function isWorkerRunRequest(value: unknown): value is WorkerRunRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly type?: unknown }).type === "run" &&
    typeof (value as { readonly id?: unknown }).id === "number"
  );
}

function refWorker(child: ChildProcess): void {
  child.ref();
  (child.channel as RefableChannel | null | undefined)?.ref?.();
}

function unrefWorker(child: ChildProcess): void {
  (child.channel as RefableChannel | null | undefined)?.unref?.();
  child.unref();
}

function terminateWarmWorkerSync(): void {
  const handle = warmWorker;
  warmWorker = null;
  if (!handle) return;
  if (handle.child.exitCode === null && handle.child.signalCode === null && handle.child.pid !== undefined) {
    handle.child.kill("SIGKILL");
  }
}

async function killWorkerAndAwaitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function ensureWarmWorker(timeoutMs: number): WarmWorkerHandle {
  if (warmWorker !== null && warmWorker.child.exitCode === null && warmWorker.child.signalCode === null) {
    return warmWorker;
  }
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", terminateWarmWorkerSync);
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), WORKER_FLAG], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const startupTimeoutMs = Math.max(timeoutMs, WORKER_STARTUP_MIN_TIMEOUT_MS);
  const ready = new Promise<void>((resolve, reject) => {
    const signal = AbortSignal.timeout(startupTimeoutMs);
    const cleanup = () => {
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onMessage = (raw: unknown) => {
      if (!isWorkerReadyMessage(raw)) return;
      cleanup();
      resolve();
    };
    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`CLI warm worker exited during startup (code=${String(code)}, signal=${String(sig)})`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error(`CLI warm worker failed to start within ${startupTimeoutMs}ms`));
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  }).catch(async (error: unknown) => {
    if (warmWorker?.child === child) warmWorker = null;
    await killWorkerAndAwaitExit(child);
    throw error;
  });

  const handle: WarmWorkerHandle = { child, ready };
  warmWorker = handle;
  return handle;
}

async function runCliInWarmWorker(options: InProcessCliOptions, timeoutMs: number): Promise<InProcessCliResult> {
  const handle = ensureWarmWorker(timeoutMs);
  const { child } = handle;
  refWorker(child);
  await handle.ready;

  const requestId = nextWorkerRequestId++;
  const envEntries: readonly (readonly [string, string | null])[] = Object.entries(options.env ?? {}).map(
    ([key, value]) => [key, value === undefined ? null : value],
  );
  const request: WorkerRunRequest = {
    type: "run",
    id: requestId,
    argv: options.argv,
    envEntries,
    replaceEnv: options.replaceEnv === true,
    cwd: options.cwd ?? process.cwd(),
  };

  let timedOut = false;
  try {
    const response = await new Promise<WorkerResultMessage>((resolve, reject) => {
      const signal = AbortSignal.timeout(timeoutMs);
      const cleanup = () => {
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("error", onError);
        signal.removeEventListener("abort", onAbort);
      };
      const onMessage = (raw: unknown) => {
        if (!isWorkerResultMessage(raw) || raw.id !== requestId) return;
        cleanup();
        resolve(raw);
      };
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
        cleanup();
        reject(
          new Error(
            `CLI warm worker exited unexpectedly (code=${String(code)}, signal=${String(sig)}): ${options.argv.join(" ")}`,
          ),
        );
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        cleanup();
        timedOut = true;
        reject(new Error(`CLI in-process command timed out after ${timeoutMs}ms: ${options.argv.join(" ")}`));
      };
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.once("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
      child.send(request);
    });

    if (!response.ok) {
      const error = new Error(response.error.message);
      error.name = response.error.name;
      if (response.error.stack) error.stack = response.error.stack;
      throw error;
    }
    return response.result;
  } catch (error) {
    if (timedOut) {
      if (warmWorker === handle) warmWorker = null;
      await killWorkerAndAwaitExit(child);
    } else if (child.exitCode !== null || child.signalCode !== null) {
      if (warmWorker === handle) warmWorker = null;
    }
    throw error;
  } finally {
    if (warmWorker === handle && child.exitCode === null && child.signalCode === null) {
      unrefWorker(child);
    }
  }
}

async function executeCliLocally(options: InProcessCliOptions): Promise<InProcessCliResult> {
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

  try {
    const status = await cliCaptureStore.run(capture, () => runCli(options.argv));
    return { status, stdout: capture.stdout.join(""), stderr: capture.stderr.join("") };
  } finally {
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
  /**
   * Optional wall-clock timeout matching `spawnSync(..., { timeout })`.
   * Timed calls execute in a lazily reused warm CLI worker process that is killed (`SIGKILL`)
   * and awaited to exit before rejecting on timeout, guaranteeing timed-out work cannot
   * continue mutating fixture state or interfere with subsequent calls.
   */
  readonly timeoutMs?: number;
};

/**
 * Invokes the real CLI entrypoint (`packages/cli/src/index.ts#main`) in-process,
 * capturing stdout/stderr and isolating `process.env`, `process.cwd()`, and `process.exitCode`
 * per call so CLI tests avoid hundreds of ~1s Node V8 subprocess cold starts.
 */
export function runCliInProcessWithOptions(options: InProcessCliOptions): Promise<InProcessCliResult> {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    return Promise.reject(
      new RangeError(`in-process CLI timeoutMs must be a positive finite number, got ${String(options.timeoutMs)}`),
    );
  }
  const task = inProcessCliQueue.then(() =>
    options.timeoutMs !== undefined ? runCliInWarmWorker(options, options.timeoutMs) : executeCliLocally(options),
  );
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

function isWorkerEntrypoint(): boolean {
  const invoked = process.argv[1];
  if (!invoked || !process.argv.includes(WORKER_FLAG)) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return invoked.endsWith("packages/cli/test/fixtures/in-process-cli.ts");
  }
}

function startWarmWorkerLoop(): void {
  process.on("disconnect", () => {
    process.exit(0);
  });
  let queue: Promise<void> = Promise.resolve();
  process.on("message", (raw: unknown) => {
    if (!isWorkerRunRequest(raw)) return;
    queue = queue.then(async () => {
      const env: Record<string, string | undefined> = {};
      for (const [key, value] of raw.envEntries) {
        env[key] = value === null ? undefined : value;
      }
      try {
        const result = await executeCliLocally({
          argv: raw.argv,
          env,
          replaceEnv: raw.replaceEnv,
          cwd: raw.cwd,
        });
        process.send?.({ type: "result", id: raw.id, ok: true, result } satisfies WorkerResultMessage);
      } catch (error) {
        process.send?.({
          type: "result",
          id: raw.id,
          ok: false,
          error: {
            name: error instanceof Error ? error.name : "Error",
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
          },
        } satisfies WorkerResultMessage);
      }
    });
  });
  process.send?.({ type: "ready" } satisfies WorkerReadyMessage);
}

if (isWorkerEntrypoint()) {
  startWarmWorkerLoop();
}
