import type { TaskProjection } from "@harness-anything/kernel";

/** Walk only the parent chain. A bulk index returns an unordered set, so missing parents
 * and cycles are still diagnosed by the same traversal as individual index probes. */
export function readTaskAncestry(
  projection: Pick<
    TaskProjection,
    | "readTaskIndex"
    | "readTaskAncestorIndex"
    | "readDocumentMetadata"
    | "readDocumentMetadataBatch"
    | "readDocumentBatch"
  >,
  taskId: string,
  includePlans = false,
) {
  type Index = ReturnType<TaskProjection["readTaskIndex"]>;
  const rows: Index["rows"][number][] = [],
    batch = projection.readTaskAncestorIndex?.(taskId),
    index = batch && new Map(batch.rows.map((row) => [row.taskId, row])),
    reads: Index[] = batch ? [batch] : [],
    visited = new Set<string>();
  let currentId: string | null = taskId;
  while (currentId !== null) {
    if (visited.has(currentId)) throw new Error(`Task ancestry contains a cycle at ${currentId}.`);
    visited.add(currentId);
    let row: Index["rows"][number] | undefined;
    if (index) row = index.get(currentId);
    else {
      const read = projection.readTaskIndex({ taskIds: [currentId] });
      reads.push(read);
      row = read.rows.find((entry) => entry.taskId === currentId);
    }
    if (row === undefined) {
      if (currentId !== taskId) throw new Error(`Required ancestor ${currentId} is missing from the projection.`);
      break;
    }
    if (currentId !== taskId) rows.push(row);
    currentId = row.parentTaskId;
  }
  const packagePath = reads[0]?.rows.find((row) => row.taskId === taskId)?.packagePath ?? null,
    paths = rows.flatMap((row) => (row.packagePath === null ? [] : [`${row.packagePath}/task_plan.md`]));
  // Dispatch requires active bodies. Their revisions also witness availability. A standalone
  // read set needs only metadata, including plans that have moved to document history.
  if (includePlans && projection.readDocumentBatch && packagePath !== null) paths.push(`${packagePath}/task_plan.md`);
  const bodies = includePlans && paths.length ? projection.readDocumentBatch?.(paths) : undefined,
    planReads =
      bodies ??
      (paths.length ? projection.readDocumentMetadataBatch?.(paths) : []) ??
      paths.map((path) => projection.readDocumentMetadata(path)),
    plans = new Map(paths.map((path, i) => [path, planReads[i]!.document])),
    ancestors = rows.map((row) => {
      const plan = row.packagePath === null ? null : plans.get(`${row.packagePath}/task_plan.md`);
      return { ...row, contentVersion: plan?.workspaceRevision ?? null, documentAvailable: plan != null };
    });
  return {
    packagePath,
    rows,
    ancestors,
    reads: [...reads, ...planReads],
    bodies: bodies && new Map(paths.map((path, i) => [path, bodies[i]!])),
  };
}
