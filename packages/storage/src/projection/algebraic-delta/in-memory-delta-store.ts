import { relationFreshnessAnchorForType } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { parseEntityRef } from "@harness-anything/kernel/internal/domain/entity-ref.ts";
import { relationFreshnessColumns } from "../relation-freshness-columns.ts";
import { mergeTaskSnapshotExecutionsAndReviews } from "../../pg/pg-task-snapshot-hydration.ts";
import {
  revisionGuardSatisfied,
  runFoldSync,
  type AgentOrSquadDeclarationPayload,
  type ArtifactEntityState,
  type DecisionRowPayload,
  type DispatchLifecycleGroup,
  type DispatchTaskLease,
  type DocumentRowPayload,
  type EntityProjectionRowPayload,
  type EntityVersionWitness,
  type FactRowPayload,
  type FoldOptions,
  type InboxItem,
  type KbDocumentRowPayload,
  type LeaseInterval,
  type LeaseV1,
  type PeerRequestRowPayload,
  type PinnedEntityProjectionRow,
  type PresetSnapshotRowPayload,
  type ProjectionDeltaOp,
  type ProjectionFoldBatch,
  type ProjectionReadRequest,
  type RelationRowPayload,
  type RuntimeInstallation,
  type RuntimeSessionRowPayload,
  type SquadRunProjectionRow,
  type TaskLifecycleSnapshot,
  type TaskSnapshotRowPayload,
} from "./delta-ops.ts";
import { foldCanonicalEvent } from "./fold-event.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";

/**
 * Pure in-memory algebraic projection store & executor.
 * Executes `ProjectionDeltaOp[]` with full `RevisionGuard` semantics and zero database dependencies;
 * serves as the fast differential reference oracle for `effect/FastCheck` property testing and
 * negative version-conflict verification.
 */
export class InMemoryAlgebraicProjectionStore {
  readonly tasks = new Map<string, TaskSnapshotRowPayload>();
  readonly taskPackages = new Map<string, string>();
  readonly taskGenerations = new Map<string, "v0" | "v1">();
  readonly facts = new Map<string, FactRowPayload>();
  readonly factDomainTypes = new Map<
    string,
    { readonly domainType: string; readonly registeredByFactId: string; readonly workspaceRevision: number }
  >();
  readonly decisions = new Map<string, DecisionRowPayload>();
  readonly relations = new Map<string, RelationRowPayload>();
  readonly entities = new Map<string, EntityProjectionRowPayload>();
  readonly agents = new Map<string, AgentOrSquadDeclarationPayload>();
  readonly squads = new Map<string, AgentOrSquadDeclarationPayload>();
  readonly pins = new Map<string, PinnedEntityProjectionRow>();
  readonly runtimeInstallations = new Map<string, { readonly revision: number; readonly row: RuntimeInstallation }>();
  readonly runtimeSessions = new Map<string, RuntimeSessionRowPayload>();
  readonly squadRuns = new Map<string, SquadRunProjectionRow>();
  readonly dispatchGroups = new Map<string, { readonly revision: number; readonly group: DispatchLifecycleGroup }>();
  readonly dispatchTaskLeases = new Map<string, { readonly revision: number; readonly lease: DispatchTaskLease }>();
  readonly inboxItems = new Map<string, { readonly revision: number; readonly item: InboxItem }>();
  readonly peerRequests = new Map<string, PeerRequestRowPayload>();
  readonly kbDocuments = new Map<string, KbDocumentRowPayload>();
  readonly artifactStates = new Map<string, { readonly revision: number; readonly state: ArtifactEntityState }>();
  readonly documents = new Map<string, DocumentRowPayload>();
  readonly documentHistory = new Map<string, DocumentRowPayload>();
  readonly presetSnapshots = new Map<string, PresetSnapshotRowPayload>();
  readonly archivedEntities = new Map<string, { readonly workspaceRevision: number; readonly payload: unknown }>();
  readonly leaseCas = new Map<string, LeaseV1>();
  readonly leaseIntervals = new Map<string, LeaseInterval & { readonly taskActive: boolean }>();
  readonly edges = new Map<
    string,
    {
      readonly taskId: string;
      readonly edgeId: string;
      readonly iteration: number;
      readonly workspaceRevision: number;
      readonly value: unknown;
    }
  >();
  readonly cursors = new Map<string, { readonly revision: number; readonly modelVersion: number }>();
  readonly rejectedGuards: Array<{ readonly op: ProjectionDeltaOp; readonly storedRevision: number | undefined }> = [];
  watermark = 0;

  private readonly readBlobFn: (sha256: string) => Uint8Array | null;

  constructor(blobs: ReadonlyMap<string, Uint8Array> | ((sha256: string) => Uint8Array | null) = new Map()) {
    this.readBlobFn = typeof blobs === "function" ? blobs : (sha) => blobs.get(sha) ?? null;
  }

  /** Return a synchronous fold read resolver bound to this in-memory store. */
  createReadResolver(): (req: ProjectionReadRequest) => unknown {
    return (req) => this.readState(req);
  }

  /** Fold and apply one canonical event atomically into the in-memory algebraic state. */
  applyEvent(event: PersistedCanonicalEventV1, options: FoldOptions = {}): ProjectionFoldBatch {
    const batch = runFoldSync(foldCanonicalEvent(event, options), (req) => this.readState(req));
    this.applyOps(batch.ops);
    this.refreshRelationFreshness();
    if (!batch.skippedRetiredCi) {
      this.watermark = Math.max(this.watermark, batch.revision);
    }
    return batch;
  }

  /** Recompute relation freshness columns after entity versions advance (mirrors SQLite/PG dirty freshness refresh). */
  refreshRelationFreshness(): void {
    for (const [relationId, row] of this.relations.entries()) {
      const targetWitness = this.readWitness(row.entity.target);
      const sourceWitness =
        relationFreshnessAnchorForType(row.entity.type) === "source" ? this.readWitness(row.entity.source) : undefined;
      const freshness = relationFreshnessColumns(
        {
          type: row.entity.type,
          target: row.entity.target,
          targetObservedVersion: row.entity.targetObservedVersion,
        },
        targetWitness,
        sourceWitness,
      );
      if (
        freshness.freshness !== row.freshness.freshness ||
        freshness.currentTargetVersion !== row.freshness.currentTargetVersion
      ) {
        this.relations.set(relationId, { ...row, freshness });
      }
    }
  }

  /** Execute a batch of `ProjectionDeltaOp[]`, honoring every `RevisionGuard`. */
  applyOps(ops: readonly ProjectionDeltaOp[]): { readonly applied: number; readonly skippedByGuard: number } {
    let applied = 0;
    let skippedByGuard = 0;
    for (const op of ops) {
      if (this.applyOp(op)) applied += 1;
      else skippedByGuard += 1;
    }
    return { applied, skippedByGuard };
  }

  applyOp(op: ProjectionDeltaOp): boolean {
    switch (op.op) {
      case "InsertRow":
        return this.applyInsert(op);
      case "UpsertVersionedRow":
        return this.applyUpsert(op);
      case "AppendChildRow":
        return this.applyAppendChild(op);
      case "PatchRowFields":
        return this.applyPatch(op);
      case "IncrementCounters": {
        const current = this.cursors.get(op.table);
        this.cursors.set(op.table, {
          revision: Math.max(current?.revision ?? 0, op.revision),
          modelVersion: op.modelVersion,
        });
        return true;
      }
      case "DeleteByKey":
        return this.applyDelete(op);
      case "RefreshDerivedIndex":
        return true;
    }
  }

  private applyInsert(op: Extract<ProjectionDeltaOp, { readonly op: "InsertRow" }>): boolean {
    switch (op.table) {
      case "task_package":
        if (op.row.ignoreConflict && this.taskPackages.has(op.row.taskId)) return false;
        this.taskPackages.set(op.row.taskId, op.row.packagePath);
        return true;
      case "task_generation":
        if (op.row.ignoreConflict && this.taskGenerations.has(op.row.taskId)) return false;
        this.taskGenerations.set(op.row.taskId, op.row.generation);
        return true;
      case "fact_domain_type":
        this.factDomainTypes.set(op.row.domainType, op.row);
        return true;
      case "fact_reclassification":
      case "task_progress":
        return true;
    }
  }

  private applyUpsert(op: Extract<ProjectionDeltaOp, { readonly op: "UpsertVersionedRow" }>): boolean {
    switch (op.table) {
      case "task_snapshot": {
        const stored = this.tasks.get(op.row.taskId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.tasks.set(op.row.taskId, {
          ...op.row,
          packagePath: op.row.packagePath ?? stored?.packagePath ?? null,
          createdAt: stored?.createdAt ?? op.row.createdAt,
          completedAt: stored?.completedAt ?? op.row.completedAt,
          latestSubmissionCommitSha:
            op.row.isSnapshotUpdateOnly && op.row.latestSubmissionCommitSha === null
              ? (stored?.latestSubmissionCommitSha ?? null)
              : op.row.latestSubmissionCommitSha,
        });
        return true;
      }
      case "fact": {
        const stored = this.facts.get(op.row.factId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.facts.set(op.row.factId, op.row);
        return true;
      }
      case "decision": {
        const stored = this.decisions.get(op.row.decisionId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.decisions.set(op.row.decisionId, op.row);
        return true;
      }
      case "relation": {
        const stored = this.relations.get(op.row.relationId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.relations.set(op.row.relationId, op.row);
        return true;
      }
      case "entity_projection": {
        const key = `${op.row.kind}:${op.row.ownerId ?? ""}:${op.row.id}`;
        const stored = this.entities.get(key);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.entities.set(key, op.row);
        return true;
      }
      case "agent_declaration":
      case "squad_declaration": {
        const map = op.table === "agent_declaration" ? this.agents : this.squads;
        const stored = map.get(op.row.id);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        map.set(op.row.id, op.row);
        return true;
      }
      case "runtime_installation": {
        const stored = this.runtimeInstallations.get(op.row.installationId);
        if (!revisionGuardSatisfied(stored?.revision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.runtimeInstallations.set(op.row.installationId, { revision: op.workspaceRevision, row: op.row });
        return true;
      }
      case "runtime_session": {
        const stored = this.runtimeSessions.get(op.row.session.runtimeSessionId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.runtimeSessions.set(op.row.session.runtimeSessionId, {
          ...op.row,
          executionNodeId: op.row.executionNodeId !== "" ? op.row.executionNodeId : (stored?.executionNodeId ?? ""),
        });
        return true;
      }
      case "squad_run": {
        const stored = this.squadRuns.get(op.row.squadRunId);
        if (!revisionGuardSatisfied(stored?.revision, op.row.revision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.squadRuns.set(op.row.squadRunId, op.row);
        return true;
      }
      case "dispatch_lifecycle_group": {
        const stored = this.dispatchGroups.get(op.row.group.attemptGroupId);
        if (!revisionGuardSatisfied(stored?.revision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.dispatchGroups.set(op.row.group.attemptGroupId, { revision: op.workspaceRevision, group: op.row.group });
        return true;
      }
      case "dispatch_lifecycle_task_lease": {
        const stored = this.dispatchTaskLeases.get(op.row.taskId);
        if (!revisionGuardSatisfied(stored?.revision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.dispatchTaskLeases.set(op.row.taskId, { revision: op.workspaceRevision, lease: op.row.lease });
        return true;
      }
      case "inbox_item": {
        const key = `${op.row.item.inboxId}:${op.row.item.itemId}`;
        const stored = this.inboxItems.get(key);
        if (!revisionGuardSatisfied(stored?.revision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.inboxItems.set(key, { revision: op.workspaceRevision, item: op.row.item });
        return true;
      }
      case "peer_request": {
        const stored = this.peerRequests.get(op.row.request.requestId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.peerRequests.set(op.row.request.requestId, {
          ...op.row,
          openedRevision: stored?.openedRevision ?? op.row.openedRevision,
        });
        return true;
      }
      case "kb_document": {
        const stored = this.kbDocuments.get(op.row.record.docId);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.kbDocuments.set(op.row.record.docId, op.row);
        return true;
      }
      case "artifact_entity_state": {
        const key = `${op.row.entityKind}:${op.row.entityId}`;
        const stored = this.artifactStates.get(key);
        if (!revisionGuardSatisfied(stored?.revision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.revision });
          return false;
        }
        this.artifactStates.set(key, { revision: op.workspaceRevision, state: op.row.state });
        return true;
      }
      case "pinned_entity": {
        if (op.row.ignoreExisting && this.pins.has(op.row.entityRef)) return false;
        const { ignoreExisting: _ignore, ...pinRow } = op.row;
        this.pins.set(op.row.entityRef, pinRow);
        return true;
      }
      case "document":
      case "document_history": {
        const map = op.table === "document" ? this.documents : this.documentHistory;
        const stored = map.get(op.row.path);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        map.set(op.row.path, op.row);
        return true;
      }
      case "preset_snapshot": {
        const stored = this.presetSnapshots.get(op.row.digest);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.presetSnapshots.set(op.row.digest, op.row);
        return true;
      }
      case "archived_entity": {
        const key = `${op.row.entityKind}:${op.row.entityId}`;
        const stored = this.archivedEntities.get(key);
        if (!revisionGuardSatisfied(stored?.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored?.workspaceRevision });
          return false;
        }
        this.archivedEntities.set(key, { workspaceRevision: op.workspaceRevision, payload: op.row.payload });
        return true;
      }
      case "lease_cas":
        this.leaseCas.set(op.row.taskId, op.row.lease);
        return true;
      case "runtime_dispatch_key":
        return true;
    }
  }

  private applyAppendChild(op: Extract<ProjectionDeltaOp, { readonly op: "AppendChildRow" }>): boolean {
    if (op.table === "edge") {
      this.edges.set(`${op.row.taskId}:${op.row.edgeId}`, op.row);
      return true;
    }
    if (op.table === "lease_interval") {
      const key = `${op.row.taskId}:${op.row.executionId}:${op.row.acquiredRevision}`;
      this.leaseIntervals.set(key, { ...op.row, taskActive: true });
      return true;
    }
    return true;
  }

  private applyPatch(op: Extract<ProjectionDeltaOp, { readonly op: "PatchRowFields" }>): boolean {
    switch (op.table) {
      case "task_snapshot_pin": {
        const stored = this.tasks.get(op.patch.taskId);
        if (!stored || !stored.snapshot.task) return false;
        if (!revisionGuardSatisfied(stored.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: stored.workspaceRevision });
          return false;
        }
        this.tasks.set(op.patch.taskId, {
          ...stored,
          snapshot: {
            ...stored.snapshot,
            task: { ...stored.snapshot.task, pinned: op.patch.pinned },
          },
        });
        return true;
      }
      case "agent_retired": {
        const entityKey = `agent::${op.patch.entityId}`;
        const entity = this.entities.get(entityKey);
        const retirement = {
          retiredAt: op.patch.retiredAt,
          reason: op.patch.reason,
          ...(op.patch.successor === undefined ? {} : { successor: op.patch.successor }),
        };
        if (entity && revisionGuardSatisfied(entity.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.entities.set(entityKey, {
            ...entity,
            workspaceRevision: op.workspaceRevision,
            value: { ...entity.value, lifecycleState: "retired", retirement },
          });
        } else if (entity) {
          this.rejectedGuards.push({ op, storedRevision: entity.workspaceRevision });
          return false;
        }
        const agent = this.agents.get(op.patch.entityId);
        if (agent && revisionGuardSatisfied(agent.workspaceRevision, op.workspaceRevision, op.guard)) {
          const decl =
            agent.declaration && typeof agent.declaration === "object"
              ? (agent.declaration as Record<string, unknown>)
              : {};
          this.agents.set(op.patch.entityId, {
            ...agent,
            workspaceRevision: op.workspaceRevision,
            updatedAt: op.patch.occurredAt,
            declaration: { ...decl, lifecycleState: "retired", retirement },
          });
        }
        return true;
      }
      case "entity_orphaned": {
        const key = `${op.patch.entityKind}::${op.patch.entityId}`;
        const entity = this.entities.get(key);
        if (!entity) return false;
        if (!revisionGuardSatisfied(entity.workspaceRevision, op.workspaceRevision, op.guard)) {
          this.rejectedGuards.push({ op, storedRevision: entity.workspaceRevision });
          return false;
        }
        this.entities.set(key, {
          ...entity,
          workspaceRevision: op.workspaceRevision,
          freshness: "orphaned",
          currentVersion: null,
        });
        return true;
      }
      case "lease_interval_renew":
        for (const [key, interval] of this.leaseIntervals) {
          if (
            interval.taskId === op.patch.taskId &&
            interval.executionId === op.patch.executionId &&
            interval.releasedRevision === null
          ) {
            this.leaseIntervals.set(key, { ...interval, leaseExpiresAt: op.patch.leaseExpiresAt });
          }
        }
        return true;
      case "lease_interval_release":
        for (const [key, interval] of this.leaseIntervals) {
          if (
            interval.taskId === op.patch.taskId &&
            interval.executionId === op.patch.executionId &&
            interval.releasedRevision === null
          ) {
            this.leaseIntervals.set(key, { ...interval, releasedRevision: op.patch.releasedRevision });
          }
        }
        return true;
      case "lease_interval_deactivate_task":
        for (const [key, interval] of this.leaseIntervals) {
          if (interval.taskId === op.patch.taskId && interval.taskActive) {
            this.leaseIntervals.set(key, { ...interval, taskActive: false });
          }
        }
        return true;
      case "relation_source_observed_version": {
        const rel = this.relations.get(op.patch.relationId);
        if (!rel) return false;
        const currentEntity = rel.entity as unknown as Record<string, unknown>;
        const prior = Number(currentEntity.sourceObservedVersion ?? 0);
        const nextVersion = Math.max(Number.isFinite(prior) ? prior : 0, op.patch.sourceObservedVersion);
        this.relations.set(op.patch.relationId, {
          ...rel,
          entity: { ...rel.entity, sourceObservedVersion: nextVersion } as typeof rel.entity,
        });
        return true;
      }
    }
  }

  private applyDelete(op: Extract<ProjectionDeltaOp, { readonly op: "DeleteByKey" }>): boolean {
    const unsetEntry = <K, V>(map: Map<K, V>, key: K): boolean =>
      Reflect.apply(Map.prototype.delete, map, [key]) as boolean;
    switch (op.table) {
      case "pinned_entity":
        return unsetEntry(this.pins, op.key);
      case "entity_projection":
        return unsetEntry(this.entities, op.key);
      case "agent_declaration":
        return unsetEntry(this.agents, op.key);
      case "squad_declaration":
        return unsetEntry(this.squads, op.key);
      case "document":
        return unsetEntry(this.documents, op.key);
      case "document_history":
        return unsetEntry(this.documentHistory, op.key);
      case "dispatch_lifecycle_task_lease":
        return unsetEntry(this.dispatchTaskLeases, op.key);
    }
  }

  private readState(req: ProjectionReadRequest): unknown {
    switch (req.kind) {
      case "task_snapshot": {
        const stored = this.tasks.get(req.taskId);
        if (!stored) return null;
        const executions: TaskLifecycleSnapshot["executions"][number][] = [];
        const reviews: TaskLifecycleSnapshot["reviews"][number][] = [];
        for (const row of this.entities.values()) {
          if (row.ownerId === req.taskId && row.kind === "execution") {
            executions.push(row.value as unknown as TaskLifecycleSnapshot["executions"][number]);
          } else if (row.ownerId === req.taskId && row.kind === "review") {
            reviews.push(row.value as unknown as TaskLifecycleSnapshot["reviews"][number]);
          }
        }
        return {
          snapshot: mergeTaskSnapshotExecutionsAndReviews(stored.snapshot, executions, reviews),
          rawLease: stored.rawLease,
          workspaceRevision: stored.workspaceRevision,
        };
      }
      case "task_exists":
        return this.tasks.has(req.taskId);
      case "task_package_path":
        return this.taskPackages.get(req.taskId) ?? this.tasks.get(req.taskId)?.packagePath ?? null;
      case "fact": {
        const stored = this.facts.get(req.factId);
        return stored ? { row: stored.row, workspaceRevision: stored.workspaceRevision } : null;
      }
      case "decision":
        return this.decisions.get(req.decisionId)?.state ?? null;
      case "relation":
        return this.relations.get(req.relationId)?.entity ?? null;
      case "entity_version_witness":
        return this.readWitness(req.ref);
      case "entity_version_witnesses": {
        const map = new Map<string, EntityVersionWitness>();
        for (const ref of req.refs) map.set(ref, this.readWitness(ref));
        return map;
      }
      case "document_metadata":
        return (
          this.documents.get(req.path)?.metadata ??
          (req.activeOnly ? undefined : this.documentHistory.get(req.path)?.metadata)
        );
      case "runtime_installation":
        return this.runtimeInstallations.get(req.installationId)?.row ?? null;
      case "runtime_session":
        return this.runtimeSessions.get(req.runtimeSessionId)?.session ?? null;
      case "squad_run":
        return this.squadRuns.get(req.squadRunId) ?? null;
      case "dispatch_lifecycle_task_lease":
        return this.dispatchTaskLeases.get(req.taskId)?.lease ?? null;
      case "dispatch_lifecycle_group_ids": {
        const addr = req.address;
        if (addr.by === "group") return [addr.attemptGroupId];
        if (addr.by === "session") {
          for (const { group } of this.dispatchGroups.values()) {
            if (group.attempts.some((a) => a.runtimeSessionId === addr.runtimeSessionId)) {
              return [group.attemptGroupId];
            }
          }
          return [null];
        }
        const matched: string[] = [];
        for (const { group } of this.dispatchGroups.values()) {
          if (group.phase === "closed") continue;
          const current = group.attempts.find((a) => a.dispatchId === group.currentDispatchId) ?? group.attempts.at(-1);
          if (addr.by === "task" && current?.task?.taskId === addr.taskId) matched.push(group.attemptGroupId);
          if (
            addr.by === "execution" &&
            current?.task?.executionId &&
            addr.executionIds.includes(current.task.executionId)
          ) {
            matched.push(group.attemptGroupId);
          }
        }
        return matched.sort();
      }
      case "dispatch_lifecycle_group":
        return this.dispatchGroups.get(req.attemptGroupId)?.group ?? null;
      case "inbox_item": {
        const direct = this.inboxItems.get(`${req.inboxId}:${req.itemId}`)?.item;
        if (direct) return direct;
        if (req.dedupeKey !== null) {
          for (const { item } of this.inboxItems.values()) {
            if (item.inboxId === req.inboxId && item.dedupeKey === req.dedupeKey) return item;
          }
        }
        return null;
      }
      case "peer_request": {
        const stored = this.peerRequests.get(req.requestId);
        return stored ? { request: stored.request, openedRevision: stored.openedRevision } : null;
      }
      case "kb_document":
        return this.kbDocuments.get(req.docId)?.record ?? null;
      case "artifact_entity_state":
        return this.artifactStates.get(`${req.entityKind}:${req.entityId}`)?.state ?? null;
      case "entity_projection": {
        const stored = this.entities.get(`${req.entityKind}::${req.entityId}`);
        return stored
          ? {
              kind: stored.kind,
              id: stored.id,
              ownerId: stored.ownerId,
              workspaceRevision: stored.workspaceRevision,
              freshness: stored.freshness,
              currentVersion: stored.currentVersion,
              value: stored.value,
            }
          : null;
      }
      case "lease_cas":
        return this.leaseCas.get(req.taskId) ?? null;
      case "pin_exists":
        return this.pins.has(req.entityRef);
      case "fact_materialization_held":
      case "decision_materialization_held":
        return false;
      case "blob_bytes":
        return this.readBlobFn(req.sha256);
      case "blob_size":
        return this.readBlobFn(req.sha256)?.byteLength ?? null;
    }
  }

  private readWitness(ref: string): EntityVersionWitness {
    const parsed = parseEntityRef(ref);
    if (!parsed || parsed.externalHarness) return { entityRef: ref, freshness: "unknown", currentVersion: null };
    if (parsed.kind === "task") {
      const row = this.tasks.get(parsed.id);
      return row
        ? { entityRef: ref, freshness: "current", currentVersion: row.workspaceRevision }
        : { entityRef: ref, freshness: "unknown", currentVersion: null };
    }
    if (parsed.kind === "fact") {
      const row = this.facts.get(parsed.id);
      return row
        ? { entityRef: ref, freshness: "current", currentVersion: row.workspaceRevision }
        : { entityRef: ref, freshness: "unknown", currentVersion: null };
    }
    if (parsed.kind === "decision") {
      const row = this.decisions.get(parsed.id);
      return row
        ? { entityRef: ref, freshness: "current", currentVersion: row.workspaceRevision }
        : { entityRef: ref, freshness: "unknown", currentVersion: null };
    }
    if (parsed.kind === "relation") {
      const row = this.relations.get(parsed.id);
      return row
        ? { entityRef: ref, freshness: "current", currentVersion: row.workspaceRevision }
        : { entityRef: ref, freshness: "unknown", currentVersion: null };
    }
    for (const row of this.entities.values()) {
      if (row.kind === parsed.kind && row.id === parsed.id) {
        return { entityRef: ref, freshness: row.freshness, currentVersion: row.currentVersion };
      }
    }
    return { entityRef: ref, freshness: "unknown", currentVersion: null };
  }
}
