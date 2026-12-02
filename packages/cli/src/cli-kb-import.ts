import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { JsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import type { KbDocumentStatus } from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import type {
  KbFormatDescriptor,
  KbIngestAdapterIngestResultV1,
} from "@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts";
import type { ThinCommand } from "./cli/thin-command.ts";

/**
 * `ha kb import <file>` is a shell-core separated composition over `kb-put`.
 *
 * The CLI invokes a pluggable `kb-ingest-adapter/v1` external adapter (never statically
 * importing `tools/kb-adapters/`) to derive `view.md` and optional `assets/` while preserving
 * the immutable `source.<ext>` bytes, validates adapter output (including the Excel <8 KiB /
 * <=5 sample rows hard ceiling), and delegates persistence to `kb-put`.
 */

const ADAPTER_WAIT_MS = 60_000;
const MAX_ADAPTER_STDOUT_BYTES = 32 * 1024 * 1024;

export class KbImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "KbImportError";
    this.code = code;
  }
}

export interface KbImportCommand {
  readonly file: string;
  readonly docId?: string;
  readonly scope: "local" | "shared";
  readonly title?: string;
  readonly domain: string;
  readonly summary?: string;
  readonly aliases: readonly string[];
  readonly tags: readonly string[];
  readonly status?: KbDocumentStatus;
  readonly adapter?: string;
  readonly expectedVersion?: number;
  readonly json: boolean;
}

interface ResolvedCliAdapter {
  readonly command: string;
  readonly args: readonly string[];
}

interface IngestedBundleParts {
  readonly adapterId: string;
  readonly viewMarkdown: string;
  readonly title: string;
  readonly summary: string;
  readonly sourceFilename: string;
  readonly sourceMediaType: string;
  readonly assets: readonly {
    readonly path: string;
    readonly mediaType: string;
    readonly base64: string;
    readonly page?: number;
  }[];
  readonly spreadsheetMeta?: Record<string, unknown>;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalTextList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((s) => s.trim());
}

function tokenizeCommand(raw: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function resolveCliKbIngestAdapter(
  rootDir: string,
  explicitAdapter?: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCliAdapter | null {
  const raw = explicitAdapter?.trim() || env.HA_KB_INGEST_ADAPTER?.trim() || "";
  if (raw.length > 0) {
    const resolvedFile = path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
    if (existsSync(resolvedFile) && /\.(?:mjs|cjs|js)$/iu.test(resolvedFile)) {
      return { command: process.execPath, args: [resolvedFile] };
    }
    const tokens = tokenizeCommand(raw);
    if (tokens.length === 0) return null;
    const [head, ...rest] = tokens;
    if (/\.(?:mjs|cjs|js)$/iu.test(head!)) {
      return { command: process.execPath, args: [head!, ...rest] };
    }
    if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(head!)) {
      const comspec = env.ComSpec || "cmd.exe";
      return { command: comspec, args: ["/d", "/s", "/c", head!, ...rest] };
    }
    return { command: head!, args: rest };
  }
  const conventional = path.join(rootDir, "tools", "kb-adapters", "cli.mjs");
  if (existsSync(conventional)) {
    return { command: process.execPath, args: [conventional] };
  }
  return null;
}

export function parseKbImportCommand(command: ThinCommand): KbImportCommand {
  const action = command.action;
  const file = optionalText(action.file);
  if (!file) {
    throw new KbImportError("missing_field", "Use ha kb import <file> [options].");
  }
  const scopeRaw = optionalText(action.scope) ?? "local";
  if (scopeRaw !== "local" && scopeRaw !== "shared") {
    throw new KbImportError("invalid_field", '--scope must be "local" or "shared".');
  }
  const statusRaw = optionalText(action.status);
  if (statusRaw !== undefined && statusRaw !== "active" && statusRaw !== "superseded" && statusRaw !== "rejected") {
    throw new KbImportError("invalid_field", "--status must be active, superseded, or rejected.");
  }
  const expectedVersion = action.expectedVersion === undefined ? undefined : Number(action.expectedVersion);
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) {
    throw new KbImportError("invalid_field", "--expected-version must be a non-negative integer.");
  }
  return {
    file,
    ...(optionalText(action.docId) ? { docId: optionalText(action.docId)! } : {}),
    scope: scopeRaw,
    ...(optionalText(action.title) ? { title: optionalText(action.title)! } : {}),
    domain: optionalText(action.domain) ?? "general",
    ...(typeof action.summary === "string" ? { summary: action.summary } : {}),
    aliases: optionalTextList(action.aliases),
    tags: optionalTextList(action.tags),
    ...(statusRaw ? { status: statusRaw } : {}),
    ...(optionalText(action.adapter) ? { adapter: optionalText(action.adapter)! } : {}),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    json: command.json,
  };
}

function deriveDocId(filename: string, sourceSha256: string): string {
  const stem = path
    .basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 40);
  const slug = stem || "doc";
  return `doc_${slug}_${sourceSha256.slice(0, 8)}`;
}

function deriveMarkdownTitleAndSummary(markdown: string, fallbackStem: string): { title: string; summary: string } {
  const lines = markdown.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  let title = "";
  let summary = "";
  const inFrontmatter = lines[0]?.trim() === "---";
  let index = inFrontmatter ? 1 : 0;
  if (inFrontmatter) {
    while (index < lines.length && lines[index]!.trim() !== "---") index += 1;
    index += 1;
  }
  for (; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed || trimmed.startsWith("<!--")) continue;
    if (!title && /^#{1,6}\s+(.+)$/u.test(trimmed)) {
      title = trimmed.replace(/^#{1,6}\s+/u, "").trim();
      continue;
    }
    if (!summary && !trimmed.startsWith("#")) {
      summary = trimmed.slice(0, 220);
      break;
    }
  }
  return { title: title || fallbackStem || "Untitled", summary };
}

function invokeExternalAdapter(
  adapter: ResolvedCliAdapter,
  wireRequest: Record<string, unknown>,
  waitMs = ADAPTER_WAIT_MS,
): Promise<{ readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly message: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      adapter.command,
      [...adapter.args],
      {
        encoding: "utf8",
        timeout: waitMs,
        maxBuffer: MAX_ADAPTER_STDOUT_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const text = stdout?.trim();
          if (text && text.startsWith("{")) {
            resolve({ ok: true, stdout: text });
            return;
          }
          resolve({ ok: false, message: stderr?.trim() || error.message });
          return;
        }
        resolve({ ok: true, stdout: stdout ?? "" });
      },
    );
    if (child.stdin) {
      child.stdin.end(`${JSON.stringify(wireRequest)}\n`, "utf8");
    }
  });
}

function importFailure(code: string, hint: string): JsonObject {
  return {
    schema: "command-receipt/v2",
    ok: false,
    command: "kb-import",
    outcome: "op_rejected",
    code,
    hint,
    summary: `kb-import rejected (${code}): ${hint}`,
    error: { code },
  };
}

async function resolveIngestedParts(input: {
  readonly command: KbImportCommand;
  readonly descriptor: KbFormatDescriptor;
  readonly resolvedPath: string;
  readonly filename: string;
  readonly sourceBytes: Uint8Array;
  readonly rootDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly kernel: typeof import("@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts");
}): Promise<
  { readonly ok: true; readonly parts: IngestedBundleParts } | { readonly ok: false; readonly receipt: JsonObject }
> {
  const { command, descriptor, resolvedPath, filename, sourceBytes, rootDir, env, kernel } = input;
  if (descriptor.format === "markdown") {
    const viewMarkdown = new TextDecoder("utf-8", { fatal: false }).decode(sourceBytes);
    const derived = deriveMarkdownTitleAndSummary(viewMarkdown, path.basename(filename, descriptor.extension));
    return {
      ok: true,
      parts: {
        adapterId: "native-markdown",
        viewMarkdown,
        title: command.title ?? derived.title,
        summary: command.summary ?? derived.summary,
        sourceFilename: descriptor.sourceFilename,
        sourceMediaType: descriptor.mediaType,
        assets: [],
      },
    };
  }

  const adapter = resolveCliKbIngestAdapter(rootDir, command.adapter, env);
  if (!adapter) {
    return {
      ok: false,
      receipt: importFailure(
        "kb_adapter_unavailable",
        `No kb-ingest-adapter/v1 adapter found for ${descriptor.extension}. Pass --adapter <cmd> or set HA_KB_INGEST_ADAPTER (or restore tools/kb-adapters/cli.mjs).`,
      ),
    };
  }

  const proc = await invokeExternalAdapter(adapter, {
    schema: kernel.KB_INGEST_ADAPTER_SCHEMA,
    operation: "ingest",
    filePath: resolvedPath,
    filename,
    extension: descriptor.extension,
    mediaType: descriptor.mediaType,
    options: {
      maxSampleRows: kernel.KB_EXCEL_MAX_SAMPLE_ROWS,
      maxSpreadsheetViewBytes: kernel.KB_EXCEL_MAX_VIEW_BYTES,
    },
  });
  if (!proc.ok) {
    return { ok: false, receipt: importFailure("kb_ingest_failed", `External KB adapter failed: ${proc.message}`) };
  }

  const rawOut = proc.stdout.trim();
  if (!rawOut.startsWith("{")) {
    return { ok: false, receipt: importFailure("kb_ingest_failed", "External KB adapter emitted non-JSON stdout.") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOut);
  } catch (error) {
    return {
      ok: false,
      receipt: importFailure(
        "kb_ingest_failed",
        `External KB adapter emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  const validation = kernel.validateKbIngestAdapterIngestResultV1(parsed);
  if (!validation.ok) {
    const code =
      validation.code === "kb_excel_full_table_forbidden"
        ? "kb_excel_full_table_forbidden"
        : validation.code || "kb_ingest_failed";
    return { ok: false, receipt: importFailure(code, validation.issues.join("; ")) };
  }

  const okResult = parsed as Extract<KbIngestAdapterIngestResultV1, { readonly ok: true }>;
  return {
    ok: true,
    parts: {
      adapterId: okResult.adapterId,
      viewMarkdown: okResult.viewMarkdown,
      title: command.title ?? okResult.title,
      summary: command.summary ?? okResult.summary,
      sourceFilename: okResult.sourceFilename,
      sourceMediaType: okResult.sourceMediaType,
      assets: okResult.assets ?? [],
      ...(okResult.spreadsheetMeta
        ? { spreadsheetMeta: okResult.spreadsheetMeta as unknown as Record<string, unknown> }
        : {}),
    },
  };
}

export async function runKbImport(
  command: KbImportCommand,
  request: (command: ThinCommand) => Promise<JsonObject>,
  base: Pick<ThinCommand, "rootDir" | "repoId">,
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
): Promise<JsonObject> {
  const cwd = options?.cwd ?? process.cwd();
  const resolvedPath = path.isAbsolute(command.file) ? command.file : path.resolve(cwd, command.file);
  const stat = statSync(resolvedPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    return importFailure("artifact_source_missing", `KB import source file was not found: ${command.file}`);
  }

  const [kernel, integrity] = await Promise.all([
    import("@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts"),
    import("@harness-anything/kernel/internal/integrity/stable-hash.ts"),
  ]);
  const filename = path.basename(resolvedPath);
  const descriptor = kernel.detectKbIngestFormat(filename);
  if (!descriptor) {
    return importFailure(
      "artifact_source_invalid",
      `Unsupported KB import format "${path.extname(filename) || filename}". Supported: .docx, .pdf, .pptx, .xlsx, .csv, .md.`,
    );
  }

  const sourceBytes = new Uint8Array(readFileSync(resolvedPath));
  const sourceSha256 = integrity.sha256Bytes(sourceBytes);
  const docId = command.docId ?? deriveDocId(filename, sourceSha256);

  const ingested = await resolveIngestedParts({
    command,
    descriptor,
    resolvedPath,
    filename,
    sourceBytes,
    rootDir: String(base.rootDir),
    env: options?.env ?? process.env,
    kernel,
  });
  if (!ingested.ok) return ingested.receipt;

  const { parts } = ingested;
  const putAction: Record<string, unknown> = {
    kind: "kb-put",
    docId,
    scope: command.scope,
    title: parts.title,
    domain: command.domain,
    summary: parts.summary,
    aliases: command.aliases,
    tags: command.tags,
    ...(command.status ? { status: command.status } : {}),
    content: parts.viewMarkdown,
    sourceFilename: parts.sourceFilename,
    sourceMediaType: parts.sourceMediaType,
    sourceBytesBase64: Buffer.from(sourceBytes).toString("base64"),
    ...(parts.assets.length > 0 ? { assets: parts.assets } : {}),
    ...(command.expectedVersion === undefined ? {} : { expectedVersion: command.expectedVersion }),
  };

  const putReceipt = await request({
    ...base,
    method: "repo.task.run",
    json: command.json,
    action: putAction,
  } as ThinCommand);
  if (putReceipt.ok !== true) return putReceipt;

  const parsedEvidence =
    typeof putReceipt.evidence === "string" && putReceipt.evidence.trim().startsWith("{")
      ? (JSON.parse(putReceipt.evidence) as Record<string, unknown>)
      : null;
  const viewByteLength = new TextEncoder().encode(parts.viewMarkdown).byteLength;
  const sourceHandle = descriptor.isSpreadsheet
    ? kernel.buildKbSpreadsheetSourceHandle({
        filename: parts.sourceFilename,
        mediaType: parts.sourceMediaType,
        sha256: sourceSha256,
        byteLength: sourceBytes.byteLength,
      })
    : undefined;

  const importEvidence = {
    schema: "kb-import/v1",
    docId,
    scope: command.scope,
    format: descriptor.format,
    adapterId: parts.adapterId,
    sourceFilename: parts.sourceFilename,
    sourceMediaType: parts.sourceMediaType,
    sourceSha256,
    sourceByteLength: sourceBytes.byteLength,
    viewByteLength,
    assetCount: parts.assets.length,
    ...(parts.spreadsheetMeta ? { spreadsheetMeta: parts.spreadsheetMeta } : {}),
    ...(sourceHandle ? { sourceHandle } : {}),
    bundle: parsedEvidence?.bundle ?? null,
  };

  return {
    ...putReceipt,
    command: "kb-import",
    evidence: JSON.stringify(importEvidence),
    summary: `kb-import: ${docId} [${command.scope}] format=${descriptor.format} adapter=${parts.adapterId} viewBytes=${viewByteLength} assets=${parts.assets.length}`,
  };
}
