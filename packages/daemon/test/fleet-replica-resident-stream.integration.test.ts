// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 B1/B2/S2: handshake, admission, shared basebackup, invalid frames, and quota checks.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { fleetBaseBackupTrace } from "@harness-anything/storage";
import { syncFleetEdgeMirror } from "../src/daemon-host/fleet-center-admission.ts";
import { runFleetReplicaSync, waitForFleetReplicaReady } from "../src/daemon-host/fleet/replica-sync.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  replicationRepoId,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";
import { seededTask, startStream } from "./fleet-replica-resident-stream.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("fake-center resident stream protocol rejections share one fixture", { timeout: 120_000 }, async (suite) => {
  const fixture = await fleetReplicationFixture(suite);

  await suite.test(
    "duplicate connection rejection records its cause and avoids ordinary reconnect backoff",
    async (t) => {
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
        assert.equal(
          fake.counts()["replica.start"],
          1,
          "duplicate ownership is not retried on ordinary network backoff",
        );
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
    },
  );

  await suite.test(
    "a deterministic handshake rejection is recorded and does not reconnect in a tight loop",
    { timeout: 30_000 },
    async (t) => {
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

  await suite.test(
    "a legacy base-backup frame ends only its TLS replication session",
    { timeout: 30_000 },
    async (t) => {
      const legacyMetadata = {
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
    },
  );

  await suite.test(
    "an unrecognized replication frame ends only its TLS session and records its source",
    { timeout: 30_000 },
    async (t) => {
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
});

test("resident stream admission and quota checks share one live center", { timeout: 180_000 }, async (suite) => {
  const fixture = await fleetReplicationFixture(suite);
  await seedCenterData(fixture, seededTask);
  const center = await fixture.openCenter();

  await suite.test(
    "a service-account edge token completes replication without a human session",
    { timeout: 60_000 },
    async (t) => {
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
    },
  );

  await suite.test(
    "an interactive device token still completes human-authorized replication",
    { timeout: 60_000 },
    async (t) => {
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
    },
  );

  await suite.test(
    "a rejected replica identity is retained as the node's last failure without exposing its token",
    async (t) => {
      const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-wrong-machine-"));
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
    },
  );

  await suite.test(
    "edge sync reports an initial replica quota failure instead of waiting across retries",
    { timeout: 30_000 },
    async (t) => {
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
      await stream.stop();
    },
  );

  // Run last in the shared center suite because it expires machine tokens on the fixture Keycloak.
  await suite.test("an expired machine token is rejected by replica admission", { timeout: 60_000 }, async (t) => {
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-replica-expired-machine-")),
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
  const fixture = await fleetReplicationFixture(t, { replicationSnapshotWarmEnabled: false });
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
