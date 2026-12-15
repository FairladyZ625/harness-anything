// harness-test-tier: contract
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { TLSSocket } from "node:tls";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskProjection,
  openSqliteEventStore,
  startBaseBackup,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { serve, type ReplicationOwnerEntry } from "../src/daemon-host/fleet/center-transport.ts";
import type { FleetCenterOptions } from "../src/daemon-host/fleet/center-types.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { encodeReplicationWakeHint } from "../src/daemon-host/fleet/replication-wakeup.ts";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import {
  BASEBACKUP_V4_CAPABILITY,
  REPLICA_TOKEN_REFRESH_CAPABILITY,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";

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

async function setupCenterAndEdgeReplica(t: TestContext, nodeId: string, repoId: string) {
  const closers: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });
  const root = mkdtempSync(path.join(tmpdir(), "ha-retire-stream-"));
  const centerRoot = path.join(root, "center-repo");
  const stateRoot = path.join(root, "state");
  const viewRoot = path.join(root, "view-root");
  const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  mkdirSync(centerRoot, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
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
  closers.push(() => {
    projection.close();
    ledger.close();
    removeTempRepository(root);
  });
  projection.catchUp();
  const position = ledger.replicationPosition();
  const transfer = await startBaseBackup({
    ledgerPath: ledger.databasePath,
    projectionPath: projection.path,
    directory: path.join(root, "seed-backup"),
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

  const { key, cert } = createSelfSignedLocalhostCert();
  const transportErrors: Array<{ readonly nodeId: string | null; readonly error: unknown }> = [];
  let publishWake: ((payload: string) => void) | null = null;
  let verifyReplicaHandler: (node: string) => Promise<void> = async () => undefined;

  const center = await listenFleetTls({
    stateRoot,
    key,
    cert,
    replicaDiskQuotaBytes: 64 * 1024 * 1024,
    replicationSnapshotWarmEnabled: false,
    subscribeReplicationHints: (onPayload) => {
      publishWake = onPayload;
      return () => {
        publishWake = null;
      };
    },
    onError: (entry) => {
      transportErrors.push({ nodeId: entry.nodeId, error: entry.error });
    },
    authenticate: () => true,
    nodeOwner: () => "person-owner",
    verifyReplica: async (auth) => {
      const targetNode = auth.nodePrincipal!.nodeId;
      await verifyReplicaHandler(targetNode);
      return {
        transportKind: "fleet-tls",
        fleetReplicaPrincipal: {
          nodeId: targetNode,
          personId: "person-owner",
          expiresAt: Date.now() + 60_000,
        },
      };
    },
    host: {
      status: () => ({
        repos: [{ repoId, rootDir: centerRoot, state: "attached" as const, mode: "local" as const }],
      }),
      authorize: async () => ({ outcome: "allowed" as const }),
      replica: () => ({
        backup: async (backupOpts: { readonly directory: string }) => {
          const next = await startBaseBackup({
            ledgerPath: ledger.databasePath,
            projectionPath: projection.path,
            directory: backupOpts.directory,
          });
          return await next.complete;
        },
      }),
      pruneReplicationLog: async () => undefined,
      settleMaterialization: async () => undefined,
    } as unknown as FleetCenterOptions["host"],
  });
  closers.push(() => center.close());

  return {
    cert,
    center,
    viewRoot,
    viewDir,
    position,
    transportErrors,
    track: (close: () => unknown) => {
      closers.push(close);
    },
    publishWake: () => {
      const hint = encodeReplicationWakeHint({ repoId, headRevision: position.revision + 1 });
      assert.ok(hint, "replication wake hint must encode");
      publishWake?.(hint);
    },
    setVerifyReplicaHandler: (handler: (node: string) => Promise<void>) => {
      verifyReplicaHandler = handler;
    },
  };
}

test(
  "source.authorize() hitting fenced node before removeNode() flushes node_retired and erases local replica",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-fenced-authorize";
    const nodeId = "edge-fenced-authorize";
    const fx = await setupCenterAndEdgeReplica(t, nodeId, repoId);
    assert.ok(readReplicaGeneration(fx.viewDir), "local replica must exist before retirement");

    const applied = Promise.withResolvers<void>();
    const authorizePaused = Promise.withResolvers<void>();
    const authorizeRelease = Promise.withResolvers<void>();
    let verifyCalls = 0;
    let appliedCount = 0;
    fx.setVerifyReplicaHandler(async () => {
      verifyCalls += 1;
      // Call 1 = onReplicationStart, Call 2 = initial source.authorize(), Call 3 = woken source.authorize() after ACK.
      if (verifyCalls === 3) {
        authorizePaused.resolve();
        await authorizeRelease.promise;
      }
    });

    const controller = new AbortController();
    let revokedCount = 0;
    const stream = runFleetReplicaStream({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot: fx.viewRoot,
      port: fx.center.port,
      ca: fx.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onApplied: () => {
        appliedCount += 1;
        applied.resolve();
      },
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    const retired = assert.rejects(stream, { code: "node_retired" });
    retired.catch(() => undefined);
    fx.track(async () => {
      authorizeRelease.resolve();
      controller.abort();
      await stream.catch(() => undefined);
    });

    await Promise.race([applied.promise, stream]);
    assert.equal(appliedCount, 1, "edge must settle initial sync before retirement");

    let streamEnded = false;
    void stream.catch(() => {
      streamEnded = true;
    });
    while (
      !streamEnded &&
      fx.center.status().replicas.find((r) => r.nodeId === nodeId)?.activity?.phase !== "waiting_for_commit"
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    fx.publishWake();
    await Promise.race([authorizePaused.promise, retired]);

    // Simulate node-unregister step 1: fence the node BEFORE removeNode() runs.
    const unfence = fx.center.fenceNode(nodeId);
    fx.track(unfence);
    authorizeRelease.resolve();

    await retired;
    assert.equal(revokedCount, 1);
    assert.equal(readReplicaGeneration(fx.viewDir), null, "local replica must be erased on node_retired");
    assert.equal(fx.transportErrors.length, 0, JSON.stringify(fx.transportErrors));

    // Subsequent removeNode() (step 4 of node-unregister) must be idempotent.
    fx.center.removeNode(nodeId);
  },
);

test(
  "onReplicationStart() hitting fenced node before removeNode() flushes node_retired and erases local replica",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-fenced-start";
    const nodeId = "edge-fenced-start";
    const fx = await setupCenterAndEdgeReplica(t, nodeId, repoId);
    assert.ok(readReplicaGeneration(fx.viewDir), "local replica must exist before retirement");

    const startPaused = Promise.withResolvers<void>();
    const startRelease = Promise.withResolvers<void>();
    fx.setVerifyReplicaHandler(async () => {
      startPaused.resolve();
      await startRelease.promise;
    });

    const controller = new AbortController();
    let revokedCount = 0;
    const stream = runFleetReplicaStream({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot: fx.viewRoot,
      port: fx.center.port,
      ca: fx.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    const retired = assert.rejects(stream, { code: "node_retired" });
    retired.catch(() => undefined);
    fx.track(async () => {
      startRelease.resolve();
      controller.abort();
      await stream.catch(() => undefined);
    });

    await startPaused.promise;
    const unfence = fx.center.fenceNode(nodeId);
    fx.track(unfence);
    startRelease.resolve();

    await retired;
    assert.equal(revokedCount, 1);
    assert.equal(readReplicaGeneration(fx.viewDir), null, "local replica must be erased on node_retired");
    assert.equal(fx.transportErrors.length, 0, JSON.stringify(fx.transportErrors));
    fx.center.removeNode(nodeId);
  },
);

test(
  "removeNode() racing ahead of in-flight source.authorize() does not double-write or throw",
  { timeout: 30_000 },
  async (t) => {
    const repoId = "repo-remove-first";
    const nodeId = "edge-remove-first";
    const fx = await setupCenterAndEdgeReplica(t, nodeId, repoId);

    const applied = Promise.withResolvers<void>();
    const authorizePaused = Promise.withResolvers<void>();
    const authorizeRelease = Promise.withResolvers<void>();
    let verifyCalls = 0;
    fx.setVerifyReplicaHandler(async () => {
      verifyCalls += 1;
      if (verifyCalls === 3) {
        authorizePaused.resolve();
        await authorizeRelease.promise;
      }
    });

    const controller = new AbortController();
    let revokedCount = 0;
    const stream = runFleetReplicaStream({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot: fx.viewRoot,
      port: fx.center.port,
      ca: fx.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onApplied: () => applied.resolve(),
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    const retired = assert.rejects(stream, { code: "node_retired" });
    retired.catch(() => undefined);
    fx.track(async () => {
      authorizeRelease.resolve();
      controller.abort();
      await stream.catch(() => undefined);
    });

    await Promise.race([applied.promise, stream]);
    let streamEnded = false;
    void stream.catch(() => {
      streamEnded = true;
    });
    while (
      !streamEnded &&
      fx.center.status().replicas.find((r) => r.nodeId === nodeId)?.activity?.phase !== "waiting_for_commit"
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    fx.publishWake();
    await Promise.race([authorizePaused.promise, retired]);

    // removeNode() calls owner.sendRetirementNotice() BEFORE verifyReplica resolves.
    const unfence = fx.center.fenceNode(nodeId);
    fx.track(unfence);
    fx.center.removeNode(nodeId);
    authorizeRelease.resolve();

    await retired;
    assert.equal(revokedCount, 1);
    assert.equal(readReplicaGeneration(fx.viewDir), null);
    assert.equal(fx.transportErrors.length, 0, JSON.stringify(fx.transportErrors));
  },
);

test(
  "peer.send skips ACK write and onApplied when node_retired is already queued before close fires",
  { timeout: 30_000 },
  async (t) => {
    const closers: Array<() => unknown> = [];
    t.after(async () => {
      for (const close of closers.splice(0).reverse()) await close();
    });
    const repoId = "repo-peer-queued-retire";
    const nodeId = "edge-peer-queued-retire";
    const root = mkdtempSync(path.join(tmpdir(), "ha-peer-retire-"));
    const centerRoot = path.join(root, "center-repo");
    const stateRoot = path.join(root, "state");
    const viewRoot = path.join(root, "view-root");
    const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
    mkdirSync(centerRoot, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });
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
    closers.push(() => {
      projection.close();
      ledger.close();
      removeTempRepository(root);
    });
    projection.catchUp();
    const position = ledger.replicationPosition();
    const transfer = await startBaseBackup({
      ledgerPath: ledger.databasePath,
      projectionPath: projection.path,
      directory: path.join(root, "seed-backup"),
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

    const { key, cert } = createSelfSignedLocalhostCert();
    const { createServer } = await import("node:tls");
    const sessions = new Map<string, Set<TLSSocket>>();
    const replicationOwners = new Map<string, ReplicationOwnerEntry>();
    const sockets = new Set<TLSSocket>();
    const refreshEntered = Promise.withResolvers<void>();
    const refreshRelease = Promise.withResolvers<void>();
    const serverClosed = Promise.withResolvers<void>();
    const server = createServer({ key, cert }, (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      void serve(
        socket,
        {
          host: {} as FleetCenterOptions["host"],
          stateRoot,
          key,
          cert,
          authenticate: () => true,
          nodeOwner: () => "person_test",
          onReplicationStart: async (_nodeId, _token, _start, peer: ReplicationPeer, signal) => {
            await peer.receive(signal);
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
            for (const owner of replicationOwners.values()) {
              owner.socket.once("close", () => refreshRelease.resolve());
              owner.sendRetirementNotice();
            }
            await serverClosed.promise;
          },
        },
        async () => ({ key: null, frames: (async function* () {})() }),
        sessions,
        replicationOwners,
        { hello() {}, online() {}, failure() {} },
        { recordActivity() {}, clearActivity() {}, recordFailure() {} },
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(async () => {
      serverClosed.resolve();
      refreshRelease.resolve();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ sub: "test", exp: Math.floor(Date.now() / 1000) + 1 })).toString(
      "base64url",
    );
    const expiringToken = `${header}.${payload}.`;

    let tokenCalls = 0;
    let onAppliedCalls = 0;
    let revokedCount = 0;
    const stream = runFleetReplicaStream({
      nodeId,
      credential: "secret",
      repoId,
      viewRoot,
      port: address.port,
      ca: cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      readAccessToken: async () => {
        tokenCalls += 1;
        if (tokenCalls === 1) return expiringToken;
        refreshEntered.resolve();
        await refreshRelease.promise;
        return expiringToken;
      },
      onApplied: () => {
        onAppliedCalls += 1;
      },
      onRevoked: () => {
        revokedCount += 1;
      },
    });
    await assert.rejects(stream, { code: "node_retired" });
    serverClosed.resolve();
    assert.equal(onAppliedCalls, 0, "onApplied must not run after node_retired is buffered");
    assert.equal(revokedCount, 1);
    assert.equal(readReplicaGeneration(viewDir), null);
  },
);
