import {
  deriveTaskReadSet,
  taskReadSetRelationCandidates,
  parseEntityRef,
  type TaskProjection,
  type TaskReadSet,
  type TaskReadSetCounterpart,
} from "@harness-anything/kernel";
import { readTaskEscalations } from "./queries/task-escalation-context.ts";
import { requireSameProjectionCut } from "./queries/projection-cut.ts";
import { assignmentFromRelation } from "./queries/task-assignment-read.ts";
import { readTaskAncestry } from "./task-ancestry-read.ts";

/** The read side this assembler needs; it writes nothing and takes no lease. */
export type TaskReadSetProjection = Pick<
  TaskProjection,
  | "readRelationQuery"
  | "readEntityVersionWitness"
  | "readEntityVersionWitnessBatch"
  | "readTaskAncestorIndex"
  | "readDocumentMetadataBatch"
  | "readDocumentBatch"
  | "readEventWitnessBatch"
  | "readTaskIndex"
  | "readDocumentMetadata"
  | "readDocuments"
  | "readDocument"
  | "readEventWitness"
>;

/**
 * Assemble one task's read set from the parent chain and canonical relation projection at one cut.
 * This layer gathers indexed parents, plan metadata, active edges, and counterpart witnesses,
 * and hands those inputs to the kernel. Every judgment (inclusion, ordering, `required`, `authority`, `blocked`)
 * stays in `deriveTaskReadSet`, and nothing here is written back to the task package.
 */
export function readTaskReadSet(
  projection: TaskReadSetProjection,
  taskId: string,
  ancestry = readTaskAncestry(projection, taskId),
): TaskReadSet & { readonly escalations: ReturnType<typeof readTaskEscalations> } {
  const { readSet } = readTaskReadBasis(projection, taskId, ancestry);
  return { ...readSet, escalations: readTaskEscalations(projection, taskId, ancestry.packagePath) };
}

/** The active entity query already includes incoming derives and outgoing assignment edges
 * in relation-id order. Only the kernel's explicit candidates need counterpart witnesses. */
export function readTaskReadBasis(
  projection: TaskReadSetProjection,
  taskId: string,
  ancestry = readTaskAncestry(projection, taskId, true),
) {
  const taskRef = `task/${taskId}`,
    relations = projection.readRelationQuery({ entity: taskRef, state: "active" }),
    edges = taskReadSetRelationCandidates(relations.rows),
    refs = [...new Set(edges.map((row) => (row.sourceRef === taskRef ? row.targetRef : row.sourceRef)))].filter(
      (ref) => ref !== taskRef,
    ),
    parsed = refs.map(parseEntityRef),
    taskIds = parsed.flatMap((ref) => (ref?.kind === "task" ? [ref.id] : [])),
    tasks = taskIds.length ? projection.readTaskIndex({ taskIds }) : null,
    packages = new Map(tasks?.rows.map((row) => [row.taskId, row.packagePath])),
    counterparts = new Map<string, TaskReadSetCounterpart>();
  requireSameProjectionCut("Task read set", [relations, ...ancestry.reads, ...(tasks ? [tasks] : [])]);
  const witnesses = refs.length
    ? (projection.readEntityVersionWitnessBatch?.(refs) ?? refs.map((ref) => projection.readEntityVersionWitness(ref)))
    : [];
  for (const [index, entityRef] of refs.entries()) {
    const entity = parsed[index];
    counterparts.set(entityRef, {
      witness: witnesses[index]!,
      ...(entity?.kind === "task" ? { packagePath: packages.get(entity.id) ?? null } : {}),
    });
  }
  const input = {
    taskRef,
    edges,
    ancestors: ancestry.ancestors,
    counterparts,
    projectionCut: {
      status: relations.status,
      watermark: relations.watermark,
      sourceRevision: relations.sourceRevision,
    },
  };
  const initial = deriveTaskReadSet(input);
  const required = new Map<string, string>();
  for (const entry of initial.entries) {
    if (!entry.required || entry.whyIncluded.source !== "task-relation" || entry.locator === null) continue;
    required.set(
      entry.entityRef,
      parseEntityRef(entry.entityRef)?.kind === "task" ? `${entry.locator}/task_plan.md` : entry.locator,
    );
  }
  const paths = [...new Set(required.values())],
    documents = paths.length
      ? (projection.readDocumentMetadataBatch?.(paths) ?? paths.map((path) => projection.readDocumentMetadata(path)))
      : [],
    available = new Set(documents.flatMap((read, i) => (read.document === null ? [] : [paths[i]!])));
  requireSameProjectionCut("Task read set", [relations, ...documents]);
  for (const [ref, path] of required) {
    counterparts.set(ref, { ...counterparts.get(ref)!, documentPath: path, documentAvailable: available.has(path) });
  }
  const assigned = relations.rows.find(
    (row) => row.sourceRef === taskRef && row.relationType === "assigned-to" && row.state === "active",
  );
  return {
    ancestry,
    readSet: required.size ? deriveTaskReadSet(input) : initial,
    assignment: assigned ? assignmentFromRelation(assigned) : null,
    derives: relations.rows.filter((row) => row.targetRef === taskRef && row.relationType === "derives"),
  };
}
