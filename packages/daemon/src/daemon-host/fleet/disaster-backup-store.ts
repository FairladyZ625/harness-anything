import { lstat, mkdtemp, readdir } from "node:fs/promises";
import path from "node:path";
import {
  decodeFleetBackupCut,
  fleetBackupDigestPattern,
  type FleetBackupCut,
  type FleetBackupObject,
} from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";
import { consumeKnownError, sha256Bytes, sha256Text } from "@harness-anything/kernel";
import { removeDirectoryDurably, removeFileDurably, writeFileDurablyStream } from "@harness-anything/storage";
import { acquireDaemonProcessLock } from "../daemon-singleton.ts";
import { openBackupBytes, sealBackupBytes, verifyBackupBytes } from "./disaster-backup-crypto.ts";

const maxManifestBytes = 128 * 1024 * 1024;
const cutName = /^([0-9]{17})-([0-9a-f]{64})\.cut$/u;

interface FleetBackupStoreInput {
  readonly userRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly key: Buffer;
  readonly signal?: AbortSignal;
}

interface FleetBackupSource {
  latest(): Promise<FleetBackupObject>;
  read(object: FleetBackupObject): AsyncIterable<Uint8Array>;
}

function objectFile(root: string, digest: string): string {
  return path.join(root, "objects", digest.slice(0, 2), digest.slice(2));
}

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function listNames(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (!missingFile(error)) throw error;
    return [];
  }
}

async function storedFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch (error) {
    if (!missingFile(error)) throw error;
    return false;
  }
}

async function manifestBytes(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const buffers: Uint8Array[] = [];
  let size = 0;
  for await (const bytes of chunks) {
    size += bytes.length;
    if (size > maxManifestBytes) throw new Error("Fleet backup manifest exceeds its byte limit.");
    buffers.push(bytes);
  }
  return Buffer.concat(buffers, size);
}

function nameForCut(cut: FleetBackupCut, digest: string): string {
  return `${cut.completedAt.replace(/\D/gu, "")}-${digest}.cut`;
}

async function withBackupStore<T>(
  input: FleetBackupStoreInput,
  act: (store: {
    root: string;
    cutsDir: string;
    names: string[];
    readCut: (name: string) => Promise<{ cut: FleetBackupCut; bytes: Buffer }>;
    aad: (digest: string, kind: "cut" | "object") => string;
  }) => Promise<T>,
): Promise<T> {
  const scope = JSON.stringify([input.repoId, input.nodeId]),
    root = path.resolve(input.userRoot, "fleet", "disaster-backups", sha256Text(scope)),
    cutsDir = path.join(root, "cuts"),
    aad = (digest: string, kind: "cut" | "object") => JSON.stringify(["fleet-backup/v1", scope, kind, digest]);
  const lock = await acquireDaemonProcessLock(path.join(root, "backup.lock"));
  if (!lock.owner) throw new Error("A Fleet backup operation is already running for this node and repository.");
  try {
    input.signal?.throwIfAborted();
    const names = (await listNames(cutsDir))
      .filter((name) => cutName.test(name))
      .sort()
      .reverse();
    const readCut = async (name: string) => {
      const digest = cutName.exec(name)![2]!,
        bytes = await manifestBytes(openBackupBytes(path.join(cutsDir, name), input.key, aad(digest, "cut"))),
        cut = decodeFleetBackupCut(JSON.parse(bytes.toString("utf8")), input.repoId);
      if (sha256Bytes(bytes) !== digest || nameForCut(cut, digest) !== name)
        throw new Error("Stored Fleet backup cut identity disagrees with its manifest.");
      return { cut, bytes };
    };
    return await act({ root, cutsDir, names, readCut, aad });
  } finally {
    lock.release();
  }
}

async function pruneObjects(root: string, live: ReadonlySet<string>): Promise<void> {
  const directory = path.join(root, "objects");
  for (const prefix of await listNames(directory)) {
    if (!/^[0-9a-f]{2}$/u.test(prefix)) continue;
    const bucket = path.join(directory, prefix);
    for (const suffix of await listNames(bucket)) {
      const digest = `${prefix}${suffix}`;
      if (fleetBackupDigestPattern.test(digest) && !live.has(digest))
        /* @gate-identity state-store/settings.fleet-disaster-backups */ removeFileDurably(path.join(bucket, suffix));
    }
  }
}

export async function pullDisasterBackup(
  input: FleetBackupStoreInput & { readonly retentionCount: number; readonly source: FleetBackupSource },
) {
  if (!Number.isSafeInteger(input.retentionCount) || input.retentionCount < 1)
    throw new Error("Fleet backup retention requires a positive integer.");
  return withBackupStore(input, async ({ root, cutsDir, names, readCut, aad }) => {
    const descriptor = await input.source.latest();
    if (descriptor.size > maxManifestBytes) throw new Error("Fleet backup manifest exceeds its byte limit.");
    const bytes = await manifestBytes(verifyBackupBytes(input.source.read(descriptor), descriptor, input.signal)),
      cut = decodeFleetBackupCut(JSON.parse(bytes.toString("utf8")), input.repoId),
      name = nameForCut(cut, descriptor.sha256),
      ordered = [...new Set([...names, name])].sort().reverse(),
      retained = ordered.slice(0, input.retentionCount);
    if (ordered[0] !== name) throw new Error("Fleet center offered a cut older than the newest retained backup.");

    const live = new Set(cut.files.map((file) => file.sha256)),
      verified = new Map<string, number>(),
      survivingNames = new Set(retained);
    for (const otherName of names) {
      const { cut: previous } = await readCut(otherName);
      for (const file of previous.files) {
        verified.set(file.sha256, file.size);
        if (survivingNames.has(otherName)) live.add(file.sha256);
      }
    }
    let pulledObjects = 0,
      pulledBytes = 0;
    for (const file of cut.files) {
      input.signal?.throwIfAborted();
      const target = objectFile(root, file.sha256);
      const previousSize = verified.get(file.sha256);
      if (previousSize !== undefined && previousSize !== file.size)
        throw new Error("Fleet backup declares a different length for a previously verified object.");
      if (previousSize !== undefined && (await storedFile(target))) continue;
      const content = verifyBackupBytes(input.source.read(file), file, input.signal);
      await /* @gate-identity state-store/settings.fleet-disaster-backups */ writeFileDurablyStream(
        target,
        sealBackupBytes(content, input.key, aad(file.sha256, "object")),
      );
      pulledObjects += 1;
      pulledBytes += file.size;
      verified.set(file.sha256, file.size);
    }
    if (!names.includes(name)) {
      input.signal?.throwIfAborted();
      const manifest = async function* () {
        yield bytes;
      };
      await /* @gate-identity state-store/settings.fleet-disaster-backups */ writeFileDurablyStream(
        path.join(cutsDir, name),
        sealBackupBytes(manifest(), input.key, aad(descriptor.sha256, "cut")),
      );
    }
    for (const expired of ordered.slice(input.retentionCount)) {
      /* @gate-identity state-store/settings.fleet-disaster-backups */ removeFileDurably(path.join(cutsDir, expired));
    }
    await pruneObjects(root, live);
    return {
      manifestSha256: descriptor.sha256,
      revision: cut.revision,
      headDigest: cut.headDigest,
      completedAt: cut.completedAt,
      pulledObjects,
      pulledBytes,
      retainedCuts: retained.length,
    };
  });
}

export async function stageDisasterBackupRestore(
  input: FleetBackupStoreInput & { readonly isolationRoot: string; readonly manifestSha256?: string },
) {
  return withBackupStore(input, async ({ root, names, readCut, aad }) => {
    const name = names.find(
      (entry) => input.manifestSha256 === undefined || cutName.exec(entry)![2] === input.manifestSha256,
    );
    if (!name) throw new Error("No matching Fleet disaster backup is retained for this node and repository.");
    const { cut, bytes: manifest } = await readCut(name);
    const directory = await /* @gate-identity state-store/settings.fleet-disaster-backups */ mkdtemp(
      path.join(path.resolve(input.isolationRoot), "fleet-restore-"),
    );
    try {
      for (const file of cut.files) {
        input.signal?.throwIfAborted();
        const bytes = openBackupBytes(objectFile(root, file.sha256), input.key, aad(file.sha256, "object"));
        await /* @gate-identity state-store/settings.fleet-disaster-backups */ writeFileDurablyStream(
          path.join(directory, file.path),
          verifyBackupBytes(bytes, file, input.signal),
        );
      }
      const receipt = async function* () {
        yield manifest;
      };
      await /* @gate-identity state-store/settings.fleet-disaster-backups */ writeFileDurablyStream(
        path.join(directory, "manifest.json"),
        receipt(),
      );
      return { directory, manifestSha256: cutName.exec(name)![2]!, revision: cut.revision, headDigest: cut.headDigest };
    } catch (error) {
      try {
        /* @gate-identity state-store/settings.fleet-disaster-backups */ removeDirectoryDurably(directory);
      } catch (cleanupError) {
        consumeKnownError(cleanupError);
      }
      throw error;
    }
  });
}
