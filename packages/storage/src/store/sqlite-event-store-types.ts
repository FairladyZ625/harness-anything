import type { EventStreamContinuityCheck } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { receiptAcceptanceStatuses } from "@harness-anything/kernel/internal/domain/receipt-acceptance.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type { CanonicalContentBlob } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import type { HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import type { VerifiedContentBlob } from "./content-objects.ts";
import type { ReplicationPosition, ReplicationCommit } from "./replication-log.ts";

export interface SqliteWriterFence {
  readonly repoId: string;
  readonly holder: string;
  readonly epoch: number;
}
export interface SqliteLedgerMetadata {
  readonly repoId: string;
  readonly generation: number;
  readonly revision: number;
}
export interface SqliteEventRow {
  readonly revision: number;
  readonly opId: string;
  readonly eventJson: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly digest: `sha256:${string}`;
}
/** The identity SQLite already durably stores for an event, without re-reading or re-serializing its body. */
export interface SqliteEventIdentity {
  readonly revision: number;
  readonly opId: string;
  readonly eventDigest: `sha256:${string}`;
}
export interface SqliteDocumentHead {
  readonly sha256: string;
  readonly size: number;
  readonly nodeKind: "file" | "symbolic-link";
}
export interface SqliteCommandIntent {
  readonly opId: string;
  readonly intentDigest: `sha256:${string}`;
  readonly summary: string;
}
export interface SqliteCommandOutcome {
  readonly opId: string;
  readonly status: Extract<(typeof receiptAcceptanceStatuses)[number], "accepted_durable" | "rejected">;
  readonly firstRevision: number | null;
  readonly lastRevision: number | null;
  readonly intentDigest: `sha256:${string}`;
  readonly summary: string;
  readonly rejectionCode: string | null;
  readonly recordedAt: string;
  readonly memberOpIds: readonly string[];
}
export type SqliteLedgerRevisionDifference = {
  readonly revision: number;
  readonly kind: "missing_in_sqlite" | "unexpected_in_sqlite" | "event_mismatch";
  readonly canonicalOpId: string | null;
  readonly sqliteOpId: string | null;
  readonly canonicalDigest: `sha256:${string}` | null;
  readonly sqliteDigest: `sha256:${string}` | null;
  readonly sqliteStoredDigest: string | null;
};
export interface SqliteLedgerReconciliation {
  readonly schema: "sqlite-ledger-reconciliation/v1";
  readonly repoId: string;
  readonly generation: number;
  readonly matches: boolean;
  readonly canonical: {
    readonly eventCount: number;
    readonly maxRevision: number;
    readonly distinctOpIds: number;
  };
  readonly sqlite: {
    readonly eventCount: number;
    readonly maxRevision: number;
    readonly distinctOpIds: number;
  };
  readonly firstDivergentRevision: number | null;
  readonly revisionDifferences: readonly SqliteLedgerRevisionDifference[];
  readonly opIdDifferences: {
    readonly missingInSqlite: readonly string[];
    readonly unexpectedInSqlite: readonly string[];
  };
}
export interface SqliteOutboxBaseline {
  readonly fingerprint: string;
  readonly preserve: boolean;
}
export interface SqliteGitOutboxState {
  readonly pendingRevision: number;
  readonly pendingEpoch: number;
  readonly pendingHolder: string;
  readonly publishedRevision: number;
  readonly publishedCommitSha: string | null;
  readonly baselines: ReadonlyMap<string, SqliteOutboxBaseline>;
}
export interface SqliteEventStore {
  readonly readEntityDeclarations: NonNullable<
    import("@harness-anything/kernel/internal/ports/task-event-store.ts").CanonicalEventStore["readEntityDeclarations"]
  >;

  readonly replicationPosition: () => ReplicationPosition;
  /** Rotate the replication lineage after a break-glass promotion. */
  readonly rotateReplicationHistory: (history?: string) => ReplicationPosition;
  readonly pruneReplicationLog: (throughSequence: number) => void;
  readonly mergeReplicationLogRows: (
    rows: readonly {
      readonly sequence: number;
      readonly revision: number;
      readonly outcomeOpId: string | null;
      readonly writerJson: string | null;
    }[],
    retentionWindowCommits: number,
  ) => void;
  readonly replicationCommits: (
    after: ReplicationPosition,
    limit: number,
  ) => {
    readonly commits: readonly ReplicationCommit[];
    readonly done: boolean;
    readonly head: ReplicationPosition;
  };
  readonly applyReplicationCommit: (
    commit: ReplicationCommit<Iterable<import("./sqlite-event-store-types.ts").SqliteEventRow>>,
    blobs: readonly CanonicalContentBlob[],
  ) => ReplicationPosition;
  readonly databasePath: string;
  readonly sqliteVersion: string;
  readonly claimWriter: (fence: SqliteWriterFence) => void;
  /** Hand the ledger back when an offline holder stops writing, so a live writer is not fenced out. */
  readonly releaseWriter: (fence: SqliteWriterFence) => void;
  readonly writerFence: () => SqliteWriterFence | null;
  readonly appendCommand: (
    input: {
      readonly fence: SqliteWriterFence;
      readonly intent: SqliteCommandIntent;
      readonly events: readonly CanonicalEventV1[];
      readonly blobs?: readonly CanonicalContentBlob[];
      readonly rejectionCode?: string;
      readonly beforeOutcome?: () => void;
      readonly recordGitOutbox?: boolean;
      readonly outboxBaselines?: ReadonlyMap<string, SqliteOutboxBaseline>;
      readonly historicalRecord?: {
        readonly recordedAt: string;
        readonly eventRecordedAt: readonly string[];
      };
    },
    eventBytes?: readonly string[],
  ) => SqliteCommandOutcome;
  /**
   * Runs historical `appendCommand` calls in one immediate transaction.
   * Replica seed hydration uses it so hundreds of thousands of outcomes are not one commit each.
   */
  readonly runWriteTransaction: <A>(run: () => A) => A;
  /** File-backed TEMP scratch for streaming canonical-seed.ndjson. Dropped before the store closes. */
  readonly beginReplicaSeedScratch: () => void;
  readonly insertReplicaSeedEvents: (
    rows: readonly { readonly ordinal: number; readonly eventJson: string; readonly recordedAt: string }[],
  ) => void;
  readonly readReplicaSeedEventRange: (
    firstOrdinal: number,
    lastOrdinal: number,
  ) => readonly { readonly eventJson: string; readonly recordedAt: string }[];
  readonly clearReplicaSeedScratch: () => void;
  /** Internal admission seam: the caller has validated the canonical bundle before invoking this. */
  readonly appendValidatedBundle: (
    input: {
      readonly intent?: (eventBytes: readonly string[]) => SqliteCommandIntent;
      readonly fence: SqliteWriterFence;
      readonly events: readonly CanonicalEventV1[];
      readonly blobs: readonly CanonicalContentBlob[];
      readonly beforeOutcome?: () => void;
      readonly recordGitOutbox?: boolean;
      readonly outboxBaselines?: ReadonlyMap<string, SqliteOutboxBaseline>;
    },
    eventBytes?: readonly string[],
  ) => SqliteCommandOutcome;
  readonly gitOutboxState: () => SqliteGitOutboxState;
  readonly markGitOutboxPublished: (input: {
    readonly revision: number;
    readonly commitSha: string | null;
    readonly settledPaths?: readonly string[];
    readonly clearBaselines?: boolean;
  }) => void;
  readonly outcome: (opId: string) => SqliteCommandOutcome | null;
  readonly readCommandOutcome: (opId: string) => SqliteCommandOutcome | null;
  readonly outcomes: () => readonly SqliteCommandOutcome[];
  readonly metadata: () => SqliteLedgerMetadata;
  readonly eventRows: () => readonly SqliteEventRow[];
  readonly eventRowPage: (
    afterRevision: number,
    limit: number,
  ) => {
    readonly rows: readonly SqliteEventRow[];
    readonly done: boolean;
  };
  readonly readContentObject: (sha256: string) => Uint8Array | null;
  readonly readVerifiedContentObject: (sha256: string) => VerifiedContentBlob | null;
  readonly rememberContentObjects: (blobs: readonly CanonicalContentBlob[]) => void;
  readonly readContentObjectRange: (sha256: string, offset: number, maxBytes: number) => Uint8Array | null;
  readonly readContentObjectSize: (sha256: string) => number | null;
  readonly contentObjectDigests: () => readonly string[];
  readonly revision: () => number;
  readonly events: () => readonly CanonicalEventV1[];
  readonly event: (opId: string) => CanonicalEventV1 | null;
  readonly eventById: (eventId: string) => CanonicalEventV1 | null;
  readonly eventAtRevision: (revision: number) => CanonicalEventV1 | null;
  readonly eventsByRevisions: (revisions: readonly number[]) => ReadonlyMap<number, CanonicalEventV1>;
  readonly firstEntityEvent: (ref: string) => CanonicalEventV1 | null;
  readonly eventIdentity: (opId: string) => SqliteEventIdentity | null;
  readonly headIdentity: () => SqliteEventIdentity | null;
  readonly eventIdentityAtRevision: (revision: number) => SqliteEventIdentity | null;
  readonly documentHead: (
    documentPath: string,
    includeTerminalPreimage?: boolean,
  ) => SqliteDocumentHead | "retired" | undefined;
  readonly readDocumentRetirementRevision: (documentPath: string) => number | null;
  readonly directoryClaims: () => readonly NonNullable<
    ReturnType<
      typeof import("@harness-anything/kernel/internal/ports/canonical-document-claims.ts").canonicalOwnedDirectories
    >
  >[];
  /** Current document-head projection, including retired paths, for O(|working_set|) cold materialization. */
  readonly documentHeads: () => readonly {
    readonly path: string;
    readonly sha256: string | null;
    readonly size: number | null;
    readonly nodeKind: SqliteDocumentHead["nodeKind"] | null;
  }[];
  readonly eventsAfter: (revision: number, limit?: number) => readonly CanonicalEventV1[];
  readonly eventsBefore: (revision: number, limit?: number) => readonly CanonicalEventV1[];
  readonly attachMigrationScanWatermarks: () => ReadonlyMap<string, number>;
  readonly recordAttachMigrationScanWatermarks: (
    watermarks: readonly { readonly migration: string; readonly revision: number }[],
  ) => void;
  readonly queryEvents: (input: {
    readonly type?: string;
    readonly entity?: string;
    readonly actor?: string;
    readonly after?: string;
    readonly before?: string;
    readonly revisionBound?: number;
    readonly limit: number;
  }) => readonly CanonicalEventV1[];
  readonly readEventWindow: (
    input: import("@harness-anything/kernel/internal/ports/task-event-store.ts").AuditEventWindowQuery,
  ) => import("@harness-anything/kernel/internal/ports/task-event-store.ts").AuditEventWindowBatch;
  /** Runs multi-statement SQLite queries inside one frozen deferred WAL read transaction. */
  readonly readSnapshot: <A>(run: () => A) => A;
  /** Verifies that revisions 1..throughRevision exist continuously without JSON-parsing event bodies. */
  readonly verifyRevisionContinuity: (throughRevision: number) => EventStreamContinuityCheck;
  readonly close: () => void;
}
export interface GenerationTwoActivationV2 {
  readonly schema: "generation-activation/v2";
  readonly repoId: string;
  readonly sourceDigest: string;
  readonly importedPrefixRevision: number;
  readonly generation: 2;
}
export type SqliteEventStoreOpenOptions = {
  readonly repoId?: string;
  readonly rootInput?: HarnessLayoutInput;
  readonly databasePath?: string;
  /** Alternate writable CAS root; reads also accept existing objects beside the ledger. */
  readonly contentObjectRoot?: string;
  readonly contentObjectFallbackRoots?: readonly string[];
  readonly generation?: number;
  readonly readOnly?: boolean;
  /** Offline generation conversion only; ordinary writers cannot backfill acceptance time. */
  readonly conversionSourceGeneration?: 1 | 2;
  readonly migrationImportRunId?: string;
  /** Used only by fleet-basebackup/v4 seed hydration where cold blobs remain deferred on disk. */
  readonly deferMissingObjects?: boolean;
  /** Unpublished basebackup scratch files trade crash recovery for build throughput. */
  readonly offlineBaseBackupBuild?: boolean;
  readonly onOpenProgress?: (progress: { readonly applied: number; readonly total: number }) => void;
};
