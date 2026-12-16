// harness-test-tier: integration
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { AgentRuntimeSessionResult } from "../src/daemon-host/agent-runtime-contract.ts";
import {
  type DaemonLaunchSpec,
  ensureLocalDaemonRunning,
  readDaemonStoppedAt,
  writeDaemonStoppedMarker,
} from "../src/daemon-host/client/daemon-autostart.ts";
import { daemonServiceUnit } from "../src/daemon-host/client/daemon-service.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import {
  type JsonRpcLineClient,
  openDaemonJsonRpcClientAt,
  requestDaemonJsonRpcAt,
} from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  acquireDaemonSingleton,
  daemonPidPath,
  daemonSingletonLockPath,
  daemonSocketProbe,
  readDaemonPid,
  readDaemonSingletonLockPid,
  releaseDaemonSingletonLock,
} from "../src/daemon-host/daemon-singleton.ts";
import { readDaemonLifecycleGeneration, readDaemonLifecycleRecords } from "../src/daemon-host/lifecycle-log.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon-host/runtime.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  registerFixtureRuntimeInstance,
} from "./repo-settings.fixture.ts";

// --- Original host: daemon-singleton.test.ts ---
describe("daemon-singleton", () => {
  const endpoint = "/tmp/ha-singleton-probe.sock";

  test("a free slot is claimed atomically and released by its holder only", async () => {
    const userRoot = fixture();
    try {
      const held = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 4242,
        probe: async () => false,
      });
      assert.equal(held.claim, "acquired");
      assert.equal(readFileSync(daemonSingletonLockPath(userRoot, "default"), "utf8"), "4242\n");
      held.release();
      assert.equal(existsSync(daemonSingletonLockPath(userRoot, "default")), false, "release must remove the lock");
      held.release();
      assert.equal(existsSync(daemonSingletonLockPath(userRoot, "default")), false, "release is idempotent");
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("a live holder pid defers the candidate without touching its claim", async () => {
    const userRoot = fixture(),
      holder = await liveProcess();
    try {
      writeFileSync(daemonSingletonLockPath(userRoot, "default"), `${holder.pid}\n`, "utf8");
      const incumbent = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 9999,
        probe: async () => false,
      });
      assert.equal(incumbent.claim, "incumbent");
      assert.equal(incumbent.pid, holder.pid);
      assert.equal(incumbent.witness, "singleton-lock");
      assert.equal(
        readFileSync(daemonSingletonLockPath(userRoot, "default"), "utf8"),
        `${holder.pid}\n`,
        "a deferring candidate must not rewrite the incumbent lock",
      );
    } finally {
      holder.kill("SIGKILL");
      removeTempRepository(userRoot);
    }
  });

  test("a dead holder pid is replaced so a crashed daemon never wedges the slot", async () => {
    const userRoot = fixture(),
      dead = await deadProcessPid();
    try {
      writeFileSync(daemonSingletonLockPath(userRoot, "default"), `${dead}\n`, "utf8");
      const held = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 5252,
        probe: async () => false,
      });
      assert.equal(held.claim, "acquired");
      assert.equal(readFileSync(daemonSingletonLockPath(userRoot, "default"), "utf8"), "5252\n");
      held.release();
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("external cleanup removes only the dead holder's singleton lock", () => {
    const userRoot = fixture();
    try {
      writeFileSync(daemonSingletonLockPath(userRoot, "default"), "4242\n", "utf8");
      releaseDaemonSingletonLock(userRoot, "default", 5252);
      assert.equal(
        existsSync(daemonSingletonLockPath(userRoot, "default")),
        true,
        "a replacement holder must not lose its lock",
      );
      releaseDaemonSingletonLock(userRoot, "default", 4242);
      assert.equal(existsSync(daemonSingletonLockPath(userRoot, "default")), false);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("an unparsable lock body is treated as abandoned and replaced", async () => {
    const userRoot = fixture();
    try {
      writeFileSync(daemonSingletonLockPath(userRoot, "default"), "not-a-pid\n", "utf8");
      const held = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 6262,
        probe: async () => false,
      });
      assert.equal(held.claim, "acquired");
      held.release();
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("a socket that answers is a live incumbent even before the lock is consulted", async () => {
    const userRoot = fixture();
    try {
      const incumbent = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 7272,
        probe: async () => true,
      });
      assert.equal(incumbent.claim, "incumbent");
      assert.equal(incumbent.witness, "unix-socket");
      assert.equal(
        existsSync(daemonSingletonLockPath(userRoot, "default")),
        false,
        "a deferring candidate must not leave a lock behind",
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("a socket that starts answering after the claim makes the candidate stand down and release", async () => {
    const userRoot = fixture();
    try {
      let probes = 0;
      const incumbent = await acquireDaemonSingleton({
        userRoot,
        daemonId: "default",
        endpoint,
        pid: 8282,
        probe: async () => (probes += 1) > 1,
      });
      assert.equal(incumbent.claim, "incumbent");
      assert.equal(incumbent.witness, "unix-socket");
      assert.equal(
        existsSync(daemonSingletonLockPath(userRoot, "default")),
        false,
        "the fresh claim must be rolled back when an older daemon owns the socket",
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("startDaemon stop releases the singleton lock before deleting its pid file", async () => {
    const userRoot = fixture();
    const daemonId = "lock-teardown-order";
    const lockPath = daemonSingletonLockPath(userRoot, daemonId);
    const pidPath = daemonPidPath(userRoot, daemonId);
    const runtimeFile = path.join(userRoot, "empty-runtime.json");
    writeFileSync(runtimeFile, JSON.stringify({ repositories: [] }), "utf8");
    let sawPidMissingBeforeLock = false;
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      const daemon = await startDaemon({
        userRoot,
        daemonId,
        endpoint: localUserDaemonEndpoint(userRoot, daemonId),
        runtimeFile,
      });
      assert.equal("stop" in daemon, true, "expected active running daemon");
      assert.equal(existsSync(lockPath), true, "running daemon must hold singleton lock");
      assert.equal(readDaemonPid(userRoot, daemonId), process.pid, "running daemon must record its pid");
      watcher = watch(path.dirname(lockPath), () => {
        if (!existsSync(pidPath) && existsSync(lockPath)) {
          sawPidMissingBeforeLock = true;
        }
      });
      if ("stop" in daemon) {
        await daemon.stop();
      }
      watcher.close();
      watcher = undefined;
      assert.equal(existsSync(lockPath), false, "stopped daemon must remove singleton lock");
      assert.equal(existsSync(pidPath), false, "stopped daemon must remove its pid file");
      assert.equal(sawPidMissingBeforeLock, false, "pid file must never disappear while singleton lock still exists");

      // Also verify an outgoing daemon never removes a successor's pid file after releasing the lock.
      const successorId = "lock-teardown-pid-guard";
      const successorLock = daemonSingletonLockPath(userRoot, successorId);
      const successorPid = daemonPidPath(userRoot, successorId);
      const second = await startDaemon({
        userRoot,
        daemonId: successorId,
        endpoint: localUserDaemonEndpoint(userRoot, successorId),
        runtimeFile,
      });
      assert.equal("stop" in second, true);
      writeFileSync(successorPid, "999999999\n", "utf8");
      if ("stop" in second) {
        await second.stop();
      }
      assert.equal(existsSync(successorLock), false, "stopped daemon must release its singleton lock");
      assert.equal(readFileSync(successorPid, "utf8"), "999999999\n", "stop must preserve a successor pid file");
    } finally {
      watcher?.close();
      removeTempRepository(userRoot);
    }
  });

  function fixture(): string {
    const userRoot = path.join(mkdtempSync(path.join(tmpdir(), "ha-daemon-singleton-")), "user");
    mkdirSync(userRoot, { recursive: true });
    return userRoot;
  }
  function liveProcess(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000);"]);
    return new Promise((resolve, reject) => {
      child.once("spawn", () => resolve(child));
      child.once("error", reject);
    });
  }
  async function deadProcessPid(): Promise<number> {
    const child = spawn(process.execPath, ["-e", ""]);
    const pid = child.pid!;
    await new Promise((resolve) => child.once("exit", resolve));
    return pid;
  }
});

// --- Consolidated from daemon-startup-progress.integration.test.ts ---
describe("daemon-startup-progress", () => {
  // The public runner builds the daemon used by cli/src/index.ts before this file starts.
  for (const entry of [
    path.resolve("packages/daemon/src/daemon-host/bin.ts"),
    path.resolve("packages/daemon/dist/index.js"),
  ]) {
    test(`startup reports its generation before loading the server graph (${entry.endsWith(".ts") ? "source" : "dist"})`, async (context) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-startup-progress-")),
        daemonId = "startup-progress",
        endpoint = localUserDaemonEndpoint(root, daemonId),
        release = path.join(root, "release"),
        timeline = path.join(root, "timeline.jsonl"),
        hook = path.join(root, "hold-server.mjs"),
        started = performance.now(),
        loadCpuMs = Number(process.env.FLEET_STRESS_DAEMON_IMPORT_CPU_MS ?? 0),
        workers = Number(process.env.FLEET_STRESS_DAEMON_WORKERS ?? 0),
        stop = new Int32Array(new SharedArrayBuffer(4)),
        pressure = Array.from(
          { length: workers },
          () =>
            new Worker(
              `
          const { workerData } = require('node:worker_threads');
          const { pbkdf2Sync } = require('node:crypto');
          const stop = new Int32Array(workerData);
          while (!Atomics.load(stop, 0)) pbkdf2Sync('startup', 'load', 10000, 32, 'sha256');
        `,
              { eval: true, workerData: stop.buffer },
            ),
        );
      let child: ChildProcess | undefined,
        stderr = "",
        released = false;
      writeFileSync(
        hook,
        `
        import { registerHooks } from 'node:module';
        import { appendFileSync, existsSync } from 'node:fs';
        import { pbkdf2Sync } from 'node:crypto';
        const mark = (stage) => appendFileSync(${JSON.stringify(timeline)}, JSON.stringify({ stage, at: Date.now(), uptimeMs: process.uptime() * 1000 }) + '\\n');
        mark('preload');
        registerHooks({ load(url, options, next) {
          const name = new URL(url).pathname;
          if (/\\/daemon\\/src\\/(?:bin|runtime)\\.(?:ts|js)$/.test(name)) mark(name);
          if (/\\/daemon-host\\.(?:ts|js)$/.test(name)) {
            mark('server-import-start');
            const cpu = process.cpuUsage(), deadline = Date.now() + 90000;
            while (!existsSync(${JSON.stringify(release)}) || (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000 < ${loadCpuMs}) {
              if (Date.now() >= deadline) throw new Error('server import was never released');
              pbkdf2Sync('startup', 'load', 1000, 32, 'sha256');
            }
            mark('server-import-released');
          }
          return next(url, options);
        }});
      `,
      );
      const launch: DaemonLaunchSpec = {
        command: process.execPath,
        args: [entry, "serve", "--user-root", root, "--daemon-id", daemonId],
        env: {
          ...process.env,
          HARNESS_ACTOR: "agent:harness-test",
          NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
        },
      };
      try {
        const result = await ensureLocalDaemonRunning({
          socketPath: endpoint,
          invokingRoot: process.cwd(),
          launch: () => launch,
          spawnDetached: async (spec) => {
            child = spawn(spec.command, spec.args, {
              env: spec.env,
              stdio: ["ignore", "ignore", "pipe"],
              windowsHide: true,
            });
            child.stderr!.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            await once(child, "spawn");
          },
          onProgress: () => {
            if (!released && readFileSync(timeline, "utf8").includes("server-import-start")) {
              released = true;
              writeFileSync(release, "observed lifecycle progress while the server import was blocked");
            }
          },
        });
        context.diagnostic(
          JSON.stringify({
            entry,
            result,
            elapsedMs: performance.now() - started,
            loadCpuMs,
            workers,
            timeline: readFileSync(timeline, "utf8"),
            lifecycle: readDaemonLifecycleGeneration(root, daemonId),
            stderr,
          }),
        );
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(released, true, "an observable generation must cover the server module load");
        assert.equal(
          readDaemonLifecycleGeneration(root, daemonId).filter((record) => record.event === "process_start").length,
          1,
        );
      } finally {
        writeFileSync(release, "cleanup");
        Atomics.store(stop, 0, 1);
        await Promise.all(pressure.map((worker) => worker.terminate()));
        if (child && child.exitCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
        removeTempRepository(root);
      }
    });

    test(`a failed server import terminates the generation and releases its claim (${entry.endsWith(".ts") ? "source" : "dist"})`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-startup-import-failure-")),
        daemonId = "failed-import",
        hook = path.join(root, "reject-server.mjs");
      writeFileSync(
        hook,
        `
        import { registerHooks } from 'node:module';
        registerHooks({ load(url, options, next) {
          if (/\\/daemon-host\\.(?:ts|js)$/.test(new URL(url).pathname)) throw new Error('injected server import failure');
          return next(url, options);
        }});
      `,
      );
      const child = spawn(process.execPath, [entry, "serve", "--user-root", root, "--daemon-id", daemonId], {
        env: {
          ...process.env,
          HARNESS_ACTOR: "agent:harness-test",
          NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
        },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      try {
        const [code] = await once(child, "exit");
        assert.equal(code, 1, stderr);
        assert.match(stderr, /injected server import failure/u);
        const records = readDaemonLifecycleGeneration(root, daemonId);
        assert.deepEqual(
          records.map((record) => record.event),
          ["process_start", "process_exit"],
        );
        assert.equal(records.at(-1)?.outcome, "startup_failed");
        assert.match(records.at(-1)?.error ?? "", /injected server import failure/u);
        assert.equal(existsSync(daemonPidPath(root, daemonId)), false);
        assert.equal(existsSync(daemonSingletonLockPath(root, daemonId)), false);
      } finally {
        if (child.exitCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
        removeTempRepository(root);
      }
    });
  }
});

// --- Consolidated from daemon-service-start-timeout.integration.test.ts ---
describe("daemon-service-start-timeout", () => {
  function terminateFakeManager(pidPath: string): void {
    if (!existsSync(pidPath)) return;
    const pid = Number(readFileSync(pidPath, "utf8"));
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  test(
    "a stuck service-manager start cannot indefinitely hold daemon handoff",
    {
      skip: process.platform === "win32" ? "requires POSIX executable fixture and process groups" : false,
      timeout: 60_000,
    },
    async () => {
      const directory = mkdtempSync(path.join(tmpdir(), "ha-service-start-timeout-")),
        userRoot = path.join(directory, "user"),
        target = { userRoot, daemonId: "default" },
        unit = daemonServiceUnit(target, process.platform, directory)!,
        script = path.join(directory, unit.manager === "launchd" ? "launchctl" : "systemctl"),
        pidPath = path.join(directory, "manager.pid");
      mkdirSync(path.dirname(unit.unitPath), { recursive: true });
      writeFileSync(unit.unitPath, "isolated fixture\n");
      writeFileSync(
        script,
        `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nrequire("fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      );
      chmodSync(script, 0o755);
      const originalPath = process.env.PATH,
        originalHome = process.env.HOME;
      process.env.PATH = `${directory}${path.delimiter}${originalPath ?? ""}`;
      process.env.HOME = directory;
      try {
        const start = ensureLocalDaemonRunning({
          socketPath: path.join(directory, "daemon.sock"),
          invokingRoot: directory,
          launch: () => ({
            command: process.execPath,
            args: ["index.js", "--service", "--user-root", userRoot, "--daemon-id", target.daemonId],
            env: process.env,
          }),
          probe: async () => false,
          readyTimeoutMs: 1000,
          probeIntervalMs: 10,
        });
        const result = await start;
        assert.equal(existsSync(pidPath), true, "the fake manager must have started");
        assert.equal(typeof result === "object" && result.code, "daemon_start_failed");
        const managerPid = Number(readFileSync(pidPath, "utf8"));
        assert.throws(() => process.kill(managerPid, 0), { code: "ESRCH" }, "the timed-out manager must be reaped");
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
        terminateFakeManager(pidPath);
        removeTempRepository(directory);
      }
    },
  );
});

// --- Consolidated from daemon-owner-death.integration.test.ts ---
describe("daemon-owner-death", () => {
  test("the real daemon entry serves while its owner lives and drains after the owner exits", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-owner-death-")),
      daemonId = "owner-death",
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      owner = spawn(process.execPath, ["-e", "process.send('ready'); process.on('message', () => process.exit(0));"], {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
    let daemon: ChildProcess | undefined;
    let stderr = "";
    try {
      await once(owner, "message", { signal: AbortSignal.timeout(5_000) });
      const ready = await ensureLocalDaemonRunning({
        socketPath: endpoint,
        invokingRoot: userRoot,
        launch: () => ({
          command: process.execPath,
          args: [
            path.resolve("packages/daemon/src/daemon-host/bin.ts"),
            "serve",
            "--user-root",
            userRoot,
            "--daemon-id",
            daemonId,
          ],
          env: { ...process.env, HARNESS_DAEMON_OWNER_PID: String(owner.pid) },
        }),
        spawnDetached: async (launch) => {
          daemon = spawn(launch.command, launch.args, { env: launch.env, stdio: ["ignore", "ignore", "pipe"] });
          daemon.stderr!.on("data", (chunk: Buffer) => {
            stderr += String(chunk);
          });
        },
      });
      assert.equal(ready.ok, true, `${ready.hint}\n${stderr}`);
      assert.ok(daemon);
      const client = await openDaemonJsonRpcClientAt(endpoint);
      try {
        const status = await client.request("daemon.status", {}, 5_000);
        assert.equal(status.ok, true, JSON.stringify(status));
        assert.equal(daemon.exitCode, null, "a live owner keeps the daemon serving");
        assert.equal(existsSync(daemonPidPath(userRoot, daemonId)), true);
        const ownerExit = once(owner, "exit", { signal: AbortSignal.timeout(5_000) }),
          daemonExit = once(daemon, "exit", { signal: AbortSignal.timeout(5_000) });
        owner.send("exit");
        assert.equal((await ownerExit)[0], 0);
        assert.deepEqual(await daemonExit, [0, null], stderr);
      } finally {
        client.close();
      }
      assert.equal(existsSync(daemonPidPath(userRoot, daemonId)), false, "shutdown releases the singleton claim");
      assert.equal(await daemonSocketProbe(endpoint), false, "shutdown releases the listener");
    } finally {
      for (const child of [daemon, owner]) {
        if (child && child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close", { signal: AbortSignal.timeout(5_000) });
          child.kill("SIGKILL");
          await closed;
        }
      }
      removeTempRepository(userRoot);
    }
  });
});

// --- Consolidated from daemon-supervised-entry.integration.test.ts ---
describe("daemon-supervised-entry", () => {
  const entry = fileURLToPath(new URL("../src/daemon-host/bin.ts", import.meta.url));

  test("a supervised entry leaves an operator stop standing and exits zero so the service manager stands down", () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-daemon-supervised-entry-")),
      daemonId = "supervised-entry";
    try {
      const stoppedAt = writeDaemonStoppedMarker(userRoot, daemonId),
        result = spawnSync(
          process.execPath,
          [entry, "--service", "--user-root", userRoot, "--daemon-id", daemonId, "--supervised"],
          { encoding: "utf8", timeout: 60_000 },
        );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, new RegExp(`stopped by the operator at ${stoppedAt.replaceAll(".", "\\.")}`, "u"));
      assert.equal(readDaemonStoppedAt(userRoot, daemonId), stoppedAt, "only an explicit start clears the marker");
      assert.equal(existsSync(daemonPidPath(userRoot, daemonId)), false, "no daemon claimed the slot");
    } finally {
      removeTempRepository(userRoot);
    }
  });
});

// --- Consolidated from daemon-status-closing.integration.test.ts ---
describe("daemon-status-closing", () => {
  test("daemon status omits projection cuts while a repository close is still settling", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-host-closing-status-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user");
    rosterRepo(rootDir, "host-closing-status");
    registerDaemonRepo({
      canonicalRoot: rootDir,
      repoId: "host-closing-status",
      userRoot,
      createConvenienceLinks: false,
    });
    let closeSettled!: () => void, releaseClose!: () => void;
    const closeReached = new Promise<void>((resolve) => {
        closeSettled = resolve;
      }),
      closeRelease = new Promise<void>((resolve) => {
        releaseClose = resolve;
      }),
      host = await openDaemonHost({
        daemonId: "host-closing-status",
        userRoot,
        openCell: async (input) => {
          const cell = await openRepoCell(input);
          return {
            ...cell,
            close: async () => {
              await cell.close();
              closeSettled();
              await closeRelease;
            },
          };
        },
      });
    await host.attachmentsSettled();
    await host.settleMaterialization("host-closing-status", "closing status fixture ready");
    try {
      const attached = host.status().repos.find((repo) => repo.repoId === "host-closing-status")!;
      assert.equal(attached.state, "attached");
      assert.equal(typeof attached.projectionWatermark, "number");
      assert.equal(typeof attached.ledgerRevision, "number");

      const unregistering = host.admin({ kind: "unbind", repoId: "host-closing-status" }, auth);
      await Promise.race([
        closeReached,
        unregistering.then((receipt) => assert.fail(`unbind returned before close: ${JSON.stringify(receipt)}`)),
      ]);
      const closing = host.status().repos.find((repo) => repo.repoId === "host-closing-status")!;
      assert.equal(closing.state, "closed");
      assert.equal(closing.projectionWatermark, undefined);
      assert.equal(closing.ledgerRevision, undefined);
      releaseClose();
      await unregistering;
    } finally {
      releaseClose();
      await host.close();
      removeTempRepository(parent);
    }
  });
});

// --- Consolidated from daemon-stop-attach.integration.test.ts ---
describe("daemon-stop-attach", () => {
  test("stop retains ownership until a timed-out attach has really closed", { timeout: 30_000 }, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-stop-attach-")),
      userRoot = path.join(parent, "user"),
      rootDir = path.join(parent, "repo"),
      daemonId = "stop-attach";
    rosterRepo(rootDir, daemonId);
    registerBootstrappedDaemonRepo({
      canonicalRoot: rootDir,
      repoId: daemonId,
      userRoot,
      createConvenienceLinks: false,
    });
    const child = fork(new URL("./fixtures/daemon-stop-attach-child.ts", import.meta.url), [userRoot, daemonId], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
    const messages: string[] = [],
      messageWaiters = new Set<() => void>();
    child.on("message", (message) => {
      messages.push(String(message));
      for (const wake of messageWaiters) wake();
    });
    const waitUntil = (predicate: () => boolean | Promise<boolean>): Promise<void> =>
      waitForArrival(
        async () => ((await predicate()) ? true : null),
        (arrive) => {
          messageWaiters.add(arrive);
          const stopDirectory = watchDirectoryArrival(parent)(arrive);
          return () => {
            messageWaiters.delete(arrive);
            stopDirectory();
          };
        },
      );
    const exited = once(child, "exit");
    try {
      await waitUntil(() => messages.includes("ready"));
      const endpoint = localUserDaemonEndpoint(userRoot, daemonId);
      await waitUntil(async () => {
        const status = await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 2_000, 2_000);
        return (status.repos as { state: string }[])[0]?.state === "unavailable";
      });
      child.send("stop");
      child.send("probe");
      await waitUntil(() => messages.includes("probed"));
      assert.equal(messages.includes("stopped"), false, `stop returned while raw attach is active: ${stderr}`);
      assert.equal(readDaemonPid(userRoot, daemonId), child.pid);
      assert.equal(readDaemonSingletonLockPid(userRoot, daemonId), child.pid);
      assert.equal(
        readDaemonLifecycleRecords(userRoot, daemonId).some((entry) => entry.event === "process_exit"),
        false,
      );
      child.send("release");
      await waitUntil(() => messages.includes("stopped"));
      const events = readDaemonLifecycleRecords(userRoot, daemonId).map((entry) => entry.event);
      assert.ok(events.indexOf("repo_attach_discarded") < events.indexOf("process_exit"), JSON.stringify(events));
      assert.equal(readDaemonPid(userRoot, daemonId), null);
      child.disconnect();
      assert.deepEqual(await exited, [0, null], stderr);
    } finally {
      if (child.connected) child.send("release");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      removeTempRepository(parent);
    }
  });

  test(
    "an attach that never closes forces process exit with a recorded deadline reason",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-stop-deadline-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        daemonId = "stop-deadline";
      rosterRepo(rootDir, daemonId);
      registerBootstrappedDaemonRepo({
        canonicalRoot: rootDir,
        repoId: daemonId,
        userRoot,
        createConvenienceLinks: false,
      });
      const waitUntil = (predicate: () => boolean | Promise<boolean>): Promise<void> =>
        waitForArrival(async () => ((await predicate()) ? true : null), watchDirectoryArrival(parent));
      const child = fork(
        new URL("./fixtures/daemon-stop-attach-child.ts", import.meta.url),
        [userRoot, daemonId, "100"],
        {
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        },
      );
      const exited = once(child, "exit");
      try {
        await once(child, "message");
        const endpoint = localUserDaemonEndpoint(userRoot, daemonId);
        await waitUntil(async () => {
          const status = await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 2_000, 2_000);
          return (status.repos as { state: string }[])[0]?.state === "unavailable";
        });
        child.send("stop");
        assert.deepEqual(await exited, [1, null]);
        const exit = readDaemonLifecycleRecords(userRoot, daemonId).find(
          (entry) => entry.event === "process_exit" && entry.outcome === "shutdown_deadline_exceeded",
        );
        assert.equal(exit?.reason, "stop_requested");
        assert.equal(exit?.durationMs, 100);
        assert.match(exit?.error ?? "", /attachingRepositories|activeResources/u);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        removeTempRepository(parent);
      }
    },
  );
});

// --- Consolidated from daemon-stop-deadline.integration.test.ts ---
describe("daemon-stop-deadline", () => {
  test(
    "a cell that never closes forces process exit with a recorded deadline reason",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-stop-deadline-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        daemonId = "stop-deadline";
      const waitUntil = (predicate: () => boolean | Promise<boolean>): Promise<void> =>
        waitForArrival(async () => ((await predicate()) ? true : null), watchDirectoryArrival(parent));
      rosterRepo(rootDir, daemonId);
      registerBootstrappedDaemonRepo({
        canonicalRoot: rootDir,
        repoId: daemonId,
        userRoot,
        createConvenienceLinks: false,
      });
      const child = fork(
        new URL("./fixtures/daemon-stop-deadline-child.ts", import.meta.url),
        [userRoot, daemonId, "100"],
        {
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        },
      );
      const exited = once(child, "exit");
      try {
        await once(child, "message");
        const endpoint = localUserDaemonEndpoint(userRoot, daemonId);
        await waitUntil(async () => {
          const status = await requestDaemonJsonRpcAt(endpoint, "daemon.status", {}, 2_000, 2_000);
          return (status.repos as { state: string }[])[0]?.state === "attached";
        });
        child.send("stop");
        assert.deepEqual(await exited, [1, null]);
        const exit = readDaemonLifecycleRecords(userRoot, daemonId).find(
          (entry) => entry.event === "process_exit" && entry.outcome === "shutdown_deadline_exceeded",
        );
        assert.equal(exit?.reason, "stop_requested");
        assert.equal(exit?.durationMs, 100);
        assert.match(exit?.error ?? "", /attachingRepositories|activeResources/u);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        removeTempRepository(parent);
      }
    },
  );

  for (const { buildSuperseded, rejectDrain } of [
    { buildSuperseded: false, rejectDrain: true },
    { buildSuperseded: true, rejectDrain: true },
    { buildSuperseded: true, rejectDrain: false },
  ]) {
    test(`${buildSuperseded ? "supersession" : "operator stop"} deadline with late ${rejectDrain ? "failed" : "successful"} drain recovers once before exit`, async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-deadline-recovery-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        daemonId = "deadline-recovery";
      const waitUntil = (predicate: () => boolean | Promise<boolean>): Promise<void> =>
        waitForArrival(async () => ((await predicate()) ? true : null), watchDirectoryArrival(parent));
      rosterRepo(rootDir, daemonId);
      registerBootstrappedDaemonRepo({
        canonicalRoot: rootDir,
        repoId: daemonId,
        userRoot,
        createConvenienceLinks: false,
      });
      const closing = Promise.withResolvers<void>(),
        closeGate = Promise.withResolvers<void>(),
        recoveryGate = Promise.withResolvers<void>(),
        forcedExit = Promise.withResolvers<void>();
      let recoveryCalls = 0,
        exitCalls = 0,
        drifted = false,
        normalHandoffCalls = 0;
      const { startDaemon } = await import("../src/daemon-host/runtime.ts"),
        { openBootstrappedRepoCell } = await import("./repo-settings.fixture.ts");
      const daemon = await startDaemon({
        userRoot,
        daemonId,
        buildObserver: {
          status: () => ({
            commit: null,
            entry: "dist",
            loadedBuildId: "build-a",
            diskBuildId: drifted ? "build-b" : "build-a",
            drifted,
          }),
        },
        retainPidUntilExit: true,
        onSupersededExit: () => {
          normalHandoffCalls += 1;
        },
        onSupersededFailure: async () => {
          recoveryCalls += 1;
          await recoveryGate.promise;
        },
        shutdownDeadlineExceeded: () => {
          exitCalls += 1;
          forcedExit.resolve();
        },
        openCell: async (input) => {
          const cell = await openBootstrappedRepoCell(input);
          return {
            ...cell,
            close: async () => {
              await cell.close();
              closing.resolve();
              await closeGate.promise;
              if (rejectDrain) throw new Error("injected late drain failure");
            },
          };
        },
      });
      assert.ok("stop" in daemon);
      try {
        await waitUntil(async () => {
          const status = await requestDaemonJsonRpcAt(daemon.endpoint, "daemon.status", {}, 2_000, 2_000);
          return (status.repos as { state: string }[])[0]?.state === "attached";
        });
        t.mock.timers.enable({ apis: ["setTimeout"] });
        if (buildSuperseded) {
          drifted = true;
          await requestDaemonJsonRpcAt(daemon.endpoint, "daemon.status", {}, 2_000, 2_000, undefined, true);
          await closing.promise;
        }
        const stop = daemon.stop(),
          stopped = rejectDrain ? assert.rejects(stop, /injected late drain failure/u) : stop;
        await closing.promise;
        t.mock.timers.tick(30_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(recoveryCalls, buildSuperseded ? 1 : 0, "only supersession deadlines must recover");
        assert.equal(exitCalls, buildSuperseded ? 0 : 1, "supersession must prepare its successor before forced exit");
        closeGate.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(recoveryCalls, buildSuperseded ? 1 : 0, "a late drain rejection must share the pending recovery");
        recoveryGate.resolve();
        await forcedExit.promise;
        await stopped;
        assert.equal(exitCalls, 1);
        assert.equal(normalHandoffCalls, 0, "a deadline must not also take the normal handoff");
        const exits = readDaemonLifecycleRecords(userRoot, daemonId).filter((entry) => entry.event === "process_exit");
        assert.equal(exits.length, 1, "late teardown must not overwrite the deadline's terminal diagnosis");
        assert.equal(exits[0]?.outcome, "shutdown_deadline_exceeded");
        assert.equal(
          readDaemonSingletonLockPid(userRoot, daemonId),
          buildSuperseded ? process.pid : null,
          "a timed out resident must keep its writer claim until actual process exit",
        );
      } finally {
        closeGate.resolve();
        recoveryGate.resolve();
        await daemon.stop().catch((error: unknown) => {
          assert.match(String(error), /injected late drain failure/u);
        });
        removeTempRepository(parent);
      }
    });
  }
});

// --- Consolidated from daemon-build-drift.integration.test.ts ---
describe("daemon-build-drift", () => {
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
  } as const;

  test("a dist rebuild is observable while the daemon keeps serving and its runtime stays alive", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-build-drift-status-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      runtimeRoot = path.join(parent, "runtime"),
      runtimeFile = builtRuntime(runtimeRoot, "build-a"),
      buildId = path.join(runtimeRoot, "packages/cli/dist/build-id.txt"),
      repoId = "build-drift-status";
    const installation = {
      installationId: "installation-build-drift",
      kindId: "codex" as const,
      executablePath: writeProviderExecutable(path.join(parent, "codex-build-drift"), "process.exit(0);\n"),
      version: "1.0.0",
      observedAt: "2026-08-22T00:00:00.000Z",
    };
    rosterRepo(rootDir, repoId);
    registerDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
    let terminations = 0;
    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      runtimeFile,
      runtimeDiscover: () => [installation],
      runtimeLaunch: () => ({
        pid: syntheticStoppedPid(),
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => {
          terminations += 1;
        },
      }),
    });
    await host.attachmentsSettled();
    try {
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: "build-drift-worker",
        name: "Build drift worker",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
      });
      const worker = await host.spawnRuntime(
        repoId,
        {
          runtimeInstanceId: "build-drift-worker",
          cwd: { scope: "repo-root" },
          prompt: "Keep running across the dist rebuild.",
          taskId: null,
          dispatchKey: "build-drift-worker",
        },
        auth,
      );
      assert.equal(worker.outcome, "applied", JSON.stringify(worker));
      const matched = host.status();
      assert.equal(matched.entry, "dist");
      assert.match(matched.summary, /entry=dist commit=/u);
      assert.deepEqual(matched.build, {
        ...matched.build,
        loadedBuildId: "build-a",
        diskBuildId: "build-a",
        drifted: false,
      });
      assert.doesNotMatch(matched.summary, /build drift/u);

      writeFileSync(buildId, "build-b\n");
      const drifted = host.status();
      assert.equal(drifted.pid, matched.pid, "observing a rebuild must not replace the daemon process");
      assert.deepEqual(drifted.build, {
        ...drifted.build,
        loadedBuildId: "build-a",
        diskBuildId: "build-b",
        drifted: true,
      });
      assert.match(drifted.summary, /build drift.*build-a.*build-b.*ha daemon stop.*next command.*autostart/iu);
      assert.equal(
        (await host.run(repoId, { kind: "task-create", taskId: "task_after_rebuild", title: "Still served" }, auth))
          .outcome,
        "applied",
      );
      assert.equal(terminations, 0, "a rebuild must not terminate an in-flight runtime");

      writeFileSync(buildId, "build-a\n");
      const restored = host.status();
      assert.deepEqual(restored.build, {
        ...restored.build,
        loadedBuildId: "build-a",
        diskBuildId: "build-a",
        drifted: false,
      });
      assert.doesNotMatch(restored.summary, /build drift/u);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  function builtRuntime(runtimeRoot: string, buildId: string): string {
    const runtimeFile = path.join(runtimeRoot, "packages/cli/dist/daemon/src/runtime.js"),
      marker = path.join(runtimeRoot, "packages/cli/dist/build-id.txt");
    for (const [file, body] of [
      [runtimeFile, "runtime\n"],
      [marker, `${buildId}\n`],
    ] as const) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
    }
    return runtimeFile;
  }
  function rosterRepo(rootDir: string, repoId: string): void {
    mkdirSync(rootDir, { recursive: true });
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Build Drift Test");
    git(rootDir, "config", "user.email", "build-drift@example.invalid");
    git(rootDir, "config", "gc.auto", "0");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
    mkdirSync(path.join(rootDir, "harness"));
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    writeFileSync(
      path.join(rootDir, "harness/people.yaml"),
      `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "writer", displayName: "writer", roles: ["writer"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(process.getuid?.() ?? 0) }] }], roles: [{ roleId: "writer", commandClasses: ["repo-read", "repo-write", "admin"] }] }, null, 2)}\n`,
    );
    git(rootDir, "add", "harness");
    git(rootDir, "commit", "--quiet", "-m", "add roster fixture");
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});

// --- Consolidated from daemon-build-drain-recheck.integration.test.ts ---
describe("daemon-build-drain-recheck", () => {
  function deferred<T = void>() {
    const { promise, resolve } = Promise.withResolvers<T>();
    return { promise, resolve };
  }

  async function bounded<T>(promise: Promise<T>, message: string, ms = 10_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function running(start: Awaited<ReturnType<typeof startDaemon>>): RunningDaemon {
    assert.ok("stop" in start, JSON.stringify(start));
    return start;
  }

  // The runtime result is a fixture; daemon lifecycle, socket, authorization, parked-wait
  // orchestration and the CLI's reconnect loop all use their real implementations.
  test("a parked await observes drift without a completed RPC and the CLI reconnects to the successor", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-drain-recheck-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "drain-recheck",
      runtimeFile = path.join(parent, "runtime/dist/daemon/src/runtime.js"),
      marker = path.join(parent, "runtime/dist/build-id.txt"),
      endpoint = localUserDaemonEndpoint(userRoot, repoId),
      attached = deferred(),
      cliParked = deferred(),
      successorStarted = deferred(),
      sessionId = "session-drain-recheck";
    mkdirSync(path.dirname(runtimeFile), { recursive: true });
    writeFileSync(runtimeFile, "// fixture runtime\n");
    writeFileSync(marker, "build-a\n");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    for (const args of [
      ["init", "--quiet"],
      ["config", "user.name", "Daemon Drain Test"],
      ["config", "user.email", "drain@example.invalid"],
      ["add", "harness"],
      ["commit", "--quiet", "-m", "fixture"],
    ])
      execFileSync("git", ["-C", rootDir, ...args]);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
    let old: RunningDaemon | undefined,
      replacement: RunningDaemon | undefined,
      successorStart: Promise<void> | undefined,
      trigger: JsonRpcLineClient | undefined,
      cli: ReturnType<typeof spawn> | undefined,
      successorReads = 0;
    const openCell = (successor: boolean) => async (input: Parameters<typeof openBootstrappedRepoCell>[0]) => {
      const cell = await openBootstrappedRepoCell(input),
        observed = Object.create(cell);
      Object.defineProperties(observed, {
        read: {
          value: (...args: Parameters<typeof cell.read>) => {
            if (args[0] !== "repo.agentRuntime.sessions.read") return cell.read(...args);
            if (successor) successorReads++;
            return Promise.resolve({
              ok: true,
              status: "ready",
              session: {
                runtimeSessionId: sessionId,
                providerSessionId: null,
                instanceId: "fixture-runtime",
                installationId: "fixture-installation",
                kindId: "codex",
                definitionSnapshotRef: "fixture-definition",
                definitionSnapshot: null,
                definitionSnapshotPersisted: false,
                liveness: successor ? "exited" : "live",
                attachCapability: "unsupported",
                streamCursor: null,
                associations: [],
                activity: {
                  lastObservedAt: "2026-11-04T00:00:00.000Z",
                  outcome: successor ? "succeeded" : null,
                  exitCode: successor ? 0 : null,
                  resultRef: successor ? "result:fixture" : null,
                  missingEvidence: null,
                },
              },
              settlement: successor ? { outcome: "succeeded", exitCode: 0, code: null, reason: null } : null,
              result: successor ? { ref: "result:fixture", text: "reconnected after supersession" } : null,
              watermark: 1,
              sourceRevision: 1,
            } satisfies AgentRuntimeSessionResult);
          },
        },
        awaitRuntimeSignal: {
          value: () => {
            cliParked.resolve();
            return new Promise<void>(() => undefined);
          },
        },
      });
      // startDaemon publishes the actual attached status after openCell resolves.
      if (!successor) setImmediate(() => attached.resolve());
      return observed;
    };
    try {
      old = running(
        await startDaemon({
          daemonId: repoId,
          userRoot,
          endpoint,
          runtimeFile,
          openCell: openCell(false),
          onSupersededExit: () => {
            successorStart = (async () => {
              replacement = running(
                await startDaemon({
                  daemonId: repoId,
                  userRoot,
                  endpoint,
                  runtimeFile,
                  openCell: openCell(true),
                }),
              );
              successorStarted.resolve();
            })();
            return successorStart;
          },
        }),
      );
      await bounded(attached.promise, "repository did not attach");
      // This hello is sent before drift. Its reservation is released BEFORE the parked
      // request discovers drift, so there is no onRequestSettled callback afterwards.
      trigger = await openDaemonJsonRpcClientAt(endpoint, 2_000);
      const {
        HARNESS_ACTOR: _actor,
        HARNESS_DAEMON_ENDPOINT: _endpoint,
        HARNESS_DAEMON_RELAY: _relay,
        ...env
      } = process.env;
      cli = spawn(
        process.execPath,
        [
          path.resolve("packages/cli/src/index.ts"),
          "--root",
          rootDir,
          "--json",
          "runtime",
          "status",
          sessionId,
          "--wait",
          "--no-stream",
        ],
        {
          env: {
            ...env,
            HARNESS_DAEMON_USER_ROOT: userRoot,
            HARNESS_DAEMON_ID: repoId,
            HARNESS_DAEMON_REPO_ID: repoId,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "",
        stderr = "";
      cli.stdout!.on("data", (chunk) => {
        stdout += String(chunk);
      });
      cli.stderr!.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const cliExit = new Promise<number | null>((resolve, reject) => {
        cli!.once("error", reject);
        cli!.once("close", resolve);
      });
      await bounded(
        Promise.race([
          cliParked.promise,
          cliExit.then((code) => {
            throw new Error(`CLI exited before parking: ${code}\n${stdout}\n${stderr}`);
          }),
        ]),
        "CLI did not park its sessions.await",
      );
      writeFileSync(marker, "build-b\n");
      const interrupted = trigger
        .request("repo.agentRuntime.sessions.await", {
          repo: { repoId },
          payload: { runtimeSessionIds: [sessionId] },
        })
        .then(
          () => "unexpected-reply",
          (error: unknown) => (error as { code?: string }).code,
        );
      // No status probes or other RPCs here: those would conceal the missing trigger.
      await bounded(successorStarted.promise, "parked drift observation did not start the successor");
      assert.equal(await interrupted, "daemon_closed", "connection close is the existing retryable handoff signal");
      assert.ok(
        readDaemonLifecycleRecords(userRoot, repoId).some(
          (entry) => entry.event === "process_exit" && entry.outcome === "build_superseded",
        ),
      );
      const code = await bounded(cliExit, "CLI did not reconnect and settle", 30_000);
      assert.equal(code, 0, `${stderr}\n${stdout}`);
      const receipt = JSON.parse(stdout);
      assert.equal(receipt.outcome, "succeeded");
      assert.equal(receipt.runtimeSessionId, sessionId);
      assert.ok(successorReads > 0, "the same CLI must read the successor");
    } finally {
      cli?.kill("SIGKILL");
      trigger?.close();
      await old?.stop();
      await successorStart;
      await replacement?.stop();
      removeTempRepository(parent);
    }
  });

  test("observed drift rechecks a queued write without another request or status notification", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-drain-quiet-queue-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "quiet-queue",
      runtimeFile = path.join(parent, "runtime/dist/daemon/src/runtime.js"),
      marker = path.join(parent, "runtime/dist/build-id.txt"),
      attached = deferred(),
      queueObserved = deferred(),
      superseded = deferred();
    mkdirSync(path.dirname(runtimeFile), { recursive: true });
    writeFileSync(runtimeFile, "// fixture runtime\n");
    writeFileSync(marker, "build-a\n");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    for (const args of [
      ["init", "--quiet"],
      ["config", "user.name", "Daemon Drain Test"],
      ["config", "user.email", "drain@example.invalid"],
      ["add", "harness"],
      ["commit", "--quiet", "-m", "fixture"],
    ])
      execFileSync("git", ["-C", rootDir, ...args]);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
    let daemon: RunningDaemon | undefined,
      client: JsonRpcLineClient | undefined,
      pendingWrites = 0,
      closing = false,
      queueReads = 0;
    try {
      daemon = running(
        await startDaemon({
          daemonId: repoId,
          userRoot,
          runtimeFile,
          onSupersededExit: () => superseded.resolve(),
          openCell: async (input) => {
            const cell = await openBootstrappedRepoCell(input);
            setImmediate(() => attached.resolve());
            return {
              ...cell,
              status: () => {
                if (pendingWrites > 0) {
                  queueReads++;
                  queueObserved.resolve();
                }
                return { ...cell.status(), queueDepth: cell.status().queueDepth + pendingWrites };
              },
              close: async () => {
                closing = true;
                await cell.close();
              },
            };
          },
        }),
      );
      await bounded(attached.promise, "repository did not attach");
      client = await openDaemonJsonRpcClientAt(daemon.endpoint, 2_000);
      context.mock.timers.enable({ apis: ["setInterval"] });
      pendingWrites = 1;
      writeFileSync(marker, "build-b\n");
      await client.request("daemon.status", {});
      await bounded(queueObserved.promise, "drain did not inspect the queue");
      await new Promise((resolve) => setImmediate(resolve));
      const initialReads = queueReads;
      context.mock.timers.tick(5_000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(closing, false, "elapsed time must never force a pending write to close");
      assert.ok(queueReads > initialReads, "a blocked drain must recheck independently of RPC completion");
      pendingWrites = 0;
      // Intentionally emit no onStatus event: the lifecycle must make bounded progress itself.
      context.mock.timers.tick(1_000);
      await bounded(superseded.promise, "empty queue did not permit supersession without another RPC");
      assert.equal(closing, true);
    } finally {
      pendingWrites = 0;
      client?.close();
      await daemon?.stop();
      context.mock.timers.reset();
      removeTempRepository(parent);
    }
  });
});
