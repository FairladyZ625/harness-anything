import type { receiptAcceptanceStatuses } from "@harness-anything/kernel/internal/domain/receipt-acceptance.ts";
import { documentNodeKind } from "../document-node-kind.ts";
import {
  storageReadPolicy,
  validateStorageReadWindow,
} from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { migrationWritable, type StorageMigrationRecord } from "../migration/types.ts";
import type { Pool, PoolClient } from "pg";
import {
  serializePersistedCanonicalEvent,
  type CanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  TaskEventStoreError,
  canonicalEventEntityRefs,
  type CanonicalWriteBundle,
  type CanonicalEventStore,
} from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import {
  canonicalEventFleetSummary,
  canonicalEventSummary,
} from "@harness-anything/kernel/internal/domain/canonical-event-summary.ts";
import {
  canonicalEventContentClaims,
  canonicalEventCut,
  canonicalLedgerCut,
  validateCanonicalWriteBundle,
} from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  afterPostgresCommit,
  withPostgresTransaction,
  advanceConfirmedRepoCut,
  resolveConfirmedRepoCut,
  type ConfirmedRepoCut,
} from "./transaction.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "./dialect.ts";
import {
  assertAuthorizedReplacements,
  requiresReplacementAuthorization,
  type DocumentHead,
  type DocumentNode,
} from "../store/task-event-store-replacement-authorization.ts";
import {
  canonicalDocumentClaims,
  canonicalDocumentMode,
  canonicalDocumentRetirements,
} from "@harness-anything/kernel/internal/ports/canonical-document-claims.ts";

import type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import type { ContentBlobStore } from "./content-blob-store.ts";
import {
  readPgContentBlobBase64Dual,
  readPgContentBlobRangeDual,
  resolvePgContentBlobRow,
  s3RowReadable,
  uploadContentBlobsForClaimCheck,
} from "./pg-blob-read.ts";
import { readPgEventWindow, type PgReadEventWindowPayload } from "./pg-event-window.ts";
export type { PostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
export interface PostgresAppendHooks {
  readonly blobStore?: ContentBlobStore;
  readonly onSyncRepInterrupted?: (notice: {
    readonly repoId: string;
    readonly opId: string;
    readonly code?: string;
    readonly routine?: string;
    readonly file?: string;
    readonly message?: string;
  }) => void;
  /** A4 may supply live authored bytes. Without a worktree, only canonical document bases are available. */
  readonly readAuthoredDocument?: (path: string) => DocumentNode | null | Promise<DocumentNode | null>;
  /** A3 updates its projection and watermark using this same transaction/client. Never commit here. */
  readonly project?: (
    client: PoolClient,
    value: {
      readonly revision: number;
      readonly events: readonly CanonicalEventV1[];
      readonly appendedBlobs: ReadonlyMap<string, { readonly body: Uint8Array }>;
    },
  ) => Promise<void>;
}
export interface PostgresAppendResult {
  readonly outcome: OutcomeRow;
  readonly head: HeadRow;
  readonly replicationSequence: string | null;
  readonly replayed: boolean;
}
export type PostgresReadOperation =
  | "head"
  | "events"
  | "event"
  | "document-retirement-revision"
  | "outcome"
  | "content-blob"
  | "content-blob-range"
  | "content-blob-size"
  | "stream"
  | "batch"
  | "window";

export interface PostgresReadOptions {
  readonly blobStore?: ContentBlobStore;
  readonly signal?: AbortSignal;
}

export async function executePostgresRead(
  pool: Pool,
  scope: PostgresEventStoreScope,
  operation: PostgresReadOperation,
  payload: unknown,
  options: PostgresReadOptions = {},
): Promise<unknown> {
  if (operation === "content-blob") {
    return readPgContentBlobBase64Dual(pool, scope, (payload as ReadContentBlobPayload).sha256, options);
  }
  if (operation === "content-blob-range") {
    return readPgContentBlobRangeDual(pool, scope, payload as ReadContentBlobRangePayload, options);
  }
  return withPostgresTransaction(
    pool,
    async (client) => {
      const repoId = (payload as { repoId?: string }).repoId,
        cut = repoId === undefined ? null : await resolveConfirmedRepoCut(client, scope, repoId);
      switch (operation) {
        case "stream":
        case "batch": {
          const input = payload as { repoId: string; cursor?: string | null; maxItems?: number },
            after = input.cursor == null ? 0 : Number(input.cursor),
            limit = operation === "stream" ? undefined : input.maxItems;
          const rows = operation === "batch" ? limit! : storageReadPolicy.defaultValue.minimumRows;
          if (!validateStorageReadWindow(rows, undefined, after))
            throw new TaskEventStoreError("invalid_store", "event batch cursor or size is invalid");
          const sourceRevision = cut?.confirmedRevision ?? 0,
            events = (
              await readEvents(client, scope, { repoId: input.repoId, afterRevision: after, limit }, sourceRevision)
            ).map((body) => JSON.parse(body) as CanonicalEventV1),
            next = events.at(-1)?.workspaceRevision ?? after;
          return operation === "stream"
            ? { schema: "canonical-event-stream/v1", revision: sourceRevision, events }
            : {
                sourceRevision,
                events,
                cursor: events.length ? String(next) : (input.cursor ?? null),
                done: next >= sourceRevision,
                accessedItems: events.length,
              };
        }
        case "head":
          return readConfirmedHead(client, scope, repoId!, cut);
        case "events":
          return readEvents(client, scope, payload as ReadEventsPayload, cut?.confirmedRevision ?? 0);
        case "window":
          return readPgEventWindow(
            client,
            scope,
            payload as PgReadEventWindowPayload,
            cut?.confirmedRevision ?? 0,
            cut?.history,
          );
        case "event":
          return readEvent(client, scope, payload as ReadEventPayload, cut?.confirmedRevision ?? 0);
        case "document-retirement-revision": {
          const { path } = payload as { path: string };
          const result = await client.query<{ revision: string }>(
            "SELECT revision FROM ha_document_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 " +
              "AND policy_epoch=$4 AND path=$5 AND sha256 IS NULL AND revision <= $6",
            [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, path, cut?.confirmedRevision ?? 0],
          );
          return result.rows[0] ? Number(result.rows[0].revision) : null;
        }
        case "outcome":
          return readOutcome(client, scope, payload as ReadOutcomePayload, cut?.confirmedSequence ?? 0);
        case "content-blob-size":
          return readContentBlobSize(client, scope, payload as ReadContentBlobPayload);
        default:
          return assertNever(operation);
      }
    },
    scope,
    { isolationLevel: "repeatable read" },
  );
}

interface PostgresAppendPayload {
  readonly repoId: string;
  readonly writerFence: { readonly repoId: string; readonly holderId: string; readonly epoch: number };
  readonly expectedRevision: number;
  readonly bundle?: CanonicalWriteBundle;
  readonly rejection?: Parameters<NonNullable<CanonicalEventStore["appendRejection"]>>[0];
}

interface ReadEventsPayload {
  readonly repoId: string;
  readonly query?: {
    readonly type?: string;
    readonly entity?: string;
    readonly actor?: string;
    readonly after?: string;
    readonly before?: string;
    readonly revisionBound?: number;
    readonly limit: number;
  };
  readonly afterRevision?: number;
  readonly limit?: number;
}
interface ReadEventPayload {
  readonly repoId: string;
  readonly key: "op_id" | "event_id" | "revision";
  readonly value: string | number;
}
interface ReadOutcomePayload {
  readonly repoId: string;
  readonly opId: string;
}
interface ReadContentBlobPayload {
  readonly sha256: string;
}
interface ReadContentBlobRangePayload extends ReadContentBlobPayload {
  readonly offset: number;
  readonly maxBytes: number;
}

export async function executePostgresAppend(
  pool: Pool,
  scope: PostgresEventStoreScope,
  input: PostgresAppendPayload,
  hooks: PostgresAppendHooks = {},
  signal?: AbortSignal,
): Promise<PostgresAppendResult> {
  if ((input.bundle === undefined) === (input.rejection === undefined))
    throw new TaskEventStoreError("invalid_write_plan", "PostgreSQL append requires one bundle or rejection");
  const repoId = required(input.repoId, "repoId"),
    fence = input.writerFence;
  if (!fence || fence.repoId !== repoId || !fence.holderId || !Number.isSafeInteger(fence.epoch) || fence.epoch < 1)
    throw new TaskEventStoreError("revision_conflict", "writer epoch fence does not match the PostgreSQL repository");
  // Serialize and validate immutable input before entering the repository lock.
  const prepared = input.bundle ? prepareBundle(input.bundle, repoId) : null,
    events = prepared?.events ?? [],
    blobs = prepared ? [...prepared.blobs.values()] : [],
    claims = prepared?.claims ?? [],
    opId = input.bundle?.event.opId ?? input.rejection!.opId,
    intentDigest = prepared?.intentDigest ?? input.rejection!.intentDigest,
    summary = input.bundle?.event.type ?? input.rejection!.summary,
    rejectionCode = input.rejection?.rejectionCode,
    genesisHeadDigest = canonicalLedgerCut(repoId, null).headDigest,
    useExternalBlobStore = hooks.blobStore?.backend === "s3";

  // Claim-Check write: upload immutable content blobs to external S3 outside any PG transaction
  // and outside the ha_repo_heads FOR UPDATE lock.
  if (useExternalBlobStore && blobs.length > 0) {
    await uploadContentBlobsForClaimCheck(hooks.blobStore!, scope, blobs, signal);
  }

  let committing = false;
  return withPostgresTransaction(
    pool,
    async (client) => {
      const capabilities = getClientDialectCapabilities(client);
      signal?.throwIfAborted();
      await client.query(
        `SELECT set_config('synchronous_commit','on',true), set_config('statement_timeout','0',true)${
          capabilities.supportsTransactionDurationGuc ? ", set_config('transaction_timeout','0',true)" : ""
        }`,
      );
      if (!capabilities.supportsOnConflict) {
        // MERGE INTO skips BEFORE triggers when ha_repo_heads already exists; acquire the
        // repository-wide authority SHARE lock first so append and migration keep authority -> head order.
        await client.query("SELECT public.ha_acquire_repo_writer_epoch_share($1, $2, $3, $4)", [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          repoId,
        ]);
      }
      await client.query(
        dialectUpsertValuesSql(capabilities, {
          table: "ha_repo_heads",
          columns: [
            { name: "tenant_id", valueSql: "$1::text" },
            { name: "project_id", valueSql: "$2::text" },
            { name: "repo_id", valueSql: "$3::text" },
            { name: "revision", valueSql: "0::bigint" },
            { name: "readers", valueSql: "$4::text[]" },
            { name: "policy_epoch", valueSql: "$5::bigint" },
          ],
          conflictColumns: ["tenant_id", "project_id", "repo_id"],
        }),
        [scope.tenantId, scope.projectId, repoId, scope.readers, scope.policyEpoch],
      );
      const locked = (
        await client.query<HeadRow>(
          `SELECT revision, head_op_id, head_event_digest, head_digest, writer_holder_id, writer_epoch, replication_history, migration_control
           FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 FOR UPDATE`,
          [scope.tenantId, scope.projectId, repoId],
        )
      ).rows[0];
      if (!locked)
        throw new TaskEventStoreError("revision_conflict", "PostgreSQL repository head is outside the active scope");

      // A separate READ COMMITTED statement sees the winner after any wait on the head.
      // Already settled commands remain replayable during migration freezes.
      const previous = await readOutcome(client, scope, { repoId, opId });
      if (previous) return replayOutcome(client, scope, repoId, previous, intentDigest);

      if (!migrationWritable(locked.migration_control ?? null))
        throw new TaskEventStoreError(
          "revision_conflict",
          "storage_migration_read_only: recover the persisted migration before writing",
        );

      const currentEpoch = Number(locked.writer_epoch);
      if (fence.epoch < currentEpoch)
        throw new TaskEventStoreError("revision_conflict", `writer epoch ${fence.epoch} is stale`);
      if (
        fence.epoch === currentEpoch &&
        locked.writer_holder_id !== null &&
        fence.holderId !== locked.writer_holder_id
      )
        throw new TaskEventStoreError("revision_conflict", `writer epoch ${fence.epoch} belongs to another holder`);
      const headRevision = Number(locked.revision);
      signal?.throwIfAborted();
      if (input.expectedRevision !== headRevision)
        throw new TaskEventStoreError(
          "revision_conflict",
          `expected revision ${input.expectedRevision} must equal current revision ${headRevision}`,
        );
      for (const [offset, event] of events.entries())
        if (event.revision !== headRevision + offset + 1)
          throw new TaskEventStoreError(
            "revision_conflict",
            `workspace revision ${event.revision} must equal allocated revision ${headRevision + offset + 1}`,
          );

      const members = input.bundle ? [...(input.bundle.preceding ?? []), input.bundle] : [];
      await authorizeReplacements(client, scope, repoId, members, hooks);

      const insertedBlobShas = new Set<string>();
      for (const blob of blobs) {
        const inserted = useExternalBlobStore
          ? await client.query(
              dialectUpsertValuesSql(capabilities, {
                table: "ha_content_blobs",
                columns: [
                  { name: "tenant_id", valueSql: "$1::text" },
                  { name: "project_id", valueSql: "$2::text" },
                  { name: "sha256", valueSql: "$3::text" },
                  { name: "size", valueSql: "$4::bigint" },
                  { name: "body", valueSql: "$5::bytea" },
                  { name: "readers", valueSql: "$6::text[]" },
                  { name: "policy_epoch", valueSql: "$7::bigint" },
                  { name: "storage_backend", valueSql: "$8::text" },
                ],
                conflictColumns: ["tenant_id", "project_id", "sha256"],
              }),
              [scope.tenantId, scope.projectId, blob.sha256, blob.size, null, scope.readers, scope.policyEpoch, "s3"],
            )
          : await client.query(
              dialectUpsertValuesSql(capabilities, {
                table: "ha_content_blobs",
                columns: [
                  { name: "tenant_id", valueSql: "$1::text" },
                  { name: "project_id", valueSql: "$2::text" },
                  { name: "sha256", valueSql: "$3::text" },
                  { name: "size", valueSql: "$4::bigint" },
                  { name: "body", valueSql: "$5::bytea" },
                  { name: "readers", valueSql: "$6::text[]" },
                  { name: "policy_epoch", valueSql: "$7::bigint" },
                ],
                conflictColumns: ["tenant_id", "project_id", "sha256"],
              }),
              [scope.tenantId, scope.projectId, blob.sha256, blob.size, blob.body, scope.readers, scope.policyEpoch],
            );
        if (inserted.rowCount === 1) insertedBlobShas.add(blob.sha256);
      }
      // Blobs inserted above were validated by prepareBundle() before FOR UPDATE; verify remaining
      // pre-existing (or conflict-skipped) references with one metadata-only query under active RLS.
      const uninsertedBlobRefs = claims.filter((ref) => !insertedBlobShas.has(ref.sha256));
      if (uninsertedBlobRefs.length > 0) {
        const storedRows = (
          await client.query<{ readonly sha256: string; readonly size: string | number }>(
            "SELECT sha256, size FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
            [scope.tenantId, scope.projectId, uninsertedBlobRefs.map((ref) => ref.sha256)],
          )
        ).rows;
        const storedSizes = new Map(storedRows.map((row) => [row.sha256, Number(row.size)]));
        for (const ref of uninsertedBlobRefs) {
          if (storedSizes.get(ref.sha256) !== ref.size)
            throw new TaskEventStoreError(
              "invalid_write_plan",
              "canonical event references a missing or mismatched content blob",
            );
        }
      }

      const recordedAt = new Date().toISOString();
      for (const event of events) {
        const { parsedEvent } = event;
        await client.query(
          `INSERT INTO ha_events
              (tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,summary_json,event_digest,occurred_at,
               actor_refs,entity_refs,readers,policy_epoch,recorded_at,default_summary_json)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            scope.tenantId,
            scope.projectId,
            repoId,
            event.revision,
            event.opId,
            event.eventId,
            event.eventType,
            event.eventJson,
            // One bounded header computed by the same canonical summary used at read time. Keeping
            // it as text (never jsonb) is what makes legal NUL provider bytes readable.
            JSON.stringify(canonicalEventFleetSummary(parsedEvent)),
            event.eventDigest,
            event.occurredAt,
            event.actorRefs,
            event.entityRefs,
            scope.readers,
            scope.policyEpoch,
            recordedAt,
            JSON.stringify(canonicalEventSummary(parsedEvent)),
          ],
        );
        await updateDocumentHeads(client, scope, repoId, parsedEvent);
      }

      const finalEvent = events.at(-1),
        revision = finalEvent?.revision ?? headRevision,
        headOpId = finalEvent?.opId ?? locked.head_op_id,
        headEventDigest = finalEvent?.eventDigest ?? locked.head_event_digest,
        headDigest = finalEvent ? prepared!.headDigest : locked.head_digest;
      await client.query(
        `UPDATE ha_repo_heads SET revision=$4, head_op_id=$5, head_event_digest=$6, head_digest=$7,
             writer_holder_id=$8, writer_epoch=$9, readers=$10, policy_epoch=$11, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3`,
        [
          scope.tenantId,
          scope.projectId,
          repoId,
          revision,
          headOpId,
          headEventDigest,
          headDigest,
          fence.holderId,
          fence.epoch,
          scope.readers,
          scope.policyEpoch,
        ],
      );
      const position = (
        await client.query<{ readonly sequence: string }>(
          `INSERT INTO ha_replication_positions
            (tenant_id,project_id,repo_id,sequence,revision,last_op_id,head_digest,writer_holder_id,writer_epoch,readers,policy_epoch,history)
           SELECT $1,$2,$3,COALESCE(MAX(sequence),0)+1,$4,$5,$6,$7,$8,$9,$10,$11
           FROM ha_replication_positions WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3
           RETURNING sequence`,
          [
            scope.tenantId,
            scope.projectId,
            repoId,
            revision,
            opId,
            headDigest ?? genesisHeadDigest,
            fence.holderId,
            fence.epoch,
            scope.readers,
            scope.policyEpoch,
            locked.replication_history,
          ],
        )
      ).rows[0]!;
      const outcome = {
        op_id: opId,
        replication_sequence: position.sequence,
        status: rejectionCode === undefined ? "accepted_durable" : "rejected",
        first_revision: finalEvent ? events[0]!.revision : null,
        last_revision: finalEvent ? finalEvent.revision : null,
        intent_digest: intentDigest,
        intent_summary: summary,
        rejection_code: rejectionCode ?? null,
        recorded_at: recordedAt,
        member_op_ids: events.map(({ opId }) => opId),
      } satisfies OutcomeRow;
      await client.query(
        `INSERT INTO ha_command_outcomes
            (tenant_id,project_id,repo_id,op_id,status,first_revision,last_revision,intent_digest,intent_summary,
             rejection_code,recorded_at,member_op_ids,readers,policy_epoch,replication_sequence)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          scope.tenantId,
          scope.projectId,
          repoId,
          outcome.op_id,
          outcome.status,
          outcome.first_revision,
          outcome.last_revision,
          outcome.intent_digest,
          outcome.intent_summary,
          outcome.rejection_code,
          recordedAt,
          outcome.member_op_ids,
          scope.readers,
          scope.policyEpoch,
          position.sequence,
        ],
      );
      await hooks.project?.(client, {
        revision,
        events: events.map(({ parsedEvent }) => parsedEvent),
        appendedBlobs: prepared?.blobs ?? new Map(),
      });
      signal?.throwIfAborted();
      await client.query("SELECT pg_notify('ha_event_ledger_changed', $1)", [
        JSON.stringify({
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          repoId,
          history: locked.replication_history,
          sequence: position.sequence,
          revision,
          headDigest,
        }),
      ]);
      signal?.throwIfAborted();
      afterPostgresCommit(client, () =>
        advanceConfirmedRepoCut(client, scope, repoId, {
          history: locked.replication_history,
          confirmedRevision: revision,
          confirmedSequence: Number(position.sequence),
        }),
      );
      return {
        outcome,
        head: {
          revision,
          head_op_id: headOpId,
          head_event_digest: headEventDigest,
          head_digest: headDigest,
          writer_holder_id: fence.holderId,
          writer_epoch: fence.epoch,
          replication_history: locked.replication_history,
        },
        replicationSequence: position.sequence,
        replayed: false,
      };
    },
    scope,
    {
      rollbackOnly: (result) => result.replayed,
      onCommitStarted: () => {
        committing = true;
      },
      onSyncRepInterrupted: (notice) => hooks.onSyncRepInterrupted?.({ ...notice, repoId, opId }),
    },
  ).catch((error: unknown) => {
    if (committing)
      throw Object.assign(
        new TaskEventStoreError("publication_indeterminate", error instanceof Error ? error.message : String(error)),
        { cause: error },
      );
    throw error;
  });
}

/** Read the admission state on the locked transaction, then run the same rules as SQLite. */
async function authorizeReplacements(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  members: readonly CanonicalWriteBundle[],
  hooks: PostgresAppendHooks,
): Promise<void> {
  if (!members.some(({ event }) => requiresReplacementAuthorization(event))) return;
  const paths = [
    ...new Set(
      members.flatMap(({ event }) => [
        ...canonicalDocumentClaims(event).map((claim) => claim.path),
        ...canonicalDocumentRetirements(event).map((claim) => claim.path),
      ]),
    ),
  ];
  const rows = (
    await client.query<{
      path: string;
      sha256: string | null;
      size: string | null;
      node_kind: DocumentHead["nodeKind"] | null;
      body: Buffer | null;
      blob_size: string | null;
      storage_backend: string | null;
      terminal_event_json: string | null;
    }>(
      `SELECT head.path,head.sha256,head.size,head.node_kind,blob.body,blob.size AS blob_size,blob.storage_backend,terminal.event_json AS terminal_event_json FROM ha_document_heads head
       LEFT JOIN ha_content_blobs blob ON blob.tenant_id=head.tenant_id AND blob.project_id=head.project_id AND blob.sha256=head.sha256
       LEFT JOIN ha_events terminal ON head.sha256 IS NULL AND head.path LIKE 'decisions/%'
         AND terminal.tenant_id=head.tenant_id AND terminal.project_id=head.project_id AND terminal.repo_id=head.repo_id AND terminal.revision=head.revision
     WHERE head.tenant_id=$1 AND head.project_id=$2 AND head.repo_id=$3 AND head.path=ANY($4::text[])`,
      [scope.tenantId, scope.projectId, repoId, paths],
    )
  ).rows;
  const heads = new Map<string, DocumentHead | "retired">(),
    bodies = new Map<string, Uint8Array>(),
    local = new Map<string, DocumentNode | null>();
  for (const row of rows) {
    const terminal = row.terminal_event_json ? (JSON.parse(row.terminal_event_json) as CanonicalEventV1) : null,
      retained =
        terminal?.schema === "decision-event/v1"
          ? terminal.payload.decisionDocumentClaim.path === row.path
            ? terminal.payload.decisionDocumentClaim
            : terminal.type === "decision_review_recorded"
              ? terminal.payload.carriedDocumentClaims?.find((candidate) => candidate.path === row.path)?.candidate
              : undefined
          : undefined;
    heads.set(
      row.path,
      row.sha256 === null
        ? retained
          ? { sha256: retained.sha256, size: retained.size, nodeKind: "file" }
          : "retired"
        : { sha256: row.sha256, size: Number(row.size), nodeKind: row.node_kind! },
    );
    if (row.sha256 !== null && row.blob_size !== null) {
      bodies.set(
        row.sha256,
        await resolvePgContentBlobRow(
          {
            sha256: row.sha256,
            size: row.blob_size,
            body: row.body,
            storage_backend: row.storage_backend,
          },
          scope,
          hooks.blobStore,
        ),
      );
    }
  }
  for (const target of paths) local.set(target, (await hooks.readAuthoredDocument?.(target)) ?? null);
  const existing = new Set(
    (
      await client.query<{ op_id: string }>(
        "SELECT op_id FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND op_id=ANY($4::text[])",
        [scope.tenantId, scope.projectId, repoId, members.map(({ event }) => event.opId)],
      )
    ).rows.map((row) => row.op_id),
  );
  assertAuthorizedReplacements(
    {
      eventExists: (opId) => existing.has(opId),
      documentHead: (target) => heads.get(target),
      readContentObject: (sha256) => bodies.get(sha256) ?? null,
      local: (target) => local.get(target) ?? null,
    },
    members,
  );
}

export async function updateDocumentHeads(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  event: CanonicalEventV1,
): Promise<void> {
  const changes = [
    ...canonicalDocumentClaims(event).map((claim) => ({
      path: claim.path,
      sha256: claim.sha256,
      size: claim.size,
      nodeKind: documentNodeKind(canonicalDocumentMode(event, claim.path)),
    })),
    ...canonicalDocumentRetirements(event).map((claim) => ({
      path: claim.path,
      sha256: null,
      size: null,
      nodeKind: null,
    })),
  ];
  const capabilities = getClientDialectCapabilities(client),
    upsertSql = dialectUpsertValuesSql(capabilities, {
      table: "ha_document_heads",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "repo_id", valueSql: "$3::text" },
        { name: "path", valueSql: "$4::text" },
        { name: "sha256", valueSql: "$5::text" },
        { name: "size", valueSql: "$6::bigint" },
        { name: "node_kind", valueSql: "$7::text" },
        { name: "revision", valueSql: "$8::bigint" },
        { name: "readers", valueSql: "$9::text[]" },
        { name: "policy_epoch", valueSql: "$10::bigint" },
      ],
      conflictColumns: ["tenant_id", "project_id", "repo_id", "path"],
      updates: [
        { column: "sha256", valueSql: "EXCLUDED.sha256" },
        { column: "size", valueSql: "EXCLUDED.size" },
        { column: "node_kind", valueSql: "EXCLUDED.node_kind" },
        { column: "revision", valueSql: "EXCLUDED.revision" },
        { column: "readers", valueSql: "EXCLUDED.readers" },
        { column: "policy_epoch", valueSql: "EXCLUDED.policy_epoch" },
      ],
    });
  for (const change of changes)
    await client.query(upsertSql, [
      scope.tenantId,
      scope.projectId,
      repoId,
      change.path,
      change.sha256,
      change.size,
      change.nodeKind,
      event.workspaceRevision,
      scope.readers,
      scope.policyEpoch,
    ]);
}

export interface HeadRow {
  readonly migration_control?: StorageMigrationRecord | null;
  readonly revision: string | number;
  readonly head_op_id: string | null;
  readonly head_event_digest: string | null;
  readonly head_digest: string | null;
  readonly writer_holder_id: string | null;
  readonly writer_epoch: string | number;
  readonly replication_history: string;
}
export interface OutcomeRow {
  readonly replication_sequence: string | null;
  readonly op_id: string;
  readonly status: Extract<(typeof receiptAcceptanceStatuses)[number], "accepted_durable" | "rejected">;
  readonly first_revision: string | number | null;
  readonly last_revision: string | number | null;
  readonly intent_digest: string;
  readonly intent_summary: string;
  readonly rejection_code: string | null;
  readonly recorded_at: string;
  readonly member_op_ids: readonly string[];
}

async function replayOutcome(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  previous: OutcomeRow,
  intentDigest: string,
): Promise<PostgresAppendResult> {
  const cut = await resolveConfirmedRepoCut(client, scope, repoId);
  if (!cut || previous.replication_sequence === null || Number(previous.replication_sequence) > cut.confirmedSequence)
    throw new TaskEventStoreError(
      "publication_indeterminate",
      "PostgreSQL operation has no synchronous replication proof",
    );
  if (previous.intent_digest !== intentDigest)
    throw new TaskEventStoreError("op_conflict", `opId ${previous.op_id} already names another command intent`);
  return {
    outcome: previous,
    head: (await readConfirmedHead(client, scope, repoId, cut))!,
    replicationSequence: null,
    replayed: true,
  };
}

async function readConfirmedHead(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  repoId: string,
  cut: ConfirmedRepoCut | null,
): Promise<HeadRow | null> {
  if (!cut) return null;
  const row = (
    await client.query<HeadRow>(
      `SELECT revision,head_op_id,head_event_digest,head_digest,writer_holder_id,writer_epoch,replication_history
     FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3`,
      [scope.tenantId, scope.projectId, repoId],
    )
  ).rows[0]!;
  if (Number(row.revision) <= cut.confirmedRevision) return row;
  const event = (
    await client.query<{ op_id: string; event_digest: `sha256:${string}` }>(
      "SELECT op_id,event_digest FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND revision=$4",
      [scope.tenantId, scope.projectId, repoId, cut.confirmedRevision],
    )
  ).rows[0];
  const confirmed = canonicalLedgerCut(
    repoId,
    event
      ? {
          revision: cut.confirmedRevision,
          opId: event.op_id,
          eventDigest: event.event_digest,
        }
      : null,
  );
  return {
    ...row,
    revision: cut.confirmedRevision,
    head_op_id: event?.op_id ?? null,
    head_event_digest: event?.event_digest ?? null,
    head_digest: event ? confirmed.headDigest : null,
  };
}

async function readEvents(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  input: ReadEventsPayload,
  through: number,
) {
  const clauses = ["tenant_id=$1", "project_id=$2", "repo_id=$3", "revision<=$4"],
    values: unknown[] = [scope.tenantId, scope.projectId, input.repoId, through];
  const add = (clause: string, value: unknown) => {
    values.push(value);
    clauses.push(clause.replace("?", `$${values.length}`));
  };
  if (input.query) {
    const query = input.query;
    if (!validateStorageReadWindow(query.limit))
      throw new TaskEventStoreError("invalid_store", "event query limit is invalid");
    if (query.type !== undefined) add("event_type=?", query.type);
    if (query.actor !== undefined) add("actor_refs @> ARRAY[?]::text[]", query.actor);
    if (query.after !== undefined) add("occurred_at>=?", query.after);
    if (query.before !== undefined) add("occurred_at<=?", query.before);
    if (query.revisionBound !== undefined) add("revision<?", query.revisionBound);
    if (query.entity !== undefined)
      add(
        query.entity.includes("/")
          ? "entity_refs @> ARRAY[?]::text[]"
          : "EXISTS (SELECT 1 FROM unnest(entity_refs) ref WHERE split_part(ref,'/',2)=?)",
        query.entity,
      );
    add("TRUE ORDER BY revision DESC LIMIT ?", query.limit);
  } else {
    if (
      !validateStorageReadWindow(
        input.limit ?? storageReadPolicy.defaultValue.minimumRows,
        undefined,
        input.afterRevision ?? storageReadPolicy.defaultValue.minimumRevision,
      )
    )
      throw new TaskEventStoreError("invalid_store", "event batch cursor or size is invalid");
    add("revision>?", input.afterRevision ?? 0);
    add("TRUE ORDER BY revision ASC LIMIT ?", input.limit ?? 2_147_483_647);
  }
  const result = await client.query<{ readonly event_json: string }>(
    `SELECT event_json FROM ha_events WHERE ${clauses.join(" AND ")}`,
    values,
  );
  return result.rows.map(({ event_json }) => event_json);
}

async function readEvent(client: PoolClient, scope: PostgresEventStoreScope, input: ReadEventPayload, through: number) {
  const columns = { op_id: "op_id", event_id: "event_id", revision: "revision" } as const,
    column = columns[input.key];
  if (!column) throw new TaskEventStoreError("invalid_store", "event lookup key is invalid");
  const row = (
    await client.query<{ readonly event_json: string }>(
      `SELECT event_json FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND ${column}=$4 AND revision<=$5 ORDER BY revision LIMIT 1`,
      [scope.tenantId, scope.projectId, input.repoId, input.value, through],
    )
  ).rows[0];
  return row?.event_json ?? null;
}

async function readOutcome(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  input: ReadOutcomePayload,
  through?: number,
) {
  // Append and migration partition event revisions into disjoint, contiguous command ranges.
  // Seek the first range ending at or after this event. Keep membership and confirmation
  // outside the seek: under FORCE RLS array containment cannot use the GIN index.
  const match =
    through === undefined
      ? "op_id=$4"
      : `
       op_id = ANY(ARRAY[$4::text, (
         SELECT op_id FROM ha_command_outcomes
         WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND policy_epoch=$6
           AND last_revision >= (SELECT revision FROM ha_events
             WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 AND op_id=$4)
         ORDER BY last_revision LIMIT 1
       )])
       AND (op_id=$4 OR $4=ANY(member_op_ids))
       AND replication_sequence IS NOT NULL AND replication_sequence<=$5`;
  const row = (
    await client.query<OutcomeRow>(
      `SELECT op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,replication_sequence,
            to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at,member_op_ids
     FROM ha_command_outcomes WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3
       AND ${match} ORDER BY recorded_at LIMIT 1`,
      [
        scope.tenantId,
        scope.projectId,
        input.repoId,
        input.opId,
        ...(through === undefined ? [] : [through, scope.policyEpoch]),
      ],
    )
  ).rows[0];
  return row ?? null;
}

async function readContentBlobSize(
  client: PoolClient,
  scope: PostgresEventStoreScope,
  input: ReadContentBlobPayload,
): Promise<number | null> {
  const row = (
    await client.query<{ readonly size: string; readonly external: boolean; readonly readers: readonly string[] }>(
      "SELECT size, body IS NULL AS external, readers FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
      [scope.tenantId, scope.projectId, input.sha256],
    )
  ).rows[0];
  if (!row || (row.external && !s3RowReadable(row.readers, scope.readers))) return null;
  const size = Number(row.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("stored content object size is invalid");
  return size;
}

function assertNever(value: never): never {
  throw new TypeError(`unsupported PostgreSQL read operation: ${value}`);
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new TaskEventStoreError("invalid_store", `PostgreSQL append requires ${label}`);
  return value;
}

function prepareBundle(bundle: CanonicalWriteBundle, repoId: string) {
  validateCanonicalWriteBundle(bundle);
  const members = [...(bundle.preceding ?? []), bundle],
    events = members.map(({ event }) => {
      const eventJson = serializePersistedCanonicalEvent(event);
      return {
        revision: event.workspaceRevision,
        opId: event.opId,
        eventId: event.eventId,
        eventType: event.type,
        eventJson,
        parsedEvent: JSON.parse(eventJson) as CanonicalEventV1,
        eventDigest: `sha256:${sha256Text(eventJson)}`,
        occurredAt: event.occurredAt,
        actorRefs: [event.actor.principal.personId, event.actor.executor?.id].filter(
          (value): value is string => !!value,
        ),
        entityRefs: canonicalEventEntityRefs(event),
      };
    }),
    claims = new Map<string, { readonly sha256: string; readonly size: number }>(),
    blobs = new Map<string, { readonly sha256: string; readonly size: number; readonly body: Buffer }>();
  // Individual bundle validation cannot detect conflicting claims across preceding members.
  for (const member of members) {
    for (const claim of canonicalEventContentClaims(member.event)) {
      const prior = claims.get(claim.sha256);
      if (prior && prior.size !== claim.size)
        throw new TaskEventStoreError("invalid_write_plan", "canonical bundle content claims conflict for one SHA");
      claims.set(claim.sha256, { sha256: claim.sha256, size: claim.size });
    }
    for (const blob of member.blobs) {
      blobs.set(blob.sha256, { sha256: blob.sha256, size: blob.size, body: Buffer.from(blob.body) });
    }
  }
  return {
    events,
    blobs,
    claims: [...claims.values()],
    intentDigest: `sha256:${sha256Text(JSON.stringify(events.map(({ eventJson }) => eventJson)))}`,
    headDigest: canonicalEventCut(repoId, bundle.event).headDigest,
  };
}
