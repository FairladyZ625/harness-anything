import type {
  DecisionProjectionRow,
  FactProjectionRow,
  TaskIndexProjectionRow,
  TaskProjectionQueries,
} from "@harness-anything/kernel";
import { requireSameProjectionCut, type ProjectionCut } from "./projection-cut.ts";
import { DEFAULT_REVIEW_MAX_DECISIONS, TRACE_SECTION_ROWS } from "./file-trace-budget.ts";
import {
  buildStandingPolicyIndex,
  matchStandingPolicyDiff,
  normalizeTraceTargetPath,
  standingPolicyTopicKeywords,
  traceModulePrefixes,
  type NormalizedTracePathResult,
  type StandingPolicyIndexRow,
  type StandingPolicyMatch,
} from "./standing-policy-index.ts";

export { normalizeTraceTargetPath, traceModulePrefixes } from "./standing-policy-index.ts";
export { DEFAULT_REVIEW_MAX_DECISIONS } from "./file-trace-budget.ts";

/**
 * Reverse code-path provenance (dec_9979850C7CE87C17271D78E4D1): from one or more repository paths
 * back to the Tasks whose merges touched them, the in-effect Decisions governing them (with their
 * rejected redlines) and the Facts anchored to them. Pure orchestration over two narrow ports: the
 * canonical projection (indexed lookups only, every read at one verified cut) and a host
 * `GitHistoryPort`. This module never spawns a process; the daemon host injects the port, and the
 * single-writer plane never sees it.
 */

/** dec_9979850C7CE87C17271D78E4D1 CH3: one batched history read covers at most this many paths. */
export const MAX_TRACED_FILES = 5;
/** dec_D8EECF29C93D0C300252060A10 CH4: review-time on-demand causal activation caps (no 5-file limit). */
export const DEFAULT_REVIEW_MAX_FACTS = 5;
export const DEFAULT_TRACE_COMMITS = 20;
export const MAX_TRACE_COMMITS = 200;
const CODE_PATH_EXTENSIONS =
  /\.(?:[cm]?[jt]sx?|jsonc?|pyi?|rb|php|rs|go|java|kts?|scala|groovy|swift|cs|fsx?|[ch]|cc|cpp|cxx|hh|hpp|hxx|m|mm|sql|sh|bash|ps1|bat|cmd|vue|svelte|astro|css|scss|sass|less|html?|mdx?|ya?ml|toml|xml|ini|cfg|conf|properties|proto|gradle|tf|zig|lua|exs?|erl|dart)$/iu;
const NON_CODE_PREFIXES = [
  "http://",
  "https://",
  "harness/",
  ".harness/",
  "tasks/",
  "decisions/",
  "facts/",
  "artifacts/",
];
const HOTSPOT_MANIFESTS = new Set([
  "agents.md",
  "cargo.lock",
  "cargo.toml",
  "go.mod",
  "go.sum",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "pom.xml",
  "pyproject.toml",
  "tsconfig.json",
  "yarn.lock",
]);
const CODE_PATH_TOKEN = /(?<![\p{L}\p{N}_./\\:@*-])[./\\\p{L}\p{N}_@*-]+(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?)?/gu;
const FORBIDDEN_CLAUSE =
  /禁区|禁改|不得|不允许|禁止|不要(?:改|动|写|编辑|触碰)|勿(?:改|动|写)|\b(?:forbidden|out of scope|do not (?:modify|edit|change|touch|write)|must not (?:modify|edit|change|touch|write))\b/iu;
const TASK_ID = /\btask_[0-9a-f]{26}\b/iu;

export type GitHistoryOutcome =
  | { readonly availability: "available"; readonly stdout: string }
  | {
      readonly availability: "unavailable";
      readonly reason: "git_worktree_unavailable" | "git_log_failed";
      readonly message: string;
    };

export interface TraceWorktreeCollision {
  readonly taskId: string;
  readonly tracePaths: readonly string[];
}

export interface TraceWorktreeCollisionScan {
  readonly collisions: readonly TraceWorktreeCollision[];
  readonly scannedWorktrees: number;
  readonly notScannedWorktrees: number;
  readonly truncated: boolean;
}

type PassiveCollision = TraceWorktreeCollision & Pick<TraceCollision, "matchReason">;

/** Host-implemented Git reads. Runtime-context reads supply the history capability alone. */
export interface GitHistoryPort {
  /** `git log -m --first-parent --name-only` over up to MAX_TRACED_FILES paths in one process. */
  readonly readPathHistory: (input: {
    readonly paths: readonly string[];
    readonly maxCommits: number;
  }) => GitHistoryOutcome;
  /** Commits on local `task_*` branches not yet reachable from HEAD that touch one path. */
  readonly readBranchCollisions?: (input: {
    readonly paths: readonly string[];
    readonly maxCommits: number;
  }) => GitHistoryOutcome;
  /** Bounded probes of other local managed worktrees, scoped to the supplied literal paths. */
  readonly readDirtyWorktreeCollisions?: (input: {
    readonly paths: readonly string[];
    readonly excludeTaskId?: string;
  }) => TraceWorktreeCollisionScan;
}

export type TraceProjection = Pick<
  TaskProjectionQueries,
  "readCut" | "readTaskIndex" | "readTaskRelationsByTargets" | "readDecisions" | "listDecisions" | "searchFacts"
>;

export type TracePathResult = NormalizedTracePathResult;

export interface TraceTouch {
  readonly commitSha: string;
  readonly shortSha: string;
  readonly prNumber: number | null;
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly taskStatus: string | null;
  readonly summary: string;
  readonly paths: readonly string[];
}

export interface TraceDecision {
  readonly decisionId: string;
  readonly title: string;
  readonly state: string;
  readonly summary: string;
  readonly viaTaskIds: readonly string[];
  readonly viaModulePrefix: string | null;
  readonly tracePaths: readonly string[];
  readonly chosen: readonly { readonly id: string; readonly summary: string }[];
  readonly rejected: readonly { readonly id: string; readonly summary: string; readonly whyNot: string }[];
}

export interface TraceFact {
  readonly factId: string;
  readonly ref: string;
  readonly domainType: string;
  readonly summary: string;
  readonly evidenceSource: string;
  readonly observedCommit: string | null;
  readonly recordedByTaskId: string | null;
  readonly matchReason: "evidence_source" | "observed_commit";
  readonly tracePaths: readonly string[];
}

export interface TraceCollision {
  readonly taskId: string;
  readonly title: string | null;
  readonly status: string | null;
  readonly branch: string;
  readonly commits: number;
  readonly matchReason: "branch_diff" | "worktree_dirty";
}

export type TraceGitAvailability =
  | { readonly availability: "available" }
  | Extract<GitHistoryOutcome, { readonly availability: "unavailable" }>;

export interface FileTraceReadResult {
  readonly schema: "file-trace-read/v1";
  readonly ok: true;
  readonly path: string;
  readonly projectionCut: ProjectionCut;
  readonly git: TraceGitAvailability;
  readonly touchHistory: readonly TraceTouch[];
  readonly decisions: readonly TraceDecision[];
  readonly standingPolicies: readonly StandingPolicyMatch[];
  readonly supersededPoliciesFiltered: boolean;
  readonly facts: readonly TraceFact[];
  readonly activeTasks: readonly TraceCollision[];
  readonly worktreeScan: Pick<TraceWorktreeCollisionScan, "scannedWorktrees" | "notScannedWorktrees" | "truncated">;
}

/** Up to `maxFiles` distinct repository code paths named in a task plan (backticked or bare). */
export function extractReferencedCodePaths(markdown: string, maxFiles = MAX_TRACED_FILES): readonly string[] {
  if (!markdown || maxFiles <= 0) return [];
  const selected = new Set<string>();
  for (const path of declaredPathTokens(markdown)) {
    if (!path.includes("/") || path.endsWith("/")) continue;
    selected.add(path);
    if (selected.size >= maxFiles) break;
  }
  return [...selected];
}

export function isHotspotManifestPath(repoPath: string): boolean {
  const basename = repoPath.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";
  return HOTSPOT_MANIFESTS.has(basename) || /^index\.[cm]?[jt]sx?$/u.test(basename);
}

export function extractDeclaredWritePaths(markdown: string, maxFiles = 20): readonly string[] {
  if (maxFiles <= 0) return [];
  const sections = declaredPathSections(markdown);
  const selected = sections.has("execution surface")
    ? ["execution surface", "implementation plan"]
    : ["brief", "context"];
  const paths = new Set<string>();
  const hotspots = new Set<string>();
  for (const section of selected) {
    for (const line of sections.get(section) ?? []) {
      for (const path of declaredPathTokens(line)) {
        (isHotspotManifestPath(path) ? hotspots : paths).add(path);
        if (paths.size >= maxFiles) return [...paths];
      }
    }
  }
  return [...paths, ...hotspots].slice(0, maxFiles);
}

function declaredPathSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let lines: string[] | undefined;
  let fence: string | undefined;
  let forbiddenHeadingDepth: number | undefined;
  let forbiddenListIndent: number | undefined;
  for (const line of markdown.split(/\r?\n/u)) {
    const marker = /^\s{0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
    if (marker !== undefined && fence === undefined) {
      fence = marker;
      continue;
    }
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && /^\s{0,3}[\x60~]+\s*$/u.test(line)) fence = undefined;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading !== null) {
      forbiddenListIndent = undefined;
      const depth = heading[1]!.length;
      if (forbiddenHeadingDepth !== undefined && depth <= forbiddenHeadingDepth) forbiddenHeadingDepth = undefined;
      if (depth === 2) {
        const name = heading[2]!.toLowerCase();
        lines = sections.get(name) ?? [];
        sections.set(name, lines);
      } else if (depth > 2 && FORBIDDEN_CLAUSE.test(heading[2]!)) {
        forbiddenHeadingDepth ??= depth;
      } else if (depth <= 2) lines = undefined;
      continue;
    }
    if (lines === undefined || forbiddenHeadingDepth !== undefined) continue;
    const indent = /^\s*/u.exec(line)![0].length;
    if (forbiddenListIndent !== undefined && (line.trim() === "" || indent > forbiddenListIndent)) continue;
    forbiddenListIndent = undefined;
    const prose = line.replace(/\x60[^\x60]*\x60/gu, (code) => " ".repeat(code.length));
    const separators = [...prose.matchAll(/[;；。]|\bbut\b|但(?:是)?/giu)];
    let start = 0;
    for (const { index, 0: separator } of separators) {
      if (!FORBIDDEN_CLAUSE.test(prose.slice(start, index))) lines.push(line.slice(start, index));
      start = index + separator.length;
    }
    if (!FORBIDDEN_CLAUSE.test(prose.slice(start))) lines.push(line.slice(start));
    else if (/^\s*(?:[-+*]|\d+[.)])\s+/u.test(line)) forbiddenListIndent = indent;
  }
  return sections;
}

function declaredPathTokens(markdown: string): readonly string[] {
  const found = new Set<string>();
  for (const part of markdown.split(/(\x60[^\x60\r\n]+\x60|https?:\/\/[^\s\x60<>()]+)/iu)) {
    if (/^https?:\/\//iu.test(part)) continue;
    const tokens = part.startsWith("\x60")
      ? [part.slice(1, -1)]
      : [...part.matchAll(CODE_PATH_TOKEN)].map(([token]) => token);
    for (const token of tokens) {
      const cleaned = token
        .trim()
        .replace(/[.,;]+$/u, "")
        .replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:[-:]\d+)*)$/u, "");
      if (!/^[\p{L}\p{N}_.@/\\-]+(?:\*{1,2})?$/u.test(cleaned)) continue;
      const directory = /[/\\](?:\*{1,2})?$/u.test(cleaned);
      const normalized = normalizeTraceTargetPath(directory ? cleaned.replace(/[/\\](?:\*{1,2})?$/u, "") : cleaned);
      if (!normalized.ok) continue;
      const path = normalized.path;
      if (NON_CODE_PREFIXES.some((prefix) => (directory ? path + "/" : path).toLowerCase().startsWith(prefix)))
        continue;
      if (directory || CODE_PATH_EXTENSIONS.test(path) || isHotspotManifestPath(path))
        found.add(directory ? path + "/" : path);
    }
  }
  return [...found];
}

interface ParsedCommit {
  readonly commitSha: string;
  readonly parentShas: readonly string[];
  readonly subject: string;
  readonly prNumber: number | null;
  readonly taskId: string | null;
  readonly files: readonly string[];
}

export const GIT_HISTORY_FORMAT = "%x1e%H%x1f%P%x1f%s";
export const GIT_COLLISION_FORMAT = "%x1e%H%x1f%S";

/** Parse `git log --name-only --format=GIT_HISTORY_FORMAT` output. */
export function parseGitHistory(stdout: string): readonly ParsedCommit[] {
  const commits: ParsedCommit[] = [];
  for (const record of stdout.split("\x1e")) {
    const [header = "", ...fileLines] = record.split(/\r?\n/u);
    const [sha = "", parents = "", subject = ""] = header.split("\x1f");
    if (!/^[0-9a-f]{40}$/iu.test(sha.trim()) || commits.some((commit) => commit.commitSha === sha.trim())) continue;
    const pr = /(?:Merge pull request #(\d+)\b|\(#(\d+)\)\s*$)/u.exec(subject);
    commits.push({
      commitSha: sha.trim().toLowerCase(),
      parentShas: parents.trim().split(/\s+/u).filter(Boolean),
      subject: subject.trim(),
      prNumber: pr ? Number(pr[1] ?? pr[2]) : null,
      taskId: TASK_ID.exec(subject)?.[0].toLowerCase() ?? null,
      files: fileLines.map((line) => line.trim()).filter(Boolean),
    });
  }
  return commits;
}

/** Parse `git log --source --format=GIT_COLLISION_FORMAT` into commit counts per task branch. */
export function parseBranchCollisions(stdout: string, paths: readonly string[]) {
  const byTask = new Map<string, { branch: string; commits: number; tracePaths: ReadonlySet<string> }>();
  for (const record of stdout.split("\x1e")) {
    const [header = "", ...files] = record.split("\0"),
      [, source = ""] = header.trim().split("\x1f");
    const branch = source.replace(/^refs\/heads\//u, "");
    const sourceTask = branch.replace(/^refs\/harness\/delivery\/submit\//u, "");
    const taskId = TASK_ID.exec(sourceTask)?.[0].toLowerCase();
    if (taskId === undefined || (source.startsWith("refs/harness/") && sourceTask.toLowerCase() !== taskId)) continue;
    const touched =
      paths.length === 1
        ? paths
        : paths.filter((path) =>
            files.some((file) => {
              const target = file.replace(/^\r?\n/u, "");
              return target === path || target.startsWith(`${path}/`);
            }),
          );
    const entry = byTask.get(taskId) ?? { branch, commits: 0, tracePaths: [] };
    byTask.set(taskId, {
      ...entry,
      commits: entry.commits + 1,
      tracePaths: new Set([...entry.tracePaths, ...touched]),
    });
  }
  return byTask;
}

/** Commits attributed to each requested path, from one batched `--name-only` history. */
function commitsTouching(commits: readonly ParsedCommit[], paths: readonly string[]): Map<string, string[]> {
  const byCommit = new Map<string, string[]>();
  for (const commit of commits) {
    const touched =
      paths.length === 1
        ? [...paths]
        : paths.filter((path) => commit.files.some((file) => file === path || file.startsWith(`${path}/`)));
    byCommit.set(commit.commitSha, touched);
  }
  return byCommit;
}

interface TraceGraph {
  readonly reads: ProjectionCut[];
  readonly git: TraceGitAvailability;
  readonly commits: readonly ParsedCommit[];
  readonly commitPaths: ReadonlyMap<string, readonly string[]>;
  readonly taskById: ReadonlyMap<string, TaskIndexProjectionRow>;
  readonly commitTask: ReadonlyMap<string, string>;
  readonly decisionRows: readonly DecisionProjectionRow[];
  readonly decisions: readonly TraceDecision[];
  readonly facts: readonly TraceFact[];
}

/** The shared reverse walk for `ha trace` and dispatch injection: one Git process, bounded indexed reads. */
function traceGraph(input: {
  readonly cut?: ProjectionCut;
  readonly projection: TraceProjection;
  readonly paths: readonly string[];
  readonly maxCommits: number;
  readonly gitHistory: GitHistoryPort | null;
  readonly decisionStates: "in_effect" | "any";
  readonly sectionRows: number;
}): TraceGraph {
  const { projection, paths, sectionRows } = input,
    reads: ProjectionCut[] = [input.cut ?? projection.readCut()];
  const history: GitHistoryOutcome =
    input.gitHistory === null
      ? { availability: "unavailable", reason: "git_worktree_unavailable", message: "No host Git history port." }
      : input.gitHistory.readPathHistory({ paths, maxCommits: input.maxCommits });
  const commits = history.availability === "available" ? parseGitHistory(history.stdout) : [],
    commitPaths = commitsTouching(commits, paths),
    taskById = new Map<string, TaskIndexProjectionRow>(),
    commitTask = new Map<string, string>();
  const namedTaskIds = [...new Set(commits.flatMap((commit) => (commit.taskId === null ? [] : [commit.taskId])))];
  if (namedTaskIds.length > 0) {
    const read = projection.readTaskIndex({ taskIds: namedTaskIds });
    reads.push(read);
    for (const row of read.rows) taskById.set(row.taskId, row);
  }
  const unnamedShas = [
    ...new Set(commits.filter((commit) => commit.taskId === null).flatMap((c) => [c.commitSha, ...c.parentShas])),
  ];
  const shaTask = new Map<string, string>();
  if (unnamedShas.length > 0) {
    const read = projection.readTaskIndex({ submissionCommitShas: unnamedShas });
    reads.push(read);
    for (const row of read.rows) {
      taskById.set(row.taskId, row);
      for (const sha of row.submissionCommitShas ?? []) shaTask.set(sha.toLowerCase(), row.taskId);
    }
  }
  for (const commit of commits) {
    const taskId =
      commit.taskId ?? [commit.commitSha, ...commit.parentShas].map((sha) => shaTask.get(sha)).find(Boolean) ?? null;
    if (taskId !== null) commitTask.set(commit.commitSha, taskId);
  }
  // Decisions reach a path through the tasks that changed it (derives anchors) or by declaring a
  // module prefix of it; both are index probes, and bodies are never loaded.
  const viaTasks = new Map<string, Set<string>>(),
    taskIds = [...new Set(commitTask.values())];
  if (taskIds.length > 0) {
    const derives = projection.readTaskRelationsByTargets(
      taskIds.map((id) => `task/${id}`),
      "derives",
    );
    reads.push(derives);
    for (const edge of derives.rows) {
      const anchor = /^decision\/([^/]+)\//u.exec(edge.sourceRef);
      if (edge.state !== "active" || anchor === null) continue;
      const set = viaTasks.get(anchor[1]!) ?? new Set<string>();
      set.add(edge.targetRef.slice("task/".length));
      viaTasks.set(anchor[1]!, set);
    }
  }
  const prefixes = [...new Set(paths.flatMap(traceModulePrefixes))],
    moduleRead = projection.listDecisions({
      state: "in_effect",
      modulePrefixes: prefixes,
      withBody: false,
      withRelations: false,
      limit: sectionRows,
    });
  reads.push(moduleRead);
  const rows = new Map(moduleRead.decisions.map((row) => [row.decisionId, row] as const)),
    missing = [...viaTasks.keys()].filter((id) => !rows.has(id)).slice(0, sectionRows);
  if (missing.length > 0) {
    const read = projection.readDecisions(missing, false);
    reads.push(read);
    for (const row of read.decisions) rows.set(row.decisionId, row);
  }
  const decisions = [...rows.values()]
    .filter((row) => input.decisionStates === "any" || row.state === "in_effect")
    .map((row) => traceDecision(row, viaTasks.get(row.decisionId), paths, commitPaths, commitTask))
    .filter((decision) => decision.viaTaskIds.length > 0 || decision.viaModulePrefix !== null);
  const facts = traceFacts(projection, reads, paths, commits, commitPaths, sectionRows);
  return {
    reads,
    git: gitAvailability(history),
    commits,
    commitPaths,
    taskById,
    commitTask,
    decisionRows: [...rows.values()],
    decisions,
    facts,
  };
}

function gitAvailability(history: GitHistoryOutcome): TraceGitAvailability {
  return history.availability === "available" ? { availability: "available" } : history;
}

function traceDecision(
  row: DecisionProjectionRow,
  viaTasks: ReadonlySet<string> | undefined,
  paths: readonly string[],
  commitPaths: ReadonlyMap<string, readonly string[]>,
  commitTask: ReadonlyMap<string, string>,
): TraceDecision {
  const modules = row.appliesTo.modules
      .map((entry) => normalizeTraceTargetPath(entry.replace(/[\\/]+$/u, "")))
      .flatMap((entry) => (entry.ok ? [entry.path] : [])),
    moduleMatch = (path: string) => modules.find((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
    viaTaskIds = [...(viaTasks ?? [])].sort(),
    tracePaths = paths.filter(
      (path) =>
        moduleMatch(path) !== undefined ||
        [...commitPaths].some(
          ([sha, touched]) => touched.includes(path) && viaTaskIds.includes(commitTask.get(sha) ?? ""),
        ),
    );
  return {
    decisionId: row.decisionId,
    title: row.title,
    state: row.state,
    summary: row.chosen[0]?.text ?? row.question ?? row.title,
    viaTaskIds,
    viaModulePrefix: paths.map(moduleMatch).find((prefix) => prefix !== undefined) ?? null,
    tracePaths,
    chosen: row.chosen.map((entry) => ({ id: entry.id, summary: entry.text })),
    rejected: row.rejected.map((entry) => ({ id: entry.id, summary: entry.text, whyNot: entry.whyNot })),
  };
}

function traceFacts(
  projection: TraceProjection,
  reads: ProjectionCut[],
  paths: readonly string[],
  commits: readonly ParsedCommit[],
  commitPaths: ReadonlyMap<string, readonly string[]>,
  limit: number,
): readonly TraceFact[] {
  const facts = new Map<string, TraceFact>(),
    bySource = projection.searchFacts({ evidenceSourcePaths: paths, limit });
  reads.push(bySource);
  const keep = (row: FactProjectionRow, matchReason: TraceFact["matchReason"], tracePaths: readonly string[]) => {
    if (row.archived || row.invalidated || facts.has(row.ref) || tracePaths.length === 0) return;
    facts.set(row.ref, {
      factId: row.factId,
      ref: row.ref,
      domainType: row.domainTypes?.[0] ?? "general",
      summary: row.statement,
      evidenceSource: row.evidenceSource,
      observedCommit: row.observedCommit ?? null,
      recordedByTaskId: row.taskId ?? null,
      matchReason,
      tracePaths,
    });
  };
  for (const row of bySource.facts)
    keep(
      row,
      "evidence_source",
      paths.filter(
        (path) =>
          row.evidenceSource === path ||
          row.evidenceSource.startsWith(`${path}:`) ||
          row.evidenceSource.startsWith(`${path}#`),
      ),
    );
  if (commits.length > 0) {
    const byCommit = projection.searchFacts({ observedCommits: commits.map((commit) => commit.commitSha), limit });
    reads.push(byCommit);
    for (const row of byCommit.facts)
      keep(row, "observed_commit", commitPaths.get((row.observedCommit ?? "").toLowerCase()) ?? []);
  }
  return [...facts.values()];
}

function checkedCommitLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return DEFAULT_TRACE_COMMITS;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  return Number.isInteger(value) && value >= 1 && value <= MAX_TRACE_COMMITS ? value : null;
}

interface StandingPolicyTrace {
  readonly matches: readonly StandingPolicyMatch[];
  readonly supersededFiltered: boolean;
}

/** Indexed module and decision-FTS probes shared by the read-only trace and review selectors. */
function traceStandingPolicies(
  projection: TraceProjection,
  reads: ProjectionCut[],
  paths: readonly string[],
  initialRows: readonly StandingPolicyIndexRow[],
  limit: number,
): StandingPolicyTrace {
  const rows = new Map(initialRows.map((row) => [row.decisionId, row] as const)),
    topicHitsByDecisionId = new Map<string, Set<string>>(),
    topicKeywords = standingPolicyTopicKeywords(paths);
  const prefixes = [...new Set(paths.flatMap(traceModulePrefixes))],
    supersededRead = projection.listDecisions({
      state: "superseded",
      modulePrefixes: prefixes,
      withBody: false,
      withRelations: false,
      limit: TRACE_SECTION_ROWS,
    });
  reads.push(supersededRead);
  for (const row of supersededRead.decisions) rows.set(row.decisionId, row);
  for (const state of ["in_effect", "superseded"] as const) {
    for (const topic of topicKeywords) {
      const read = projection.listDecisions({
        state,
        search: topic,
        withBody: false,
        withRelations: false,
        limit: TRACE_SECTION_ROWS,
      });
      reads.push(read);
      for (const row of read.decisions) {
        if (!rows.has(row.decisionId)) rows.set(row.decisionId, row);
        if (state !== "in_effect") continue;
        const matchedTopics = topicHitsByDecisionId.get(row.decisionId) ?? new Set<string>();
        matchedTopics.add(topic);
        topicHitsByDecisionId.set(row.decisionId, matchedTopics);
      }
    }
  }
  const topicHints = new Map(
      [...topicHitsByDecisionId].map(([decisionId, topics]) => [decisionId, [...topics]] as const),
    ),
    matches = matchStandingPolicyDiff(buildStandingPolicyIndex([...rows.values()]), paths, {
      limit,
      topicHitsByDecisionId: topicHints,
    });
  return { matches: matches.hits, supersededFiltered: matches.supersededFiltered };
}

/** `ha trace <path>`: the full reverse trace of one path, plus unmerged task-branch collisions. */
export function traceFileCausalHistory(input: {
  readonly projection: TraceProjection;
  readonly path: unknown;
  readonly limit?: unknown;
  readonly gitHistory: GitHistoryPort | null;
}): FileTraceReadResult | Extract<TracePathResult, { readonly ok: false }> {
  const normalized = normalizeTraceTargetPath(input.path);
  if (!normalized.ok) return normalized;
  const maxCommits = checkedCommitLimit(input.limit);
  if (maxCommits === null)
    return {
      ok: false,
      code: "invalid_trace_path",
      message: `Trace --limit must be an integer between 1 and ${String(MAX_TRACE_COMMITS)}.`,
    };
  const path = normalized.path,
    graph = traceGraph({
      projection: input.projection,
      paths: [path],
      maxCommits,
      gitHistory: input.gitHistory,
      decisionStates: "any",
      sectionRows: TRACE_SECTION_ROWS,
    }),
    standingPolicies = traceStandingPolicies(
      input.projection,
      graph.reads,
      [path],
      graph.decisionRows,
      DEFAULT_REVIEW_MAX_DECISIONS,
    );
  const { branches, dirty, rows, worktreeScan } = readCollisions(
    input.projection,
    graph.reads,
    input.gitHistory,
    [path],
    maxCommits,
  );
  const activeTasks: TraceCollision[] = [...rows.keys()].map((taskId) => ({
    taskId,
    title: rows.get(taskId)?.title ?? null,
    status: rows.get(taskId)?.status ?? null,
    branch: branches.get(taskId)?.branch ?? taskId,
    commits: branches.get(taskId)?.commits ?? 0,
    matchReason: dirty.has(taskId) ? "worktree_dirty" : "branch_diff",
  }));
  return {
    schema: "file-trace-read/v1",
    ok: true,
    path,
    projectionCut: requireSameProjectionCut("trace", graph.reads),
    git: graph.git,
    touchHistory: graph.commits.map((commit) => {
      const taskId = graph.commitTask.get(commit.commitSha) ?? null,
        task = taskId === null ? undefined : graph.taskById.get(taskId);
      return {
        commitSha: commit.commitSha,
        shortSha: commit.commitSha.slice(0, 9),
        prNumber: commit.prNumber,
        taskId,
        taskTitle: task?.title ?? null,
        taskStatus: task?.status ?? null,
        summary: commit.subject,
        paths: graph.commitPaths.get(commit.commitSha) ?? [],
      };
    }),
    decisions: rankDecisions(graph.decisions),
    standingPolicies: standingPolicies.matches,
    supersededPoliciesFiltered: standingPolicies.supersededFiltered,
    facts: graph.facts,
    activeTasks,
    worktreeScan,
  };
}

function readCollisions(
  projection: TraceProjection,
  reads: ProjectionCut[],
  gitHistory: GitHistoryPort | null,
  paths: readonly string[],
  maxCommits: number,
  excludeTaskId?: string,
) {
  const outcome = gitHistory?.readBranchCollisions?.({ paths, maxCommits }),
    branches = parseBranchCollisions(outcome?.availability === "available" ? outcome.stdout : "", paths),
    worktreeScan = gitHistory?.readDirtyWorktreeCollisions?.({
      paths,
      ...(excludeTaskId === undefined ? {} : { excludeTaskId }),
    }) ?? { collisions: [], scannedWorktrees: 0, notScannedWorktrees: 0, truncated: false },
    hits = worktreeScan.collisions,
    dirty = new Map(hits.map(({ taskId, tracePaths }) => [taskId, tracePaths])),
    taskIds = [...new Set([...dirty.keys(), ...branches.keys()])].filter((taskId) => taskId !== excludeTaskId),
    missingRows = new Map<string, TaskIndexProjectionRow | undefined>(taskIds.map((taskId) => [taskId, undefined]));
  let rows = missingRows;
  if (taskIds.length > 0) {
    const read = projection.readTaskIndex({ taskIds });
    reads.push(read);
    const foundRows = new Map(read.rows.map((row) => [row.taskId, row]));
    rows = new Map(
      taskIds
        .filter((taskId) => {
          const row = foundRows.get(taskId);
          return row === undefined || (row.status !== "done" && row.status !== "cancelled");
        })
        .map((taskId) => [taskId, foundRows.get(taskId)]),
    );
  }
  return {
    branches,
    dirty,
    rows,
    worktreeScan: {
      scannedWorktrees: worktreeScan.scannedWorktrees,
      notScannedWorktrees: worktreeScan.notScannedWorktrees,
      truncated: worktreeScan.truncated,
    },
  };
}

/** Rejected redlines first, then task lineage, then module scope. */
function rankDecisions(decisions: readonly TraceDecision[]): readonly TraceDecision[] {
  const score = (decision: TraceDecision) =>
    (decision.state === "in_effect" ? 4 : 0) +
    (decision.rejected.some((entry) => entry.whyNot.trim() !== "") ? 2 : 0) +
    (decision.viaTaskIds.length > 0 ? 1 : 0);
  return [...decisions].sort((a, b) => score(b) - score(a) || a.decisionId.localeCompare(b.decisionId));
}

export interface PassiveTraceSelection {
  readonly paths: readonly string[];
  readonly reads: readonly ProjectionCut[];
  readonly git: TraceGitAvailability;
  readonly decisions: readonly TraceDecision[];
  readonly facts: readonly TraceFact[];
  readonly collisions: readonly PassiveCollision[];
  readonly worktreeScan: Pick<TraceWorktreeCollisionScan, "scannedWorktrees" | "notScannedWorktrees" | "truncated">;
}

/**
 * Dispatch-time passive redlines (CH3): at most MAX_TRACED_FILES plan paths through ONE batched Git
 * read, deduplicated against the forward context, keeping at most `maxDecisions` in-effect Decisions
 * (rejected whyNot first) and `maxFacts` live Facts. Rendering and the byte budget stay with the caller.
 */
export function selectPassiveTraceContext(input: {
  readonly cut?: ProjectionCut;
  readonly projection: TraceProjection;
  readonly planBody: string;
  readonly gitHistory: GitHistoryPort | null;
  readonly taskId?: string;
  readonly excludeDecisionIds: readonly string[];
  readonly excludeFactRefs: readonly string[];
  readonly maxDecisions: number;
  readonly maxFacts: number;
  readonly maxCommits?: number;
}): PassiveTraceSelection | null {
  const paths = extractReferencedCodePaths(input.planBody, MAX_TRACED_FILES);
  if (paths.length === 0) return null;
  const graph = traceGraph({
    projection: input.projection,
    cut: input.cut,
    paths,
    maxCommits: input.maxCommits ?? DEFAULT_TRACE_COMMITS * 2,
    gitHistory: input.gitHistory,
    decisionStates: "in_effect",
    sectionRows: TRACE_SECTION_ROWS,
  });
  const { branches, dirty, rows, worktreeScan } = readCollisions(
    input.projection,
    graph.reads,
    input.gitHistory,
    paths,
    input.maxCommits ?? DEFAULT_TRACE_COMMITS,
    input.taskId,
  );
  const collisions: PassiveCollision[] = [];
  for (const taskId of rows.keys()) {
    const dirtyPaths = dirty.get(taskId) ?? [],
      branchPaths = [...(branches.get(taskId)?.tracePaths ?? [])].filter((path) => !dirtyPaths.includes(path));
    if (dirtyPaths.length > 0) collisions.push({ taskId, tracePaths: dirtyPaths, matchReason: "worktree_dirty" });
    if (branchPaths.length > 0) collisions.push({ taskId, tracePaths: branchPaths, matchReason: "branch_diff" });
  }
  return {
    paths,
    reads: graph.reads,
    git: graph.git,
    collisions,
    worktreeScan,
    decisions: rankDecisions(graph.decisions)
      .filter((decision) => !input.excludeDecisionIds.includes(decision.decisionId))
      .slice(0, input.maxDecisions),
    facts: [...graph.facts]
      .filter((fact) => !input.excludeFactRefs.includes(fact.ref))
      .sort((a, b) => Number(b.matchReason === "evidence_source") - Number(a.matchReason === "evidence_source"))
      .slice(0, input.maxFacts),
  };
}

export interface ReviewTraceSelection {
  readonly schema: "review-trace-context/v1";
  readonly paths: readonly string[];
  readonly projectionCut: ProjectionCut | null;
  readonly reads: readonly ProjectionCut[];
  readonly decisions: readonly TraceDecision[];
  readonly standingPolicies: readonly StandingPolicyMatch[];
  readonly supersededPoliciesFiltered: boolean;
  readonly facts: readonly TraceFact[];
}

function modulePrefixDepth(prefix: string | null): number {
  if (prefix === null || prefix.length === 0) return 0;
  return prefix.split("/").length;
}

function deepestModuleMatch(modules: readonly string[], paths: readonly string[]): string | null {
  let best: string | null = null;
  let bestDepth = 0;
  for (const path of paths) {
    for (const prefix of modules) {
      if (path !== prefix && !path.startsWith(`${prefix}/`)) continue;
      const depth = modulePrefixDepth(prefix);
      if (depth > bestDepth || (depth === bestDepth && best !== null && prefix.length > best.length)) {
        best = prefix;
        bestDepth = depth;
      }
    }
  }
  return best;
}

function reviewTraceDecision(row: DecisionProjectionRow, paths: readonly string[]): TraceDecision {
  const modules = row.appliesTo.modules
    .map((entry) => normalizeTraceTargetPath(entry.replace(/[\\/]+$/u, "")))
    .flatMap((entry) => (entry.ok ? [entry.path] : []));
  const viaModulePrefix = deepestModuleMatch(modules, paths);
  const tracePaths = paths.filter((path) => modules.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)));
  return {
    decisionId: row.decisionId,
    title: row.title,
    state: row.state,
    summary: row.chosen[0]?.text ?? row.question ?? row.title,
    viaTaskIds: [],
    viaModulePrefix,
    tracePaths,
    chosen: row.chosen.map((entry) => ({ id: entry.id, summary: entry.text })),
    rejected: row.rejected.map((entry) => ({ id: entry.id, summary: entry.text, whyNot: entry.whyNot })),
  };
}

function rankReviewDecisions(decisions: readonly TraceDecision[]): readonly TraceDecision[] {
  const redlineScore = (decision: TraceDecision) =>
    decision.rejected.some((entry) => entry.whyNot.trim() !== "") ? 1 : 0;
  return [...decisions].sort(
    (a, b) =>
      modulePrefixDepth(b.viaModulePrefix) - modulePrefixDepth(a.viaModulePrefix) ||
      (b.viaModulePrefix?.length ?? 0) - (a.viaModulePrefix?.length ?? 0) ||
      redlineScore(b) - redlineScore(a) ||
      b.tracePaths.length - a.tracePaths.length ||
      a.decisionId.localeCompare(b.decisionId),
  );
}

/**
 * Pure read-only review-time causal activation (dec_D8EECF29C93D0C300252060A10 CH4):
 * accepts arbitrary PR diff path counts (no MAX_TRACED_FILES=5 cap), spawns zero Git processes,
 * activates up to `maxDecisions` (default 10, maximum 20) in-effect Decisions ranked by deepest module-prefix
 * specificity, and returns up to `maxFacts` (default 5) finalized non-archived standing Facts.
 */
export function selectReviewTraceContext(input: {
  readonly projection: TraceProjection;
  readonly changedPaths: readonly string[];
  readonly maxDecisions?: number;
  readonly maxFacts?: number;
  readonly excludeDecisionIds?: readonly string[];
  readonly excludeFactRefs?: readonly string[];
}): ReviewTraceSelection {
  const requestedMaxDecisions = input.maxDecisions ?? DEFAULT_REVIEW_MAX_DECISIONS,
    maxDecisions = Number.isNaN(requestedMaxDecisions)
      ? 0
      : Math.max(0, Math.min(TRACE_SECTION_ROWS, Math.floor(requestedMaxDecisions)));
  const maxFacts = Math.max(0, Math.floor(input.maxFacts ?? DEFAULT_REVIEW_MAX_FACTS));
  const excludeDecisionIds = new Set(input.excludeDecisionIds ?? []);
  const excludeFactRefs = new Set(input.excludeFactRefs ?? []);

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  for (const rawPath of input.changedPaths) {
    const normalized = normalizeTraceTargetPath(rawPath);
    if (!normalized.ok || seenPaths.has(normalized.path)) continue;
    seenPaths.add(normalized.path);
    paths.push(normalized.path);
  }
  if (paths.length === 0) {
    return {
      schema: "review-trace-context/v1",
      paths: [],
      projectionCut: null,
      reads: [],
      decisions: [],
      standingPolicies: [],
      supersededPoliciesFiltered: false,
      facts: [],
    };
  }

  const reads: ProjectionCut[] = [input.projection.readCut()];
  const prefixes = [...new Set(paths.flatMap(traceModulePrefixes))];
  const decisionLimit = Math.max(TRACE_SECTION_ROWS, maxDecisions * 4);
  const decisionRead =
    maxDecisions > 0
      ? input.projection.listDecisions({
          state: "in_effect",
          modulePrefixes: prefixes,
          withBody: false,
          withRelations: false,
          limit: decisionLimit,
        })
      : null;
  if (decisionRead !== null) reads.push(decisionRead);
  const standingPolicies =
    decisionRead === null
      ? { matches: [], supersededFiltered: false }
      : traceStandingPolicies(input.projection, reads, paths, decisionRead.decisions, maxDecisions);

  const decisions = rankReviewDecisions(
    (decisionRead?.decisions ?? [])
      .filter((row) => row.state === "in_effect" && !excludeDecisionIds.has(row.decisionId))
      .map((row) => reviewTraceDecision(row, paths))
      .filter((decision) => decision.viaModulePrefix !== null && decision.tracePaths.length > 0),
  ).slice(0, maxDecisions);

  const factLimit = Math.max(TRACE_SECTION_ROWS, maxFacts * 4);
  const factRead =
    maxFacts > 0
      ? input.projection.searchFacts({
          evidenceSourcePaths: paths,
          limit: factLimit,
        })
      : null;
  if (factRead !== null) reads.push(factRead);

  const candidateFacts: Array<{ readonly row: FactProjectionRow; readonly tracePaths: readonly string[] }> = [];
  const seenFactRefs = new Set<string>();
  for (const row of factRead?.facts ?? []) {
    if (row.archived || row.invalidated || excludeFactRefs.has(row.ref) || seenFactRefs.has(row.ref)) continue;
    const matchedPaths = paths.filter(
      (path) =>
        row.evidenceSource === path ||
        row.evidenceSource.startsWith(`${path}:`) ||
        row.evidenceSource.startsWith(`${path}#`),
    );
    if (matchedPaths.length === 0) continue;
    seenFactRefs.add(row.ref);
    candidateFacts.push({ row, tracePaths: matchedPaths });
  }

  const factTaskIds = [
    ...new Set(
      candidateFacts
        .map((entry) => entry.row.taskId)
        .filter((taskId): taskId is string => typeof taskId === "string" && taskId.length > 0),
    ),
  ];
  const taskStatusById = new Map<string, string>();
  if (factTaskIds.length > 0) {
    const taskRead = input.projection.readTaskIndex({ taskIds: factTaskIds });
    reads.push(taskRead);
    for (const row of taskRead.rows) taskStatusById.set(row.taskId, row.status);
  }

  const finalizedFacts: TraceFact[] = [];
  for (const { row, tracePaths } of candidateFacts) {
    if (typeof row.taskId === "string" && row.taskId.length > 0 && taskStatusById.get(row.taskId) !== "done") {
      continue;
    }
    finalizedFacts.push({
      factId: row.factId,
      ref: row.ref,
      domainType: row.domainTypes?.[0] ?? "general",
      summary: row.statement,
      evidenceSource: row.evidenceSource,
      observedCommit: row.observedCommit ?? null,
      recordedByTaskId: row.taskId ?? null,
      matchReason: "evidence_source",
      tracePaths,
    });
  }

  const facts = finalizedFacts
    .sort((a, b) => b.tracePaths.length - a.tracePaths.length || a.factId.localeCompare(b.factId))
    .slice(0, maxFacts);

  return {
    schema: "review-trace-context/v1",
    paths,
    projectionCut: requireSameProjectionCut("review trace context", reads),
    reads,
    decisions,
    standingPolicies: standingPolicies.matches,
    supersededPoliciesFiltered: standingPolicies.supersededFiltered,
    facts,
  };
}
