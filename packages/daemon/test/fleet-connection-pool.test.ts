// harness-test-tier: contract
import assert from "node:assert/strict";
import { createServer, type TLSSocket } from "node:tls";
import { readFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  FLEET_CHUNK_BYTES,
  FLEET_FRAME_BYTES,
  serializeFleetFrame,
} from "../src/daemon-host/fleet/command-protocol.ts";
import { createFleetConnectionPool } from "../src/daemon-host/fleet/fleet-connection-pool.ts";
import {
  awaitRemoteFleetRuntimeSessions,
  createFleetEdgeRuntimeWorkQueue,
} from "../src/daemon-host/fleet-edge-runtime-read.ts";
import {
  readFleetOperationalClient,
  runFleetEdgeWrite,
  runFleetRuntimeEventClient,
} from "../src/daemon-host/fleet-edge-write.ts";
import { openDedicatedPeer, type FleetPeerOptions } from "../src/daemon-host/fleet/peer.ts";
import { createNodeSessionStatus } from "../src/daemon-host/fleet/node-session-status.ts";
import { writeSelfSignedLocalhostCertificate } from "./center-relocation-fencing.fixture.ts";

test("fifty RPCs share one TLS handshake and one hello", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  let connections = 0;
  let hellos = 0;
  let metadata = 0;
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as {
          readonly schema?: string;
          readonly messageId?: string;
          readonly accessToken?: string;
        };
        if (frame.schema === "fleet.session.hello/v1") {
          hellos += 1;
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: `ready-${hellos}`,
              inReplyTo: frame.messageId,
              sessionId: "sess-pool",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        metadata += 1;
        socket.write(
          serializeFleetFrame({
            schema: "fleet.operational.read.result/v1",
            messageId: `meta-${metadata}`,
            inReplyTo: frame.messageId,
            result: { n: metadata, accessToken: frame.accessToken },
          }),
        );
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-pool",
    credential: "secret-pool",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));
  const first = await pool.acquire(options);
  first.close();
  const second = await pool.acquire(options);
  assert.equal(pool.handshakeCount, 1);
  assert.equal(connections, 1);
  assert.equal(hellos, 1);
  const peers = await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      pool.acquire({ ...options, readAccessToken: async () => `test-token-${index}` }),
    ),
  );
  const replies = await Promise.all(
    peers.map((peer) =>
      peer.request({
        schema: "fleet.repo.metadata.get/v1",
        messageId: peer.messageId(),
        repoId: "repo-pool",
      }),
    ),
  );
  assert.equal(pool.handshakeCount, 1);
  assert.equal(connections, 1);
  assert.equal(hellos, 1);
  assert.equal(metadata, 50);
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.schema, "fleet.operational.read.result/v1");
    assert.deepEqual(reply.result, { n: index + 1, accessToken: `test-token-${index}` });
  }
  for (const peer of peers) peer.close();
  second.close();
  assert.equal(connections, 1);
  const other = await pool.acquire({ ...options, nodeId: "node-other" });
  other.close();
  assert.equal(pool.handshakeCount, 2);
  assert.equal(connections, 2);
  assert.equal(hellos, 2);
});

test("node session hello does not call the durable writer synchronously", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-sessions-"));
  t.after(() => removeTempRepository(root));
  let writes = 0;
  let started: () => void = () => undefined;
  const written = new Promise<void>((resolve) => {
    started = resolve;
  });
  const sessions = createNodeSessionStatus({
    file: path.join(root, "node-sessions.json"),
    now: () => "2026-01-01T00:00:00.000Z",
    writeDurable: async (_file, rows) => {
      writes += 1;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.nodeId, "node-a");
      assert.equal(rows[0]?.buildCommit, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
      started();
    },
  });
  t.after(() => sessions.close());
  sessions.hello("node-a", "a".repeat(40));
  sessions.hello("node-a", "b".repeat(40));
  assert.equal(writes, 0);
  await written;
  assert.equal(writes, 1);
});

test("node session flush settles when a later hello arrives during the durable write", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-sessions-overlap-"));
  t.after(() => removeTempRepository(root));
  let releaseWrite: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let writes = 0;
  const sessions = createNodeSessionStatus({
    file: path.join(root, "node-sessions.json"),
    now: () => "2026-01-01T00:00:00.000Z",
    writeDurable: async (_file, rows) => {
      writes += 1;
      if (writes === 1) {
        sessions.hello("node-b", "c".repeat(40));
        await gate;
        assert.equal(rows.length, 1);
        return;
      }
      assert.equal(
        rows.some((row) => row.nodeId === "node-b"),
        true,
      );
    },
  });
  t.after(() => sessions.close());
  sessions.hello("node-a", "a".repeat(40));
  const settled = sessions.flush();
  let finished = false;
  void settled.then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  releaseWrite();
  await settled;
  assert.equal(finished, true);
  assert.equal(writes, 2);
});

test("a timed-out RPC drops the shared socket so the next RPC cannot read the late frame", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-late-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  let commands = 0;
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as { readonly schema?: string; readonly messageId?: string };
        if (frame.schema === "fleet.session.hello/v1") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: "ready-late",
              inReplyTo: frame.messageId,
              sessionId: "sess-late",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        commands += 1;
        const late = commands === 1;
        const messageId = frame.messageId;
        setTimeout(
          () => {
            if (socket.destroyed) return;
            socket.write(
              serializeFleetFrame({
                schema: "fleet.operational.read.result/v1",
                messageId: late ? "late-frame" : "fresh-frame",
                inReplyTo: messageId,
                result: { late },
              }),
            );
          },
          late ? 400 : 0,
        );
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-late",
    credential: "secret-late",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));
  const first = await pool.acquire(options);
  await assert.rejects(
    first.request({ schema: "fleet.repo.metadata.get/v1", messageId: first.messageId(), repoId: "repo-pool" }, 80),
    /Fleet response timeout/u,
  );
  first.close();
  const second = await pool.acquire(options);
  const fresh = await second.request(
    { schema: "fleet.repo.metadata.get/v1", messageId: second.messageId(), repoId: "repo-pool" },
    2_000,
  );
  assert.equal(fresh.schema, "fleet.operational.read.result/v1");
  assert.deepEqual("result" in fresh ? fresh.result : null, { late: false });
  assert.equal(pool.handshakeCount, 2);
  second.close();
});

async function silentCenter(t: TestContext, parkSessions = false) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-hung-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  let releaseHung: () => void = () => undefined;
  const hungGate = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });
  let sawHung: () => void = () => undefined;
  const hungSeen = new Promise<void>((resolve) => {
    sawHung = resolve;
  });
  let hungArmed = false;
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as { readonly schema?: string; readonly messageId?: string };
        if (frame.schema === "fleet.session.hello/v1") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: "ready-hung",
              inReplyTo: frame.messageId,
              sessionId: "sess-hung",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        const messageId = frame.messageId;
        if (parkSessions && frame.schema === "fleet.repo.metadata.get/v1") continue;
        const hang = !hungArmed;
        hungArmed = true;
        const write = (): void => {
          if (socket.destroyed) return;
          socket.write(
            serializeFleetFrame({
              schema: "fleet.operational.read.result/v1",
              messageId: hang ? "hung-frame" : "free-frame",
              inReplyTo: messageId,
              result: { hung: hang },
            }),
          );
        };
        if (hang) {
          sawHung();
          void hungGate.then(write);
        } else write();
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    releaseHung();
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-hung",
    credential: "secret-hung",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));
  return { pool, options, hungSeen, releaseHung };
}

test(
  "a simultaneous parked session wait cannot block edge output behind its handshake",
  { timeout: 8_000 },
  async (t) => {
    const { pool, options, hungSeen, releaseHung } = await silentCenter(t, true);
    const peer = { ...options, connectionPool: pool, repoId: "repo-pool" };
    const queue = createFleetEdgeRuntimeWorkQueue((error) => assert.fail(String(error)));
    const events: string[] = [];
    const wait = readFleetOperationalClient({
      ...peer,
      method: "repo.agentRuntime.sessions.await",
      payload: { runtimeSessionIds: ["runtime-one"] },
    });
    const heartbeat = queue.schedule(async () => {
      await assert.rejects(
        runFleetEdgeWrite({
          ...peer,
          viewRoot: tmpdir(),
          timeoutMs: 500,
          write: () =>
            runFleetRuntimeEventClient({
              ...peer,
              timeoutMs: 500,
              opId: "activity-one",
              eventType: "runtime_session_liveness_changed",
              payload: { runtimeSessionId: "runtime-one", liveness: "live" },
            }),
        }),
        /Fleet response timeout/u,
      );
      events.push("heartbeat timed out");
    });
    const output = queue.schedule(() => {
      events.push("next output");
    });
    await hungSeen;
    try {
      await Promise.all([heartbeat, output]);
      assert.deepEqual(events, ["heartbeat timed out", "next output"]);
    } finally {
      releaseHung();
      await wait;
      queue.close();
    }
  },
);

test("a silent parked read reconnects through the edge retry port", { timeout: 8_000 }, async (t) => {
  const { pool, options } = await silentCenter(t, true);
  const result = await awaitRemoteFleetRuntimeSessions({
    request: {
      ...options,
      repoId: "repo-pool",
      host: "127.0.0.1",
      workspaceRoot: tmpdir(),
      viewRoot: tmpdir(),
      caPath: "",
      quotaBytes: 0,
      waitTimeoutMs: 500,
    },
    peer: { ...options, connectionPool: pool },
    connectionSignal: t.signal,
    action: { runtimeSessionIds: ["runtime-one"] },
    readAccessToken: async () => undefined,
    refreshRejectedToken: async () => assert.fail("transport timeout cannot refresh identity"),
  });
  assert.deepEqual(result, { hung: false });
});

test("a hung RPC does not stall the next RPC on the same center", async (t) => {
  const { pool, options, hungSeen, releaseHung } = await silentCenter(t);
  const first = await pool.acquire(options);
  const hung = first.request(
    { schema: "fleet.repo.metadata.get/v1", messageId: first.messageId(), repoId: "repo-pool" },
    5_000,
  );
  await hungSeen;
  const second = await pool.acquire(options);
  assert.equal(pool.handshakeCount, 2);
  const fresh = await second.request(
    { schema: "fleet.repo.metadata.get/v1", messageId: second.messageId(), repoId: "repo-pool" },
    2_000,
  );
  assert.deepEqual("result" in fresh ? fresh.result : null, { hung: false });
  releaseHung();
  const late = await hung;
  assert.deepEqual("result" in late ? late.result : null, { hung: true });
  first.close();
  second.close();
});

test("a queued RPC opens another handshake after the shared socket dies", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-died-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  let commands = 0;
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as { readonly schema?: string; readonly messageId?: string };
        if (frame.schema === "fleet.session.hello/v1") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: "ready-died",
              inReplyTo: frame.messageId,
              sessionId: "sess-died",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        commands += 1;
        const messageId = frame.messageId;
        if (commands === 1) {
          socket.destroy();
          return;
        }
        socket.write(
          serializeFleetFrame({
            schema: "fleet.operational.read.result/v1",
            messageId: "live-frame",
            inReplyTo: messageId,
            result: { died: false },
          }),
        );
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-died",
    credential: "secret-died",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));
  const first = await pool.acquire(options);
  const second = await pool.acquire(options);
  assert.equal(pool.handshakeCount, 1);
  const dropped = first.request(
    { schema: "fleet.repo.metadata.get/v1", messageId: first.messageId(), repoId: "repo-pool" },
    2_000,
  );
  const lived = second.request(
    { schema: "fleet.repo.metadata.get/v1", messageId: second.messageId(), repoId: "repo-pool" },
    2_000,
  );
  await assert.rejects(dropped, /closed|ECONNRESET|EPIPE/u);
  const fresh = await lived;
  assert.equal(fresh.schema, "fleet.operational.read.result/v1");
  assert.deepEqual("result" in fresh ? fresh.result : null, { died: false });
  assert.equal(pool.handshakeCount, 2);
  first.close();
  second.close();
});

test("a later holder keeps its own response wait on a shared socket", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-wait-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as { readonly schema?: string; readonly messageId?: string };
        if (frame.schema === "fleet.session.hello/v1") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: "ready-wait",
              inReplyTo: frame.messageId,
              sessionId: "sess-wait",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        const messageId = frame.messageId;
        setTimeout(() => {
          if (socket.destroyed) return;
          socket.write(
            serializeFleetFrame({
              schema: "fleet.operational.read.result/v1",
              messageId: "wait-frame",
              inReplyTo: messageId,
              result: { waited: true },
            }),
          );
        }, 500);
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-wait",
    credential: "secret-wait",
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));
  const reader = await pool.acquire({ ...options, timeoutMs: 200 });
  const writer = await pool.acquire({ ...options, timeoutMs: 2_000 });
  assert.equal(pool.handshakeCount, 1);
  const fresh = await writer.request({
    schema: "fleet.repo.metadata.get/v1",
    messageId: writer.messageId(),
    repoId: "repo-pool",
  });
  assert.equal(fresh.schema, "fleet.operational.read.result/v1");
  assert.deepEqual("result" in fresh ? fresh.result : null, { waited: true });
  assert.equal(pool.handshakeCount, 1);
  reader.close();
  writer.close();
});

test("non-FleetRemoteError failures evict the pooled socket while FleetRemoteError preserves it", async () => {
  const closedPeers: number[] = [];
  let created = 0;
  let nextFailure: unknown = null;
  const pool = createFleetConnectionPool(async () => {
    const id = ++created;
    return {
      messageId: () => `msg-${id}`,
      next: async () => ({
        schema: "fleet.operational.read.result/v1",
        messageId: `res-${id}`,
        result: { peerId: id },
      }),
      send: async () => undefined,
      request: async () => {
        if (nextFailure !== null) {
          const failure = nextFailure;
          nextFailure = null;
          throw failure;
        }
        return {
          schema: "fleet.operational.read.result/v1",
          messageId: `res-${id}`,
          result: { peerId: id },
        };
      },
      loginAuthority: undefined,
      centerBuildCommit: null,
      versionWarning: null,
      peerCertificatePem: null,
      ref: () => undefined,
      unref: () => undefined,
      close: () => {
        closedPeers.push(id);
      },
    };
  });
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port: 1,
    ca: "ca",
    servername: "localhost",
    nodeId: "node-evict",
    credential: "secret-evict",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  const frame: Parameters<Awaited<ReturnType<typeof pool.acquire>>["request"]>[0] = {
    schema: "fleet.repo.metadata.get/v1",
    messageId: "m",
    repoId: "repo-pool",
  };
  try {
    const remoteError = Object.assign(new Error("denied"), { name: "FleetRemoteError" });
    nextFailure = remoteError;
    const p1 = await pool.acquire(options);
    await assert.rejects(p1.request(frame), /denied/u);
    assert.equal(pool.handshakeCount, 1);
    assert.deepEqual(closedPeers, []);
    const ok1 = await p1.request(frame);
    assert.deepEqual("result" in ok1 ? ok1.result : null, { peerId: 1 });
    p1.close();

    for (const [index, failure] of [
      new DOMException("aborted", "AbortError"),
      new DOMException("timed out", "TimeoutError"),
      new Error("unexpected desync"),
    ].entries()) {
      const peerBefore = index + 1;
      nextFailure = failure;
      const p = await pool.acquire(options);
      await assert.rejects(p.request(frame));
      assert.ok(closedPeers.includes(peerBefore), `expected peer ${peerBefore} to be evicted`);
      const fresh = await p.request(frame);
      assert.deepEqual("result" in fresh ? fresh.result : null, { peerId: peerBefore + 1 });
      assert.equal(pool.handshakeCount, peerBefore + 1);
      p.close();
    }
  } finally {
    pool.close();
  }
});

test("failed token refresh does not write an unconsumed retry frame onto a pooled socket", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-pool-refresh-"));
  const keyPath = path.join(root, "center.key");
  const certPath = path.join(root, "center.crt");
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  const receivedFrames: Array<{ readonly messageId?: string; readonly accessToken?: string }> = [];
  const sockets = new Set<TLSSocket>();
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (line.length === 0) continue;
        const frame = JSON.parse(line) as {
          readonly schema?: string;
          readonly messageId?: string;
          readonly accessToken?: string;
        };
        if (frame.schema === "fleet.session.hello/v1") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.session.ready/v1",
              messageId: "ready-refresh",
              inReplyTo: frame.messageId,
              sessionId: "sess-refresh",
              maxFrameBytes: FLEET_FRAME_BYTES,
              chunkBytes: FLEET_CHUNK_BYTES,
            }),
          );
          continue;
        }
        receivedFrames.push({ messageId: frame.messageId, accessToken: frame.accessToken });
        if (frame.accessToken === "stale-token" || frame.accessToken === "expiring-token") {
          socket.write(
            serializeFleetFrame({
              schema: "fleet.error/v1",
              messageId: `err-${receivedFrames.length}`,
              inReplyTo: frame.messageId ?? "",
              code: "authentication_required",
              message: "token expired",
              retryable: false,
              resumeOffset: null,
            }),
          );
          continue;
        }
        socket.write(
          serializeFleetFrame({
            schema: "fleet.operational.read.result/v1",
            messageId: `ok-${receivedFrames.length}`,
            inReplyTo: frame.messageId,
            result: { inReplyTo: frame.messageId, accessToken: frame.accessToken },
          }),
        );
      }
    });
    socket.on("error", () => undefined);
  });
  let pool: ReturnType<typeof createFleetConnectionPool> | undefined = undefined;
  t.after(async () => {
    pool?.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    removeTempRepository(root);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port,
    ca: cert,
    servername: "localhost",
    nodeId: "node-refresh",
    credential: "secret-refresh",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  pool = createFleetConnectionPool((peerOptions) => openDedicatedPeer(peerOptions));

  // Case 1: readAccessToken returns the same stale token on retry -> must NOT write a second frame.
  const p1 = await pool.acquire({ ...options, readAccessToken: async () => "stale-token" });
  const m1 = p1.messageId();
  await assert.rejects(
    p1.request({ schema: "fleet.repo.metadata.get/v1", messageId: m1, repoId: "repo-pool" }),
    (error: unknown) => error instanceof Error && error.name === "FleetRemoteError",
  );
  assert.equal(receivedFrames.length, 1);
  p1.close();

  // Case 2: readAccessToken returns undefined on retry -> must NOT write a second frame.
  const p2 = await pool.acquire({
    ...options,
    readAccessToken: async (rejected) => (rejected ? undefined : "expiring-token"),
  });
  const m2 = p2.messageId();
  await assert.rejects(
    p2.request({ schema: "fleet.repo.metadata.get/v1", messageId: m2, repoId: "repo-pool" }),
    (error: unknown) => error instanceof Error && error.name === "FleetRemoteError",
  );
  assert.equal(receivedFrames.length, 2);
  p2.close();

  // Subsequent pooled RPC on the same socket must stay frame-aligned and match its own messageId.
  const p3 = await pool.acquire({ ...options, readAccessToken: async () => "good-token" });
  const m3 = p3.messageId();
  const reply = await p3.request({ schema: "fleet.repo.metadata.get/v1", messageId: m3, repoId: "repo-pool" });
  assert.equal(pool.handshakeCount, 1);
  assert.equal(receivedFrames.length, 3);
  assert.equal(reply.schema, "fleet.operational.read.result/v1");
  assert.deepEqual("result" in reply ? reply.result : null, { inReplyTo: m3, accessToken: "good-token" });
  p3.close();
});

test("idle pooled sockets are unref'd when idle, ref'd while active, capped by maxIdlePerKey, and evicted after idleTtlMs", async () => {
  const events: string[] = [];
  const closedPeers: number[] = [];
  let created = 0;
  let blockPeer1 = false;
  let releasePeer1: (() => void) | undefined;
  let peer1Started: (() => void) | undefined;
  const peer1InFlight = new Promise<void>((resolve) => {
    peer1Started = resolve;
  });
  const peer1Gate = new Promise<void>((resolve) => {
    releasePeer1 = resolve;
  });
  const pool = createFleetConnectionPool(
    async () => {
      const id = ++created;
      return {
        messageId: () => `msg-${id}`,
        next: async () => ({
          schema: "fleet.operational.read.result/v1",
          messageId: `res-${id}`,
          result: { peerId: id },
        }),
        send: async () => undefined,
        request: async () => {
          if (id === 1 && blockPeer1) {
            peer1Started?.();
            await peer1Gate;
          }
          return {
            schema: "fleet.operational.read.result/v1",
            messageId: `res-${id}`,
            result: { peerId: id },
          };
        },
        loginAuthority: undefined,
        centerBuildCommit: null,
        versionWarning: null,
        peerCertificatePem: null,
        ref: () => {
          events.push(`ref:${id}`);
        },
        unref: () => {
          events.push(`unref:${id}`);
        },
        close: () => {
          closedPeers.push(id);
        },
      };
    },
    { idleTtlMs: 60, maxIdlePerKey: 1 },
  );
  const options: Omit<FleetPeerOptions, "repoId"> = {
    hostname: "127.0.0.1",
    port: 1,
    ca: "ca",
    servername: "localhost",
    nodeId: "node-idle",
    credential: "secret-idle",
    timeoutMs: 5_000,
    buildCommit: "a".repeat(40),
  };
  const frame: Parameters<Awaited<ReturnType<typeof pool.acquire>>["request"]>[0] = {
    schema: "fleet.repo.metadata.get/v1",
    messageId: "m",
    repoId: "repo-pool",
  };
  try {
    const p1 = await pool.acquire(options);
    // Freshly dialed idle entry is immediately unref'd.
    assert.deepEqual(events, ["unref:1"]);

    // While an RPC is active, socket is ref'd; after completion, it is unref'd again.
    blockPeer1 = true;
    const inflight = p1.request(frame);
    await peer1InFlight;
    assert.deepEqual(events, ["unref:1", "ref:1"]);

    // A second concurrent caller dials a 2nd socket; when both finish, maxIdlePerKey=1 evicts one.
    const p2 = await pool.acquire(options);
    const second = await p2.request(frame);
    assert.deepEqual("result" in second ? second.result : null, { peerId: 2 });
    releasePeer1?.();
    await inflight;
    assert.ok(events.includes("unref:1"));
    assert.ok(events.includes("unref:2"));
    assert.equal(closedPeers.length, 1, "maxIdlePerKey=1 must evict the excess idle socket");

    p1.close();
    p2.close();

    // Waiting past idleTtlMs evicts the remaining idle socket automatically.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(closedPeers.length, 2, "idleTtlMs must evict and close the remaining idle socket");
  } finally {
    pool.close();
  }
});
