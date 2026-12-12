import path from "node:path";
import type { DecisionReadinessProjection } from "@harness-anything/kernel";
export type { DecisionReadinessProjection } from "@harness-anything/kernel";
interface ScopedDecision {
  readonly decisionId: string;
  readonly proposedAt: string;
  readonly appliesTo: {
    readonly modules: readonly string[];
    readonly productLines: readonly string[];
  };
}
export interface DecisionReadinessSource {
  readonly run: (
    rootDir: string,
    args: readonly string[],
    allowNoMatch?: boolean,
  ) => { readonly ok: boolean; readonly stdout: string };
}

export interface AsyncDecisionReadinessSource {
  readonly prior?: ReadinessSnapshot | undefined;
  readonly save?: (snapshot: ReadinessSnapshot) => void;
  readonly query: (
    rootDir: string,
    args: readonly string[],
    allowNoMatch?: boolean,
    line?: (value: string) => void,
  ) => Promise<{ readonly ok: boolean; readonly stdout: string }>;
}

interface ScopedReadinessEntry {
  readonly index: number;
  readonly decision: ScopedDecision;
  readonly scope: ReturnType<typeof resolveScope>;
  readonly since: number;
}

function prepareReadinessScope(
  basis: string,
  treeStdout: string,
  decisions: readonly ScopedDecision[],
): {
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly projected: DecisionReadinessProjection[];
  readonly scoped: readonly ScopedReadinessEntry[];
  readonly roots: readonly string[];
  readonly earliest: ScopedReadinessEntry | undefined;
} {
  const fileSet = new Set(treeStdout.split("\n").filter(Boolean)),
    files = [...fileSet].sort(),
    projected = new Array<DecisionReadinessProjection>(decisions.length),
    scoped: ScopedReadinessEntry[] = [],
    scopes = new Map<string, ScopedReadinessEntry["scope"]>();
  decisions.forEach((decision, index) => {
    const modules = decision.appliesTo.modules,
      key = JSON.stringify(modules);
    let scope = scopes.get(key);
    if (!scope) {
      scope = resolveScope(modules, files, fileSet);
      scopes.set(key, scope);
    }
    if (!scope.ranges.length) {
      projected[index] = unknown(basis, scope.reason);
      return;
    }
    scoped.push({
      index,
      decision,
      scope,
      since: Date.parse(decision.proposedAt),
    });
  });
  const roots = unique(scoped.flatMap(({ scope }) => scope.roots)),
    valid = scoped.filter(({ since }) => Number.isFinite(since)),
    earliest = valid.reduce((found, row) => (row.since < found.since ? row : found), valid[0]);
  return { files, fileSet, projected, scoped, roots, earliest };
}

function finalizeReadinessProjection(
  basis: string,
  files: readonly string[],
  projected: DecisionReadinessProjection[],
  scoped: readonly ScopedReadinessEntry[],
  history: History | null,
  conflicts: ReadonlySet<string> | null,
): readonly DecisionReadinessProjection[] {
  const maxCommittedAtMsByPath = new Float64Array(files.length).fill(Number.NEGATIVE_INFINITY),
    firstHistoryIndexByPath = new Uint32Array(files.length),
    commitTimes: string[] = [];
  files.forEach((file, index) => {
    const seen = history?.get(file);
    if (!seen) return;
    maxCommittedAtMsByPath[index] = seen.max;
    firstHistoryIndexByPath[index] = seen.order;
    commitTimes[seen.order] = seen.at;
  });
  const conflictingByPath = files.map((file) => conflicts?.has(file));
  for (const { index, scope, since } of scoped) {
    const changed: string[] = [],
      conflicting: string[] = [];
    let lastSeenUntil = 0,
      firstHistoryIndex = Number.POSITIVE_INFINITY;
    // Walk the union of the sorted tree ranges once, preserving the previous sorted path output.
    for (const [start, end] of scope.ranges) {
      for (let position = Math.max(start, lastSeenUntil); position < end; position++) {
        if (maxCommittedAtMsByPath[position]! >= since) {
          changed.push(files[position]!);
          firstHistoryIndex = Math.min(firstHistoryIndex, firstHistoryIndexByPath[position]!);
        }
        if (conflictingByPath[position]) conflicting.push(files[position]!);
      }
      lastSeenUntil = Math.max(lastSeenUntil, end);
    }
    // Git log traversal order and committer timestamps can disagree after a merge.
    const lastCommitAt = commitTimes[firstHistoryIndex] ?? null;
    const scopeUnknown = scope.unresolved.length > 0,
      driftUnknown = !Number.isFinite(since) || history === null || (changed.length > 0 && lastCommitAt === null),
      conflictUnknown = conflicts === null;
    const appliesToDrift: DecisionReadinessProjection["appliesToDrift"] = changed.length
      ? {
          state: "drift",
          paths: changed,
          lastCommitAt,
          summary: `${changed.length} canonical applies_to path(s) changed after proposal.`,
        }
      : driftUnknown || scopeUnknown
        ? {
            state: "unknown",
            paths: [],
            lastCommitAt: null,
            summary: driftUnknown ? "The proposal timestamp or canonical Git history is unavailable." : scope.reason,
          }
        : {
            state: "clear",
            paths: scope.roots,
            lastCommitAt: null,
            summary: "No canonical applies_to path changed after proposal.",
          };
    const conflictMarker: DecisionReadinessProjection["conflictMarker"] = conflicting.length
      ? {
          state: "conflict",
          paths: conflicting,
          summary: `${conflicting.length} canonical applies_to path(s) contain committed conflict markers.`,
        }
      : conflictUnknown || scopeUnknown
        ? {
            state: "unknown",
            paths: [],
            summary: conflictUnknown ? "The canonical conflict-marker scan is unavailable." : scope.reason,
          }
        : {
            state: "clear",
            paths: scope.roots,
            summary: "No committed conflict marker exists in canonical applies_to paths.",
          };
    projected[index] = {
      schema: "decision-readiness/v1",
      basisCommitSha: basis,
      appliesToDrift,
      conflictMarker,
    };
  }
  return projected;
}

export function projectDecisionReadiness(
  input: {
    readonly rootDir: string;
    readonly commitSha: string;
    readonly decisions: readonly ScopedDecision[];
  },
  source: DecisionReadinessSource,
): readonly DecisionReadinessProjection[] {
  const basis = input.commitSha,
    tree = /^[0-9a-f]{40}$/u.test(basis)
      ? source.run(input.rootDir, ["ls-tree", "-r", "--name-only", basis])
      : { ok: false as const, stdout: "" };
  if (!tree.ok) return input.decisions.map(() => unknown(basis, "The canonical Git cut is unavailable."));
  const { files, fileSet, projected, scoped, roots, earliest } = prepareReadinessScope(
    basis,
    tree.stdout,
    input.decisions,
  );
  if (!scoped.length) return projected;
  const driftRead = earliest
    ? source.run(input.rootDir, [
        "log",
        "--format=%x1e%cI",
        "--name-only",
        `--since=${earliest.decision.proposedAt}`,
        basis,
        "--",
        ...roots,
      ])
    : { ok: false as const, stdout: "" };
  const conflictRead = source.run(
    input.rootDir,
    ["grep", "-n", "-I", "-E", "^(<<<<<<<|=======|>>>>>>>)", basis, "--", ...roots],
    true,
  );
  const history = historyReader();
  if (driftRead.ok) history.readBlocks(driftRead.stdout, fileSet);
  const markers = markerReader();
  if (conflictRead.ok) for (const line of conflictRead.stdout.split("\n")) markers.line(line);
  return finalizeReadinessProjection(
    basis,
    files,
    projected,
    scoped,
    driftRead.ok ? history.rows : null,
    conflictRead.ok ? markers.conflicts : null,
  );
}

export async function projectDecisionReadinessAsync(
  input: {
    readonly rootDir: string;
    readonly commitSha: string;
    readonly decisions: readonly ScopedDecision[];
  },
  source: AsyncDecisionReadinessSource,
): Promise<readonly DecisionReadinessProjection[]> {
  const basis = input.commitSha,
    tree = /^[0-9a-f]{40}$/u.test(basis)
      ? await source.query(input.rootDir, ["ls-tree", "-r", "--name-only", basis])
      : { ok: false as const, stdout: "" };
  if (!tree.ok) return input.decisions.map(() => unknown(basis, "The canonical Git cut is unavailable."));
  const { files, projected, scoped, roots, earliest } = prepareReadinessScope(basis, tree.stdout, input.decisions);
  if (!scoped.length) return projected;
  const paths = coveringRoots(roots);
  const scopeKey = JSON.stringify([paths, earliest?.decision.proposedAt]);
  const prior = source.prior?.scopeKey === scopeKey ? source.prior : undefined;
  const [scan, conflicts] = await Promise.all([
    earliest ? readHistory(source, input.rootDir, basis, paths, earliest.decision.proposedAt, prior) : null,
    readConflicts(source, input.rootDir, basis, paths, prior),
  ]);
  if (scan && conflicts) source.save?.({ basis, scopeKey, conflicts, anchor: scan.anchor, tail: scan.tail });
  return finalizeReadinessProjection(basis, files, projected, scoped, scan?.rows ?? null, conflicts);
}

// Git compares each pathspec at each tree step. Descendants of a literal root
// cannot add paths. Keep the original roots on the wire and for range resolution.
function coveringRoots(roots: readonly string[]) {
  const set = new Set(roots);
  return roots.filter((root) => {
    for (let i = root.indexOf("/"); i >= 0; i = root.indexOf("/", i + 1)) {
      const parent = root.slice(0, i);
      if (set.has(parent) && !/[:*?[]/u.test(parent)) return false;
    }
    return true;
  });
}

type History = Map<string, { at: string; max: number; order: number }>;
interface ReadinessSnapshot {
  readonly scopeKey: string;
  readonly basis: string;
  readonly anchor: string;
  readonly tail: History;
  readonly conflicts: ReadonlySet<string>;
}

// A merge can prune an entire parent under Git's path simplification. Only
// splice at a commit reached by *every* branch, strictly older than the prefix.
// Otherwise a range could omit history or reorder lastCommitAt under clock skew.
function historyCut(stdout: string, basis: string, since: string, prior?: ReadinessSnapshot) {
  const pendingParents = new Set([basis]),
    prefix = new Set<string>();
  let anchor = basis,
    min = Infinity,
    reuse = false,
    branched = false;
  const recent = new Set<string>();
  for (const line of stdout.split("\n")) {
    const [time, id, ...parents] = line.split(" ");
    const sha = id?.replace(/^-/u, "");
    if (!sha || !pendingParents.has(sha)) break;
    const timestamp = Number(time);
    if (pendingParents.size === 1 && (!branched || timestamp < min)) {
      if (recent.size <= 16) {
        anchor = sha;
        for (const id of recent) prefix.add(id);
      }
      if (sha === prior?.anchor) {
        reuse = true;
        break;
      }
    }
    if (timestamp < Math.floor(Date.parse(since) / 1000)) break;
    min = Math.min(min, timestamp);
    recent.add(sha);
    Reflect.apply(Set.prototype.delete, pendingParents, [sha]);
    if (parents.some((parent) => recent.has(parent))) break;
    branched ||= parents.length > 1;
    for (const parent of parents) pendingParents.add(parent);
  }
  return { anchor, prefix, reuse };
}

async function readHistory(
  source: AsyncDecisionReadinessSource,
  dir: string,
  basis: string,
  roots: readonly string[],
  since: string,
  prior?: ReadinessSnapshot,
) {
  const graph = source.save
    ? await source.query(dir, [
        "rev-list",
        "--parents",
        "--timestamp",
        ...(prior ? ["--boundary", "--since=" + since, prior.anchor + ".." + basis] : ["-n", "17", basis]),
      ])
    : null;
  const { anchor, prefix, reuse } = historyCut(graph?.stdout ?? "", basis, since, prior);
  if (prior && prior.anchor === basis) return { anchor: basis, tail: prior.tail, rows: prior.tail };
  const head = historyReader(),
    tail = historyReader();
  let reader = tail;
  const consume = (line: string) => {
    if (line.startsWith("\x1e")) {
      const [date, sha] = line.split(" ");
      reader = sha && prefix.has(sha) ? head : tail;
      reader.line(date!);
    } else reader.line(line);
  };
  const range = reuse && prior ? prior.anchor + ".." + basis : basis;
  const log = await source.query(
    dir,
    ["log", "--format=%x1e%cI %H", "--name-only", "--since=" + since, range, "--", ...roots],
    false,
    consume,
  );
  if (!log.ok) return null;
  if (log.stdout) for (const line of log.stdout.split("\n")) consume(line);
  if (reuse && prior) tail.mergeOlder(prior.tail);
  head.mergeOlder(tail.rows);
  return { anchor, tail: tail.rows, rows: head.rows };
}

async function readConflicts(
  source: AsyncDecisionReadinessSource,
  dir: string,
  basis: string,
  roots: readonly string[],
  prior?: ReadinessSnapshot,
) {
  const markers = markerReader();
  let paths = roots;
  if (prior) {
    const diff = await source.query(dir, ["diff", "--no-renames", "--name-only", prior.basis, basis, "--", ...roots]);
    if (diff.ok && !diff.stdout) return prior.conflicts;
    if (diff.ok && diff.stdout.length < 16000 && !/["*?:[]/u.test(diff.stdout)) {
      paths = diff.stdout.split("\n").filter(Boolean);
      const changed = new Set(paths);
      for (const file of prior.conflicts) if (!changed.has(file)) markers.conflicts.add(file);
    }
  }
  const grep = await source.query(
    dir,
    ["grep", "-n", "-I", "-o", "-E", "^(<<<<<<<|=======|>>>>>>>)", basis, "--", ...paths],
    true,
    markers.line,
  );
  if (!grep.ok) return null;
  if (grep.stdout) for (const line of grep.stdout.split("\n")) markers.line(line);
  return markers.conflicts;
}

function resolveScope(
  modules: readonly string[],
  files: readonly string[],
  fileSet: ReadonlySet<string>,
): {
  readonly roots: readonly string[];
  readonly ranges: readonly (readonly [start: number, end: number])[];
  readonly unresolved: readonly string[];
  readonly reason: string;
} {
  const roots = new Set<string>(),
    ranges: Array<readonly [start: number, end: number]> = [],
    unresolved: string[] = [];
  for (const raw of modules) {
    const normalized = raw.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (!normalized || path.posix.isAbsolute(normalized) || normalized.split("/").includes("..")) {
      unresolved.push(raw);
      continue;
    }
    const candidates = normalized.startsWith("packages/") ? [normalized] : [normalized, `packages/${normalized}`];
    let resolved = false;
    for (const candidate of candidates) {
      if (roots.has(candidate)) {
        resolved = true;
        break;
      }
      const prefix = `${candidate}/`,
        start = lowerBound(files, prefix),
        descendants = files[start]?.startsWith(prefix),
        exact = fileSet.has(candidate);
      if (!exact && !descendants) continue;
      roots.add(candidate);
      if (exact) {
        const position = lowerBound(files, candidate);
        ranges.push([position, position + 1]);
      }
      // The next code unit after "/" is "0", so this excludes sibling prefixes.
      if (descendants) ranges.push([start, lowerBound(files, `${candidate}0`)]);
      resolved = true;
      break;
    }
    if (!resolved) unresolved.push(raw);
  }
  return {
    roots: [...roots].sort(),
    ranges: ranges.sort(([left], [right]) => left - right),
    unresolved,
    reason:
      modules.length === 0
        ? "Decision applies_to has no repository path-bearing module."
        : unresolved.length
          ? `Unresolved canonical applies_to module(s): ${unresolved.join(", ")}.`
          : "Canonical applies_to scope is unavailable.",
  };
}
function lowerBound(files: readonly string[], key: string): number {
  let low = 0,
    high = files.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (files[middle]! < key) low = middle + 1;
    else high = middle;
  }
  return low;
}
function unknown(basisCommitSha: string, summary: string): DecisionReadinessProjection {
  return {
    schema: "decision-readiness/v1",
    basisCommitSha,
    appliesToDrift: {
      state: "unknown",
      paths: [],
      lastCommitAt: null,
      summary,
    },
    conflictMarker: { state: "unknown", paths: [], summary },
  };
}
function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}
// Map insertion order retains the first Git observation. Only the maximum
// timestamp can still change when a later log entry has a newer clock.
function historyReader() {
  const rows: History = new Map();
  let at = "",
    ms = NaN;
  function observe(file: string, date: string, time: number) {
    const existing = rows.get(file);
    if (!existing) rows.set(file, { at: date, max: time, order: rows.size });
    else if (time > existing.max) existing.max = time;
  }
  return {
    rows,
    readBlocks(stdout: string, files: ReadonlySet<string>) {
      // Once every current path has a timestamp, older blocks cannot change
      // either observation. A clock jump still requires a maximum update.
      let minimum = Infinity;
      for (const block of stdout.split("\x1e").slice(1)) {
        const end = block.indexOf("\n");
        if (end < 0) continue;
        const date = block.slice(0, end).trim(),
          time = Date.parse(date);
        if (!Number.isFinite(time) || (rows.size === files.size && time <= minimum)) continue;
        minimum = Math.min(minimum, time);
        for (const file of block.slice(end + 1).split("\n")) if (files.has(file)) observe(file, date, time);
      }
    },
    line(line: string) {
      if (line.startsWith("\x1e")) {
        at = line.slice(1).trim();
        ms = Date.parse(at);
      } else if (line && Number.isFinite(ms)) observe(line, at, ms);
    },
    mergeOlder(other: History) {
      for (const [file, row] of other) observe(file, row.at, row.max);
    },
  };
}
function markerReader() {
  const markers = new Map<string, number>(),
    conflicts = new Set<string>();
  return {
    conflicts,
    line(line: string) {
      const match = /^(?:[0-9a-f]{40}:)?([^:]+):[0-9]+:(<<<<<<<|=======|>>>>>>>)/u.exec(line);
      if (!match) return;
      const file = match[1]!,
        bit = match[2] === "<<<<<<<" ? 1 : match[2] === "=======" ? 2 : 4;
      const mask = (markers.get(file) ?? 0) | bit;
      markers.set(file, mask);
      if (mask === 7) conflicts.add(file);
    },
  };
}
