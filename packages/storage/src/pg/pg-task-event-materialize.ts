import { fillPgDefaultEventSummaries, pgDefaultEventSummaryEntry } from "./pg-event-read-index-migration.ts";
import { pgEventShapeReplayInput } from "./pg-event-shape-replay.ts";
import { decideRawTaskLease } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import { relationCreatedEventForReplay } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { relationFreshnessAnchorForType } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { initializePgDecisionReadStatus } from "./pg-decision-read-status.ts";
import { projectPgDecisionReads, rebuildPgDecisionSearchAll } from "./pg-decision-search.ts";
import { readEntityVersionWitnesses } from "./pg-relation-queries.ts";
import { admitPgRelationCycleFree } from "./pg-relation-cycle-admission.ts";
import {
  pgOwnDirtyRelationRefsCte,
  refreshPgDirtyRelationFreshness,
  refreshPgRelationFreshnessForRefs,
} from "./pg-relation-freshness.ts";
import {
  relationFreshnessColumns,
  relationProjectionRowFromColumns,
} from "../projection/relation-freshness-columns.ts";
import { dialectUpsertSelectSql, dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import { putPgProjectionValue } from "./pg-projection-values.ts";
import {
  PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES,
  PgProjectionValueBuffer,
  attachPgProjectionValueBuffer,
  detachPgProjectionValueBuffer,
} from "./pg-projection-value-buffer.ts";
import {
  latestSubmissionCommitShaFromExecutions,
  mergeTaskSnapshotExecutionsAndReviews,
  readPgTaskExecutionsAndReviews,
  stripTaskSnapshotArrays,
} from "./pg-task-snapshot-hydration.ts";
import {
  PG_TASK_SNAPSHOT_BUFFER_MAX_ENTRIES,
  PgTaskSnapshotBuffer,
  attachPgTaskSnapshotBuffer,
  detachPgTaskSnapshotBuffer,
  getActivePgTaskSnapshotBuffer,
} from "./pg-task-snapshot-buffer.ts";
import {
  PG_DOCUMENT_POINTER_BUFFER_MAX_ENTRIES,
  PgDocumentPointerBuffer,
  attachPgDocumentPointerBuffer,
  batchedContentReader,
  detachPgDocumentPointerBuffer,
  type PgReadContentBlobs,
} from "./pg-document-pointer-buffer.ts";
import { projectPgDispatchLifecycle } from "./pg-dispatch-lifecycle.ts";
import { DISPATCH_LIFECYCLE_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { projectPgInbox } from "./pg-inbox.ts";
import { INBOX_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/inbox.ts";
import { projectPgPeerRequest } from "./pg-peer-request.ts";
import { PEER_REQUEST_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { projectPgKbDocument } from "./pg-kb-document.ts";
import { KB_DOCUMENT_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { derivedRelationRecordsForReplay } from "../projection/relation-entity-projection.ts";
import {
  PgRebuildMaterializationTracker,
  materializePgQueryModels,
  initializePgTerminalMaterialization,
} from "./pg-query-model-materialize.ts";
import { flushPgArtifactDocuments } from "./pg-artifact-timeline.ts";
import type { PoolClient } from "pg";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  normalizeHistoricalEvent,
  normalizeHistoricalPresetSnapshot,
  withoutRetiredCloseoutOverrides,
} from "@harness-anything/kernel/internal/domain/historical-event-normalization.ts";
import {
  emptyTaskLifecycleSnapshot,
  initializeTaskLifecycleSnapshot,
  reduceTaskEvent,
  type TaskLifecycleSnapshot,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  isTaskEvent,
  isMigrationImportEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { isFactEvent, type FactEventV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { isDecisionEvent, type DecisionEventV1 } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  embeddedRelationEventsForReplay,
  isRelationEvent,
  reduceRelationEntity,
  type RelationEntity,
  type RelationEventV1,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import {
  reduceDecisionDocument,
  type DecisionDocumentState,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  PG_PROJECTION_SCHEMA_VERSION,
  PG_REBUILDABLE_PROJECTION_TABLES,
  assertPgProjectionSchemaVersion,
} from "./pg-projection-schema.ts";
import { slugifyTaskTitle } from "@harness-anything/kernel/internal/layout/index.ts";
import {
  isTaskBootstrapEvent,
  taskBootstrapPackagePath,
} from "@harness-anything/kernel/internal/domain/task-bootstrap-event.ts";
import {
  isPresetSnapshotUpgradeEvent,
  type PresetSnapshotUpgradeEventV1,
} from "@harness-anything/kernel/internal/domain/preset-snapshot-upgrade-event.ts";
import { currentTaskForWrite } from "@harness-anything/kernel/internal/domain/task.ts";
import { supersededTaskState } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { isValidCloseoutOverrides } from "@harness-anything/kernel/internal/domain/settings-closeout.ts";
import { isRecord } from "@harness-anything/kernel/internal/domain/write-chain.contract.ts";
import { isEntityPinEvent } from "@harness-anything/kernel/internal/domain/entity-pin-event.ts";
import { isEntityEvent, isEntityDeclarationEvent } from "@harness-anything/kernel/internal/domain/entity-event.ts";
import type { EntityVersion, EntityVersionWitness } from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import { parseEntityRef } from "@harness-anything/kernel/internal/domain/entity-ref.ts";
import { requireEntityStoreKindContract } from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import { interpretEntityValue } from "@harness-anything/kernel/internal/domain/entity-kind-projection.ts";
import { interpretReplayDeclaration } from "../projection/entity-declaration-replay.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { readPgContentBlobDual } from "../postgres/pg-blob-read.ts";

export interface PgProjectionScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
  readonly readers?: readonly string[];
}

export interface PgProjectionEventInput {
  readonly event: PersistedCanonicalEventV1;
  /** Batch sink: artifact index writes/retirements are flushed once per canonical transaction. */
  readonly artifacts?: Map<string, import("./pg-artifact-timeline.ts").PgArtifactTimelineEntry | null>;
  /** A2 can provide the canonical revision when the event envelope is read from a ledger row. */
  readonly sourceRevision?: number;
  /** Durable ledger head observed by A2 for this commit cut. */
  readonly sourceHeadRevision?: number;
  /** Canonical content objects are read by A2 and supplied to replay; declarations are never trusted from event metadata. */
  readonly readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>;
  /** During bulk rebuild, supplies the in-flight meta watermarks without querying `ha_projection_meta` per event. */
  readonly projectionMetaWatermark?: { readonly watermark: number; readonly entityDeclarationWatermark: number };
  /** During bulk rebuild, tracks active `document-history` paths and `materialization-hold` edges in memory. */
  readonly rebuildMaterialization?: PgRebuildMaterializationTracker;
  /** Optional external content blob store for dual-read of S3-offloaded blobs. */
  readonly blobStore?: ContentBlobStore;
}

export interface PgProjectionMaterializationReceipt {
  readonly revision: number;
  readonly taskId: string | null;
  readonly snapshot: TaskLifecycleSnapshot | null;
  readonly tables: readonly string[];
}

export interface PgProjectionRebuildInput {
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly sourceRevision?: number;
  readonly sourceHeadRevision?: number;
  readonly stateDigest?: `sha256:${string}`;
  readonly readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>;
  readonly readContentBlobs?: PgReadContentBlobs;
  readonly blobStore?: ContentBlobStore;
  /** Restore each event's authorization metadata from the replay source when the scope contains several reader sets. */
  readonly readEventReaders?: (event: PersistedCanonicalEventV1) => readonly string[];
}

export interface PgProjectionRebuildStreamBatch {
  readonly events: readonly PersistedCanonicalEventV1[];
  readonly readEventReaders?: (event: PersistedCanonicalEventV1) => readonly string[];
}

export interface PgProjectionRebuildStreamInput {
  readonly batches: AsyncIterable<PgProjectionRebuildStreamBatch>;
  readonly sourceRevision?: number;
  readonly sourceHeadRevision?: number;
  readonly stateDigest?: `sha256:${string}`;
  readonly readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>;
  /** Batched content read used when buffered document rows are written; falls back to `readContentBlob`. */
  readonly readContentBlobs?: PgReadContentBlobs;
  readonly blobStore?: ContentBlobStore;
  /** Override the bounded write-back coalescing buffer flush threshold (default 50,000 entries). */
  readonly valueBufferMaxEntries?: number;
  /** Override the task snapshot buffer flush threshold (default 20,000 rows). */
  readonly taskSnapshotBufferMaxEntries?: number;
  /** Override the document pointer buffer flush threshold (default 100,000 rows). */
  readonly documentBufferMaxEntries?: number;
  /** Receives the buffers after the final flush (write and blob-read counters). */
  readonly onBuffersFlushed?: (buffers: {
    readonly documents: PgDocumentPointerBuffer;
    readonly taskSnapshots: PgTaskSnapshotBuffer;
  }) => void;
  /** Skip redundant `fillPgDefaultEventSummaries` updates when callers already populated `ha_events.default_summary_json`. */
  readonly skipDefaultEventSummaries?: boolean;
}

/** Materialize one newly accepted canonical event in the caller's transaction.
 * Canonical admission owns idempotency; historical replay uses rebuildPgProjection. */
export async function materializePgProjectionEvent(
  client: PoolClient,
  scope: PgProjectionScope,
  input: PgProjectionEventInput,
): Promise<PgProjectionMaterializationReceipt> {
  await admitProjectionGeneration(client, scope);
  const replay = await pgEventShapeReplayInput(
    client,
    scope,
    [input.event],
    input.sourceHeadRevision ?? input.sourceRevision ?? input.event.workspaceRevision,
    input.readContentBlob,
  );
  if (replay) return rebuildPgProjection(client, scope, replay);
  const receipt = await materializeProjectionEvent(client, scope, input);
  await fillPgDefaultEventSummaries(client, scope, [pgDefaultEventSummaryEntry(input.event, input.sourceRevision)]);
  return receipt;
}

async function admitProjectionGeneration(client: PoolClient, scope: PgProjectionScope): Promise<void> {
  const result = await client.query<{ schema_version: number }>(
    "SELECT schema_version FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'",
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  assertPgProjectionSchemaVersion(result.rows[0]?.schema_version);
}

interface MaterializeProjectionEventOptions {
  readonly decisionReadStatusReady?: boolean;
  readonly terminalMembershipReady?: boolean;
  readonly deferDecisionReads?: boolean;
  readonly deferProjectionMeta?: boolean;
  readonly admitRelationCycles?: boolean;
}

async function materializeProjectionEvent(
  client: PoolClient,
  scope: PgProjectionScope,
  input: PgProjectionEventInput,
  options: MaterializeProjectionEventOptions = {},
): Promise<PgProjectionMaterializationReceipt> {
  if (!options.decisionReadStatusReady) await initializePgDecisionReadStatus(client, scope);
  const event = normalizeHistoricalEvent(input.event),
    revision = input.sourceRevision ?? event.workspaceRevision,
    tables = new Set<string>();
  let snapshot: TaskLifecycleSnapshot | null = null,
    taskId: string | null = null;
  if (isTaskEvent(event)) {
    taskId = event.taskId;
    snapshot = await reduceAndStoreTaskSnapshot(client, scope, event, tables);
    for (const relationEvent of embeddedRelationEventsForReplay(event)) {
      await storeRelation(
        client,
        scope,
        relationEvent,
        tables,
        input.rebuildMaterialization,
        options.admitRelationCycles,
      );
    }
  } else if (isFactEvent(event)) {
    await storeFact(client, scope, event, tables);
    for (const relationEvent of embeddedRelationEventsForReplay(event)) {
      await storeRelation(
        client,
        scope,
        relationEvent,
        tables,
        input.rebuildMaterialization,
        options.admitRelationCycles,
      );
    }
  } else if (isDecisionEvent(event)) {
    await storeDecision(client, scope, event, tables);
    for (const relationEvent of embeddedRelationEventsForReplay(event)) {
      await storeRelation(
        client,
        scope,
        relationEvent,
        tables,
        input.rebuildMaterialization,
        options.admitRelationCycles,
      );
    }
  } else if (isRelationEvent(event)) {
    await storeRelation(client, scope, event, tables, input.rebuildMaterialization, options.admitRelationCycles);
  } else if (isTaskBootstrapEvent(event)) {
    taskId = event.taskId;
    snapshot = await storeTaskBootstrap(client, scope, event, tables);
  } else if (isPresetSnapshotUpgradeEvent(event)) {
    taskId = event.taskId;
    snapshot = await storePresetSnapshotUpgrade(client, scope, event, tables, input.readContentBlob);
  } else if (isMigrationImportEvent(event)) {
    ({ taskId, snapshot } = await storeMigrationImport(client, scope, event, tables, input.rebuildMaterialization));
  } else if (isEntityPinEvent(event) && event.actor.principal.personId) {
    await storeEntityPin(client, scope, event, tables);
  } else if (isEntityEvent(event)) {
    await storeEntityEvent(client, scope, event, tables, input.readContentBlob);
  }
  await projectPgDispatchLifecycle(client, scope, event);
  await projectPgInbox(client, scope, event);
  await projectPgPeerRequest(client, scope, event);
  await projectPgKbDocument(client, scope, event, input.readContentBlob);
  await storeEmbeddedRelations(client, scope, event, tables, input.rebuildMaterialization, options.admitRelationCycles);
  if (!options.terminalMembershipReady)
    await initializePgTerminalMaterialization(client, scope, revision, input.rebuildMaterialization, input.blobStore);
  await materializePgQueryModels(client, scope, { ...input, event }, snapshot);
  if (!options.deferDecisionReads) await projectPgDecisionReads(client, scope, event, input.blobStore);
  tables.add("ha_projection_values");
  if (!options.deferProjectionMeta)
    await updateProjectionMeta(client, scope, revision, input.sourceHeadRevision ?? input.sourceRevision ?? revision);
  return { revision, taskId, snapshot, tables: [...tables].sort() };
}

/** A2 calls this only for a newly accepted batch, inside the ledger transaction.
 * Only the multi-session external PostgreSQL writer opts into live relation-cycle admission;
 * direct projection, replay and parity callers mirror ledger-admitted relations unchanged.
 * Replayed commands return at canonical op-id admission before invoking this hook. */
export async function materializePgProjectionEvents(
  client: PoolClient,
  scope: PgProjectionScope,
  input: { readonly revision: number; readonly events: readonly PersistedCanonicalEventV1[] },
  blobStore?: ContentBlobStore,
  options: { readonly admitLiveRelationCycles?: boolean } = {},
): Promise<void> {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0)
    throw new TypeError("projection source head must be a non-negative safe integer");
  const last = input.events.at(-1);
  if (last && last.workspaceRevision !== input.revision)
    throw new Error("projection event batch does not end at its declared ledger head");
  const readContentBlob = (sha256: string): Promise<Uint8Array | null> =>
    readPgContentBlobDual(client, scope, sha256, blobStore);
  await admitProjectionGeneration(client, scope);
  const replay = await pgEventShapeReplayInput(client, scope, input.events, input.revision, readContentBlob);
  if (replay) {
    await rebuildPgProjection(client, scope, { ...replay, blobStore });
    return;
  }
  // Upgrade membership once in the accepting transaction; each event below still
  // settles its lifecycle/relation neighborhood against the current projection.
  await initializePgDecisionReadStatus(client, scope);
  await initializePgTerminalMaterialization(
    client,
    scope,
    input.events[0]?.workspaceRevision ?? input.revision,
    undefined,
    blobStore,
  );
  const artifacts = new Map<string, import("./pg-artifact-timeline.ts").PgArtifactTimelineEntry | null>();
  for (const event of input.events)
    await materializeProjectionEvent(
      client,
      scope,
      {
        event,
        sourceRevision: event.workspaceRevision,
        sourceHeadRevision: input.revision,
        readContentBlob,
        artifacts,
        blobStore,
      },
      {
        decisionReadStatusReady: true,
        terminalMembershipReady: true,
        admitRelationCycles: options.admitLiveRelationCycles === true,
      },
    );
  await flushPgArtifactDocuments(
    client,
    scope,
    [...artifacts.values()].filter((entry) => entry !== null),
  );
  await fillPgDefaultEventSummaries(
    client,
    scope,
    input.events.map((event) => pgDefaultEventSummaryEntry(event, event.workspaceRevision)),
  );
}

/** Rebuild the projection from an ordered canonical event stream. Existing projection rows are discarded. */
export async function rebuildPgProjection(
  client: PoolClient,
  scope: PgProjectionScope,
  input: PgProjectionRebuildInput,
): Promise<PgProjectionMaterializationReceipt> {
  const ordered = [...input.events].sort((left, right) => left.workspaceRevision - right.workspaceRevision);
  async function* singleBatch(): AsyncGenerator<PgProjectionRebuildStreamBatch> {
    if (ordered.length > 0) yield { events: ordered, readEventReaders: input.readEventReaders };
  }
  return rebuildPgProjectionStream(client, scope, {
    batches: singleBatch(),
    sourceRevision: input.sourceRevision,
    sourceHeadRevision: input.sourceHeadRevision,
    stateDigest: input.stateDigest,
    readContentBlob: input.readContentBlob,
    readContentBlobs: input.readContentBlobs,
    blobStore: input.blobStore,
  });
}

async function analyzeRebuildTables(client: PoolClient): Promise<void> {
  if (getClientDialectCapabilities(client).engine !== "postgresql") return;
  await client.query("ANALYZE ha_relations, ha_projection_values, ha_task_snapshots, ha_decisions, ha_facts");
}

/** Bounded-memory streaming variant of `rebuildPgProjection` for large canonical event streams. */
export async function rebuildPgProjectionStream(
  client: PoolClient,
  scope: PgProjectionScope,
  input: PgProjectionRebuildStreamInput,
): Promise<PgProjectionMaterializationReceipt> {
  const capabilities = getClientDialectCapabilities(client),
    scopeValues = [scope.tenantId, scope.projectId, scope.policyEpoch];
  for (const table of PG_REBUILDABLE_PROJECTION_TABLES)
    await client.query(
      `DELETE FROM ${table} WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3`,
      scopeValues,
    );
  await initializePgDecisionReadStatus(client, scope);
  let receipt: PgProjectionMaterializationReceipt = {
    revision: 0,
    taskId: null,
    snapshot: null,
    tables: [],
  };
  let lastTerminalReadersKey: string | null = null,
    lastWatermark = 0,
    entityDeclarationWatermark = 0,
    seenAnyEvent = false,
    processed = 0;
  const artifacts = new Map<string, import("./pg-artifact-timeline.ts").PgArtifactTimelineEntry | null>(),
    summaryPageSize = storageReadPolicy.defaultValue.pageSizes.sessions,
    rebuildMaterialization = new PgRebuildMaterializationTracker(),
    valueBuffer = new PgProjectionValueBuffer(
      scope,
      input.valueBufferMaxEntries ?? PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES,
    ),
    taskSnapshots = new PgTaskSnapshotBuffer(
      scope,
      input.taskSnapshotBufferMaxEntries ?? PG_TASK_SNAPSHOT_BUFFER_MAX_ENTRIES,
    ),
    documents = new PgDocumentPointerBuffer(
      scope,
      batchedContentReader(input.readContentBlobs, input.readContentBlob),
      input.documentBufferMaxEntries ?? PG_DOCUMENT_POINTER_BUFFER_MAX_ENTRIES,
    );
  const flushArtifacts = async () => {
    if (artifacts.size === 0) return;
    await flushPgArtifactDocuments(
      client,
      scope,
      [...artifacts.values()].filter((entry) => entry !== null),
    );
    artifacts.clear();
  };
  attachPgProjectionValueBuffer(client, valueBuffer);
  attachPgTaskSnapshotBuffer(client, taskSnapshots);
  attachPgDocumentPointerBuffer(client, documents);
  let bufferedStateDigest: `sha256:${string}` | undefined;
  try {
    for await (const batch of input.batches) {
      for (const event of batch.events) {
        const eventScope = batch.readEventReaders ? { ...scope, readers: batch.readEventReaders(event) } : scope,
          terminalReadersKey = JSON.stringify(eventScope.readers ?? []);
        receipt = await materializeProjectionEvent(
          client,
          eventScope,
          {
            event,
            sourceHeadRevision: input.sourceHeadRevision ?? input.sourceRevision,
            readContentBlob: input.readContentBlob,
            artifacts,
            projectionMetaWatermark: { watermark: lastWatermark, entityDeclarationWatermark },
            rebuildMaterialization,
          },
          {
            decisionReadStatusReady: true,
            terminalMembershipReady: terminalReadersKey === lastTerminalReadersKey,
            deferDecisionReads: true,
            deferProjectionMeta: true,
          },
        );
        lastTerminalReadersKey = terminalReadersKey;
        const revision = receipt.revision;
        if (!seenAnyEvent) {
          entityDeclarationWatermark = revision <= 1 ? revision : 0;
          lastWatermark = revision;
          seenAnyEvent = true;
        } else {
          if (entityDeclarationWatermark >= lastWatermark && entityDeclarationWatermark >= revision - 1)
            entityDeclarationWatermark = Math.max(entityDeclarationWatermark, revision);
          lastWatermark = Math.max(lastWatermark, revision);
        }
        if (artifacts.size >= 1000) await flushArtifacts();
        await valueBuffer.flushIfNeeded(client);
        await taskSnapshots.flushIfNeeded(client);
        await documents.flushIfNeeded(client);
        processed++;
        if (processed === 2_000 || processed === 20_000) await analyzeRebuildTables(client);
      }
      if (!input.skipDefaultEventSummaries) {
        for (let offset = 0; offset < batch.events.length; offset += summaryPageSize)
          await fillPgDefaultEventSummaries(
            client,
            scope,
            batch.events.slice(offset, offset + summaryPageSize).map((event) => pgDefaultEventSummaryEntry(event)),
          );
      }
    }
    await flushArtifacts();
    await valueBuffer.flush(client);
    bufferedStateDigest =
      input.stateDigest ??
      (taskSnapshots.rowsWritten === 0 ? projectionStateDigest(taskSnapshots.digestSnapshots()) : undefined);
    await taskSnapshots.flush(client);
    await documents.flush(client);
  } finally {
    detachPgProjectionValueBuffer(client);
    detachPgTaskSnapshotBuffer(client);
    detachPgDocumentPointerBuffer(client);
  }
  input.onBuffersFlushed?.({ documents, taskSnapshots });
  if (rebuildMaterialization.hasRelationData()) {
    await refreshPgDirtyRelationFreshness(client, scope);
  } else {
    const currentXact = capabilities.supportsXid8 ? "pg_current_xact_id()" : "txid_current()";
    await client.query(
      `DELETE FROM ha_relation_freshness_dirty
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND xact = ${currentXact}`,
      scopeValues,
    );
  }
  // Refresh each surviving decision's search postings and review summary once at the final cut
  // instead of rewriting ha_decision_positions on every intermediate historical edit.
  await rebuildPgDecisionSearchAll(client, scope, { assumeEmpty: true, blobStore: input.blobStore });
  const sourceHeadRevision = input.sourceHeadRevision ?? input.sourceRevision ?? lastWatermark;
  let stateDigest = bufferedStateDigest ?? input.stateDigest;
  if (stateDigest === undefined) {
    // Overflow flushes retain only the bounded in-memory remainder, so digest the authoritative rows in PG.
    const snapshots = await client.query<{ readonly snapshot: TaskLifecycleSnapshot }>(
      `SELECT snapshot FROM ha_task_snapshots
       WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 ORDER BY task_id`,
      scopeValues,
    );
    stateDigest = projectionStateDigest(snapshots.rows.map(({ snapshot }) => snapshot));
  }
  await updateProjectionMeta(client, scope, lastWatermark, sourceHeadRevision, entityDeclarationWatermark);
  await client.query(
    `UPDATE ha_projection_meta SET state_digest = $1, source_revision = $2, schema_version = $3
     WHERE tenant_id = $4 AND project_id = $5 AND policy_epoch = $6 AND projection_name = 'task/v1'`,
    [stateDigest, sourceHeadRevision, PG_PROJECTION_SCHEMA_VERSION, scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  await client.query(
    dialectUpsertSelectSql(capabilities, {
      table: "ha_event_summary_state",
      columns: ["tenant_id", "project_id", "policy_epoch", "repo_id", "ready"],
      // A complete replay fills every default summary in its input batches. When the replay
      // reaches the canonical head, the pending-index scan would only revisit those same rows.
      selectSql:
        !input.skipDefaultEventSummaries && sourceHeadRevision === lastWatermark
          ? `SELECT h.tenant_id,h.project_id,h.policy_epoch,h.repo_id,true AS ready
     FROM ha_repo_heads h WHERE h.tenant_id=$1 AND h.project_id=$2 AND h.policy_epoch=$3`
          : `SELECT h.tenant_id,h.project_id,h.policy_epoch,h.repo_id,
       NOT EXISTS (
         SELECT 1 FROM ha_events e
         WHERE (e.tenant_id,e.project_id,e.policy_epoch,e.repo_id) =
           (h.tenant_id,h.project_id,h.policy_epoch,h.repo_id) AND e.summary_json IS NULL
       ) AS ready
     FROM ha_repo_heads h WHERE h.tenant_id=$1 AND h.project_id=$2 AND h.policy_epoch=$3`,
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "repo_id"],
      updates: [{ column: "ready", valueSql: "EXCLUDED.ready" }],
    }),
    scopeValues,
  );
  return receipt;
}

async function reduceAndStoreTaskSnapshot(
  client: PoolClient,
  scope: PgProjectionScope,
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "task-event/v1" }>,
  tables: Set<string>,
): Promise<TaskLifecycleSnapshot> {
  const buffer = getActivePgTaskSnapshotBuffer(client, scope),
    existing = buffer
      ? await buffer.readSnapshot(client, event.taskId)
      : (
          await client.query<{
            readonly snapshot: TaskLifecycleSnapshot;
            readonly raw_lease: TaskLifecycleSnapshot["lease"];
          }>(
            `SELECT snapshot, raw_lease FROM ha_task_snapshots
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND task_id = $4`,
            [scope.tenantId, scope.projectId, scope.policyEpoch, event.taskId],
          )
        ).rows.map((row) => ({ snapshot: row.snapshot, rawLease: row.raw_lease }))[0];
  const basePrevious = (existing?.snapshot as TaskLifecycleSnapshot | undefined) ?? emptyTaskLifecycleSnapshot(0),
    subtable =
      existing !== undefined
        ? await readPgTaskExecutionsAndReviews(client, scope, [event.taskId], [])
        : { executionsByTask: new Map(), reviewsByTask: new Map() },
    previous =
      existing !== undefined
        ? mergeTaskSnapshotExecutionsAndReviews(
            basePrevious,
            subtable.executionsByTask.get(event.taskId) ?? [],
            subtable.reviewsByTask.get(event.taskId) ?? [],
          )
        : basePrevious,
    snapshot = reduceTaskEvent(previous, event),
    persistedSnapshot = stripTaskSnapshotArrays(snapshot),
    latestSubmissionCommitSha = latestSubmissionCommitShaFromExecutions(snapshot.executions);
  // The domain snapshot clears released leases; the raw query projection retains their CAS version.
  const rawLease = decideRawTaskLease((existing?.rawLease as TaskLifecycleSnapshot["lease"]) ?? null, event),
    packagePath =
      event.type === "task_created" ? `tasks/${event.taskId}-${slugifyTaskTitle(event.payload.task.title)}` : null;
  tables.add("ha_task_snapshots");
  if (buffer) {
    await buffer.applyTaskEvent(client, {
      taskId: event.taskId,
      readers: scope.readers ?? [],
      workspaceRevision: snapshot.revision,
      snapshot: JSON.stringify(persistedSnapshot),
      rawLease: rawLease === null ? null : JSON.stringify(rawLease),
      packagePath,
      completed: event.type === "task_completed",
      occurredAt: event.occurredAt,
      latestSubmissionCommitSha,
    });
    return snapshot;
  }

  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_task_snapshots",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "task_id", valueSql: "$5::text" },
        { name: "workspace_revision", valueSql: "$6::bigint" },
        { name: "snapshot", valueSql: "$7::jsonb" },
        { name: "raw_lease", valueSql: "$11::jsonb" },
        { name: "package_path", valueSql: "$8::text" },
        { name: "generation", valueSql: "'v1'::text" },
        {
          name: "created_at",
          valueSql:
            "COALESCE((SELECT created_at FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$5), $9::timestamptz)",
        },
        {
          name: "completed_at",
          valueSql:
            "COALESCE((SELECT completed_at FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$5), CASE WHEN $10::text = 'task_completed' THEN $9::timestamptz END)",
        },
        { name: "updated_at", valueSql: "$9::timestamptz" },
        { name: "latest_submission_commit_sha", valueSql: "$12::text" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "task_id"],
      updates: [
        { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
        { column: "readers", valueSql: "excluded.readers" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "snapshot", valueSql: "excluded.snapshot" },
        { column: "raw_lease", valueSql: "excluded.raw_lease" },
        { column: "package_path", valueSql: "COALESCE(excluded.package_path, ha_task_snapshots.package_path)" },
        { column: "generation", valueSql: "excluded.generation" },
        { column: "created_at", valueSql: "COALESCE(ha_task_snapshots.created_at, excluded.created_at)" },
        { column: "completed_at", valueSql: "COALESCE(ha_task_snapshots.completed_at, excluded.completed_at)" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
        { column: "latest_submission_commit_sha", valueSql: "excluded.latest_submission_commit_sha" },
      ],
      whereSql: "ha_task_snapshots.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      event.taskId,
      snapshot.revision,
      JSON.stringify(persistedSnapshot),
      packagePath,
      event.occurredAt,
      event.type,
      rawLease === null ? null : JSON.stringify(rawLease),
      latestSubmissionCommitSha,
    ],
  );
  return snapshot;
}

async function storeFact(
  client: PoolClient,
  scope: PgProjectionScope,
  event: FactEventV1,
  tables: Set<string>,
): Promise<void> {
  const current = await client.query<{ readonly value: Record<string, unknown> }>(
    `SELECT value FROM ha_facts WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND fact_id = $4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, event.factId],
  );
  if (current.rows.length === 0 && event.type !== "fact_recorded")
    throw new Error(`Cannot ${event.type} missing fact ${event.factId}.`);
  const prior = current.rows[0]?.value ?? {};
  const value =
    event.type === "fact_archived" || event.type === "fact_unarchived"
      ? { ...prior, archived: event.type === "fact_archived", workspaceRevision: event.workspaceRevision }
      : event.type === "fact_reclassified"
        ? { ...prior, domainTypes: event.payload.domainTypes, workspaceRevision: event.workspaceRevision }
        : {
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
            state: "standing",
            invalidated: false,
            archived: false,
          };
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_facts",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "fact_id", valueSql: "$5::text" },
        { name: "workspace_revision", valueSql: "$6::bigint" },
        { name: "value", valueSql: "$7::jsonb" },
        { name: "updated_at", valueSql: "$8::timestamptz" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "fact_id"],
      updates: [
        { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
        { column: "readers", valueSql: "excluded.readers" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "value", valueSql: "excluded.value" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
      whereSql: "ha_facts.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      event.factId,
      event.workspaceRevision,
      JSON.stringify(value),
      event.occurredAt,
    ],
  );
  tables.add("ha_facts");
}

async function storeDecision(
  client: PoolClient,
  scope: PgProjectionScope,
  event: DecisionEventV1,
  tables: Set<string>,
): Promise<void> {
  const decisionId = event.decisionId;
  const current = await client.query<{ readonly value: DecisionDocumentState }>(
    `SELECT value FROM ha_decisions
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND decision_id = $4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, decisionId],
  );
  const previous = current.rows[0]?.value ?? null,
    reduced = reduceDecisionDocument(previous, event),
    value: DecisionDocumentState = {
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
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_decisions",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "decision_id", valueSql: "$5::text" },
        { name: "workspace_revision", valueSql: "$6::bigint" },
        { name: "value", valueSql: "$7::jsonb" },
        { name: "updated_at", valueSql: "$8::timestamptz" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "decision_id"],
      updates: [
        { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
        { column: "readers", valueSql: "excluded.readers" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "value", valueSql: "excluded.value" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
      whereSql: "ha_decisions.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      decisionId,
      event.workspaceRevision,
      JSON.stringify(value),
      event.occurredAt,
    ],
  );
  tables.add("ha_decisions");
}

async function storeRelation(
  client: PoolClient,
  scope: PgProjectionScope,
  originalEvent: RelationEventV1 | Extract<PersistedCanonicalEventV1, { readonly schema: "migration-import-event/v1" }>,
  tables: Set<string>,
  tracker?: PgRebuildMaterializationTracker,
  admitRelationCycles = false,
): Promise<void> {
  const event = await relationEventWithTargetWitness(client, scope, originalEvent),
    relationId =
      event.schema === "migration-import-event/v1"
        ? event.payload.entity.kind === "relation"
          ? event.payload.entity.relation.relation_id
          : null
        : event.relationId;
  if (relationId === null) throw new Error("Relation projection received another migration entity kind");
  const previous = await client.query<{ readonly value: Record<string, unknown> }>(
    `SELECT value FROM ha_relations WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND relation_id = $4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, relationId],
  );
  const current = (previous.rows[0]?.value ?? null) as unknown as RelationEntity | null;
  const relation = reduceRelationEntity(current, event);
  // Live relation writes enforce sharded-lock WITH RECURSIVE cycle admission in the same transaction
  // to close concurrent READ COMMITTED write-skew. Historical cold rebuilds replay already-accepted
  // ledger history (which may contain legacy imported cycles audited separately).
  if (admitRelationCycles && event.schema === "relation-event/v1") {
    await admitPgRelationCycleFree(client, scope, {
      relationId,
      sourceRef: relation.source,
      targetRef: relation.target,
      relationType: relation.type,
      direction: relation.direction,
      state: relation.state,
    });
  }
  const workspaceRevision = event.workspaceRevision;
  const sourcePath = `event:${event.opId}`;
  const value = {
    ...relation,
    sourcePath,
    recordIndex: 0,
  };
  const witnessRefs =
    relationFreshnessAnchorForType(relation.type) === "source"
      ? [...new Set([relation.target, relation.source])]
      : [relation.target];
  const witnesses = new Map(await readReplayWitnesses(client, scope, witnessRefs));
  const selfRef = `relation/${relationId}`;
  if (relation.target === selfRef)
    witnesses.set(selfRef, { entityRef: selfRef, freshness: "current", currentVersion: workspaceRevision });
  if (relation.source === selfRef)
    witnesses.set(selfRef, { entityRef: selfRef, freshness: "current", currentVersion: workspaceRevision });
  const freshnessColumns = relationFreshnessColumns(
    {
      type: relation.type,
      target: relation.target,
      targetObservedVersion: relation.targetObservedVersion,
    },
    witnesses.get(relation.target)!,
    witnesses.get(relation.source),
  );
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_relations",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "relation_id", valueSql: "$5::text" },
        { name: "source_ref", valueSql: "$6::text" },
        { name: "target_ref", valueSql: "$7::text" },
        { name: "relation_type", valueSql: "$8::text" },
        { name: "relation_state", valueSql: "$9::text" },
        { name: "workspace_revision", valueSql: "$10::bigint" },
        { name: "value", valueSql: "$11::jsonb" },
        { name: "updated_at", valueSql: "$12::timestamptz" },
        { name: "freshness", valueSql: "$13::text" },
        { name: "current_target_version", valueSql: "$14::jsonb" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "relation_id"],
      updates: [
        { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
        { column: "readers", valueSql: "excluded.readers" },
        { column: "source_ref", valueSql: "excluded.source_ref" },
        { column: "target_ref", valueSql: "excluded.target_ref" },
        { column: "relation_type", valueSql: "excluded.relation_type" },
        { column: "relation_state", valueSql: "excluded.relation_state" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "value", valueSql: "excluded.value" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
        { column: "freshness", valueSql: "excluded.freshness" },
        { column: "current_target_version", valueSql: "excluded.current_target_version" },
      ],
      whereSql: "ha_relations.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      relationId,
      relation.source,
      relation.target,
      relation.type,
      relation.state,
      workspaceRevision,
      JSON.stringify(value),
      event.occurredAt,
      freshnessColumns.freshness,
      freshnessColumns.currentTargetVersion === null ? null : JSON.stringify(freshnessColumns.currentTargetVersion),
    ],
  );
  tracker?.markRelationDataPresent();
  const {
    sourcePath: _sourcePath,
    recordIndex: _recordIndex,
    sourceObservedVersion: _sourceObservedVersion,
    ...projectedEntity
  } = value as Record<string, unknown>;
  const projected = relationProjectionRowFromColumns(
    projectedEntity as unknown as RelationEntity,
    sourcePath,
    freshnessColumns,
  );
  await putPgProjectionValue(client, scope, "relation-write", relationId, "", workspaceRevision, projected);
  tables.add("ha_relations");
}

async function storeTaskBootstrap(
  client: PoolClient,
  scope: PgProjectionScope,
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "task-bootstrap-event/v1" }>,
  tables: Set<string>,
): Promise<TaskLifecycleSnapshot> {
  const snapshot = initializeTaskLifecycleSnapshot(event);
  const packagePath = taskBootstrapPackagePath(event);
  tables.add("ha_task_snapshots");
  const buffer = getActivePgTaskSnapshotBuffer(client, scope);
  if (buffer) {
    await buffer.applyInitialization(client, {
      taskId: event.taskId,
      readers: scope.readers ?? [],
      workspaceRevision: event.workspaceRevision,
      snapshot: JSON.stringify(snapshot),
      packagePath,
      createdAt: event.occurredAt,
      occurredAt: event.occurredAt,
      generation: "v1",
    });
    return snapshot;
  }
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table: "ha_task_snapshots",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "task_id", valueSql: "$5::text" },
        { name: "workspace_revision", valueSql: "$6::bigint" },
        { name: "snapshot", valueSql: "$7::jsonb" },
        { name: "package_path", valueSql: "$8::text" },
        { name: "generation", valueSql: "'v1'::text" },
        { name: "created_at", valueSql: "$9::timestamptz" },
        { name: "completed_at", valueSql: "NULL::timestamptz" },
        { name: "updated_at", valueSql: "$9::timestamptz" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "task_id"],
      updates: [
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "snapshot", valueSql: "excluded.snapshot" },
        { column: "package_path", valueSql: "excluded.package_path" },
        { column: "generation", valueSql: "excluded.generation" },
        { column: "created_at", valueSql: "COALESCE(ha_task_snapshots.created_at, excluded.created_at)" },
        { column: "completed_at", valueSql: "COALESCE(ha_task_snapshots.completed_at, excluded.completed_at)" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
      whereSql: "ha_task_snapshots.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      event.taskId,
      event.workspaceRevision,
      JSON.stringify(snapshot),
      packagePath,
      event.occurredAt,
    ],
  );
  return snapshot;
}

async function storePresetSnapshotUpgrade(
  client: PoolClient,
  scope: PgProjectionScope,
  event: PresetSnapshotUpgradeEventV1,
  tables: Set<string>,
  readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>,
): Promise<TaskLifecycleSnapshot> {
  const buffer = getActivePgTaskSnapshotBuffer(client, scope);
  const current = (await readTaskSnapshot(client, scope, event.taskId)) ?? emptyTaskLifecycleSnapshot(0),
    snapshotBytes = await readContentBlob?.(event.payload.presetSnapshotClaim.sha256),
    contractBytes = await readContentBlob?.(event.payload.taskContractClaim.sha256);
  if (
    !current.task ||
    current.task.presetSnapshotDigest !== event.payload.previousDigest ||
    !snapshotBytes ||
    snapshotBytes.byteLength !== event.payload.presetSnapshotClaim.size ||
    !contractBytes ||
    contractBytes.byteLength !== event.payload.taskContractClaim.size
  )
    throw new Error(`preset snapshot upgrade basis mismatch for ${event.taskId}`);
  const presetSnapshot = normalizeHistoricalPresetSnapshot(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(snapshotBytes)),
    ) as {
      readonly identity: { readonly id: string };
      readonly profile: Record<string, unknown>;
      readonly digest: string;
    },
    changedPreset = current.task.metadata?.presetId !== presetSnapshot.identity.id,
    baseTask = { ...currentTaskForWrite(current.task) },
    upgradedTask =
      current.task.supersededBy || event.payload.task.supersededBy
        ? supersededTaskState(event.payload.task, event.payload.task.supersededBy ?? current.task.supersededBy ?? null)
        : event.payload.task,
    declaredCloseoutOverrides = (presetSnapshot.profile as { readonly closeoutOverrides?: unknown }).closeoutOverrides,
    closeoutOverrides = withoutRetiredCloseoutOverrides(declaredCloseoutOverrides),
    archiveOnComplete = (presetSnapshot.profile as { readonly archiveOnComplete?: unknown }).archiveOnComplete;
  if (closeoutOverrides !== undefined && !isValidCloseoutOverrides(closeoutOverrides))
    throw new Error(`preset snapshot upgrade declared invalid closeoutOverrides for ${event.taskId}`);
  if (closeoutOverrides === undefined) delete baseTask.closeoutOverrides;
  if (archiveOnComplete !== undefined && typeof archiveOnComplete !== "boolean")
    throw new Error(`preset snapshot upgrade declared invalid archiveOnComplete for ${event.taskId}`);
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
    },
    currentShape = { ...baseTask, ...changed };
  if (!replayShapeMatches(currentShape, currentTaskForWrite(upgradedTask)))
    throw new Error(`preset snapshot upgrade changed immutable task fields for ${event.taskId}`);
  const nextSnapshot: TaskLifecycleSnapshot = {
      ...current,
      revision: event.workspaceRevision,
      task: currentTaskForWrite(upgradedTask),
    },
    persistedSnapshot = stripTaskSnapshotArrays(nextSnapshot);
  tables.add("ha_task_snapshots");
  if (buffer) {
    await buffer.applySnapshotUpdate(client, {
      taskId: event.taskId,
      readers: scope.readers ?? [],
      workspaceRevision: event.workspaceRevision,
      snapshot: JSON.stringify(persistedSnapshot),
      occurredAt: event.occurredAt,
    });
    return nextSnapshot;
  }
  await client.query(
    `UPDATE ha_task_snapshots
        SET readers = $1::text[],
            workspace_revision = $2::bigint,
            snapshot = $3::jsonb,
            updated_at = $4::timestamptz
      WHERE tenant_id = $5
        AND project_id = $6
        AND policy_epoch = $7
        AND task_id = $8
        AND workspace_revision < $2::bigint`,
    [
      [...(scope.readers ?? [])],
      event.workspaceRevision,
      JSON.stringify(persistedSnapshot),
      event.occurredAt,
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      event.taskId,
    ],
  );
  return nextSnapshot;
}

async function readTaskSnapshot(
  client: PoolClient,
  scope: PgProjectionScope,
  taskId: string,
): Promise<TaskLifecycleSnapshot | null> {
  const buffer = getActivePgTaskSnapshotBuffer(client, scope);
  if (buffer) return ((await buffer.readSnapshot(client, taskId))?.snapshot as TaskLifecycleSnapshot) ?? null;
  const existing = await client.query<{ readonly snapshot: TaskLifecycleSnapshot }>(
    `SELECT snapshot FROM ha_task_snapshots
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND task_id = $4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, taskId],
  );
  return existing.rows[0]?.snapshot ?? null;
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

async function storeMigrationImport(
  client: PoolClient,
  scope: PgProjectionScope,
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "migration-import-event/v1" }>,
  tables: Set<string>,
  tracker?: PgRebuildMaterializationTracker,
): Promise<{ readonly taskId: string | null; readonly snapshot: TaskLifecycleSnapshot | null }> {
  const capabilities = getClientDialectCapabilities(client),
    entity = event.payload.entity;
  if (entity.kind === "task") {
    const snapshot = initializeTaskLifecycleSnapshot(event),
      buffer = getActivePgTaskSnapshotBuffer(client, scope);
    tables.add("ha_task_snapshots");
    if (buffer) {
      await buffer.applyInitialization(client, {
        taskId: entity.task.taskId,
        readers: scope.readers ?? [],
        workspaceRevision: event.workspaceRevision,
        snapshot: JSON.stringify(snapshot),
        packagePath: entity.packagePath,
        createdAt: migrationCreatedAt(event),
        occurredAt: event.occurredAt,
        generation: "v0",
      });
      return { taskId: entity.task.taskId, snapshot };
    }
    await client.query(
      dialectUpsertValuesSql(capabilities, {
        table: "ha_task_snapshots",
        columns: [
          { name: "tenant_id", valueSql: "$1::text" },
          { name: "project_id", valueSql: "$2::text" },
          { name: "policy_epoch", valueSql: "$3::bigint" },
          { name: "readers", valueSql: "$4::text[]" },
          { name: "task_id", valueSql: "$5::text" },
          { name: "workspace_revision", valueSql: "$6::bigint" },
          { name: "snapshot", valueSql: "$7::jsonb" },
          { name: "package_path", valueSql: "$8::text" },
          { name: "generation", valueSql: "'v0'::text" },
          { name: "created_at", valueSql: "$9::timestamptz" },
          { name: "completed_at", valueSql: "NULL::timestamptz" },
          { name: "updated_at", valueSql: "$10::timestamptz" },
        ],
        conflictColumns: ["tenant_id", "project_id", "policy_epoch", "task_id"],
        updates: [
          { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
          { column: "snapshot", valueSql: "excluded.snapshot" },
          { column: "package_path", valueSql: "excluded.package_path" },
          { column: "generation", valueSql: "'v0'" },
          { column: "updated_at", valueSql: "excluded.updated_at" },
        ],
        whereSql: "ha_task_snapshots.workspace_revision < excluded.workspace_revision",
      }),
      [
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        [...(scope.readers ?? [])],
        entity.task.taskId,
        event.workspaceRevision,
        JSON.stringify(snapshot),
        entity.packagePath,
        migrationCreatedAt(event),
        event.occurredAt,
      ],
    );
    return { taskId: entity.task.taskId, snapshot };
  }
  if (entity.kind === "fact") {
    const value = {
      schema: "fact-row/v1",
      ref: `fact/${entity.fact.factId}`,
      ...entity.fact,
      actor: event.actor,
      source: event.source,
      occurredAt: event.occurredAt,
      workspaceRevision: event.workspaceRevision,
      state: "standing",
      invalidated: false,
      archived: false,
    };
    await client.query(
      dialectUpsertValuesSql(capabilities, {
        table: "ha_facts",
        columns: [
          { name: "tenant_id", valueSql: "$1::text" },
          { name: "project_id", valueSql: "$2::text" },
          { name: "policy_epoch", valueSql: "$3::bigint" },
          { name: "readers", valueSql: "$4::text[]" },
          { name: "fact_id", valueSql: "$5::text" },
          { name: "workspace_revision", valueSql: "$6::bigint" },
          { name: "value", valueSql: "$7::jsonb" },
          { name: "updated_at", valueSql: "$8::timestamptz" },
        ],
        conflictColumns: ["tenant_id", "project_id", "policy_epoch", "fact_id"],
        updates: [
          { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
          { column: "value", valueSql: "excluded.value" },
          { column: "updated_at", valueSql: "excluded.updated_at" },
        ],
        whereSql: "ha_facts.workspace_revision < excluded.workspace_revision",
      }),
      [
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        [...(scope.readers ?? [])],
        entity.fact.factId,
        event.workspaceRevision,
        JSON.stringify(value),
        migrationCreatedAt(event),
      ],
    );
    tables.add("ha_facts");
    return { taskId: entity.fact.taskId ?? null, snapshot: null };
  }
  if (entity.kind === "decision") {
    const decision: DecisionDocumentState = {
      ...entity.decision,
      reviews: entity.decision.reviews ?? [],
      reviewResponses: entity.decision.reviewResponses ?? [],
      reviewOverrides: entity.decision.reviewOverrides ?? [],
    };
    await client.query(
      dialectUpsertValuesSql(capabilities, {
        table: "ha_decisions",
        columns: [
          { name: "tenant_id", valueSql: "$1::text" },
          { name: "project_id", valueSql: "$2::text" },
          { name: "policy_epoch", valueSql: "$3::bigint" },
          { name: "readers", valueSql: "$4::text[]" },
          { name: "decision_id", valueSql: "$5::text" },
          { name: "workspace_revision", valueSql: "$6::bigint" },
          { name: "value", valueSql: "$7::jsonb" },
          { name: "updated_at", valueSql: "$8::timestamptz" },
        ],
        conflictColumns: ["tenant_id", "project_id", "policy_epoch", "decision_id"],
        updates: [
          { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
          { column: "value", valueSql: "excluded.value" },
          { column: "updated_at", valueSql: "excluded.updated_at" },
        ],
        whereSql: "ha_decisions.workspace_revision < excluded.workspace_revision",
      }),
      [
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        [...(scope.readers ?? [])],
        decision.decisionId,
        event.workspaceRevision,
        JSON.stringify(decision),
        migrationCreatedAt(event),
      ],
    );
    tables.add("ha_decisions");
    return { taskId: null, snapshot: null };
  }
  if (entity.kind === "execution") {
    const value = entity.execution;
    const base = await readTaskSnapshot(client, scope, value.taskId);
    const subtable =
      base !== null
        ? await readPgTaskExecutionsAndReviews(client, scope, [value.taskId], [])
        : { executionsByTask: new Map(), reviewsByTask: new Map() };
    const current =
      base !== null
        ? mergeTaskSnapshotExecutionsAndReviews(
            base,
            subtable.executionsByTask.get(value.taskId) ?? [],
            subtable.reviewsByTask.get(value.taskId) ?? [],
          )
        : emptyTaskLifecycleSnapshot(0);
    if (!current.task || current.executions.some(({ executionId }) => executionId === value.executionId))
      throw new Error(`migration execution owner or identity mismatch for ${value.executionId}`);
    const snapshot: TaskLifecycleSnapshot = {
        ...current,
        revision: event.workspaceRevision,
        executions: [...current.executions, value],
      },
      persistedSnapshot = stripTaskSnapshotArrays(snapshot),
      latestSubmissionCommitSha = latestSubmissionCommitShaFromExecutions(snapshot.executions);
    tables.add("ha_task_snapshots");
    const buffer = getActivePgTaskSnapshotBuffer(client, scope);
    if (buffer) {
      await buffer.applySnapshotUpdate(client, {
        taskId: value.taskId,
        readers: scope.readers ?? [],
        workspaceRevision: event.workspaceRevision,
        snapshot: JSON.stringify(persistedSnapshot),
        occurredAt: event.occurredAt,
        latestSubmissionCommitSha,
      });
      return { taskId: value.taskId, snapshot };
    }
    await client.query(
      `UPDATE ha_task_snapshots
          SET readers = $1::text[],
              workspace_revision = $2::bigint,
              snapshot = $3::jsonb,
              updated_at = $4::timestamptz,
              latest_submission_commit_sha = $9::text
        WHERE tenant_id = $5
          AND project_id = $6
          AND policy_epoch = $7
          AND task_id = $8
          AND workspace_revision < $2::bigint`,
      [
        [...(scope.readers ?? [])],
        event.workspaceRevision,
        JSON.stringify(persistedSnapshot),
        event.occurredAt,
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        value.taskId,
        latestSubmissionCommitSha,
      ],
    );
    return { taskId: value.taskId, snapshot };
  }
  if (entity.kind === "relation") {
    await storeRelation(client, scope, event, tables, tracker);
    return { taskId: null, snapshot: null };
  }
  return { taskId: null, snapshot: null };
}

async function storeEntityPin(
  client: PoolClient,
  scope: PgProjectionScope,
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "entity-pin-event/v1" }>,
  tables: Set<string>,
): Promise<void> {
  const match = /^task\/(.+)$/u.exec(event.payload.entityRef);
  if (!match) return;
  const pinned = event.type === "entity_pinned",
    buffer = getActivePgTaskSnapshotBuffer(client, scope);
  if (buffer) {
    await buffer.applyPin(client, match[1]!, pinned, getClientDialectCapabilities(client).supportsExtendedJsonb);
  } else if (getClientDialectCapabilities(client).supportsExtendedJsonb) {
    await client.query(
      `UPDATE ha_task_snapshots
         SET snapshot = jsonb_set(snapshot, '{task,pinned}', to_jsonb($1::boolean), true)
       WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND task_id=$5`,
      [pinned, scope.tenantId, scope.projectId, scope.policyEpoch, match[1]],
    );
  } else {
    const existing = await client.query<{ readonly snapshot: Record<string, unknown> }>(
      `SELECT snapshot FROM ha_task_snapshots
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4 FOR UPDATE`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, match[1]],
    );
    const current = existing.rows[0]?.snapshot;
    if (current && typeof current === "object") {
      const task = current.task && typeof current.task === "object" ? (current.task as Record<string, unknown>) : {};
      await client.query(
        `UPDATE ha_task_snapshots SET snapshot = $1::jsonb
         WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND task_id=$5`,
        [
          JSON.stringify({ ...current, task: { ...task, pinned } }),
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          match[1],
        ],
      );
    }
  }
  tables.add("ha_task_snapshots");
}

async function storeEntityEvent(
  client: PoolClient,
  scope: PgProjectionScope,
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "entity-event/v1" | "agent-entity-event/v1" }>,
  tables: Set<string>,
  readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>,
): Promise<void> {
  const payload = event.payload as unknown as Record<string, unknown>;
  const kind = String(payload.entityKind ?? "");
  const id = String(payload.entityId ?? "");
  if ((event.type as string) === "entity_deleted") {
    if (kind !== "agent" && kind !== "squad") return;
    await client.query(
      `DELETE FROM ${kind === "agent" ? "ha_agents" : "ha_squads"} WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND ${kind === "agent" ? "agent_id" : "squad_id"}=$4`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, id],
    );
    tables.add(kind === "agent" ? "ha_agents" : "ha_squads");
    return;
  }
  if ((event.type as string) === "agent_retired") {
    const patch = {
      lifecycleState: "retired",
      retirement: {
        retiredAt: payload.retiredAt,
        reason: payload.reason,
        ...(payload.successor === undefined ? {} : { successor: payload.successor }),
      },
    };
    if (getClientDialectCapabilities(client).supportsExtendedJsonb) {
      await client.query(
        `UPDATE ha_agents SET declaration = declaration || $1::jsonb, workspace_revision=$2, updated_at=$3::timestamptz WHERE tenant_id=$4 AND project_id=$5 AND policy_epoch=$6 AND agent_id=$7`,
        [
          JSON.stringify(patch),
          event.workspaceRevision,
          event.occurredAt,
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          id,
        ],
      );
    } else {
      const existing = await client.query<{ readonly declaration: Record<string, unknown> }>(
        `SELECT declaration FROM ha_agents WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND agent_id=$4 FOR UPDATE`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, id],
      );
      if (existing.rows[0]) {
        await client.query(
          `UPDATE ha_agents SET declaration = $1::jsonb, workspace_revision=$2, updated_at=$3::timestamptz WHERE tenant_id=$4 AND project_id=$5 AND policy_epoch=$6 AND agent_id=$7`,
          [
            JSON.stringify({ ...existing.rows[0].declaration, ...patch }),
            event.workspaceRevision,
            event.occurredAt,
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            id,
          ],
        );
      }
    }
    tables.add("ha_agents");
    return;
  }
  if (kind !== "agent" && kind !== "squad") return;
  let raw: unknown;
  let documentPath: string | null = null;
  let documentSha256: string | null = null;
  if (isEntityDeclarationEvent(event) && event.type === "entity_reference_declared") {
    raw = event.payload.descriptor;
  } else if (isEntityDeclarationEvent(event)) {
    const claim = event.payload.declarationDocumentClaim,
      bytes = await readContentBlob?.(claim.sha256);
    if (!bytes || bytes.byteLength !== claim.size)
      throw new Error(`entity declaration blob ${claim.sha256} is unavailable`);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`entity declaration blob ${claim.sha256} is not UTF-8`);
    }
    try {
      raw = JSON.parse(body);
    } catch {
      throw new Error(`entity declaration blob ${claim.sha256} is not JSON`);
    }
    documentPath = claim.path;
    documentSha256 = claim.sha256;
  } else return;
  const contract = requireEntityStoreKindContract(kind),
    entity =
      event.type === "entity_reference_declared"
        ? interpretEntityValue(contract, raw)
        : interpretReplayDeclaration(contract, raw, id),
    declaration = entity?.value ?? raw;
  if (entity && entity.id !== id) throw new Error("entity declaration identity mismatch");
  const table = kind === "agent" ? "ha_agents" : "ha_squads",
    idColumn = kind === "agent" ? "agent_id" : "squad_id";
  await client.query(
    dialectUpsertValuesSql(getClientDialectCapabilities(client), {
      table,
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: idColumn, valueSql: "$5::text" },
        { name: "workspace_revision", valueSql: "$6::bigint" },
        { name: "declaration_revision", valueSql: "$6::bigint" },
        { name: "declaration", valueSql: "$7::jsonb" },
        { name: "document_path", valueSql: "$8::text" },
        { name: "document_sha256", valueSql: "$9::text" },
        { name: "updated_at", valueSql: "$10::timestamptz" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", idColumn],
      updates: [
        { column: "readers", valueSql: "excluded.readers" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "declaration_revision", valueSql: "excluded.declaration_revision" },
        { column: "declaration", valueSql: "excluded.declaration" },
        { column: "document_path", valueSql: "excluded.document_path" },
        { column: "document_sha256", valueSql: "excluded.document_sha256" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
      whereSql: `${table}.workspace_revision < excluded.workspace_revision`,
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      id,
      event.workspaceRevision,
      JSON.stringify(declaration),
      documentPath,
      documentSha256,
      event.occurredAt,
    ],
  );
  tables.add(table);
}

async function storeEmbeddedRelations(
  client: PoolClient,
  scope: PgProjectionScope,
  event: PersistedCanonicalEventV1,
  tables: Set<string>,
  tracker?: PgRebuildMaterializationTracker,
  admitRelationCycles = false,
): Promise<void> {
  const executionSourceVersions: { readonly relationId: string; readonly workspaceRevision: number }[] = [];
  for (const record of derivedRelationRecordsForReplay(event)) {
    const relationId = record.relation_id;
    const previous = await client.query<{ readonly value: Record<string, unknown> }>(
      `SELECT value FROM ha_relations WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=$4`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, relationId],
    );
    if (previous.rows[0]) {
      const value = previous.rows[0].value;
      if (
        value.source !== record.source ||
        value.target !== record.target ||
        value.type !== record.type ||
        value.direction !== record.direction ||
        value.origin !== record.origin ||
        value.state !== record.state ||
        value.rationale !== record.rationale
      )
        throw new Error(`Embedded relation ${relationId} changed identity`);
    } else {
      const { strength: _strength, ...relation } = record;
      const derived: RelationEventV1 = relationCreatedEventForReplay(event, {
        ...relation,
        targetObservedVersion: await relationTargetVersion(client, scope, record.target),
      });
      await storeRelation(client, scope, derived, tables, tracker, admitRelationCycles);
    }
    if (record.source.startsWith("execution/"))
      executionSourceVersions.push({ relationId, workspaceRevision: event.workspaceRevision });
  }
  for (const { relationId, workspaceRevision } of executionSourceVersions)
    await recordExecutionRelationSourceVersion(client, scope, relationId, workspaceRevision);
}

async function recordExecutionRelationSourceVersion(
  client: PoolClient,
  scope: PgProjectionScope,
  relationId: string,
  workspaceRevision: number,
): Promise<void> {
  if (getClientDialectCapabilities(client).supportsExtendedJsonb) {
    await client.query(
      `UPDATE ha_relations
       SET value=jsonb_set(value, '{sourceObservedVersion}',
         to_jsonb(GREATEST(COALESCE((value->>'sourceObservedVersion')::bigint, 0), $1::bigint)), true)
       WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND relation_id=$5`,
      [workspaceRevision, scope.tenantId, scope.projectId, scope.policyEpoch, relationId],
    );
    return;
  }
  const existing = await client.query<{ readonly value: Record<string, unknown> }>(
    `SELECT value FROM ha_relations
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=$4 FOR UPDATE`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, relationId],
  );
  if (!existing.rows[0]) return;
  const current = existing.rows[0].value,
    prior = Number(current.sourceObservedVersion ?? 0),
    nextVersion = Math.max(Number.isFinite(prior) ? prior : 0, workspaceRevision);
  await client.query(
    `UPDATE ha_relations SET value=$1::jsonb
     WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND relation_id=$5`,
    [
      JSON.stringify({ ...current, sourceObservedVersion: nextVersion }),
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      relationId,
    ],
  );
}

async function relationEventWithTargetWitness(
  client: PoolClient,
  scope: PgProjectionScope,
  event: RelationEventV1 | Extract<PersistedCanonicalEventV1, { readonly schema: "migration-import-event/v1" }>,
): Promise<typeof event> {
  if (event.schema === "migration-import-event/v1") {
    if (event.payload.entity.kind !== "relation") return event;
    const relation = event.payload.entity.relation,
      currentVersion = await relationTargetVersion(client, scope, relation.target);
    if (currentVersion === null && /^person\/[A-Za-z][A-Za-z0-9_-]{0,62}$/u.test(relation.target))
      return {
        ...event,
        payload: {
          ...event.payload,
          entity: { ...event.payload.entity, relation: { ...relation, targetObservedVersion: null } },
        },
      } as unknown as typeof event;
    if (currentVersion === null) return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        entity: { ...event.payload.entity, relation: { ...relation, targetObservedVersion: currentVersion } },
      },
    } as unknown as typeof event;
  }
  if (event.type !== "relation_created" && event.type !== "relation_replaced") return event;
  const relation = event.payload.relation;
  if (relation.targetObservedVersion !== null) return event;
  const currentVersion = await relationTargetVersion(client, scope, relation.target);
  if (currentVersion === null) return event;
  return {
    ...event,
    payload: { ...event.payload, relation: { ...event.payload.relation, targetObservedVersion: currentVersion } },
  } as unknown as typeof event;
}

async function relationTargetVersion(
  client: PoolClient,
  scope: PgProjectionScope,
  target: string,
): Promise<EntityVersion | null> {
  // The observed version is part of the relation's global freshness (dec_E34C4284B48AFAF152D7BF1980):
  // the writer's reader set never filters the target witness.
  const witnesses = await readReplayWitnesses(client, scope, [target]);
  return witnesses.get(target)?.currentVersion ?? null;
}

/** Global (unfiltered) witnesses; during rebuild the task rows come from the snapshot buffer. */
async function readReplayWitnesses(
  client: PoolClient,
  scope: PgProjectionScope,
  refs: readonly string[],
): Promise<ReadonlyMap<string, EntityVersionWitness>> {
  const buffer = getActivePgTaskSnapshotBuffer(client, scope),
    taskIds = new Map<string, string>();
  if (buffer)
    for (const ref of refs) {
      const parsed = parseEntityRef(ref);
      if (parsed?.kind === "task" && !parsed.externalHarness) taskIds.set(ref, parsed.id);
    }
  const witnesses = new Map(
    await readEntityVersionWitnesses(
      client,
      scope,
      [],
      refs.filter((ref) => !taskIds.has(ref)),
    ),
  );
  if (buffer && taskIds.size > 0) {
    const revisions = await buffer.witnessRevisions(client, [...new Set(taskIds.values())], []);
    for (const [ref, id] of taskIds) {
      const revision = revisions.get(id);
      witnesses.set(
        ref,
        revision === undefined
          ? { entityRef: ref, freshness: "unknown", currentVersion: null }
          : { entityRef: ref, freshness: "current", currentVersion: revision },
      );
    }
  }
  return witnesses;
}

function migrationCreatedAt(
  event: Extract<PersistedCanonicalEventV1, { readonly schema: "migration-import-event/v1" }>,
): string {
  const createdAt = (event.payload as unknown as Record<string, unknown>).createdAt;
  return typeof createdAt === "string" ? createdAt : event.occurredAt;
}

async function updateProjectionMeta(
  client: PoolClient,
  scope: PgProjectionScope,
  watermark: number,
  sourceRevision: number,
  entityDeclarationWatermark?: number,
): Promise<void> {
  if (!Number.isSafeInteger(watermark) || watermark < 0 || !Number.isSafeInteger(sourceRevision) || sourceRevision < 0)
    throw new TypeError("projection revisions must be non-negative safe integers");
  if (watermark > sourceRevision)
    throw new Error(`projection watermark ${watermark} exceeds ledger head ${sourceRevision}`);
  const explicitDeclarationWatermark = entityDeclarationWatermark !== undefined,
    capabilities = getClientDialectCapabilities(client),
    metaSql = dialectUpsertValuesSql(capabilities, {
      table: "ha_projection_meta",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "projection_name", valueSql: "'task/v1'::text" },
        { name: "schema_version", valueSql: "$4::integer" },
        { name: "watermark", valueSql: "$5::bigint" },
        { name: "source_revision", valueSql: "$6::bigint" },
        { name: "state_digest", valueSql: "NULL::text" },
        { name: "updated_at", valueSql: "clock_timestamp()" },
        {
          name: "entity_declaration_watermark",
          valueSql: explicitDeclarationWatermark
            ? "$7::bigint"
            : "CASE WHEN $5::bigint <= 1::bigint THEN $5::bigint ELSE 0::bigint END",
        },
        { name: "artifact_index_version", valueSql: "1::smallint" },
        { name: "dispatch_lifecycle_version", valueSql: `${DISPATCH_LIFECYCLE_MODEL_VERSION}::smallint` },
        { name: "inbox_version", valueSql: `${INBOX_MODEL_VERSION}::smallint` },
        { name: "peer_request_version", valueSql: `${PEER_REQUEST_MODEL_VERSION}::smallint` },
        { name: "kb_document_version", valueSql: `${KB_DOCUMENT_MODEL_VERSION}::smallint` },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "projection_name"],
      updates: [
        { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
        { column: "schema_version", valueSql: "excluded.schema_version" },
        { column: "readers", valueSql: "'{}'::text[]" },
        { column: "watermark", valueSql: "GREATEST(ha_projection_meta.watermark, excluded.watermark)" },
        {
          column: "source_revision",
          valueSql: "GREATEST(ha_projection_meta.source_revision, excluded.source_revision)",
        },
        {
          column: "entity_declaration_watermark",
          valueSql: explicitDeclarationWatermark
            ? "excluded.entity_declaration_watermark"
            : `CASE WHEN ha_projection_meta.entity_declaration_watermark >= ha_projection_meta.watermark
         AND ha_projection_meta.entity_declaration_watermark >= excluded.watermark - 1
         THEN GREATEST(ha_projection_meta.entity_declaration_watermark, excluded.watermark)
         ELSE ha_projection_meta.entity_declaration_watermark END`,
        },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
    }),
    metaParams = explicitDeclarationWatermark
      ? [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          PG_PROJECTION_SCHEMA_VERSION,
          watermark,
          sourceRevision,
          entityDeclarationWatermark,
        ]
      : [scope.tenantId, scope.projectId, scope.policyEpoch, PG_PROJECTION_SCHEMA_VERSION, watermark, sourceRevision];
  let drainedRefs: readonly string[];
  if (capabilities.supportsOnConflict) {
    // The cut's meta row and the drain of this transaction's relation-freshness marks share one statement;
    // the marked relations are recomputed before the transaction commits the cut (dec_E34C4284B48AFAF152D7BF1980).
    const drained = await client.query<{ readonly ref: string }>(
      `${pgOwnDirtyRelationRefsCte(capabilities)}, meta AS (${metaSql})
       SELECT ref FROM own_dirty_refs`,
      metaParams,
    );
    drainedRefs = drained.rows.map(({ ref }) => ref);
  } else {
    const currentXact = capabilities.supportsXid8 ? "pg_current_xact_id()" : "txid_current()";
    await client.query(metaSql, metaParams);
    const drained = await client.query<{ readonly ref: string }>(
      `DELETE FROM ha_relation_freshness_dirty
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND xact=${currentXact}
       RETURNING ref`,
      [scope.tenantId, scope.projectId, scope.policyEpoch],
    );
    drainedRefs = drained.rows.map(({ ref }) => ref);
  }
  await refreshPgRelationFreshnessForRefs(client, scope, drainedRefs);
}

export function projectionStateDigest(snapshots: readonly TaskLifecycleSnapshot[]): `sha256:${string}` {
  const ordered = [...snapshots].sort((left, right) => {
    const leftId = left.task?.taskId ?? "";
    const rightId = right.task?.taskId ?? "";
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
  return `sha256:${sha256Text(JSON.stringify(ordered))}`;
}
