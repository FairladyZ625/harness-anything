import { isNativeExecution, type TaskIndexProjectionRow, type TaskProjectionQueries } from "@harness-anything/kernel";
import { replayTaskStatuses } from "@harness-anything/kernel/internal/domain/task.ts";
import { extractDeclaredWritePaths, isHotspotManifestPath } from "./file-trace-read.ts";
import { requireSameProjectionCut, type ProjectionCut } from "./projection-cut.ts";

export const MAX_OVERLAP_CANDIDATE_TASKS = 64;
export const MAX_COMMITTED_BUNDLE_PATHS = 256;
const MAX_RECEIPT_OVERLAP_CANDIDATE_TASKS = 12;
const openWriteStates = replayTaskStatuses.filter(
  (state) => state === "active" || state === "submitted" || state === "in_review",
);
const recentPlanPaths: { readonly digest: string; readonly paths: readonly string[] }[] = [];

type RelatedTaskProjection = Pick<
  TaskProjectionQueries,
  "readTaskIndex" | "readTaskRelationsBySources" | "readTaskRelationsByTargets"
>;
type TaskOverlapSnapshot = ReturnType<TaskProjectionQueries["list"]>["rows"][number]["snapshot"];

export type TaskOverlapProjection = RelatedTaskProjection &
  Pick<TaskProjectionQueries, "list"> &
  Pick<TaskProjectionQueries, "readDocument"> &
  Partial<Pick<TaskProjectionQueries, "readDocumentBatch">>;

export interface CrossTaskSurfaceOverlap {
  readonly taskId: string;
  readonly title: string;
  readonly status: TaskIndexProjectionRow["status"];
  readonly paths: readonly string[];
  readonly confidence: "high" | "medium" | "low";
}

export interface CrossTaskSurfaceOverlapRead {
  readonly overlaps: readonly CrossTaskSurfaceOverlap[];
  readonly truncated: boolean;
}

type TaskIdentity = Pick<TaskIndexProjectionRow, "taskId" | "parentTaskId">;

/** One shared lookahead budget over the scalar status index. Status order breaks ties between pages. */
function readCandidates(
  projection: RelatedTaskProjection,
  statuses: readonly TaskIndexProjectionRow["status"][],
  plannedAfter?: string,
  candidateLimit = MAX_OVERLAP_CANDIDATE_TASKS,
) {
  const rows: TaskIndexProjectionRow[] = [];
  const reads: ProjectionCut[] = [];
  for (const status of statuses) {
    if (rows.length > candidateLimit) break;
    const read = projection.readTaskIndex({
      status,
      activePackagesOnly: true,
      limit: candidateLimit + 1 - rows.length,
      ...(status === "planned" && plannedAfter !== undefined ? { updatedAfter: plannedAfter } : {}),
    });
    reads.push(read);
    rows.push(...read.rows);
  }
  return {
    candidates: rows.slice(0, candidateLimit),
    truncated: rows.length > candidateLimit,
    reads,
  };
}

/** Active writes and submitted cuts are advisory matches. Only canonical plan heads are batched. */
export function findCrossTaskSurfaceOverlaps(input: {
  readonly projection: TaskOverlapProjection;
  readonly taskId: string;
  readonly planMarkdown?: string;
}): CrossTaskSurfaceOverlapRead {
  const { projection, taskId } = input;
  const selfRead = projection.readTaskIndex({ taskIds: [taskId], activePackagesOnly: true });
  const self = selfRead.rows.find((row) => row.taskId === taskId);
  if (self === undefined || self.taskClass === "work") return { overlaps: [], truncated: false };

  const { candidates, truncated, reads } = readCandidates(projection, [...openWriteStates, "blocked"]);
  reads.unshift(selfRead);
  const peers = candidates.filter((row) => row.taskId !== taskId && row.taskClass !== "work");
  const snapshotIds = peers
    .filter((row) => row.status === "blocked" || row.status === "submitted" || row.status === "in_review")
    .map((row) => row.taskId);
  const blockedIds = new Set(peers.filter((row) => row.status === "blocked").map((row) => row.taskId));
  const snapshots = new Map<string, TaskOverlapSnapshot>();
  const blockedWithExecution = new Set<string>();
  if (snapshotIds.length > 0) {
    const read = projection.list({ taskIds: snapshotIds, decisionRelationsOnly: true, limit: snapshotIds.length });
    reads.push(read);
    for (const { taskId: id, snapshot } of read.rows) {
      snapshots.set(id, snapshot);
      if (
        blockedIds.has(id) &&
        snapshot.executions.some(
          (execution) =>
            isNativeExecution(execution) &&
            execution.iteration === snapshot.task?.iteration &&
            (execution.state === "active" || execution.state === "submitted"),
        )
      )
        blockedWithExecution.add(id);
    }
  }
  const eligible = peers.filter((row) => row.status !== "blocked" || blockedWithExecution.has(row.taskId));
  const unrelated = unrelatedCandidates(projection, self, eligible, reads);
  const plans = readSurfacePlans(
    projection,
    input.planMarkdown === undefined ? [self, ...unrelated] : unrelated,
    reads,
  );
  requireSameProjectionCut("task surface overlap", reads);

  const ownPaths =
    input.planMarkdown === undefined ? (plans.get(taskId) ?? []) : extractDeclaredWritePaths(input.planMarkdown);
  const overlaps = unrelated.flatMap((row) => {
    const committedPaths = committedBundlePaths(row, snapshots.get(row.taskId));
    const match = matchSurfacePaths(ownPaths, [...(plans.get(row.taskId) ?? []), ...committedPaths.paths]);
    return match === null ? [] : [{ taskId: row.taskId, title: row.title, status: row.status, ...match }];
  });
  return {
    overlaps: overlaps.sort((a, b) => confidenceRank[b.confidence] - confidenceRank[a.confidence]),
    truncated: truncated || unrelated.some((row) => committedBundlePaths(row, snapshots.get(row.taskId)).truncated),
  };
}

function committedBundlePaths(
  task: TaskIndexProjectionRow,
  snapshot: TaskOverlapSnapshot | undefined,
): { readonly paths: readonly string[]; readonly truncated: boolean } {
  if (task.status !== "submitted" && task.status !== "in_review") return { paths: [], truncated: false };
  const execution = snapshot?.executions.find(
    (entry) =>
      isNativeExecution(entry) &&
      entry.state === "submitted" &&
      entry.iteration === snapshot.task?.iteration,
  );
  const paths = execution?.submission?.changedFiles ?? [];
  return { paths: paths.slice(0, MAX_COMMITTED_BUNDLE_PATHS), truncated: paths.length > MAX_COMMITTED_BUNDLE_PATHS };
}

/** Both create receipts and write-surface overlap exclude dependency edges and the same task lineage. */
export function unrelatedCandidates(
  projection: RelatedTaskProjection,
  subject: TaskIdentity,
  candidates: readonly TaskIndexProjectionRow[],
  reads: ProjectionCut[],
): TaskIndexProjectionRow[] {
  if (candidates.length === 0) return [];
  const ref = "task/" + subject.taskId;
  const outgoing = projection.readTaskRelationsBySources([ref], "depends-on");
  const incoming = projection.readTaskRelationsByTargets([ref], "depends-on");
  reads.push(outgoing, incoming);
  const dependencies = new Set<string>();
  for (const edge of outgoing.rows) if (edge.state === "active") dependencies.add(edge.targetRef);
  for (const edge of incoming.rows) if (edge.state === "active") dependencies.add(edge.sourceRef);
  const peers = candidates.filter((row) => row.taskId !== subject.taskId && !dependencies.has("task/" + row.taskId));
  const parents = readParents(projection, [subject, ...peers], reads);
  const ancestors = ancestorsOf(subject.taskId, parents);
  return peers.filter((row) => !ancestors.has(row.taskId) && !ancestorsOf(row.taskId, parents).has(subject.taskId));
}

/** Each round seeks only previously unseen parent IDs. No subtree or relation closure is hydrated. */
function readParents(projection: RelatedTaskProjection, tasks: readonly TaskIdentity[], reads: ProjectionCut[]) {
  const parents = new Map(tasks.map((row) => [row.taskId, row.parentTaskId]));
  let frontier = tasks;
  while (frontier.length > 0) {
    const missing = [
      ...new Set(frontier.flatMap(({ parentTaskId }) => (parentTaskId === null ? [] : [parentTaskId]))),
    ].filter((id) => !parents.has(id));
    if (missing.length === 0) break;
    for (const id of missing) parents.set(id, null);
    const read = projection.readTaskIndex({ taskIds: missing });
    reads.push(read);
    frontier = read.rows;
    for (const row of frontier) parents.set(row.taskId, row.parentTaskId);
  }
  return parents;
}

function ancestorsOf(id: string, parents: ReadonlyMap<string, string | null>): ReadonlySet<string> {
  const visited = new Set([id]);
  let parent = parents.get(id);
  while (parent != null && !visited.has(parent)) {
    visited.add(parent);
    parent = parents.get(parent);
  }
  return visited;
}

function readSurfacePlans(
  projection: TaskOverlapProjection,
  tasks: readonly TaskIndexProjectionRow[],
  reads: ProjectionCut[],
) {
  const requested = tasks.flatMap((row) =>
    row.packagePath === null ? [] : [{ taskId: row.taskId, path: row.packagePath + "/task_plan.md" }],
  );
  if (requested.length === 0) return new Map<string, readonly string[]>();
  const batch =
    projection.readDocumentBatch?.(requested.map(({ path }) => path)) ??
    requested.map(({ path }) => projection.readDocument(path));
  reads.push(...batch);
  const plans = new Map<string, readonly string[]>();
  for (const [index, { taskId }] of requested.entries()) {
    const document = batch[index]!.document;
    if (document === null) continue;
    const digest = document.blobSha256;
    const cacheIndex = recentPlanPaths.findIndex((entry) => entry.digest === digest);
    const entry =
      cacheIndex < 0
        ? { digest, paths: extractDeclaredWritePaths(document.body) }
        : recentPlanPaths.splice(cacheIndex, 1)[0]!;
    recentPlanPaths.unshift(entry);
    // Keep four candidate pages of parsed paths. The batch still observes each canonical digest.
    if (recentPlanPaths.length > MAX_OVERLAP_CANDIDATE_TASKS * 4) recentPlanPaths.pop();
    plans.set(taskId, entry.paths);
  }
  return plans;
}

const confidenceRank = { low: 1, medium: 2, high: 3 } as const;

function matchSurfacePaths(
  left: readonly string[],
  right: readonly string[],
): Pick<CrossTaskSurfaceOverlap, "paths" | "confidence"> | null {
  const paths = new Set<string>();
  let confidence: CrossTaskSurfaceOverlap["confidence"] | undefined;
  for (const own of left) {
    for (const other of right) {
      const match = pathMatch(own, other);
      if (match === undefined) continue;
      paths.add(match.path);
      if (confidence === undefined || confidenceRank[match.confidence] > confidenceRank[confidence])
        confidence = match.confidence;
    }
  }
  return confidence === undefined ? null : { paths: [...paths], confidence };
}

function pathMatch(own: string, other: string) {
  if (own.endsWith("/") && other.startsWith(own)) return { path: other, confidence: "medium" } as const;
  if (other.endsWith("/") && own.startsWith(other)) return { path: own, confidence: "medium" } as const;
  if (own === other) return { path: own, confidence: isHotspotManifestPath(own) ? "low" : "high" } as const;
  return undefined;
}

export function readReceiptOverlapCandidates(projection: RelatedTaskProjection, plannedAfter: string) {
  // Receipts only render three advisory matches, so keep their index and document reads smaller
  // than the public cross-task query's 64-item budget.
  return readCandidates(projection, [...openWriteStates, "planned"], plannedAfter, MAX_RECEIPT_OVERLAP_CANDIDATE_TASKS);
}
