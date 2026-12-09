import type { DatabaseSync } from "node:sqlite";
import { isAcyclicRelationType } from "@harness-anything/kernel/internal/domain/relation-type-registry.ts";
import type {
  RelationCycleEdge,
  RelationCycleWitness,
} from "@harness-anything/kernel/internal/domain/relation-cycle.ts";
import { queryRows } from "./rebuildable-task-projection-sql.ts";

const UNIT_SEPARATOR = "\u001f";

/**
 * Single-query SQLite `WITH RECURSIVE` reachability check for acyclic relation admission.
 * Traverses active directed edges from `candidate.targetRef` looking for `candidate.sourceRef`
 * using the `(relation_type, source_ref, state)` indexes on `relation_edge` and `task_relation`.
 * Simple-path tracking guarantees termination even on pre-existing legacy cycles.
 */
export function findSqliteRelationCycleWitness(
  db: DatabaseSync,
  candidate: RelationCycleEdge,
): RelationCycleWitness | null {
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
  const rows = queryRows<{ readonly path_nodes: string; readonly path_ids: string }>(
    db,
    `WITH RECURSIVE active_edges(relation_id, source_ref, target_ref) AS (
       SELECT relation_id, source_ref, target_ref
       FROM relation_edge
       WHERE relation_type = ?1
         AND state = 'active'
         AND json_extract(row_json, '$.direction') = 'directed'
         AND relation_id <> ?2
       UNION ALL
       SELECT tr.relation_id, tr.source_ref, tr.target_ref
       FROM task_relation tr
       WHERE tr.relation_type = ?1
         AND tr.state = 'active'
         AND tr.direction = 'directed'
         AND tr.relation_id <> ?2
         AND NOT EXISTS (SELECT 1 FROM relation_edge re WHERE re.relation_id = tr.relation_id)
     ),
     reach(node_ref, path_nodes, path_ids, visited, depth) AS (
       SELECT
         e.target_ref,
         ?3 || char(31) || e.source_ref || char(31) || e.target_ref,
         ?2 || char(31) || e.relation_id,
         char(31) || ?3 || char(31) || e.source_ref || char(31) || e.target_ref || char(31),
         1
       FROM active_edges e
       WHERE e.source_ref = ?4
       UNION ALL
       SELECT
         e.target_ref,
         reach.path_nodes || char(31) || e.target_ref,
         reach.path_ids || char(31) || e.relation_id,
         reach.visited || e.target_ref || char(31),
         reach.depth + 1
       FROM reach
       JOIN active_edges e ON e.source_ref = reach.node_ref
       WHERE reach.node_ref <> ?3
         AND (e.target_ref = ?3 OR instr(reach.visited, char(31) || e.target_ref || char(31)) = 0)
     )
     SELECT path_nodes, path_ids
     FROM reach
     WHERE node_ref = ?3
     ORDER BY depth ASC, path_ids ASC
     LIMIT 1`,
    candidate.relationType,
    candidate.relationId,
    candidate.sourceRef,
    candidate.targetRef,
  );
  const hit = rows[0];
  if (!hit) return null;
  return {
    relationType: candidate.relationType,
    nodeRefs: hit.path_nodes.split(UNIT_SEPARATOR),
    relationIds: hit.path_ids.split(UNIT_SEPARATOR),
  };
}
