import {
  KB_CATALOG_DEFAULT_LIMIT,
  KB_CATALOG_DEFAULT_SUMMARY_CHARS,
  KB_CATALOG_MAX_LIMIT,
  isValidKbDocId,
  kbCatalogCardFromBundle,
  kbQueryScopes,
  parseLineRangeSpec,
  readKbViewContent,
  type KbCatalogCardV1,
  type KbDocumentBundleV1,
  type KbOutlineHeading,
  type KbQueryScope,
  type KbScope,
  type LocalKbStorePort,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  createKbReadRef,
  isKbDocumentAllowedForPrincipals,
  kbDocumentPageLimit,
  matchesKbDocumentListFilter,
  type KbReadRefV1,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import {
  buildKbSpreadsheetSourceHandle,
  isKbSpreadsheetMediaType,
  kbRenderedPageAssetPath,
  supportsKbPageImageMediaType,
  type KbSourceHandleV1,
} from "@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import type { TaskProjectionQueries } from "@harness-anything/kernel";

export class KbQueryError extends Error {
  readonly code: string;
  readonly installHint?: string;
  readonly requiredTool?: string;
  readonly fallbackAction?: string;
  constructor(
    code: string,
    message: string,
    details?: {
      readonly installHint?: string;
      readonly requiredTool?: string;
      readonly fallbackAction?: string;
    },
  ) {
    super(message);
    this.name = "KbQueryError";
    this.code = code;
    if (details?.installHint) this.installHint = details.installHint;
    if (details?.requiredTool) this.requiredTool = details.requiredTool;
    if (details?.fallbackAction) this.fallbackAction = details.fallbackAction;
  }
}

export interface KbPageImageRenderRequest {
  readonly bundle: KbDocumentBundleV1;
  readonly page: number;
  readonly sourceFilename: string;
  readonly sourceMediaType: string;
  readonly sourceBytes: Uint8Array;
  readonly sourceLocalPath?: string;
}

export type KbPageImageRenderResponse =
  | {
      readonly ok: true;
      readonly mediaType: "image/png";
      readonly bytes: Uint8Array;
      readonly renderer: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly requiredTool?: string;
      readonly installHint?: string;
      readonly fallbackAction?: string;
    };

export interface KbReadPorts {
  readonly projection?: Pick<TaskProjectionQueries, "readCut" | "readKbDocuments">;
  readonly readContentBlob?: (sha256: string) => Uint8Array | null;
  readonly localStore?: Pick<LocalKbStorePort, "listBundles" | "getBundle" | "readView" | "readSource" | "readAsset">;
  readonly renderPageImage?: (request: KbPageImageRenderRequest) => Promise<KbPageImageRenderResponse>;
}

export interface KbCatalogQueryInput {
  readonly scope?: KbQueryScope;
  readonly domain?: string;
  readonly tag?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  readonly maxSummaryChars?: number;
  readonly aclPrincipals?: readonly string[];
}

export interface KbCatalogResult {
  readonly schema: "kb-catalog/v1";
  readonly scope: KbQueryScope;
  readonly includeArchived: boolean;
  readonly items: readonly KbCatalogCardV1[];
  readonly nextCursor: string | null;
  readonly watermark: number;
  readonly sourceRevision: number;
}

export interface KbOutlineQueryInput {
  readonly docId: string;
  readonly scope?: KbQueryScope;
  readonly aclPrincipals?: readonly string[];
}

export interface KbOutlineResult {
  readonly schema: "kb-outline/v1";
  readonly docId: string;
  readonly scope: KbScope;
  readonly revision: number;
  readonly title: string;
  readonly status: KbDocumentBundleV1["manifest"]["status"];
  readonly domain: string;
  readonly lineCount: number;
  readonly outline: readonly KbOutlineHeading[];
}

export interface KbDocumentReadInput {
  readonly docId: string;
  readonly scope?: KbQueryScope;
  readonly section?: string;
  readonly lines?: string | { readonly start: number; readonly end: number };
  readonly page?: number;
  readonly mode?: "text" | "image";
  readonly full?: boolean;
  readonly aclPrincipals?: readonly string[];
}

export interface KbDocumentReadResult {
  readonly schema: "kb-read/v1";
  readonly docId: string;
  readonly scope: KbScope;
  readonly revision: number;
  readonly viewSha256: string;
  readonly title: string;
  readonly status: KbDocumentBundleV1["manifest"]["status"];
  readonly mode: "section" | "lines" | "page" | "full";
  readonly section?: string;
  readonly page?: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly content: string;
  readonly readRef: KbReadRefV1;
  readonly sourceHandle?: KbSourceHandleV1;
}

export interface KbDocumentImageReadResult {
  readonly schema: "kb-read/v1";
  readonly docId: string;
  readonly scope: KbScope;
  readonly revision: number;
  readonly title: string;
  readonly status: KbDocumentBundleV1["manifest"]["status"];
  readonly mode: "image";
  readonly page: number;
  readonly mediaType: "image/png";
  readonly base64: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly renderer: string;
  readonly cached: boolean;
  readonly assetPath?: string;
  readonly width?: number;
  readonly height?: number;
  readonly readRef: KbReadRefV1;
}

function resolveQueryScope(raw: unknown): KbQueryScope {
  if (raw === undefined) return "all";
  if (typeof raw === "string" && (kbQueryScopes as readonly string[]).includes(raw)) {
    return raw as KbQueryScope;
  }
  throw new KbQueryError("invalid_field", `KB scope must be one of: ${kbQueryScopes.join(", ")}.`);
}

function catalogSortKey(bundle: Pick<KbDocumentBundleV1, "scope" | "docId">): string {
  return `${bundle.scope}:${bundle.docId}`;
}

function readAllSharedBundles(
  projection: Pick<TaskProjectionQueries, "readKbDocuments">,
  filters: {
    readonly domain?: string;
    readonly tag?: string;
    readonly includeArchived?: boolean;
    readonly aclPrincipals?: readonly string[];
  },
): { readonly bundles: readonly KbDocumentBundleV1[]; readonly watermark: number; readonly sourceRevision: number } {
  const bundles: KbDocumentBundleV1[] = [];
  let cursor: string | undefined;
  let watermark: number;
  let sourceRevision: number;
  for (;;) {
    const page = projection.readKbDocuments({
      by: "list",
      ...(filters.domain === undefined ? {} : { domain: filters.domain }),
      ...(filters.tag === undefined ? {} : { tag: filters.tag }),
      includeArchived: filters.includeArchived === true,
      ...(filters.aclPrincipals === undefined ? {} : { aclPrincipals: filters.aclPrincipals }),
      limit: KB_CATALOG_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.status !== "ready") {
      throw new KbQueryError(
        "projection_pending",
        `Shared KB projection is catching up (${page.watermark}/${page.sourceRevision}).`,
      );
    }
    watermark = page.watermark;
    sourceRevision = page.sourceRevision;
    bundles.push(...page.records);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { bundles, watermark, sourceRevision };
}

export function readKbCatalog(ports: KbReadPorts, input: KbCatalogQueryInput = {}): KbCatalogResult {
  const scope = resolveQueryScope(input.scope);
  const includeArchived = input.includeArchived === true;
  const limit = kbDocumentPageLimit(input.limit ?? KB_CATALOG_DEFAULT_LIMIT);
  const maxSummaryChars = input.maxSummaryChars ?? KB_CATALOG_DEFAULT_SUMMARY_CHARS;
  const cursor = typeof input.cursor === "string" ? input.cursor : "";

  const bundles: KbDocumentBundleV1[] = [];
  let watermark = 0;
  let sourceRevision = 0;

  if (scope === "local" || scope === "all") {
    const localBundles = ports.localStore?.listBundles() ?? [];
    for (const bundle of localBundles) {
      if (
        matchesKbDocumentListFilter(bundle, {
          domain: input.domain,
          tag: input.tag,
          includeArchived,
          ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
        })
      ) {
        bundles.push(bundle);
      }
    }
  }

  if (scope === "shared" || scope === "all") {
    if (!ports.projection) {
      throw new KbQueryError("repo_unavailable", "Shared KB projection is unavailable.");
    }
    if (scope === "shared") {
      const sharedCursor = cursor.startsWith("shared:") ? cursor.slice("shared:".length) : cursor;
      const page = ports.projection.readKbDocuments({
        by: "list",
        ...(input.domain === undefined ? {} : { domain: input.domain }),
        ...(input.tag === undefined ? {} : { tag: input.tag }),
        includeArchived,
        ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
        limit,
        ...(sharedCursor ? { cursor: sharedCursor } : {}),
      });
      if (page.status !== "ready") {
        throw new KbQueryError(
          "projection_pending",
          `Shared KB projection is catching up (${page.watermark}/${page.sourceRevision}).`,
        );
      }
      return {
        schema: "kb-catalog/v1",
        scope,
        includeArchived,
        items: page.records.map((record) => kbCatalogCardFromBundle(record, maxSummaryChars)),
        nextCursor: page.nextCursor ? `shared:${page.nextCursor}` : null,
        watermark: page.watermark,
        sourceRevision: page.sourceRevision,
      };
    }
    const shared = readAllSharedBundles(ports.projection, {
      domain: input.domain,
      tag: input.tag,
      includeArchived,
      ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
    });
    watermark = shared.watermark;
    sourceRevision = shared.sourceRevision;
    bundles.push(...shared.bundles);
  } else if (ports.projection) {
    const cut = ports.projection.readCut();
    watermark = cut.watermark;
    sourceRevision = cut.sourceRevision;
  }

  const ordered = bundles.sort((left, right) => catalogSortKey(left).localeCompare(catalogSortKey(right)));
  const afterCursor = cursor ? ordered.filter((bundle) => catalogSortKey(bundle) > cursor) : ordered;
  const pageItems = afterCursor.slice(0, limit);
  const nextCursor =
    afterCursor.length > limit && pageItems.length > 0 ? catalogSortKey(pageItems[pageItems.length - 1]!) : null;

  return {
    schema: "kb-catalog/v1",
    scope,
    includeArchived,
    items: pageItems.map((bundle) => kbCatalogCardFromBundle(bundle, maxSummaryChars)),
    nextCursor,
    watermark,
    sourceRevision,
  };
}

function resolveBundleById(
  ports: KbReadPorts,
  docId: string,
  scope: KbQueryScope,
  aclPrincipals?: readonly string[],
): KbDocumentBundleV1 {
  if (!isValidKbDocId(docId)) {
    throw new KbQueryError("invalid_field", `Invalid KB docId "${docId}". Expected doc_<id>.`);
  }
  if (scope === "local") {
    const local = ports.localStore?.getBundle(docId) ?? null;
    if (!local || !isKbDocumentAllowedForPrincipals(local.manifest.allowedReaders, aclPrincipals)) {
      throw new KbQueryError("entity_not_found", `Local KB document ${docId} was not found.`);
    }
    return local;
  }
  if (scope === "shared") {
    if (!ports.projection) throw new KbQueryError("repo_unavailable", "Shared KB projection is unavailable.");
    const read = ports.projection.readKbDocuments({
      by: "id",
      docId,
      ...(aclPrincipals === undefined ? {} : { aclPrincipals }),
    });
    if (read.status !== "ready") {
      throw new KbQueryError(
        "projection_pending",
        `Shared KB projection is catching up (${read.watermark}/${read.sourceRevision}).`,
      );
    }
    const shared = read.records[0];
    if (!shared) throw new KbQueryError("entity_not_found", `Shared KB document ${docId} was not found.`);
    return shared;
  }

  if (ports.projection) {
    const read = ports.projection.readKbDocuments({
      by: "id",
      docId,
      ...(aclPrincipals === undefined ? {} : { aclPrincipals }),
    });
    if (read.status !== "ready") {
      throw new KbQueryError(
        "projection_pending",
        `Shared KB projection is catching up (${read.watermark}/${read.sourceRevision}).`,
      );
    }
    if (read.records[0]) return read.records[0];
  }
  const local = ports.localStore?.getBundle(docId) ?? null;
  if (local && isKbDocumentAllowedForPrincipals(local.manifest.allowedReaders, aclPrincipals)) return local;
  throw new KbQueryError("entity_not_found", `KB document ${docId} was not found in shared or local scope.`);
}

export function readKbOutline(ports: KbReadPorts, input: KbOutlineQueryInput): KbOutlineResult {
  const scope = resolveQueryScope(input.scope);
  const bundle = resolveBundleById(ports, input.docId, scope, input.aclPrincipals);
  return {
    schema: "kb-outline/v1",
    docId: bundle.docId,
    scope: bundle.scope,
    revision: bundle.revision,
    title: bundle.manifest.title,
    status: bundle.manifest.status,
    domain: bundle.manifest.domain,
    lineCount: bundle.view.lineCount,
    outline: bundle.manifest.outline,
  };
}

export function readKbDocument(ports: KbReadPorts, input: KbDocumentReadInput): KbDocumentReadResult {
  const scope = resolveQueryScope(input.scope);
  const bundle = resolveBundleById(ports, input.docId, scope, input.aclPrincipals);
  let viewMarkdown: string | null = null;
  if (bundle.scope === "local") {
    viewMarkdown = ports.localStore?.readView(bundle.docId) ?? null;
  } else {
    const bytes = ports.readContentBlob?.(bundle.view.sha256) ?? null;
    if (bytes !== null) {
      viewMarkdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
  }
  if (viewMarkdown === null) {
    throw new KbQueryError("invalid_store", `KB view blob for ${bundle.docId} is unavailable.`);
  }

  if (input.mode === "image") {
    throw new KbQueryError(
      "invalid_field",
      "Image mode requires async readKbDocumentPageImage() so on-demand rendering stays non-blocking.",
    );
  }

  let lines: { readonly start: number; readonly end: number } | undefined;
  if (typeof input.lines === "string") {
    const parsed = parseLineRangeSpec(input.lines);
    if (!parsed) {
      throw new KbQueryError(
        "invalid_field",
        `Invalid --lines range "${input.lines}". Expected start..end (e.g. 1..40).`,
      );
    }
    lines = parsed;
  } else if (input.lines !== undefined) {
    lines = input.lines;
  }

  const sliced = readKbViewContent(viewMarkdown, {
    ...(input.section === undefined ? {} : { section: input.section }),
    ...(lines === undefined ? {} : { lines }),
    ...(input.page === undefined ? {} : { page: input.page }),
    ...(input.full === true ? { full: true } : {}),
  });
  if (!sliced.ok) {
    throw new KbQueryError(sliced.code, sliced.message);
  }
  const readRef = createKbReadRef({
    scope: bundle.scope,
    docId: bundle.docId,
    revision: bundle.revision,
    mode: sliced.mode,
    ...(sliced.section === undefined ? {} : { section: sliced.section }),
    ...(sliced.page === undefined ? {} : { page: sliced.page }),
    startLine: sliced.startLine,
    endLine: sliced.endLine,
    ...(bundle.mountId === undefined ? {} : { mountId: bundle.mountId }),
  });
  const sourceHandle = isKbSpreadsheetMediaType(bundle.source.mediaType)
    ? buildKbSpreadsheetSourceHandle({
        filename: bundle.source.filename,
        mediaType: bundle.source.mediaType,
        sha256: bundle.source.sha256,
        byteLength: bundle.source.byteLength,
        ...(bundle.scope === "local" ? { localPath: ports.localStore?.readSource?.(bundle.docId)?.localPath } : {}),
      })
    : undefined;
  return {
    schema: "kb-read/v1",
    docId: bundle.docId,
    scope: bundle.scope,
    revision: bundle.revision,
    viewSha256: bundle.view.sha256,
    title: bundle.manifest.title,
    status: bundle.manifest.status,
    mode: sliced.mode,
    ...(sliced.section === undefined ? {} : { section: sliced.section }),
    ...(sliced.page === undefined ? {} : { page: sliced.page }),
    startLine: sliced.startLine,
    endLine: sliced.endLine,
    totalLines: sliced.totalLines,
    content: sliced.content,
    readRef,
    ...(sourceHandle === undefined ? {} : { sourceHandle }),
  };
}

export type PreparedKbDocumentPageImage =
  | { readonly kind: "cached"; readonly result: KbDocumentImageReadResult }
  | {
      readonly kind: "render";
      readonly bundle: KbDocumentBundleV1;
      readonly page: number;
      readonly request: KbPageImageRenderRequest;
    };

/**
 * Synchronous Phase 1 of `--mode image`: validates inputs, resolves the bundle & immutable
 * source bytes inside the read snapshot, and returns either a cached PNG or a render request
 * so callers can close the database read session before spawning an async external renderer.
 */
export function prepareKbDocumentPageImage(
  ports: Pick<KbReadPorts, "projection" | "readContentBlob" | "localStore">,
  input: KbDocumentReadInput,
): PreparedKbDocumentPageImage {
  const scope = resolveQueryScope(input.scope);
  if (input.section !== undefined || input.lines !== undefined || input.full === true) {
    throw new KbQueryError("invalid_field", "--mode image cannot be combined with --section, --lines, or --full.");
  }
  const page = input.page;
  if (page === undefined || !Number.isSafeInteger(page) || page < 1) {
    throw new KbQueryError("invalid_field", "--mode image requires --page <N> where N is a positive integer.");
  }

  const bundle = resolveBundleById(ports, input.docId, scope, input.aclPrincipals);
  if (!supportsKbPageImageMediaType(bundle.source.mediaType)) {
    throw new KbQueryError(
      "kb_adapter_unsupported_format",
      `Document ${bundle.docId} (${bundle.source.mediaType}) does not support page image rendering. Supported formats: PDF, PPTX.`,
      { fallbackAction: `Use ha kb read ${bundle.docId} --full or --section to read text.` },
    );
  }

  const expectedRenderedPagePath = kbRenderedPageAssetPath(page);
  const cachedAsset = bundle.assets.find(
    (asset) =>
      asset.path === expectedRenderedPagePath &&
      asset.mediaType === "image/png" &&
      (asset.page === undefined || asset.page === page),
  );
  if (cachedAsset) {
    const assetBytes =
      bundle.scope === "local"
        ? (ports.localStore?.readAsset?.(bundle.docId, cachedAsset.path) ?? null)
        : (ports.readContentBlob?.(cachedAsset.sha256) ?? null);
    if (assetBytes !== null && assetBytes.byteLength > 0) {
      const readRef = createKbReadRef({
        scope: bundle.scope,
        docId: bundle.docId,
        revision: bundle.revision,
        mode: "image",
        page,
        ...(bundle.mountId === undefined ? {} : { mountId: bundle.mountId }),
      });
      return {
        kind: "cached",
        result: {
          schema: "kb-read/v1",
          docId: bundle.docId,
          scope: bundle.scope,
          revision: bundle.revision,
          title: bundle.manifest.title,
          status: bundle.manifest.status,
          mode: "image",
          page,
          mediaType: "image/png",
          base64: Buffer.from(assetBytes).toString("base64"),
          sha256: cachedAsset.sha256,
          byteLength: assetBytes.byteLength,
          renderer: "cached-asset",
          cached: true,
          assetPath: cachedAsset.path,
          readRef,
        },
      };
    }
  }

  const localSource = bundle.scope === "local" ? (ports.localStore?.readSource?.(bundle.docId) ?? null) : null;
  const sourceBytes =
    bundle.scope === "local" ? (localSource?.bytes ?? null) : (ports.readContentBlob?.(bundle.source.sha256) ?? null);
  if (sourceBytes === null) {
    throw new KbQueryError(
      "invalid_store",
      `Immutable source blob (${bundle.source.filename}) for ${bundle.docId} is unavailable.`,
    );
  }

  return {
    kind: "render",
    bundle,
    page,
    request: {
      bundle,
      page,
      sourceFilename: bundle.source.filename,
      sourceMediaType: bundle.source.mediaType,
      sourceBytes,
      ...(localSource?.localPath ? { sourceLocalPath: localSource.localPath } : {}),
    },
  };
}

export function kbPageImageRenderError(
  rendered: Extract<KbPageImageRenderResponse, { readonly ok: false }>,
): KbQueryError {
  const details = [
    rendered.message,
    rendered.requiredTool ? `Required tool: ${rendered.requiredTool}.` : "",
    rendered.installHint ? `Install hint: ${rendered.installHint}` : "",
    rendered.fallbackAction ? `Fallback: ${rendered.fallbackAction}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return new KbQueryError(rendered.code || "kb_page_render_failed", details, {
    ...(rendered.requiredTool ? { requiredTool: rendered.requiredTool } : {}),
    ...(rendered.installHint ? { installHint: rendered.installHint } : {}),
    ...(rendered.fallbackAction ? { fallbackAction: rendered.fallbackAction } : {}),
  });
}

export function finalizeKbDocumentPageImage(
  bundle: KbDocumentBundleV1,
  page: number,
  rendered: KbPageImageRenderResponse,
): KbDocumentImageReadResult {
  if (!rendered.ok) {
    throw kbPageImageRenderError(rendered);
  }

  const readRef = createKbReadRef({
    scope: bundle.scope,
    docId: bundle.docId,
    revision: bundle.revision,
    mode: "image",
    page,
    ...(bundle.mountId === undefined ? {} : { mountId: bundle.mountId }),
  });
  return {
    schema: "kb-read/v1",
    docId: bundle.docId,
    scope: bundle.scope,
    revision: bundle.revision,
    title: bundle.manifest.title,
    status: bundle.manifest.status,
    mode: "image",
    page,
    mediaType: "image/png",
    base64: Buffer.from(rendered.bytes).toString("base64"),
    sha256: sha256Bytes(rendered.bytes),
    byteLength: rendered.bytes.byteLength,
    renderer: rendered.renderer,
    cached: false,
    ...(rendered.width === undefined ? {} : { width: rendered.width }),
    ...(rendered.height === undefined ? {} : { height: rendered.height }),
    readRef,
  };
}

/**
 * On-demand single-page PNG visual read (`ha kb read <doc-id> --page N --mode image`).
 * Reuses any cached PNG asset for page N first, otherwise delegates to the pluggable
 * external `kb-ingest-adapter/v1` renderer port and fails closed with deterministic
 * `kb_page_renderer_unavailable` + install hint when no renderer is installed.
 */
export async function readKbDocumentPageImage(
  ports: KbReadPorts,
  input: KbDocumentReadInput,
): Promise<KbDocumentImageReadResult> {
  const prepared = prepareKbDocumentPageImage(ports, input);
  if (prepared.kind === "cached") return prepared.result;
  if (!ports.renderPageImage) {
    throw new KbQueryError(
      "kb_page_renderer_unavailable",
      `No page image renderer adapter is configured for ${prepared.bundle.source.filename} page ${prepared.page}.`,
      {
        requiredTool: "kb-ingest-adapter/v1 (pdftoppm/poppler for PDF, soffice+pdftoppm for PPTX)",
        installHint:
          "Install poppler (macOS: brew install poppler; Linux: apt-get install poppler-utils; Windows: winget install oschwartz10612.Poppler) or configure HA_KB_INGEST_ADAPTER on the daemon host.",
        fallbackAction: `Use ha kb read ${prepared.bundle.docId} --page ${prepared.page} --mode text to read extracted page text.`,
      },
    );
  }
  const rendered = await ports.renderPageImage(prepared.request);
  return finalizeKbDocumentPageImage(prepared.bundle, prepared.page, rendered);
}
