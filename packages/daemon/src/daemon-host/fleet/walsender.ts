import type { ReplicaSyncPhase } from "./replica-status.ts";
import { readReplicationPage, REPOINT_RESUME_ONLY } from "./repoint-lineage.ts";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { constants, zstdCompress } from "node:zlib";
import {
  replicationCommitBytes,
  replicationCommitChunks,
  replicationContentClaims,
  type BaseBackupArchive,
  type BaseBackupFormat,
  type BaseBackupMode,
  type BaseBackupObjectEntry,
  type ReplicationCommit,
  type ReplicationPosition,
  type ReplicationSlotLease,
  type ReplicationSlots,
} from "@harness-anything/storage";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import {
  BASEBACKUP_V4_CAPABILITY,
  OBJECT_MANIFEST_TOTALS_CAPABILITY,
  OBJECT_SYNC_PIPELINE_CAPABILITY,
  OBJECT_SYNC_PIPELINE_WINDOW,
  REPLICATION_BINARY_CHUNK_BYTES,
  REPLICATION_CHUNK_BYTES,
  REPLICATION_OBJECT_MANIFEST_BATCH,
  REPLICATION_OBJECT_MANIFEST_BATCH_V3,
  REPLICATION_OBJECT_PACK_MAX_BYTES,
  SNAPSHOT_BINARY_WIRE_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_CAPABILITY,
  SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY,
  SNAPSHOT_RESUME_CAPABILITY,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../../fleet-sync/fleet/protocol.ts";

const compressPack = promisify(zstdCompress);

type WalPage = {
  readonly commits: readonly ReplicationCommit[];
  readonly done: boolean;
  readonly head: ReplicationPosition;
} | null;

export interface ReplicationSource {
  readonly authorize?: () => Promise<void>;
  readonly updateAccessToken?: (accessToken: string) => void;
  readonly read: (after: ReplicationPosition) => WalPage | Promise<WalPage>;
  /**
   * Register the waiter and recheck sequence under the same owner; never lose a commit between read and wait.
   * `"keepalive"` means the shared cursor did not advance, so the sender can emit `replica.progress`
   * without another head read. Any other result falls through to the next page read.
   */
  readonly wait: (after: ReplicationPosition, signal: AbortSignal) => Promise<unknown>;
  /** The slot advanced; retention may release the log below the slowest slot. */
  readonly acknowledged: (sequence?: number) => Promise<void>;
  readonly backup: (
    signal: AbortSignal,
    resumeSnapshot?: { readonly snapshotId: string; readonly offset: number },
    options?: { readonly mode?: BaseBackupMode; readonly format?: BaseBackupFormat },
  ) => Promise<
    BaseBackupArchive & {
      readonly snapshotId?: string;
      readonly resumeOffset?: number;
      readonly release: () => Promise<void>;
    }
  >;
  readonly object: (sha256: string) => AsyncIterable<Uint8Array>;
}

async function sendBytes(
  peer: ReplicationPeer,
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  signal: AbortSignal,
  onProgress?: (bytes: number) => void,
  initialOffset = 0,
  binaryWire = false,
): Promise<void> {
  const chunkBytes = binaryWire ? REPLICATION_BINARY_CHUNK_BYTES : REPLICATION_CHUNK_BYTES;
  let offset = initialOffset;
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.byteLength; start += chunkBytes) {
      signal.throwIfAborted();
      const bytes = Buffer.from(chunk.subarray(start, start + chunkBytes));
      if (binaryWire) {
        await peer.send({ type: "replica.data.bin", offset, data: bytes });
      } else {
        await peer.send({ type: "replica.data", offset, data: bytes.toString("base64") });
      }
      offset += bytes.length;
      onProgress?.(offset);
    }
  }
}

async function* streamObjectPack(
  entries: readonly BaseBackupObjectEntry[],
  readObject: (sha256: string) => AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  onObject?: (bytesSent: number) => void,
): AsyncGenerator<Uint8Array> {
  let bytesSent = 0;
  for (const entry of entries) {
    signal.throwIfAborted();
    const header = Buffer.allocUnsafe(72);
    Buffer.from(entry.sha256, "ascii").copy(header, 0);
    header.writeBigUInt64BE(BigInt(entry.size), 64);
    bytesSent += header.byteLength;
    yield header;
    let written = 0;
    for await (const chunk of readObject(entry.sha256)) {
      signal.throwIfAborted();
      written += chunk.byteLength;
      bytesSent += chunk.byteLength;
      yield chunk;
    }
    if (written !== entry.size) {
      throw new Error(
        `replication pack object size mismatch for ${entry.sha256}: expected ${entry.size}, got ${written}`,
      );
    }
    onObject?.(bytesSent);
  }
}

interface ObjectManifestBatch {
  readonly wireEntries: readonly { readonly sha256: string; readonly size: number; readonly tier?: "hot" | "cold" }[];
  readonly objects: readonly BaseBackupObjectEntry[];
  readonly done: boolean;
}

interface PackGroup {
  readonly entries: readonly BaseBackupObjectEntry[];
  readonly payloadBytes: number;
}

type PreparedPack =
  | {
      readonly kind: "buffered";
      readonly entries: readonly BaseBackupObjectEntry[];
      readonly uncompressedBytes: number;
      readonly wire: Buffer;
      readonly encoding: "zstd" | "identity";
    }
  | {
      readonly kind: "stream";
      readonly entries: readonly BaseBackupObjectEntry[];
      readonly uncompressedBytes: number;
    };

function manifestBatches(
  allObjects: readonly BaseBackupObjectEntry[],
  batchSize: number,
  includeTier: boolean,
): readonly ObjectManifestBatch[] {
  const batches: ObjectManifestBatch[] = [];
  for (let offset = 0; offset < allObjects.length; offset += batchSize) {
    const objects = allObjects.slice(offset, offset + batchSize);
    batches.push({
      objects,
      done: offset + batchSize >= allObjects.length,
      wireEntries: includeTier
        ? objects.map((entry) => ({
            sha256: entry.sha256,
            size: entry.size,
            ...(entry.tier ? { tier: entry.tier } : {}),
          }))
        : objects.map((entry) => ({ sha256: entry.sha256, size: entry.size })),
    });
  }
  return batches;
}

function groupPackEntries(entries: readonly BaseBackupObjectEntry[]): readonly PackGroup[] {
  const groups: PackGroup[] = [];
  let grouped: BaseBackupObjectEntry[] = [];
  let payloadBytes = 0;
  for (const entry of entries) {
    const next = 72 + entry.size;
    if (grouped.length > 0 && payloadBytes + next > REPLICATION_OBJECT_PACK_MAX_BYTES) {
      groups.push({ entries: grouped, payloadBytes });
      grouped = [];
      payloadBytes = 0;
    }
    grouped.push(entry);
    payloadBytes += next;
  }
  if (grouped.length > 0) groups.push({ entries: grouped, payloadBytes });
  return groups;
}

function wantedObjects(
  batch: readonly BaseBackupObjectEntry[],
  want: Extract<ReplicationFrame, { type: "replica.objects.want" }>,
): readonly BaseBackupObjectEntry[] {
  const byHash = new Map(batch.map((entry) => [entry.sha256, entry]));
  const wanted: BaseBackupObjectEntry[] = [];
  for (const sha of want.sha256s) {
    const entry = byHash.get(sha);
    if (!entry) throw new Error(`replica.objects.want requested unexpected object ${sha}`);
    wanted.push(entry);
  }
  return wanted;
}

/**
 * Read and compress at most one pack ahead of the pack currently on the wire.
 * Peak is one in-flight wire buffer plus one raw pack and its compressed twin,
 * bounded by 3 × REPLICATION_OBJECT_PACK_MAX_BYTES. Oversized or uncompressed
 * packs stay on the streaming path so they are not buffered twice.
 */
async function preparePackGroup(
  group: PackGroup,
  readObject: ReplicationSource["object"],
  signal: AbortSignal,
  supportsPackZstd: boolean,
  assertOwner: () => void,
): Promise<PreparedPack> {
  assertOwner();
  if (!(supportsPackZstd && group.payloadBytes <= REPLICATION_OBJECT_PACK_MAX_BYTES)) {
    return { kind: "stream", entries: group.entries, uncompressedBytes: group.payloadBytes };
  }
  const raw = Buffer.allocUnsafe(group.payloadBytes);
  let offset = 0;
  for await (const chunk of streamObjectPack(group.entries, readObject, signal)) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (offset !== group.payloadBytes) {
    throw new Error(`replication pack byte length differs: expected ${group.payloadBytes}, got ${offset}`);
  }
  const compressed = await compressPack(raw, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  assertOwner();
  if (compressed.length < raw.length) {
    return {
      kind: "buffered",
      entries: group.entries,
      uncompressedBytes: group.payloadBytes,
      wire: compressed,
      encoding: "zstd",
    };
  }
  return {
    kind: "buffered",
    entries: group.entries,
    uncompressedBytes: group.payloadBytes,
    wire: raw,
    encoding: "identity",
  };
}

async function sendObjectBatches(input: {
  readonly peer: ReplicationPeer;
  readonly signal: AbortSignal;
  readonly batches: readonly ObjectManifestBatch[];
  readonly manifestTotals: { readonly totalObjects?: number; readonly totalBytes?: number };
  readonly supportsPackZstd: boolean;
  readonly supportsBinaryWire: boolean;
  readonly pipeline: boolean;
  readonly readObject: ReplicationSource["object"];
  readonly assertOwner: () => void;
  readonly receiveExpecting: () => Promise<ReplicationFrame>;
  readonly onActivity?: (bytesSent: number, objectsSent: number, objectBytesSent: number) => void;
}): Promise<void> {
  const { peer, signal, batches, assertOwner, receiveExpecting } = input;
  let objectsSent = 0;
  let objectBytesSent = 0;
  const progress = (bytesSent: number) => input.onActivity?.(objectBytesSent + bytesSent, objectsSent, objectBytesSent);
  const transmit = async (prepared: PreparedPack) => {
    assertOwner();
    progress(0);
    const header = { type: "replica.objects.pack" as const, count: prepared.entries.length };
    if (prepared.kind === "buffered") {
      await peer.send(
        prepared.encoding === "zstd"
          ? {
              ...header,
              totalBytes: prepared.wire.length,
              encoding: "zstd" as const,
              uncompressedBytes: prepared.uncompressedBytes,
            }
          : { ...header, totalBytes: prepared.wire.length },
      );
      await sendBytes(peer, [prepared.wire], signal, undefined, 0, input.supportsBinaryWire);
      objectsSent += prepared.entries.length;
      progress(prepared.uncompressedBytes);
    } else {
      await peer.send({ ...header, totalBytes: prepared.uncompressedBytes });
      const chunks = streamObjectPack(prepared.entries, input.readObject, signal, (bytesSent) => {
        objectsSent += 1;
        progress(bytesSent);
      });
      await sendBytes(peer, chunks, signal, progress, 0, input.supportsBinaryWire);
    }
    objectBytesSent += prepared.uncompressedBytes;
    await peer.send({ type: "replica.objects.pack.end" });
  };
  const sendPacks = async (
    batch: ObjectManifestBatch,
    want: Extract<ReplicationFrame, { type: "replica.objects.want" }>,
  ) => {
    const wanted = wantedObjects(batch.objects, want);
    if (wanted.length === 0) return;
    const groups = groupPackEntries(wanted);
    let upcoming: Promise<PreparedPack> | null = preparePackGroup(
      groups[0]!,
      input.readObject,
      signal,
      input.supportsPackZstd,
      assertOwner,
    );
    for (let index = 0; index < groups.length; index += 1) {
      const prepared: PreparedPack = await upcoming!;
      const follow = index + 1 < groups.length ? groups[index + 1]! : null;
      const overlap: boolean = prepared.kind === "buffered" && follow !== null;
      const sending = transmit(prepared);
      const preparingNext: Promise<PreparedPack> | null =
        overlap && follow
          ? preparePackGroup(follow, input.readObject, signal, input.supportsPackZstd, assertOwner)
          : null;
      // Attach a rejection observer immediately. The original promise remains the source of
      // the error when the next pack is selected, while an abort during this send cannot become
      // an unhandled rejection on the center process.
      void preparingNext?.catch(() => undefined);
      try {
        await sending;
      } catch (error) {
        await preparingNext?.catch(() => undefined);
        throw error;
      }
      upcoming =
        preparingNext ??
        (follow ? preparePackGroup(follow, input.readObject, signal, input.supportsPackZstd, assertOwner) : null);
    }
  };
  const sendManifest = async (batch: ObjectManifestBatch) => {
    assertOwner();
    await peer.send({
      type: "replica.objects.manifest",
      entries: batch.wireEntries,
      done: batch.done,
      ...input.manifestTotals,
    });
  };
  if (!input.pipeline) {
    for (const batch of batches) {
      await sendManifest(batch);
      const want = await receiveExpecting();
      if (want.type !== "replica.objects.want") throw new Error("expected replica.objects.want");
      await sendPacks(batch, want);
    }
    return;
  }
  // Prime OBJECT_SYNC_PIPELINE_WINDOW manifests, then after each batch's packs
  // send one more. Wants are read concurrently so the edge can hash the next
  // batch while this batch's pack is on the wire. Frame order matches walreceiver.
  let next = 0;
  while (next < batches.length && next < OBJECT_SYNC_PIPELINE_WINDOW) {
    await sendManifest(batches[next]!);
    next += 1;
  }
  const wants: Extract<ReplicationFrame, { type: "replica.objects.want" }>[] = [];
  let pumpError: Error | null = null;
  let wakeWant: (() => void) | null = null;
  const wake = () => {
    const current = wakeWant;
    wakeWant = null;
    current?.();
  };
  const pumpPromise = (async () => {
    while (wants.length < batches.length) {
      const frame = await receiveExpecting();
      if (frame.type !== "replica.objects.want") throw new Error("expected replica.objects.want");
      wants.push(frame);
      wake();
    }
  })();
  void pumpPromise.then(
    () => undefined,
    (error: unknown) => {
      pumpError = error instanceof Error ? error : new Error(String(error));
      wake();
    },
  );
  const takeWant = async (index: number) => {
    for (;;) {
      if (wants.length > index) return wants[index]!;
      if (pumpError) throw pumpError;
      await new Promise<void>((resolve) => {
        if (wants.length > index || pumpError) {
          resolve();
          return;
        }
        wakeWant = resolve;
      });
    }
  };
  for (let index = 0; index < batches.length; index += 1) {
    const want = await takeWant(index);
    await sendPacks(batches[index]!, want);
    if (next < batches.length) {
      await sendManifest(batches[next]!);
      next += 1;
    }
  }
  await pumpPromise;
}

/** One bounded page in flight; transport backpressure and its ACK bound sender memory and cursor retention. */
export async function runWalSender(input: {
  readonly peer: ReplicationPeer;
  readonly source: ReplicationSource;
  readonly slots: ReplicationSlots;
  readonly lease: ReplicationSlotLease;
  readonly signal: AbortSignal;
  /** Steady-state ACK timeout for replica.progress and commit acknowledgements. */
  readonly ackTimeoutMs?: number;
  readonly onFailure?: (failure: { readonly code: string; readonly message: string }) => void;
  readonly onAcknowledged?: () => void;
  readonly onActivity?: (
    phase: ReplicaSyncPhase,
    transfer?: {
      readonly bytesSent?: number;
      readonly totalBytes?: number;
      readonly objectsSent?: number;
      readonly totalObjects?: number;
    },
  ) => void;
}): Promise<void> {
  const { peer, source, slots, lease, signal } = input;
  const assertOwner = () => {
    signal.throwIfAborted();
    if (!slots.current(lease)) throw new Error("replication session fenced");
  };
  const receiveExpecting = async (receiveSignal = signal): Promise<ReplicationFrame> => {
    const frame = await peer.receive(receiveSignal);
    if (frame.type === "replica.failure") {
      input.onFailure?.({ code: frame.code, message: frame.message });
      const failure = new Error(frame.message) as Error & { code: string };
      failure.code = frame.code;
      throw failure;
    }
    return frame;
  };
  const acknowledge = async (
    sent: ReplicationPosition,
    phase: ReplicaSyncPhase = "awaiting_ack",
    enforceAckTimeout = false,
  ) => {
    input.onActivity?.(phase);
    const timeoutMs = enforceAckTimeout ? input.ackTimeoutMs : undefined;
    const ackSignal =
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
        : signal;
    let frame: ReplicationFrame;
    try {
      frame = await receiveExpecting(ackSignal);
    } catch (error) {
      if (ackSignal.aborted && !signal.aborted) {
        const timeoutError = new Error(`replication ACK timed out after ${timeoutMs}ms`) as Error & { code: string };
        timeoutError.code = "replica_keepalive_missed";
        throw timeoutError;
      }
      throw error;
    }
    if (
      frame.type !== "replica.ack" ||
      frame.durable.sequence !== sent.sequence ||
      frame.durable.revision !== sent.revision ||
      frame.applied.sequence !== sent.sequence ||
      frame.applied.revision !== sent.revision
    )
      throw new Error("replication ACK does not match completed page");
    if (typeof frame.accessToken === "string" && frame.accessToken.length > 0)
      source.updateAccessToken?.(frame.accessToken);
    slots.acknowledge(lease, frame, sent);
    await source.acknowledged(sent.sequence);
    input.onAcknowledged?.();
  };
  const start = await peer.receive(signal);
  if (start.type !== "replica.start") throw new Error("replication start required");
  const supportsSnapshotResume = start.capabilities?.includes(SNAPSHOT_RESUME_CAPABILITY) ?? false;
  const supportsBinaryWire = start.capabilities?.includes(SNAPSHOT_BINARY_WIRE_CAPABILITY) ?? false;
  const supportsObjectPack = start.capabilities?.includes(SNAPSHOT_OBJECT_PACK_CAPABILITY) ?? false;
  const supportsPackZstd = start.capabilities?.includes(SNAPSHOT_OBJECT_PACK_ZSTD_CAPABILITY) ?? false;
  const supportsBaseBackupV4 = start.capabilities?.includes(BASEBACKUP_V4_CAPABILITY) ?? false;
  const supportsObjectManifestTotals = start.capabilities?.includes(OBJECT_MANIFEST_TOTALS_CAPABILITY) ?? false;
  const wireChunkBytes = supportsBinaryWire ? REPLICATION_BINARY_CHUNK_BYTES : REPLICATION_CHUNK_BYTES;
  let position = start.position;
  let pendingResumeSnapshot = supportsSnapshotResume ? start.resumeSnapshot : undefined;
  let idleKeepalive = false;
  for (;;) {
    assertOwner();
    input.onActivity?.("authorizing");
    await source.authorize?.();
    assertOwner();
    if (idleKeepalive) {
      idleKeepalive = false;
      await peer.send({ type: "replica.progress", head: position! });
      await acknowledge(position!, "awaiting_ack", true);
      input.onActivity?.("waiting_for_commit");
      const wake = await source.wait(position!, signal);
      if (wake === "keepalive") idleKeepalive = true;
      continue;
    }
    const read = await readReplicationPage(source, position),
      page = read.page,
      reason = read.reason;
    assertOwner();
    if (page === null) {
      if (start.capabilities?.includes(REPOINT_RESUME_ONLY)) {
        await peer.send({ type: "replica.failure", code: "replication_resume_unavailable", message: reason });
        throw new Error(reason);
      }
      if (position !== null) await peer.send({ type: "replica.resync", reason });
      input.onActivity?.("waiting_backup");
      const resumeRequest = position === null ? pendingResumeSnapshot : undefined;
      pendingResumeSnapshot = undefined;
      const backupOptions = supportsObjectPack
        ? { mode: "split" as const, ...(supportsBaseBackupV4 ? { format: "v4" as const } : {}) }
        : undefined;
      const archive = await source.backup(signal, resumeRequest, backupOptions);
      try {
        assertOwner();
        if (archive.metadata.position.history !== lease.history)
          throw new Error("replication history changed during backup");
        const isV4Archive = supportsBaseBackupV4 && archive.metadata.schema === "fleet-basebackup/v4";
        const isSplitPack = supportsObjectPack && archive.mode === "split";
        const resumeOffset =
          !isV4Archive &&
          supportsSnapshotResume &&
          archive.resumeOffset !== undefined &&
          archive.resumeOffset > 0 &&
          archive.resumeOffset <= archive.size
            ? archive.resumeOffset
            : 0;
        await peer.send({
          type: "replica.backup",
          metadata: archive.metadata,
          size: archive.size,
          sha256: archive.sha256,
          ...(supportsSnapshotResume && archive.snapshotId ? { snapshotId: archive.snapshotId, resumeOffset } : {}),
          ...(isSplitPack ? { objectsMode: "pack" as const, objectCount: archive.objectCount ?? 0 } : {}),
        });
        const progress = (bytesSent: number) =>
          input.onActivity?.("sending_backup", { bytesSent, totalBytes: archive.size });
        progress(resumeOffset);
        if (resumeOffset < archive.size) {
          await sendBytes(
            peer,
            createReadStream(archive.file, { start: resumeOffset, highWaterMark: wireChunkBytes }),
            signal,
            progress,
            resumeOffset,
            supportsBinaryWire,
          );
        }
        await peer.send({ type: "replica.backup.end" });
        if (isSplitPack) {
          const allObjects: readonly BaseBackupObjectEntry[] = archive.objects ?? [];
          const manifestBatchSize = isV4Archive
            ? REPLICATION_OBJECT_MANIFEST_BATCH
            : REPLICATION_OBJECT_MANIFEST_BATCH_V3;
          if (allObjects.length === 0) {
            await peer.send({
              type: "replica.objects.manifest",
              entries: [],
              done: true,
              ...(supportsObjectManifestTotals ? { totalObjects: 0, totalBytes: 0 } : {}),
            });
            const want = await receiveExpecting();
            if (want.type !== "replica.objects.want") throw new Error("expected replica.objects.want");
          } else {
            // In fleet-basebackup/v4, edges defer cold blobs for lazy on-demand fetch; report
            // hot-set totals so the edge denominator reflects eagerly synced objects only.
            const eagerObjects = isV4Archive ? allObjects.filter((entry) => entry.tier !== "cold") : allObjects;
            const totalObjects = eagerObjects.length;
            const totalObjectBytes = eagerObjects.reduce((sum, entry) => sum + 72 + entry.size, 0);
            const manifestTotals = supportsObjectManifestTotals ? { totalObjects, totalBytes: totalObjectBytes } : {};
            const pipeline = start.capabilities?.includes(OBJECT_SYNC_PIPELINE_CAPABILITY) ?? false;
            await sendObjectBatches({
              peer,
              signal,
              batches: manifestBatches(allObjects, manifestBatchSize, isV4Archive),
              manifestTotals,
              supportsPackZstd,
              supportsBinaryWire,
              pipeline,
              readObject: source.object,
              assertOwner,
              receiveExpecting: () => receiveExpecting(),
              onActivity: (bytesSent, objectsSent) =>
                input.onActivity?.("sending_objects", {
                  bytesSent,
                  totalBytes: Math.max(totalObjectBytes, bytesSent),
                  objectsSent,
                  totalObjects: Math.max(totalObjects, objectsSent),
                }),
            });
          }
        }
        await acknowledge(archive.metadata.position, isSplitPack ? "installing_backup" : "awaiting_ack");
        position = archive.metadata.position;
      } finally {
        await archive.release();
      }
      continue;
    }
    const commitProgress = () => input.onActivity?.("sending_commits");
    commitProgress();
    for (const commit of page.commits) {
      assertOwner();
      await peer.send({ type: "replica.commit", size: replicationCommitBytes(commit) });
      await sendBytes(
        peer,
        (function* () {
          for (const chunk of replicationCommitChunks(commit)) yield Buffer.from(chunk);
        })(),
        signal,
        commitProgress,
        0,
        supportsBinaryWire,
      );
      const objects = new Map<string, number>();
      for (const row of commit.events)
        for (const claim of replicationContentClaims(JSON.parse(row.eventJson) as PersistedCanonicalEventV1))
          objects.set(claim.sha256, claim.size);
      for (const [sha256, size] of objects) {
        await peer.send({ type: "replica.object", sha256, size });
        await sendBytes(peer, source.object(sha256), signal, commitProgress, 0, supportsBinaryWire);
        await peer.send({ type: "replica.object.end" });
      }
      await peer.send({ type: "replica.commit.end" });
      position = commit.position;
    }
    commitProgress();
    await peer.send({ type: "replica.progress", head: position! });
    await acknowledge(position!, "awaiting_ack", true);
    // S advances on every commit, including eventless outcomes. Only the reader's done terminates a page walk.
    if (page.done) {
      input.onActivity?.("waiting_for_commit");
      const wake = await source.wait(position!, signal);
      if (wake === "keepalive") idleKeepalive = true;
    }
  }
}
