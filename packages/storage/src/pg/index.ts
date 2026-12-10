export { createPgStorageBackend, resolvePostgresEventStoreScope } from "./backend.ts";
export type { PgStorageBackend, PgStorageBackendOptions } from "./backend.ts";
export {
  ensurePgProjectionSchema,
  grantPgProjectionRuntimeAccess,
  PG_PROJECTION_SCHEMA_VERSION,
  PG_PROJECTION_TABLES,
  projectionDdl,
} from "./pg-projection-schema.ts";
export {
  PG_SCHEMA_MIGRATION_REMEDIATION,
  PostgresSchemaMigrationError,
  applyPostgresEventLedgerSchemaOnline,
  expectedPostgresSchemaShape,
  grantPostgresRuntimeAccess,
  inspectPostgresSchema,
  migratePostgresSchema,
  normalizePostgresRuntimeError,
  redactPostgresUrl,
  verifyPostgresRuntimeSchema,
  type PostgresExpectedSchemaShape,
  type PostgresSchemaInspection,
  type PostgresSchemaMigrationMode,
  type PostgresSchemaMigrationPlan,
  type PostgresSchemaMigrationResult,
} from "./pg-schema-migration.ts";
export {
  materializePgProjectionEvent,
  materializePgProjectionEvents,
  projectionStateDigest,
  rebuildPgProjection,
} from "./pg-task-event-materialize.ts";
export type {
  PgProjectionEventInput,
  PgProjectionMaterializationReceipt,
  PgProjectionRebuildInput,
  PgProjectionScope,
} from "./pg-task-event-materialize.ts";
export { backfillPgArtifactDocuments } from "./pg-artifact-timeline.ts";
export {
  backfillPgDefaultEventSummaries,
  backfillPgDefaultEventSummariesPage,
  pgDefaultEventSummaryGate,
} from "./pg-event-read-index-migration.ts";
export { createPgTaskProjectionSource } from "./pg-task-source.ts";
export type { PgProjectionCut, PgTaskProjectionSource, PgTaskProjectionSourceOptions } from "./pg-task-source.ts";
export { createPgTaskQueryReader } from "./pg-task-query-reader.ts";
export type { PgTaskQueryMethods, PgTaskQueryReader, PgTaskQueryReaderOptions } from "./pg-task-query-reader.ts";
export {
  createPgEntityStore,
  persistPgEntityDeclaration,
  persistPgEntityDeclarationInTransaction,
} from "./pg-entity-store.ts";
export type { PgEntityDeclarationStore, PgEntityDeclarationWrite, PgEntityStoreOptions } from "./pg-entity-store.ts";

export { backfillPgDecisionSearchPage } from "./pg-decision-search.ts";
export { backfillPgRelationFreshnessPage } from "./pg-relation-freshness.ts";
export { backfillPgRelationReaderIndexPage } from "./pg-relation-queries.ts";
export {
  acquirePgCycleDomainLock,
  admitPgRelationCycleFree,
  admitPgRelationEdge,
  cycleDomainLockKeys,
  findPgRelationCycleWitness,
} from "./pg-relation-cycle-admission.ts";
export type {
  PgCycleAdmissionLockMode,
  PgCycleDomainKey,
  PgRelationEdgeAdmissionInput,
} from "./pg-relation-cycle-admission.ts";
export { createPgFoldReadResolver, executePgDeltaOps, type PgDeltaDriverContext } from "./pg-delta-driver.ts";
