import type { ArtifactEntityState } from "@harness-anything/kernel/internal/domain/artifact-entity-state.ts";
import {
  reduceDecisionDocument,
  type DecisionDocumentState,
  type DecisionEventV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import type {
  DispatchLifecycleGroup,
  DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import {
  normalizePersistedEventValue,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type {
  EntityFreshness,
  EntityVersion,
  EntityVersionWitness,
} from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import type { KbDocumentRecord } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type { RelationEntity, RelationEventV1 } from "@harness-anything/kernel/internal/domain/relation-event.ts";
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
import { parse as parseYaml } from "yaml";
import type { FactEventV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  normalizeHistoricalPresetSnapshot,
  normalizeHistoricalScheduleValue,
  withoutRetiredCloseoutOverrides,
} from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import type { MigrationImportEventV1 } from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import type { RetiredPeopleEventV1 } from "@harness-anything/kernel/internal/domain/people-event.ts";
import type { PresetSnapshotUpgradeEventV1 } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import {
  projectScheduleHistory,
  scheduleDefinition,
  validateScheduleDefinitionV1,
  type ScheduleV1,
} from "@harness-anything/kernel/internal/domain/schedule.ts";
import type { ScheduleEventV1 } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { isValidCloseoutOverrides } from "@harness-anything/kernel/internal/domain/settings-closeout.ts";
import { currentTaskForWrite } from "@harness-anything/kernel/internal/domain/task.ts";
import { supersededTaskState } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { isRecord } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import { canonicalJson } from "../iso-timestamp-sql.ts";
import { isEventShapeMigrationEvent } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";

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

const utf8Strict = new TextDecoder("utf-8", { fatal: true });
const utf8Lenient = new TextDecoder("utf-8", { fatal: false });

export function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    throw new Error(`${label} is not UTF-8`);
  }
}

export function decodeUtf8Lenient(bytes: Uint8Array | null): string {
  return bytes === null ? "" : utf8Lenient.decode(bytes);
}

/** Structural subset matcher shared across schedule and preset-snapshot upgrade replay checks. */
export function replayShapeMatches(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((entry, index) => replayShapeMatches(entry, actual[index]))
    );
  if (isRecord(expected))
    return (
      isRecord(actual) &&
      Object.entries(expected).every(
        ([field, value]) => Object.hasOwn(actual, field) && replayShapeMatches(value, actual[field]),
      )
    );
  return expected === actual;
}

/** Typed generator helpers so every minimal PK lookup is strictly typed. */
export type FoldGen<T> = Generator<ProjectionReadRequest, T, unknown>;

export function* reqTaskSnapshot(taskId: string): FoldGen<TaskSnapshotReadResult | null> {
  return (yield { kind: "task_snapshot", taskId }) as TaskSnapshotReadResult | null;
}
export function* reqTaskExists(taskId: string): FoldGen<boolean> {
  return (yield { kind: "task_exists", taskId }) as boolean;
}
export function* reqTaskPackagePath(taskId: string): FoldGen<string | null> {
  return (yield { kind: "task_package_path", taskId }) as string | null;
}
export function* reqFact(factId: string): FoldGen<FactReadResult | null> {
  return (yield { kind: "fact", factId }) as FactReadResult | null;
}
export function* reqDecision(decisionId: string): FoldGen<DecisionDocumentState | null> {
  return (yield { kind: "decision", decisionId }) as DecisionDocumentState | null;
}
export function* reqRelation(relationId: string): FoldGen<RelationEntity | null> {
  return (yield { kind: "relation", relationId }) as RelationEntity | null;
}
export function* reqEntityVersionWitness(ref: string): FoldGen<EntityVersionWitness> {
  return (yield { kind: "entity_version_witness", ref }) as EntityVersionWitness;
}
export function* reqEntityVersionWitnesses(
  refs: readonly string[],
): FoldGen<ReadonlyMap<string, EntityVersionWitness>> {
  return (yield { kind: "entity_version_witnesses", refs }) as ReadonlyMap<string, EntityVersionWitness>;
}
export function* reqDocumentMetadata(path: string, activeOnly = false): FoldGen<ProjectedDocumentMetadata | undefined> {
  return (yield { kind: "document_metadata", path, activeOnly }) as ProjectedDocumentMetadata | undefined;
}
export function* reqRuntimeInstallation(installationId: string): FoldGen<RuntimeInstallation | null> {
  return (yield { kind: "runtime_installation", installationId }) as RuntimeInstallation | null;
}
export function* reqRuntimeSession(runtimeSessionId: string): FoldGen<RuntimeSession | null> {
  return (yield { kind: "runtime_session", runtimeSessionId }) as RuntimeSession | null;
}
export function* reqSquadRun(squadRunId: string): FoldGen<SquadRunProjectionRow | null> {
  return (yield { kind: "squad_run", squadRunId }) as SquadRunProjectionRow | null;
}
export function* reqDispatchLifecycleTaskLease(taskId: string): FoldGen<DispatchTaskLease | null> {
  return (yield { kind: "dispatch_lifecycle_task_lease", taskId }) as DispatchTaskLease | null;
}
export function* reqDispatchLifecycleGroupIds(
  address: Extract<ProjectionReadRequest, { readonly kind: "dispatch_lifecycle_group_ids" }>["address"],
): FoldGen<readonly (string | null)[]> {
  return (yield { kind: "dispatch_lifecycle_group_ids", address }) as readonly (string | null)[];
}
export function* reqDispatchLifecycleGroup(attemptGroupId: string): FoldGen<DispatchLifecycleGroup | null> {
  return (yield { kind: "dispatch_lifecycle_group", attemptGroupId }) as DispatchLifecycleGroup | null;
}
export function* reqInboxItem(inboxId: string, itemId: string, dedupeKey: string | null): FoldGen<InboxItem | null> {
  return (yield { kind: "inbox_item", inboxId, itemId, dedupeKey }) as InboxItem | null;
}
export function* reqPeerRequest(requestId: string): FoldGen<PeerRequestReadResult | null> {
  return (yield { kind: "peer_request", requestId }) as PeerRequestReadResult | null;
}
export function* reqKbDocument(docId: string): FoldGen<KbDocumentRecord | null> {
  return (yield { kind: "kb_document", docId }) as KbDocumentRecord | null;
}
export function* reqArtifactEntityState(entityKind: string, entityId: string): FoldGen<ArtifactEntityState | null> {
  return (yield { kind: "artifact_entity_state", entityKind, entityId }) as ArtifactEntityState | null;
}
export function* reqEntityProjection(entityKind: string, entityId: string): FoldGen<EntityProjectionRow | null> {
  return (yield { kind: "entity_projection", entityKind, entityId }) as EntityProjectionRow | null;
}
export function* reqLeaseCas(taskId: string): FoldGen<LeaseV1 | null> {
  return (yield { kind: "lease_cas", taskId }) as LeaseV1 | null;
}
export function* reqPinExists(entityRef: string): FoldGen<boolean> {
  return (yield { kind: "pin_exists", entityRef }) as boolean;
}
export function* reqFactMaterializationHeld(factRef: string, state: "archived" | "superseded_fact"): FoldGen<boolean> {
  return (yield { kind: "fact_materialization_held", factRef, state }) as boolean;
}
export function* reqDecisionMaterializationHeld(decisionId: string, state: string): FoldGen<boolean> {
  return (yield { kind: "decision_materialization_held", decisionId, state }) as boolean;
}
export function* reqBlobBytes(sha256: string): FoldGen<Uint8Array | null> {
  return (yield { kind: "blob_bytes", sha256 }) as Uint8Array | null;
}
export function* reqBlobSize(sha256: string): FoldGen<number | null> {
  return (yield { kind: "blob_size", sha256 }) as number | null;
}

/** Canonical Fact row reducer shared identically by SQLite and PostgreSQL. */
export function buildFactRowValue(
  event: FactEventV1,
  prior: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, unknown>> {
  if (prior === null && event.type !== "fact_recorded") {
    throw new Error(`Cannot ${event.type} missing fact ${event.factId}.`);
  }
  if (event.type === "fact_archived" || event.type === "fact_unarchived") {
    return {
      ...prior,
      archived: event.type === "fact_archived",
      workspaceRevision: event.workspaceRevision,
    };
  }
  if (event.type === "fact_reclassified") {
    return {
      ...prior,
      domainTypes: event.payload.domainTypes,
      workspaceRevision: event.workspaceRevision,
    };
  }
  return {
    schema: "fact-row/v1",
    ref: `fact/${event.factId}`,
    ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
    factId: event.factId,
    statement: event.payload.statement,
    evidenceSource: event.payload.evidenceSource,
    observedAt: event.payload.observedAt,
    ...(event.payload.observedCommit === undefined ? {} : { observedCommit: event.payload.observedCommit }),
    confidence: event.payload.confidence,
    ...(event.payload.domainTypes === undefined ? {} : { domainTypes: event.payload.domainTypes }),
    memoryClass: event.payload.memoryClass,
    memoryTags: event.payload.memoryTags,
    provenance: event.payload.provenance,
    actor: event.actor,
    source: event.source,
    occurredAt: event.occurredAt,
    workspaceRevision: event.workspaceRevision,
    archived: false,
  };
}

/** Canonical Decision document state reducer shared identically by SQLite and PostgreSQL. */
export function foldDecisionDocumentState(
  previous: DecisionDocumentState | null,
  event: DecisionEventV1,
): DecisionDocumentState {
  const reduced = reduceDecisionDocument(previous, event);
  return {
    ...reduced,
    ...("judgmentConsent" in event.payload && event.payload.judgmentConsent
      ? { judgmentConsents: [...(previous?.judgmentConsents ?? []), event.payload.judgmentConsent] }
      : {}),
    ...("contentPin" in event.payload && event.payload.contentPin
      ? { contentPins: [...(previous?.contentPins ?? []), event.payload.contentPin] }
      : {}),
    ...("amendment" in event.payload && event.payload.amendment
      ? { amendments: [...(previous?.amendments ?? []), event.payload.amendment] }
      : {}),
  };
}

/**
 * Unified `preset-snapshot-upgrade-event/v1` validator & snapshot builder.
 * Eliminates the 100-line copy-paste previously duplicated between SQLite and PG.
 */
export function computePresetSnapshotUpgrade(input: {
  readonly current: TaskLifecycleSnapshot;
  readonly event: PresetSnapshotUpgradeEventV1;
  readonly snapshotBytes: Uint8Array | null;
  readonly contractSize: number | null;
}): {
  readonly nextSnapshot: TaskLifecycleSnapshot;
  readonly normalizedPresetSnapshot: {
    readonly identity: { readonly id: string };
    readonly profile: Record<string, unknown>;
    readonly digest: string;
  };
} {
  const { current, event, snapshotBytes, contractSize } = input;
  if (
    !current.task ||
    current.task.presetSnapshotDigest !== event.payload.previousDigest ||
    !snapshotBytes ||
    snapshotBytes.byteLength !== event.payload.presetSnapshotClaim.size ||
    contractSize !== event.payload.taskContractClaim.size
  ) {
    throw new Error(`preset snapshot upgrade basis mismatch for ${event.taskId}`);
  }
  const presetSnapshot = normalizeHistoricalPresetSnapshot(
    JSON.parse(decodeUtf8Strict(snapshotBytes, `preset snapshot blob ${event.payload.presetSnapshotClaim.sha256}`)),
  ) as {
    readonly identity: { readonly id: string };
    readonly profile: Record<string, unknown>;
    readonly digest: string;
  };
  const changedPreset = current.task.metadata?.presetId !== presetSnapshot.identity.id;
  const baseTask = { ...currentTaskForWrite(current.task) };
  const upgradedTask =
    current.task.supersededBy || event.payload.task.supersededBy
      ? supersededTaskState(event.payload.task, event.payload.task.supersededBy ?? current.task.supersededBy ?? null)
      : event.payload.task;
  const declaredCloseoutOverrides = (presetSnapshot.profile as { readonly closeoutOverrides?: unknown })
    .closeoutOverrides;
  const closeoutOverrides = withoutRetiredCloseoutOverrides(declaredCloseoutOverrides);
  const archiveOnComplete = (presetSnapshot.profile as { readonly archiveOnComplete?: unknown }).archiveOnComplete;
  if (closeoutOverrides !== undefined && !isValidCloseoutOverrides(closeoutOverrides)) {
    throw new Error(`preset snapshot upgrade declared invalid closeoutOverrides for ${event.taskId}`);
  }
  if (closeoutOverrides === undefined) delete baseTask.closeoutOverrides;
  if (archiveOnComplete !== undefined && typeof archiveOnComplete !== "boolean") {
    throw new Error(`preset snapshot upgrade declared invalid archiveOnComplete for ${event.taskId}`);
  }
  if (archiveOnComplete === undefined) delete baseTask.archiveOnComplete;
  delete baseTask.presetSnapshotGap;
  const changed = {
    completionGateIds: presetSnapshot.profile.completionGateIds,
    presetSnapshotDigest: presetSnapshot.digest,
    ...(closeoutOverrides === undefined ? {} : { closeoutOverrides }),
    ...(archiveOnComplete === undefined ? {} : { archiveOnComplete }),
    ...(changedPreset && current.task.metadata
      ? {
          metadata: {
            ...currentTaskForWrite(current.task).metadata,
            presetId: presetSnapshot.identity.id,
            profileId: presetSnapshot.profile.id,
          },
          iteration: current.task.iteration + 1,
        }
      : {}),
  };
  const currentShape = { ...baseTask, ...changed };
  if (!replayShapeMatches(currentShape, currentTaskForWrite(upgradedTask))) {
    throw new Error(`preset snapshot upgrade changed immutable task fields for ${event.taskId}`);
  }
  const nextSnapshot: TaskLifecycleSnapshot = {
    ...current,
    revision: event.workspaceRevision,
    task: currentTaskForWrite(upgradedTask),
  };
  return { nextSnapshot, normalizedPresetSnapshot: presetSnapshot };
}

/**
 * Unified retired `people-event/v1` YAML audit snapshot validator.
 * Closes the SQLite vs PG drift where PG previously skipped YAML roster verification.
 */
export function decodeRetiredPeopleYamlBlob(event: RetiredPeopleEventV1, bytes: Uint8Array | null): string {
  const claim = event.payload.peopleDocumentClaim;
  if (!bytes || bytes.byteLength !== claim.size) {
    throw new Error(`retired People blob ${claim.sha256} is unavailable`);
  }
  const body = decodeUtf8Strict(bytes, `retired People blob ${claim.sha256}`);
  const snapshot = parseYaml(body) as unknown;
  if (!isRecord(snapshot)) throw new Error("retired People blob is not an audit snapshot");
  const completeSnapshot = (value: Readonly<Record<string, unknown>>) =>
    normalizePersistedEventValue({
      ...value,
      bindings: value.bindings ?? [],
      delegatedExecutionTokens: value.delegatedExecutionTokens ?? [],
    });
  if (canonicalJson(completeSnapshot(snapshot)) !== canonicalJson(completeSnapshot(event.payload.roster))) {
    throw new Error(`retired People blob ${claim.sha256} does not match the event roster snapshot`);
  }
  return body;
}

/**
 * Unified `schedule-event/v1` declaration JSON blob validator (rejects retired `spec.target.cwd`).
 * Closes the SQLite vs PG drift where PG previously skipped schedule blob verification.
 */
export function decodeScheduleDeclarationBlob(
  event: Extract<ScheduleEventV1, { readonly payload: { readonly declarationDocumentClaim: unknown } }>,
  bytes: Uint8Array | null,
): string {
  const claim = event.payload.declarationDocumentClaim;
  if (!bytes || bytes.byteLength !== claim.size) {
    throw new Error(`schedule definition blob ${claim.sha256} is unavailable`);
  }
  const body = decodeUtf8Strict(bytes, `schedule definition blob ${claim.sha256}`);
  let value: unknown;
  try {
    value = normalizeHistoricalScheduleValue(JSON.parse(body));
  } catch {
    throw new Error(`schedule definition blob ${claim.sha256} is not JSON`);
  }
  value = projectScheduleHistory(value);
  const documentTarget = isRecord(value) && isRecord(value.spec) ? value.spec.target : null;
  const documentDefinition = projectScheduleHistory(scheduleDefinition(value as ScheduleV1));
  const eventDefinition = projectScheduleHistory(scheduleDefinition(event.payload.schedule));
  if (
    (isRecord(documentTarget) && Object.hasOwn(documentTarget, "cwd")) ||
    validateScheduleDefinitionV1(value, true).length > 0 ||
    !replayShapeMatches(eventDefinition, documentDefinition)
  ) {
    throw new Error(`schedule definition blob ${claim.sha256} does not match the event definition facet`);
  }
  return body;
}

/**
 * Unified target witness enrichment for `relation-event/v1` and `migration-import-event/v1` relations.
 * Eliminates the duplicate logic between `relation-entity-projection.ts` and `pg-task-event-materialize.ts`.
 */
export function* enrichRelationEventWithTargetWitness(
  event: RelationEventV1 | MigrationImportEventV1,
  inBatchWitnesses?: ReadonlyMap<string, EntityVersionWitness>,
): FoldGen<RelationEventV1 | MigrationImportEventV1> {
  if (event.schema === "migration-import-event/v1") {
    if (event.payload.entity.kind !== "relation") return event;
    const relation = event.payload.entity.relation;
    const overlay = inBatchWitnesses?.get(relation.target);
    const currentVersion: EntityVersion | null =
      overlay !== undefined ? overlay.currentVersion : (yield* reqEntityVersionWitness(relation.target)).currentVersion;
    if (currentVersion === null && /^person\/[A-Za-z][A-Za-z0-9_-]{0,62}$/u.test(relation.target)) {
      return {
        ...event,
        payload: {
          ...event.payload,
          entity: { ...event.payload.entity, relation: { ...relation, targetObservedVersion: null } },
        },
      } as MigrationImportEventV1;
    }
    if (currentVersion === null) return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        entity: { ...event.payload.entity, relation: { ...relation, targetObservedVersion: currentVersion } },
      },
    } as MigrationImportEventV1;
  }
  if (event.type !== "relation_created" && event.type !== "relation_replaced") return event;
  if (event.payload.relation.targetObservedVersion !== null) return event;
  const overlay = inBatchWitnesses?.get(event.payload.relation.target);
  const currentVersion =
    overlay !== undefined
      ? overlay.currentVersion
      : (yield* reqEntityVersionWitness(event.payload.relation.target)).currentVersion;
  if (currentVersion === null) return event;
  return {
    ...event,
    payload: {
      ...event.payload,
      relation: { ...event.payload.relation, targetObservedVersion: currentVersion },
    },
  } as RelationEventV1;
}

/** Migration `createdAt` extractor shared across SQLite and PG. */
export function migrationEventCreatedAt(event: MigrationImportEventV1): string {
  const createdAt = (event.payload as unknown as Record<string, unknown>).createdAt;
  return typeof createdAt === "string" ? createdAt : event.occurredAt;
}

/** Session execution owner node comes from `runtime_session_started`'s canonical source; later events keep it. */
export function runtimeSessionExecutionNodeId(event: PersistedCanonicalEventV1): string {
  if (event.type !== "runtime_session_started") return "";
  return typeof event.source === "object" && event.source.kind === "node" ? event.source.nodeId : "";
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortExecutions(executions: readonly TaskLifecycleSnapshot["executions"][number][]) {
  return [...executions].sort(
    (left, right) =>
      left.iteration - right.iteration ||
      compareCodePoint(left.claimedAt, right.claimedAt) ||
      compareCodePoint(left.executionId, right.executionId),
  );
}

/** Strip hydrated child collections before persisting the task aggregate snapshot. */
export function stripTaskSnapshotArrays(snapshot: TaskLifecycleSnapshot): TaskLifecycleSnapshot {
  const hasDecisionRelations = Object.hasOwn(snapshot, "decisionRelations");
  if (snapshot.executions.length === 0 && snapshot.reviews.length === 0 && !hasDecisionRelations) return snapshot;
  const { decisionRelations: _decisionRelations, ...rest } = snapshot as TaskLifecycleSnapshot & {
    readonly decisionRelations?: unknown;
  };
  return { ...rest, executions: [], reviews: [] };
}

/** Latest submitted SHA, matching the execution ordering shared by both stores. */
export function latestSubmissionCommitShaFromExecutions(
  executions: readonly TaskLifecycleSnapshot["executions"][number][],
): string | null {
  if (executions.length === 0) return null;
  const ordered = sortExecutions(executions),
    latest = ordered.at(-1)?.submission?.commitSha,
    previous = ordered.at(-2)?.submission?.commitSha;
  if (typeof latest === "string" && latest.length > 0) return latest;
  if (typeof previous === "string" && previous.length > 0) return previous;
  return null;
}

/** A single repository's replay frontier can identify newly observed shape upgrades.
 * PG acceptance already owns newness; its scope maximum is not a repository frontier. */
export function requiresEventShapeReplay(events: readonly PersistedCanonicalEventV1[], replayStart: number): boolean {
  return (
    replayStart > 0 &&
    events.some((event) => isEventShapeMigrationEvent(event) && event.workspaceRevision > replayStart)
  );
}
