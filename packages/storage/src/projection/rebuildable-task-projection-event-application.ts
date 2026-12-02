import { requiresEventShapeReplay } from "./event-shape-replay.ts";
import { DECISION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { storageReplayPolicy } from "@harness-anything/kernel/internal/domain/storage-replay-policy.ts";
import { projectArtifactEntityState } from "./artifact-entity-state-projection.ts";
import { readyDeferredEvents } from "./projection-deferred-events.ts";
import { projectEventSummary } from "./event-summary-projection.ts";
import { projectSquadRunEvent } from "./rebuildable-task-projection-squad-runs.ts";
import { projectDispatchLifecycleEvent } from "./dispatch-lifecycle-projection.ts";
import { projectInboxEvent } from "./inbox-projection.ts";
import { projectPeerRequestEvent } from "./inbox-projection.ts";
import { isPeerRequestEvent } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { projectKbDocumentEvent } from "./kb-document-projection.ts";
import { isKbDocumentEvent } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { upsertPresetSnapshot } from "./rebuildable-task-projection-preset-snapshots.ts";
import {
  normalizeHistoricalEvent,
  normalizeHistoricalPresetSnapshot,
  normalizeHistoricalScheduleValue,
  hasRetiredCloseoutOverride,
  withoutRetiredCloseoutOverrides,
} from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { DatabaseSync } from "node:sqlite";
import { refreshRelationCycleAudit } from "./relation-cycle-audit-projection.ts";
import { parse as parseYaml } from "yaml";
import { canonicalizeWriteValue, isRecord } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import {
  emptyTaskLifecycleSnapshot,
  reduceTaskEvent,
  type TaskEventV1,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  docByteLength,
  isDecisionEvent,
  isDocEvent,
  isFactEvent,
  isMigrationImportEvent,
  isRelationEvent,
  isTaskEvent,
  normalizePersistedCanonicalEvent,
  normalizePersistedEventValue,
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
  type DocumentState,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  canonicalEventSchemas,
  isUnknownForwardCanonicalEventType,
  serializeCanonicalEventUnchecked,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { isDossierSynthesisEvent } from "@harness-anything/kernel/internal/domain/dossier-synthesis-event.ts";
import { isEntityDocumentEvent } from "@harness-anything/kernel/internal/domain/entity-document-event.ts";
import { isEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { isLedgerLayoutMigrationEvent } from "@harness-anything/kernel/internal/domain/ledger-layout-migration-event.ts";
import { isEventShapeMigrationEvent } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";
import { currentTaskForWrite } from "@harness-anything/kernel/internal/domain/task.ts";
import { supersededTaskState } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import {
  isAgentRuntimeEvent,
  reduceRuntimeInstallation,
  reduceRuntimeSession,
  runtimeExecutionLinkForEvent,
  runtimeSessionId,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  contractForDeclarationEvent,
  isEntityDeclarationEvent,
  isEntityEvent,
  ownedContentForDeclarationEvent,
} from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { entityOwnedDocumentClaims } from "@harness-anything/kernel/internal/domain/entity-owned-content.ts";
import {
  canonicalDocumentRetirements,
  contentClaims,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { interpretReplayDeclaration } from "./entity-declaration-replay.ts";
import {
  isTaskBootstrapEvent,
  taskBootstrapPackagePath,
} from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { isTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import { isPresetSnapshotUpgradeEvent } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { isScheduleEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { isSettingsEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import { isValidCloseoutOverrides } from "@harness-anything/kernel/internal/domain/settings-closeout.ts";
import { isVerticalDeclarationEvent } from "@harness-anything/kernel/internal/domain/vertical-declaration.ts";
import { isRetiredPeopleEvent } from "@harness-anything/kernel/internal/domain/people-event.ts";
import { isRetiredCiRunObservationEvent } from "@harness-anything/kernel/internal/domain/ci-run-observation-retired-event.ts";
import {
  projectScheduleHistory,
  scheduleDefinition,
  validateScheduleDefinitionV1,
  type ScheduleV1,
} from "@harness-anything/kernel/internal/domain/schedule.ts";
import { lifecycleDocumentPaths } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { slugifyTaskTitle } from "@harness-anything/kernel/internal/layout/index.ts";
import { refreshDecisionDocumentSearch } from "./decision-event-projection.ts";
import { refreshDecisionListReviews } from "./decision-projection-reducer.ts";
import { refreshTaskRelationProjection } from "./task-query-projection.ts";
import type {
  EventContentPrefetch,
  EventStreamPort,
} from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import type { ProjectionApplyReceipt } from "@harness-anything/kernel";
import {
  projectDecision,
  projectEntityDocumentRematerialization,
  projectFact,
  projectMigration,
  projectProgress,
  projectRelationDocuments,
  settleTerminalMaterializationForEvent,
} from "./rebuildable-task-projection-write-model.ts";
import {
  deleteEntityProjectionRow,
  markEntityProjectionMissing,
  markEntityProjectionUninterpretable,
  projectEmbeddedCanonicalEntities,
  projectInterpretedEntityValue,
  projectRuntimeSessionCanonicalEntity,
} from "./rebuildable-task-projection-entities.ts";
import {
  readRuntimeInstallation,
  readRuntimeSession,
  readSnapshotForTaskEventReduction,
  refreshRuntimeSessionAssociations,
  replayClaim,
  replayRelease,
  replayRenew,
  replayStewardshipTransfer,
} from "./rebuildable-task-projection-runtime.ts";
import {
  canonicalJson,
  decisionDocumentPattern,
  prepareQuery,
  queryRows,
  runSql,
  serializeProjectedDocument,
  transaction,
  watermark,
  type ProjectedDocumentMetadata,
} from "./rebuildable-task-projection-sql.ts";
import { applyEmbeddedRelationProjectionEvents, applyRelationProjectionEvent } from "./relation-entity-projection.ts";
import { refreshDirtyRelationFreshness } from "./relation-freshness-maintenance.ts";
import { batchContentReaderFor } from "../store/content-objects.ts";
import {
  bulkRebuildContext,
  insertEventIndexRow,
  readDocumentBaseMetadata,
  recordDocumentDelete,
  recordDocumentHistoryDelete,
  recordDocumentUpsert,
  recordRuntimeSessionExecutionNode,
} from "./bulk-rebuild-state.ts";
export type { ProjectionPage, TaskProjectionListQuery, TaskRelationQuery } from "./task-query-projection.ts";
export type { TaskProjection } from "@harness-anything/kernel";

const UPSERT_DOCUMENT_SQL = [
  "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)",
  "ON CONFLICT(path) DO UPDATE SET workspace_revision=excluded.workspace_revision,",
  "value_json=excluded.value_json",
].join(" ");
function blobByteLength(
  sha256: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
): number | null {
  return readBlobSize ? readBlobSize(sha256) : (readBlob(sha256)?.byteLength ?? null);
}

function upsertDocument(db: DatabaseSync, document: ProjectedDocumentMetadata): void {
  runSql(db, UPSERT_DOCUMENT_SQL, document.path, document.workspaceRevision, serializeProjectedDocument(document));
  recordDocumentUpsert(db, document.path, document);
}
const UPSERT_RUNTIME_INSTALLATION_SQL = [
  "INSERT INTO runtime_installation(installation_id, workspace_revision, value_json) VALUES (?, ?, ?)",
  "ON CONFLICT(installation_id) DO UPDATE SET workspace_revision=excluded.workspace_revision,",
  "value_json=excluded.value_json",
].join(" ");
const UPSERT_RUNTIME_SESSION_SQL = [
  "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json, execution_node_id) VALUES (?, ?, ?, ?)",
  "ON CONFLICT(runtime_session_id) DO UPDATE SET workspace_revision=excluded.workspace_revision,",
  "value_json=excluded.value_json,",
  "execution_node_id=CASE WHEN excluded.execution_node_id <> '' THEN excluded.execution_node_id",
  "ELSE runtime_session.execution_node_id END",
].join(" ");
/** Session ownership comes from the launch event's canonical source; later events keep it. */
function runtimeSessionExecutionNodeId(event: PersistedCanonicalEventV1): string {
  if (event.type !== "runtime_session_started") return "";
  return typeof event.source === "object" && event.source.kind === "node" ? event.source.nodeId : "";
}
const UPSERT_TASK_SNAPSHOT_SQL = [
  "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at)",
  "VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET",
  "workspace_revision=excluded.workspace_revision, snapshot_json=excluded.snapshot_json,",
  "status=excluded.status, updated_at=excluded.updated_at",
].join(" ");
function syncLeaseTaskActive(db: DatabaseSync, taskId: string, status: string | null | undefined): void {
  if (status === "active") return;
  runSql(db, "UPDATE lease_interval SET task_active = 0 WHERE task_id = ? AND task_active = 1", taskId);
}
const INSERT_TASK_SNAPSHOT_SQL = [
  "INSERT INTO task_snapshot(task_id, workspace_revision, snapshot_json, status, updated_at)",
  "VALUES (?, ?, ?, ?, ?)",
].join(" ");

// Canonical-event dispatcher for non-task domains and task-event handoff. Relation freshness
// changed by this event is recomputed before the event's cut becomes visible.
export function applyEvent(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): void {
  const precomputedDecisionProse = new Map<string, string>();
  applyEventProjection(db, event, eventJson, readBlob, readBlobSize, readDecisionBlob, precomputedDecisionProse);
  settleTerminalMaterializationForEvent(db, event);
  refreshDecisionListReviews(db, event, readDecisionBlob ?? readBlob, precomputedDecisionProse);
  if (bulkRebuildContext(db) === undefined) refreshDirtyRelationFreshness(db);
}

function applyEventProjection(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
  precomputedDecisionProse?: Map<string, string>,
): void {
  const sourceDispatchKey =
    isAgentRuntimeEvent(event) && event.type === "runtime_dispatch_requested" ? event.payload.dispatchKey : undefined;
  event = normalizeHistoricalEvent(event);
  if (isRetiredCiRunObservationEvent(event)) return;
  projectEventSummary(db, event);
  // Preserve future schemas and event types in the generic index while leaving
  // specialized projections at the last shape this edge understands.
  if (
    !canonicalEventSchemas.some((candidate) => candidate.schema === event.schema) ||
    isUnknownForwardCanonicalEventType(event)
  ) {
    insertEventIndexRow(
      db,
      event.opId,
      event.workspaceRevision,
      typeof (event as { readonly taskId?: unknown }).taskId === "string"
        ? (event as { readonly taskId: string }).taskId
        : null,
      eventJson,
      event,
    );
    return;
  }
  projectDispatchLifecycleEvent(db, event);
  projectInboxEvent(db, event);
  projectPeerRequestEvent(db, event);
  projectKbDocumentEvent(db, event, readBlob);
  projectArtifactEntityState(db, event);
  if (isPeerRequestEvent(event) || isKbDocumentEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    return;
  }
  if (isEntityPinEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    if (!event.actor.principal.personId) return;
    if (event.type === "entity_pinned")
      runSql(
        db,
        "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
        event.payload.entityRef,
        event.occurredAt,
        event.actor.principal.personId,
      );
    else runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", event.payload.entityRef);
    const taskId = event.payload.entityRef.match(/^task\/(.+)$/u)?.[1];
    if (taskId)
      runSql(
        db,
        "UPDATE task_snapshot SET snapshot_json=json_set(snapshot_json, '$.task.pinned', json(?)) WHERE task_id=?",
        event.type === "entity_pinned" ? "true" : "false",
        taskId,
      );
    return;
  }
  if (isLedgerLayoutMigrationEvent(event) || isEventShapeMigrationEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    return;
  }
  if (isMigrationImportEvent(event)) {
    projectMigration(db, event, eventJson, readBlob, readBlobSize);
    runSql(
      db,
      "INSERT OR IGNORE INTO pinned_entities(entity_ref, pinned_at, pinned_by) " +
        "SELECT 'task/' || task_id, ?, ? FROM task_snapshot WHERE pinned = 1",
      event.occurredAt,
      event.actor.principal.personId,
    );
    return;
  }
  if (isEntityDocumentEvent(event) || isDossierSynthesisEvent(event)) {
    projectEntityDocumentRematerialization(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  if (isRelationEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    applyRelationProjectionEvent(db, event);
    projectRelationDocuments(db, event, readBlob, readBlobSize);
    return;
  }
  if (isEntityEvent(event)) {
    for (const retirement of canonicalDocumentRetirements(event)) {
      runSql(db, "DELETE FROM document WHERE path = ?", retirement.path);
      recordDocumentDelete(db, retirement.path);
    }
    if (!isEntityDeclarationEvent(event)) {
      insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
      if (event.type === "entity_deleted") {
        deleteEntityProjectionRow(db, event.payload.entityKind, event.payload.entityId);
      } else if (event.type === "agent_retired") {
        runSql(
          db,
          "UPDATE entity_projection SET workspace_revision = ?, value_json = json_set(value_json, '$.lifecycleState', 'retired', '$.retirement', json(?)) WHERE entity_kind = 'agent' AND entity_id = ? AND task_id = '' AND workspace_revision <= ?",
          event.workspaceRevision,
          JSON.stringify({
            retiredAt: event.payload.retiredAt,
            reason: event.payload.reason,
            ...(event.payload.successor === undefined ? {} : { successor: event.payload.successor }),
          }),
          event.payload.entityId,
          event.workspaceRevision,
        );
      } else markEntityProjectionMissing(db, event.payload.entityKind, event.payload.entityId, event.workspaceRevision);
      return;
    }
    if (event.type === "entity_reference_declared") {
      const interpreted = interpretReplayDeclaration(
        () => contractForDeclarationEvent(event),
        event.payload.descriptor,
        event.payload.entityId,
      );
      if (interpreted === null) {
        markUninterpretableEntityDeclaration(
          db,
          event,
          eventJson,
          String(event.payload.entityKind),
          event.payload.entityId,
          event.payload.descriptor,
        );
        return;
      }
      const { contract, entity } = interpreted;
      if (entity.id !== event.payload.entityId) throw new Error("entity reference identity mismatch");
      insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
      projectInterpretedEntityValue(
        db,
        contract,
        entity,
        event.workspaceRevision,
        "event:" + event.opId,
        "current",
        "reference:" + (event.payload.declaredContentVersion ?? "unobserved"),
      );
      return;
    }
    const claim = event.payload.declarationDocumentClaim,
      bytes = readBlob(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size)
      throw new Error(`entity declaration blob ${claim.sha256} is unavailable`);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`entity declaration blob ${claim.sha256} is not UTF-8`);
    }
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      throw new Error(`entity declaration blob ${claim.sha256} is not JSON`);
    }
    for (const owned of entityOwnedDocumentClaims(ownedContentForDeclarationEvent(event))) {
      if (owned.path === claim.path) continue;
      const needsSearchBody =
        owned.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(owned.path);
      let ownedBody: string | undefined;
      if (needsSearchBody) {
        const content = readBlob(owned.sha256);
        if (!content || content.byteLength !== owned.size)
          throw new Error(`entity owned document blob ${owned.sha256} is unavailable`);
        ownedBody = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } else {
        const size = blobByteLength(owned.sha256, readBlob, readBlobSize);
        if (size !== owned.size) throw new Error(`entity owned document blob ${owned.sha256} is unavailable`);
      }
      const document: ProjectedDocumentMetadata = {
        path: owned.path as DocumentState["path"],
        blobSha256: owned.sha256,
        size: docByteLength(owned.size),
        mediaType: owned.mediaType,
        policyId: owned.policyId,
        workspaceRevision: event.workspaceRevision,
      };
      upsertDocument(db, document);
      if (needsSearchBody) refreshDecisionDocumentSearch(db, { path: owned.path, body: ownedBody });
    }
    const document: ProjectedDocumentMetadata = {
      path: claim.path as DocumentState["path"],
      blobSha256: claim.sha256,
      size: docByteLength(claim.size),
      mediaType: claim.mediaType,
      policyId: claim.policyId,
      workspaceRevision: event.workspaceRevision,
    };
    const interpreted = interpretReplayDeclaration(
      () => contractForDeclarationEvent(event),
      value,
      event.payload.entityId,
    );
    if (interpreted === null) {
      markUninterpretableEntityDeclaration(
        db,
        event,
        eventJson,
        String(event.payload.entityKind),
        event.payload.entityId,
        value,
      );
      upsertDocument(db, document);
      return;
    }
    const { contract, entity } = interpreted;
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    upsertDocument(db, document);
    projectInterpretedEntityValue(
      db,
      contract,
      entity,
      event.workspaceRevision,
      `event:${event.opId}`,
      "current",
      event.type === "entity_content_observed" || event.type === "entity_updated"
        ? event.payload.observedContentVersion
        : event.workspaceRevision,
    );
    return;
  }
  if (isScheduleEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    if ("declarationDocumentClaim" in event.payload) {
      const claim = event.payload.declarationDocumentClaim,
        bytes = readBlob(claim.sha256);
      if (!bytes || bytes.byteLength !== claim.size)
        throw new Error(`schedule definition blob ${claim.sha256} is unavailable`);
      let body: string;
      try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`schedule definition blob ${claim.sha256} is not UTF-8`);
      }
      let value: unknown;
      try {
        value = normalizeHistoricalScheduleValue(JSON.parse(body));
      } catch {
        throw new Error(`schedule definition blob ${claim.sha256} is not JSON`);
      }
      value = projectScheduleHistory(value);
      const documentTarget = isRecord(value) && isRecord(value.spec) ? value.spec.target : null,
        documentDefinition = projectScheduleHistory(scheduleDefinition(value as ScheduleV1)),
        eventDefinition = projectScheduleHistory(scheduleDefinition(event.payload.schedule));
      // `spec.target.cwd` is a retired historical field owned by legacy generation conversion,
      // not a forward-compatible future field, so projection replay must still reject it.
      if (
        (isRecord(documentTarget) && Object.hasOwn(documentTarget, "cwd")) ||
        validateScheduleDefinitionV1(value, true).length > 0 ||
        !replayShapeMatches(eventDefinition, documentDefinition)
      )
        throw new Error(`schedule definition blob ${claim.sha256} does not match the event definition facet`);
      const document: DocumentState = {
        path: claim.path as DocumentState["path"],
        blobSha256: claim.sha256,
        body,
        size: docByteLength(claim.size),
        mediaType: claim.mediaType,
        policyId: claim.policyId,
        workspaceRevision: event.workspaceRevision,
      };
      upsertDocument(db, document);
    }
    if ("declarationDocumentRetirement" in event.payload) {
      runSql(db, "DELETE FROM document WHERE path = ?", event.payload.declarationDocumentRetirement.path);
      recordDocumentDelete(db, event.payload.declarationDocumentRetirement.path);
      deleteEntityProjectionRow(db, "schedule", event.entity.id);
      runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", `schedule/${event.entity.id}`);
      return;
    }
    projectEmbeddedCanonicalEntities(db, event);
    return;
  }
  if (isSettingsEvent(event)) {
    const claim = event.payload.harnessDocumentClaim,
      bytes = readBlob(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size)
      throw new Error(`settings harness.yaml blob ${claim.sha256} is unavailable`);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`settings harness.yaml blob ${claim.sha256} is not UTF-8`);
    }
    const document: DocumentState = {
      path: claim.path as DocumentState["path"],
      blobSha256: claim.sha256,
      body,
      size: docByteLength(claim.size),
      mediaType: claim.mediaType,
      policyId: claim.policyId,
      workspaceRevision: event.workspaceRevision,
    };
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    upsertDocument(db, document);
    projectEmbeddedCanonicalEntities(db, event);
    return;
  }
  if (isVerticalDeclarationEvent(event)) {
    const claim = event.payload.declarationDocumentClaim,
      bytes = readBlob(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size)
      throw new Error(`vertical declaration blob ${claim.sha256} is unavailable`);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const document: DocumentState = {
      path: claim.path as DocumentState["path"],
      blobSha256: claim.sha256,
      body,
      size: docByteLength(claim.size),
      mediaType: claim.mediaType,
      policyId: claim.policyId,
      workspaceRevision: event.workspaceRevision,
    };
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    upsertDocument(db, document);
    return;
  }
  if (isRetiredPeopleEvent(event)) {
    const claim = event.payload.peopleDocumentClaim,
      bytes = readBlob(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size)
      throw new Error(`retired People blob ${claim.sha256} is unavailable`);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      snapshot = parseYaml(body) as unknown;
    if (!isRecord(snapshot)) throw new Error("retired People blob is not an audit snapshot");
    const completeSnapshot = (value: Readonly<Record<string, unknown>>) =>
      normalizePersistedEventValue({
        ...value,
        bindings: value.bindings ?? [],
        delegatedExecutionTokens: value.delegatedExecutionTokens ?? [],
      });
    if (canonicalJson(completeSnapshot(snapshot)) !== canonicalJson(completeSnapshot(event.payload.roster)))
      throw new Error(`retired People blob ${claim.sha256} does not match the event roster snapshot`);
    // The canonical document remains part of the replica cut; replaying its bytes grants no Person authority.
    const document: DocumentState = {
      path: claim.path as DocumentState["path"],
      blobSha256: claim.sha256,
      body,
      size: docByteLength(claim.size),
      mediaType: claim.mediaType,
      policyId: claim.policyId,
      workspaceRevision: event.workspaceRevision,
    };
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    upsertDocument(db, document);
    return;
  }
  if (isFactEvent(event)) {
    projectFact(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  if (isDecisionEvent(event)) {
    projectDecision(db, event, eventJson, readBlob, readBlobSize, readDecisionBlob, precomputedDecisionProse);
    return;
  }
  if (isAgentRuntimeEvent(event)) {
    projectSquadRunEvent(db, event);
    const taskId = runtimeExecutionLinkForEvent(event)?.taskId ?? null;
    insertEventIndexRow(
      db,
      event.opId,
      event.workspaceRevision,
      taskId,
      event.type === "runtime_dispatch_requested" && event.payload.dispatchKey !== sourceDispatchKey
        ? canonicalJson(event)
        : eventJson,
      event,
    );
    const installation = reduceRuntimeInstallation(
      event.type === "runtime_installation_observed" ? readRuntimeInstallation(db, event.payload.installationId) : null,
      event,
    );
    if (installation !== null)
      runSql(
        db,
        UPSERT_RUNTIME_INSTALLATION_SQL,
        installation.installationId,
        event.workspaceRevision,
        canonicalJson(installation),
      );
    const sessionId = runtimeSessionId(event);
    if (sessionId !== null) {
      const session = reduceRuntimeSession(
        readRuntimeSession(db, sessionId),
        event,
        storageReplayPolicy.defaultValue.runtime,
      );
      if (session !== null) {
        const executionNodeId = runtimeSessionExecutionNodeId(event);
        runSql(
          db,
          UPSERT_RUNTIME_SESSION_SQL,
          session.runtimeSessionId,
          event.workspaceRevision,
          canonicalJson(session),
          executionNodeId,
        );
        recordRuntimeSessionExecutionNode(db, session.runtimeSessionId, executionNodeId);
        refreshRuntimeSessionAssociations(db, session);
        projectRuntimeSessionCanonicalEntity(db, session, event.workspaceRevision, `event:${event.opId}`);
      }
    }
    applyEmbeddedRelationProjectionEvents(db, event);
    return;
  }
  if (isDocEvent(event)) {
    insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
    for (const change of event.payload.changes) {
      const base = readDocumentBaseMetadata(db, change.path);
      if (change.candidate === null) {
        if (
          event.payload.retirementReason === undefined ||
          (base !== undefined && change.baseBlobSha256 !== base.blobSha256)
        )
          throw new Error(`document retirement mismatch for ${change.path}`);
        runSql(db, "DELETE FROM document WHERE path = ?", change.path);
        runSql(db, "DELETE FROM document_history WHERE path = ?", change.path);
        recordDocumentDelete(db, change.path);
        recordDocumentHistoryDelete(db, change.path);
        continue;
      }
      if (change.baseBlobSha256 !== (base?.blobSha256 ?? null)) {
        if (
          base !== undefined &&
          change.candidate.sha256 === base.blobSha256 &&
          change.candidate.size === base.size &&
          change.candidate.mediaType === base.mediaType &&
          change.policyId === base.policyId
        )
          continue;
        // The ledger admitted this create while its live projection still lacked an earlier write
        // to the same path. During replay, preserve accepted ledger order and let the create win.
        if (change.baseBlobSha256 !== null || base === undefined)
          throw new Error(`document base mismatch for ${change.path}`);
      }
      const needsSearchBody =
        change.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(change.path);
      let body: string | undefined;
      if (needsSearchBody) {
        const bytes = readBlob(change.candidate.sha256);
        if (!bytes || bytes.byteLength !== change.candidate.size)
          throw new Error(`document blob ${change.candidate.sha256} is unavailable`);
        try {
          body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new Error(`document blob ${change.candidate.sha256} is not UTF-8`);
        }
      } else {
        const size = blobByteLength(change.candidate.sha256, readBlob, readBlobSize);
        if (size !== change.candidate.size) throw new Error(`document blob ${change.candidate.sha256} is unavailable`);
      }
      const document: ProjectedDocumentMetadata = {
        path: change.path,
        blobSha256: change.candidate.sha256,
        size: change.candidate.size,
        mediaType: change.candidate.mediaType,
        policyId: change.policyId,
        workspaceRevision: event.workspaceRevision,
      };
      runSql(db, "DELETE FROM document_history WHERE path = ?", change.path);
      recordDocumentHistoryDelete(db, change.path);
      upsertDocument(db, document);
      if (needsSearchBody) refreshDecisionDocumentSearch(db, { path: change.path, body });
    }
    return;
  }
  if (isTaskProgressEvent(event)) {
    projectProgress(db, event, eventJson, readBlob, readBlobSize);
    return;
  }
  if (isPresetSnapshotUpgradeEvent(event)) {
    const current = readSnapshotForTaskEventReduction(db, event.taskId),
      snapshotBytes = readBlob(event.payload.presetSnapshotClaim.sha256),
      contractSize = blobByteLength(event.payload.taskContractClaim.sha256, readBlob, readBlobSize);
    if (
      !current.task ||
      current.task.presetSnapshotDigest !== event.payload.previousDigest ||
      !snapshotBytes ||
      snapshotBytes.byteLength !== event.payload.presetSnapshotClaim.size ||
      contractSize !== event.payload.taskContractClaim.size
    )
      throw new Error(`preset snapshot upgrade basis mismatch for ${event.taskId}`);
    const snapshot = normalizeHistoricalPresetSnapshot(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(snapshotBytes)),
      ) as {
        readonly identity: { readonly id: string };
        readonly profile: Record<string, unknown>;
        readonly digest: string;
      },
      changedPreset = current.task.metadata?.presetId !== snapshot.identity.id,
      // The task-bound closeout override set tracks the profile declaration on upgrade; a profile
      // that no longer declares one drops the field entirely rather than freezing a stale value.
      baseTask = { ...currentTaskForWrite(current.task) },
      // This event writes its task snapshot directly instead of going through reduceTaskEvent, so
      // preserve the one terminal supersede transition here too. Current data and the recorded
      // payload can disagree on status only; the lineage is the same.
      upgradedTask =
        current.task.supersededBy || event.payload.task.supersededBy
          ? supersededTaskState(
              event.payload.task,
              event.payload.task.supersededBy ?? current.task.supersededBy ?? null,
            )
          : event.payload.task,
      declaredCloseoutOverrides = (snapshot.profile as { readonly closeoutOverrides?: unknown }).closeoutOverrides,
      closeoutOverrides = withoutRetiredCloseoutOverrides(declaredCloseoutOverrides),
      archiveOnComplete = (snapshot.profile as { readonly archiveOnComplete?: unknown }).archiveOnComplete;
    if (closeoutOverrides !== undefined && !isValidCloseoutOverrides(closeoutOverrides))
      throw new Error(`preset snapshot upgrade declared invalid closeoutOverrides for ${event.taskId}`);
    if (closeoutOverrides === undefined) delete baseTask.closeoutOverrides;
    if (archiveOnComplete !== undefined && typeof archiveOnComplete !== "boolean")
      throw new Error(`preset snapshot upgrade declared invalid archiveOnComplete for ${event.taskId}`);
    if (archiveOnComplete === undefined) delete baseTask.archiveOnComplete;
    delete baseTask.presetSnapshotGap;
    const changed = {
        completionGateIds: snapshot.profile.completionGateIds,
        presetSnapshotDigest: snapshot.digest,
        ...(closeoutOverrides === undefined ? {} : { closeoutOverrides }),
        ...(archiveOnComplete === undefined ? {} : { archiveOnComplete }),
        ...(changedPreset && current.task.metadata
          ? {
              metadata: {
                ...currentTaskForWrite(current.task).metadata,
                presetId: snapshot.identity.id,
                profileId: snapshot.profile.id,
              },
              iteration: current.task.iteration + 1,
            }
          : {}),
      },
      currentShape = { ...baseTask, ...changed };
    if (!replayShapeMatches(currentShape, currentTaskForWrite(upgradedTask)))
      throw new Error(`preset snapshot upgrade changed immutable task fields for ${event.taskId}`);
    const contract = event.payload.taskContractClaim,
      document: ProjectedDocumentMetadata = {
        path: contract.path as DocumentState["path"],
        blobSha256: contract.sha256,
        size: contract.size as DocumentState["size"],
        mediaType: contract.mediaType,
        policyId: contract.policyId,
        workspaceRevision: event.workspaceRevision,
      };
    insertEventIndexRow(db, event.opId, event.workspaceRevision, event.taskId, eventJson, event);
    runSql(
      db,
      UPSERT_TASK_SNAPSHOT_SQL,
      event.taskId,
      event.workspaceRevision,
      canonicalJson({
        ...current,
        revision: event.workspaceRevision,
        task: currentTaskForWrite(upgradedTask),
      }),
      upgradedTask.status,
      event.occurredAt,
    );
    syncLeaseTaskActive(db, event.taskId, upgradedTask.status);
    refreshTaskRelationProjection(db, event.taskId, upgradedTask, event.workspaceRevision, event.occurredAt);
    upsertPresetSnapshot(
      db,
      event.payload.presetSnapshotClaim.digest,
      event.workspaceRevision,
      canonicalJson(snapshot),
    );
    upsertDocument(db, document);
    return;
  }
  if (isTaskBootstrapEvent(event)) {
    const snapshotBytes = readBlob(event.payload.presetSnapshotClaim.sha256);
    if (!snapshotBytes || snapshotBytes.byteLength !== event.payload.presetSnapshotClaim.size)
      throw new Error(`preset snapshot blob ${event.payload.presetSnapshotClaim.sha256} is unavailable`);
    const snapshotBody = new TextDecoder("utf-8", { fatal: true }).decode(snapshotBytes),
      snapshot = normalizeHistoricalPresetSnapshot(JSON.parse(snapshotBody));
    insertEventIndexRow(db, event.opId, event.workspaceRevision, event.taskId, eventJson, event);
    runSql(
      db,
      INSERT_TASK_SNAPSHOT_SQL,
      event.taskId,
      event.workspaceRevision,
      canonicalJson({
        ...emptyTaskLifecycleSnapshot(event.workspaceRevision),
        task: currentTaskForWrite(event.payload.task),
      }),
      event.payload.task.status,
      event.occurredAt,
    );
    const bootstrapPackagePath = taskBootstrapPackagePath(event);
    runSql(db, "INSERT INTO task_package(task_id, package_path) VALUES (?, ?)", event.taskId, bootstrapPackagePath);
    refreshTaskRelationProjection(
      db,
      event.taskId,
      event.payload.task,
      event.workspaceRevision,
      event.occurredAt,
      bootstrapPackagePath,
    );
    runSql(db, "INSERT OR IGNORE INTO task_generation VALUES (?, 'v1')", event.taskId);
    if (
      !upsertPresetSnapshot(
        db,
        event.payload.presetSnapshotClaim.digest,
        event.workspaceRevision,
        canonicalJson(snapshot),
      )
    )
      throw new Error(`preset snapshot digest ${event.payload.presetSnapshotClaim.digest} names different bytes`);
    for (const claim of event.payload.initialDocumentClaims) {
      const size = blobByteLength(claim.sha256, readBlob, readBlobSize);
      if (size !== claim.size) throw new Error(`document blob ${claim.sha256} is unavailable`);
      const document: ProjectedDocumentMetadata = {
        path: claim.path as DocumentState["path"],
        blobSha256: claim.sha256,
        size: claim.size as DocumentState["size"],
        mediaType: claim.mediaType,
        policyId: claim.policyId,
        workspaceRevision: event.workspaceRevision,
      };
      runSql(
        db,
        "INSERT INTO document(path, workspace_revision, value_json) VALUES (?, ?, ?)",
        claim.path,
        event.workspaceRevision,
        serializeProjectedDocument(document),
      );
      recordDocumentUpsert(db, claim.path, document);
    }
    return;
  }
  if (event.schema === "execution-delegation-event/v1") return;
  applyTaskEvent(db, event, eventJson, readBlob, readBlobSize);
}

function markUninterpretableEntityDeclaration(
  db: DatabaseSync,
  event: PersistedCanonicalEventV1,
  eventJson: string,
  entityKind: string,
  entityId: string,
  value: unknown,
): void {
  insertEventIndexRow(db, event.opId, event.workspaceRevision, null, eventJson, event);
  markEntityProjectionUninterpretable(db, entityKind, entityId, event.workspaceRevision, value);
}

// Lifecycle task-event reduction, document claims, and materialized task rows.
export function applyTaskEvent(
  db: DatabaseSync,
  event: TaskEventV1,
  eventJson: string,
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
): void {
  const snapshot = reduceTaskEvent(readSnapshotForTaskEventReduction(db, event.taskId), event);
  insertEventIndexRow(db, event.opId, event.workspaceRevision, event.taskId, eventJson, event);
  runSql(
    db,
    UPSERT_TASK_SNAPSHOT_SQL,
    event.taskId,
    event.workspaceRevision,
    canonicalJson({
      ...snapshot,
      task: snapshot.task === null ? null : currentTaskForWrite(snapshot.task),
      executions: [],
      reviews: [],
    }),
    snapshot.task?.status ?? null,
    event.occurredAt,
  );
  syncLeaseTaskActive(db, event.taskId, snapshot.task?.status);
  if (snapshot.task?.pinned)
    runSql(
      db,
      "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
      `task/${event.taskId}`,
      event.occurredAt,
      event.actor.principal.personId,
    );
  else runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", `task/${event.taskId}`);
  applyEmbeddedRelationProjectionEvents(db, event);
  if (event.type === "task_created") {
    runSql(
      db,
      "INSERT OR IGNORE INTO task_package(task_id, package_path) VALUES (?, ?)",
      event.taskId,
      `tasks/${event.taskId}-${slugifyTaskTitle(event.payload.task.title)}`,
    );
    runSql(db, "INSERT OR IGNORE INTO task_generation VALUES (?, 'v1')", event.taskId);
  }
  const packagePath = queryRows(db, "SELECT package_path FROM task_package WHERE task_id = ?", event.taskId)[0]
    ?.package_path;
  refreshTaskRelationProjection(
    db,
    event.taskId,
    snapshot.task,
    event.workspaceRevision,
    event.occurredAt,
    packagePath === undefined ? null : String(packagePath),
  );
  // Replay used to re-render each lifecycle document and require today's renderer to reproduce
  // the bytes committed when the event was written. That is not a data invariant; it is a claim
  // that the renderer has never changed. `renderIndex` did change (#1472, #1533, #1562), and the
  // assertion sat dormant until #1599 bumped the projection schema and forced a cold rebuild --
  // at which point replay threw on a document from three days earlier and latched every workspace
  // command in the repository, including the rebuild command that exists to repair it.
  //
  // The blob is already content-addressed by the claim's own sha256 and checked for availability
  // and size below, so nothing verifiable is lost. What is lost is a delayed brick on every future
  // renderer change.
  const lifecycleClaims = event.payload.documentClaims ?? [];
  if (lifecycleClaims.length) {
    if (
      !packagePath ||
      canonicalJson(lifecycleClaims.map((claim) => claim.path)) !==
        canonicalJson(lifecycleDocumentPaths(event, String(packagePath)))
    )
      throw new Error(`lifecycle document paths mismatch for ${event.taskId}`);
    for (const claim of lifecycleClaims) {
      const size = blobByteLength(claim.sha256, readBlob, readBlobSize);
      if (size !== claim.size) throw new Error(`lifecycle document blob ${claim.sha256} is unavailable`);
      const document: ProjectedDocumentMetadata = {
        path: claim.path as DocumentState["path"],
        blobSha256: claim.sha256,
        size: docByteLength(claim.size),
        mediaType: claim.mediaType,
        policyId: claim.policyId,
        workspaceRevision: event.workspaceRevision,
      };
      upsertDocument(db, document);
    }
  }
  // Class-A task commands carry replaceable prose on the same canonical event
  // as the lifecycle transition. Replaying this event after a process crash
  // therefore restores both the task snapshot and its carried documents.
  for (const change of event.payload.carriedDocumentClaims ?? []) {
    const base = readDocumentBaseMetadata(db, change.path),
      needsSearchBody = change.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(change.path);
    let body: string | undefined;
    if (needsSearchBody) {
      const bytes = readBlob(change.candidate.sha256);
      if (!bytes || bytes.byteLength !== change.candidate.size)
        throw new Error(`carried document blob ${change.candidate.sha256} is unavailable`);
      try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`carried document blob ${change.candidate.sha256} is not UTF-8`);
      }
    } else {
      const size = blobByteLength(change.candidate.sha256, readBlob, readBlobSize);
      if (size !== change.candidate.size)
        throw new Error(`carried document blob ${change.candidate.sha256} is unavailable`);
    }
    if (change.baseBlobSha256 !== (base?.blobSha256 ?? null))
      throw new Error(`carried document proof mismatch for ${change.path}`);
    const document: ProjectedDocumentMetadata = {
      path: change.path as DocumentState["path"],
      blobSha256: change.candidate.sha256,
      size: docByteLength(change.candidate.size),
      mediaType: change.candidate.mediaType,
      policyId: change.policyId,
      workspaceRevision: event.workspaceRevision,
    };
    upsertDocument(db, document);
    if (needsSearchBody) refreshDecisionDocumentSearch(db, { path: change.path, body });
  }
  projectEmbeddedCanonicalEntities(db, event);
  const edge =
    event.type === "execution_submitted"
      ? event.payload.edge
      : event.type === "review_recorded"
        ? event.payload.edge
        : undefined;
  if (edge !== undefined)
    runSql(
      db,
      "INSERT INTO edge(task_id, edge_id, iteration, workspace_revision, value_json) VALUES (?, ?, ?, ?, ?)",
      event.taskId,
      edge.edgeId,
      edge.iteration,
      event.workspaceRevision,
      canonicalJson(edge),
    );
  if (event.type === "execution_started") replayClaim(db, event);
  if (event.type === "execution_stewardship_transferred") replayStewardshipTransfer(db, event);
  if (event.type === "lease_renewed") replayRenew(db, event);
  if (
    (event.type === "execution_submitted" && event.payload.supersedesSubmissionId === undefined) ||
    event.type === "lease_released" ||
    event.type === "task_completion_generation_retired"
  )
    replayRelease(db, event.taskId, event.payload.execution.executionId, event.workspaceRevision);
}

// Incremental source scanning, deferred-event staging, and batch replay.
// Keep a cold replay cold across bounded pages, then advance its origin at the completed cut.
const replayStarts = new WeakMap<DatabaseSync, number>();
const batchContentPrefetchers = new WeakMap<EventStreamPort, EventContentPrefetch>();
const SCAN_STATE_SQL = "SELECT scan_cursor, scanned_revision FROM projection_meta WHERE singleton = 1",
  NEXT_DEFERRED_EVENT_SQL = [
    "SELECT event_json FROM event_source WHERE workspace_revision = ?",
    "OR (? = 1 AND workspace_revision > ?) ORDER BY workspace_revision LIMIT 1",
  ].join(" ");
export function reduceBatch(
  db: DatabaseSync,
  events: readonly PersistedCanonicalEventV1[],
  limit: number,
  readBlob: EventStreamPort["readContentBlob"],
  head: ReturnType<EventStreamPort["readHead"]>,
  readBlobSize?: EventStreamPort["readContentBlobSize"],
): ProjectionApplyReceipt {
  return transaction(db, () => {
    for (const event of events) stageEvent(db, event);
    const reducedItems = drainDeferred(db, limit, readBlob, true, readBlobSize);
    refreshRelationCycleAudit(db);
    const state = prepareQuery(db, SCAN_STATE_SQL, (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get() as { readonly scan_cursor: string | null; readonly scanned_revision: number };
    const last = events.at(-1);
    if (
      last !== undefined &&
      state.scan_cursor === null &&
      state.scanned_revision === last.workspaceRevision - events.length &&
      watermark(db) >= last.workspaceRevision
    ) {
      runSql(
        db,
        "UPDATE projection_meta SET scanned_revision = ?, head_digest = ? WHERE singleton = 1",
        last.workspaceRevision,
        head?.eventDigest ?? null,
      );
    }
    return { metrics: { storeTransactions: 1, reducedItems } };
  });
}

export function catchUpRound(
  db: DatabaseSync,
  eventStore: EventStreamPort,
  limit: number,
): {
  readonly replayRequired?: boolean;
  readonly sourceRevision: number;
  readonly watermark: number;
  readonly reducedItems: number;
  readonly accessedItems: number;
  readonly storeTransactions: 0 | 1;
} {
  const head = eventStore.readHead();
  const sourceRevision = head?.revision ?? 0;
  const currentWatermark = watermark(db);
  const replayStart = replayStarts.get(db) ?? currentWatermark;
  replayStarts.set(db, replayStart);
  const state = prepareQuery(db, SCAN_STATE_SQL, (sql) =>
    /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
      sql,
    ),
  ).get() as { readonly scan_cursor: string | null; readonly scanned_revision: number };
  // A projection apply advances the contiguous watermark without populating the source-scan
  // cursor.  A restored projection can therefore be fully applied at a high watermark while
  // scanned_revision remains at zero; resume the source scan after that known-complete prefix.
  const scanRevision = state.scan_cursor === null ? Math.max(state.scanned_revision, currentWatermark) : null;
  const shouldScan = state.scan_cursor !== null || (scanRevision ?? state.scanned_revision) < sourceRevision;
  const batch = shouldScan ? eventStore.readBatch(state.scan_cursor ?? String(scanRevision), limit) : null;
  if (batch?.prefetchContent !== undefined) batchContentPrefetchers.set(eventStore, batch.prefetchContent);
  const hasDeferred =
    prepareQuery(db, "SELECT 1 AS present FROM event_source WHERE workspace_revision > ? LIMIT 1", (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get(currentWatermark) !== undefined;
  if (batch === null && !hasDeferred) {
    replayStarts.set(db, sourceRevision);
    return {
      sourceRevision,
      watermark: watermark(db),
      reducedItems: 0,
      accessedItems: 0,
      storeTransactions: 0,
    };
  }
  // A complete source scan proves that an absent revision is a permanent hole in this
  // ledger. Before that point, keep strict continuity so a later batch can still supply it.
  const allowRevisionGaps = batch === null || batch.done;
  const directlyApplicable =
    batch !== null &&
    !hasDeferred &&
    batch.events.length > 0 &&
    batch.events[0]!.workspaceRevision === currentWatermark + 1 &&
    batch.events.every((event, index) => event.workspaceRevision === currentWatermark + index + 1);
  const replayEvents = directlyApplicable
    ? batch.events
    : readyDeferredEvents(db, batch?.events ?? [], limit, allowRevisionGaps);
  if (requiresEventShapeReplay(replayEvents, replayStart))
    return {
      replayRequired: true,
      sourceRevision,
      watermark: currentWatermark,
      reducedItems: 0,
      accessedItems: batch?.accessedItems ?? 0,
      storeTransactions: 0,
    };
  let prefetch = batch?.prefetchContent ?? batchContentPrefetchers.get(eventStore);
  if (prefetch === undefined && hasDeferred) {
    prefetch = eventStore.readBatch(null, 1).prefetchContent;
    if (prefetch !== undefined) batchContentPrefetchers.set(eventStore, prefetch);
  }
  if (replayEvents.length > 0 && prefetch === undefined)
    throw new Error("event stream must provide a verified batch content prefetch");
  const batchReader = replayEvents.length > 0 ? batchContentReaderFor(prefetch) : undefined;
  let prefetchedBytes: ReadonlyMap<string, Uint8Array | null>;
  let prefetchedSizes: ReadonlyMap<string, number | null> | undefined;
  if (replayEvents.length === 0) {
    prefetchedBytes = new Map();
  } else if (batchReader !== undefined) {
    const { interpretedDigests, sizeOnlyDigests } = partitionBatchContentClaims(replayEvents);
    prefetchedBytes = interpretedDigests.size > 0 ? batchReader.prefetchBytes(interpretedDigests) : new Map();
    prefetchedSizes = sizeOnlyDigests.size > 0 ? batchReader.prefetchSizes(sizeOnlyDigests) : new Map();
  } else {
    prefetchedBytes = prefetch!(replayEvents);
  }
  const readBatchBlob: EventStreamPort["readContentBlob"] = (sha256) => prefetchedBytes.get(sha256) ?? null;
  const readBatchBlobSize: EventStreamPort["readContentBlobSize"] = (sha256) => {
    if (prefetchedBytes.has(sha256)) return prefetchedBytes.get(sha256)?.byteLength ?? null;
    if (prefetchedSizes?.has(sha256)) return prefetchedSizes.get(sha256) ?? null;
    return null;
  };
  const readBatchDecisionBlob: EventStreamPort["readContentBlob"] = (sha256) =>
    prefetchedBytes.has(sha256) ? (prefetchedBytes.get(sha256) ?? null) : eventStore.readContentBlob(sha256);
  const reducedItems = transaction(db, () => {
    if (directlyApplicable && batch !== null) {
      applyDirectBatch(db, batch.events, readBatchBlob, readBatchBlobSize, readBatchDecisionBlob);
      const last = batch.events.at(-1)!;
      runSql(db, "UPDATE projection_meta SET watermark = ? WHERE singleton = 1", last.workspaceRevision);
      if (batch.done)
        runSql(
          db,
          "UPDATE projection_meta SET scan_cursor = NULL, scanned_revision = ?, head_digest = ? WHERE singleton = 1",
          batch.sourceRevision,
          head?.eventDigest ?? null,
        );
      else runSql(db, "UPDATE projection_meta SET scan_cursor = ? WHERE singleton = 1", batch.cursor);
      if (bulkRebuildContext(db) === undefined) refreshRelationCycleAudit(db);
      return batch.events.length;
    }
    if (batch !== null) {
      for (const event of batch.events) stageEvent(db, event);
      if (batch.done)
        runSql(
          db,
          "UPDATE projection_meta SET scan_cursor = NULL, scanned_revision = ?, head_digest = ? WHERE singleton = 1",
          batch.sourceRevision,
          head?.eventDigest ?? null,
        );
      else runSql(db, "UPDATE projection_meta SET scan_cursor = ? WHERE singleton = 1", batch.cursor);
    }
    const reduced = drainDeferred(
      db,
      limit,
      readBatchBlob,
      allowRevisionGaps,
      readBatchBlobSize,
      readBatchDecisionBlob,
    );
    if (bulkRebuildContext(db) === undefined) refreshRelationCycleAudit(db);
    return reduced;
  });
  if (watermark(db) === sourceRevision) replayStarts.set(db, sourceRevision);
  return {
    sourceRevision,
    watermark: watermark(db),
    reducedItems,
    accessedItems: batch?.accessedItems ?? 0,
    storeTransactions: 1,
  };
}

function applyDirectBatch(
  db: DatabaseSync,
  events: readonly PersistedCanonicalEventV1[],
  readBlob: EventStreamPort["readContentBlob"],
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): void {
  const prepared = events.map((event) => {
    const persistedEvent = canonicalizeWriteValue(event) as PersistedCanonicalEventV1,
      eventJson = persistedEventJson(event);
    return {
      event: persistedEvent,
      normalizedEvent: normalizeHistoricalEvent(persistedEvent),
      eventJson,
    };
  });
  for (let index = 0; index < prepared.length; ) {
    const first = prepared[index]!;
    if (isTitleOnlyTaskAmendment(first.normalizedEvent)) {
      const taskId = first.normalizedEvent.taskId;
      let end = index + 1;
      while (end < prepared.length) {
        const candidate = prepared[end]!.normalizedEvent;
        if (!isTitleOnlyTaskAmendment(candidate) || candidate.taskId !== taskId) break;
        end += 1;
      }
      if (end - index > 1) {
        applyTitleOnlyTaskAmendmentBatch(db, prepared.slice(index, end) as readonly PreparedTitleOnlyAmendment[]);
        index = end;
        continue;
      }
    }
    applyEvent(db, first.event, first.eventJson, readBlob, readBlobSize, readDecisionBlob);
    index += 1;
  }
}

type PreparedTitleOnlyAmendment = {
  readonly event: PersistedCanonicalEventV1;
  readonly normalizedEvent: PersistedCanonicalEventV1 & {
    readonly schema: "task-event/v1";
    readonly type: "task_amended";
  };
  readonly eventJson: string;
};

function isTitleOnlyTaskAmendment(
  event: PersistedCanonicalEventV1,
): event is PersistedCanonicalEventV1 & { readonly schema: "task-event/v1"; readonly type: "task_amended" } {
  return (
    event.schema === "task-event/v1" &&
    event.type === "task_amended" &&
    event.payload.mutation.fields.length === 1 &&
    event.payload.mutation.fields[0] === "title" &&
    (event.payload.documentClaims?.length ?? 0) === 0 &&
    (event.payload.carriedDocumentClaims?.length ?? 0) === 0
  );
}

function applyTitleOnlyTaskAmendmentBatch(db: DatabaseSync, events: readonly PreparedTitleOnlyAmendment[]): void {
  const taskId = events[0]!.normalizedEvent.taskId;
  let snapshot = readSnapshotForTaskEventReduction(db, taskId);
  for (const { event, eventJson, normalizedEvent } of events) {
    snapshot = reduceTaskEvent(snapshot, normalizedEvent);
    projectEventSummary(db, normalizedEvent);
    insertEventIndexRow(db, event.opId, event.workspaceRevision, normalizedEvent.taskId, eventJson, normalizedEvent);
  }
  const last = events.at(-1)!.normalizedEvent;
  runSql(
    db,
    UPSERT_TASK_SNAPSHOT_SQL,
    taskId,
    last.workspaceRevision,
    canonicalJson({
      ...snapshot,
      task: snapshot.task === null ? null : currentTaskForWrite(snapshot.task),
      executions: [],
      reviews: [],
    }),
    snapshot.task?.status ?? null,
    last.occurredAt,
  );
  syncLeaseTaskActive(db, taskId, snapshot.task?.status);
  if (snapshot.task?.pinned)
    runSql(
      db,
      "INSERT INTO pinned_entities(entity_ref, pinned_at, pinned_by) VALUES (?, ?, ?) ON CONFLICT(entity_ref) DO UPDATE SET pinned_at=excluded.pinned_at, pinned_by=excluded.pinned_by",
      `task/${taskId}`,
      last.occurredAt,
      last.actor.principal.personId,
    );
  else runSql(db, "DELETE FROM pinned_entities WHERE entity_ref = ?", `task/${taskId}`);
  applyEmbeddedRelationProjectionEvents(db, last);
  const packagePath = queryRows(db, "SELECT package_path FROM task_package WHERE task_id = ?", taskId)[0]?.package_path;
  refreshTaskRelationProjection(
    db,
    taskId,
    snapshot.task,
    last.workspaceRevision,
    last.occurredAt,
    packagePath === undefined ? null : String(packagePath),
  );
  if (bulkRebuildContext(db) === undefined) refreshDirtyRelationFreshness(db);
}

function stageEvent(db: DatabaseSync, event: PersistedCanonicalEventV1): void {
  // Historical ledger rows predate the removed fact and code/doc gates. New writes still use the
  // strict serializer.
  const eventJson = persistedEventJson(event);
  const applied = prepareQuery(
    db,
    "SELECT workspace_revision, event_schema, event_type, event_id, occurred_at FROM event_index WHERE op_id = ?",
    (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
  ).get(event.opId) as
    | {
        readonly workspace_revision: number;
        readonly event_schema: string | null;
        readonly event_type: string | null;
        readonly event_id: string | null;
        readonly occurred_at: string | null;
      }
    | undefined;
  if (applied !== undefined) {
    if (
      Number(applied.workspace_revision) !== event.workspaceRevision ||
      applied.event_schema !== event.schema ||
      applied.event_type !== event.type ||
      applied.event_id !== event.eventId ||
      applied.occurred_at !== event.occurredAt
    )
      throw new Error(`projection opId ${event.opId} names different bytes`);
    return;
  }
  const staged = prepareQuery(
    db,
    "SELECT event_json FROM event_source WHERE op_id = ? OR workspace_revision = ?",
    (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
  ).get(event.opId, event.workspaceRevision) as { readonly event_json: string } | undefined;
  if (staged !== undefined) {
    if (staged.event_json !== eventJson)
      throw new Error(`projection revision or opId ${event.opId} names different bytes`);
    return;
  }
  runSql(
    db,
    "INSERT INTO event_source(workspace_revision, op_id, event_json) VALUES (?, ?, ?)",
    event.workspaceRevision,
    event.opId,
    eventJson,
  );
}

function persistedEventJson(event: PersistedCanonicalEventV1): string {
  return (
    hasRetiredCloseoutOverride(event)
      ? serializeCanonicalEventUnchecked(event)
      : serializePersistedCanonicalEvent(event, { allowUnknownForwardFields: true })
  ).trimEnd();
}

function replayShapeMatches(expected: unknown, actual: unknown): boolean {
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

function drainDeferred(
  db: DatabaseSync,
  limit: number,
  readBlob: EventStreamPort["readContentBlob"],
  allowRevisionGaps = false,
  readBlobSize?: EventStreamPort["readContentBlobSize"],
  readDecisionBlob?: EventStreamPort["readContentBlob"],
): number {
  let next = watermark(db),
    reduced = 0;
  while (reduced < limit) {
    const row = prepareQuery(db, NEXT_DEFERRED_EVENT_SQL, (sql) =>
      /* @gate-identity state-store/task.source.storage.src.projection.rebuildable-task-projection-event-application.sqlite-database */ db.prepare(
        sql,
      ),
    ).get(next + 1, allowRevisionGaps ? 1 : 0, next) as { readonly event_json: string } | undefined;
    if (row === undefined) break;
    const event = JSON.parse(row.event_json) as PersistedCanonicalEventV1;
    const normalized = normalizePersistedCanonicalEvent(event);
    applyEvent(db, normalized, row.event_json, readBlob, readBlobSize, readDecisionBlob);
    runSql(db, "DELETE FROM event_source WHERE workspace_revision = ?", event.workspaceRevision);
    next = event.workspaceRevision;
    reduced += 1;
  }
  runSql(db, "UPDATE projection_meta SET watermark = ? WHERE singleton = 1", next);
  return reduced;
}

function isInterpretedDecisionPath(documentPath: string, policyId?: string): boolean {
  return policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(documentPath);
}

export function partitionBatchContentClaims(events: readonly PersistedCanonicalEventV1[]): {
  readonly interpretedDigests: ReadonlySet<string>;
  readonly sizeOnlyDigests: ReadonlySet<string>;
} {
  const interpreted = new Set<string>();
  const all = new Set<string>();
  const addInterpreted = (sha256: string | undefined) => {
    if (typeof sha256 === "string" && sha256.length > 0) interpreted.add(sha256);
  };
  for (const rawEvent of events) {
    const event = normalizeHistoricalEvent(rawEvent);
    if (isRetiredCiRunObservationEvent(event)) continue;
    if (
      !canonicalEventSchemas.some((candidate) => candidate.schema === event.schema) ||
      isUnknownForwardCanonicalEventType(event)
    )
      continue;
    for (const claim of contentClaims(event)) all.add(claim.sha256);
    if (isTaskBootstrapEvent(event)) {
      addInterpreted(event.payload.presetSnapshotClaim?.sha256);
      continue;
    }
    if (isPresetSnapshotUpgradeEvent(event)) {
      addInterpreted(event.payload.presetSnapshotClaim?.sha256);
      continue;
    }
    if (isEntityEvent(event) && isEntityDeclarationEvent(event) && event.type !== "entity_reference_declared") {
      addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      for (const owned of entityOwnedDocumentClaims(ownedContentForDeclarationEvent(event))) {
        if (isInterpretedDecisionPath(owned.path, owned.policyId)) addInterpreted(owned.sha256);
      }
      continue;
    }
    if (isScheduleEvent(event)) {
      if ("declarationDocumentClaim" in event.payload) addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      continue;
    }
    if (isSettingsEvent(event)) {
      addInterpreted(event.payload.harnessDocumentClaim?.sha256);
      continue;
    }
    if (isVerticalDeclarationEvent(event)) {
      addInterpreted(event.payload.declarationDocumentClaim?.sha256);
      continue;
    }
    if (isRetiredPeopleEvent(event)) {
      addInterpreted(event.payload.peopleDocumentClaim?.sha256);
      continue;
    }
    if (isDecisionEvent(event)) {
      addInterpreted(event.payload.decisionDocumentClaim?.sha256);
      if (event.type === "decision_review_recorded") {
        for (const change of event.payload.carriedDocumentClaims ?? []) {
          if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
        }
      }
      continue;
    }
    if (isMigrationImportEvent(event)) {
      if (event.payload.entity.kind === "decision") addInterpreted(event.payload.entity.documentClaim?.sha256);
      continue;
    }
    if (isDocEvent(event)) {
      for (const change of event.payload.changes) {
        if (change.candidate !== null && isInterpretedDecisionPath(change.path, change.policyId))
          addInterpreted(change.candidate.sha256);
      }
      continue;
    }
    if (isTaskEvent(event)) {
      for (const change of event.payload.carriedDocumentClaims ?? []) {
        if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
      }
      continue;
    }
    if (isTaskProgressEvent(event)) {
      for (const change of event.payload.carriedDocumentClaims ?? []) {
        if (isInterpretedDecisionPath(change.path, change.policyId)) addInterpreted(change.candidate?.sha256);
      }
      continue;
    }
    if (isEntityDocumentEvent(event) || isDossierSynthesisEvent(event)) {
      for (const claim of event.payload.documentClaims) {
        if (isInterpretedDecisionPath(claim.path, claim.policyId)) addInterpreted(claim.sha256);
      }
      continue;
    }
    if (isRelationEvent(event)) {
      for (const claim of event.payload.documentClaims ?? []) {
        if (isInterpretedDecisionPath(claim.path, claim.policyId)) addInterpreted(claim.sha256);
      }
      continue;
    }
  }
  const sizeOnly = new Set<string>();
  for (const digest of all) if (!interpreted.has(digest)) sizeOnly.add(digest);
  return { interpretedDigests: interpreted, sizeOnlyDigests: sizeOnly };
}
