import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { openSqliteEventStore, resolveActiveGeneration, sqliteLedgerPath } from "./store/sqlite-event-store.ts";

export { WriterEpochError } from "./writer-epoch-contract.ts";
export type { WriterEpochLease, WriterEpochFenceDescriptor, PersistentWriterEpoch } from "./writer-epoch-contract.ts";
import {
  WriterEpochError,
  type WriterEpochLease,
  type WriterEpochFenceDescriptor,
  type PersistentWriterEpoch,
} from "./writer-epoch-contract.ts";
import type { StorageBackendConfig } from "./storage-backend.ts";
import { requireExternalWriterEpochOpener } from "./sql-backend-adapters.ts";
import { writerEpochStorage } from "./writer-epoch-storage.ts";
import { throwIfWriterEpochRetired } from "./center-relocation-state.ts";
import { sqliteDatabasePath } from "./store/sqlite-ledger-layout.ts";

type EpochRow = {
  readonly repo_id: string;
  readonly holder_id: string;
  readonly epoch: number;
  readonly version: number;
  readonly issued_at: string;
  readonly continuity_floor_epoch: number | null;
  readonly continuity_epoch: number | null;
};

const repoIdPattern = /^[a-z][a-z0-9-]{0,62}$/u;

function openEpochDatabase(databasePath: string): DatabaseSync {
  /* @gate-identity state-store/execution.source.storage.src.writer-epoch.filesystem-store */ mkdirSync(
    path.dirname(databasePath),
    { recursive: true },
  );
  const database =
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ new DatabaseSync(
      sqliteDatabasePath(databasePath),
    );
  /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
  );
  /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(/* @gate-identity state-store/legacy.bc16436affcb5b0d */ /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ `
    CREATE TABLE IF NOT EXISTS writer_epoch_history (
      repo_id TEXT NOT NULL,
      epoch INTEGER NOT NULL CHECK(epoch > 0),
      PRIMARY KEY(repo_id, epoch)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS writer_epochs (
      repo_id TEXT PRIMARY KEY,
      holder_id TEXT NOT NULL CHECK(length(holder_id) > 0),
      epoch INTEGER NOT NULL CHECK(epoch > 0),
      version INTEGER NOT NULL CHECK(version > 0),
      issued_at TEXT NOT NULL,
      continuity_floor_epoch INTEGER CHECK(continuity_floor_epoch IS NULL OR continuity_floor_epoch > 0),
      continuity_epoch INTEGER CHECK(continuity_epoch IS NULL OR continuity_epoch > 0)
    ) STRICT;
  `);
  const existingColumns = (): Set<string> =>
    new Set(
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database
        .prepare("PRAGMA table_info(writer_epochs)")
        .all()
        .map((column) => String(column.name)),
    );
  const initialColumns = existingColumns();
  if (!initialColumns.has("continuity_floor_epoch") || !initialColumns.has("continuity_epoch")) {
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
      "BEGIN IMMEDIATE",
    );
    try {
      const currentColumns = existingColumns();
      if (!currentColumns.has("continuity_floor_epoch")) {
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
          "ALTER TABLE writer_epochs ADD COLUMN continuity_floor_epoch INTEGER CHECK(continuity_floor_epoch IS NULL OR continuity_floor_epoch > 0)",
        );
      }
      if (!currentColumns.has("continuity_epoch")) {
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
          "ALTER TABLE writer_epochs ADD COLUMN continuity_epoch INTEGER CHECK(continuity_epoch IS NULL OR continuity_epoch > 0)",
        );
      }
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
        "COMMIT",
      );
    } catch (error) {
      if (database.isTransaction) {
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.exec(
          "ROLLBACK",
        );
      }
      throw error;
    }
  }
  return database;
}

/** One repository's epoch authority over its own database file. The append fence must exclude
 *  only takeover of its repository, and SQLite locks are database-granular, so the fencing scope
 *  is one repo: `stateRoot/writer-epochs/<repoId>.sqlite`. A shared database serialized every
 *  repository's append behind one write lock; under load a queued fence could exhaust
 *  busy_timeout and reject its write ("database is locked"). */
function openRepoEpochAuthority(options: {
  readonly databasePath: string;
  readonly repoId: string;
  readonly holderId: string;
  readonly now: () => string;
  readonly initialEpochFloor?: number;
}) {
  const database = openEpochDatabase(options.databasePath);
  const selectCurrent =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "SELECT repo_id, holder_id, epoch, version, issued_at, continuity_floor_epoch, continuity_epoch FROM writer_epochs WHERE repo_id=?",
      ),
    selectFloor =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "SELECT MAX(epoch) AS floor FROM writer_epoch_history WHERE repo_id=?",
      ),
    deleteCurrent =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "DELETE FROM writer_epochs WHERE repo_id=?",
      ),
    insertHistory =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "INSERT INTO writer_epoch_history(repo_id, epoch) VALUES (?, ?)",
      ),
    upsertCurrent =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "INSERT INTO writer_epochs(repo_id, holder_id, epoch, version, issued_at, continuity_floor_epoch, continuity_epoch) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(repo_id) DO UPDATE SET holder_id=excluded.holder_id, epoch=excluded.epoch, " +
          "version=excluded.version, issued_at=excluded.issued_at, continuity_floor_epoch=excluded.continuity_floor_epoch, " +
          "continuity_epoch=excluded.continuity_epoch",
      );
  let closed = false;
  let followerDatabase: DatabaseSync | undefined;
  const ensureOpen = (): void => {
    if (closed) throw new WriterEpochError("writer_epoch_invalid", "writer epoch authority is closed");
  };
  const readCurrent = (repoId: string): WriterEpochLease | null => {
    const row = selectCurrent.get(repoId) as EpochRow | undefined;
    return row ? leaseFromRow(row) : null;
  };
  const withImmediateTransaction = <T>(operation: () => T, target = database): T => {
    ensureOpen();
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec(
      "BEGIN IMMEDIATE",
    );
    try {
      const result = operation();
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec(
          "ROLLBACK",
        );
      } catch (rollbackError) {
        consumeKnownError(rollbackError);
      }
      throw error;
    }
  };
  // The follower lock contains no epoch state. Both lanes read the single writer_epochs
  // authority; takeover/retirement acquire follower -> append before changing that row.
  // A crash therefore cannot leave two epoch copies disagreeing. WAL readers do not
  // reserve the canonical database's write lock while Git runs under the follower lock.
  let followerAsyncQueue: Promise<void> = Promise.resolve();
  const withFollowerTransaction = <T>(operation: () => T): T => {
    ensureOpen();
    followerDatabase ??= openEpochDatabase(options.databasePath.replace(/\.sqlite$/u, ".follower.sqlite"));
    return withImmediateTransaction(operation, followerDatabase);
  };
  const withFollowerTransactionAsync = async <T>(operation: () => Promise<T>): Promise<T> => {
    ensureOpen();
    const previous = followerAsyncQueue;
    let release!: () => void;
    followerAsyncQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      ensureOpen();
      const target = (followerDatabase ??= openEpochDatabase(
        options.databasePath.replace(/\.sqlite$/u, ".follower.sqlite"),
      ));
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec(
        "BEGIN IMMEDIATE",
      );
      try {
        const result = await operation();
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec(
          "COMMIT",
        );
        return result;
      } catch (error) {
        if (target.isTransaction) {
          /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ target.exec(
            "ROLLBACK",
          );
        }
        throw error;
      }
    } finally {
      release();
    }
  };
  const initialEpochFloor = options.initialEpochFloor;
  if (initialEpochFloor !== undefined) {
    withImmediateTransaction(() => {
      const previous = readCurrent(options.repoId),
        historyFloor = Number((selectFloor.get(options.repoId) as { readonly floor: number | null }).floor ?? 0),
        floor = Math.max(previous?.epoch ?? 0, historyFloor, initialEpochFloor);
      if (floor > historyFloor) insertHistory.run(options.repoId, floor);
      if (previous && previous.epoch <= Math.max(historyFloor, initialEpochFloor)) deleteCurrent.run(options.repoId);
    });
  }
  const assertState = (repoId: string, epoch: number, expectedHolderId: string): void => {
    const observed = readCurrent(repoId);
    if (!observed || observed.epoch !== epoch || observed.holderId !== expectedHolderId)
      throw new WriterEpochError(
        "writer_epoch_stale",
        `writer epoch ${epoch} for ${repoId} is stale; current epoch is ${observed?.epoch ?? "missing"}. ` +
          "Query the receipt or reacquire the writer epoch before retrying.",
      );
  };
  return {
    acquire: (repoId: string, observedLedgerEpoch: number): WriterEpochLease => {
      ensureOpen();
      if (!Number.isSafeInteger(observedLedgerEpoch) || observedLedgerEpoch < 0)
        throw new WriterEpochError("writer_epoch_invalid", "Observed ledger epoch must be a nonnegative safe integer");
      return withFollowerTransaction(() =>
        withImmediateTransaction(() => {
          const previous = readCurrent(repoId),
            floor = Number((selectFloor.get(repoId) as { readonly floor: number | null }).floor ?? 0),
            epoch = Math.max(previous?.epoch ?? 0, floor, observedLedgerEpoch) + 1,
            sameCenterRestart = previous !== null && observedLedgerEpoch <= previous.epoch && floor <= previous.epoch,
            continuityFloorEpoch = sameCenterRestart ? (previous.continuityFloorEpoch ?? previous.epoch) : epoch,
            lease: WriterEpochLease = {
              repoId,
              holderId: options.holderId,
              epoch,
              version: Math.max(previous?.version ?? 0, floor) + 1,
              issuedAt: options.now(),
              continuityFloorEpoch,
            } satisfies WriterEpochLease;
          if (!Number.isSafeInteger(epoch))
            throw new WriterEpochError(
              "writer_epoch_invalid",
              `writer epoch for ${repoId} exceeds the safe integer range`,
            );
          insertHistory.run(repoId, lease.epoch);
          upsertCurrent.run(
            repoId,
            lease.holderId,
            lease.epoch,
            lease.version,
            lease.issuedAt,
            continuityFloorEpoch,
            lease.epoch,
          );
          return lease;
        }),
      );
    },
    current: (repoId: string): WriterEpochLease | null => {
      ensureOpen();
      return readCurrent(repoId);
    },
    highWatermark: (repoId: string): number => {
      ensureOpen();
      const current = readCurrent(repoId)?.epoch ?? 0,
        history = Number((selectFloor.get(repoId) as { readonly floor: number | null }).floor ?? 0);
      return Math.max(current, history);
    },
    retireCurrent: (repoId: string): void => {
      withFollowerTransaction(() =>
        withImmediateTransaction(() => {
          deleteCurrent.run(repoId);
        }),
      );
    },
    assert: (repoId: string, epoch: number, expectedHolderId: string): void => {
      ensureOpen();
      assertState(repoId, epoch, expectedHolderId);
    },
    withAppendFence: <T>(repoId: string, epoch: number, expectedHolderId: string, operation: () => T): T =>
      withImmediateTransaction(() => {
        assertState(repoId, epoch, expectedHolderId);
        return operation();
      }),
    withFollowerFence: <T>(repoId: string, epoch: number, expectedHolderId: string, operation: () => T): T =>
      withFollowerTransaction(() => {
        assertState(repoId, epoch, expectedHolderId);
        return operation();
      }),
    withFollowerFenceAsync: <T>(
      repoId: string,
      epoch: number,
      expectedHolderId: string,
      operation: () => Promise<T>,
    ): Promise<T> =>
      withFollowerTransactionAsync(() => {
        assertState(repoId, epoch, expectedHolderId);
        return operation();
      }),
    close: () => {
      if (closed) return;
      closed = true;
      followerDatabase?.close();
      database.close();
    },
  };
}

type LegacyWriterEpochFloor = { readonly repo_id: unknown; readonly floor: unknown };
export interface LegacyWriterEpochMigrationResult {
  readonly schema: "writer-epoch-migration-receipt/v1";
  readonly state: OperationalStatus.WriterEpochMigrationState;
  readonly migratedRepos: readonly string[];
  readonly rejectedRepos: readonly {
    readonly repoId: string;
    readonly code: "writer_epoch_legacy_unreadable";
    readonly hint: string;
  }[];
}

const legacyFloorSql =
  "SELECT repo_id, MAX(epoch_floor) AS floor FROM (" +
  "SELECT repo_id, epoch AS epoch_floor FROM writer_epoch_history UNION ALL " +
  "SELECT repo_id, epoch AS epoch_floor FROM writer_epochs UNION ALL " +
  "SELECT repo_id, version AS epoch_floor FROM writer_epochs) GROUP BY repo_id ORDER BY repo_id";

function parseSafeFloorNumber(
  value: unknown,
  repoId: string,
): { readonly floor: number } | { readonly error: WriterEpochError } {
  if (typeof value === "bigint") {
    if (value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER))
      return {
        error: new WriterEpochError(
          "writer_epoch_legacy_unreadable",
          `legacy writer epoch floor is outside the safe integer range for repo ${repoId}`,
        ),
      };
    return { floor: Number(value) };
  }
  const floor = Number(value);
  if (!Number.isSafeInteger(floor) || floor < 1)
    return {
      error: new WriterEpochError(
        "writer_epoch_legacy_unreadable",
        `legacy writer epoch floor is not a safe positive integer for repo ${repoId}`,
      ),
    };
  return { floor };
}

function safeFloorNumber(value: unknown, repoId: string): number {
  const result = parseSafeFloorNumber(value, repoId);
  if ("error" in result) throw result.error;
  return result.floor;
}

function legacyFloorForRepo(database: DatabaseSync, repoId: string): number | null {
  const statement =
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
      "SELECT MAX(epoch_floor) AS floor FROM (" +
        "SELECT epoch AS epoch_floor FROM writer_epoch_history WHERE repo_id=? UNION ALL " +
        "SELECT epoch AS epoch_floor FROM writer_epochs WHERE repo_id=? UNION ALL " +
        "SELECT version AS epoch_floor FROM writer_epochs WHERE repo_id=?)",
    );
  statement.setReadBigInts(true);
  const row = statement.get(repoId, repoId, repoId) as { readonly floor: unknown };
  if (row.floor === null) return null;
  return safeFloorNumber(row.floor, repoId);
}

function legacyUnreadable(repoId: string, legacyPath: string, detail: string): WriterEpochError {
  return new WriterEpochError(
    "writer_epoch_legacy_unreadable",
    `Cannot read a safe legacy writer-epoch floor for repo ${repoId} from ${legacyPath}: ${detail}. ` +
      `Restore writer-epochs.sqlite from a backup, then run \`ha migrate writer-epoch\`; do not remove it or ` +
      "attach this repo with a reset epoch.",
  );
}

function targetEpochFloor(databasePath: string, repoId: string): number | null {
  if (!existsSync(databasePath)) return null;
  const database = new DatabaseSync(sqliteDatabasePath(databasePath), { readOnly: true });
  try {
    const statement =
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ database.prepare(
        "SELECT MAX(epoch_floor) AS floor FROM (" +
          "SELECT epoch AS epoch_floor FROM writer_epoch_history WHERE repo_id=? UNION ALL " +
          "SELECT epoch AS epoch_floor FROM writer_epochs WHERE repo_id=? UNION ALL " +
          "SELECT version AS epoch_floor FROM writer_epochs WHERE repo_id=?)",
      );
    statement.setReadBigInts(true);
    const row = statement.get(repoId, repoId, repoId) as { readonly floor: unknown };
    return row.floor === null ? null : safeFloorNumber(row.floor, repoId);
  } finally {
    database.close();
  }
}

function assertLegacyWriterEpochRepoMigrated(stateRoot: string, repoId: string, databasePath: string): void {
  const legacyPath = path.join(stateRoot, "writer-epochs.sqlite");
  if (!existsSync(legacyPath)) return;

  const legacy = new DatabaseSync(sqliteDatabasePath(legacyPath), { readOnly: true });
  try {
    const userVersion = Number(
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ (
        legacy.prepare("PRAGMA user_version").get() as { readonly user_version: number }
      ).user_version,
    );
    if (userVersion === 1) return;
    if (userVersion > 1)
      throw new WriterEpochError(
        "writer_epoch_legacy_unsupported",
        `legacy writer epoch database version ${userVersion} is newer than supported version 1 for repo ${repoId}; ` +
          `restore a compatible backup before attaching this repo`,
      );
    if (userVersion === 0) {
      let floor: number | null;
      try {
        floor = legacyFloorForRepo(legacy, repoId);
      } catch (error) {
        if (error instanceof WriterEpochError) throw legacyUnreadable(repoId, legacyPath, error.message);
        throw legacyUnreadable(repoId, legacyPath, error instanceof Error ? error.message : String(error));
      }
      if (floor === null) return;
      const importedFloor = targetEpochFloor(databasePath, repoId);
      if (importedFloor === null || importedFloor < floor)
        throw new WriterEpochError(
          "writer_epoch_migration_required",
          `Legacy writer-epoch state for repo ${repoId} has not been migrated. Run \`ha migrate writer-epoch\` ` +
            "with this daemon stopped, then retry the repository attach.",
        );
    }
  } catch (error) {
    if (error instanceof WriterEpochError) throw error;
    throw legacyUnreadable(repoId, legacyPath, error instanceof Error ? error.message : String(error));
  } finally {
    legacy.close();
  }
}

/** Convert the legacy shared authority as an explicit offline operation. */
export function migrateLegacyWriterEpochDatabase(stateRoot: string): LegacyWriterEpochMigrationResult {
  const legacyPath = path.join(stateRoot, "writer-epochs.sqlite");
  if (!existsSync(legacyPath))
    return { schema: "writer-epoch-migration-receipt/v1", state: "not-needed", migratedRepos: [], rejectedRepos: [] };

  const legacy =
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ new DatabaseSync(
      sqliteDatabasePath(legacyPath),
    );
  let transactionOpen = false;
  try {
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec(
      "PRAGMA busy_timeout=5000",
    );
    let userVersion = Number(
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ (
        legacy.prepare("PRAGMA user_version").get() as { readonly user_version: number }
      ).user_version,
    );
    if (userVersion === 1)
      return {
        schema: "writer-epoch-migration-receipt/v1",
        state: "already-migrated",
        migratedRepos: [],
        rejectedRepos: [],
      };
    if (userVersion > 1)
      throw new WriterEpochError(
        "writer_epoch_legacy_unsupported",
        `legacy writer epoch database version ${userVersion} is newer than supported version 1; ` +
          "restore a compatible backup before migrating",
      );
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec(
      "BEGIN IMMEDIATE",
    );
    transactionOpen = true;
    userVersion = Number(
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ (
        legacy.prepare("PRAGMA user_version").get() as { readonly user_version: number }
      ).user_version,
    );
    if (userVersion === 1) {
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec("COMMIT");
      transactionOpen = false;
      return {
        schema: "writer-epoch-migration-receipt/v1",
        state: "already-migrated",
        migratedRepos: [],
        rejectedRepos: [],
      };
    }
    if (userVersion > 1)
      throw new WriterEpochError(
        "writer_epoch_legacy_unsupported",
        `legacy writer epoch database version ${userVersion} is newer than supported version 1; ` +
          "restore a compatible backup before migrating",
      );

    let floors: readonly LegacyWriterEpochFloor[];
    try {
      const statement =
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.prepare(
          legacyFloorSql,
        );
      statement.setReadBigInts(true);
      floors = statement.all() as unknown as readonly LegacyWriterEpochFloor[];
    } catch (error) {
      throw legacyUnreadable("<unknown>", legacyPath, error instanceof Error ? error.message : String(error));
    }
    const migratedRepos: string[] = [],
      rejectedRepos: LegacyWriterEpochMigrationResult["rejectedRepos"][number][] = [];
    for (const row of floors) {
      const repoId = typeof row.repo_id === "string" ? row.repo_id : String(row.repo_id);
      if (!repoIdPattern.test(repoId)) {
        rejectedRepos.push({
          repoId,
          code: "writer_epoch_legacy_unreadable",
          hint: legacyUnreadable(repoId, legacyPath, "the repo id is invalid").message,
        });
        continue;
      }
      const parsedFloor = parseSafeFloorNumber(row.floor, repoId);
      if ("error" in parsedFloor) {
        rejectedRepos.push({
          repoId,
          code: "writer_epoch_legacy_unreadable",
          hint: legacyUnreadable(repoId, legacyPath, parsedFloor.error.message).message,
        });
        continue;
      }
      const migrated = openRepoEpochAuthority({
        databasePath: path.join(stateRoot, "writer-epochs", `${repoId}.sqlite`),
        repoId,
        holderId: "legacy-migration",
        now: () => new Date().toISOString(),
        initialEpochFloor: parsedFloor.floor,
      });
      migrated.close();
      migratedRepos.push(repoId);
    }
    if (rejectedRepos.length === 0)
      /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec(
        "PRAGMA user_version=1",
      );
    /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec("COMMIT");
    transactionOpen = false;
    return {
      schema: "writer-epoch-migration-receipt/v1",
      state: rejectedRepos.length > 0 ? "partial" : "migrated",
      migratedRepos,
      rejectedRepos,
    };
  } finally {
    try {
      if (transactionOpen)
        /* @gate-identity state-store/execution.source.storage.src.writer-epoch.sqlite-database */ legacy.exec(
          "ROLLBACK",
        );
    } finally {
      legacy.close();
    }
  }
}

function guardRetiredWriterEpoch(stateRoot: string, inner: PersistentWriterEpoch): PersistentWriterEpoch {
  return {
    acquire: (repoId, observedLedgerEpoch = 0) => {
      if (!repoId) throw new WriterEpochError("writer_epoch_invalid", "repoId is required for writer epoch allocation");
      throwIfWriterEpochRetired(stateRoot, repoId);
      return inner.acquire(repoId, observedLedgerEpoch);
    },
    current: (repoId) => inner.current(repoId),
    highWatermark: (repoId) => inner.highWatermark(repoId),
    retireCurrent: (repoId) => inner.retireCurrent(repoId),
    assert: (repoId, epoch, expectedHolderId) => {
      throwIfWriterEpochRetired(stateRoot, repoId);
      inner.assert(repoId, epoch, expectedHolderId);
    },
    withAppendFence: (repoId, epoch, expectedHolderId, operation) => {
      throwIfWriterEpochRetired(stateRoot, repoId);
      return inner.withAppendFence(repoId, epoch, expectedHolderId, operation);
    },
    withFollowerFence: (repoId, epoch, expectedHolderId, operation) => {
      throwIfWriterEpochRetired(stateRoot, repoId);
      return inner.withFollowerFence(repoId, epoch, expectedHolderId, operation);
    },
    ...(inner.withFollowerFenceAsync
      ? {
          withFollowerFenceAsync: (repoId, epoch, expectedHolderId, operation) => {
            throwIfWriterEpochRetired(stateRoot, repoId);
            return inner.withFollowerFenceAsync!(repoId, epoch, expectedHolderId, operation);
          },
        }
      : {}),
    close: () => inner.close(),
  };
}

export function openPersistentWriterEpoch(options: {
  readonly stateRoot: string;
  readonly holderId?: string;
  readonly now?: () => string;
  readonly storage?: StorageBackendConfig;
  readonly storageByRepo?: Readonly<Record<string, StorageBackendConfig>>;
  readonly initialEpochFloor?: number;
}): PersistentWriterEpoch {
  if (options.storage?.backend === "postgres")
    return guardRetiredWriterEpoch(
      options.stateRoot,
      requireExternalWriterEpochOpener("postgres")({ ...options, storage: options.storage }),
    );
  /* @gate-identity state-store/execution.source.storage.src.writer-epoch.filesystem-store */ mkdirSync(
    options.stateRoot,
    { recursive: true },
  );
  const holderId = options.holderId ?? `center-${process.pid}-${randomUUID()}`,
    now = options.now ?? (() => new Date().toISOString()),
    authorities = new Map<string, ReturnType<typeof openRepoEpochAuthority> | PersistentWriterEpoch>();
  let closed = false;
  const ensureOpen = (): void => {
    if (closed) throw new WriterEpochError("writer_epoch_invalid", "writer epoch authority is closed");
  };
  const authorityFor = (repoId: string): ReturnType<typeof openRepoEpochAuthority> | PersistentWriterEpoch => {
    ensureOpen();
    // The repository id becomes a path component of its epoch database.
    if (!repoIdPattern.test(repoId))
      throw new WriterEpochError("writer_epoch_invalid", `repoId ${repoId} is invalid for a writer epoch database`);
    let authority = authorities.get(repoId);
    if (!authority) {
      const storage = options.storageByRepo?.[repoId];
      if (storage?.backend === "postgres") {
        authority = guardRetiredWriterEpoch(
          options.stateRoot,
          requireExternalWriterEpochOpener("postgres")({ ...options, storage }),
        );
        authorities.set(repoId, authority);
        return authority;
      }
      const databasePath = path.join(options.stateRoot, "writer-epochs", `${repoId}.sqlite`);
      assertLegacyWriterEpochRepoMigrated(options.stateRoot, repoId, databasePath);
      authority = openRepoEpochAuthority({
        databasePath,
        repoId,
        holderId,
        now,
        initialEpochFloor: options.initialEpochFloor,
      });
      authorities.set(repoId, authority);
    }
    return authority;
  };
  return guardRetiredWriterEpoch(options.stateRoot, {
    acquire: (repoId, observedLedgerEpoch = 0) => {
      if (!repoId) throw new WriterEpochError("writer_epoch_invalid", "repoId is required for writer epoch allocation");
      return authorityFor(repoId).acquire(repoId, observedLedgerEpoch);
    },
    current: (repoId) => authorityFor(repoId).current(repoId),
    highWatermark: (repoId) => authorityFor(repoId).highWatermark(repoId),
    retireCurrent: (repoId) => authorityFor(repoId).retireCurrent(repoId),
    assert: (repoId, epoch, expectedHolderId = holderId) =>
      authorityFor(repoId).assert(repoId, epoch, expectedHolderId),
    withAppendFence: (repoId, epoch, expectedHolderId, operation) =>
      authorityFor(repoId).withAppendFence(repoId, epoch, expectedHolderId, operation),
    withFollowerFence: (repoId, epoch, expectedHolderId, operation) =>
      authorityFor(repoId).withFollowerFence(repoId, epoch, expectedHolderId, operation),
    withFollowerFenceAsync: (repoId, epoch, expectedHolderId, operation) => {
      const authority = authorityFor(repoId);
      if (authority.withFollowerFenceAsync)
        return authority.withFollowerFenceAsync(repoId, epoch, expectedHolderId, operation);
      return Promise.reject(new WriterEpochError("writer_epoch_invalid", "Asynchronous follower fence unavailable"));
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const authority of authorities.values()) authority.close();
      authorities.clear();
    },
  });
}

// Descriptor checks reuse one authority per state root for the life of this thread. A repo writer
// is one worker thread serving one repository, so its epoch database opens once per writer, not
// once per check; the authority itself keys databases per repository.
const descriptorAuthorities = new Map<
  string,
  { readonly stateRoot: string; readonly authority: PersistentWriterEpoch; readonly sqliteBacked: boolean }
>();

function descriptorAuthority(descriptor: WriterEpochFenceDescriptor): PersistentWriterEpoch {
  validateWriterEpochFenceDescriptor(descriptor);
  const key = `${descriptor.stateRoot}\0${descriptor.repoId}`;
  let entry = descriptorAuthorities.get(key);
  if (!entry) {
    const storage = writerEpochStorage(descriptor);
    const authority = openPersistentWriterEpoch({
      stateRoot: descriptor.stateRoot,
      holderId: descriptor.holderId,
      storage,
    });
    entry = {
      stateRoot: descriptor.stateRoot,
      authority,
      sqliteBacked: !storage || storage.backend === "sqlite",
    };
    descriptorAuthorities.set(key, entry);
  }
  return entry.authority;
}

export function withWriterEpochFenceDescriptor<T>(descriptor: WriterEpochFenceDescriptor, operation: () => T): T {
  return descriptorAuthority(descriptor).withAppendFence(
    descriptor.repoId,
    descriptor.epoch,
    descriptor.holderId,
    operation,
  );
}

/** Host follower mutations exclude takeover, without excluding canonical appends. */
export function withFollowerEpochFenceDescriptor<T>(descriptor: WriterEpochFenceDescriptor, operation: () => T): T {
  return descriptorAuthority(descriptor).withFollowerFence(
    descriptor.repoId,
    descriptor.epoch,
    descriptor.holderId,
    operation,
  );
}

/** Asynchronous follower fence: releases the orchestration event loop while subprocesses run inside the lock. */
export async function withFollowerEpochFenceDescriptorAsync<T>(
  descriptor: WriterEpochFenceDescriptor,
  operation: () => Promise<T>,
): Promise<T> {
  const authority = descriptorAuthority(descriptor);
  if (authority.withFollowerFenceAsync)
    return await authority.withFollowerFenceAsync(descriptor.repoId, descriptor.epoch, descriptor.holderId, operation);
  throw new WriterEpochError("writer_epoch_invalid", "Asynchronous follower fence unavailable");
}

export function assertWriterEpochFenceDescriptor(descriptor: WriterEpochFenceDescriptor): void {
  descriptorAuthority(descriptor).assert(descriptor.repoId, descriptor.epoch, descriptor.holderId);
}

export function closeWriterEpochFenceDescriptors(): void {
  for (const { authority } of descriptorAuthorities.values()) authority.close();
  descriptorAuthorities.clear();
}

export function closeWriterEpochFenceDescriptor(input: { readonly stateRoot: string; readonly repoId: string }): void {
  const targetKey = `${input.stateRoot}\0${input.repoId}`,
    entry = descriptorAuthorities.get(targetKey);
  if (!entry) return;
  entry.authority.close();
  const remaining = [...descriptorAuthorities.entries()].filter(([key]) => key !== targetKey);
  descriptorAuthorities.clear();
  for (const [key, value] of remaining) descriptorAuthorities.set(key, value);
}

export function closeWriterEpochFenceDescriptorsUnder(rootDir: string): void {
  const root = path.resolve(rootDir),
    remaining: [
      string,
      { readonly stateRoot: string; readonly authority: PersistentWriterEpoch; readonly sqliteBacked: boolean },
    ][] = [];
  for (const [key, entry] of descriptorAuthorities) {
    const relative = path.relative(root, path.resolve(entry.stateRoot));
    if (!entry.sqliteBacked || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      remaining.push([key, entry]);
      continue;
    }
    entry.authority.close();
  }
  descriptorAuthorities.clear();
  for (const [key, value] of remaining) descriptorAuthorities.set(key, value);
}

function leaseFromRow(row: EpochRow): WriterEpochLease {
  const certifiedContinuityFloor =
    row.continuity_epoch === row.epoch &&
    row.continuity_floor_epoch != null &&
    row.continuity_floor_epoch >= 1 &&
    row.continuity_floor_epoch <= row.epoch
      ? row.continuity_floor_epoch
      : undefined;
  return {
    repoId: row.repo_id,
    holderId: row.holder_id,
    epoch: row.epoch,
    version: row.version,
    issuedAt: row.issued_at,
    ...(certifiedContinuityFloor !== undefined ? { continuityFloorEpoch: certifiedContinuityFloor } : {}),
  };
}

function validateWriterEpochFenceDescriptor(descriptor: WriterEpochFenceDescriptor): void {
  if (
    descriptor.schema !== "harness-writer-epoch-fence/v1" ||
    !descriptor.stateRoot ||
    !descriptor.repoId ||
    !descriptor.holderId ||
    !Number.isSafeInteger(descriptor.epoch) ||
    descriptor.epoch < 1 ||
    (descriptor.continuityFloorEpoch !== undefined &&
      (!Number.isSafeInteger(descriptor.continuityFloorEpoch) ||
        descriptor.continuityFloorEpoch < 1 ||
        descriptor.continuityFloorEpoch > descriptor.epoch))
  )
    throw new WriterEpochError("writer_epoch_invalid", "writer epoch fence descriptor is invalid");
}

export function advancePersistentWriterEpochFloor(input: {
  readonly stateRoot: string;
  readonly repoId: string;
  readonly minimumEpoch: number;
  readonly now?: () => string;
  readonly storage?: StorageBackendConfig;
}): number {
  if (!repoIdPattern.test(input.repoId))
    throw new WriterEpochError("writer_epoch_invalid", `repoId ${input.repoId} is invalid for a writer epoch database`);
  if (!Number.isSafeInteger(input.minimumEpoch) || input.minimumEpoch < 1)
    throw new WriterEpochError("writer_epoch_invalid", "minimumEpoch must be a positive safe integer");
  if (input.storage?.backend === "postgres") {
    const authority = requireExternalWriterEpochOpener("postgres")({
      stateRoot: input.stateRoot,
      storage: input.storage,
      now: input.now,
      initialEpochFloor: input.minimumEpoch,
    });
    try {
      authority.retireCurrent(input.repoId);
      return Math.max(authority.highWatermark(input.repoId), input.minimumEpoch);
    } finally {
      authority.close();
    }
  }
  const databasePath = path.join(input.stateRoot, "writer-epochs", `${input.repoId}.sqlite`);
  assertLegacyWriterEpochRepoMigrated(input.stateRoot, input.repoId, databasePath);
  const authority = openRepoEpochAuthority({
    databasePath,
    repoId: input.repoId,
    holderId: `switchover-floor-${process.pid}`,
    now: input.now ?? (() => new Date().toISOString()),
    initialEpochFloor: input.minimumEpoch,
  });
  try {
    authority.retireCurrent(input.repoId);
    return authority.highWatermark(input.repoId);
  } finally {
    authority.close();
  }
}

export function readLedgerWriterEpoch(
  repoId: string,
  rootDir: string | null | undefined,
  storage?: StorageBackendConfig,
): number {
  if (storage?.backend === "postgres") return 0;
  if (typeof rootDir !== "string") return 0;
  const generation = resolveActiveGeneration({ rootInput: rootDir, repoId }),
    databasePath = sqliteLedgerPath(rootDir, generation);
  if (!existsSync(databasePath)) return 0;
  const ledger = openSqliteEventStore({ repoId, rootInput: rootDir, generation, readOnly: true });
  try {
    return ledger.writerFence()?.epoch ?? 0;
  } finally {
    ledger.close();
  }
}
