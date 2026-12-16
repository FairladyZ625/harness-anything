import { requireSameProjectionCut } from "./projection-cut.ts";
import type { CanonicalEventStore, TaskProjectionQueries, TaskProjectionRead } from "@harness-anything/kernel";

export function readCanonicalRuntimeResult(store: Pick<CanonicalEventStore, "readContentBlob">, ref: string): string {
  const match = /^artifact:runtime-result\/sha256\/([a-f0-9]{64})$/u.exec(ref);
  if (!match)
    throw Object.assign(new Error(`Invalid runtime result reference ${ref}.`), { code: "replica_unavailable" });
  const bytes = store.readContentBlob(match[1]!);
  if (!bytes)
    throw Object.assign(new Error(`Runtime result ${ref} is unavailable at this cut.`), {
      code: "replica_unavailable",
    });
  return decodeRuntimeResult(bytes);
}

export function runtimeResultSha256(ref: string): string | null {
  return /^artifact:runtime-result\/sha256\/([a-f0-9]{64})$/u.exec(ref)?.[1] ?? null;
}

function decodeRuntimeResult(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Object.assign(new Error("Runtime result is not UTF-8 text."), { code: "replica_unavailable" });
  }
}

/** A continuation needs the archived summary, never the terminal result or per-dispatch outcomes. */
export function readLatestRuntimeArchive(
  projection: TaskProjectionQueries,
  taskId: string,
  executionIds: readonly string[],
  excludeDispatchId: string | null,
  taskRead?: TaskProjectionRead,
) {
  if (executionIds.length === 0) return null;
  const task = taskRead ?? projection.read(taskId, false, false);
  if (task.packagePath === null) return null;
  // Only dispatch events are needed. Preserve the former execution order for equal
  // timestamps, then the stable revision order within an execution.
  const order = new Map([...new Set(executionIds)].map((id, index) => [id, index]));
  const rows = projection
    .readRuntimeDispatchesByTaskIds([taskId])
    .filter(
      ({ payload }) =>
        payload.dispatchId !== excludeDispatchId && payload.executionId != null && order.has(payload.executionId),
    )
    .sort(
      (left, right) =>
        left.occurredAt.localeCompare(right.occurredAt) ||
        order.get(left.payload.executionId!)! - order.get(right.payload.executionId!)!,
    )
    .reverse();
  // Usually only the newest archive is needed. Batch older candidates if a dispatch
  // has no archive yet, bounding the number of bodies held at once even on long histories.
  for (let start = 0; start < rows.length; ) {
    const size = start === 0 || !projection.readDocumentBatch ? 1 : 16;
    const paths = rows
      .slice(start, start + size)
      .map(({ payload }) => `${task.packagePath}/artifacts/dispatches/${payload.dispatchId}.json`);
    const reads = size === 1 ? [projection.readDocument(paths[0]!)] : projection.readDocumentBatch!(paths);
    requireSameProjectionCut("Runtime continuation", [task, ...reads]);
    for (const [i, { document }] of reads.entries()) {
      if (document === null) continue;
      const archive = JSON.parse(document.body) as Record<string, unknown> | null;
      if (archive?.schema === "runtime-dispatch/v1")
        return { dispatchId: rows[start + i]!.payload.dispatchId, archive };
    }
    start += size;
  }
  return null;
}
