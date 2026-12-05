import type { DecisionProjectionRow, TaskProjectionQueries } from "@harness-anything/kernel";
import { normalizeRepoPath } from "@harness-anything/kernel/internal/domain/production-delta.ts";
import { DEFAULT_REVIEW_MAX_DECISIONS, TRACE_SECTION_ROWS } from "./file-trace-budget.ts";

export type StandingPolicyIndexRow = Pick<
  DecisionProjectionRow,
  "decisionId" | "state" | "decisionClass" | "title" | "question" | "appliesTo" | "chosen" | "claims"
> & {
  readonly body?: { readonly body: string } | null;
  readonly appliesTo: DecisionProjectionRow["appliesTo"] & {
    readonly actions?: readonly string[];
    readonly actionScopes?: readonly string[];
  };
};

export type StandingPolicyMatchReason = "explicit_path" | "module_prefix" | "topic_keyword";

export interface StandingPolicyMatch {
  readonly decisionId: string;
  readonly title: string;
  readonly summary: string;
  readonly matchReason: StandingPolicyMatchReason;
  readonly matchReasons: readonly StandingPolicyMatchReason[];
  readonly matchedPaths: readonly string[];
  readonly matchedModules: readonly string[];
  readonly matchedTopics: readonly string[];
}

interface IndexedPolicy {
  readonly row: StandingPolicyIndexRow;
}

export interface StandingPolicyIndex {
  readonly policies: readonly StandingPolicyIndexRow[];
  readonly byPath: ReadonlyMap<string, readonly IndexedPolicy[]>;
  readonly byTopic: ReadonlyMap<string, readonly IndexedPolicy[]>;
  readonly supersededByPath: ReadonlyMap<string, readonly IndexedPolicy[]>;
  readonly supersededByTopic: ReadonlyMap<string, readonly IndexedPolicy[]>;
  readonly byAction: ReadonlyMap<string, readonly IndexedPolicy[]>;
}

export interface ConstitutionDigestEntry {
  readonly decisionId: string;
  readonly title: string;
  readonly summary: string;
  readonly decisionClass: "standing_policy";
  readonly scopes: readonly string[];
}

export interface ConstitutionDigest {
  readonly schema: "constitution-digest/v1";
  readonly groups: readonly {
    readonly category: string;
    readonly scope: string;
    readonly entries: readonly ConstitutionDigestEntry[];
  }[];
  readonly truncated: boolean;
}

export interface ConstitutionDigestOptions {
  readonly limit?: number;
  readonly maxBytes?: number;
}

export function readConstitutionDigest(
  projection: Pick<TaskProjectionQueries, "listDecisions">,
  options: ConstitutionDigestOptions = {},
): ConstitutionDigest {
  const limit = checkedMatchLimit(options.limit);
  const empty = buildConstitutionDigest([], options);
  if (limit === 0) return empty;
  const read = projection.listDecisions({ state: "in_effect", limit: TRACE_SECTION_ROWS, withBody: false });
  return buildConstitutionDigestFromRows(read.decisions, options, read.decisions.length === TRACE_SECTION_ROWS);
}

export interface StandingPolicyDiffMatches {
  readonly hits: readonly StandingPolicyMatch[];
  readonly supersededFiltered: boolean;
  readonly filteredSupersededCount: number;
  readonly truncated: boolean;
}

export interface TracePathResult {
  readonly ok: true;
  readonly path: string;
}

export interface InvalidTracePathResult {
  readonly ok: false;
  readonly code: "invalid_trace_path";
  readonly message: string;
}

export type NormalizedTracePathResult = TracePathResult | InvalidTracePathResult;

const PATH_TOPIC_STOP_WORDS = new Set([
  "application",
  "cli",
  "components",
  "daemon",
  "gui",
  "index",
  "kernel",
  "packages",
  "queries",
  "src",
  "storage",
  "test",
  "tests",
  "tools",
  "types",
]);
const MATCH_REASON_ORDER: readonly StandingPolicyMatchReason[] = ["explicit_path", "module_prefix", "topic_keyword"];
const EMPTY_DIFF_MATCHES: StandingPolicyDiffMatches = Object.freeze({
  hits: Object.freeze([]),
  supersededFiltered: false,
  filteredSupersededCount: 0,
  truncated: false,
});

/** Repository-relative POSIX path. Reject absolute, drive, and parent-relative paths. */
export function normalizeTraceTargetPath(raw: unknown): NormalizedTracePathResult {
  const invalid = (detail: string): InvalidTracePathResult => ({
    ok: false,
    code: "invalid_trace_path",
    message: `Trace path must be a repository-relative path inside the workspace: ${detail}`,
  });
  if (typeof raw !== "string") return invalid("missing path");
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return invalid(JSON.stringify(raw));
  let normalized = normalizeRepoPath(trimmed);
  while (normalized?.startsWith("./")) normalized = normalized.slice(2);
  if (
    normalized === null ||
    normalized === undefined ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return invalid(trimmed);
  return { ok: true, path: normalized };
}

/** Ancestor prefixes a decision's `appliesTo.modules` entry may name for this path, path itself included. */
export function traceModulePrefixes(path: string): readonly string[] {
  const segments = path.split("/");
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

/** Build lookup tables for current standing policies and matching superseded exclusions. */
export function buildStandingPolicyIndex(rows: readonly StandingPolicyIndexRow[]): StandingPolicyIndex {
  const policies: IndexedPolicy[] = [],
    byPath = new Map<string, IndexedPolicy[]>(),
    byTopic = new Map<string, IndexedPolicy[]>(),
    supersededByPath = new Map<string, IndexedPolicy[]>(),
    supersededByTopic = new Map<string, IndexedPolicy[]>(),
    byAction = new Map<string, IndexedPolicy[]>();

  for (const row of rows) {
    if (row.decisionClass !== "standing_policy" || (row.state !== "in_effect" && row.state !== "superseded")) continue;
    const policy = { row },
      modules = normalizeModules(row.appliesTo.modules),
      topics = decisionTopics(row),
      actions = normalizeActions([...(row.appliesTo.actions ?? []), ...(row.appliesTo.actionScopes ?? [])]);
    if (row.state === "in_effect") policies.push(policy);
    const isSuperseded = row.state === "superseded",
      pathIndex = isSuperseded ? supersededByPath : byPath,
      topicIndex = isSuperseded ? supersededByTopic : byTopic;
    for (const module of modules) {
      addToIndex(pathIndex, module, policy);
    }
    for (const topic of topics) addToIndex(topicIndex, topic, policy);
    if (!isSuperseded) for (const action of actions) addToIndex(byAction, action, policy);
  }

  const sortPolicies = (left: IndexedPolicy, right: IndexedPolicy) =>
    compareText(left.row.decisionId, right.row.decisionId);
  for (const index of [byPath, byTopic, supersededByPath, supersededByTopic, byAction]) {
    for (const [key, entries] of index) index.set(key, entries.sort(sortPolicies));
  }
  policies.sort(sortPolicies);
  return {
    policies: policies.map(({ row }) => row),
    byPath,
    byTopic,
    supersededByPath,
    supersededByTopic,
    byAction,
  };
}

/** Match explicit action bindings. `*` binds every action and results are decision-id ordered. */
export function matchStandingPoliciesByAction(
  actionName: string,
  index: StandingPolicyIndex,
  limit = DEFAULT_REVIEW_MAX_DECISIONS,
): readonly StandingPolicyIndexRow[] {
  const action = normalizeAction(actionName);
  const checkedLimit = checkedMatchLimit(limit);
  if (!action || checkedLimit === 0) return [];
  const matches = new Map<string, StandingPolicyIndexRow>();
  for (const key of [action, "*"]) {
    for (const entry of index.byAction.get(key) ?? []) matches.set(entry.row.decisionId, entry.row);
  }
  return [...matches.values()]
    .sort((left, right) => compareText(left.decisionId, right.decisionId))
    .slice(0, checkedLimit);
}

/** Build a deterministic, byte-bounded projection of effective standing policies. */
export function buildConstitutionDigest(
  rows: readonly StandingPolicyIndexRow[],
  options: ConstitutionDigestOptions = {},
): ConstitutionDigest {
  return buildConstitutionDigestFromRows(rows, options, false);
}

function buildConstitutionDigestFromRows(
  rows: readonly StandingPolicyIndexRow[],
  options: ConstitutionDigestOptions,
  sourceTruncated: boolean,
): ConstitutionDigest {
  const limit = checkedMatchLimit(options.limit);
  const maxBytes = checkedByteLimit(options.maxBytes);
  const empty = emptyConstitutionDigest();
  if (utf8Size(empty) > maxBytes) throw new RangeError("maxBytes is too small for a constitution digest.");
  if (rows.length === 0 || limit === 0) return { ...empty, truncated: sourceTruncated };
  const entries = rows
    .filter((row) => row.state === "in_effect" && row.decisionClass === "standing_policy")
    .map((row) => ({
      decisionId: row.decisionId,
      title: row.title,
      summary: row.chosen[0]?.text ?? row.question ?? row.title,
      decisionClass: "standing_policy" as const,
      scopes: [
        ...normalizeModules(row.appliesTo.modules).map((scope) => `module:${scope}`),
        ...row.appliesTo.productLines.map((scope) => `product-line:${scope.trim()}`),
        ...normalizeActions([...(row.appliesTo.actions ?? []), ...(row.appliesTo.actionScopes ?? [])]).map(
          (scope) => `action:${scope}`,
        ),
      ].sort(compareText),
    }))
    .sort(
      (left, right) =>
        compareText(left.decisionClass, right.decisionClass) ||
        compareText(left.scopes[0] ?? "", right.scopes[0] ?? "") ||
        compareText(left.decisionId, right.decisionId),
    )
    .slice(0, limit);
  const effectiveCount = rows.filter(isEffectiveStandingPolicy).length;
  let included: ConstitutionDigestEntry[] = [];
  let truncated = sourceTruncated || entries.length < effectiveCount;
  for (const entry of entries) {
    const next = [...included, entry];
    const candidate = digestGroups(next, truncated);
    if (utf8Size(candidate) > maxBytes) {
      const shortened = fitDigestEntry(entry, [...included], maxBytes, truncated);
      if (shortened === null) {
        truncated = true;
        break;
      }
      included = [...included, shortened];
      truncated = true;
      break;
    }
    included = next;
  }
  let result = digestGroups(included, truncated);
  if (utf8Size(result) > maxBytes) throw new RangeError("maxBytes is too small for a constitution digest.");
  return result;
}

function fitDigestEntry(
  entry: ConstitutionDigestEntry,
  included: readonly ConstitutionDigestEntry[],
  maxBytes: number,
  _truncated: boolean,
): ConstitutionDigestEntry | null {
  let summary = entry.summary;
  while (summary.length > 0) {
    summary = [...summary].slice(0, Math.floor([...summary].length / 2)).join("");
    const candidate = [...included, { ...entry, summary }];
    if (utf8Size(digestGroups(candidate, true)) <= maxBytes) return { ...entry, summary };
  }
  return null;
}

function isEffectiveStandingPolicy(row: StandingPolicyIndexRow): boolean {
  return row.state === "in_effect" && row.decisionClass === "standing_policy";
}

function digestGroups(entries: readonly ConstitutionDigestEntry[], truncated: boolean): ConstitutionDigest {
  const groups = new Map<string, ConstitutionDigestEntry[]>();
  for (const entry of entries) {
    for (const scope of entry.scopes.length === 0 ? ["global"] : entry.scopes) {
      const key = `${entry.decisionClass}\0${scope}`;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
  }
  return {
    schema: "constitution-digest/v1",
    groups: [...groups].sort(([left], [right]) => compareText(left, right)).map(([key, groupEntries]) => {
      const [category, scope] = key.split("\0");
      return { category: category!, scope: scope!, entries: groupEntries };
    }),
    truncated,
  };
}

function emptyConstitutionDigest(): ConstitutionDigest {
  return { schema: "constitution-digest/v1", groups: [], truncated: false };
}

function normalizeActions(actions: readonly string[]): readonly string[] {
  return [
    ...new Set(
      actions.flatMap((action) => {
        const normalized = normalizeAction(action);
        return normalized ? [normalized] : [];
      }),
    ),
  ].sort(compareText);
}

function normalizeAction(action: string): string | null {
  const normalized = action.trim().toLowerCase();
  return normalized.length > 0 && !/[\s\0]/u.test(normalized) ? normalized : null;
}

function checkedByteLimit(value: number | undefined): number {
  if (value === undefined) return 4096;
  return Number.isSafeInteger(value) ? Math.max(0, Math.min(value, 65536)) : 0;
}

function utf8Size(value: ConstitutionDigest): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** Match a normalized or raw diff path set against exact paths, module ancestors, and topic terms. */
export function matchStandingPolicyDiff(
  index: StandingPolicyIndex,
  changedPaths: readonly string[],
  options: {
    readonly limit?: number;
    readonly topicHitsByDecisionId?: ReadonlyMap<string, readonly string[]>;
  } = {},
): StandingPolicyDiffMatches {
  if (changedPaths.length === 0) return EMPTY_DIFF_MATCHES;
  const limit = checkedMatchLimit(options.limit);
  if (!limit) return EMPTY_DIFF_MATCHES;
  const paths = normalizeDiffPaths(changedPaths);
  if (paths.length === 0) return EMPTY_DIFF_MATCHES;
  const activeMatches = new Map<string, MutableStandingPolicyMatch>(),
    supersededMatches = new Set<string>();
  collectPathMatches(index.byPath, paths, activeMatches);
  collectPathMatches(index.supersededByPath, paths, supersededMatches);

  const topics = standingPolicyTopicKeywords(paths);
  collectTopicMatches(index.byTopic, topics, activeMatches);
  collectTopicMatches(index.supersededByTopic, topics, supersededMatches);
  const policiesById = new Map(index.policies.map((policy) => [policy.decisionId, policy] as const));
  for (const [decisionId, hintTopics] of options.topicHitsByDecisionId ?? []) {
    const policy = policiesById.get(decisionId);
    if (policy === undefined) continue;
    const matchedTopics = hintTopics.filter((topic) => topics.includes(topic));
    if (matchedTopics.length === 0) continue;
    addMatchReason(activeMatches, policy, "topic_keyword");
    const match = activeMatches.get(decisionId)!;
    for (const topic of matchedTopics) match.topics.add(topic);
  }

  const allHits = [...activeMatches.values()].map(toStandingPolicyMatch).sort(compareStandingPolicyMatches);
  return {
    hits: allHits.slice(0, limit),
    supersededFiltered: supersededMatches.size > 0,
    filteredSupersededCount: supersededMatches.size,
    truncated: allHits.length > limit,
  };
}

/** Use the default review Decision count as the per-state topic probe budget. */
export function standingPolicyTopicKeywords(paths: readonly string[]): readonly string[] {
  const frequencies = new Map<string, number>();
  for (const path of paths) {
    const normalized = normalizeTraceTargetPath(path);
    if (!normalized.ok) continue;
    for (const word of words(normalized.path)) {
      if (word.length < 3 || PATH_TOPIC_STOP_WORDS.has(word) || /^\d+$/u.test(word)) continue;
      frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    }
  }
  return [...frequencies]
    .sort(
      ([leftWord, leftCount], [rightWord, rightCount]) => rightCount - leftCount || compareText(leftWord, rightWord),
    )
    .slice(0, DEFAULT_REVIEW_MAX_DECISIONS)
    .map(([word]) => word);
}

interface MutableStandingPolicyMatch {
  readonly row: StandingPolicyIndexRow;
  readonly reasons: Set<StandingPolicyMatchReason>;
  readonly paths: Set<string>;
  readonly modules: Set<string>;
  readonly topics: Set<string>;
}

function collectPathMatches(
  index: ReadonlyMap<string, readonly IndexedPolicy[]>,
  paths: readonly string[],
  matches: Map<string, MutableStandingPolicyMatch> | Set<string>,
): void {
  for (const path of paths) {
    for (const prefix of traceModulePrefixes(path)) {
      const exact = prefix === path,
        entries = index.get(prefix) ?? [];
      for (const entry of entries) {
        if (matches instanceof Set) matches.add(entry.row.decisionId);
        else {
          addMatchReason(matches, entry, exact ? "explicit_path" : "module_prefix");
          const match = matches.get(entry.row.decisionId)!;
          match.paths.add(path);
          match.modules.add(prefix);
        }
      }
    }
  }
}

function collectTopicMatches(
  index: ReadonlyMap<string, readonly IndexedPolicy[]>,
  topics: readonly string[],
  matches: Map<string, MutableStandingPolicyMatch> | Set<string>,
): void {
  for (const topic of topics) {
    for (const entry of index.get(topic) ?? []) {
      if (matches instanceof Set) matches.add(entry.row.decisionId);
      else {
        addMatchReason(matches, entry, "topic_keyword");
        matches.get(entry.row.decisionId)!.topics.add(topic);
      }
    }
  }
}

function addMatchReason(
  matches: Map<string, MutableStandingPolicyMatch>,
  entry: IndexedPolicy | StandingPolicyIndexRow,
  reason: StandingPolicyMatchReason,
): void {
  const row = "row" in entry ? entry.row : entry;
  let match = matches.get(row.decisionId);
  if (match === undefined) {
    match = { row, reasons: new Set(), paths: new Set(), modules: new Set(), topics: new Set() };
    matches.set(row.decisionId, match);
  }
  match.reasons.add(reason);
}

function toStandingPolicyMatch(match: MutableStandingPolicyMatch): StandingPolicyMatch {
  const matchReasons = MATCH_REASON_ORDER.filter((reason) => match.reasons.has(reason));
  return {
    decisionId: match.row.decisionId,
    title: match.row.title,
    summary: match.row.chosen[0]?.text ?? match.row.question ?? match.row.title,
    matchReason: matchReasons[0]!,
    matchReasons,
    matchedPaths: [...match.paths].sort(compareText),
    matchedModules: [...match.modules].sort(compareText),
    matchedTopics: [...match.topics].sort(compareText),
  };
}

function compareStandingPolicyMatches(left: StandingPolicyMatch, right: StandingPolicyMatch): number {
  const reasonRank = (reason: StandingPolicyMatchReason) =>
      MATCH_REASON_ORDER.length - MATCH_REASON_ORDER.indexOf(reason),
    moduleSpecificity = (match: StandingPolicyMatch) =>
      Math.max(0, ...match.matchedModules.map((module) => module.split("/").length));
  return (
    reasonRank(right.matchReason) - reasonRank(left.matchReason) ||
    moduleSpecificity(right) - moduleSpecificity(left) ||
    right.matchedTopics.length - left.matchedTopics.length ||
    compareText(left.decisionId, right.decisionId)
  );
}

function normalizeModules(modules: readonly string[]): readonly string[] {
  return [
    ...new Set(
      modules.flatMap((raw) => {
        const normalized = normalizeTraceTargetPath(raw.replace(/[\\/]+$/u, ""));
        return normalized.ok ? [normalized.path] : [];
      }),
    ),
  ].sort(compareText);
}

function decisionTopics(row: StandingPolicyIndexRow): readonly string[] {
  const text = [
    row.title,
    row.question,
    ...row.chosen.map(({ text: chosen }) => chosen),
    ...row.claims.map(({ text: claim }) => claim),
    row.body?.body ?? "",
  ];
  return [...new Set(text.flatMap(words))].sort(compareText);
}

function words(text: string): readonly string[] {
  return (
    text
      .replace(/([\p{Ll}\d])([\p{Lu}])/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function normalizeDiffPaths(paths: readonly string[]): readonly string[] {
  return [
    ...new Set(
      paths.flatMap((path) => {
        const normalized = normalizeTraceTargetPath(path);
        return normalized.ok ? [normalized.path] : [];
      }),
    ),
  ].sort(compareText);
}

function checkedMatchLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_REVIEW_MAX_DECISIONS;
  return Number.isSafeInteger(raw) ? Math.max(0, Math.min(raw, TRACE_SECTION_ROWS)) : 0;
}

function addToIndex(index: Map<string, IndexedPolicy[]>, key: string, entry: IndexedPolicy): void {
  const entries = index.get(key) ?? [];
  entries.push(entry);
  index.set(key, entries);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
