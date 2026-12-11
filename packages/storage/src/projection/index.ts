export * from "./rebuildable-task-projection.ts";
export { taskProjectionSchemaVersion } from "./projection-schema.ts";
export { ProjectionContentBlobError, ProjectionEventSourceError } from "./rebuildable-task-projection-sql.ts";
export { readLegacyMigrationSource } from "./cold-rebuild-source.ts";
export type { ColdDecisionProjectionRow, ColdRebuildIssue, ColdRebuildSource } from "./cold-rebuild-source.ts";
export {
  legacyRelationManualReason,
  normalizeLegacyRelationMigrationEvent,
} from "../migration/legacy-relation-normalization.ts";
export { readMarkdownSource, taskEntryToRow } from "./sqlite-task-source.ts";
export type { TaskSourceEntry } from "./sqlite-task-source.ts";
export {
  projectDecisionReadiness,
  projectDecisionReadinessAsync,
  type AsyncDecisionReadinessSource,
} from "./decision-readiness-projection.ts";
export { projectionCatchUpLimit } from "./catch-up-limit.ts";
export {
  revisionGuardSatisfied,
  runFoldAsync,
  runFoldSync,
  type AsyncFoldReadResolver,
  type FoldOptions,
  type ProjectionDeltaOp,
  type ProjectionFoldBatch,
  type ProjectionReadRequest,
  type RelationFreshnessColumns,
  type RevisionGuard,
  type SyncFoldReadResolver,
} from "./algebraic-delta/delta-ops.ts";
export { foldCanonicalEvent } from "./algebraic-delta/fold-event.ts";
export { InMemoryAlgebraicProjectionStore } from "./algebraic-delta/in-memory-delta-store.ts";
export {
  createSqliteFoldReadResolver,
  executeSqliteDeltaOps,
  type SqliteDeltaDriverContext,
} from "./rebuildable-task-projection-event-application.ts";
export {
  CANONICAL_PROJECTION_TABLES,
  assertZeroProjectionDiff,
  canonicalProjectionStateDigest,
  diffCanonicalProjections,
  extractInMemoryCanonicalProjection,
  extractPgCanonicalProjection,
  extractSqliteCanonicalProjection,
  replayInMemoryShadowOracle,
  type CanonicalProjectionSnapshot,
  type CanonicalProjectionTableName,
  type ProjectionParityDigest,
  type ProjectionRowDiff,
} from "./algebraic-delta/shadow-parity-oracle.ts";
