// harness-test-tier: integration
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import net, { connect, createServer } from "node:net";
import os, { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { detachedProcessOptions } from "@harness-anything/daemon/internal/process-port";
import {
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  seedSettingsEvent,
} from "../../daemon/test/repo-settings.fixture.ts";
import { runGuiLaunch, type GuiLaunchDependencies } from "../src/cli/gui-launch.ts";
import { emit } from "../src/index.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import {
  git,
  gitLedgerWriter,
  residentCliFixture,
  run,
  runMaybe,
  setup,
  stop,
  trackLedgerReaders,
} from "./daemon-multi-repo-lifecycle-cli.fixtures.ts";
import { createInterface } from "node:readline";
import { requestDaemonShutdownAt } from "@harness-anything/daemon/internal/client/local-json-rpc-shutdown";
import { daemonPidPath, daemonSingletonLockPath } from "@harness-anything/daemon/internal/daemon-singleton";
import { currentDaemonProtocolVersion } from "@harness-anything/daemon/internal/protocol/version";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { cliCapabilities } from "../src/cli/thin-command-help.ts";

const cli = path.resolve("packages/cli/src/index.ts");

test("daemon process port hides detached startup windows", () => {
  assert.deepEqual(detachedProcessOptions, { detached: true, stdio: "ignore", windowsHide: true });
});

// harness-contract: cli.missing-daemon-no-fallback
test("daemon-missing write rejects without autostart or local fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-no-daemon-"));
  try {
    // The pid/dir assertions prove that rejection does not autostart. Timing is observed by
    // the nightly daemon soak lane because scheduler load makes a PR wall-clock verdict flaky.
    const result = spawnSync(
      process.execPath,
      [path.resolve("packages/cli/src/index.ts"), "--root", root, "--json", "task", "create", "--title", "No daemon"],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: path.join(root, ".home"), HARNESS_DAEMON_USER_ROOT: path.join(root, "user") },
      },
    );
    const receipt = JSON.parse(result.stdout) as { ok: boolean; error: { code: string } };
    assert.notEqual(result.status, 0);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error.code, "daemon_unavailable");
    assert.equal(existsSync(path.join(root, "harness")), false);
    assert.equal(existsSync(path.join(root, ".harness")), false);
    assert.equal(
      existsSync(path.join(root, "user", "daemon-default.pid")),
      false,
      "an unregistered workspace must not launch a daemon",
    );
  } finally {
    removeTempRepository(root);
  }
});

test("daemon-missing doc submit is explicitly rejected without a local Git or scan fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-no-doc-daemon-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.resolve("packages/cli/src/index.ts"),
        "--root",
        root,
        "--json",
        "doc",
        "sync",
        "--submit",
        "--task",
        "task-1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: path.join(root, ".home"), HARNESS_DAEMON_USER_ROOT: path.join(root, "user") },
      },
    );
    const receipt = JSON.parse(result.stdout) as { ok: boolean; error: { code: string } };
    assert.notEqual(result.status, 0);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.error.code, "daemon_unavailable");
    assert.equal(existsSync(path.join(root, "harness")), false);
    assert.equal(existsSync(path.join(root, ".harness")), false);
    assert.equal(
      existsSync(path.join(root, "user", "daemon-default.pid")),
      false,
      "an unregistered workspace must not launch a daemon",
    );
  } finally {
    removeTempRepository(root);
  }
});

test("daemon-missing preset run rejects promptly without child or direct fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-no-preset-daemon-"));
  try {
    const result = spawnSync(
        process.execPath,
        [
          path.resolve("packages/cli/src/index.ts"),
          "--root",
          root,
          "--json",
          "script",
          "run",
          "preset:user-canary/check",
          "--idempotency-key",
          "once",
          "--inputs",
          "{}",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, HOME: path.join(root, ".home"), HARNESS_DAEMON_USER_ROOT: path.join(root, "user") },
        },
      ),
      receipt = JSON.parse(result.stdout) as { error: { code: string } };
    assert.notEqual(result.status, 0);
    assert.equal(receipt.error.code, "daemon_unavailable");
    assert.equal(existsSync(path.join(root, ".harness")), false);
    assert.equal(
      existsSync(path.join(root, "user", "daemon-default.pid")),
      false,
      "an unregistered workspace must not launch a daemon",
    );
  } finally {
    removeTempRepository(root);
  }
});

test("GUI launch points an npm CLI without the optional GUI at the desktop release", async () => {
  const output = await captureGuiOutput(() =>
    runGuiLaunch(["gui", "--json"], { resolveGuiPackageRoot: () => undefined }, emit),
  );
  const receipt = JSON.parse(output.stdout) as {
    ok: boolean;
    code: string;
    error: { code: string };
    diagnostic: { kind: string; expectation: string };
  };
  assert.equal(output.status, 1);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, "gui_unavailable");
  assert.equal(receipt.error.code, "gui_unavailable");
  assert.equal(receipt.diagnostic.kind, "validation");
  assert.match(receipt.diagnostic.expectation, /github\.com\/FairladyZ625\/harness-anything\/releases/u);
  assert.match(receipt.diagnostic.expectation, /npm install -g @harness-anything\/gui/u);
});

test("GUI launch reports a missing Electron runtime with its one-line remedy", async () => {
  const fixture = makeGuiFixture();
  try {
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({
            remedy:
              "The Electron runtime was not downloaded (its install script did not run). " +
              "Run `node /electron/install.js`, then retry `ha gui`.",
          }),
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as {
      ok: boolean;
      code: string;
      error: { code: string };
      diagnostic: { kind: string; expectation: string };
    };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "electron_unavailable");
    assert.equal(receipt.error.code, "electron_unavailable");
    assert.equal(receipt.diagnostic.kind, "validation");
    assert.match(receipt.diagnostic.expectation, /node \/electron\/install\.js/u);
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch reports a missing renderer bundle before daemon acquisition", async () => {
  const fixture = makeGuiFixture();
  try {
    rmSync(path.join(fixture.root, "dist/index.html"));
    let daemonAcquisitions = 0;
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async () => {
            daemonAcquisitions += 1;
            return { ok: true, hint: "reachable", attempts: 0 };
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as {
      ok: boolean;
      code: string;
      error: { code: string };
      diagnostic: { kind: string; expectation: string };
    };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "gui_build_failed");
    assert.equal(receipt.error.code, "gui_build_failed");
    assert.equal(receipt.diagnostic.kind, "validation");
    assert.match(receipt.diagnostic.expectation, /[\\/]dist[\\/]index\.html/u);
    assert.match(receipt.diagnostic.expectation, /reinstall @harness-anything\/gui/u);
    assert.equal(daemonAcquisitions, 0, "a missing GUI bundle must not start the daemon");
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch rejects unknown modes and a missing root before side effects", async () => {
  const fixture = makeGuiFixture();
  try {
    let sideEffects = 0;
    const dependencies: GuiLaunchDependencies = {
      guiPackageRoot: fixture.root,
      resolveElectronRuntime: () => {
        sideEffects += 1;
        return { binary: "/electron", remedy: "unused" };
      },
      ensureDaemon: async () => {
        sideEffects += 1;
        return { ok: true, hint: "reachable", attempts: 0 };
      },
    };
    for (const argv of [
      ["gui", "--mode", "dev", "--json"],
      ["gui", "--root", "--json"],
    ]) {
      const output = await captureGuiOutput(() => runGuiLaunch(argv, dependencies, emit)),
        receipt = JSON.parse(output.stdout) as { code: string };
      assert.equal(output.status, 2);
      assert.ok(["unsupported_command", "missing_field"].includes(receipt.code));
    }
    assert.equal(sideEffects, 0, "invalid GUI arguments must be rejected before probing Electron, build, or daemon");
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch refuses a GUI package whose preload bundle is missing", async () => {
  const fixture = makeGuiFixture();
  try {
    rmSync(path.join(fixture.root, "dist-electron/electron-preload.cjs"));
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          startDetached: () => {
            throw new Error("a GUI without its preload bridge must never be launched");
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as {
      ok: boolean;
      code: string;
      error: { code: string };
      diagnostic: { kind: string; expectation: string };
    };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "gui_build_failed");
    assert.equal(receipt.diagnostic.kind, "validation");
    assert.match(receipt.diagnostic.expectation, /[\\/]dist-electron[\\/]electron-preload\.cjs/u);
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch refuses a GUI package whose bundled main process is missing", async () => {
  const fixture = makeGuiFixture();
  try {
    rmSync(path.join(fixture.root, "dist-electron/electron-main.js"));
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          startDetached: () => {
            throw new Error("a GUI without its packaged main process must never be launched");
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as { code: string; diagnostic: { expectation: string } };
    assert.equal(output.status, 1);
    assert.equal(receipt.code, "gui_build_failed");
    assert.match(receipt.diagnostic.expectation, /[\\/]dist-electron[\\/]electron-main\.js/u);
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch acquires the daemon then starts Electron detached without a dev renderer", async () => {
  const fixture = makeGuiFixture(),
    userRoot = mkdtempSync(path.join(tmpdir(), "ha-gui-launch-user-")),
    calls: Array<{
      command: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      outputPath?: string;
      cwd?: string;
      windowsHide?: boolean;
    }> = [];
  try {
    process.env.ELECTRON_RENDERER_URL = "http://127.0.0.1:5173";
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async (invokingRoot) => {
            assert.equal(invokingRoot, process.cwd(), "daemon autostart must be rooted at the workspace being opened");
            return { ok: true, hint: "daemon is reachable", attempts: 0 };
          },
          startDetached: (command, args, env, outputPath, cwd, windowsHide) => {
            calls.push({ command, args, env, outputPath, cwd, windowsHide });
            const [host, rawPort] = String(env.HARNESS_GUI_LAUNCH_ADDR ?? "").split(":");
            const sock = connect({ host, port: Number(rawPort) }, () => {
              sock.end(
                `${JSON.stringify({ token: env.HARNESS_GUI_LAUNCH_TOKEN, ok: true, mode: "window", pid: 42 })}\n`,
              );
            });
            return { pid: 42, on() {} } as unknown as ReturnType<NonNullable<GuiLaunchDependencies["startDetached"]>>;
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as {
      schema: string;
      command: string;
      outcome: string;
      ok: boolean;
      pid: number;
      log: string;
      summary: string;
    };
    assert.equal(output.status, 0);
    assert.equal(receipt.schema, "command-receipt/v2");
    assert.equal(receipt.command, "gui");
    assert.equal(receipt.outcome, "applied");
    assert.equal(receipt.ok, true);
    assert.equal(receipt.pid, 42);
    assert.equal(calls[0]?.command, "/electron");
    assert.equal(calls[0]?.windowsHide, false, "the GUI launch must allow its native window to be shown");
    assert.deepEqual(calls[0]?.args, [path.join(fixture.root, "dist-electron/electron-main.js")]);
    const logPath = path.join(userRoot, "logs", "gui-default.log");
    assert.equal(
      calls[0]?.outputPath,
      logPath,
      "the shell's stdout/stderr must be wired to a log file instead of being discarded",
    );
    assert.equal(calls[0]?.cwd, fixture.root, "the shell must run from the GUI package it resolved");
    assert.equal(receipt.log, logPath, "the receipt must point the user at the startup log");
    assert.ok(
      receipt.summary.includes(logPath),
      "the human-readable summary must name the log path so startup failures are diagnosable",
    );
    const spawnedEnv = calls[0]?.env as NodeJS.ProcessEnv;
    assert.equal(
      spawnedEnv.ELECTRON_RENDERER_URL,
      undefined,
      "the dev renderer origin must not survive into a packaged launch",
    );
    assert.equal(spawnedEnv.ELECTRON_RUN_AS_NODE, undefined, "node mode would start the main process without a window");
    assert.equal(spawnedEnv.HARNESS_GUI_ROOT, process.cwd(), "the shell must be told which workspace to open");
  } finally {
    delete process.env.ELECTRON_RENDERER_URL;
    delete process.env.ELECTRON_RUN_AS_NODE;
    delete process.env.HARNESS_DAEMON_USER_ROOT;
    removeTempRepository(fixture.root);
    removeTempRepository(userRoot);
  }
});

test("GUI launch rejects when Electron exits before opening a visible window and surfaces the log tail", async () => {
  const fixture = makeGuiFixture();
  const userRoot = mkdtempSync(path.join(tmpdir(), "harness-gui-exit-"));
  try {
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async () => ({ ok: true, hint: "daemon is reachable", attempts: 0 }),
          startDetached: (_command, _args, _env, outputPath) => {
            if (outputPath) {
              mkdirSync(path.dirname(outputPath), { recursive: true });
              writeFileSync(outputPath, "os_crypt_win: Access denied\nFatal GUI init error\n");
            }
            const emitter = new EventEmitter() as EventEmitter & { pid?: number };
            emitter.pid = 7300;
            setImmediate(() => emitter.emit("exit", 0, null));
            return emitter as unknown as ReturnType<NonNullable<GuiLaunchDependencies["startDetached"]>>;
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as { ok: boolean; code: string; diagnostic?: { expectation?: string } };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "gui_launch_failed");
    assert.match(
      String(receipt.diagnostic?.expectation ?? ""),
      /exited with code 0 before opening a visible GUI window/u,
    );
    assert.match(String(receipt.diagnostic?.expectation ?? ""), /Fatal GUI init error/u);
  } finally {
    delete process.env.HARNESS_DAEMON_USER_ROOT;
    removeTempRepository(fixture.root);
    removeTempRepository(userRoot);
  }
});

test("GUI launch surfaces Session 0 or window-visibility failures reported over the readiness channel", async () => {
  const fixture = makeGuiFixture();
  const userRoot = mkdtempSync(path.join(tmpdir(), "harness-gui-vis-fail-"));
  try {
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async () => ({ ok: true, hint: "daemon is reachable", attempts: 0 }),
          startDetached: (_command, _args, env) => {
            const [host, rawPort] = String(env.HARNESS_GUI_LAUNCH_ADDR ?? "").split(":");
            const sock = connect({ host, port: Number(rawPort) }, () => {
              sock.end(
                `${JSON.stringify({
                  token: env.HARNESS_GUI_LAUNCH_TOKEN,
                  ok: false,
                  reason: "non_interactive_windows_session",
                  detail: "Cannot display a desktop GUI window in non-interactive Windows Session 0.",
                })}\n`,
              );
            });
            const emitter = new EventEmitter() as EventEmitter & { pid?: number };
            emitter.pid = 7301;
            sock.once("close", () => emitter.emit("exit", 1, null));
            return emitter as unknown as ReturnType<NonNullable<GuiLaunchDependencies["startDetached"]>>;
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as { ok: boolean; code: string; diagnostic?: { expectation?: string } };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "gui_launch_failed");
    assert.match(String(receipt.diagnostic?.expectation ?? ""), /non-interactive Windows Session 0/u);
  } finally {
    delete process.env.HARNESS_DAEMON_USER_ROOT;
    removeTempRepository(fixture.root);
    removeTempRepository(userRoot);
  }
});

test("GUI launch reports activated existing window pid on second-instance signal and tracks explicit --root", async () => {
  const fixture = makeGuiFixture();
  const userRoot = mkdtempSync(path.join(tmpdir(), "harness-gui-second-inst-"));
  const explicitRepo = mkdtempSync(path.join(tmpdir(), "harness-gui-explicit-"));
  try {
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    let observedExplicit = "";
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json", "--root", explicitRepo],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async () => ({ ok: true, hint: "daemon is reachable", attempts: 0 }),
          startDetached: (_command, _args, env) => {
            observedExplicit = String(env.HARNESS_GUI_ROOT_EXPLICIT ?? "");
            const [host, rawPort] = String(env.HARNESS_GUI_LAUNCH_ADDR ?? "").split(":");
            const sock = connect({ host, port: Number(rawPort) }, () => {
              sock.end(
                `${JSON.stringify({
                  token: env.HARNESS_GUI_LAUNCH_TOKEN,
                  ok: true,
                  mode: "second_instance",
                  pid: 9876,
                })}\n`,
              );
            });
            return { pid: 4321, once() {}, removeListener() {}, on() {} } as unknown as ReturnType<
              NonNullable<GuiLaunchDependencies["startDetached"]>
            >;
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as { ok: boolean; pid: number; summary: string };
    assert.equal(output.status, 0);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.pid, 9876);
    assert.match(receipt.summary, /activated existing window \(pid 9876\)/u);
    assert.equal(observedExplicit, "1");
  } finally {
    delete process.env.HARNESS_DAEMON_USER_ROOT;
    removeTempRepository(fixture.root);
    removeTempRepository(userRoot);
    removeTempRepository(explicitRepo);
  }
});

test("GUI launch rejects when the spawned Electron never yields a pid", async () => {
  const fixture = makeGuiFixture();
  try {
    // spawn surfaces a missing or unusable binary asynchronously, so it never throws here; an
    // absent pid is the only synchronous witness, and reporting ok would hand back a dead GUI.
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/nonexistent-electron", remedy: "unused" }),
          ensureDaemon: async () => ({ ok: true, hint: "daemon is reachable", attempts: 0 }),
          startDetached: () =>
            ({ pid: undefined, on() {} }) as unknown as ReturnType<NonNullable<GuiLaunchDependencies["startDetached"]>>,
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as { ok: boolean; code: string };
    assert.equal(output.status, 1);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.code, "gui_launch_failed");
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("GUI launch does not spawn Electron when CLI daemon acquisition is refused", async () => {
  const fixture = makeGuiFixture();
  try {
    let electronSpawns = 0;
    const output = await captureGuiOutput(() =>
      runGuiLaunch(
        ["gui", "--json"],
        {
          guiPackageRoot: fixture.root,
          resolveElectronRuntime: () => ({ binary: "/electron", remedy: "unused" }),
          ensureDaemon: async () => ({
            ok: false,
            code: "daemon_start_noncanonical_checkout",
            hint: "fixture canonical-only refusal",
            attempts: 0,
          }),
          startDetached: () => {
            electronSpawns += 1;
            throw new Error("daemon refusal must prevent Electron launch");
          },
        },
        emit,
      ),
    );
    const receipt = JSON.parse(output.stdout) as {
      code: string;
      error: { code: string };
      diagnostic: { kind: string; expectation: string };
    };
    assert.equal(output.status, 1);
    assert.equal(receipt.code, "daemon_start_noncanonical_checkout");
    assert.equal(receipt.error.code, "daemon_start_noncanonical_checkout");
    assert.equal(receipt.diagnostic.kind, "validation");
    assert.match(receipt.diagnostic.expectation, /fixture canonical-only refusal/u);
    assert.equal(electronSpawns, 0);
  } finally {
    removeTempRepository(fixture.root);
  }
});

test("the gui command reaches the launcher through the CLI entry", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gui-route-"));
  try {
    const result = spawnSync(process.execPath, [path.resolve("packages/cli/src/index.ts"), "gui", "--json"], {
      encoding: "utf8",
      cwd: root,
      env: {
        ...process.env,
        HOME: path.join(root, ".home"),
        HARNESS_ACTOR: "agent:runtime-session:gui-route-test",
      },
    });
    const receipt = JSON.parse(result.stdout) as { command: string };
    assert.equal(receipt.command, "gui", "argv routing must reach the launcher, not the daemon command parser");
  } finally {
    removeTempRepository(root);
  }
});

test("ha gui --help documents repository context and attach-only daemon ownership", () => {
  const result = spawnSync(process.execPath, [path.resolve("packages/cli/src/index.ts"), "gui", "--help"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ha gui \[--browser \[--parent-origin <origin>\]\] \[--root <path>\]/u);
  assert.match(result.stdout, /optional @harness-anything\/gui package/u);
  assert.match(result.stdout, /older than the sources is rebuilt/u);
  assert.match(result.stdout, /never stops the daemon/u);
  assert.match(result.stdout, /GUI never respawns a stopped daemon/u);
  assert.match(result.stdout, /embedding is denied by default/u);
  assert.match(result.stdout, /never RPC authentication/u);
});

function makeGuiFixture(): { root: string } {
  // The fixture directory stands in for an installed @harness-anything/gui package root
  // carrying the artifacts its npm tarball ships: renderer, preload, and bundled main.
  const root = mkdtempSync(path.join(tmpdir(), "ha-gui-launch-"));
  mkdirSync(path.join(root, "dist"), { recursive: true });
  mkdirSync(path.join(root, "dist-electron"), { recursive: true });
  writeFileSync(path.join(root, "dist/index.html"), "<!doctype html>\n");
  writeFileSync(path.join(root, "dist-electron/electron-preload.cjs"), "\n");
  writeFileSync(path.join(root, "dist-electron/electron-main.js"), "\n");
  return { root };
}

async function captureGuiOutput(
  run: () => Promise<number>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const stdout: string[] = [],
    stderr: string[] = [],
    log = console.log,
    error = console.error;
  console.log = (...args: unknown[]) => stdout.push(args.join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.join(" "));
  try {
    return { status: await run(), stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("a CLI write returns its daemon receipt after one command round trip and keeps its exit code", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-write-round-trip-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "write-round-trip",
    socketPath = localUserDaemonEndpoint(userRoot, "default");
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  for (const args of [
    ["init", "--quiet"],
    ["add", "harness"],
    ["commit", "--quiet", "-m", "fixture"],
  ])
    execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
  seedSettingsEvent({ rootDir: root, repoId });
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  const accepted = {
      schema: "command-receipt/v2",
      ok: true,
      command: "task-create",
      outcome: "applied",
      status: "accepted_durable",
      opId: "op-accepted",
      summary: "task-create: applied",
      git: { state: "pending", cut: null, commitSha: null },
      worktree: { state: "pending", cut: null },
    },
    rejected = {
      schema: "command-receipt/v2",
      ok: false,
      command: "task-create",
      outcome: "op_rejected",
      status: "rejected",
      opId: "op-rejected",
      code: "invalid_field",
      nextAction: "Fix the title.",
    };
  const methods: string[] = [],
    actions: Record<string, unknown>[] = [];
  let reply: Record<string, unknown> = accepted;
  const server = createServer((socket) => {
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += String(chunk);
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const request = JSON.parse(buffered.slice(0, newline)) as {
          readonly id: number;
          readonly method: string;
          readonly params?: { readonly payload?: { readonly action?: Record<string, unknown> } };
        };
        buffered = buffered.slice(newline + 1);
        if (request.method !== "protocol.hello") {
          methods.push(request.method);
          if (request.params?.payload?.action) actions.push(request.params.payload.action);
        }
        const result = request.method === "protocol.hello" ? fixtureDaemonHello() : reply;
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      }
    });
  });
  try {
    mkdirSync(path.dirname(socketPath), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const written = await spawnCli(root, userRoot, ["task", "create", "--title", "One round trip"]);
    assert.equal(written.status, 0, `${written.stderr}\n${written.stdout}`);
    assert.deepEqual(JSON.parse(written.stdout), accepted);
    assert.deepEqual(methods, ["repo.task.create"]);

    methods.length = 0;
    actions.length = 0;
    const previewed = await spawnCli(root, userRoot, ["decision", "rematerialize", "--all", "--dry-run"]);
    assert.equal(previewed.status, 0, `${previewed.stderr}\n${previewed.stdout}`);
    assert.deepEqual(methods, ["repo.task.run"]);
    assert.deepEqual(actions, [{ kind: "decision-rematerialize", all: true, dryRun: true }]);

    methods.length = 0;
    actions.length = 0;
    const bodyFile = path.join(root, "pr-body.md"),
      body = "# Repository convention\n\nLiteral `$()` and Unicode 交付.\n";
    writeFileSync(bodyFile, body);
    const pushed = await spawnCli(root, userRoot, ["task", "push", "task-1", "--body-file", "pr-body.md"]);
    assert.equal(pushed.status, 0, `${pushed.stderr}\n${pushed.stdout}`);
    assert.deepEqual(methods, ["repo.task.run"]);
    assert.deepEqual(actions, [{ kind: "task-push", taskId: "task-1", body }]);
    methods.length = 0;
    const missing = await spawnCli(root, userRoot, ["task", "push", "task-1", "--body-file", "missing"]);
    assert.notEqual(missing.status, 0);
    assert.deepEqual(methods, [], "an unreadable local body never reaches the daemon");

    methods.length = 0;
    reply = rejected;
    const refused = await spawnCli(root, userRoot, ["task", "create", "--title", "Refused"]);
    assert.equal(refused.status, 1, `${refused.stderr}\n${refused.stdout}`);
    assert.equal((JSON.parse(refused.stdout) as { readonly code?: unknown }).code, "invalid_field");
    assert.deepEqual(methods, ["repo.task.create"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeTempRepository(parent);
  }
});

// doc show --raw exists so its stdout can be hashed against the on-disk file: receipt decoration
// (acceptance/projection lines) would break that comparison, so the raw path must be byte-exact.
test("doc show --raw writes the document body verbatim and keeps decorated output for plain show", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-doc-show-raw-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "doc-show-raw",
    socketPath = localUserDaemonEndpoint(userRoot, "default"),
    body = "# Raw Doc\n\nverbatim body with trailing newline\n",
    target = path.join(root, "harness/context/raw.md");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  for (const args of [
    ["init", "--quiet"],
    ["add", "harness"],
    ["commit", "--quiet", "-m", "fixture"],
  ])
    execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args]);
  seedSettingsEvent({ rootDir: root, repoId });
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  let transfer = 0;
  const descriptorFiles: string[] = [];
  const actions: Record<string, unknown>[] = [];
  const server = createServer((socket) => {
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += String(chunk);
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const request = JSON.parse(buffered.slice(0, newline)) as {
          readonly id: number;
          readonly method: string;
          readonly params?: { readonly payload?: { readonly action?: Record<string, unknown> } };
        };
        buffered = buffered.slice(newline + 1);
        if (request.method === "repo.task.read" && request.params?.payload?.action)
          actions.push(request.params.payload.action);
        const result =
          request.method === "protocol.hello"
            ? fixtureDaemonHello()
            : request.params?.payload?.action?.offset !== undefined
              ? {
                  schema: "command-receipt/v2",
                  ok: true,
                  command: "doc-show",
                  outcome: "applied",
                  evidence: Buffer.from("Raw").toString("base64"),
                  evidenceEncoding: "base64",
                }
              : (() => {
                  const evidenceFile = path.join(parent, `doc-${transfer++}.sealed`);
                  writeFileSync(evidenceFile, body);
                  writeFileSync(evidenceFile.replace(/\.sealed$/u, ".json"), "{}\n");
                  descriptorFiles.push(evidenceFile);
                  return {
                    schema: "command-receipt/v2",
                    ok: true,
                    command: "doc-show",
                    outcome: "applied",
                    evidenceFile,
                    evidenceSize: Buffer.byteLength(body),
                    evidenceContentEncoding: "utf8",
                    versionWarning: {
                      centerBuildCommit: "center-build",
                      localBuildCommit: "edge-build",
                      upgradeCommand: "ha edge upgrade",
                    },
                  };
                })();
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      }
    });
  });
  const spawnRaw = (args: readonly string[]) => {
    const {
      HARNESS_ACTOR: _actor,
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repoId,
      HARNESS_DAEMON_ID: _daemonId,
      ...base
    } = process.env;
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, "--root", root, ...args], {
        env: { ...base, HOME: path.join(root, ".home"), HARNESS_DAEMON_USER_ROOT: userRoot },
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
  };
  try {
    mkdirSync(path.dirname(socketPath), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const raw = await spawnRaw(["doc", "show", "--path", "context/raw.md", "--raw"]);
    assert.equal(raw.status, 0, `${raw.stderr}\n${raw.stdout}`);
    assert.equal(raw.stdout, body, "raw output must be the body byte-for-byte, no receipt decoration");
    assert.doesNotMatch(raw.stderr, /WARNING version mismatch|upgrade with git pull/u);
    assert.equal(existsSync(descriptorFiles[0]!), false, "raw consumption removes the sealed descriptor");
    assert.equal(existsSync(descriptorFiles[0]!.replace(/\.sealed$/u, ".json")), false);
    assert.equal(
      createHash("sha256").update(raw.stdout).digest("hex"),
      createHash("sha256").update(readFileSync(target)).digest("hex"),
    );
    assert.deepEqual(actions[0], {
      kind: "doc-show",
      path: "context/raw.md",
      pathCoordinate: "workspace",
      raw: true,
    });

    const decorated = await spawnRaw(["doc", "show", "--path", "context/raw.md"]);
    assert.equal(decorated.status, 0, `${decorated.stderr}\n${decorated.stdout}`);
    assert.equal(decorated.stdout, `${body}\n`, "plain doc show streams the body without a compatible-build warning");
    assert.equal(decorated.stderr, "");
    assert.equal(existsSync(descriptorFiles[1]!), false, "plain consumption removes the sealed descriptor");
    assert.equal(existsSync(descriptorFiles[1]!.replace(/\.sealed$/u, ".json")), false);
    assert.deepEqual(actions[1], {
      kind: "doc-show",
      path: "context/raw.md",
      pathCoordinate: "workspace",
    });

    const json = await spawnRaw(["--json", "doc", "show", "--path", "context/raw.md"]);
    assert.equal(json.status, 0, `${json.stderr}\n${json.stdout}`);
    const receipt = JSON.parse(json.stdout) as {
      readonly evidenceFile?: unknown;
      readonly versionWarning?: { readonly centerBuildCommit?: unknown };
    };
    assert.equal(receipt.evidenceFile, descriptorFiles[2]);
    assert.equal(receipt.versionWarning?.centerBuildCommit, "center-build");
    assert.equal(existsSync(descriptorFiles[2]!), true, "JSON mode hands the descriptor to its caller");
    assert.equal(existsSync(descriptorFiles[2]!.replace(/\.sealed$/u, ".json")), true);
    assert.deepEqual(actions[2], {
      kind: "doc-show",
      path: "context/raw.md",
      pathCoordinate: "workspace",
    });
    const ranged = await spawnRaw([
      "doc",
      "show",
      "--path",
      "context/raw.md",
      "--raw",
      "--offset",
      "2",
      "--length",
      "3",
      "--content-sha256",
      "a".repeat(64),
      "--content-revision",
      "3",
    ]);
    assert.equal(ranged.status, 0, `${ranged.stderr}\n${ranged.stdout}`);
    assert.equal(ranged.stdout, "Raw");
    assert.deepEqual(actions[3], {
      kind: "doc-show",
      path: "context/raw.md",
      pathCoordinate: "workspace",
      raw: true,
      offset: 2,
      length: 3,
      contentSha256: "a".repeat(64),
      contentRevision: 3,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeTempRepository(parent);
  }
});

function spawnCli(
  root: string,
  userRoot: string,
  args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const {
    HARNESS_ACTOR: _actor,
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repoId,
    HARNESS_DAEMON_ID: _daemonId,
    ...base
  } = process.env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--root", root, "--json", ...args], {
      env: { ...base, HOME: path.join(root, ".home"), HARNESS_DAEMON_USER_ROOT: userRoot },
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
    child.on("close", (status) => resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

describe("daemon-multi-repo-lifecycle-cli-overlays", () => {
  const resident = residentCliFixture();

  test("U-12 Configure-Verify failure keeps the canonical publication and returns an honest partial receipt", async (t) => {
    const fixture = await resident.setup(t),
      ledgerReaders = trackLedgerReaders(),
      configPath = path.join(fixture.alpha, "harness/harness.yaml"),
      overlayPath = path.join(fixture.alpha, "harness/governance/task-scaffold.json");
    t.after(() => removeTempRepository(fixture.root));
    try {
      writeFileSync(
        configPath,
        "layout:\n  authoredRoot: harness\nsettings:\n  defaultVertical: software/coding\n  defaultPreset: standard-task\n  defaultProfile: baseline\n  locale: en-US\n  scaffolds:\n    task: governance/task-scaffold.json\n    repository: governance/repository-scaffold.json\n",
      );
      mkdirSync(path.dirname(overlayPath), { recursive: true });
      writeFileSync(overlayPath, "{}\n");
      git(fixture.alpha, "add", "harness");
      git(fixture.alpha, "commit", "--quiet", "-m", "invalid task overlay");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const before = git(fixture.alpha, "rev-parse", "HEAD"),
        result = await runMaybe(fixture.alpha, fixture.userRoot, [
          "init",
          "--repo-id",
          fixture.repoId,
          "--person-id",
          "owner",
          "--display-name",
          "Owner",
        ]),
        ledgerRoot = path.join(fixture.alpha, "harness");
      assert.notEqual(result.status, 0);
      assert.equal(result.receipt.outcome, "partial");
      assert.equal((result.receipt.error as { code?: string }).code, "configure_verify_failed");
      assert.match(String((result.receipt.error as { hint?: string }).hint), /^init Configure-Verify smoke failed:/u);
      assert.equal((result.receipt.publication as { ok: boolean }).ok, true);
      assert.match(String(result.receipt.commit), /^[0-9a-f]{40}$/u);
      assert.equal(git(fixture.alpha, "rev-parse", "HEAD"), before);
      assert.equal((result.receipt.created as string[]).length > 0, true);
      assert.match(String(result.receipt.next), /daemon status/u);
      const stream = ledgerReaders.open(fixture.alpha, fixture.repoId).read();
      assert.equal(
        git(ledgerRoot, "ls-tree", "-r", "--name-only", "HEAD")
          .split("\n")
          .some((target) => target.startsWith("tasks/")),
        false,
      );
      // Settings, vertical, scaffold documents, and the two remaining builtin schedules.
      assert.equal(stream.revision, 5);
      assert.equal(stream.events[0]?.schema, "settings-event/v1");
      assert.equal(stream.events[1]?.schema, "vertical-declaration-event/v1");
      assert.equal(stream.events[2]?.schema, "doc-event/v1");
    } finally {
      await resident.release(fixture.root);
      await ledgerReaders.drain();
      removeTempRepository(fixture.root);
    }
  });

  test("existing c606 pair upgrades additively and explicit name is the only config byte change", async (t) => {
    const fixture = await resident.setup(t);
    t.after(() => removeTempRepository(fixture.root));
    try {
      const configPath = path.join(fixture.alpha, "harness/harness.yaml"),
        peoplePath = path.join(fixture.alpha, "harness/people.yaml"),
        originalConfig = readFileSync(configPath, "utf8"),
        originalPeople = readFileSync(peoplePath, "utf8");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const additive = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        fixture.repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.equal(additive.outcome, "applied");
      assert.deepEqual(additive.updated, []);
      assert.equal((additive.created as string[]).includes("harness/harness.yaml"), false);
      assert.equal((additive.created as string[]).includes("harness/people.yaml"), false);
      assert.equal(readFileSync(configPath, "utf8"), originalConfig);
      assert.equal(readFileSync(peoplePath, "utf8"), originalPeople);
      const named = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        fixture.repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
        "--name",
        "Alpha Project",
      ]);
      assert.equal(named.outcome, "applied");
      assert.deepEqual(named.created, []);
      assert.deepEqual(named.updated, ["harness/harness.yaml#name"]);
      assert.equal(readFileSync(configPath, "utf8"), `name: "Alpha Project"\n${originalConfig}`);
      assert.equal(readFileSync(peoplePath, "utf8"), originalPeople);
      const same = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        fixture.repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
        "--name",
        "Alpha Project",
      ]);
      assert.equal(same.outcome, "noop");
      assert.deepEqual(same.created, []);
      assert.deepEqual(same.updated, []);
      assert.equal(same.commit, null);
      assert.equal(readFileSync(configPath, "utf8"), `name: "Alpha Project"\n${originalConfig}`);
      const renamed = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        fixture.repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
        "--name",
        "Renamed",
      ]);
      assert.deepEqual(renamed.updated, ["harness/harness.yaml#name"]);
      assert.equal(readFileSync(configPath, "utf8"), `name: "Renamed"\n${originalConfig}`);
    } finally {
      await resident.release(fixture.root);
      removeTempRepository(fixture.root);
    }
  });

  test("an existing config without a legacy people file initializes through Keycloak", async (t) => {
    const fixture = await resident.setupEmpty(t, "partial");
    t.after(() => removeTempRepository(fixture.root));
    try {
      mkdirSync(path.join(fixture.repo, "harness"));
      const configPath = path.join(fixture.repo, "harness/harness.yaml"),
        config = "layout:\n  authoredRoot: harness\n";
      writeFileSync(configPath, config);
      assert.equal((await run(fixture.repo, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const initialized = await run(fixture.repo, fixture.userRoot, [
        "init",
        "--repo-id",
        "partial",
        "--display-name",
        "Owner",
      ]);
      assert.equal(initialized.ok, true);
      assert.equal(readFileSync(configPath, "utf8"), config);
      assert.equal(existsSync(path.join(fixture.repo, "harness/people.yaml")), false);
      assert.equal(existsSync(path.join(fixture.repo, "harness/context")), true);
    } finally {
      await resident.release(fixture.root);
      removeTempRepository(fixture.root);
    }
  });

  test("existing architecture assets remain byte-owned and a half model is not completed", async (t) => {
    const fixture = await resident.setup(t);
    t.after(() => removeTempRepository(fixture.root));
    try {
      const architectureRoot = path.join(fixture.alpha, "harness/context/architecture"),
        readme = "# Project Architecture\n\nProject-owned without builtin anchors.\n",
        manifest = '{"schema":"project-architecture/v1"}\n',
        nodes = '{"nodes":["owned"]}\n';
      mkdirSync(path.join(architectureRoot, "model"), { recursive: true });
      writeFileSync(path.join(architectureRoot, "README.md"), readme);
      writeFileSync(path.join(architectureRoot, "manifest.json"), manifest);
      writeFileSync(path.join(architectureRoot, "model/nodes.json"), nodes);
      git(fixture.alpha, "add", "harness/context/architecture");
      git(fixture.alpha, "commit", "--quiet", "-m", "partial architecture");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const initialized = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        fixture.repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.equal(readFileSync(path.join(architectureRoot, "README.md"), "utf8"), readme);
      assert.equal(readFileSync(path.join(architectureRoot, "manifest.json"), "utf8"), manifest);
      assert.equal(readFileSync(path.join(architectureRoot, "model/nodes.json"), "utf8"), nodes);
      assert.equal(existsSync(path.join(architectureRoot, "model/edges.json")), false);
      assert.equal(existsSync(path.join(architectureRoot, "view")), false);
      assert.equal((initialized.preserved as string[]).includes("harness/context/architecture/README.md"), true);
      assert.equal((initialized.drifted as string[]).includes("harness/context/architecture/README.md"), true);
    } finally {
      await resident.release(fixture.root);
      removeTempRepository(fixture.root);
    }
  });

  test("repository overlay is additive, preserves authored prose, and rejects an invalid plan before publication", async (t) => {
    const fixture = await setup(t);
    t.after(() => removeTempRepository(fixture.root));
    try {
      const custom = "# Existing Context\n\nOwned by the project.\n",
        customAgents = "# Existing Agents\n\nProject-owned.\n",
        customClaude = "# Existing Claude\n\nProject-owned.\n",
        config =
          "layout:\n  authoredRoot: harness\nsettings:\n  scaffolds:\n    task: governance/task-scaffold.json\n    repository: governance-repository-scaffold.json\n",
        people = readFileSync(path.join(fixture.alpha, "harness/people.yaml"), "utf8");
      mkdirSync(path.join(fixture.alpha, "harness/context"), { recursive: true });
      writeFileSync(path.join(fixture.alpha, "harness/context/README.md"), custom);
      writeFileSync(path.join(fixture.alpha, "AGENTS.md"), customAgents);
      writeFileSync(path.join(fixture.alpha, "CLAUDE.md"), customClaude);
      writeFileSync(
        path.join(fixture.alpha, "harness/templates-architecture.md"),
        "# Architecture\n\n## Purpose\n\nCustom.\n\n## Opt-in Boundary\n\nNo model.\n",
      );
      writeFileSync(
        path.join(fixture.alpha, "harness/templates-project.md"),
        "# Project\n\n## Project Notes\n\nCustom.\n",
      );
      writeFileSync(
        path.join(fixture.alpha, "harness/governance-repository-scaffold.json"),
        `${JSON.stringify({ schema: "repository-scaffold/v1", replaceTemplate: [{ slot: "repository.context.architecture", template: "templates-architecture.md" }], addDocument: [{ slot: "repository.context.project", path: "harness/context/project.md", template: "templates-project.md", requiredAnchors: ["## Project Notes"] }] })}\n`,
      );
      writeFileSync(path.join(fixture.alpha, "harness/harness.yaml"), config);
      git(fixture.alpha, "add", "harness", "AGENTS.md", "CLAUDE.md");
      git(fixture.alpha, "commit", "--quiet", "-m", "repository overlay");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const before = git(fixture.alpha, "rev-parse", "HEAD"),
        initialized = await run(fixture.alpha, fixture.userRoot, [
          "init",
          "--repo-id",
          "alpha",
          "--person-id",
          "owner",
          "--display-name",
          "Owner",
        ]);
      assert.equal(initialized.outcome, "applied");
      assert.equal(readFileSync(path.join(fixture.alpha, "harness/harness.yaml"), "utf8"), config);
      assert.equal(readFileSync(path.join(fixture.alpha, "harness/people.yaml"), "utf8"), people);
      assert.equal(readFileSync(path.join(fixture.alpha, "harness/context/README.md"), "utf8"), custom);
      assert.equal(readFileSync(path.join(fixture.alpha, "AGENTS.md"), "utf8"), customAgents);
      assert.equal(readFileSync(path.join(fixture.alpha, "CLAUDE.md"), "utf8"), customClaude);
      for (const target of ["harness/context/README.md", "AGENTS.md", "CLAUDE.md"])
        assert.equal((initialized.drifted as string[]).includes(target), true, target);
      assert.equal(
        readFileSync(path.join(fixture.alpha, "harness/context/architecture/README.md"), "utf8").includes("Custom."),
        true,
      );
      assert.equal(
        readFileSync(path.join(fixture.alpha, "harness/context/project.md"), "utf8").includes("Project Notes"),
        true,
      );
      assert.match(String((initialized.plan as { projectOverlayDigest?: string }).projectOverlayDigest), /^sha256:/u);
      const stream = makeTaskEventReader({
        rootDir: fixture.alpha,
        repoId: "alpha",
      }).read();
      // Settings, vertical, scaffold documents, and the two remaining builtin schedules.
      assert.equal(stream.revision, 5);
      assert.equal(stream.events[0]?.schema, "settings-event/v1");
      assert.equal(stream.events[1]?.schema, "vertical-declaration-event/v1");
      assert.equal(stream.events[2]?.schema, "doc-event/v1");
      assert.equal(
        stream.events[0]?.schema === "settings-event/v1"
          ? stream.events[0].payload.settings.scaffolds.repository
          : null,
        "governance-repository-scaffold.json",
      );
      assert.notEqual(initialized.commit, before);
      await stop(fixture.alpha, fixture.userRoot);
      const invalid = await setup(t);
      t.after(() => removeTempRepository(invalid.root));
      writeFileSync(
        path.join(invalid.alpha, "harness/harness.yaml"),
        "layout:\n  authoredRoot: harness\nsettings:\n  scaffolds:\n    task: governance/task-scaffold.json\n    repository: invalid.json\n",
      );
      writeFileSync(path.join(invalid.alpha, "harness/invalid.json"), "{}\n");
      git(invalid.alpha, "add", "harness");
      git(invalid.alpha, "commit", "--quiet", "-m", "invalid overlay");
      assert.equal((await run(invalid.alpha, invalid.userRoot, ["daemon", "start", "--service"])).ok, true);
      const invalidHead = git(invalid.alpha, "rev-parse", "HEAD"),
        invalidStatus = git(invalid.alpha, "status", "--porcelain"),
        rejected = await runMaybe(invalid.alpha, invalid.userRoot, [
          "init",
          "--repo-id",
          "alpha",
          "--person-id",
          "owner",
          "--display-name",
          "Owner",
        ]);
      assert.notEqual(rejected.status, 0);
      assert.equal((rejected.receipt.error as { code?: string }).code, "invalid_repository_scaffold");
      assert.equal(git(invalid.alpha, "rev-parse", "HEAD"), invalidHead);
      assert.equal(git(invalid.alpha, "status", "--porcelain"), invalidStatus);
      assert.equal(existsSync(path.join(invalid.alpha, "harness/context")), false);
      await stop(invalid.alpha, invalid.userRoot);
      removeTempRepository(invalid.root);
    } finally {
      await stop(fixture.alpha, fixture.userRoot);
      removeTempRepository(fixture.root);
    }
  });

  test("a changed overlay path leaves the prior authored document and reports it as governance drift", async (t) => {
    const fixture = await setup(t);
    t.after(() => removeTempRepository(fixture.root));
    try {
      const config =
          "layout:\n  authoredRoot: harness\nsettings:\n  scaffolds:\n    task: governance/task-scaffold.json\n    repository: governance/repository-scaffold.json\n",
        overlayPath = path.join(fixture.alpha, "harness/governance/repository-scaffold.json"),
        templatePath = path.join(fixture.alpha, "harness/project-notes.md"),
        overlay = (target: string) =>
          `${JSON.stringify({ schema: "repository-scaffold/v1", replaceTemplate: [], addDocument: [{ slot: "repository.context.project", path: target, template: "project-notes.md", requiredAnchors: ["## Project Notes"] }] })}\n`;
      mkdirSync(path.dirname(overlayPath), { recursive: true });
      writeFileSync(path.join(fixture.alpha, "harness/harness.yaml"), config);
      writeFileSync(templatePath, "# Project\n\n## Project Notes\n\nOwned.\n");
      writeFileSync(overlayPath, overlay("harness/context/old-project.md"));
      git(fixture.alpha, "add", "harness");
      git(fixture.alpha, "commit", "--quiet", "-m", "add project document");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const first = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        "alpha",
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.equal((first.created as string[]).includes("harness/context/old-project.md"), true);
      const oldBody = readFileSync(path.join(fixture.alpha, "harness/context/old-project.md"), "utf8"),
        ledgerRoot = path.join(fixture.alpha, "harness");
      await stop(fixture.alpha, fixture.userRoot);
      writeFileSync(overlayPath, overlay("harness/context/new-project.md"));
      git(ledgerRoot, "add", "governance/repository-scaffold.json");
      // Constructing the out-of-band overlay change means committing inside the
      // ledger repository itself; the fixture plays that writer via the marker.
      gitLedgerWriter(ledgerRoot, "commit", "--quiet", "-m", "change project document path");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const changed = await run(fixture.alpha, fixture.userRoot, [
        "init",
        "--repo-id",
        "alpha",
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.deepEqual(changed.created, ["harness/context/new-project.md"]);
      assert.equal((changed.drifted as string[]).includes("harness/context/old-project.md"), true);
      assert.match(String(changed.next), /governance/iu);
      assert.equal(readFileSync(path.join(fixture.alpha, "harness/context/old-project.md"), "utf8"), oldBody);
      assert.equal(readFileSync(path.join(fixture.alpha, "harness/context/new-project.md"), "utf8"), oldBody);
    } finally {
      await stop(fixture.alpha, fixture.userRoot);
      removeTempRepository(fixture.root);
    }
  });

  test("old-only standards fail closed before repository scaffold publication", async (t) => {
    const fixture = await resident.setup(t);
    t.after(() => removeTempRepository(fixture.root));
    try {
      mkdirSync(path.join(fixture.alpha, "harness/standards"), {
        recursive: true,
      });
      writeFileSync(path.join(fixture.alpha, "harness/standards/README.md"), "# Legacy standards\n");
      git(fixture.alpha, "add", "harness/standards");
      git(fixture.alpha, "commit", "--quiet", "-m", "legacy standards");
      assert.equal((await run(fixture.alpha, fixture.userRoot, ["daemon", "start", "--service"])).ok, true);
      const before = git(fixture.alpha, "rev-parse", "HEAD"),
        status = git(fixture.alpha, "status", "--porcelain"),
        rejected = await runMaybe(fixture.alpha, fixture.userRoot, [
          "init",
          "--repo-id",
          fixture.repoId,
          "--person-id",
          "owner",
          "--display-name",
          "Owner",
        ]);
      assert.notEqual(rejected.status, 0);
      const error = rejected.receipt.error as { code?: string };
      assert.equal(error.code, "standards_migration_required");
      assert.equal(git(fixture.alpha, "rev-parse", "HEAD"), before);
      assert.equal(git(fixture.alpha, "status", "--porcelain"), status);
      assert.equal(existsSync(path.join(fixture.alpha, "harness/governance")), false);
      assert.equal(existsSync(path.join(fixture.alpha, "harness/context")), false);
    } finally {
      await resident.release(fixture.root);
      removeTempRepository(fixture.root);
    }
  });
});

describe("environment-release-skew", () => {
  // A failed hello must dominate every later side effect, including host control fallbacks.
  async function fixture(stopOk: boolean) {
    const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-release-skew-repro-"))),
      userRoot = path.join(parent, "user"),
      daemonId = "release-skew-repro",
      endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      methods: string[] = [],
      sockets = new Set<net.Socket>();
    if (process.platform !== "win32") mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
    mkdirSync(userRoot, { recursive: true });
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      const lines = createInterface({ input: socket });
      lines.on("line", (line) => {
        const request = JSON.parse(line) as { id: number; method: string };
        methods.push(request.method);
        const result =
          request.method === "protocol.hello"
            ? stopOk
              ? {
                  ok: true,
                  protocolVersion: { major: currentDaemonProtocolVersion.major + 1, minor: 0 },
                  build: { commit: "other-release" },
                }
              : fixtureDaemonHello()
            : stopOk
              ? { ok: true }
              : { ok: false, code: "incompatible_protocol_version", error: { hint: "Use the center release CLI." } };
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      });
    });
    server.listen(endpoint);
    await once(server, "listening");
    return {
      parent,
      userRoot,
      daemonId,
      endpoint,
      methods,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        removeTempRepository(parent);
      },
    };
  }

  test("version-skewed shutdown must reject before sending daemon.stop", { timeout: 20_000 }, async () => {
    const f = await fixture(true);
    try {
      let failure: unknown;
      try {
        await requestDaemonShutdownAt(f.endpoint, 2_000);
      } catch (error) {
        failure = error;
      }
      console.log(JSON.stringify({ observedMethods: f.methods, rejected: failure !== undefined }));
      assert.deepEqual(f.methods, ["protocol.hello"], "An out-of-window daemon must not receive daemon.stop.");
      assert.ok(failure, "The out-of-window daemon must produce an actionable mismatch error.");
    } finally {
      await f.close();
    }
  });

  for (const force of [false, true])
    test(
      force
        ? "daemon stop --force must surface hello version refusal without marking or signalling the daemon"
        : "daemon stop must surface version refusal without marking or signalling the daemon",
      { timeout: 20_000 },
      async () => {
        const f = await fixture(force),
          signalMarker = path.join(f.parent, "signalled");
        // This is a test-owned dummy process, not a host service or a real daemon.
        const target = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            "import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{writeFileSync(process.argv[1],'SIGTERM');process.exit(0)}); console.log('ready'); setInterval(()=>{},1000);",
            signalMarker,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        try {
          await once(target.stdout!, "data");
          writeFileSync(daemonPidPath(f.userRoot, f.daemonId), `${target.pid}\n`);
          writeFileSync(daemonSingletonLockPath(f.userRoot, f.daemonId), `${target.pid}\n`);
          const env = { ...process.env };
          for (const key of Object.keys(env)) if (key.startsWith("HARNESS_")) delete env[key];
          if (fixtureDaemonHello().build.commit) env.HARNESS_BUILD_COMMIT = fixtureDaemonHello().build.commit!;
          env.HARNESS_DAEMON_USER_ROOT = f.userRoot;
          env.HARNESS_DAEMON_ID = f.daemonId;
          const {
            status: exitCode,
            stdout,
            stderr,
          } = await runCliInProcessWithOptions({
            argv: [
              "daemon",
              "stop",
              ...(force ? ["--force"] : []),
              "--user-root",
              f.userRoot,
              "--daemon-id",
              f.daemonId,
              "--root",
              f.parent,
              "--json",
            ],
            env,
            replaceEnv: true,
          });
          const stoppedMarker = daemonPidPath(f.userRoot, f.daemonId).replace(/\.pid$/u, ".stopped");
          const observed = {
            exitCode,
            stdout,
            stderr,
            signalSent: existsSync(signalMarker),
            stoppedMarker: existsSync(stoppedMarker),
            methods: f.methods,
          };
          console.log(JSON.stringify(observed));
          assert.equal(observed.signalSent, false, JSON.stringify(observed));
          assert.equal(observed.stoppedMarker, false, JSON.stringify(observed));
          assert.notEqual(exitCode, 0, stdout);
          assert.match(stdout, /incompatible_protocol_version/u);
          assert.deepEqual(
            f.methods,
            force ? ["protocol.hello"] : ["protocol.hello", "daemon.stop"],
            "A refusal must prevent every subsequent stop path.",
          );
        } finally {
          if (target.exitCode === null && target.signalCode === null) {
            const exited = once(target, "exit");
            target.kill("SIGKILL");
            await exited;
          }
          await f.close();
        }
      },
    );

  test("ordinary CLI requests preserve protocol mismatch as their error code", async () => {
    const f = await fixture(true);
    try {
      writeFileSync(
        path.join(f.userRoot, "registry.json"),
        JSON.stringify({
          schema: "harness-daemon-registry/v2",
          connections: [{ id: "local", kind: "local", displayName: "Test", state: "enabled" }],
          repos: [
            {
              repoId: "release-skew",
              canonicalRoot: f.parent,
              displayName: "Release skew",
              authoredBranch: "main",
              mode: "local",
              connectionId: "local",
              state: "enabled",
              registeredAt: "2026-11-03T00:00:00.000Z",
            },
          ],
        }),
      );
      mkdirSync(path.join(f.parent, "harness"));
      writeFileSync(
        path.join(f.parent, "harness/harness.yaml"),
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
      );
      const env = { ...process.env };
      for (const key of Object.keys(env)) if (key.startsWith("HARNESS_")) delete env[key];
      Object.assign(env, { HARNESS_DAEMON_USER_ROOT: f.userRoot, HARNESS_DAEMON_ID: f.daemonId });
      const { status, stdout, stderr } = await runCliInProcessWithOptions({
        argv: ["--root", f.parent, "task", "list", "--json"],
        env,
        replaceEnv: true,
      });
      assert.equal(status, 1, stderr + stdout);
      assert.equal(JSON.parse(stdout).code, "incompatible_protocol_version", stdout);
      assert.deepEqual(f.methods, ["protocol.hello"]);
    } finally {
      await f.close();
    }
  });
});

describe("proof-render", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const fixturePath = path.join(
    root,
    "packages/preset/assets/software-coding/presets/live-acceptance/samples/live-acceptance-proof/positive.json",
  );

  test("ha proof render compiles verified captures as a deterministic single-file CLI command", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "ha-proof-render-"));
    try {
      const workspace = path.join(directory, "workspace");
      mkdirSync(path.join(workspace, "artifacts/screenshots"), { recursive: true });
      const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { artifacts: Record<string, unknown> };
      writeFileSync(
        path.join(workspace, "artifacts/live-proof-manifest.json"),
        JSON.stringify(fixture.artifacts["artifacts/live-proof-manifest.json"]),
      );
      for (const [artifact, content] of Object.entries(fixture.artifacts))
        if (artifact.endsWith(".svg")) writeFileSync(path.join(workspace, artifact), String(content));
      const argv = ["proof", "render", "--manifest", "artifacts/live-proof-manifest.json", "--json"];
      const run = async (): Promise<string> => {
        const result = await runCliInProcessWithOptions({ argv, cwd: workspace });
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
        return result.stdout;
      };
      const first = JSON.parse(await run()) as { ok: boolean; output: string };
      const firstHtml = readFileSync(first.output, "utf8");
      const second = JSON.parse(await run()) as { ok: boolean; output: string };
      assert.equal(first.ok, true);
      assert.equal(
        createHash("sha256").update(firstHtml).digest("hex"),
        createHash("sha256").update(readFileSync(second.output)).digest("hex"),
      );
      assert.equal((firstHtml.match(/data:image\/svg\+xml;base64,/gu) ?? []).length, 2);
      assert.ok(cliCapabilities.proof?.includes("proof-render"));
      assert.ok(cliCapabilities.proof?.includes("proof-selfcheck"));
    } finally {
      removeTempRepository(directory);
    }
  });
});
