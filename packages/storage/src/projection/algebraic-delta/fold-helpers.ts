import { parse as parseYaml } from "yaml";
import type {
  DecisionDocumentState,
  DecisionEventV1,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { reduceDecisionDocument } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  normalizePersistedEventValue,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type { EntityVersion, EntityVersionWitness } from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import type { FactEventV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  normalizeHistoricalPresetSnapshot,
  normalizeHistoricalScheduleValue,
  withoutRetiredCloseoutOverrides,
} from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import type { MigrationImportEventV1 } from "@harness-anything/kernel/internal/domain/migration-import-event.ts";
import type { RetiredPeopleEventV1 } from "@harness-anything/kernel/internal/domain/people-event.ts";
import type { PresetSnapshotUpgradeEventV1 } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import type { RelationEventV1 } from "@harness-anything/kernel/internal/domain/relation-event.ts";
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
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { isRecord } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import { canonicalJson } from "../iso-timestamp-sql.ts";
import type {
  ArtifactEntityState,
  DispatchLifecycleGroup,
  DispatchTaskLease,
  EntityProjectionRow,
  FactReadResult,
  InboxItem,
  KbDocumentRecord,
  LeaseV1,
  PeerRequestReadResult,
  ProjectedDocumentMetadata,
  ProjectionReadRequest,
  RelationEntity,
  RuntimeInstallation,
  RuntimeSession,
  SquadRunProjectionRow,
  TaskSnapshotReadResult,
} from "./delta-ops.ts";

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
export function validateRetiredPeopleYamlBlob(event: RetiredPeopleEventV1, bytes: Uint8Array | null): string {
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
export function validateScheduleDeclarationBlob(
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
