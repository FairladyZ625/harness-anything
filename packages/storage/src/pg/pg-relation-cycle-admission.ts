import type { PoolClient } from "pg";
import { isAcyclicRelationType } from "@harness-anything/kernel/internal/domain/relation-type-registry.ts";
import type {
  RelationCycleEdge,
  RelationCycleWitness,
} from "@harness-anything/kernel/internal/domain/relation-cycle.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

class PgRelationCycleError extends Error {
  readonly code = "relation_cycle" as const;
  readonly witness: RelationCycleWitness;

  constructor(witness: RelationCycleWitness) {
    super(
      `The requested ${witness.relationType} Relation would create a cycle ` +
        `(${witness.nodeRefs.join(" -> ")}; relations: ${witness.relationIds.join(", ")}).`,
    );
    this.witness = witness;
  }
}

export interface PgCycleDomainKey {
  readonly tenantId: string;
  readonly projectId: string;
  readonly policyEpoch: number;
  readonly cycleDomain: string;
}

export type PgCycleAdmissionLockMode = "advisory_xact" | "unlocked";

/**
 * Derive a deterministic pair of signed 32-bit advisory-lock keys scoped to
 * `(tenant_id, project_id, policy_epoch, cycle_domain)`. Separate relation types (e.g. `depends-on`
 * vs `supersedes`) hash to independent shards, eliminating global scope-row contention while
 * serializing concurrent writes within the same DAG domain.
 */
export function cycleDomainLockKeys(key: PgCycleDomainKey): readonly [number, number] {
  const hex = sha256Text(
      `cycle-admission/v1\0${key.tenantId}\0${key.projectId}\0${String(key.policyEpoch)}\0${key.cycleDomain}`,
    ),
    digest = Buffer.from(hex, "hex");
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Acquire a transaction-scoped sharded lock for one cycle domain (`pg_advisory_xact_lock`).
 * Under PostgreSQL `READ COMMITTED`, a concurrent writer blocked here wakes only after the prior
 * transaction commits, so its subsequent `WITH RECURSIVE` reachability check observes a fresh
 * snapshot containing the committed edge and closes the `A->B || B->A` write-skew anomaly.
 */
export async function acquirePgCycleDomainLock(client: PoolClient, key: PgCycleDomainKey): Promise<void> {
  const [lockHigh, lockLow] = cycleDomainLockKeys(key);
  await client.query("SELECT pg_advisory_xact_lock($1::integer, $2::integer)", [lockHigh, lockLow]);
}

/**
 * Single-query `WITH RECURSIVE` cycle-admission check over `ha_relations`.
 * Returns a deterministic witness if activating `candidate` (`sourceRef -> targetRef`) would close
 * a directed cycle in `candidate.relationType`, or `null` if the graph remains acyclic.
 * Simple-path pruning (`r.target_ref = $6 OR NOT (r.target_ref = ANY(reach.path_nodes))`) guarantees
 * termination even if legacy data already contains a cycle.
 */
export async function findPgRelationCycleWitness(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
  candidate: RelationCycleEdge,
  readers: readonly string[] = [],
): Promise<RelationCycleWitness | null> {
  if (
    !isAcyclicRelationType(candidate.relationType) ||
    candidate.state !== "active" ||
    candidate.direction !== "directed"
  )
    return null;
  if (candidate.sourceRef === candidate.targetRef) {
    return {
      relationType: candidate.relationType,
      nodeRefs: [candidate.sourceRef, candidate.sourceRef],
      relationIds: [candidate.relationId],
    };
  }
  const result = await client.query<{
    readonly path_nodes: readonly string[];
    readonly path_ids: readonly string[];
  }>(
    `WITH RECURSIVE reach(node_ref, path_nodes, path_ids, depth) AS (
       SELECT
         r.target_ref,
         ARRAY[$6::text, r.source_ref, r.target_ref],
         ARRAY[$5::text, r.relation_id],
         1
       FROM ha_relations r
       WHERE r.tenant_id = $1
         AND r.project_id = $2
         AND r.policy_epoch = $3
         AND r.relation_type = $4
         AND r.relation_state = 'active'
         AND r.value->>'direction' = 'directed'
         AND r.source_ref = $7
         AND r.relation_id <> $5
         AND (cardinality($8::text[]) = 0 OR r.readers && $8::text[])
       UNION ALL
       SELECT
         r.target_ref,
         reach.path_nodes || r.target_ref,
         reach.path_ids || r.relation_id,
         reach.depth + 1
       FROM reach
       JOIN ha_relations r
         ON r.tenant_id = $1
        AND r.project_id = $2
        AND r.policy_epoch = $3
        AND r.relation_type = $4
        AND r.relation_state = 'active'
        AND r.value->>'direction' = 'directed'
        AND r.source_ref = reach.node_ref
        AND r.relation_id <> $5
        AND (cardinality($8::text[]) = 0 OR r.readers && $8::text[])
       WHERE reach.node_ref <> $6
         AND (r.target_ref = $6 OR NOT (r.target_ref = ANY(reach.path_nodes)))
     )
     SELECT path_nodes, path_ids
     FROM reach
     WHERE node_ref = $6
     ORDER BY depth ASC, path_ids ASC
     LIMIT 1`,
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      candidate.relationType,
      candidate.relationId,
      candidate.sourceRef,
      candidate.targetRef,
      [...readers],
    ],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    relationType: candidate.relationType,
    nodeRefs: [...row.path_nodes],
    relationIds: [...row.path_ids],
  };
}

/**
 * Lock the candidate's cycle domain shard and reject with `relation_cycle` if inserting the edge
 * would introduce a directed cycle. Callers must invoke this inside the same `READ COMMITTED`
 * transaction that writes the `ha_relations` row.
 */
export async function admitPgRelationCycleFree(
  client: PoolClient,
  scope: Pick<PgProjectionScope, "tenantId" | "projectId" | "policyEpoch">,
  candidate: RelationCycleEdge,
  options: { readonly lockMode?: PgCycleAdmissionLockMode } = {},
): Promise<void> {
  if (
    !isAcyclicRelationType(candidate.relationType) ||
    candidate.state !== "active" ||
    candidate.direction !== "directed"
  )
    return;
  if ((options.lockMode ?? "advisory_xact") === "advisory_xact") {
    await acquirePgCycleDomainLock(client, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      policyEpoch: scope.policyEpoch,
      cycleDomain: candidate.relationType,
    });
  }
  const witness = await findPgRelationCycleWitness(client, scope, candidate, []);
  if (witness) throw new PgRelationCycleError(witness);
}

export interface PgRelationEdgeAdmissionInput {
  readonly relationId: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relationType: RelationCycleEdge["relationType"];
  readonly direction: RelationCycleEdge["direction"];
  readonly state: RelationCycleEdge["state"];
  readonly workspaceRevision: number;
  readonly occurredAt: string;
  readonly value?: Readonly<Record<string, unknown>>;
}

/**
 * Atomically acquire the sharded cycle-domain lock, verify acyclicity via `WITH RECURSIVE`, and
 * persist the edge in `ha_relations` within the caller's transaction.
 */
export async function admitPgRelationEdge(
  client: PoolClient,
  scope: PgProjectionScope,
  edge: PgRelationEdgeAdmissionInput,
  options: {
    readonly lockMode?: PgCycleAdmissionLockMode;
    readonly beforeCheck?: () => Promise<void>;
    readonly afterCheckBeforeInsert?: () => Promise<void>;
  } = {},
): Promise<void> {
  const candidate: RelationCycleEdge = {
    relationId: edge.relationId,
    sourceRef: edge.sourceRef,
    targetRef: edge.targetRef,
    relationType: edge.relationType,
    direction: edge.direction,
    state: edge.state,
  };
  if (
    isAcyclicRelationType(candidate.relationType) &&
    candidate.state === "active" &&
    candidate.direction === "directed"
  ) {
    if ((options.lockMode ?? "advisory_xact") === "advisory_xact") {
      await acquirePgCycleDomainLock(client, {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        policyEpoch: scope.policyEpoch,
        cycleDomain: candidate.relationType,
      });
    }
    await options.beforeCheck?.();
    const witness = await findPgRelationCycleWitness(client, scope, candidate, []);
    if (witness) throw new PgRelationCycleError(witness);
    await options.afterCheckBeforeInsert?.();
  }
  const value = edge.value ?? {
    relationId: edge.relationId,
    source: edge.sourceRef,
    target: edge.targetRef,
    type: edge.relationType,
    direction: edge.direction,
    state: edge.state,
    strength: "strong",
    origin: "declared",
    rationale: "cycle admission test edge",
    targetObservedVersion: null,
    workspaceRevision: edge.workspaceRevision,
  };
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
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "relation_id"],
      updates: [
        { column: "readers", valueSql: "excluded.readers" },
        { column: "source_ref", valueSql: "excluded.source_ref" },
        { column: "target_ref", valueSql: "excluded.target_ref" },
        { column: "relation_type", valueSql: "excluded.relation_type" },
        { column: "relation_state", valueSql: "excluded.relation_state" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
        { column: "value", valueSql: "excluded.value" },
        { column: "updated_at", valueSql: "excluded.updated_at" },
      ],
      whereSql: "ha_relations.workspace_revision < excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...(scope.readers ?? [])],
      edge.relationId,
      edge.sourceRef,
      edge.targetRef,
      edge.relationType,
      edge.state,
      edge.workspaceRevision,
      JSON.stringify(value),
      edge.occurredAt,
    ],
  );
}
