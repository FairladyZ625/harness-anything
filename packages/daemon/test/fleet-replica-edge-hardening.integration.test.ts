// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 real-machine hardening of the resident edge stream (runFleetReplicaSync):
// edge-runtime confirmations never run inside the receiver's ACK path; an edge upgraded in place over
// the retired cut/pull layout starts a fresh replica instead of failing on the old pointer; content
// objects larger than the in-memory envelope bound stream to staging files and are digest-checked.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { edgeReplicaDoctor } from "../src/daemon-host/edge-replica-doctor.ts";
import { runFleetReplicaSync, waitForFleetReplicaSequence } from "../src/daemon-host/fleet/replica-sync.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { REPLICATION_CHUNK_BYTES, type ReplicationFrame } from "../src/fleet-sync/fleet/protocol.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import {
  fleetReplicationFixture,
  replicationRepoId,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";
import {
  centerSequence,
  pressure,
  seededTask,
  startHardeningStream,
  viewKey,
} from "./fleet-replica-edge-hardening.fixture.ts";
import * as fleetReplicaResidentStreamCases from "./fleet-replica-resident-stream.cases.ts";
import * as fleetWalDisruptionRecoveryCases from "./fleet-wal-disruption-recovery.cases.ts";

test(
  "resident edge hardening confirmation and lifecycle guards share one center",
  { timeout: 240_000 },
  async (suite) => {
    const fixture = await fleetReplicationFixture(suite);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();

    await suite.test(
      "a confirmation that waits for a later replicated commit does not stall the stream that applies it",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-"));
        t.after(() => removeTempRepository(viewRoot));
        let calls = 0,
          waitedForLaterCommit = false;
        // The squad reconcile shape: a confirmation writes at the center, then waits for the edge to apply
        // that write (write-then-read). Awaiting it inside the ACK path deadlocks the receiver.
        const stream = startHardeningStream(t, fixture, viewRoot, {
          onConfirmed: async () => {
            if (calls++ > 0) return;
            await pressure(fixture);
            await waitForFleetReplicaSequence(viewKey(viewRoot), centerSequence(fixture), AbortSignal.timeout(20_000));
            waitedForLaterCommit = true;
          },
        });
        await waitForState(() => waitedForLaterCommit, "the confirmation's write-then-read to complete", 60_000);
        assert.deepEqual(stream.failures, [], "the stream never failed while the confirmation waited");
      },
    );

    await suite.test(
      "stop joins the active confirmation and drops queued confirmations",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-stop-")),
          entered = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        let calls = 0,
          confirmed = false,
          stopped = false;
        const stream = startHardeningStream(t, fixture, viewRoot, {
          onConfirmed: async () => {
            calls += 1;
            entered.resolve();
            await release.promise;
            confirmed = true;
          },
        });
        try {
          await entered.promise;
          await pressure(fixture);
          await waitForFleetReplicaSequence(viewKey(viewRoot), centerSequence(fixture), AbortSignal.timeout(20_000));
          const disconnected = assert.rejects(
            waitForFleetReplicaSequence(viewKey(viewRoot), centerSequence(fixture) + 1),
            {
              code: "replica_stream_down",
            },
          );
          const stopping = stream.stop().then(() => {
            stopped = true;
          });
          await disconnected;
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(stopped, false, "the stream owner returned while its confirmation was still active");
          release.resolve();
          await stopping;
          assert.equal(confirmed, true);
          assert.equal(calls, 1, "an aborted stream never starts its queued confirmation");
        } finally {
          release.resolve();
          await stream.stop();
          removeTempRepository(viewRoot);
        }
      },
    );

    await suite.test(
      "daemon shutdown cancels pending confirmation work without reporting a close failure",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-shutdown-confirm-")),
          streamController = new AbortController(),
          shutdownController = new AbortController(),
          entered = Promise.withResolvers<void>();
        t.after(() => removeTempRepository(viewRoot));
        const running = runFleetReplicaSync({
          hostname: "127.0.0.1",
          port: fixture.centerPort(),
          ca: fixture.cert,
          servername: "localhost",
          nodeId: "edge-one",
          credential: "secret-edge-one",
          readAccessToken: async () => "device-token-edge-one",
          repoId: replicationRepoId,
          viewRoot,
          diskQuotaBytes: 64 * 1024 * 1024,
          signal: streamController.signal,
          shutdownSignal: shutdownController.signal,
          confirmTimeoutMs: 60_000,
          onConfirmed: async () => {
            entered.resolve();
            await new Promise<never>((_resolve, reject) =>
              shutdownController.signal.addEventListener("abort", () => reject(new Error("daemon closed")), {
                once: true,
              }),
            );
          },
          onConfirmedFailure: (error) => {
            throw error;
          },
        });
        t.after(async () => {
          shutdownController.abort(new Error("daemon closed"));
          streamController.abort();
          await running;
        });
        await entered.promise;
        shutdownController.abort(new Error("daemon closed"));
        streamController.abort();
        await running;
      },
    );

    await suite.test(
      "stop releases a confirmation waiting for a future replica sequence before joining it",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-stop-waiter-")),
          entered = Promise.withResolvers<void>(),
          failures: unknown[] = [];
        const stream = startHardeningStream(t, fixture, viewRoot, {
          onConfirmed: async () => {
            const pending = waitForFleetReplicaSequence(viewKey(viewRoot), centerSequence(fixture) + 1);
            entered.resolve();
            await pending;
          },
          onConfirmedFailure: (error) => failures.push(error),
        });
        try {
          await entered.promise;
          await stream.stop();
          assert.equal(failures.length, 1);
          assert.equal((failures[0] as { code?: string }).code, "replica_stream_down");
          assert.deepEqual(stream.failures, [], "shutdown does not report a reconnect failure");
        } finally {
          await stream.stop();
          removeTempRepository(viewRoot);
        }
      },
    );

    await suite.test(
      "a failing confirmation is reported and never fails the replication stream",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
          viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
          confirmFailures: unknown[] = [],
          confirmedPaths: (readonly string[] | undefined)[] = [];
        t.after(() => removeTempRepository(viewRoot));
        const stream = startHardeningStream(t, fixture, viewRoot, {
          onConfirmed: (changedPaths) => {
            confirmedPaths.push(changedPaths);
            throw new Error("center rejected the reconcile");
          },
          onConfirmedFailure: (error) => confirmFailures.push(error),
        });
        await waitForState(
          () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
          "initial convergence",
          60_000,
        );
        // The receiver can reach the center position while confirmation is still retrying.
        await waitForState(() => confirmFailures.length >= 1, "confirmation reports its failure after retries", 60_000);
        await pressure(fixture, 3);
        await waitForState(
          () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
          "convergence across failing confirmations",
          60_000,
        );
        assert.deepEqual(stream.failures, [], "confirmation failures are not stream failures");
        assert.deepEqual(
          confirmedPaths.filter((paths) => paths !== undefined),
          [],
          "a failed confirmation loses its path list, so every retry compares the whole cut",
        );
      },
    );

    await suite.test(
      "a stream confirms the whole cut first, then only the paths later commits changed",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
          viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
          confirmedPaths: (readonly string[] | undefined)[] = [];
        t.after(() => removeTempRepository(viewRoot));
        startHardeningStream(t, fixture, viewRoot, {
          onConfirmed: (changedPaths) => {
            confirmedPaths.push(changedPaths);
          },
        });
        await waitForState(
          () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
          "initial convergence",
          60_000,
        );
        await waitForState(() => confirmedPaths.length > 0, "the first confirmation", 60_000);
        assert.equal(confirmedPaths[0], undefined, "a new process and a base backup materialize the whole cut");
        const before = confirmedPaths.length;
        await pressure(fixture, 3);
        await waitForState(
          () => confirmedPaths.slice(before).some((paths) => (paths?.length ?? 0) > 0),
          "a confirmation naming the changed paths",
          60_000,
        );
        assert.ok(
          confirmedPaths.slice(before).every((paths) => paths !== undefined),
          "streamed commits carry their changed paths",
        );
      },
    );

    await suite.test(
      "an edge upgraded over the retired cut/pull layout discards it and installs a generation",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
          repoDir = path.join(viewRoot, "repos", replicationRepoId),
          viewDir = path.join(repoDir, "views", "edge-one");
        t.after(() => removeTempRepository(viewRoot));
        // The retired replica used viewId = nodeId, so its pointer sits exactly where a generation pointer goes.
        mkdirSync(path.join(viewDir, "cuts", "7-g1"), { recursive: true });
        writeFileSync(path.join(viewDir, "cuts", "7-g1", "manifest.json"), "{}");
        mkdirSync(path.join(viewDir, ".staging", "transfer"), { recursive: true });
        writeFileSync(path.join(viewDir, "read-model.sqlite"), "");
        mkdirSync(path.join(repoDir, "cas", "sha256", "ab"), { recursive: true });
        writeFileSync(path.join(repoDir, "manifests.sqlite"), "");
        writeFileSync(
          path.join(viewDir, "current.json"),
          JSON.stringify({
            cut: { revision: 7, headDigest: `sha256:${"0".repeat(64)}` },
            schemaGeneration: 1,
            manifestDigest: `sha256:${"1".repeat(64)}`,
            readerProfile: { personId: "edge-operator", nodeId: "edge-one" },
            authorizationShapeDigest: `sha256:${"2".repeat(64)}`,
          }),
        );
        assert.equal(readReplicaGeneration(viewDir), null, "the retired pointer names no generation");
        const stream = startHardeningStream(t, fixture, viewRoot);
        await waitForState(
          () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
          "a fresh generation over the retired layout",
          60_000,
        );
        for (const retired of [
          path.join(viewDir, "cuts"),
          path.join(viewDir, ".staging"),
          path.join(viewDir, "read-model.sqlite"),
          path.join(repoDir, "cas"),
          path.join(repoDir, "manifests.sqlite"),
        ])
          assert.equal(existsSync(retired), false, `${retired} was discarded`);
        assert.deepEqual(stream.failures, []);
      },
    );

    await suite.test("an idle connected edge costs the center no busy event loop", { timeout: 120_000 }, async (t) => {
      const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
        viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one");
      t.after(() => removeTempRepository(viewRoot));
      startHardeningStream(t, fixture, viewRoot);
      await waitForState(
        () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
        "initial convergence",
        60_000,
      );
      // The center's sender and the edge's receiver both live in this process; idle, they must sleep.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const before = process.cpuUsage();
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const used = process.cpuUsage(before),
        cpuMs = (used.user + used.system) / 1000;
      assertPerformanceBudget(cpuMs, 600, `idle replication used ${cpuMs.toFixed(0)} ms CPU in 2 s`);
    });

    await suite.test(
      "the center reports each slot's ACK against the head and the edge doctor ages its stream",
      { timeout: 120_000 },
      async (t) => {
        const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
          viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one");
        t.after(() => removeTempRepository(viewRoot));
        const stream = startHardeningStream(t, fixture, viewRoot);
        await waitForState(
          () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
          "initial convergence",
          60_000,
        );
        await waitForState(
          () =>
            center
              .status()
              .replicas.some((row) => row.nodeId === "edge-one" && row.connected === true && row.lagCommits === 0),
          "the slot ACK to reach the head",
        );
        const row = center.status().replicas.find((replica) => replica.nodeId === "edge-one")!;
        assert.equal(row.repoId, replicationRepoId);
        assert.equal(row.connected, true);
        assert.equal(row.delivery, "current");
        assert.equal(row.ackSequence, centerSequence(fixture));
        assert.equal(row.centerSequence, centerSequence(fixture));
        assert.equal(typeof row.ackedAt, "string");

        // Edge doctor: a confirming stream is healthy; a stream silent past three keepalives is not.
        const workspace = mkdtempSync(path.join(tmpdir(), "ha-harden-workspace-")),
          doctorUserRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-user-"));
        t.after(() => {
          removeTempRepository(workspace);
          removeTempRepository(doctorUserRoot);
        });
        writeFleetEdgeConfig(doctorUserRoot, replicationRepoId, {
          repoId: replicationRepoId,
          host: "127.0.0.1",
          port: fixture.centerPort(),
          caPath: "ca.pem",
          nodeId: "edge-one",
          credential: "secret-edge-one",
          viewRoot,
          quotaBytes: 64 * 1024 * 1024,
        });
        const fresh = edgeReplicaDoctor(workspace, replicationRepoId, undefined, doctorUserRoot);
        assert.equal(fresh.failureCode, null, JSON.stringify(fresh));
        assert.equal(fresh.lag, 0);
        assert.equal(typeof fresh.lastSuccessAt, "string");
        const silent = edgeReplicaDoctor(workspace, replicationRepoId, () => Date.now() + 10 * 60_000, doctorUserRoot);
        assert.equal(silent.failureCode, "replica_stream_silent", JSON.stringify(silent));
        assert.equal(silent.lag, null);

        await stream.stop();
        await waitForState(
          () => center.status().replicas.find((replica) => replica.nodeId === "edge-one")?.connected === false,
          "the center to see the replication session end",
        );
      },
    );
  },
);

/** Feeds one commit carrying one content object to the receiver, then stops it. */
async function receiveOneObjectCommit(object: Buffer, announcedSha256: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "ha-harden-objects-")),
    stop = new Error("stop"),
    commit = Buffer.from(
      JSON.stringify({ position: { history: "h", sequence: 1, revision: 0 }, events: [], outcome: null, writer: null }),
    ),
    data = (bytes: Buffer): ReplicationFrame[] => {
      const frames: ReplicationFrame[] = [];
      for (let offset = 0; offset < bytes.length; offset += REPLICATION_CHUNK_BYTES)
        frames.push({
          type: "replica.data",
          offset,
          data: bytes.subarray(offset, offset + REPLICATION_CHUNK_BYTES).toString("base64"),
        });
      return frames;
    },
    frames: ReplicationFrame[] = [
      {
        type: "replica.accept",
        centerBuildCommit: null,
        taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      },
      { type: "replica.commit", size: commit.length },
      ...data(commit),
      { type: "replica.object", sha256: announcedSha256, size: object.length },
      ...data(object),
      { type: "replica.object.end" },
      { type: "replica.commit.end" },
    ],
    installed: { sha256: string; bytes: Buffer }[] = [],
    applied: number[] = [];
  const result = await runWalReceiver({
    peer: {
      send: async () => undefined,
      receive: async () => {
        const next = frames.shift();
        if (!next) throw stop;
        return next;
      },
    },
    repoId: replicationRepoId,
    directory,
    quotaBytes: 64 * 1024 * 1024,
    // Far below the object: the object never sits in memory, only the commit envelope does.
    maxBufferedBytes: 64 * 1024,
    signal: new AbortController().signal,
    target: {
      position: () => null,
      install: async () => {
        throw new Error("unexpected install");
      },
      installObject: async (sha256, file) => {
        installed.push({ sha256, bytes: readFileSync(file) });
      },
      apply: (applying) => {
        applied.push(applying.position.sequence);
      },
      project: async () => undefined,
    },
  }).then(
    () => null,
    (error: unknown) => error,
  );
  return { result, stop, installed, applied };
}

test("a content object larger than the in-memory bound streams to staging and installs before apply", async () => {
  const object = Buffer.alloc(512 * 1024, 0x61),
    sha256 = createHash("sha256").update(object).digest("hex");
  const received = await receiveOneObjectCommit(object, sha256);
  assert.equal(received.result, received.stop, String(received.result));
  assert.equal(received.installed.length, 1);
  assert.equal(received.installed[0]!.sha256, sha256);
  assert.ok(received.installed[0]!.bytes.equals(object), "the staged object holds the exact bytes");
  assert.deepEqual(received.applied, [1], "the commit applies after its object is installed");
});

test("a streamed content object whose bytes differ from its digest is rejected before apply", async () => {
  const object = Buffer.alloc(256 * 1024, 0x62);
  const received = await receiveOneObjectCommit(object, "0".repeat(64));
  assert.match(String(received.result), /digest differs/u);
  assert.deepEqual(received.installed, []);
  assert.deepEqual(received.applied, []);
});

/** A TCP relay whose center-to-edge direction can go silent without closing: a half-open link. */
async function silenceableRelay(t: TestContext, target: number) {
  const live = new Set<Socket>();
  let silent = false;
  const server = createServer((client) => {
    const upstream = connect(target, "127.0.0.1");
    live.add(client).add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      live.delete(client);
      live.delete(upstream);
    };
    client.on("error", drop).on("close", drop);
    upstream.on("error", drop).on("close", drop);
    client.pipe(upstream);
    upstream.on("data", (chunk: Buffer) => {
      if (!silent) client.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of live) socket.destroy();
    server.close();
  });
  return {
    port: (server.address() as { port: number }).port,
    silence: (value: boolean) => {
      silent = value;
    },
  };
}

test("resident edge keepalive freshness and silence recovery share one center", { timeout: 180_000 }, async (suite) => {
  const fixture = await fleetReplicationFixture(suite, { replicationKeepaliveMs: 200 });
  await seedCenterData(fixture, seededTask);
  await fixture.openCenter();

  await suite.test("an idle stream is kept fresh by center keepalives", { timeout: 120_000 }, async (t) => {
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one");
    t.after(() => removeTempRepository(viewRoot));
    const stream = startHardeningStream(t, fixture, viewRoot, { idleTimeoutMs: 1_500 });
    await waitForState(
      () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
      "initial convergence",
      60_000,
    );
    // Let the convergence round (its trailing progress and ACK) settle before observing idleness.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const confirmedAt = statSync(path.join(viewDir, "current.json")).mtimeMs;
    // No commits: only keepalives arrive. They must refresh the read freshness and never trip the
    // edge's idle timeout.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.ok(
      statSync(path.join(viewDir, "current.json")).mtimeMs > confirmedAt,
      "keepalive progress refreshed the confirmed position",
    );
    assert.deepEqual(stream.failures, [], "keepalives kept the idle stream alive");
  });

  await suite.test(
    "a silent center connection is detected and the stream reconnects",
    { timeout: 120_000 },
    async (t) => {
      const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
        viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one"),
        link = await silenceableRelay(t, fixture.centerPort());
      t.after(() => removeTempRepository(viewRoot));
      const stream = startHardeningStream(t, fixture, viewRoot, { port: link.port, idleTimeoutMs: 1_500 });
      await waitForState(
        () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
        "initial convergence",
        60_000,
      );
      link.silence(true);
      await waitForState(
        () => stream.failures.some((error) => (error as { code?: string }).code === "replica_keepalive_missed"),
        "the edge to notice the silent connection",
        30_000,
      );
      link.silence(false);
      await pressure(fixture, 2);
      await waitForState(
        () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
        "convergence after reconnecting",
        60_000,
      );
    },
  );
});

// Consolidated from fleet-replica-resident-stream.integration.test.ts
test(
  "fake-center resident stream protocol rejections share one fixture",
  { timeout: 120_000 },
  fleetReplicaResidentStreamCases.case_1,
);
test(
  "resident stream admission and quota checks share one live center",
  { timeout: 180_000 },
  fleetReplicaResidentStreamCases.case_2,
);
test(
  "a machine token fails the human-only replica admission control",
  { timeout: 60_000 },
  fleetReplicaResidentStreamCases.case_3,
);
test(
  "two edges starting together share one first base backup",
  { timeout: 60_000 },
  fleetReplicaResidentStreamCases.case_4,
);

// Consolidated from fleet-wal-disruption-recovery.integration.test.ts
test(
  "a replication cut inside a content object leaves the mirror at its ACK and the next session catches up exactly once",
  { timeout: 180_000 },
  fleetWalDisruptionRecoveryCases.case_1,
);
