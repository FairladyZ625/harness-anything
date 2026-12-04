import {
  KB_CATALOG_DEFAULT_SUMMARY_CHARS,
  kbCatalogCardFromBundle,
  kbQueryScopes,
  type KbDocumentBundleV1,
  type KbQueryScope,
  type KbScope,
  type LocalKbStorePort,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  DISABLED_SEMANTIC_RECALL_PROVIDER,
  KB_SEARCH_DEFAULT_LIMIT,
  KB_SEARCH_SCHEMA,
  computeTieredBm25Score,
  isKbDocumentAllowedForPrincipals,
  kbSearchLimit,
  locateKbSearchHit,
  matchesKbDocumentListFilter,
  prepareKbSearchText,
  tokenizeKbQueryTerms,
  type KbSearchBackendHit,
  type KbSearchHitV1,
  type OptionalSemanticRecallProvider,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { TaskProjectionQueries } from "@harness-anything/kernel";
import { KbQueryError } from "./kb-read.ts";

export interface KbSearchPorts {
  readonly projection?: Pick<TaskProjectionQueries, "readCut" | "readKbDocuments" | "searchKbDocuments">;
  readonly readContentBlob?: (sha256: string) => Uint8Array | null;
  readonly localStore?: Pick<LocalKbStorePort, "listBundles" | "getBundle" | "readView" | "searchBundles">;
  /** Optional semantic recall slot; defaults to `null` (disabled, zero IO/network). */
  readonly semanticProvider?: OptionalSemanticRecallProvider | null;
}

export interface KbSearchQueryInput {
  readonly query: string;
  readonly scope?: KbQueryScope;
  readonly domain?: string;
  readonly tag?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly maxSummaryChars?: number;
  readonly aclPrincipals?: readonly string[];
}

export interface KbSearchResult {
  readonly schema: typeof KB_SEARCH_SCHEMA;
  readonly query: string;
  readonly scope: KbQueryScope;
  readonly includeArchived: boolean;
  readonly semanticRecallUsed: boolean;
  readonly hits: readonly KbSearchHitV1[];
  readonly watermark: number;
  readonly sourceRevision: number;
}

function resolveSearchScope(raw: unknown): KbQueryScope {
  if (raw === undefined) return "all";
  if (typeof raw === "string" && (kbQueryScopes as readonly string[]).includes(raw)) {
    return raw as KbQueryScope;
  }
  throw new KbQueryError("invalid_field", `KB scope must be one of: ${kbQueryScopes.join(", ")}.`);
}

function countTermOccurrences(text: string): Map<string, number> {
  const normalized = prepareKbSearchText(text)
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .toLowerCase();
  const counts = new Map<string, number>();
  for (const token of normalized.match(/[\p{L}\p{N}]+/gu) ?? []) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

/** Pure fallback used only when a test-double LocalKbStorePort omits `searchBundles`. */
function fallbackSearchLocalStore(
  localStore: Pick<LocalKbStorePort, "listBundles" | "readView">,
  query: {
    readonly query: string;
    readonly domain?: string;
    readonly tag?: string;
    readonly includeArchived: boolean;
    readonly limit: number;
    readonly aclPrincipals?: readonly string[];
  },
): readonly KbSearchBackendHit[] {
  const queryTerms = tokenizeKbQueryTerms(query.query);
  if (queryTerms.length === 0) return [];
  const allBundles = localStore.listBundles();
  const indexed = allBundles.map((bundle) => {
    const viewMarkdown = localStore.readView(bundle.docId) ?? "";
    const titleCounts = countTermOccurrences(bundle.manifest.title);
    const aliasCounts = countTermOccurrences(bundle.manifest.aliases.join(" "));
    const summaryCounts = countTermOccurrences(bundle.manifest.summary);
    const bodyCounts = countTermOccurrences(viewMarkdown);
    let totalLen = 0;
    for (const c of titleCounts.values()) totalLen += c;
    for (const c of aliasCounts.values()) totalLen += c;
    for (const c of summaryCounts.values()) totalLen += c;
    for (const c of bodyCounts.values()) totalLen += c;
    return { bundle, viewMarkdown, titleCounts, aliasCounts, summaryCounts, bodyCounts, totalLen };
  });
  const corpusSize = indexed.length;
  if (corpusSize === 0) return [];
  const avgDocLength = indexed.reduce((sum, item) => sum + item.totalLen, 0) / corpusSize;
  const dfByTerm = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const item of indexed) {
      if (
        item.titleCounts.has(term) ||
        item.aliasCounts.has(term) ||
        item.summaryCounts.has(term) ||
        item.bodyCounts.has(term)
      ) {
        df += 1;
      }
    }
    dfByTerm.set(term, df);
  }
  const scored: KbSearchBackendHit[] = [];
  for (const item of indexed) {
    if (
      !matchesKbDocumentListFilter(item.bundle, {
        domain: query.domain,
        tag: query.tag,
        includeArchived: query.includeArchived,
        ...(query.aclPrincipals === undefined ? {} : { aclPrincipals: query.aclPrincipals }),
      })
    ) {
      continue;
    }
    const matchesAll = queryTerms.every(
      (term) =>
        item.titleCounts.has(term) ||
        item.aliasCounts.has(term) ||
        item.summaryCounts.has(term) ||
        item.bodyCounts.has(term),
    );
    if (!matchesAll) continue;
    const score = computeTieredBm25Score({
      corpusSize,
      avgDocLength,
      docTotalLength: item.totalLen,
      terms: queryTerms.map((term) => ({
        docFreq: dfByTerm.get(term) ?? 1,
        tfTitle: item.titleCounts.get(term) ?? 0,
        tfAliases: item.aliasCounts.get(term) ?? 0,
        tfSummary: item.summaryCounts.get(term) ?? 0,
        tfBody: item.bodyCounts.get(term) ?? 0,
      })),
    });
    const location = locateKbSearchHit({
      manifest: item.bundle.manifest,
      viewMarkdown: item.viewMarkdown,
      queryTerms,
    });
    scored.push({
      bundle: item.bundle,
      score,
      matchedFields: location.matchedFields,
      hitHeading: location.hitHeading,
      hitLine: location.hitLine,
      hitPage: location.hitPage,
    });
  }
  return scored
    .sort((left, right) => right.score - left.score || left.bundle.docId.localeCompare(right.bundle.docId))
    .slice(0, query.limit);
}

function resolveAuthorizedBundle(
  ports: KbSearchPorts,
  scope: KbScope,
  docId: string,
  filters: {
    readonly domain?: string;
    readonly tag?: string;
    readonly includeArchived: boolean;
    readonly aclPrincipals?: readonly string[];
  },
): { readonly bundle: KbDocumentBundleV1; readonly viewMarkdown: string } | null {
  if (scope === "local") {
    const bundle = ports.localStore?.getBundle(docId) ?? null;
    if (
      !bundle ||
      !isKbDocumentAllowedForPrincipals(bundle.manifest.allowedReaders, filters.aclPrincipals) ||
      !matchesKbDocumentListFilter(bundle, filters)
    ) {
      return null;
    }
    return { bundle, viewMarkdown: ports.localStore?.readView(docId) ?? "" };
  }
  if (!ports.projection) return null;
  const read = ports.projection.readKbDocuments({
    by: "id",
    docId,
    ...(filters.aclPrincipals === undefined ? {} : { aclPrincipals: filters.aclPrincipals }),
  });
  if (read.status !== "ready" || !read.records[0]) return null;
  const bundle = read.records[0];
  if (
    !isKbDocumentAllowedForPrincipals(bundle.manifest.allowedReaders, filters.aclPrincipals) ||
    !matchesKbDocumentListFilter(bundle, filters)
  ) {
    return null;
  }
  const bytes = ports.readContentBlob?.(bundle.view.sha256) ?? null;
  const viewMarkdown = bytes ? new TextDecoder("utf-8", { fatal: false }).decode(bytes) : "";
  return { bundle, viewMarkdown };
}

/**
 * Dual-scope tiered BM25 KB search (dec_D75C5F36D3E0C4D2346D4B3961 CH1/CH2).
 * Enforces pre-filter ACL and active-status shielding before ranking/limit, returns structured
 * catalog cards + hit heading/line/page (zero 500-token chunks), and keeps semantic recall disabled
 * unless an enabled `OptionalSemanticRecallProvider` is explicitly injected.
 */
export function searchKbDocuments(ports: KbSearchPorts, input: KbSearchQueryInput): KbSearchResult {
  const rawQuery = typeof input.query === "string" ? input.query.trim() : "";
  if (!rawQuery) {
    throw new KbQueryError("invalid_field", "KB search query must be non-empty.");
  }
  const scope = resolveSearchScope(input.scope);
  const includeArchived = input.includeArchived === true;
  const limit = kbSearchLimit(input.limit ?? KB_SEARCH_DEFAULT_LIMIT);
  const maxSummaryChars = input.maxSummaryChars ?? KB_CATALOG_DEFAULT_SUMMARY_CHARS;

  const merged = new Map<string, KbSearchBackendHit>();
  let watermark = 0;
  let sourceRevision = 0;

  if (scope === "local" || scope === "all") {
    if (ports.localStore) {
      const localHits = ports.localStore.searchBundles
        ? ports.localStore.searchBundles({
            query: rawQuery,
            ...(input.domain === undefined ? {} : { domain: input.domain }),
            ...(input.tag === undefined ? {} : { tag: input.tag }),
            includeArchived,
            limit,
            ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
          })
        : fallbackSearchLocalStore(ports.localStore, {
            query: rawQuery,
            ...(input.domain === undefined ? {} : { domain: input.domain }),
            ...(input.tag === undefined ? {} : { tag: input.tag }),
            includeArchived,
            limit,
            ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
          });
      for (const hit of localHits) {
        merged.set(`local:${hit.bundle.docId}`, hit);
      }
    }
  }

  if (scope === "shared" || scope === "all") {
    if (!ports.projection) {
      throw new KbQueryError("repo_unavailable", "Shared KB projection is unavailable.");
    }
    const sharedRead = ports.projection.searchKbDocuments({
      query: rawQuery,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.tag === undefined ? {} : { tag: input.tag }),
      includeArchived,
      limit,
      ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
    });
    if (sharedRead.status !== "ready") {
      throw new KbQueryError(
        "projection_pending",
        `Shared KB projection is catching up (${sharedRead.watermark}/${sharedRead.sourceRevision}).`,
      );
    }
    watermark = sharedRead.watermark;
    sourceRevision = sharedRead.sourceRevision;
    for (const hit of sharedRead.hits) {
      merged.set(`shared:${hit.bundle.docId}`, hit);
    }
  } else if (ports.projection) {
    const cut = ports.projection.readCut();
    watermark = cut.watermark;
    sourceRevision = cut.sourceRevision;
  }

  // Optional semantic recall slot: strictly disabled (null) by default with zero IO/network.
  const semanticProvider = ports.semanticProvider ?? DISABLED_SEMANTIC_RECALL_PROVIDER;
  let semanticRecallUsed = false;
  if (semanticProvider !== null && semanticProvider.enabled === true) {
    semanticRecallUsed = true;
    const queryTerms = tokenizeKbQueryTerms(rawQuery);
    const candidates = semanticProvider.recall({
      query: rawQuery,
      scope,
      ...(input.domain === undefined ? {} : { domain: input.domain }),
      ...(input.tag === undefined ? {} : { tag: input.tag }),
      includeArchived,
      limit,
    });
    for (const candidate of candidates) {
      if (scope !== "all" && candidate.scope !== scope) continue;
      const key = `${candidate.scope}:${candidate.docId}`;
      const existing = merged.get(key);
      if (existing) {
        const boost = Number.isFinite(candidate.score) && candidate.score > 0 ? candidate.score : 0;
        merged.set(key, { ...existing, score: existing.score + boost });
        continue;
      }
      // Fail-closed re-verification against ACL, status, domain, and tag before admitting semantic hits.
      const authorized = resolveAuthorizedBundle(ports, candidate.scope, candidate.docId, {
        domain: input.domain,
        tag: input.tag,
        includeArchived,
        ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
      });
      if (!authorized) continue;
      const location = locateKbSearchHit({
        manifest: authorized.bundle.manifest,
        viewMarkdown: authorized.viewMarkdown,
        queryTerms,
      });
      merged.set(key, {
        bundle: authorized.bundle,
        score: Number.isFinite(candidate.score) && candidate.score > 0 ? candidate.score : 0,
        matchedFields: location.matchedFields,
        hitHeading: candidate.hitHeading ?? location.hitHeading,
        hitLine: candidate.hitLine ?? location.hitLine,
        hitPage: candidate.hitPage ?? location.hitPage,
      });
    }
  }

  const ranked = [...merged.values()]
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.bundle.scope.localeCompare(right.bundle.scope) ||
        left.bundle.docId.localeCompare(right.bundle.docId),
    )
    .slice(0, limit);

  const hits: KbSearchHitV1[] = ranked.map((entry) => ({
    scope: entry.bundle.scope,
    score: entry.score,
    card: kbCatalogCardFromBundle(entry.bundle, maxSummaryChars),
    matchedFields: entry.matchedFields,
    hitHeading: entry.hitHeading,
    hitLine: entry.hitLine,
    hitPage: entry.hitPage,
  }));

  return {
    schema: KB_SEARCH_SCHEMA,
    query: rawQuery,
    scope,
    includeArchived,
    semanticRecallUsed,
    hits,
    watermark,
    sourceRevision,
  };
}
