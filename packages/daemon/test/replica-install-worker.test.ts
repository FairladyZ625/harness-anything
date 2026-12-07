// harness-test-tier: integration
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
import {
  activateEmptyCanonicalGeneration,
  BASE_BACKUP_ARCHIVE_ROOT,
  makeTaskProjection,
  openSqliteEventStore,
  startBaseBackup,
} from "@harness-anything/storage";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import {
  installReplicaGeneration,
  readReplicaGeneration,
  replicaSharedObjectRoot,
  replicaGenerationReaders,
  type ReplicaStagingCheckpoint,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { createStreamingZstdUnpacker } from "../src/fleet-sync/fleet/replica-stream-unpack.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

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
