import { tryNormalizeRelativePosixPath } from "./kb-document-bundle.ts";
import { hasRequiredFields, isRecord } from "./write-chain.contract.ts";

/**
 * Standard pluggable external ingest & page-render protocol (`kb-ingest-adapter/v1`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 (CH4, RJ4):
 * - Shell-core separation: HA core defines only this pure contract and never bundles heavy
 *   Office / PDF OCR / LibreOffice binaries or native dependencies.
 * - Spreadsheet anti-bloat invariant: `.xlsx` and `.csv` adapters MUST emit only a thin
 *   Schema summary card (`<= 8 KiB`, at most 5 sample rows per sheet) and preserve the
 *   immutable `source.xlsx`/`source.csv` blob for deterministic script computation.
 */
export const KB_INGEST_ADAPTER_SCHEMA = "kb-ingest-adapter/v1";
export const KB_EXCEL_MAX_VIEW_BYTES = 8 * 1024;
export const KB_EXCEL_MAX_SAMPLE_ROWS = 5;

export const kbIngestFormats = Object.freeze(["docx", "pdf", "pptx", "xlsx", "csv", "markdown"] as const);
export type KbIngestFormat = (typeof kbIngestFormats)[number];

export const kbPageImageFormats = Object.freeze(["pdf", "pptx"] as const);
export type KbPageImageFormat = (typeof kbPageImageFormats)[number];

export interface KbFormatDescriptor {
  readonly format: KbIngestFormat;
  readonly extension: string;
  readonly sourceFilename: string;
  readonly mediaType: string;
  readonly supportsPageImage: boolean;
  readonly isSpreadsheet: boolean;
}

const FORMAT_BY_EXT: Readonly<Record<string, KbFormatDescriptor>> = Object.freeze({
  ".docx": {
    format: "docx",
    extension: ".docx",
    sourceFilename: "source.docx",
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    supportsPageImage: false,
    isSpreadsheet: false,
  },
  ".pdf": {
    format: "pdf",
    extension: ".pdf",
    sourceFilename: "source.pdf",
    mediaType: "application/pdf",
    supportsPageImage: true,
    isSpreadsheet: false,
  },
  ".pptx": {
    format: "pptx",
    extension: ".pptx",
    sourceFilename: "source.pptx",
    mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    supportsPageImage: true,
    isSpreadsheet: false,
  },
  ".xlsx": {
    format: "xlsx",
    extension: ".xlsx",
    sourceFilename: "source.xlsx",
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    supportsPageImage: false,
    isSpreadsheet: true,
  },
  ".csv": {
    format: "csv",
    extension: ".csv",
    sourceFilename: "source.csv",
    mediaType: "text/csv",
    supportsPageImage: false,
    isSpreadsheet: true,
  },
  ".md": {
    format: "markdown",
    extension: ".md",
    sourceFilename: "source.md",
    mediaType: "text/markdown",
    supportsPageImage: false,
    isSpreadsheet: false,
  },
  ".markdown": {
    format: "markdown",
    extension: ".markdown",
    sourceFilename: "source.md",
    mediaType: "text/markdown",
    supportsPageImage: false,
    isSpreadsheet: false,
  },
});

const SPREADSHEET_MEDIA_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/csv",
]);

const PAGE_IMAGE_MEDIA_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

export function detectKbIngestFormat(filenameOrExt: string): KbFormatDescriptor | null {
  const normalized = filenameOrExt.trim().toLowerCase();
  const dotIndex = normalized.lastIndexOf(".");
  if (dotIndex < 0) return null;
  const ext = normalized.slice(dotIndex);
  return FORMAT_BY_EXT[ext] ?? null;
}

export function isKbSpreadsheetMediaType(mediaType: string): boolean {
  return SPREADSHEET_MEDIA_TYPES.has(mediaType.trim().toLowerCase());
}

export function supportsKbPageImageMediaType(mediaType: string): boolean {
  return PAGE_IMAGE_MEDIA_TYPES.has(mediaType.trim().toLowerCase());
}

/**
 * Canonical relative asset path for a cached full-page rendered PNG (`assets/pages/page-<N>.png`).
 * Keeps full-page/slide visual renders distinct from extracted embedded media (e.g. `assets/slide1_logo.png`).
 */
export function kbRenderedPageAssetPath(page: number): string {
  return `assets/pages/page-${page}.png`;
}

export interface KbIngestAdapterIngestRequestV1 {
  readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
  readonly operation: "ingest";
  readonly filePath: string;
  readonly filename: string;
  readonly extension: string;
  readonly mediaType: string;
  readonly options?: {
    readonly maxSampleRows?: number;
    readonly maxSpreadsheetViewBytes?: number;
  };
}

export interface KbIngestAdapterRenderPageRequestV1 {
  readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
  readonly operation: "render-page";
  readonly filePath?: string;
  readonly sourceBase64?: string;
  readonly filename: string;
  readonly extension: string;
  readonly mediaType: string;
  readonly page: number;
  readonly format: "png";
  readonly dpi?: number;
}

export interface KbIngestAdapterCapabilitiesRequestV1 {
  readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
  readonly operation: "capabilities";
}

export type KbIngestAdapterRequestV1 =
  | KbIngestAdapterIngestRequestV1
  | KbIngestAdapterRenderPageRequestV1
  | KbIngestAdapterCapabilitiesRequestV1;

export interface KbIngestAdapterAssetV1 {
  readonly path: string;
  readonly mediaType: string;
  readonly base64: string;
  readonly page?: number;
}

export interface KbSpreadsheetSheetMetaV1 {
  readonly name: string;
  readonly columns: readonly string[];
  readonly totalRows: number;
  readonly sampleRowCount: number;
  readonly formulaCount: number;
}

export interface KbSpreadsheetSummaryMetaV1 {
  readonly sheetCount: number;
  readonly totalRows: number;
  readonly maxSampleRows: number;
  readonly formulaCount: number;
  readonly fullTableMarkdownProhibited: true;
  readonly sheets?: readonly KbSpreadsheetSheetMetaV1[];
}

export type KbIngestAdapterIngestResultV1 =
  | {
      readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
      readonly ok: true;
      readonly adapterId: string;
      readonly adapterVersion: string;
      readonly format: KbIngestFormat;
      readonly title: string;
      readonly summary: string;
      readonly sourceFilename: string;
      readonly sourceMediaType: string;
      readonly viewMarkdown: string;
      readonly pageCount?: number;
      readonly assets?: readonly KbIngestAdapterAssetV1[];
      readonly spreadsheetMeta?: KbSpreadsheetSummaryMetaV1;
    }
  | {
      readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
      readonly ok: false;
      readonly adapterId?: string;
      readonly code: string;
      readonly message: string;
      readonly installHint?: string;
    };

export type KbIngestAdapterRenderPageResultV1 =
  | {
      readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
      readonly ok: true;
      readonly adapterId: string;
      readonly page: number;
      readonly mediaType: "image/png";
      readonly base64: string;
      readonly renderer: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly schema: typeof KB_INGEST_ADAPTER_SCHEMA;
      readonly ok: false;
      readonly adapterId?: string;
      readonly code:
        | "kb_page_renderer_unavailable"
        | "kb_page_out_of_range"
        | "kb_page_render_failed"
        | "kb_adapter_unsupported_format";
      readonly message: string;
      readonly requiredTool?: string;
      readonly installHint?: string;
      readonly fallbackAction?: string;
    };

export interface KbSourceHandleV1 {
  readonly filename: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly access: "readonly";
  readonly localPath?: string;
  readonly hint: string;
}

export function buildKbSpreadsheetSourceHandle(input: {
  readonly filename: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly localPath?: string;
}): KbSourceHandleV1 {
  return {
    filename: input.filename,
    mediaType: input.mediaType,
    sha256: input.sha256,
    byteLength: input.byteLength,
    access: "readonly",
    ...(input.localPath ? { localPath: input.localPath } : {}),
    hint: `Spreadsheet view.md contains only a schema summary card (max ${KB_EXCEL_MAX_SAMPLE_ROWS} sample rows). Compute exact aggregations by reading ${input.filename} read-only via a deterministic script.`,
  };
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function countMaxMarkdownTableDataRows(markdown: string): number {
  const lines = markdown.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  let maxDataRows = 0;
  let inTable = false;
  let sawSeparator = false;
  let currentDataRows = 0;

  const isTableRow = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 3;
  };
  const isSeparatorRow = (line: string): boolean => /^\|(?:\s*:?-{3,}:?\s*\|)+$/u.test(line.trim());

  for (const line of lines) {
    if (!isTableRow(line)) {
      if (inTable && currentDataRows > maxDataRows) maxDataRows = currentDataRows;
      inTable = false;
      sawSeparator = false;
      currentDataRows = 0;
      continue;
    }
    if (!inTable) {
      inTable = true;
      sawSeparator = false;
      currentDataRows = 0;
      continue;
    }
    if (!sawSeparator && isSeparatorRow(line)) {
      sawSeparator = true;
      continue;
    }
    if (sawSeparator) {
      currentDataRows += 1;
    }
  }
  if (inTable && currentDataRows > maxDataRows) maxDataRows = currentDataRows;
  return maxDataRows;
}

export interface SpreadsheetViewValidationResult {
  readonly ok: boolean;
  readonly code?: "kb_excel_full_table_forbidden";
  readonly byteLength: number;
  readonly maxTableDataRows: number;
  readonly issues: readonly string[];
}

/**
 * Hard anti-bloat invariant for Excel/CSV adapters (dec_D75C5F36D3E0C4D2346D4B3961 CH4/RJ4):
 * rejects full-table Markdown conversion, enforcing `view.md <= 8 KiB` and `<= 5` sample rows
 * per sample table block while requiring explicit reference to the immutable `source.<ext>` file.
 */
export function validateSpreadsheetViewMarkdown(
  viewMarkdown: string,
  sourceFilename: string,
  options?: { readonly maxBytes?: number; readonly maxSampleRows?: number },
): SpreadsheetViewValidationResult {
  const maxBytes = options?.maxBytes ?? KB_EXCEL_MAX_VIEW_BYTES;
  const maxSampleRows = options?.maxSampleRows ?? KB_EXCEL_MAX_SAMPLE_ROWS;
  const byteLength = utf8ByteLength(viewMarkdown);
  const maxTableDataRows = countMaxMarkdownTableDataRows(viewMarkdown);
  const issues: string[] = [];

  if (byteLength > maxBytes) {
    issues.push(
      `Spreadsheet view.md (${byteLength} bytes) exceeds the ${maxBytes}-byte Schema card ceiling; full-table Markdown conversion is forbidden.`,
    );
  }
  if (maxTableDataRows > maxSampleRows) {
    issues.push(
      `Spreadsheet view.md contains a Markdown table with ${maxTableDataRows} data rows (limit: ${maxSampleRows} sample rows); full-table Markdown conversion is forbidden.`,
    );
  }
  if (!viewMarkdown.includes(sourceFilename)) {
    issues.push(`Spreadsheet view.md must reference immutable readonly source handle "${sourceFilename}".`);
  }

  return issues.length === 0
    ? { ok: true, byteLength, maxTableDataRows, issues: [] }
    : { ok: false, code: "kb_excel_full_table_forbidden", byteLength, maxTableDataRows, issues };
}

export function validateKbIngestAdapterIngestResultV1(value: unknown): {
  readonly ok: boolean;
  readonly code?: string;
  readonly issues: readonly string[];
} {
  if (!isRecord(value))
    return { ok: false, code: "kb_ingest_failed", issues: ["adapter output must be a JSON object"] };
  if (value.schema !== KB_INGEST_ADAPTER_SCHEMA) {
    return {
      ok: false,
      code: "kb_ingest_failed",
      issues: [`adapter output schema must be ${KB_INGEST_ADAPTER_SCHEMA}`],
    };
  }
  if (value.ok === false) {
    const code = typeof value.code === "string" && value.code.trim() ? value.code.trim() : "kb_ingest_failed";
    const msg = typeof value.message === "string" && value.message.trim() ? value.message.trim() : "Adapter failed.";
    return { ok: false, code, issues: [msg] };
  }
  if (value.ok !== true) {
    return { ok: false, code: "kb_ingest_failed", issues: ["adapter output ok must be boolean"] };
  }
  const required = [
    "adapterId",
    "adapterVersion",
    "format",
    "title",
    "summary",
    "sourceFilename",
    "sourceMediaType",
    "viewMarkdown",
  ];
  if (!hasRequiredFields(value, required)) {
    return { ok: false, code: "kb_ingest_failed", issues: ["adapter output is missing required fields"] };
  }
  const issues: string[] = [];
  if (typeof value.adapterId !== "string" || !value.adapterId.trim()) issues.push("adapterId must be non-empty");
  if (typeof value.adapterVersion !== "string" || !value.adapterVersion.trim())
    issues.push("adapterVersion must be non-empty");
  if (typeof value.format !== "string" || !(kbIngestFormats as readonly string[]).includes(value.format))
    issues.push(`format must be one of: ${kbIngestFormats.join(", ")}`);
  if (typeof value.title !== "string" || !value.title.trim()) issues.push("title must be non-empty");
  if (typeof value.summary !== "string") issues.push("summary must be a string");
  if (typeof value.sourceFilename !== "string" || !/^source\.[A-Za-z0-9._-]+$/u.test(value.sourceFilename))
    issues.push("sourceFilename must match source.<ext>");
  if (typeof value.sourceMediaType !== "string" || !value.sourceMediaType.trim())
    issues.push("sourceMediaType must be non-empty");
  if (typeof value.viewMarkdown !== "string") issues.push("viewMarkdown must be a string");

  if (value.assets !== undefined) {
    if (!Array.isArray(value.assets)) {
      issues.push("assets must be an array");
    } else {
      for (const asset of value.assets) {
        if (!isRecord(asset)) {
          issues.push("asset entry must be an object");
          continue;
        }
        if (typeof asset.path !== "string" || !asset.path.startsWith("assets/")) {
          issues.push(`asset path must start with assets/: ${String(asset.path)}`);
        } else if (tryNormalizeRelativePosixPath(asset.path) !== asset.path) {
          issues.push(`asset path must be canonical POSIX relative: ${asset.path}`);
        }
        if (typeof asset.mediaType !== "string" || !asset.mediaType.trim()) {
          issues.push("asset mediaType must be non-empty");
        }
        if (typeof asset.base64 !== "string") {
          issues.push("asset base64 must be a string");
        }
        if (asset.page !== undefined && (!Number.isSafeInteger(asset.page) || Number(asset.page) < 1)) {
          issues.push("asset page must be a positive integer");
        }
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, code: "kb_ingest_failed", issues };
  }

  if (value.format === "xlsx" || value.format === "csv" || isKbSpreadsheetMediaType(String(value.sourceMediaType))) {
    const spreadsheetCheck = validateSpreadsheetViewMarkdown(String(value.viewMarkdown), String(value.sourceFilename));
    if (!spreadsheetCheck.ok) {
      return { ok: false, code: "kb_excel_full_table_forbidden", issues: spreadsheetCheck.issues };
    }
  }

  return { ok: true, issues: [] };
}

export function validateKbIngestAdapterRenderPageResultV1(value: unknown): {
  readonly ok: boolean;
  readonly code?: string;
  readonly issues: readonly string[];
} {
  if (!isRecord(value))
    return { ok: false, code: "kb_page_render_failed", issues: ["render output must be an object"] };
  if (value.schema !== KB_INGEST_ADAPTER_SCHEMA) {
    return {
      ok: false,
      code: "kb_page_render_failed",
      issues: [`render output schema must be ${KB_INGEST_ADAPTER_SCHEMA}`],
    };
  }
  if (value.ok === false) {
    const code = typeof value.code === "string" && value.code.trim() ? value.code.trim() : "kb_page_render_failed";
    const msg =
      typeof value.message === "string" && value.message.trim() ? value.message.trim() : "Page render failed.";
    return { ok: false, code, issues: [msg] };
  }
  if (value.ok !== true) {
    return { ok: false, code: "kb_page_render_failed", issues: ["render output ok must be boolean"] };
  }
  const issues: string[] = [];
  if (typeof value.adapterId !== "string" || !value.adapterId.trim()) issues.push("adapterId must be non-empty");
  if (!Number.isSafeInteger(value.page) || Number(value.page) < 1) issues.push("page must be a positive integer");
  if (value.mediaType !== "image/png") issues.push("rendered page mediaType must be image/png");
  if (typeof value.base64 !== "string" || value.base64.length === 0)
    issues.push("rendered page base64 must be non-empty");
  if (typeof value.renderer !== "string" || !value.renderer.trim()) issues.push("renderer must be non-empty");
  return issues.length === 0 ? { ok: true, issues: [] } : { ok: false, code: "kb_page_render_failed", issues };
}
