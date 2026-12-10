import { createHash, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { resolveHarnessLayout, type HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import { localRuntimeStateFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  localImmutableCloneFileSystem,
  removeDirectoryDurably,
  removeFileDurably,
  syncDirectory,
  syncFile,
  writeFileDurably,
  writeFileDurablyStream,
} from "../durable-file.ts";
import { createWindowsRefsMutableCloner, type MutableFileCloner } from "../immutable-tree-clone.ts";
import { closeTaskProjectionsUnder } from "../projection/rebuildable-task-projection-database.ts";
import { readGenerationThreeActivationAtPath } from "./generation-three-selection.ts";
import { sha256File } from "./ledger-backup.ts";
import { checkpointSqliteLedgerAtPath, type SqliteWalCheckpointResult } from "./sqlite-event-store.ts";
import { closeSqliteEventStoresUnder, configureLedgerConnection } from "./sqlite-ledger-connections.ts";
import { sqliteDatabasePath, sqliteLedgerPath } from "./sqlite-ledger-layout.ts";

export const EDGE_UPGRADE_SNAPSHOT_SCHEMA = "edge-upgrade-snapshot/v1" as const;
export const DEFAULT_SNAPSHOT_DISK_RESERVE_BYTES = 16 * 1024 * 1024;
const COW_METADATA_HEADROOM_BYTES = 64 * 1024;
const FICLONE_UNSUPPORTED_CODES = new Set([
  "ENOTSUP",
  "EOPNOTSUPP",
  "EXDEV",
  "ENOSYS",
  "EINVAL",
  "EPERM",
  "EACCES",
  "EBADF",
]);
const SNAPSHOT_DIR_PREFIX = "upgrade-snapshot-";

export type UpgradeSnapshotCloneMethod = "refs-cow" | "ficlone" | "stream-copy";

export interface UpgradeSnapshotFileEntryV1 {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: `sha256:${string}`;
  readonly method: UpgradeSnapshotCloneMethod;
}

export interface VerifiedLedgerCutWitness {
  readonly ledgerPath: string;
  readonly activationPath: string;
  readonly activationPresent: boolean;
  readonly repoId: string;
  readonly revision: number;
  readonly eventCount: number;
  readonly headCut: {
    readonly repoId: string;
    readonly revision: number;
    readonly headDigest: string;
  };
  readonly activationAcceptedCut: {
    readonly repoId: string;
    readonly revision: number;
    readonly headDigest: string;
  } | null;
  readonly checkpoint: SqliteWalCheckpointResult;
}

export interface EdgeUpgradeSnapshotManifestV1 {
  readonly schema: typeof EDGE_UPGRADE_SNAPSHOT_SCHEMA;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly repoId: string;
  readonly rootDir: string;
  readonly fromCommit: string | null;
  readonly targetCommit: string | null;
  readonly readOnly: true;
  readonly cloneMethod: UpgradeSnapshotCloneMethod;
  readonly ledgerCut: {
    readonly repoId: string;
    readonly revision: number;
    readonly headDigest: string;
  };
  readonly eventCount: number;
  readonly activationAcceptedCut: {
    readonly repoId: string;
    readonly revision: number;
    readonly headDigest: string;
  } | null;
  readonly checkpoint: SqliteWalCheckpointResult;
  readonly files: readonly UpgradeSnapshotFileEntryV1[];
}

export class UpgradeSnapshotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UpgradeSnapshotError";
    this.code = code;
  }
}

export function defaultAvailableDiskBytes(targetPath: string): number {
  let probe = path.resolve(targetPath);
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return 0;
    probe = parent;
  }
  const stats = statfsSync(probe);
  return Number(stats.bavail) * Number(stats.bsize);
}

function readLedgerCutSnapshot(
  ledgerPath: string,
  expectedRepoId?: string,
): {
  readonly repoId: string;
  readonly revision: number;
  readonly eventCount: number;
  readonly headCut: {
    readonly repoId: string;
    readonly revision: number;
    readonly headDigest: string;
  };
} {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(sqliteDatabasePath(ledgerPath), { readOnly: true });
    configureLedgerConnection((sql) => db!.exec(sql), true);
    const meta = db.prepare("SELECT repo_id, generation, revision FROM ledger_meta WHERE singleton=1").get() as
      | { readonly repo_id?: string; readonly generation?: number; readonly revision?: number }
      | undefined;
    if (!meta || typeof meta.repo_id !== "string" || !meta.repo_id || Number(meta.generation) !== 3)
      throw new UpgradeSnapshotError(
        "edge_upgrade_cut_verification_failed",
        `Generation 3 ledger metadata is missing or invalid at ${ledgerPath}.`,
      );
    if (expectedRepoId !== undefined && meta.repo_id !== expectedRepoId)
      throw new UpgradeSnapshotError(
        "edge_upgrade_cut_verification_failed",
        `Ledger repoId ${meta.repo_id} does not match expected ${expectedRepoId}.`,
      );
    const revision = Number(meta.revision ?? 0),
      countRow = db.prepare("SELECT COUNT(*) AS count FROM event").get() as { readonly count?: number } | undefined,
      eventCount = Number(countRow?.count ?? 0),
      headRow =
        revision === 0
          ? undefined
          : (db.prepare("SELECT revision, op_id, digest FROM event WHERE revision=?").get(revision) as
              | { readonly revision: number; readonly op_id: string; readonly digest: string }
              | undefined);
    if (revision > 0 && !headRow)
      throw new UpgradeSnapshotError(
        "edge_upgrade_cut_verification_failed",
        `Ledger head revision ${revision} is absent from event table at ${ledgerPath}.`,
      );
    const head = headRow
      ? {
          revision: Number(headRow.revision),
          opId: String(headRow.op_id),
          eventDigest: String(headRow.digest) as `sha256:${string}`,
        }
      : null;
    const headCut = canonicalLedgerCut(meta.repo_id, head);
    return { repoId: meta.repo_id, revision, eventCount, headCut };
  } finally {
    db?.close();
  }
}

/**
 * Close all in-process SQLite handles under the repository root, run `PRAGMA wal_checkpoint(TRUNCATE)`
 * on `ledger.sqlite`, and cryptographically verify `.activation.json` + live `canonicalLedgerCut`.
 */
export function checkpointAndVerifyGenerationThreeLedger(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId?: string;
}): VerifiedLedgerCutWitness {
  const layout = resolveHarnessLayout(input.rootInput),
    ledgerPath = sqliteLedgerPath(input.rootInput, 3),
    activationPath = `${ledgerPath}.activation.json`;
  if (!existsSync(ledgerPath))
    throw new UpgradeSnapshotError(
      "edge_upgrade_cut_verification_failed",
      `Generation 3 ledger is missing at ${ledgerPath}.`,
    );
  closeTaskProjectionsUnder(layout.rootDir);
  closeSqliteEventStoresUnder(layout.rootDir);
  let checkpoint: SqliteWalCheckpointResult;
  try {
    checkpoint = checkpointSqliteLedgerAtPath(ledgerPath);
  } catch (error) {
    throw new UpgradeSnapshotError(
      "edge_upgrade_checkpoint_busy",
      `Failed to checkpoint ledger WAL at ${ledgerPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (checkpoint.busy !== 0 && checkpoint.checkpointed < checkpoint.log) {
    throw new UpgradeSnapshotError(
      "edge_upgrade_checkpoint_busy",
      `Ledger WAL checkpoint at ${ledgerPath} remained busy (${checkpoint.checkpointed}/${checkpoint.log} frames checkpointed).`,
    );
  }
  const activationPresent = existsSync(activationPath);
  let activationAcceptedCut: VerifiedLedgerCutWitness["activationAcceptedCut"] = null;
  if (activationPresent) {
    try {
      const certificate = readGenerationThreeActivationAtPath(ledgerPath, input.repoId);
      if (!certificate)
        throw new UpgradeSnapshotError(
          "edge_upgrade_cut_verification_failed",
          `Activation certificate unreadable at ${activationPath}.`,
        );
      activationAcceptedCut = certificate.acceptedCut;
    } catch (error) {
      if (error instanceof UpgradeSnapshotError) throw error;
      throw new UpgradeSnapshotError(
        "edge_upgrade_cut_verification_failed",
        `Activation cut SHA-256 verification failed for ${ledgerPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const live = readLedgerCutSnapshot(ledgerPath, input.repoId);
  return {
    ledgerPath,
    activationPath,
    activationPresent,
    repoId: live.repoId,
    revision: live.revision,
    eventCount: live.eventCount,
    headCut: live.headCut,
    activationAcceptedCut,
    checkpoint,
  };
}

function errnoCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : "";
}

async function tryZeroSpaceCowClone(
  sourcePath: string,
  destinationPath: string,
  mutableFileCloner?: MutableFileCloner,
): Promise<"refs-cow" | "ficlone" | null> {
  await localImmutableCloneFileSystem.mkdir(path.dirname(destinationPath), { recursive: true });
  if (mutableFileCloner) {
    try {
      const cloned = await mutableFileCloner.cloneFile(sourcePath, destinationPath);
      if (cloned && existsSync(destinationPath)) return "refs-cow";
    } catch (error) {
      consumeKnownError(error);
    }
  }
  const forceMode = localImmutableCloneFileSystem.constants.COPYFILE_FICLONE_FORCE;
  if (typeof forceMode === "number" && forceMode > 0) {
    try {
      await localImmutableCloneFileSystem.copyFile(sourcePath, destinationPath, forceMode);
      return "ficlone";
    } catch (error) {
      if (FICLONE_UNSUPPORTED_CODES.has(errnoCode(error))) {
        consumeKnownError(error);
        return null;
      }
      throw error;
    }
  }
  return null;
}

async function streamCopyAndHash(
  sourcePath: string,
  destinationPath: string,
  mode: number,
): Promise<`sha256:${string}`> {
  const hash = createHash("sha256");
  async function* chunks(): AsyncIterable<Uint8Array> {
    const stream = createReadStream(sourcePath, { highWaterMark: 256 * 1024 });
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Uint8Array);
      hash.update(bytes);
      yield bytes;
    }
  }
  await writeFileDurablyStream(destinationPath, chunks(), mode);
  return `sha256:${hash.digest("hex")}`;
}

function setReadOnlyIfPosix(filePath: string): void {
  if (process.platform === "win32") return;
  chmodSync(filePath, 0o444);
}

/**
 * Create an atomic, verified pre-upgrade read-only snapshot of `ledger.sqlite` + `.activation.json`.
 * Uses zero-space CoW cloning (`refs-cow` / `COPYFILE_FICLONE_FORCE`) when supported by the filesystem,
 * and otherwise fails closed on insufficient disk space before streaming a SHA-256-verified copy.
 */
export async function createPreUpgradeLedgerSnapshot(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId?: string;
  readonly snapshotDir: string;
  readonly fromCommit?: string | null;
  readonly targetCommit?: string | null;
  readonly now?: Date;
  readonly availableDiskBytes?: (dirPath: string) => number;
  readonly minimumDiskReserveBytes?: number;
  readonly mutableFileCloner?: MutableFileCloner;
  readonly attemptCowClone?: (sourcePath: string, destinationPath: string) => Promise<"refs-cow" | "ficlone" | null>;
  readonly onStageBeforePublish?: (stagingDir: string) => void;
}): Promise<EdgeUpgradeSnapshotManifestV1> {
  const layout = resolveHarnessLayout(input.rootInput),
    snapshotDir = path.resolve(input.snapshotDir),
    snapshotParent = path.dirname(snapshotDir),
    now = input.now ?? new Date(),
    availableBytesFn = input.availableDiskBytes ?? defaultAvailableDiskBytes,
    reserveBytes = input.minimumDiskReserveBytes ?? DEFAULT_SNAPSHOT_DISK_RESERVE_BYTES,
    witness = checkpointAndVerifyGenerationThreeLedger({ rootInput: input.rootInput, repoId: input.repoId });

  const sources: readonly { readonly relativePath: string; readonly sourcePath: string }[] = [
    { relativePath: "store/generations/3/ledger.sqlite", sourcePath: witness.ledgerPath },
    ...(witness.activationPresent
      ? [{ relativePath: "store/generations/3/ledger.sqlite.activation.json", sourcePath: witness.activationPath }]
      : []),
  ];
  const preparedSources = sources.map((entry) => ({
    ...entry,
    sizeBytes: statSync(entry.sourcePath).size,
    sha256: sha256File(entry.sourcePath) as `sha256:${string}`,
  }));
  const totalBytes = preparedSources.reduce((sum, entry) => sum + entry.sizeBytes, 0);

  localRuntimeStateFileSystem.mkdirp(snapshotParent);
  const stagingDir = `${snapshotDir}.staging-${process.pid}-${randomUUID()}`;
  const payloadRoot = path.join(stagingDir, "payload");
  localRuntimeStateFileSystem.mkdirp(payloadRoot);

  const cloner =
    input.mutableFileCloner ?? (process.platform === "win32" ? createWindowsRefsMutableCloner() : undefined);
  const cowAttempt = input.attemptCowClone ?? ((src: string, dst: string) => tryZeroSpaceCowClone(src, dst, cloner));

  let diskSpaceCheckedForCopy = false;
  const files: UpgradeSnapshotFileEntryV1[] = [];
  const stagingWriteMode = 0o600;

  try {
    for (const source of preparedSources) {
      const destinationPath = path.join(payloadRoot, ...source.relativePath.split("/"));
      localRuntimeStateFileSystem.mkdirp(path.dirname(destinationPath));
      const cowMethod = await cowAttempt(source.sourcePath, destinationPath);
      if (cowMethod !== null) {
        const available = availableBytesFn(snapshotParent);
        const minMeta = Math.min(COW_METADATA_HEADROOM_BYTES, reserveBytes);
        if (available < minMeta) {
          throw new UpgradeSnapshotError(
            "edge_upgrade_insufficient_disk_space",
            `Insufficient disk space at ${snapshotParent} for upgrade snapshot metadata (${available} bytes available, need >= ${minMeta} bytes).`,
          );
        }
        syncFile(destinationPath);
        const copiedDigest = sha256File(destinationPath) as `sha256:${string}`;
        if (copiedDigest !== source.sha256)
          throw new UpgradeSnapshotError(
            "edge_upgrade_snapshot_checksum_mismatch",
            `Snapshot digest mismatch after ${cowMethod} clone for ${source.relativePath}.`,
          );
        setReadOnlyIfPosix(destinationPath);
        files.push({
          relativePath: source.relativePath,
          sizeBytes: source.sizeBytes,
          sha256: copiedDigest,
          method: cowMethod,
        });
        continue;
      }

      if (!diskSpaceCheckedForCopy) {
        const available = availableBytesFn(snapshotParent),
          required = totalBytes + reserveBytes;
        if (available < required) {
          throw new UpgradeSnapshotError(
            "edge_upgrade_insufficient_disk_space",
            `Insufficient disk space at ${snapshotParent} for pre-upgrade snapshot: need ${required} bytes (${totalBytes} ledger + ${reserveBytes} reserve), only ${available} bytes available.`,
          );
        }
        diskSpaceCheckedForCopy = true;
      }

      const streamedDigest = await streamCopyAndHash(source.sourcePath, destinationPath, stagingWriteMode);
      if (streamedDigest !== source.sha256)
        throw new UpgradeSnapshotError(
          "edge_upgrade_snapshot_checksum_mismatch",
          `Snapshot digest mismatch after streaming backup for ${source.relativePath}.`,
        );
      setReadOnlyIfPosix(destinationPath);
      files.push({
        relativePath: source.relativePath,
        sizeBytes: source.sizeBytes,
        sha256: streamedDigest,
        method: "stream-copy",
      });
    }

    const overallMethod: UpgradeSnapshotCloneMethod = files.some((entry) => entry.method === "stream-copy")
      ? "stream-copy"
      : (files[0]?.method ?? "stream-copy");
    const manifest: EdgeUpgradeSnapshotManifestV1 = {
      schema: EDGE_UPGRADE_SNAPSHOT_SCHEMA,
      snapshotId: path.basename(snapshotDir),
      createdAt: now.toISOString(),
      repoId: witness.repoId,
      rootDir: layout.rootDir,
      fromCommit: input.fromCommit ?? null,
      targetCommit: input.targetCommit ?? null,
      readOnly: true,
      cloneMethod: overallMethod,
      ledgerCut: witness.headCut,
      eventCount: witness.eventCount,
      activationAcceptedCut: witness.activationAcceptedCut,
      checkpoint: witness.checkpoint,
      files,
    };
    const manifestPath = path.join(stagingDir, "manifest.json");
    writeFileDurably(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, stagingWriteMode);
    setReadOnlyIfPosix(manifestPath);
    input.onStageBeforePublish?.(stagingDir);
    localRuntimeStateFileSystem.rename(stagingDir, snapshotDir);
    syncDirectory(snapshotParent);
    return manifest;
  } catch (error) {
    if (existsSync(stagingDir)) removeDirectoryDurably(stagingDir);
    throw error;
  }
}

/** Verify every snapshot file's byte length, SHA-256 digest, SQLite quick_check, and canonicalLedgerCut. */
export function verifyPreUpgradeLedgerSnapshot(snapshotDir: string): EdgeUpgradeSnapshotManifestV1 {
  const resolved = path.resolve(snapshotDir),
    manifestPath = path.join(resolved, "manifest.json");
  if (!existsSync(manifestPath))
    throw new UpgradeSnapshotError(
      "edge_upgrade_snapshot_invalid",
      `Pre-upgrade snapshot manifest is missing at ${manifestPath}.`,
    );
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as EdgeUpgradeSnapshotManifestV1;
  if (manifest.schema !== EDGE_UPGRADE_SNAPSHOT_SCHEMA || !Array.isArray(manifest.files) || manifest.files.length === 0)
    throw new UpgradeSnapshotError(
      "edge_upgrade_snapshot_invalid",
      `Pre-upgrade snapshot manifest schema is invalid at ${manifestPath}.`,
    );
  const payloadRoot = path.join(resolved, "payload");
  for (const entry of manifest.files) {
    const filePath = path.join(payloadRoot, ...entry.relativePath.split("/"));
    if (!existsSync(filePath))
      throw new UpgradeSnapshotError(
        "edge_upgrade_snapshot_invalid",
        `Pre-upgrade snapshot is missing file ${entry.relativePath}.`,
      );
    const size = statSync(filePath).size;
    if (size !== entry.sizeBytes)
      throw new UpgradeSnapshotError(
        "edge_upgrade_snapshot_invalid",
        `Pre-upgrade snapshot size mismatch for ${entry.relativePath}: expected ${entry.sizeBytes}, got ${size}.`,
      );
    const actualSha = sha256File(filePath) as `sha256:${string}`;
    if (actualSha !== entry.sha256)
      throw new UpgradeSnapshotError(
        "edge_upgrade_snapshot_invalid",
        `Pre-upgrade snapshot SHA-256 mismatch for ${entry.relativePath}.`,
      );
  }
  const snapshotLedger = path.join(payloadRoot, "store", "generations", "3", "ledger.sqlite");
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(sqliteDatabasePath(snapshotLedger), { readOnly: true });
    const check = db.prepare("PRAGMA quick_check").get() as { readonly quick_check?: string } | undefined;
    if (check?.quick_check !== "ok")
      throw new UpgradeSnapshotError(
        "edge_upgrade_snapshot_invalid",
        `Pre-upgrade snapshot failed SQLite quick_check: ${String(check?.quick_check ?? "unknown")}.`,
      );
  } finally {
    db?.close();
  }
  const cut = readLedgerCutSnapshot(snapshotLedger, manifest.repoId);
  if (
    cut.revision !== manifest.ledgerCut.revision ||
    cut.headCut.headDigest !== manifest.ledgerCut.headDigest ||
    cut.eventCount !== manifest.eventCount
  )
    throw new UpgradeSnapshotError(
      "edge_upgrade_snapshot_invalid",
      `Pre-upgrade snapshot cut differs from manifest at ${resolved}.`,
    );
  return manifest;
}

/**
 * Restore ONLY `store/generations/3/ledger.sqlite` (and its `.activation.json`) from a verified
 * pre-upgrade snapshot. Strictly never touches `harness/**`, `.worktrees/*`, or doc-sync conflicts.
 */
export async function restorePreUpgradeLedgerSnapshot(input: {
  readonly snapshotDir: string;
  readonly rootInput: HarnessLayoutInput;
}): Promise<EdgeUpgradeSnapshotManifestV1> {
  const manifest = verifyPreUpgradeLedgerSnapshot(input.snapshotDir),
    layout = resolveHarnessLayout(input.rootInput),
    ledgerPath = sqliteLedgerPath(input.rootInput, 3),
    payloadRoot = path.join(path.resolve(input.snapshotDir), "payload");

  closeTaskProjectionsUnder(layout.rootDir);
  closeSqliteEventStoresUnder(layout.rootDir);

  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${ledgerPath}${suffix}`;
    if (existsSync(sidecar)) removeFileDurably(sidecar);
  }
  for (const entry of manifest.files) {
    const sourcePath = path.join(payloadRoot, ...entry.relativePath.split("/")),
      destinationPath = path.join(layout.localRoot, ...entry.relativePath.split("/"));
    const restoredSha = await streamCopyAndHash(sourcePath, destinationPath, 0o600);
    if (restoredSha !== entry.sha256)
      throw new UpgradeSnapshotError(
        "edge_upgrade_snapshot_restore_failed",
        `Restored file digest mismatch for ${entry.relativePath}.`,
      );
  }
  const verified = readLedgerCutSnapshot(ledgerPath, manifest.repoId);
  if (
    verified.revision !== manifest.ledgerCut.revision ||
    verified.headCut.headDigest !== manifest.ledgerCut.headDigest
  )
    throw new UpgradeSnapshotError(
      "edge_upgrade_snapshot_restore_failed",
      `Restored ledger cut does not match pre-upgrade snapshot manifest.`,
    );
  return manifest;
}

/** Verify post-upgrade L1 append-only continuity against the pre-upgrade canonicalLedgerCut. */
export function verifyPostUpgradeLedgerContinuity(input: {
  readonly rootInput: HarnessLayoutInput;
  readonly repoId: string;
  readonly preUpgradeCut: {
    readonly revision: number;
    readonly headDigest: string;
  };
}):
  | { readonly ok: true; readonly revision: number; readonly headDigest: string }
  | { readonly ok: false; readonly reason: string } {
  const ledgerPath = sqliteLedgerPath(input.rootInput, 3);
  if (!existsSync(ledgerPath)) return { ok: false, reason: `Generation 3 ledger missing at ${ledgerPath}.` };
  let db: DatabaseSync | null = null;
  try {
    if (existsSync(`${ledgerPath}.activation.json`)) {
      readGenerationThreeActivationAtPath(ledgerPath, input.repoId);
    }
    const live = readLedgerCutSnapshot(ledgerPath, input.repoId);
    if (live.revision < input.preUpgradeCut.revision) {
      return {
        ok: false,
        reason: `Post-upgrade ledger revision ${live.revision} regressed below pre-upgrade revision ${input.preUpgradeCut.revision}.`,
      };
    }
    if (input.preUpgradeCut.revision > 0) {
      db = new DatabaseSync(sqliteDatabasePath(ledgerPath), { readOnly: true });
      configureLedgerConnection((sql) => db!.exec(sql), true);
      const row = db
        .prepare("SELECT revision, op_id, digest FROM event WHERE revision=?")
        .get(input.preUpgradeCut.revision) as
        | { readonly revision: number; readonly op_id: string; readonly digest: string }
        | undefined;
      if (!row)
        return {
          ok: false,
          reason: `Pre-upgrade revision ${input.preUpgradeCut.revision} is missing from post-upgrade ledger.`,
        };
      const cutAtPre = canonicalLedgerCut(input.repoId, {
        revision: Number(row.revision),
        opId: String(row.op_id),
        eventDigest: String(row.digest) as `sha256:${string}`,
      });
      if (cutAtPre.headDigest !== input.preUpgradeCut.headDigest)
        return {
          ok: false,
          reason: `Pre-upgrade cut digest changed at revision ${input.preUpgradeCut.revision}: expected ${input.preUpgradeCut.headDigest}, got ${cutAtPre.headDigest}.`,
        };
    }
    return { ok: true, revision: live.revision, headDigest: live.headCut.headDigest };
  } catch (error) {
    return {
      ok: false,
      reason: `Post-upgrade ledger verification failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    db?.close();
  }
}

/** Remove obsolete upgrade snapshots beyond `keepCount` and any abandoned staging directories. */
export function pruneOldUpgradeSnapshots(snapshotRoot: string, keepCount = 3): readonly string[] {
  const root = path.resolve(snapshotRoot);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root);
  const removed: string[] = [];
  const published: { readonly path: string; readonly mtimeMs: number }[] = [];
  for (const name of entries) {
    const fullPath = path.join(root, name);
    if (name.includes(".staging-")) {
      removeDirectoryDurably(fullPath);
      removed.push(fullPath);
      continue;
    }
    if (!name.startsWith(SNAPSHOT_DIR_PREFIX)) continue;
    const stats = statSync(fullPath, { throwIfNoEntry: false });
    if (!stats?.isDirectory()) continue;
    published.push({ path: fullPath, mtimeMs: stats.mtimeMs });
  }
  published.sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));
  for (const stale of published.slice(Math.max(1, keepCount))) {
    removeDirectoryDurably(stale.path);
    removed.push(stale.path);
  }
  return removed;
}
