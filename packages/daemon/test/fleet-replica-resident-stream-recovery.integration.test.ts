// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 B1/B2/S2: resident reconnect, generation resync, sync waits, denial recovery, and switchover.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_REPLICA_LOG_WINDOW_COMMITS, fleetBaseBackupTrace } from "@harness-anything/storage";
import { syncFleetEdgeMirror } from "../src/daemon-host/fleet-center-admission.ts";
import { locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  runFleetReplicaSync,
  waitForFleetReplicaReady,
  waitForFleetReplicaSequence,
} from "../src/daemon-host/fleet/replica-sync.ts";
import {
  readReplicaGeneration,
  replicaGenerationReaders,
  replicaQuarantinePresent,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  replicationRepoId,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";
import { runSwitchoverSlice2Mode1E2e } from "./center-switchover-slice2-e2e.fixture.ts";
import {
  centerLogFloor,
  centerSequence,
  pressure,
  readOne,
  seededTask,
  slotFence,
  startStream,
} from "./fleet-replica-resident-stream.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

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
    const fixture = await fleetReplicationFixture(t, { replicationSnapshotWarmEnabled: false });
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
