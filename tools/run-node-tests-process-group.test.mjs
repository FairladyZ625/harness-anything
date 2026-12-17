// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");

test(
  "runner reaps descendants when the test host dies before its output pipes close",
  {
    skip: process.platform === "win32" ? "requires POSIX process groups and SIGKILL semantics" : false,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "ha-runner-host-exit-"));
    const preload = join(root, "host.mjs");
    writeFileSync(
      preload,
      `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (!args.includes('--test')) return spawn(command, args, options);
  return spawn(command, ['-e', ${JSON.stringify(`
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); console.log('DESCENDANT_READY'); setInterval(() => {}, 1000);"
  ], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, NODE_OPTIONS: '' } });
  console.log('HOST_PID=' + process.pid);
  child.unref();
  setInterval(() => {}, 1000);
`)}], options);
};
syncBuiltinESMExports();
`,
    );
    const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
    delete env.NODE_TEST_CONTEXT;
    const runner = spawn(
      process.execPath,
      ["tools/run-node-tests.mjs", "--file", "tools/test-fixtures/runner-watchdog/open-handle.test.mjs"],
      {
        cwd: repoRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const closed = once(runner, "close");
    let hostPid;
    let output = "";
    let deadline;
    try {
      await new Promise((resolveReady, reject) => {
        deadline = setTimeout(() => reject(new Error(`host did not start: ${output}`)), 10_000);
        runner.stdout.on("data", (chunk) => {
          output += chunk;
          const match = /HOST_PID=(\d+)/u.exec(output);
          if (match) hostPid = Number(match[1]);
          if (hostPid && output.includes("DESCENDANT_READY")) resolveReady();
        });
        runner.stderr.on("data", (chunk) => {
          output += chunk;
        });
      });
      clearTimeout(deadline);
      process.kill(hostPid, "SIGKILL");
      const result = await Promise.race([
        closed,
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error(`runner waited for inherited pipes after host death: ${output}`)),
            5_000,
          );
        }),
      ]);
      assert.deepEqual(result, [1, null], output);
      assert.throws(() => process.kill(-hostPid, 0), { code: "ESRCH" });
    } finally {
      clearTimeout(deadline);
      if (hostPid) {
        try {
          process.kill(-hostPid, "SIGKILL");
        } catch (error) {
          assert.equal(error.code, "ESRCH");
        }
      }
      runner.kill("SIGKILL");
      await closed;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function killDetachedSleeper(pidFile) {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function runRunnerWithDetachedStdio({ t, preloadSource, runnerArgs, extraEnv, maxDurationMs = 5_000 }) {
  const root = mkdtempSync(join(tmpdir(), "ha-runner-detached-stdio-"));
  const preload = join(root, "preload.mjs");
  const pidFile = join(root, "sleeper.pid");
  writeFileSync(preload, preloadSource({ root, pidFile }), "utf8");
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    HARNESS_RUNNER_DETACHED_PID_FILE: pidFile,
    HARNESS_TEST_STDIO_CLOSE_GRACE_MS: "250",
    ...extraEnv,
  };
  delete env.NODE_TEST_CONTEXT;
  const runner = spawn(process.execPath, ["tools/run-node-tests.mjs", ...runnerArgs], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  runner.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  runner.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(runner, "close");
  let deadline;
  t.after(async () => {
    clearTimeout(deadline);
    if (runner.exitCode === null) runner.kill("SIGKILL");
    await closed;
    killDetachedSleeper(pidFile);
    rmSync(root, { recursive: true, force: true });
  });
  const [code, signal] = await Promise.race([
    closed,
    new Promise((_, reject) => {
      deadline = setTimeout(
        () =>
          reject(
            new Error(
              `run-node-tests hung past ${maxDurationMs}ms waiting for detached child stdio:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
            ),
          ),
        maxDurationMs,
      );
    }),
  ]);
  clearTimeout(deadline);
  assert.equal(existsSync(pidFile), true, `detached sleeper pid file was not written:\n${stdout}\n${stderr}`);
  const sleeperPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.equal(Number.isSafeInteger(sleeperPid) && sleeperPid > 0, true, `invalid sleeper pid: ${sleeperPid}`);
  // Confirm the detached sleeper is still alive when run-node-tests finishes, proving the runner
  // bounded its stdio-close wait instead of waiting 60s for the sleeper to exit.
  assert.doesNotThrow(
    () => process.kill(sleeperPid, 0),
    "detached sleeper should still be alive before t.after kills it",
  );
  return { code, signal, stdout, stderr, sleeperPid };
}

test("runner finishes promptly and preserves exit codes when a detached descendant holds stdio open after exit", async (t) => {
  const preloadSource = () => `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (!Array.isArray(args) || !args.includes('--test')) return spawn(command, args, options);
  return spawn(command, ['--test-isolation=none', ...args], options);
};
syncBuiltinESMExports();
`;
  for (const [mode, expectedCode] of [
    ["pass", 0],
    ["fail", 1],
  ]) {
    const result = await runRunnerWithDetachedStdio({
      t,
      preloadSource,
      runnerArgs: ["--tier", "fast", "--file", "tools/test-fixtures/runner-detached-stdio/detached-pipe.test.mjs"],
      extraEnv: { HARNESS_RUNNER_DETACHED_STDIO_FIXTURE: mode },
    });
    assert.equal(result.code, expectedCode, `${mode}: ${result.stdout}\n${result.stderr}`);
    assert.equal(result.signal, null, `${mode}: ${result.stderr}`);
    assert.match(result.stderr, /\[node-test-runner\].*stdio .*remained open/u, result.stderr);
  }
});

test("runner finishes promptly with exit 1 when watchdog kills a timed-out test whose detached descendant holds stdio open", async (t) => {
  const preloadSource = ({ root, pidFile }) => {
    const reporter = join(root, "sleeper-reporter.mjs");
    writeFileSync(
      reporter,
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const childEnv = { ...process.env };
delete childEnv.NODE_OPTIONS;
const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000);'], {
  detached: true,
  env: childEnv,
  stdio: ['ignore', 'inherit', 'inherit'],
  windowsHide: true,
});
if (sleeper.pid !== undefined) writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid), 'utf8');
sleeper.unref();
export default async function* (source) {
  for await (const _event of source) {
    // Drain events while the detached sleeper holds the host's stdout/stderr pipes open.
  }
}
`,
      "utf8",
    );
    const reporterUrl = pathToFileURL(reporter).href;
    return `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (!Array.isArray(args) || !args.includes('--test')) return spawn(command, args, options);
  const testFlagIndex = args.indexOf('--test');
  const nextArgs = [
    ...args.slice(0, testFlagIndex + 1),
    ${JSON.stringify(`--test-reporter=${reporterUrl}`)},
    '--test-reporter-destination=stdout',
    ...args.slice(testFlagIndex + 1),
  ];
  return spawn(command, nextArgs, options);
};
syncBuiltinESMExports();
`;
  };
  const result = await runRunnerWithDetachedStdio({
    t,
    preloadSource,
    runnerArgs: ["--tier", "fast", "--file", "tools/test-fixtures/runner-watchdog/open-handle.test.mjs"],
    extraEnv: {
      HARNESS_RUNNER_OPEN_HANDLE_FIXTURE: "1",
      HARNESS_TEST_FILE_TIMEOUT_MS: "250",
    },
    maxDurationMs: 5_000,
  });
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stderr);
  assert.match(
    result.stderr,
    /\[node-test-watchdog\] test file exceeded timeout: tools\/test-fixtures\/runner-watchdog\/open-handle\.test\.mjs/u,
    result.stderr,
  );
  assert.match(result.stderr, /\[node-test-runner\].*stdio .*remained open/u, result.stderr);
});
