import { storageReplayPolicy } from "@harness-anything/kernel/internal/domain/storage-replay-policy.ts";
import { materializePgEntityDeclaration } from "./pg-entity-declarations.ts";
import { artifactRetirementEntry, artifactTimelineEntry, flushPgArtifactDocuments } from "./pg-artifact-timeline.ts";
import { assertPgReadIndexReady } from "./pg-read-index-migration.ts";
import { interpretReplayDeclaration } from "../projection/entity-declaration-replay.ts";
import type { PoolClient } from "pg";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { readPgContentBlobDual } from "../postgres/pg-blob-read.ts";
import type {
  EntityProjectionRow,
  LeaseInterval,
  PinnedEntityProjectionRow,
  RuntimeInstallation,
  RuntimeSession,
  SquadRunProjectionRow,
} from "@harness-anything/kernel";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  isAgentRuntimeEvent,
  reduceRuntimeInstallation,
  reduceRuntimeSession,
  runtimeSessionId,
  runtimeSessionEntityV1,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  isEntityEvent,
  isEntityDeclarationEvent,
  contractForDeclarationEvent,
} from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { isEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { isPresetSnapshotUpgradeEvent } from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { isScheduleEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import {
  isTaskEvent,
  isDocEvent,
  isFactEvent,
  isDecisionEvent,
  isMigrationImportEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";

import {
  reduceArtifactEntityState,
  type ArtifactEntityState,
} from "@harness-anything/kernel/internal/domain/artifact-entity-state.ts";
import {
  entityKindContracts,
  requireEntityKindContract,
} from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import {
  deriveEntityProjection,
  interpretEntityValue,
  interpretEmbeddedEntityProjections,
  type InterpretedEntityProjection,
} from "@harness-anything/kernel/internal/domain/entity-kind-projection.ts";
import {
  archivedFactDocumentPreimage,
  canonicalDocumentClaims,
  canonicalDocumentRetirements,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";

import { normalizeHistoricalPresetSnapshot } from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import { reduceSquadRunProjection } from "../projection/rebuildable-task-projection-squad-runs.ts";
import { putPgProjectionValue, deletePgProjectionValue, getPgProjectionValue } from "./pg-projection-values.ts";
import { getActivePgProjectionValueBuffer } from "./pg-projection-value-buffer.ts";
import { getActivePgDocumentPointerBuffer, pgDocumentOps } from "./pg-document-pointer-buffer.ts";
import { getActivePgTaskSnapshotBuffer } from "./pg-task-snapshot-buffer.ts";
import { refreshPgDecisionSearch } from "./pg-decision-search.ts";
import type { PgProjectionEventInput, PgProjectionScope } from "./pg-task-event-materialize.ts";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel";
import {
  activeMaterializationHolds,
  evaluateOrdinaryDecisionConvergence,
  materializationEntityRef,
  terminalDecisionMaterializationStates,
  type MaterializationEntityState,
  type MaterializationRelation,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";

function twoSegmentPrefix(path: string): string | null {
  const first = path.indexOf("/");
  if (first <= 0) return null;
  const second = path.indexOf("/", first + 1);
  if (second <= first + 1) return null;
  return path.slice(0, second + 1);
}

function unsetMapEntry<Key, Value>(map: Map<Key, Value>, key: Key): boolean {
  return Reflect.apply(Map.prototype.delete, map, [key]) as boolean;
}

function unsetSetMember<Value>(set: Set<Value>, member: Value): boolean {
  return Reflect.apply(Set.prototype.delete, set, [member]) as boolean;
}

/**
 * Lightweight in-memory tracker used during `rebuildPgProjectionStream` to avoid redundant
 * `document-history` prefix scans and no-op `materialization-hold` deletes/probes.
 */
export class PgRebuildMaterializationTracker {
  private readonly documentHistoryPaths = new Set<string>();
  private readonly documentHistoryByPrefix2 = new Map<string, number>();
  private readonly heldRelationOwners = new Map<string, Set<string>>();
  private readonly heldOwnerCounts = new Map<string, number>();
  private relationDataPresent = false;

  markRelationDataPresent(): void {
    this.relationDataPresent = true;
  }

  hasRelationData(): boolean {
    return this.relationDataPresent;
  }

  addDocumentHistoryPath(path: string): void {
    if (this.documentHistoryPaths.has(path)) return;
    this.documentHistoryPaths.add(path);
    const prefix2 = twoSegmentPrefix(path);
    if (prefix2 !== null)
      this.documentHistoryByPrefix2.set(prefix2, (this.documentHistoryByPrefix2.get(prefix2) ?? 0) + 1);
  }

  deleteDocumentHistoryPath(path: string): void {
    if (!unsetSetMember(this.documentHistoryPaths, path)) return;
    const prefix2 = twoSegmentPrefix(path);
    if (prefix2 !== null) {
      const next = (this.documentHistoryByPrefix2.get(prefix2) ?? 0) - 1;
      if (next <= 0) unsetMapEntry(this.documentHistoryByPrefix2, prefix2);
      else this.documentHistoryByPrefix2.set(prefix2, next);
    }
  }

  hasAnyDocumentHistory(): boolean {
    return this.documentHistoryPaths.size > 0;
  }

  hasDocumentHistoryPath(path: string): boolean {
    return this.documentHistoryPaths.has(path);
  }

  matchesDocumentHistoryPrefix(prefix: string, subtree: boolean): boolean {
    if (this.documentHistoryPaths.size === 0) return false;
    if (!subtree) return this.documentHistoryPaths.has(prefix);
    const prefix2 = twoSegmentPrefix(prefix);
    if (prefix2 === prefix) return (this.documentHistoryByPrefix2.get(prefix) ?? 0) > 0;
    for (const candidate of this.documentHistoryPaths) {
      if (candidate === prefix || candidate.startsWith(prefix)) return true;
    }
    return false;
  }

  hasHoldForRelation(relationId: string): boolean {
    return this.heldRelationOwners.has(relationId);
  }

  hasHoldForOwner(ownerRef: string): boolean {
    return (this.heldOwnerCounts.get(ownerRef) ?? 0) > 0;
  }

  clearRelationHolds(relationId: string): void {
    const owners = this.heldRelationOwners.get(relationId);
    if (!owners) return;
    for (const owner of owners) {
      const next = (this.heldOwnerCounts.get(owner) ?? 0) - 1;
      if (next <= 0) unsetMapEntry(this.heldOwnerCounts, owner);
      else this.heldOwnerCounts.set(owner, next);
    }
    unsetMapEntry(this.heldRelationOwners, relationId);
  }

  addRelationHold(relationId: string, ownerRef: string): void {
    let owners = this.heldRelationOwners.get(relationId);
    if (!owners) {
      owners = new Set();
      this.heldRelationOwners.set(relationId, owners);
    }
    if (owners.has(ownerRef)) return;
    owners.add(ownerRef);
    this.heldOwnerCounts.set(ownerRef, (this.heldOwnerCounts.get(ownerRef) ?? 0) + 1);
  }
}

/** Extend the A3 transaction with the remaining port read models; reducers stay in their shared owners. */
export async function materializePgQueryModels(
  client: PoolClient,
  scope: PgProjectionScope,
  input: PgProjectionEventInput,
  snapshot: TaskLifecycleSnapshot | null,
): Promise<void> {
  const event = input.event,
    revision = event.workspaceRevision,
    sourcePath = `event:${event.opId}`,
    tracker = input.rebuildMaterialization,
    valueBuffer = getActivePgProjectionValueBuffer(client, scope);
  const put = (model: string, id: string, value: unknown, owner = "") =>
    putPgProjectionValue(client, scope, model, id, owner, revision, value);
  const get = <Value>(model: string, id: string, owner = "") =>
    getPgProjectionValue<Value>(client, scope, model, id, owner);
  const drop = (model: string, id: string, owner = "") => deletePgProjectionValue(client, scope, model, id, owner);
  const entityRow = async (
    projection: InterpretedEntityProjection | null,
    currentVersion: EntityProjectionRow["currentVersion"] = revision,
  ) => {
    if (!projection) return;
    await put(
      `entity:${projection.kind}`,
      projection.id,
      {
        kind: projection.kind,
        id: projection.id,
        ownerId: projection.ownerId,
        workspaceRevision: revision,
        freshness: "current",
        currentVersion,
        value: projection.value,
      } satisfies EntityProjectionRow,
      projection.ownerId ?? "",
    );
  };
  const isDeletedSchedule = isScheduleEvent(event) && "declarationDocumentRetirement" in event.payload;
  if (isDeletedSchedule) {
    await drop("entity:schedule", event.entity.id);
  } else {
    for (const contract of entityKindContracts)
      for (const projection of interpretEmbeddedEntityProjections(contract, event)) await entityRow(projection);
  }
  if (isMigrationImportEvent(event) && event.payload.entity.kind === "execution") {
    const value = event.payload.entity.execution,
      contract = requireEntityKindContract("execution");
    await entityRow(
      deriveEntityProjection(
        contract,
        { kind: contract.kind, id: value.executionId, value: { ...value } },
        revision,
        sourcePath,
      ),
    );
  }

  if (isEntityEvent(event)) {
    await materializePgEntityDeclaration(client, scope, event, input.projectionMetaWatermark);
    const { entityKind, entityId } = event.payload,
      model = `entity:${entityKind}`;
    await put(
      `artifact:${entityKind}`,
      entityId,
      reduceArtifactEntityState(await get<ArtifactEntityState>(`artifact:${entityKind}`, entityId), event),
    );
    if (event.type === "entity_deleted") await drop(model, entityId);
    else if (event.type === "agent_retired") {
      const current = await get<EntityProjectionRow>(model, entityId);
      if (current)
        await put(model, entityId, {
          ...current,
          workspaceRevision: revision,
          value: {
            ...current.value,
            lifecycleState: "retired",
            retirement: {
              retiredAt: event.payload.retiredAt,
              reason: event.payload.reason,
              ...(event.payload.successor === undefined ? {} : { successor: event.payload.successor }),
            },
          },
        });
    } else if (isEntityDeclarationEvent(event)) {
      const contract = contractForDeclarationEvent(event);
      let raw: unknown;
      if (event.type === "entity_reference_declared") raw = event.payload.descriptor;
      else {
        const bytes = await input.readContentBlob?.(event.payload.declarationDocumentClaim.sha256);
        if (!bytes)
          throw new Error(`entity declaration blob ${event.payload.declarationDocumentClaim.sha256} is unavailable`);
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      }
      const entity =
        event.type === "entity_reference_declared"
          ? interpretEntityValue(contract, raw)
          : interpretReplayDeclaration(contract, raw, entityId);
      if (entity === null) {
        await put(model, entityId, {
          kind: entityKind,
          id: entityId,
          ownerId: null,
          workspaceRevision: revision,
          freshness: "unknown",
          currentVersion: null,
          value: raw,
        });
      }
      const projection = entity === null ? null : deriveEntityProjection(contract, entity, revision, sourcePath);
      await entityRow(
        projection,
        event.type === "entity_reference_declared"
          ? `reference:${event.payload.declaredContentVersion ?? "unobserved"}`
          : event.type === "entity_content_observed" || event.type === "entity_updated"
            ? event.payload.observedContentVersion
            : revision,
      );
    } else {
      const current = await get<EntityProjectionRow>(model, entityId);
      if (current)
        await put(model, entityId, {
          ...current,
          workspaceRevision: revision,
          freshness: "orphaned",
          currentVersion: null,
        });
    }
  }
  const pin = (entityRef: string) =>
    put("pin", entityRef, {
      entityRef,
      pinnedAt: event.occurredAt,
      pinnedBy: event.actor.principal.personId,
    } satisfies PinnedEntityProjectionRow);
  if (isEntityPinEvent(event)) {
    if (event.actor.principal.personId) {
      if (event.type === "entity_pinned") await pin(event.payload.entityRef);
      else await drop("pin", event.payload.entityRef);
    }
  } else if (
    isDecisionEvent(event) &&
    (event.type === "decision_accepted" ||
      event.type === "decision_rejected" ||
      event.type === "decision_superseded" ||
      event.type === "decision_retired")
  ) {
    await drop("pin", `decision/${event.decisionId}`);
  } else if (isDeletedSchedule) {
    await drop("pin", `schedule/${event.entity.id}`);
  } else if (isMigrationImportEvent(event)) {
    if (snapshot?.task?.pinned) {
      const entityRef = `task/${snapshot.task.taskId}`;
      if (!(await get<PinnedEntityProjectionRow>("pin", entityRef))) await pin(entityRef);
    }
  } else if (snapshot?.task && !isPresetSnapshotUpgradeEvent(event)) {
    if (snapshot.task.pinned) await pin(`task/${snapshot.task.taskId}`);
    else await drop("pin", `task/${snapshot.task.taskId}`);
  }

  if (isAgentRuntimeEvent(event)) {
    if (event.type === "runtime_dispatch_requested") {
      const payload = event.payload as typeof event.payload & { readonly idempotencyKey?: string },
        key = payload.dispatchKey ?? payload.idempotencyKey;
      // Keep each revision and its readers: lookup selects the first visible dispatch,
      // including when several historical events carry the same normalized key. The pre-rename
      // `idempotencyKey` spelling lands in the same column.
      if (key !== undefined) await put("runtime-dispatch-key", key, revision, String(revision));
    }
    const installation = reduceRuntimeInstallation(
      event.type === "runtime_installation_observed"
        ? await get<RuntimeInstallation>("runtime-installation", event.payload.installationId)
        : null,
      event,
    );
    if (installation) await put("runtime-installation", installation.installationId, installation);
    const id = runtimeSessionId(event);
    if (id) {
      const session = reduceRuntimeSession(
        await get<RuntimeSession>("runtime-session", id),
        event,
        storageReplayPolicy.defaultValue.runtime,
      );
      if (session) {
        await put("runtime-session", id, session);
        const contract = entityKindContracts.find(({ kind }) => kind === "runtime-session")!;
        await entityRow(
          deriveEntityProjection(
            contract,
            interpretEntityValue(contract, runtimeSessionEntityV1(session)),
            revision,
            sourcePath,
          ),
        );
      }
    }
    const runId =
      event.type === "runtime_squad_run_observed"
        ? event.payload.squadRunId
        : event.type === "runtime_dispatch_requested"
          ? event.payload.squadRun?.squadRunId
          : undefined;
    if (runId) {
      const run = reduceSquadRunProjection(await get<SquadRunProjectionRow>("squad-run", runId), event);
      if (run) await put("squad-run", runId, run);
    }
  }

  const docs = pgDocumentOps(client, scope, revision, input.readContentBlob);
  for (const claim of canonicalDocumentClaims(event)) {
    const carried = isDocEvent(event)
      ? event.payload.changes
      : "carriedDocumentClaims" in event.payload
        ? (event.payload.carriedDocumentClaims ?? [])
        : [];
    const policyId =
      (claim as { readonly policyId?: string }).policyId ?? carried.find(({ path }) => path === claim.path)?.policyId;
    const document = await docs.fromClaim(claim, policyId);
    // Lifecycle settlement moves descriptors between active/history atomically. A
    // document edit cannot restore its owner; terminal edits settle below instead.
    if (!isDocEvent(event) && (!tracker || tracker.hasDocumentHistoryPath(claim.path))) {
      await docs.drop("document-history", claim.path);
      tracker?.deleteDocumentHistoryPath(claim.path);
    }
    await docs.put("document", claim.path, document);
    const artifact = artifactTimelineEntry(scope, claim.path, document, event.occurredAt);
    if (artifact !== null) {
      if (input.artifacts) input.artifacts.set(claim.path, artifact);
      else await flushPgArtifactDocuments(client, scope, [artifact]);
    }
  }
  for (const retirement of canonicalDocumentRetirements(event)) {
    const historicalClaim = documentClaimForPath(event, retirement.path),
      historical = historicalClaim
        ? await docs.fromExactClaim(historicalClaim)
        : await docs.get("document", retirement.path);
    const owner = materializationOwnerForPath(retirement.path),
      state = owner ? await pgMaterializationEntityState(client, scope, owner) : null;
    if (state && !isDocEvent(event) && (await pgMaterializationHeld(client, scope, state))) {
      if (historical) await docs.put("document", retirement.path, historical);
      continue;
    }
    if (historical && state && !isDocEvent(event)) {
      await docs.put("document-history", retirement.path, historical);
      tracker?.addDocumentHistoryPath(retirement.path);
    } else if (!tracker || tracker.hasDocumentHistoryPath(retirement.path)) {
      await docs.drop("document-history", retirement.path);
      tracker?.deleteDocumentHistoryPath(retirement.path);
    }
    await docs.drop("document", retirement.path);
    const artifact = artifactRetirementEntry(retirement.path);
    if (artifact !== null) {
      if (input.artifacts) input.artifacts.set(retirement.path, artifact);
      else await flushPgArtifactDocuments(client, scope, [artifact]);
    }
  }
  if (isFactEvent(event) && event.type !== "fact_archived") {
    const supersededDocument = event.payload.supersededFactsDocumentClaim;
    if (supersededDocument && !event.payload.supersededFactsDocumentRetirement) {
      const historical = await docs.fromExactClaim(supersededDocument),
        owner = materializationOwnerForPath(supersededDocument.path),
        state = owner ? await pgMaterializationEntityState(client, scope, owner) : null;
      if (state && (await pgMaterializationHeld(client, scope, state))) {
        if (!tracker || tracker.hasDocumentHistoryPath(supersededDocument.path)) {
          await docs.drop("document-history", supersededDocument.path);
          tracker?.deleteDocumentHistoryPath(supersededDocument.path);
        }
        await docs.put("document", supersededDocument.path, historical);
      } else {
        await docs.put("document-history", supersededDocument.path, historical);
        tracker?.addDocumentHistoryPath(supersededDocument.path);
        await docs.drop("document", supersededDocument.path);
        const artifact = artifactRetirementEntry(supersededDocument.path);
        if (artifact !== null) {
          if (input.artifacts) input.artifacts.set(supersededDocument.path, artifact);
          else await flushPgArtifactDocuments(client, scope, [artifact]);
        }
      }
    }
  }
  await settlePgTerminalMaterialization(client, scope, event, tracker, input.blobStore);
  if ("presetSnapshotClaim" in event.payload) {
    const claim = event.payload.presetSnapshotClaim as { readonly digest: string; readonly sha256: string },
      bytes = await input.readContentBlob?.(claim.sha256);
    if (!bytes) throw new Error(`preset snapshot blob ${claim.sha256} is unavailable`);
    await put(
      "preset",
      claim.digest,
      normalizeHistoricalPresetSnapshot(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))),
    );
  }
  if (isTaskEvent(event)) {
    const openIntervals = async (executionId: string): Promise<readonly LeaseInterval[]> => {
      if (valueBuffer) return valueBuffer.listOpenLeaseIntervals(client, scope, event.taskId, executionId);
      await assertPgReadIndexReady(client, scope, "lease-interval");
      const rows = await client.query<{ value: string }>(
        `SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
          AND model='lease-interval' AND owner_id=$4 AND execution_id=$5 AND interval_open
          AND (cardinality($6::text[])=0 OR readers && $6::text[]) ORDER BY order_revision`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, event.taskId, executionId, [...(scope.readers ?? [])]],
      );
      return rows.rows.map(({ value }) => JSON.parse(value) as LeaseInterval);
    };
    if (event.type === "execution_started") {
      const lease = event.payload.lease;
      await put(
        "lease-interval",
        String(revision),
        {
          taskId: event.taskId,
          executionId: lease.executionId,
          acquiredRevision: revision,
          releasedRevision: null,
          holder: { taskId: lease.taskId, executionId: lease.executionId, actor: lease.actor, source: lease.source },
          previousHolder: event.payload.previousHolder,
          leaseExpiresAt: event.payload.leaseExpiresAt,
          reason: event.payload.reason,
        } satisfies LeaseInterval,
        event.taskId,
      );
    } else if (event.type === "execution_stewardship_transferred") {
      const lease = event.payload.lease;
      for (const interval of await openIntervals(lease.executionId))
        await put(
          "lease-interval",
          String(interval.acquiredRevision),
          { ...interval, releasedRevision: revision },
          event.taskId,
        );
      await put(
        "lease-interval",
        String(revision),
        {
          taskId: event.taskId,
          executionId: lease.executionId,
          acquiredRevision: revision,
          releasedRevision: null,
          holder: { taskId: lease.taskId, executionId: lease.executionId, actor: lease.actor, source: lease.source },
          previousHolder: event.payload.previousHolder,
          leaseExpiresAt: event.payload.leaseExpiresAt,
          reason: event.payload.mode === "offline_takeover" ? "ttl_expired_takeover" : "same_principal_reconnect",
        } satisfies LeaseInterval,
        event.taskId,
      );
    } else if (event.type === "lease_renewed") {
      for (const interval of await openIntervals(event.payload.lease.executionId))
        await put(
          "lease-interval",
          String(interval.acquiredRevision),
          { ...interval, leaseExpiresAt: event.payload.lease.expiresAt },
          event.taskId,
        );
    } else if (
      (event.type === "execution_submitted" && event.payload.supersedesSubmissionId === undefined) ||
      event.type === "lease_released" ||
      event.type === "task_completion_generation_retired"
    ) {
      for (const interval of await openIntervals(event.payload.execution.executionId))
        await put(
          "lease-interval",
          String(interval.acquiredRevision),
          { ...interval, releasedRevision: revision },
          event.taskId,
        );
    }
  }
}

function materializationOwnerForPath(path: string): string | null {
  const fact = /^facts\/(F-[0-9A-HJKMNP-TV-Z]{8})\.md$/u.exec(path)?.[1],
    decision = /^decisions\/decision-([^/]+)\//u.exec(path)?.[1];
  return fact ? `fact/${fact}` : decision ? `decision/${decision}` : null;
}

async function pgMaterializationEntityState(
  client: PoolClient,
  scope: PgProjectionScope,
  ref: string,
): Promise<MaterializationEntityState | null> {
  const [kind, id] = ref.split("/"),
    parameters = [scope.tenantId, scope.projectId, scope.policyEpoch, id];
  if (kind === "decision") {
    const result = await client.query<{ state: string; decision_class: string }>(
      "SELECT value->>'state' AS state, COALESCE(value->>'decisionClass', 'ordinary') AS decision_class FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4",
      parameters,
    );
    return result.rows[0]
      ? {
          ref,
          kind,
          state: result.rows[0].state,
          decisionClass: result.rows[0].decision_class as "ordinary" | "standing_policy",
        }
      : null;
  }
  if (kind === "task") {
    const taskBuffer = getActivePgTaskSnapshotBuffer(client, scope);
    if (taskBuffer) {
      const buffered = await taskBuffer.materializationState(client, id!);
      return buffered ? { ref, kind, state: buffered.state as string } : null;
    }
    const result = await client.query<{ state: string }>(
      "SELECT CASE WHEN snapshot #>>'{task,packageDisposition}'='archived' THEN 'archived' ELSE snapshot #>>'{task,status}' END AS state FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
      parameters,
    );
    return result.rows[0] ? { ref, kind, state: result.rows[0].state } : null;
  }
  if (kind !== "fact") return null;
  const result = await client.query<{ archived: boolean }>(
    "SELECT (value->>'archived')::boolean AS archived FROM ha_facts WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND fact_id=$4",
    parameters,
  );
  if (!result.rows[0]) return null;
  const supersedes = await client.query(
    "SELECT 1 FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND target_ref=$4 AND relation_type='supersedes-fact' AND relation_state='active' LIMIT 1",
    [scope.tenantId, scope.projectId, scope.policyEpoch, ref],
  );
  return {
    ref,
    kind,
    state: result.rows[0].archived ? "archived" : supersedes.rows.length ? "superseded_fact" : "standing",
  };
}

async function pgIncidentMaterializationRelations(client: PoolClient, scope: PgProjectionScope, ref: string) {
  const result = await client.query<{
    relation_id: string;
    source_ref: string;
    target_ref: string;
    relation_type: MaterializationRelation["type"];
    relation_state: string;
  }>(
    `SELECT relation_id,source_ref,target_ref,relation_type,relation_state FROM ha_relations
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
       AND ((source_ref COLLATE "C"=$4 OR (source_ref COLLATE "C">=$5 AND source_ref COLLATE "C"<$6))
         OR (target_ref COLLATE "C"=$4 OR (target_ref COLLATE "C">=$5 AND target_ref COLLATE "C"<$6)))`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, ref, `${ref}/`, `${ref}0`],
  );
  return result.rows.map((row) => ({
    relationId: row.relation_id,
    source: row.source_ref,
    target: row.target_ref,
    type: row.relation_type,
    state: row.relation_state,
  }));
}

async function pgMaterializationNeighborhood(
  client: PoolClient,
  scope: PgProjectionScope,
  entity: MaterializationEntityState,
) {
  const relations = await pgIncidentMaterializationRelations(client, scope, entity.ref),
    states = new Map<string, MaterializationEntityState>([[entity.ref, entity]]);
  for (const ref of new Set(
    relations.flatMap(({ source, target }) => [source, target]).map(materializationEntityRef),
  )) {
    if (states.has(ref)) continue;
    const state = await pgMaterializationEntityState(client, scope, ref);
    if (state) states.set(ref, state);
  }
  return { relations, states };
}

async function pgMaterializationHeld(client: PoolClient, scope: PgProjectionScope, entity: MaterializationEntityState) {
  const { relations, states } = await pgMaterializationNeighborhood(client, scope, entity);
  return activeMaterializationHolds(entity, relations, states).length > 0;
}

async function pgOrdinaryDecisionConverged(
  client: PoolClient,
  scope: PgProjectionScope,
  entity: MaterializationEntityState,
) {
  const { relations, states } = await pgMaterializationNeighborhood(client, scope, entity);
  return evaluateOrdinaryDecisionConvergence(entity, relations, states).converged;
}

/** Endpoint lifecycle and relation updates unlock only their indexed neighborhood, in the accepting transaction. */
async function settlePgTerminalMaterialization(
  client: PoolClient,
  scope: PgProjectionScope,
  event: PersistedCanonicalEventV1,
  tracker?: PgRebuildMaterializationTracker,
  blobStore?: ContentBlobStore,
) {
  const changed = new Set<string>();
  if (isFactEvent(event)) changed.add(`fact/${event.factId}`);
  if (isDecisionEvent(event)) changed.add(`decision/${event.decisionId}`);
  if (isTaskEvent(event)) changed.add(`task/${event.taskId}`);
  if (event.schema === "entity-document-event/v1")
    for (const ref of event.payload.entityRefs) changed.add(materializationEntityRef(ref));
  const relationIds =
    event.schema === "relation-event/v1"
      ? [event.relationId, ...(event.type === "relation_replaced" ? [event.payload.previousRelationId] : [])]
      : isDecisionEvent(event) &&
          (event.type === "decision_relation_retired" || event.type === "decision_relation_replaced")
        ? [
            event.payload.relationId,
            ...(event.type === "decision_relation_replaced" ? [event.payload.replacement.relation_id] : []),
          ]
        : [];
  if (relationIds.length) {
    const rows = await client.query<{ source_ref: string; target_ref: string }>(
      "SELECT source_ref,target_ref FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=ANY($4::text[])",
      [scope.tenantId, scope.projectId, scope.policyEpoch, relationIds],
    );
    for (const row of rows.rows)
      for (const ref of [row.source_ref, row.target_ref]) changed.add(materializationEntityRef(ref));
  }
  if (event.schema === "doc-event/v1") {
    for (const { path } of event.payload.changes) {
      const owner = materializationOwnerForPath(path);
      if (owner) changed.add(owner);
    }
    const packages = [
      ...new Set(
        event.payload.changes
          .filter(({ path }) => path.startsWith("tasks/"))
          .map(({ path }) => path.split("/").slice(0, 2).join("/")),
      ),
    ];
    const taskBuffer = getActivePgTaskSnapshotBuffer(client, scope);
    if (packages.length && taskBuffer) {
      for (const taskId of await taskBuffer.terminalTaskIdsInPackages(client, packages)) changed.add(`task/${taskId}`);
    } else if (packages.length) {
      const rows = await client.query<{ task_id: string }>(
        `SELECT task_id FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
         AND package_path=ANY($4::text[]) AND
         (task_status IN ('done','cancelled') OR task_package_disposition='archived')`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, packages],
      );
      for (const { task_id } of rows.rows) changed.add(`task/${task_id}`);
    }
    // Content-only events do not change lifecycle or relations. Existing holds are
    // already current; terminal owners settle history and done Tasks refresh package revisions.
    await settlePgMaterializationCandidates(
      client,
      scope,
      [...changed],
      event.workspaceRevision,
      false,
      undefined,
      tracker,
      blobStore,
    );
    return;
  }
  if (isFactEvent(event) && event.payload.supersedes) changed.add(event.payload.supersedes.factRef);
  if (tracker && !tracker.hasRelationData()) {
    await settlePgMaterializationCandidates(
      client,
      scope,
      [...changed],
      event.workspaceRevision,
      true,
      undefined,
      tracker,
      blobStore,
    );
    return;
  }
  const { candidates, states } = await refreshPgMaterializationHolds(
    client,
    scope,
    [...changed],
    event.workspaceRevision,
    tracker,
  );
  await settlePgMaterializationCandidates(
    client,
    scope,
    candidates,
    event.workspaceRevision,
    true,
    states,
    tracker,
    blobStore,
  );
}

async function refreshPgMaterializationHolds(
  client: PoolClient,
  scope: PgProjectionScope,
  refs: readonly string[],
  revision: number,
  tracker?: PgRebuildMaterializationTracker,
): Promise<{
  readonly candidates: readonly string[];
  readonly states: ReadonlyMap<string, MaterializationEntityState>;
}> {
  const edges = new Map<string, Awaited<ReturnType<typeof pgIncidentMaterializationRelations>>[number]>(),
    candidates = new Set(refs),
    states = new Map<string, MaterializationEntityState>();
  for (const ref of refs)
    for (const edge of await pgIncidentMaterializationRelations(client, scope, ref)) edges.set(edge.relationId, edge);
  for (const edge of edges.values()) {
    const entityRefs = [...new Set([edge.source, edge.target].map(materializationEntityRef))];
    for (const ref of entityRefs) {
      candidates.add(ref);
      if (states.has(ref)) continue;
      const state = await pgMaterializationEntityState(client, scope, ref);
      if (state) states.set(ref, state);
    }
    const nextHoldRefs = entityRefs.filter((ref) => {
      const state = states.get(ref);
      return Boolean(state && activeMaterializationHolds(state, [edge], states).length);
    });
    if (!tracker || tracker.hasHoldForRelation(edge.relationId)) {
      await client.query(
        "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='materialization-hold' AND entity_id=$4",
        [scope.tenantId, scope.projectId, scope.policyEpoch, edge.relationId],
      );
      tracker?.clearRelationHolds(edge.relationId);
    }
    for (const ref of nextHoldRefs) {
      await putPgProjectionValue(client, scope, "materialization-hold", edge.relationId, ref, revision, {});
      tracker?.addRelationHold(edge.relationId, ref);
    }
  }
  return { candidates: [...candidates], states };
}

async function settlePgMaterializationCandidates(
  client: PoolClient,
  scope: PgProjectionScope,
  candidates: readonly string[],
  revision: number,
  restoreNonterminal = true,
  knownStates?: ReadonlyMap<string, MaterializationEntityState>,
  tracker?: PgRebuildMaterializationTracker,
  blobStore?: ContentBlobStore,
) {
  const taskBuffer = getActivePgTaskSnapshotBuffer(client, scope),
    documents = getActivePgDocumentPointerBuffer(client, scope);
  for (const ref of candidates) {
    const state = knownStates?.get(ref) ?? (await pgMaterializationEntityState(client, scope, ref));
    if (!state) continue;
    const terminalState =
        state.kind === "fact"
          ? ["archived", "superseded_fact"].includes(state.state)
          : state.kind === "decision"
            ? (terminalDecisionMaterializationStates as readonly string[]).includes(state.state)
            : ["archived", "cancelled"].includes(state.state),
      candidateOrdinary =
        state.kind === "decision" && state.state === "in_effect" && state.decisionClass === "ordinary";
    if (
      !terminalState &&
      !candidateOrdinary &&
      !restoreNonterminal &&
      !(state.kind === "task" && state.state === "done")
    )
      continue;
    const held = tracker
      ? tracker.hasHoldForOwner(ref)
      : (
          await client.query(
            "SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='materialization-hold' AND owner_id=$4 LIMIT 1",
            [scope.tenantId, scope.projectId, scope.policyEpoch, ref],
          )
        ).rows.length > 0;
    const terminal =
      terminalState || (candidateOrdinary && !held && (await pgOrdinaryDecisionConverged(client, scope, state)));
    // Incremental convergence must publish the same decision-search readiness as a cold rebuild.
    if (candidateOrdinary && terminal && !tracker)
      await refreshPgDecisionSearch(client, scope, ref.slice("decision/".length), true, blobStore);
    const active = !terminal || held,
      model = active ? "document-history" : "document",
      needsDocumentRevisionRefresh = active && (terminal || (state.kind === "task" && state.state === "done"));
    if (active && !needsDocumentRevisionRefresh && tracker && !tracker.hasAnyDocumentHistory()) continue;
    let prefix = state.kind === "decision" ? `decisions/decision-${ref.slice(9)}/` : `facts/${ref.slice(5)}.md`;
    if (state.kind === "task") {
      const packagePath = taskBuffer
        ? await taskBuffer.packagePath(client, ref.slice(5))
        : (
            await client.query<{ package_path: string }>(
              "SELECT package_path FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
              [scope.tenantId, scope.projectId, scope.policyEpoch, ref.slice(5)],
            )
          ).rows[0]?.package_path;
      if (!packagePath) continue;
      prefix = `${packagePath}/`;
    }
    const subtree = state.kind !== "fact";
    if (documents) {
      if (needsDocumentRevisionRefresh) await documents.refreshRevision(client, prefix, subtree, revision);
      if (active && tracker && !tracker.matchesDocumentHistoryPrefix(prefix, subtree)) continue;
      for (const { path, pointer } of await documents.list(client, model, prefix, subtree)) {
        await documents.put(client, scope, active ? "document" : "document-history", path, revision, pointer);
        await documents.erase(model, path);
        if (active) tracker?.deleteDocumentHistoryPath(path);
        else tracker?.addDocumentHistoryPath(path);
      }
      continue;
    }
    if (needsDocumentRevisionRefresh) {
      if (subtree)
        await client.query(
          `UPDATE ha_projection_values SET workspace_revision=$6 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
          AND model='document' AND owner_id='' AND entity_id COLLATE "C">=$4 AND entity_id COLLATE "C"<$5 AND workspace_revision<$6`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, prefix, `${prefix.slice(0, -1)}0`, revision],
        );
      else
        await client.query(
          `UPDATE ha_projection_values SET workspace_revision=$5 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
          AND model='document' AND owner_id='' AND entity_id=$4 AND workspace_revision<$5`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, prefix, revision],
        );
    }
    if (active && tracker && !tracker.matchesDocumentHistoryPrefix(prefix, subtree)) continue;
    const modelLiteral = active ? "'document-history'" : "'document'",
      rows = subtree
        ? await client.query<{ entity_id: string; value: string }>(
            `SELECT entity_id,value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
              AND model=${modelLiteral} AND owner_id='' AND entity_id COLLATE "C">=$4 AND entity_id COLLATE "C"<$5`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, prefix, `${prefix.slice(0, -1)}0`],
          )
        : await client.query<{ entity_id: string; value: string }>(
            `SELECT entity_id,value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
              AND model=${modelLiteral} AND owner_id='' AND entity_id=$4`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, prefix],
          );
    for (const row of rows.rows) {
      await putPgProjectionValue(
        client,
        scope,
        active ? "document" : "document-history",
        row.entity_id,
        "",
        revision,
        JSON.parse(row.value),
      );
      await deletePgProjectionValue(client, scope, model, row.entity_id);
      if (active) tracker?.deleteDocumentHistoryPath(row.entity_id);
      else tracker?.addDocumentHistoryPath(row.entity_id);
    }
  }
}

/** Upgrade derived membership; one-time legacy descriptor recovery streams retained declarations. */
export async function initializePgTerminalMaterialization(
  client: PoolClient,
  scope: PgProjectionScope,
  revision: number,
  tracker?: PgRebuildMaterializationTracker,
  blobStore?: ContentBlobStore,
): Promise<void> {
  if (!(await getPgProjectionValue(client, scope, "materialization-index", "v2"))) {
    const taskBuffer = getActivePgTaskSnapshotBuffer(client, scope),
      rows = await client.query<{ ref: string }>(
        `SELECT 'fact/'||fact_id AS ref FROM ha_facts WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      UNION ALL SELECT 'decision/'||decision_id FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3${
        taskBuffer
          ? ""
          : `
      UNION ALL SELECT 'task/'||task_id FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3`
      }`,
        [scope.tenantId, scope.projectId, scope.policyEpoch],
      );
    const refs = [
        ...rows.rows.map(({ ref }) => ref),
        ...(taskBuffer ? (await taskBuffer.listTaskIds(client)).map((taskId) => `task/${taskId}`) : []),
      ],
      { candidates, states } = await refreshPgMaterializationHolds(client, scope, refs, revision, tracker);
    await settlePgMaterializationCandidates(client, scope, candidates, revision, true, states, tracker);
    await putPgProjectionValue(client, scope, "materialization-index", "v2", "", revision, { version: 2 });
  }
  if (await getPgProjectionValue(client, scope, "materialization-index", "history-v1")) return;
  const documents = getActivePgDocumentPointerBuffer(client, scope);
  let missing = await client.query<{ fact_id: string; workspace_revision: string; readers: string[] }>(
    `SELECT f.fact_id,f.workspace_revision,f.readers FROM ha_facts AS f
      WHERE f.tenant_id=$1 AND f.project_id=$2 AND f.policy_epoch=$3 AND f.value->>'archived'='true'
      AND NOT EXISTS (SELECT 1 FROM ha_projection_values AS d WHERE d.tenant_id=f.tenant_id
        AND d.project_id=f.project_id AND d.policy_epoch=f.policy_epoch AND d.owner_id=''
        AND d.model IN ('document','document-history') AND d.entity_id='facts/'||f.fact_id||'.md')`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  if (documents) {
    const unresolved: (typeof missing.rows)[number][] = [];
    for (const row of missing.rows) {
      const path = `facts/${row.fact_id}.md`;
      if (
        !(await documents.get(client, "document", path, undefined)) &&
        !(await documents.get(client, "document-history", path, undefined))
      )
        unresolved.push(row);
    }
    // Safety boundary: legacy archived-Fact recovery restores document rows with full bodies in
    // SQL, so buffered documents are written first when a recovery is actually needed.
    if (unresolved.length > 0) await documents.flush(client);
    missing = { ...missing, rows: unresolved };
  }
  const pending = new Map<
    string,
    { factId: string; readers: string[]; events: PersistedCanonicalEventV1[]; resolved: boolean }
  >();
  const restore = async (
    factId: string,
    readers: string[],
    preimage: NonNullable<ReturnType<typeof archivedFactDocumentPreimage>>,
  ) => {
    const blobBytes = await readPgContentBlobDual(client, scope, preimage.document.blobSha256, blobStore);
    if (!blobBytes) throw new Error(`projection document blob ${preimage.document.blobSha256} is unavailable`);
    const held = await client.query(
      "SELECT 1 FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='materialization-hold' AND owner_id=$4 LIMIT 1",
      [scope.tenantId, scope.projectId, scope.policyEpoch, `fact/${factId}`],
    );
    const targetModel = held.rows.length ? "document" : "document-history";
    await putPgProjectionValue(
      client,
      { ...scope, readers: readers },
      targetModel,
      preimage.document.path,
      "",
      preimage.retiredAt,
      {
        ...preimage.document,
        body: new TextDecoder("utf-8", { fatal: true }).decode(blobBytes),
      },
    );
    if (targetModel === "document-history") tracker?.addDocumentHistoryPath(preimage.document.path);
  };
  for (const row of missing.rows) {
    const history = await client.query<{ event_json: string }>(
        `SELECT e.event_json FROM ha_event_entity_refs AS r JOIN ha_events AS e
          ON e.tenant_id=r.tenant_id AND e.project_id=r.project_id AND e.repo_id=r.repo_id AND e.revision=r.revision
          WHERE r.tenant_id=$1 AND r.project_id=$2 AND r.policy_epoch=$3 AND r.entity_ref=$4 AND r.revision<=$5
          ORDER BY r.revision DESC`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, `fact/${row.fact_id}`, row.workspace_revision],
      ),
      events = history.rows.map(({ event_json }) => JSON.parse(event_json) as PersistedCanonicalEventV1);
    pending.set(`facts/${row.fact_id}.md`, {
      factId: row.fact_id,
      readers: row.readers,
      events: events.filter((event) => event.type === "fact_archived"),
      resolved: false,
    });
  }

  let before = revision,
    afterRepo = "",
    remaining = pending.size;
  while (remaining) {
    const page = await client.query<{ event_json: string; revision: string; repo_id: string }>(
      `SELECT event_json,revision,repo_id FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
        AND (revision<$4 OR (revision=$4 AND repo_id>$5)) ORDER BY revision DESC,repo_id ASC LIMIT 64`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, before, afterRepo],
    );
    if (!page.rows.length) break;
    for (const row of page.rows) {
      const event = JSON.parse(row.event_json) as PersistedCanonicalEventV1;
      for (const claim of [
        ...canonicalDocumentClaims(event),
        ...(isFactEvent(event) && event.payload.supersededFactsDocumentClaim
          ? [event.payload.supersededFactsDocumentClaim]
          : []),
      ]) {
        const target = pending.get(claim.path);
        if (!target || target.resolved) continue;
        const preimage = archivedFactDocumentPreimage([...target.events, event], target.factId);
        if (preimage) {
          await restore(target.factId, target.readers, preimage);
          target.resolved = true;
          remaining--;
        }
      }
    }
    before = Number(page.rows.at(-1)!.revision);
    afterRepo = page.rows.at(-1)!.repo_id;
  }
  if (remaining)
    throw new Error(
      `archived Fact document descriptors unavailable: ${[...pending]
        .filter(([, target]) => !target.resolved)
        .map(([path]) => path)
        .join(", ")}`,
    );
  await putPgProjectionValue(client, scope, "materialization-index", "history-v1", "", revision, { version: 1 });
}

function documentClaimForPath(
  event: PersistedCanonicalEventV1,
  path: string,
): {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
  readonly policyId?: string;
} | null {
  if (isFactEvent(event)) {
    const claims = [event.payload.factsDocumentClaim, event.payload.supersededFactsDocumentClaim];
    return claims.find((claim) => claim?.path === path) ?? null;
  }
  if (isDecisionEvent(event)) {
    const claims = [
      event.payload.decisionDocumentClaim,
      ...(event.type === "decision_review_recorded"
        ? (event.payload.carriedDocumentClaims ?? []).map(({ path: target, candidate }) => ({
            path: target,
            ...candidate,
          }))
        : []),
    ];
    return claims.find((claim) => claim.path === path) ?? null;
  }
  return null;
}
