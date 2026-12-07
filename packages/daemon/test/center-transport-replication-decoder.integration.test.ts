// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { connect, createServer, type TLSSocket } from "node:tls";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { serve, type ReplicationOwnerEntry } from "../src/daemon-host/fleet/center-transport.ts";
import type { FleetCenterOptions } from "../src/daemon-host/fleet/center-types.ts";
import {
  currentFleetProtocolVersion,
  FLEET_FRAME_BYTES,
  FleetUtf8LineDecoder,
  parseFleetFrame,
  serializeFleetFrame,
} from "../src/daemon-host/fleet/command-protocol.ts";
import {
  BASEBACKUP_V4_CAPABILITY,
  REPLICATION_OBJECT_MANIFEST_BATCH,
  ReplicationDecoder,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  serializeReplicationFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";

interface TransportHarness {
  readonly port: number;
  readonly cert: Buffer;
  readonly failures: Array<{ readonly nodeId: string; readonly code: string; readonly message: string }>;
  readonly receivedFrames: ReplicationFrame[];
  readonly receivedPeer: Promise<ReplicationPeer>;
}

function derNode(tag: number, content: Buffer): Buffer {
  const len = content.length;
  const header =
    len < 0x80
      ? Buffer.from([tag, len])
      : len < 0x100
        ? Buffer.from([tag, 0x81, len])
        : Buffer.from([tag, 0x82, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([header, content]);
}

function utcTime(date: Date): Buffer {
  const iso = date
    .toISOString()
    .slice(2)
    .replace(/[-:T]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
  return derNode(0x17, Buffer.from(iso, "ascii"));
}

function createSelfSignedLocalhostCert(): { readonly key: Buffer; readonly cert: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const ecdsaWithSha256 = derNode(0x30, Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const cnAttr = derNode(
    0x30,
    Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derNode(0x0c, Buffer.from("localhost", "utf8"))]),
  );
  const name = derNode(0x30, derNode(0x31, cnAttr));
  const now = Date.now();
  const validity = derNode(0x30, Buffer.concat([utcTime(new Date(now - 60_000)), utcTime(new Date(now + 86_400_000))]));
  const sanValue = derNode(
    0x30,
    Buffer.concat([derNode(0x82, Buffer.from("localhost", "ascii")), derNode(0x87, Buffer.from([127, 0, 0, 1]))]),
  );
  const sanExt = derNode(0x30, Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derNode(0x04, sanValue)]));
  const extensions = derNode(0xa3, derNode(0x30, sanExt));
  const tbs = derNode(
    0x30,
    Buffer.concat([
      derNode(0xa0, Buffer.from([0x02, 0x01, 0x02])),
      Buffer.from([0x02, 0x01, 0x01]),
      ecdsaWithSha256,
      name,
      validity,
      name,
      spki,
      extensions,
    ]),
  );
  const signature = cryptoSign("sha256", tbs, privateKey);
  const certDer = derNode(
    0x30,
    Buffer.concat([tbs, ecdsaWithSha256, derNode(0x03, Buffer.concat([Buffer.from([0x00]), signature]))]),
  );
  const lines = certDer.toString("base64").match(/.{1,64}/gu) ?? [];
  return {
    key: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })),
    cert: Buffer.from(`-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`, "utf8"),
  };
}

async function openTransportHarness(
  t: TestContext,
  onStart?: (peer: ReplicationPeer, signal: AbortSignal) => Promise<void>,
): Promise<TransportHarness> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-center-repl-decoder-"));
  t.after(() => removeTempRepository(root));
  const { key, cert } = createSelfSignedLocalhostCert();
  const sessions = new Map<string, Set<TLSSocket>>();
  const replicationOwners = new Map<string, ReplicationOwnerEntry>();
  const failures: Array<{ readonly nodeId: string; readonly code: string; readonly message: string }> = [];
  const receivedFrames: ReplicationFrame[] = [];
  const peerReady = Promise.withResolvers<ReplicationPeer>();
  const sockets: TLSSocket[] = [];
  const options: FleetCenterOptions = {
    host: {} as FleetCenterOptions["host"],
    stateRoot: root,
    key,
    cert,
    authenticate: () => true,
    nodeOwner: () => "person_test",
    onReplicationStart: async (_nodeId, _accessToken, _start, peer, signal) => {
      peerReady.resolve(peer);
      if (onStart) {
        await onStart(peer, signal);
        return;
      }
      while (!signal.aborted) {
        const frame = await peer.receive(signal);
        receivedFrames.push(frame);
        if (frame.type === "replica.start") {
          await peer.send({
            type: "replica.accept",
            centerBuildCommit: null,
            taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
            capabilities: [BASEBACKUP_V4_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
          });
        }
      }
    },
  };
  const server = createServer({ key, cert }, (socket) => {
    sockets.push(socket);
    void serve(
      socket,
      options,
      async () => {
        throw new Error("unexpected non-replication command");
      },
      sessions,
      replicationOwners,
      {
        hello: () => undefined,
        online: () => undefined,
        failure: (nodeId, code, message) => {
          failures.push({ nodeId, code, message });
        },
      },
      {
        recordActivity: () => undefined,
        clearActivity: () => undefined,
        recordFailure: () => undefined,
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    port: address.port,
    cert,
    failures,
    receivedFrames,
    receivedPeer: peerReady.promise,
  };
}

async function connectAndHello(t: TestContext, port: number, cert: Buffer, nodeId: string): Promise<TLSSocket> {
  const socket = connect({ host: "127.0.0.1", port, ca: cert, servername: "localhost" });
  t.after(() => socket.destroy());
  await once(socket, "secureConnect");
  const ready = Promise.withResolvers<void>();
  const decoder = new FleetUtf8LineDecoder();
  const onData = (chunk: Buffer) => {
    for (const line of decoder.push(chunk)) {
      const frame = parseFleetFrame(line);
      if (frame.schema === "fleet.session.ready/v1") {
        socket.off("data", onData);
        ready.resolve();
        return;
      }
    }
  };
  socket.on("data", onData);
  socket.write(
    serializeFleetFrame({
      schema: "fleet.session.hello/v1",
      messageId: `hello-${nodeId}`,
      protocolVersion: currentFleetProtocolVersion,
      nodeId,
      credential: "secret",
    }),
  );
  await ready.promise;
  return socket;
}

function makeHashes(count: number, seed: string): string[] {
  const hashes: string[] = [];
  for (let index = 0; index < count; index += 1) {
    hashes.push(createHash("sha256").update(`${seed}:${index}`).digest("hex"));
  }
  return hashes;
}

test(
  "center transport switches to ReplicationDecoder in replicationMode and accepts >98 KiB v4 replica.objects.want frames",
  { timeout: 30_000 },
  async (t) => {
    const wantReceived = Promise.withResolvers<Extract<ReplicationFrame, { readonly type: "replica.objects.want" }>>();
    const harness = await openTransportHarness(t, async (peer, signal) => {
      const start = await peer.receive(signal);
      assert.equal(start.type, "replica.start");
      await peer.send({
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        capabilities: [BASEBACKUP_V4_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
      });
      const want = await peer.receive(signal);
      assert.equal(want.type, "replica.objects.want");
      wantReceived.resolve(want);
      await peer.send({ type: "replica.objects.pack.end" });
    });

    const socket = await connectAndHello(t, harness.port, harness.cert, "edge-v4-large-want");
    const replDecoder = new ReplicationDecoder();
    const receivedFromCenter: ReplicationFrame[] = [];
    const waitCenterFrame = (expectedType: ReplicationFrame["type"]) =>
      new Promise<ReplicationFrame>((resolve, reject) => {
        const existing = receivedFromCenter.findIndex((f) => f.type === expectedType);
        if (existing >= 0) {
          resolve(receivedFromCenter.splice(existing, 1)[0]!);
          return;
        }
        const onData = (chunk: Buffer) => {
          for (const frame of replDecoder.push(chunk)) {
            if (frame.type === expectedType) {
              socket.off("data", onData);
              socket.off("close", onClose);
              resolve(frame);
              return;
            }
            receivedFromCenter.push(frame);
          }
        };
        const onClose = () => {
          socket.off("data", onData);
          reject(new Error(`socket closed before receiving ${expectedType}`));
        };
        socket.on("data", onData);
        socket.once("close", onClose);
      });

    const acceptPromise = waitCenterFrame("replica.accept");
    socket.write(
      serializeReplicationFrame({
        type: "replica.start",
        repoId: "repo-v4",
        position: null,
        edgeBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        capabilities: [BASEBACKUP_V4_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
      }),
    );
    await acceptPromise;

    const sha256s = makeHashes(REPLICATION_OBJECT_MANIFEST_BATCH, "v4-want");
    const wantWire = Buffer.from(serializeReplicationFrame({ type: "replica.objects.want", sha256s }), "utf8");
    assert.ok(
      wantWire.byteLength > FLEET_FRAME_BYTES,
      `expected want frame (${wantWire.byteLength} bytes) to exceed FLEET_FRAME_BYTES (${FLEET_FRAME_BYTES})`,
    );

    // Write in small chunks so intermediate buffered length crosses FLEET_FRAME_BYTES (98,304).
    const packEndPromise = waitCenterFrame("replica.objects.pack.end");
    for (let offset = 0; offset < wantWire.byteLength; offset += 16_384) {
      socket.write(wantWire.subarray(offset, Math.min(offset + 16_384, wantWire.byteLength)));
    }

    const receivedWant = await wantReceived.promise;
    await packEndPromise;
    assert.equal(receivedWant.sha256s.length, REPLICATION_OBJECT_MANIFEST_BATCH);
    assert.deepEqual(receivedWant.sha256s, sha256s);
    assert.deepEqual(harness.failures, []);
  },
);

test(
  "center transport hands trailing bytes after replica.start in the same TCP chunk directly to ReplicationDecoder",
  { timeout: 30_000 },
  async (t) => {
    const wantReceived = Promise.withResolvers<Extract<ReplicationFrame, { readonly type: "replica.objects.want" }>>();
    const harness = await openTransportHarness(t, async (peer, signal) => {
      const start = await peer.receive(signal);
      assert.equal(start.type, "replica.start");
      const want = await peer.receive(signal);
      assert.equal(want.type, "replica.objects.want");
      wantReceived.resolve(want);
      await peer.send({ type: "replica.objects.pack.end" });
    });

    const socket = await connectAndHello(t, harness.port, harness.cert, "edge-v4-coalesced");
    const sha256s = makeHashes(2_500, "v4-coalesced");
    const startWire = Buffer.from(
      serializeReplicationFrame({
        type: "replica.start",
        repoId: "repo-v4-coalesced",
        position: null,
        edgeBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        capabilities: [BASEBACKUP_V4_CAPABILITY],
      }),
      "utf8",
    );
    const wantWire = Buffer.from(serializeReplicationFrame({ type: "replica.objects.want", sha256s }), "utf8");
    assert.ok(wantWire.byteLength > FLEET_FRAME_BYTES);

    // Send replica.start + the first >100 KiB of replica.objects.want in one coalesced write, then the rest.
    const splitAt = FLEET_FRAME_BYTES + 4_096;
    socket.write(Buffer.concat([startWire, wantWire.subarray(0, splitAt)]));
    socket.write(wantWire.subarray(splitAt));

    const receivedWant = await wantReceived.promise;
    assert.equal(receivedWant.sha256s.length, 2_500);
    assert.deepEqual(receivedWant.sha256s, sha256s);
    assert.deepEqual(harness.failures, []);
  },
);

test(
  "center transport still rejects oversized non-manifest frames in both command mode and replication mode",
  { timeout: 30_000 },
  async (t) => {
    // 1. Command mode (non-replication) rejects > FLEET_FRAME_BYTES.
    const cmdHarness = await openTransportHarness(t);
    const cmdSocket = await connectAndHello(t, cmdHarness.port, cmdHarness.cert, "edge-oversized-cmd");
    const cmdClosed = once(cmdSocket, "close");
    cmdSocket.write(Buffer.alloc(FLEET_FRAME_BYTES + 64, 0x20));
    await cmdClosed;
    assert.ok(
      cmdHarness.failures.some(
        (f) => f.nodeId === "edge-oversized-cmd" && f.code === "invalid_frame" && /98304/u.test(f.message),
      ),
      `expected command-mode invalid_frame failure, got ${JSON.stringify(cmdHarness.failures)}`,
    );

    // 2. Replication mode still rejects non-manifest frames > REPLICATION_FRAME_BYTES.
    const replHarness = await openTransportHarness(t);
    const replSocket = await connectAndHello(t, replHarness.port, replHarness.cert, "edge-oversized-repl");
    const replDecoder = new ReplicationDecoder();
    const accepted = new Promise<void>((resolve) => {
      const onData = (chunk: Buffer) => {
        for (const frame of replDecoder.push(chunk)) {
          if (frame.type === "replica.accept") {
            replSocket.off("data", onData);
            resolve();
            return;
          }
        }
      };
      replSocket.on("data", onData);
    });
    replSocket.write(
      serializeReplicationFrame({
        type: "replica.start",
        repoId: "repo-oversized-repl",
        position: null,
        edgeBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      }),
    );
    await accepted;
    const replClosed = once(replSocket, "close");
    replSocket.write(
      Buffer.concat([Buffer.from('{"type":"replica.ack","pad":"', "utf8"), Buffer.alloc(FLEET_FRAME_BYTES + 64, 0x61)]),
    );
    await replClosed;
    assert.ok(
      replHarness.failures.some(
        (f) => f.nodeId === "edge-oversized-repl" && f.code === "invalid_frame" && /exceeds capacity/u.test(f.message),
      ),
      `expected replication-mode invalid_frame capacity failure, got ${JSON.stringify(replHarness.failures)}`,
    );
  },
);
