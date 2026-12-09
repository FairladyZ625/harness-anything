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
/** Parsed plan paths per projection instance; one repository's reads never see another's entries. */
const MAX_CACHED_PLAN_DIGESTS = MAX_OVERLAP_CANDIDATE_TASKS * 4;
const planPathCaches = new WeakMap<object, Map<string, readonly string[]>>();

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

export interface ConcurrentTaskSurfaceOverlap {
  readonly taskId: string;
  readonly title: string;
  readonly status: ConcurrentTaskStatus;
  readonly targetTaskId: string;
  readonly targetTitle: string;
  readonly paths: readonly string[];
  readonly confidence: "high" | "medium" | "low";
}

export interface ConcurrentTaskSurfaceOverlapRead {
  readonly overlaps: readonly ConcurrentTaskSurfaceOverlap[];
  readonly truncated: boolean;
  readonly reads: readonly ProjectionCut[];
}

export type ConcurrentTaskSurfaceOverlapCandidate = Pick<
  TaskIndexProjectionRow,
  "taskId" | "title" | "taskClass" | "parentTaskId" | "packagePath"
> & {
  readonly status: ConcurrentTaskStatus;
  readonly snapshot?: TaskOverlapSnapshot;
};

type TaskIdentity = Pick<TaskIndexProjectionRow, "taskId" | "parentTaskId">;
type ConcurrentTaskStatus = Extract<TaskIndexProjectionRow["status"], "active" | "submitted" | "in_review">;

function isConcurrentTask(
  row: TaskIndexProjectionRow,
): row is TaskIndexProjectionRow & { readonly status: ConcurrentTaskStatus } {
  return row.status === "active" || row.status === "submitted" || row.status === "in_review";
}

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

/** One bounded candidate read, shared relation/plan reads, and symmetric alerts for active tasks. */
export function findConcurrentTaskSurfaceOverlaps(
  projection: TaskOverlapProjection,
  input?: {
    readonly candidates: readonly ConcurrentTaskSurfaceOverlapCandidate[];
    readonly truncated: boolean;
    readonly reads: readonly ProjectionCut[];
  },
): ConcurrentTaskSurfaceOverlapRead {
  const candidateRead: {
    readonly candidates: readonly ConcurrentTaskSurfaceOverlapCandidate[];
    readonly truncated: boolean;
    readonly reads: ProjectionCut[];
  } =
    input === undefined
      ? (() => {
          const read = readCandidates(projection, ["active", "submitted", "in_review"]);
          return { ...read, candidates: read.candidates.filter(isConcurrentTask) };
        })()
      : {
          candidates: input.candidates.slice(0, MAX_OVERLAP_CANDIDATE_TASKS),
          truncated: input.truncated || input.candidates.length > MAX_OVERLAP_CANDIDATE_TASKS,
          reads: [],
        };
  const { candidates, truncated, reads } = candidateRead;
  const tasks = candidates.filter((row) => row.taskClass !== "work");
  if (tasks.length < 2) return { overlaps: [], truncated, reads };

  const snapshotIds = tasks
    .filter(({ status }) => status === "submitted" || status === "in_review")
    .map(({ taskId }) => taskId);
  const snapshots = new Map<string, TaskOverlapSnapshot>();
  for (const { taskId, snapshot } of tasks) if (snapshot !== undefined) snapshots.set(taskId, snapshot);
  const missingSnapshotIds = snapshotIds.filter((taskId) => !snapshots.has(taskId));
  if (missingSnapshotIds.length > 0) {
    const snapshotRead = projection.list({
      taskIds: missingSnapshotIds,
      decisionRelationsOnly: true,
      limit: missingSnapshotIds.length,
    });
    reads.push(snapshotRead);
    for (const { taskId, snapshot } of snapshotRead.rows) snapshots.set(taskId, snapshot);
  }
  const refs = tasks.map(({ taskId }) => `task/${taskId}`);
  const outgoing = projection.readTaskRelationsBySources(refs, "depends-on");
  const incoming = projection.readTaskRelationsByTargets(refs, "depends-on");
  reads.push(outgoing, incoming);
  const parents = readParents(projection, tasks, reads);
  const dependencies = new Set<string>();
  for (const read of [outgoing, incoming])
    for (const edge of read.rows) if (edge.state === "active") dependencies.add(`${edge.sourceRef}\0${edge.targetRef}`);

  const plans = readSurfacePlans(projection, tasks, reads);
  const overlaps: ConcurrentTaskSurfaceOverlap[] = [];
  const summaryPathLimit = MAX_OVERLAP_CANDIDATE_TASKS / 8;
  let pairCount = 0;
  let overlapTruncated = false;
  for (let leftIndex = 0; leftIndex < tasks.length; leftIndex += 1) {
    const left = tasks[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < tasks.length; rightIndex += 1) {
      const right = tasks[rightIndex]!;
      const leftRef = `task/${left.taskId}`;
      const rightRef = `task/${right.taskId}`;
      if (
        dependencies.has(`${leftRef}\0${rightRef}`) ||
        dependencies.has(`${rightRef}\0${leftRef}`) ||
        ancestorsOf(left.taskId, parents).has(right.taskId) ||
        ancestorsOf(right.taskId, parents).has(left.taskId)
      )
        continue;
      const leftBundle = committedBundlePaths(left, snapshots.get(left.taskId));
      const rightBundle = committedBundlePaths(right, snapshots.get(right.taskId));
      overlapTruncated ||= leftBundle.truncated || rightBundle.truncated;
      const leftPaths = [...(plans.get(left.taskId) ?? []), ...leftBundle.paths];
      const rightPaths = [...(plans.get(right.taskId) ?? []), ...rightBundle.paths];
      const match = matchSurfacePaths(leftPaths, rightPaths);
      if (match === null) continue;
      const pathsTruncated = match.paths.length > summaryPathLimit;
      const boundedMatch = { ...match, paths: match.paths.slice(0, summaryPathLimit) };
      overlapTruncated ||= pathsTruncated;
      if (pairCount >= 32) {
        overlapTruncated = true;
        continue;
      }
      pairCount += 1;
      overlaps.push(
        {
          taskId: left.taskId,
          title: left.title,
          status: left.status,
          targetTaskId: right.taskId,
          targetTitle: right.title,
          ...boundedMatch,
        },
        {
          taskId: right.taskId,
          title: right.title,
          status: right.status,
          targetTaskId: left.taskId,
          targetTitle: left.title,
          ...boundedMatch,
        },
      );
    }
  }
  requireSameProjectionCut("concurrent task surface overlap", [...(input?.reads ?? []), ...reads]);
  return { overlaps, truncated: truncated || overlapTruncated, reads };
}

function committedBundlePaths(
  task: Pick<TaskIndexProjectionRow, "status">,
  snapshot: TaskOverlapSnapshot | undefined,
): { readonly paths: readonly string[]; readonly truncated: boolean } {
  if (task.status !== "submitted" && task.status !== "in_review") return { paths: [], truncated: false };
  const execution = snapshot?.executions.find(
    (entry) => isNativeExecution(entry) && entry.state === "submitted" && entry.iteration === snapshot.task?.iteration,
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
  tasks: readonly Pick<TaskIndexProjectionRow, "taskId" | "packagePath">[],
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
  let cache = planPathCaches.get(projection);
  if (cache === undefined) {
    cache = new Map();
    planPathCaches.set(projection, cache);
  }
  for (const [index, { taskId }] of requested.entries()) {
    const document = batch[index]!.document;
    if (document === null) continue;
    const digest = document.blobSha256;
    const paths = cache.get(digest) ?? extractDeclaredWritePaths(document.body);
    // Map insertion order is the recency order: re-inserting moves the digest to the newest end.
    cache.delete(digest);
    cache.set(digest, paths);
    if (cache.size > MAX_CACHED_PLAN_DIGESTS) cache.delete(cache.keys().next().value!);
    plans.set(taskId, paths);
  }
  return plans;
}

const confidenceRank = { low: 1, medium: 2, high: 3 } as const;

/** Every `/`-terminated prefix of a path, including the path itself when it names a directory. */
function directoryPrefixes(path: string): string[] {
  const prefixes: string[] = [];
  for (let index = path.indexOf("/"); index >= 0; index = path.indexOf("/", index + 1))
    prefixes.push(path.slice(0, index + 1));
  return prefixes;
}

/**
 * Directory entries (`a/b/`) cover every path below them; equal file paths match exactly. The right
 * side is indexed once by its directory prefixes, so each left path costs one probe per path segment
 * instead of one comparison per right path. Result order matches the left-major, right-minor scan.
 */
function matchSurfacePaths(
  left: readonly string[],
  right: readonly string[],
): Pick<CrossTaskSurfaceOverlap, "paths" | "confidence"> | null {
  if (left.length === 0 || right.length === 0) return null;
  const belowPrefix = new Map<string, number[]>(),
    directories = new Map<string, number[]>(),
    exact = new Map<string, number[]>(),
    push = (index: Map<string, number[]>, key: string, value: number) => {
      const values = index.get(key);
      if (values === undefined) index.set(key, [value]);
      else values.push(value);
    };
  for (const [index, other] of right.entries()) {
    for (const prefix of directoryPrefixes(other)) push(belowPrefix, prefix, index);
    if (other.endsWith("/")) push(directories, other, index);
    else push(exact, other, index);
  }
  const paths = new Set<string>();
  let confidence: CrossTaskSurfaceOverlap["confidence"] | undefined;
  for (const own of left) {
    const matches = new Map<number, { readonly path: string; readonly confidence: CrossTaskSurfaceOverlap["confidence"] }>();
    if (own.endsWith("/"))
      for (const index of belowPrefix.get(own) ?? []) matches.set(index, { path: right[index]!, confidence: "medium" });
    for (const prefix of directoryPrefixes(own))
      for (const index of directories.get(prefix) ?? [])
        if (!matches.has(index)) matches.set(index, { path: own, confidence: "medium" });
    if (!own.endsWith("/"))
      for (const index of exact.get(own) ?? [])
        matches.set(index, { path: own, confidence: isHotspotManifestPath(own) ? "low" : "high" });
    for (const index of [...matches.keys()].sort((a, b) => a - b)) {
      const match = matches.get(index)!;
      paths.add(match.path);
      if (confidence === undefined || confidenceRank[match.confidence] > confidenceRank[confidence])
        confidence = match.confidence;
    }
  }
  return confidence === undefined ? null : { paths: [...paths], confidence };
}

export function readReceiptOverlapCandidates(projection: RelatedTaskProjection, plannedAfter: string) {
  // Receipts only render three advisory matches, so keep their index and document reads smaller
  // than the public cross-task query's 64-item budget.
  return readCandidates(projection, [...openWriteStates, "planned"], plannedAfter, MAX_RECEIPT_OVERLAP_CANDIDATE_TASKS);
}
