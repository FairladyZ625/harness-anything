// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as tar from "tar";
import { zstdCompressSync } from "node:zlib";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  openReplicationSlots,
  type BaseBackupMetadata,
  type BaseBackupObjectEntry,
  type ReplicationPosition,
} from "@harness-anything/storage";
import {
  BASEBACKUP_V4_CAPABILITY,
  OBJECT_SYNC_PIPELINE_CAPABILITY,
  REPLICATION_OBJECT_MANIFEST_BATCH,
  REPLICATION_OBJECT_MANIFEST_BATCH_V3,
  REPLICATION_OBJECT_PACK_MAX_BYTES,
  ReplicationDecoder,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
  serializeReplicationWireFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";
import { isInterruptedObjectStagingName } from "../src/fleet-sync/fleet/object-staging-layout.ts";
import { replicaGenerationReaders } from "../src/fleet-sync/fleet/replica-generation.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { runWalSender, type ReplicationSource } from "../src/daemon-host/fleet/walsender.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function createWirePeerPair(onCenterToEdge?: (frame: ReplicationFrame) => void): {
  readonly centerPeer: ReplicationPeer;
  readonly edgePeer: ReplicationPeer;
} {
  const edgeDecoder = new ReplicationDecoder();
  const centerDecoder = new ReplicationDecoder();
  const toEdge: ReplicationFrame[] = [];
  const toCenter: ReplicationFrame[] = [];
  const edgeWaiters: Array<{ resolve: (frame: ReplicationFrame) => void; reject: (error: unknown) => void }> = [];
  const centerWaiters: Array<{ resolve: (frame: ReplicationFrame) => void; reject: (error: unknown) => void }> = [];
  const makeReceive =
    (queue: ReplicationFrame[], waiters: typeof edgeWaiters) =>
    async (signal?: AbortSignal): Promise<ReplicationFrame> => {
      signal?.throwIfAborted();
      const next = queue.shift();
      if (next) return next;
      return new Promise<ReplicationFrame>((resolve, reject) => {
        const onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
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
    ) =>
    async (frame: ReplicationFrame): Promise<void> => {
      hook?.(frame);
      const wire = serializeReplicationWireFrame(frame);
      const wireBuf = typeof wire === "string" ? Buffer.from(wire) : wire;
      for (const decoded of decoder.push(wireBuf)) {
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(decoded);
        else queue.push(decoded);
      }
    };
  return {
    centerPeer: {
      send: makeSend(edgeDecoder, toEdge, edgeWaiters, onCenterToEdge),
      receive: makeReceive(toCenter, centerWaiters),
    },
    edgePeer: {
      send: makeSend(centerDecoder, toCenter, centerWaiters),
      receive: makeReceive(toEdge, edgeWaiters),
    },
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeObjectFile(root: string, digest: string, bytes: Buffer): void {
  const file = path.join(root, digest.slice(0, 2), digest.slice(2));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function publishedDigests(root: string): string[] {
  if (!existsSync(root)) return [];
  const digests: string[] = [];
  for (const prefix of readdirSync(root)) {
    if (!/^[0-9a-f]{2}$/u.test(prefix)) continue;
    for (const name of readdirSync(path.join(root, prefix))) {
      if (/^[0-9a-f]{62}$/u.test(name)) digests.push(`${prefix}${name}`);
    }
  }
  return digests;
}

function objectStagingDirs(stagingDir: string): string[] {
  if (!existsSync(stagingDir)) return [];
  return readdirSync(stagingDir).filter((name) => isInterruptedObjectStagingName(name));
}

async function tinyV4Archive(root: string): Promise<{ file: string; bytes: Buffer; sha256: string }> {
  const payloadDir = path.join(root, "payload");
  mkdirSync(path.join(payloadDir, BASE_BACKUP_ARCHIVE_ROOT), { recursive: true });
  writeFileSync(path.join(payloadDir, "backup.json"), JSON.stringify({ ok: true }));
  const rawTar = path.join(root, "base.tar");
  await tar.create({ file: rawTar, cwd: payloadDir, portable: true, strict: true }, [
    "backup.json",
    BASE_BACKUP_ARCHIVE_ROOT,
  ]);
  const bytes = zstdCompressSync(readFileSync(rawTar));
  const file = path.join(root, "base.tar.zst");
  writeFileSync(file, bytes);
  return { file, bytes, sha256: sha256(bytes) };
}

function archiveFile(root: string): { file: string; bytes: Buffer; sha256: string } {
  const file = path.join(root, "base.tar.gz");
  const bytes = Buffer.from("archive-bytes");
  writeFileSync(file, bytes);
  return { file, bytes, sha256: sha256(bytes) };
}

test(
  "object-sync-pipeline/v1 overlaps manifest batches; a peer without the capability stays lockstep",
  { timeout: 120_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-object-pipeline-schedule-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });
    const archive = archiveFile(root);
    const runSchedule = async (pipeline: boolean, schema: BaseBackupMetadata["schema"], count: number) => {
      const batch =
        schema === "fleet-basebackup/v4" ? REPLICATION_OBJECT_MANIFEST_BATCH : REPLICATION_OBJECT_MANIFEST_BATCH_V3;
      const objects: BaseBackupObjectEntry[] = Array.from({ length: count }, (_, index) => ({
        sha256: sha256(Buffer.from(`schedule-${schema}-${index}`)),
        size: 1,
        ...(schema === "fleet-basebackup/v4" ? { tier: "hot" as const } : {}),
      }));
      const metadata: BaseBackupMetadata = {
        schema,
        readerProfile: { personId: "owner", nodeId: "edge" },
        repoId: `repo-${schema}-${pipeline}`,
        position: { history: `hist-${pipeline}`, sequence: 3, revision: 3 },
        ledgerGeneration: 1,
        projectionSchema: 1,
      };
      const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
      const abort = new AbortController();
      let manifestsSent = 0;
      const pair = createWirePeerPair((frame) => {
        if (frame.type === "replica.objects.manifest") manifestsSent += 1;
      });
      const source: ReplicationSource = {
        read: () => null,
        wait: async () => undefined,
        acknowledged: async () => undefined,
        backup: async () => ({
          metadata,
          file: archive.file,
          size: archive.bytes.length,
          sha256: archive.sha256,
          mode: "split",
          objects,
          objectCount: objects.length,
          release: async () => undefined,
        }),
        object: () => {
          throw new Error("empty wants must not read objects");
        },
      };
      const sender = runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal });
      await pair.edgePeer.send({
        type: "replica.start",
        repoId: metadata.repoId,
        position: null,
        edgeBuildCommit: "schedule",
        taskEventShapeVersion: 1,
        capabilities: [
          SNAPSHOT_OBJECT_PACK_CAPABILITY,
          ...(schema === "fleet-basebackup/v4" ? [BASEBACKUP_V4_CAPABILITY] : []),
          ...(pipeline ? [OBJECT_SYNC_PIPELINE_CAPABILITY] : []),
        ],
      });
      for (;;) {
        const frame = await pair.edgePeer.receive(abort.signal);
        if (frame.type === "replica.backup.end") break;
      }
      const primed = pipeline && count > batch ? 2 : 1;
      const manifests = [];
      for (let index = 0; index < primed; index += 1) {
        const frame = await pair.edgePeer.receive(abort.signal);
        assert.equal(frame.type, "replica.objects.manifest");
        if (frame.type === "replica.objects.manifest") manifests.push(frame);
      }
      assert.equal(manifestsSent, primed);
      assert.equal(manifests[0]?.entries.length, Math.min(batch, count));
      assert.equal(manifests[0]?.done, primed === 1 && count <= batch);
      if (primed === 2) assert.equal(manifests[1]?.done, true);
      abort.abort(new Error("schedule observed"));
      await Promise.allSettled([sender]);
    };
    await runSchedule(false, "fleet-basebackup/v3", REPLICATION_OBJECT_MANIFEST_BATCH_V3 + 50);
    await runSchedule(true, "fleet-basebackup/v3", REPLICATION_OBJECT_MANIFEST_BATCH_V3 + 50);
    await runSchedule(true, "fleet-basebackup/v4", REPLICATION_OBJECT_MANIFEST_BATCH + 1);
  },
);

test("pipelined multi-batch sync installs every object byte", { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-object-pipeline-bytes-"));
  const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(root);
  });
  const count = REPLICATION_OBJECT_MANIFEST_BATCH_V3 * 2 + 1;
  const blobs = new Map<string, Buffer>();
  const objects: BaseBackupObjectEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const body = Buffer.from(`body-${String(index).padStart(5, "0")}`);
    const digest = sha256(body);
    blobs.set(digest, body);
    objects.push({ sha256: digest, size: body.length });
  }
  const archive = archiveFile(root);
  const metadata: BaseBackupMetadata = {
    schema: "fleet-basebackup/v3",
    readerProfile: { personId: "owner", nodeId: "edge" },
    repoId: "repo-pipeline-bytes",
    position: { history: "hist-bytes", sequence: 4, revision: 4 },
    ledgerGeneration: 2,
    projectionSchema: 1,
  };
  const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
  const stagingDir = path.join(root, "edge", "staging");
  const objectPhase: string[] = [];
  const pair = createWirePeerPair((frame) => {
    if (
      frame.type === "replica.objects.manifest" ||
      frame.type === "replica.objects.pack" ||
      frame.type === "replica.objects.pack.end"
    )
      objectPhase.push(frame.type);
  });
  const requested: string[] = [];
  const source: ReplicationSource = {
    read: () => null,
    wait: async () => undefined,
    acknowledged: async () => undefined,
    backup: async () => ({
      metadata,
      file: archive.file,
      size: archive.bytes.length,
      sha256: archive.sha256,
      mode: "split",
      objects,
      objectCount: objects.length,
      release: async () => undefined,
    }),
    object: async function* (digest) {
      requested.push(digest);
      yield blobs.get(digest)!;
    },
  };
  const abort = new AbortController();
  let installed = 0;
  await pair.centerPeer.send({
    type: "replica.accept",
    centerBuildCommit: "test",
    taskEventShapeVersion: 1,
    capabilities: [
      SNAPSHOT_RESUME_CAPABILITY,
      SNAPSHOT_BINARY_WIRE_CAPABILITY,
      SNAPSHOT_OBJECT_PACK_CAPABILITY,
      OBJECT_SYNC_PIPELINE_CAPABILITY,
    ],
  });
  await Promise.allSettled([
    runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal }),
    runWalReceiver({
      peer: {
        send: async (frame) => {
          if (frame.type === "replica.start") assert.ok(frame.capabilities?.includes(OBJECT_SYNC_PIPELINE_CAPABILITY));
          await pair.edgePeer.send(frame);
        },
        receive: (signal) => pair.edgePeer.receive(signal),
      },
      repoId: metadata.repoId,
      directory: stagingDir,
      quotaBytes: 64 * 1024 * 1024,
      maxBufferedBytes: 1024 * 1024,
      signal: abort.signal,
      target: {
        position: () => null,
        install: async (_file, _meta, _size, _sha, options) => {
          assert.ok(options?.stagedObjectsDir);
          for (const [digest, body] of blobs) {
            assert.deepEqual(
              readFileSync(path.join(options.stagedObjectsDir, digest.slice(0, 2), digest.slice(2))),
              body,
            );
          }
          installed = blobs.size;
        },
        apply: () => undefined,
        installObject: async () => undefined,
        project: async () => {
          abort.abort(new Error("done"));
        },
      },
    }),
  ]);
  assert.equal(installed, count);
  assert.equal(requested.length, count);
  assert.deepEqual(objectPhase, [
    "replica.objects.manifest",
    "replica.objects.manifest",
    "replica.objects.pack",
    "replica.objects.pack.end",
    "replica.objects.manifest",
    "replica.objects.pack",
    "replica.objects.pack.end",
    "replica.objects.pack",
    "replica.objects.pack.end",
  ]);
});

test("discardStaging keeps only the newest interrupted object directory until an explicit wipe", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-object-staging-keep-"));
  t.after(() => removeTempRepository(root));
  const staging = path.join(root, "staging");
  const objects = path.join(staging, `${randomUUID()}-objects`);
  const olderObjects = path.join(staging, `${randomUUID()}-objects`);
  writeObjectFile(objects, `${"ab"}${"c".repeat(62)}`, Buffer.from("kept"));
  writeObjectFile(olderObjects, `${"cd"}${"e".repeat(62)}`, Buffer.from("older"));
  const oldTime = new Date(Date.now() - 60_000);
  const newTime = new Date();
  utimesSync(olderObjects, oldTime, oldTime);
  utimesSync(objects, newTime, newTime);
  mkdirSync(path.join(staging, "snapshots"), { recursive: true });
  writeFileSync(path.join(staging, "snapshots", "junk"), "x");
  const readers = replicaGenerationReaders(root);
  await readers.discardStaging();
  assert.equal(existsSync(objects), true);
  assert.equal(existsSync(olderObjects), false);
  assert.equal(existsSync(path.join(staging, "snapshots")), false);
  await readers.discardStaging({ preserveResumable: false });
  assert.equal(existsSync(objects), false);
});

test(
  "v4 resume reuses complete staging objects, ignores partial and short files, and deletes them after install",
  { timeout: 120_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-object-resume-reuse-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });
    const archive = await tinyV4Archive(root);
    const bodies = [
      Buffer.from("complete-object"),
      Buffer.from("partial-object"),
      Buffer.from("short-object"),
      Buffer.from("same-size-object"),
    ];
    const entries = bodies.map((body) => ({ sha256: sha256(body), size: body.length, tier: "hot" as const }));
    const [complete, partial, short, corrupt] = entries;
    assert.ok(complete && partial && short && corrupt);
    const view = path.join(root, "edge");
    const staging = path.join(view, "staging");
    const previous = path.join(staging, `${randomUUID()}-objects`);
    writeObjectFile(previous, complete.sha256, bodies[0]!);
    const partialDir = path.join(previous, partial.sha256.slice(0, 2));
    mkdirSync(partialDir, { recursive: true });
    writeFileSync(path.join(partialDir, `${partial.sha256.slice(2)}.tmp-${randomUUID()}`), bodies[1]!);
    writeObjectFile(previous, short.sha256, bodies[2]!.subarray(0, bodies[2]!.length - 1));
    writeObjectFile(previous, corrupt.sha256, Buffer.alloc(bodies[3]!.length, 0));
    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v4",
      readerProfile: { personId: "owner", nodeId: "edge" },
      repoId: "repo-resume",
      position: { history: "hist-resume", sequence: 6, revision: 6 },
      ledgerGeneration: 2,
      projectionSchema: 1,
    };
    const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
    const requested: string[] = [];
    const source: ReplicationSource = {
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async () => ({
        metadata,
          file: archive.file,
          size: archive.bytes.length,
          sha256: archive.sha256,
          mode: "split",
          objects: entries,
          objectCount: entries.length,
        release: async () => undefined,
      }),
      object: async function* (digest) {
        requested.push(digest);
        const body = bodies[entries.findIndex((entry) => entry.sha256 === digest)]!;
        yield body;
      },
    };
    const abort = new AbortController();
    const pair = createWirePeerPair();
    let position: ReplicationPosition | null = null;
    await pair.centerPeer.send({
      type: "replica.accept",
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [
        SNAPSHOT_RESUME_CAPABILITY,
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        BASEBACKUP_V4_CAPABILITY,
        OBJECT_SYNC_PIPELINE_CAPABILITY,
      ],
    });
    await Promise.allSettled([
      runWalSender({ peer: pair.centerPeer, source, slots, lease, signal: abort.signal }),
      runWalReceiver({
        peer: pair.edgePeer,
        repoId: metadata.repoId,
        directory: staging,
        quotaBytes: 32 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: abort.signal,
        target: {
          generationsDir: path.join(view, "generations"),
          position: () => position,
          install: async () => {
            position = metadata.position;
          },
          apply: () => undefined,
          installObject: async () => undefined,
          project: async () => {
            abort.abort(new Error("done"));
          },
        },
      }),
    ]);
    assert.deepEqual(requested.sort(), [partial.sha256, short.sha256, corrupt.sha256].sort());
    assert.deepEqual(objectStagingDirs(staging), []);
  },
);

test(
  "a cut during v4 object packs is reused by the next connection and not sent again",
  { timeout: 180_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-object-resume-cut-"));
    const slots = openReplicationSlots(path.join(root, "slots.sqlite"));
    t.after(() => {
      slots.close();
      removeTempRepository(root);
    });
    const archive = await tinyV4Archive(root);
    const large = Buffer.alloc(5 * 1024 * 1024, 7);
    const small = Buffer.alloc(4 * 1024 * 1024, 9);
    const largeEntry = { sha256: sha256(large), size: large.length, tier: "hot" as const };
    const smallEntry = { sha256: sha256(small), size: small.length, tier: "hot" as const };
    const metadata: BaseBackupMetadata = {
      schema: "fleet-basebackup/v4",
      readerProfile: { personId: "owner", nodeId: "edge" },
      repoId: "repo-cut",
      position: { history: "hist-cut", sequence: 8, revision: 8 },
      ledgerGeneration: 2,
      projectionSchema: 1,
    };
    const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
    const view = path.join(root, "edge");
    const staging = path.join(view, "staging");
    const source = (requested: string[]): ReplicationSource => ({
      read: () => null,
      wait: async () => undefined,
      acknowledged: async () => undefined,
      backup: async () => ({
        metadata,
        file: archive.file,
        size: archive.bytes.length,
        sha256: archive.sha256,
        mode: "split",
        objects: [largeEntry, smallEntry],
        objectCount: 2,
        release: async () => undefined,
      }),
      object: async function* (digest) {
        requested.push(digest);
        yield digest === largeEntry.sha256 ? large : small;
      },
    });
    const accept = {
      type: "replica.accept" as const,
      centerBuildCommit: "test",
      taskEventShapeVersion: 1,
      capabilities: [
        SNAPSHOT_RESUME_CAPABILITY,
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        BASEBACKUP_V4_CAPABILITY,
        OBJECT_SYNC_PIPELINE_CAPABILITY,
      ],
    };
    const firstAbort = new AbortController();
    const firstPair = createWirePeerPair();
    const firstRequested: string[] = [];
    let packs = 0;
    const firstCenterPeer: ReplicationPeer = {
      send: firstPair.centerPeer.send,
      receive: async (signal) => {
        const frame = await firstPair.centerPeer.receive(signal);
        if (frame.type === "replica.start") await firstPair.centerPeer.send(accept);
        return frame;
      },
    };
    await Promise.allSettled([
      runWalSender({
        peer: firstCenterPeer,
        source: source(firstRequested),
        slots,
        lease,
        signal: firstAbort.signal,
      }),
      runWalReceiver({
        peer: {
          send: (frame) =>
            firstPair.edgePeer.send(
              frame.type === "replica.start"
                ? {
                    ...frame,
                    capabilities: frame.capabilities?.filter(
                      (capability) => capability !== SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY,
                    ),
                  }
                : frame,
            ),
          receive: async (signal) => {
            const frame = await firstPair.edgePeer.receive(signal);
            if (frame.type === "replica.objects.pack") {
              packs += 1;
            }
            if (frame.type === "replica.objects.pack.end" && packs === 1) firstAbort.abort(new Error("cut"));
            return frame;
          },
        },
        repoId: metadata.repoId,
        directory: staging,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: firstAbort.signal,
        target: {
          generationsDir: path.join(view, "generations"),
          position: () => null,
          install: async () => {
            throw new Error("cut before install");
          },
          apply: () => undefined,
          installObject: async () => undefined,
          project: async () => undefined,
        },
      }),
    ]);
    const left = objectStagingDirs(staging);
    assert.equal(left.length, 1);
    assert.deepEqual(publishedDigests(path.join(staging, left[0]!)), [largeEntry.sha256]);
    const secondAbort = new AbortController();
    const secondPair = createWirePeerPair();
    const secondRequested: string[] = [];
    let position: ReplicationPosition | null = null;
    const secondCenterPeer: ReplicationPeer = {
      send: secondPair.centerPeer.send,
      receive: async (signal) => {
        const frame = await secondPair.centerPeer.receive(signal);
        if (frame.type === "replica.start") await secondPair.centerPeer.send(accept);
        return frame;
      },
    };
    await Promise.allSettled([
      runWalSender({
        peer: secondCenterPeer,
        source: source(secondRequested),
        slots,
        lease,
        signal: secondAbort.signal,
      }),
      runWalReceiver({
        peer: secondPair.edgePeer,
        repoId: metadata.repoId,
        directory: staging,
        quotaBytes: 64 * 1024 * 1024,
        maxBufferedBytes: 1024 * 1024,
        signal: secondAbort.signal,
        target: {
          generationsDir: path.join(view, "generations"),
          position: () => position,
          install: async () => {
            position = metadata.position;
          },
          apply: () => undefined,
          installObject: async () => undefined,
          project: async () => secondAbort.abort(new Error("done")),
        },
      }),
    ]);
    assert.deepEqual(secondRequested, [smallEntry.sha256]);
    assert.deepEqual(objectStagingDirs(staging), []);
  },
);
