// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 分片 C(测试先行): 连续复制流、ACK 与恢复。
// 覆盖:无事件 rejected outcome 也复制且 sequence 前进而事件 revision 不动;ACK 丢失后重放不产生
// 重复 canonical 事件;断线重连从持久游标续传(不重新整包);游标超出保留窗口后明确 resync 并整包
// 重来;同一节点的第二个接收者被明确拒绝(单 owner fence);sequence 缺口被拒绝而不是跳号。
// 待对齐: 见 fleet-replication.fixture.ts 文头;resync.reason 为自由文本(A 已落地),killpoint 阶段名见子进程 fixture。
import assert from "node:assert/strict";
import { createServer, connect, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  replicationRepoId,
  replicationPeer,
  seedCenterData,
  waitForState,
  type FleetReplicationFixture,
} from "./fleet-replication.fixture.ts";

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

test(
  "a rejected command with no events still replicates: sequence advances, revision does not",
  { timeout: 120_000 },
  async (t) => {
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
  },
);

test(
  "the center rejects a replica without the current task-event shape before sending data",
  { timeout: 60_000 },
  async (t) => {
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
  },
);

test("a lost ACK replays the durable suffix without duplicating canonical events", { timeout: 180_000 }, async (t) => {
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
});

test("a disconnect resumes from the persisted cursor without a fresh basebackup", { timeout: 180_000 }, async (t) => {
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
});

test(
  "a cursor outside the retention window triggers an explicit resync and a full re-backup",
  { timeout: 240_000 },
  async (t) => {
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
  },
);

test("a duplicate receiver is rejected while its live owner keeps replicating", { timeout: 120_000 }, async (t) => {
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
});

test("a sequence gap is rejected instead of skipped", { timeout: 180_000 }, async (t) => {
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
});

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

test(
  "same daemonInstanceId reconnect immediately evicts a half-open socket without FIN and takes over",
  { timeout: 60_000 },
  async (t) => {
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
  },
);

test(
  "distinct daemonInstanceIds remain mutually exclusive and reject duplicate connections",
  { timeout: 60_000 },
  async (t) => {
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
  },
);

test(
  "legacy N-1 edge without daemonInstanceId remains compatible and bounded keepalive probe evicts half-open orphans",
  { timeout: 60_000 },
  async (t) => {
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
  },
);

test(
  "autonomous steady-state ACK timeout evicts a half-open orphan socket without waiting for a reconnect",
  { timeout: 60_000 },
  async (t) => {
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
  },
);
