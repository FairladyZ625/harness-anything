export * from "./entity-store.ts";
export { cmdShellInvocation } from "./cmd-command-line.ts";
export * from "./local-version-control-system.ts";
export { GitBundleError, createIncrementalGitBundle, unbundleGitBundleToRef } from "./git-bundle.ts";
export {
  ledgerGitPath,
  resolveLedgerGitLayout,
  findLedgerGitLayout,
  findCanonicalLedgerGitLayout,
} from "./ledger-git-layout.ts";
export {
  checkpointSqliteLedgerAtPath,
  migrateEventsToSqlite,
  openSqliteEventStore,
  sqliteLedgerPath,
  type SqliteWalCheckpointResult,
} from "./sqlite-event-store.ts";
export {
  DEFAULT_SNAPSHOT_DISK_RESERVE_BYTES,
  EDGE_UPGRADE_SNAPSHOT_SCHEMA,
  UpgradeSnapshotError,
  checkpointAndVerifyGenerationThreeLedger,
  createPreUpgradeLedgerSnapshot,
  defaultAvailableDiskBytes,
  pruneOldUpgradeSnapshots,
  restorePreUpgradeLedgerSnapshot,
  verifyPostUpgradeLedgerContinuity,
  verifyPreUpgradeLedgerSnapshot,
  type EdgeUpgradeSnapshotManifestV1,
  type UpgradeSnapshotCloneMethod,
  type UpgradeSnapshotFileEntryV1,
  type VerifiedLedgerCutWitness,
} from "./generation-three-upgrade-snapshot.ts";
export {
  legacySqliteProjectionPath,
  listProjectionCacheCandidates,
  parseVersionedProjectionFilename,
  sqliteProjectionFilename,
  sqliteProjectionPath,
  type ProjectionCacheCandidate,
} from "./sqlite-ledger-layout.ts";
export { resolveActiveGeneration } from "./sqlite-event-store.ts";
export { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
export { reconcileSqliteEvents } from "./sqlite-ledger-reconcile.ts";
export { closeSqliteEventStoresUnder } from "./sqlite-ledger-connections.ts";
export { DEFAULT_REPLICA_LOG_WINDOW_COMMITS, openReplicaStore } from "./replica-store.ts";
export type { ReplicationCommit, ReplicationPosition } from "./replication-log.ts";
export { contentClaims as replicationContentClaims } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
export {
  createLedgerBackup,
  stageLedgerBackup,
  type LedgerBackupCapture,
  type LedgerBackupStage,
  drillLedgerBackup,
  readOfflineLedgerEvents,
  readVerifiedLedgerBackup,
  restoreLedgerBackup,
  restoreDrillRetentionFor,
  sha256File,
} from "./ledger-backup.ts";
export { applyLedgerBackupRetention, type LedgerBackupRetentionPolicyV1 } from "./ledger-backup-retention.ts";
export {
  activateEmptyCanonicalGeneration,
  convertLegacyGeneration,
  createImmutableLegacyGenerationSnapshot,
  createImmutableLegacyGenerationSnapshotFromStoppedRepository,
  legacyGenerationSnapshotPath,
  planLegacyGenerationSnapshotConversion,
  readImmutableLegacyGenerationSnapshot,
} from "./legacy-generation-conversion.ts";
export type { StoppedLegacySourceEvidenceV1 } from "./legacy-generation-conversion.ts";
export { assertNoPendingHistoricalRewrites, planLegacyGenerationConversion } from "./event-shape-migration.ts";
export { applyAttachMigrations } from "./attach-migrations.ts";
export * from "./task-event-store.ts";
export {
  attachSqliteGitFollower,
  makeSqliteTaskEventStoreWithGitFollower,
  publishPendingSqliteGitOutbox,
} from "./sqlite-git-outbox-publisher.ts";
export { runCompletionGenerationConversion } from "./completion-generation-conversion.ts";

export { replicationCommitChunks, replicationCommitBytes, REPLICATION_PAGE_BYTES } from "./replication-log.ts";
export type { SqliteEventRow } from "./sqlite-event-store-types.ts";
