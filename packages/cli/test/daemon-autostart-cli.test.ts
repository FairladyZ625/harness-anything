// harness-test-tier: integration
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import test, { type TestContext, describe } from "node:test";
import { fork, spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { daemonStoppedMarkerPath } from "@harness-anything/daemon/internal/client/daemon-autostart";
import {
  perUserSocketRoot,
  localUserDaemonEndpoint as __m2_localUserDaemonEndpoint,
  localUserDaemonEndpoint as __m3_localUserDaemonEndpoint,
} from "@harness-anything/daemon/internal/client/local-daemon-target";
import { createRuntimeCallbackRelay } from "@harness-anything/daemon/internal/runtime-callback-relay";
import * as shared from "./daemon-autostart-cli.fixture.ts";
import {
  stop,
  waitForProcessExit,
  cli,
  cliEnv,
  escapeRegExp,
  git,
  localUserDaemonEndpoint,
  processAlive,
  readDaemonLifecycleRecords,
  readDaemonPid,
  realpathSync,
  register,
  run,
  setup,
  assertValidWriteReceipt,
  coded,
  connectSocket,
  currentDaemonProtocolVersion,
  JsonRpcLineClient,
  run as runAutostartCli,
  setup as setupAutostartFixture,
  waitForFileContent,
} from "./daemon-autostart-cli.fixture.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  daemonProcessAlive,
  daemonSocketProbe,
  readDaemonPid as __m2_readDaemonPid,
} from "@harness-anything/daemon/internal/daemon-singleton";
import {
  waitForDurableCondition,
  waitForArrival,
  watchDirectoryArrival,
} from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { requestDaemonJsonRpcAt } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import {
  openDaemonHost,
  createJsonRpcProtocolServer,
  createUnixSocketTransportServer,
  daemonRequestLogPath,
} from "@harness-anything/daemon";
import { startDaemon } from "@harness-anything/daemon/internal/runtime";
import { initIngressRepo } from "../../daemon/test/fixtures/runtime-ingress.ts";
import { registerBootstrappedDaemonRepo, openFencedRepoCell } from "../../daemon/test/repo-settings.fixture.ts";
import { signInPolicyTestUser } from "../../daemon/test/keycloak-policy.fixtures.ts";
import { IdentitySessionPort, signOutAt } from "../../daemon/test/keycloak.fixtures.ts";
import { runDaemonControl } from "../src/daemon/control.ts";
import { readMetricsHistory, runDaemonMetrics } from "../src/daemon/metrics.ts";
import { requestWindowMetrics } from "../src/daemon/metrics-summary.ts";

describe("daemon-autostart-cli", () => {
  const {
    assert,
    assertValidWriteReceipt,
    chmodSync,
    clearDaemonStoppedMarker,
    cli,
    cliDaemonServeLaunch,
    cliEnv,
    createServer,
    existsSync,
    localUserDaemonEndpoint,
    mkdirSync,
    openDaemonLifecycleLog,
    path,
    readDaemonLifecycleRecords,
    readDaemonPid,
    realpathSync,
    register,
    registerDaemonRepo,
    registerSeeded,
    requestDaemonJsonRpcAt,
    run,
    seedLegacyTask,
    seedSettingsEvent,
    setup,
    setupRepository,
    spawn,
    spawnCli,
    spawnSync,
    waitForDaemonDown,
    writeFileSync,
  } = shared;

  test("resident daemon autostart strips worker routing and execution credentials", () => {
    const keys = ["HARNESS_DAEMON_RELAY", "HARNESS_EXECUTION_CREDENTIAL", "HARNESS_EXECUTION_EXPIRES_AT"],
      previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      for (const key of keys) process.env[key] = "worker-only";
      const launch = cliDaemonServeLaunch("/daemon-user", "worker");
      for (const key of keys) assert.equal(launch.env[key], undefined, key);
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  test(
    "daemon status names a build_superseded self-exit and its recovery once the daemon is down",
    { timeout: process.platform === "win32" ? 90_000 : 30_000 },
    async () => {
      const fixture = setup(),
        endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
        runtimeRoot = path.join(fixture.parent, "runtime"),
        runtimeFile = builtRuntime(runtimeRoot, "build-a"),
        buildIdPath = path.join(runtimeRoot, "packages/cli/dist/build-id.txt");
      const child = fork(
        new URL("./daemon-superseded-child.fixture.ts", import.meta.url),
        [fixture.userRoot, runtimeFile, endpoint],
        {
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          env: cliEnv(fixture.root, fixture.userRoot),
        },
      );
      const exited = once(child, "exit");
      let stderr = "";
      child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
      try {
        await Promise.race([
          once(child, "message"),
          exited.then(() => {
            throw new Error(`daemon exited before startup: ${stderr}`);
          }),
        ]);
        writeFileSync(buildIdPath, "build-b\n", "utf8");
        // One reportStaleBuild request lets the daemon observe the drift; with nothing live to drain
        // it self-exits, leaving exactly the state status must speak for: no daemon, no operator stop
        // marker, and a lifecycle log whose final record is the exit.
        await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 2_000, 2_000, undefined, true);
        // Status independently checks OS liveness. A closed in-process host would leave the test's
        // own pid alive, so use a resident child and witness its actual exit before asserting "down".
        assert.deepEqual(await exited, [0, null], stderr);
        assert.equal(
          readDaemonLifecycleRecords(fixture.userRoot, "default").some(
            (record) => record.event === "process_exit" && record.outcome === "build_superseded",
          ),
          true,
        );
        assert.equal(existsSync(daemonStoppedMarkerPath(fixture.userRoot, "default")), false);
        const statusRun = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "daemon", "status"], {
          encoding: "utf8",
          env: cliEnv(fixture.root, fixture.userRoot),
        });
        assert.notEqual(statusRun.status, 0, `${statusRun.stderr}\n${statusRun.stdout}`);
        const receipt = JSON.parse(statusRun.stdout) as { summary?: string; nextAction?: string };
        assert.match(String(receipt.summary), /not running \(exited build_superseded at \d{4}-\d{2}-\d{2}T/u);
        assert.match(String(receipt.nextAction), /autostart/u);
        assert.match(String(receipt.nextAction), /ha daemon start --service/u);
        assert.equal(readDaemonPid(fixture.userRoot, "default"), null, "status must remain read-only");
        // A first init in a clone uses the same autostart path as other ordinary commands.
        register(fixture.root, fixture.userRoot, "autostart");
        const successorPid = readDaemonPid(fixture.userRoot, "default");
        assert.ok(successorPid && successorPid !== child.pid, "init must start a successor without an explicit start");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      }
    },
  );

  function builtRuntime(runtimeRoot: string, buildId: string): string {
    const runtimeFile = path.join(runtimeRoot, "packages/cli/dist/daemon/src/runtime.js"),
      marker = path.join(runtimeRoot, "packages/cli/dist/build-id.txt");
    for (const [file, body] of [
      [runtimeFile, "runtime\n"],
      [marker, `${buildId}\n`],
    ] as const) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body, "utf8");
    }
    return runtimeFile;
  }

  test("task-bound runtime identity cannot autostart the shared daemon", (context) => {
    const fixture = setup(),
      repoId = "clean-autostart",
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
      workerHome = path.join(fixture.parent, "worker", "home"),
      workerEnv = {
        ...cliEnv(fixture.root, fixture.userRoot),
        HOME: workerHome,
        PATH: [path.join(fixture.parent, "worker", "arg0"), process.env.PATH ?? ""].join(path.delimiter),
        CODEX_HOME: path.join(workerHome, ".codex"),
        CLAUDE_CONFIG_DIR: path.join(workerHome, ".claude"),
        ANTHROPIC_API_KEY: "worker-anthropic-secret",
        ANTHROPIC_BASE_URL: "https://anthropic.worker.invalid",
        OPENAI_API_KEY: "worker-openai-secret",
        OPENAI_BASE_URL: "https://openai.worker.invalid",
        CLAUDE_CODE_SESSION_ID: "claude-worker-session",
        CODEX_THREAD_ID: "codex-worker-thread",
        CODEX_SESSION_ID: "codex-worker-session",
        HARNESS_ACTOR: "agent:runtime-session:worker-env",
        HARNESS_DAEMON_ENDPOINT: endpoint,
        HARNESS_DAEMON_ID: "default",
        HARNESS_DAEMON_REPO_ID: repoId,
        HARNESS_TASK_BOUND: "1",
      };

    seedSettingsEvent({ rootDir: fixture.root, repoId });
    registerDaemonRepo({
      canonicalRoot: fixture.root,
      repoId,
      userRoot: fixture.userRoot,
      createConvenienceLinks: false,
    });
    const denied = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "task", "list"], {
      encoding: "utf8",
      env: workerEnv,
    });
    assert.notEqual(denied.status, 0, `${denied.stderr}\n${denied.stdout}`);
    const refusal = JSON.parse(denied.stdout) as { readonly error?: { readonly code?: string } };
    assert.equal(refusal.error?.code, "daemon_start_runtime_forbidden");
    assert.equal(readDaemonPid(fixture.userRoot, "default"), null, "a runtime caller must not claim the daemon slot");

    const explicitStart = spawnSync(
      process.execPath,
      [cli, "--root", fixture.root, "--json", "daemon", "start", "--service"],
      { encoding: "utf8", env: workerEnv },
    );
    assert.notEqual(explicitStart.status, 0);
    assert.equal(
      (JSON.parse(explicitStart.stdout) as { readonly error?: { readonly code?: string } }).error?.code,
      "daemon_start_runtime_forbidden",
    );
    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
    const available = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "task", "list"], {
      encoding: "utf8",
      env: workerEnv,
    });
    assert.equal(available.status, 0, `${available.stderr}\n${available.stdout}`);
    assert.equal((JSON.parse(available.stdout) as { readonly outcome?: string }).outcome, "applied");
    context.diagnostic(`task-bound refusal=${refusal.error?.code}; existing daemon request=applied`);
  });

  test(
    "repo-admin backup routes through the injected runtime callback relay",
    { skip: process.platform === "win32" ? "runtime callback relay uses POSIX Unix sockets" : false },
    async () => {
      const previousTemp = process.env.TMPDIR;
      process.env.TMPDIR = "/tmp";
      const fixture = setup(),
        repoId = "relay-admin",
        dispatchId = `dispatch_${randomBytes(12).toString("hex")}`,
        canonicalRoot = realpathSync.native(fixture.root),
        endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
        relayPath = path.join(perUserSocketRoot(), `r-${dispatchId.slice("dispatch_".length)}.sock`),
        workerHome = path.join(fixture.parent, "worker", "home"),
        backupDir = path.join(fixture.root, "tmp", "relay-backup"),
        {
          HARNESS_DAEMON_USER_ROOT: _stripped,
          HARNESS_DAEMON_RELAY: _relay,
          ...workerEnv
        } = cliEnv(fixture.root, fixture.userRoot);
      seedSettingsEvent({ rootDir: fixture.root, repoId });
      registerDaemonRepo({
        canonicalRoot: fixture.root,
        repoId,
        userRoot: fixture.userRoot,
        createConvenienceLinks: false,
      });
      assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
      mkdirSync(workerHome, { recursive: true });
      const relay = createRuntimeCallbackRelay({
        dispatchId,
        route: { userRoot: fixture.userRoot, daemonId: "default", endpoint },
        relayPath,
      });
      await relay.start();
      try {
        const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [cli, "--root", fixture.root, "--json", "backup", backupDir], {
            env: {
              ...workerEnv,
              HOME: workerHome,
              HARNESS_ACTOR: "agent:runtime-session:relay-admin",
              HARNESS_TASK_BOUND: "1",
              HARNESS_DAEMON_ENDPOINT: relayPath,
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_CANONICAL_ROOT: canonicalRoot,
              HARNESS_DAEMON_REPO_ID: repoId,
              HARNESS_DAEMON_ID: "default",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "",
            stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk) => {
            stdout += chunk;
          });
          child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        });
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
        const receipt = JSON.parse(result.stdout) as { readonly ok?: boolean };
        assert.equal(receipt.ok, true);
        assert.equal(existsSync(path.join(backupDir, "manifest.json")), true);
      } finally {
        await relay.stop();
        if (previousTemp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTemp;
      }
    },
  );

  test(
    "repo-admin backup waits through transient repo_warming over the runtime callback relay",
    { skip: process.platform === "win32" ? "runtime callback relay uses POSIX Unix sockets" : false },
    async () => {
      const previousTemp = process.env.TMPDIR;
      process.env.TMPDIR = "/tmp";
      const fixture = setup(false),
        repoId = "relay-warming",
        dispatchId = `dispatch_${randomBytes(12).toString("hex")}`,
        canonicalRoot = realpathSync.native(fixture.root),
        endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
        relayPath = path.join(perUserSocketRoot(), `r-${dispatchId.slice("dispatch_".length)}.sock`),
        workerHome = path.join(fixture.parent, "worker", "home"),
        backupDir = path.join(fixture.root, "tmp", "relay-warming-backup"),
        {
          HARNESS_DAEMON_USER_ROOT: _stripped,
          HARNESS_DAEMON_RELAY: _relay,
          ...workerEnv
        } = cliEnv(fixture.root, fixture.userRoot);
      mkdirSync(workerHome, { recursive: true });
      let requests = 0,
        helloRequests = 0;
      const server = createServer((socket) => {
        let buffered = "";
        socket.on("data", (chunk) => {
          buffered += String(chunk);
          for (;;) {
            const newline = buffered.indexOf("\n");
            if (newline < 0) break;
            const line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            const request = JSON.parse(line) as { id: number; method: string };
            if (request.method === "protocol.hello") helloRequests += 1;
            else {
              assert.equal(request.method, "daemon.repo.backup");
              requests += 1;
            }
            const result =
              request.method === "protocol.hello"
                ? fixtureDaemonHello()
                : requests >= 3
                  ? {
                      ok: true,
                      schema: "ledger-backup-receipt/v1",
                      exitCode: 0,
                      backupDir,
                    }
                  : {
                      schema: "command-receipt/v2",
                      ok: false,
                      command: "daemon.repo.backup",
                      outcome: "op_rejected",
                      opId: "N/A",
                      origin: "daemon",
                      code: "repo_warming",
                      evidence: "rejection:repo_warming",
                      rejectionExplanation: `Repository ${repoId} is still warming; waiting for recovering to complete.`,
                      error: { code: "repo_warming" },
                    };
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
          }
        });
      });
      let relay: ReturnType<typeof createRuntimeCallbackRelay> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(endpoint, resolve);
        });
        relay = createRuntimeCallbackRelay({
          dispatchId,
          route: { userRoot: fixture.userRoot, daemonId: "default", endpoint },
          relayPath,
        });
        await relay.start();
        const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [cli, "--root", fixture.root, "--json", "backup", backupDir], {
            env: {
              ...workerEnv,
              HOME: workerHome,
              HARNESS_ACTOR: "agent:runtime-session:relay-warming",
              HARNESS_TASK_BOUND: "1",
              HARNESS_DAEMON_ENDPOINT: relayPath,
              HARNESS_DAEMON_RELAY: "1",
              HARNESS_CANONICAL_ROOT: canonicalRoot,
              HARNESS_DAEMON_REPO_ID: repoId,
              HARNESS_DAEMON_ID: "default",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "",
            stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk) => {
            stdout += chunk;
          });
          child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        });
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
        const receipt = JSON.parse(result.stdout) as { readonly ok?: boolean; readonly schema?: string };
        assert.equal(receipt.ok, true);
        assert.equal(receipt.schema, "ledger-backup-receipt/v1");
        assert.equal(requests, 3, "repo-admin backup must poll twice after the initial repo_warming receipt");
        assert.equal(helloRequests, 2, "the warming polls must share one JSON-RPC connection");
      } finally {
        await relay?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previousTemp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTemp;
      }
    },
  );

  test("repo-admin backup rejects an injected relay endpoint outside the sealed canonical root", () => {
    const fixture = setup(),
      repoId = "relay-conflict",
      canonicalRoot = realpathSync.native(fixture.root),
      foreignRelay = path.join(fixture.parent, "foreign", ".harness", "r-0123456789abcdef01234567.sock"),
      workerHome = path.join(fixture.parent, "worker", "home"),
      { HARNESS_DAEMON_USER_ROOT: _stripped, ...workerEnv } = cliEnv(fixture.root, fixture.userRoot);
    seedSettingsEvent({ rootDir: fixture.root, repoId });
    registerDaemonRepo({
      canonicalRoot: fixture.root,
      repoId,
      userRoot: fixture.userRoot,
      createConvenienceLinks: false,
    });
    mkdirSync(workerHome, { recursive: true });
    const result = spawnSync(
      process.execPath,
      [cli, "--root", fixture.root, "--json", "backup", path.join(fixture.root, "tmp", "relay-backup")],
      {
        encoding: "utf8",
        env: {
          ...workerEnv,
          HOME: workerHome,
          HARNESS_ACTOR: "agent:runtime-session:relay-conflict",
          HARNESS_TASK_BOUND: "1",
          HARNESS_DAEMON_ENDPOINT: foreignRelay,
          HARNESS_DAEMON_RELAY: "1",
          HARNESS_CANONICAL_ROOT: canonicalRoot,
          HARNESS_DAEMON_REPO_ID: repoId,
          HARNESS_DAEMON_ID: "default",
        },
      },
    );
    assert.notEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const receipt = JSON.parse(result.stdout) as { readonly error?: { readonly code?: string } };
    assert.equal(receipt.error?.code, "daemon_target_conflict");
  });

  test("repo bootstrap reaches an injected daemon endpoint across an isolated runtime temp directory", () => {
    const previousTemp = process.env.TMPDIR;
    process.env.TMPDIR = "/tmp";
    const fixture = setup(),
      bootstrapRoot = setupRepository(fixture.parent, "bootstrap-repo"),
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default"),
      runtimeTemp = path.join(fixture.parent, "runtime", "isolated", "tmp");
    try {
      mkdirSync(runtimeTemp, { recursive: true });
      assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
      const result = spawnSync(
        process.execPath,
        [
          cli,
          "--root",
          bootstrapRoot,
          "--json",
          "init",
          "--repo-id",
          "runtime-bootstrap",
          "--person-id",
          "owner",
          "--display-name",
          "Owner",
        ],
        {
          encoding: "utf8",
          env: {
            ...cliEnv(bootstrapRoot, fixture.userRoot),
            HARNESS_DAEMON_ENDPOINT: endpoint,
            TMPDIR: runtimeTemp,
          },
        },
      );
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      const receipt = JSON.parse(result.stdout) as { readonly ok?: boolean; readonly repoId?: string };
      assert.equal(receipt.ok, true);
      assert.equal(receipt.repoId, "runtime-bootstrap");
    } finally {
      if (previousTemp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTemp;
    }
  });

  test("receipt show diagnoses a missing daemon without starting one", () => {
    const fixture = setup();

    seedSettingsEvent({ rootDir: fixture.root, repoId: "diagnostic" });
    registerDaemonRepo({
      canonicalRoot: fixture.root,
      repoId: "diagnostic",
      userRoot: fixture.userRoot,
      createConvenienceLinks: false,
    });
    const result = spawnSync(
      process.execPath,
      [cli, "--root", fixture.root, "--json", "receipt", "show", "op-missing"],
      {
        encoding: "utf8",
        env: cliEnv(fixture.root, fixture.userRoot),
      },
    );
    assert.notEqual(result.status, 0);
    const receipt = JSON.parse(result.stdout) as { error: { code: string } };
    assert.equal(receipt.error.code, "daemon_unavailable");
    assert.equal(readDaemonPid(fixture.userRoot, "default"), null, "a diagnostic read must not autostart the daemon");
  });

  test("receipt show waits for independent SQLite, projection, Git, and worktree facets", () => {
    const fixture = setup(),
      repoId = "receipt-wait";

    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
    assert.equal(
      run(fixture.root, fixture.userRoot, [
        "init",
        "--repo-id",
        repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]).ok,
      true,
    );
    const accepted = run(fixture.root, fixture.userRoot, [
      "task",
      "create",
      "--id",
      "task-receipt-wait",
      "--admin",
      "--title",
      "Receipt wait",
    ]);
    assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));
    assertValidWriteReceipt(accepted);

    const settled = run(fixture.root, fixture.userRoot, [
      "receipt",
      "show",
      String(accepted.opId),
      "--wait",
      "accepted_durable,projection_visible,git_verified,worktree_visible",
      "--timeout-ms",
      "5000",
    ]);
    assert.equal(settled.status, "accepted_durable", JSON.stringify(settled));
    assert.deepEqual(settled.wait, { state: "satisfied", unsatisfied: [] });
    assert.equal((settled.git as { readonly state?: unknown }).state, "verified");
    assert.equal((settled.worktree as { readonly state?: unknown }).state, "verified");

    for (const args of [
      ["receipt", "show", String(accepted.opId), "--wait", "git_visible"],
      ["receipt", "show", String(accepted.opId), "--timeout-ms", "60001"],
    ] as const) {
      const rejected = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", ...args], {
        encoding: "utf8",
        env: cliEnv(fixture.root, fixture.userRoot),
      });
      assert.notEqual(rejected.status, 0);
      const body = JSON.parse(rejected.stdout) as {
        readonly code?: string;
        readonly error?: { readonly code?: string };
      };
      assert.ok(
        body.code === "unsupported_wait_condition" ||
          body.code === "invalid_field" ||
          body.error?.code === "unsupported_wait_condition" ||
          body.error?.code === "invalid_field",
        rejected.stdout,
      );
    }
  });

  test("CLI reports lifecycle attach progress and waits through a slow warming repository", async () => {
    const fixture = setup(),
      repoId = "slow-warming",
      socketPath = localUserDaemonEndpoint(fixture.userRoot, "default"),
      lifecycle = openDaemonLifecycleLog({ userRoot: fixture.userRoot, daemonId: "default" });
    seedSettingsEvent({ rootDir: fixture.root, repoId });
    registerDaemonRepo({
      canonicalRoot: fixture.root,
      repoId,
      userRoot: fixture.userRoot,
      createConvenienceLinks: false,
    });
    lifecycle.record({ event: "process_start", endpoint: socketPath });
    lifecycle.record({ event: "socket_bound", endpoint: socketPath });
    lifecycle.record({ event: "repo_attach_started", repoId, attachIndex: 2, attachTotal: 5 });
    let requests = 0,
      helloRequests = 0;
    const server = createServer((socket) => {
      let buffered = "";
      socket.on("data", (chunk) => {
        buffered += String(chunk);
        for (;;) {
          const newline = buffered.indexOf("\n");
          if (newline < 0) break;
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          const request = JSON.parse(line) as { id: number; method: string };
          if (request.method === "protocol.hello") helloRequests += 1;
          else requests += 1;
          if (requests === 3)
            lifecycle.record({
              event: "repo_attach_completed",
              repoId,
              attachIndex: 2,
              attachTotal: 5,
              durationMs: 1_000,
            });
          const result =
            request.method === "protocol.hello"
              ? fixtureDaemonHello()
              : requests >= 3
                ? {
                    schema: "command-receipt/v2",
                    ok: true,
                    command: "task-list",
                    outcome: "applied",
                    summary: "task list: 0",
                  }
                : {
                    schema: "command-receipt/v2",
                    ok: false,
                    command: "task-list",
                    outcome: "op_rejected",
                    code: "repo_warming",
                    nextAction: "wait for attach",
                  };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
        }
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      const result = await spawnCli(fixture.root, fixture.userRoot, ["task", "list"]);
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      assert.equal((JSON.parse(result.stdout) as { outcome: string }).outcome, "applied");
      assert.equal(requests, 3, "the original command must poll twice after the warming receipt");
      assert.equal(helloRequests, 2, "the warming polls must share one JSON-RPC connection");
      assert.match(result.stderr, /daemon is starting; waited \d+s \(repo 2\/5: slow-warming\)/u);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("dry-run contract migration prints each manual task once", async () => {
    const fixture = setup(),
      repoId = "contract-receipt",
      taskId = "task_legacy_l1";

    await seedLegacyTask(fixture.root, fixture.userRoot, repoId, taskId);
    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
    registerSeeded(fixture.root, fixture.userRoot, repoId);
    const result = spawnSync(
      process.execPath,
      [cli, "--root", fixture.root, "task", "contract", "migrate", "--dry-run", "--task", taskId],
      { encoding: "utf8", env: cliEnv(fixture.root, fixture.userRoot) },
    );
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.equal((result.stdout.match(new RegExp(taskId, "gu")) ?? []).length, 1, result.stdout);
    const receipt = run(fixture.root, fixture.userRoot, ["task", "contract", "migrate", "--dry-run", "--task", taskId]);
    const evidence = JSON.parse(String(receipt.evidence)) as {
      report: readonly { taskId: string; status: string; reason: string }[];
      manual: readonly { taskId: string; status: string; reason: string }[];
    };
    assert.deepEqual(evidence.manual, [evidence.report[0]], "JSON keeps the manual subset for machine consumers");
  });

  test(
    "autostart fails fast when its single-flight lock cannot be created",
    {
      skip:
        process.platform === "win32" || process.getuid?.() === 0
          ? "requires POSIX non-root permission semantics"
          : false,
    },
    () => {
      const fixture = setup();
      try {
        assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
        register(fixture.root, fixture.userRoot, "autostart-fail");
        assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "stop"]).ok, true);
        waitForDaemonDown(fixture.userRoot);
        clearDaemonStoppedMarker(fixture.userRoot, "default");
        // The lock is the first mutating step. A read-only user root must fail there
        // with the permission cause instead of spawning or waiting for a bind timeout.
        chmodSync(fixture.userRoot, 0o555);
        const result = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "task", "list"], {
          encoding: "utf8",
          env: cliEnv(fixture.root, fixture.userRoot),
        });
        assert.notEqual(result.status, 0);
        const receipt = JSON.parse(result.stdout) as { ok: boolean; error: { code: string } };
        assert.equal(receipt.ok, false);
        assert.equal(receipt.error.code, "daemon_spawn_permission");
        assert.equal(
          readDaemonPid(fixture.userRoot, "default"),
          null,
          "no daemon may claim to be resident after failed starts",
        );
      } finally {
        chmodSync(fixture.userRoot, 0o755);
      }
    },
  );
});

describe("daemon-autostart-cleanup", () => {
  const childTestTimeoutMs = process.platform === "win32" ? 90_000 : 30_000;
  const cleanupExitTimeoutMs = process.platform === "win32" ? 10_000 : 2_000;

  test("autostart fixture stops its daemon even when the owning test throws", async () => {
    const parent = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-autostart-cleanup-")),
      witness = path.join(parent, "witness.json"),
      childTest = path.join(parent, "failure.test.mjs"),
      fixtureModule = new URL("./daemon-autostart-cli.fixture.ts", import.meta.url).href;
    let fixture: { parent: string; root: string; userRoot: string; pid: number } | undefined;
    try {
      writeFileSync(
        childTest,
        `import test from "node:test";
  import { writeFileSync } from "node:fs";
  import { setup, run, readDaemonPid } from ${JSON.stringify(fixtureModule)};
  test("intentional failure after daemon launch", () => {
    const fixture = setup();
    run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]);
    writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ ...fixture, pid: readDaemonPid(fixture.userRoot, "default") }));
    throw new Error("intentional fixture-owner failure");
  });
  `,
      );
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, ["--test", childTest], {
        encoding: "utf8",
        env,
        timeout: childTestTimeoutMs,
      });
      assert.equal(existsSync(witness), true, `${child.stderr}\n${child.stdout}`);
      fixture = JSON.parse(readFileSync(witness, "utf8"));
      assert.ok(fixture);
      assert.equal(child.status, 1, `${child.stderr}\n${child.stdout}`);
      assert.match(child.stdout, /intentional fixture-owner failure/u);
      assert.equal(daemonProcessAlive(fixture.pid), false, `fixture daemon ${fixture.pid} outlived its failed test`);
      assert.equal(existsSync(fixture.parent), false, "fixture removal must follow daemon exit");
    } finally {
      if (fixture) {
        stop(fixture.root, fixture.userRoot);
        await waitForProcessExit(fixture.pid, cleanupExitTimeoutMs);
        removeTempRepository(fixture.parent);
      }
      removeTempRepository(parent);
    }
  });

  // The runner's preload names the owner for test files it starts; a test file started directly with
  // `node --test <path>` gets no preload, and its detached daemon then outlived the file. The launch
  // seam names the test file process, so the same kill still ends the daemon. This arm carries no
  // preload on purpose: it is the leak that was reported, reproduced.
  test("a daemon started by a directly-run test file exits when that file is killed", async () => {
    const parent = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-autostart-direct-owner-")),
      witness = path.join(parent, "witness.json"),
      childTest = path.join(parent, "direct-owner-killed.test.mjs"),
      fixtureModule = new URL("./daemon-autostart-cli.fixture.ts", import.meta.url).href;
    let fixture: { parent: string; root: string; userRoot: string; pid: number } | undefined;
    try {
      writeFileSync(
        childTest,
        `import test from "node:test";
  import { writeFileSync } from "node:fs";
  import { setup, run, readDaemonPid } from ${JSON.stringify(fixtureModule)};
  test("directly-run test file owns the daemon it starts", () => {
    const fixture = setup();
    run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]);
    writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ ...fixture, pid: readDaemonPid(fixture.userRoot, "default") }));
    process.kill(process.pid, "SIGKILL");
  });
  `,
      );
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      delete env.HARNESS_DAEMON_OWNER_PID;
      const child = spawnSync(process.execPath, ["--test", childTest], {
        encoding: "utf8",
        env,
        timeout: childTestTimeoutMs,
      });
      assert.equal(existsSync(witness), true, `${child.stderr}\n${child.stdout}`);
      fixture = JSON.parse(readFileSync(witness, "utf8"));
      assert.ok(fixture);
      assert.equal(child.status, 1, `${child.stderr}\n${child.stdout}`);
      await waitForProcessExit(fixture.pid, 10_000);
      assert.equal(
        daemonProcessAlive(fixture.pid),
        false,
        `daemon ${fixture.pid} outlived the directly-run test file that started it`,
      );
    } finally {
      if (fixture) {
        stop(fixture.root, fixture.userRoot);
        await waitForProcessExit(fixture.pid, cleanupExitTimeoutMs);
        removeTempRepository(fixture.parent);
      }
      removeTempRepository(parent);
    }
  });

  // The owner is named by the preload the test runner gives every test child, not by this fixture:
  // a test file that knows nothing about daemon ownership is covered the same way.
  test("daemon exits when its fixture owner is killed", async () => {
    const parent = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-autostart-owner-liveness-")),
      witness = path.join(parent, "witness.json"),
      childTest = path.join(parent, "owner-killed.test.mjs"),
      fixtureModule = new URL("./daemon-autostart-cli.fixture.ts", import.meta.url).href,
      ownerPreload = new URL("../../../tools/node-test-daemon-owner.mjs", import.meta.url).href;
    let fixture: { parent: string; root: string; userRoot: string; pid: number } | undefined;
    try {
      writeFileSync(
        childTest,
        `import test from "node:test";
  import { writeFileSync } from "node:fs";
  import { setup, run, readDaemonPid } from ${JSON.stringify(fixtureModule)};
  test("daemon owner", () => {
    const fixture = setup();
    run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]);
    writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ ...fixture, pid: readDaemonPid(fixture.userRoot, "default") }));
    process.kill(process.pid, "SIGKILL");
  });
  `,
      );
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, [`--import=${ownerPreload}`, "--test", childTest], {
        encoding: "utf8",
        env,
        timeout: childTestTimeoutMs,
      });
      assert.equal(existsSync(witness), true, `${child.stderr}\n${child.stdout}`);
      fixture = JSON.parse(readFileSync(witness, "utf8"));
      assert.ok(fixture);
      assert.equal(child.status, 1, `${child.stderr}\n${child.stdout}`);
      // The stop is requested within one liveness tick; the process then waits for the installation
      // probes its startup spawned, which on a loaded machine outlast the default two seconds.
      await waitForProcessExit(fixture.pid, 10_000);
      assert.equal(daemonProcessAlive(fixture.pid), false, `fixture daemon ${fixture.pid} outlived its killed owner`);
    } finally {
      if (fixture) {
        stop(fixture.root, fixture.userRoot);
        await waitForProcessExit(fixture.pid, cleanupExitTimeoutMs);
        removeTempRepository(fixture.parent);
      }
      removeTempRepository(parent);
    }
  });

  test("stopping a cold daemon leaves the user root untouched", () => {
    const fixture = setup(false);

    const stopped = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "daemon", "stop"], {
      encoding: "utf8",
      env: cliEnv(fixture.root, fixture.userRoot),
    });
    assert.notEqual(stopped.status, 0, `${stopped.stderr}\n${stopped.stdout}`);
    const receipt = JSON.parse(stopped.stdout) as { error?: { code?: string } };
    assert.equal(receipt.error?.code, "daemon_unavailable");
    assert.equal(existsSync(fixture.userRoot), false, "a cold stop must not create daemon state");
  });

  const operatorStopAutostartTest = async (context: TestContext) => {
    const fixture = setup();

    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
    register(fixture.root, fixture.userRoot, "autostart");
    const status = run(fixture.root, fixture.userRoot, ["daemon", "status"]);
    assert.equal(status.entry, "dist");
    const buildCommit = (status.build as { readonly commit?: unknown }).commit;
    const gitCommitResult = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: path.resolve("."),
      encoding: "utf8",
    });
    const expectedBuildCommit = gitCommitResult.status === 0 ? gitCommitResult.stdout.trim() : null;
    if (expectedBuildCommit !== null) {
      assert.match(expectedBuildCommit, /^[0-9a-f]{40}$/u);
      assert.equal(buildCommit, expectedBuildCommit);
      assert.match(String(status.summary), /entry=dist commit=[0-9a-f]{40}/u);
    } else assert.equal(buildCommit, null, "an isolated source archive has no Git identity to report");
    assert.deepEqual(status.target, {
      endpoint: localUserDaemonEndpoint(fixture.userRoot, "default"),
      daemonId: "default",
      userRoot: fixture.userRoot,
      repoId: "autostart",
      canonicalRoot: realpathSync.native(fixture.root),
    });
    for (const value of Object.values(status.target as Record<string, unknown>))
      assert.match(String(status.summary), new RegExp(escapeRegExp(String(value)), "u"));
    assert.equal(
      run(fixture.root, fixture.userRoot, ["task", "create", "--id", "task-autostart", "--admin", "--title", "Auto"])
        .outcome,
      "applied",
    );
    const previousPid = readDaemonPid(fixture.userRoot, "default");
    assert.ok(previousPid);
    // The autostart seam probes first: a live daemon is reused, never respawned.
    assert.equal(run(fixture.root, fixture.userRoot, ["task", "list"]).outcome, "applied");
    assert.equal(
      readDaemonPid(fixture.userRoot, "default"),
      previousPid,
      "a reachable daemon must not be replaced by a second spawn",
    );
    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "stop"]).ok, true);
    assert.equal(readDaemonPid(fixture.userRoot, "default"), null);
    await waitForDurableCondition(() => !processAlive(previousPid));
    assert.equal(
      existsSync(localUserDaemonEndpoint(fixture.userRoot, "default")),
      false,
      "stop receipt settles only after pid and socket are gone",
    );
    const lifecycle = readDaemonLifecycleRecords(fixture.userRoot, "default");
    const processStart = lifecycle.find((record) => record.event === "process_start");
    assert.equal(processStart?.entry, "dist");
    assert.equal(processStart?.commit, expectedBuildCommit);
    assert.equal(
      lifecycle.some((record) => record.event === "socket_bound"),
      true,
    );
    assert.equal(
      lifecycle.some((record) => record.event === "process_exit" && record.outcome === "stop_requested"),
      true,
    );
    const stoppedStatusRun = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "daemon", "status"], {
      encoding: "utf8",
      env: cliEnv(fixture.root, fixture.userRoot),
    });
    // Unavailable answers exit non-zero: the first-run lane polls this exit code to see the daemon gone.
    assert.notEqual(stoppedStatusRun.status, 0, `${stoppedStatusRun.stderr}\n${stoppedStatusRun.stdout}`);
    const stoppedStatus = JSON.parse(stoppedStatusRun.stdout) as Record<string, unknown>;
    assert.match(String(stoppedStatus.summary), /not running \(stopped by operator at \d{4}-\d{2}-\d{2}T/u);
    const worktree = path.join(fixture.root, ".worktrees", "task-list-feature");
    git(fixture.root, "worktree", "add", "--quiet", "--detach", worktree);
    const refused = spawnSync(process.execPath, [cli, "--root", worktree, "--json", "task", "list"], {
      encoding: "utf8",
      env: cliEnv(worktree, fixture.userRoot),
    });
    assert.notEqual(refused.status, 0, `${refused.stderr}\n${refused.stdout}`);
    const refusal = JSON.parse(refused.stdout) as { error?: { code?: string } };
    assert.equal(refusal.error?.code, "daemon_stopped_by_operator");
    assert.equal(readDaemonPid(fixture.userRoot, "default"), null, "the refused worktree must not claim the daemon");

    const blocked = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "task", "list"], {
      encoding: "utf8",
      env: cliEnv(fixture.root, fixture.userRoot),
    });
    assert.notEqual(blocked.status, 0, `${blocked.stderr}\n${blocked.stdout}`);
    const blockedReceipt = JSON.parse(blocked.stdout) as {
      error?: { code?: string };
      diagnostic?: { expectation?: string };
    };
    assert.equal(blockedReceipt.error?.code, "daemon_stopped_by_operator");
    assert.match(String(blockedReceipt.diagnostic?.expectation), /ha daemon start --service/u);
    assert.equal(readDaemonPid(fixture.userRoot, "default"), null, "operator stop must suppress autostart");

    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "start", "--service"]).ok, true);
    const result = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", "task", "list"], {
      encoding: "utf8",
      env: cliEnv(fixture.root, fixture.userRoot),
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const receipt = JSON.parse(result.stdout) as { ok: boolean; outcome?: string };
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.equal(receipt.outcome, "applied");
    const restartedPid = readDaemonPid(fixture.userRoot, "default");
    assert.ok(restartedPid, "explicit start must leave a resident daemon pid file");
    assert.notEqual(restartedPid, previousPid);
    const connected = spawnSync(process.execPath, [cli, "--root", worktree, "--json", "task", "list"], {
      encoding: "utf8",
      env: cliEnv(worktree, fixture.userRoot),
    });
    assert.equal(connected.status, 0, `${connected.stderr}\n${connected.stdout}`);
    assert.equal(
      readDaemonPid(fixture.userRoot, "default"),
      restartedPid,
      "the worktree must reuse the resident daemon",
    );
    context.diagnostic(
      `stop refusal=${blockedReceipt.error?.code}; explicit-start pid=${restartedPid}; worktree existing-daemon task-list=ok`,
    );
    const restartedLifecycle = readDaemonLifecycleRecords(fixture.userRoot, "default"),
      generationStart = restartedLifecycle.findLastIndex((record) => record.event === "process_start"),
      bound = restartedLifecycle.findIndex(
        (record, index) => index > generationStart && record.event === "socket_bound",
      ),
      attach = restartedLifecycle.findIndex(
        (record, index) => index > generationStart && record.event === "repo_attach_started",
      );
    assert.ok(
      generationStart >= 0 && bound > generationStart && attach > bound,
      "the resident socket must bind before the cold registry starts attaching",
    );
    process.kill(restartedPid, "SIGKILL");
    await waitForProcessExit(restartedPid);
    const recovered = run(fixture.root, fixture.userRoot, ["task", "list"]);
    assert.equal(recovered.outcome, "applied");
    const recoveredPid = readDaemonPid(fixture.userRoot, "default");
    assert.ok(recoveredPid, "process death without daemon stop must remain autostartable");
    assert.notEqual(recoveredPid, restartedPid);
    context.diagnostic(`SIGKILL negative control autostart pid=${recoveredPid}`);
    assert.equal(run(fixture.root, fixture.userRoot, ["daemon", "stop"]).ok, true);
  };
  test(
    "operator stop blocks autostart until explicit start while process death remains recoverable",
    { timeout: 60_000 },
    operatorStopAutostartTest,
  );
});

describe("daemon-superseded-force", () => {
  const localUserDaemonEndpoint = __m2_localUserDaemonEndpoint;
  const readDaemonPid = __m2_readDaemonPid;

  function killGroup(pid: number): void {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  test(
    "force stop can find a superseded daemon after its socket is released without killing the runtime",
    { skip: process.platform === "win32" ? "requires POSIX detached process-group semantics" : false, timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-superseded-force-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        runtimeFile = path.join(parent, "runtime/dist/daemon/src/runtime.js"),
        marker = path.join(parent, "runtime/dist/build-id.txt"),
        providerReady = path.join(parent, "provider-ready"),
        daemonId = "superseded-pid-holder";
      const waitFor = (predicate: () => boolean, _message?: string): Promise<void> =>
        waitForArrival(() => (predicate() ? true : null), watchDirectoryArrival(parent));
      mkdirSync(path.dirname(runtimeFile), { recursive: true });
      mkdirSync(rootDir, { recursive: true });
      writeFileSync(runtimeFile, "// fixture\n");
      writeFileSync(marker, "build-a\n");
      const child = fork(
        new URL("../../daemon/test/fixtures/superseded-pid-holder.fixture.ts", import.meta.url),
        [userRoot, rootDir, runtimeFile, providerReady],
        { stdio: ["ignore", "ignore", "pipe", "ipc"] },
      );
      const exited = once(child, "exit");
      let workerPid = 0;
      try {
        const [ready] = (await once(child, "message")) as [{ ready: boolean; workerPid: number }];
        assert.equal(ready.ready, true);
        workerPid = ready.workerPid;
        await waitFor(() => existsSync(providerReady), "runtime provider did not start");
        const released = once(child, "message");
        writeFileSync(marker, "build-b\n");
        await requestDaemonJsonRpcAt(
          localUserDaemonEndpoint(userRoot, daemonId),
          "daemon.status",
          {},
          2000,
          2000,
          undefined,
          true,
        );
        assert.equal((await released)[0], "released");
        assert.equal(await daemonSocketProbe(localUserDaemonEndpoint(userRoot, daemonId)), false);
        assert.doesNotThrow(() => process.kill(child.pid!, 0), "the outgoing daemon must still be alive");
        assert.equal(readDaemonPid(userRoot, daemonId), child.pid, "the live outgoing process remains discoverable");
        const env = { ...process.env };
        delete env.HARNESS_ACTOR;
        delete env.HARNESS_EXECUTION_CREDENTIAL;
        const cli = spawn(
          process.execPath,
          [
            path.resolve("packages/cli/src/index.ts"),
            "daemon",
            "stop",
            "--force",
            "--json",
            "--user-root",
            userRoot,
            "--daemon-id",
            daemonId,
          ],
          { env },
        );
        let stdout = "";
        cli.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        const [code] = await once(cli, "close");
        assert.equal(code, 0, stdout);
        assert.equal(JSON.parse(stdout).forced, true);
        await exited;
        assert.doesNotThrow(() => process.kill(workerPid, 0), "runtime must survive daemon force stop");
      } finally {
        child.kill("SIGKILL");
        if (workerPid) killGroup(workerPid);
        await exited;
        removeTempRepository(parent);
      }
    },
  );

  const blockedVerticalScriptTest = async (context: TestContext) => {
    const fixture = setupAutostartFixture(),
      repoId = "vertical-wedge",
      taskId = "task-vertical-wedge",
      blocker = path.join(fixture.parent, "vertical-script.block"),
      started = `${blocker}.started`,
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default");
    let client: JsonRpcLineClient | undefined,
      readClient: JsonRpcLineClient | undefined,
      queuedClient: JsonRpcLineClient | undefined,
      scriptRequest: Promise<Record<string, unknown>> | undefined,
      queuedWrite: Promise<Record<string, unknown>> | undefined;
    try {
      writeFileSync(blocker, "blocked\n", "utf8");
      const launched = spawnSync(
        process.execPath,
        [cli, "--root", fixture.root, "--json", "daemon", "start", "--service"],
        {
          encoding: "utf8",
          env: { ...cliEnv(fixture.root, fixture.userRoot), HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE: blocker },
        },
      );
      assert.equal(
        launched.status,
        0,
        `${launched.stderr}\n${launched.stdout}\n${existsSync(path.join(fixture.userRoot, "logs", "daemon-default.log")) ? readFileSync(path.join(fixture.userRoot, "logs", "daemon-default.log"), "utf8") : "daemon log missing"}`,
      );
      register(fixture.root, fixture.userRoot, repoId);
      assert.equal(
        runAutostartCli(fixture.root, fixture.userRoot, [
          "task",
          "create",
          "--id",
          taskId,
          "--admin",
          "--title",
          "Vertical Wedge",
        ]).outcome,
        "applied",
      );

      const socket = await connectSocket(endpoint, 2_000);
      client = new JsonRpcLineClient(socket, socket);
      await client.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      scriptRequest = client.request("repo.script.run", {
        repo: { repoId },
        payload: { scriptId: "vertical:software-coding:repository-audit", taskId, inputs: {}, dryRun: true },
      }) as Promise<Record<string, unknown>>;
      const launch = await Promise.race([
        waitForFileContent(started).then(() => ({ state: "started" as const })),
        scriptRequest.then((receipt) => ({ state: "settled" as const, receipt })),
      ]);
      assert.equal(launch.state, "started", JSON.stringify(launch));

      const probeStarted = performance.now();
      let handshake: Record<string, unknown>;
      try {
        const response = await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 2_000, 250);
        handshake = { ok: true, elapsedMs: Math.round(performance.now() - probeStarted), daemonPid: response.pid };
      } catch (error) {
        handshake = {
          ok: false,
          elapsedMs: Math.round(performance.now() - probeStarted),
          code: coded(error),
          message: error instanceof Error ? error.message : String(error),
        };
      }
      context.diagnostic(`blocked vertical script handshake probe: ${JSON.stringify(handshake)}`);
      assert.equal(handshake.ok, true, JSON.stringify(handshake));

      const readSocket = await connectSocket(endpoint, 2_000);
      readClient = new JsonRpcLineClient(readSocket, readSocket);
      await readClient.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      const readStarted = performance.now(),
        readRequest = readClient.request("repo.tasks.list", { repo: { repoId }, payload: {} });
      const readWhileBlocked = { state: "settled" as const, receipt: await readRequest };
      const snapshotTaskIds = Array.isArray(readWhileBlocked.receipt?.rows)
          ? readWhileBlocked.receipt.rows.map((row) => String((row as Record<string, unknown>).taskId))
          : null,
        snapshotWhileBlocked = {
          state: readWhileBlocked.state,
          elapsedMs: Math.round(performance.now() - readStarted),
          readStatus: readWhileBlocked.receipt?.status,
          taskIds: snapshotTaskIds,
        };
      context.diagnostic(`same-repo snapshot probe while script blocked: ${JSON.stringify(snapshotWhileBlocked)}`);
      assert.deepEqual(
        { state: readWhileBlocked.state, readStatus: readWhileBlocked.receipt?.status },
        { state: "settled", readStatus: "ready" },
        JSON.stringify(snapshotWhileBlocked),
      );
      assert.deepEqual(snapshotTaskIds, [taskId], "the concurrent read must return the committed pre-write snapshot");

      const queuedSocket = await connectSocket(endpoint, 2_000);
      queuedClient = new JsonRpcLineClient(queuedSocket, queuedSocket);
      await queuedClient.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      queuedWrite = queuedClient.request("repo.task.create", {
        repo: { repoId },
        payload: { taskId: "task-queued-write", title: "Queued Write" },
      }) as Promise<Record<string, unknown>>;
      const orderingStarted = performance.now();
      await queuedWrite;
      const orderingWhileBlocked = { state: "settled", elapsedMs: Math.round(performance.now() - orderingStarted) };
      context.diagnostic(
        `same-repo write ordering probe while script blocked: ${JSON.stringify(orderingWhileBlocked)}`,
      );

      rmSync(blocker, { force: true });
      const [scriptReceipt, writeReceipt] = await Promise.all([scriptRequest, queuedWrite]);
      const orderingAfterRelease = {
        scriptOutcome: scriptReceipt.outcome,
        writeOutcome: writeReceipt.outcome,
        writeRevision: writeReceipt.revision,
      };
      context.diagnostic(
        `vertical settlement after independent same-repo write: ${JSON.stringify(orderingAfterRelease)}`,
      );
      assert.deepEqual(
        { scriptOutcome: scriptReceipt.outcome, writeOutcome: writeReceipt.outcome },
        { scriptOutcome: "pending", writeOutcome: "applied" },
      );
      assert.equal(writeReceipt.status, "accepted_durable");
      assertValidWriteReceipt(writeReceipt);
    } finally {
      rmSync(blocker, { force: true });
      await Promise.all([scriptRequest?.catch(() => undefined), queuedWrite?.catch(() => undefined)]);
      client?.close();
      readClient?.close();
      queuedClient?.close();
    }
  };
  test(
    "a blocked vertical script keeps handshakes, snapshots, and same-repo writes live",
    { timeout: 120_000 },
    blockedVerticalScriptTest,
  );
});

describe("daemon-metrics", () => {
  const localUserDaemonEndpoint = __m3_localUserDaemonEndpoint;

  test("real runtime metrics twice preserves request retention, denominator and P95", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-metrics-runtime-"));
    const rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user");
    const repoId = "metrics",
      daemonId = "metrics";
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      initIngressRepo(rootDir, process.getuid?.() ?? 0);
      registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      signInPolicyTestUser(userRoot, "metrics-reader", [repoId], "viewer");
      const at = new Date(Date.now() - 600_000).toISOString();
      const rows = Array.from({ length: 78 }, (_, index) => ({
        schema: "daemon-request-log/v1",
        at,
        method: "repo.tasks.list",
        command: "task-list",
        ok: true,
        durationMs: (index + 1) * 1000,
        serviceMs: (index + 1) * 1000,
        dispatchDelayMs: 0,
      }));
      // Previously recorded diagnostics remain visible; the fix must not rewrite or filter history.
      const records = [
        ...rows,
        { ...rows[0]!, method: "observe.tail", command: "observe.tail", durationMs: 0, serviceMs: 0 },
      ];
      const log = daemonRequestLogPath(rootDir);
      const retained = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
      mkdirSync(path.dirname(log), { recursive: true });
      writeFileSync(log, retained);
      const opened = Promise.withResolvers<void>();
      daemon = await startDaemon({
        userRoot,
        daemonId,
        runtimeDiscover: () => [],
        buildSupersessionEnabled: false,
        openCell: (input) =>
          openFencedRepoCell(input).then(
            (cell) => {
              opened.resolve();
              return cell;
            },
            (error: unknown) => {
              opened.reject(error);
              throw error;
            },
          ),
      });
      assert.ok(!("pid" in daemon), "fresh isolated user root has no incumbent");
      await opened.promise;
      for (let run = 0; run < 2; run += 1) {
        const metrics = await runDaemonMetrics(
          ["daemon", "metrics", "--root", rootDir, "--repo", repoId, "--window", "1h"],
          userRoot,
          daemonId,
        );
        assert.equal(metrics.requestCount, 79, `metrics run ${run + 1}`);
        const taskList = metrics.latency.byCommand.find((entry) => entry.command === "task-list")!;
        assert.equal(taskList.durationMs.sampleCount, 78);
        assert.equal(taskList.durationMs.p95Ms, 75_000);
        assert.equal(taskList.serviceMs.p95Ms, 75_000);
        assert.equal(metrics.latency.byCommand.find((entry) => entry.command === "observe.tail")!.serviceMs.maxMs, 0);
        assert.equal(metrics.history.pages, 2);
      }
      signOutAt(userRoot);
      await assert.rejects(
        runDaemonMetrics(["daemon", "metrics", "--root", rootDir, "--repo", repoId], userRoot, daemonId),
        {
          code: "authentication_required",
          message: "Sign in with the configured identity provider before performing this action.",
        },
      );
      // Runtime shutdown drains the real async recordRequest and recordTraffic sinks, without sleeps.
      await daemon.stop();
      assert.equal(readFileSync(log, "utf8"), retained);
      const traffic = readdirSync(path.join(userRoot, "logs"))
        .filter((name) => name.startsWith(`daemon-${daemonId}-conn-`))
        .flatMap((name) =>
          readFileSync(path.join(userRoot, "logs", name), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      assert.equal(
        traffic.filter((record) => record.event === "request" && record.method === "observe.tail").length,
        5,
      );
    } finally {
      if (daemon && !("pid" in daemon)) await daemon.stop();
      removeTempRepository(parent);
    }
  });

  test("native metrics reads real rotated logs over one socket and rejects an actual retention gap", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-metrics-integration-"));
    const rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user");
    const repoId = "metrics",
      daemonId = "metrics";
    const endpoint = localUserDaemonEndpoint(userRoot, daemonId);
    const priorEndpoint = process.env.HARNESS_DAEMON_ENDPOINT;
    const priorRelay = process.env.HARNESS_DAEMON_RELAY;
    process.env.HARNESS_DAEMON_ENDPOINT = endpoint;
    delete process.env.HARNESS_DAEMON_RELAY;
    let host: Awaited<ReturnType<typeof openDaemonHost>> | undefined;
    let transport: ReturnType<typeof createUnixSocketTransportServer> | undefined;
    try {
      initIngressRepo(rootDir, process.getuid?.() ?? 0);
      registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      signInPolicyTestUser(userRoot, "metrics-reader", [repoId], "viewer");
      const oidc = IdentitySessionPort(userRoot);
      const now = Date.now();
      const rows = Array.from({ length: 130 }, (_, index) => ({
        schema: "daemon-request-log/v1",
        at: new Date(now - 600_000 + index).toISOString(),
        method: "repo.tasks.list",
        command: "task-list",
        ok: true,
        durationMs: index + 1,
        serviceMs: index,
        dispatchDelayMs: 1,
      }));
      const records = [...rows, { ...rows[129]!, method: "repo.agentRuntime.sessions.await", durationMs: 900_000 }];
      const log = daemonRequestLogPath(rootDir);
      mkdirSync(path.dirname(log), { recursive: true });
      const jsonl = (values: typeof records) => values.map((value) => JSON.stringify(value)).join("\n") + "\n";
      writeFileSync(`${log}.1`, jsonl(records.slice(0, 65)));
      writeFileSync(log, jsonl(records.slice(65)));
      host = await openDaemonHost({ userRoot, daemonId, runtimeDiscover: () => [] });
      await host.attachmentsSettled();
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({
            host: host!,
            build: { commit: null },
            authContext,
            emit,
            sessionPrincipal: async () => (await oidc.bind(authContext)).oidcPrincipal,
          }),
      });
      await transport.start();
      let receipt: Record<string, unknown> = {};
      const exitCode = await runDaemonControl(
        [
          "daemon",
          "metrics",
          "--root",
          rootDir,
          "--repo",
          repoId,
          "--user-root",
          userRoot,
          "--daemon-id",
          daemonId,
          "--window",
          "1h",
          "--json",
        ],
        (value) => {
          receipt = value;
        },
      );
      assert.equal(exitCode, 0, JSON.stringify(receipt));
      const metrics = receipt as ReturnType<typeof requestWindowMetrics> & { history: { pages: number } };
      assert.equal(metrics.history.pages, 3);
      assert.equal(metrics.requestCount, 131);
      assert.equal(metrics.excludedAwaitRequests, 1);
      assert.equal(metrics.latency.byCommand.length, 1);
      assert.equal(metrics.latency.byCommand[0]!.command, "task-list");
      assert.equal(metrics.latency.byCommand[0]!.durationMs.sampleCount, 130);
      assert.equal(metrics.latency.byCommand[0]!.durationMs.p95Ms, 124);
      assert.equal(metrics.coverage.observedSpanMs, 129);
      assert.equal(metrics.coverage.continuity, "unknown");

      // Real truncation invalidates the history cursor between pages; partial statistics must fail.
      let reads = 0;
      await assert.rejects(
        readMetricsHistory(async (cursor) => {
          reads += 1;
          const page = await host!.read(
            repoId,
            "observe.tail",
            {
              kind: "repo-log",
              direction: "history",
              ...(cursor ? { cursor } : {}),
            },
            await oidc.bind({
              transportKind: "unix-socket",
              unixSocketOwnerBoundary: {
                ownerUid: process.getuid?.() ?? 0,
                source: "unix-socket-filesystem-owner-boundary",
              },
            }),
          );
          if (reads === 1) writeFileSync(log, "");
          return page;
        }),
        { code: "service_rejected" },
      );
      assert.equal(reads, 2);
      signOutAt(userRoot);
      assert.equal(
        await runDaemonControl(
          [
            "daemon",
            "metrics",
            "--root",
            rootDir,
            "--repo",
            repoId,
            "--user-root",
            userRoot,
            "--daemon-id",
            daemonId,
            "--json",
          ],
          (value) => {
            receipt = value;
          },
        ),
        1,
      );
      assert.equal(receipt.code, "authentication_required");
      assert.equal(
        (receipt.error as { hint: string }).hint,
        "Sign in with the configured identity provider before performing this action.",
      );
    } finally {
      await transport?.stop();
      await host?.close();
      if (priorEndpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
      else process.env.HARNESS_DAEMON_ENDPOINT = priorEndpoint;
      if (priorRelay === undefined) delete process.env.HARNESS_DAEMON_RELAY;
      else process.env.HARNESS_DAEMON_RELAY = priorRelay;
      removeTempRepository(parent);
    }
  });
});
