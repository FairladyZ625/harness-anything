import type { DatabaseSync } from "node:sqlite";
import {
  currentDispatchAttempt,
  type DispatchLifecycleGroup,
  type DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import type { InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import {
  prepareKbSearchText,
  type KbDocumentRecord,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import {
  readDocumentBaseMetadata,
  readActiveDocumentBaseMetadata,
  recordDocumentDelete,
  recordDocumentHistoryDelete,
  recordDocumentHistoryUpsert,
  recordDocumentUpsert,
  recordRuntimeSessionExecutionNode,
} from "../bulk-rebuild-state.ts";
import { readArtifactEntityState } from "../artifact-entity-state-projection.ts";
import {
  decisionIdSortKey,
  decisionLegacyNumber,
  readDecisionDocumentState,
  refreshDecisionDocumentSearch,
} from "../decision-event-projection.ts";
import { readEntityVersionWitness, readEntityVersionWitnesses } from "../entity-freshness-projection.ts";
import { factMaterializationHeld } from "../fact-event-projection.ts";
import { decisionMaterializationHeld } from "../decision-projection-admission.ts";
import { getEntityProjectionRow } from "../rebuildable-task-projection-entities.ts";
import { upsertPresetSnapshot } from "../rebuildable-task-projection-preset-snapshots.ts";
import {
  readRuntimeInstallation,
  readRuntimeSession,
  readSnapshotForTaskEventReduction,
  refreshRuntimeSessionAssociations,
} from "../rebuildable-task-projection-runtime.ts";
import { readSquadRun } from "../rebuildable-task-projection-squad-runs.ts";
import {
  canonicalJson,
  prepareQuery,
  projectionTables,
  queryRow,
  queryRows,
  runSql,
  serializeProjectedDocument,
} from "../rebuildable-task-projection-sql.ts";
import { readRelationProjectionRow, relationProjectionRowFromColumns } from "../relation-entity-projection.ts";
import { refreshTaskRelationProjection } from "../task-query-projection.ts";
import type { ProjectionDeltaOp, ProjectionReadRequest, RevisionGuard, SyncFoldReadResolver } from "./delta-ops.ts";

export interface SqliteDeltaDriverContext {
  readonly readBlob: EventStreamPort["readContentBlob"];
  readonly readBlobSize?: EventStreamPort["readContentBlobSize"];
  readonly readDecisionBlob?: EventStreamPort["readContentBlob"];
}

function blobByteLength(sha256: string, ctx: SqliteDeltaDriverContext): number | null {
  return ctx.readBlobSize ? ctx.readBlobSize(sha256) : (ctx.readBlob(sha256)?.byteLength ?? null);
}

function sqliteGuardWhere(
  table: string,
  revisionColumn: string,
  guard: RevisionGuard,
): {
  readonly clause: string;
  readonly extraParams: readonly number[];
} {
  switch (guard.mode) {
    case "unconditional":
      return { clause: "", extraParams: [] };
    case "gt":
      return { clause: ` WHERE ${table}.${revisionColumn} < excluded.${revisionColumn}`, extraParams: [] };
    case "gte":
      return { clause: ` WHERE ${table}.${revisionColumn} <= excluded.${revisionColumn}`, extraParams: [] };
    case "exact":
      return { clause: ` WHERE ${table}.${revisionColumn} = ?`, extraParams: [guard.expectedRevision] };
  }
}

/**
 * Minimal PK-keyed synchronous read resolver for `foldCanonicalEvent` on SQLite.
 * Only executes queries when a specific state-machine transition actually yields a read request.
 */
export function createSqliteFoldReadResolver(db: DatabaseSync, ctx: SqliteDeltaDriverContext): SyncFoldReadResolver {
  return (req: ProjectionReadRequest): unknown => {
    switch (req.kind) {
      case "task_snapshot": {
        const snapshot = readSnapshotForTaskEventReduction(db, req.taskId);
        const revRow = queryRow<{ readonly workspace_revision: number }>(
          db,
          "SELECT workspace_revision FROM task_snapshot WHERE task_id = ?",
          req.taskId,
        );
        if (revRow === undefined) return null;
        const leaseRow = queryRow<{ readonly lease_json: string }>(
          db,
          "SELECT lease_json FROM lease_cas WHERE task_id = ?",
          req.taskId,
        );
        return {
          snapshot,
          rawLease: leaseRow ? JSON.parse(leaseRow.lease_json) : null,
          workspaceRevision: Number(revRow.workspace_revision),
        };
      }
      case "task_exists": {
        const row = queryRow<{ readonly task_type: string | null }>(
          db,
          "SELECT json_type(snapshot_json, '$.task') AS task_type FROM task_snapshot WHERE task_id = ?",
          req.taskId,
        );
        return row !== undefined && row.task_type !== null && row.task_type !== "null";
      }
      case "task_package_path": {
        const row = queryRow<{ readonly package_path: string }>(
          db,
          "SELECT package_path FROM task_package WHERE task_id = ?",
          req.taskId,
        );
        return row?.package_path ?? null;
      }
      case "fact": {
        const row = queryRow<{ readonly row_json: string; readonly workspace_revision: number }>(
          db,
          "SELECT row_json, workspace_revision FROM fact WHERE fact_id = ?",
          req.factId,
        );
        return row
          ? {
              row: JSON.parse(row.row_json) as Record<string, unknown>,
              workspaceRevision: Number(row.workspace_revision),
            }
          : null;
      }
      case "decision":
        return readDecisionDocumentState(db, req.decisionId);
      case "relation":
        return readRelationProjectionRow(db, req.relationId)?.entity ?? null;
      case "entity_version_witness":
        return readEntityVersionWitness(db, req.ref);
      case "entity_version_witnesses":
        return readEntityVersionWitnesses(db, req.refs);
      case "document_metadata":
        return req.activeOnly ? readActiveDocumentBaseMetadata(db, req.path) : readDocumentBaseMetadata(db, req.path);
      case "runtime_installation":
        return readRuntimeInstallation(db, req.installationId);
      case "runtime_session":
        return readRuntimeSession(db, req.runtimeSessionId);
      case "squad_run":
        return readSquadRun(db, req.squadRunId);
      case "dispatch_lifecycle_task_lease": {
        const row = queryRow<{ readonly execution_id: string; readonly version: number }>(
          db,
          "SELECT execution_id, version FROM dispatch_lifecycle_task_lease WHERE task_id = ?",
          req.taskId,
        );
        return row
          ? ({ executionId: row.execution_id, version: Number(row.version) } satisfies DispatchTaskLease)
          : null;
      }
      case "dispatch_lifecycle_group_ids": {
        const addr = req.address;
        if (addr.by === "group") return [addr.attemptGroupId];
        if (addr.by === "session") {
          const row = queryRow<{ readonly attempt_group_id: string }>(
            db,
            "SELECT attempt_group_id FROM dispatch_lifecycle_attempt WHERE runtime_session_id = ?",
            addr.runtimeSessionId,
          );
          return [row?.attempt_group_id ?? null];
        }
        if (addr.by === "task") {
          return queryRows<{ readonly attempt_group_id: string }>(
            db,
            "SELECT attempt_group_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' AND current_task_id = ? ORDER BY attempt_group_id",
            addr.taskId,
          ).map(({ attempt_group_id }) => attempt_group_id);
        }
        if (addr.executionIds.length === 0) return [];
        return queryRows<{ readonly attempt_group_id: string }>(
          db,
          "SELECT attempt_group_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' AND current_execution_id IN (SELECT value FROM json_each(?)) ORDER BY attempt_group_id",
          JSON.stringify(addr.executionIds),
        ).map(({ attempt_group_id }) => attempt_group_id);
      }
      case "dispatch_lifecycle_group": {
        const row = queryRow<{ readonly group_json: string }>(
          db,
          "SELECT group_json FROM dispatch_lifecycle_group WHERE attempt_group_id = ?",
          req.attemptGroupId,
        );
        return row ? (JSON.parse(row.group_json) as DispatchLifecycleGroup) : null;
      }
      case "inbox_item": {
        const row =
          req.dedupeKey === null
            ? queryRow<{ readonly item_json: string }>(
                db,
                "SELECT item_json FROM inbox_item WHERE inbox_id = ? AND item_id = ?",
                req.inboxId,
                req.itemId,
              )
            : queryRow<{ readonly item_json: string }>(
                db,
                "SELECT item_json FROM inbox_item WHERE inbox_id = ? AND (item_id = ? OR dedupe_key = ?) ORDER BY enqueued_revision LIMIT 1",
                req.inboxId,
                req.itemId,
                req.dedupeKey,
              );
        return row ? (JSON.parse(row.item_json) as InboxItem) : null;
      }
      case "peer_request": {
        const row = queryRow<{ readonly request_json: string; readonly opened_revision: number }>(
          db,
          "SELECT request_json, opened_revision FROM peer_request WHERE request_id = ?",
          req.requestId,
        );
        return row
          ? { request: JSON.parse(row.request_json) as PeerRequestV1, openedRevision: Number(row.opened_revision) }
          : null;
      }
      case "kb_document": {
        const row = queryRow<{ readonly record_json: string }>(
          db,
          "SELECT record_json FROM kb_document WHERE doc_id = ?",
          req.docId,
        );
        return row ? (JSON.parse(row.record_json) as KbDocumentRecord) : null;
      }
      case "artifact_entity_state":
        return readArtifactEntityState(db, req.entityKind, req.entityId);
      case "entity_projection":
        return getEntityProjectionRow(db, req.entityKind, req.entityId);
      case "lease_cas": {
        const row = queryRow<{ readonly lease_json: string }>(
          db,
          "SELECT lease_json FROM lease_cas WHERE task_id = ?",
          req.taskId,
        );
        return row ? JSON.parse(row.lease_json) : null;
      }
      case "pin_exists":
        return queryRow(db, "SELECT 1 FROM pinned_entities WHERE entity_ref = ?", req.entityRef) !== undefined;
      case "fact_materialization_held":
        return factMaterializationHeld(db, req.factRef, req.state);
      case "decision_materialization_held":
        return decisionMaterializationHeld(db, req.decisionId, req.state);
      case "blob_bytes":
        return ctx.readBlob(req.sha256);
      case "blob_size":
        return blobByteLength(req.sha256, ctx);
    }
  };
}

/**
 * Thin SQLite execution driver for the engine-neutral `ProjectionDeltaOp[]` instruction set.
 * Runs synchronously inside the caller's `BEGIN IMMEDIATE` transaction and enforces `RevisionGuard`
 * on every versioned upsert/patch so stale revisions never silently overwrite newer state.
 */
export function executeSqliteDeltaOps(
  db: DatabaseSync,
  ops: readonly ProjectionDeltaOp[],
  ctx?: SqliteDeltaDriverContext,
): { readonly applied: number; readonly skippedByGuard: number } {
  let applied = 0;
  let skippedByGuard = 0;
  for (const op of ops) {
    const changed = executeOneSqliteDeltaOp(db, op, ctx);
    if (changed) applied += 1;
    else skippedByGuard += 1;
  }
  return { applied, skippedByGuard };
}

function executeOneSqliteDeltaOp(db: DatabaseSync, op: ProjectionDeltaOp, ctx?: SqliteDeltaDriverContext): boolean {
  switch (op.op) {
    case "InsertRow":
      return applySqliteInsert(db, op);
    case "UpsertVersionedRow":
      return applySqliteUpsert(db, op);
    case "AppendChildRow":
      return applySqliteAppendChild(db, op);
    case "PatchRowFields":
      return applySqlitePatch(db, op);
    case "IncrementCounters":
      return applySqliteIncrementCounter(db, op);
    case "DeleteByKey":
      return applySqliteDelete(db, op);
    case "RefreshDerivedIndex":
      return applySqliteRefreshIndex(db, op, ctx);
  }
}

function applySqliteInsert(db: DatabaseSync, op: Extract<ProjectionDeltaOp, { readonly op: "InsertRow" }>): boolean {
  switch (op.table) {
    case "task_package":
      runSql(
        db,
        op.row.ignoreConflict
          ? "INSERT OR IGNORE INTO task_package(task_id, package_path) VALUES (?, ?)"
          : "INSERT INTO task_package(task_id, package_path) VALUES (?, ?)",
        op.row.taskId,
        op.row.packagePath,
      );
      return true;
    case "task_generation":
      runSql(
        db,
        op.row.ignoreConflict
          ? "INSERT OR IGNORE INTO task_generation VALUES (?, ?)"
          : "INSERT INTO task_generation VALUES (?, ?)",
        op.row.taskId,
        op.row.generation,
      );
      return true;
    case "fact_domain_type":
      runSql(
        db,
        "INSERT INTO fact_domain_type(domain_type, registered_by_fact_id, workspace_revision) VALUES (?, ?, ?)",
        op.row.domainType,
        op.row.registeredByFactId,
        op.row.workspaceRevision,
      );
      return true;
    case "fact_reclassification":
      runSql(
        db,
        "INSERT INTO fact_reclassification(op_id, fact_id, domain_types_json, rationale, workspace_revision) VALUES (?, ?, ?, ?, ?)",
        op.row.opId,
        op.row.factId,
        JSON.stringify(op.row.domainTypes),
        op.row.rationale,
        op.row.workspaceRevision,
      );
      return true;
    case "task_progress":
      runSql(
        db,
        "INSERT INTO task_progress(workspace_revision, task_id, execution_id, event_json) VALUES (?, ?, ?, ?)",
        op.row.workspaceRevision,
        op.row.taskId,
        op.row.executionId,
        op.row.eventJson,
      );
      return true;
  }
}

function applySqliteUpsert(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "UpsertVersionedRow" }>,
): boolean {
  switch (op.table) {
    case "task_snapshot": {
      const { row } = op;
      if (row.isInitialization && op.guard.mode !== "exact") {
        runSql(
          db,
          "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
          row.taskId,
          row.workspaceRevision,
          canonicalJson(row.snapshot),
          row.status,
          row.updatedAt,
        );
        return true;
      }
      if (op.guard.mode === "exact") {
        if (op.guard.expectedRevision === 0) {
          const changes = runSql(
            db,
            "INSERT OR IGNORE INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?)",
            row.taskId,
            row.workspaceRevision,
            canonicalJson(row.snapshot),
            row.status,
            row.updatedAt,
          );
          return Number(changes) > 0;
        }
        const changes = runSql(
          db,
          "UPDATE task_snapshot SET workspace_revision = ?, snapshot_json = ?, status = ?, updated_at = ? WHERE task_id = ? AND workspace_revision = ?",
          row.workspaceRevision,
          canonicalJson(row.snapshot),
          row.status,
          row.updatedAt,
          row.taskId,
          op.guard.expectedRevision,
        );
        return Number(changes) > 0;
      }
      const guard = sqliteGuardWhere("task_snapshot", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, snapshot_json=excluded.snapshot_json, " +
          `status=excluded.status, updated_at=excluded.updated_at${guard.clause}`,
        row.taskId,
        row.workspaceRevision,
        canonicalJson(row.snapshot),
        row.status,
        row.updatedAt,
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "fact": {
      const { row } = op;
      if (op.guard.mode === "exact") {
        const changes = runSql(
          db,
          "UPDATE fact SET workspace_revision = ?, row_json = ? WHERE fact_id = ? AND workspace_revision = ?",
          row.workspaceRevision,
          JSON.stringify(row.row),
          row.factId,
          op.guard.expectedRevision,
        );
        return Number(changes) > 0;
      }
      const guard = sqliteGuardWhere("fact", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO fact(task_id, fact_id, ref, statement, evidence_source, observed_at, confidence, memory_class, op_id, workspace_revision, row_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(fact_id) DO UPDATE SET " +
          `workspace_revision=excluded.workspace_revision, row_json=excluded.row_json${guard.clause}`,
        row.taskId,
        row.factId,
        row.ref,
        row.statement,
        row.evidenceSource,
        row.observedAt,
        row.confidence,
        row.memoryClass,
        row.opId,
        row.workspaceRevision,
        JSON.stringify(row.row),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "decision": {
      const { row } = op;
      const d = row.state;
      if (op.guard.mode === "exact" && op.guard.expectedRevision > 0) {
        const changes = runSql(
          db,
          "UPDATE decision SET state=?, title=?, question=?, risk_tier=?, urgency=?, vertical=?, preset=?, decision_class=?, " +
            "applies_json=?, proposer_json=?, arbiter_json=?, proposed_at=?, decided_at=?, provenance_json=?, workspace_revision=? " +
            "WHERE decision_id=? AND workspace_revision=?",
          d.state,
          d.title,
          d.question,
          d.riskTier,
          d.urgency,
          d.vertical,
          d.preset,
          d.decisionClass,
          JSON.stringify(d.appliesTo),
          JSON.stringify(d.proposer),
          d.arbiter === null ? null : JSON.stringify(d.arbiter),
          d.proposedAt,
          d.decidedAt,
          JSON.stringify(d.provenance ?? []),
          row.workspaceRevision,
          d.decisionId,
          op.guard.expectedRevision,
        );
        if (Number(changes) === 0) return false;
      } else {
        const guard = sqliteGuardWhere("decision", "workspace_revision", op.guard);
        const changes = runSql(
          db,
          "INSERT INTO decision(decision_id, legacy_number, decision_sort_key, state, title, question, risk_tier, urgency, vertical, preset, decision_class, applies_json, proposer_json, arbiter_json, proposed_at, decided_at, provenance_json, workspace_revision) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(decision_id) DO UPDATE SET " +
            "state=excluded.state, title=excluded.title, question=excluded.question, risk_tier=excluded.risk_tier, urgency=excluded.urgency, " +
            "vertical=excluded.vertical, preset=excluded.preset, decision_class=excluded.decision_class, applies_json=excluded.applies_json, " +
            "arbiter_json=excluded.arbiter_json, decided_at=excluded.decided_at, provenance_json=excluded.provenance_json, " +
            `workspace_revision=excluded.workspace_revision${guard.clause}`,
          d.decisionId,
          decisionLegacyNumber(d.decisionId),
          decisionIdSortKey(d.decisionId),
          d.state,
          d.title,
          d.question,
          d.riskTier,
          d.urgency,
          d.vertical,
          d.preset,
          d.decisionClass,
          JSON.stringify(d.appliesTo),
          JSON.stringify(d.proposer),
          d.arbiter === null ? null : JSON.stringify(d.arbiter),
          d.proposedAt,
          d.decidedAt,
          JSON.stringify(d.provenance ?? []),
          row.workspaceRevision,
          ...guard.extraParams,
        );
        if (Number(changes) === 0) return false;
      }
      runSql(db, "DELETE FROM decision_option WHERE decision_id=?", d.decisionId);
      for (const [position, opt] of d.chosen.entries()) {
        runSql(
          db,
          "INSERT INTO decision_option VALUES (?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          "chosen",
          opt.id,
          position,
          opt.text,
          opt.rationale ?? null,
          row.workspaceRevision,
        );
      }
      for (const [position, opt] of d.rejected.entries()) {
        runSql(
          db,
          "INSERT INTO decision_option VALUES (?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          "rejected",
          opt.id,
          position,
          opt.text,
          opt.whyNot,
          row.workspaceRevision,
        );
      }
      runSql(db, "DELETE FROM decision_claim WHERE decision_id=?", d.decisionId);
      for (const [position, claim] of d.claims.entries()) {
        runSql(
          db,
          "INSERT INTO decision_claim VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          d.decisionId,
          claim.id,
          position,
          claim.text,
          claim.loadBearing ? 1 : 0,
          claim.fulfillment,
          row.workspaceRevision,
          claim.fulfillment ? row.workspaceRevision : null,
        );
      }
      return true;
    }
    case "relation": {
      const { row } = op;
      const projected = relationProjectionRowFromColumns(row.entity, row.sourcePath, row.freshness);
      const guard = sqliteGuardWhere("relation_edge", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO relation_edge(relation_id, source_ref, target_ref, relation_type, state, target_observed_version, owner_ref, workspace_revision, updated_at, row_json, freshness, current_target_version) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(relation_id) DO UPDATE SET " +
          "source_ref=excluded.source_ref, target_ref=excluded.target_ref, relation_type=excluded.relation_type, state=excluded.state, " +
          "target_observed_version=excluded.target_observed_version, owner_ref=excluded.owner_ref, workspace_revision=excluded.workspace_revision, " +
          `updated_at=excluded.updated_at, row_json=excluded.row_json, freshness=excluded.freshness, current_target_version=excluded.current_target_version${guard.clause}`,
        projected.relationId,
        projected.sourceRef,
        projected.targetRef,
        projected.relationType,
        projected.state,
        projected.targetObservedVersion,
        projected.ownerRef,
        projected.workspaceRevision,
        row.entity.updatedAt,
        canonicalJson(projected),
        projected.freshness,
        projected.currentTargetVersion,
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "entity_projection": {
      const { row } = op;
      const guard = sqliteGuardWhere("entity_projection", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO entity_projection(entity_kind, entity_id, task_id, workspace_revision, freshness, current_version, value_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(entity_kind, task_id, entity_id) DO UPDATE SET " +
          `workspace_revision=excluded.workspace_revision, freshness=excluded.freshness, current_version=excluded.current_version, value_json=excluded.value_json${guard.clause}`,
        row.kind,
        row.id,
        row.ownerId ?? "",
        row.workspaceRevision,
        row.freshness,
        row.currentVersion,
        canonicalJson(row.value),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "agent_declaration":
    case "squad_declaration":
      // SQLite stores agents/squads inside `entity_projection` (handled by `entity_projection` op).
      return true;
    case "runtime_installation":
      runSql(
        db,
        "INSERT INTO runtime_installation(installation_id, workspace_revision, value_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(installation_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.installationId,
        op.workspaceRevision,
        canonicalJson(op.row),
      );
      return true;
    case "runtime_session":
      runSql(
        db,
        "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json, execution_node_id) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(runtime_session_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json, " +
          "execution_node_id=CASE WHEN excluded.execution_node_id <> '' THEN excluded.execution_node_id ELSE runtime_session.execution_node_id END",
        op.row.session.runtimeSessionId,
        op.row.workspaceRevision,
        canonicalJson(op.row.session),
        op.row.executionNodeId,
      );
      recordRuntimeSessionExecutionNode(db, op.row.session.runtimeSessionId, op.row.executionNodeId);
      refreshRuntimeSessionAssociations(db, op.row.session);
      return true;
    case "runtime_dispatch_key":
      // SQLite indexes dispatch keys directly on `event_index`.
      return true;
    case "squad_run": {
      if (!op.row.squadRunId || !Number.isSafeInteger(op.row.revision) || op.row.revision < 0) {
        throw new Error("squad run projection row is invalid");
      }
      const changes = runSql(
        db,
        "INSERT INTO squad_run_projection(squad_run_id, revision, state_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(squad_run_id) DO UPDATE SET revision=excluded.revision, state_json=excluded.state_json " +
          "WHERE excluded.revision > squad_run_projection.revision",
        op.row.squadRunId,
        op.row.revision,
        canonicalJson(op.row.state),
      );
      return Number(changes) > 0;
    }
    case "dispatch_lifecycle_group": {
      const current = currentDispatchAttempt(op.row.group);
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_group(attempt_group_id, phase, current_instance_id, current_execution_id, current_task_id, revision, group_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(attempt_group_id) DO UPDATE SET phase = excluded.phase, " +
          "current_instance_id = excluded.current_instance_id, current_execution_id = excluded.current_execution_id, " +
          "current_task_id = excluded.current_task_id, revision = excluded.revision, group_json = excluded.group_json",
        op.row.group.attemptGroupId,
        op.row.group.phase,
        current.instanceId,
        current.task?.executionId ?? null,
        current.task?.taskId ?? null,
        op.row.group.revision,
        JSON.stringify(op.row.group),
      );
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_attempt(runtime_session_id, dispatch_id, attempt_group_id) VALUES (?, ?, ?) ON CONFLICT(runtime_session_id) DO NOTHING",
        current.runtimeSessionId,
        current.dispatchId,
        op.row.group.attemptGroupId,
      );
      return true;
    }
    case "dispatch_lifecycle_task_lease":
      runSql(
        db,
        "INSERT INTO dispatch_lifecycle_task_lease(task_id, execution_id, version) VALUES (?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET execution_id = excluded.execution_id, version = excluded.version",
        op.row.taskId,
        op.row.lease.executionId,
        op.row.lease.version,
      );
      return true;
    case "inbox_item": {
      const item = op.row.item;
      runSql(
        db,
        "INSERT INTO inbox_item(inbox_id, item_id, dedupe_key, consumer_kind, status, enqueued_revision, revision, item_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(inbox_id, item_id) DO UPDATE SET " +
          "status = excluded.status, revision = excluded.revision, item_json = excluded.item_json",
        item.inboxId,
        item.itemId,
        item.dedupeKey,
        item.consumerKind,
        item.status,
        item.enqueuedRevision,
        item.revision,
        JSON.stringify(item),
      );
      return true;
    }
    case "peer_request": {
      const r = op.row.request;
      runSql(
        db,
        "INSERT INTO peer_request(request_id, from_person_id, to_person_id, kind, state, work_id, lane, opened_revision, revision, request_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET " +
          "state = excluded.state, revision = excluded.revision, request_json = excluded.request_json",
        r.requestId,
        r.from.personId,
        r.to.personId,
        r.kind,
        r.state,
        r.to.workId ?? null,
        r.to.lane ?? null,
        op.row.openedRevision,
        op.row.workspaceRevision,
        JSON.stringify(r),
      );
      return true;
    }
    case "kb_document": {
      const rec = op.row.record;
      runSql(
        db,
        "INSERT INTO kb_document(doc_id, status, domain, revision, workspace_revision, updated_at, tags_json, readers_json, view_text, record_json) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET " +
          "status = excluded.status, domain = excluded.domain, revision = excluded.revision, workspace_revision = excluded.workspace_revision, " +
          "updated_at = excluded.updated_at, tags_json = excluded.tags_json, readers_json = excluded.readers_json, " +
          "view_text = excluded.view_text, record_json = excluded.record_json",
        rec.docId,
        rec.manifest.status,
        rec.manifest.domain,
        rec.revision,
        rec.workspaceRevision,
        rec.updatedAt,
        JSON.stringify(rec.manifest.tags),
        JSON.stringify(rec.manifest.allowedReaders ?? []),
        op.row.viewMarkdown,
        JSON.stringify(rec),
      );
      const row = prepareQuery(db, "SELECT rowid FROM kb_document WHERE doc_id = ?").get(rec.docId) as
        | { readonly rowid: number }
        | undefined;
      if (row) {
        prepareQuery(db, "DELETE FROM kb_fts WHERE rowid = ?").run(row.rowid);
        prepareQuery(
          db,
          "INSERT INTO kb_fts(rowid, doc_id, title, aliases, summary, body) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          row.rowid,
          rec.docId,
          prepareKbSearchText(rec.manifest.title),
          prepareKbSearchText(rec.manifest.aliases.join(" ")),
          prepareKbSearchText(rec.manifest.summary),
          prepareKbSearchText(op.row.viewMarkdown),
        );
      }
      return true;
    }
    case "artifact_entity_state":
      runSql(
        db,
        "INSERT OR REPLACE INTO artifact_entity_state(entity_kind, entity_id, state_json) VALUES (?, ?, ?)",
        op.row.entityKind,
        op.row.entityId,
        canonicalJson(op.row.state),
      );
      return true;
    case "pinned_entity":
      runSql(
        db,
        op.row.ignoreExisting
          ? "INSERT OR IGNORE INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?)"
          : "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
        op.row.entityRef,
        op.row.pinnedAt,
        op.row.pinnedBy,
      );
      return true;
    case "document":
      runSql(
        db,
        op.row.isInsertOnly
          ? "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)"
          : "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.path,
        op.row.workspaceRevision,
        serializeProjectedDocument(op.row.metadata),
      );
      recordDocumentUpsert(db, op.row.path, op.row.metadata);
      return true;
    case "document_history":
      runSql(
        db,
        "INSERT INTO document_history(path, workspace_revision, value_json) VALUES (?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET workspace_revision=excluded.workspace_revision, value_json=excluded.value_json",
        op.row.path,
        op.row.workspaceRevision,
        serializeProjectedDocument(op.row.metadata),
      );
      recordDocumentHistoryUpsert(db, op.row.path, op.row.metadata);
      return true;
    case "preset_snapshot": {
      const ok = upsertPresetSnapshot(db, op.row.digest, op.row.workspaceRevision, canonicalJson(op.row.value));
      if (!ok && op.row.failOnNormalizedConflict) {
        throw new Error(`preset snapshot digest ${op.row.digest} names different bytes`);
      }
      return ok;
    }
    case "archived_entity": {
      const guard = sqliteGuardWhere("archived_entity", "workspace_revision", op.guard);
      const changes = runSql(
        db,
        "INSERT INTO archived_entity(entity_kind, entity_id, workspace_revision, row_json) VALUES (?, ?, ?, ?) " +
          `ON CONFLICT(entity_kind, entity_id) DO UPDATE SET workspace_revision=excluded.workspace_revision, row_json=excluded.row_json${guard.clause}`,
        op.row.entityKind,
        op.row.entityId,
        op.workspaceRevision,
        canonicalJson(op.row.payload),
        ...guard.extraParams,
      );
      return Number(changes) > 0;
    }
    case "lease_cas":
      if (op.row.twoPhaseReserve) {
        runSql(
          db,
          "INSERT INTO lease_cas(task_id, lease_json) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET lease_json=excluded.lease_json",
          op.row.taskId,
          canonicalJson({ ...op.row.lease, phase: "reserving" }),
        );
        runSql(db, "UPDATE lease_cas SET lease_json = ? WHERE task_id = ?", canonicalJson(op.row.lease), op.row.taskId);
      } else {
        runSql(
          db,
          "INSERT INTO lease_cas(task_id, lease_json) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET lease_json=excluded.lease_json",
          op.row.taskId,
          canonicalJson(op.row.lease),
        );
      }
      return true;
  }
}

function applySqliteAppendChild(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "AppendChildRow" }>,
): boolean {
  switch (op.table) {
    case "edge":
      runSql(
        db,
        "INSERT INTO edge(task_id, edge_id, iteration, workspace_revision, value_json) VALUES (?, ?, ?, ?, ?)",
        op.row.taskId,
        op.row.edgeId,
        op.row.iteration,
        op.row.workspaceRevision,
        canonicalJson(op.row.value),
      );
      return true;
    case "lease_interval":
      runSql(
        db,
        "INSERT INTO lease_interval(task_id, execution_id, acquired_revision, released_revision, holder_json, previous_holder_json, lease_expires_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        op.row.taskId,
        op.row.executionId,
        op.row.acquiredRevision,
        op.row.releasedRevision,
        canonicalJson(op.row.holder),
        op.row.previousHolder === null ? null : canonicalJson(op.row.previousHolder),
        op.row.leaseExpiresAt,
        op.row.reason,
      );
      return true;
    case "decision_judgment_consent":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_judgment_consent VALUES (?, ?, ?, ?)",
        op.row.consentId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_amendment":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_amendment VALUES (?, ?, ?, ?)",
        op.row.amendmentId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_content_pin":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_content_pin VALUES (?, ?, ?, ?)",
        op.row.pinId,
        op.row.decisionId,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
    case "decision_review_event":
      runSql(
        db,
        "INSERT OR IGNORE INTO decision_review_event VALUES (?, ?, ?, ?, ?)",
        op.row.eventId,
        op.row.decisionId,
        op.row.kind,
        op.row.workspaceRevision,
        JSON.stringify(op.row.value),
      );
      return true;
  }
}

function applySqlitePatch(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "PatchRowFields" }>,
): boolean {
  switch (op.table) {
    case "task_snapshot_pin": {
      const guardClause =
        op.guard.mode === "exact"
          ? " AND workspace_revision = ?"
          : op.guard.mode === "gt"
            ? " AND workspace_revision < ?"
            : op.guard.mode === "gte"
              ? " AND workspace_revision <= ?"
              : "";
      const extra = op.guard.mode === "unconditional" ? [] : [op.guard.expectedRevision];
      const changes = runSql(
        db,
        `UPDATE task_snapshot SET snapshot_json=json_set(snapshot_json, '$.task.pinned', json(?)) WHERE task_id=?${guardClause}`,
        op.patch.pinned ? "true" : "false",
        op.patch.taskId,
        ...extra,
      );
      return Number(changes) > 0;
    }
    case "agent_retired": {
      const retirement = {
        retiredAt: op.patch.retiredAt,
        reason: op.patch.reason,
        ...(op.patch.successor === undefined ? {} : { successor: op.patch.successor }),
      };
      const changes = runSql(
        db,
        "UPDATE entity_projection SET workspace_revision = ?, value_json = json_set(value_json, '$.lifecycleState', 'retired', '$.retirement', json(?)) WHERE entity_kind = 'agent' AND entity_id = ? AND task_id = '' AND workspace_revision <= ?",
        op.workspaceRevision,
        JSON.stringify(retirement),
        op.patch.entityId,
        op.workspaceRevision,
      );
      return Number(changes) > 0;
    }
    case "entity_orphaned": {
      const changes = runSql(
        db,
        "UPDATE entity_projection SET workspace_revision = ?, freshness = 'orphaned', current_version = NULL WHERE entity_kind = ? AND entity_id = ? AND task_id = '' AND workspace_revision <= ?",
        op.workspaceRevision,
        op.patch.entityKind,
        op.patch.entityId,
        op.workspaceRevision,
      );
      return Number(changes) > 0;
    }
    case "lease_interval_renew":
      runSql(
        db,
        "UPDATE lease_interval SET lease_expires_at = ? WHERE task_id = ? AND execution_id = ? AND released_revision IS NULL",
        op.patch.leaseExpiresAt,
        op.patch.taskId,
        op.patch.executionId,
      );
      return true;
    case "lease_interval_release":
      runSql(
        db,
        "UPDATE lease_interval SET released_revision = ? WHERE task_id = ? AND execution_id = ? AND released_revision IS NULL",
        op.patch.releasedRevision,
        op.patch.taskId,
        op.patch.executionId,
      );
      return true;
    case "lease_interval_deactivate_task":
      runSql(db, "UPDATE lease_interval SET task_active = 0 WHERE task_id = ? AND task_active = 1", op.patch.taskId);
      return true;
    case "relation_source_observed_version":
      // SQLite does not persist sourceObservedVersion on relation_edge (PG-only optimization column).
      return true;
  }
}

function applySqliteIncrementCounter(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "IncrementCounters" }>,
): boolean {
  const sql =
    op.table === "kb_document_cursor"
      ? `INSERT INTO ${op.table}(singleton, revision, model_version) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET revision = max(revision, excluded.revision), model_version = excluded.model_version`
      : `INSERT INTO ${op.table}(singleton, revision, model_version) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET revision = max(revision, excluded.revision)`;
  runSql(db, sql, op.revision, op.modelVersion);
  return true;
}

function applySqliteDelete(db: DatabaseSync, op: Extract<ProjectionDeltaOp, { readonly op: "DeleteByKey" }>): boolean {
  switch (op.table) {
    case "pinned_entity":
      runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", op.key);
      return true;
    case "entity_projection": {
      const parts = op.key.split(":");
      const kind = op.entityKind ?? parts[0]!;
      const ownerId = op.ownerId ?? parts[1] ?? "";
      const entityId = parts.length >= 3 ? parts.slice(2).join(":") : op.key;
      runSql(
        db,
        "DELETE FROM entity_projection WHERE entity_kind = ? AND entity_id = ? AND task_id = ?",
        kind,
        entityId,
        ownerId,
      );
      return true;
    }
    case "agent_declaration":
    case "squad_declaration":
      return true;
    case "document":
      runSql(db, "DELETE FROM document WHERE path = ?", op.key);
      recordDocumentDelete(db, op.key);
      return true;
    case "document_history":
      runSql(db, "DELETE FROM document_history WHERE path = ?", op.key);
      recordDocumentHistoryDelete(db, op.key);
      return true;
    case "dispatch_lifecycle_task_lease":
      runSql(db, "DELETE FROM dispatch_lifecycle_task_lease WHERE task_id = ?", op.key);
      return true;
  }
}

function applySqliteRefreshIndex(
  db: DatabaseSync,
  op: Extract<ProjectionDeltaOp, { readonly op: "RefreshDerivedIndex" }>,
  ctx?: SqliteDeltaDriverContext,
): boolean {
  if (op.index === "decision_fts") {
    const p = op.payload as { readonly path: string; readonly body?: string } | undefined;
    if (p) refreshDecisionDocumentSearch(db, p, ctx?.readDecisionBlob ?? ctx?.readBlob);
    return true;
  }
  if (op.index === "fact_fts") {
    const p = op.payload as
      | { readonly factId: string; readonly statement: string; readonly evidenceSource: string }
      | undefined;
    if (p) {
      runSql(
        db,
        "INSERT INTO fact_fts(fact_id, statement, evidence_source) VALUES (?, ?, ?)",
        p.factId,
        p.statement,
        p.evidenceSource,
      );
    }
    return true;
  }
  if (op.index === "task_relation") {
    if (!projectionTables(db).has("task_relation")) return true;
    const p = op.payload as
      | {
          readonly taskId: string;
          readonly task: Parameters<typeof refreshTaskRelationProjection>[2];
          readonly occurredAt: string;
          readonly packagePath?: string | null;
        }
      | undefined;
    if (p) {
      refreshTaskRelationProjection(
        db,
        p.taskId,
        p.task,
        op.workspaceRevision,
        p.occurredAt,
        p.packagePath ?? undefined,
      );
    }
    return true;
  }
  return true;
}
