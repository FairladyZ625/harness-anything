// harness-test-tier: fast
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/client";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import { closeLocalGuiRpcConnections, createLocalGuiServiceBridge } from "../src/main/local-composition-root.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

/**
 * issue #4267: 同一个 Electron 主进程在旧项目根被删掉后打开/切到新项目,台账桥、在跑的任务、
 * 工作简报必须用**请求里选中的 repo** 解析根目录,而不是进程启动时捕获的 HARNESS_GUI_ROOT。
 *
 * 修前:bridge 闭包持有启动根,任何 repo 作用域请求都先 bind 旧根 → invalid_root。
 * 修后:每条请求按 repoId 从 daemon registry 取该仓的 canonicalRoot;旧根不再参与。
 */

const METHODS = [
  "repo.tasks.list",
  "repo.tasks.wip",
  "repo.works.briefs.read",
  "repo.agentRuntime.attach",
  "repo.terminal.attach",
] as const;
type Seen = { readonly method: string; readonly repoId: unknown };
let acceptedConnections = 0,
  helloRequests = 0;

function writeProject(root: string): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "harness", "harness.yaml"), "schema: harness-config/v1\n");
}

function taskList() {
  return {
    ok: true,
    status: "ready",
    rows: [],
    invalidRows: [],
    watermark: 0,
    sourceRevision: 0,
    warnings: [],
  };
}

function taskWip() {
  return { ok: true, limit: 1, limitLabel: "1", counted: [], roots: [], threshold: 1 };
}

function workBriefs() {
  return {
    schema: "daemon.work-briefs/v1",
    ok: true,
    status: "ready",
    briefs: [],
    watermark: 0,
    sourceRevision: 0,
    warnings: [],
  };
}

function responseFor(method: string): unknown {
  if (method === "repo.tasks.list") return taskList();
  if (method === "repo.tasks.wip") return taskWip();
  if (method === "repo.works.briefs.read") return workBriefs();
  if (method === "repo.agentRuntime.attach") {
    return {
      ok: true,
      status: "attached",
      runtimeSessionId: "rt-1",
      cursor: { repoId: "new-repo", streamKind: "agent-runtime", streamEpoch: "epoch-1", seq: 1 },
      events: [],
    };
  }
  if (method === "repo.terminal.attach") {
    return {
      schema: "terminal-attach/v1",
      ok: true,
      sessionId: "term-1",
      attachmentId: "att-1",
      daemonGeneration: 1,
      status: "attached",
      replayFromSeq: 0,
      outputSeq: 0,
    };
  }
  throw new Error(`unexpected fixture method ${method}`);
}

describe("repo-scoped GUI reads after the startup root disappears", () => {
  let parent: string, userRoot: string, socketPath: string, server: net.Server | undefined;
  const seen: Seen[] = [];
  const previous = {
    root: process.env.HARNESS_DAEMON_USER_ROOT,
    id: process.env.HARNESS_DAEMON_ID,
    endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    guiRoot: process.env.HARNESS_GUI_ROOT,
  };
  const daemonId = "stale-root";

  async function startDaemon(): Promise<void> {
    server = net.createServer((socket) => {
      acceptedConnections += 1;
      const lines = createInterface({ input: socket });
      lines.on("line", (line) => {
        const request = JSON.parse(line) as {
          readonly id: number;
          readonly method: string;
          readonly params?: { readonly repo?: { readonly repoId?: unknown } };
        };
        if (request.method === "protocol.hello") {
          helloRequests += 1;
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: { ...fixtureDaemonHello(), methods: ["protocol.hello", ...METHODS] },
            })}\n`,
          );
          return;
        }
        seen.push({ method: request.method, repoId: request.params?.repo?.repoId });
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: responseFor(request.method) })}\n`);
        if (request.method === "repo.agentRuntime.attach" && process.env.GUI_SOCKET_SOAK === "1") {
          let seq = 2;
          const timer = setInterval(() => {
            if (socket.destroyed) return;
            socket.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "repo.agentRuntime.attach.frame",
                params: {
                  schema: "agent-runtime-attach-event/v2",
                  runtimeSessionId: "rt-1",
                  cursor: { repoId: "new-repo", streamKind: "agent-runtime", streamEpoch: "epoch-1", seq: seq++ },
                  occurredAt: new Date().toISOString(),
                  type: "heartbeat",
                },
              })}\n`,
            );
          }, 500);
          timer.unref();
          socket.once("close", () => clearInterval(timer));
        }
        if (request.method === "repo.terminal.attach" && process.env.GUI_SOCKET_SOAK === "1") {
          let seq = 1;
          const timer = setInterval(() => {
            if (socket.destroyed) return;
            socket.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "repo.terminal.attach.frame",
                params: {
                  schema: "terminal-attach-event/v1",
                  sessionId: "term-1",
                  seq: seq++,
                  kind: "output",
                  utf8: ".",
                  droppedThrough: null,
                  occurredAt: new Date().toISOString(),
                },
              })}\n`,
            );
          }, 500);
          timer.unref();
          socket.once("close", () => clearInterval(timer));
        }
      });
    });
    mkdirSync(path.dirname(socketPath), { recursive: true });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  }

  beforeEach(async () => {
    seen.length = 0;
    acceptedConnections = 0;
    helloRequests = 0;
    parent = mkdtempSync(path.join(tmpdir(), "ha-gui-stale-root-"));
    const oldRoot = path.join(parent, "old-project"),
      newRoot = path.join(parent, "new-project"),
      thirdRoot = path.join(parent, "third-project");
    userRoot = path.join(parent, "user");
    socketPath = localUserDaemonEndpoint(userRoot, daemonId);
    for (const root of [oldRoot, newRoot, thirdRoot]) writeProject(root);
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: oldRoot,
      repoId: "old-repo",
      displayName: "old-project",
      authoredBranch: "main",
    });
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: newRoot,
      repoId: "new-repo",
      displayName: "new-project",
      authoredBranch: "main",
    });
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: thirdRoot,
      repoId: "third-repo",
      displayName: "third-project",
      authoredBranch: "main",
    });
    // The reported sequence: the previous project directory is gone while Electron stays alive.
    removeTempRepository(oldRoot);
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    // The process still carries the deleted startup root; no request may read it.
    process.env.HARNESS_GUI_ROOT = oldRoot;
    await startDaemon();
  });

  afterEach(async () => {
    await closeLocalGuiRpcConnections();
    await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
    server = undefined;
    if (previous.root === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previous.root;
    if (previous.id === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previous.id;
    if (previous.endpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
    else process.env.HARNESS_DAEMON_ENDPOINT = previous.endpoint;
    if (previous.guiRoot === undefined) delete process.env.HARNESS_GUI_ROOT;
    else process.env.HARNESS_GUI_ROOT = previous.guiRoot;
    removeTempRepository(parent);
  });

  it("reads the ledger bridge, running tasks and work brief from the newly opened project", async () => {
    const bridge = createLocalGuiServiceBridge();
    const tasks = (await bridge.invoke(
      "repo.tasks.list",
      scopedRpcParams("repo.tasks.list", { repoId: "new-repo" }),
    )) as { readonly ok?: boolean };
    const wip = (await bridge.invoke("repo.tasks.wip", scopedRpcParams("repo.tasks.wip", { repoId: "new-repo" }))) as {
      readonly ok?: boolean;
    };
    const briefs = (await bridge.invoke(
      "repo.works.briefs.read",
      scopedRpcParams("repo.works.briefs.read", { repoId: "new-repo" }),
    )) as { readonly ok?: boolean };
    expect(tasks.ok, JSON.stringify(tasks)).toBe(true);
    expect(wip.ok).toBe(true);
    expect(briefs.ok).toBe(true);
    expect(seen).toEqual([
      { method: "repo.tasks.list", repoId: "new-repo" },
      { method: "repo.tasks.wip", repoId: "new-repo" },
      { method: "repo.works.briefs.read", repoId: "new-repo" },
    ]);
    expect(JSON.stringify([tasks, wip, briefs])).not.toContain("invalid_root");
    expect({ acceptedConnections, helloRequests }).toEqual({ acceptedConnections: 1, helloRequests: 1 });
  });

  it("shares one handshake across simultaneous reads", async () => {
    const bridge = createLocalGuiServiceBridge(),
      started = performance.now();
    do {
      const results = await Promise.all(
        (["repo.tasks.list", "repo.tasks.wip", "repo.works.briefs.read"] as const).map((method) =>
          bridge.invoke(method, scopedRpcParams(method, { repoId: "new-repo" })),
        ),
      );
      for (const result of results) expect(result).toMatchObject({ ok: true });
      if (process.env.GUI_SOCKET_SOAK !== "1") break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    } while (performance.now() - started < 60_000);
    console.log({ elapsedMs: performance.now() - started, calls: seen.length, acceptedConnections, helloRequests });
    expect({ acceptedConnections, helloRequests }).toEqual({ acceptedConnections: 1, helloRequests: 1 });
  }, 75_000);

  it("switches every repo-scoped read to the project selected in the same window", async () => {
    const bridge = createLocalGuiServiceBridge();
    await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: "new-repo" }));
    seen.length = 0;
    await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: "third-repo" }));
    await bridge.invoke("repo.tasks.wip", scopedRpcParams("repo.tasks.wip", { repoId: "third-repo" }));
    await bridge.invoke("repo.works.briefs.read", scopedRpcParams("repo.works.briefs.read", { repoId: "third-repo" }));
    expect(seen).toEqual([
      { method: "repo.tasks.list", repoId: "third-repo" },
      { method: "repo.tasks.wip", repoId: "third-repo" },
      { method: "repo.works.briefs.read", repoId: "third-repo" },
    ]);
  });

  it("keeps combined unary RPC and multiple facet stream subscriptions within <= 2 sockets", async () => {
    const bridge = createLocalGuiServiceBridge();
    const runtimeEvents: unknown[] = [];
    const terminalEvents: unknown[] = [];
    const runtimeAbort = new AbortController();
    const terminalAbort = new AbortController();
    const started = performance.now();

    const closeRuntime = await bridge.stream(
      "repo.agentRuntime.attach",
      { repo: { repoId: "new-repo" }, payload: { runtimeSessionId: "rt-1" } },
      (value) => runtimeEvents.push(value),
      runtimeAbort.signal,
    );
    const closeTerminal = await bridge.stream(
      "repo.terminal.attach",
      { repo: { repoId: "new-repo" }, payload: { sessionId: "term-1", cols: 80, rows: 24 } },
      (value) => terminalEvents.push(value),
      terminalAbort.signal,
    );

    let rpcCalls = 0;
    do {
      const results = await Promise.all(
        (["repo.tasks.list", "repo.tasks.wip", "repo.works.briefs.read"] as const).map((method) =>
          bridge.invoke(method, scopedRpcParams(method, { repoId: "new-repo" })),
        ),
      );
      for (const result of results) expect(result).toMatchObject({ ok: true });
      rpcCalls += results.length;
      if (process.env.GUI_SOCKET_SOAK !== "1") break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    } while (performance.now() - started < 60_000);

    const streamEvents = runtimeEvents.length + terminalEvents.length;
    console.log({
      combinedSoak: process.env.GUI_SOCKET_SOAK === "1",
      durationMs: Math.round(performance.now() - started),
      rpcCalls,
      streamEvents,
      acceptedConnections,
      helloRequests,
    });
    expect(runtimeEvents.length).toBeGreaterThanOrEqual(1);
    expect(terminalEvents.length).toBeGreaterThanOrEqual(1);
    expect(acceptedConnections).toBeLessThanOrEqual(2);
    expect(helloRequests).toBeLessThanOrEqual(2);

    closeRuntime();
    closeTerminal();
  }, 75_000);
});
