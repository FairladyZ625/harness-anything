// harness-test-tier: integration
// dec_9284BD6119D453EEECEED62450 分片 C(测试先行): replica generation 的安装与生命周期。
// 覆盖:不支持 projection schema 返回版本错误且不反复下载同一个打不开的包;校验通过后、指针切换前
// 崩溃只留下旧完整代或无代(未发布暂存不是可读状态);旧 reader 持有句柄期间新代原子发布,旧代在
// reader 关闭后才回收。
// 待对齐: 见 fleet-replication.fixture.ts 文件头;generation 目录与 current 指针的布局名按
// replica-generation.ts 落地核对,本文件只经 installed 事件报告的路径观察,不硬编码布局。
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
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { threadId, Worker } from "node:worker_threads";
import { createZstdCompress } from "node:zlib";
import * as tar from "tar";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  BASE_BACKUP_ARCHIVE_ROOT,
  makeTaskProjection,
  makeTaskProjectionReader,
  openSqliteEventStore,
  startBaseBackup,
  type ReplicationPosition,
} from "@harness-anything/storage";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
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
  revokeReplicaView,
  withReplicaGeneration,
  type ReplicaStagingCheckpoint,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { createStreamingZstdUnpacker } from "../src/fleet-sync/fleet/replica-stream-unpack.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

import {
  fakeReplicationCenter,
  fleetReplicationFixture,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";

const seededTask = { taskId: "task_gen0000000000000000000001", executionId: "exe_gen", title: "Generations" };

test("an unsupported projection schema is a version error, not a download loop", { timeout: 120_000 }, async (t) => {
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
});

test(
  "a crash between package verification and pointer switch leaves no readable generation",
  { timeout: 180_000 },
  async (t) => {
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
  },
);

test(
  "an old reader keeps its generation while a new one publishes, and is recycled after close",
  { timeout: 240_000 },
  async (t) => {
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
  },
);

const quarantineRepoId = "replica-quarantine-repo";

test("quarantine locks reads durably, retains the generation through TTL, and leaves explicit revoke immediate", async (t) => {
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
});

test("a reconnect attempt collects expired data even if it cannot reach the center", async (t) => {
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
});

test("an admitted resume-only stream quarantines a subsequent authorization resync", async (t) => {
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
});

test("an accepted recovery handshake clears quarantine and advertises the same WAL position without basebackup", async (t) => {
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
          if (received === 1) return { type: "replica.accept", taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION };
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
});

test("repo-cell proxy rejects direct edge replica reads while the durable quarantine marker exists", async (t) => {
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
});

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

test("installReplicaGeneration executes off the main thread without stalling the event loop", async (t) => {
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
});

test("resumable staging preserves valid <sha256>.staging across discardStaging and skips existing immutable objects", async (t) => {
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
});

test("createStreamingZstdUnpacker does not ABORT_ERR when tar EOF arrives before finish() and still rejects quota violations", async (t) => {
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
});
