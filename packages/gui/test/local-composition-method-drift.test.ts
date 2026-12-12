// harness-test-tier: fast
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  closePooledDaemonJsonRpcClients,
  localUserDaemonEndpoint,
  requestLocalDaemonJsonRpcForTarget,
} from "@harness-anything/daemon/client";
import { closeLocalGuiRpcConnections, createLocalGuiServiceBridge } from "../src/main/local-composition-root.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("GUI names daemon method-set drift before sending the unavailable request", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-method-drift-")),
    socketPath = localUserDaemonEndpoint(parent, "method-drift"),
    seen: string[] = [],
    server = net.createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as { readonly id: number; readonly method: string };
          seen.push(request.method);
          const result = {
            ...fixtureDaemonHello(),
            methods: ["protocol.hello"],
          };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
        }
      });
    }),
    previousEndpoint = process.env.HARNESS_DAEMON_ENDPOINT,
    previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT,
    previousDaemonId = process.env.HARNESS_DAEMON_ID;
  mkdirSync(path.dirname(socketPath), { recursive: true });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.HARNESS_DAEMON_ENDPOINT = socketPath;
  process.env.HARNESS_DAEMON_USER_ROOT = parent;
  process.env.HARNESS_DAEMON_ID = "method-drift";
  try {
    const result = (await createLocalGuiServiceBridge().invoke(
      "daemon.gui.system.read",
      scopedRpcParams("daemon.gui.system.read", {}),
    )) as {
      readonly ok: boolean;
      readonly error: { readonly code: string; readonly hint: string };
    };
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "daemon_method_unavailable");
    assert.equal(
      result.error.hint,
      `Local daemon request failed. Cause: Attached local daemon${fixtureDaemonHello().build.commit ? ` build ${fixtureDaemonHello().build.commit}` : ""} does not advertise requested ` +
        "method daemon.gui.system.read. The GUI and attached local daemon expose different RPC method sets. Restart " +
        "the resident daemon from an operator shell, or run `ha gui` to use the canonical GUI build.",
    );
    assert.deepEqual(seen, ["protocol.hello"], "the GUI must fail before sending the unavailable method");
  } finally {
    if (previousEndpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
    else process.env.HARNESS_DAEMON_ENDPOINT = previousEndpoint;
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    if (previousDaemonId === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previousDaemonId;
    await closeLocalGuiRpcConnections();
    server.close();
    removeTempRepository(parent);
  }
});

test("pooled RPC method-set drift does not close an active shared connection for concurrent requests", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-method-drift-concurrent-")),
    socketPath = localUserDaemonEndpoint(parent, "method-drift-concurrent"),
    seen: string[] = [];
  let connections = 0,
    serverSocketClosed = false,
    releaseInFlight!: () => void,
    serverRef!: net.Server;
  const inFlightArrived = new Promise<void>((resolve) => {
    const server = net.createServer((socket) => {
      connections += 1;
      socket.on("close", () => {
        serverSocketClosed = true;
      });
      socket.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as { readonly id: number; readonly method: string };
          seen.push(request.method);
          if (request.method === "protocol.hello") {
            const result = { ...fixtureDaemonHello(), methods: ["protocol.hello", "daemon.ping"] };
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
            continue;
          }
          if (request.method === "daemon.ping") {
            releaseInFlight = () => {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true, pong: true } })}\n`);
            };
            resolve();
          }
        }
      });
    });
    mkdirSync(path.dirname(socketPath), { recursive: true });
    server.listen(socketPath);
    serverRef = server;
  });
  await new Promise<void>((resolve) => {
    if (serverRef.listening) resolve();
    else serverRef.once("listening", resolve);
  });
  try {
    const requestA = requestLocalDaemonJsonRpcForTarget(
      { socketPath, reuseConnection: true },
      "daemon.ping",
      {},
      5_000,
      5_000,
    );
    await inFlightArrived;
    await assert.rejects(
      () =>
        requestLocalDaemonJsonRpcForTarget(
          { socketPath, reuseConnection: true },
          "daemon.gui.system.read",
          {},
          5_000,
          5_000,
        ),
      (error: unknown) =>
        error !== null &&
        typeof error === "object" &&
        (error as { code?: string }).code === "daemon_method_unavailable",
    );
    assert.deepEqual(seen, ["protocol.hello", "daemon.ping"]);
    assert.equal(serverSocketClosed, false, "unadvertised method rejection must not close the shared pooled socket");
    releaseInFlight();
    assert.deepEqual(await requestA, { ok: true, pong: true });
    assert.equal(connections, 1, "both concurrent requests must share a single pooled connection");
  } finally {
    await closePooledDaemonJsonRpcClients();
    serverRef.close();
    removeTempRepository(parent);
  }
});
