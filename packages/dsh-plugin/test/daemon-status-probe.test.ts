// harness-test-tier: fast
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { probeLocalDaemonStatus, resolveLocalDaemonStatusEndpoint } from "../src/daemon-status-probe.ts";

function withUnixSocketServer(
  t: test.TestContext,
  onSocket: (socket: net.Socket, requestLine: string) => void,
): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), "ha-dsh-probe-"));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ha-dsh-probe-${process.pid}-${Date.now()}`
      : path.join(dir, "daemon.sock");
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      onSocket(socket, buffer.slice(0, newline));
    });
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeTempRepository(dir);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve(socketPath));
  });
}

test("probeLocalDaemonStatus resolves when server sends JSON-RPC line and immediately calls socket.end()", async (t) => {
  // Deterministic contract: synchronous data followed immediately by end in the same turn
  // must resolve with parsed result rather than racing against socket.on("end").
  t.mock.method(net, "createConnection", () => {
    const fakeSocket = new EventEmitter() as EventEmitter & {
      write: (payload: string) => void;
      destroy: () => void;
    };
    fakeSocket.destroy = () => {};
    fakeSocket.write = (payload: string) => {
      const request = JSON.parse(payload.trim()) as { method: string };
      assert.equal(request.method, "daemon.status");
      fakeSocket.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { repos: [{ rootDir: "/repo", state: "attached" }] } })}\n`,
        ),
      );
      fakeSocket.emit("end");
    };
    queueMicrotask(() => fakeSocket.emit("connect"));
    return fakeSocket as never;
  });

  const result = await probeLocalDaemonStatus({ HARNESS_DAEMON_ENDPOINT: path.join(tmpdir(), "unused.sock") }, 1_000);
  assert.deepEqual(result, { repos: [{ rootDir: "/repo", state: "attached" }] });
});

test("probeLocalDaemonStatus succeeds across real socket response+end rounds", async (t) => {
  const endpoint = await withUnixSocketServer(t, (socket, requestLine) => {
    const request = JSON.parse(requestLine) as { method: string };
    assert.equal(request.method, "daemon.status");
    socket.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true, repos: [] } })}\n`);
  });

  for (let i = 0; i < 10; i += 1) {
    const result = await probeLocalDaemonStatus({ HARNESS_DAEMON_ENDPOINT: endpoint }, 1_000);
    assert.deepEqual(result, { ok: true, repos: [] });
  }
});

test("probeLocalDaemonStatus surfaces JSON-RPC errors and malformed JSON instead of masking with end error", async (t) => {
  let mode: "rpc-error" | "bad-json" = "rpc-error";
  t.mock.method(net, "createConnection", () => {
    const fakeSocket = new EventEmitter() as EventEmitter & {
      write: () => void;
      destroy: () => void;
    };
    fakeSocket.destroy = () => {};
    fakeSocket.write = () => {
      const payload =
        mode === "rpc-error"
          ? `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "daemon busy" } })}\n`
          : "{not-json\n";
      fakeSocket.emit("data", Buffer.from(payload));
      fakeSocket.emit("end");
    };
    queueMicrotask(() => fakeSocket.emit("connect"));
    return fakeSocket as never;
  });

  await assert.rejects(probeLocalDaemonStatus({ HARNESS_DAEMON_ENDPOINT: path.join(tmpdir(), "unused.sock") }, 1_000), {
    message: "daemon busy",
  });
  mode = "bad-json";
  await assert.rejects(
    probeLocalDaemonStatus({ HARNESS_DAEMON_ENDPOINT: path.join(tmpdir(), "unused.sock") }, 1_000),
    SyntaxError,
  );
});

test("resolveLocalDaemonStatusEndpoint honors injected endpoint and platform socket conventions", () => {
  const customEndpoint = path.join(tmpdir(), "custom.sock");
  assert.equal(
    resolveLocalDaemonStatusEndpoint({ HARNESS_DAEMON_ENDPOINT: ` ${customEndpoint} ` }, "linux"),
    customEndpoint,
  );
  assert.match(
    resolveLocalDaemonStatusEndpoint({ HARNESS_DAEMON_USER_ROOT: "/tmp/u", HARNESS_DAEMON_ID: "d1" }, "win32"),
    /^\\\\\.\\pipe\\harness-anything-u-[a-f0-9]{16}$/u,
  );
  assert.match(
    resolveLocalDaemonStatusEndpoint({ HARNESS_DAEMON_USER_ROOT: "/tmp/u", HARNESS_DAEMON_ID: "d1" }, "linux"),
    /^\/tmp\/harness-anything-\d+\/daemon-\d+-u-[a-f0-9]{16}\.sock$/u,
  );
});
