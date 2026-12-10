import type { PoolClient } from "pg";
import type { ArtifactEntityState } from "@harness-anything/kernel/internal/domain/artifact-entity-state.ts";
import type { DecisionDocumentState } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import {
  currentDispatchAttempt,
  dispatchGroupIsActive,
  type DispatchLifecycleGroup,
  type DispatchTaskLease,
} from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { parseEntityRef } from "@harness-anything/kernel/internal/domain/entity-ref.ts";
import { isTerminalInboxStatus, type InboxItem } from "@harness-anything/kernel/internal/domain/inbox.ts";
import { KB_DOC_ID_PATTERN } from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  prepareKbSearchText,
  type KbDocumentRecord,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type { RelationEntity } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import type { EntityVersionWitness } from "@harness-anything/kernel/internal/domain/entity-freshness.ts";
import type {
  EntityProjectionRow,
  LeaseInterval,
  RuntimeInstallation,
  RuntimeSession,
  SquadRunProjectionRow,
  TaskLifecycleSnapshot,
} from "@harness-anything/kernel";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import { readPgContentBlobDual } from "../postgres/pg-blob-read.ts";
import { relationProjectionRowFromColumns } from "../projection/relation-freshness-columns.ts";
import type {
  AsyncFoldReadResolver,
  ProjectionDeltaOp,
  ProjectionReadRequest,
  RevisionGuard,
} from "../projection/algebraic-delta/delta-ops.ts";
import { getActivePgProjectionValueBuffer, isBufferedProjectionValueModel } from "./pg-projection-value-buffer.ts";
import { deletePgProjectionValue, getPgProjectionValue, putPgProjectionValue } from "./pg-projection-values.ts";
import { assertPgReadIndexReady } from "./pg-read-index-migration.ts";
import { admitPgRelationCycleFree } from "./pg-relation-cycle-admission.ts";
import { readEntityVersionWitnesses } from "./pg-relation-queries.ts";
import { getActivePgTaskSnapshotBuffer } from "./pg-task-snapshot-buffer.ts";
import { mergeTaskSnapshotExecutionsAndReviews, readPgTaskExecutionsAndReviews } from "./pg-task-snapshot-hydration.ts";
import { unicode61Positions } from "./pg-text-search.ts";
import type { PgRebuildMaterializationTracker } from "./pg-query-model-materialize.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

const DISPATCH_GROUP = "dispatch-lifecycle-group",
  DISPATCH_SESSION = "dispatch-lifecycle-session",
  DISPATCH_ID = "dispatch-lifecycle-dispatch",
  DISPATCH_ACTIVE = "dispatch-lifecycle-active",
  DISPATCH_EXECUTION = "dispatch-lifecycle-execution",
  DISPATCH_TASK = "dispatch-lifecycle-task",
  DISPATCH_TASK_MODEL = "dispatch-lifecycle-task-lease";

const INBOX_ITEM = "inbox-item",
  INBOX_DEDUPE = "inbox-dedupe",
  INBOX_QUEUE = "inbox-queue",
  INBOX_HISTORY = "inbox-history";

const PEER_ITEM = "peer-request",
  PEER_LIST = "peer-request-list",
  PEER_OWNER = "peer";

const KB_MODEL = "kb-document",
  KB_OWNER = "kb";

export interface PgDeltaDriverContext {
  readonly readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>;
  readonly blobStore?: ContentBlobStore;
  readonly tracker?: PgRebuildMaterializationTracker;
  readonly tables: Set<string>;
}

function pgGuardWhereSql(table: string, guard: RevisionGuard, exactParamSql?: string): string | undefined {
  switch (guard.mode) {
    case "unconditional":
      return undefined;
    case "gt":
      return `${table}.workspace_revision < excluded.workspace_revision`;
    case "gte":
      return `${table}.workspace_revision <= excluded.workspace_revision`;
    case "exact":
      return `${table}.workspace_revision = ${exactParamSql ?? `${guard.expectedRevision}::bigint`}`;
  }
}

async function readPgReplayWitnesses(
  client: PoolClient,
  scope: PgProjectionScope,
  refs: readonly string[],
): Promise<ReadonlyMap<string, EntityVersionWitness>> {
  const buffer = getActivePgTaskSnapshotBuffer(client, scope);
  const taskIds = new Map<string, string>();
  if (buffer) {
    for (const ref of refs) {
      const parsed = parseEntityRef(ref);
      if (parsed?.kind === "task" && !parsed.externalHarness) taskIds.set(ref, parsed.id);
    }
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

async function readBlobFromPg(
  client: PoolClient,
  scope: PgProjectionScope,
  sha256: string,
  ctx: PgDeltaDriverContext,
): Promise<Uint8Array | null> {
  if (ctx.readContentBlob) {
    const bytes = await ctx.readContentBlob(sha256);
    if (bytes !== null) return bytes;
  }
  return readPgContentBlobDual(client, scope, sha256, ctx.blobStore);
}

/**
 * Minimal PK-keyed async read resolver for `foldCanonicalEvent` on PostgreSQL.
 * Transparently reads through `PgTaskSnapshotBuffer` and `PgProjectionValueBuffer` during streaming rebuilds.
 */
export function createPgFoldReadResolver(
  client: PoolClient,
  scope: PgProjectionScope,
  ctx: PgDeltaDriverContext,
): AsyncFoldReadResolver {
  return async (req: ProjectionReadRequest): Promise<unknown> => {
    switch (req.kind) {
      case "task_snapshot": {
        const buffer = getActivePgTaskSnapshotBuffer(client, scope);
        const existing = buffer
          ? await buffer.readSnapshot(client, req.taskId)
          : (
              await client.query<{
                readonly snapshot: TaskLifecycleSnapshot;
                readonly raw_lease: TaskLifecycleSnapshot["lease"];
              }>(
                "SELECT snapshot, raw_lease FROM ha_task_snapshots WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND task_id = $4",
                [scope.tenantId, scope.projectId, scope.policyEpoch, req.taskId],
              )
            ).rows.map((row) => ({ snapshot: row.snapshot, rawLease: row.raw_lease }))[0];
        if (!existing) return null;
        const basePrevious = existing.snapshot as TaskLifecycleSnapshot;
        const subtable = await readPgTaskExecutionsAndReviews(client, scope, [req.taskId], []);
        const hydrated = mergeTaskSnapshotExecutionsAndReviews(
          basePrevious,
          subtable.executionsByTask.get(req.taskId) ?? [],
          subtable.reviewsByTask.get(req.taskId) ?? [],
        );
        return {
          snapshot: hydrated,
          rawLease: (existing.rawLease as TaskLifecycleSnapshot["lease"]) ?? null,
          workspaceRevision: basePrevious.revision,
        };
      }
      case "task_exists": {
        const buffer = getActivePgTaskSnapshotBuffer(client, scope);
        if (buffer) return (await buffer.readSnapshot(client, req.taskId)) !== null;
        const res = await client.query(
          "SELECT 1 FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, req.taskId],
        );
        return res.rows.length > 0;
      }
      case "task_package_path": {
        const buffer = getActivePgTaskSnapshotBuffer(client, scope);
        if (buffer) return buffer.packagePath(client, req.taskId);
        const res = await client.query<{ readonly package_path: string | null }>(
          "SELECT package_path FROM ha_task_snapshots WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, req.taskId],
        );
        return res.rows[0]?.package_path ?? null;
      }
      case "fact": {
        const res = await client.query<{ readonly value: Record<string, unknown> }>(
          "SELECT value FROM ha_facts WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND fact_id = $4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, req.factId],
        );
        return res.rows[0]
          ? { row: res.rows[0].value, workspaceRevision: Number(res.rows[0].value.workspaceRevision ?? 0) }
          : null;
      }
      case "decision": {
        const res = await client.query<{ readonly value: DecisionDocumentState }>(
          "SELECT value FROM ha_decisions WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND decision_id = $4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, req.decisionId],
        );
        return res.rows[0]?.value ?? null;
      }
      case "relation": {
        const res = await client.query<{ readonly value: Record<string, unknown> }>(
          "SELECT value FROM ha_relations WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3 AND relation_id = $4",
          [scope.tenantId, scope.projectId, scope.policyEpoch, req.relationId],
        );
        return (res.rows[0]?.value ?? null) as unknown as RelationEntity | null;
      }
      case "entity_version_witness": {
        const map = await readPgReplayWitnesses(client, scope, [req.ref]);
        return map.get(req.ref) ?? { entityRef: req.ref, freshness: "unknown", currentVersion: null };
      }
      case "entity_version_witnesses":
        return readPgReplayWitnesses(client, scope, req.refs);
      case "document_metadata":
        return undefined;
      case "runtime_installation":
        return getPgProjectionValue<RuntimeInstallation>(client, scope, "runtime-installation", req.installationId);
      case "runtime_session":
        return getPgProjectionValue<RuntimeSession>(client, scope, "runtime-session", req.runtimeSessionId);
      case "squad_run":
        return getPgProjectionValue<SquadRunProjectionRow>(client, scope, "squad-run", req.squadRunId);
      case "dispatch_lifecycle_task_lease":
        return getPgProjectionValue<DispatchTaskLease>(client, scope, DISPATCH_TASK_MODEL, req.taskId);
      case "dispatch_lifecycle_group_ids": {
        const addr = req.address;
        if (addr.by === "group") return [addr.attemptGroupId];
        if (addr.by === "session") {
          return [await getPgProjectionValue<string>(client, scope, DISPATCH_SESSION, addr.runtimeSessionId)];
        }
        const model = addr.by === "task" ? DISPATCH_TASK : DISPATCH_EXECUTION;
        const owners = addr.by === "task" ? [addr.taskId] : addr.executionIds;
        const buffer = getActivePgProjectionValueBuffer(client, scope);
        if (buffer && isBufferedProjectionValueModel(model)) {
          return buffer.listOwnerEntityIds(client, scope, model, owners);
        }
        const res = await client.query<{ readonly entity_id: string }>(
          `SELECT entity_id FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model=$4 AND owner_id = ANY($5::text[]) ORDER BY entity_id COLLATE "C"`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, model, [...owners]],
        );
        return res.rows.map(({ entity_id }) => entity_id);
      }
      case "dispatch_lifecycle_group":
        return getPgProjectionValue<DispatchLifecycleGroup>(client, scope, DISPATCH_GROUP, req.attemptGroupId);
      case "inbox_item": {
        const byId = await getPgProjectionValue<InboxItem>(client, scope, INBOX_ITEM, req.itemId, req.inboxId);
        if (byId !== null || req.dedupeKey === null) return byId;
        const itemId = await getPgProjectionValue<string>(client, scope, INBOX_DEDUPE, req.dedupeKey, req.inboxId);
        return itemId === null ? null : getPgProjectionValue<InboxItem>(client, scope, INBOX_ITEM, itemId, req.inboxId);
      }
      case "peer_request":
        return getPgProjectionValue<{ readonly openedRevision: number; readonly request: PeerRequestV1 }>(
          client,
          scope,
          PEER_ITEM,
          req.requestId,
          PEER_OWNER,
        );
      case "kb_document":
        return getPgProjectionValue<KbDocumentRecord>(client, scope, KB_MODEL, req.docId, KB_OWNER);
      case "artifact_entity_state":
        return getPgProjectionValue<ArtifactEntityState>(client, scope, `artifact:${req.entityKind}`, req.entityId);
      case "entity_projection":
        return getPgProjectionValue<EntityProjectionRow>(client, scope, `entity:${req.entityKind}`, req.entityId);
      case "lease_cas":
        return null;
      case "pin_exists":
        return (await getPgProjectionValue(client, scope, "pin", req.entityRef)) !== null;
      case "fact_materialization_held":
      case "decision_materialization_held":
        return false;
      case "blob_bytes":
        return readBlobFromPg(client, scope, req.sha256, ctx);
      case "blob_size": {
        const bytes = await readBlobFromPg(client, scope, req.sha256, ctx);
        return bytes ? bytes.byteLength : null;
      }
    }
  };
}

/**
 * Thin PostgreSQL execution driver for the engine-neutral `ProjectionDeltaOp[]` instruction set.
 * Runs inside the caller's transaction, enforces `FORCE ROW LEVEL SECURITY` scope columns,
 * routes through PG's 3 streaming write-back buffers when active, and enforces `RevisionGuard`
 * on every versioned row mutation without embedding `jsonb_set` in the algebra.
 */
export async function executePgDeltaOps(
  client: PoolClient,
  scope: PgProjectionScope,
  ops: readonly ProjectionDeltaOp[],
  rawCtx: Partial<PgDeltaDriverContext> & { readonly readers?: readonly string[] } = {},
): Promise<{ readonly applied: number; readonly skippedByGuard: number }> {
  const ctx: PgDeltaDriverContext = {
    ...rawCtx,
    tables: rawCtx.tables ?? new Set<string>(),
  };
  let applied = 0;
  let skippedByGuard = 0;
  for (const op of ops) {
    const changed = await executeOnePgDeltaOp(client, scope, op, ctx);
    if (changed) applied += 1;
    else skippedByGuard += 1;
  }
  return { applied, skippedByGuard };
}

async function executeOnePgDeltaOp(
  client: PoolClient,
  scope: PgProjectionScope,
  op: ProjectionDeltaOp,
  ctx: PgDeltaDriverContext,
): Promise<boolean> {
  switch (op.op) {
    case "InsertRow":
      // PG stores task_package/generation on `ha_task_snapshots`, domain types on `ha_events`, progress on `ha_events`.
      return true;
    case "UpsertVersionedRow":
      return applyPgUpsert(client, scope, op, ctx);
    case "AppendChildRow":
      return applyPgAppendChild(client, scope, op);
    case "PatchRowFields":
      return applyPgPatch(client, scope, op, ctx);
    case "IncrementCounters":
      // PG tracks model versions in `ha_projection_meta` (written once per cut/rebuild).
      return true;
    case "DeleteByKey":
      return applyPgDelete(client, scope, op, ctx);
    case "RefreshDerivedIndex":
      return true;
  }
}

async function applyPgUpsert(
  client: PoolClient,
  scope: PgProjectionScope,
  op: Extract<ProjectionDeltaOp, { readonly op: "UpsertVersionedRow" }>,
  ctx: PgDeltaDriverContext,
): Promise<boolean> {
  const capabilities = getClientDialectCapabilities(client);
  switch (op.table) {
    case "task_snapshot": {
      const { row } = op;
      ctx.tables.add("ha_task_snapshots");
      const buffer = getActivePgTaskSnapshotBuffer(client, scope);
      if (buffer && op.guard.mode !== "exact") {
        if (row.isInitialization) {
          await buffer.applyInitialization(client, {
            taskId: row.taskId,
            readers: scope.readers ?? [],
            workspaceRevision: row.workspaceRevision,
            snapshot: JSON.stringify(row.snapshot),
            packagePath: row.packagePath ?? "",
            createdAt: row.createdAt,
            occurredAt: row.updatedAt,
            generation: row.generation,
          });
        } else if (row.isSnapshotUpdateOnly) {
          await buffer.applySnapshotUpdate(client, {
            taskId: row.taskId,
            readers: scope.readers ?? [],
            workspaceRevision: row.workspaceRevision,
            snapshot: JSON.stringify(row.snapshot),
            occurredAt: row.updatedAt,
            ...(row.latestSubmissionCommitSha === null
              ? {}
              : { latestSubmissionCommitSha: row.latestSubmissionCommitSha }),
          });
        } else {
          await buffer.applyTaskEvent(client, {
            taskId: row.taskId,
            readers: scope.readers ?? [],
            workspaceRevision: row.workspaceRevision,
            snapshot: JSON.stringify(row.snapshot),
            rawLease: row.rawLease === null ? null : JSON.stringify(row.rawLease),
            packagePath: row.packagePath,
            completed: row.completed,
            occurredAt: row.updatedAt,
            latestSubmissionCommitSha: row.latestSubmissionCommitSha,
          });
        }
        return true;
      }
      if (op.guard.mode === "exact") {
        const res = await client.query(
          `UPDATE ha_task_snapshots
              SET readers = $1::text[],
                  workspace_revision = $2::bigint,
                  snapshot = $3::jsonb,
                  updated_at = $4::timestamptz
            WHERE tenant_id = $5
              AND project_id = $6
              AND policy_epoch = $7
              AND task_id = $8
              AND workspace_revision = $9::bigint`,
          [
            [...(scope.readers ?? [])],
            row.workspaceRevision,
            JSON.stringify(row.snapshot),
            row.updatedAt,
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            row.taskId,
            op.guard.expectedRevision,
          ],
        );
        return (res.rowCount ?? 0) > 0;
      }
      if (row.isSnapshotUpdateOnly) {
        const hasCommitSha = row.latestSubmissionCommitSha !== null;
        const res = await client.query(
          hasCommitSha
            ? `UPDATE ha_task_snapshots
                  SET readers = $1::text[],
                      workspace_revision = $2::bigint,
                      snapshot = $3::jsonb,
                      updated_at = $4::timestamptz,
                      latest_submission_commit_sha = $9::text
                WHERE tenant_id = $5
                  AND project_id = $6
                  AND policy_epoch = $7
                  AND task_id = $8
                  AND workspace_revision < $2::bigint`
            : `UPDATE ha_task_snapshots
                  SET readers = $1::text[],
                      workspace_revision = $2::bigint,
                      snapshot = $3::jsonb,
                      updated_at = $4::timestamptz
                WHERE tenant_id = $5
                  AND project_id = $6
                  AND policy_epoch = $7
                  AND task_id = $8
                  AND workspace_revision < $2::bigint`,
          hasCommitSha
            ? [
                [...(scope.readers ?? [])],
                row.workspaceRevision,
                JSON.stringify(row.snapshot),
                row.updatedAt,
                scope.tenantId,
                scope.projectId,
                scope.policyEpoch,
                row.taskId,
                row.latestSubmissionCommitSha,
              ]
            : [
                [...(scope.readers ?? [])],
                row.workspaceRevision,
                JSON.stringify(row.snapshot),
                row.updatedAt,
                scope.tenantId,
                scope.projectId,
                scope.policyEpoch,
                row.taskId,
              ],
        );
        return (res.rowCount ?? 0) > 0;
      }
      if (row.isInitialization) {
        const generationLiteral = row.generation === "v0" ? "'v0'::text" : "'v1'::text";
        const res = await client.query(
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
              { name: "generation", valueSql: generationLiteral },
              { name: "created_at", valueSql: "$9::timestamptz" },
              { name: "completed_at", valueSql: "NULL::timestamptz" },
              { name: "updated_at", valueSql: "$10::timestamptz" },
            ],
            conflictColumns: ["tenant_id", "project_id", "policy_epoch", "task_id"],
            updates: [
              { column: "readers", valueSql: "excluded.readers" },
              { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
              { column: "snapshot", valueSql: "excluded.snapshot" },
              { column: "package_path", valueSql: "excluded.package_path" },
              { column: "generation", valueSql: "excluded.generation" },
              { column: "created_at", valueSql: "COALESCE(ha_task_snapshots.created_at, excluded.created_at)" },
              { column: "completed_at", valueSql: "COALESCE(ha_task_snapshots.completed_at, excluded.completed_at)" },
              { column: "updated_at", valueSql: "excluded.updated_at" },
            ],
            whereSql: pgGuardWhereSql("ha_task_snapshots", op.guard),
          }),
          [
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            [...(scope.readers ?? [])],
            row.taskId,
            row.workspaceRevision,
            JSON.stringify(row.snapshot),
            row.packagePath,
            row.createdAt,
            row.updatedAt,
          ],
        );
        return (res.rowCount ?? 0) > 0;
      }
      const res = await client.query(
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
          whereSql: pgGuardWhereSql("ha_task_snapshots", op.guard),
        }),
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          [...(scope.readers ?? [])],
          row.taskId,
          row.workspaceRevision,
          JSON.stringify(row.snapshot),
          row.packagePath,
          row.updatedAt,
          row.completed ? "task_completed" : "other",
          row.rawLease === null ? null : JSON.stringify(row.rawLease),
          row.latestSubmissionCommitSha,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    case "fact": {
      const { row } = op;
      const pgValue = {
        ...row.row,
        state: (row.row.state as string | undefined) ?? "standing",
        invalidated: (row.row.invalidated as boolean | undefined) ?? false,
        archived: (row.row.archived as boolean | undefined) ?? false,
      };
      ctx.tables.add("ha_facts");
      const res = await client.query(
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
            { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
            { column: "readers", valueSql: "excluded.readers" },
            { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
            { column: "value", valueSql: "excluded.value" },
            { column: "updated_at", valueSql: "excluded.updated_at" },
          ],
          whereSql: pgGuardWhereSql("ha_facts", op.guard),
        }),
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          [...(scope.readers ?? [])],
          row.factId,
          row.workspaceRevision,
          JSON.stringify(pgValue),
          row.updatedAt,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    case "decision": {
      const { row } = op;
      ctx.tables.add("ha_decisions");
      const res = await client.query(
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
            { column: "policy_epoch", valueSql: "excluded.policy_epoch" },
            { column: "readers", valueSql: "excluded.readers" },
            { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
            { column: "value", valueSql: "excluded.value" },
            { column: "updated_at", valueSql: "excluded.updated_at" },
          ],
          whereSql: pgGuardWhereSql("ha_decisions", op.guard),
        }),
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          [...(scope.readers ?? [])],
          row.decisionId,
          row.workspaceRevision,
          JSON.stringify(row.state),
          row.updatedAt,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    case "relation": {
      const { row } = op;
      if (row.admitCycleIfLive) {
        await admitPgRelationCycleFree(client, scope, {
          relationId: row.relationId,
          sourceRef: row.entity.source,
          targetRef: row.entity.target,
          relationType: row.entity.type,
          direction: row.entity.direction,
          state: row.entity.state,
        });
      }
      const value = { ...row.entity, sourcePath: row.sourcePath, recordIndex: 0 };
      const res = await client.query(
        dialectUpsertValuesSql(capabilities, {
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
          whereSql: pgGuardWhereSql("ha_relations", op.guard),
        }),
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          [...(scope.readers ?? [])],
          row.relationId,
          row.entity.source,
          row.entity.target,
          row.entity.type,
          row.entity.state,
          row.workspaceRevision,
          JSON.stringify(value),
          row.updatedAt,
          row.freshness.freshness,
          row.freshness.currentTargetVersion === null ? null : JSON.stringify(row.freshness.currentTargetVersion),
        ],
      );
      ctx.tracker?.markRelationDataPresent();
      const {
        sourcePath: _sourcePath,
        recordIndex: _recordIndex,
        sourceObservedVersion: _sourceObservedVersion,
        ...projectedEntity
      } = value as Record<string, unknown>;
      const projected = relationProjectionRowFromColumns(
        projectedEntity as unknown as RelationEntity,
        row.sourcePath,
        row.freshness,
      );
      await putPgProjectionValue(client, scope, "relation-write", row.relationId, "", row.workspaceRevision, projected);
      ctx.tables.add("ha_relations");
      return (res.rowCount ?? 0) > 0;
    }
    case "entity_projection": {
      const { row } = op;
      await putPgProjectionValue(
        client,
        scope,
        `entity:${row.kind}`,
        row.id,
        row.ownerId ?? "",
        row.workspaceRevision,
        {
          kind: row.kind,
          id: row.id,
          ownerId: row.ownerId,
          workspaceRevision: row.workspaceRevision,
          freshness: row.freshness,
          currentVersion: row.currentVersion,
          value: row.value,
        } satisfies EntityProjectionRow,
      );
      return true;
    }
    case "agent_declaration":
    case "squad_declaration": {
      const { row } = op;
      const table = row.kind === "agent" ? "ha_agents" : "ha_squads";
      const idColumn = row.kind === "agent" ? "agent_id" : "squad_id";
      ctx.tables.add(table);
      const res = await client.query(
        dialectUpsertValuesSql(capabilities, {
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
          whereSql: pgGuardWhereSql(table, op.guard),
        }),
        [
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          [...(scope.readers ?? [])],
          row.id,
          row.workspaceRevision,
          JSON.stringify(row.declaration),
          row.documentPath,
          row.documentSha256,
          row.updatedAt,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    case "runtime_installation":
      await putPgProjectionValue(
        client,
        scope,
        "runtime-installation",
        op.row.installationId,
        "",
        op.workspaceRevision,
        op.row,
      );
      return true;
    case "runtime_session":
      await putPgProjectionValue(
        client,
        scope,
        "runtime-session",
        op.row.session.runtimeSessionId,
        "",
        op.row.workspaceRevision,
        op.row.session,
      );
      return true;
    case "runtime_dispatch_key":
      await putPgProjectionValue(
        client,
        scope,
        "runtime-dispatch-key",
        op.row.dispatchKey,
        String(op.row.revision),
        op.row.revision,
        op.row.revision,
      );
      return true;
    case "squad_run":
      await putPgProjectionValue(client, scope, "squad-run", op.row.squadRunId, "", op.workspaceRevision, op.row);
      return true;
    case "dispatch_lifecycle_group":
      await writePgDispatchLifecycleGroup(client, scope, op.row.previous, op.row.group, op.row.workspaceRevision);
      return true;
    case "dispatch_lifecycle_task_lease":
      await putPgProjectionValue(
        client,
        scope,
        DISPATCH_TASK_MODEL,
        op.row.taskId,
        "",
        op.row.workspaceRevision,
        op.row.lease,
      );
      return true;
    case "inbox_item":
      await writePgInboxItem(client, scope, op.row.previous, op.row.item, op.row.workspaceRevision);
      return true;
    case "peer_request":
      await writePgPeerRequest(client, scope, op.row.request, op.row.openedRevision, op.row.workspaceRevision);
      return true;
    case "kb_document":
      await writePgKbDocument(client, scope, op.row.record, op.row.viewMarkdown, op.row.workspaceRevision);
      return true;
    case "artifact_entity_state":
      await putPgProjectionValue(
        client,
        scope,
        `artifact:${op.row.entityKind}`,
        op.row.entityId,
        "",
        op.workspaceRevision,
        op.row.state,
      );
      return true;
    case "pinned_entity": {
      const { ignoreExisting: _ignore, ...pinRow } = op.row;
      await putPgProjectionValue(client, scope, "pin", pinRow.entityRef, "", op.workspaceRevision, pinRow);
      return true;
    }
    case "preset_snapshot":
      await putPgProjectionValue(client, scope, "preset", op.row.digest, "", op.row.workspaceRevision, op.row.value);
      return true;
    case "document":
    case "document_history":
    case "archived_entity":
    case "lease_cas":
      // PG manages document/document-history settlement through `materializePgQueryModels` & `PgDocumentPointerBuffer`,
      // and stores `raw_lease` on `ha_task_snapshots`.
      return true;
  }
}

async function applyPgAppendChild(
  client: PoolClient,
  scope: PgProjectionScope,
  op: Extract<ProjectionDeltaOp, { readonly op: "AppendChildRow" }>,
): Promise<boolean> {
  if (op.table === "lease_interval") {
    await putPgProjectionValue(
      client,
      scope,
      "lease-interval",
      String(op.row.acquiredRevision),
      op.row.taskId,
      op.row.acquiredRevision,
      op.row,
    );
  }
  return true;
}

async function openPgLeaseIntervals(
  client: PoolClient,
  scope: PgProjectionScope,
  taskId: string,
  executionId: string,
): Promise<readonly LeaseInterval[]> {
  const valueBuffer = getActivePgProjectionValueBuffer(client, scope);
  if (valueBuffer) return valueBuffer.listOpenLeaseIntervals(client, scope, taskId, executionId);
  await assertPgReadIndexReady(client, scope, "lease-interval");
  const rows = await client.query<{ readonly value: string }>(
    `SELECT value FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      AND model='lease-interval' AND owner_id=$4 AND execution_id=$5 AND interval_open
      AND (cardinality($6::text[])=0 OR readers && $6::text[]) ORDER BY order_revision`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, taskId, executionId, [...(scope.readers ?? [])]],
  );
  return rows.rows.map(({ value }) => JSON.parse(value) as LeaseInterval);
}

async function applyPgPatch(
  client: PoolClient,
  scope: PgProjectionScope,
  op: Extract<ProjectionDeltaOp, { readonly op: "PatchRowFields" }>,
  ctx: PgDeltaDriverContext,
): Promise<boolean> {
  const capabilities = getClientDialectCapabilities(client);
  switch (op.table) {
    case "task_snapshot_pin": {
      const buffer = getActivePgTaskSnapshotBuffer(client, scope);
      ctx.tables.add("ha_task_snapshots");
      if (buffer && op.guard.mode !== "exact") {
        await buffer.applyPin(client, op.patch.taskId, op.patch.pinned, capabilities.supportsExtendedJsonb);
        return true;
      }
      if (capabilities.supportsExtendedJsonb && op.guard.mode === "unconditional") {
        const res = await client.query(
          `UPDATE ha_task_snapshots
             SET snapshot = jsonb_set(snapshot, '{task,pinned}', to_jsonb($1::boolean), true)
           WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND task_id=$5`,
          [op.patch.pinned, scope.tenantId, scope.projectId, scope.policyEpoch, op.patch.taskId],
        );
        return (res.rowCount ?? 0) > 0;
      }
      const existing = await client.query<{
        readonly snapshot: Record<string, unknown>;
        readonly workspace_revision?: string;
      }>(
        `SELECT snapshot, workspace_revision FROM ha_task_snapshots
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND task_id=$4 FOR UPDATE`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, op.patch.taskId],
      );
      const row = existing.rows[0];
      if (!row?.snapshot || typeof row.snapshot !== "object") return false;
      if (op.guard.mode === "exact" && Number(row.workspace_revision ?? -1) !== op.guard.expectedRevision) {
        return false;
      }
      const task =
        row.snapshot.task && typeof row.snapshot.task === "object"
          ? (row.snapshot.task as Record<string, unknown>)
          : {};
      const res = await client.query(
        `UPDATE ha_task_snapshots SET snapshot = $1::jsonb
         WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND task_id=$5`,
        [
          JSON.stringify({ ...row.snapshot, task: { ...task, pinned: op.patch.pinned } }),
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          op.patch.taskId,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    case "agent_retired": {
      const retirement = {
        retiredAt: op.patch.retiredAt,
        reason: op.patch.reason,
        ...(op.patch.successor === undefined ? {} : { successor: op.patch.successor }),
      };
      const patch = { lifecycleState: "retired", retirement };
      ctx.tables.add("ha_agents");
      if (capabilities.supportsExtendedJsonb) {
        await client.query(
          `UPDATE ha_agents SET declaration = declaration || $1::jsonb, workspace_revision=$2, updated_at=$3::timestamptz
           WHERE tenant_id=$4 AND project_id=$5 AND policy_epoch=$6 AND agent_id=$7 AND workspace_revision <= $2::bigint`,
          [
            JSON.stringify(patch),
            op.workspaceRevision,
            op.patch.occurredAt,
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            op.patch.entityId,
          ],
        );
      } else {
        const existing = await client.query<{ readonly declaration: Record<string, unknown> }>(
          `SELECT declaration FROM ha_agents
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND agent_id=$4 AND workspace_revision <= $5::bigint FOR UPDATE`,
          [scope.tenantId, scope.projectId, scope.policyEpoch, op.patch.entityId, op.workspaceRevision],
        );
        if (existing.rows[0]) {
          await client.query(
            `UPDATE ha_agents SET declaration = $1::jsonb, workspace_revision=$2, updated_at=$3::timestamptz
             WHERE tenant_id=$4 AND project_id=$5 AND policy_epoch=$6 AND agent_id=$7 AND workspace_revision <= $2::bigint`,
            [
              JSON.stringify({ ...existing.rows[0].declaration, ...patch }),
              op.workspaceRevision,
              op.patch.occurredAt,
              scope.tenantId,
              scope.projectId,
              scope.policyEpoch,
              op.patch.entityId,
            ],
          );
        }
      }
      const current = await getPgProjectionValue<EntityProjectionRow>(client, scope, "entity:agent", op.patch.entityId);
      if (current && current.workspaceRevision <= op.workspaceRevision) {
        await putPgProjectionValue(client, scope, "entity:agent", op.patch.entityId, "", op.workspaceRevision, {
          ...current,
          workspaceRevision: op.workspaceRevision,
          value: { ...current.value, ...patch },
        });
      }
      return true;
    }
    case "entity_orphaned": {
      const model = `entity:${op.patch.entityKind}`;
      const current = await getPgProjectionValue<EntityProjectionRow>(client, scope, model, op.patch.entityId);
      if (current && current.workspaceRevision <= op.workspaceRevision) {
        await putPgProjectionValue(client, scope, model, op.patch.entityId, "", op.workspaceRevision, {
          ...current,
          workspaceRevision: op.workspaceRevision,
          freshness: "orphaned",
          currentVersion: null,
        });
      }
      return true;
    }
    case "lease_interval_renew": {
      for (const interval of await openPgLeaseIntervals(client, scope, op.patch.taskId, op.patch.executionId)) {
        await putPgProjectionValue(
          client,
          scope,
          "lease-interval",
          String(interval.acquiredRevision),
          op.patch.taskId,
          op.workspaceRevision,
          { ...interval, leaseExpiresAt: op.patch.leaseExpiresAt },
        );
      }
      return true;
    }
    case "lease_interval_release": {
      for (const interval of await openPgLeaseIntervals(client, scope, op.patch.taskId, op.patch.executionId)) {
        await putPgProjectionValue(
          client,
          scope,
          "lease-interval",
          String(interval.acquiredRevision),
          op.patch.taskId,
          op.workspaceRevision,
          { ...interval, releasedRevision: op.patch.releasedRevision },
        );
      }
      return true;
    }
    case "lease_interval_deactivate_task":
      return true;
    case "relation_source_observed_version": {
      if (capabilities.supportsExtendedJsonb) {
        await client.query(
          `UPDATE ha_relations
           SET value=jsonb_set(value, '{sourceObservedVersion}',
             to_jsonb(GREATEST(COALESCE((value->>'sourceObservedVersion')::bigint, 0), $1::bigint)), true)
           WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND relation_id=$5`,
          [op.patch.sourceObservedVersion, scope.tenantId, scope.projectId, scope.policyEpoch, op.patch.relationId],
        );
        return true;
      }
      const existing = await client.query<{ readonly value: Record<string, unknown> }>(
        `SELECT value FROM ha_relations
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=$4 FOR UPDATE`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, op.patch.relationId],
      );
      if (!existing.rows[0]) return false;
      const current = existing.rows[0].value;
      const prior = Number(current.sourceObservedVersion ?? 0);
      const nextVersion = Math.max(Number.isFinite(prior) ? prior : 0, op.patch.sourceObservedVersion);
      await client.query(
        `UPDATE ha_relations SET value=$1::jsonb
         WHERE tenant_id=$2 AND project_id=$3 AND policy_epoch=$4 AND relation_id=$5`,
        [
          JSON.stringify({ ...current, sourceObservedVersion: nextVersion }),
          scope.tenantId,
          scope.projectId,
          scope.policyEpoch,
          op.patch.relationId,
        ],
      );
      return true;
    }
  }
}

async function applyPgDelete(
  client: PoolClient,
  scope: PgProjectionScope,
  op: Extract<ProjectionDeltaOp, { readonly op: "DeleteByKey" }>,
  ctx: PgDeltaDriverContext,
): Promise<boolean> {
  switch (op.table) {
    case "pinned_entity":
      await deletePgProjectionValue(client, scope, "pin", op.key);
      return true;
    case "entity_projection": {
      const [kind, ownerId, entityId] = op.key.split(":");
      await deletePgProjectionValue(
        client,
        scope,
        `entity:${op.entityKind ?? kind!}`,
        entityId ?? op.key,
        op.ownerId ?? ownerId ?? "",
      );
      return true;
    }
    case "agent_declaration":
    case "squad_declaration": {
      const isAgent = op.table === "agent_declaration";
      const table = isAgent ? "ha_agents" : "ha_squads";
      const idColumn = isAgent ? "agent_id" : "squad_id";
      await client.query(
        `DELETE FROM ${table} WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND ${idColumn}=$4`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, op.key],
      );
      ctx.tables.add(table);
      return true;
    }
    case "dispatch_lifecycle_task_lease":
      await deletePgProjectionValue(client, scope, DISPATCH_TASK_MODEL, op.key);
      return true;
    case "document":
    case "document_history":
      return true;
  }
}

async function syncPgDispatchActiveIndex(
  client: PoolClient,
  scope: PgProjectionScope,
  groupId: string,
  model: typeof DISPATCH_EXECUTION | typeof DISPATCH_TASK,
  beforeOwner: string | null,
  afterOwner: string | null,
  active: boolean,
  revision: number,
): Promise<void> {
  if (beforeOwner !== null && (beforeOwner !== afterOwner || !active)) {
    await deletePgProjectionValue(client, scope, model, groupId, beforeOwner);
  }
  if (active && afterOwner !== null) {
    await putPgProjectionValue(client, scope, model, groupId, afterOwner, revision, groupId);
  }
}

async function writePgDispatchLifecycleGroup(
  client: PoolClient,
  scope: PgProjectionScope,
  previous: DispatchLifecycleGroup | null,
  group: DispatchLifecycleGroup,
  revision: number,
): Promise<void> {
  const current = currentDispatchAttempt(group);
  const active = dispatchGroupIsActive(group);
  await putPgProjectionValue(client, scope, DISPATCH_GROUP, group.attemptGroupId, "", revision, group);
  await putPgProjectionValue(
    client,
    scope,
    DISPATCH_SESSION,
    current.runtimeSessionId,
    "",
    revision,
    group.attemptGroupId,
  );
  await putPgProjectionValue(client, scope, DISPATCH_ID, current.dispatchId, "", revision, group.attemptGroupId);
  const before = previous ? currentDispatchAttempt(previous) : null;
  if (before !== null && (before.instanceId !== current.instanceId || !active)) {
    await deletePgProjectionValue(client, scope, DISPATCH_ACTIVE, group.attemptGroupId, before.instanceId);
  }
  await syncPgDispatchActiveIndex(
    client,
    scope,
    group.attemptGroupId,
    DISPATCH_EXECUTION,
    before?.task?.executionId ?? null,
    current.task?.executionId ?? null,
    active,
    revision,
  );
  await syncPgDispatchActiveIndex(
    client,
    scope,
    group.attemptGroupId,
    DISPATCH_TASK,
    before?.task?.taskId ?? null,
    current.task?.taskId ?? null,
    active,
    revision,
  );
  if (active) {
    await putPgProjectionValue(
      client,
      scope,
      DISPATCH_ACTIVE,
      group.attemptGroupId,
      current.instanceId,
      revision,
      group,
    );
  }
}

async function writePgInboxItem(
  client: PoolClient,
  scope: PgProjectionScope,
  current: InboxItem | null,
  item: InboxItem,
  revision: number,
): Promise<void> {
  const itemScope = item.inboxId.startsWith("person:")
    ? {
        ...scope,
        readers: [
          ...new Set([
            ...(scope.readers ?? []),
            item.inboxId.slice("person:".length),
            ...(item.senderPersonId !== null ? [item.senderPersonId] : []),
          ]),
        ],
      }
    : scope;
  const queueKey = (consumerKind: string, status: string, enqueuedRevision: number) =>
    `${consumerKind}:${status}:${String(enqueuedRevision).padStart(16, "0")}`;
  const historyKey = (enqueuedRevision: number) => String(enqueuedRevision).padStart(16, "0");

  await putPgProjectionValue(client, itemScope, INBOX_ITEM, item.itemId, item.inboxId, revision, item);
  await putPgProjectionValue(
    client,
    itemScope,
    INBOX_HISTORY,
    historyKey(item.enqueuedRevision),
    item.inboxId,
    revision,
    item,
  );
  if (current === null) {
    await putPgProjectionValue(client, itemScope, INBOX_DEDUPE, item.dedupeKey, item.inboxId, revision, item.itemId);
  } else {
    await deletePgProjectionValue(
      client,
      scope,
      INBOX_QUEUE,
      queueKey(current.consumerKind, current.status, current.enqueuedRevision),
      current.inboxId,
    );
  }
  if (!isTerminalInboxStatus(item.status)) {
    await putPgProjectionValue(
      client,
      itemScope,
      INBOX_QUEUE,
      queueKey(item.consumerKind, item.status, item.enqueuedRevision),
      item.inboxId,
      revision,
      item,
    );
  }
}

async function writePgPeerRequest(
  client: PoolClient,
  scope: PgProjectionScope,
  request: PeerRequestV1,
  openedRevision: number,
  revision: number,
): Promise<void> {
  const itemScope = {
    ...scope,
    readers: [...new Set([...(scope.readers ?? []), request.from.personId, request.to.personId])],
  };
  const stored = { openedRevision, request };
  await putPgProjectionValue(client, itemScope, PEER_ITEM, request.requestId, PEER_OWNER, revision, stored);
  await putPgProjectionValue(
    client,
    itemScope,
    PEER_LIST,
    String(openedRevision).padStart(16, "0"),
    PEER_OWNER,
    revision,
    stored,
  );
}

async function writePgKbDocument(
  client: PoolClient,
  scope: PgProjectionScope,
  record: KbDocumentRecord,
  viewMarkdown: string,
  revision: number,
): Promise<void> {
  await putPgProjectionValue(client, scope, KB_MODEL, record.docId, KB_OWNER, revision, record);
  const readers = [...(scope.readers ?? [])];
  const positions = unicode61Positions([
    prepareKbSearchText(record.manifest.title),
    prepareKbSearchText(record.manifest.aliases.join(" ")),
    prepareKbSearchText(record.manifest.summary),
    prepareKbSearchText(viewMarkdown),
  ]);
  const byTerm = new Map<
    string,
    {
      readonly termKey: string;
      readonly term: string;
      tfTitle: number;
      tfAliases: number;
      tfSummary: number;
      tfBody: number;
    }
  >();
  for (const pos of positions) {
    let entry = byTerm.get(pos.term);
    if (!entry) {
      entry = { termKey: sha256Text(pos.term), term: pos.term, tfTitle: 0, tfAliases: 0, tfSummary: 0, tfBody: 0 };
      byTerm.set(pos.term, entry);
    }
    if (pos.column === 0) entry.tfTitle += 1;
    else if (pos.column === 1) entry.tfAliases += 1;
    else if (pos.column === 2) entry.tfSummary += 1;
    else if (pos.column === 3) entry.tfBody += 1;
  }
  const postings = [...byTerm.values()];
  const capabilities = getClientDialectCapabilities(client);
  await client.query(
    dialectUpsertValuesSql(capabilities, {
      table: "ha_kb_documents",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "doc_id", valueSql: "$5::text" },
        { name: "status", valueSql: "$6::text" },
        { name: "domain", valueSql: "$7::text" },
        { name: "tags", valueSql: "$8::text[]" },
        { name: "allowed_readers", valueSql: "$9::text[]" },
        { name: "total_len", valueSql: "$10::integer" },
        { name: "view_text", valueSql: "$11::text" },
        { name: "record_json", valueSql: "$12::text" },
        { name: "workspace_revision", valueSql: "$13::bigint" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "doc_id"],
      updates: [
        { column: "readers", valueSql: "excluded.readers" },
        { column: "status", valueSql: "excluded.status" },
        { column: "domain", valueSql: "excluded.domain" },
        { column: "tags", valueSql: "excluded.tags" },
        { column: "allowed_readers", valueSql: "excluded.allowed_readers" },
        { column: "total_len", valueSql: "excluded.total_len" },
        { column: "view_text", valueSql: "excluded.view_text" },
        { column: "record_json", valueSql: "excluded.record_json" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
      ],
      whereSql: "ha_kb_documents.workspace_revision <= excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      readers,
      record.docId,
      record.manifest.status,
      record.manifest.domain,
      [...record.manifest.tags],
      [...(record.manifest.allowedReaders ?? [])],
      positions.length,
      viewMarkdown,
      JSON.stringify(record),
      record.workspaceRevision,
    ],
  );
  await client.query(
    `DELETE FROM ha_kb_links
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND source_doc_id=$4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, record.docId],
  );
  const links: Array<{
    readonly targetDocId: string | null;
    readonly targetRef: string;
    readonly relationType: string;
    readonly label: string | null;
  }> = (record.manifest.relations ?? []).map((relation) => {
    const targetDocId = relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target;
    return {
      targetDocId: KB_DOC_ID_PATTERN.test(targetDocId) ? targetDocId : null,
      targetRef: relation.target,
      relationType: relation.type,
      label: relation.label ?? null,
    };
  });
  if (record.manifest.supersededBy) {
    const supersededDocId = record.manifest.supersededBy.startsWith("kb/")
      ? record.manifest.supersededBy.slice(3)
      : record.manifest.supersededBy;
    links.push({
      targetDocId: KB_DOC_ID_PATTERN.test(supersededDocId) ? supersededDocId : null,
      targetRef: record.manifest.supersededBy,
      relationType: "superseded_by",
      label: null,
    });
  }
  if (links.length > 0) {
    await client.query(
      `INSERT INTO ha_kb_links
        (tenant_id,project_id,policy_epoch,readers,source_doc_id,target_doc_id,target_ref,relation_type,label)
       SELECT $1,$2,$3,$4,$5,(v->>'targetDocId'),v->>'targetRef',v->>'relationType',v->>'label'
       FROM jsonb_array_elements($6::jsonb) v
       ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, readers, record.docId, JSON.stringify(links)],
    );
  }
  await client.query(
    "DELETE FROM ha_kb_search_terms WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND doc_id=$4",
    [scope.tenantId, scope.projectId, scope.policyEpoch, record.docId],
  );
  if (postings.length > 0) {
    await client.query(
      `INSERT INTO ha_kb_search_terms
         (tenant_id, project_id, policy_epoch, readers, term_key, term, doc_id, tf_title, tf_aliases, tf_summary, tf_body)
       SELECT $1, $2, $3, $4::text[],
         v->>'termKey', v->>'term', $5,
         (v->>'tfTitle')::integer, (v->>'tfAliases')::integer,
         (v->>'tfSummary')::integer, (v->>'tfBody')::integer
       FROM jsonb_array_elements($6::jsonb) v`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, readers, record.docId, JSON.stringify(postings)],
    );
  }
}
