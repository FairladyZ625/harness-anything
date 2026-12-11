// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import * as tar from "tar";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  openReplicationSlots,
  type BaseBackupMetadata,
  type BaseBackupObjectEntry,
  type ReplicationPosition,
} from "@harness-anything/storage";
import {
  BASEBACKUP_V4_CAPABILITY,
  REPLICATION_BINARY_CHUNK_BYTES,
  OBJECT_SYNC_PIPELINE_CAPABILITY,
  REPLICATION_OBJECT_MANIFEST_BATCH,
  REPLICATION_OBJECT_MANIFEST_BATCH_V3,
  ReplicationDecoder,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
  serializeReplicationWireFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";
import {
  formatReplicaSyncProgressHint,
  readReplicaHealth,
  recordReplicaHealth,
  subscribeReplicaHealthChange,
  type ReplicaSyncProgress,
} from "../src/fleet-sync/fleet/replica-health.ts";
import { runWalReceiver, type ReplicationTarget } from "../src/daemon-host/fleet/walreceiver.ts";
import { runWalSender, type ReplicationSource } from "../src/daemon-host/fleet/walsender.ts";
import { withEdgeReadModel } from "../src/daemon-host/fleet-edge-task-read.ts";
import {
  daemonProtocolError,
  validateDaemonProtocolError,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";

function createWirePeerPair(
  onEdgeToCenter?: (frame: ReplicationFrame) => void,
  options?: {
    readonly mutateCenterFrame?: (frame: ReplicationFrame) => ReplicationFrame;
    readonly onCenterToEdge?: (frame: ReplicationFrame) => void;
  },
): {
  readonly centerPeer: ReplicationPeer;
  readonly edgePeer: ReplicationPeer;
} {
  const edgeDecoder = new ReplicationDecoder();
  const centerDecoder = new ReplicationDecoder();
  const toEdge: ReplicationFrame[] = [];
  const toCenter: ReplicationFrame[] = [];
  const edgeWaiters: Array<{ resolve: (f: ReplicationFrame) => void; reject: (e: unknown) => void }> = [];
  const centerWaiters: Array<{ resolve: (f: ReplicationFrame) => void; reject: (e: unknown) => void }> = [];
  const makeReceive =
    (queue: ReplicationFrame[], waiters: typeof edgeWaiters) =>
    async (signal?: AbortSignal): Promise<ReplicationFrame> => {
      signal?.throwIfAborted();
      const next = queue.shift();
      if (next) return next;
      return new Promise<ReplicationFrame>((resolve, reject) => {
        const onAbort = () => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal?.reason ?? new Error("aborted"));
        };
        const waiter = {
          resolve: (frame: ReplicationFrame) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(frame);
          },
          reject: (error: unknown) => {
            signal?.removeEventListener("abort", onAbort);
            reject(error);
          },
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(waiter);
      });
    };
  const makeSend =
    (
      decoder: ReplicationDecoder,
      queue: ReplicationFrame[],
      waiters: typeof edgeWaiters,
      hook?: (frame: ReplicationFrame) => void,
      mutate?: (frame: ReplicationFrame) => ReplicationFrame,
    ) =>
    async (frame: ReplicationFrame): Promise<void> => {
      const effective = mutate ? mutate(frame) : frame;
      const wire = serializeReplicationWireFrame(effective);
      const wireBuf = typeof wire === "string" ? Buffer.from(wire) : wire;
      hook?.(effective);
      for (const decoded of decoder.push(wireBuf)) {
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(decoded);
        else queue.push(decoded);
      }
    };
  return {
    centerPeer: {
      send: makeSend(edgeDecoder, toEdge, edgeWaiters, options?.onCenterToEdge, options?.mutateCenterFrame),
      receive: makeReceive(toCenter, centerWaiters),
    },
    edgePeer: {
      send: makeSend(centerDecoder, toCenter, centerWaiters, onEdgeToCenter),
      receive: makeReceive(toEdge, edgeWaiters),
    },
  };
}

test("withEdgeReadModel exposes replica_syncing with structured progress only during active healthy bootstrap", (t) => {
  const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-edge-sync-read-"));
  t.after(() => removeTempRepository(viewRoot));
  const repoId = "repo-sync";
  const nodeId = "edge-air";
  const viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  mkdirSync(viewDir, { recursive: true });

  // Negative control 1: no syncProgress -> replica_unavailable.
  assert.throws(
    () => withEdgeReadModel({ viewRoot, repoId, nodeId, principalId: "person_zeyu" }, () => "ok"),
    (err: unknown) => (err as { code?: string }).code === "replica_unavailable",
  );

  // Active objects pack bootstrap -> replica_syncing + structured syncProgress + wire validation.
  const nowMs = Date.parse("2026-11-23T03:00:00.000Z");
  const progress: ReplicaSyncProgress = {
    step: "objects",
    receivedBytes: 12 * 1024 * 1024,
    totalBytes: 20 * 1024 * 1024,
    receivedObjects: 3,
    totalObjects: 5,
    updatedAt: new Date(nowMs - 5_000).toISOString(),
  };
  recordReplicaHealth(viewDir, { syncProgress: progress });

  let caughtError: unknown = null;
  assert.throws(
    () =>
      withEdgeReadModel(
        { viewRoot, repoId, nodeId, principalId: "person_zeyu" },
        () => "ok",
        () => nowMs,
      ),
    (err: unknown) => {
      caughtError = err;
      return (err as { code?: string }).code === "replica_syncing";
    },
  );
  const errorResult = daemonProtocolError(
    "repo.tasks.list",
    "replica_syncing",
    (caughtError as Error).message,
    undefined,
    caughtError,
  );
  assert.deepEqual(validateDaemonProtocolError(errorResult), []);
  assert.deepEqual(errorResult.error.syncProgress, progress);
  assert.match(errorResult.rejectionExplanation ?? "", /objects · 3\/5 objects · 12\.0 MiB \/ 20\.0 MiB \(60%\)/);

  // Malformed syncProgress is rejected by protocol validator.
  assert.notEqual(
    validateDaemonProtocolError({
      ...errorResult,
      error: { code: "replica_syncing", syncProgress: { ...progress, step: "bogus" } },
    }).length,
    0,
  );

  // Negative control 2: stale syncProgress (> 120s old) falls back to replica_unavailable.
  assert.throws(
    () =>
      withEdgeReadModel(
        { viewRoot, repoId, nodeId, principalId: "person_zeyu" },
        () => "ok",
        () => nowMs + 180_000,
      ),
    (err: unknown) => (err as { code?: string }).code === "replica_unavailable",
  );

  // Negative control 3: explicit syncFailure wins over syncProgress -> replica_unavailable.
  recordReplicaHealth(viewDir, {
    syncFailure: { code: "checksum_mismatch", message: "pack sha256 mismatch" },
    syncProgress: progress,
  });
  assert.throws(
    () =>
      withEdgeReadModel(
        { viewRoot, repoId, nodeId, principalId: "person_zeyu" },
        () => "ok",
        () => nowMs,
      ),
    (err: unknown) => (err as { code?: string }).code === "replica_unavailable",
  );
});

test("walreceiver publishes basebackup, installing, and projecting progress into replica-health.json and clears on ack", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-wal-progress-"));
  const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(root);
  });

  const archiveDir = path.join(root, "center-archive");
  mkdirSync(archiveDir, { recursive: true });
  const archiveFile = path.join(archiveDir, "base.tar.gz");
  const bytes = randomBytes(REPLICATION_BINARY_CHUNK_BYTES + 512);
  writeFileSync(archiveFile, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const metadata: BaseBackupMetadata = {
    schema: "fleet-basebackup/v3",
    readerProfile: { personId: "person_zeyu", nodeId: "edge-air" },
    repoId: "repo-wal-progress",
    position: { history: "hist-1", sequence: 4, revision: 4 },
    ledgerGeneration: 1,
    projectionSchema: 1,
  };

  const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge-air" }, metadata.position.history);

  const viewDir = path.join(root, "repos", metadata.repoId, "views", "edge-air");
  const stagingDir = path.join(viewDir, "staging");
  const observedSteps: string[] = [];
  let installedPosition: ReplicationPosition | null = null;
  const abort = new AbortController();

  const target: ReplicationTarget = {
    position: () => installedPosition,
    install: async () => {
      const duringInstall = readReplicaHealth(viewDir).syncProgress;
      if (duringInstall) observedSteps.push(duringInstall.step);
      installedPosition = metadata.position;
    },
    apply: () => undefined,
    installObject: async () => undefined,
    project: async () => {
      const duringProject = readReplicaHealth(viewDir).syncProgress;
      if (duringProject) observedSteps.push(duringProject.step);
    },
  };

  const source: ReplicationSource = {
    read: () => null,
    wait: async () => undefined,
    acknowledged: async () => undefined,
    backup: async () => ({
      metadata,
      file: archiveFile,
      size: bytes.byteLength,
      sha256,
      mode: "monolithic",
      snapshotId: "snap-progress-1",
      resumeOffset: 0,
      release: async () => undefined,
    }),
    object: async function* () {},
  };

  const pair = createWirePeerPair((frame) => {
    if (frame.type === "replica.ack") abort.abort(new Error("done"));
  });
  let chunkSeen = false;
  const wrappedEdgePeer: ReplicationPeer = {
    send: (frame) => pair.edgePeer.send(frame),
    receive: async (signal) => {
      const frame = await pair.edgePeer.receive(signal);
      if (frame.type === "replica.backup.end" && !chunkSeen) {
        chunkSeen = true;
        const duringTransfer = readReplicaHealth(viewDir).syncProgress;
        if (duringTransfer) observedSteps.push(duringTransfer.step);
      }
      return frame;
    },
  };

  await pair.centerPeer.send({
    type: "replica.accept",
    centerBuildCommit: "test",
    taskEventShapeVersion: 1,
    capabilities: [SNAPSHOT_RESUME_CAPABILITY, SNAPSHOT_BINARY_WIRE_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY],
  });

  await Promise.allSettled([
    runWalSender({
      peer: pair.centerPeer,
      slots,
      lease,
      source,
      signal: abort.signal,
    }),
    runWalReceiver({
      peer: wrappedEdgePeer,
      repoId: metadata.repoId,
      target,
      directory: stagingDir,
      quotaBytes: 64 * 1024 * 1024,
      maxBufferedBytes: 1024 * 1024,
      signal: abort.signal,
    }),
  ]);

  assert.deepEqual(observedSteps, ["basebackup", "installing", "projecting"]);
  assert.equal(readReplicaHealth(viewDir).syncProgress, null);
});

test("formatReplicaSyncProgressHint reports received objects and bytes without fake percentage when global totals are unknown", () => {
  const hintWithBytes = formatReplicaSyncProgressHint({
    step: "objects",
    receivedBytes: 1536 * 1024,
    totalBytes: null,
    receivedObjects: 1_500,
    updatedAt: "2026-11-29T00:00:00.000Z",
  });
  assert.equal(hintWithBytes, "Initial edge replica sync in progress (objects · 1500 objects · 1.5 MiB).");
  assert.doesNotMatch(hintWithBytes, /%/u);

  const hintZeroBytes = formatReplicaSyncProgressHint({
    step: "objects",
    receivedBytes: 0,
    totalBytes: null,
    receivedObjects: 0,
    updatedAt: "2026-11-29T00:00:00.000Z",
  });
  assert.equal(hintZeroBytes, "Initial edge replica sync in progress (objects · 0 objects).");
  assert.doesNotMatch(hintZeroBytes, /%/u);
});

test("multi-page split-object sync locks global totals from page 1 for new center and hides unknown denominator during done=false for legacy center", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-multipage-progress-"));
  const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(root);
  });

  // 1,250 objects across 3 v3 manifest pages (500 + 500 + 250).
  const objectCount = REPLICATION_OBJECT_MANIFEST_BATCH_V3 * 2 + 250;
  const blobs = new Map<string, Buffer>();
  const entries: BaseBackupObjectEntry[] = [];
  for (let i = 0; i < objectCount; i += 1) {
    const body = Buffer.from(`obj-${String(i).padStart(5, "0")}-payload`);
    const digest = createHash("sha256").update(body).digest("hex");
    blobs.set(digest, body);
    entries.push({ sha256: digest, size: body.byteLength });
  }
  const expectedTotalBytes = entries.reduce((sum, entry) => sum + 72 + entry.size, 0);

  const archiveFile = path.join(root, "base-split.tar.gz");
  const archiveBytes = randomBytes(1024);
  writeFileSync(archiveFile, archiveBytes);
  const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

  const runScenario = async (mode: "modern-center" | "legacy-center") => {
    const nodeId = `edge-${mode}`;
    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v3",
      readerProfile: { personId: "person_zeyu", nodeId },
      repoId: `repo-${mode}`,
      position: { history: `hist-${mode}`, sequence: 5, revision: 5 },
      ledgerGeneration: 3,
      projectionSchema: 1,
    };
    const lease = slots.claim({ repoId: metadata.repoId, nodeId }, metadata.position.history);
    const viewDir = path.join(root, "repos", metadata.repoId, "views", nodeId);
    const stagingDir = path.join(viewDir, "staging");
    const abort = new AbortController();

    let manifestPagesReceived = 0;
    let lastManifestDone = false;
    const snapshots: Array<{ readonly page: number; readonly done: boolean; readonly progress: ReplicaSyncProgress }> =
      [];
    const unsubscribe = subscribeReplicaHealthChange(viewDir, () => {
      const progress = readReplicaHealth(viewDir).syncProgress;
      if (progress?.step === "objects") {
        snapshots.push({ page: manifestPagesReceived, done: lastManifestDone, progress });
      }
    });

    const pair = createWirePeerPair(
      (frame) => {
        if (frame.type === "replica.ack") abort.abort(new Error("done"));
      },
      {
        mutateCenterFrame: (frame) => {
          if (mode === "legacy-center" && frame.type === "replica.objects.manifest") {
            // Simulate a legacy center (e.g. 47e1f5f8028f) that never sends global totals.
            return { type: "replica.objects.manifest", entries: frame.entries, done: frame.done };
          }
          return frame;
        },
      },
    );
    const wrappedEdgePeer: ReplicationPeer = {
      send: (frame) => pair.edgePeer.send(frame),
      receive: async (signal) => {
        const frame = await pair.edgePeer.receive(signal);
        if (frame.type === "replica.objects.manifest") {
          manifestPagesReceived += 1;
          lastManifestDone = frame.done;
        }
        return frame;
      },
    };

    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async () => ({
        metadata,
        file: archiveFile,
        size: archiveBytes.byteLength,
        sha256: archiveSha,
        mode: "split",
        objects: entries,
        objectCount: entries.length,
        snapshotId: `snap-${mode}`,
        resumeOffset: 0,
        release: async () => undefined,
      }),
      object: async function* (hash) {
        yield blobs.get(hash)!;
      },
    };

    await pair.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: mode,
      taskEventShapeVersion: 1,
      capabilities: [
        SNAPSHOT_RESUME_CAPABILITY,
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        OBJECT_SYNC_PIPELINE_CAPABILITY,
      ],
    });
    let installedPos: ReplicationPosition | null = null;
    try {
      await Promise.allSettled([
        runWalSender({ peer: pair.centerPeer, slots, lease, source, signal: abort.signal }),
        runWalReceiver({
          peer: wrappedEdgePeer,
          repoId: metadata.repoId,
          target: {
            position: () => installedPos,
            install: async () => {
              installedPos = metadata.position;
            },
            apply: () => undefined,
            installObject: async () => undefined,
            project: async () => undefined,
          },
          directory: stagingDir,
          quotaBytes: 64 * 1024 * 1024,
          maxBufferedBytes: 1024 * 1024,
          signal: abort.signal,
        }),
      ]);
    } finally {
      unsubscribe();
    }
    return { manifestPagesReceived, snapshots };
  };

  // Scenario 1: Modern center sends global totals on every manifest page.
  const modern = await runScenario("modern-center");
  assert.equal(modern.manifestPagesReceived, 3, "1,250 objects span 3 v3 manifest pages");
  assert.ok(modern.snapshots.length >= 6, "modern center emits progress snapshots across all 3 pages");
  let prevPct = -1;
  let prevObjects = -1;
  for (const sample of modern.snapshots) {
    assert.equal(sample.progress.totalObjects, objectCount, "denominator locks to global totalObjects from page 1");
    assert.equal(sample.progress.totalBytes, expectedTotalBytes, "denominator locks to global totalBytes from page 1");
    const pct = Math.floor((sample.progress.receivedBytes / sample.progress.totalBytes!) * 100);
    assert.ok(pct >= prevPct, `percentage must be monotonic (${prevPct}% -> ${pct}%)`);
    assert.ok(
      (sample.progress.receivedObjects ?? 0) >= prevObjects,
      `receivedObjects must be monotonic (${prevObjects} -> ${sample.progress.receivedObjects})`,
    );
    if (!sample.done) {
      assert.ok(pct < 99, `must not show false >=99% while manifest.done===false (page=${sample.page}, pct=${pct}%)`);
    }
    prevPct = pct;
    prevObjects = sample.progress.receivedObjects ?? 0;
  }
  assert.equal(modern.snapshots.at(-1)!.progress.receivedObjects, objectCount);
  assert.equal(modern.snapshots.at(-1)!.progress.receivedBytes, expectedTotalBytes);

  // Scenario 2: Legacy center omits global totals -> done===false hides unknown denominator (no fake 99%).
  const legacy = await runScenario("legacy-center");
  assert.equal(legacy.manifestPagesReceived, 3, "legacy center also sends 3 v3 manifest pages");
  const unfinishedSnapshots = legacy.snapshots.filter((sample) => !sample.done);
  const finalPageSnapshots = legacy.snapshots.filter((sample) => sample.done);
  // object-sync-pipeline/v1 reads the done manifest before earlier packs finish, so fewer
  // progress events are stamped done=false than the old lockstep schedule. The events that
  // remain must still hide the unknown denominator.
  assert.ok(unfinishedSnapshots.length >= 2, "must observe multiple snapshots while manifest.done===false");
  assert.ok(finalPageSnapshots.length >= 2, "must observe snapshots on final manifest page");
  for (const sample of unfinishedSnapshots) {
    assert.equal(sample.progress.totalBytes, null, "legacy center done===false must report totalBytes=null");
    assert.equal(
      sample.progress.totalObjects,
      undefined,
      "legacy center done===false must not fabricate cumulative page totalObjects",
    );
    const hint = formatReplicaSyncProgressHint(sample.progress);
    assert.doesNotMatch(hint, /%/u, `legacy center done===false hint must not render fake percentage: ${hint}`);
    assert.match(hint, new RegExp(`${sample.progress.receivedObjects} objects`, "u"));
  }
  assert.equal(finalPageSnapshots.at(-1)!.progress.totalObjects, objectCount);
  assert.equal(finalPageSnapshots.at(-1)!.progress.receivedObjects, objectCount);
  assert.equal(finalPageSnapshots.at(-1)!.progress.totalBytes, expectedTotalBytes);
  assert.equal(finalPageSnapshots.at(-1)!.progress.receivedBytes, expectedTotalBytes);
});

test("fleet-basebackup/v4 multi-page sync locks denominator to hot set only and counts reused local objects without drift", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-v4-multipage-progress-"));
  const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(root);
  });

  // Build a minimal valid v4 zstd tar archive.
  const payloadDir = path.join(root, "v4-payload");
  mkdirSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT), { recursive: true });
  writeFileSync(path.join(payloadDir, "backup.json"), JSON.stringify({ ok: true }));
  const rawTar = path.join(root, "v4.tar");
  await tar.create({ file: rawTar, cwd: payloadDir, portable: true, strict: true }, [
    "backup.json",
    BASE_BACKUP_ARCHIVE_ROOT,
  ]);
  const zstdBytes = zstdCompressSync(readFileSync(rawTar));
  const archiveFile = path.join(root, "v4.tar.zst");
  writeFileSync(archiveFile, zstdBytes);
  const archiveSha = createHash("sha256").update(zstdBytes).digest("hex");

  // 3 v4 manifest pages (4096 + 4096 + 108 = 8,300 total objects): 508 hot + 7,792 deferred cold.
  const hotPerPage = 200;
  const totalObjectsAll = REPLICATION_OBJECT_MANIFEST_BATCH * 2 + 108;
  const blobs = new Map<string, Buffer>();
  const entries: BaseBackupObjectEntry[] = [];
  const hotEntries: BaseBackupObjectEntry[] = [];
  for (let i = 0; i < totalObjectsAll; i += 1) {
    const pageIndex = Math.floor(i / REPLICATION_OBJECT_MANIFEST_BATCH);
    const offsetInPage = i % REPLICATION_OBJECT_MANIFEST_BATCH;
    const isHot = pageIndex < 3 && offsetInPage < hotPerPage && hotEntries.length < hotPerPage * 3;
    if (isHot) {
      const body = Buffer.from(`hot-${String(i).padStart(5, "0")}-body`);
      const digest = createHash("sha256").update(body).digest("hex");
      blobs.set(digest, body);
      const entry: BaseBackupObjectEntry = { sha256: digest, size: body.byteLength, tier: "hot" };
      entries.push(entry);
      hotEntries.push(entry);
    } else {
      const digest = createHash("sha256").update(`cold-${i}`).digest("hex");
      entries.push({ sha256: digest, size: 128 * 1024, tier: "cold" });
    }
  }
  const expectedHotObjects = hotEntries.length;
  const expectedHotBytes = hotEntries.reduce((sum, entry) => sum + 72 + entry.size, 0);

  const metadata: BaseBackupMetadata = {
    schema: "fleet-basebackup/v4",
    readerProfile: { personId: "person_zeyu", nodeId: "edge-v4-mp" },
    repoId: "repo-v4-mp",
    position: { history: "hist-v4-mp", sequence: 8, revision: 8 },
    ledgerGeneration: 3,
    projectionSchema: 1,
  };
  const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge-v4-mp" }, metadata.position.history);
  const viewDir = path.join(root, "repos", metadata.repoId, "views", "edge-v4-mp");
  const stagingDir = path.join(viewDir, "staging");

  // Pre-seed 100 hot objects in an earlier generation to verify local reuse advances progress to 100%.
  const reusedCount = 100;
  for (let i = 0; i < reusedCount; i += 1) {
    const entry = hotEntries[i]!;
    const cachedPath = path.join(
      viewDir,
      "generations",
      "gen-prev",
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      "3",
      "objects",
      "sha256",
      entry.sha256.slice(0, 2),
      entry.sha256.slice(2),
    );
    mkdirSync(path.dirname(cachedPath), { recursive: true });
    writeFileSync(cachedPath, blobs.get(entry.sha256)!);
  }

  let manifestPages = 0;
  const snapshots: ReplicaSyncProgress[] = [];
  const unsubscribe = subscribeReplicaHealthChange(viewDir, () => {
    const progress = readReplicaHealth(viewDir).syncProgress;
    if (progress?.step === "objects") snapshots.push(progress);
  });

  const abort = new AbortController();
  const pair = createWirePeerPair((frame) => {
    if (frame.type === "replica.ack") abort.abort(new Error("done"));
  });
  const wrappedEdgePeer: ReplicationPeer = {
    send: (frame) => pair.edgePeer.send(frame),
    receive: async (signal) => {
      const frame = await pair.edgePeer.receive(signal);
      if (frame.type === "replica.objects.manifest") manifestPages += 1;
      return frame;
    },
  };

  const sentOverWire: string[] = [];
  const source: ReplicationSource = {
    read: () => null,
    wait: async () => undefined,
    acknowledged: async () => undefined,
    backup: async () => ({
      metadata,
      file: archiveFile,
      size: zstdBytes.byteLength,
      sha256: archiveSha,
      mode: "split",
      objects: entries,
      objectCount: entries.length,
      snapshotId: "snap-v4-mp",
      resumeOffset: 0,
      release: async () => undefined,
    }),
    object: async function* (hash) {
      sentOverWire.push(hash);
      yield blobs.get(hash)!;
    },
  };

  await pair.centerPeer.send({
    type: "replica.accept",
    centerBuildCommit: "v4-center",
    taskEventShapeVersion: 1,
    capabilities: [
      SNAPSHOT_RESUME_CAPABILITY,
      SNAPSHOT_BINARY_WIRE_CAPABILITY,
      SNAPSHOT_OBJECT_PACK_CAPABILITY,
      BASEBACKUP_V4_CAPABILITY,
      OBJECT_SYNC_PIPELINE_CAPABILITY,
    ],
  });
  let installedPos: ReplicationPosition | null = null;
  try {
    await Promise.allSettled([
      runWalSender({ peer: pair.centerPeer, slots, lease, source, signal: abort.signal }),
      runWalReceiver({
        peer: wrappedEdgePeer,
        repoId: metadata.repoId,
        target: {
          generationsDir: path.join(viewDir, "generations"),
          position: () => installedPos,
          install: async () => {
            installedPos = metadata.position;
          },
          apply: () => undefined,
          installObject: async () => undefined,
          project: async () => undefined,
        },
        directory: stagingDir,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: abort.signal,
      }),
    ]);
  } finally {
    unsubscribe();
  }

  assert.equal(manifestPages, 3, "8,300 objects span 3 v4 manifest pages");
  assert.equal(sentOverWire.length, expectedHotObjects - reusedCount, "only non-reused hot blobs are sent over wire");
  assert.ok(snapshots.length >= 6);
  for (const progress of snapshots) {
    assert.equal(progress.totalObjects, expectedHotObjects, "v4 denominator must equal hot-set count, not 8,300");
    assert.equal(progress.totalBytes, expectedHotBytes, "v4 byte denominator must equal hot-set bytes only");
  }
  assert.equal(snapshots[0]!.receivedObjects, reusedCount, "first page accounts for locally reused hot objects");
  assert.equal(snapshots.at(-1)!.receivedObjects, expectedHotObjects, "final snapshot reaches 100% of hot set");
  assert.equal(snapshots.at(-1)!.receivedBytes, expectedHotBytes, "final snapshot reaches 100% of hot bytes");
});

test("walsender omits totalObjects and totalBytes from replica.objects.manifest when edge lacks object-manifest-totals/v1", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-legacy-edge-manifest-"));
  const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(root);
  });

  const archiveFile = path.join(root, "base.tar.gz");
  const archiveBytes = randomBytes(256);
  writeFileSync(archiveFile, archiveBytes);
  const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");
  const metadata: BaseBackupMetadata = {
    schema: "fleet-basebackup/v3",
    readerProfile: { personId: "person_zeyu", nodeId: "legacy-edge" },
    repoId: "repo-legacy-edge",
    position: { history: "hist-legacy-edge", sequence: 2, revision: 2 },
    ledgerGeneration: 3,
    projectionSchema: 1,
  };
  const lease = slots.claim({ repoId: metadata.repoId, nodeId: "legacy-edge" }, metadata.position.history);
  const objBody = Buffer.from("legacy-edge-object");
  const objSha = createHash("sha256").update(objBody).digest("hex");
  const sentManifestRawKeys: string[][] = [];
  const abort = new AbortController();
  const pair = createWirePeerPair(undefined, {
    onCenterToEdge: (frame) => {
      if (frame.type === "replica.objects.manifest") {
        sentManifestRawKeys.push(Object.keys(frame).sort());
      }
    },
  });
  const source: ReplicationSource = {
    read: () => null,
    wait: async () => undefined,
    acknowledged: async () => undefined,
    backup: async () => ({
      metadata,
      file: archiveFile,
      size: archiveBytes.byteLength,
      sha256: archiveSha,
      mode: "split",
      objects: [{ sha256: objSha, size: objBody.byteLength }],
      objectCount: 1,
      release: async () => undefined,
    }),
    object: async function* () {
      yield objBody;
    },
  };

  const sender = runWalSender({ peer: pair.centerPeer, slots, lease, source, signal: abort.signal });
  await pair.edgePeer.send({
    type: "replica.start",
    repoId: metadata.repoId,
    position: null,
    edgeBuildCommit: "47e1f5f8028f",
    taskEventShapeVersion: 1,
    capabilities: [SNAPSHOT_BINARY_WIRE_CAPABILITY, SNAPSHOT_OBJECT_PACK_CAPABILITY],
  });
  for (;;) {
    const frame = await pair.edgePeer.receive(abort.signal);
    if (frame.type === "replica.backup.end") break;
  }
  const manifest = await pair.edgePeer.receive(abort.signal);
  assert.equal(manifest.type, "replica.objects.manifest");
  assert.deepEqual(sentManifestRawKeys, [["done", "entries", "type"]]);
  await pair.edgePeer.send({ type: "replica.objects.want", sha256s: [] });
  abort.abort(new Error("done"));
  await Promise.allSettled([sender]);
});
