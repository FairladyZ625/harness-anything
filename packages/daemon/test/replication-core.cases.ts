// Consolidated test case bodies for replication-core.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import type { TestContext } from "node:test";
import { threadId, Worker } from "node:worker_threads";
import { createZstdCompress } from "node:zlib";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  BASE_BACKUP_ARCHIVE_ROOT,
  makeTaskProjection,
  makeTaskProjectionReader,
  openSqliteEventStore,
  type ReplicationPosition,
  startBaseBackup,
} from "@harness-anything/storage";
import * as tar from "tar";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { fleetEdgeConfigPath, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import {
  clearReplicaQuarantine,
  collectExpiredQuarantinedReplica,
  installReplicaGeneration,
  quarantineReplicaView,
  readReplicaGeneration,
  readReplicaQuarantine,
  replicaGenerationReaders,
  replicaSharedObjectRoot,
  type ReplicaStagingCheckpoint,
  revokeReplicaView,
  withReplicaGeneration,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { createStreamingZstdUnpacker } from "../src/fleet-sync/fleet/replica-stream-unpack.ts";
import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  type FleetReplicationFixture,
  replicationPeer,
  replicationRepoId,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createReplicationStreamCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  let case6!: Wave13CaseFn;
  let case7!: Wave13CaseFn;
  let case8!: Wave13CaseFn;
  let case9!: Wave13CaseFn;
  let case10!: Wave13CaseFn;
  const seededTask = { taskId: "task_stream000000000000000000001", executionId: "exe_stream", title: "Stream" };

  let pressureCounter = 0;

  const createPressure = (): string => `task_wp${String(++pressureCounter).padStart(6, "0")}00000000000000000000`;

  // One bounded read against a mirror ledger. The edge is SIGKILLed in these tests, so it can leave an
  // unrecovered WAL behind; a probe that opens without a busy handler gets SQLITE_BUSY_RECOVERY (261,
  // "database is locked") on its first statement whenever another connection happens to be running that
  // recovery, which under CI load is exactly what happened. Every probe here goes through one guard.
  const readMirror = <T>(ledgerPath: string, read: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(ledgerPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout=5000");
        return read(db);
      } finally {
        db.close();
      }
    },
    mirrorEventCount = (ledgerPath: string): number =>
      readMirror(
        ledgerPath,
        (db) => (db.prepare("SELECT COUNT(*) AS rows_ FROM event").get() as { rows_: number }).rows_,
      ),
    mirrorOutcomeCount = (ledgerPath: string): number =>
      readMirror(
        ledgerPath,
        (db) => (db.prepare("SELECT COUNT(*) AS rows_ FROM command_outcome").get() as { rows_: number }).rows_,
      ),
    mirrorHead = (ledgerPath: string): number =>
      readMirror(
        ledgerPath,
        (db) => (db.prepare("SELECT COALESCE(MAX(revision), 0) AS head FROM event").get() as { head: number }).head,
      ),
    centerOutcomeCount = (fixture: FleetReplicationFixture): number =>
      readMirror(
        fixture.ledgerPath,
        (db) => (db.prepare("SELECT COUNT(*) AS rows_ FROM command_outcome").get() as { rows_: number }).rows_,
      );

  case0 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const edge = fixture.startEdge("edge-one");
    const installed = await edge.waitForEvent("installed");
    const revisionAtInstall = installed.position.revision as number,
      outcomesAtInstall = mirrorOutcomeCount(String(installed.ledgerPath));
    const rejected = await fixture.centerRun({
      kind: "task-start",
      taskId: "task_missing00000000000000000000",
      executionId: "exe-missing",
    });
    assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
    // The design's minimal validation (§1): the outcome is present on the mirror with the event
    // revision unchanged and the replication sequence moved — an event-N+1-only stream drops it.
    await edge.waitForWhere(
      (event) => event.event === "applied" && event.outcomeStatus === "rejected",
      "the no-event rejected outcome to be applied on the edge",
    );
    assert.equal(fixture.eventCount(), revisionAtInstall, "a rejected command appends no event at the center");
    assert.equal(mirrorHead(String(installed.ledgerPath)), revisionAtInstall, "mirror event head is unchanged");
    assert.equal(
      mirrorOutcomeCount(String(installed.ledgerPath)),
      outcomesAtInstall + 1,
      "the committed outcome row reached the mirror",
    );
    assert.equal(centerOutcomeCount(fixture), outcomesAtInstall + 1, "center and mirror agree on outcome rows");
  };

  case1 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const center = await fixture.openCenter();
    const edge = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const response = await edge.raw({
      type: "replica.start",
      repoId: replicationRepoId,
      position: null,
      edgeBuildCommit: null,
      // Version 4 edges cannot parse/project entity_reference_declared; the center must reject them
      // before sending a durable event that this implementation does not understand.
      taskEventShapeVersion: 4,
    });
    assert.equal(response.type, "replica.reject");
    if (response.type !== "replica.reject") return;
    assert.equal(response.code, "edge_upgrade_required");
    const expectedBuild = daemonBuildStamp().commit?.slice(0, 7) ?? "unknown";
    assert.equal(response.centerBuildCommit, daemonBuildStamp().commit);
    assert.ok(response.message.includes(expectedBuild));
    assert.equal(response.taskEventShapeVersion, TASK_EVENT_SHAPE_COMPAT_VERSION);
    const status = center.status().replicas.find((replica) => replica.nodeId === "edge-one");
    assert.equal(status?.connected, false);
    assert.equal(status?.syncFailure?.code, "edge_upgrade_required");
    assert.ok(status?.syncFailure?.message.includes(expectedBuild));
  };

  case2 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    // The child dies right after the durable write of a record and before its ACK leaves.
    const edge = fixture.startEdge("edge-one", { killpoints: ["after-durable-before-ack"] });
    const installed = await edge.waitForEvent("installed");
    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: createPressure(),
      title: "write pressure",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    const killpoint = await edge.waitForEvent("killpoint");
    assert.equal(killpoint.point, "after-durable-before-ack");
    const exit = await edge.exited;
    assert.equal(exit.code, 75, "the child died at the durable-before-ACK killpoint");
    const eventsAtKill = mirrorEventCount(String(installed.ledgerPath));
    assert.ok(eventsAtKill > 0, "the durable record is already in the mirror ledger");
    // Restart on the same mirror: the center must resend from the last durable ACK position.
    // Convergence happens first; only then is the absence of a second package transfer asserted,
    // because a converged mirror with zero basebackup headers proves the suffix replayed.
    const resumed = fixture.startEdge("edge-one", { retry: true });
    const headRevision = fixture.eventCount();
    await resumed.waitForWhere(
      () => mirrorHead(String(installed.ledgerPath)) === headRevision,
      `the resumed mirror to reach head revision ${headRevision}`,
      60_000,
    );
    assert.equal(
      resumed.events.filter((event) => event.event === "backup-header").length,
      0,
      "a resume inside the retention window must not re-run a full basebackup",
    );
    assert.equal(
      mirrorEventCount(String(installed.ledgerPath)),
      headRevision,
      "replayed records are applied exactly once: mirror row count equals the center's revision head",
    );
    const duplicateCheck = readMirror(String(installed.ledgerPath), (db) =>
      db.prepare("SELECT op_id, COUNT(*) AS n FROM event GROUP BY op_id HAVING n > 1").all(),
    );
    assert.deepEqual(duplicateCheck, [], "no canonical event exists twice on the mirror");
  };

  case3 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const edge = fixture.startEdge("edge-one");
    const installed = await edge.waitForEvent("installed");
    await fixture.centerRun({
      kind: "task-create",
      taskId: createPressure(),
      title: "write pressure",
    });
    await edge.waitForWhere(
      () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
      "pre-kill convergence",
    );
    edge.kill();
    await edge.exited;
    const headBeforeRestart = fixture.eventCount();
    for (let index = 0; index < 3; index += 1) {
      const appended = await fixture.centerRun({
        kind: "task-create",
        taskId: createPressure(),
        title: "write pressure",
      });
      assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    }
    assert.ok(fixture.eventCount() > headBeforeRestart);
    const resumed = fixture.startEdge("edge-one", { retry: true });
    // Convergence first: the resumed child has emitted nothing at this instant, so asserting on its
    // event history here would pass without observing the product. The mirror path is re-read after
    // the restart too — a resume that re-packaged installs a new generation under a new path, and a
    // poll of the pre-kill path would then wait on a file the product had already abandoned.
    await resumed.waitForWhere(
      () =>
        mirrorHead(String(resumed.lastEvent("installed")?.ledgerPath ?? installed.ledgerPath)) === fixture.eventCount(),
      "post-restart convergence to the center head",
      60_000,
    );
    // Resume on the same history: no second package transfer, only the ordered suffix.
    assert.equal(
      resumed.events.filter((event) => event.event === "backup-header").length,
      0,
      "reconnection inside the window streams the suffix instead of re-packaging",
    );
  };

  case4 = async (t) => {
    // 待对齐: retentionWindowCommits 是 listenFleetTls 的拟名旋钮,A 落地 replication-slot 时核对。
    const fixture = await fleetReplicationFixture(t, { retentionWindowCommits: 2 });
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const lagging = fixture.startEdge("edge-two", { holdAcks: true, retry: true });
    const firstInstall = await lagging.waitForEvent("installed");
    // Push the shared log past the tiny window while the node holds its durable cursor un-ACKed.
    for (let index = 0; index < 6; index += 1) {
      const appended = await fixture.centerRun({
        kind: "task-create",
        taskId: createPressure(),
        title: "write pressure",
      });
      assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    }
    lagging.control({ control: "release-acks" });
    const resync = await lagging.waitForEvent("resync-required", 60_000);
    t.diagnostic(`resync reason: ${String(resync.reason)}`);
    assert.match(String(resync.reason), /window/u, "the lagging node is told why it must start over");
    // The lagging node is told why it must start over, then converges through a fresh package.
    await lagging.waitForWhere(
      (event) =>
        event.event === "backup-header" && lagging.events.filter((entry) => entry.event === "backup-header").length > 1,
      "a second base backup after the explicit resync",
      120_000,
    );
    const secondHeader = lagging.lastEvent("backup-header")!;
    assert.ok((secondHeader.position.sequence as number) > (firstInstall.position.sequence as number));
    await lagging.waitForWhere(
      (event) =>
        event.event === "installed" && lagging.events.filter((entry) => entry.event === "installed").length > 1,
      "the replacement generation to be installed",
      120_000,
    );
    const reinstalled = lagging.lastEvent("installed")!;
    await lagging.waitForWhere(
      () => mirrorHead(String(reinstalled.ledgerPath)) === fixture.eventCount(),
      "re-backup convergence to the center head",
      120_000,
    );
    // The other node was never blocked by the lagging one (per-node cursors, shared window).
    const healthy = fixture.startEdge("edge-one");
    const healthyInstall = await healthy.waitForEvent("installed");
    await healthy.waitForWhere(
      () => mirrorHead(String(healthyInstall.ledgerPath)) === fixture.eventCount(),
      "healthy node convergence",
      60_000,
    );
  };

  case5 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const owner = fixture.startEdge("edge-three");
    const installed = await owner.waitForEvent("installed");
    const duplicate = fixture.startEdge("edge-three");
    const failure = await duplicate.waitForEvent("error");
    assert.equal(failure.code, "replica_duplicate_connection");
    assert.match(String(failure.message), /stop the other daemon/u);
    assert.deepEqual(await duplicate.exited, { code: 1 });
    await fixture.centerRun({ kind: "task-create", taskId: createPressure(), title: "Owner survives duplicate" });
    await owner.waitForWhere(
      () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
      "the original process to replicate after a duplicate was rejected",
    );
    owner.kill();
    await owner.exited;
    // A genuinely disconnected owner releases admission for a replacement.
    const replacement = await replicationPeer(
      fixture.track,
      center.port,
      fixture.cert,
      "edge-three",
      "secret-edge-three",
    );
    const accepted = await replacement.request({
      type: "replica.start",
      repoId: "replica-repo",
      position: null,
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(accepted.type, "replica.accept");
    const first = await replacement.receive();
    assert.equal(first.type, "replica.backup");
  };

  case6 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const edge = fixture.startEdge("edge-one");
    const installed = await edge.waitForEvent("installed");
    await edge.waitForWhere(() => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(), "convergence");
    edge.kill();
    await edge.exited;
    // Reconnect the same mirror to a fake center that skips one commit sequence.
    const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
      if (frame.type !== "replica.start" || frame.position === null) return;
      const from = frame.position,
        // Eventless, well-formed commit envelopes: only the sequence skips a step.
        sendCommit = (sequence: number) => {
          const bytes = Buffer.from(
            JSON.stringify({
              position: { history: from.history, sequence, revision: from.revision },
              events: [],
              outcome: {
                opId: `op-gap-${sequence}`,
                status: "rejected",
                firstRevision: null,
                lastRevision: null,
                intentDigest: `sha256:${"a".repeat(64)}`,
                summary: "gap probe",
                rejectionCode: "operation_rejected",
                recordedAt: "2026-10-13T12:00:00.000Z",
                memberOpIds: [],
              },
              writer: null,
            }),
          );
          send({ type: "replica.commit", size: bytes.length });
          send({ type: "replica.data", offset: 0, data: bytes.toString("base64") });
          send({ type: "replica.commit.end" });
        };
      sendCommit(from.sequence + 1);
      sendCommit(from.sequence + 3); // skips sequence+2
    });
    const resumed = fixture.startEdge("edge-one", { port: fake.port });
    const headBefore = mirrorHead(String(installed.ledgerPath));
    const outcome = await Promise.race([
      resumed.waitForEvent("error", 30_000).then((event) => `error:${String(event.message)}`),
      resumed.waitForEvent("resync-required", 30_000).then((event) => `resync:${String(event.reason)}`),
    ]);
    t.diagnostic(`gap outcome: ${outcome}`);
    await resumed.exited;
    assert.equal(
      mirrorHead(String(installed.ledgerPath)),
      headBefore,
      "the record after the gap was not applied — the receiver refuses to jump the sequence",
    );
  };

  async function halfOpenRelay(t: TestContext, targetPort: number) {
    const sessions: Array<{
      client: Socket;
      upstream: Socket;
      upstreamClosed: Promise<void>;
      dropWithoutFin: () => void;
    }> = [];
    const server = createServer((client) => {
      const upstream = connect(targetPort, "127.0.0.1");
      let dropSilent = false;
      const upstreamClosed = new Promise<void>((resolve) => upstream.once("close", resolve));
      client.on("data", (chunk) => {
        if (!dropSilent && !upstream.destroyed) upstream.write(chunk);
      });
      upstream.on("data", (chunk) => {
        if (!dropSilent && !client.destroyed) client.write(chunk);
      });
      const tearDown = () => {
        if (!dropSilent) upstream.destroy();
      };
      client.on("error", tearDown).on("close", tearDown);
      upstream.on("error", () => client.destroy()).on("close", () => client.destroy());
      sessions.push({
        client,
        upstream,
        upstreamClosed,
        dropWithoutFin: () => {
          // Sever only the edge side while keeping the center-facing socket open and silent (no FIN/RST).
          dropSilent = true;
          client.destroy();
        },
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const s of sessions) {
        s.client.destroy();
        s.upstream.destroy();
      }
      server.close();
    });
    return {
      port: (server.address() as { port: number }).port,
      latestSession: () => sessions.at(-1),
    };
  }

  case7 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const relay = await halfOpenRelay(t, center.port);

    const peer1 = await replicationPeer(fixture.track, relay.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept1 = await peer1.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: null,
      daemonInstanceId: "daemon-inst-same",
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(accept1.type, "replica.accept");
    let pos = null as { history: string; sequence: number; revision: number } | null;
    for (;;) {
      const frame = await peer1.receive();
      if (frame.type === "replica.backup") pos = frame.metadata.position;
      if (frame.type === "replica.backup.end") break;
    }
    assert.ok(pos);
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    const initialProgress = await peer1.receive();
    assert.equal(initialProgress.type, "replica.progress");
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    await waitForState(
      () => center.status().replicas.find((r) => r.nodeId === "edge-one")?.activity?.phase === "waiting_for_commit",
      "peer1 to enter waiting_for_commit",
    );

    const session1 = relay.latestSession()!;
    session1.dropWithoutFin();
    await peer1.closed;
    // Center still considers the half-open socket connected until takeover.
    assert.equal(center.status().replicas.find((r) => r.nodeId === "edge-one")?.connected, true);

    const peer2 = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept2 = await peer2.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: pos,
      daemonInstanceId: "daemon-inst-same",
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(
      accept2.type,
      "replica.accept",
      "same daemonInstanceId must immediately take over without duplicate rejection",
    );
    await session1.upstreamClosed;

    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: createPressure(),
      title: "after same-instance takeover",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    let commitFrame = await peer2.receive();
    while (commitFrame.type === "replica.progress") {
      peer2.sendRawBytes(
        Buffer.from(
          JSON.stringify({ type: "replica.ack", durable: commitFrame.head, applied: commitFrame.head }) + "\n",
        ),
      );
      commitFrame = await peer2.receive();
    }
    assert.equal(commitFrame.type, "replica.commit");
    assert.equal(center.status().replicas.find((r) => r.nodeId === "edge-one")?.connected, true);
  };

  case8 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();

    const peer1 = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept1 = await peer1.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: null,
      daemonInstanceId: "daemon-inst-alpha",
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(accept1.type, "replica.accept");
    let pos = null as { history: string; sequence: number; revision: number } | null;
    for (;;) {
      const frame = await peer1.receive();
      if (frame.type === "replica.backup") pos = frame.metadata.position;
      if (frame.type === "replica.backup.end") break;
    }
    assert.ok(pos);
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    const progress1 = await peer1.receive();
    assert.equal(progress1.type, "replica.progress");
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    await waitForState(
      () => center.status().replicas.find((r) => r.nodeId === "edge-one")?.activity?.phase === "waiting_for_commit",
      "peer1 to settle in waiting_for_commit",
    );

    // Keep peer1 answering keepalive probes while peer2 attempts to connect.
    const pumpPeer1 = (async () => {
      for (;;) {
        const frame = await peer1.receive();
        if (frame.type === "replica.progress") {
          peer1.sendRawBytes(
            Buffer.from(JSON.stringify({ type: "replica.ack", durable: frame.head, applied: frame.head }) + "\n"),
          );
        } else if (frame.type === "replica.commit") {
          return frame;
        }
      }
    })();

    const peer2 = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const reject2 = await peer2.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: pos,
      daemonInstanceId: "daemon-inst-beta",
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(reject2.type, "replica.reject");
    if (reject2.type === "replica.reject") assert.equal(reject2.code, "replica_duplicate_connection");
    await peer2.closed;

    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: createPressure(),
      title: "alpha survives beta rejection",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    const receivedCommit = await pumpPeer1;
    assert.equal(receivedCommit.type, "replica.commit");
  };

  case9 = async (t) => {
    const fixture = await fleetReplicationFixture(t, { replicationProbeTimeoutMs: 200 });
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const relay = await halfOpenRelay(t, center.port);

    // N-1 edge omits daemonInstanceId (and capabilities).
    const legacy1 = await replicationPeer(fixture.track, relay.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept1 = await legacy1.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: null,
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(accept1.type, "replica.accept");
    let pos = null as { history: string; sequence: number; revision: number } | null;
    for (;;) {
      const frame = await legacy1.receive();
      if (frame.type === "replica.backup") pos = frame.metadata.position;
      if (frame.type === "replica.backup.end") break;
    }
    assert.ok(pos);
    legacy1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    assert.equal((await legacy1.receive()).type, "replica.progress");
    legacy1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    await waitForState(
      () => center.status().replicas.find((r) => r.nodeId === "edge-one")?.activity?.phase === "waiting_for_commit",
      "legacy1 to settle in waiting_for_commit",
    );

    // While legacy1 is live and answers the probe, a second N-1 edge must still be rejected.
    let stopAutoAck = false;
    const autoAck = (async () => {
      while (!stopAutoAck) {
        const frame = await legacy1.receive().catch(() => null);
        if (!frame) break;
        if (frame.type === "replica.progress") {
          legacy1.sendRawBytes(
            Buffer.from(JSON.stringify({ type: "replica.ack", durable: frame.head, applied: frame.head }) + "\n"),
          );
        }
      }
    })();

    const legacyDup = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const rejectDup = await legacyDup.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: pos,
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(rejectDup.type, "replica.reject");
    if (rejectDup.type === "replica.reject") assert.equal(rejectDup.code, "replica_duplicate_connection");
    await legacyDup.closed;

    // Now legacy1 drops without FIN: bounded probe must evict the orphan socket and admit legacy2.
    stopAutoAck = true;
    const session1 = relay.latestSession()!;
    session1.dropWithoutFin();
    await legacy1.closed;
    await autoAck;

    const legacy2 = await replicationPeer(fixture.track, center.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept2 = await legacy2.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: pos,
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(
      accept2.type,
      "replica.accept",
      "unresponsive N-1 half-open socket must be evicted after bounded probe",
    );
    await session1.upstreamClosed;

    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: createPressure(),
      title: "after N-1 orphan eviction",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    let commitFrame = await legacy2.receive();
    while (commitFrame.type === "replica.progress") {
      legacy2.sendRawBytes(
        Buffer.from(
          JSON.stringify({ type: "replica.ack", durable: commitFrame.head, applied: commitFrame.head }) + "\n",
        ),
      );
      commitFrame = await legacy2.receive();
    }
    assert.equal(commitFrame.type, "replica.commit");
  };

  case10 = async (t) => {
    const fixture = await fleetReplicationFixture(t, {
      replicationKeepaliveMs: 100,
      replicationAckTimeoutMs: 250,
    });
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const relay = await halfOpenRelay(t, center.port);

    const peer1 = await replicationPeer(fixture.track, relay.port, fixture.cert, "edge-one", "secret-edge-one");
    const accept1 = await peer1.request({
      type: "replica.start",
      repoId: replicationRepoId,
      position: null,
      daemonInstanceId: "daemon-inst-idle-timeout",
      edgeBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
    });
    assert.equal(accept1.type, "replica.accept");
    let pos = null as { history: string; sequence: number; revision: number } | null;
    for (;;) {
      const frame = await peer1.receive();
      if (frame.type === "replica.backup") pos = frame.metadata.position;
      if (frame.type === "replica.backup.end") break;
    }
    assert.ok(pos);
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));
    assert.equal((await peer1.receive()).type, "replica.progress");
    peer1.sendRawBytes(Buffer.from(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos }) + "\n"));

    const session1 = relay.latestSession()!;
    session1.dropWithoutFin();
    await peer1.closed;

    await session1.upstreamClosed;
    await waitForState(
      () => center.status().replicas.find((r) => r.nodeId === "edge-one")?.connected === false,
      "center to mark half-open replica disconnected after ACK timeout",
    );
    assert.equal(
      center.status().nodeSessions.find((row) => row.nodeId === "edge-one")?.lastFailure?.code,
      "replica_keepalive_missed",
    );
  };
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9, case10 };
}

export function createReplicaGenerationCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  let case6!: Wave13CaseFn;
  let case7!: Wave13CaseFn;
  let case8!: Wave13CaseFn;
  let case9!: Wave13CaseFn;
  let case10!: Wave13CaseFn;
  const seededTask = { taskId: "task_gen0000000000000000000001", executionId: "exe_gen", title: "Generations" };

  case0 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const packageBytes = Buffer.alloc(2048, 9),
      packageDigest = createHash("sha256").update(packageBytes).digest("hex");
    const fake = await fakeReplicationCenter(t, fixture, (frame, send) => {
      if (frame.type !== "replica.start") return;
      send({
        type: "replica.backup",
        metadata: {
          schema: "fleet-basebackup/v3",
          readerProfile: null,
          repoId: "replica-repo",
          position: { history: "h".repeat(16), sequence: 2, revision: 2 },
          ledgerGeneration: 1,
          // A schema the current shared reader cannot open: downloading it again cannot help.
          projectionSchema: 424_242,
        },
        size: packageBytes.length,
        sha256: packageDigest,
      });
      send({ type: "replica.data", offset: 0, data: packageBytes.toString("base64") });
      send({ type: "replica.backup.end" });
    });
    const edge = fixture.startEdge("edge-one", { port: fake.port });
    const failure = await edge.waitForEvent("error");
    t.diagnostic(`schema rejection: ${JSON.stringify(failure)}`);
    const exit = await edge.exited;
    assert.equal(exit.code, 1, "the receiver fails on the version error instead of installing");
    assert.equal(edge.lastEvent("installed"), undefined, "no readable generation was published");
    const counts = fake.counts();
    assert.equal(
      counts["replica.start"],
      1,
      "the same unopenable package is requested exactly once — no re-download loop",
    );
  };

  case1 = async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const edge = fixture.startEdge("edge-one", { killpoints: ["after-package-verified-before-install"] });
    const killpoint = await edge.waitForEvent("killpoint");
    assert.equal(killpoint.point, "after-package-verified-before-install");
    const exit = await edge.exited;
    assert.equal(exit.code, 76);
    assert.equal(edge.lastEvent("installed"), undefined, "the crash happened before any generation was published");
    // 待对齐: current 指针文件名按 replica-generation 落地核对;崩溃只可能留下旧完整代或无代。
    assert.equal(existsSync(path.join(edge.mirrorRoot, "current.json")), false, "no current pointer was published");
    // A crash may only leave the old complete generation or none; the restart converges normally.
    const resumed = fixture.startEdge("edge-one", { retry: true });
    const installed = await resumed.waitForEvent("installed", 60_000);
    assert.ok(typeof installed.projectionPath === "string" && existsSync(String(installed.projectionPath)));
  };

  case2 = async (t) => {
    // 待对齐: retentionWindowCommits 拟名旋钮;第二次整包由超窗 resync 触发,与流测试同一机制。
    const fixture = await fleetReplicationFixture(t, { retentionWindowCommits: 2 });
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const edge = fixture.startEdge("edge-one", { holdAcks: true, retry: true });
    const firstInstall = await edge.waitForEvent("installed");
    const firstGeneration = String(firstInstall.generationDir),
      firstProjection = String(firstInstall.projectionPath);
    // A reader pins the first generation for its whole lifetime. Pins live in the edge process that
    // collects generations, so this test-process reader registers its pin there.
    edge.control({ control: "acquire-reader" });
    const pinned = await edge.waitForEvent("reader-acquired");
    assert.equal(pinned.generationDir, firstGeneration, "the pin names the generation being read");
    const holdingReader = makeTaskProjectionReader({ rootDir: edge.root, projectionPath: firstProjection });
    const heldList = holdingReader.withSession((queries) => queries.list({}).rows.length);
    assert.ok(heldList > 0, "the held reader sees the seeded task rows");
    // Drive the node out of the window so a fresh package publishes a second generation.
    for (let index = 0; index < 6; index += 1) {
      const appended = await fixture.centerRun({
        kind: "task-create",
        taskId: `task_pressure${String(index).padStart(2, "0")}00000000000000000000`,
        title: `generation pressure ${index}`,
      });
      assert.equal(appended.outcome, "applied", JSON.stringify(appended));
    }
    edge.control({ control: "release-acks" });
    await edge.waitForEvent("resync-required", 60_000);
    // waitForEvent answers with the first matching event, which is the first install; wait for the second.
    await edge.waitForWhere(
      () => edge.events.filter((event) => event.event === "installed").length === 2,
      "a second installed generation",
      120_000,
    );
    const secondInstall = edge.lastEvent("installed")!;
    const secondGeneration = String(secondInstall.generationDir);
    assert.notEqual(secondGeneration, firstGeneration, "a new generation was published");
    assert.equal(existsSync(secondGeneration), true, "the new generation is durable before the pointer names it");
    assert.equal(existsSync(firstGeneration), true, "the pinned old generation survives the publish");
    // The holding reader still answers from the old generation, unaffected by the publish.
    assert.equal(
      holdingReader.withSession((queries) => queries.list({}).rows.length),
      heldList,
      "the pinned reader keeps its snapshot across the publish",
    );
    const switchedReader = makeTaskProjectionReader({
      rootDir: edge.root,
      projectionPath: String(secondInstall.projectionPath),
    });
    assert.ok(
      switchedReader.withSession((queries) => queries.list({}).rows.length) >= heldList,
      "the new generation carries at least the old rows",
    );
    // After the last reader of the old generation closes, the old directory is recycled.
    holdingReader.close();
    edge.control({ control: "release-reader" });
    await waitForState(() => !existsSync(firstGeneration), "the old generation directory to be recycled", 60_000);
    switchedReader.close();
  };

  const quarantineRepoId = "replica-quarantine-repo";

  case3 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-replica-quarantine-"));
    t.after(() => removeTempRepository(root));
    const generationId = "generation-1";
    const generationDir = path.join(root, "generations", generationId);
    const metadata = {
      schema: "fleet-basebackup/v3",
      repoId: quarantineRepoId,
      position: { history: "a".repeat(64), sequence: 19, revision: 12 },
      ledgerGeneration: 1,
    };
    mkdirSync(generationDir, { recursive: true });
    writeFileSync(path.join(root, "current.json"), JSON.stringify({ id: generationId, metadata }));

    const revokedRoot = path.join(root, "explicit-revoke-control");
    const revokedGeneration = path.join(revokedRoot, "generations", "revoked-generation");
    mkdirSync(revokedGeneration, { recursive: true });
    writeFileSync(path.join(revokedRoot, "current.json"), JSON.stringify({ id: "revoked-generation", metadata }));
    quarantineReplicaView(revokedRoot);
    revokeReplicaView(revokedRoot);
    clearReplicaQuarantine(revokedRoot);
    await replicaGenerationReaders(revokedRoot).collect();
    assert.equal(existsSync(path.join(revokedRoot, "current.json")), false);
    assert.equal(existsSync(revokedGeneration), false);
    assert.equal(readReplicaQuarantine(revokedRoot), null, "explicit revocation removes quarantine immediately");

    let finishPendingRead!: () => void;
    const pendingRead = withReplicaGeneration(root, async () => {
      await new Promise<void>((resolve) => {
        finishPendingRead = resolve;
      });
      return "cached repository data";
    });
    quarantineReplicaView(root, new Date("2026-01-01T00:00:00.000Z"));
    const simulatedRestartRead = async () => withReplicaGeneration(root, () => "cached repository data");
    await assert.rejects(simulatedRestartRead(), { code: "authorization_denied" });
    assert.equal(
      await collectExpiredQuarantinedReplica(root, { graceMs: 0, nowMs: Date.parse("2026-01-01T00:00:00.000Z") }),
      false,
      "expiry must wait for a reader that still holds the generation open",
    );
    finishPendingRead();
    await assert.rejects(pendingRead, { code: "authorization_denied" });
    assert.deepEqual(readReplicaQuarantine(root), {
      schema: "fleet-replica-quarantine/v1",
      quarantinedAt: "2026-01-01T00:00:00.000Z",
      reason: "authorization_denied",
    });
    assert.throws(() => withReplicaGeneration(root, () => "cached repository data"), {
      code: "authorization_denied",
    });
    assert.throws(() => readReplicaGeneration(root), { code: "authorization_denied" });
    assert.equal(replicaGenerationReaders(root).retainedGeneration()?.rootDir, generationDir);
    assert.equal(existsSync(generationDir), true, "the complete generation remains on disk during quarantine");

    assert.equal(
      await collectExpiredQuarantinedReplica(root, {
        graceMs: 86_400_000,
        nowMs: Date.parse("2026-01-01T23:59:59.999Z"),
      }),
      false,
    );
    assert.equal(
      await collectExpiredQuarantinedReplica(root, {
        graceMs: 86_400_000,
        nowMs: Date.parse("2026-01-02T00:00:00.000Z"),
      }),
      true,
    );
    assert.equal(replicaGenerationReaders(root).retainedGeneration(), null);
    assert.throws(() => readReplicaGeneration(root), { code: "authorization_denied" });
    assert.equal(existsSync(generationDir), false, "expired quarantine physically removes the generation");
  };

  case4 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-expired-replica-"));
    t.after(() => removeTempRepository(root));
    const view = path.join(root, "repos", quarantineRepoId, "views", "node-one");
    const objects = path.join(view, "objects", "sha256");
    mkdirSync(objects, { recursive: true });
    quarantineReplicaView(view, new Date(0));
    await assert.rejects(
      runFleetReplicaStream({
        repoId: quarantineRepoId,
        nodeId: "node-one",
        credential: "fixture-credential",
        port: 1,
        ca: "",
        viewRoot: root,
        diskQuotaBytes: 1024,
        signal: AbortSignal.abort(new Error("offline")),
      }),
      /offline/u,
    );
    assert.equal(existsSync(objects), false);
    assert.throws(() => readReplicaGeneration(view), { code: "authorization_denied" });
  };

  case5 = async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ha-resume-only-quarantine-"));
    t.after(() => removeTempRepository(directory));
    let accepted = false;
    await assert.rejects(
      runWalReceiver({
        peer: {
          send: async () => {},
          receive: async () => {
            if (accepted) return { type: "replica.resync", reason: "authorization_denied" };
            accepted = true;
            return { type: "replica.accept", taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION };
          },
        },
        resumeOnly: true,
        repoId: quarantineRepoId,
        target: {
          position: () => ({ history: "a".repeat(64), sequence: 19, revision: 12 }),
          install: async () => assert.fail("denial must not install a backup"),
          apply: () => assert.fail("denial must not apply a commit"),
          installObject: async () => assert.fail("denial must not install an object"),
          project: async () => assert.fail("denial must not project a commit"),
          quarantine: () => quarantineReplicaView(directory),
        },
        directory,
        quotaBytes: 1_024,
        maxBufferedBytes: 1_024,
        signal: new AbortController().signal,
      }),
      { code: "authorization_denied" },
    );
    assert.throws(() => readReplicaGeneration(directory), { code: "authorization_denied" });
  };

  case6 = async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ha-quarantine-recovery-"));
    t.after(() => removeTempRepository(directory));
    const position: ReplicationPosition = { history: "b".repeat(64), sequence: 19, revision: 12 };
    let recoveryPosition: ReplicationPosition | null = null;
    let basebackupCount = 0;
    await assert.rejects(
      runWalReceiver({
        peer: {
          send: async () => {},
          receive: async () => ({ type: "replica.resync", reason: "authorization_denied" }),
        },
        repoId: quarantineRepoId,
        target: {
          position: () => position,
          install: async () => {
            basebackupCount += 1;
          },
          apply: () => {},
          installObject: async () => {},
          project: async () => {},
          quarantine: () => quarantineReplicaView(directory),
        },
        directory,
        quotaBytes: 1_024,
        maxBufferedBytes: 1_024,
        signal: new AbortController().signal,
      }),
      { code: "authorization_denied" },
    );
    assert.equal(readReplicaQuarantine(directory)?.reason, "authorization_denied");

    let received = 0;
    await assert.rejects(
      runWalReceiver({
        peer: {
          send: async (frame) => {
            if (frame.type === "replica.start") recoveryPosition = frame.position;
          },
          receive: async () => {
            received += 1;
            if (received === 1)
              return { type: "replica.accept", taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION };
            throw new Error("stop after accepted recovery handshake");
          },
        },
        repoId: quarantineRepoId,
        target: {
          position: () => position,
          install: async () => {
            basebackupCount += 1;
          },
          apply: () => {},
          installObject: async () => {},
          project: async () => {},
          restore: () => clearReplicaQuarantine(directory),
        },
        directory,
        quotaBytes: 1_024,
        maxBufferedBytes: 1_024,
        signal: new AbortController().signal,
      }),
      /stop after accepted recovery handshake/u,
    );
    assert.deepEqual(recoveryPosition, position);
    assert.equal(readReplicaQuarantine(directory), null);
    assert.equal(basebackupCount, 0);
  };

  case7 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-quarantine-proxy-")),
      userRoot = path.join(root, "user"),
      viewRoot = path.join(root, "views"),
      viewDir = path.join(viewRoot, "repos", quarantineRepoId, "views", "node-one");
    t.after(() => removeTempRepository(root));
    mkdirSync(path.join(root, "repo", "harness"), { recursive: true });
    mkdirSync(viewDir, { recursive: true });
    writeFleetEdgeConfig(userRoot, quarantineRepoId, {
      repoId: quarantineRepoId,
      host: "127.0.0.1",
      port: 7545,
      caPath: path.join(root, "ca.pem"),
      nodeId: "node-one",
      credential: "fixture-credential",
      viewRoot,
      quotaBytes: 1024,
    });
    quarantineReplicaView(viewDir);
    const cell = await openRepoCellProxy(
      {
        repoId: workspaceId(quarantineRepoId),
        rootDir: canonicalRoot(path.join(root, "repo")),
        userRoot,
        ownerId: "quarantine-test",
        mode: "remote-edge",
      },
      {
        createReadWorker: () => {
          throw new Error("quarantined reads must stop before creating a reader worker");
        },
        createWriterWorker: () => {
          throw new Error("replica-only edge must not start a writer worker");
        },
      },
    );
    try {
      await assert.rejects(cell.read("repo.tasks.list", {}), { code: "authorization_denied" });
      await assert.rejects(
        cell.observeTail({ kind: "repo-log", direction: "latest" }, { userRoot, daemonId: "fixture" }),
        {
          code: "authorization_denied",
        },
      );
      const binding = { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const };
      const write = await cell.run({ kind: "task-amend", taskId: "task-1", patches: [] }, binding);
      assert.equal(write.code, "authorization_denied");
    } finally {
      await cell.close();
    }
    assert.equal(existsSync(fleetEdgeConfigPath(userRoot, quarantineRepoId)), true);
  };

  async function buildSampleBackup(root: string) {
    initRepo(root);
    activateEmptyCanonicalGeneration({ repoId: "worker-install-repo", rootInput: root });
    const ledger = openSqliteEventStore({ repoId: "worker-install-repo", rootInput: root });
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: {
        readHead: () => null,
        readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
        readContentBlob: () => null,
      },
    });
    try {
      projection.catchUp();
      ledger.claimWriter({ repoId: "worker-install-repo", holder: "primary", epoch: 1 });
      const transfer = await startBaseBackup({
        ledgerPath: ledger.databasePath,
        projectionPath: projection.path,
        directory: path.join(root, "transfer"),
      });
      return await transfer.complete;
    } finally {
      projection.close();
      ledger.close();
    }
  }

  case8 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-replica-worker-"));
    t.after(() => removeTempRepository(root));

    const archive = await buildSampleBackup(root);
    const replicaRoot = path.join(root, "replica");

    // Observe each progress callback while Node delivers its real Worker message.
    const phases: string[] = [];
    const progressThreads: Array<number | undefined> = [];
    const emit = Worker.prototype.emit;
    let deliveringThread: number | undefined;
    t.mock.method(Worker.prototype, "emit", function (this: Worker, event: string | symbol, ...args: unknown[]) {
      if (event !== "message" || (args[0] as { kind?: string } | undefined)?.kind !== "progress")
        return emit.call(this, event, ...args);
      deliveringThread = this.threadId;
      try {
        return emit.call(this, event, ...args);
      } finally {
        deliveringThread = undefined;
      }
    });

    const installed = await installReplicaGeneration({
      root: replicaRoot,
      archive: archive.file,
      metadata: archive.metadata,
      sha256: archive.sha256,
      size: archive.size,
      quotaBytes: 32 * 1024 * 1024,
      onProgress: ({ phase }) => {
        phases.push(phase);
        progressThreads.push(deliveringThread);
      },
    });
    assert.deepEqual(phases, ["unpacking", "hydrating", "flushing", "ready"]);
    for (const [index, installThread] of progressThreads.entries()) {
      assert.ok(
        installThread !== undefined && installThread > 0 && installThread !== threadId,
        `expected ${phases[index]} progress from a worker thread, got ${installThread}`,
      );
    }
    assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
    assert.equal(existsSync(path.join(installed.rootDir, "extract.checkpoint.json")), false);
  };

  case9 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-replica-resume-"));
    t.after(() => removeTempRepository(root));

    const baseArchive = await buildSampleBackup(root);

    // Unpack the base archive into a payload directory and add an immutable object under objects/sha256/
    // so we can deterministically verify that resume skips rewriting matching-size immutable objects.
    const payloadDir = path.join(root, "payload-with-obj");
    mkdirSync(payloadDir, { recursive: true });
    await tar.extract({ file: baseArchive.file, cwd: payloadDir });

    const objPayload = Buffer.from("immutable-cas-object-content-for-resume-check\n", "utf8"),
      objSha256 = createHash("sha256").update(objPayload).digest("hex");
    const objRelPath = path.join(
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      String(baseArchive.metadata.ledgerGeneration),
      "objects",
      "sha256",
      objSha256.slice(0, 2),
      objSha256.slice(2),
    );
    mkdirSync(path.dirname(path.join(payloadDir, objRelPath)), { recursive: true });
    writeFileSync(path.join(payloadDir, objRelPath), objPayload);

    const archiveWithObj = path.join(root, "archive-with-obj.tar.gz");
    await tar.create({ file: archiveWithObj, cwd: payloadDir, gzip: true, portable: true, strict: true }, [
      "backup.json",
      BASE_BACKUP_ARCHIVE_ROOT,
    ]);
    const archiveBytes = readFileSync(archiveWithObj);
    const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
    const archiveSize = archiveBytes.length;

    const replicaRoot = path.join(root, "replica");
    const generationsDir = path.join(replicaRoot, "generations");
    const stagingDir = path.join(generationsDir, `${archiveSha256}.staging`);

    // Prepare resumable staging directory with a valid checkpoint and the pre-existing immutable object.
    mkdirSync(stagingDir, { recursive: true });
    const checkpoint: ReplicaStagingCheckpoint = {
      schema: "fleet-replica-staging/v1",
      sha256: archiveSha256,
      size: archiveSize,
      repoId: baseArchive.metadata.repoId,
      ledgerGeneration: baseArchive.metadata.ledgerGeneration,
      phase: "unpacking",
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(path.join(stagingDir, "extract.checkpoint.json"), JSON.stringify(checkpoint));

    const preExistingObjectDest = path.join(stagingDir, objRelPath);
    mkdirSync(path.dirname(preExistingObjectDest), { recursive: true });
    copyFileSync(path.join(payloadDir, objRelPath), preExistingObjectDest);
    const sentinelMtimeSec = 1_500_000_000;
    utimesSync(preExistingObjectDest, sentinelMtimeSec, sentinelMtimeSec);

    // Also create an unrecognized legacy staging dir and a corrupt sha256 staging dir.
    const legacyStaging = path.join(generationsDir, "legacy-uuid.staging");
    const corruptStaging = path.join(generationsDir, `${"b".repeat(64)}.staging`);
    mkdirSync(legacyStaging, { recursive: true });
    mkdirSync(corruptStaging, { recursive: true });
    writeFileSync(path.join(corruptStaging, "extract.checkpoint.json"), "{not-json");

    const readers = replicaGenerationReaders(replicaRoot);
    await readers.discardStaging();

    // Valid <sha256>.staging must survive discardStaging(), while legacy and corrupt ones are removed.
    assert.equal(existsSync(stagingDir), true);
    assert.equal(existsSync(legacyStaging), false);
    assert.equal(existsSync(corruptStaging), false);

    let maxSkipped = 0;
    const installed = await installReplicaGeneration({
      root: replicaRoot,
      archive: archiveWithObj,
      metadata: baseArchive.metadata,
      sha256: archiveSha256,
      size: archiveSize,
      quotaBytes: 32 * 1024 * 1024,
      onProgress: (progress) => {
        if (progress.skippedObjects > maxSkipped) maxSkipped = progress.skippedObjects;
      },
    });

    assert.deepEqual(readReplicaGeneration(replicaRoot), installed);
    assert.equal(existsSync(stagingDir), false);
    assert.ok(maxSkipped >= 1, `expected at least 1 skipped immutable object, got ${maxSkipped}`);

    const sharedObjectPath = path.join(replicaSharedObjectRoot(replicaRoot), objSha256.slice(0, 2), objSha256.slice(2));
    const finalObjStat = statSync(sharedObjectPath);
    assert.equal(existsSync(path.join(installed.rootDir, objRelPath)), false, "new generations contain no object copy");
    assert.equal(
      Math.floor(finalObjStat.mtimeMs / 1000),
      sentinelMtimeSec,
      "pre-existing immutable object should not have been rewritten",
    );

    const legacyObjectPath = path.join(installed.rootDir, objRelPath);
    mkdirSync(path.dirname(legacyObjectPath), { recursive: true });
    writeFileSync(legacyObjectPath, objPayload);
    const reader = openSqliteEventStore({
      databasePath: installed.ledgerPath,
      repoId: installed.metadata.repoId,
      generation: installed.metadata.ledgerGeneration,
      readOnly: true,
      contentObjectRoot: replicaSharedObjectRoot(replicaRoot),
    });
    try {
      assert.deepEqual(reader.readContentObject(objSha256), objPayload, "legacy per-generation CAS remains readable");
    } finally {
      reader.close();
    }

    // Explicit preserveResumable: false (e.g. replica.resync) must clean up even a valid staging dir.
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(path.join(stagingDir, "extract.checkpoint.json"), JSON.stringify(checkpoint));
    await readers.discardStaging({ preserveResumable: false });
    assert.equal(existsSync(stagingDir), false);
  };

  case10 = async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-stream-unpack-tar8-"));
    t.after(() => removeTempRepository(root));

    const srcDir = path.join(root, "src");
    mkdirSync(path.join(srcDir, BASE_BACKUP_ARCHIVE_ROOT), { recursive: true });
    writeFileSync(path.join(srcDir, "backup.json"), JSON.stringify({ schema: "fleet-basebackup/v4" }));
    writeFileSync(path.join(srcDir, BASE_BACKUP_ARCHIVE_ROOT, "payload.bin"), Buffer.alloc(64 * 1024, 0x42));

    const compressedChunks: Buffer[] = [];
    await pipeline(
      tar.c({ cwd: srcDir, gzip: false, portable: true, strict: true }, ["backup.json", BASE_BACKUP_ARCHIVE_ROOT]),
      createZstdCompress(),
      async (stream) => {
        for await (const chunk of stream) compressedChunks.push(Buffer.from(chunk));
      },
    );
    const archiveBytes = Buffer.concat(compressedChunks);
    const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");

    // Delay before finish() mirrors walreceiver awaiting replica.backup.end after all data chunks arrive.
    const okStaging = path.join(root, "staging-ok");
    mkdirSync(okStaging, { recursive: true });
    const unpacker = createStreamingZstdUnpacker({
      stagingDir: okStaging,
      quotaBytes: 32 * 1024 * 1024,
      expectedSize: archiveBytes.length,
      expectedSha256: archiveSha256,
    });
    for (let offset = 0; offset < archiveBytes.length; offset += 16 * 1024) {
      await unpacker.pushChunk(archiveBytes.subarray(offset, offset + 16 * 1024));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const result = await unpacker.finish();
    assert.equal(result.receivedBytes, archiveBytes.length);
    assert.equal(result.sha256, archiveSha256);
    assert.deepEqual(JSON.parse(readFileSync(path.join(okStaging, "backup.json"), "utf8")), {
      schema: "fleet-basebackup/v4",
    });

    // Negative control: quota enforcement inside tar.extract filter must still abort and surface the error.
    const quotaStaging = path.join(root, "staging-quota");
    mkdirSync(quotaStaging, { recursive: true });
    const quotaUnpacker = createStreamingZstdUnpacker({
      stagingDir: quotaStaging,
      quotaBytes: 1024,
      expectedSize: archiveBytes.length,
      expectedSha256: archiveSha256,
    });
    await assert.rejects(async () => {
      for (let offset = 0; offset < archiveBytes.length; offset += 16 * 1024) {
        await quotaUnpacker.pushChunk(archiveBytes.subarray(offset, offset + 16 * 1024));
      }
      await quotaUnpacker.finish();
    }, /base backup exceeds disk quota/u);
  };
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9, case10 };
}
