import { isAgentRuntimeEvent } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { isRetiredCiRunObservationEvent } from "@harness-anything/kernel/internal/domain/ci-run-observation-retired-event.ts";
import {
  isDecisionEvent,
  isDocEvent,
  isFactEvent,
  isMigrationImportEvent,
  isRelationEvent,
  isTaskEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  canonicalEventSchemas,
  isUnknownForwardCanonicalEventType,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { isDossierSynthesisEvent } from "@harness-anything/kernel/internal/domain/dossier-synthesis-event.ts";
import { isEntityDocumentEvent } from "@harness-anything/kernel/internal/domain/entity-document-event.ts";
import { isEntityEvent } from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { isEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { isEventShapeMigrationEvent } from "@harness-anything/kernel/internal/domain/event-shape-migration-event.ts";
import { normalizeHistoricalEvent } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { isKbDocumentEvent } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { isLedgerLayoutMigrationEvent } from "@harness-anything/kernel/internal/domain/ledger-layout-migration-event.ts";
import { isPeerRequestEvent } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { isRetiredPeopleEvent } from "@harness-anything/kernel/internal/domain/people-event.ts";
import { isPresetSnapshotUpgradeEvent } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { isScheduleEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { isSettingsEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import { isTaskBootstrapEvent } from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import { isTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import { isVerticalDeclarationEvent } from "@harness-anything/kernel/internal/domain/vertical-declaration.ts";
import type { FoldOptions, ProjectionDeltaOp, ProjectionFoldBatch, ProjectionReadRequest } from "./delta-ops.ts";
import {
  foldAgentRuntimeEvent,
  foldCrossCuttingEvent,
  foldDocEvent,
  foldEntityEvent,
  foldEntityPinEvent,
  foldRetiredPeopleEvent,
  foldScheduleEvent,
  foldSettingsEvent,
  foldVerticalDeclarationEvent,
} from "./fold-auxiliary-domains.ts";
import {
  foldDecisionEvent,
  foldFactEvent,
  foldMigrationImportEvent,
  foldPresetSnapshotUpgradeEvent,
  foldRelationEventOps,
  foldTaskBootstrapEvent,
  foldTaskEvent,
  type CoreFoldState,
} from "./fold-core-domains.ts";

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
