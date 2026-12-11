// harness-test-tier: contract
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { openReplicationSlots, type BaseBackupMetadata } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runWalSender, type ReplicationSource } from "../src/daemon-host/fleet/walsender.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import {
  parseReplicationFrame,
  ReplicationDecoder,
  serializeReplicationWireFrame,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  type ReplicationFrame,
} from "../src/fleet-sync/fleet/protocol.ts";

const zstdCapability = "snapshot-object-pack-zstd/v1";
const metadata: BaseBackupMetadata = {
  schema: "fleet-basebackup/v3",
  readerProfile: { personId: "owner", nodeId: "edge" },
  repoId: "pack-zstd",
  position: { history: "pack-history", sequence: 7, revision: 7 },
  ledgerGeneration: 3,
  projectionSchema: 1,
};
const compressible = [
  Buffer.from("## Snapshot object pack\n".repeat(1_000)),
  Buffer.from(JSON.stringify({ body: "Repetitive object contents ".repeat(2_000) })),
];
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function makeSnapshot(t: TestContext, payloads: readonly Buffer[], supportsZstd = true) {
  const directory = await mkdtemp(path.join(tmpdir(), "ha-pack-zstd-"));
  const file = path.join(directory, "base.tar.gz");
  const archive = Buffer.from("stub archive verified by the test target");
  await writeFile(file, archive);
  const objects = new Map(payloads.map((payload) => [sha256(payload), payload]));
  const slots = openReplicationSlots(path.join(directory, "slots.sqlite"));
  t.after(() => {
    slots.close();
    removeTempRepository(directory);
  });
  const lease = slots.claim({ repoId: metadata.repoId, nodeId: "edge" }, metadata.position.history);
  const source: ReplicationSource = {
    read: () => null,
    wait: async () => assert.fail("snapshot test must finish at its first ACK"),
    acknowledged: async () => undefined,
    backup: async () => ({
      file,
      metadata,
      size: archive.length,
      sha256: sha256(archive),
      mode: "split",
      objects: Array.from(objects, ([hash, bytes]) => ({ sha256: hash, size: bytes.length })),
      objectCount: objects.size,
      release: async () => undefined,
    }),
    object: async function* (hash) {
      const bytes = objects.get(hash);
      assert.ok(bytes);
      yield bytes;
    },
  };
  const inbound: ReplicationFrame[] = [
    {
      type: "replica.start",
      repoId: metadata.repoId,
      position: null,
      capabilities: [
        SNAPSHOT_BINARY_WIRE_CAPABILITY,
        SNAPSHOT_OBJECT_PACK_CAPABILITY,
        ...(supportsZstd ? [zstdCapability] : []),
      ],
    },
    { type: "replica.objects.want", sha256s: [...objects.keys()] },
  ];
  const decoder = new ReplicationDecoder();
  const frames: ReplicationFrame[] = [{ type: "replica.accept", centerBuildCommit: null, taskEventShapeVersion: 1 }];
  const stop = new Error("snapshot sent");
  await assert.rejects(
    runWalSender({
      source,
      slots,
      lease,
      signal: t.signal,
      peer: {
        receive: async () => {
          const frame = inbound.shift();
          if (!frame) throw stop;
          return frame;
        },
        send: async (frame) => {
          frames.push(...decoder.push(Buffer.from(serializeReplicationWireFrame(frame))));
        },
      },
    }),
    (error) => error === stop,
  );
  decoder.finish();
  const packIndex = frames.findIndex(({ type }) => type === "replica.objects.pack");
  const pack = frames[packIndex];
  assert.equal(pack?.type, "replica.objects.pack");
  const rawBytes = payloads.reduce((sum, object) => sum + 72 + object.length, 0);

  const receive = async (wire: readonly ReplicationFrame[], quotaBytes = rawBytes) => {
    const inbound = wire.values();
    const edgeDir = path.join(directory, "edge", randomUUID());
    const done = new Error("snapshot installed");
    const sent: ReplicationFrame[] = [];
    let installed = false;
    const result = runWalReceiver({
      peer: {
        receive: async () => {
          const next = inbound.next();
          if (next.done) throw done;
          return next.value;
        },
        send: async (frame) => {
          sent.push(frame);
        },
      },
      repoId: metadata.repoId,
      directory: edgeDir,
      quotaBytes,
      maxBufferedBytes: 1024 * 1024,
      signal: t.signal,
      target: {
        position: () => null,
        install: async (file, meta, size, hash, options) => {
          assert.deepEqual(meta, metadata);
          assert.equal(size, archive.length);
          assert.equal(hash, sha256(archive));
          assert.deepEqual(await readFile(file), archive);
          assert.ok(options?.stagedObjectsDir);
          for (const [sha, bytes] of objects) {
            assert.deepEqual(await readFile(path.join(options.stagedObjectsDir, sha.slice(0, 2), sha.slice(2))), bytes);
          }
          installed = true;
        },
        apply: () => assert.fail("no WAL commits in a snapshot"),
        installObject: async () => assert.fail("snapshot objects install with the archive"),
        project: async () => undefined,
      },
    });
    return { result, done, sent, installed: () => installed, edgeDir };
  };

  return { frames, pack, packIndex, rawBytes, receive };
}

test("zstd pack header is strict and keeps the legacy raw shape", () => {
  const raw = { type: "replica.objects.pack", totalBytes: 1024, count: 2 };
  assert.deepEqual(parseReplicationFrame(JSON.stringify(raw)), raw);
  const encoded = { ...raw, totalBytes: 120, encoding: "zstd", uncompressedBytes: 1024 };
  assert.deepEqual(parseReplicationFrame(JSON.stringify(encoded)), encoded);
  for (const invalid of [
    { ...encoded, uncompressedBytes: undefined },
    { ...encoded, uncompressedBytes: -1 },
    { ...encoded, encoding: undefined },
    { ...encoded, encoding: "gzip" },
  ]) {
    assert.throws(() => parseReplicationFrame(JSON.stringify(invalid)), /invalid replication frame/u);
  }
});

test("offered zstd streams a smaller multi-object pack and the Edge verifies all objects", async (t) => {
  const snapshot = await makeSnapshot(t, compressible);
  const { pack } = snapshot;
  assert.equal(pack.encoding, "zstd");
  assert.equal(pack.count, compressible.length);
  assert.equal(pack.uncompressedBytes, snapshot.rawBytes);
  assert.ok(pack.totalBytes < pack.uncompressedBytes);
  const chunk = snapshot.frames[snapshot.packIndex + 1];
  assert.equal(chunk?.type, "replica.data.bin");
  assert.equal(chunk.data.byteLength, pack.totalBytes);
  const splitAt = Math.floor(chunk.data.length / 2);
  const frames = snapshot.frames.slice();
  frames.splice(
    snapshot.packIndex + 1,
    1,
    { ...chunk, data: chunk.data.subarray(0, splitAt) },
    { ...chunk, offset: splitAt, data: chunk.data.subarray(splitAt) },
  );
  const run = await snapshot.receive(frames);
  await assert.rejects(run.result, (error) => error === run.done);
  assert.equal(run.installed(), true);
  assert.equal(run.sent[0]?.type, "replica.start");
  assert.ok(run.sent[0].capabilities?.includes(zstdCapability));
  assert.deepEqual(run.sent.at(-1), { type: "replica.ack", durable: metadata.position, applied: metadata.position });
  t.diagnostic(pack.totalBytes + " wire bytes / " + pack.uncompressedBytes + " unpacked bytes");
});

test("incompressible and legacy packs use the exact raw header and install on the new Edge", async (t) => {
  const cipher = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16));
  const noise = cipher.update(Buffer.alloc(1024 * 1024));
  for (const [label, payloads, supportsZstd] of [
    ["incompressible", [noise], true],
    ["no capability", compressible, false],
  ] as const) {
    await t.test(label, async (t) => {
      const snapshot = await makeSnapshot(t, payloads, supportsZstd);
      assert.deepEqual(snapshot.pack, {
        type: "replica.objects.pack",
        totalBytes: snapshot.rawBytes,
        count: payloads.length,
      });
      const run = await snapshot.receive(snapshot.frames);
      await assert.rejects(run.result, (error) => error === run.done);
      assert.equal(run.installed(), true);
    });
  }
});

test("invalid zstd packs never install or acknowledge the snapshot", async (t) => {
  const snapshot = await makeSnapshot(t, compressible);
  const { pack } = snapshot;
  assert.equal(pack.encoding, "zstd");
  const chunk = snapshot.frames[snapshot.packIndex + 1];
  assert.equal(chunk?.type, "replica.data.bin");
  assert.equal(chunk.data.byteLength, pack.totalBytes);
  const corrupt = Buffer.from(chunk.data);
  corrupt[0] = corrupt[0]! ^ 0xff;
  const truncated = chunk.data.subarray(0, -1);
  const trailing = Buffer.concat([chunk.data, Buffer.from([0xff])]);
  const wrongObject = zstdDecompressSync(chunk.data);
  wrongObject[72] = wrongObject[72]! ^ 0xff;
  const wrongDigest = zstdCompressSync(wrongObject);
  for (const [label, header, data, quota, code, message] of [
    ["corrupt", pack, corrupt, snapshot.rawBytes, "replica_protocol_error", /zstd/u],
    [
      "truncated",
      { ...pack, totalBytes: truncated.byteLength },
      truncated,
      snapshot.rawBytes,
      "replica_protocol_error",
      /zstd/u,
    ],
    [
      "trailing bytes",
      { ...pack, totalBytes: trailing.length },
      trailing,
      snapshot.rawBytes,
      "replica_protocol_error",
      /zstd/u,
    ],
    [
      "wrong object digest",
      { ...pack, totalBytes: wrongDigest.length },
      wrongDigest,
      snapshot.rawBytes,
      "replica_protocol_error",
      /digest differs/u,
    ],
    [
      "underreported output",
      { ...pack, uncompressedBytes: pack.uncompressedBytes - 1 },
      chunk.data,
      snapshot.rawBytes,
      "replica_protocol_error",
      /uncompressed.*length/u,
    ],
    [
      "overreported output",
      { ...pack, uncompressedBytes: pack.uncompressedBytes + 1 },
      chunk.data,
      snapshot.rawBytes + 1,
      "replica_protocol_error",
      /uncompressed.*length/u,
    ],
    ["over quota", pack, chunk.data, pack.uncompressedBytes - 1, "replica_quota_exceeded", /disk quota/u],
  ] as const) {
    await t.test(label, async () => {
      const frames = snapshot.frames.slice();
      frames.splice(snapshot.packIndex, 2, header, { ...chunk, data });
      const run = await snapshot.receive(frames, quota);
      await assert.rejects(run.result, { code, message });
      assert.equal(run.installed(), false);
      assert.equal(
        run.sent.some(({ type }) => type === "replica.ack"),
        false,
      );
      // A failed object transfer keeps staging/<uuid>-objects for the next connection.
      // Digest-valid objects inside it are reusable; this case must not install or ack.
      const leftover = await readdir(run.edgeDir);
      assert.ok(
        leftover.every((name) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-objects$/u.test(name)),
      );
    });
  }
});
