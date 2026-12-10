import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { PoolClient } from "pg";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { stripTaskSnapshotArrays } from "../../pg/pg-task-snapshot-hydration.ts";
import type { PgProjectionScope } from "../../pg/pg-task-event-materialize.ts";
import { canonicalJson } from "../iso-timestamp-sql.ts";
import { queryRows } from "../rebuildable-task-projection-sql.ts";
import { relationProjectionRowFromColumns } from "../relation-freshness-columns.ts";
import { runFoldSync, type FoldOptions } from "./delta-ops.ts";
import { foldCanonicalEvent } from "./fold-event.ts";
import { InMemoryAlgebraicProjectionStore } from "./in-memory-delta-store.ts";

export type CanonicalProjectionTableName =
  | "taskSnapshots"
  | "facts"
  | "decisions"
  | "relations"
  | "entities"
  | "pinnedEntities"
  | "runtimeInstallations"
  | "runtimeSessions"
  | "squadRuns"
  | "dispatchLifecycleGroups"
  | "dispatchLifecycleTaskLeases"
  | "inboxItems"
  | "peerRequests"
  | "kbDocuments"
  | "artifactEntityStates"
  | "presetSnapshots"
  | "leaseIntervals"
  | "edges";

export const CANONICAL_PROJECTION_TABLES: readonly CanonicalProjectionTableName[] = [
  "artifactEntityStates",
  "decisions",
  "dispatchLifecycleGroups",
  "dispatchLifecycleTaskLeases",
  "edges",
  "entities",
  "facts",
  "inboxItems",
  "kbDocuments",
  "leaseIntervals",
  "peerRequests",
  "pinnedEntities",
  "presetSnapshots",
  "relations",
  "runtimeInstallations",
  "runtimeSessions",
  "squadRuns",
  "taskSnapshots",
];

export type CanonicalProjectionSnapshot = {
  readonly [K in CanonicalProjectionTableName]: Readonly<Record<string, unknown>>;
};

export interface ProjectionParityDigest {
  readonly projectionStateDigest: `sha256:${string}`;
  readonly taskSnapshotDigest: `sha256:${string}`;
  readonly tableDigests: Readonly<Record<CanonicalProjectionTableName, `sha256:${string}`>>;
  readonly tableCounts: Readonly<Record<CanonicalProjectionTableName, number>>;
}

export interface ProjectionRowDiff {
  readonly table: CanonicalProjectionTableName;
  readonly key: string;
  readonly kind: "missing_in_right" | "missing_in_left" | "value_mismatch";
  readonly leftValue?: unknown;
  readonly rightValue?: unknown;
}

function sortedRecord(entries: readonly (readonly [string, unknown])[]): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[key] = value;
  }
  return out;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value === "string") return JSON.parse(value);
  return value;
}

function normalizeTaskSnapshotRow(
  taskId: string,
  workspaceRevision: number,
  status: string | null,
  rawSnapshot: unknown,
) {
  const parsed = parseJsonValue(rawSnapshot) as Parameters<typeof stripTaskSnapshotArrays>[0];
  return {
    taskId,
    workspaceRevision,
    status: status ?? null,
    snapshot: stripTaskSnapshotArrays(parsed),
  };
}

function normalizeDecisionState(raw: {
  readonly decisionId: string;
  readonly workspaceRevision: number;
  readonly state: string;
  readonly title: string;
  readonly question: string;
  readonly riskTier: string;
  readonly urgency: string;
  readonly vertical: string | null;
  readonly preset: string | null;
  readonly decisionClass: string | null;
  readonly appliesTo: unknown;
  readonly proposer: unknown;
  readonly arbiter: unknown;
  readonly proposedAt: string;
  readonly decidedAt: string | null;
  readonly provenance: unknown;
  readonly chosen: readonly unknown[];
  readonly rejected: readonly unknown[];
  readonly claims: readonly unknown[];
}) {
  return {
    decisionId: raw.decisionId,
    workspaceRevision: raw.workspaceRevision,
    state: raw.state,
    title: raw.title,
    question: raw.question,
    riskTier: raw.riskTier,
    urgency: raw.urgency,
    vertical: raw.vertical ?? null,
    preset: raw.preset ?? null,
    decisionClass: raw.decisionClass ?? null,
    appliesTo: raw.appliesTo,
    proposer: raw.proposer,
    arbiter: raw.arbiter ?? null,
    proposedAt: raw.proposedAt,
    decidedAt: raw.decidedAt ?? null,
    provenance: raw.provenance ?? [],
    chosen: raw.chosen,
    rejected: raw.rejected,
    claims: raw.claims,
  };
}

function normalizeRelationRow(raw: {
  readonly relationId: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relationType: string;
  readonly state: string;
  readonly targetObservedVersion: string | number | null;
  readonly ownerRef: string | null;
  readonly workspaceRevision: number;
  readonly freshness: string;
  readonly currentTargetVersion: string | number | null;
}) {
  return {
    relationId: raw.relationId,
    sourceRef: raw.sourceRef,
    targetRef: raw.targetRef,
    relationType: raw.relationType,
    state: raw.state,
    targetObservedVersion: raw.targetObservedVersion ?? null,
    ownerRef: raw.ownerRef ?? null,
    workspaceRevision: raw.workspaceRevision,
    freshness: raw.freshness,
    currentTargetVersion: raw.currentTargetVersion ?? null,
  };
}

function normalizeEntityRow(raw: {
  readonly kind: string;
  readonly id: string;
  readonly ownerId: string | null;
  readonly workspaceRevision: number;
  readonly freshness: string;
  readonly currentVersion: string | number | null;
  readonly value: unknown;
}) {
  return {
    kind: raw.kind,
    id: raw.id,
    ownerId: raw.ownerId === "" ? null : raw.ownerId,
    workspaceRevision: raw.workspaceRevision,
    freshness: raw.freshness,
    currentVersion: raw.currentVersion ?? null,
    value: raw.value,
  };
}

function existingSqliteTables(db: DatabaseSync): ReadonlySet<string> {
  return new Set(
    queryRows<{ readonly name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map(
      ({ name }) => name,
    ),
  );
}

/** Extract a deterministic canonical projection snapshot from a SQLite projection database. */
export function extractSqliteCanonicalProjection(db: DatabaseSync): CanonicalProjectionSnapshot {
  const tables = existingSqliteTables(db);
  const safeRows = <T extends Readonly<Record<string, SQLOutputValue>>>(table: string, sql: string): readonly T[] =>
    tables.has(table) ? queryRows<T>(db, sql) : [];

  const taskSnapshots = sortedRecord(
    safeRows<{
      readonly task_id: string;
      readonly workspace_revision: number;
      readonly status: string | null;
      readonly snapshot_json: string;
    }>(
      "task_snapshot",
      "SELECT task_id, workspace_revision, status, snapshot_json FROM task_snapshot ORDER BY task_id",
    ).map((r) => [
      r.task_id,
      normalizeTaskSnapshotRow(r.task_id, Number(r.workspace_revision), r.status, r.snapshot_json),
    ]),
  );

  const facts = sortedRecord(
    safeRows<{ readonly fact_id: string; readonly workspace_revision: number; readonly row_json: string }>(
      "fact",
      "SELECT fact_id, workspace_revision, row_json FROM fact ORDER BY fact_id",
    ).map((r) => [
      r.fact_id,
      { factId: r.fact_id, workspaceRevision: Number(r.workspace_revision), row: parseJsonValue(r.row_json) },
    ]),
  );

  const optionsByDecision = new Map<string, { chosen: unknown[]; rejected: unknown[] }>();
  for (const opt of safeRows<{
    readonly decision_id: string;
    readonly kind: string;
    readonly option_id: string;
    readonly text: string;
    readonly rationale: string | null;
  }>(
    "decision_option",
    "SELECT decision_id, kind, option_id, text, rationale FROM decision_option ORDER BY decision_id, kind, position",
  )) {
    const entry = optionsByDecision.get(opt.decision_id) ?? { chosen: [], rejected: [] };
    if (opt.kind === "chosen") {
      entry.chosen.push({
        id: opt.option_id,
        text: opt.text,
        ...(opt.rationale === null ? {} : { rationale: opt.rationale }),
      });
    } else {
      entry.rejected.push({ id: opt.option_id, text: opt.text, whyNot: opt.rationale ?? "" });
    }
    optionsByDecision.set(opt.decision_id, entry);
  }

  const claimsByDecision = new Map<string, unknown[]>();
  for (const claim of safeRows<{
    readonly decision_id: string;
    readonly claim_id: string;
    readonly text: string;
    readonly load_bearing: number;
    readonly fulfillment: string | null;
  }>(
    "decision_claim",
    "SELECT decision_id, claim_id, text, load_bearing, fulfillment FROM decision_claim ORDER BY decision_id, position",
  )) {
    const list = claimsByDecision.get(claim.decision_id) ?? [];
    list.push({
      id: claim.claim_id,
      text: claim.text,
      loadBearing: Number(claim.load_bearing) === 1,
      fulfillment: claim.fulfillment,
    });
    claimsByDecision.set(claim.decision_id, list);
  }

  const decisions = sortedRecord(
    safeRows<{
      readonly decision_id: string;
      readonly state: string;
      readonly title: string;
      readonly question: string;
      readonly risk_tier: string;
      readonly urgency: string;
      readonly vertical: string | null;
      readonly preset: string | null;
      readonly decision_class: string | null;
      readonly applies_json: string;
      readonly proposer_json: string;
      readonly arbiter_json: string | null;
      readonly proposed_at: string;
      readonly decided_at: string | null;
      readonly provenance_json: string | null;
      readonly workspace_revision: number;
    }>(
      "decision",
      "SELECT decision_id, state, title, question, risk_tier, urgency, vertical, preset, decision_class, applies_json, proposer_json, arbiter_json, proposed_at, decided_at, provenance_json, workspace_revision FROM decision ORDER BY decision_id",
    ).map((r) => {
      const opts = optionsByDecision.get(r.decision_id) ?? { chosen: [], rejected: [] };
      return [
        r.decision_id,
        normalizeDecisionState({
          decisionId: r.decision_id,
          workspaceRevision: Number(r.workspace_revision),
          state: r.state,
          title: r.title,
          question: r.question,
          riskTier: r.risk_tier,
          urgency: r.urgency,
          vertical: r.vertical,
          preset: r.preset,
          decisionClass: r.decision_class,
          appliesTo: parseJsonValue(r.applies_json),
          proposer: parseJsonValue(r.proposer_json),
          arbiter: r.arbiter_json === null ? null : parseJsonValue(r.arbiter_json),
          proposedAt: r.proposed_at,
          decidedAt: r.decided_at,
          provenance: r.provenance_json === null ? [] : parseJsonValue(r.provenance_json),
          chosen: opts.chosen,
          rejected: opts.rejected,
          claims: claimsByDecision.get(r.decision_id) ?? [],
        }),
      ];
    }),
  );

  const relations = sortedRecord(
    safeRows<{
      readonly relation_id: string;
      readonly source_ref: string;
      readonly target_ref: string;
      readonly relation_type: string;
      readonly state: string;
      readonly target_observed_version: string | number | null;
      readonly owner_ref: string | null;
      readonly workspace_revision: number;
      readonly freshness: string;
      readonly current_target_version: string | number | null;
    }>(
      "relation_edge",
      "SELECT relation_id, source_ref, target_ref, relation_type, state, target_observed_version, owner_ref, workspace_revision, freshness, current_target_version FROM relation_edge ORDER BY relation_id",
    ).map((r) => [
      r.relation_id,
      normalizeRelationRow({
        relationId: r.relation_id,
        sourceRef: r.source_ref,
        targetRef: r.target_ref,
        relationType: r.relation_type,
        state: r.state,
        targetObservedVersion: r.target_observed_version,
        ownerRef: r.owner_ref,
        workspaceRevision: Number(r.workspace_revision),
        freshness: r.freshness,
        currentTargetVersion: r.current_target_version,
      }),
    ]),
  );

  const entities = sortedRecord(
    safeRows<{
      readonly entity_kind: string;
      readonly entity_id: string;
      readonly task_id: string;
      readonly workspace_revision: number;
      readonly freshness: string;
      readonly current_version: string | number | null;
      readonly value_json: string;
    }>(
      "entity_projection",
      "SELECT entity_kind, entity_id, task_id, workspace_revision, freshness, current_version, value_json FROM entity_projection ORDER BY entity_kind, task_id, entity_id",
    ).map((r) => [
      `${r.entity_kind}:${r.task_id}:${r.entity_id}`,
      normalizeEntityRow({
        kind: r.entity_kind,
        id: r.entity_id,
        ownerId: r.task_id === "" ? null : r.task_id,
        workspaceRevision: Number(r.workspace_revision),
        freshness: r.freshness,
        currentVersion: r.current_version,
        value: parseJsonValue(r.value_json),
      }),
    ]),
  );

  const pinnedEntities = sortedRecord(
    safeRows<{ readonly entity_ref: string; readonly pinned_at: string; readonly pinned_by: string }>(
      "pinned_entities",
      "SELECT entity_ref, pinned_at, pinned_by FROM pinned_entities ORDER BY entity_ref",
    ).map((r) => [r.entity_ref, { entityRef: r.entity_ref, pinnedAt: r.pinned_at, pinnedBy: r.pinned_by }]),
  );

  const runtimeInstallations = sortedRecord(
    safeRows<{ readonly installation_id: string; readonly workspace_revision: number; readonly value_json: string }>(
      "runtime_installation",
      "SELECT installation_id, workspace_revision, value_json FROM runtime_installation ORDER BY installation_id",
    ).map((r) => [
      r.installation_id,
      {
        installationId: r.installation_id,
        workspaceRevision: Number(r.workspace_revision),
        value: parseJsonValue(r.value_json),
      },
    ]),
  );

  const runtimeSessions = sortedRecord(
    safeRows<{
      readonly runtime_session_id: string;
      readonly workspace_revision: number;
      readonly execution_node_id: string;
      readonly value_json: string;
    }>(
      "runtime_session",
      "SELECT runtime_session_id, workspace_revision, execution_node_id, value_json FROM runtime_session ORDER BY runtime_session_id",
    ).map((r) => [
      r.runtime_session_id,
      {
        runtimeSessionId: r.runtime_session_id,
        workspaceRevision: Number(r.workspace_revision),
        executionNodeId: r.execution_node_id ?? "",
        value: parseJsonValue(r.value_json),
      },
    ]),
  );

  const squadRuns = sortedRecord(
    safeRows<{ readonly squad_run_id: string; readonly revision: number; readonly state_json: string }>(
      "squad_run_projection",
      "SELECT squad_run_id, revision, state_json FROM squad_run_projection ORDER BY squad_run_id",
    ).map((r) => [
      r.squad_run_id,
      { squadRunId: r.squad_run_id, revision: Number(r.revision), state: parseJsonValue(r.state_json) },
    ]),
  );

  const dispatchLifecycleGroups = sortedRecord(
    safeRows<{
      readonly attempt_group_id: string;
      readonly phase: string;
      readonly revision: number;
      readonly group_json: string;
    }>(
      "dispatch_lifecycle_group",
      "SELECT attempt_group_id, phase, revision, group_json FROM dispatch_lifecycle_group ORDER BY attempt_group_id",
    ).map((r) => [
      r.attempt_group_id,
      {
        attemptGroupId: r.attempt_group_id,
        phase: r.phase,
        revision: Number(r.revision),
        group: parseJsonValue(r.group_json),
      },
    ]),
  );

  const dispatchLifecycleTaskLeases = sortedRecord(
    safeRows<{ readonly task_id: string; readonly execution_id: string; readonly version: number }>(
      "dispatch_lifecycle_task_lease",
      "SELECT task_id, execution_id, version FROM dispatch_lifecycle_task_lease ORDER BY task_id",
    ).map((r) => [r.task_id, { taskId: r.task_id, executionId: r.execution_id, version: Number(r.version) }]),
  );

  const inboxItems = sortedRecord(
    safeRows<{
      readonly inbox_id: string;
      readonly item_id: string;
      readonly status: string;
      readonly revision: number;
      readonly item_json: string;
    }>(
      "inbox_item",
      "SELECT inbox_id, item_id, status, revision, item_json FROM inbox_item ORDER BY inbox_id, item_id",
    ).map((r) => [
      `${r.inbox_id}:${r.item_id}`,
      {
        inboxId: r.inbox_id,
        itemId: r.item_id,
        status: r.status,
        revision: Number(r.revision),
        item: parseJsonValue(r.item_json),
      },
    ]),
  );

  const peerRequests = sortedRecord(
    safeRows<{
      readonly request_id: string;
      readonly state: string;
      readonly opened_revision: number;
      readonly revision: number;
      readonly request_json: string;
    }>(
      "peer_request",
      "SELECT request_id, state, opened_revision, revision, request_json FROM peer_request ORDER BY request_id",
    ).map((r) => [
      r.request_id,
      {
        requestId: r.request_id,
        state: r.state,
        openedRevision: Number(r.opened_revision),
        revision: Number(r.revision),
        request: parseJsonValue(r.request_json),
      },
    ]),
  );

  const kbDocuments = sortedRecord(
    safeRows<{
      readonly doc_id: string;
      readonly status: string;
      readonly domain: string;
      readonly revision: number;
      readonly workspace_revision: number;
      readonly record_json: string;
    }>(
      "kb_document",
      "SELECT doc_id, status, domain, revision, workspace_revision, record_json FROM kb_document ORDER BY doc_id",
    ).map((r) => [
      r.doc_id,
      {
        docId: r.doc_id,
        status: r.status,
        domain: r.domain,
        revision: Number(r.revision),
        workspaceRevision: Number(r.workspace_revision),
        record: parseJsonValue(r.record_json),
      },
    ]),
  );

  const artifactEntityStates = sortedRecord(
    safeRows<{ readonly entity_kind: string; readonly entity_id: string; readonly state_json: string }>(
      "artifact_entity_state",
      "SELECT entity_kind, entity_id, state_json FROM artifact_entity_state ORDER BY entity_kind, entity_id",
    ).map((r) => [
      `${r.entity_kind}:${r.entity_id}`,
      { entityKind: r.entity_kind, entityId: r.entity_id, state: parseJsonValue(r.state_json) },
    ]),
  );

  const presetSnapshots = sortedRecord(
    safeRows<{ readonly digest: string; readonly workspace_revision: number; readonly value_json: string }>(
      "preset_snapshot",
      "SELECT digest, workspace_revision, value_json FROM preset_snapshot ORDER BY digest",
    ).map((r) => [
      r.digest,
      { digest: r.digest, workspaceRevision: Number(r.workspace_revision), value: parseJsonValue(r.value_json) },
    ]),
  );

  const leaseIntervals = sortedRecord(
    safeRows<{
      readonly task_id: string;
      readonly execution_id: string;
      readonly acquired_revision: number;
      readonly released_revision: number | null;
      readonly holder_json: string;
      readonly previous_holder_json: string | null;
      readonly lease_expires_at: string;
      readonly reason: string;
    }>(
      "lease_interval",
      "SELECT task_id, execution_id, acquired_revision, released_revision, holder_json, previous_holder_json, lease_expires_at, reason FROM lease_interval ORDER BY task_id, execution_id, acquired_revision",
    ).map((r) => [
      `${r.task_id}:${r.execution_id}:${Number(r.acquired_revision)}`,
      {
        taskId: r.task_id,
        executionId: r.execution_id,
        acquiredRevision: Number(r.acquired_revision),
        releasedRevision: r.released_revision === null ? null : Number(r.released_revision),
        holder: parseJsonValue(r.holder_json),
        previousHolder: r.previous_holder_json === null ? null : parseJsonValue(r.previous_holder_json),
        leaseExpiresAt: r.lease_expires_at,
        reason: r.reason,
      },
    ]),
  );

  const edges = sortedRecord(
    safeRows<{
      readonly task_id: string;
      readonly edge_id: string;
      readonly iteration: number;
      readonly workspace_revision: number;
      readonly value_json: string;
    }>(
      "edge",
      "SELECT task_id, edge_id, iteration, workspace_revision, value_json FROM edge ORDER BY task_id, edge_id",
    ).map((r) => [
      `${r.task_id}:${r.edge_id}`,
      {
        taskId: r.task_id,
        edgeId: r.edge_id,
        iteration: Number(r.iteration),
        workspaceRevision: Number(r.workspace_revision),
        value: parseJsonValue(r.value_json),
      },
    ]),
  );

  return {
    artifactEntityStates,
    decisions,
    dispatchLifecycleGroups,
    dispatchLifecycleTaskLeases,
    edges,
    entities,
    facts,
    inboxItems,
    kbDocuments,
    leaseIntervals,
    peerRequests,
    pinnedEntities,
    presetSnapshots,
    relations,
    runtimeInstallations,
    runtimeSessions,
    squadRuns,
    taskSnapshots,
  };
}

function normalizePgFactRow(raw: unknown): Readonly<Record<string, unknown>> {
  const parsed = parseJsonValue(raw) as Record<string, unknown>;
  const { state, invalidated, ...canonical } = parsed;
  if (state !== undefined && state !== "standing") {
    throw new Error(`PG fact derived state mismatch: expected standing, got ${String(state)}`);
  }
  if (invalidated !== undefined && invalidated !== false) {
    throw new Error(`PG fact derived invalidated mismatch: expected false, got ${String(invalidated)}`);
  }
  return canonical;
}

/** Extract a deterministic canonical projection snapshot from a PostgreSQL projection scope. */
export async function extractPgCanonicalProjection(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
): Promise<CanonicalProjectionSnapshot> {
  const scopeParams = [scope.tenantId, scope.projectId, scope.policyEpoch];

  const taskRows = await client.query<{
    readonly task_id: string;
    readonly workspace_revision: string | number;
    readonly snapshot: unknown;
  }>(
    `SELECT task_id, workspace_revision, snapshot
     FROM ha_task_snapshots
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3
     ORDER BY task_id`,
    scopeParams,
  );
  const taskSnapshots = sortedRecord(
    taskRows.rows.map((r) => {
      const parsed = parseJsonValue(r.snapshot) as { readonly task?: { readonly status?: string | null } | null };
      return [
        r.task_id,
        normalizeTaskSnapshotRow(r.task_id, Number(r.workspace_revision), parsed.task?.status ?? null, parsed),
      ];
    }),
  );

  const factRows = await client.query<{
    readonly fact_id: string;
    readonly workspace_revision: string | number;
    readonly value: unknown;
  }>(
    `SELECT fact_id, workspace_revision, value
     FROM ha_facts
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3
     ORDER BY fact_id`,
    scopeParams,
  );
  const facts = sortedRecord(
    factRows.rows.map((r) => [
      r.fact_id,
      { factId: r.fact_id, workspaceRevision: Number(r.workspace_revision), row: normalizePgFactRow(r.value) },
    ]),
  );

  const decisionRows = await client.query<{
    readonly decision_id: string;
    readonly workspace_revision: string | number;
    readonly value: unknown;
  }>(
    `SELECT decision_id, workspace_revision, value
     FROM ha_decisions
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3
     ORDER BY decision_id`,
    scopeParams,
  );
  const decisions = sortedRecord(
    decisionRows.rows.map((r) => {
      const d = parseJsonValue(r.value) as Record<string, unknown>;
      const chosen = ((d.chosen as readonly Record<string, unknown>[]) ?? []).map((opt) => ({
        id: opt.id,
        text: opt.text,
        ...(opt.rationale === undefined ? {} : { rationale: opt.rationale }),
      }));
      const rejected = ((d.rejected as readonly Record<string, unknown>[]) ?? []).map((opt) => ({
        id: opt.id,
        text: opt.text,
        whyNot: opt.whyNot,
      }));
      const claims = ((d.claims as readonly Record<string, unknown>[]) ?? []).map((claim) => ({
        id: claim.id,
        text: claim.text,
        loadBearing: Boolean(claim.loadBearing),
        fulfillment: claim.fulfillment ?? null,
      }));
      return [
        r.decision_id,
        normalizeDecisionState({
          decisionId: r.decision_id,
          workspaceRevision: Number(r.workspace_revision),
          state: String(d.state ?? ""),
          title: String(d.title ?? ""),
          question: String(d.question ?? ""),
          riskTier: String(d.riskTier ?? ""),
          urgency: String(d.urgency ?? ""),
          vertical: d.vertical === undefined ? null : (d.vertical as string | null),
          preset: d.preset === undefined ? null : (d.preset as string | null),
          decisionClass: d.decisionClass === undefined ? null : (d.decisionClass as string | null),
          appliesTo: d.appliesTo,
          proposer: d.proposer,
          arbiter: d.arbiter ?? null,
          proposedAt: String(d.proposedAt ?? ""),
          decidedAt: d.decidedAt === undefined ? null : (d.decidedAt as string | null),
          provenance: d.provenance ?? [],
          chosen,
          rejected,
          claims,
        }),
      ];
    }),
  );

  const relationRows = await client.query<{
    readonly relation_id: string;
    readonly workspace_revision: string | number;
    readonly relation_state: string;
    readonly freshness: string;
    readonly current_target_version: string | number | null;
    readonly value: unknown;
  }>(
    `SELECT relation_id, workspace_revision, relation_state, freshness, current_target_version, value
     FROM ha_relations
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3
     ORDER BY relation_id`,
    scopeParams,
  );
  const relations = sortedRecord(
    relationRows.rows.map((r) => {
      const v = parseJsonValue(r.value) as Record<string, unknown>;
      const parseVer = (raw: unknown): string | number | null => {
        if (raw === null || raw === undefined) return null;
        if (typeof raw === "number") return raw;
        const s = String(raw);
        if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s) as string;
        return /^\d+$/u.test(s) ? Number(s) : s;
      };
      return [
        r.relation_id,
        normalizeRelationRow({
          relationId: r.relation_id,
          sourceRef: String(v.source ?? v.sourceRef ?? ""),
          targetRef: String(v.target ?? v.targetRef ?? ""),
          relationType: String(v.type ?? v.relationType ?? ""),
          state: r.relation_state,
          targetObservedVersion: parseVer(v.targetObservedVersion),
          ownerRef:
            typeof v.owner === "string"
              ? v.owner
              : typeof v.ownerRef === "string"
                ? v.ownerRef
                : typeof v.source === "string"
                  ? v.source
                  : null,
          workspaceRevision: Number(r.workspace_revision),
          freshness: r.freshness,
          currentTargetVersion: parseVer(r.current_target_version),
        }),
      ];
    }),
  );

  const valueRows = await client.query<{
    readonly model: string;
    readonly entity_id: string;
    readonly owner_id: string;
    readonly workspace_revision: string | number;
    readonly value: unknown;
  }>(
    `SELECT model, entity_id, owner_id, workspace_revision, value
     FROM ha_projection_values
     WHERE tenant_id = $1 AND project_id = $2 AND policy_epoch = $3
     ORDER BY model, owner_id, entity_id`,
    scopeParams,
  );

  const entityEntries: (readonly [string, unknown])[] = [];
  const pinEntries: (readonly [string, unknown])[] = [];
  const installEntries: (readonly [string, unknown])[] = [];
  const sessionEntries: (readonly [string, unknown])[] = [];
  const squadRunEntries: (readonly [string, unknown])[] = [];
  const dispatchGroupEntries: (readonly [string, unknown])[] = [];
  const dispatchLeaseEntries: (readonly [string, unknown])[] = [];
  const inboxEntries: (readonly [string, unknown])[] = [];
  const peerEntries: (readonly [string, unknown])[] = [];
  const kbEntries: (readonly [string, unknown])[] = [];
  const artifactEntries: (readonly [string, unknown])[] = [];
  const presetEntries: (readonly [string, unknown])[] = [];
  const leaseEntries: (readonly [string, unknown])[] = [];

  for (const r of valueRows.rows) {
    const rev = Number(r.workspace_revision);
    const val = parseJsonValue(r.value) as Record<string, unknown>;
    if (r.model.startsWith("entity:")) {
      const kind = r.model.slice("entity:".length);
      const ownerId = r.owner_id === "" ? null : r.owner_id;
      entityEntries.push([
        `${kind}:${r.owner_id}:${r.entity_id}`,
        normalizeEntityRow({
          kind,
          id: r.entity_id,
          ownerId,
          workspaceRevision: Number(val.workspaceRevision ?? rev),
          freshness: String(val.freshness ?? "current"),
          currentVersion: (val.currentVersion as string | number | null | undefined) ?? null,
          value: val.value,
        }),
      ]);
    } else if (r.model === "pin") {
      pinEntries.push([
        r.entity_id,
        { entityRef: r.entity_id, pinnedAt: String(val.pinnedAt ?? ""), pinnedBy: String(val.pinnedBy ?? "") },
      ]);
    } else if (r.model === "runtime-installation") {
      installEntries.push([r.entity_id, { installationId: r.entity_id, workspaceRevision: rev, value: val }]);
    } else if (r.model === "runtime-session") {
      sessionEntries.push([
        r.entity_id,
        { runtimeSessionId: r.entity_id, workspaceRevision: rev, executionNodeId: "", value: val },
      ]);
    } else if (r.model === "squad-run") {
      squadRunEntries.push([
        r.entity_id,
        { squadRunId: r.entity_id, revision: Number(val.revision ?? rev), state: val.state },
      ]);
    } else if (r.model === "dispatch-lifecycle-group") {
      dispatchGroupEntries.push([
        r.entity_id,
        {
          attemptGroupId: r.entity_id,
          phase: String(val.phase ?? ""),
          revision: Number(val.revision ?? rev),
          group: val,
        },
      ]);
    } else if (r.model === "dispatch-lifecycle-task-lease") {
      dispatchLeaseEntries.push([
        r.entity_id,
        { taskId: r.entity_id, executionId: String(val.executionId ?? ""), version: Number(val.version ?? 0) },
      ]);
    } else if (r.model === "inbox-item") {
      inboxEntries.push([
        `${r.owner_id}:${r.entity_id}`,
        {
          inboxId: r.owner_id,
          itemId: r.entity_id,
          status: String(val.status ?? ""),
          revision: Number(val.revision ?? rev),
          item: val,
        },
      ]);
    } else if (r.model === "peer-request") {
      const req = val.request as Record<string, unknown>;
      peerEntries.push([
        r.entity_id,
        {
          requestId: r.entity_id,
          state: String(req?.state ?? ""),
          openedRevision: Number(val.openedRevision ?? rev),
          revision: rev,
          request: req,
        },
      ]);
    } else if (r.model === "kb-document") {
      const manifest = val.manifest as Record<string, unknown>;
      kbEntries.push([
        r.entity_id,
        {
          docId: r.entity_id,
          status: String(manifest?.status ?? ""),
          domain: String(manifest?.domain ?? ""),
          revision: Number(val.revision ?? 0),
          workspaceRevision: Number(val.workspaceRevision ?? rev),
          record: val,
        },
      ]);
    } else if (r.model.startsWith("artifact:")) {
      const entityKind = r.model.slice("artifact:".length);
      artifactEntries.push([`${entityKind}:${r.entity_id}`, { entityKind, entityId: r.entity_id, state: val }]);
    } else if (r.model === "preset") {
      presetEntries.push([r.entity_id, { digest: r.entity_id, workspaceRevision: rev, value: val }]);
    } else if (r.model === "lease-interval") {
      leaseEntries.push([
        `${String(val.taskId)}:${String(val.executionId)}:${Number(val.acquiredRevision)}`,
        {
          taskId: String(val.taskId),
          executionId: String(val.executionId),
          acquiredRevision: Number(val.acquiredRevision),
          releasedRevision: val.releasedRevision === null ? null : Number(val.releasedRevision),
          holder: val.holder,
          previousHolder: val.previousHolder ?? null,
          leaseExpiresAt: String(val.leaseExpiresAt),
          reason: String(val.reason),
        },
      ]);
    }
  }

  return {
    artifactEntityStates: sortedRecord(artifactEntries),
    decisions,
    dispatchLifecycleGroups: sortedRecord(dispatchGroupEntries),
    dispatchLifecycleTaskLeases: sortedRecord(dispatchLeaseEntries),
    edges: {},
    entities: sortedRecord(entityEntries),
    facts,
    inboxItems: sortedRecord(inboxEntries),
    kbDocuments: sortedRecord(kbEntries),
    leaseIntervals: sortedRecord(leaseEntries),
    peerRequests: sortedRecord(peerEntries),
    pinnedEntities: sortedRecord(pinEntries),
    presetSnapshots: sortedRecord(presetEntries),
    relations,
    runtimeInstallations: sortedRecord(installEntries),
    runtimeSessions: sortedRecord(sessionEntries),
    squadRuns: sortedRecord(squadRunEntries),
    taskSnapshots,
  };
}

/** Extract a deterministic canonical projection snapshot from the pure in-memory algebraic store. */
export function extractInMemoryCanonicalProjection(
  store: InMemoryAlgebraicProjectionStore,
): CanonicalProjectionSnapshot {
  const taskSnapshots = sortedRecord(
    [...store.tasks.entries()].map(([taskId, entry]) => [
      taskId,
      normalizeTaskSnapshotRow(taskId, entry.workspaceRevision, entry.status, entry.snapshot),
    ]),
  );
  const facts = sortedRecord(
    [...store.facts.entries()].map(([factId, entry]) => [
      factId,
      { factId, workspaceRevision: entry.workspaceRevision, row: entry.row },
    ]),
  );
  const decisions = sortedRecord(
    [...store.decisions.entries()].map(([decisionId, entry]) => {
      const d = entry.state;
      return [
        decisionId,
        normalizeDecisionState({
          decisionId: d.decisionId,
          workspaceRevision: entry.workspaceRevision,
          state: d.state,
          title: d.title,
          question: d.question,
          riskTier: d.riskTier,
          urgency: d.urgency,
          vertical: d.vertical,
          preset: d.preset,
          decisionClass: d.decisionClass,
          appliesTo: d.appliesTo,
          proposer: d.proposer,
          arbiter: d.arbiter,
          proposedAt: d.proposedAt,
          decidedAt: d.decidedAt,
          provenance: d.provenance ?? [],
          chosen: d.chosen.map((opt) => ({
            id: opt.id,
            text: opt.text,
            ...(opt.rationale === undefined ? {} : { rationale: opt.rationale }),
          })),
          rejected: d.rejected.map((opt) => ({ id: opt.id, text: opt.text, whyNot: opt.whyNot })),
          claims: d.claims.map((claim) => ({
            id: claim.id,
            text: claim.text,
            loadBearing: Boolean(claim.loadBearing),
            fulfillment: claim.fulfillment,
          })),
        }),
      ];
    }),
  );
  const relations = sortedRecord(
    [...store.relations.entries()].map(([relationId, entry]) => {
      const projected = relationProjectionRowFromColumns(entry.entity, entry.sourcePath, entry.freshness);
      return [
        relationId,
        normalizeRelationRow({
          relationId,
          sourceRef: projected.sourceRef,
          targetRef: projected.targetRef,
          relationType: projected.relationType,
          state: projected.state,
          targetObservedVersion: projected.targetObservedVersion,
          ownerRef: projected.ownerRef,
          workspaceRevision: entry.workspaceRevision,
          freshness: projected.freshness,
          currentTargetVersion: projected.currentTargetVersion,
        }),
      ];
    }),
  );
  const entities = sortedRecord(
    [...store.entities.entries()].map(([key, row]) => [
      key,
      normalizeEntityRow({
        kind: row.kind,
        id: row.id,
        ownerId: row.ownerId,
        workspaceRevision: row.workspaceRevision,
        freshness: row.freshness,
        currentVersion: row.currentVersion,
        value: row.value,
      }),
    ]),
  );
  const pinnedEntities = sortedRecord(
    [...store.pins.entries()].map(([entityRef, row]) => [
      entityRef,
      { entityRef: row.entityRef, pinnedAt: row.pinnedAt, pinnedBy: row.pinnedBy },
    ]),
  );
  const runtimeInstallations = sortedRecord(
    [...store.runtimeInstallations.entries()].map(([installationId, entry]) => [
      installationId,
      { installationId, workspaceRevision: entry.revision, value: entry.row },
    ]),
  );
  const runtimeSessions = sortedRecord(
    [...store.runtimeSessions.entries()].map(([runtimeSessionId, entry]) => [
      runtimeSessionId,
      {
        runtimeSessionId,
        workspaceRevision: entry.workspaceRevision,
        executionNodeId: entry.executionNodeId,
        value: entry.session,
      },
    ]),
  );
  const squadRuns = sortedRecord(
    [...store.squadRuns.entries()].map(([squadRunId, entry]) => [
      squadRunId,
      { squadRunId, revision: entry.revision, state: entry.state },
    ]),
  );
  const dispatchLifecycleGroups = sortedRecord(
    [...store.dispatchGroups.entries()].map(([attemptGroupId, entry]) => [
      attemptGroupId,
      { attemptGroupId, phase: entry.group.phase, revision: entry.group.revision, group: entry.group },
    ]),
  );
  const dispatchLifecycleTaskLeases = sortedRecord(
    [...store.dispatchTaskLeases.entries()].map(([taskId, entry]) => [
      taskId,
      { taskId, executionId: entry.lease.executionId, version: entry.lease.version },
    ]),
  );
  const inboxItems = sortedRecord(
    [...store.inboxItems.entries()].map(([key, entry]) => [
      key,
      {
        inboxId: entry.item.inboxId,
        itemId: entry.item.itemId,
        status: entry.item.status,
        revision: entry.item.revision,
        item: entry.item,
      },
    ]),
  );
  const peerRequests = sortedRecord(
    [...store.peerRequests.entries()].map(([requestId, entry]) => [
      requestId,
      {
        requestId,
        state: entry.request.state,
        openedRevision: entry.openedRevision,
        revision: entry.workspaceRevision,
        request: entry.request,
      },
    ]),
  );
  const kbDocuments = sortedRecord(
    [...store.kbDocuments.entries()].map(([docId, entry]) => [
      docId,
      {
        docId,
        status: entry.record.manifest.status,
        domain: entry.record.manifest.domain,
        revision: entry.record.revision,
        workspaceRevision: entry.record.workspaceRevision,
        record: entry.record,
      },
    ]),
  );
  const artifactEntityStates = sortedRecord(
    [...store.artifactStates.entries()].map(([key, entry]) => {
      const [entityKind, ...rest] = key.split(":");
      return [key, { entityKind: entityKind!, entityId: rest.join(":"), state: entry.state }];
    }),
  );
  const presetSnapshots = sortedRecord(
    [...store.presetSnapshots.entries()].map(([digest, entry]) => [
      digest,
      { digest, workspaceRevision: entry.workspaceRevision, value: entry.value },
    ]),
  );
  const leaseIntervals = sortedRecord(
    [...store.leaseIntervals.entries()].map(([key, entry]) => [
      key,
      {
        taskId: entry.taskId,
        executionId: entry.executionId,
        acquiredRevision: entry.acquiredRevision,
        releasedRevision: entry.releasedRevision,
        holder: entry.holder,
        previousHolder: entry.previousHolder,
        leaseExpiresAt: entry.leaseExpiresAt,
        reason: entry.reason,
      },
    ]),
  );
  const edges = sortedRecord(
    [...store.edges.entries()].map(([key, entry]) => [
      key,
      {
        taskId: entry.taskId,
        edgeId: entry.edgeId,
        iteration: entry.iteration,
        workspaceRevision: entry.workspaceRevision,
        value: entry.value,
      },
    ]),
  );
  return {
    artifactEntityStates,
    decisions,
    dispatchLifecycleGroups,
    dispatchLifecycleTaskLeases,
    edges,
    entities,
    facts,
    inboxItems,
    kbDocuments,
    leaseIntervals,
    peerRequests,
    pinnedEntities,
    presetSnapshots,
    relations,
    runtimeInstallations,
    runtimeSessions,
    squadRuns,
    taskSnapshots,
  };
}

/** Compute deterministic SHA-256 `projectionStateDigest` and per-table digests for a canonical snapshot. */
export function canonicalProjectionStateDigest(snapshot: CanonicalProjectionSnapshot): ProjectionParityDigest {
  const tableDigests = {} as Record<CanonicalProjectionTableName, `sha256:${string}`>;
  const tableCounts = {} as Record<CanonicalProjectionTableName, number>;
  for (const table of CANONICAL_PROJECTION_TABLES) {
    const tableRows = snapshot[table];
    tableCounts[table] = Object.keys(tableRows).length;
    tableDigests[table] = `sha256:${sha256Text(canonicalJson(tableRows))}`;
  }
  const projectionStateDigest: `sha256:${string}` = `sha256:${sha256Text(canonicalJson(tableDigests))}`;
  return {
    projectionStateDigest,
    taskSnapshotDigest: tableDigests.taskSnapshots,
    tableDigests,
    tableCounts,
  };
}

/** Compute exact row-level differences between two canonical projection snapshots. */
export function diffCanonicalProjections(
  left: CanonicalProjectionSnapshot,
  right: CanonicalProjectionSnapshot,
  tables: readonly CanonicalProjectionTableName[] = CANONICAL_PROJECTION_TABLES,
): readonly ProjectionRowDiff[] {
  const diffs: ProjectionRowDiff[] = [];
  for (const table of tables) {
    const leftMap = left[table];
    const rightMap = right[table];
    const keys = new Set([...Object.keys(leftMap), ...Object.keys(rightMap)]);
    for (const key of [...keys].sort()) {
      const hasLeft = Object.hasOwn(leftMap, key);
      const hasRight = Object.hasOwn(rightMap, key);
      if (hasLeft && !hasRight) {
        diffs.push({ table, key, kind: "missing_in_right", leftValue: leftMap[key] });
      } else if (!hasLeft && hasRight) {
        diffs.push({ table, key, kind: "missing_in_left", rightValue: rightMap[key] });
      } else if (canonicalJson(leftMap[key]) !== canonicalJson(rightMap[key])) {
        diffs.push({ table, key, kind: "value_mismatch", leftValue: leftMap[key], rightValue: rightMap[key] });
      }
    }
  }
  return diffs;
}

function compareProjectionOrThrow(
  left: CanonicalProjectionSnapshot,
  right: CanonicalProjectionSnapshot,
  label: string,
  tables: readonly CanonicalProjectionTableName[],
): ProjectionParityDigest {
  const diffs = diffCanonicalProjections(left, right, tables);
  if (diffs.length > 0) {
    const sample = diffs
      .slice(0, 5)
      .map(
        (d) =>
          `  - ${d.table}[${d.key}] (${d.kind})\n    left : ${canonicalJson(d.leftValue)}\n    right: ${canonicalJson(d.rightValue)}`,
      )
      .join("\n");
    throw new Error(`Shadow parity oracle detected ${diffs.length} projection difference(s) for ${label}:\n${sample}`);
  }
  const leftDigest = canonicalProjectionStateDigest(left);
  const rightDigest = canonicalProjectionStateDigest(right);
  for (const table of tables) {
    if (leftDigest.tableDigests[table] !== rightDigest.tableDigests[table]) {
      throw new Error(
        `Shadow parity table digest mismatch on ${table} for ${label}: ${leftDigest.tableDigests[table]} !== ${rightDigest.tableDigests[table]}`,
      );
    }
  }
  if (
    tables.length === CANONICAL_PROJECTION_TABLES.length &&
    leftDigest.projectionStateDigest !== rightDigest.projectionStateDigest
  ) {
    throw new Error(
      `Shadow parity overall projectionStateDigest mismatch for ${label}: ${leftDigest.projectionStateDigest} !== ${rightDigest.projectionStateDigest}`,
    );
  }
  return leftDigest;
}

/** Fail-closed parity assertion requiring 100.0000% byte-identical projection digests and rows. */
export function assertZeroProjectionDiff(
  left: CanonicalProjectionSnapshot,
  right: CanonicalProjectionSnapshot,
  label: string,
  tables: readonly CanonicalProjectionTableName[] = CANONICAL_PROJECTION_TABLES,
): ProjectionParityDigest {
  return compareProjectionOrThrow(left, right, label, tables);
}

/**
 * Pure in-memory shadow replay oracle over an arbitrary canonical event stream.
 * Returns the materialized store, total PK read count, total delta ops, and deterministic digest.
 */
export function replayInMemoryShadowOracle(
  events: readonly PersistedCanonicalEventV1[],
  readBlob: (sha256: string) => Uint8Array | null,
  options: FoldOptions = {},
): {
  readonly store: InMemoryAlgebraicProjectionStore;
  readonly snapshot: CanonicalProjectionSnapshot;
  readonly digest: ProjectionParityDigest;
  readonly totalReads: number;
  readonly totalOps: number;
  readonly eventCount: number;
} {
  const store = new InMemoryAlgebraicProjectionStore(readBlob);
  const resolver = store.createReadResolver();
  let totalReads = 0;
  let totalOps = 0;
  for (const event of events) {
    const batch = runFoldSync(foldCanonicalEvent(event, options), resolver);
    totalReads += batch.readCount;
    totalOps += batch.ops.length;
    if (batch.ops.length > 0) store.applyOps(batch.ops);
    store.refreshRelationFreshness();
  }
  const snapshot = extractInMemoryCanonicalProjection(store);
  const digest = canonicalProjectionStateDigest(snapshot);
  return { store, snapshot, digest, totalReads, totalOps, eventCount: events.length };
}
