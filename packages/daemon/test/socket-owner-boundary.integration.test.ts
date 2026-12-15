// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { consumeKnownError, sha256Bytes } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { readAuthoredDocumentBytes } from "../src/daemon-host/authored-document-read-port.ts";
import {
  assertDaemonSocketDirectory,
  localUserDaemonEndpoint,
  perUserSocketRoot,
} from "../src/daemon-host/client/local-daemon-target.ts";
import { connectSocket } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDispatchStream, readDispatchStreamSummary } from "../src/daemon-host/dispatch-stream.ts";
import { type FleetMirrorView, scanEdgeTaskWorktrees } from "../src/daemon-host/fleet-edge-mirror.ts";
import type { JsonRpcRequest } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { workspaceText } from "../src/daemon-host/repo-cell-packets.ts";
import { launchNative } from "../src/daemon-host/runtime-spawn-process.ts";
import { probeProcessGroup, reconcileProcessGroup } from "../src/daemon-host/runtime/process-group-reconciler.ts";
import { addManagedWorktree, reclaimManagedWorktree } from "../src/daemon-host/schedule-occurrence-workspace.ts";
import { taskWorktreeCandidateInventory } from "../src/daemon-host/task-worktree-candidates.ts";
import {
  createUnixSocketTransportServer,
  defaultUnixSocketPath,
  type UnixSocketTransportServer,
} from "../src/daemon-host/transport/unix-socket.ts";
import { readWorkspaceText } from "../src/daemon-host/workspace-text-port.ts";
import {
  removeEmptyWorktreeDirectory,
  runWorktreeSetup,
  taskWorktreeDocumentBase,
  workerLedgerPath,
  worktreeAuthoredRelative,
} from "../src/daemon-host/worktree-setup.ts";
import { runtimePidIsAlive } from "../src/runtime-engine/runtime-process-liveness.ts";
import { createWorkspaceScopeReadCases, createWorktreePrivateReadsetCases } from "./socket-owner-boundary.cases.ts";

// --- Original host: socket-owner-boundary.integration.test.ts ---
describe("socket-owner-boundary", () => {
  // The per-user socket root lives under sticky /tmp, so any local user can pre-create the
  // directory name before the daemon does. A real foreign owner needs root to arrange for, so
  // the ownership mismatch is simulated at the exact comparison point the boundary reads:
  // process.getuid is mocked to another uid while the directory keeps its real owner — the same
  // predicate as lstat reporting a directory another local user created. The symlink shapes need
  // no simulation at all.
  const foreignUid = 4242;

  test("relay mode only reuses ownership verification for the validated injected endpoint", () => {
    if (process.platform === "win32") return;
    const relay = path.join(perUserSocketRoot(), `r-${randomBytes(12).toString("hex")}.sock`);
    assert.doesNotThrow(() =>
      assertDaemonSocketDirectory(relay, { HARNESS_DAEMON_RELAY: "1", HARNESS_DAEMON_ENDPOINT: relay }),
    );
    for (const endpoint of ["/tmp/foreign.sock", path.join(perUserSocketRoot(), "daemon.sock")]) {
      assert.throws(
        () => assertDaemonSocketDirectory(endpoint, { HARNESS_DAEMON_RELAY: "1", HARNESS_DAEMON_ENDPOINT: endpoint }),
        /daemon_target_conflict/u,
      );
    }
  });

  function plantedSocketRoot(prefix: string): { readonly parent: string; readonly socketRoot: string } {
    // Socket addresses bind directly under sticky /tmp: the isolated runner's TMPDIR exceeds the
    // 104-byte unix-socket address limit, and /tmp is exactly the environment under test. The
    // caller creates the directories it needs; every test removes the parent again in finally.
    const parent = path.join("/tmp", `${prefix}${randomBytes(6).toString("hex")}`);
    return { parent, socketRoot: path.join(parent, "socket-root") };
  }

  function echoTransport(endpoint: string): UnixSocketTransportServer {
    return createUnixSocketTransportServer({
      daemonId: "socket-owner-boundary",
      socketPath: endpoint,
      createProtocolServer: () => ({
        handle: async (message: JsonRpcRequest | readonly JsonRpcRequest[]) => {
          const request = Array.isArray(message) ? message[0] : message;
          return { jsonrpc: "2.0", id: request.id ?? null, result: { echoed: request.method } };
        },
        close: () => {},
      }),
    });
  }

  /** stop() on a server that never bound rejects with ERR_SERVER_NOT_RUNNING; the refused-start
   * tests call it defensively so a regression that DID bind cannot hold the test process open. */
  async function stopIfBound(transport: UnixSocketTransportServer): Promise<void> {
    try {
      await transport.stop();
    } catch (error) {
      if ((error as { readonly code?: string }).code !== "ERR_SERVER_NOT_RUNNING") throw error;
      consumeKnownError(error);
    }
  }

  test(
    "daemon transport start refuses a socket parent that is a symbolic link",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async () => {
      const { parent, socketRoot: link } = plantedSocketRoot("ha-sob-link-");
      mkdirSync(parent, { recursive: true });
      const planted = path.join(parent, "planted");
      mkdirSync(planted);
      symlinkSync(planted, link);
      const transport = echoTransport(path.join(link, "daemon.sock"));
      try {
        await assert.rejects(transport.start(), /socket directory is unsafe/u);
        assert.equal(existsSync(path.join(link, "daemon.sock")), false);
      } finally {
        await stopIfBound(transport);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "daemon transport start refuses a socket parent pre-created by another user",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async (context) => {
      const { parent, socketRoot } = plantedSocketRoot("ha-sob-foreign-");
      mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
      context.mock.method(process, "getuid", () => foreignUid);
      const transport = echoTransport(path.join(socketRoot, "daemon.sock"));
      try {
        await assert.rejects(transport.start(), /socket directory is unsafe/u);
        assert.equal(existsSync(transport.endpoint), false);
      } finally {
        await stopIfBound(transport);
        removeTempRepository(parent);
      }
    },
  );

  test(
    "daemon transport start accepts an existing socket parent owned by this user",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async () => {
      const { parent, socketRoot } = plantedSocketRoot("ha-sob-accept-");
      mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
      const transport = echoTransport(path.join(socketRoot, "daemon.sock"));
      await transport.start();
      try {
        assert.equal(statSync(socketRoot).mode & 0o777, 0o700);
        assert.deepEqual(await roundtrip(transport.endpoint), {
          jsonrpc: "2.0",
          id: 1,
          result: { echoed: "daemon.ping" },
        });
      } finally {
        await transport.stop();
        removeTempRepository(parent);
      }
    },
  );

  test(
    "client connection refuses a socket under a parent directory another user owns",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async (context) => {
      const { parent, socketRoot } = plantedSocketRoot("ha-sob-client-foreign-");
      mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
      context.mock.method(process, "getuid", () => foreignUid);
      try {
        await assert.rejects(connectSocket(path.join(socketRoot, "daemon.sock"), 75), /socket directory is unsafe/u);
      } finally {
        removeTempRepository(parent);
      }
    },
  );

  test(
    "client connection refuses a socket under a symbolic-link parent directory",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async () => {
      const { parent, socketRoot: link } = plantedSocketRoot("ha-sob-client-link-");
      mkdirSync(parent, { recursive: true });
      const planted = path.join(parent, "planted");
      mkdirSync(planted);
      symlinkSync(planted, link);
      try {
        await assert.rejects(connectSocket(path.join(link, "daemon.sock"), 75), /socket directory is unsafe/u);
      } finally {
        removeTempRepository(parent);
      }
    },
  );

  test(
    "client connection accepts a socket in a parent directory this user owns",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async () => {
      const { parent, socketRoot } = plantedSocketRoot("ha-sob-client-accept-");
      mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
      const server = await echoServer(path.join(socketRoot, "daemon.sock"));
      let client: Awaited<ReturnType<typeof connectSocket>> | undefined;
      try {
        client = await connectSocket(path.join(socketRoot, "daemon.sock"), 2_000);
        const [data] = await once(client, "data");
        assert.equal(data.toString(), "owner-ok");
      } finally {
        client?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        removeTempRepository(parent);
      }
    },
  );

  test(
    "a missing socket parent still reports the native connection error",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5_000,
    },
    async () => {
      const { parent } = plantedSocketRoot("ha-sob-missing-");
      mkdirSync(parent, { recursive: true });
      try {
        await assert.rejects(connectSocket(path.join(parent, "absent", "daemon.sock"), 75), { code: "ENOENT" });
      } finally {
        removeTempRepository(parent);
      }
    },
  );

  async function roundtrip(endpoint: string): Promise<Record<string, unknown>> {
    const client = await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
    try {
      const line = new Promise<string>((resolve, reject) => {
        client.once("error", reject);
        let buffer = "";
        client.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          if (buffer.includes("\n")) resolve(buffer.slice(0, buffer.indexOf("\n")));
        });
      });
      client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.ping", params: {} })}\n`);
      return JSON.parse(await line) as Record<string, unknown>;
    } finally {
      client.destroy();
    }
  }

  async function echoServer(endpoint: string): Promise<net.Server> {
    const server = net.createServer((socket) => socket.end("owner-ok"));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server;
  }
});

// --- Consolidated from unix-socket-path.test.ts ---
describe("unix-socket-path", () => {
  test(
    "Unix daemon endpoints connect independently of long process TMPDIR values",
    {
      skip: process.platform === "win32" ? "requires POSIX Unix-domain sockets" : false,
      timeout: 5000,
    },
    async () => {
      const original = process.env.TMPDIR;
      const id = randomUUID();
      const userRoot = `/tmp/${id}`;
      let endpoints: string[];
      try {
        process.env.TMPDIR = `/tmp/${"packaged-app-temp-".repeat(12)}`;
        endpoints = [localUserDaemonEndpoint(userRoot, id), defaultUnixSocketPath(id)];
        process.env.TMPDIR = "/tmp/another-runtime";
        assert.deepEqual([localUserDaemonEndpoint(userRoot, id), defaultUnixSocketPath(id)], endpoints);
        assert.notEqual(localUserDaemonEndpoint(`${userRoot}-other`, id), endpoints[0]);
        assert.notEqual(localUserDaemonEndpoint(userRoot, `${id}-other`), endpoints[0]);
        assert.notEqual(defaultUnixSocketPath(id, 1001), defaultUnixSocketPath(id, 1002));
      } finally {
        if (original === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = original;
      }
      for (const endpoint of endpoints) {
        assert.ok(Buffer.byteLength(endpoint) < 104, endpoint);
        mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
        assert.equal(statSync(path.dirname(endpoint)).uid, process.getuid!());
        const server = net.createServer((socket) => socket.end("connected"));
        let client: net.Socket | undefined;
        try {
          server.listen(endpoint);
          await once(server, "listening");
          client = net.createConnection(endpoint);
          const [data] = await once(client, "data");
          assert.equal(data.toString(), "connected");
        } finally {
          client?.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    },
  );
});

// --- Consolidated from windows-process-group.integration.test.ts ---
describe("windows-process-group", () => {
  for (const stop of ["sweep", "host-exit"] as const)
    test(
      `Windows ${stop} proves an orphan grandchild stopped through the persisted job`,
      {
        skip: process.platform !== "win32" ? "requires Windows Job Objects" : false,
        timeout: 90_000,
      },
      async () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-windows-job-")),
          dispatchId = "dispatch_454545454545454545454545",
          providerPath = path.join(rootDir, "provider.mjs");
        // The intermediate exits before the readiness event. A later PPID walk cannot find this
        // grandchild, and detached:true exercises inheritance through libuv's own nested jobs.
        const intermediate = `const {spawn}=require('node:child_process');
        const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],
          {detached:true,stdio:'ignore',windowsHide:true});
        child.unref();process.send(child.pid,()=>process.disconnect());`;
        writeFileSync(
          providerPath,
          `import {spawn} from 'node:child_process';
        const child=spawn(process.execPath,['-e',${JSON.stringify(intermediate)}],
          {stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
        let grandchild;child.on('message',pid=>grandchild=pid);
        child.on('exit',()=>console.log(JSON.stringify({type:'thread.started',thread_id:'job-test',grandchild})));
        setInterval(()=>{},1000);`,
        );
        openDispatchStream(rootDir, {
          dispatchId,
          runtimeSessionId: "runtime_454545454545454545454545",
          instanceId: "job-test",
          taskId: null,
          executionId: null,
          startedAt: new Date().toISOString(),
          kindId: "codex",
        });
        let runtime: ReturnType<typeof launchNative> | undefined;
        try {
          runtime = launchNative(
            {
              executablePath: process.execPath,
              args: [providerPath],
              cwd: rootDir,
              env: process.env,
              prompt: "test",
            } as never,
            { rootDir, dispatchId },
          );
          const exited = new Promise<void>((resolve) => runtime!.onExit(() => resolve())),
            grandchild = await new Promise<number>((resolve) =>
              runtime!.onOutput((chunk) => {
                const event = JSON.parse(chunk) as { grandchild?: number };
                if (event.grandchild) resolve(event.grandchild);
              }),
            ),
            identity = { pid: runtime.pid, dispatch: { rootDir, dispatchId } };
          assert.equal(runtimePidIsAlive(grandchild), true);
          assert.ok(
            readDispatchStreamSummary(rootDir, dispatchId)!.records.some(
              (record) => record.kind === "process_containment",
            ),
          );
          assert.equal(probeProcessGroup(identity), "running");
          if (stop === "sweep") reconcileProcessGroup(identity);
          else process.kill(runtime.pid);
          await exited;
          while (probeProcessGroup(identity) !== "proven_stopped")
            await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(runtimePidIsAlive(grandchild), false);
        } finally {
          if (runtime) {
            await runtime.terminateTree?.();
            runtime.release?.();
          }
          removeTempRepository(rootDir);
        }
      },
    );
});

// --- Consolidated from workspace-text-port.test.ts ---
describe("workspace-text-port", () => {
  test("generic workspace text reads reject authored documents; the port is the only reader", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-workspace-text-port-")),
      authoredRoot = path.join(root, "harness"),
      planPath = "harness/tasks/example/task_plan.md",
      planBody = "# Plan\n\n## Goal\n",
      packetPath = "harness/input.json",
      packetBody = "{}";
    t.after(() => removeTempRepository(root));
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    mkdirSync(path.dirname(path.join(root, planPath)), { recursive: true });
    writeFileSync(path.join(root, planPath), planBody);
    writeFileSync(path.join(root, packetPath), packetBody);
    symlinkSync(path.join(root, planPath), path.join(root, "plan-alias.md"));

    for (const requested of [planPath, path.join(root, planPath), "plan-alias.md"]) {
      assert.throws(() => readWorkspaceText(root, requested, "planFile"), /authored-document-read-port/u, requested);
    }

    assert.equal(readAuthoredDocumentBytes(authoredRoot, "tasks/example/task_plan.md").toString("utf8"), planBody);
    assert.equal(workspaceText(root, planPath, "planFile"), planBody);

    // A non-authored workspace packet stays readable through the generic adapter.
    assert.equal(readWorkspaceText(root, packetPath, "fromFile"), packetBody);
  });

  test("workspaceText resolves authored task packets when rootDir and fromFile use distinct path aliases", (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-workspace-text-alias-")),
      realRoot = path.join(parent, "real-repo"),
      aliasRoot = path.join(parent, "alias-repo"),
      packetRel = "harness/tasks/example/artifacts/reports/review-1.json",
      packetBody = '{"verdict":"approved"}\n';
    t.after(() => removeTempRepository(parent));
    mkdirSync(path.dirname(path.join(realRoot, packetRel)), { recursive: true });
    writeFileSync(path.join(realRoot, packetRel), packetBody);
    symlinkSync(realRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");
    assert.equal(workspaceText(realRoot, path.join(aliasRoot, packetRel), "fromFile"), packetBody);
    assert.equal(workspaceText(aliasRoot, path.join(realRoot, packetRel), "fromFile"), packetBody);
  });
});

// --- Consolidated from worktree-ledger-link.test.ts ---
describe("worktree-ledger-link", () => {
  const taskId = "task-x",
    packageName = `${taskId}-fixture`,
    plan = path.join("harness", "tasks", packageName, "task_plan.md"),
    skill = path.join("harness", "skills", "review", "SKILL.md");

  test("a managed worktree holds only its own task package copy, and out-of-package ledger writes cannot reach the canonical checkout", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      mirror = path.join(worktree.cwd, "harness");
    await addManagedWorktree(root, worktree);
    assert.equal(existsSync(mirror), false, "git checks out no ledger of its own");
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
    // Every later start or dispatch prepares again: it keeps the own-package copy and sweeps what an
    // older layout left behind.
    mkdirSync(path.join(root, "harness", "facts"));
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });

    // One real directory holding independent copies: only accepted doc-sync writes reach the center. No other ledger directory resolves under the worktree root.
    assert.equal(lstatSync(mirror).isDirectory(), true);
    const workerPackage = path.join(mirror, "tasks", packageName),
      workerPlan = path.join(workerPackage, "task_plan.md"),
      canonicalPlan = path.join(root, plan);
    writeFileSync(workerPlan, "# Updated Plan\n");
    assert.equal(readFileSync(canonicalPlan, "utf8"), "# Plan\n", "worker edits do not mutate canonical files");
    writeFileSync(path.join(workerPackage, "closeout.md"), "# Closeout\n");
    assert.equal(
      readFileSync(path.join(root, "harness", "tasks", packageName, "closeout.md"), "utf8"),
      "# Old Closeout\n",
      "the own package reaches the ledger only through versioned doc-sync",
    );

    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
    assert.equal(readFileSync(workerPlan, "utf8"), "# Updated Plan\n", "repeated setup retains worker edits");
    assert.equal(
      readFileSync(taskWorktreeDocumentBase(worktree.cwd, `tasks/${packageName}/task_plan.md`), "utf8"),
      "# Plan\n",
      "repeated setup retains the original version base",
    );

    // A worker deleting or writing an out-of-package private file under its own root fails right
    // there. Runtime consumers instead receive a worker-local copy, so deleting or editing that
    // path cannot change the canonical file (the incident this closes: a deleted skill left every
    // agent referencing it undispatchable).
    const canonicalSkill = path.join(root, skill);
    assert.throws(() => rmSync(path.join(worktree.cwd, skill)), { code: "ENOENT" });
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");
    assert.throws(() => writeFileSync(path.join(worktree.cwd, skill), "mutated\n"), { code: "ENOENT" });
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");
    assert.deepEqual(readdirSync(mirror).sort(), ["tasks"]);
    assert.equal(lstatSync(path.join(mirror, "tasks")).isSymbolicLink(), false, "tasks holds the link, it is not one");
    assert.deepEqual(readdirSync(path.join(mirror, "tasks")), [packageName]);
    assert.equal(lstatSync(workerPackage).isSymbolicLink(), false, "the package parent stays in the worker checkout");
    assert.equal(existsSync(path.join(mirror, "skills")), false, "out-of-package ledger content does not resolve");
    assert.equal(existsSync(path.join(mirror, "facts")), false);
    const workerSkill = workerLedgerPath(root, worktree.cwd, canonicalSkill);
    assert.notEqual(workerSkill, canonicalSkill);
    assert.equal(readFileSync(workerSkill, "utf8"), "# Review\n");
    writeFileSync(workerSkill, "worker mutation\n");
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");
    rmSync(workerSkill);
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");
    const workerSkillDirectory = workerLedgerPath(root, worktree.cwd, path.dirname(canonicalSkill));
    assert.equal(readFileSync(path.join(workerSkillDirectory, "SKILL.md"), "utf8"), "# Review\n");
    writeFileSync(path.join(workerSkillDirectory, "SKILL.md"), "directory mutation\n");
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");
    // A directory symlink for the own package would resolve `../../skills` from its canonical target and bypass the
    // direct-path check above. The worker package is real, so the same relative write stays inside the worker mirror.
    assert.throws(() =>
      execFileSync(
        process.execPath,
        ["-e", "require('node:fs').rmSync(process.argv[1])", path.join("..", "..", "skills", "review", "SKILL.md")],
        { cwd: workerPackage, stdio: "pipe" },
      ),
    );
    assert.equal(readFileSync(canonicalSkill, "utf8"), "# Review\n");

    assert.equal(git(worktree.cwd, "status", "--porcelain"), "", "the ledger directory is ignored, not untracked");
    git(worktree.cwd, "add", "-A");
    assert.equal(git(worktree.cwd, "diff", "--cached", "--name-only"), "", "git add -A stages nothing of the ledger");
    // The probe tools/check-private-boundary.mjs runs in every checkout: git refuses a path beyond a link.
    git(worktree.cwd, "check-ignore", "--no-index", "-q", "harness/__boundary_probe__");
    assert.equal(git(root, "status", "--porcelain"), "", "the canonical checkout stays clean");

    // Paths under the worker's own package resolve under its own root; anything else in the ledger
    // keeps the canonical path it came from.
    assert.equal(workerLedgerPath(root, worktree.cwd, path.join(root, plan)), path.join(worktree.cwd, plan));
    const isolatedSkill = workerLedgerPath(root, worktree.cwd, path.join(root, skill));
    assert.notEqual(isolatedSkill, path.join(root, skill));
    assert.equal(readFileSync(isolatedSkill, "utf8"), "directory mutation\n");
    // Controls: a reviewer runs in the canonical checkout and keeps its paths; a cwd that holds no ledger, a cwd
    // whose `harness` is some other directory, and a path outside the ledger are left alone.
    assert.equal(workerLedgerPath(root, root, path.join(root, plan)), path.join(root, plan));
    mkdirSync(path.dirname(path.join(root, "packages", "copy", plan)), { recursive: true });
    writeFileSync(path.join(root, "packages", "copy", plan), "# A stale copy\n");
    assert.equal(workerLedgerPath(root, path.join(root, "packages"), path.join(root, plan)), path.join(root, plan));
    assert.equal(
      workerLedgerPath(root, path.join(root, "packages", "copy"), path.join(root, plan)),
      path.join(root, plan),
    );
    assert.equal(workerLedgerPath(root, worktree.cwd, path.join(root, "README.md")), path.join(root, "README.md"));
  });

  test("an executable ledger entry is copied with the sibling modules it imports", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      entryDirectory = path.join(root, "harness", "skills", "scripted"),
      canonicalEntry = path.join(entryDirectory, "run.mjs"),
      sibling = path.join(entryDirectory, "helper.mjs");
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
    mkdirSync(entryDirectory, { recursive: true });
    writeFileSync(canonicalEntry, 'import "./helper.mjs";\n');
    writeFileSync(sibling, "export const helper = true;\n");

    // A script is executed from its directory: `./helper.mjs` is part of the entry, so a copy that
    // takes only run.mjs is not a runnable entry. This is the isolated-test dispatcher's failure
    // shape (dispatch-isolated-test.mjs next to test-resources.mjs and the queue files).
    const workerEntry = workerLedgerPath(root, worktree.cwd, canonicalEntry);
    assert.notEqual(workerEntry, canonicalEntry);
    assert.equal(readFileSync(workerEntry, "utf8"), 'import "./helper.mjs";\n');
    assert.equal(
      readFileSync(path.join(path.dirname(workerEntry), "helper.mjs"), "utf8"),
      "export const helper = true;\n",
    );
    assert.equal(readFileSync(sibling, "utf8"), "export const helper = true;\n", "the canonical sibling is only read");
  });

  test("a worktree materialized by the all-links layout is swept to the own-package copy at the next setup", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      mirror = path.join(worktree.cwd, "harness");
    await addManagedWorktree(root, worktree);
    mkdirSync(mirror, { recursive: true });
    // The layout before only the own package was linked: every ledger directory as one top-level link,
    // the own package reachable through the tasks link.
    for (const name of ["tasks", "skills", "facts"])
      symlinkDirectory(path.join(root, "harness", name), path.join(mirror, name));

    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });

    assert.deepEqual(readdirSync(mirror).sort(), ["tasks"]);
    assert.deepEqual(readdirSync(path.join(mirror, "tasks")), [packageName]);
    assert.equal(lstatSync(path.join(mirror, "tasks", packageName)).isSymbolicLink(), false);
    assert.equal(existsSync(path.join(mirror, "skills")), false);
  });

  test("a missing or replaced worker mirror is recreated without following its replacement symlink", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      mirror = path.join(worktree.cwd, "harness"),
      external = path.join(root, "external"),
      sentinel = path.join(external, "keep.txt");
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });

    removeTempRepository(mirror);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
    assert.equal(lstatSync(path.join(mirror, "tasks", packageName)).isDirectory(), true);

    mkdirSync(external);
    writeFileSync(sentinel, "keep\n");
    removeTempRepository(mirror);
    symlinkDirectory(external, mirror);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });

    assert.equal(lstatSync(mirror).isDirectory(), true);
    assert.equal(lstatSync(path.join(mirror, "tasks", packageName)).isDirectory(), true);
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
  });

  test("an occurrence worktree with no task holds no ledger link", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", "occ-1"), branch: "occ-1", baseRef: "origin/main" },
      mirror = path.join(worktree.cwd, "harness");
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId: null, steps: [] });
    assert.equal(existsSync(mirror), false);
  });

  test("reclaiming a managed worktree removes the links and leaves the ledger", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" };
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });

    assert.deepEqual(await reclaimManagedWorktree(root, worktree), {
      outcome: "removed",
      archiveTag: null,
      unmergedCommits: 0,
    });
    assert.equal(existsSync(worktree.cwd), false);
    assert.equal(readFileSync(path.join(root, plan), "utf8"), "# Plan\n", "the ledger itself is untouched");
  });

  test("a worktree kept for uncommitted work keeps its work and loses only the links", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" };
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
    writeFileSync(path.join(worktree.cwd, "README.md"), "edited in the worktree\n");

    assert.deepEqual(await reclaimManagedWorktree(root, worktree), {
      outcome: "retained",
      reason: "uncommitted changes",
    });
    assert.equal(readFileSync(path.join(worktree.cwd, "README.md"), "utf8"), "edited in the worktree\n");
    assert.deepEqual(readdirSync(path.join(worktree.cwd, "harness")), []);
    assert.equal(existsSync(taskWorktreeDocumentBase(worktree.cwd, "")), false, "reclamation removes local bases too");
    assert.equal(readFileSync(path.join(root, plan), "utf8"), "# Plan\n");
  });

  for (const legacy of [false, true]) {
    test(`reclaim without .git ${legacy ? "clears legacy ledger links" : "retains real ledger copies and user additions"} before judging remaining contents`, async (t) => {
      const root = repositoryFixture(t),
        worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" };
      await addManagedWorktree(root, worktree);
      if (legacy) symlinkDirectory(path.join(root, "harness", "tasks"), path.join(worktree.cwd, "harness", "tasks"));
      else {
        await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [] });
        workerLedgerPath(root, worktree.cwd, path.join(root, skill));
        writeFileSync(path.join(worktree.cwd, "harness", "note.txt"), "user addition\n");
      }
      for (const name of [".git", "README.md", ".gitignore"]) rmSync(path.join(worktree.cwd, name));
      const result = await reclaimManagedWorktree(root, worktree);
      if (legacy) {
        assert.deepEqual(result, { outcome: "removed", archiveTag: null, unmergedCommits: 0 });
        assert.equal(existsSync(worktree.cwd), false);
      } else {
        assert.deepEqual(result, { outcome: "retained", reason: "missing .git marker; directory contains user files" });
        assert.equal(readFileSync(path.join(worktree.cwd, "harness", "note.txt"), "utf8"), "user addition\n");
        assert.equal(readFileSync(path.join(worktree.cwd, plan), "utf8"), "# Plan\n");
      }
      assert.equal(readFileSync(path.join(root, plan), "utf8"), "# Plan\n");
      assert.equal(readFileSync(path.join(root, skill), "utf8"), "# Review\n");
    });
  }

  for (const links of [false, true]) {
    test(`reclaim without .git retains user ${links ? "links to unrelated directories" : "directories with setup names"}`, async (t) => {
      const root = repositoryFixture(t),
        cwd = path.join(root, ".worktrees", "user-content"),
        external = path.join(root, "external");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(external);
      writeFileSync(path.join(external, "note.txt"), "outside bytes\n");
      for (const name of ["node_modules", ".harness", "harness"]) {
        if (links) symlinkDirectory(external, path.join(cwd, name));
        else {
          mkdirSync(path.join(cwd, name));
          writeFileSync(path.join(cwd, name, "note.txt"), "user bytes\n");
        }
      }
      assert.deepEqual(await reclaimManagedWorktree(root, { cwd, branch: "user-content", baseRef: "origin/main" }), {
        outcome: "retained",
        reason: "missing .git marker; directory contains user files",
      });
      for (const name of ["node_modules", ".harness", "harness"])
        assert.equal(
          readFileSync(path.join(cwd, name, "note.txt"), "utf8"),
          links ? "outside bytes\n" : "user bytes\n",
        );
      assert.equal(readFileSync(path.join(external, "note.txt"), "utf8"), "outside bytes\n");
    });
  }

  for (const mixed of [false, true]) {
    for (const userLink of ["my-notes", "tasks", "renamed-tasks"] as const) {
      test(`reclaim without .git preserves ${mixed ? "mixed managed/user" : "user-only"} ledger links: ${userLink}`, async (t) => {
        const root = repositoryFixture(t),
          cwd = path.join(root, ".worktrees", "user-ledger-link"),
          mirror = path.join(cwd, "harness"),
          external = path.join(path.dirname(root), "user-notes"),
          target = userLink === "renamed-tasks" ? path.join(root, "harness", "tasks") : external,
          link = path.join(mirror, userLink),
          managed = path.join(mirror, "skills");
        mkdirSync(mirror, { recursive: true });
        mkdirSync(external);
        writeFileSync(path.join(external, "note.txt"), "user bytes\n");
        symlinkDirectory(target, link);
        if (mixed) symlinkDirectory(path.join(root, "harness", "skills"), managed);
        const originalTarget = readlinkSync(link);
        writeFileSync(path.join(root, "README.md"), "outer unmerged commit\n");
        git(root, "add", "README.md");
        git(root, "commit", "-qm", "outer unmerged commit");
        writeFileSync(path.join(root, "README.md"), "outer dirty bytes\n");
        const before = {
            head: git(root, "rev-parse", "HEAD"),
            status: git(root, "status", "--porcelain"),
            tags: git(root, "tag", "--list"),
          },
          result = await reclaimManagedWorktree(root, { cwd, branch: "user-ledger-link", baseRef: "origin/main" });
        t.diagnostic(
          JSON.stringify({ userLink, mixed, result, entries: existsSync(mirror) ? readdirSync(mirror) : null }),
        );
        assert.equal(
          lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(),
          true,
          "the user's link itself must survive",
        );
        assert.equal(readlinkSync(link), originalTarget);
        assert.deepEqual(result, { outcome: "retained", reason: "missing .git marker; directory contains user files" });
        assert.deepEqual(readdirSync(mirror), [userLink], "only the genuine managed link may be removed");
        assert.equal(existsSync(managed), false);
        assert.equal(readFileSync(path.join(external, "note.txt"), "utf8"), "user bytes\n");
        assert.equal(readFileSync(path.join(root, skill), "utf8"), "# Review\n");
        assert.equal(readFileSync(path.join(root, plan), "utf8"), "# Plan\n");
        assert.equal(readFileSync(path.join(root, "README.md"), "utf8"), "outer dirty bytes\n");
        assert.deepEqual(
          {
            head: git(root, "rev-parse", "HEAD"),
            status: git(root, "status", "--porcelain"),
            tags: git(root, "tag", "--list"),
          },
          before,
        );
      });
    }
  }

  test("empty directory removal refuses user files even if they arrive after the emptiness check", (t) => {
    const root = repositoryFixture(t),
      cwd = path.join(root, "residue");
    mkdirSync(cwd);
    assert.deepEqual(readdirSync(cwd), []);
    writeFileSync(path.join(cwd, "late-note.txt"), "keep\n");
    assert.throws(() => removeEmptyWorktreeDirectory(cwd), { code: "ENOTEMPTY" });
    assert.equal(readFileSync(path.join(cwd, "late-note.txt"), "utf8"), "keep\n");
  });

  /** One directory junction, the way the ledger links are made on every platform the daemon runs on. */
  function symlinkDirectory(target: string, link: string): void {
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(target, link, "junction");
  }

  /** A project repository as `ha init` leaves it: the ledger directory is ignored, so no worktree checks it out. */
  function repositoryFixture(t: TestContext): string {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-worktree-ledger-"))),
      remote = path.join(base, "remote.git"),
      root = path.join(base, "canonical");
    t.after(() => removeTempRepository(base));
    git(base, "init", "--bare", "-q", remote);
    git(base, "init", "-q", "-b", "main", root);
    git(root, "config", "user.name", "Worktree Test");
    git(root, "config", "user.email", "worktree@example.invalid");
    writeFileSync(path.join(root, "README.md"), "base\n");
    writeFileSync(path.join(root, ".gitignore"), "/harness/\n/ledger-data/\n/.harness/\n/.worktrees/\n");
    git(root, "add", "README.md", ".gitignore");
    git(root, "commit", "-qm", "base");
    // origin/main as a worktree base, without a push: the fixture stays hermetic and the worker
    // runtime this test also runs under refuses every push that is not a task branch.
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [file, body] of [
      [plan, "# Plan\n"],
      [path.join("harness", "tasks", packageName, "closeout.md"), "# Old Closeout\n"],
      [skill, "# Review\n"],
      [path.join("harness", "harness.yaml"), "layout:\n"],
      [path.join("harness", ".git", "HEAD"), "ref: refs/heads/main\n"],
    ] as const) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), body);
    }
    return root;
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  for (const retired of [false, true]) {
    test(`a pre-base package recovers acknowledged reports and preserves ${retired ? "retired" : "updated"} foreign documents without clocks`, (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-legacy-document-bases-")),
        worker = path.join(root, "worker"),
        packagePath = "tasks/task-legacy-fixture",
        report = `${packagePath}/artifacts/report.md`,
        ruling = `${packagePath}/artifacts/ruling.md`,
        fresh = `${packagePath}/artifacts/new.md`,
        executionIds = ["execution-legacy-old", "execution-legacy-new"],
        oldActor = { principal: { personId: "owner" }, executor: { kind: "agent", id: "old-runtime" } },
        ceo = { principal: { personId: "owner" }, executor: null },
        blobs = new Map([
          ["report-v1", Buffer.from("report v1\n")],
          ["unrelated-report", Buffer.from("unrelated execution report\n")],
          ["ruling-v1", Buffer.from("ruling v1\n")],
          ["ruling-v2", Buffer.from("CEO supplement\n")],
        ]);
      t.after(() => removeTempRepository(root));
      mkdirSync(path.join(root, "harness"));
      mkdirSync(path.dirname(path.join(worker, "harness", report)), { recursive: true });
      mkdirSync(path.join(worker, ".git"));
      writeFileSync(path.join(worker, "harness", report), "worker report v2\n");
      writeFileSync(path.join(worker, "harness", ruling), "ruling v1\n");
      writeFileSync(path.join(worker, "harness", fresh), "new worker output\n");
      if (retired) {
        // A crash can leave only part of the legacy package's bases recovered.
        const base = taskWorktreeDocumentBase(worker, report);
        mkdirSync(path.dirname(base), { recursive: true });
        writeFileSync(base, "report v1\n");
      }
      const change = (target: string, sha256: string | null) => ({
          path: target,
          baseBlobSha256: null,
          candidate: sha256 === null ? null : { sha256, size: blobs.get(sha256)!.length, mediaType: "text/markdown" },
        }),
        events = [
          {
            schema: "doc-event/v1",
            type: "documents_written",
            workspaceRevision: 3,
            actor: oldActor,
            source: "local",
            payload: { executionId: "execution-another-task", changes: [change(report, "unrelated-report")] },
          },
          {
            schema: "doc-event/v1",
            type: "documents_written",
            workspaceRevision: 2,
            occurredAt: "1900-01-01T00:00:00.000Z",
            actor: ceo,
            source: "local",
            payload: { executionId: null, changes: [change(ruling, retired ? null : "ruling-v2")] },
          },
          {
            schema: "doc-event/v1",
            type: "documents_written",
            workspaceRevision: 1,
            occurredAt: "2100-01-01T00:00:00.000Z",
            actor: oldActor,
            source: "local",
            payload: {
              executionId: "execution-legacy-old",
              changes: [change(report, "report-v1"), change(ruling, "ruling-v1")],
            },
          },
        ];
      let queries = 0;
      const inventory = taskWorktreeCandidateInventory(
        root,
        worker,
        packagePath,
        { repoId: "legacy", revision: 2, headDigest: `sha256:${"0".repeat(64)}` },
        {
          executionIds,
          store: {
            queryEvents: ({ revisionBound }: { revisionBound?: number }) => {
              queries += 1;
              return events
                .filter((event) => revisionBound === undefined || event.workspaceRevision < revisionBound)
                .slice(0, 1);
            },
            readContentBlob: (sha256: string) => blobs.get(sha256) ?? null,
          } as never,
        },
      );
      assert.deepEqual(inventory!.rows.map((row) => row.path).sort(), [fresh, report].sort());
      assert.equal(
        Buffer.from(inventory!.rows.find((row) => row.path === report)!.baseBytes!).toString(),
        "report v1\n",
      );
      assert.equal(inventory!.rows.find((row) => row.path === fresh)!.baseBytes, null);
      assert.equal(queries, 4, "revision pages cross the last page and stop on EOF");
      assert.equal(readFileSync(taskWorktreeDocumentBase(worker, ruling), "utf8"), "ruling v1\n");
      unlinkSync(taskWorktreeDocumentBase(worker, ruling));
      writeFileSync(path.join(worker, "harness", ruling), "unidentifiable foreign edit\n");
      const unknown = taskWorktreeCandidateInventory(
        root,
        worker,
        packagePath,
        { repoId: "legacy", revision: 2, headDigest: `sha256:${"0".repeat(64)}` },
        {
          store: {
            queryEvents: ({ revisionBound }: { revisionBound?: number }) =>
              events.filter((event) => revisionBound === undefined || event.workspaceRevision < revisionBound),
            readContentBlob: (sha256: string) => blobs.get(sha256) ?? null,
          } as never,
        },
      );
      assert.equal(
        unknown!.rows.find((row) => row.path === ruling)!.baseBytes,
        null,
        "unknown edits never adopt the CEO's current version",
      );
    });
  }

  for (const dirty of [false, true]) {
    test(`tracked ledger bases stay outside Git's visible worktree and are reclaimed with a ${dirty ? "retained" : "removed"} checkout`, async (t) => {
      const root = repositoryFixture(t),
        worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" };
      // This repository deliberately does not ignore its localRoot.
      writeFileSync(path.join(root, ".gitignore"), "/.worktrees/\n/harness/.git/\n");
      git(root, "add", ".gitignore", "harness/tasks", "harness/harness.yaml");
      git(root, "commit", "-qm", "tracked authored documents");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      const lateDocument = `harness/tasks/${packageName}/artifacts/accepted-after-checkout.md`;
      mkdirSync(path.dirname(path.join(root, lateDocument)), { recursive: true });
      writeFileSync(path.join(root, lateDocument), "accepted center bytes\n");
      await addManagedWorktree(root, worktree);
      await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: true });
      const base = taskWorktreeDocumentBase(worktree.cwd, ""),
        original = taskWorktreeDocumentBase(worktree.cwd, `tasks/${packageName}/task_plan.md`);
      assert.equal(path.relative(worktree.cwd, base).startsWith(`..${path.sep}`), true);
      assert.equal(readFileSync(original, "utf8"), "# Plan\n");
      assert.equal(
        existsSync(path.join(worktree.cwd, lateDocument)),
        false,
        "setup does not add authored files outside Git checkout",
      );
      assert.equal(
        readFileSync(taskWorktreeDocumentBase(worktree.cwd, lateDocument.slice("harness/".length)), "utf8"),
        "accepted center bytes\n",
      );
      assert.equal(git(worktree.cwd, "status", "--porcelain", "--untracked-files=all"), "");
      if (dirty) writeFileSync(path.join(worktree.cwd, "README.md"), "unfinished work\n");
      const reclaimed = await reclaimManagedWorktree(root, worktree);
      assert.equal(reclaimed.outcome, dirty ? "retained" : "removed");
      assert.equal(existsSync(base), false, "node-local bases leave with worktree reclamation");
      if (dirty) assert.equal(readFileSync(path.join(worktree.cwd, "README.md"), "utf8"), "unfinished work\n");
    });
  }

  test("runWorktreeSetup refreshes unmodified canonical task docs and bases without overwriting local edits", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      pkgCanonical = path.join(root, "harness", "tasks", packageName),
      pkgWorktree = path.join(worktree.cwd, "harness", "tasks", packageName),
      planLogical = `tasks/${packageName}/task_plan.md`,
      closeoutLogical = `tasks/${packageName}/closeout.md`,
      returnLogical = `tasks/${packageName}/returns/round-2.md`;
    writeFileSync(path.join(pkgCanonical, "closeout.md"), "# Closeout\n\n## Summary\nSkeleton.\n");
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: true });

    // Worker edits closeout.md locally while leaving task_plan.md untouched.
    writeFileSync(path.join(pkgWorktree, "closeout.md"), "# Closeout\n\n## Summary\nWorker draft.\n");
    // CEO updates task_plan.md in canonical and adds a return brief before next dispatch.
    writeFileSync(path.join(pkgCanonical, "task_plan.md"), "# Plan\n\n## Rework\nFix round 2.\n");
    mkdirSync(path.join(pkgCanonical, "returns"), { recursive: true });
    writeFileSync(path.join(pkgCanonical, "returns", "round-2.md"), "# Return 2\nCheck closeout.\n");

    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: false });
    assert.equal(readFileSync(path.join(pkgWorktree, "task_plan.md"), "utf8"), "# Plan\n\n## Rework\nFix round 2.\n");
    assert.equal(
      readFileSync(taskWorktreeDocumentBase(worktree.cwd, planLogical), "utf8"),
      "# Plan\n\n## Rework\nFix round 2.\n",
      "base anchor must advance with the refreshed canonical task_plan.md",
    );
    assert.equal(
      readFileSync(path.join(pkgWorktree, "returns", "round-2.md"), "utf8"),
      "# Return 2\nCheck closeout.\n",
    );
    assert.equal(
      readFileSync(taskWorktreeDocumentBase(worktree.cwd, returnLogical), "utf8"),
      "# Return 2\nCheck closeout.\n",
    );
    assert.equal(
      readFileSync(path.join(pkgWorktree, "closeout.md"), "utf8"),
      "# Closeout\n\n## Summary\nWorker draft.\n",
      "locally modified files in worktree must not be clobbered",
    );
    // Even if CEO also modified closeout.md concurrently, setup preserves worktree edit + old base for CAS.
    writeFileSync(path.join(pkgCanonical, "closeout.md"), "# Closeout\n\n## Summary\nCEO edit.\n");
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: false });
    assert.equal(
      readFileSync(path.join(pkgWorktree, "closeout.md"), "utf8"),
      "# Closeout\n\n## Summary\nWorker draft.\n",
    );
    assert.equal(
      readFileSync(taskWorktreeDocumentBase(worktree.cwd, closeoutLogical), "utf8"),
      "# Closeout\n\n## Summary\nSkeleton.\n",
    );
    // A missing reference must restore the latest accepted source, not resurrect its old base.
    unlinkSync(path.join(pkgWorktree, "task_plan.md"));
    const latestPlan = "# Plan\n\n## Rework\nFix round 3.\n";
    writeFileSync(path.join(pkgCanonical, "task_plan.md"), latestPlan);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: false });
    assert.equal(readFileSync(path.join(pkgWorktree, "task_plan.md"), "utf8"), latestPlan);
    assert.equal(readFileSync(taskWorktreeDocumentBase(worktree.cwd, planLogical), "utf8"), latestPlan);
  });

  test("review setup materializes fresh packages but preserves existing copies and bases until implementation resumes", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      canonicalPlan = path.join(root, plan),
      workerPlan = path.join(worktree.cwd, plan),
      base = () => readFileSync(taskWorktreeDocumentBase(worktree.cwd, `tasks/${packageName}/task_plan.md`), "utf8"),
      setup = { rootDir: root, cwd: worktree.cwd, taskId, steps: [], refreshTaskPackage: false };
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ ...setup, fresh: true });
    assert.equal(readFileSync(workerPlan, "utf8"), "# Plan\n");
    assert.equal(base(), "# Plan\n");

    const updated = "# Owner's updated plan\n",
      newArtifact = path.join("harness", "tasks", packageName, "artifacts", "owner.md");
    writeFileSync(canonicalPlan, updated);
    mkdirSync(path.dirname(path.join(root, newArtifact)), { recursive: true });
    writeFileSync(path.join(root, newArtifact), "# Owner's new evidence\n");
    await runWorktreeSetup(setup);
    assert.equal(readFileSync(workerPlan, "utf8"), "# Plan\n", "review must not refresh the existing package");
    assert.equal(base(), "# Plan\n", "review must not acknowledge a newer canonical base");
    assert.equal(existsSync(path.join(worktree.cwd, newArtifact)), false, "review must not inject new owner artifacts");

    await runWorktreeSetup({ ...setup, refreshTaskPackage: true });
    assert.equal(readFileSync(workerPlan, "utf8"), updated);
    assert.equal(base(), updated);
    assert.equal(readFileSync(path.join(worktree.cwd, newArtifact), "utf8"), "# Owner's new evidence\n");
  });

  test("declared custom authoredRoot mirrors inside the worktree and returns candidate inventory", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ext-ledger-"));
    t.after(() => removeTempRepository(parent));
    const root = path.join(parent, "repo"),
      extLedger = path.join(root, "ledger-data"),
      pkg = path.join(extLedger, "tasks", packageName),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" };
    mkdirSync(root, { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    writeFileSync(path.join(root, ".gitignore"), "/harness/\n/ledger-data/\n/.harness/\n/.worktrees/\n");
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: ledger-data\n  localRoot: .harness\n",
    );
    writeFileSync(path.join(root, "README.md"), "# Host\n");
    git(root, "add", ".gitignore", "README.md");
    git(root, "commit", "-qm", "init");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "task_plan.md"), "# External Plan\n");
    writeFileSync(path.join(pkg, "closeout.md"), "## Summary\nSkeleton\n");

    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: true });

    const worktreePkg = path.join(worktree.cwd, "ledger-data", "tasks", packageName);
    assert.equal(existsSync(path.join(worktreePkg, "task_plan.md")), true);
    const readablePlan = workerLedgerPath(root, worktree.cwd, path.join(pkg, "task_plan.md"));
    assert.equal(readablePlan, realpathSync(path.join(worktreePkg, "task_plan.md")));

    writeFileSync(path.join(worktreePkg, "closeout.md"), "## Summary\nExternal complete\n");
    writeFileSync(path.join(worktreePkg, "artifacts-note.md"), "note\n");
    mkdirSync(path.join(worktreePkg, "artifacts"), { recursive: true });
    writeFileSync(path.join(worktreePkg, "artifacts", "explainer.html"), "<html>ok</html>\n");

    const inventory = taskWorktreeCandidateInventory(root, worktree.cwd, `tasks/${packageName}`, {
      repoId: "ext",
      revision: 1,
      headDigest: `sha256:${"0".repeat(64)}`,
    });
    assert.ok(inventory, "custom authoredRoot worktree must produce candidate inventory");
    const paths = inventory.rows.map((row) => row.path).sort();
    assert.deepEqual(paths, [
      `tasks/${packageName}/artifacts-note.md`,
      `tasks/${packageName}/artifacts/explainer.html`,
      `tasks/${packageName}/closeout.md`,
    ]);
  });

  test("an authored root outside a checkout uses a worker-owned local mirror path", () => {
    const rootDir = path.resolve("repo");
    assert.equal(worktreeAuthoredRelative({ rootDir, authoredRoot: path.resolve("external-ledger") }), "harness");
    assert.equal(worktreeAuthoredRelative({ rootDir, authoredRoot: rootDir }), "harness");
  });

  test("an already accepted edge copy acknowledges the current base before its next edit", async (t) => {
    const root = repositoryFixture(t),
      worktree = { cwd: path.join(root, ".worktrees", taskId), branch: taskId, baseRef: "origin/main" },
      logical = `tasks/${packageName}/closeout.md`,
      canonical = path.join(root, "harness", logical),
      local = path.join(worktree.cwd, "harness", logical);
    await addManagedWorktree(root, worktree);
    await runWorktreeSetup({ rootDir: root, cwd: worktree.cwd, taskId, steps: [], fresh: true });
    const accepted = Buffer.from("## Summary\nAccepted on another node.\n");
    writeFileSync(canonical, accepted);
    writeFileSync(local, accepted);
    const view: FleetMirrorView = {
      repoId: "edge-base",
      viewId: "node",
      viewDir: path.join(root, "view"),
      revision: 2,
      schemaGeneration: 1,
      headDigest: `sha256:${"0".repeat(64)}`,
      manifestDigest: `sha256:${"1".repeat(64)}`,
      ledgerGeneration: 1,
      readerProfile: null,
      authorizationShapeDigest: "",
      entries: new Map([
        [
          logical,
          { sha256: sha256Bytes(accepted), size: accepted.byteLength, mediaType: "text/markdown", policyId: null },
        ],
      ]),
    };
    const input = { view, workspaceRoot: root, taskId, packagePath: `tasks/${packageName}`, selection: [logical] };
    assert.equal(scanEdgeTaskWorktrees(input).changes.length, 0, "accepted bytes must not become a new author input");
    assert.deepEqual(readFileSync(taskWorktreeDocumentBase(worktree.cwd, logical)), accepted);
    writeFileSync(local, "## Summary\nThe next worker edit.\n");
    const [next] = scanEdgeTaskWorktrees(input).changes;
    assert.equal(next?.path, logical);
    assert.equal(
      next?.baseBlobSha256,
      sha256Bytes(accepted),
      "a later edit uses the accepted version, not the old snapshot",
    );
  });
});

// --- Consolidated from workspace-scope-read.test.ts ---
describe("workspace-scope-read", () => {
  const cases = createWorkspaceScopeReadCases();
  test("repo in-flight lease reads use filtered bounded list pages instead of the task index", cases.case0);
  test("workspace scope counts only executable leaves and keeps cancellation separate", cases.case1);
  test("workspace scope counts a superseded terminal leaf as cancelled and keeps history totals", cases.case2);
  test("workspace scope reports a missing ancestor instead of inventing a breadcrumb", cases.case3);
  test("workspace scope cursor drains mixed-case task ids in sort order", cases.case4);
  test("workspace scope filters projected summaries by membership", cases.case5);
  if (process.env.FLEET_STRESS_G38_P1 === "1") {
    test("G38 P1 original-scale production probes, first and warm", { timeout: 1_200_000 }, cases.case6);
  }
});

// --- Consolidated from worktree-private-readset.test.ts ---
describe("worktree-private-readset", () => {
  const cases = createWorktreePrivateReadsetCases();
  test("a real worktree dispatch hands the worker an openable path for every private file it names", cases.case0);
});
