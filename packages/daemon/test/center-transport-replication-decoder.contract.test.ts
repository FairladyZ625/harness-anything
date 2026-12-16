// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { connect, createServer, type TLSSocket } from "node:tls";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskProjection,
  openSqliteEventStore,
  startBaseBackup,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { serve, type ReplicationOwnerEntry } from "../src/daemon-host/fleet/center-transport.ts";
import { FleetFault, type FleetCenterOptions } from "../src/daemon-host/fleet/center-types.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { runFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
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
  REPLICA_TOKEN_REFRESH_CAPABILITY,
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
  readonly replicationOwners: Map<string, ReplicationOwnerEntry>;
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
    replicationOwners,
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

async function installEmptyGenerationForTest(root: string, repoId: string, nodeId: string) {
  const centerRoot = path.join(root, "center-repo");
  const viewRoot = path.join(root, "view-root");
  const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  mkdirSync(centerRoot, { recursive: true });
  activateEmptyCanonicalGeneration({ repoId, rootInput: centerRoot });
  const ledger = openSqliteEventStore({ repoId, rootInput: centerRoot });
  const projection = makeTaskProjection({
    rootDir: centerRoot,
    eventStore: {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
  });
  try {
    projection.catchUp();
    const position = ledger.replicationPosition();
    const transfer = await startBaseBackup({
      ledgerPath: ledger.databasePath,
      projectionPath: projection.path,
      directory: path.join(root, "backup-tmp"),
    });
    const archive = await transfer.complete;
    await installReplicaGeneration({
      root: viewDir,
      archive: archive.file,
      metadata: archive.metadata,
      sha256: archive.sha256,
      size: archive.size,
      quotaBytes: 64 * 1024 * 1024,
    });
    return { viewRoot, viewDir, position };
  } finally {
    projection.close();
    ledger.close();
  }
}

function makeExpiringJwtForTest(expiresAtSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "test", exp: expiresAtSeconds })).toString("base64url");
  return `${header}.${payload}.`;
}

test(
  "runFleetReplicaStream delivers node_retired from socket.end retirement notice before close shadows it",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-retire-race";
    const nodeId = "edge-retire";
    // 1. Stress immediate sendRetirementNotice right after replica.accept while client awaits receive().
    for (let round = 0; round < 5; round++) {
      const roundRoot = mkdtempSync(path.join(tmpdir(), "ha-retire-waiter-"));
      t.after(() => removeTempRepository(roundRoot));
      const viewRoot = path.join(roundRoot, "view-root");
      const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
      const retired = Promise.withResolvers<void>();
      let harness!: TransportHarness;
      harness = await openTransportHarness(t, async (peer, signal) => {
        const start = await peer.receive(signal);
        assert.equal(start.type, "replica.start");
        await peer.send({
          type: "replica.accept",
          centerBuildCommit: null,
          taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
          capabilities: [BASEBACKUP_V4_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
        });
        for (const owner of harness.replicationOwners.values()) owner.sendRetirementNotice();
        await retired.promise;
      });
      let revokedCount = 0;
      const stream = runFleetReplicaStream({
        nodeId,
        credential: "secret",
        repoId,
        viewRoot,
        port: harness.port,
        ca: harness.cert,
        diskQuotaBytes: 64 * 1024 * 1024,
        onRevoked: () => {
          revokedCount += 1;
        },
      });
      await assert.rejects(stream, { code: "node_retired" });
      retired.resolve();
      assert.equal(revokedCount, 1);
      assert.equal(readReplicaGeneration(viewDir), null);
    }
  },
);

test(
  "runFleetReplicaStream surfaces queued node_retired when peer.send(replica.ack) runs after socket close",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-retire-ack-race";
    const nodeId = "edge-retire-ack";
    const ackRoot = mkdtempSync(path.join(tmpdir(), "ha-retire-ack-"));
    t.after(() => removeTempRepository(ackRoot));
    const { viewRoot, viewDir, position } = await installEmptyGenerationForTest(ackRoot, repoId, nodeId);
    const closedOnServer = Promise.withResolvers<void>();
    const refreshEntered = Promise.withResolvers<void>();
    const refreshRelease = Promise.withResolvers<void>();
    let harness!: TransportHarness;
    harness = await openTransportHarness(t, async (peer, signal) => {
      const start = await peer.receive(signal);
      assert.equal(start.type, "replica.start");
      await peer.send({
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        capabilities: [
          BASEBACKUP_V4_CAPABILITY,
          SNAPSHOT_OBJECT_PACK_CAPABILITY,
          SNAPSHOT_BINARY_WIRE_CAPABILITY,
          REPLICA_TOKEN_REFRESH_CAPABILITY,
        ],
      });
      await peer.send({ type: "replica.progress", head: position });
      await refreshEntered.promise;
      for (const owner of harness.replicationOwners.values()) {
        owner.socket.once("close", () => closedOnServer.resolve());
        owner.sendRetirementNotice();
      }
      await closedOnServer.promise;
      refreshRelease.resolve();
    });
    let tokenCalls = 0;
    let revokedCount = 0;
    const expiringToken = makeExpiringJwtForTest(Math.floor(Date.now() / 1000) + 1);
    const stream = runFleetReplicaStream({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot,
      port: harness.port,
      ca: harness.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      readAccessToken: async () => {
        tokenCalls += 1;
        if (tokenCalls === 1) return expiringToken;
        refreshEntered.resolve();
        await refreshRelease.promise;
        return expiringToken;
      },
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    await assert.rejects(stream, { code: "node_retired" });
    assert.equal(revokedCount, 1);
    assert.equal(readReplicaGeneration(viewDir), null);
  },
);

test(
  "runFleetReplicaSync suppresses spurious AbortError when signal aborts as onConfirmed resolves",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-confirm-abort";
    const nodeId = "edge-confirm";
    const root = mkdtempSync(path.join(tmpdir(), "ha-confirm-abort-"));
    t.after(() => removeTempRepository(root));
    const { viewRoot, position } = await installEmptyGenerationForTest(root, repoId, nodeId);
    const harness = await openTransportHarness(t, async (peer, signal) => {
      const start = await peer.receive(signal);
      assert.equal(start.type, "replica.start");
      await peer.send({
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        capabilities: [BASEBACKUP_V4_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY],
      });
      await peer.send({ type: "replica.progress", head: position });
      while (!signal.aborted) {
        const frame = await peer.receive(signal).catch(() => null);
        if (!frame) break;
      }
    });
    const controller = new AbortController();
    const confirmedFailures: unknown[] = [];
    const running = runFleetReplicaSync({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot,
      port: harness.port,
      ca: harness.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onConfirmed: async () => {
        await Promise.resolve();
        // Abort on the microtask between `inCallback = false` and `raceLifetime` settling.
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
      },
      onConfirmedFailure: (error) => {
        confirmedFailures.push(error);
      },
    });
    await running;
    assert.deepEqual(confirmedFailures, []);
  },
);

class HalfClosableSocketStandIn extends EventEmitter {
  remoteAddress = "127.0.0.1";
  remotePort = 40_000;
  destroyed = false;
  writableEnded = false;
  bytesWritten = 0;
  writableLength = 0;
  setKeepAlive(): void {}
  write(): boolean {
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

test(
  "center transport suppresses onError and replication failure records on half-closed socket connection_closed before close event while reporting genuine center faults",
  { timeout: 10_000 },
  async () => {
    const startFrame: ReplicationFrame = {
      type: "replica.start",
      repoId: "repo-half-close",
      position: null,
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    };
    const runWithOnReplicationStart = async (
      socket: HalfClosableSocketStandIn,
      onReplicationStart: NonNullable<FleetCenterOptions["onReplicationStart"]>,
    ) => {
      const transportErrors: unknown[] = [];
      const nodeFailures: Array<{ readonly nodeId: string; readonly code: string }> = [];
      const replicaFailures: Array<{ readonly code: string }> = [];
      const done = Promise.withResolvers<void>();
      const options: FleetCenterOptions = {
        host: {} as FleetCenterOptions["host"],
        stateRoot: tmpdir(),
        key: Buffer.alloc(0),
        cert: Buffer.alloc(0),
        authenticate: () => true,
        nodeOwner: () => "person_test",
        onError: (entry) => transportErrors.push(entry.error),
        onReplicationStart: async (nodeId, accessToken, frame, peer, signal, control) => {
          try {
            await onReplicationStart(nodeId, accessToken, frame, peer, signal, control);
          } finally {
            queueMicrotask(() => done.resolve());
          }
        },
      };
      void serve(
        socket as unknown as TLSSocket,
        options,
        async () => {
          throw new Error("unexpected non-replication command");
        },
        new Map(),
        new Map(),
        {
          hello: () => undefined,
          online: () => undefined,
          failure: (nodeId, code) => nodeFailures.push({ nodeId, code }),
        },
        {
          recordActivity: () => undefined,
          clearActivity: () => undefined,
          recordFailure: (_key, failure) => replicaFailures.push({ code: failure.code }),
        },
      );
      socket.emit(
        "data",
        Buffer.from(
          serializeFleetFrame({
            schema: "fleet.session.hello/v1",
            messageId: "hello-half-close",
            protocolVersion: currentFleetProtocolVersion,
            nodeId: "edge-half-close",
            credential: "secret",
          }),
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      socket.emit("data", Buffer.from(serializeReplicationFrame(startFrame)));
      await done.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { transportErrors, nodeFailures, replicaFailures };
    };

    // Positive control: peer half-closes (`writableEnded = true`) before `close` aborts `disconnected.signal`,
    // including when the socket subsequently emits `close`.
    const halfClosedSocket = new HalfClosableSocketStandIn();
    const positive = await runWithOnReplicationStart(
      halfClosedSocket,
      async (_nodeId, _token, _start, peer, signal) => {
        assert.equal(signal.aborted, false);
        halfClosedSocket.writableEnded = true;
        await peer.send({
          type: "replica.progress",
          head: { history: "h1", sequence: 1, revision: 1 },
        });
      },
    );
    assert.equal(halfClosedSocket.destroyed, true);
    halfClosedSocket.emit("close");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(positive.transportErrors, []);
    assert.deepEqual(positive.nodeFailures, []);
    assert.deepEqual(positive.replicaFailures, []);

    // Negative control 1: genuine missing-object Error on a live socket still fires onError and recordFailure.
    const liveErrorSocket = new HalfClosableSocketStandIn();
    const negativeError = await runWithOnReplicationStart(liveErrorSocket, async () => {
      throw new Error("replication content object missing");
    });
    assert.equal(negativeError.transportErrors.length, 1);
    assert.equal((negativeError.transportErrors[0] as Error).message, "replication content object missing");
    assert.deepEqual(negativeError.nodeFailures, [{ nodeId: "edge-half-close", code: "replication_failed" }]);
    assert.deepEqual(negativeError.replicaFailures, [{ code: "replication_failed" }]);

    // Negative control 2: genuine non-disconnect FleetFault on a live socket still fires onError and recordFailure.
    const liveFaultSocket = new HalfClosableSocketStandIn();
    const negativeFault = await runWithOnReplicationStart(liveFaultSocket, async () => {
      throw new FleetFault("replica_write_timeout", "Replication socket write drain timed out.", true);
    });
    assert.equal(negativeFault.transportErrors.length, 1);
    assert.equal((negativeFault.transportErrors[0] as FleetFault).code, "replica_write_timeout");
    assert.deepEqual(negativeFault.nodeFailures, [{ nodeId: "edge-half-close", code: "replica_write_timeout" }]);
    assert.deepEqual(negativeFault.replicaFailures, [{ code: "replica_write_timeout" }]);
  },
);
