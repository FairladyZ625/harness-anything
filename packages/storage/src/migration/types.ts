import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type { LedgerCutIdentity } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import type { PostgresEventStoreScope } from "../postgres/pg-event-store.ts";
import type { SqliteCommandOutcome, SqliteEventRow } from "../store/sqlite-event-store.ts";

export type MigrationPhase = OperationalStatus.MigrationPhase;
export interface StorageMigrationRecord {
  readonly runId: string;
  readonly source: string;
  readonly target: string;
  readonly role: "source" | "target";
  readonly phase: MigrationPhase;
  readonly epoch: number;
  readonly cut: LedgerCutIdentity;
  readonly tupleCuts?: readonly {
    readonly tenantId: string;
    readonly projectId: string;
    readonly cut: LedgerCutIdentity;
  }[];
}
export interface MigrationEvent extends SqliteEventRow {
  readonly readers: readonly string[];
  readonly policyEpoch: number;
}
export interface MigrationOutcome extends SqliteCommandOutcome {
  readonly readers: readonly string[];
  readonly policyEpoch: number;
}
export interface MigrationBlobEntry {
  readonly sha256: string;
  readonly size: number;
  readonly readers: readonly string[];
  readonly policyEpoch: number;
}
export interface MigrationDocumentHead {
  readonly path: string;
  readonly sha256: string | null;
  readonly size: number | null;
  readonly nodeKind: string | null;
  readonly revision: number;
  readonly readers: readonly string[];
  readonly policyEpoch: number;
}
export interface MigrationProjectionWitness {
  readonly digest: `sha256:${string}`;
  readonly sections: Readonly<Record<string, `sha256:${string}`>>;
}
export interface MigrationTupleFiles {
  readonly events: string;
  readonly outcomes: string;
  readonly blobs: string;
  readonly documentHeads: string;
  readonly blobDirectory: string;
}
export interface MigrationTupleCounts {
  readonly events: number;
  readonly outcomes: number;
  readonly blobs: number;
  readonly blobBytes: number;
  readonly documentHeads: number;
}
export interface MigrationTupleDigests {
  readonly events: `sha256:${string}`;
  readonly outcomes: `sha256:${string}`;
  readonly blobs: `sha256:${string}`;
  readonly documentHeads: `sha256:${string}`;
}
export interface MigrationTupleScopeSummary {
  readonly hasReaders: boolean;
  readonly hasNonZeroPolicyEpoch: boolean;
}
export interface MigrationTuple {
  readonly scope: PostgresEventStoreScope;
  readonly cut: LedgerCutIdentity;
  readonly counts: MigrationTupleCounts;
  readonly digests: MigrationTupleDigests;
  readonly scopeSummary: MigrationTupleScopeSummary;
  readonly files?: MigrationTupleFiles;
  readonly projection: MigrationProjectionWitness;
}
export interface StorageMigrationManifest {
  readonly schema: "storage-migration/v2";
  readonly versions: {
    readonly eventSchema: 1;
    readonly reducer: 1;
    readonly projection: number;
    readonly sqliteProjection: number;
  };
  readonly repoId: string;
  readonly runId: string;
  readonly source: string;
  readonly target: string;
  readonly tuples: readonly MigrationTuple[];
}
export interface MigrationExportOptions {
  /** Materialize streaming NDJSON files and raw CAS blobs into this directory. */
  readonly exportDirectory?: string;
  /**
   * Optional already-verified export directory and tuples for post-import reconciliation:
   * the endpoint still reads and cryptographically verifies every event, outcome, document head,
   * and blob byte from its own storage; if all digests match, it reuses those verified files for
   * synchronous SQLite replay in `auditMigrationProjection` without writing a second copy to disk.
   */
  readonly verifyDirectory?: string;
  readonly verifyTuples?: readonly MigrationTuple[];
  /**
   * Internal optimization for fresh migrate: if the source was just audited immediately before
   * freeze and every tuple's scope, cut, counts, and digests match bit-for-bit, reuse that witness.
   */
  readonly verifiedWitnesses?: readonly MigrationTuple[];
}
export { StorageMigrationError } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
export function migrationWritable(record: StorageMigrationRecord | null): boolean {
  return (
    record === null ||
    record.phase === "source_resumed" ||
    (record.role === "target" && record.phase === "target_activated")
  );
}
export interface MigrationImportOptions {
  /** Caller already validated the manifest and export directory in the same migration pass. */
  readonly manifestValidated?: boolean;
}
export interface MigrationEndpoint {
  readonly id: string;
  readonly backend: "sqlite" | "postgres" | "pglite";
  readonly state: () => Promise<StorageMigrationRecord | null>;
  readonly marker: (runId: string) => Promise<boolean>;
  readonly empty: () => Promise<boolean>;
  readonly change: (
    expected: StorageMigrationRecord | null,
    next: StorageMigrationRecord,
    activate?: boolean,
  ) => Promise<void>;
  readonly export: (runId: string, options?: MigrationExportOptions) => Promise<readonly MigrationTuple[]>;
  readonly import: (
    manifest: StorageMigrationManifest,
    exportDirectory: string,
    options?: MigrationImportOptions,
  ) => Promise<void>;
  readonly epoch: () => Promise<number>;
  readonly close: () => Promise<void>;
}
