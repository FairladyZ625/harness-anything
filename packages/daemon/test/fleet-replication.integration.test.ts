// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 分片 C(测试先行): 进程级 1 中心 + 3 边缘端到端。
// 覆盖:三边缘全量镜像读一致(同一投影、同一 schema/索引);边缘并发写回流中心且每个命令只产生
// 一次 canonical 事件;边缘 doc submit 经中心接纳后对象复制到所有镜像;边缘发起 Agent 派工在中心
// 只出现一次 canonical runtime 事件并复制;撤销节点注册切断其复制会话;中心关闭后边缘本地读仍回答;
// 边缘本地手改停留在工作副本,不进 canonical 事件流。
// 待对齐: 见 fleet-replication.fixture.ts 文件头;runtime 派工帧与节点注册表的 admin 操作沿用现有合同。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_REPLICA_LOG_WINDOW_COMMITS, makeTaskProjectionReader } from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";

import { createNodeRetirement } from "../src/daemon-host/fleet/node-retirement.ts";
import { runFleetReplicaStream } from "../src/daemon-host/fleet/peer.ts";
import { readReplicaGeneration, replicaSharedObjectRoot } from "../src/fleet-sync/fleet/replica-generation.ts";
import { AccessAdminService } from "../src/daemon-host/access-admin-service.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import {
  fleetReplicationFixture,
  replicationRepoId,
  replicationNodes,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";
import { runCut } from "./fixtures/fleet-backup-cut/driver.ts";
import { runLifecycle } from "./fixtures/fleet-backup-cut/lifecycle.ts";
import * as fleetRepositoryReadCases from "./fleet-repository-read.cases.ts";
import * as fleetRepositorySyncCases from "./fleet-repository-sync.cases.ts";

const seededTask = { taskId: "task_e2e0000000000000000000001", executionId: "exe_e2e", title: "End to end" };

const mirrorHead = (ledgerPath: string): number => {
    const db = new DatabaseSync(ledgerPath, { readOnly: true, timeout: 5000 });
    try {
      return (db.prepare("SELECT COALESCE(MAX(revision), 0) AS head FROM event").get() as { head: number }).head;
    } finally {
      db.close();
    }
  },
  mirrorSequence = (ledgerPath: string): number => {
    const db = new DatabaseSync(ledgerPath, { readOnly: true, timeout: 5000 });
    try {
      return (db.prepare("SELECT sequence FROM replication_state WHERE singleton = 1").get() as { sequence: number })
        .sequence;
    } finally {
      db.close();
    }
  },
  mirrorEventRows = (ledgerPath: string, where: string, params: readonly unknown[] = []): unknown[] => {
    const db = new DatabaseSync(ledgerPath, { readOnly: true, timeout: 5000 });
    try {
      return db.prepare(`SELECT * FROM event WHERE ${where}`).all(...params);
    } finally {
      db.close();
    }
  },
  centerEventRows = (
    fixture: ReturnType<typeof fleetReplicationFixture>,
    where: string,
    params: readonly unknown[] = [],
  ): unknown[] => {
    const db = new DatabaseSync(fixture.ledgerPath, { readOnly: true, timeout: 5000 });
    try {
      return db.prepare(`SELECT * FROM event WHERE ${where}`).all(...params);
    } finally {
      db.close();
    }
  },
  tableRows = (databasePath: string): Record<string, unknown[][]> => {
    const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[];
      return Object.fromEntries(
        tables.map(({ name }) => {
          const columns = db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as {
            name: string;
            pk: number;
          }[];
          const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
          const order = (primaryKey.length ? primaryKey : columns).map((column) => `"${column.name}"`).join(", ");
          return [name, db.prepare(`SELECT * FROM "${name}" ORDER BY ${order}`).all()];
        }),
      );
    } finally {
      db.close();
    }
  },
  containsBytes = (dir: string, needle: Buffer): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (containsBytes(full, needle)) return true;
      } else if (entry.isFile() && statSync(full).size >= needle.length && readFileSync(full).equals(needle))
        return true;
    }
    return false;
  },
  sharedObjectRoot = (generationDir: string) =>
    path.join(path.dirname(path.dirname(generationDir)), "objects", "sha256"),
  taskListDigest = (reader: ReturnType<typeof makeTaskProjectionReader>) =>
    reader.withSession((queries) =>
      queries
        .list({})
        .rows.map((row) => `${row.taskId}:${row.updatedAt}`)
        .sort(),
    );

// dec_04A9211B073F29F0FC1E1CA573/CH2: Git publication progress belongs to the host,
// while the replica follows canonical events. A snapshot carries the old outbox;
// streaming must neither publish it nor advance it as a second write authority.
const mirrorOutbox = (databasePath: string) => {
  const { git_outbox, git_outbox_baseline } = tableRows(databasePath);
  return { git_outbox, git_outbox_baseline };
};

/** Compare every canonical/projection table; check host-local outboxes separately. */
const compareDatabase = (centerPath: string, edgePath: string, label: string): void => {
  const {
      replication_log: edgeLog,
      git_outbox: _edgeOutbox,
      git_outbox_baseline: _edgeBaseline,
      ...edgeTables
    } = tableRows(edgePath),
    {
      replication_log: centerLog,
      git_outbox: _centerOutbox,
      git_outbox_baseline: _centerBaseline,
      ...centerTables
    } = tableRows(centerPath);
  assert.deepEqual(edgeTables, centerTables, `${label}: every table row matches center`);
  if (edgeLog === undefined) return;
  // dec_AAEC26DBB6F23BDF80876ABB2C CH2: replicas retain a bounded replication_log window (up to
  // DEFAULT_REPLICA_LOG_WINDOW_COMMITS) so planned Switchover can promote a replica without rotating
  // history even after the center prunes older rows down to its slowest slot ACK. Verify byte-for-byte
  // identity across the shared center-retained range and contiguous bounded retention through `applied`.
  const applied = (edgeTables.replication_state as unknown as readonly { sequence: number }[])[0]!.sequence,
    edgeRows = edgeLog as unknown as readonly {
      sequence: number;
      revision: number;
      outcome_op_id: string | null;
    }[],
    centerRows = (centerLog ?? []) as unknown as readonly {
      sequence: number;
      revision: number;
      outcome_op_id: string | null;
    }[],
    firstRetained = edgeRows[0]?.sequence ?? applied,
    centerFloor = centerRows[0]?.sequence ?? applied,
    overlapStart = Math.max(firstRetained, centerFloor);
  assert.deepEqual(
    edgeRows.filter((row) => row.sequence >= overlapStart && row.sequence <= applied),
    centerRows.filter((row) => row.sequence >= overlapStart && row.sequence <= applied),
    `${label}: every retained edge log row matches the center through its applied position`,
  );
  assert.equal(edgeRows.at(-1)?.sequence, applied);
  assert.ok(
    edgeRows.length >= 1 && edgeRows.length <= DEFAULT_REPLICA_LOG_WINDOW_COMMITS + 1,
    `${label}: edge replication_log stays within the bounded retention window`,
  );
  assert.ok(
    firstRetained >= Math.max(0, applied - DEFAULT_REPLICA_LOG_WINDOW_COMMITS),
    `${label}: edge replication_log floor stays within the bounded retention window`,
  );
  const outcomeIds = new Set(
    ((edgeTables.command_outcome ?? []) as unknown as readonly { op_id: string }[]).map((row) => row.op_id),
  );
  for (let index = 0; index < edgeRows.length; index += 1) {
    const row = edgeRows[index]!;
    if (index > 0) {
      assert.equal(
        row.sequence,
        edgeRows[index - 1]!.sequence + 1,
        `${label}: edge replication_log sequences are contiguous`,
      );
      assert.ok(
        row.revision >= edgeRows[index - 1]!.revision,
        `${label}: edge replication_log revisions are monotonic`,
      );
    }
    if (row.outcome_op_id !== null) {
      assert.ok(
        outcomeIds.has(row.outcome_op_id),
        `${label}: retained edge replication_log row ${row.sequence} references a mirrored command_outcome`,
      );
    }
  }
};

test("three process-level edges hold one consistent mirror of every center read", { timeout: 240_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  const seeded = await seedCenterData(fixture, seededTask);
  await fixture.openCenter();
  const edges = replicationNodes.map((nodeId) => fixture.startEdge(nodeId));
  const installs = await Promise.all(edges.map((edge) => edge.waitForEvent("installed")));
  const installedOutboxes = installs.map((installed) => mirrorOutbox(String(installed.ledgerPath)));
  await Promise.all(
    installs.map((installed, index) =>
      edges[index]!.waitForWhere(
        () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
        "initial convergence",
        90_000,
      ),
    ),
  );
  const centerReader = fixture.centerReader(),
    centerList = taskListDigest(centerReader),
    centerRevision = centerReader.withSession((queries) => queries.readCut().watermark);
  assert.equal(centerRevision, fixture.eventCount());
  const noteBytes = readFileSync(
    path.isAbsolute(seeded.planPath) ? seeded.planPath : path.join(fixture.repo, "harness", seeded.planPath),
  );
  for (const [index, installed] of installs.entries()) {
    const reader = makeTaskProjectionReader({
      rootDir: edges[index]!.root,
      projectionPath: String(installed.projectionPath),
    });
    assert.deepEqual(
      taskListDigest(reader),
      centerList,
      `edge ${edges[index]!.nodeId} lists exactly what the center lists`,
    );
    assert.equal(
      reader.withSession((queries) => queries.readCut().watermark),
      centerRevision,
    );
    reader.close();
    // The whole-repo package carries authored content objects, not only ledger rows.
    assert.ok(
      containsBytes(sharedObjectRoot(String(installed.generationDir)), noteBytes),
      `edge ${edges[index]!.nodeId} mirror holds the seeded note bytes`,
    );
  }
  centerReader.close();
  // Concurrent authored writes from all three edges: each is one canonical event at the center.
  const beforeWrites = fixture.eventCount();
  const written = await Promise.all(
    replicationNodes.map((nodeId, index) =>
      fixture.edgeTaskCommand(nodeId, {
        kind: "task-create",
        taskId: `task_wb${String(index).padStart(2, "0")}0000000000000000000000`,
        title: `write-back from ${nodeId}`,
      }),
    ),
  );
  for (const result of written) assert.equal(result.schema, "fleet.task.result/v1", JSON.stringify(result));
  assert.equal(fixture.eventCount(), beforeWrites + 3, "exactly one canonical event per edge command");
  await Promise.all(
    installs.map((installed, index) =>
      edges[index]!.waitForWhere(
        () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
        "write-back convergence",
        90_000,
      ),
    ),
  );
  for (const installed of installs) {
    const rows = mirrorEventRows(
      String(installed.ledgerPath),
      "json_extract(event_json, '$.payload.task.title') LIKE 'write-back from %'",
    );
    assert.equal(rows.length, 3, "each write-back event appears exactly once on every mirror");
  }
  // A document submitted from one edge lands at the center and replicates to the other two.
  const edgeNote = Buffer.from("# Edge-submitted note\n\nAuthored on edge-two over the wire.\n"),
    submitted = await fixture.edgeDocSubmit("edge-two", `harness/tasks/${seededTask.taskId}/edge-note.md`, edgeNote);
  assert.equal(submitted.schema, "fleet.doc.result/v1", JSON.stringify(submitted));
  assert.equal((submitted as { outcome?: string }).outcome, "applied");
  await Promise.all(
    installs.map((installed, index) =>
      edges[index]!.waitForWhere(
        () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
        "doc submit convergence",
        90_000,
      ),
    ),
  );
  assert.ok(
    containsBytes(sharedObjectRoot(String(installs[0]!.generationDir)), edgeNote),
    "edge-one received the submitted object",
  );
  assert.ok(
    containsBytes(sharedObjectRoot(String(installs[2]!.generationDir)), edgeNote),
    "edge-three received the submitted object",
  );
  // An agent dispatch from an edge is one canonical runtime event, mirrored once everywhere.
  // 待对齐: runtime 派工帧按 A 分片 protocol 落地核对;事件唯一性以 runtimeSessionId 计数。
  // Dispatch identities are derived from the repository dispatch key.
  const dispatchKey = `edge-dispatch-${randomUUID()}`,
    dispatchHash = createHash("sha256").update(`replica-repo\0${dispatchKey}`).digest("hex"),
    runtimeSessionId = `runtime_${dispatchHash.slice(24, 48)}`;
  const peer = await rawPeer(fixture.track, fixture.centerPort(), fixture.cert, "edge-one", "secret-edge-one");
  const metadata = await peer.request({
    schema: "fleet.repo.metadata.get/v1",
    messageId: "metadata",
    repoId: "replica-repo",
  });
  if (metadata.schema !== "fleet.repo.metadata.result/v1") throw new Error(JSON.stringify(metadata));
  const dispatch = await peer.request({
    schema: "fleet.runtime.event/v1",
    messageId: "dispatch",
    writerEpoch: metadata.writerEpoch,
    repoId: "replica-repo",
    opId: `runtime-spawn-${dispatchHash.slice(0, 32)}`,
    eventType: "runtime_dispatch_requested",
    payload: {
      dispatchId: `dispatch_${dispatchHash.slice(0, 24)}`,
      runtimeSessionId,
      instanceId: "runtime-instance-edge",
      installationId: `installation-${seededTask.taskId}`,
      kindId: "codex",
      dispatchKey,
      definitionSnapshotRef: "artifact:runtime-definition/edge",
      definitionSnapshot: {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "runtime-instance-edge",
        installationId: `installation-${seededTask.taskId}`,
        kindId: "codex",
        providerId: "openai",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
    },
    result: null,
    // A task-less dispatch: edge-one holds no lease on the center-started seeded task.
    dispatchContext: { role: null, taskId: null, executionId: null },
  });
  t.diagnostic(`runtime dispatch reply: ${dispatch.schema}`);
  peer.close();
  const bySession = "json_extract(event_json, '$.payload.runtimeSessionId') = ?";
  await waitForState(
    () => centerEventRows(fixture, bySession, [runtimeSessionId]).length === 1,
    "the dispatch to settle as exactly one canonical runtime event",
  );
  await Promise.all(
    installs.map((installed, index) =>
      edges[index]!.waitForWhere(
        () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
        "dispatch convergence",
        90_000,
      ),
    ),
  );
  const settledProjection = fixture.centerReader(),
    settledWatermark = settledProjection.withSession((queries) => queries.readCut().watermark);
  settledProjection.close();
  await Promise.all(
    installs.map((installed) =>
      waitForState(() => {
        const db = new DatabaseSync(String(installed.projectionPath), { readOnly: true, timeout: 5000 });
        try {
          return (
            (
              db.prepare("SELECT watermark FROM projection_meta WHERE singleton=1").get() as
                | { watermark: number }
                | undefined
            )?.watermark >= settledWatermark
          );
        } finally {
          db.close();
        }
      }, `projection watermark ${settledWatermark} on ${installed.nodeId}`),
    ),
  );
  for (const installed of installs) {
    assert.equal(
      mirrorEventRows(String(installed.ledgerPath), bySession, [runtimeSessionId]).length,
      1,
      "the runtime event replicated exactly once to every mirror",
    );
  }
  for (const [index, installed] of installs.entries()) {
    assert.deepEqual(
      mirrorOutbox(String(installed.ledgerPath)),
      installedOutboxes[index],
      "canonical streaming leaves the replica's snapshot outbox untouched",
    );
    compareDatabase(fixture.ledgerPath, String(installed.ledgerPath), "ledger");
    compareDatabase(defaultLifecycleTaskProjectionPath(fixture.repo), String(installed.projectionPath), "projection");
  }
});

test("full mirror comparison covers rejected and no-event commits", { timeout: 180_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  await seedCenterData(fixture, seededTask);
  await fixture.openCenter();
  const edge = fixture.startEdge("edge-one");
  const installed = await edge.waitForEvent("installed");
  const rejected = await fixture.centerRun({
    kind: "task-start",
    taskId: "task_missing00000000000000000000",
    executionId: "exe-missing",
  });
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  await edge.waitForWhere(
    (event) => event.event === "applied" && event.outcomeStatus === "rejected",
    "the rejected no-event outcome to be replicated",
  );
  compareDatabase(fixture.ledgerPath, String(installed.ledgerPath), "rejected ledger");
  compareDatabase(
    defaultLifecycleTaskProjectionPath(fixture.repo),
    String(installed.projectionPath),
    "rejected projection",
  );

  const noEvent = await fixture.centerRun({
    kind: "task-start",
    taskId: seededTask.taskId,
    executionId: seededTask.executionId,
  });
  assert.equal(noEvent.outcome, "no_changes", JSON.stringify(noEvent));
  compareDatabase(fixture.ledgerPath, String(installed.ledgerPath), "no-event ledger");
  compareDatabase(
    defaultLifecycleTaskProjectionPath(fixture.repo),
    String(installed.projectionPath),
    "no-event projection",
  );
});

test("full mirror comparison covers retention-window base-backup resync", { timeout: 240_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t, { retentionWindowCommits: 2 });
  await seedCenterData(fixture, seededTask);
  await fixture.openCenter();
  const lagging = fixture.startEdge("edge-two", { holdAcks: true, retry: true });
  const firstInstall = await lagging.waitForEvent("installed");
  for (let index = 0; index < 6; index += 1) {
    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: `task_resync${String(index).padStart(2, "0")}0000000000000000000`,
      title: "retention pressure",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
  }
  lagging.control({ control: "release-acks" });
  const resync = await lagging.waitForEvent("resync-required", 60_000);
  assert.match(String(resync.reason), /window/u, "the lagging node is told why it must start over");
  await lagging.waitForWhere(
    (event) =>
      event.event === "backup-header" && lagging.events.filter((entry) => entry.event === "backup-header").length > 1,
    "a second base backup after the explicit resync",
    120_000,
  );
  const secondHeader = lagging.lastEvent("backup-header")!;
  assert.ok((secondHeader.position.sequence as number) > (firstInstall.position.sequence as number));
  await lagging.waitForWhere(
    (event) => event.event === "installed" && lagging.events.filter((entry) => entry.event === "installed").length > 1,
    "the replacement generation to be installed",
    120_000,
  );
  const reinstalled = lagging.lastEvent("installed")!;
  await lagging.waitForWhere(
    () => mirrorSequence(String(reinstalled.ledgerPath)) === mirrorSequence(fixture.ledgerPath),
    "re-backup convergence to the center head",
    120_000,
  );
  compareDatabase(fixture.ledgerPath, String(reinstalled.ledgerPath), "resync ledger");
  compareDatabase(
    defaultLifecycleTaskProjectionPath(fixture.repo),
    String(reinstalled.projectionPath),
    "resync projection",
  );
});

test(
  "revoking a node's registration cuts its replication session and erases the local replica",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const viewRoot = path.join(fixture.root, "retired-edge-view");
    const viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-three");
    const controller = new AbortController();
    const applied = Promise.withResolvers<void>();
    const stream = runFleetReplicaStream({
      nodeId: "edge-three",
      credential: "secret-edge-three",
      repoId: replicationRepoId,
      viewRoot,
      port: center.port,
      ca: fixture.cert,
      diskQuotaBytes: 64 * 1024 * 1024,
      readAccessToken: () => fixture.machineAccessToken("edge-three"),
      signal: controller.signal,
      onApplied: () => applied.resolve(),
    });
    const retired = assert.rejects(stream, { code: "node_retired" });
    retired.catch(() => undefined);
    t.after(async () => {
      controller.abort();
      await stream.catch(() => undefined);
    });
    await Promise.race([applied.promise, stream]);
    const original = readReplicaGeneration(viewDir);
    assert.ok(original);
    const replicationStatus = () => center.status().replicas.find((replica) => replica.nodeId === "edge-three");
    assert.equal(replicationStatus()?.connected, true, "the installed edge owns a live replication session");
    fixture.owners.keycloak.accessAdmin("person-local");
    const admin = new AccessAdminService(createIdentitySession(fixture.userRoot), fixture.userRoot, {
        nodeRetirement: createNodeRetirement({
          stateRoot: fixture.stateRoot,
          center: () => center,
          repositories: () => fixture.host.status().repos,
        }),
      }),
      listed = (await admin.run({ operation: "node-list", operationId: randomUUID() })) as {
        nodes: { nodeId: string; version: string }[];
      },
      target = listed.nodes.find((node) => node.nodeId === "edge-three");
    assert.ok(target, `edge-three is registered: ${JSON.stringify(listed)}`);
    const removed = await admin.run({
      operation: "node-unregister",
      confirm: true,
      force: true,
      operationId: randomUUID(),
      nodeId: "edge-three",
      expectedVersion: target.version,
    });
    assert.equal((removed as { ok?: boolean }).ok, true, JSON.stringify(removed));
    await retired;
    assert.equal(readReplicaGeneration(viewDir), null);
    assert.equal(existsSync(original.rootDir), false);
    assert.equal(existsSync(replicaSharedObjectRoot(viewDir)), false);
    // Observe the center's socket-close state, not whether the child process reported a terminal error.
    await waitForState(
      () => replicationStatus() === undefined,
      () =>
        `edge-three replication session is still connected after unregister; status=${JSON.stringify(replicationStatus())}`,
    );
    const rejected = await rawPeer(fixture.track, center.port, fixture.cert, "edge-three", "secret-edge-three").then(
      (peer) => peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "after-cut", repoId: "replica-repo" }),
      (error) => `connect-failed:${String(error)}`,
    );
    t.diagnostic(`post-revoke session state: ${typeof rejected === "string" ? rejected : rejected.schema}`);
    assert.ok(
      typeof rejected === "string"
        ? rejected.includes("authentication_failed")
        : rejected.schema === "fleet.error/v1" && rejected.code === "authentication_failed",
      `a new request from the unregistered node is rejected: ${JSON.stringify(rejected)}`,
    );
  },
);

test(
  "edge-local edits stay working-copy candidates and the center answers reads while it is down for edges",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    const center = await fixture.openCenter();
    const edge = fixture.startEdge("edge-one");
    const installed = await edge.waitForEvent("installed");
    await edge.waitForWhere(() => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(), "convergence");
    // A hand edit in the edge's work tree never becomes a canonical event on its own.
    const localEdit = path.join(edge.viewRoot, "harness", "tasks", seededTask.taskId, "local-note.md");
    mkdirSync(path.dirname(localEdit), { recursive: true });
    writeFileSync(localEdit, "# Local edit\n\nNever submitted through the center.\n");
    const headBeforeEdit = fixture.eventCount();
    const control = await fixture.edgeTaskCommand("edge-two", {
      kind: "task-create",
      taskId: `task_ctrl00000000000000000000001`,
      title: "positive control while edge-one holds a local edit",
    });
    assert.equal(control.schema, "fleet.task.result/v1", JSON.stringify(control));
    await edge.waitForWhere(
      () => mirrorHead(String(installed.ledgerPath)) === fixture.eventCount(),
      "the control write replicates past the local edit",
      90_000,
    );
    assert.equal(fixture.eventCount(), headBeforeEdit + 1, "only the control write reached the canonical stream");
    assert.equal(existsSync(path.join(fixture.repo, "harness", "tasks", seededTask.taskId, "local-note.md")), false);
    // With the center closed, edge-local reads still answer from the installed generation.
    await center.close();
    const offline = makeTaskProjectionReader({ rootDir: edge.root, projectionPath: String(installed.projectionPath) });
    const rows = offline.withSession((queries) => queries.list({}).rows);
    assert.ok(
      rows.some((row) => row.taskId === seededTask.taskId),
      "the offline edge keeps serving full-mirror reads",
    );
    offline.close();
  },
);

// Consolidated from fleet-backup-cut.integration.test.ts
test("a stationary first replica pins one accepted and projected cut", { timeout: 120_000 }, (t) =>
  runCut(t, "stationary"),
);
test("a first replica preserves one cut across a real center write between SELECTs", { timeout: 120_000 }, (t) =>
  runCut(t, "between-selects"),
);
test("a real center write after pinning preserves first replica catch-up", { timeout: 120_000 }, (t) =>
  runCut(t, "after-pinned"),
);
test("a cancelled backup queue waiter never starts a worker or occupies the write queue", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "queued-abort"),
);
test("a failure before pinning preserves its error and leaves the write queue free", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "before-pinned-failure"),
);
test(
  "an archive failure after pinning preserves its error and leaves the write queue free",
  { timeout: 120_000 },
  (t) => runLifecycle(t, "after-pinned-failure"),
);
test("cancelling a pinned archive stops its worker and leaves the write queue free", { timeout: 120_000 }, (t) =>
  runLifecycle(t, "after-pinned-abort"),
);

// Consolidated from fleet-repository-read.integration.test.ts
test(
  "viewer GUI reads page from a replica cut and withhold it after the next sync reports revocation",
  { timeout: 120_000 },
  fleetRepositoryReadCases.case_1,
);
test(
  "G11 authorization ancestry reads only projected task identity, never assembled runtime content",
  fleetRepositoryReadCases.case_2,
);
test(
  "G11 selective disclosure: task-scoped and work-scoped principals read only authorized task artifacts/context/read-set; cross-task and nonexistent reads fail closed without existence disclosure",
  { timeout: 60_000 },
  fleetRepositoryReadCases.case_3,
);

// Consolidated from fleet-repository-sync.integration.test.ts
test("Fleet repository sync", fleetRepositorySyncCases.case_1);
