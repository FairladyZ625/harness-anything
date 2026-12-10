import type { OntologyJudgmentDeclaration, OntologyPolicyDeclaration } from "./ontology-source.ts";
import { eventObjectTarget } from "../layout/ledger-object-layout.ts";
import { sha256Bytes, sha256Text } from "../integrity/stable-hash.ts";
import {
  KB_CATALOG_DEFAULT_LIMIT,
  KB_CATALOG_MAX_LIMIT,
  KB_DOCUMENT_BUNDLE_SCHEMA,
  countMarkdownLines,
  isValidKbDocId,
  isValidKbMountId,
  kbScopes,
  parseMarkdownOutline,
  validateKbAssetRefV1,
  validateKbDocumentManifestV1,
  validateKbSourceRefV1,
  validateKbViewRefV1,
  type KbAssetWriteInput,
  type KbCatalogCardV1,
  type KbDocumentAssetRefV1,
  type KbDocumentBundleV1,
  type KbDocumentManifestV1,
  type KbDocumentSourceRefV1,
  type KbDocumentViewRefV1,
  type KbOutlineHeading,
  type KbQueryScope,
  type KbScope,
} from "./kb-document-bundle.ts";
import {
  freezeDeclaredWritePlan,
  hasOnlyFields,
  hasRequiredFields,
  isRecord,
  validateEventEnvelopeIdentity,
  type ActorIdentity,
  type EventEnvelope,
  type FrozenWritePlan,
  type WriteSource,
} from "./write-chain.contract.ts";

export const KB_DOCUMENT_EVENT_SCHEMA = "kb-document-event/v1";
export const KB_DOCUMENT_MODEL_VERSION = 4;
export const kbDocumentEventTypes = Object.freeze(["kb_document_upserted"] as const);
export type KbDocumentEventType = (typeof kbDocumentEventTypes)[number];

export interface KbDocumentUpsertedPayload {
  readonly docId: string;
  readonly documentRevision: number;
  readonly manifest: KbDocumentManifestV1;
  readonly source: KbDocumentSourceRefV1;
  readonly view: KbDocumentViewRefV1;
  readonly assets: readonly KbDocumentAssetRefV1[];
}

export type KbDocumentEventV1 = EventEnvelope<
  typeof KB_DOCUMENT_EVENT_SCHEMA,
  "kb_document_upserted",
  ActorIdentity,
  KbDocumentUpsertedPayload
>;

export interface KbDocumentRecord extends KbDocumentBundleV1 {
  readonly scope: "shared";
  readonly workspaceRevision: number;
  readonly createdAt: string;
}

export type KbDocumentQuery =
  | { readonly by: "id"; readonly docId: string; readonly aclPrincipals?: readonly string[] }
  | {
      readonly by: "relation-targets";
      readonly targetDocIds?: readonly string[];
      readonly targetRefs?: readonly string[];
      readonly aclPrincipals?: readonly string[];
      readonly limit?: number;
      readonly cursor?: string;
    }
  | {
      readonly by: "list";
      readonly domain?: string;
      readonly tag?: string;
      readonly includeArchived?: boolean;
      readonly limit?: number;
      readonly cursor?: string;
      readonly aclPrincipals?: readonly string[];
    };

export interface KbDocumentSearchQuery {
  readonly query: string;
  readonly domain?: string;
  readonly tag?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  /** Optional caller principals for pre-filter ACL against `manifest.allowedReaders`. */
  readonly aclPrincipals?: readonly string[];
}

export type KbDocumentSearchRead =
  | {
      readonly status: "pending";
      readonly watermark: number;
      readonly sourceRevision: number;
    }
  | {
      readonly status: "ready";
      readonly watermark: number;
      readonly sourceRevision: number;
      readonly hits: readonly KbSearchBackendHit[];
    };

export type KbDocumentRead =
  | {
      readonly status: "pending";
      readonly watermark: number;
      readonly sourceRevision: number;
    }
  | {
      readonly status: "ready";
      readonly watermark: number;
      readonly sourceRevision: number;
      readonly records: readonly KbDocumentRecord[];
      readonly nextCursor: string | null;
    };

export interface KbDocumentContentBlob {
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
  readonly body: string | Uint8Array;
}

export interface KbDocumentUpsertBundle {
  readonly event: KbDocumentEventV1;
  readonly plan: FrozenWritePlan<"KbDocumentUpsert">;
  readonly blobs: readonly KbDocumentContentBlob[];
}

export function isKbDocumentEventType(value: unknown): value is KbDocumentEventType {
  return typeof value === "string" && (kbDocumentEventTypes as readonly string[]).includes(value);
}

export function isKbDocumentEvent(event: {
  readonly schema: string;
  readonly type?: string;
}): event is KbDocumentEventV1 {
  return event.schema === KB_DOCUMENT_EVENT_SCHEMA && isKbDocumentEventType(event.type);
}

export function validateKbDocumentEvent(value: unknown): readonly string[] {
  return validateKbDocumentEventFields(value, true);
}

export function validateCurrentKbDocumentEvent(value: unknown): readonly string[] {
  return validateKbDocumentEventFields(value, false);
}

function validateKbDocumentEventFields(value: unknown, allowUnknownFields: boolean): readonly string[] {
  const hasFields = allowUnknownFields ? hasRequiredFields : hasOnlyFields;
  const envelopeFields = [
    "schema",
    "eventId",
    "workspaceRevision",
    "opId",
    "type",
    "actor",
    "source",
    "occurredAt",
    "payload",
  ];
  if (
    !isRecord(value) ||
    !hasFields(value, envelopeFields) ||
    value.schema !== KB_DOCUMENT_EVENT_SCHEMA ||
    !isKbDocumentEventType(value.type) ||
    !isRecord(value.payload)
  )
    return ["kb document event envelope or payload is invalid"];
  const identityErrors = validateEventEnvelopeIdentity(value, allowUnknownFields);
  if (identityErrors.length) return identityErrors;

  const payload = value.payload;
  const payloadFields = ["docId", "documentRevision", "manifest", "source", "view", "assets"];
  if (!hasFields(payload, payloadFields)) return ["kb_document_upserted payload fields are invalid"];

  const issues: string[] = [];
  if (!isValidKbDocId(payload.docId)) issues.push("kb event docId must match doc_<id>");
  if (!Number.isSafeInteger(payload.documentRevision) || Number(payload.documentRevision) < 1)
    issues.push("kb event documentRevision must be a positive safe integer");
  issues.push(...validateKbDocumentManifestV1(payload.manifest, allowUnknownFields));
  issues.push(...validateKbSourceRefV1(payload.source, allowUnknownFields));
  issues.push(...validateKbViewRefV1(payload.view, allowUnknownFields));
  if (!Array.isArray(payload.assets)) issues.push("kb event assets must be an array");
  else for (const asset of payload.assets) issues.push(...validateKbAssetRefV1(asset, allowUnknownFields));
  return issues;
}

export function kbDocumentEventContentClaims(event: KbDocumentEventV1): readonly {
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
}[] {
  const claims = [
    {
      sha256: event.payload.source.sha256,
      size: event.payload.source.byteLength,
      mediaType: event.payload.source.mediaType,
    },
    { sha256: event.payload.view.sha256, size: event.payload.view.byteLength, mediaType: event.payload.view.mediaType },
    ...event.payload.assets.map((asset) => ({
      sha256: asset.sha256,
      size: asset.byteLength,
      mediaType: asset.mediaType,
    })),
  ];
  return [...new Map(claims.map((claim) => [claim.sha256, claim])).values()];
}

export function kbDocumentWritePlan(event: KbDocumentEventV1): FrozenWritePlan<"KbDocumentUpsert"> {
  const claims = kbDocumentEventContentClaims(event);
  return freezeDeclaredWritePlan(
    {
      commandType: "KbDocumentUpsert",
      targets: [
        { kind: "event_file", path: eventObjectTarget(event.opId), operation: "create" },
        { kind: "event_head", path: "harness/events/head.json", operation: "replace" },
        { kind: "projection_invalidation", projection: "kb-document/v1", key: event.payload.docId },
        ...claims.map((claim) => ({
          kind: "content_blob" as const,
          sha256: claim.sha256,
          size: claim.size,
          mediaType: claim.mediaType,
        })),
      ],
    },
    ["KbDocumentUpsert"],
  );
}

export function compileKbDocumentUpserted(input: {
  readonly eventId: string;
  readonly opId: string;
  readonly workspaceRevision: number;
  readonly actor: ActorIdentity;
  readonly source: WriteSource;
  readonly occurredAt: string;
  readonly docId: string;
  readonly documentRevision: number;
  readonly manifest: Omit<KbDocumentManifestV1, "outline"> & { readonly outline?: readonly KbOutlineHeading[] };
  readonly viewMarkdown: string;
  readonly sourceFilename?: string;
  readonly sourceMediaType?: string;
  readonly sourceBytes?: Uint8Array;
  readonly assets?: readonly KbAssetWriteInput[];
}): KbDocumentUpsertBundle {
  const encoder = new TextEncoder();
  const viewBytes = encoder.encode(input.viewMarkdown);
  const viewSha = sha256Text(input.viewMarkdown);
  const sourceFilename = input.sourceFilename ?? "source.md";
  const sourceMediaType = input.sourceMediaType ?? "text/markdown";
  const sourceBytes = input.sourceBytes ?? viewBytes;
  const sourceSha = input.sourceBytes ? sha256Bytes(input.sourceBytes) : viewSha;

  const outline = input.manifest.outline ?? parseMarkdownOutline(input.viewMarkdown);
  const manifest: KbDocumentManifestV1 = {
    title: input.manifest.title,
    aliases: [...input.manifest.aliases],
    summary: input.manifest.summary,
    domain: input.manifest.domain,
    tags: [...input.manifest.tags],
    status: input.manifest.status,
    ...(input.manifest.supersededBy === undefined ? {} : { supersededBy: input.manifest.supersededBy }),
    ...(input.manifest.validFrom === undefined ? {} : { validFrom: input.manifest.validFrom }),
    ...(input.manifest.validTo === undefined ? {} : { validTo: input.manifest.validTo }),
    ...(input.manifest.allowedReaders !== undefined && input.manifest.allowedReaders.length > 0
      ? { allowedReaders: [...input.manifest.allowedReaders] }
      : {}),
    relations: [...input.manifest.relations],
    outline: [...outline],
  };

  const sourceRef: KbDocumentSourceRefV1 = {
    filename: sourceFilename,
    mediaType: sourceMediaType,
    sha256: sourceSha,
    byteLength: sourceBytes.byteLength,
  };
  const viewRef: KbDocumentViewRefV1 = {
    filename: "view.md",
    mediaType: "text/markdown",
    sha256: viewSha,
    byteLength: viewBytes.byteLength,
    lineCount: countMarkdownLines(input.viewMarkdown),
  };

  const assetRefs: KbDocumentAssetRefV1[] = [];
  const blobsBySha = new Map<string, KbDocumentContentBlob>();
  blobsBySha.set(sourceSha, {
    sha256: sourceSha,
    size: sourceBytes.byteLength,
    mediaType: sourceMediaType,
    body: input.sourceBytes ? sourceBytes : input.viewMarkdown,
  });
  if (!blobsBySha.has(viewSha)) {
    blobsBySha.set(viewSha, {
      sha256: viewSha,
      size: viewBytes.byteLength,
      mediaType: "text/markdown",
      body: input.viewMarkdown,
    });
  }
  for (const asset of input.assets ?? []) {
    const assetSha = sha256Bytes(asset.body);
    assetRefs.push({
      path: asset.path,
      mediaType: asset.mediaType,
      sha256: assetSha,
      byteLength: asset.body.byteLength,
      ...(asset.page === undefined ? {} : { page: asset.page }),
    });
    if (!blobsBySha.has(assetSha)) {
      blobsBySha.set(assetSha, {
        sha256: assetSha,
        size: asset.body.byteLength,
        mediaType: asset.mediaType,
        body: asset.body,
      });
    }
  }

  const event: KbDocumentEventV1 = {
    schema: KB_DOCUMENT_EVENT_SCHEMA,
    eventId: input.eventId,
    workspaceRevision: input.workspaceRevision,
    opId: input.opId,
    type: "kb_document_upserted",
    actor: input.actor,
    source: input.source,
    occurredAt: input.occurredAt,
    payload: {
      docId: input.docId,
      documentRevision: input.documentRevision,
      manifest,
      source: sourceRef,
      view: viewRef,
      assets: assetRefs,
    },
  };
  const errors = validateCurrentKbDocumentEvent(event);
  if (errors.length) throw new Error(errors.join("; "));
  return {
    event,
    plan: kbDocumentWritePlan(event),
    blobs: [...blobsBySha.values()],
  };
}

export function reduceKbDocumentEvent(current: KbDocumentRecord | null, event: KbDocumentEventV1): KbDocumentRecord {
  return {
    schema: KB_DOCUMENT_BUNDLE_SCHEMA,
    docId: event.payload.docId,
    scope: "shared",
    revision: event.payload.documentRevision,
    workspaceRevision: event.workspaceRevision,
    manifest: event.payload.manifest,
    source: event.payload.source,
    view: event.payload.view,
    assets: event.payload.assets,
    createdAt: current?.createdAt ?? event.occurredAt,
    updatedAt: event.occurredAt,
  };
}

export function kbDocumentPageLimit(limit?: number): number {
  if (limit === undefined) return KB_CATALOG_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) return KB_CATALOG_DEFAULT_LIMIT;
  return Math.min(limit, KB_CATALOG_MAX_LIMIT);
}

export function kbDocumentCursor(cursor?: string): string {
  return typeof cursor === "string" ? cursor : "";
}

export function kbDocumentNextCursor(matched: readonly { readonly docId: string }[], limit: number): string | null {
  return matched.length > limit ? matched[limit - 1]!.docId : null;
}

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
  readonly mode: "section" | "lines" | "page" | "image" | "full";
  readonly section?: string;
  readonly page?: number;
  readonly startLine?: number;
  readonly endLine?: number;
}): string {
  if (input.mode === "image" && typeof input.page === "number") {
    return `image:page:${input.page}`;
  }
  const lineSpan = `L${input.startLine ?? 0}..L${input.endLine ?? 0}`;
  if (input.mode === "page" && typeof input.page === "number") {
    return `page:${input.page} (${lineSpan})`;
  }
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
  readonly mode: "section" | "lines" | "page" | "image" | "full";
  readonly section?: string;
  readonly page?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly mountId?: string;
}): KbReadRefV1 {
  const rawRange = formatKbReadRange(input);
  const safeRange = containsHostAbsolutePath(rawRange)
    ? typeof input.page === "number"
      ? `page:${input.page}`
      : `L${input.startLine ?? 0}..L${input.endLine ?? 0}`
    : rawRange;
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

const KB_CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;

/**
 * Preprocess text for KB FTS5 / unicode61 indexing and query tokenization:
 * - Non-CJK runs (Latin, digits, diacritics, path symbols) stay verbatim with zero changes.
 * - Separates CJK runs (`\p{Script=Han}` and Hiragana/Katakana) from adjacent non-CJK characters.
 * - Preserves isolated single CJK characters (`L = 1`) and expands runs with `L >= 2` into
 *   overlapping 2-character bigrams only (no extra unigrams) to keep phrase precision & abstention.
 */
export function prepareKbSearchText(raw: string): string {
  if (!raw) return raw;
  return raw.replace(KB_CJK_RUN_PATTERN, (run, offset: number, source: string) => {
    const chars = Array.from(run);
    let expanded: string;
    if (chars.length <= 1) {
      expanded = run;
    } else {
      const bigrams: string[] = [];
      for (let i = 0; i < chars.length - 1; i += 1) {
        bigrams.push(`${chars[i]!}${chars[i + 1]!}`);
      }
      expanded = bigrams.join(" ");
    }
    const prevChar = offset > 0 ? source[offset - 1]! : "";
    const nextIndex = offset + run.length;
    const nextChar = nextIndex < source.length ? source[nextIndex]! : "";
    const needsLeadingSpace = prevChar.length > 0 && !/\s/u.test(prevChar);
    const needsTrailingSpace = nextChar.length > 0 && !/\s/u.test(nextChar);
    return `${needsLeadingSpace ? " " : ""}${expanded}${needsTrailingSpace ? " " : ""}`;
  });
}

/**
 * Deterministic unicode61-compatible query term tokenizer (pure JS fallback & hit-locator).
 * Expands CJK runs via `prepareKbSearchText`, strips diacritics (NFD combining marks),
 * folds case, and splits on non-letter/number characters.
 */
export function tokenizeKbQueryTerms(raw: string): readonly string[] {
  const normalized = prepareKbSearchText(raw)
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
  const tokens = new Set(foldForMatch(prepareKbSearchText(text)).match(/[\p{L}\p{N}]+/gu) ?? []);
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
    const lineTokens = new Set(foldForMatch(prepareKbSearchText(line)).match(/[\p{L}\p{N}]+/gu) ?? []);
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

export function matchesKbDocumentListFilter(
  record: Pick<KbDocumentBundleV1, "manifest">,
  query: {
    readonly domain?: string;
    readonly tag?: string;
    readonly includeArchived?: boolean;
    readonly aclPrincipals?: readonly string[];
  },
): boolean {
  if (!isKbDocumentAllowedForPrincipals(record.manifest.allowedReaders, query.aclPrincipals)) return false;
  if (query.includeArchived !== true && record.manifest.status !== "active") return false;
  if (query.domain !== undefined && record.manifest.domain !== query.domain) return false;
  if (query.tag !== undefined && !record.manifest.tags.includes(query.tag)) return false;
  return true;
}

export const kbDocumentJudgments = [
  {
    id: "kb-document-bundle-validation",
    symbol: "packages/kernel/src/domain/kb-document-bundle.ts#validateKbDocumentBundleV1",
    inputs: ["unknown kb-document-bundle/v1 payload"],
    output: "readonly string[] validation issues",
    failureCodes: ["invalid_field"],
    explain: "Validate kb-document-bundle/v1 manifests, outlines, relations, source/view refs, and asset refs.",
    consumers: ["packages/daemon/src/daemon-host/local-kb-store.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-document-bundle.ts#validateKbDocumentBundleV1:2b96258d327854a2e2e3b1a5e669b4bd",
        route: "validateKbDocumentBundleV1",
      },
    ],
  },
  {
    id: "kb-document-acl-eligibility",
    symbol: "packages/kernel/src/domain/kb-document-event.ts#isKbDocumentAllowedForPrincipals",
    inputs: ["manifest.allowedReaders", "caller aclPrincipals"],
    output: "boolean",
    failureCodes: ["authorization_denied"],
    explain:
      "Determine whether a caller principal set satisfies a KB document's allowedReaders ACL (empty/undefined means unrestricted repository reader access).",
    consumers: [
      "packages/kernel/src/domain/kb-document-event.ts",
      "packages/application/src/queries/kb-search.ts",
      "packages/application/src/queries/kb-trace.ts",
      "packages/application/src/queries/kb-read.ts",
    ],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#isKbDocumentAllowedForPrincipals:cf0967b92308d72766a06eb079b7c68c",
        route: "isKbDocumentAllowedForPrincipals",
      },
    ],
  },
  {
    id: "kb-read-ref-validation",
    symbol: "packages/kernel/src/domain/kb-document-event.ts#validateKbReadRefV1",
    inputs: ["unknown kb-read-ref/v1 audit payload"],
    output: "readonly string[] validation issues",
    failureCodes: ["invalid_field"],
    explain:
      "Validate sanitized execution readRefs entries and fail closed if any host absolute path or malformed docId@revision reference appears.",
    consumers: ["packages/kernel/src/domain/execution.ts", "packages/daemon/src/daemon-host/kb-read-audit.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#validateKbReadRefV1:431f900934eeb9d23c86094c761c1a48",
        route: "validateKbReadRefV1",
      },
    ],
  },
  {
    id: "kb-spreadsheet-view-validation",
    symbol: "packages/kernel/src/domain/kb-ingest-adapter.ts#validateSpreadsheetViewMarkdown",
    inputs: ["spreadsheet view.md Markdown", "immutable source.<ext> filename"],
    output: "SpreadsheetViewValidationResult",
    failureCodes: ["kb_excel_full_table_forbidden"],
    explain:
      "Enforce the Excel/CSV anti-bloat invariant: view.md must remain a <=8 KiB Schema card with <=5 sample rows per table and reference readonly source.<ext>.",
    consumers: ["packages/kernel/src/domain/kb-ingest-adapter.ts", "packages/application/src/commands/kb-write.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-ingest-adapter.ts#validateSpreadsheetViewMarkdown:b54bb1f84673cbd07cff9e3078002539",
        route: "validateSpreadsheetViewMarkdown",
      },
    ],
  },
  {
    id: "kb-ingest-adapter-ingest-validation",
    symbol: "packages/kernel/src/domain/kb-ingest-adapter.ts#validateKbIngestAdapterIngestResultV1",
    inputs: ["unknown kb-ingest-adapter/v1 ingest response payload"],
    output: "structured ok/code/issues validation result",
    failureCodes: ["kb_ingest_failed", "kb_excel_full_table_forbidden"],
    explain:
      "Validate pluggable kb-ingest-adapter/v1 ingest responses and delegate spreadsheet view.md ceiling verification to validateSpreadsheetViewMarkdown.",
    consumers: [],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-ingest-adapter.ts#validateKbIngestAdapterIngestResultV1:a54533884ff61072a90a7a2963226c07",
        route: "validateKbIngestAdapterIngestResultV1",
      },
    ],
  },
  {
    id: "kb-ingest-adapter-render-validation",
    symbol: "packages/kernel/src/domain/kb-ingest-adapter.ts#validateKbIngestAdapterRenderPageResultV1",
    inputs: ["unknown kb-ingest-adapter/v1 render-page response payload"],
    output: "structured ok/code/issues validation result",
    failureCodes: ["kb_page_renderer_unavailable", "kb_page_out_of_range", "kb_page_render_failed"],
    explain:
      "Validate pluggable kb-ingest-adapter/v1 single-page PNG render responses and preserve deterministic degradation codes when renderers are absent.",
    consumers: ["packages/daemon/src/daemon-host/kb-ingest-runner.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/kb-ingest-adapter.ts#validateKbIngestAdapterRenderPageResultV1:cbf763656fd1cb51a5ff1427fd8e2e34",
        route: "validateKbIngestAdapterRenderPageResultV1",
      },
    ],
  },
] as const satisfies readonly OntologyJudgmentDeclaration[];

export const kbDocumentPolicies = [
  {
    id: "kb-catalog-pagination",
    ownerRef: "document",
    unit: "catalog cards per page",
    bounds: "1..100 cards per page (default 20), returning a nextCursor when additional cards remain.",
    defaultValue: KB_CATALOG_DEFAULT_LIMIT,
    version: 1,
    scope: "KB catalog pagination across local-private and center-shared scopes",
    reason: "Bounded catalog pages prevent single-response tool truncation as the knowledge base grows.",
    fixtures: [
      "packages/kernel/test/kb-document-bundle.test.ts",
      "packages/storage/test/store/kb-document-projection.test.ts",
    ],
    sources: [
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-bundle.ts#KB_CATALOG_DEFAULT_LIMIT:8504ff37784805ca868a35a06ae6091e",
        route: "KB_CATALOG_DEFAULT_LIMIT",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-bundle.ts#KB_CATALOG_MAX_LIMIT:fb676d5becfe3ee4d634370953c57579",
        route: "KB_CATALOG_MAX_LIMIT",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#kbDocumentPageLimit:0bc96b8bf95f0378d3148801baaf0f86",
        route: "kbDocumentPageLimit",
      },
      {
        candidateId:
          "policy:packages/application:packages/application/src/queries/kb-read.ts#readKbCatalog.nextCursor:57aacbac364260f0e179e818544d8643",
        route: "readKbCatalog",
      },
    ],
  },
  {
    id: "kb-search-limit",
    ownerRef: "document",
    unit: "search hits per query",
    bounds:
      "1..100 ranked hits per search query (default 20), applied after SQL/index pre-filter ACL and active-status shielding.",
    defaultValue: KB_SEARCH_DEFAULT_LIMIT,
    version: 1,
    scope: "Tiered BM25 KB search across SQLite, PostgreSQL/PGlite, and local-private backends",
    reason:
      "Bounded ranked search results keep tool responses compact and deterministic without truncating raw passages.",
    fixtures: ["packages/kernel/test/kb-search.test.ts", "packages/storage/test/store/kb-search-projection.test.ts"],
    sources: [
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#KB_SEARCH_DEFAULT_LIMIT:cc412395f89714056e958f4702146ed7",
        route: "KB_SEARCH_DEFAULT_LIMIT",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#KB_SEARCH_MAX_LIMIT:219414458f417328dbf02bde9ee72e94",
        route: "KB_SEARCH_MAX_LIMIT",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#kbSearchLimit:efe3faec7f6110ceca37cad0e580749b",
        route: "kbSearchLimit",
      },
    ],
  },
  {
    id: "kb-document-acl-readers",
    ownerRef: "document",
    unit: "allowed reader principal identifiers",
    bounds:
      "Empty/omitted allowedReaders permits any repository-read principal; non-empty allowedReaders restricts read, search, and trace visibility to matching caller principals.",
    defaultValue: "unrestricted",
    version: 1,
    scope: "Pre-filter document-level ACL normalization and checks across KB writers, manifests, and queries",
    reason:
      "Empty allowedReaders is omitted consistently across writers so pre-filter ACL checks and projections agree on unrestricted vs restricted documents.",
    fixtures: [
      "packages/kernel/test/kb-search.test.ts",
      "packages/storage/test/store/kb-search-projection.test.ts",
      "packages/daemon/test/kb-search-trace-audit.integration.test.ts",
    ],
    sources: [
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#isKbDocumentAllowedForPrincipals:5796cf4ca1311ed3e8763865d4660c1e",
        route: "isKbDocumentAllowedForPrincipals",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-bundle.ts#parseKbMarkdownFrontmatter:e22970069a3acd5046f3da33be91aa5b",
        route: "parseKbMarkdownFrontmatter",
      },
      {
        candidateId:
          "policy:packages/kernel:packages/kernel/src/domain/kb-document-event.ts#compileKbDocumentUpserted.manifest:9e5100d983d525cfaab0009e7e92c470",
        route: "compileKbDocumentUpserted",
      },
      {
        candidateId:
          "policy:packages/application:packages/application/src/commands/kb-write.ts#executeKbPut.manifestInput:88483490afb82726a25c5ce9305a96a0",
        route: "executeKbPut",
      },
      {
        candidateId:
          "policy:packages/daemon:packages/daemon/src/daemon-host/local-kb-store.ts#putLocalKbBundle.manifest:9e5100d983d525cfaab0009e7e92c470",
        route: "putLocalKbBundle",
      },
    ],
  },
] as const satisfies readonly OntologyPolicyDeclaration[];
