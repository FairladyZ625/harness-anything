// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openTerminalHost } from "../src/daemon-host/terminal-host.ts";
import type { TmuxController } from "../src/daemon-host/terminal-tmux.ts";
import {
  createTerminalAwaitsRetirementCases,
  createTerminalRelayCases,
  createWriteQueueExternalCallsCases,
} from "./terminal-host.cases.ts";

// --- Original host: terminal-host.integration.test.ts ---
describe("terminal-host", () => {
  test(
    "daemon terminal host spawns, echoes, attaches, resizes, detaches, and terminates",
    { timeout: 60_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-"));
      try {
        const host = openTerminalHost({ repoId: "repo-a", rootDir: root, daemonGeneration: 7 });
        const spawned = host.spawn({
          idempotencyKey: "terminal-test",
          backend: "direct-pty",
          cwd: { scope: "repo-root" },
          shellProfileId: "default",
          name: "Test",
        });
        assert.equal(spawned.ok, true);
        const attached = host.attach(spawned.sessionId!, 0);
        assert.match(String(attached.initial.status), /attached|gap/u);
        assert.equal(host.resize({ sessionId: spawned.sessionId!, cols: 100, rows: 31 }).state, "running");
        assert.equal(
          host.input({ sessionId: spawned.sessionId!, daemonGeneration: 7, clientSeq: 1, utf8: "echo __HA_PTY_OK__\r" })
            .acceptedThrough,
          1,
        );
        let output = "";
        for (;;) {
          const frame = await attached.next();
          if (!frame) break;
          if (frame.kind === "output") output += String(frame.utf8);
          if (output.includes("__HA_PTY_OK__")) break;
        }
        assert.match(output, /__HA_PTY_OK__/u);
        assert.equal(
          host.detach({ sessionId: spawned.sessionId!, attachmentId: attached.initial.attachmentId as string }).state,
          "detached",
        );
        assert.equal(host.terminate({ sessionId: spawned.sessionId!, confirmed: true }).state, "exited");
        await host.close();
      } finally {
        removeTempRepository(root);
      }
    },
  );

  test("trusted runtime auth terminal executes an exact non-platform fixture without exposing its launch spec", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-terminal-"));
    try {
      let data: ((value: string) => void) | undefined,
        exit: ((value: { readonly exitCode: number }) => void) | undefined,
        launch:
          | { readonly file: string; readonly args: readonly string[]; readonly options: Record<string, unknown> }
          | undefined;
      const fakePty = {
        onData: (listener: (value: string) => void) => {
          data = listener;
          return { dispose: () => undefined };
        },
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: () => undefined,
        resize: () => undefined,
        kill: () => {
          exit?.({ exitCode: 0 });
        },
      };
      const host = openTerminalHost({
        repoId: "repo-a",
        rootDir: root,
        daemonGeneration: 8,
        spawnPty: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
          launch = { file, args, options };
          return fakePty;
        }) as never,
      });
      const spawned = host.spawnTrusted({
        idempotencyKey: "runtime-auth",
        name: "Codex Review · Sign in",
        executablePath: process.execPath,
        args: ["-e", "process.stdout.write(process.env.RUNTIME_AUTH_MARKER ?? 'missing')"],
        env: { PATH: process.env.PATH ?? "", RUNTIME_AUTH_MARKER: "AUTH_STUB_OK" },
        cwd: root,
        publicCwd: "runtime-instance:codex-review",
        profile: "runtime-auth",
      });
      assert.equal(spawned.ok, true);
      assert.deepEqual(launch, {
        file: process.execPath,
        args: ["-e", "process.stdout.write(process.env.RUNTIME_AUTH_MARKER ?? 'missing')"],
        options: {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          cwd: root,
          env: { PATH: process.env.PATH ?? "", RUNTIME_AUTH_MARKER: "AUTH_STUB_OK", TERM: "xterm-256color" },
        },
      });
      const attached = host.attach(spawned.sessionId!, 0);
      data?.("AUTH_STUB_OK");
      const frame = await attached.next();
      assert.equal(frame?.utf8, "AUTH_STUB_OK");
      const listed = JSON.stringify(host.list());
      assert.match(listed, /runtime-instance:codex-review/u);
      assert.doesNotMatch(listed, new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
      assert.doesNotMatch(listed, /RUNTIME_AUTH_MARKER/u);
      await host.close();
    } finally {
      removeTempRepository(root);
    }
  });

  test("runtime auth terminals are bounded and cancelled sessions release their slot", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-boundary-"));
    let host: ReturnType<typeof openTerminalHost> | undefined;
    try {
      host = openTerminalHost({
        repoId: "repo-auth-boundary",
        rootDir: root,
        daemonGeneration: 9,
        spawnPty: recordingPtySpawner([]),
      });
      const launch = (idempotencyKey: string) =>
        host!.spawnTrusted({
          idempotencyKey,
          name: `AGY ${idempotencyKey}`,
          executablePath: process.execPath,
          args: [],
          env: {},
          cwd: root,
          publicCwd: `runtime-instance:${idempotencyKey}`,
          profile: "runtime-auth",
        });
      const first = launch("auth-1"),
        second = launch("auth-2");
      assert.equal(launch("auth-2").sessionId, second.sessionId);
      assert.throws(
        () => launch("auth-3"),
        (error: unknown) => (error as { code?: string }).code === "runtime_auth_concurrency_exceeded",
      );
      assert.equal(host.terminate({ sessionId: first.sessionId!, confirmed: true }).state, "exited");
      assert.equal(terminalRows(host).find((session) => session.sessionId === first.sessionId)?.exitCode, 130);
      assert.equal(launch("auth-3").ok, true);
    } finally {
      await host?.close();
      removeTempRepository(root);
    }
  });

  test("runtime auth deadline aborts the provider process with a failure exit", { timeout: 5_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-deadline-"));
    let host: ReturnType<typeof openTerminalHost> | undefined;
    try {
      host = openTerminalHost({
        repoId: "repo-auth-deadline",
        rootDir: root,
        daemonGeneration: 9,
        runtimeAuthTimeoutMs: 15,
        spawnPty: recordingPtySpawner([]),
      });
      const spawned = host.spawnTrusted({
        idempotencyKey: "auth-deadline",
        name: "AGY sign in",
        executablePath: process.execPath,
        args: [],
        env: {},
        cwd: root,
        publicCwd: "runtime-instance:auth-deadline",
        profile: "runtime-auth",
      });
      const attached = host.attach(spawned.sessionId!, 0);
      assert.equal((await attached.next())?.kind, "exit");
      const session = terminalRows(host).find((row) => row.sessionId === spawned.sessionId);
      assert.equal(session?.status, "exited");
      assert.equal(session?.exitCode, 124);
    } finally {
      await host?.close();
      removeTempRepository(root);
    }
  });

  test("direct terminals receive the cached login shell environment", async () => {
    // realpath: the host resolves the spawn cwd, and on macOS tmpdir() is the /var symlink.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-terminal-environment-"))),
      launches: RecordedLaunch[] = [];
    try {
      const host = openTerminalHost({
        repoId: "repo-environment",
        rootDir: root,
        daemonGeneration: 8,
        platform: "darwin",
        spawnPty: recordingPtySpawner(launches, undefined, true),
        resolveTerminalEnvironment: (_platform, shell) => ({
          LANG: "zh_TW.UTF-8",
          PROFILE_EXPORT: shell,
          TERM: "xterm-256color",
        }),
      });
      host.spawn({
        idempotencyKey: "environment",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "zsh",
        name: "Environment",
      });
      assert.deepEqual(launches[0], {
        file: "/bin/zsh",
        args: [],
        cwd: root,
        env: { LANG: "zh_TW.UTF-8", PROFILE_EXPORT: "/bin/zsh", TERM: "xterm-256color" },
      });
      await host.close();
    } finally {
      removeTempRepository(root);
    }
  });

  test("windows terminals preserve SystemRoot and pass command shims to node-pty as one command line", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-terminal-windows-")),
      previousSystemRoot = process.env.SystemRoot;
    try {
      process.env.SystemRoot = "C:\\Windows";
      const launches: Array<{
        readonly file: string;
        readonly args: readonly string[] | string;
        readonly options: Record<string, unknown>;
      }> = [];
      const writes: string[] = [];
      const host = openTerminalHost({
        repoId: "repo-windows",
        rootDir: root,
        daemonGeneration: 9,
        platform: "win32",
        spawnPty: ((file: string, args: readonly string[] | string, options: Record<string, unknown>) => {
          let exit: ((value: { readonly exitCode: number }) => void) | undefined;
          launches.push({ file, args, options });
          return {
            onData: () => ({ dispose: () => undefined }),
            onExit: (listener: (value: { readonly exitCode: number }) => void) => {
              exit = listener;
              return { dispose: () => undefined };
            },
            write: (data: string) => {
              writes.push(data);
            },
            resize: () => undefined,
            kill: () => {
              exit?.({ exitCode: 0 });
            },
          };
        }) as never,
      });
      host.spawn({
        idempotencyKey: "windows-shell",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "default",
        name: "Windows shell",
      });
      const auth = host.spawnTrusted({
        idempotencyKey: "windows-auth",
        name: "Codex · Sign in",
        executablePath: "C:\\Program Files\\Codex\\codex.cmd",
        args: ["login"],
        env: { PATH: "C:\\Program Files\\Codex", COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
        cwd: root,
        publicCwd: "runtime-instance:codex",
        profile: "runtime-auth",
      });
      host.input({ sessionId: auth.sessionId!, daemonGeneration: 9, clientSeq: 1, utf8: "first-token\n" });
      host.input({ sessionId: auth.sessionId!, daemonGeneration: 9, clientSeq: 2, utf8: "second-token\r\n" });
      host.input({ sessionId: auth.sessionId!, daemonGeneration: 9, clientSeq: 3, utf8: "third-token\r" });
      assert.equal(launches[0]?.file, "powershell.exe");
      assert.equal((launches[0]?.options.env as Record<string, unknown>).SystemRoot, "C:\\Windows");
      assert.equal(launches[1]?.file, "C:\\Windows\\System32\\cmd.exe");
      assert.equal(launches[1]?.args, '/d /s /c ""C:\\Program Files\\Codex\\codex.cmd" login"');
      assert.deepEqual(writes, ["first-token\r", "second-token\r", "third-token\r"]);
      await host.close();
    } finally {
      if (previousSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousSystemRoot;
      removeTempRepository(root);
    }
  });

  test("a terminal child that exits on its own still gets its pty released on windows", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-selfexit-"));
    try {
      const kills: number[] = [];
      let alive = true;
      let exit: ((value: { readonly exitCode: number }) => void) | undefined;
      // kill() models node-pty's WindowsTerminal: it ends a live child and drives the conout worker
      // dispose; once the child has exited on its own the native kill is a no-op, so kill() must not
      // report another exit.
      const fakePty = {
        onData: () => ({ dispose: () => undefined }),
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: () => undefined,
        resize: () => undefined,
        kill: () => {
          kills.push(kills.length);
          if (alive) {
            alive = false;
            exit?.({ exitCode: 0 });
          }
        },
      };
      const host = openTerminalHost({
        repoId: "repo-b",
        rootDir: root,
        daemonGeneration: 9,
        platform: "win32",
        spawnPty: (() => fakePty) as never,
      });
      const spawned = host.spawn({
        idempotencyKey: "self-exit",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "default",
        name: "Self exit",
      });
      assert.equal(spawned.ok, true);
      alive = false;
      exit?.({ exitCode: 3 });
      assert.deepEqual(kills, [0], "natural exit must release the pty exactly once");
      const listed = JSON.stringify(host.list());
      assert.match(listed, /"status":"exited"/u);
      assert.match(listed, /"exitCode":3/u);
      const attached = host.attach(spawned.sessionId!, 0);
      const frame = await attached.next();
      assert.equal(frame?.kind, "exit");
      assert.throws(
        () => host.input({ sessionId: spawned.sessionId!, daemonGeneration: 9, clientSeq: 1, utf8: "x" }),
        /Terminal session has exited\./u,
      );
      assert.equal(host.terminate({ sessionId: spawned.sessionId!, confirmed: true }).state, "exited");
      await host.close();
      assert.deepEqual(kills, [0], "terminate and close after a natural exit must not kill again");
    } finally {
      removeTempRepository(root);
    }
  });

  test("a terminal child that exits on its own is not killed again on posix", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-selfexit-posix-"));
    try {
      const kills: number[] = [];
      let exit: ((value: { readonly exitCode: number }) => void) | undefined;
      const fakePty = {
        onData: () => ({ dispose: () => undefined }),
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: () => undefined,
        resize: () => undefined,
        kill: () => {
          kills.push(kills.length);
        },
      };
      const host = openTerminalHost({
        repoId: "repo-c",
        rootDir: root,
        daemonGeneration: 10,
        platform: "darwin",
        spawnPty: (() => fakePty) as never,
      });
      const spawned = host.spawn({
        idempotencyKey: "self-exit",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "default",
        name: "Self exit",
      });
      assert.equal(spawned.ok, true);
      exit?.({ exitCode: 0 });
      assert.deepEqual(kills, [], "posix exits release the pty on their own; no post-exit signal");
      assert.equal(host.terminate({ sessionId: spawned.sessionId!, confirmed: true }).state, "exited");
      await host.close();
      assert.deepEqual(kills, []);
    } finally {
      removeTempRepository(root);
    }
  });

  test("closing a running windows terminal does not kill it twice", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-close-running-"));
    try {
      const kills: number[] = [];
      let exit: ((value: { readonly exitCode: number }) => void) | undefined;
      const fakePty = {
        onData: () => ({ dispose: () => undefined }),
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: () => undefined,
        resize: () => undefined,
        destroy: () => {
          fakePty.kill();
        },
        kill: () => {
          kills.push(kills.length);
          exit?.({ exitCode: 137 });
        },
      };
      const host = openTerminalHost({
        repoId: "repo-d",
        rootDir: root,
        daemonGeneration: 11,
        platform: "win32",
        spawnPty: (() => fakePty) as never,
      });
      const spawned = host.spawn({
        idempotencyKey: "close-running",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "default",
        name: "Close running",
      });
      assert.equal(spawned.ok, true);
      const attachment = host.attach(spawned.sessionId!, 0);
      const pending = attachment.next();
      await host.close();
      assert.deepEqual(kills, [0], "close must release the pty exactly once");
      assert.equal(await pending, null, "a direct PTY ends with its daemon");
    } finally {
      removeTempRepository(root);
    }
  });

  test("terminating a windows direct PTY kills once and close waits for its async exit drain", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-terminate-drain-"));
    try {
      const kills: number[] = [];
      let exit: ((value: { readonly exitCode: number }) => void) | undefined;
      const fakePty = {
        onData: () => ({ dispose: () => undefined }),
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: () => undefined,
        resize: () => undefined,
        destroy: () => {
          fakePty.kill();
        },
        kill: () => {
          kills.push(kills.length);
        },
      };
      const host = openTerminalHost({
        repoId: "repo-e",
        rootDir: root,
        daemonGeneration: 12,
        platform: "win32",
        spawnPty: (() => fakePty) as never,
      });
      const spawned = host.spawn({
        idempotencyKey: "terminate-drain",
        backend: "direct-pty",
        cwd: { scope: "repo-root" },
        shellProfileId: "default",
        name: "Terminate drain",
      });
      assert.equal(spawned.ok, true);
      assert.equal(host.terminate({ sessionId: spawned.sessionId!, confirmed: true }).state, "exited");
      assert.deepEqual(kills, [0], "terminate on win32 must not invoke destroy()->kill() a second time");
      let closed = false;
      const closing = host.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(closed, false, "close must wait for a terminated win32 direct-pty exit drain");
      exit?.({ exitCode: 0 });
      await closing;
      assert.equal(closed, true);
      assert.deepEqual(kills, [0], "onExit and close after terminate must not kill again");
    } finally {
      removeTempRepository(root);
    }
  });

  test("selecting TMUX spawns its exact command and confirmed terminate kills the durable session", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-tmux-command-")),
      live = new Set<string>(),
      launches: RecordedLaunch[] = [],
      killed: string[] = [];
    try {
      const controller = fakeTmuxController(live, killed),
        host = openTerminalHost({
          repoId: "repo-tmux",
          rootDir: root,
          daemonGeneration: 12,
          tmux: controller,
          spawnPty: recordingPtySpawner(launches, live),
          resolveTerminalEnvironment: () => ({ LANG: "en_US.UTF-8", TERM: "xterm-256color" }),
        });
      const spawned = host.spawn({
        idempotencyKey: "tmux-exact",
        backend: "tmux",
        cwd: { scope: "repo-root" },
        shellProfileId: "zsh",
        name: "Durable",
      });
      assert.equal(spawned.state, "running");
      const attachment = host.attach(spawned.sessionId!, 0);
      const namespace = Array.isArray(launches[0]?.args) ? String(launches[0].args[4]) : "";
      assert.deepEqual(launches[0], {
        file: "/test/tmux",
        args: [
          "-u",
          "new-session",
          "-A",
          "-s",
          namespace,
          "-c",
          root,
          "-e",
          "LANG=en_US.UTF-8",
          "-e",
          "TERM=xterm-256color",
          "/bin/zsh",
        ],
        cwd: root,
      });
      const row = terminalRows(host)[0];
      assert.deepEqual(
        row && {
          requestedBackend: row.requestedBackend,
          backend: row.backend,
          durability: row.durability,
          warning: row.warning,
          attachable: row.attachable,
        },
        { requestedBackend: "tmux", backend: "tmux", durability: "daemon-restart", warning: null, attachable: true },
      );
      assert.equal(host.terminate({ sessionId: spawned.sessionId!, confirmed: true }).state, "exited");
      assert.deepEqual(killed, [namespace]);
      assert.equal(live.size, 0);
      await host.close();
      assert.equal(await attachment.next(), null, "a terminated tmux session has no reconnect to offer");
    } finally {
      removeTempRepository(root);
    }
  });

  test("an unavailable TMUX request visibly falls back to direct PTY", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-tmux-fallback-")),
      launches: RecordedLaunch[] = [];
    try {
      const unavailable: TmuxController = {
        probe: () => ({ available: false, reason: "fixture unavailable" }),
        hasSession: () => false,
        killSession: () => {
          throw new Error("unexpected kill");
        },
      };
      const host = openTerminalHost({
        repoId: "repo-fallback",
        rootDir: root,
        daemonGeneration: 13,
        tmux: unavailable,
        spawnPty: recordingPtySpawner(launches),
      });
      host.spawn({
        idempotencyKey: "tmux-fallback",
        backend: "tmux",
        cwd: { scope: "repo-root" },
        shellProfileId: "bash",
        name: "Fallback",
      });
      assert.equal(launches[0]?.file, "/bin/bash");
      assert.deepEqual(launches[0]?.args, []);
      const row = terminalRows(host)[0];
      assert.deepEqual(
        row && {
          requestedBackend: row.requestedBackend,
          backend: row.backend,
          durability: row.durability,
          warning: row.warning,
        },
        { requestedBackend: "tmux", backend: "direct-pty", durability: "daemon-process", warning: "tmux-unavailable" },
      );
      assert.equal(
        existsSync(path.join(root, ".harness", "generated", "terminal-sessions.json")),
        false,
        "fallback direct PTY must not claim durable registry state",
      );
      await host.close();
    } finally {
      removeTempRepository(root);
    }
  });

  test("a TMUX registry restores a live session and attach uses the existing namespace", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-tmux-restore-")),
      live = new Set<string>(),
      killed: string[] = [],
      firstLaunches: RecordedLaunch[] = [],
      restoredLaunches: RecordedLaunch[] = [],
      restoredWrites: string[] = [],
      registry = path.join(root, ".harness", "generated", "terminal-sessions.json");
    let output: ((utf8: string) => void) | undefined;
    try {
      const controller = fakeTmuxController(live, killed),
        first = openTerminalHost({
          repoId: "repo-restore",
          rootDir: root,
          daemonGeneration: 14,
          tmux: controller,
          spawnPty: recordingPtySpawner(firstLaunches, live),
        });
      const spawned = first.spawn({
          idempotencyKey: "tmux-restore",
          backend: "tmux",
          cwd: { scope: "repo-root" },
          shellProfileId: "zsh",
          name: "Restore me",
        }),
        namespace = Array.isArray(firstLaunches[0]?.args) ? String(firstLaunches[0].args[4]) : "";
      assert.equal(live.has(namespace), true);
      const sessionId = spawned.sessionId!;
      assert.equal(
        first.input({ sessionId, daemonGeneration: 14, clientSeq: 1, utf8: "first input" }).acceptedThrough,
        1,
      );
      await first.close();
      assert.equal(live.has(namespace), true, "daemon close must leave the TMUX server alive");
      assert.equal(statSync(registry).mode & 0o777, 0o600);
      assert.doesNotMatch(readFileSync(registry, "utf8"), /"(?:env|PATH|HOME|TERM|output)"/iu);

      const restored = openTerminalHost({
          repoId: "repo-restore",
          rootDir: root,
          daemonGeneration: 15,
          tmux: controller,
          spawnPty: recordingPtySpawner(restoredLaunches, live, false, {
            onOutput: (listener) => {
              output = listener;
            },
            onInput: (utf8) => restoredWrites.push(utf8),
          }),
        }),
        row = terminalRows(restored)[0];
      assert.deepEqual(
        row && { sessionId: row.sessionId, status: row.status, backend: row.backend, attachable: row.attachable },
        { sessionId: spawned.sessionId, status: "running", backend: "tmux", attachable: true },
      );
      const attachment = restored.attach(spawned.sessionId!, 325, 14);
      assert.equal(attachment.initial.status, "gap");
      assert.equal(attachment.initial.daemonGeneration, 15);
      assert.equal(attachment.initial.replayFromSeq, 1);
      assert.deepEqual(restoredLaunches[0], {
        file: "/test/tmux",
        args: ["-u", "attach-session", "-t", namespace],
        cwd: root,
      });
      const pending = attachment.next();
      assert.ok(output);
      output("first frame after daemon restart");
      const frame = await pending;
      assert.equal(frame?.seq, 1);
      assert.equal(frame?.utf8, "first frame after daemon restart");
      assert.throws(() => restored.input({ sessionId, daemonGeneration: 15, clientSeq: 2, utf8: "out of order" }), {
        code: "terminal_input_gap",
      });
      assert.deepEqual(restoredWrites, []);
      const nextInput = { sessionId, daemonGeneration: 15, clientSeq: 1, utf8: "first input after daemon restart" };
      assert.equal(restored.input(nextInput).acceptedThrough, 1);
      assert.equal(restored.input(nextInput).acceptedThrough, 1);
      assert.throws(
        () => restored.input({ sessionId, daemonGeneration: 14, clientSeq: 2, utf8: "delayed old input" }),
        {
          code: "terminal_generation_mismatch",
        },
      );
      assert.throws(() => restored.input({ ...nextInput, daemonGeneration: 14 }), {
        code: "terminal_generation_mismatch",
      });
      const nextKey = { ...nextInput, clientSeq: 2, utf8: "second input after daemon restart" };
      assert.equal(restored.input(nextKey).acceptedThrough, 2);
      assert.equal(restored.input(nextKey).acceptedThrough, 2);
      assert.deepEqual(restoredWrites, [nextInput.utf8, nextKey.utf8]);
      const ahead = restored.attach(spawned.sessionId!, 325, 15);
      assert.equal(ahead.initial.status, "gap");
      assert.equal((await ahead.next())?.seq, 1);
      ahead.detach();
      assert.equal(
        restored.detach({ sessionId: spawned.sessionId!, attachmentId: attachment.initial.attachmentId as string })
          .state,
        "detached",
      );
      restored.terminate({ sessionId: spawned.sessionId!, confirmed: true });
      assert.equal(live.has(namespace), false);
      assert.deepEqual(JSON.parse(readFileSync(registry, "utf8")).sessions, []);
      await restored.close();
    } finally {
      removeTempRepository(root);
    }
  });

  test("daemon close interrupts both waiting and active attachments to a live tmux session", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-tmux-interrupt-")),
      live = new Set<string>();
    try {
      const host = openTerminalHost({
        repoId: "repo-interrupt",
        rootDir: root,
        daemonGeneration: 14,
        tmux: fakeTmuxController(live, []),
        spawnPty: recordingPtySpawner([], live),
      });
      const { sessionId } = host.spawn({
        idempotencyKey: "tmux-interrupt",
        backend: "tmux",
        cwd: { scope: "repo-root" },
      });
      assert.ok(sessionId);
      const cancelled = host.attach(sessionId, 0);
      cancelled.detach();
      assert.equal(await cancelled.next(), null, "explicit detach finishes normally");
      const waiting = host.attach(sessionId, 0),
        active = host.attach(sessionId, 0),
        rejection = assert.rejects(waiting.next(), { code: "daemon_stopping" });
      await host.close();
      assert.equal(live.size, 1, "the tmux session survives the host");
      await rejection;
      await assert.rejects(active.next(), { code: "daemon_stopping" });
    } finally {
      removeTempRepository(root);
    }
  });

  test("TMUX activity persistence is throttled while termination persists immediately", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-terminal-activity-throttle-")),
      live = new Set<string>(),
      launches: RecordedLaunch[] = [],
      registry = path.join(root, ".harness", "generated", "terminal-sessions.json");
    let clock = Date.parse("2026-09-11T00:00:00.000Z");
    try {
      const host = openTerminalHost({
        repoId: "repo-activity",
        rootDir: root,
        daemonGeneration: 16,
        now: () => new Date(clock).toISOString(),
        tmux: fakeTmuxController(live, []),
        spawnPty: recordingPtySpawner(launches, live),
      });
      const spawned = host.spawn({
        idempotencyKey: "activity-throttle",
        backend: "tmux",
        cwd: { scope: "repo-root" },
        shellProfileId: "zsh",
        name: "Activity",
      });
      const first = readFileSync(registry, "utf8");
      const attachment = host.attach(spawned.sessionId!, 0);
      for (let clientSeq = 1; clientSeq <= 100; clientSeq += 1)
        host.input({ sessionId: spawned.sessionId!, daemonGeneration: 16, clientSeq, utf8: "x" });
      assert.equal(readFileSync(registry, "utf8"), first, "activity writes within 10 seconds must be coalesced");
      clock += 10_000;
      host.input({ sessionId: spawned.sessionId!, daemonGeneration: 16, clientSeq: 101, utf8: "x" });
      assert.notEqual(readFileSync(registry, "utf8"), first, "activity must persist at the 10 second boundary");
      host.detach({ sessionId: spawned.sessionId!, attachmentId: attachment.initial.attachmentId as string });
      host.terminate({ sessionId: spawned.sessionId!, confirmed: true });
      assert.deepEqual(JSON.parse(readFileSync(registry, "utf8")).sessions, [], "termination must persist immediately");
      await host.close();
    } finally {
      removeTempRepository(root);
    }
  });

  interface RecordedLaunch {
    readonly file: string;
    readonly args: readonly string[] | string;
    readonly cwd: unknown;
    readonly env?: unknown;
  }
  function recordingPtySpawner(
    launches: RecordedLaunch[],
    live?: Set<string>,
    recordEnvironment = false,
    io?: {
      readonly onOutput: (listener: (utf8: string) => void) => void;
      readonly onInput: (utf8: string) => void;
    },
  ): never {
    return ((file: string, args: readonly string[] | string, options: Record<string, unknown>) => {
      const argv = typeof args === "string" ? args : [...args];
      launches.push({ file, args: argv, cwd: options.cwd, ...(recordEnvironment ? { env: options.env } : {}) });
      if (Array.isArray(argv) && argv.includes("new-session")) live?.add(String(argv[4]));
      let exit: ((value: { readonly exitCode: number }) => void) | undefined;
      return {
        onData: (listener: (utf8: string) => void) => {
          io?.onOutput(listener);
          return { dispose: () => undefined };
        },
        onExit: (listener: (value: { readonly exitCode: number }) => void) => {
          exit = listener;
          return { dispose: () => undefined };
        },
        write: (utf8: string) => io?.onInput(utf8),
        resize: () => undefined,
        kill: () => {
          exit?.({ exitCode: 0 });
        },
      };
    }) as never;
  }
  function fakeTmuxController(live: Set<string>, killed: string[]): TmuxController {
    return {
      probe: () => ({ available: true, executable: "/test/tmux", version: "tmux test" }),
      hasSession: (_executable, namespace) => live.has(namespace),
      killSession: (_executable, namespace) => {
        if (!live.delete(namespace)) throw new Error("tmux session is unavailable");
        killed.push(namespace);
      },
    };
  }
  function terminalRows(host: ReturnType<typeof openTerminalHost>): readonly Record<string, unknown>[] {
    return (host.list().sessions ?? []) as readonly Record<string, unknown>[];
  }
});

// --- Consolidated from terminal-relay.integration.test.ts ---
describe("terminal-relay", () => {
  const cases = createTerminalRelayCases();
  test("terminal relay shares one control connection for resize, input, and exit lookup", cases.case0);
});

// --- Consolidated from terminal-awaits-retirement.integration.test.ts ---
describe("terminal-awaits-retirement", () => {
  const cases = createTerminalAwaitsRetirementCases();
  test("a task entering cancelled retires the awaits Relations it initiated, and only those", cases.case0);
  test("a rejected Decision retires the awaits Relations it initiated; a proposed sibling keeps its own", cases.case1);
  test("a superseded Decision retires the awaits Relations it initiated", cases.case2);
  test("an active decision supersedes Relation supersedes a proposed Decision and retires its awaits", cases.case3);
  test("a task entering cancelled through the doc-carrying path also retires its awaits Relations", cases.case4);
  test("a task completing after review and consent retires the awaits Relations it initiated", cases.case5);
  test(
    "zero-hold outcome_retired Decision ingests stray artifacts reports via doc-submit without projection_pending and clears dir",
    cases.case6,
  );
  test(
    "terminal Decision held by task implements transitions to dematerialized_terminal when task cancels and clears dir",
    cases.case7,
  );
});

// --- Consolidated from write-queue-external-calls.integration.test.ts ---
describe("write-queue-external-calls", () => {
  const cases = createWriteQueueExternalCallsCases();
  test(
    "task submit never waits for GitHub and retries preserve one submitted cut",
    { skip: process.platform === "win32" ? "requires POSIX shell-script executables resolved through PATH" : false },
    cases.case0,
  );
  test("a Keycloak authorization that never answers times out and releases the repository write queue", cases.case1);
  test("a center-only binding rejects one action without latching the repository", cases.case2);
  test("a credential lookup nobody answers fails the spawn and releases the repository write queue", cases.case3);
});
