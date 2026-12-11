import "./pg/sql-task-query-reader.ts";
export * from "./store/index.ts";
export * from "./postgres/index.ts";
export * from "./pg/index.ts";
export {
  resolveStorageBackend,
  unsupportedStorageBackendError,
  readNodeMaterializationDocuments,
  readNodeMaterializationPolicyDelta,
  requireTaskMaterializationMetadata,
} from "./storage-backend.ts";
export type {
  ContentBlobStoreConfig,
  PGliteStorageBackendConfig,
  PostgresStorageBackendConfig,
  ResolvedStorageBackend,
  S3BlobStoreConfig,
  S3BlobStoreCredentialsConfig,
  S3BlobStoreCredentialsFromEnvConfig,
  SqliteStorageBackendConfig,
  StorageBackend,
  StorageBackendConfig,
  StorageBackendOptions,
  StorageScope,
} from "./storage-backend.ts";
export {
  makeTaskProjection,
  makeTaskProjectionReader,
  ProjectionIdentityMismatchError,
} from "./projection/rebuildable-task-projection.ts";
export type {
  PGliteTaskProjectionFactoryOptions,
  PGliteTaskProjectionReaderFactoryOptions,
  PostgresTaskProjectionFactoryOptions,
  PostgresTaskProjectionReaderFactoryOptions,
  TaskProjectionFactoryOptions,
  TaskProjectionReaderFactoryOptions,
} from "./projection/rebuildable-task-projection-factory.ts";
export { withProjectionSqlHeartbeat } from "./projection/rebuildable-task-projection-sql.ts";
export { readLegacyMigrationSource } from "./projection/cold-rebuild-source.ts";
export {
  legacyRelationManualReason,
  normalizeLegacyRelationMigrationEvent,
} from "./migration/legacy-relation-normalization.ts";
export { readMarkdownSource, taskEntryToRow } from "./projection/sqlite-task-source.ts";
export type { TaskSourceEntry } from "./projection/sqlite-task-source.ts";
export {
  projectDecisionReadiness,
  projectDecisionReadinessAsync,
  type AsyncDecisionReadinessSource,
} from "./projection/decision-readiness-projection.ts";
export {
  CANONICAL_PROJECTION_TABLES,
  InMemoryAlgebraicProjectionStore,
  assertZeroProjectionDiff,
  canonicalProjectionStateDigest,
  createSqliteFoldReadResolver,
  diffCanonicalProjections,
  executeSqliteDeltaOps,
  extractInMemoryCanonicalProjection,
  extractPgCanonicalProjection,
  extractSqliteCanonicalProjection,
  foldCanonicalEvent,
  replayInMemoryShadowOracle,
  revisionGuardSatisfied,
  runFoldAsync,
  runFoldSync,
  type AsyncFoldReadResolver,
  type CanonicalProjectionSnapshot,
  type CanonicalProjectionTableName,
  type FoldOptions,
  type ProjectionDeltaOp,
  type ProjectionFoldBatch,
  type ProjectionParityDigest,
  type ProjectionReadRequest,
  type ProjectionRowDiff,
  type RelationFreshnessColumns,
  type RevisionGuard,
  type SqliteDeltaDriverContext,
  type SyncFoldReadResolver,
} from "./projection/index.ts";
export {
  createLocalKbFtsIndex,
  type LocalKbFtsIndex,
  type LocalKbIndexSyncStats,
  type LocalKbSearchQuery,
} from "./projection/local-kb-fts-index.ts";
export type {
  ColdDecisionProjectionRow,
  ColdRebuildIssue,
  ColdRebuildSource,
} from "./projection/cold-rebuild-source.ts";
export { eventShapeMigrations } from "./store/event-shape-migration.ts";
export type { DaemonStorageConfig } from "./storage-daemon-composition.ts";
export { withStorageWriteRequest, activeStorageWriteRequest } from "./pg/pg-task-query-reader.ts";
export {
  readDaemonStorageConfig,
  resolveRequiredStorageBackend,
  enforceRepoStorageBackend,
  prepareDaemonRepoStorage,
  acquireRepoStorageLock,
  makeDaemonProjectionReader,
  registerDaemonRepo,
  openFleetStorage,
  fleetBackupRequiresWriter,
  daemonWriterSupportsCommitPhase,
  daemonWriterEntryName,
  readDaemonHarnessConfig,
} from "./storage-daemon-composition.ts";
export { createReplicationRetention, openReplicationSlots, replicationSlotKey } from "./fleet-replication-slot.ts";
export type {
  ReplicaDeliveryKey,
  ReplicationAcknowledgement,
  ReplicationSlotKey,
  ReplicationSlotLease,
  ReplicationSlots,
} from "./fleet-replication-slot.ts";
export { replicaDeliveryLeases } from "./fleet-replica-delivery-lease.ts";
export type { ReplicaDeliveryLease, ReplicaTransferMetrics } from "./fleet-replica-delivery-lease.ts";
export {
  advancePersistentWriterEpochFloor,
  assertWriterEpochFenceDescriptor,
  closeWriterEpochFenceDescriptor,
  closeWriterEpochFenceDescriptors,
  migrateLegacyWriterEpochDatabase,
  openPersistentWriterEpoch,
  readLedgerWriterEpoch,
  withWriterEpochFenceDescriptor,
  withFollowerEpochFenceDescriptor,
  withFollowerEpochFenceDescriptorAsync,
  WriterEpochError,
} from "./writer-epoch.ts";
export type { PersistentWriterEpoch, WriterEpochFenceDescriptor, WriterEpochLease } from "./writer-epoch.ts";
export { startBaseBackup, fleetBaseBackupTrace } from "./fleet-basebackup.ts";
export type {
  BaseBackupArchive,
  BaseBackupFormat,
  BaseBackupInput,
  BaseBackupMetadata,
  BaseBackupMode,
  BaseBackupObjectEntry,
  BaseBackupObjectTier,
  BaseBackupSchema,
} from "./fleet-basebackup.ts";
export {
  COLD_BLOB_SIZE_THRESHOLD_BYTES,
  FLEET_BASEBACKUP_V4_HOTSET_VERSION,
  createHotSetTracker,
  listLedgerClaimedContentObjects,
  type HotSetTracker,
  type HotSetTrackerOptions,
} from "./fleet-basebackup-hotset.ts";
export { BASE_BACKUP_ARCHIVE_ROOT } from "./fleet-basebackup-layout.ts";

export * from "./durable-file.ts";
export {
  IMMUTABLE_CAS_OBJECT_PATH_PATTERN,
  clearRefsVolumeProbeCache,
  cloneFileWithHardlinkPreferenceSync,
  cloneImmutableTree,
  cloneTreeSync,
  copyFileWithFicloneFallbackSync,
  createSyncCloneSessionState,
  createWindowsRefsMutableCloner,
  isImmutableCasObjectPath,
  isMutableFilePath,
  probeRefsVolume,
  tryCloneMutableFile,
} from "./immutable-tree-clone.ts";
export type {
  CloneFileSyncOptions,
  CloneFileSyncResult,
  CloneImmutableTreeOptions,
  CloneTreeStats,
  CloneTreeSyncOptions,
  ImmutableCloneFileSystem,
  MutableFileCloner,
  ProbeRefsVolumeOptions,
  RefsVolumeProbeResult,
  SyncCloneSessionState,
  TryCloneMutableFileOptions,
  TryCloneMutableFileResult,
  WindowsRefsMutableClonerOptions,
} from "./immutable-tree-clone.ts";

export * from "./migration-projection-oracle.ts";
export * from "./migration-values.ts";

export { runStorageMigration } from "./migration/open.ts";
export type { StorageMigrationLocation } from "./migration/open.ts";

export {
  applyCanonicalTree,
  revokeCanonicalTree,
  type DegradedSymbolicLinkDiagnostic,
} from "./canonical-tree-materialization.ts";

export { hydrateReplicaSeed } from "./fleet-replica-seed.ts";
export { configureWriterEpochStorage } from "./writer-epoch-storage.ts";

export {
  exportCenterRelocation,
  importCenterRelocation,
  readRelocationManifest,
  retireCenter,
  stageCenterRelocation,
  verifyRelocationBundle,
  promoteFromEdge,
  EdgeReplicaIntegrityError,
  promoteFromEdgeAuditPath,
  CenterMigratingError,
  CenterMovedError,
  centerMigratingPath,
  centerMovedDetails,
  centerMovedError,
  centerRelocatedPath,
  centerRelocatedRepoPath,
  clearCenterMigrating,
  enterCenterMigrating,
  readCenterMigrating,
  readCenterRelocated,
  readWriterEpochRetirementSeal,
  throwIfCenterMigrating,
  throwIfCenterRelocated,
  throwIfWriterEpochRetired,
  writeCenterRelocated,
  writerEpochRetirementSealPath,
  writeWriterEpochRetirementSeal,
} from "./center-relocation.ts";
export {
  centerSwitchoverFencePath,
  clearCenterSwitchoverFence,
  isSwitchoverAttemptInvalidated,
  markCenterSwitchoverFenceDemoted,
  readCenterSwitchoverFence,
  recordInvalidatedSwitchoverAttempt,
  switchoverInvalidatedAttemptsPath,
  writeCenterSwitchoverFence,
} from "./center-relocation-state.ts";
export type {
  CenterMigratingStateV1,
  CenterMovedDetails,
  CenterRelocatedTombstoneV1,
  CenterSwitchoverFenceV1,
  SwitchoverInvalidatedAttemptsV1,
  WriterEpochRetirementSealV1,
} from "./center-relocation-state.ts";
export {
  CenterSwitchoverStorageError,
  cedeCenterForSwitchover,
  invalidateTargetSwitchoverAttempt,
  promoteReplicaForSwitchover,
  readCenterFrozenCut,
  rollbackCenterSwitchover,
  switchoverActivationAuditPath,
  switchoverRollbackAuditPath,
} from "./center-switchover.ts";
export type {
  CedeCenterForSwitchoverInput,
  CenterFrozenCutSnapshot,
  CenterReplicationLogRow,
  PromoteReplicaForSwitchoverInput,
  PromoteReplicaForSwitchoverResult,
  RollbackCenterSwitchoverInput,
  RollbackCenterSwitchoverResult,
} from "./center-switchover.ts";
export type {
  CenterRelocationManifestV1,
  ExportCenterRelocationInput,
  ExportCenterRelocationRbacContext,
  ImportCenterRelocationInput,
  ImportCenterRelocationRbacContext,
  RelocationBundleFileV1,
  RelocationBundleManifestV1,
  StageCenterRelocationInput,
  PromoteFromEdgeInput,
  PromoteFromEdgeResult,
} from "./center-relocation.ts";

export { openReplicaProjection } from "./replica-projection.ts";

export {
  prepareStorageWorkerContext,
  installStorageWorkerContext,
  requiresStorageWorkerContext,
  supportsPooledReadRuntimeCache,
} from "./storage-worker-context.ts";
export type { StorageWorkerContext } from "./storage-worker-context.ts";

export {
  attachSqliteGitFollower,
  makeSqliteTaskEventStoreWithGitFollower,
  publishPendingSqliteGitOutbox,
} from "./store/sqlite-git-outbox-publisher.ts";
export { attachPgGitFollower } from "./pg/pg-git-outbox-publisher.ts";

export type { PgGitFollowerHandle, PgGitFollowerMountContext } from "./postgres/pg-canonical-event-store.ts";
