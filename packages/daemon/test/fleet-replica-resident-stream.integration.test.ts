// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 B1/B2/S2: the production edge stream (runFleetReplicaSync) against a real center.
// Covers: one resident replication session per node+repo across many commits (no reconnect per round);
// edge command sessions never cut it and a replication start never cuts a command session; after a
// connection failure it reconnects with backoff and resumes from the last ACK without a new base backup;
// write-then-read waits for the commit sequence the center returned; the center prunes its replication
// log on its single writer down to the slowest slot and the edge recycles its own log below its applied
// position; a resync installs a new generation and the old one is deleted once no read pins it; stream
// start removes staging a crashed install left; edge sync waits for the center's head on the resident
// stream, and write waits survive reconnects but fail when their own signal expires or the stream stops.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { DEFAULT_REPLICA_LOG_WINDOW_COMMITS, fleetBaseBackupTrace } from "@harness-anything/storage";
import { syncFleetEdgeMirror } from "../src/daemon-host/fleet-center-admission.ts";
import { locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  runFleetReplicaSync,
  waitForFleetReplicaReady,
  waitForFleetReplicaSequence,
} from "../src/daemon-host/fleet/replica-sync.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import {
  readReplicaGeneration,
  replicaGenerationReaders,
  replicaQuarantinePresent,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import {
  fleetReplicationFixture,
  fakeReplicationCenter,
  replicationRepoId,
  seedCenterData,
  waitForState,
  type FleetReplicationFixture,
} from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";
import { runSwitchoverSlice2Mode1E2e } from "./center-switchover-slice2-e2e.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const seededTask = { taskId: "task_resident0000000000000000001", executionId: "exe_resident", title: "Resident" };

test("duplicate connection rejection records its cause and avoids ordinary reconnect backoff", async (t) => {
  const fixture = await fleetReplicationFixture(t);
  const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
    if (frame.type === "replica.start")
      send({
        type: "replica.reject",
        code: "replica_duplicate_connection",
        message: "replica_duplicate_connection: stop the other daemon before retrying.",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      });
  });
  const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-duplicate-")),
    controller = new AbortController(),
    failed = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = runFleetReplicaSync({
    hostname: "127.0.0.1",
    port: fake.port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId: "edge-one",
    credential: "secret-edge-one",
    repoId: replicationRepoId,
    viewRoot,
    diskQuotaBytes: 64 * 1024 * 1024,
    signal: controller.signal,
    onFailure: () => failed.resolve(),
  });
  try {
    await failed.promise;
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fake.counts()["replica.start"], 1, "duplicate ownership is not retried on ordinary network backoff");
    assert.equal(
      readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")).syncFailure?.code,
      "replica_duplicate_connection",
    );
  } finally {
    controller.abort();
    await running;
    t.mock.timers.reset();
    removeTempRepository(viewRoot);
  }
});

let pressureCounter = 0;
const pressure = async (fixture: FleetReplicationFixture, count = 1) => {
  for (let index = 0; index < count; index += 1) {
    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: `task_rs${String(++pressureCounter).padStart(6, "0")}00000000000000000000`,
      title: "resident pressure",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
  }
};

test(
  "a deterministic handshake rejection is recorded and does not reconnect in a tight loop",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
      if (frame.type === "replica.start")
        send({
          type: "replica.reject",
          code: "edge_upgrade_required",
          message: `Edge must upgrade to center build 86d1398 before applying task event shape ${TASK_EVENT_SHAPE_COMPAT_VERSION}.`,
          centerBuildCommit: "86d1398",
          taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
        });
    });
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-deterministic-failure-"));
    t.after(() => removeTempRepository(viewRoot));
    const stream = startStream(t, fixture, viewRoot, fake.port);
    await waitForState(() => stream.failures.length === 1, "the first deterministic rejection", 10_000);
    await new Promise<void>((resolve) => setTimeout(resolve, 750));
    assert.equal(fake.counts()["replica.start"], 1, "the permanent failure waits five minutes before retrying");
    assert.equal(
      readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")).syncFailure?.code,
      "edge_upgrade_required",
    );
    await stream.stop();
  },
);

test("a service-account edge token completes replication without a human session", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  await seedCenterData(fixture, seededTask);
  await fixture.openCenter();
  const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-machine-auth-"));
  t.after(() => removeTempRepository(viewRoot));
  const stream = startStream(t, fixture, viewRoot, fixture.centerPort(), 64 * 1024 * 1024, "edge-one", () =>
    fixture.machineAccessToken("edge-one"),
  );
  const machineReady = await waitForFleetReplicaReady({ viewRoot, repoId: replicationRepoId, nodeId: "edge-one" });
  assert.equal(
    machineReady,
    true,
    `the machine token admits the initial base backup and durable ACK: ${JSON.stringify(
      readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")),
    )}`,
  );
  const generation = readReplicaGeneration(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"));
  assert.equal(generation?.metadata.readerProfile?.personId, "person-owner");
  assert.equal(stream.failures.length, 0);
  await stream.stop();

  const humanPeer = await rawPeer(fixture.track, fixture.centerPort(), fixture.cert, "edge-one", "secret-edge-one"),
    assignment = await humanPeer.request({
      schema: "fleet.repo.metadata.get/v1",
      messageId: "machine-negative-control-assignment",
      repoId: replicationRepoId,
    });
  humanPeer.close();
  assert.equal(assignment.schema, "fleet.repo.metadata.result/v1");
  if (assignment.schema !== "fleet.repo.metadata.result/v1") return;
  const peer = await rawPeer(fixture.track, fixture.centerPort(), fixture.cert, "edge-one", "secret-edge-one", {
    accessToken: await fixture.machineAccessToken("edge-one"),
  });
  const requireHuman = async (frame: Parameters<typeof peer.request>[0], message: string) => {
      const result = await peer.request(frame);
      assert.equal(result.schema, "fleet.error/v1", message);
      if (result.schema === "fleet.error/v1") assert.equal(result.code, "human_confirmation_required", message);
    },
    eventsBefore = fixture.eventCount();
  await requireHuman(
    {
      schema: "fleet.repo.metadata.get/v1",
      messageId: "machine-metadata",
      repoId: replicationRepoId,
    },
    "machine identity cannot read ordinary repository metadata",
  );
  await requireHuman(
    { schema: "fleet.receipt.get/v1", messageId: "machine-receipt", repoId: replicationRepoId, opId: "unknown" },
    "machine identity cannot read command receipts",
  );
  await requireHuman(
    {
      schema: "fleet.upload.begin/v1",
      messageId: "machine-upload",
      repoId: replicationRepoId,
      opId: "machine-upload-op",
      content: { sha256: "a".repeat(64), size: 1, mediaType: "application/octet-stream" },
    },
    "machine identity cannot upload content",
  );
  await requireHuman(
    {
      schema: "fleet.task.command/v1",
      messageId: "machine-consent",
      writerEpoch: assignment.writerEpoch,
      opId: "machine-consent-op",
      repoId: replicationRepoId,
      taskId: seededTask.taskId,
      action: {
        kind: "task-review-consent",
        taskId: seededTask.taskId,
        executionId: "exe_machine",
        reviewId: "review_machine",
      },
      docChanges: null,
      mirrorBaseCut: null,
    },
    "machine identity cannot give task review consent",
  );
  await requireHuman(
    {
      schema: "fleet.task.command/v1",
      messageId: "machine-task-write",
      writerEpoch: assignment.writerEpoch,
      opId: "machine-task-write-op",
      repoId: replicationRepoId,
      taskId: null,
      action: {
        kind: "task-create",
        taskId: "machine-task-write",
        title: "machine write must be rejected",
      },
      docChanges: null,
      mirrorBaseCut: null,
    },
    "machine identity cannot issue an ordinary task write",
  );
  assert.equal(fixture.eventCount(), eventsBefore, "machine task consent writes no canonical event");
  await requireHuman(
    {
      schema: "fleet.edge.link.create/v1",
      messageId: "machine-edge-link",
      repoId: replicationRepoId,
      repoIds: [replicationRepoId],
    },
    "machine identity cannot create human-authorized edge links",
  );
  peer.close();
});

test("an interactive device token still completes human-authorized replication", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  await seedCenterData(fixture, seededTask);
  await fixture.openCenter();
  const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-human-auth-"));
  t.after(() => removeTempRepository(viewRoot));
  const stream = startStream(t, fixture, viewRoot, fixture.centerPort(), 64 * 1024 * 1024, "edge-one", () =>
    fixture.owners.readAccessToken("edge-one")(),
  );
  assert.equal(await waitForFleetReplicaReady({ viewRoot, repoId: replicationRepoId, nodeId: "edge-one" }), true);
  const generation = readReplicaGeneration(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"));
  assert.equal(generation?.metadata.readerProfile?.personId, "person-owner");
  assert.equal(stream.failures.length, 0);
  await stream.stop();
});

test("an expired machine token is rejected by replica admission", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t),
    center = await fixture.openCenter(),
    viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-expired-machine-")),
    token = await fixture.machineAccessToken("edge-one");
  fixture.expireMachineTokens();
  t.after(() => removeTempRepository(viewRoot));
  const stream = startStream(t, fixture, viewRoot, center.port, 64 * 1024 * 1024, "edge-one", () => token);
  await waitForState(() => stream.failures.length > 0, "the center rejects the expired machine token", 10_000);
  assert.equal(
    center.status().nodeSessions.find((row) => row.nodeId === "edge-one")?.lastFailure?.code,
    "human_confirmation_required",
  );
  assert.equal(readReplicaGeneration(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")), null);
  await stream.stop();
});

test("a rejected replica identity is retained as the node's last failure without exposing its token", async (t) => {
  const fixture = await fleetReplicationFixture(t),
    center = await fixture.openCenter(),
    viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-wrong-machine-"));
  t.after(() => removeTempRepository(viewRoot));
  const stream = startStream(t, fixture, viewRoot, center.port, 64 * 1024 * 1024, "edge-one", () =>
    fixture.machineAccessToken("edge-two"),
  );
  await waitForState(() => stream.failures.length > 0, "the center to reject a token for another node", 10_000);
  const session = center.status().nodeSessions.find((row) => row.nodeId === "edge-one");
  assert.equal(session?.lastFailure?.code, "fleet_replica_credential_rejected");
  assert.match(session?.lastFailure?.message ?? "", /Fleet replica credential was rejected/u);
  assert.doesNotMatch(session?.lastFailure?.message ?? "", /service-token-edge-two/u);
  await stream.stop();
});

test("a machine token fails the human-only replica admission control", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t, { replicaAdmission: false }),
    center = await fixture.openCenter(),
    viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-human-only-control-"));
  t.after(() => removeTempRepository(viewRoot));
  const stream = startStream(t, fixture, viewRoot, center.port, 64 * 1024 * 1024, "edge-one", () =>
    fixture.machineAccessToken("edge-one"),
  );
  await waitForState(
    () => stream.failures.length > 0,
    "the human-only admission path to reject the machine token",
    10_000,
  );
  assert.equal(
    center.status().nodeSessions.find((row) => row.nodeId === "edge-one")?.lastFailure?.code,
    "human_confirmation_required",
  );
  await stream.stop();
});

test("two edges starting together share one first base backup", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  await fixture.openCenter();
  const viewRoots = ["edge-one", "edge-two"].map((nodeId) =>
      mkdtempSync(path.join(tmpdir(), `ha-replica-${nodeId}-shared-backup-`)),
    ),
    started: unknown[] = [],
    onStart = (message: unknown) => started.push(message);
  fleetBaseBackupTrace.start.subscribe(onStart);
  t.after(() => fleetBaseBackupTrace.start.unsubscribe(onStart));
  t.after(() => viewRoots.forEach((viewRoot) => removeTempRepository(viewRoot)));
  const streams = [
    startStream(t, fixture, viewRoots[0]!, fixture.centerPort(), 64 * 1024 * 1024, "edge-one", () =>
      fixture.machineAccessToken("edge-one"),
    ),
    startStream(t, fixture, viewRoots[1]!, fixture.centerPort(), 64 * 1024 * 1024, "edge-two", () =>
      fixture.machineAccessToken("edge-two"),
    ),
  ];
  assert.deepEqual(
    await Promise.all(
      ["edge-one", "edge-two"].map((nodeId, index) =>
        waitForFleetReplicaReady({ viewRoot: viewRoots[index]!, repoId: replicationRepoId, nodeId }),
      ),
    ),
    [true, true],
  );
  assert.equal(started.length, 1, "a repository has one archive build shared by all first-time replicas");
  await Promise.all(streams.map((stream) => stream.stop()));
});
test("a legacy base-backup frame ends only its TLS replication session", { timeout: 30_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t),
    legacyMetadata = {
      schema: "fleet-basebackup/v2",
      readerProfile: null,
      repoId: replicationRepoId,
      position: { history: "history-a", sequence: 0, revision: 0 },
      ledgerGeneration: 1,
      projectionSchema: 1,
    };
  const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
    if (frame.type === "replica.start")
      send({
        type: "replica.backup",
        metadata: legacyMetadata as never,
        size: 0,
        sha256: "0".repeat(64),
      });
  });
  const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-legacy-backup-"));
  t.after(() => removeTempRepository(viewRoot));

  await assert.rejects(
    runFleetReplicaStream({
      hostname: "127.0.0.1",
      port: fake.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: "edge-one",
      credential: "secret-edge-one",
      repoId: replicationRepoId,
      viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "center_upgrade_required");
      assert.match(String(error), /fleet-basebackup\/v2/u);
      assert.match(String(error), /"type":"replica.backup"/u);
      assert.match(String(error), /"metadataSchema":"fleet-basebackup\/v2"/u);
      assert.match(String(error), new RegExp(`"remotePort":${fake.port}`, "u"));
      return true;
    },
  );
  assert.equal(fake.counts()["replica.start"], 1, "the session reached replication before the bad frame");
  await waitForState(() => fake.counts()["replica.failure"] === 1, "the decoder failure report reached the center");
  const reported = fake.received.find((frame) => frame.type === "replica.failure")!;
  assert.equal(reported.type, "replica.failure");
  if (reported.type === "replica.failure") {
    assert.equal(reported.code, "center_upgrade_required");
    assert.match(reported.message, /peer=.*edge-one/u);
    assert.match(reported.message, /frame=.*fleet-basebackup\/v2/u);
  }
});
test(
  "an unrecognized replication frame ends only its TLS session and records its source",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
      if (frame.type === "replica.start")
        send({
          type: "replica.invalid",
          payload: "do-not-log-this-content",
        } as never);
    });
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-invalid-frame-")),
      controller = new AbortController(),
      failed = Promise.withResolvers<unknown>();
    t.after(() => removeTempRepository(viewRoot));
    const running = runFleetReplicaSync({
      hostname: "127.0.0.1",
      port: fake.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: "edge-one",
      credential: "secret-edge-one",
      repoId: replicationRepoId,
      viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      signal: controller.signal,
      onFailure: (error) => failed.resolve(error),
    });
    try {
      const error = await failed.promise;
      controller.abort();
      assert.ok(error instanceof Error);
      assert.match(error.message, /invalid replication frame/u);
      assert.match(error.message, /"type":"replica.invalid"/u);
      assert.match(error.message, /"remoteAddress":"127\.0\.0\.1"/u);
      assert.match(error.message, new RegExp(`"remotePort":${fake.port}`, "u"));
      assert.match(error.message, /"servername":"localhost"/u);
      assert.match(error.message, new RegExp(`"repoId":"${replicationRepoId}"`, "u"));
      assert.doesNotMatch(error.message, /do-not-log-this-content|secret-edge-one/u);
      assert.equal(
        readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")).syncFailure?.message,
        error.message,
        "the persisted health and lifecycle callback receive the same attributable failure",
      );
      await fake.waitSocketCount(0);
      assert.equal(fake.counts()["replica.start"], 1, "the invalid frame ended its authenticated session");
      const reported = fake.received.find((frame) => frame.type === "replica.failure");
      assert.equal(reported?.type, "replica.failure");
      if (reported?.type === "replica.failure") {
        assert.equal(reported.code, "invalid_frame");
        assert.doesNotMatch(reported.message, /do-not-log-this-content|secret-edge-one/u);
      }
    } finally {
      controller.abort();
      await running;
    }
  },
);

const readOne = <T>(file: string, sql: string, params: readonly (string | number)[] = []): T => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return db.prepare(sql).get(...params) as T;
  } finally {
    db.close();
  }
};
const centerSequence = (fixture: FleetReplicationFixture): number =>
  readOne<{ sequence: number }>(fixture.ledgerPath, "SELECT sequence FROM replication_state").sequence;
const centerLogFloor = (fixture: FleetReplicationFixture): number =>
  readOne<{ floor: number }>(fixture.ledgerPath, "SELECT MIN(sequence) AS floor FROM replication_log").floor;
const slotFence = (fixture: FleetReplicationFixture): number =>
  readOne<{ fence: number }>(
    path.join(fixture.stateRoot, "replication-slots.sqlite"),
    "SELECT fence FROM replication_slot WHERE repo=? AND node=?",
    [replicationRepoId, "edge-one"],
  ).fence;

/** Starts the production resident stream for edge-one, optionally through a cuttable TCP relay. */
function startStream(
  t: TestContext,
  fixture: FleetReplicationFixture,
  viewRoot: string,
  port: number,
  diskQuotaBytes = 64 * 1024 * 1024,
  nodeId = "edge-one",
  accessToken: string | (() => Promise<string>) = `device-token-${nodeId}`,
) {
  const controller = new AbortController(),
    failures: unknown[] = [],
    // What `ha doctor` on the edge read when each failure was reported.
    healthAtFailure: ReturnType<typeof readReplicaHealth>[] = [];
  const running = runFleetReplicaSync({
    hostname: "127.0.0.1",
    port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId,
    credential: `secret-${nodeId}`,
    readAccessToken: async () => (typeof accessToken === "string" ? accessToken : accessToken()),
    repoId: replicationRepoId,
    viewRoot,
    diskQuotaBytes,
    signal: controller.signal,
    onFailure: (error) => {
      failures.push(error);
      healthAtFailure.push(readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", nodeId)));
    },
  });
  const stop = async () => {
    controller.abort();
    await running;
  };
  t.after(stop);
  return { stop, failures, healthAtFailure };
}

test(
  "edge sync reports an initial replica quota failure instead of waiting across retries",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-under-quota-")),
      workspaceRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-under-quota-workspace-"));
    t.after(() => removeTempRepository(viewRoot));
    t.after(() => removeTempRepository(workspaceRoot));
    const stream = startStream(t, fixture, viewRoot, fixture.centerPort(), 1);
    await assert.rejects(
      syncFleetEdgeMirror(
        {
          userRoot: path.join(viewRoot, "_user"),
          payload: {
            host: "127.0.0.1",
            port: fixture.centerPort(),
            caPath: fixture.certFile,
            servername: "localhost",
            nodeId: "edge-one",
            credential: "secret-edge-one",
            repoId: replicationRepoId,
            viewRoot,
            quotaBytes: 1,
            workspaceRoot,
          },
        },
        async () => "device-token-edge-one",
      ),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "replica_quota_exceeded");
        assert.match(String(error), /base backup exceeds disk quota/u);
        return true;
      },
    );
    assert.ok(stream.failures.length > 0, "the resident stream recorded the initial failure");
  },
);

/**
 * A TCP relay in front of the center. The test can cut live connections, refuse new ones, hold the
 * center's bytes back from the edge, and observe a relayed connection closing.
 */
async function relay(t: TestContext, target: number) {
  const live = new Set<Socket>(),
    upstreams = new Set<Socket>(),
    upstreamCloses: Promise<void>[] = [],
    held: [Socket, Buffer][] = [],
    closes: (() => void)[] = [];
  let refusing = false,
    holding = false;
  const server = createServer((client) => {
    if (refusing) {
      client.destroy();
      return;
    }
    const upstream = connect(target, "127.0.0.1");
    live.add(client).add(upstream);
    upstreams.add(upstream);
    upstreamCloses.push(new Promise<void>((resolve) => upstream.once("close", resolve)));
    let dropped = false,
      dropSilent = false;
    const drop = () => {
      client.destroy();
      live.delete(client);
      if (!dropSilent) {
        upstream.destroy();
        live.delete(upstream);
      }
      if (dropped) return;
      dropped = true;
      for (const notify of closes.splice(0)) notify();
    };
    client.on("error", drop).on("close", drop);
    upstream
      .on("error", () => client.destroy())
      .on("close", () => {
        live.delete(upstream);
        upstreams.delete(upstream);
        client.destroy();
        if (!dropped) {
          dropped = true;
          for (const notify of closes.splice(0)) notify();
        }
      });
    client.on("data", (chunk: Buffer) => {
      if (!dropSilent && !upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (dropSilent) return;
      if (holding) held.push([client, chunk]);
      else if (!client.destroyed) client.write(chunk);
    });
    (client as Socket & { __dropSilent?: () => void }).__dropSilent = () => {
      dropSilent = true;
      live.delete(upstream);
      client.destroy();
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of live) socket.destroy();
    for (const upstream of upstreams) upstream.destroy();
    server.close();
  });
  return {
    port: (server.address() as { port: number }).port,
    cut: () => {
      for (const socket of live) socket.destroy();
    },
    dropEdgeWithoutFin: () => {
      for (const socket of [...live]) {
        const fn = (socket as Socket & { __dropSilent?: () => void }).__dropSilent;
        if (fn) fn();
      }
    },
    waitAllUpstreamsClosed: () => Promise.all(upstreamCloses),
    refuse: (value: boolean) => {
      refusing = value;
    },
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      for (const [client, chunk] of held.splice(0)) if (!client.destroyed) client.write(chunk);
    },
    nextClose: () => new Promise<void>((resolve) => closes.push(resolve)),
  };
}

test(
  "one resident stream serves every commit, survives edge commands and a cut, and resumes from its ACK",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-resident-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
      mirrorSequence = () => readReplicaGeneration(viewDir)?.metadata.position.sequence ?? -1,
      converged = (label: string) =>
        waitForState(() => mirrorSequence() === centerSequence(fixture), `edge-one ${label}`, 60_000);
    const link = await relay(t, fixture.centerPort());
    const stream = startStream(t, fixture, viewRoot, link.port);
    await converged("initial convergence");
    const firstGeneration = readReplicaGeneration(viewDir)!.id;
    // A command session the node holds open must survive the node's replication start and stream.
    const command = await rawPeer(fixture.track, fixture.centerPort(), fixture.cert, "edge-one", "secret-edge-one");
    for (let round = 0; round < 3; round += 1) {
      await pressure(fixture);
      // Write-then-read: the center answers with its replication head; the stream must reach it.
      const written = await fixture.edgeTaskCommand("edge-one", {
        kind: "task-create",
        taskId: `task_wr${String(round).padStart(6, "0")}00000000000000000000`,
        title: "write then read",
      });
      assert.equal(written.schema, "fleet.task.result/v1", JSON.stringify(written));
      const sequence = (written as { replicationSequence: number | null }).replicationSequence;
      assert.equal(typeof sequence, "number", "the center returns the commit sequence of the write");
      await waitForFleetReplicaSequence(
        { viewRoot, repoId: replicationRepoId, nodeId: "edge-one" },
        sequence!,
        AbortSignal.timeout(60_000),
      );
      assert.ok(mirrorSequence() >= sequence!, "the local applied position reached the write");
    }
    await converged("convergence across rounds");
    assert.equal(slotFence(fixture), 1, "every round rode the first replication session");
    // dec_AAEC26DBB6F23BDF80876ABB2C CH2: the edge retains a bounded replication_log window
    // (up to DEFAULT_REPLICA_LOG_WINDOW_COMMITS commits) ending at its applied position rather than
    // truncating to a single anchor row, so planned Switchover supports zero-basebackup resume.
    const edgeLog = readOne<{ rows: number; floor: number; head: number }>(
      readReplicaGeneration(viewDir)!.ledgerPath,
      "SELECT COUNT(*) AS rows, MIN(sequence) AS floor, MAX(sequence) AS head FROM replication_log",
    );
    assert.equal(edgeLog.head, mirrorSequence(), "the edge log ends at its applied anchor");
    assert.ok(
      edgeLog.rows >= 1 && edgeLog.rows <= DEFAULT_REPLICA_LOG_WINDOW_COMMITS + 1,
      `the edge log stays within the bounded window (rows=${edgeLog.rows})`,
    );
    assert.ok(
      edgeLog.floor >= Math.max(0, mirrorSequence() - DEFAULT_REPLICA_LOG_WINDOW_COMMITS),
      `the edge log floor stays within the bounded window (floor=${edgeLog.floor}, head=${mirrorSequence()})`,
    );
    assert.equal(edgeLog.head - edgeLog.floor + 1, edgeLog.rows, "the retained edge log window is contiguous");
    // The center pruned its log on the writer down to the slowest slot (only edge-one here).
    await waitForState(
      () => centerLogFloor(fixture) === centerSequence(fixture),
      "the replication log to be pruned to the slot ACK",
    );
    // A failed connection reconnects with backoff and resumes from the last ACK: no new package.
    link.cut();
    await pressure(fixture, 2);
    await converged("convergence after reconnect");
    assert.equal(slotFence(fixture), 2, "exactly one reconnect after the cut");
    assert.equal(readReplicaGeneration(viewDir)!.id, firstGeneration, "resumed in place, no base backup");
    assert.ok(stream.failures.length >= 1, "the cut surfaced as one stream failure");
    assert.ok(
      stream.healthAtFailure.every((health) => health.syncFailure !== null),
      "edge doctor sees each stream failure",
    );
    assert.equal(
      readReplicaHealth(viewDir).syncFailure,
      null,
      "the failure clears once the reconnected stream applies",
    );
    // The reconnect's replication start displaced no command session of the node.
    const metadata = await Promise.race([
      command.request({ schema: "fleet.repo.metadata.get/v1", messageId: "still-open", repoId: replicationRepoId }),
      command.closed.then(() => ({ schema: "closed" })),
    ]);
    assert.equal(metadata.schema, "fleet.repo.metadata.result/v1", "the command session was never cut");
    // A converged edge names the center's own ledger cut, so the mirrorBaseCut it sends with document
    // changes passes the protocol shape and the center's base check.
    if (metadata.schema !== "fleet.repo.metadata.result/v1") return;
    const view = locateFleetMirrorView(viewRoot, replicationRepoId, "edge-one")!;
    assert.deepEqual(
      { revision: view.revision, headDigest: view.headDigest },
      { revision: metadata.baseLedgerSha.revision, headDigest: metadata.baseLedgerSha.headDigest },
    );
  },
);

test(
  "a resync publishes a new generation; the old one is deleted once its last pinned read releases",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t, { retentionWindowCommits: 2 });
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-resident-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
      generationsDir = path.join(viewDir, "generations"),
      published = () => readdirSync(generationsDir).filter((name) => !name.endsWith(".staging"));
    const first = startStream(t, fixture, viewRoot, fixture.centerPort());
    await waitForState(
      () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
      "initial convergence",
      60_000,
    );
    await first.stop();
    const old = readReplicaGeneration(viewDir)!;
    // An edge read pins the generation it reads; the offline edge falls beyond the retention cap.
    const pin = replicaGenerationReaders(viewDir).acquire()!;
    assert.equal(pin.generation.id, old.id);
    await pressure(fixture, 4);
    // An install that crashed mid-way left an unpublished generation and a received archive.
    const crashedGeneration = path.join(generationsDir, "crashed.staging"),
      crashedArchive = path.join(viewDir, "staging", "crashed.tar.gz");
    mkdirSync(crashedGeneration, { recursive: true });
    writeFileSync(path.join(crashedGeneration, "backup.json"), "{}");
    mkdirSync(path.dirname(crashedArchive), { recursive: true });
    writeFileSync(crashedArchive, "partial");
    startStream(t, fixture, viewRoot, fixture.centerPort());
    await waitForState(
      () => !existsSync(crashedGeneration) && !existsSync(crashedArchive),
      "stream start to remove the crashed install's staging",
    );
    await waitForState(
      () => readReplicaGeneration(viewDir)?.id !== old.id,
      "the resync to publish a new generation",
      60_000,
    );
    await waitForState(
      () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
      "convergence after resync",
      60_000,
    );
    assert.equal(existsSync(old.rootDir), true, "a pinned generation outlives the publish");
    pin.release();
    await waitForState(() => !existsSync(old.rootDir), "the released old generation to be deleted");
    assert.deepEqual(published(), [readReplicaGeneration(viewDir)!.id], "only the current generation remains");
  },
);

test(
  "edge sync waits for the center head on the resident stream; waits fail with the stream's state",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-resident-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
      view = { viewRoot, repoId: replicationRepoId, nodeId: "edge-one" },
      mirrorSequence = () => readReplicaGeneration(viewDir)?.metadata.position.sequence ?? -1,
      converged = (label: string) =>
        waitForState(() => mirrorSequence() === centerSequence(fixture), `edge-one ${label}`, 60_000);
    const command = await relay(t, fixture.centerPort());
    const sync = () =>
      syncFleetEdgeMirror(
        {
          userRoot: path.join(viewRoot, "_user"),
          payload: {
            host: "127.0.0.1",
            port: command.port,
            caPath: fixture.certFile,
            servername: "localhost",
            nodeId: "edge-one",
            credential: "secret-edge-one",
            repoId: replicationRepoId,
            viewRoot,
            quotaBytes: 64 * 1024 * 1024,
            workspaceRoot: mkdtempSync(path.join(tmpdir(), "ha-resident-workspace-")),
          },
        },
        async () => "device-token-edge-one",
      );
    const streamDown = (pattern: RegExp) => (error: unknown) => {
      assert.equal((error as { code?: string }).code, "replica_stream_down", String(error));
      assert.match(String(error), pattern);
      return true;
    };
    const link = await relay(t, fixture.centerPort());
    assert.equal(await waitForFleetReplicaReady(view), false, "an edge without a resident stream stays unavailable");
    link.hold();
    const stream = startStream(t, fixture, viewRoot, link.port),
      initialReady = waitForFleetReplicaReady(view);
    link.release();
    assert.equal(await initialReady, true, "runtime readiness waits for the first durable replica ACK");
    await converged("initial convergence");
    const confirmation = new AbortController(),
      confirming = waitForFleetReplicaSequence(
        { ...view, requireStreamConfirmation: true },
        mirrorSequence(),
        confirmation.signal,
      );
    confirmation.abort(new Error("the new stream has yet to acknowledge this cut"));
    await assert.rejects(confirming, /the new stream has yet to acknowledge this cut/u);
    // The stream is held behind the center's head; sync asks the center for it and waits for it.
    link.hold();
    await pressure(fixture, 2);
    const head = centerSequence(fixture),
      metadataAnswered = command.nextClose(),
      synced = sync();
    await metadataAnswered;
    link.release();
    const receipt = (await synced) as { ok: boolean; knownHead: { headDigest: string } };
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.ok(
      Number(receipt.knownHead.headDigest.split(":").at(-1)) >= head,
      `sync reported ${receipt.knownHead.headDigest} before the center head ${head}`,
    );
    // A wait pending across a transient disconnect remains registered until the resident reconnects.
    link.hold();
    await pressure(fixture);
    const target = centerSequence(fixture),
      failuresBeforeCut = stream.failures.length,
      pending = waitForFleetReplicaSequence(view, target);
    link.refuse(true);
    link.cut();
    await waitForState(() => stream.failures.length > failuresBeforeCut, "resident stream to observe the disconnect");
    link.refuse(false);
    link.release();
    await pending;
    await converged("convergence after the outage");
    await waitForFleetReplicaSequence(view, target);
    // The caller's signal cancels a wait; stopping the stream fails the waits it would have served.
    const caller = new AbortController(),
      cancelled = waitForFleetReplicaSequence(view, target + 1000, caller.signal);
    caller.abort(new Error("caller gave up"));
    await assert.rejects(cancelled, /caller gave up/u);
    const timedOut = waitForFleetReplicaSequence(view, target + 1000, AbortSignal.timeout(20));
    await assert.rejects(timedOut, (error: unknown) => (error as { name?: string }).name === "TimeoutError");
    const orphan = waitForFleetReplicaSequence(view, target + 1000);
    await stream.stop();
    await assert.rejects(orphan, streamDown(/stopped/u));
    await assert.rejects(waitForFleetReplicaSequence(view, target + 1000), streamDown(/not running/u));
    // Without a resident stream for this view, sync fails at once instead of answering a stale mirror.
    await pressure(fixture);
    await assert.rejects(sync(), streamDown(/not running/u));
  },
);

test(
  "repository-read denial locks the replica and a re-grant resumes its WAL without base backup",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-denied-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
      mirrorSequence = () => readReplicaGeneration(viewDir)?.metadata.position.sequence ?? -1;
    const link = await relay(t, fixture.centerPort());
    const stream = startStream(t, fixture, viewRoot, link.port, 64 * 1024 * 1024, "edge-one", () =>
      fixture.machineAccessToken("edge-one"),
    );
    t.after(() => removeTempRepository(viewRoot));
    await waitForState(() => mirrorSequence() === centerSequence(fixture), "initial convergence", 60_000);
    const original = readReplicaGeneration(viewDir)!;
    let basebackupCount = 0;
    const onBackup = () => {
      basebackupCount += 1;
    };
    fleetBaseBackupTrace.start.subscribe(onBackup);
    t.after(() => fleetBaseBackupTrace.start.unsubscribe(onBackup));
    fixture.owners.keycloak.revoke("person-owner", replicationRepoId, ["repository-read"]);
    // An explicit edge sync the center denies withholds the delivered rows at once, before the stream
    // learns of the denial.
    await assert.rejects(
      syncFleetEdgeMirror(
        {
          userRoot: path.join(viewRoot, "_user"),
          payload: {
            host: "127.0.0.1",
            port: fixture.centerPort(),
            caPath: fixture.certFile,
            servername: "localhost",
            nodeId: "edge-one",
            credential: "secret-edge-one",
            repoId: replicationRepoId,
            viewRoot,
            quotaBytes: 64 * 1024 * 1024,
            workspaceRoot: path.join(viewRoot, "workspace"),
          },
        },
        async () => "device-token-edge-one",
      ),
      { code: "authorization_denied" },
    );
    assert.throws(() => readReplicaGeneration(viewDir), { code: "authorization_denied" });
    link.cut();
    await waitForState(
      () => stream.failures.some((error) => (error as { code?: unknown }).code === "authorization_denied"),
      "the denial to be reported",
      60_000,
    );
    assert.throws(() => readReplicaGeneration(viewDir), { code: "authorization_denied" });
    assert.deepEqual(readdirSync(path.join(viewDir, "generations")), [original.id]);
    assert.equal(readReplicaHealth(viewDir).syncFailure?.code, "authorization_denied");
    await pressure(fixture);
    assert.ok(centerSequence(fixture) > original.metadata.position.sequence);
    fixture.owners.keycloak.permit("person-owner", replicationRepoId, ["repository-read"]);
    await waitForState(
      () => !replicaQuarantinePresent(viewDir) && mirrorSequence() === centerSequence(fixture),
      "incremental re-admission after the grant",
      60_000,
    );
    const recovered = readReplicaGeneration(viewDir)!;
    assert.equal(recovered.id, original.id);
    assert.equal(recovered.metadata.position.history, original.metadata.position.history);
    assert.ok(recovered.metadata.position.revision > original.metadata.position.revision);
    assert.equal(basebackupCount, 0);
  },
);

test(
  "deterministic invalid frames stop after three sessions without durable progress",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
      if (frame.type === "replica.start") send({ type: "replica.invalid" } as never);
    });
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-retry-budget-"));
    t.after(() => removeTempRepository(viewRoot));
    const controller = new AbortController();
    let failures = 0;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await runFleetReplicaSync({
        hostname: "127.0.0.1",
        port: fake.port,
        ca: fixture.cert,
        servername: "localhost",
        nodeId: "edge-one",
        credential: "secret-edge-one",
        repoId: replicationRepoId,
        viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
        signal: controller.signal,
        onFailure: () => {
          failures++;
          queueMicrotask(() => t.mock.timers.tick(1_000_000));
        },
      });
      assert.equal(failures, 3);
      assert.equal(fake.counts()["replica.start"], 3);
      assert.equal(
        readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one")).syncFailure?.code,
        "invalid_frame",
      );
    } finally {
      controller.abort();
      t.mock.timers.reset();
    }
  },
);

test(
  "Switchover Slice 2 (Mode 1): 3-node A->B CA & SPKI zero-basebackup auto-repoint with independent stable loginUrl + unanchored/untrusted/stale-epoch refusals",
  { timeout: process.platform === "win32" ? 300_000 : 120_000 },
  runSwitchoverSlice2Mode1E2e,
);

test(
  "resident stream with persistent daemonInstanceId evicts half-open socket on reconnect without hitting duplicate rejection",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-resident-halfopen-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
      mirrorSequence = () => readReplicaGeneration(viewDir)?.metadata.position.sequence ?? -1;
    t.after(() => removeTempRepository(viewRoot));

    const link = await relay(t, center.port);
    const stream = startStream(t, fixture, viewRoot, link.port);
    await waitForState(() => mirrorSequence() === centerSequence(fixture), "initial convergence", 60_000);
    await waitForState(
      () => center.status().replicas.find((r) => r.nodeId === "edge-one")?.activity?.phase === "waiting_for_commit",
      "center sender to settle in waiting_for_commit",
    );

    // Cut only the edge side without FIN so the center keeps the old TCP socket open and silent.
    link.dropEdgeWithoutFin();
    await waitForState(() => slotFence(fixture) === 2, "resident stream to reconnect and claim fence 2", 60_000);
    assert.equal(
      stream.failures.some((error) => (error as { code?: unknown }).code === "replica_duplicate_connection"),
      false,
      `same-instance half-open reconnect must never hit replica_duplicate_connection: ${JSON.stringify(stream.failures.map(String))}`,
    );

    await pressure(fixture, 2);
    await waitForState(() => mirrorSequence() === centerSequence(fixture), "post-takeover convergence", 60_000);
    assert.equal(readReplicaHealth(viewDir).syncFailure, null);
    await stream.stop();
    await link.waitAllUpstreamsClosed();
  },
);
