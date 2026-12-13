import { readTaskAncestry } from "@harness-anything/application/internal/task-ancestry-read.ts";
import { readTaskReadSet } from "@harness-anything/application/internal/task-read-set-service.ts";
import { planGoalSummary } from "@harness-anything/application/internal/queries/work-read.ts";
export { planGoalSummary };
import type { DecisionProjectionRow, TaskProjectionQueries, TaskProjectionRead } from "@harness-anything/kernel";
import {
  requireSameProjectionCut,
  type ProjectionCut,
} from "@harness-anything/application/internal/queries/projection-cut.ts";
import {
  extractDeclaredWritePaths,
  extractReferencedCodePaths,
  selectPassiveTraceContext,
  type GitHistoryPort,
  type PassiveTraceSelection,
  type TraceWorktreeCollision,
  type TraceWorktreeCollisionScan,
} from "@harness-anything/application/internal/queries/file-trace-read.ts";
import { normalizeTraceTargetPath } from "@harness-anything/application/internal/queries/standing-policy-index.ts";
import type { CrossTaskSurfaceOverlapRead } from "@harness-anything/application/internal/queries/task-overlap-read.ts";
import { STANDING_POLICY_MAX_BYTES } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";

/**
 * Dispatch-time causal context: the bounded slice of the causal graph a freshly
 * spawned worker needs before it can query anything itself — the goal of the
 * work it belongs to, the decision whose chosen anchor derives the task, and the
 * facts that evidence that decision's load-bearing claims.
 *
 * The block is a `<task-context>` XML fragment whose grammar the
 * task-explainer-html skill documents for consumers: every element is complete
 * on one line, so any subset of detail lines the byte budget sheds still parses.
 * A fixed `<note>` line opens the block whenever facts are served: it is
 * guidance, not sheddable detail, so it never falls to the budget.
 * Text and attribute values are XML-escaped; the canonical ids ride `ref`
 * attributes and the final `<refs>` line. Every field is read from the canonical
 * projection at one verified cut; the block is task data for the worker, never
 * an override of its role or safety instructions. An execution-surface section follows
 * the XML for active derives edges from in-effect chosen decisions; it is outside
 * the background byte budget so truncation cannot shed authorization conditions.
 * Required ancestor plans follow outside the background budget, inline when small and as
 * pinned bounded reads when large. Fleet-edge dispatch fetches
 * the same block from the center's canonical read — a stale mirrored markdown
 * is never summarized as fact.
 *
 * Byte budget: no tokenizer ships in this dependency set, so the block is capped
 * in UTF-8 bytes — a provable hard bound the tests assert on real dispatch
 * captures; byte↔token ratios are deliberately not claimed. Fields render at
 * full length (a truncated clause is worse than an absent one), so the bound
 * falls on whole entries: a greedy fit keeps active collisions and in-effect
 * rejected redlines before lineage, evidence facts and the remaining details. It sheds
 * entries from the far end and names every dropped ref in a closing `<omitted>`
 * line, and the root is marked `truncated="yes"`. The size is measured, not
 * guessed: over the production ledger's 3,053 causal-neighborhood blocks
 * (2026-10-19) the full-length render is 850 B mean, 2,299 B p90, 5,441 B p99,
 * 17,229 B max — 8 KiB keeps 3,051 of them intact and bounds the two outliers
 * with an omission note. Canonical refs are never truncated away — the fixed
 * lookup guidance every task-bound mission carries (see taskQueryGuidance)
 * directs the worker to task-scoped reads and the owner for any missing
 * cross-task details; the block does not grant query permissions.
 */
export const CAUSAL_CONTEXT_MAX_BYTES = 8192;
export { STANDING_POLICY_MAX_BYTES };

const MAX_DECISIONS = 2,
  MAX_FACTS = 5,
  MAX_EVIDENCE_ANCHORS = 6,
  /** dec_9979850C7CE87C17271D78E4D1 CH3: passive reverse-trace tail caps. */
  MAX_TRACE_DECISIONS = 2,
  MAX_TRACE_FACTS = 3,
  STANDING_SCAN_PAGE_SIZE = 200,
  ROOT_OPEN = "<task-context>",
  TRUNCATED_OPEN = '<task-context truncated="yes">',
  ROOT_CLOSE = "</task-context>",
  /** dec_BB2BCE9F995CD3A126E2918734 CH4: facts arrive named with the commit and time they
   * were recorded against, so the reader is told up front they are historical observations. */
  FACTS_NOTE = "<note>fact 是历史观察，涉及代码时以现场为准。</note>";

/** One detail line and the entity whose content it renders, so budget shedding can name what it dropped. */
interface DetailLine {
  readonly line: string;
  readonly ref: string;
}

export function assembleTaskCausalContext(input: {
  readonly projection: TaskProjectionQueries;
  readonly taskId: string;
  /** Caller-supplied raw task read on the same projection cut to avoid redundant `projection.read` hops. */
  readonly taskRead?: TaskProjectionRead;
  /**
   * Host read and local dispatch entries pass their Git port (or null without a source worktree) to
   * add the passive reverse trace of the task plan's code paths; the handoff store passes nothing
   * and stays free of Git and of the extra reads (dec_9979850C7CE87C17271D78E4D1 CH1).
   */
  readonly gitHistory?: GitHistoryPort | null;
}): string | null {
  const { projection, taskId } = input,
    ancestry = readTaskAncestry(projection, taskId),
    readSet = readTaskReadSet(projection, taskId, ancestry),
    ancestors = ancestry.rows,
    reads: ProjectionCut[] = [
      projection.readCut(),
      ...ancestry.reads,
      ...(input.taskRead === undefined ? [] : [input.taskRead]),
    ];
  if (readSet.blocked) {
    throw Object.assign(new Error(readSet.blockedReasons.map((reason) => reason.detail).join(" ")), {
      code: "content_not_ready",
    });
  }
  const inheritedPlans = new Map<
    string,
    { body: string; path: string; revision: number; sha256: string; size: number }
  >();
  for (const entry of readSet.entries) {
    if (entry.whyIncluded.source !== "ancestor") continue;
    const path = entry.locator!;
    const plan = projection.readDocument(path);
    reads.push(plan);
    if (plan.document === null || plan.status !== "ready" || plan.watermark < plan.sourceRevision) {
      throw Object.assign(new Error(`Required ancestor plan is unavailable: ${path}`), { code: "content_not_ready" });
    }
    inheritedPlans.set(entry.entityRef, {
      body: plan.document.body,
      path,
      revision: plan.document.workspaceRevision,
      sha256: plan.document.blobSha256,
      size: plan.document.size,
    });
  }
  const parent = ancestors[0] ?? null,
    work = ancestors.find((row) => row.taskClass === "work") ?? ancestors.at(-1) ?? null,
    derives = projection.readTaskRelationsByTargets([`task/${taskId}`], "derives");
  reads.push(derives);
  const derivingAnchor = new Map<string, string>(),
    decisionIds: string[] = [];
  for (const edge of derives.rows) {
    if (edge.state !== "active" || edge.direction !== "directed") continue;
    const anchor = /^decision\/([^/]+)\/([^/]+)$/u.exec(edge.sourceRef);
    if (anchor === null) continue;
    derivingAnchor.set(anchor[1]!, anchor[2]!);
    if (!decisionIds.includes(anchor[1]!)) decisionIds.push(anchor[1]!);
  }
  const decisionRead = decisionIds.length === 0 ? null : projection.readDecisions(decisionIds);
  if (decisionRead !== null) reads.push(decisionRead);
  const decisions = new Map((decisionRead?.decisions ?? []).map((row) => [row.decisionId, row] as const)),
    factRefs: string[] = [];
  for (const decisionId of decisionIds.slice(0, MAX_DECISIONS)) {
    const decision = decisions.get(decisionId);
    if (decision === undefined) continue;
    const anchors = [
      ...decision.claims.filter((claim) => claim.loadBearing),
      ...decision.claims.filter((claim) => !claim.loadBearing),
    ].slice(0, MAX_EVIDENCE_ANCHORS);
    for (const claim of anchors) {
      if (factRefs.length >= MAX_FACTS) break;
      const read = projection.readRelationQuery({
        source: `decision/${decisionId}/${claim.id}`,
        relationType: "evidenced-by",
        state: "active",
        limit: MAX_FACTS,
      });
      reads.push(read);
      for (const edge of read.rows)
        if (edge.targetRef.startsWith("fact/") && !factRefs.includes(edge.targetRef)) factRefs.push(edge.targetRef);
    }
  }
  const factRead = factRefs.length === 0 ? null : projection.searchFacts({ refs: factRefs.slice(0, MAX_FACTS) });
  if (factRead !== null) reads.push(factRead);
  const facts = new Map((factRead?.facts ?? []).map((row) => [row.ref, row] as const));
  // Archived Facts stay in the ledger but leave the agent-facing retrieval surface: neither
  // their statements nor their refs belong in the injected block.
  const servedFactRefs = factRefs.filter((ref) => facts.get(ref)?.archived !== true);
  const workPlan = work === null ? undefined : inheritedPlans.get(`task/${work.taskId}`),
    workGoal = workPlan === undefined ? null : planGoalSummary(workPlan.body),
    effectiveStandingPolicies = listEffectiveStandingPolicies(projection, reads);
  let cachedPlanBody: string | null | undefined,
    cachedSelfPackagePath: string | null | undefined = ancestry.packagePath ?? input.taskRead?.packagePath ?? null;
  const readSelfPlanBody = (): string | null => {
    if (cachedPlanBody !== undefined) return cachedPlanBody;
    if (cachedSelfPackagePath === null) {
      const self = projection.readTaskIndex({ taskIds: [taskId] });
      reads.push(self);
      cachedSelfPackagePath = self.rows.find((row) => row.taskId === taskId)?.packagePath ?? null;
    }
    if (cachedSelfPackagePath === null || typeof projection.readDocument !== "function") {
      cachedPlanBody = null;
      return null;
    }
    const plan = projection.readDocument(`${cachedSelfPackagePath}/task_plan.md`);
    reads.push(plan);
    cachedPlanBody = plan.document?.body ?? null;
    return cachedPlanBody;
  };
  const standingMatch =
    effectiveStandingPolicies.length === 0
      ? { kept: [] as DetailLine[], keptRefs: [] as string[], omitted: [] as string[] }
      : selectStandingPolicies(
          projection,
          taskId,
          effectiveStandingPolicies,
          readSelfPlanBody(),
          [...(decisionRead?.decisions ?? [])],
          reads,
          input.taskRead,
        );
  const passive =
    input.gitHistory === undefined
      ? null
      : readPassiveTrace(
          projection,
          taskId,
          input.gitHistory,
          decisionIds.slice(0, MAX_DECISIONS),
          servedFactRefs,
          reads,
          readSelfPlanBody(),
        );
  requireSameProjectionCut("dispatch causal context", reads);
  if (
    work === null &&
    parent === null &&
    decisionIds.length === 0 &&
    standingMatch.keptRefs.length === 0 &&
    standingMatch.omitted.length === 0 &&
    (passive === null || passive.decisions.length + passive.facts.length + passive.collisions.length === 0)
  )
    return null;
  // Priority order is relation distance from the dispatched task: identity lines first,
  // then the first deriving decision's header, chosen anchor and load-bearing claims,
  // then the evidence layer — a fat work title can never starve the facts of all
  // budget. The remaining decisions, the work goal and the framing question are detail
  // tails the greedy fit sheds first.
  const traceLines = passive === null ? null : passiveTraceLines(passive),
    details: DetailLine[] = [...(traceLines?.priority ?? [])],
    tails: DetailLine[] = [];
  // The refs line already carries every canonical id, so identity lines stay
  // title-only — repeating the id in an attribute would spend budget twice.
  if (work !== null)
    details.push(detail(`task/${work.taskId}`, `<work ref="task/${work.taskId}">${xmlText(work.title)}</work>`));
  if (parent !== null && parent.taskId !== work?.taskId)
    details.push(
      detail(`task/${parent.taskId}`, `<parent ref="task/${parent.taskId}">${xmlText(parent.title)}</parent>`),
    );
  const decisionBlocks: DetailLine[][] = [];
  for (const decisionId of decisionIds.slice(0, MAX_DECISIONS)) {
    const decision = decisions.get(decisionId);
    if (decision === undefined) continue;
    const block = [
        detail(`decision/${decisionId}`, `<decision ref="decision/${decisionId}" title="${xmlText(decision.title)}"/>`),
      ],
      anchorId = derivingAnchor.get(decisionId),
      chosen = decision.chosen.find((entry) => entry.id === anchorId) ?? decision.chosen[0],
      claims = decision.claims.filter((claim) => claim.loadBearing);
    if (chosen !== undefined) {
      const summary = chosen.rationale ? `${chosen.text} — ${chosen.rationale}` : chosen.text;
      block.push(
        detail(
          `decision/${decisionId}`,
          `<chosen ref="decision/${decisionId}" anchor="${chosen.id}">${xmlText(summary)}</chosen>`,
        ),
      );
    }
    if (claims.length > 0)
      block.push(
        detail(
          `decision/${decisionId}`,
          `<claims ref="decision/${decisionId}">${xmlText(claims.map((claim) => `${claim.id} ${claim.text}`).join("; "))}</claims>`,
        ),
      );
    if (decision.question.trim())
      tails.push(
        detail(
          `decision/${decisionId}`,
          `<question ref="decision/${decisionId}">${xmlText(decision.question)}</question>`,
        ),
      );
    decisionBlocks.push(block);
  }
  details.push(...(decisionBlocks[0] ?? []));
  const factLines = servedFactRefs.slice(0, MAX_FACTS).map((ref) => {
    const fact = facts.get(ref);
    return detail(
      ref,
      `<fact ref="${ref}">${
        fact === undefined
          ? "(statement not projected at this cut)"
          : `${xmlText(fact.statement)} (src:${xmlText(fact.evidenceSource)}${
              fact.observedCommit === undefined
                ? ""
                : `; recorded ${fact.occurredAt} @ ${fact.observedCommit.slice(0, 8)}`
            })`
      }</fact>`,
    );
  });
  details.push(...factLines);
  if (workGoal !== null && work !== null)
    tails.unshift(detail(`task/${work.taskId}`, `<goal ref="task/${work.taskId}">${xmlText(workGoal)}</goal>`));
  details.push(...(decisionBlocks[1] ?? []), ...standingMatch.kept, ...tails);
  if (traceLines !== null) details.push(...traceLines.tail);
  const refs = [
    ...new Set([
      ...(work === null ? [] : [`task/${work.taskId}`]),
      ...(parent === null || parent.taskId === work?.taskId ? [] : [`task/${parent.taskId}`]),
      ...decisionIds.slice(0, MAX_DECISIONS).map((decisionId) => `decision/${decisionId}`),
      ...servedFactRefs,
      ...(passive?.decisions.map((decision) => `decision/${decision.decisionId}`) ?? []),
      ...(passive?.facts.map((fact) => fact.ref) ?? []),
      ...(passive?.collisions.map(({ taskId }) => `task/${taskId}`) ?? []),
      ...standingMatch.keptRefs,
    ]),
  ];
  const deferredPolicyRefs = standingMatch.omitted.filter((ref) => !refs.includes(ref));
  const authorization = decisionExecutionSurface(decisionRead?.decisions ?? [], derives.rows),
    factsNote = servedFactRefs.length > 0 || (passive?.facts.length ?? 0) > 0 ? FACTS_NOTE : null;
  let remainingInlineBytes = 16 * 1024;
  const inherited = ancestors
    .slice()
    .reverse()
    .map((row) => {
      const plan = inheritedPlans.get(`task/${row.taskId}`)!;
      const source = `task/${row.taskId} — ${plan.path}; revision=${String(plan.revision)}; sha256=${plan.sha256}; watermark=${String(reads[0]!.watermark)}`;
      const bytes = Buffer.byteLength(plan.body, "utf8");
      if (bytes <= remainingInlineBytes) {
        remainingInlineBytes -= bytes;
        return `${source}\n\n${plan.body}`;
      }
      return (
        `${source}; bytes=${String(plan.size)}\n此计划超出内联限额，执行受约束动作之前必须按字节分片读取并拼接全文：` +
        `ha doc show --path <上述路径> --raw --offset <偏移> --length <1至65536> ` +
        `--content-sha256 ${plan.sha256} --content-revision ${String(plan.revision)}。` +
        `从偏移 0 连续读取至 ${String(plan.size)} 字节，校验拼接结果的 SHA-256 等于 ${plan.sha256}，再读取保存的全文；` +
        "任何分片读取失败或摘要不符时停止并重新派工。"
      );
    });
  return [
    renderWithinBudget(
      details,
      refs,
      factsNote,
      standingMatch.omitted.length > 0,
      standingMatch.omitted,
      deferredPolicyRefs,
    ),
    ...(authorization === null ? [] : [authorization]),
    ...(inherited.length === 0
      ? []
      : [
          "# 继承的任务与 Work 约束 / Inherited constraints\n系统和权限边界优先，生效治理决策为依据；按祖先顺序保留原文，子任务只能收窄限制，扩大权限须有明确授权。冲突须明确报告，不能以较后文字覆盖上层约束。",
          ...inherited,
        ]),
  ].join("\n\n");
}

/** Current deriving decisions supply authority; gate-file changes are declared for merge review. */
function decisionExecutionSurface(
  decisions: readonly DecisionProjectionRow[],
  derives: ReturnType<TaskProjectionQueries["readTaskRelationsByTargets"]>["rows"],
): string | null {
  const sources: string[] = [];
  for (const decision of decisions) {
    if (decision.state !== "in_effect") continue;
    const chosen = decision.chosen.filter((entry) =>
      derives.some(
        (edge) =>
          edge.state === "active" &&
          edge.direction === "directed" &&
          edge.sourceRef === `decision/${decision.decisionId}/${entry.id}`,
      ),
    );
    if (chosen.length === 0) continue;
    sources.push(
      ...chosen.map(
        (entry) =>
          `来源 / Source: decision/${decision.decisionId}/${entry.id}; state=${decision.state}\n` +
          `标题 / Title: ${plainField(decision.title, 240)}\n` +
          `Chosen: ${plainField(entry.rationale ? `${entry.text} — ${entry.rationale}` : entry.text, 600)}`,
      ),
      `Claims: ${plainField(
        decision.claims
          .filter((claim) => claim.loadBearing)
          .map((claim) => `${claim.id} ${claim.text}`)
          .join("; "),
        600,
      )}`,
    );
  }
  if (sources.length === 0) return null;
  return [
    "# 本任务授权范围 / Decision-Derived Execution Surface",
    ...sources,
    "决策条款写到的面按条款做；条款没写到的门禁文件改动照做，在 closeout 和 PR 治理声明里逐个列出，" +
      "引用决策 id、保留并补齐负例；没有决策依据的写明‘需要业主授权’。" +
      "宿主访问、秘密值与对外发布的边界以 Harness Execution Discipline 节为准。" +
      " This section grants no additional daemon command or ledger permissions.",
  ].join("\n\n");
}

/** The task's own plan names the code paths; their reverse trace joins the same verified cut. */
function readPassiveTrace(
  projection: TaskProjectionQueries,
  taskId: string,
  gitHistory: GitHistoryPort | null,
  forwardDecisionIds: readonly string[],
  forwardFactRefs: readonly string[],
  reads: ProjectionCut[],
  planBody: string | null,
): PassiveTraceSelection | null {
  if (planBody === null) return null;
  const selection = selectPassiveTraceContext({
    projection,
    taskId,
    planBody,
    gitHistory,
    excludeDecisionIds: forwardDecisionIds,
    excludeFactRefs: forwardFactRefs,
    maxDecisions: MAX_TRACE_DECISIONS,
    maxFacts: MAX_TRACE_FACTS,
  });
  if (selection !== null) reads.push(...selection.reads);
  return selection;
}

const STANDING_NON_CODE_PREFIXES = [
  "http://",
  "https://",
  "harness/",
  ".harness/",
  "tasks/",
  "decisions/",
  "facts/",
  "artifacts/",
  "decision/",
  "task/",
  "fact/",
];
const FORBIDDEN_SCOPE_CLAUSE =
  /硬红线|严禁|禁区|禁改|不得|不允许|禁止|不要(?:改|动|写|编辑|触碰)|勿(?:改|动|写)|\b(?:forbidden|out of scope|do not (?:modify|edit|change|touch|write)|must not (?:modify|edit|change|touch|write))\b/iu;
const POSITIVE_SCOPE_CLAUSE =
  /新增|创建|新建|添加|修改|编辑|更新|实现|写入|调整|删除|重构|只写|仅改|仅限|\b(?:add|create|edit|modify|update|implement|write|change|touch|refactor)\b/iu;

function listEffectiveStandingPolicies(
  projection: TaskProjectionQueries,
  reads: ProjectionCut[],
): readonly DecisionProjectionRow[] {
  if (typeof projection.listDecisions !== "function") return [];
  const rows: DecisionProjectionRow[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = projection.listDecisions({
      state: "in_effect",
      decisionClass: "standing_policy",
      withBody: false,
      withRelations: false,
      limit: STANDING_SCAN_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    reads.push(page);
    for (const row of page.decisions) {
      if (row.state === "in_effect" && row.decisionClass === "standing_policy") rows.push(row);
    }
    const nextCursor = page.page?.nextCursor ?? null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return rows;
}

/** Extract non-forbidden repository target paths and module directories from a plan and task metadata. */
function collectTaskScope(
  projection: TaskProjectionQueries,
  taskId: string,
  planBody: string | null,
  derivingDecisions: readonly DecisionProjectionRow[],
  reads: ProjectionCut[],
  providedTaskRead?: TaskProjectionRead,
): {
  readonly paths: readonly string[];
  readonly declaredDirs: readonly string[];
  readonly productLines: ReadonlySet<string>;
} {
  const pathSet = new Set<string>(),
    declaredDirSet = new Set<string>(),
    addPath = (raw: string, isDirHint = false) => {
      const cleaned = raw.trim().replace(/[\\/]+$/u, "");
      if (!cleaned) return;
      const normalized = normalizeTraceTargetPath(cleaned);
      if (!normalized.ok) return;
      if (STANDING_NON_CODE_PREFIXES.some((prefix) => `${normalized.path}/`.toLowerCase().startsWith(prefix))) return;
      pathSet.add(normalized.path);
      if (isDirHint || raw.trim().endsWith("/")) declaredDirSet.add(normalized.path);
    };
  if (planBody !== null) {
    const allowedMarkdown = stripForbiddenPlanClauses(planBody);
    for (const entry of extractDeclaredWritePaths(allowedMarkdown, 20)) addPath(entry, entry.endsWith("/"));
    for (const entry of extractReferencedCodePaths(allowedMarkdown, 20)) addPath(entry, false);
    for (const token of extractNonForbiddenModuleTokens(allowedMarkdown)) addPath(token, true);
  }
  const taskRead =
    providedTaskRead ?? (typeof projection.read === "function" ? projection.read(taskId, false, false) : null);
  if (taskRead !== null) {
    if (providedTaskRead === undefined) reads.push(taskRead);
    const meta = taskRead.snapshot.task?.metadata;
    if (meta) {
      for (const surface of meta.surfaces ?? []) addPath(surface, false);
      if (typeof meta.moduleKey === "string" && meta.moduleKey.trim()) addPath(meta.moduleKey, true);
    }
  }
  const productLines = new Set<string>();
  for (const decision of derivingDecisions) {
    for (const pl of decision.appliesTo?.productLines ?? []) {
      const trimmed = pl.trim();
      if (trimmed) productLines.add(trimmed);
    }
  }
  return { paths: [...pathSet], declaredDirs: [...declaredDirSet], productLines };
}

/** Remove forbidden sections/clauses (e.g. 硬红线 / 严禁修改) so forbidden paths do not trigger scope hits while keeping positive clauses on the same line. */
function stripForbiddenPlanClauses(markdown: string): string {
  const kept: string[] = [];
  let fence: string | undefined;
  let forbiddenHeadingDepth: number | undefined;
  let forbiddenListIndent: number | undefined;
  for (const line of markdown.split(/\r?\n/u)) {
    const marker = /^\s{0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
    if (marker !== undefined && fence === undefined) {
      fence = marker;
      if (forbiddenHeadingDepth === undefined && forbiddenListIndent === undefined) kept.push(line);
      continue;
    }
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && /^\s{0,3}[\x60~]+\s*$/u.test(line)) fence = undefined;
      if (forbiddenHeadingDepth === undefined && forbiddenListIndent === undefined) kept.push(line);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading !== null) {
      forbiddenListIndent = undefined;
      const depth = heading[1]!.length;
      if (forbiddenHeadingDepth !== undefined && depth <= forbiddenHeadingDepth) forbiddenHeadingDepth = undefined;
      if (FORBIDDEN_SCOPE_CLAUSE.test(heading[2]!)) forbiddenHeadingDepth ??= depth;
      if (forbiddenHeadingDepth === undefined) kept.push(line);
      continue;
    }
    if (forbiddenHeadingDepth !== undefined) continue;
    const indent = /^\s*/u.exec(line)![0].length;
    if (forbiddenListIndent !== undefined && (line.trim() === "" || indent > forbiddenListIndent)) continue;
    forbiddenListIndent = undefined;
    const cleaned = stripForbiddenLineClauses(line);
    if (cleaned.length === 0) {
      if (/^\s*(?:[-+*]|\d+[.)])\s+/u.test(line)) forbiddenListIndent = indent;
      continue;
    }
    kept.push(cleaned);
  }
  return kept.join("\n");
}

function stripForbiddenLineClauses(line: string): string {
  const prose = line.replace(/\x60[^\x60]*\x60/gu, (code) => " ".repeat(code.length));
  const tokens = [
    ...[...prose.matchAll(/[;；。]|\bbut\b|但(?:是)?|\bhowever\b|不过|然而/giu)].map((match) => ({
      index: match.index,
      length: match[0].length,
      kind: "strong" as const,
    })),
    ...[
      ...prose.matchAll(
        /\s+(?:and|while)\s+(?=(?:do\s+not|must\s+not|never|forbidden|out\s+of\s+scope)\b)|(?:并|且)\s*(?=硬红线|严禁|禁止|不得|不允许|禁改|不要|勿)/giu,
      ),
    ].map((match) => ({
      index: match.index,
      length: match[0].length,
      kind: "strong" as const,
    })),
    ...[
      ...prose.matchAll(
        /[,，]|[（(](?=[^）)]*(?:硬红线|严禁|禁区|禁改|不得|不允许|禁止|不要|勿|forbidden|out of scope|do not|must not))/giu,
      ),
    ].map((match) => ({
      index: match.index,
      length: match[0].length,
      kind: "weak" as const,
    })),
  ].sort((left, right) => left.index - right.index);

  if (tokens.length === 0) return FORBIDDEN_SCOPE_CLAUSE.test(prose) ? "" : line;

  const keptParts: string[] = [];
  let start = 0;
  let inForbidden = false;
  let lastEnd = 0;
  for (const separator of tokens) {
    if (separator.index < lastEnd) continue;
    const rawSegment = line.slice(start, separator.index);
    const proseSegment = prose.slice(start, separator.index);
    if (FORBIDDEN_SCOPE_CLAUSE.test(proseSegment)) {
      inForbidden = true;
    } else if (!inForbidden || POSITIVE_SCOPE_CLAUSE.test(proseSegment)) {
      inForbidden = false;
      if (rawSegment.trim()) keptParts.push(rawSegment.trim());
    }
    start = separator.index + separator.length;
    lastEnd = start;
    if (separator.kind === "strong") inForbidden = false;
  }
  const tailRaw = line.slice(start);
  const tailProse = prose.slice(start);
  if (!FORBIDDEN_SCOPE_CLAUSE.test(tailProse) && (!inForbidden || POSITIVE_SCOPE_CLAUSE.test(tailProse))) {
    if (tailRaw.trim()) keptParts.push(tailRaw.trim());
  }
  return keptParts.join(" ");
}

/** Bare multi-segment module tokens (e.g. `packages/connectors`) outside forbidden clauses. */
function extractNonForbiddenModuleTokens(markdown: string): readonly string[] {
  const found = new Set<string>();
  for (const line of markdown.split(/\r?\n/u)) {
    for (const match of line.matchAll(
      /(?<![\p{L}\p{N}_./\\:@-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?![\p{L}\p{N}_./\\:@-])/gu,
    )) {
      const token = match[1]!;
      if (/^(?:application|text|image|audio|video)\//iu.test(token)) continue;
      found.add(token);
      if (found.size >= 20) return [...found];
    }
  }
  return [...found];
}

interface MatchedStandingPolicy {
  readonly row: DecisionProjectionRow;
  readonly rank: number;
  readonly specificity: number;
  readonly hasRedline: boolean;
  readonly scopeLabel: string;
}

function selectStandingPolicies(
  projection: TaskProjectionQueries,
  taskId: string,
  candidates: readonly DecisionProjectionRow[],
  planBody: string | null,
  derivingDecisions: readonly DecisionProjectionRow[],
  reads: ProjectionCut[],
  providedTaskRead?: TaskProjectionRead,
): { readonly kept: DetailLine[]; readonly keptRefs: string[]; readonly omitted: string[] } {
  const scope = collectTaskScope(projection, taskId, planBody, derivingDecisions, reads, providedTaskRead),
    matched: MatchedStandingPolicy[] = [];
  for (const row of candidates) {
    if (row.state !== "in_effect" || row.decisionClass !== "standing_policy") continue;
    const hit = matchStandingPolicyScope(row, scope);
    if (hit !== null) matched.push(hit);
  }
  matched.sort(
    (left, right) =>
      right.rank - left.rank ||
      right.specificity - left.specificity ||
      Number(right.hasRedline) - Number(left.hasRedline) ||
      (left.row.decisionId < right.row.decisionId ? -1 : left.row.decisionId > right.row.decisionId ? 1 : 0),
  );
  const kept: DetailLine[] = [],
    keptRefs: string[] = [],
    omitted: string[] = [];
  let usedBytes = 0;
  for (const item of matched) {
    const ref = `decision/${item.row.decisionId}`;
    const line = renderStandingPolicyLine(item);
    const cost = byteLength(line) + 1;
    if (usedBytes + cost > STANDING_POLICY_MAX_BYTES) {
      omitted.push(ref);
      continue;
    }
    kept.push(detail(ref, line));
    keptRefs.push(ref);
    usedBytes += cost;
  }
  return { kept, keptRefs, omitted };
}

function matchStandingPolicyScope(
  row: DecisionProjectionRow,
  scope: {
    readonly paths: readonly string[];
    readonly declaredDirs: readonly string[];
    readonly productLines: ReadonlySet<string>;
  },
): MatchedStandingPolicy | null {
  let best: { rank: number; specificity: number; scopeLabel: string } | null = null;
  const consider = (rank: number, specificity: number, scopeLabel: string) => {
    if (best === null || rank > best.rank || (rank === best.rank && specificity > best.specificity)) {
      best = { rank, specificity, scopeLabel };
    }
  };
  for (const rawModule of row.appliesTo.modules) {
    const mod = rawModule.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (!mod) continue;
    if (mod === "*" || mod === "**") {
      consider(1, 0, mod);
      continue;
    }
    const globMatch = /^(.*)\/\*{1,2}$/u.exec(mod);
    if (globMatch !== null) {
      const prefix = globMatch[1]!;
      if (scope.paths.some((target) => target === prefix || target.startsWith(`${prefix}/`))) {
        consider(3, prefix.split("/").length, mod);
      }
      continue;
    }
    const normalized = normalizeTraceTargetPath(mod);
    const targetPrefix = normalized.ok ? normalized.path : mod;
    for (const target of scope.paths) {
      if (target === targetPrefix) {
        consider(4, targetPrefix.split("/").length, mod);
      } else if (target.startsWith(`${targetPrefix}/`)) {
        consider(3, targetPrefix.split("/").length, mod);
      }
    }
    for (const dir of scope.declaredDirs) {
      if (targetPrefix.startsWith(`${dir}/`)) {
        consider(3, dir.split("/").length, mod);
      }
    }
  }
  for (const rawPl of row.appliesTo.productLines) {
    const pl = rawPl.trim();
    if (!pl) continue;
    if (pl === "*") consider(1, 0, "product-line:*");
    else if (scope.productLines.has(pl)) consider(2, 1, `product-line:${pl}`);
  }
  const actions = (row.appliesTo as { readonly actions?: readonly string[] }).actions ?? [];
  if (actions.some((action) => action.trim() === "*")) consider(1, 0, "action:*");
  if (best === null) return null;
  return {
    row,
    rank: (best as { rank: number }).rank,
    specificity: (best as { specificity: number }).specificity,
    hasRedline: row.rejected.some((entry) => entry.whyNot.trim() !== ""),
    scopeLabel: (best as { scopeLabel: string }).scopeLabel,
  };
}

function renderStandingPolicyLine(item: MatchedStandingPolicy): string {
  const { row, scopeLabel } = item,
    ref = `decision/${xmlText(row.decisionId)}`,
    scopeAttr = xmlText(plainField(scopeLabel, 80)),
    chosen = row.chosen[0],
    chosenSummary = chosen
      ? plainField(chosen.rationale ? `${chosen.text} — ${chosen.rationale}` : chosen.text, 420)
      : plainField(row.title, 240),
    rejected = row.rejected.find((entry) => entry.whyNot.trim() !== "") ?? row.rejected[0],
    prohibition = rejected
      ? plainField(rejected.whyNot.trim() ? `${rejected.text}（${rejected.whyNot}）` : rejected.text, 240)
      : "",
    body = prohibition ? `${chosenSummary} | 禁令: ${prohibition}` : chosenSummary,
    prefix = `<standing-policy ref="${ref}" scope="${scopeAttr}">`,
    suffix = "</standing-policy>";
  const maxLineBytes = STANDING_POLICY_MAX_BYTES - 1;
  let rendered = `${prefix}${xmlText(body)}${suffix}`;
  if (byteLength(rendered) > maxLineBytes) {
    const maxBodyBytes = Math.max(32, maxLineBytes - byteLength(prefix) - byteLength(suffix));
    let clamped = plainField(body, maxBodyBytes);
    rendered = `${prefix}${xmlText(clamped)}${suffix}`;
    while (byteLength(rendered) > maxLineBytes && clamped.length > 1) {
      clamped = plainField(clamped.slice(0, -2), Math.max(1, Math.floor(byteLength(clamped) * 0.75)));
      rendered = `${prefix}${xmlText(clamped)}${suffix}`;
    }
  }
  return rendered;
}

/** Every passive line names the plan path that produced it. */
function passiveTraceLines(passive: PassiveTraceSelection): { priority: DetailLine[]; tail: DetailLine[] } {
  const priority: DetailLine[] = [],
    tail: DetailLine[] = [],
    tracePath = (paths: readonly string[]) => xmlText(paths[0] ?? passive.paths[0] ?? "");
  for (const decision of passive.decisions) {
    const ref = `decision/${decision.decisionId}`,
      path = tracePath(decision.tracePaths);
    for (const option of decision.rejected)
      if (option.whyNot.trim())
        priority.push(
          detail(
            ref,
            `<redline ref="${ref}/${xmlText(option.id)}" trace-path="${path}">${xmlText(`${option.summary} — Why Not: ${option.whyNot}`)}</redline>`,
          ),
        );
    tail.push(
      detail(
        ref,
        `<governs ref="${ref}" trace-path="${path}" title="${xmlText(decision.title)}">${xmlText(decision.summary)}</governs>`,
      ),
    );
  }
  for (const fact of passive.facts)
    tail.push(
      detail(
        fact.ref,
        `<anchored ref="${fact.ref}" trace-path="${tracePath(fact.tracePaths)}">${xmlText(fact.summary)} (src:${xmlText(fact.evidenceSource)})</anchored>`,
      ),
    );
  return {
    priority: [...worktreeScanWarning(passive.worktreeScan), ...priority, ...collisionLines(passive.collisions)],
    tail,
  };
}

function worktreeScanWarning(
  scan: Pick<TraceWorktreeCollisionScan, "notScannedWorktrees" | "truncated">,
): DetailLine[] {
  if (!scan.truncated) return [];
  const ref = "worktree-scan";
  return [
    detail(
      ref,
      `<warning ref="${ref}" not-scanned="${String(scan.notScannedWorktrees)}">` +
        `Dirty worktree scan was truncated. ${String(scan.notScannedWorktrees)} managed worktrees were not scanned.` +
        "</warning>",
    ),
  ];
}

function collisionLines(collisions: readonly (TraceWorktreeCollision & { matchReason?: string })[]): DetailLine[] {
  return collisions.flatMap(({ taskId, tracePaths, matchReason }) => {
    const ref = `task/${taskId}`,
      warning =
        matchReason === "branch_diff"
          ? "Active task branch has unmerged commits."
          : "Active worktree has uncommitted changes.";
    return tracePaths.map((target) =>
      detail(ref, `<collision ref="${ref}" trace-path="${escapeXml(target)}">${warning}</collision>`),
    );
  });
}

/** Edge dispatch receives canonical causal prose from the center, then adds edge-local Git evidence. */
export function withLocalWorktreeCollisions(context: string | null, scan: TraceWorktreeCollisionScan): string | null {
  if (scan.collisions.length === 0 && !scan.truncated) return context;
  const warnings = [...worktreeScanWarning(scan), ...collisionLines(scan.collisions)],
    end = context?.indexOf(`\n${ROOT_CLOSE}`) ?? -1;
  if (end < 0 || context === null || !/^<task-context(?: truncated="yes")?>\n/u.test(context)) {
    const block = renderWithinBudget(warnings, [...new Set(warnings.map(({ ref }) => ref))], null);
    return context === null ? block : `${block}\n\n${context}`;
  }
  const [open, ...lines] = context.slice(0, end).split("\n"),
    refs =
      lines
        .find((line) => line.startsWith("<refs>"))
        ?.slice(6, -7)
        .split(" ")
        .filter((token) => Boolean(token) && token !== "…") ?? [],
    omitted =
      lines
        .find((line) => line.startsWith("<omitted>"))
        ?.slice(9, -10)
        .split(" ")
        .filter(Boolean) ?? [],
    kept = lines.flatMap((line) => {
      const ref = /^<[a-z-]+ ref="([^"]+)"/u.exec(line)?.[1];
      return ref === undefined ? [] : [detail(ref, line)];
    }),
    details = [
      ...worktreeScanWarning(scan),
      ...kept.filter(({ line }) => line.startsWith("<redline ")),
      ...warnings.filter(({ line }) => !line.startsWith("<warning ")),
      ...kept.filter(({ line }) => !line.startsWith("<redline ")),
    ],
    partitioned = partitionContextRefs([...refs, ...warnings.map(({ ref }) => ref)], details),
    block = renderWithinBudget(
      details,
      partitioned.coreRefs,
      lines.find((line) => line.startsWith("<note>")) ?? null,
      open === TRUNCATED_OPEN,
      omitted,
      partitioned.deferredRefs,
    );
  return block + context.slice(end + 1 + ROOT_CLOSE.length);
}

/** Add bounded center-projection overlap evidence without changing the dispatch admission decision. */
export function withCrossTaskSurfaceOverlaps(context: string | null, read: CrossTaskSurfaceOverlapRead): string | null {
  const truncated =
    read.truncated || read.overlaps.length > 8 || read.overlaps.slice(0, 8).some(({ paths }) => paths.length > 8);
  if (read.overlaps.length === 0 && !truncated) return context;
  const overlaps = read.overlaps.slice(0, 8).map(({ taskId, title, status, confidence, paths }) => {
    const ref = `task/${taskId}`;
    const detailLine =
      `<overlap ref="${ref}" title="${xmlText(title)}" status="${status}" confidence="${confidence}">` +
      `${paths.slice(0, 8).map(xmlText).join(", ")}</overlap>`;
    return detail(ref, detailLine);
  });
  if (truncated)
    overlaps.push(
      detail(
        "task-overlap-scan",
        '<warning ref="task-overlap-scan">Cross-task overlap scan was truncated by its bounded read budget.</warning>',
      ),
    );
  return repackContext(context, overlaps, 0);
}

export function reserveCausalContextBytes(context: string, reserved: number): string {
  const end = context.indexOf(`\n${ROOT_CLOSE}`);
  if (
    !reserved ||
    end < 0 ||
    byteLength(context.slice(0, end + 1 + ROOT_CLOSE.length)) + reserved <= CAUSAL_CONTEXT_MAX_BYTES
  )
    return context;
  return repackContext(context, [], reserved);
}

function repackContext(context: string | null, overlaps: readonly DetailLine[], reserved: number): string {
  const end = context?.indexOf(`\n${ROOT_CLOSE}`) ?? -1;
  if (end < 0 || context === null || !/^<task-context(?: truncated="yes")?>\n/u.test(context)) {
    const block = renderWithinBudget(overlaps, [...new Set(overlaps.map(({ ref }) => ref))], null);
    return context === null ? block : `${block}\n\n${context}`;
  }
  const [open, ...lines] = context.slice(0, end).split("\n"),
    refs =
      lines
        .find((line) => line.startsWith("<refs>"))
        ?.slice(6, -7)
        .split(" ")
        .filter((token) => Boolean(token) && token !== "…") ?? [],
    omitted =
      lines
        .find((line) => line.startsWith("<omitted>"))
        ?.slice(9, -10)
        .split(" ")
        .filter(Boolean) ?? [],
    kept = lines.flatMap((line) => {
      const ref = /^<[a-z-]+ ref="([^"]+)"/u.exec(line)?.[1];
      return ref === undefined ? [] : [detail(ref, line)];
    }),
    details = reserved
      ? kept
      : [
          ...kept.filter(({ line }) => line.startsWith("<redline ")),
          ...overlaps,
          ...kept.filter(({ line }) => !line.startsWith("<redline ")),
        ],
    partitioned = partitionContextRefs([...refs, ...overlaps.map(({ ref }) => ref)], details),
    block = renderWithinBudget(
      details,
      partitioned.coreRefs,
      lines.find((line) => line.startsWith("<note>")) ?? null,
      open === TRUNCATED_OPEN,
      omitted,
      partitioned.deferredRefs,
      reserved,
    );
  return block + context.slice(end + 1 + ROOT_CLOSE.length);
}

function partitionContextRefs(
  refs: readonly string[],
  details: readonly DetailLine[],
): { readonly coreRefs: string[]; readonly deferredRefs: string[] } {
  const unique = [...new Set(refs)];
  const detailRefs = new Set(details.map(({ ref }) => ref));
  const isCore = (ref: string) =>
    detailRefs.has(ref) || [...detailRefs].some((keptRef) => keptRef.startsWith(`${ref}/`));
  return {
    coreRefs: unique.filter((ref) => isCore(ref)),
    deferredRefs: unique.filter((ref) => !isCore(ref)),
  };
}

/** The fit for one candidate open tag: kept detail lines, the final refs/omission lines, and whether anything was shed. */
interface BudgetFitResult {
  readonly kept: readonly string[];
  readonly refsLine: string;
  readonly omittedLine: string | null;
  readonly dropped: boolean;
}

/**
 * Greedy fit in priority (relation-distance) order under a reserved core refs line:
 * `<refs>` keeps every kept/direct canonical id queryable even when detail entries must drop,
 * while lower-priority deferred policy refs (already shed by the 1536B standing-policy budget)
 * only expand `<refs>` out of whatever budget remains after fitting high-priority details.
 * A closing `<omitted>` line names the refs whose content was shed — newly dropped details first,
 * then prior omissions — shrunk from the tail when needed.
 */
function renderWithinBudget(
  details: readonly DetailLine[],
  refs: readonly string[],
  factsNote: string | null,
  previouslyTruncated = false,
  priorOmissions: readonly string[] = [],
  deferredRefs: readonly string[] = [],
  reserved = 0,
): string {
  const note = reserved + (factsNote === null ? 0 : byteLength(factsNote) + 1);
  const mutable = [...refs];
  let refsLine = `<refs>${mutable.join(" ")}</refs>`;
  // Reserve the widest root the render can emit: shedding a detail — and so marking the
  // root truncated — is only known after the fit, so the core refs line must fit under
  // `<task-context truncated="yes">` even when the final render keeps the short root.
  while (
    mutable.length > 0 &&
    byteLength(`${TRUNCATED_OPEN}\n${refsLine}\n${ROOT_CLOSE}`) + note > CAUSAL_CONTEXT_MAX_BYTES
  ) {
    mutable.pop();
    refsLine = mutable.length > 0 ? `<refs>${mutable.join(" ")} …</refs>` : "<refs>…</refs>";
  }
  const baseRefsTruncated = mutable.length < refs.length;
  // Measure against the root actually emitted. Any shed detail switches the root to the
  // 16-byte-longer truncated form; fitting the whole root while emitting the truncated one
  // would overshoot the cap and cut `</task-context>` off a details-only shed. A whole-root
  // fit that sheds nothing is emitted as measured.
  if (!previouslyTruncated && priorOmissions.length === 0 && deferredRefs.length === 0) {
    const whole = fitWithinBudget(
      details,
      refsLine,
      ROOT_OPEN,
      factsNote,
      [],
      [],
      mutable,
      baseRefsTruncated,
      reserved,
    );
    if (!whole.dropped) return renderBlock(ROOT_OPEN, whole.refsLine, whole.kept, whole.omittedLine, factsNote);
  }
  const truncated = fitWithinBudget(
    details,
    refsLine,
    TRUNCATED_OPEN,
    factsNote,
    priorOmissions,
    baseRefsTruncated ? [] : deferredRefs,
    mutable,
    baseRefsTruncated,
    reserved,
  );
  return renderBlock(TRUNCATED_OPEN, truncated.refsLine, truncated.kept, truncated.omittedLine, factsNote);
}

/** Greedy detail fit against one concrete open tag, then expand refs with deferred policy refs if budget remains. */
function fitWithinBudget(
  details: readonly DetailLine[],
  baseRefsLine: string,
  open: string,
  factsNote: string | null,
  priorOmissions: readonly string[] = [],
  deferredRefs: readonly string[] = [],
  baseMutableRefs: readonly string[] = [],
  baseRefsTruncated = false,
  reserved = 0,
): BudgetFitResult {
  let used =
    reserved +
    byteLength(open) +
    1 +
    (factsNote === null ? 0 : byteLength(factsNote) + 1) +
    byteLength(baseRefsLine) +
    1 +
    byteLength(ROOT_CLOSE);
  const kept: string[] = [],
    detailDroppedRefs: string[] = [];
  let dropped = false;
  for (const entry of details) {
    const cost = byteLength(entry.line) + 1;
    if (used + cost > CAUSAL_CONTEXT_MAX_BYTES) {
      dropped = true;
      if (!detailDroppedRefs.includes(entry.ref)) detailDroppedRefs.push(entry.ref);
      continue;
    }
    kept.push(entry.line);
    used += cost;
  }
  let finalRefsLine = baseRefsLine;
  const unaddedDeferred = baseRefsTruncated ? [] : deferredRefs.filter((ref) => !baseMutableRefs.includes(ref));
  if (unaddedDeferred.length > 0) {
    // Reserve space for newly dropped high-priority detail omissions before filling remaining budget with deferred policy refs.
    const minOmittedParts = [...detailDroppedRefs];
    let minOmittedBytes = 0;
    while (minOmittedParts.length > 0) {
      const candidate = `<omitted>${minOmittedParts.join(" ")}</omitted>`;
      if (used + byteLength(candidate) + 1 <= CAUSAL_CONTEXT_MAX_BYTES) {
        minOmittedBytes = byteLength(candidate) + 1;
        break;
      }
      minOmittedParts.pop();
    }
    const remainingForDeferred = CAUSAL_CONTEXT_MAX_BYTES - used - minOmittedBytes;
    const baseRefsBytes = byteLength(baseRefsLine);
    const allRefsLine = `<refs>${[...baseMutableRefs, ...unaddedDeferred].join(" ")}</refs>`;
    if (byteLength(allRefsLine) - baseRefsBytes <= remainingForDeferred) {
      finalRefsLine = allRefsLine;
      used += byteLength(allRefsLine) - baseRefsBytes;
    } else {
      const accepted: string[] = [];
      for (const ref of unaddedDeferred) {
        const candidate = `<refs>${[...baseMutableRefs, ...accepted, ref].join(" ")} …</refs>`;
        if (byteLength(candidate) - baseRefsBytes > remainingForDeferred) break;
        accepted.push(ref);
      }
      if (accepted.length > 0) {
        finalRefsLine = `<refs>${[...baseMutableRefs, ...accepted].join(" ")} …</refs>`;
        used += byteLength(finalRefsLine) - baseRefsBytes;
      } else {
        const ellipsisOnly =
          baseMutableRefs.length > 0 ? `<refs>${baseMutableRefs.join(" ")} …</refs>` : "<refs>…</refs>";
        if (byteLength(ellipsisOnly) - baseRefsBytes <= remainingForDeferred) {
          finalRefsLine = ellipsisOnly;
          used += byteLength(finalRefsLine) - baseRefsBytes;
        }
      }
    }
  }
  const omitted = [...detailDroppedRefs];
  for (const ref of priorOmissions) if (!omitted.includes(ref)) omitted.push(ref);
  const noteParts = [...omitted];
  let omittedLine: string | null = null;
  while (noteParts.length > 0) {
    const candidate = `<omitted>${noteParts.join(" ")}</omitted>`;
    if (used + byteLength(candidate) + 1 <= CAUSAL_CONTEXT_MAX_BYTES) {
      omittedLine = candidate;
      break;
    }
    noteParts.pop();
  }
  return { kept, refsLine: finalRefsLine, omittedLine, dropped };
}

function renderBlock(
  open: string,
  refsLine: string,
  kept: readonly string[],
  omittedLine: string | null,
  factsNote: string | null,
): string {
  const tail = omittedLine === null ? [refsLine] : [refsLine, omittedLine],
    head = factsNote === null ? [] : [factsNote];
  return `${open}\n${[...head, ...kept, ...tail].join("\n")}\n${ROOT_CLOSE}`;
}

function detail(ref: string, line: string): DetailLine {
  return { ref, line };
}

/** Collapse whitespace and XML-escape one free-text field; length is bounded by the block budget, not per field. */
function xmlText(text: string): string {
  return escapeXml(text.replace(/\*\*/gu, "").replace(/\s+/gu, " ").trim());
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"]/gu, (char) =>
    char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : "&quot;",
  );
}

/** Collapse whitespace and bound one plain-text field; the render path escapes it exactly once. */
function plainField(text: string, maxBytes: number): string {
  const compact = text.replace(/\*\*/gu, "").replace(/\s+/gu, " ").trim();
  if (byteLength(compact) <= maxBytes) return compact;
  let out = "",
    used = 0;
  for (const char of compact) {
    const size = byteLength(char);
    if (used + size > maxBytes - byteLength("…")) break;
    out += char;
    used += size;
  }
  return `${out}…`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
