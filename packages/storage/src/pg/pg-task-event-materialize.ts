import { fillPgDefaultEventSummaries, pgDefaultEventSummaryEntry } from "./pg-event-read-index-migration.ts";
import { pgEventShapeReplayInput } from "./pg-event-shape-replay.ts";
import { initializePgDecisionReadStatus } from "./pg-decision-read-status.ts";
import { projectPgDecisionReads, rebuildPgDecisionSearchAll } from "./pg-decision-search.ts";
import {
  pgOwnDirtyRelationRefsCte,
  refreshPgDirtyRelationFreshness,
  refreshPgRelationFreshnessForRefs,
} from "./pg-relation-freshness.ts";
import { dialectUpsertSelectSql, dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import {
  PG_PROJECTION_VALUE_BUFFER_MAX_ENTRIES,
  PgProjectionValueBuffer,
  attachPgProjectionValueBuffer,
  detachPgProjectionValueBuffer,
} from "./pg-projection-value-buffer.ts";
import {
  PG_TASK_SNAPSHOT_BUFFER_MAX_ENTRIES,
  PgTaskSnapshotBuffer,
  attachPgTaskSnapshotBuffer,
  detachPgTaskSnapshotBuffer,
} from "./pg-task-snapshot-buffer.ts";
import {
  PG_DOCUMENT_POINTER_BUFFER_MAX_ENTRIES,
  PgDocumentPointerBuffer,
  attachPgDocumentPointerBuffer,
  batchedContentReader,
  detachPgDocumentPointerBuffer,
  type PgReadContentBlobs,
} from "./pg-document-pointer-buffer.ts";
import { DISPATCH_LIFECYCLE_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { INBOX_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/inbox.ts";
import { PEER_REQUEST_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { KB_DOCUMENT_MODEL_VERSION } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import {
  PgRebuildMaterializationTracker,
  materializePgQueryModels,
  initializePgTerminalMaterialization,
} from "./pg-query-model-materialize.ts";
import { flushPgArtifactDocuments } from "./pg-artifact-timeline.ts";
import type { PoolClient } from "pg";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  PG_PROJECTION_SCHEMA_VERSION,
  PG_REBUILDABLE_PROJECTION_TABLES,
  assertPgProjectionSchemaVersion,
} from "./pg-projection-schema.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { readPgContentBlobDual, withAppendedBlobs } from "../postgres/pg-blob-read.ts";
import { runFoldAsync } from "../projection/algebraic-delta/delta-ops.ts";
import { foldCanonicalEvent } from "../projection/algebraic-delta/fold-event.ts";
import { createPgFoldReadResolver, executePgDeltaOps } from "./pg-delta-driver.ts";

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
  const ready = await admitProjectionGeneration(client, scope);
  const replay = await pgEventShapeReplayInput(
    client,
    scope,
    [input.event],
    input.sourceHeadRevision ?? input.sourceRevision ?? input.event.workspaceRevision,
    input.readContentBlob,
  );
  if (replay) return rebuildPgProjection(client, scope, replay);
  const receipt = await materializeProjectionEvent(client, scope, input, {
    decisionReadStatusReady: ready?.decision_ready,
    terminalMembershipReady: ready?.terminal_ready,
  });
  await fillPgDefaultEventSummaries(client, scope, [pgDefaultEventSummaryEntry(input.event, input.sourceRevision)]);
  return receipt;
}

// Keep readiness scoped to this transaction. The status key and two exact PK probes
// share the generation read, including the projection's reader visibility predicate.
async function admitProjectionGeneration(client: PoolClient, scope: PgProjectionScope) {
  const result = await client.query<{ schema_version: number; decision_ready: boolean; terminal_ready: boolean }>(
    `SELECT schema_version,
       EXISTS (SELECT 1 FROM ha_decision_read_status WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3) AS decision_ready,
       (SELECT count(*)=2 FROM ha_projection_values
        WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='materialization-index' AND owner_id=''
          AND entity_id IN ('v2','history-v1') AND (cardinality($4::text[])=0 OR readers && $4::text[])
          AND value=CASE entity_id WHEN 'v2' THEN '{"version":2}' ELSE '{"version":1}' END) AS terminal_ready
     FROM ha_projection_meta WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, [...(scope.readers ?? [])]],
  );
  const row = result.rows[0];
  assertPgProjectionSchemaVersion(row?.schema_version);
  return row;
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
  const tables = new Set<string>();
  const driverCtx = {
    readContentBlob: input.readContentBlob,
    blobStore: input.blobStore,
    tracker: input.rebuildMaterialization,
    tables,
  };
  const batch = await runFoldAsync(
    foldCanonicalEvent(input.event, {
      documentProofMode: "ledger-admitted",
      admitRelationCycles: options.admitRelationCycles === true,
      sourceRevision: input.sourceRevision,
    }),
    createPgFoldReadResolver(client, scope, driverCtx),
  );
  const { event, revision, taskId, snapshot } = batch;
  if (!batch.skippedRetiredCi && !batch.unknownForwardEvent) {
    await executePgDeltaOps(client, scope, batch.ops, driverCtx);
    if (!options.terminalMembershipReady) {
      await initializePgTerminalMaterialization(client, scope, revision, input.rebuildMaterialization, input.blobStore);
    }
    await materializePgQueryModels(client, scope, { ...input, event }, snapshot);
    if (!options.deferDecisionReads) await projectPgDecisionReads(client, scope, event, input.blobStore);
  }
  tables.add("ha_projection_values");
  if (!options.deferProjectionMeta) {
    await updateProjectionMeta(client, scope, revision, input.sourceHeadRevision ?? input.sourceRevision ?? revision);
  }
  return { revision, taskId, snapshot, tables: [...tables].sort() };
}

/** A2 calls this only for a newly accepted batch, inside the ledger transaction.
 * Only the multi-session external PostgreSQL writer opts into live relation-cycle admission;
 * direct projection, replay and parity callers mirror ledger-admitted relations unchanged.
 * Replayed commands return at canonical op-id admission before invoking this hook. */
export async function materializePgProjectionEvents(
  client: PoolClient,
  scope: PgProjectionScope,
  input: {
    readonly revision: number;
    readonly events: readonly PersistedCanonicalEventV1[];
    /** Only the append hook supplies this map, after inserting summaries and admitting claims. */
    readonly appendedBlobs?: ReadonlyMap<string, { readonly body: Uint8Array }>;
  },
  store?: ContentBlobStore,
  options: { readonly admitLiveRelationCycles?: boolean } = {},
): Promise<void> {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0)
    throw new TypeError("projection source head must be a non-negative safe integer");
  const last = input.events.at(-1);
  if (last && last.workspaceRevision !== input.revision)
    throw new Error("projection event batch does not end at its declared ledger head");
  const blobs = input.appendedBlobs,
    blobStore = store && blobs?.size ? withAppendedBlobs(store, scope, blobs) : store,
    readContentBlob = (sha256: string) => readPgContentBlobDual(client, scope, sha256, blobStore),
    ready = await admitProjectionGeneration(client, scope);
  const replay = await pgEventShapeReplayInput(client, scope, input.events, input.revision, readContentBlob);
  if (replay) {
    await rebuildPgProjection(client, scope, { ...replay, blobStore });
    return;
  }
  // Upgrade membership once in the accepting transaction; each event below still
  // settles its lifecycle/relation neighborhood against the current projection.
  if (!ready?.decision_ready) await initializePgDecisionReadStatus(client, scope);
  if (!ready?.terminal_ready)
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
  if (!blobs)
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
