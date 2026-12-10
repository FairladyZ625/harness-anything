import {
  isAgentRuntimeEvent,
  reduceRuntimeInstallation,
  reduceRuntimeSession,
  runtimeExecutionLinkForEvent,
  runtimeSessionEntityV1,
  runtimeSessionId,
  type AgentRuntimeEventV1,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { isRetiredCiRunObservationEvent } from "@harness-anything/kernel/internal/domain/ci-run-observation-retired-event.ts";
import {
  isDecisionEvent,
  isDocEvent,
  isFactEvent,
  isMigrationImportEvent,
  isRelationEvent,
  isTaskEvent,
  docByteLength,
  type PersistedCanonicalEventV1,
  type DocEventV1,
  type DocumentState,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  canonicalEventSchemas,
  isUnknownForwardCanonicalEventType,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { isDossierSynthesisEvent } from "@harness-anything/kernel/internal/domain/dossier-synthesis-event.ts";
import { isEntityDocumentEvent } from "@harness-anything/kernel/internal/domain/entity-document-event.ts";
import {
  isEntityEvent,
  contractForDeclarationEvent,
  isEntityDeclarationEvent,
  ownedContentForDeclarationEvent,
} from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { isEntityPinEvent, type EntityPinEventV1 } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { isEventShapeMigrationEvent } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";
import { normalizeHistoricalEvent } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import {
  isKbDocumentEvent,
  KB_DOCUMENT_MODEL_VERSION,
  reduceKbDocumentEvent,
  type KbDocumentEventV1,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { isLedgerLayoutMigrationEvent } from "@harness-anything/kernel/internal/domain/ledger-layout-migration-event.ts";
import {
  isPeerRequestEvent,
  PEER_REQUEST_MODEL_VERSION,
  peerRequestEventRequestId,
  reducePeerRequestEvent,
  type PeerRequestEventV1,
} from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import {
  isRetiredPeopleEvent,
  type RetiredPeopleEventV1,
} from "@harness-anything/kernel/internal/domain/people-event.ts";
import { isPresetSnapshotUpgradeEvent } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { isScheduleEvent, type ScheduleEventV1 } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { isSettingsEvent, type SettingsEventV1 } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import { isTaskBootstrapEvent } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { isTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import {
  isVerticalDeclarationEvent,
  type VerticalDeclarationEventV1,
} from "@harness-anything/kernel/internal/domain/vertical-declaration.ts";
import {
  decodeUtf8Lenient,
  decodeUtf8Strict,
  reqArtifactEntityState,
  reqBlobBytes,
  reqBlobSize,
  reqDispatchLifecycleGroup,
  reqDispatchLifecycleGroupIds,
  reqDispatchLifecycleTaskLease,
  reqDocumentMetadata,
  reqInboxItem,
  reqKbDocument,
  reqPeerRequest,
  reqRuntimeInstallation,
  reqRuntimeSession,
  reqSquadRun,
  runtimeSessionExecutionNodeId,
  decodeRetiredPeopleYamlBlob,
  decodeScheduleDeclarationBlob,
  type FoldOptions,
  type ProjectionDeltaOp,
  type ProjectionFoldBatch,
  type ProjectionReadRequest,
  type FoldGen,
} from "./delta-ops.ts";
import {
  foldDecisionEvent,
  foldFactEvent,
  foldMigrationImportEvent,
  foldPresetSnapshotUpgradeEvent,
  foldRelationEventOps,
  foldTaskBootstrapEvent,
  foldTaskEvent,
  emitEmbeddedCanonicalEntityOps,
  foldDerivedEmbeddedRelations,
  recordInBatchWitness,
  type CoreFoldState,
} from "./fold-core-domains.ts";
import { reduceArtifactEntityState } from "@harness-anything/kernel/internal/domain/artifact-entity-state.ts";
import { DECISION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  DISPATCH_LIFECYCLE_MODEL_VERSION,
  dispatchLifecycleAddress,
  dispatchLifecycleTaskId,
  isDispatchLifecycleInput,
  reduceDispatchLifecycle,
  taskLeaseAfter,
  type DispatchLifecycleInput,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import {
  deriveEntityProjection,
  interpretEntityValue,
} from "@harness-anything/kernel/internal/domain/entity-kind-projection.ts";
import { entityKindContracts } from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import { entityOwnedDocumentClaims } from "@harness-anything/kernel/internal/domain/entity-owned-content.ts";
import {
  INBOX_MODEL_VERSION,
  inboxItemLookup,
  isInboxEvent,
  reduceInboxItem,
  type InboxEvent,
} from "@harness-anything/kernel/internal/domain/inbox.ts";
import { storageReplayPolicy } from "@harness-anything/kernel/internal/domain/storage-replay-policy.ts";
import { canonicalDocumentRetirements } from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";
import { interpretReplayDeclaration } from "../entity-declaration-replay.ts";
import { reduceSquadRunProjection } from "../rebuildable-task-projection-squad-runs.ts";
import { decisionDocumentPattern } from "../rebuildable-task-projection-sql.ts";

/**
 * Pure TypeScript incremental algebraic event folder covering all 27 registered canonical event schemas
 * (15+ business domains) plus unknown forward schemas/types.
 *
 * Yields minimal PK-keyed `ProjectionReadRequest`s ONLY when a state-machine transition requires prior
 * state in the same transaction lock, and emits a deterministic `ProjectionDeltaOp[]` plan executed
 * identically by SQLite, PostgreSQL, and the in-memory shadow parity oracle.
 */
export function* foldCanonicalEvent(
  rawEvent: PersistedCanonicalEventV1,
  options: FoldOptions = {},
): Generator<ProjectionReadRequest, ProjectionFoldBatch, unknown> {
  const event = normalizeHistoricalEvent(rawEvent);
  const revision = options.sourceRevision ?? event.workspaceRevision;
  const state: CoreFoldState = {
    ops: [],
    precomputedDecisionProse: new Map(),
    inBatchWitnesses: new Map(),
    inBatchRelations: new Map(),
    taskId: null,
    snapshot: null,
  };

  if (isRetiredCiRunObservationEvent(event)) {
    return {
      event,
      revision,
      taskId: null,
      snapshot: null,
      ops: [],
      skippedRetiredCi: true,
      unknownForwardEvent: false,
      skipEventIndex: true,
      readCount: 0,
      precomputedDecisionProse: state.precomputedDecisionProse,
    };
  }

  if (
    !canonicalEventSchemas.some((candidate) => candidate.schema === event.schema) ||
    isUnknownForwardCanonicalEventType(event)
  ) {
    const rawTaskId = (event as { readonly taskId?: unknown }).taskId;
    return {
      event,
      revision,
      taskId: typeof rawTaskId === "string" ? rawTaskId : null,
      snapshot: null,
      ops: [],
      skippedRetiredCi: false,
      unknownForwardEvent: true,
      skipEventIndex: false,
      readCount: 0,
      precomputedDecisionProse: state.precomputedDecisionProse,
    };
  }

  yield* foldCrossCuttingEvent(event, state.ops);

  if (isPeerRequestEvent(event) || isKbDocumentEvent(event)) {
    return finish(event, revision, state, false);
  }

  if (isEntityPinEvent(event)) {
    foldEntityPinEvent(event, state.ops);
    return finish(event, revision, state, false);
  }

  if (isLedgerLayoutMigrationEvent(event) || isEventShapeMigrationEvent(event)) {
    return finish(event, revision, state, false);
  }

  if (event.schema === "execution-delegation-event/v1") {
    return finish(event, revision, state, true);
  }

  if (isMigrationImportEvent(event)) {
    yield* foldMigrationImportEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isEntityDocumentEvent(event) || isDossierSynthesisEvent(event)) {
    return finish(event, revision, state, false);
  }

  if (isRelationEvent(event)) {
    yield* foldRelationEventOps(event, state.ops, options.admitRelationCycles === true, state);
    return finish(event, revision, state, false);
  }

  if (isEntityEvent(event)) {
    yield* foldEntityEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isScheduleEvent(event)) {
    yield* foldScheduleEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isSettingsEvent(event)) {
    yield* foldSettingsEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isVerticalDeclarationEvent(event)) {
    yield* foldVerticalDeclarationEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isRetiredPeopleEvent(event)) {
    yield* foldRetiredPeopleEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isFactEvent(event)) {
    yield* foldFactEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isDecisionEvent(event)) {
    yield* foldDecisionEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isAgentRuntimeEvent(event)) {
    yield* foldAgentRuntimeEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isDocEvent(event)) {
    yield* foldDocEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isTaskProgressEvent(event)) {
    state.taskId = event.payload.taskId;
    return finish(event, revision, state, false);
  }

  if (isPresetSnapshotUpgradeEvent(event)) {
    yield* foldPresetSnapshotUpgradeEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isTaskBootstrapEvent(event)) {
    yield* foldTaskBootstrapEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  if (isTaskEvent(event)) {
    yield* foldTaskEvent(event, state, options);
    return finish(event, revision, state, false);
  }

  return finish(event, revision, state, false);
}

function finish(
  event: PersistedCanonicalEventV1,
  revision: number,
  state: CoreFoldState,
  skipEventIndex: boolean,
): ProjectionFoldBatch {
  return {
    event,
    revision,
    taskId: state.taskId,
    snapshot: state.snapshot,
    ops: state.ops as readonly ProjectionDeltaOp[],
    skippedRetiredCi: false,
    unknownForwardEvent: false,
    skipEventIndex,
    readCount: 0,
    precomputedDecisionProse: state.precomputedDecisionProse,
  };
}

/** Cross-cutting models folded for every recognized canonical event (dispatch, inbox, peer, kb, artifact-state). */
export function* foldCrossCuttingEvent(event: PersistedCanonicalEventV1, ops: ProjectionDeltaOp[]): FoldGen<void> {
  if (isDispatchLifecycleInput(event)) {
    const input = event as DispatchLifecycleInput;
    const taskId = dispatchLifecycleTaskId(input);
    const taskLease = taskId === null ? null : yield* reqDispatchLifecycleTaskLease(taskId);
    const context = { taskLease };
    const address = dispatchLifecycleAddress(input, context);
    const groupIds = address === null ? [] : yield* reqDispatchLifecycleGroupIds(address);
    for (const groupId of groupIds) {
      const previous = groupId === null ? null : yield* reqDispatchLifecycleGroup(groupId);
      const step = reduceDispatchLifecycle(previous, input, context);
      if (step.kind === "applied") {
        ops.push({
          op: "UpsertVersionedRow",
          table: "dispatch_lifecycle_group",
          key: step.group.attemptGroupId,
          workspaceRevision: input.workspaceRevision,
          guard: { mode: "gte", expectedRevision: input.workspaceRevision },
          row: { group: step.group, previous, workspaceRevision: input.workspaceRevision },
        });
      }
    }
    const lease = taskLeaseAfter(input);
    if (lease === null && taskId !== null) {
      ops.push({ op: "DeleteByKey", table: "dispatch_lifecycle_task_lease", key: taskId });
    } else if (lease && taskId !== null) {
      ops.push({
        op: "UpsertVersionedRow",
        table: "dispatch_lifecycle_task_lease",
        key: taskId,
        workspaceRevision: input.workspaceRevision,
        guard: { mode: "gte", expectedRevision: input.workspaceRevision },
        row: { taskId, lease, workspaceRevision: input.workspaceRevision },
      });
    }
    ops.push({
      op: "IncrementCounters",
      table: "dispatch_lifecycle_cursor",
      key: "singleton",
      revision: input.workspaceRevision,
      modelVersion: DISPATCH_LIFECYCLE_MODEL_VERSION,
    });
  }

  if (isInboxEvent(event)) {
    const input = event as InboxEvent;
    const lookup = inboxItemLookup(input);
    const current = yield* reqInboxItem(lookup.inboxId, lookup.itemId, lookup.dedupeKey);
    const step = reduceInboxItem(current, input);
    if (step.kind === "applied") {
      ops.push({
        op: "UpsertVersionedRow",
        table: "inbox_item",
        key: `${step.item.inboxId}:${step.item.itemId}`,
        workspaceRevision: input.workspaceRevision,
        guard: { mode: "gte", expectedRevision: input.workspaceRevision },
        row: { item: step.item, previous: current, workspaceRevision: input.workspaceRevision },
      });
    }
    ops.push({
      op: "IncrementCounters",
      table: "inbox_cursor",
      key: "singleton",
      revision: input.workspaceRevision,
      modelVersion: INBOX_MODEL_VERSION,
    });
  }

  if (isPeerRequestEvent(event)) {
    const input = event as PeerRequestEventV1;
    const requestId = peerRequestEventRequestId(input);
    const existing = yield* reqPeerRequest(requestId);
    const next = reducePeerRequestEvent(existing?.request ?? null, input);
    const openedRevision = existing?.openedRevision ?? input.workspaceRevision;
    ops.push({
      op: "UpsertVersionedRow",
      table: "peer_request",
      key: requestId,
      workspaceRevision: input.workspaceRevision,
      guard: { mode: "gte", expectedRevision: input.workspaceRevision },
      row: { request: next, openedRevision, workspaceRevision: input.workspaceRevision },
    });
    ops.push({
      op: "IncrementCounters",
      table: "peer_request_cursor",
      key: "singleton",
      revision: input.workspaceRevision,
      modelVersion: PEER_REQUEST_MODEL_VERSION,
    });
  }

  if (isKbDocumentEvent(event)) {
    const input = event as KbDocumentEventV1;
    const existing = yield* reqKbDocument(input.payload.docId);
    const next = reduceKbDocumentEvent(existing, input);
    const viewBytes = yield* reqBlobBytes(next.view.sha256);
    const viewMarkdown = decodeUtf8Lenient(viewBytes);
    ops.push({
      op: "UpsertVersionedRow",
      table: "kb_document",
      key: next.docId,
      workspaceRevision: input.workspaceRevision,
      guard: { mode: "gte", expectedRevision: input.workspaceRevision },
      row: { record: next, viewMarkdown, workspaceRevision: input.workspaceRevision },
    });
    ops.push({
      op: "IncrementCounters",
      table: "kb_document_cursor",
      key: "singleton",
      revision: input.workspaceRevision,
      modelVersion: KB_DOCUMENT_MODEL_VERSION,
    });
  }

  if (isEntityEvent(event)) {
    const { entityKind, entityId } = event.payload;
    const existing = yield* reqArtifactEntityState(entityKind, entityId);
    const nextState = reduceArtifactEntityState(existing, event);
    ops.push({
      op: "UpsertVersionedRow",
      table: "artifact_entity_state",
      key: `${entityKind}:${entityId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: { entityKind, entityId, state: nextState },
    });
  }
}

export function foldEntityPinEvent(event: EntityPinEventV1, ops: ProjectionDeltaOp[]): void {
  if (!event.actor.principal.personId) return;
  if (event.type === "entity_pinned") {
    ops.push({
      op: "UpsertVersionedRow",
      table: "pinned_entity",
      key: event.payload.entityRef,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        entityRef: event.payload.entityRef,
        pinnedAt: event.occurredAt,
        pinnedBy: event.actor.principal.personId,
      },
    });
  } else {
    ops.push({
      op: "DeleteByKey",
      table: "pinned_entity",
      key: event.payload.entityRef,
    });
  }
  const taskId = /^task\/(.+)$/u.exec(event.payload.entityRef)?.[1];
  if (taskId) {
    ops.push({
      op: "PatchRowFields",
      table: "task_snapshot_pin",
      key: taskId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "unconditional" },
      patch: { taskId, pinned: event.type === "entity_pinned" },
    });
  }
}

export function* foldEntityEvent(
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "entity-event/v1" | "agent-entity-event/v1" }>,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  const { entityKind, entityId } = event.payload;
  for (const retirement of canonicalDocumentRetirements(event)) {
    state.ops.push({
      op: "DeleteByKey",
      table: "document",
      key: retirement.path,
      workspaceRevision: event.workspaceRevision,
      occurredAt: event.occurredAt,
    });
  }
  if (!isEntityDeclarationEvent(event)) {
    if (event.type === "entity_deleted") {
      state.ops.push({
        op: "DeleteByKey",
        table: "entity_projection",
        key: `${entityKind}::${entityId}`,
        entityKind,
        ownerId: "",
      });
      if (entityKind === "agent" || entityKind === "squad") {
        state.ops.push({
          op: "DeleteByKey",
          table: entityKind === "agent" ? "agent_declaration" : "squad_declaration",
          key: entityId,
        });
      }
    } else if (event.type === "agent_retired") {
      state.ops.push({
        op: "PatchRowFields",
        table: "agent_retired",
        key: entityId,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        patch: {
          entityId,
          retiredAt: event.payload.retiredAt,
          reason: event.payload.reason,
          ...(event.payload.successor === undefined ? {} : { successor: event.payload.successor }),
          occurredAt: event.occurredAt,
        },
      });
    } else {
      state.ops.push({
        op: "PatchRowFields",
        table: "entity_orphaned",
        key: `${entityKind}::${entityId}`,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        patch: { entityKind, entityId },
      });
    }
    return;
  }

  let rawValue: unknown;
  let documentPath: string | null = null;
  let documentSha256: string | null = null;
  let declarationDocOp: ProjectionDeltaOp | null = null;

  if (event.type === "entity_reference_declared") {
    rawValue = event.payload.descriptor;
  } else {
    const claim = event.payload.declarationDocumentClaim;
    const bytes = yield* reqBlobBytes(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size) {
      throw new Error(`entity declaration blob ${claim.sha256} is unavailable`);
    }
    const body = decodeUtf8Strict(bytes, `entity declaration blob ${claim.sha256}`);
    try {
      rawValue = JSON.parse(body);
    } catch {
      throw new Error(`entity declaration blob ${claim.sha256} is not JSON`);
    }
    documentPath = claim.path;
    documentSha256 = claim.sha256;

    if (options.documentProofMode !== "ledger-admitted") {
      for (const owned of entityOwnedDocumentClaims(ownedContentForDeclarationEvent(event))) {
        if (owned.path === claim.path) continue;
        const needsSearchBody =
          owned.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(owned.path);
        let ownedBody: string | undefined;
        if (needsSearchBody) {
          const content = yield* reqBlobBytes(owned.sha256);
          if (!content || content.byteLength !== owned.size) {
            throw new Error(`entity owned document blob ${owned.sha256} is unavailable`);
          }
          ownedBody = decodeUtf8Strict(content, `entity owned document blob ${owned.sha256}`);
        } else {
          const size = yield* reqBlobSize(owned.sha256);
          if (size !== owned.size) throw new Error(`entity owned document blob ${owned.sha256} is unavailable`);
        }
        state.ops.push({
          op: "UpsertVersionedRow",
          table: "document",
          key: owned.path,
          workspaceRevision: event.workspaceRevision,
          guard: { mode: "gte", expectedRevision: event.workspaceRevision },
          row: {
            path: owned.path,
            workspaceRevision: event.workspaceRevision,
            occurredAt: event.occurredAt,
            body: ownedBody,
            metadata: {
              path: owned.path as DocumentState["path"],
              blobSha256: owned.sha256,
              size: docByteLength(owned.size),
              mediaType: owned.mediaType,
              policyId: owned.policyId,
              workspaceRevision: event.workspaceRevision,
            },
          },
        });
        if (needsSearchBody) {
          state.ops.push({
            op: "RefreshDerivedIndex",
            index: "decision_fts",
            key: owned.path,
            workspaceRevision: event.workspaceRevision,
            payload: { path: owned.path, body: ownedBody },
          });
        }
      }
      declarationDocOp = {
        op: "UpsertVersionedRow",
        table: "document",
        key: claim.path,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          path: claim.path,
          workspaceRevision: event.workspaceRevision,
          occurredAt: event.occurredAt,
          body,
          metadata: {
            path: claim.path as DocumentState["path"],
            blobSha256: claim.sha256,
            size: docByteLength(claim.size),
            mediaType: claim.mediaType,
            policyId: claim.policyId,
            workspaceRevision: event.workspaceRevision,
          },
        },
      };
    }
  }

  const interpreted = interpretReplayDeclaration(() => contractForDeclarationEvent(event), rawValue, entityId);
  if (interpreted === null) {
    const record = rawValue !== null && typeof rawValue === "object" && !Array.isArray(rawValue) ? rawValue : {};
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "entity_projection",
      key: `${entityKind}::${entityId}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        kind: String(entityKind),
        id: entityId,
        ownerId: null,
        workspaceRevision: event.workspaceRevision,
        freshness: "unknown",
        currentVersion: null,
        value: record as Readonly<Record<string, unknown>>,
      },
    });
    if (declarationDocOp !== null) state.ops.push(declarationDocOp);
    if (entityKind === "agent" || entityKind === "squad") {
      state.ops.push({
        op: "UpsertVersionedRow",
        table: entityKind === "agent" ? "agent_declaration" : "squad_declaration",
        key: entityId,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gt", expectedRevision: event.workspaceRevision },
        row: {
          kind: entityKind,
          id: entityId,
          workspaceRevision: event.workspaceRevision,
          declaration: rawValue,
          documentPath,
          documentSha256,
          updatedAt: event.occurredAt,
        },
      });
    }
    return;
  }

  const { contract, entity } = interpreted;
  if (entity.id !== entityId) {
    throw new Error(
      event.type === "entity_reference_declared"
        ? "entity reference identity mismatch"
        : "entity declaration identity mismatch",
    );
  }
  if (declarationDocOp !== null) state.ops.push(declarationDocOp);
  const currentVersion =
    event.type === "entity_reference_declared"
      ? `reference:${event.payload.declaredContentVersion ?? "unobserved"}`
      : event.type === "entity_content_observed" || event.type === "entity_updated"
        ? event.payload.observedContentVersion
        : event.workspaceRevision;
  const projection = deriveEntityProjection(contract, entity, event.workspaceRevision, `event:${event.opId}`);
  if (projection !== null) {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "entity_projection",
      key: `${projection.kind}:${projection.ownerId ?? ""}:${projection.id}`,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        kind: projection.kind,
        id: projection.id,
        ownerId: projection.ownerId,
        workspaceRevision: event.workspaceRevision,
        freshness: "current",
        currentVersion,
        value: projection.value,
      },
    });
  }
  if (entityKind === "agent" || entityKind === "squad") {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: entityKind === "agent" ? "agent_declaration" : "squad_declaration",
      key: entityId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gt", expectedRevision: event.workspaceRevision },
      row: {
        kind: entityKind,
        id: entityId,
        workspaceRevision: event.workspaceRevision,
        declaration: entity.value,
        documentPath,
        documentSha256,
        updatedAt: event.occurredAt,
      },
    });
  }
}

export function* foldAgentRuntimeEvent(
  event: AgentRuntimeEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  state.taskId = runtimeExecutionLinkForEvent(event)?.taskId ?? null;
  if (event.type === "runtime_dispatch_requested") {
    const payload = event.payload as typeof event.payload & { readonly idempotencyKey?: string };
    const dispatchKey = payload.dispatchKey ?? payload.idempotencyKey;
    if (dispatchKey !== undefined) {
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "runtime_dispatch_key",
        key: `${dispatchKey}:${event.workspaceRevision}`,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: { dispatchKey, revision: event.workspaceRevision },
      });
    }
  }
  const runId =
    event.type === "runtime_squad_run_observed"
      ? event.payload.squadRunId
      : event.type === "runtime_dispatch_requested"
        ? event.payload.squadRun?.squadRunId
        : undefined;
  if (runId !== undefined) {
    const existingRun = yield* reqSquadRun(runId);
    const nextRun = reduceSquadRunProjection(existingRun, event);
    if (nextRun !== null) {
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "squad_run",
        key: nextRun.squadRunId,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gt", expectedRevision: nextRun.revision },
        row: nextRun,
      });
    }
  }
  const installation = reduceRuntimeInstallation(
    event.type === "runtime_installation_observed" ? yield* reqRuntimeInstallation(event.payload.installationId) : null,
    event,
  );
  if (installation !== null) {
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "runtime_installation",
      key: installation.installationId,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: installation,
    });
  }
  const sessionId = runtimeSessionId(event);
  if (sessionId !== null) {
    const session = reduceRuntimeSession(
      yield* reqRuntimeSession(sessionId),
      event,
      storageReplayPolicy.defaultValue.runtime,
    );
    if (session !== null) {
      const executionNodeId = runtimeSessionExecutionNodeId(event);
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "runtime_session",
        key: session.runtimeSessionId,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: { session, executionNodeId, workspaceRevision: event.workspaceRevision },
      });
      const contract = entityKindContracts.find(({ kind }) => kind === "runtime-session");
      if (!contract) throw new Error("RuntimeSession EntityKindContract is unavailable");
      const projected = deriveEntityProjection(
        contract,
        interpretEntityValue(contract, runtimeSessionEntityV1(session)),
        event.workspaceRevision,
        `event:${event.opId}`,
      );
      if (projected !== null) {
        recordInBatchWitness(state, `${projected.kind}/${projected.id}`, event.workspaceRevision);
        state.ops.push({
          op: "UpsertVersionedRow",
          table: "entity_projection",
          key: `${projected.kind}:${projected.ownerId ?? ""}:${projected.id}`,
          workspaceRevision: event.workspaceRevision,
          guard: { mode: "gte", expectedRevision: event.workspaceRevision },
          row: {
            kind: projected.kind,
            id: projected.id,
            ownerId: projected.ownerId,
            workspaceRevision: event.workspaceRevision,
            freshness: "current",
            currentVersion: event.workspaceRevision,
            value: projected.value,
          },
        });
      }
    }
  }
  yield* foldDerivedEmbeddedRelations(event, state.ops, options.admitRelationCycles === true, state);
}

export function* foldScheduleEvent(event: ScheduleEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  if (
    (event.type === "schedule_created" ||
      event.type === "schedule_updated" ||
      event.type === "schedule_enabled" ||
      event.type === "schedule_disabled") &&
    options.documentProofMode !== "ledger-admitted"
  ) {
    const claim = event.payload.declarationDocumentClaim;
    const bytes = yield* reqBlobBytes(claim.sha256);
    const body = decodeScheduleDeclarationBlob(event, bytes);
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "document",
      key: claim.path,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        path: claim.path,
        workspaceRevision: event.workspaceRevision,
        occurredAt: event.occurredAt,
        body,
        metadata: {
          path: claim.path as DocumentState["path"],
          blobSha256: claim.sha256,
          size: docByteLength(claim.size),
          mediaType: claim.mediaType,
          policyId: claim.policyId,
          workspaceRevision: event.workspaceRevision,
        },
      },
    });
  }
  if ("declarationDocumentRetirement" in event.payload) {
    state.ops.push({
      op: "DeleteByKey",
      table: "document",
      key: event.payload.declarationDocumentRetirement.path,
      workspaceRevision: event.workspaceRevision,
      occurredAt: event.occurredAt,
    });
    state.ops.push({
      op: "DeleteByKey",
      table: "entity_projection",
      key: `schedule::${event.entity.id}`,
      entityKind: "schedule",
      ownerId: "",
    });
    state.ops.push({
      op: "DeleteByKey",
      table: "pinned_entity",
      key: `schedule/${event.entity.id}`,
    });
    return;
  }
  emitEmbeddedCanonicalEntityOps(event, state.ops);
}

export function* foldSettingsEvent(event: SettingsEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  if (options.documentProofMode !== "ledger-admitted") {
    const claim = event.payload.harnessDocumentClaim;
    const bytes = yield* reqBlobBytes(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size) {
      throw new Error(`settings harness.yaml blob ${claim.sha256} is unavailable`);
    }
    const body = decodeUtf8Strict(bytes, `settings harness.yaml blob ${claim.sha256}`);
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "document",
      key: claim.path,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        path: claim.path,
        workspaceRevision: event.workspaceRevision,
        occurredAt: event.occurredAt,
        body,
        metadata: {
          path: claim.path as DocumentState["path"],
          blobSha256: claim.sha256,
          size: docByteLength(claim.size),
          mediaType: claim.mediaType,
          policyId: claim.policyId,
          workspaceRevision: event.workspaceRevision,
        },
      },
    });
  }
  emitEmbeddedCanonicalEntityOps(event, state.ops);
}

export function* foldVerticalDeclarationEvent(
  event: VerticalDeclarationEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  if (options.documentProofMode === "ledger-admitted") return;
  const claim = event.payload.declarationDocumentClaim;
  const bytes = yield* reqBlobBytes(claim.sha256);
  if (!bytes || bytes.byteLength !== claim.size) {
    throw new Error(`vertical declaration blob ${claim.sha256} is unavailable`);
  }
  const body = decodeUtf8Strict(bytes, `vertical declaration blob ${claim.sha256}`);
  state.ops.push({
    op: "UpsertVersionedRow",
    table: "document",
    key: claim.path,
    workspaceRevision: event.workspaceRevision,
    guard: { mode: "gte", expectedRevision: event.workspaceRevision },
    row: {
      path: claim.path,
      workspaceRevision: event.workspaceRevision,
      occurredAt: event.occurredAt,
      body,
      metadata: {
        path: claim.path as DocumentState["path"],
        blobSha256: claim.sha256,
        size: docByteLength(claim.size),
        mediaType: claim.mediaType,
        policyId: claim.policyId,
        workspaceRevision: event.workspaceRevision,
      },
    },
  });
}

export function* foldRetiredPeopleEvent(
  event: RetiredPeopleEventV1,
  state: CoreFoldState,
  options: FoldOptions,
): FoldGen<void> {
  const claim = event.payload.peopleDocumentClaim;
  const bytes = yield* reqBlobBytes(claim.sha256);
  // Always validate retired People YAML when bytes are available (fixes PG drift!);
  // in strict mode, missing bytes also fail closed.
  if (bytes !== null || options.documentProofMode !== "ledger-admitted") {
    const body = decodeRetiredPeopleYamlBlob(event, bytes);
    if (options.documentProofMode !== "ledger-admitted") {
      state.ops.push({
        op: "UpsertVersionedRow",
        table: "document",
        key: claim.path,
        workspaceRevision: event.workspaceRevision,
        guard: { mode: "gte", expectedRevision: event.workspaceRevision },
        row: {
          path: claim.path,
          workspaceRevision: event.workspaceRevision,
          occurredAt: event.occurredAt,
          body,
          metadata: {
            path: claim.path as DocumentState["path"],
            blobSha256: claim.sha256,
            size: docByteLength(claim.size),
            mediaType: claim.mediaType,
            policyId: claim.policyId,
            workspaceRevision: event.workspaceRevision,
          },
        },
      });
    }
  }
}

export function* foldDocEvent(event: DocEventV1, state: CoreFoldState, options: FoldOptions): FoldGen<void> {
  if (options.documentProofMode === "ledger-admitted") return;
  for (const change of event.payload.changes) {
    const base = yield* reqDocumentMetadata(change.path, false);
    if (change.candidate === null) {
      if (
        event.payload.retirementReason === undefined ||
        (base !== undefined && change.baseBlobSha256 !== base.blobSha256)
      ) {
        throw new Error(`document retirement mismatch for ${change.path}`);
      }
      state.ops.push({
        op: "DeleteByKey",
        table: "document",
        key: change.path,
        workspaceRevision: event.workspaceRevision,
        occurredAt: event.occurredAt,
      });
      state.ops.push({
        op: "DeleteByKey",
        table: "document_history",
        key: change.path,
      });
      continue;
    }
    if (change.baseBlobSha256 !== (base?.blobSha256 ?? null)) {
      if (
        base !== undefined &&
        change.candidate.sha256 === base.blobSha256 &&
        change.candidate.size === base.size &&
        change.candidate.mediaType === base.mediaType &&
        change.policyId === base.policyId
      ) {
        continue;
      }
      if (change.baseBlobSha256 !== null || base === undefined) {
        throw new Error(`document base mismatch for ${change.path}`);
      }
    }
    const needsSearchBody =
      change.policyId === DECISION_DOCUMENT_POLICY_ID || decisionDocumentPattern.test(change.path);
    let body: string | undefined;
    if (needsSearchBody) {
      const bytes = yield* reqBlobBytes(change.candidate.sha256);
      if (!bytes || bytes.byteLength !== change.candidate.size) {
        throw new Error(`document blob ${change.candidate.sha256} is unavailable`);
      }
      body = decodeUtf8Strict(bytes, `document blob ${change.candidate.sha256}`);
    } else {
      const size = yield* reqBlobSize(change.candidate.sha256);
      if (size !== change.candidate.size) {
        throw new Error(`document blob ${change.candidate.sha256} is unavailable`);
      }
    }
    state.ops.push({ op: "DeleteByKey", table: "document_history", key: change.path });
    state.ops.push({
      op: "UpsertVersionedRow",
      table: "document",
      key: change.path,
      workspaceRevision: event.workspaceRevision,
      guard: { mode: "gte", expectedRevision: event.workspaceRevision },
      row: {
        path: change.path,
        workspaceRevision: event.workspaceRevision,
        occurredAt: event.occurredAt,
        body,
        metadata: {
          path: change.path,
          blobSha256: change.candidate.sha256,
          size: change.candidate.size,
          mediaType: change.candidate.mediaType,
          policyId: change.policyId,
          workspaceRevision: event.workspaceRevision,
        },
      },
    });
    if (needsSearchBody) {
      state.ops.push({
        op: "RefreshDerivedIndex",
        index: "decision_fts",
        key: change.path,
        workspaceRevision: event.workspaceRevision,
        payload: { path: change.path, body },
      });
    }
  }
}

export { isAgentRuntimeEvent };
