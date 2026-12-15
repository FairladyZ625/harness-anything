/**
 * The one PR-body composition for a frozen task cut.
 *
 * `tools/gates/render-task-pr-body.mjs` is the CLI adapter that supplies the live template,
 * the task closeout and the frozen submission; the daemon publication port calls this same module
 * so `ha task push`, the submit refresh and terminal settlement publish the same body. There is
 * no second template and no second governance declaration writer.
 */
import { readDependencyDeclarations, replaceDependencyDeclaration } from "./dependency-declaration.ts";
import type { CoverageRelation } from "./decision-coverage.ts";
import type { SubmissionV1 } from "./execution.ts";
import { classifyProtectedChanges, type ProtectedSurfaceRule } from "./protected-surface-governance.ts";
import {
  readSubmissionFacts,
  renderSubmissionFacts,
  stripCloseoutFactsRegion,
  SUBMISSION_FACTS_END,
  SUBMISSION_FACTS_START,
} from "./submission-facts.ts";
import {
  chineseCloseoutSectionBodies,
  chineseCloseoutSections,
  englishPrCloseoutSectionBodies,
  englishPrCloseoutSections,
  missingPublicPrCloseoutSections,
} from "./transition-document-readiness.ts";

const START = SUBMISSION_FACTS_START,
  END = SUBMISSION_FACTS_END;

// GitHub REST API rejects pull request bodies longer than 65,536 characters with HTTP 422.
const MAX_PR_BODY_LENGTH = 65_000;

const CHINESE_HEADING = /^#\s+中文\s*$/mu;

const MACHINE_READABLE_DECLARATIONS = "Machine-Readable Declarations";

const DEFAULT_RESIDUAL_RISK = "Accepted residual risks are recorded in the Verification section.";

const TRIMMABLE_ENGLISH_TITLES: readonly string[] = Object.freeze([
  ...englishPrCloseoutSections.map(({ title }) => title),
  "Legacy Authored Body (preserved)",
]);

function pathCode(value: string): string {
  const encoded = JSON.stringify(value),
    longestTickRun = Math.max(0, ...(encoded.match(/`+/gu) ?? []).map((run) => run.length)),
    delimiter = "`".repeat(longestTickRun + 1);
  return `${delimiter}${encoded}${delimiter}`;
}

function inlinePathCode(value: string): string {
  const longestTickRun = Math.max(0, ...(value.match(/`+/gu) ?? []).map((run) => run.length)),
    delimiter = "`".repeat(longestTickRun + 1);
  return `${delimiter}${value}${delimiter}`;
}

/** The governing decision recorded on the task, if any; otherwise the caller cites the task itself. */
export function governanceDecisionAuthority(relations: readonly CoverageRelation[] | undefined): string | null {
  const decision = (relations ?? []).find(
    (relation) =>
      relation.state === "active" &&
      typeof relation.sourceRef === "string" &&
      relation.sourceRef.startsWith("decision/") &&
      relation.relationType === "derives",
  );
  return decision ? decision.sourceRef.slice("decision/".length) : null;
}

function authoredSources(closeout: string): {
  readonly sources: Record<string, string | undefined>;
  readonly chinese: Readonly<Record<string, string | undefined>>;
} {
  const sources: Record<string, string | undefined> = { ...englishPrCloseoutSectionBodies(closeout) },
    chinese = chineseCloseoutSectionBodies(closeout);
  sources["Residual Risk"] ??= DEFAULT_RESIDUAL_RISK;
  return { sources, chinese };
}

function requirePrCloseoutSections(closeout: string): void {
  const missing = missingPublicPrCloseoutSections(closeout).english;
  if (missing.length > 0)
    throw new Error(
      `closeout.md must include non-empty level-two sections ${missing.map((title) => `## ${title}`).join(", ")}; ` +
        "add those headings and move the corresponding prose under each heading before rendering the PR body",
    );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function markerPair(body: string, label: string): { readonly start: number; readonly end: number } {
  const start = body.indexOf(START),
    end = body.indexOf(END);
  if (
    start < 0 ||
    end < 0 ||
    start >= end ||
    body.indexOf(START, start + START.length) >= 0 ||
    body.indexOf(END, end + END.length) >= 0
  )
    throw new Error(`${label} must contain exactly one ordered submission-facts marker pair`);
  return { start, end };
}

/** Detach the previous facts so an unfilled section is compared without generated content. */
function withoutFacts(body: string): string {
  const { start, end } = markerPair(body, "PR template");
  return body.slice(0, start + START.length) + body.slice(end);
}

function sectionBounds(body: string, title: string): { readonly start: number; readonly end: number } {
  const match = new RegExp(`^##[ \\t]+${escapeRegExp(title)}[ \\t]*$`, "mu").exec(body);
  if (!match) throw new Error(`PR template is missing the ## ${title} section`);
  const start = match.index + match[0].length,
    next = /^##[ \t]+/mu.exec(body.slice(start));
  return { start, end: next ? start + next.index : body.length };
}

function normalizedSection(body: string, title: string): string {
  const { start, end } = sectionBounds(body, title);
  return body
    .slice(start, end)
    .replace(/<!--[\s\S]*?-->/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

// Closeout prose cannot introduce machine-owned markers or template section boundaries.
function authoredContent(content: string): string {
  return content
    .replace(/^##(?=[ \t])/gmu, "###")
    .replaceAll(START, "&lt;!-- harness:submission-facts:start --&gt;")
    .replaceAll(END, "&lt;!-- harness:submission-facts:end --&gt;");
}

function fillSection(body: string, title: string, content: string): string {
  const { start, end } = sectionBounds(body, title),
    section = body.slice(start, end),
    keptMarkers = section.includes(START) && section.includes(END) ? `\n\n${START}\n${END}` : "";
  return `${body.slice(0, start)}\n\n${authoredContent(content).trim()}${keptMarkers}\n\n${body.slice(end)}`;
}

/** The generated Chinese block is system-owned, so a re-render replaces it instead of stacking one. */
function withoutChineseSection(body: string): string {
  const match = CHINESE_HEADING.exec(body);
  return match ? body.slice(0, match.index).replace(/\s+$/u, "") : body;
}

// Machine declarations stay in the one English declaration section; a closeout line copied into the
// Chinese block would make G31 or the Event-Migration check see a second declaration.
const MACHINE_DECLARATION = /^(?:Dependency-Change|Event-Migration):/u;

function chineseContent(content: string): string {
  return authoredContent(content)
    .split(/\r?\n/u)
    .filter((line) => !MACHINE_DECLARATION.test(line))
    .join("\n")
    .trim();
}

type ChineseSectionBlock = { readonly title: string; readonly content: string };

/** Same closeout, second language block; no second template and no translated hand copy. */
function chineseSectionBlocks(
  closeout: string,
  chinese: Readonly<Record<string, string | undefined>>,
): readonly ChineseSectionBlock[] {
  // The kernel owns the judgment; the renderer only renders its verdict.
  const missing = missingPublicPrCloseoutSections(closeout).chinese.map((title) => `## ${title}`);
  if (missing.length > 0)
    throw new Error(
      `closeout must include ${missing.join(" and ")} so the PR body carries Chinese summary and verification; ` +
        "English prose is never published under Chinese headings",
    );
  return chineseCloseoutSections.flatMap(({ title, source }) => {
    const content = chineseContent(chinese[source] ?? "");
    return content.length > 0 ? [{ title, content }] : [];
  });
}

/** Collapse generated text onto the one machine-readable line G31 parses. */
function declarationLine(content: string): string {
  return content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^(?:[-*+]|\d+\.)[ \t]+/u, ""))
    .join(" ");
}

/** Keep exactly one declaration line, adding it when the author deleted the template sentinel. */
function setDependencyDeclaration(section: string, description: string): string {
  if (readDependencyDeclarations(section).length > 0) return replaceDependencyDeclaration(section, description);
  const newline = section.includes("\r\n") ? "\r\n" : "\n";
  return `${newline}${newline}Dependency-Change: ${description}${section}`;
}

// The system owns this entire section. Manual exceptions live in a separate section that this
// renderer never writes (owner 2026-11-06); no provenance or edit detection is needed.
const GOVERNANCE_SECTION =
  /^##[ \t]+(?:Governance Declaration|Governance 声明|治理声明)[ \t]*\r?$[\s\S]*?(?=^##[ \t]+|(?![\s\S]))/gimu;

function governanceDeclaration(taskId: string, decision: string | null, files: readonly string[]): string {
  const lines = [
    "## Governance Declaration",
    "",
    "- Protected surface touched: yes",
    `- Protected surface scope: ${files.map(pathCode).join(", ")}`,
    `- Authority: ${decision ?? taskId}`,
  ];
  if (decision) lines.push(`- Task: ${taskId}`);
  else lines.push("- Authorization: 授权：仅 task，待评审确认");
  lines.push(
    "- Machine-check boundary: this PR only asserts the declaration exists; reviewers decide whether it is true and sufficient.",
  );
  return lines.join("\n");
}

function declareProtectedSurfaces(
  body: string,
  taskId: string,
  changedFiles: readonly string[],
  rules: readonly ProtectedSurfaceRule[],
  decision: string | null,
): string {
  const stripped = body.replace(GOVERNANCE_SECTION, ""),
    files = classifyProtectedChanges(changedFiles, rules).map(({ file }) => file);
  if (files.length === 0) return stripped;
  const section = `${governanceDeclaration(taskId, decision, files)}\n\n`,
    verification = /^##[ \t]+(?:Verification|验证)[ \t]*$/mu.exec(stripped);
  if (!verification) return `${stripped.replace(/\s+$/u, "")}\n\n${section}`;
  return `${stripped.slice(0, verification.index)}${section}${stripped.slice(verification.index)}`;
}

type TrimmableSlot =
  | { readonly kind: "english"; readonly start: number; readonly end: number; readonly text: string }
  | { readonly kind: "chinese"; readonly index: number; readonly text: string };

function safeSliceEnd(text: string, maxLength: number): number {
  if (maxLength <= 0) return 0;
  if (maxLength >= text.length) return text.length;
  const prev = text.charCodeAt(maxLength - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? maxLength - 1 : maxLength;
}

function lineAwareCut(content: string, maxLength: number): number {
  const cut = safeSliceEnd(content, maxLength);
  if (cut < content.length && content[cut] !== "\n") {
    const newline = content.lastIndexOf("\n", cut - 1);
    if (newline >= Math.floor(cut * 0.5)) return newline;
  }
  return cut;
}

function inspectOpenMarkdown(text: string): {
  readonly openFence: { readonly marker: string; readonly length: number } | null;
  readonly openCommentIndex: number;
} {
  let fence: { marker: string; length: number } | null = null,
    openCommentIndex = -1,
    offset = 0;
  for (const rawLine of text.split(/(?<=\n)/u)) {
    const line = rawLine.replace(/\r?\n$/u, "");
    if (fence !== null) {
      if (new RegExp(`^ {0,3}${fence.marker}{${fence.length},}[ \\t]*$`, "u").test(line)) fence = null;
      offset += rawLine.length;
      continue;
    }
    let withoutComments = "";
    for (let cursor = 0; cursor < line.length; ) {
      if (openCommentIndex >= 0) {
        const end = line.indexOf("-->", cursor);
        if (end < 0) break;
        openCommentIndex = -1;
        cursor = end + 3;
      } else if (line.startsWith("<!--", cursor)) {
        openCommentIndex = offset + cursor;
        cursor += 4;
      } else {
        withoutComments += line[cursor];
        cursor += 1;
      }
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(withoutComments);
    if (opening) fence = { marker: opening[1]![0]!, length: opening[1]!.length };
    offset += rawLine.length;
  }
  return { openFence: fence, openCommentIndex };
}

function truncationNotices(
  language: "en" | "zh",
  closeoutPath: string | undefined,
): { readonly full: string; readonly compact: string } {
  const cited = closeoutPath?.trim() ? inlinePathCode(closeoutPath.trim()) : "`closeout.md`";
  return language === "zh"
    ? {
        full: `> *（为符合 GitHub PR 正文 65,536 字符上限已裁剪本节，完整内容见 ${cited}。）*`,
        compact: "> *（已裁剪，完整内容见 closeout.md。）*",
      }
    : {
        full: `> *(Section truncated to stay within GitHub's 65,536-character PR body limit. Full content: ${cited}.)*`,
        compact: "> *(Truncated; see closeout.md.)*",
      };
}

function truncateSectionContent(
  content: string,
  maxLength: number,
  language: "en" | "zh",
  closeoutPath: string | undefined,
): string {
  if (content.length <= maxLength) return content;
  const { full, compact } = truncationNotices(language, closeoutPath),
    notice = full.length <= maxLength ? full : compact.length <= maxLength ? compact : null;
  if (notice === null) return compact.slice(0, safeSliceEnd(compact, maxLength));
  const prefixChars = maxLength - notice.length - 2;
  if (prefixChars <= 0) return notice;

  let cut = lineAwareCut(content, prefixChars),
    prefix = content.slice(0, cut).trimEnd(),
    state = inspectOpenMarkdown(prefix);
  const midLineCut = cut < content.length && content[cut] !== "\n";

  if (state.openCommentIndex >= 0) {
    prefix = prefix.slice(0, state.openCommentIndex).trimEnd();
    state = inspectOpenMarkdown(prefix);
  }
  if (state.openFence !== null) {
    const closing = `\n${state.openFence.marker.repeat(state.openFence.length)}`;
    if (prefix.length + closing.length > prefixChars) {
      cut = lineAwareCut(content, Math.max(0, prefixChars - closing.length));
      prefix = content.slice(0, cut).trimEnd();
      state = inspectOpenMarkdown(prefix);
      if (state.openCommentIndex >= 0) {
        prefix = prefix.slice(0, state.openCommentIndex).trimEnd();
        state = inspectOpenMarkdown(prefix);
      }
    }
    if (state.openFence !== null) {
      const closingFence = `\n${state.openFence.marker.repeat(state.openFence.length)}`;
      prefix = prefix.length + closingFence.length <= prefixChars ? `${prefix}${closingFence}` : "";
    }
  } else if (midLineCut) {
    const lastLineStart = prefix.lastIndexOf("\n") + 1,
      lastLine = prefix.slice(lastLineStart);
    if (((lastLine.match(/`/gu) ?? []).length & 1) === 1) {
      const lastTick = lastLine.lastIndexOf("`");
      prefix = prefix.slice(0, lastLineStart + lastTick).trimEnd();
    }
  }
  return prefix.length > 0 ? `${prefix}\n\n${notice}` : notice;
}

/** Fairly distribute the remaining character space so short sections stay verbatim and long ones share space. */
function allocateFairCaps(lengths: readonly number[], totalChars: number): readonly number[] {
  let remaining = Math.max(0, totalChars),
    pending = lengths.map((_, index) => index);
  const caps = new Array<number>(lengths.length).fill(0);
  while (pending.length > 0) {
    const share = Math.floor(remaining / pending.length),
      nextPending: number[] = [];
    for (const index of pending) {
      const length = lengths[index]!;
      if (length <= share) {
        caps[index] = length;
        remaining -= length;
      } else {
        nextPending.push(index);
      }
    }
    if (nextPending.length === pending.length) {
      let extra = remaining - share * pending.length;
      for (const index of pending) {
        const bonus = extra > 0 ? 1 : 0;
        caps[index] = share + bonus;
        extra -= bonus;
      }
      break;
    }
    pending = nextPending;
  }
  return caps;
}

function englishTrimmableSlots(rendered: string): readonly Extract<TrimmableSlot, { kind: "english" }>[] {
  const slots: Extract<TrimmableSlot, { kind: "english" }>[] = [];
  for (const title of TRIMMABLE_ENGLISH_TITLES) {
    if (!new RegExp(`^##[ \\t]+${escapeRegExp(title)}[ \\t]*$`, "mu").test(rendered)) continue;
    const { start, end } = sectionBounds(rendered, title),
      raw = rendered.slice(start, end),
      markerStart = raw.indexOf(START),
      proseRegion = markerStart >= 0 ? raw.slice(0, markerStart) : raw,
      trimmed = proseRegion.trim();
    if (trimmed.length === 0) continue;
    const leadingWs = proseRegion.length - proseRegion.trimStart().length,
      spanStart = start + leadingWs;
    slots.push({ kind: "english", start: spanStart, end: spanStart + trimmed.length, text: trimmed });
  }
  return slots;
}

function assemblePrBody(rendered: string, delivery: string, chineseBlocks: readonly ChineseSectionBlock[]): string {
  const { start, end } = markerPair(rendered, "PR template"),
    published = `${rendered.slice(0, start + START.length)}\n${delivery}\n${rendered.slice(end)}`,
    chinese = `# 中文\n\n${chineseBlocks.map(({ title, content }) => `## ${title}\n\n${content}`).join("\n\n")}`;
  return `${published.replace(/\s+$/u, "")}\n\n${chinese}\n`;
}

type TaskPrBodyRenderInput = {
  readonly taskId: string;
  readonly submission: SubmissionV1;
  readonly profileId: string | null;
  /** The governing decision id, when the task has an active `derives` relation. */
  readonly decisionAuthority: string | null;
  readonly template: string;
  readonly body?: string | undefined;
  readonly closeout: string;
  /** Optional workspace or ledger-relative path to `closeout.md` cited when long prose is truncated. */
  readonly closeoutPath?: string | undefined;
  /** Manifest-derived rules; empty means this repository publishes no protected surfaces. */
  readonly protectedSurfaceRules?: readonly ProtectedSurfaceRule[] | undefined;
  /** The `Dependency-Change:` value for this cut; defaults to the template's `none` sentinel. */
  readonly dependencyDescription?: string | undefined;
};

export function renderTaskPrBody(input: TaskPrBodyRenderInput): string {
  const template = input.template,
    body = input.body ?? template,
    submissionFacts = readSubmissionFacts(input.submission),
    delivery = renderSubmissionFacts(input.submission, submissionFacts),
    authored = typeof input.closeout === "string" ? stripCloseoutFactsRegion(input.closeout) : "",
    stripped = withoutFacts(withoutChineseSection(body)),
    baseline = withoutFacts(template),
    { sources, chinese } = authoredSources(authored),
    dependencyDescription = input.dependencyDescription ?? "none";
  requirePrCloseoutSections(authored);
  let rendered = stripped;
  if (new RegExp(`^##[ \\t]+${MACHINE_READABLE_DECLARATIONS}[ \\t]*$`, "mu").test(rendered)) {
    const { start, end } = sectionBounds(rendered, MACHINE_READABLE_DECLARATIONS);
    rendered =
      rendered.slice(0, start) +
      setDependencyDeclaration(rendered.slice(start, end), authoredContent(declarationLine(dependencyDescription))) +
      rendered.slice(end);
  }
  for (const { title } of englishPrCloseoutSections) {
    if (normalizedSection(stripped, title) !== normalizedSection(baseline, title)) continue;
    const content = sources[title];
    if (content?.trim()) rendered = fillSection(rendered, title, content);
  }
  rendered = declareProtectedSurfaces(
    rendered,
    input.taskId,
    submissionFacts.changedFiles,
    input.protectedSurfaceRules ?? [],
    input.decisionAuthority,
  );
  const chineseBlocks = chineseSectionBlocks(authored, chinese),
    full = assemblePrBody(rendered, delivery, chineseBlocks);
  if (full.length <= MAX_PR_BODY_LENGTH) return full;

  const slots: TrimmableSlot[] = [
      ...englishTrimmableSlots(rendered),
      ...chineseBlocks.map(({ content }, index) => ({ kind: "chinese" as const, index, text: content })),
    ],
    trimmableTotal = slots.reduce((sum, slot) => sum + slot.text.length, 0),
    caps = allocateFairCaps(
      slots.map((slot) => slot.text.length),
      MAX_PR_BODY_LENGTH - (full.length - trimmableTotal),
    ),
    englishReplacements: { readonly start: number; readonly end: number; readonly text: string }[] = [],
    boundedChinese = chineseBlocks.map((block) => ({ ...block }));

  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index]!,
      cap = caps[index]!;
    if (slot.text.length <= cap) continue;
    const truncated = truncateSectionContent(slot.text, cap, slot.kind === "chinese" ? "zh" : "en", input.closeoutPath);
    if (slot.kind === "english") englishReplacements.push({ start: slot.start, end: slot.end, text: truncated });
    else boundedChinese[slot.index] = { title: boundedChinese[slot.index]!.title, content: truncated };
  }

  let boundedRendered = rendered;
  for (const replacement of englishReplacements.sort((left, right) => right.start - left.start)) {
    boundedRendered =
      boundedRendered.slice(0, replacement.start) + replacement.text + boundedRendered.slice(replacement.end);
  }
  return assemblePrBody(boundedRendered, delivery, boundedChinese);
}
