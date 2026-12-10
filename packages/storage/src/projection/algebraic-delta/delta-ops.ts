import type { ArtifactEntityState } from "@harness-anything/kernel/internal/domain/artifact-entity-state.ts";
import type {
  DecisionDocumentState,
  DecisionEventV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import type {
  DispatchLifecycleGroup,
  DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type {
  EntityFreshness,
  EntityVersion,
  EntityVersionWitness,
} from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import type { KbDocumentRecord } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type { RelationEntity } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type {
  EntityProjectionRow,
  FactProjectionRow,
  LeaseInterval,
  PinnedEntityProjectionRow,
  RuntimeInstallation,
  RuntimeSession,
  SquadRunProjectionRow,
} from "@harness-anything/kernel";
import type { LeaseV1 } from "@harness-anything/kernel/internal/domain/execution.ts";
import type { TerminalFactMaterializationState } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type { ProjectedDocumentMetadata } from "../rebuildable-task-projection-sql.ts";
import type { relationFreshnessColumns } from "../relation-freshness-columns.ts";

export type RelationFreshnessColumns = ReturnType<typeof relationFreshnessColumns>;

/**
 * Monotonic / optimistic version fence attached to every row write in `ProjectionDeltaOp`.
 * Prevents silent stale overwrites on both SQLite and PostgreSQL without engine-specific SQL.
 */
export type RevisionGuard =
  | { readonly mode: "unconditional" }
  /** Only overwrite when stored `workspace_revision < newRevision` (or row does not exist). */
  | { readonly mode: "gt"; readonly expectedRevision: number }
  /** Only overwrite when stored `workspace_revision <= newRevision` (or row does not exist). */
  | { readonly mode: "gte"; readonly expectedRevision: number }
  /** Optimistic CAS: only overwrite an existing row whose `workspace_revision === expectedRevision`. */
  | { readonly mode: "exact"; readonly expectedRevision: number };

export interface TaskSnapshotRowPayload {
  readonly taskId: string;
  readonly workspaceRevision: number;
  /** Stripped snapshot (`executions: []`, `reviews: []`) with `currentTaskForWrite` applied. */
  readonly snapshot: TaskLifecycleSnapshot;
  readonly rawLease: LeaseV1 | null;
  readonly status: string | null;
  readonly packagePath: string | null;
  readonly generation: "v0" | "v1";
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly updatedAt: string;
  readonly completed: boolean;
  readonly latestSubmissionCommitSha: string | null;
  readonly isInitialization: boolean;
  readonly isSnapshotUpdateOnly?: boolean;
}

export interface FactRowPayload {
  readonly factId: string;
  readonly taskId: string | null;
  readonly ref: string;
  readonly statement: string;
  readonly evidenceSource: string;
  readonly observedAt: string;
  readonly confidence: string;
  readonly memoryClass: string;
  readonly opId: string;
  readonly workspaceRevision: number;
  readonly updatedAt: string;
  /** Canonical fact row value without derived `state`/`invalidated` (PG stores standing/false on write). */
  readonly row: Readonly<Record<string, unknown>>;
  readonly isUpdate: boolean;
}

export interface DecisionRowPayload {
  readonly decisionId: string;
  readonly workspaceRevision: number;
  readonly updatedAt: string;
  readonly state: DecisionDocumentState;
  readonly sourceEventType: DecisionEventV1["type"] | "entity_migrated";
  readonly isInitialization: boolean;
}

export interface RelationRowPayload {
  readonly relationId: string;
  readonly entity: RelationEntity;
  readonly sourcePath: string;
  readonly workspaceRevision: number;
  readonly updatedAt: string;
  readonly freshness: RelationFreshnessColumns;
  readonly admitCycleIfLive: boolean;
}

export interface EntityProjectionRowPayload {
  readonly kind: string;
  readonly id: string;
  readonly ownerId: string | null;
  readonly workspaceRevision: number;
  readonly freshness: EntityFreshness;
  readonly currentVersion: EntityVersion | null;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface AgentOrSquadDeclarationPayload {
  readonly kind: "agent" | "squad";
  readonly id: string;
  readonly workspaceRevision: number;
  readonly declaration: unknown;
  readonly documentPath: string | null;
  readonly documentSha256: string | null;
  readonly updatedAt: string;
}

export interface DocumentRowPayload {
  readonly path: string;
  readonly workspaceRevision: number;
  readonly metadata: ProjectedDocumentMetadata;
  readonly body?: string;
  readonly occurredAt: string;
  readonly isInsertOnly?: boolean;
}

export interface InboxItemRowPayload {
  readonly item: InboxItem;
  readonly previous: InboxItem | null;
  readonly workspaceRevision: number;
}

export interface PeerRequestRowPayload {
  readonly request: PeerRequestV1;
  readonly openedRevision: number;
  readonly workspaceRevision: number;
}

export interface KbDocumentRowPayload {
  readonly record: KbDocumentRecord;
  readonly viewMarkdown: string;
  readonly workspaceRevision: number;
}

export interface DispatchLifecycleGroupRowPayload {
  readonly group: DispatchLifecycleGroup;
  readonly previous: DispatchLifecycleGroup | null;
  readonly workspaceRevision: number;
}

export interface DispatchLifecycleTaskLeasePayload {
  readonly taskId: string;
  readonly lease: DispatchTaskLease;
  readonly workspaceRevision: number;
}

export interface RuntimeSessionRowPayload {
  readonly session: RuntimeSession;
  readonly executionNodeId: string;
  readonly workspaceRevision: number;
}

export interface PresetSnapshotRowPayload {
  readonly digest: string;
  readonly workspaceRevision: number;
  readonly value: unknown;
  readonly failOnNormalizedConflict: boolean;
}

/**
 * Engine-neutral, deterministic algebraic projection instruction set.
 * Contains zero SQLite or PostgreSQL SQL/JSONB primitives so SQLite, PG, openGauss,
 * future domestic SQL dialects, and the in-memory shadow oracle execute the exact same deltas.
 */
export type ProjectionDeltaOp =
  | {
      readonly op: "InsertRow";
      readonly table: "task_package";
      readonly key: string;
      readonly row: { readonly taskId: string; readonly packagePath: string; readonly ignoreConflict: boolean };
    }
  | {
      readonly op: "InsertRow";
      readonly table: "task_generation";
      readonly key: string;
      readonly row: { readonly taskId: string; readonly generation: "v0" | "v1"; readonly ignoreConflict: boolean };
    }
  | {
      readonly op: "InsertRow";
      readonly table: "fact_domain_type";
      readonly key: string;
      readonly row: {
        readonly domainType: string;
        readonly registeredByFactId: string;
        readonly workspaceRevision: number;
      };
    }
  | {
      readonly op: "InsertRow";
      readonly table: "fact_reclassification";
      readonly key: string;
      readonly row: {
        readonly opId: string;
        readonly factId: string;
        readonly domainTypes: readonly string[];
        readonly rationale: string;
        readonly workspaceRevision: number;
      };
    }
  | {
      readonly op: "InsertRow";
      readonly table: "task_progress";
      readonly key: string;
      readonly row: {
        readonly workspaceRevision: number;
        readonly taskId: string;
        readonly executionId: string;
        readonly eventJson: string;
      };
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "task_snapshot";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: TaskSnapshotRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "fact";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: FactRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "decision";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: DecisionRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "relation";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: RelationRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "entity_projection";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: EntityProjectionRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "agent_declaration" | "squad_declaration";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: AgentOrSquadDeclarationPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "runtime_installation";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: RuntimeInstallation;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "runtime_session";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: RuntimeSessionRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "runtime_dispatch_key";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: { readonly dispatchKey: string; readonly revision: number };
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "squad_run";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: SquadRunProjectionRow;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "dispatch_lifecycle_group";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: DispatchLifecycleGroupRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "dispatch_lifecycle_task_lease";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: DispatchLifecycleTaskLeasePayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "inbox_item";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: InboxItemRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "peer_request";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: PeerRequestRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "kb_document";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: KbDocumentRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "artifact_entity_state";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: { readonly entityKind: string; readonly entityId: string; readonly state: ArtifactEntityState };
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "pinned_entity";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: PinnedEntityProjectionRow & { readonly ignoreExisting?: boolean };
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "document" | "document_history";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: DocumentRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "preset_snapshot";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: PresetSnapshotRowPayload;
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "archived_entity";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: { readonly entityKind: string; readonly entityId: string; readonly payload: unknown };
    }
  | {
      readonly op: "UpsertVersionedRow";
      readonly table: "lease_cas";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly row: { readonly taskId: string; readonly lease: LeaseV1; readonly twoPhaseReserve?: boolean };
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "edge";
      readonly parentKey: string;
      readonly row: {
        readonly taskId: string;
        readonly edgeId: string;
        readonly iteration: number;
        readonly workspaceRevision: number;
        readonly value: unknown;
      };
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "lease_interval";
      readonly parentKey: string;
      readonly row: LeaseInterval;
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "decision_review_event";
      readonly parentKey: string;
      readonly row: {
        readonly eventId: string;
        readonly decisionId: string;
        readonly kind: "review" | "response" | "override";
        readonly workspaceRevision: number;
        readonly value: unknown;
      };
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "decision_judgment_consent";
      readonly parentKey: string;
      readonly row: {
        readonly consentId: string;
        readonly decisionId: string;
        readonly workspaceRevision: number;
        readonly value: unknown;
      };
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "decision_amendment";
      readonly parentKey: string;
      readonly row: {
        readonly amendmentId: string;
        readonly decisionId: string;
        readonly workspaceRevision: number;
        readonly value: unknown;
      };
    }
  | {
      readonly op: "AppendChildRow";
      readonly table: "decision_content_pin";
      readonly parentKey: string;
      readonly row: {
        readonly pinId: string;
        readonly decisionId: string;
        readonly workspaceRevision: number;
        readonly value: unknown;
      };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "task_snapshot_pin";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly taskId: string; readonly pinned: boolean };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "agent_retired";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: {
        readonly entityId: string;
        readonly retiredAt: string;
        readonly reason: string;
        readonly successor?: string;
        readonly occurredAt: string;
      };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "entity_orphaned";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly entityKind: string; readonly entityId: string };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "lease_interval_renew";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly taskId: string; readonly executionId: string; readonly leaseExpiresAt: string };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "lease_interval_release";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly taskId: string; readonly executionId: string; readonly releasedRevision: number };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "lease_interval_deactivate_task";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly taskId: string };
    }
  | {
      readonly op: "PatchRowFields";
      readonly table: "relation_source_observed_version";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly guard: RevisionGuard;
      readonly patch: { readonly relationId: string; readonly sourceObservedVersion: number };
    }
  | {
      readonly op: "IncrementCounters";
      readonly table: "dispatch_lifecycle_cursor" | "inbox_cursor" | "peer_request_cursor" | "kb_document_cursor";
      readonly key: "singleton";
      readonly revision: number;
      readonly modelVersion: number;
    }
  | {
      readonly op: "DeleteByKey";
      readonly table:
        | "pinned_entity"
        | "entity_projection"
        | "agent_declaration"
        | "squad_declaration"
        | "document"
        | "document_history"
        | "dispatch_lifecycle_task_lease";
      readonly key: string;
      readonly entityKind?: string;
      readonly ownerId?: string;
      readonly archiveToHistory?: boolean;
      readonly workspaceRevision?: number;
      readonly occurredAt?: string;
    }
  | {
      readonly op: "RefreshDerivedIndex";
      readonly index: "decision_fts" | "fact_fts" | "task_relation";
      readonly key: string;
      readonly workspaceRevision: number;
      readonly payload?: Readonly<Record<string, unknown>>;
    };

/**
 * Minimal, primary-keyed read requests yielded lazily by the pure algebraic folder
 * ONLY when a state-machine transition requires existing state in the same transaction lock.
 */
export type ProjectionReadRequest =
  | { readonly kind: "task_snapshot"; readonly taskId: string }
  | { readonly kind: "task_exists"; readonly taskId: string }
  | { readonly kind: "task_package_path"; readonly taskId: string }
  | { readonly kind: "fact"; readonly factId: string }
  | { readonly kind: "decision"; readonly decisionId: string }
  | { readonly kind: "relation"; readonly relationId: string }
  | { readonly kind: "entity_version_witness"; readonly ref: string }
  | { readonly kind: "entity_version_witnesses"; readonly refs: readonly string[] }
  | { readonly kind: "document_metadata"; readonly path: string; readonly activeOnly?: boolean }
  | { readonly kind: "runtime_installation"; readonly installationId: string }
  | { readonly kind: "runtime_session"; readonly runtimeSessionId: string }
  | { readonly kind: "squad_run"; readonly squadRunId: string }
  | { readonly kind: "dispatch_lifecycle_task_lease"; readonly taskId: string }
  | {
      readonly kind: "dispatch_lifecycle_group_ids";
      readonly address:
        | { readonly by: "group"; readonly attemptGroupId: string }
        | { readonly by: "session"; readonly runtimeSessionId: string }
        | { readonly by: "task"; readonly taskId: string }
        | { readonly by: "execution"; readonly executionIds: readonly string[] };
    }
  | { readonly kind: "dispatch_lifecycle_group"; readonly attemptGroupId: string }
  | {
      readonly kind: "inbox_item";
      readonly inboxId: string;
      readonly itemId: string;
      readonly dedupeKey: string | null;
    }
  | { readonly kind: "peer_request"; readonly requestId: string }
  | { readonly kind: "kb_document"; readonly docId: string }
  | { readonly kind: "artifact_entity_state"; readonly entityKind: string; readonly entityId: string }
  | { readonly kind: "entity_projection"; readonly entityKind: string; readonly entityId: string }
  | { readonly kind: "lease_cas"; readonly taskId: string }
  | { readonly kind: "pin_exists"; readonly entityRef: string }
  | {
      readonly kind: "fact_materialization_held";
      readonly factRef: string;
      readonly state: TerminalFactMaterializationState;
    }
  | { readonly kind: "decision_materialization_held"; readonly decisionId: string; readonly state: string }
  | { readonly kind: "blob_bytes"; readonly sha256: string }
  | { readonly kind: "blob_size"; readonly sha256: string };

export interface TaskSnapshotReadResult {
  readonly snapshot: TaskLifecycleSnapshot;
  readonly rawLease: LeaseV1 | null;
  readonly workspaceRevision: number;
}

export interface PeerRequestReadResult {
  readonly request: PeerRequestV1;
  readonly openedRevision: number;
}

export interface FactReadResult {
  readonly row: FactProjectionRow | Readonly<Record<string, unknown>>;
  readonly workspaceRevision: number;
}

export interface FoldOptions {
  /**
   * Controls whether document base-SHA and exact size checks run during fold:
   * - `"strict"` (default): enforces full replay proofs (SQLite + shadow parity oracle).
   * - `"ledger-admitted"`: mirrors PG's existing relaxed document-claim mode when replaying
   *   already-admitted `ha_events`, while still enforcing strict entity/preset/people-YAML rules.
   */
  readonly documentProofMode?: "strict" | "ledger-admitted";
  /** True when live external PG writer enforces same-tx sharded-lock cycle admission. */
  readonly admitRelationCycles?: boolean;
  /** Optional explicit source revision override (defaults to `event.workspaceRevision`). */
  readonly sourceRevision?: number;
  /** Optional raw serialized eventJson (for SQLite `task_progress` storage). */
  readonly eventJson?: string;
}

export interface ProjectionFoldBatch {
  readonly event: PersistedCanonicalEventV1;
  readonly revision: number;
  readonly taskId: string | null;
  readonly snapshot: TaskLifecycleSnapshot | null;
  readonly ops: readonly ProjectionDeltaOp[];
  readonly skippedRetiredCi: boolean;
  readonly unknownForwardEvent: boolean;
  readonly skipEventIndex: boolean;
  readonly readCount: number;
  readonly precomputedDecisionProse: ReadonlyMap<string, string>;
}

export type SyncFoldReadResolver = (request: ProjectionReadRequest) => unknown;
export type AsyncFoldReadResolver = (request: ProjectionReadRequest) => unknown | Promise<unknown>;

/** Execute a pure algebraic fold generator synchronously (SQLite & in-memory oracle). */
export function runFoldSync<T>(
  generator: Generator<ProjectionReadRequest, T, unknown>,
  resolve: SyncFoldReadResolver,
): T {
  let step = generator.next();
  let reads = 0;
  while (!step.done) {
    reads += 1;
    step = generator.next(resolve(step.value));
  }
  const value = step.value;
  if (typeof value === "object" && value !== null && "readCount" in value) {
    return { ...(value as Record<string, unknown>), readCount: reads } as T;
  }
  return value;
}

/** Execute the exact same pure algebraic fold generator asynchronously (PostgreSQL). */
export async function runFoldAsync<T>(
  generator: Generator<ProjectionReadRequest, T, unknown>,
  resolve: AsyncFoldReadResolver,
): Promise<T> {
  let step = generator.next();
  let reads = 0;
  while (!step.done) {
    reads += 1;
    const response = await resolve(step.value);
    step = generator.next(response);
  }
  const value = step.value;
  if (typeof value === "object" && value !== null && "readCount" in value) {
    return { ...(value as Record<string, unknown>), readCount: reads } as T;
  }
  return value;
}

/** Guard helper evaluated identically by in-memory oracle and SQL adapters. */
export function revisionGuardSatisfied(
  storedRevision: number | undefined,
  newRevision: number,
  guard: RevisionGuard,
): boolean {
  if (storedRevision === undefined) {
    // An optimistic `exact` guard requires the row to already exist at `expectedRevision`
    // (or `expectedRevision === 0` for initial creation).
    return guard.mode !== "exact" || guard.expectedRevision === 0;
  }
  switch (guard.mode) {
    case "unconditional":
      return true;
    case "gt":
      return storedRevision < newRevision && storedRevision < guard.expectedRevision;
    case "gte":
      return storedRevision <= newRevision && storedRevision <= guard.expectedRevision;
    case "exact":
      return storedRevision === guard.expectedRevision;
  }
}

export type {
  ArtifactEntityState,
  DecisionDocumentState,
  DispatchLifecycleGroup,
  DispatchTaskLease,
  EntityProjectionRow,
  EntityVersion,
  EntityVersionWitness,
  FactProjectionRow,
  InboxItem,
  KbDocumentRecord,
  LeaseInterval,
  LeaseV1,
  PeerRequestV1,
  PinnedEntityProjectionRow,
  ProjectedDocumentMetadata,
  RelationEntity,
  RuntimeInstallation,
  RuntimeSession,
  SquadRunProjectionRow,
  TaskLifecycleSnapshot,
};
