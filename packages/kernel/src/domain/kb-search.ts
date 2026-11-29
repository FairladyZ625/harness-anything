import {
  isValidKbDocId,
  isValidKbMountId,
  kbScopes,
  type KbCatalogCardV1,
  type KbDocumentBundleV1,
  type KbDocumentManifestV1,
  type KbOutlineHeading,
  type KbQueryScope,
  type KbScope,
} from "./kb-document-bundle.ts";
import { hasRequiredFields, isRecord } from "./write-chain.contract.ts";

export const KB_SEARCH_SCHEMA = "kb-search/v1";
export const KB_TRACE_SCHEMA = "kb-trace/v1";
export const KB_SEARCH_DEFAULT_LIMIT = 20;
export const KB_SEARCH_MAX_LIMIT = 100;
export const KB_TRACE_DEFAULT_DEPTH = 2;
export const KB_TRACE_MAX_DEPTH = 2;

/**
 * Tiered BM25 column weights mandated by dec_D75C5F36D3E0C4D2346D4B3961 CH1:
 * title(4) > aliases(3) > summary(2) > body(1).
 */
export const KB_BM25_WEIGHTS = Object.freeze({
  title: 4,
  aliases: 3,
  summary: 2,
  body: 1,
} as const);

const KB_BM25_K1 = 1.2;
const KB_BM25_B = 0.75;

export type KbSearchMatchField = "title" | "aliases" | "summary" | "body";

export interface KbReadRefV1 {
  /** Compact audit locator `<docId>@<revision>` (zero local filesystem paths). */
  readonly ref: string;
  readonly scope: KbScope;
  readonly docId: string;
  readonly revision: number;
  readonly range: string;
  /** Logical mount identifier only (validated slug; never a filesystem path). */
  readonly mountId?: string;
}

export interface KbSearchHitLocation {
  readonly matchedFields: readonly KbSearchMatchField[];
  readonly hitHeading: string | null;
  readonly hitLine: number | null;
  readonly hitPage: number | null;
}

export interface KbSearchHitV1 {
  readonly scope: KbScope;
  readonly score: number;
  readonly card: KbCatalogCardV1;
  readonly matchedFields: readonly KbSearchMatchField[];
  readonly hitHeading: string | null;
  readonly hitLine: number | null;
  readonly hitPage: number | null;
}

export interface KbSearchBackendHit {
  readonly bundle: KbDocumentBundleV1;
  readonly score: number;
  readonly matchedFields: readonly KbSearchMatchField[];
  readonly hitHeading: string | null;
  readonly hitLine: number | null;
  readonly hitPage: number | null;
}

export interface KbSemanticRecallRequest {
  readonly query: string;
  readonly scope: KbQueryScope;
  readonly domain?: string;
  readonly tag?: string;
  readonly includeArchived: boolean;
  readonly limit: number;
  /** Optional pre-authorized document keys (`${scope}:${docId}`) after ACL filtering. */
  readonly allowedDocKeys?: readonly string[];
}

export interface KbSemanticRecallCandidate {
  readonly scope: KbScope;
  readonly docId: string;
  readonly score: number;
  readonly hitHeading?: string | null;
  readonly hitLine?: number | null;
  readonly hitPage?: number | null;
}

/**
 * Optional semantic recall extension slot (dec_D75C5F36D3E0C4D2346D4B3961 CH1 / RJ1).
 * Disabled (`null`) by default so zero-config operation has zero vector DB or model dependencies.
 */
export interface OptionalSemanticRecallProvider {
  readonly id: string;
  readonly enabled: boolean;
  readonly recall: (request: KbSemanticRecallRequest) => readonly KbSemanticRecallCandidate[];
}

export const DISABLED_SEMANTIC_RECALL_PROVIDER: OptionalSemanticRecallProvider | null = null;

const ABSOLUTE_PATH_LEAK_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'([])[A-Za-z]:[\\/]/u,
  /(?:^|[\s"'([])\/(?:Users|home|var|tmp|etc|opt|srv|private|Volumes|mnt)\//u,
  /(?:^|[\s"'([])\\\\[^\\]/u,
];

export function containsHostAbsolutePath(value: string): boolean {
  return ABSOLUTE_PATH_LEAK_PATTERNS.some((pattern) => pattern.test(value));
}

function formatKbReadRange(input: {
  readonly mode: "section" | "lines" | "full";
  readonly section?: string;
  readonly startLine: number;
  readonly endLine: number;
}): string {
  const lineSpan = `L${input.startLine}..L${input.endLine}`;
  if (input.mode === "section" && input.section && input.section.trim().length > 0) {
    const cleanSection = input.section.trim().replace(/\s+/gu, " ");
    return `section:${cleanSection} (${lineSpan})`;
  }
  if (input.mode === "full") {
    return `full:${lineSpan}`;
  }
  return lineSpan;
}

export function createKbReadRef(input: {
  readonly scope: KbScope;
  readonly docId: string;
  readonly revision: number;
  readonly mode: "section" | "lines" | "full";
  readonly section?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly mountId?: string;
}): KbReadRefV1 {
  const rawRange = formatKbReadRange(input);
  const safeRange = containsHostAbsolutePath(rawRange) ? `L${input.startLine}..L${input.endLine}` : rawRange;
  const mountId =
    input.scope === "local" && input.mountId && isValidKbMountId(input.mountId) ? input.mountId : undefined;
  return {
    ref: `${input.docId}@${input.revision}`,
    scope: input.scope,
    docId: input.docId,
    revision: input.revision,
    range: safeRange,
    ...(mountId === undefined ? {} : { mountId }),
  };
}

export function validateKbReadRefV1(value: unknown, allowUnknownFields = false): readonly string[] {
  if (!isRecord(value)) return ["kb readRef must be an object"];
  const required = ["ref", "scope", "docId", "revision", "range"];
  const allowed = [...required, "mountId"];
  if (
    !hasRequiredFields(value, required) ||
    (!allowUnknownFields && Object.keys(value).some((key) => !allowed.includes(key)))
  ) {
    return ["kb readRef fields are invalid"];
  }
  const issues: string[] = [];
  if (typeof value.scope !== "string" || !(kbScopes as readonly string[]).includes(value.scope)) {
    issues.push("kb readRef scope must be local or shared");
  }
  if (!isValidKbDocId(value.docId)) {
    issues.push("kb readRef docId must match doc_<id>");
  }
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 1) {
    issues.push("kb readRef revision must be a positive safe integer");
  }
  if (typeof value.ref !== "string" || value.ref !== `${String(value.docId)}@${String(value.revision)}`) {
    issues.push("kb readRef ref must equal <docId>@<revision>");
  }
  if (typeof value.range !== "string" || !value.range.trim() || containsHostAbsolutePath(value.range)) {
    issues.push("kb readRef range must be a non-empty sanitized locator without host absolute paths");
  }
  if (value.mountId !== undefined && !isValidKbMountId(value.mountId)) {
    issues.push("kb readRef mountId must be a valid mount slug");
  }
  return issues;
}

export function dedupeKbReadRefs(refs: readonly KbReadRefV1[]): readonly KbReadRefV1[] {
  const seen = new Set<string>();
  const out: KbReadRefV1[] = [];
  for (const entry of refs) {
    const key = `${entry.scope}\0${entry.ref}\0${entry.range}\0${entry.mountId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

export function kbSearchLimit(limit?: number): number {
  if (limit === undefined) return KB_SEARCH_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) return KB_SEARCH_DEFAULT_LIMIT;
  return Math.min(limit, KB_SEARCH_MAX_LIMIT);
}

/**
 * Deterministic unicode61-compatible query term tokenizer (pure JS fallback & hit-locator).
 * Strips diacritics (NFD combining marks), folds case, and splits on non-letter/number characters.
 */
export function tokenizeKbQueryTerms(raw: string): readonly string[] {
  const normalized = raw
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .toLowerCase();
  const matches = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!matches) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of matches) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }
  return terms;
}

/** Build an FTS5 MATCH expression matching all normalized query terms across columns. */
export function buildKbFtsMatchQuery(rawQuery: string): string | null {
  const terms = tokenizeKbQueryTerms(rawQuery);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
}

/**
 * Pure deterministic BM25 scorer with column weights title(4) > aliases(3) > summary(2) > body(1).
 * Uses the exact SQLite FTS5 weighted-TF BM25 formulation (`k1 = 1.2`, `b = 0.75`) so PG/PGlite
 * and SQLite FTS5 produce parity ranking order and scores.
 */
export function computeTieredBm25Score(input: {
  readonly corpusSize: number;
  readonly avgDocLength: number;
  readonly docTotalLength: number;
  readonly terms: readonly {
    readonly docFreq: number;
    readonly tfTitle: number;
    readonly tfAliases: number;
    readonly tfSummary: number;
    readonly tfBody: number;
  }[];
}): number {
  const N = Math.max(1, input.corpusSize);
  const avgdl = Math.max(1, input.avgDocLength);
  const dl = Math.max(0, input.docTotalLength);
  const lengthNorm = KB_BM25_K1 * (1 - KB_BM25_B + KB_BM25_B * (dl / avgdl));
  let total = 0;
  for (const term of input.terms) {
    const df = Math.max(0, term.docFreq);
    const idf = Math.max(1e-6, Math.log((N - df + 0.5) / (df + 0.5)));
    const weightedTf =
      KB_BM25_WEIGHTS.title * term.tfTitle +
      KB_BM25_WEIGHTS.aliases * term.tfAliases +
      KB_BM25_WEIGHTS.summary * term.tfSummary +
      KB_BM25_WEIGHTS.body * term.tfBody;
    if (weightedTf <= 0) continue;
    total += (idf * weightedTf * (KB_BM25_K1 + 1)) / (weightedTf + lengthNorm);
  }
  return total;
}

function foldForMatch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .toLowerCase();
}

function textMatchesAnyTerm(text: string, terms: readonly string[]): boolean {
  if (!text || terms.length === 0) return false;
  const folded = foldForMatch(text);
  const tokens = new Set(folded.match(/[\p{L}\p{N}]+/gu) ?? []);
  return terms.some((term) => tokens.has(term) || folded.includes(term));
}

function findEnclosingHeading(outline: readonly KbOutlineHeading[], line: number): KbOutlineHeading | null {
  let best: KbOutlineHeading | null = null;
  for (const node of outline) {
    if (line >= node.startLine && line <= node.endLine) {
      if (best === null || node.level >= best.level || node.startLine >= best.startLine) {
        best = node;
      }
    }
  }
  return best;
}

/**
 * Locate the exact matched fields, deepest enclosing Markdown heading, 1-based line number,
 * and optional `<!-- page:N -->` page anchor for a search hit — strictly zero 500-token chunking.
 */
export function locateKbSearchHit(input: {
  readonly manifest: Pick<KbDocumentManifestV1, "title" | "aliases" | "summary" | "outline">;
  readonly viewMarkdown: string;
  readonly queryTerms: readonly string[];
}): KbSearchHitLocation {
  const { manifest, viewMarkdown, queryTerms } = input;
  const matchedFields: KbSearchMatchField[] = [];
  if (textMatchesAnyTerm(manifest.title, queryTerms)) matchedFields.push("title");
  if (manifest.aliases.some((alias) => textMatchesAnyTerm(alias, queryTerms))) matchedFields.push("aliases");
  if (textMatchesAnyTerm(manifest.summary, queryTerms)) matchedFields.push("summary");

  const rawLines =
    viewMarkdown.length === 0 ? [] : viewMarkdown.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  let currentPage: number | null = null;
  let bestLine: number | null = null;
  let bestLinePage: number | null = null;
  let bestTermHits = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const pageMatch = /<!--\s*page:([1-9][0-9]*)\s*-->/iu.exec(line);
    if (pageMatch) {
      currentPage = Number(pageMatch[1]);
    }
    if (queryTerms.length === 0) continue;
    const foldedLine = foldForMatch(line);
    const lineTokens = new Set(foldedLine.match(/[\p{L}\p{N}]+/gu) ?? []);
    let hits = 0;
    for (const term of queryTerms) {
      if (lineTokens.has(term) || foldedLine.includes(term)) hits += 1;
    }
    if (hits > bestTermHits) {
      bestTermHits = hits;
      bestLine = i + 1;
      bestLinePage = currentPage;
      if (bestTermHits === queryTerms.length) break;
    }
  }

  if (bestLine !== null) {
    matchedFields.push("body");
    const heading = findEnclosingHeading(manifest.outline, bestLine);
    return {
      matchedFields,
      hitHeading: heading?.heading ?? manifest.outline[0]?.heading ?? null,
      hitLine: bestLine,
      hitPage: bestLinePage ?? heading?.page ?? null,
    };
  }

  const firstHeading = manifest.outline[0] ?? null;
  return {
    matchedFields: matchedFields.length > 0 ? matchedFields : ["body"],
    hitHeading: firstHeading?.heading ?? null,
    hitLine: firstHeading?.startLine ?? (rawLines.length > 0 ? 1 : null),
    hitPage: firstHeading?.page ?? null,
  };
}

/** Check whether a document's optional `allowedReaders` ACL allows a caller holding `aclPrincipals`. */
export function isKbDocumentAllowedForPrincipals(
  allowedReaders: readonly string[] | undefined,
  aclPrincipals: readonly string[] | undefined,
): boolean {
  if (!allowedReaders || allowedReaders.length === 0) return true;
  if (aclPrincipals === undefined) return true;
  if (aclPrincipals.length === 0) return false;
  const principalSet = new Set(aclPrincipals);
  return allowedReaders.some((entry) => principalSet.has(entry));
}
