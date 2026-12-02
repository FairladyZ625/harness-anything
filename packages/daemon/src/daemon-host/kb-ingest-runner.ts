// Pluggable external `kb-ingest-adapter/v1` runner for on-demand single-page PNG rendering.
// Strictly async subprocess execution with zero host filesystem writes and zero static coupling to `tools/kb-adapters/`.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { KbPageImageRenderRequest, KbPageImageRenderResponse } from "@harness-anything/application/queries";
import {
  KB_INGEST_ADAPTER_SCHEMA,
  validateKbIngestAdapterRenderPageResultV1,
  type KbIngestAdapterRenderPageRequestV1,
  type KbIngestAdapterRenderPageResultV1,
} from "@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts";

const ADAPTER_WAIT_MS = 30_000;
const MAX_ADAPTER_STDOUT_BYTES = 32 * 1024 * 1024;

export interface ResolvedAdapterCommand {
  readonly command: string;
  readonly args: readonly string[];
}

function tokenizeCommandLine(raw: string): readonly string[] {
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

/**
 * Resolve an external `kb-ingest-adapter/v1` executable without any static import of `tools/kb-adapters/`.
 * Strictly host-trusted configuration only (never caller-supplied RPC arguments):
 * Priority: daemon host `HA_KB_INGEST_ADAPTER` env > runtime probe of `<repoRoot>/tools/kb-adapters/cli.mjs`.
 */
export function resolveKbIngestAdapterCommand(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAdapterCommand | null {
  const raw = env.HA_KB_INGEST_ADAPTER?.trim() || "";
  if (raw.length > 0) {
    const resolvedFile = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
    if (existsSync(resolvedFile) && /\.(?:mjs|cjs|js)$/iu.test(resolvedFile)) {
      return { command: process.execPath, args: [resolvedFile] };
    }
    const tokens = tokenizeCommandLine(raw);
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

  const conventionalScript = path.join(repoRoot, "tools", "kb-adapters", "cli.mjs");
  if (existsSync(conventionalScript)) {
    return { command: process.execPath, args: [conventionalScript] };
  }
  return null;
}

function runAdapterJsonAsync(
  adapter: ResolvedAdapterCommand,
  request: KbIngestAdapterRenderPageRequestV1,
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
          const detail = stderr?.trim() || error.message;
          resolve({ ok: false, message: `KB ingest adapter failed: ${detail}` });
          return;
        }
        resolve({ ok: true, stdout: stdout ?? "" });
      },
    );
    if (child.stdin) {
      child.stdin.end(`${JSON.stringify(request)}\n`, "utf8");
    }
  });
}

/**
 * Create an async `renderPageImage` port backed by the pluggable `kb-ingest-adapter/v1` subprocess protocol.
 * Passes `filePath` for local files or `sourceBase64` over stdin for content-addressed shared blobs (zero daemon writes).
 */
export function createDaemonKbPageImageRenderer(
  repoRoot: string,
  options?: { readonly waitMs?: number; readonly env?: NodeJS.ProcessEnv },
): (request: KbPageImageRenderRequest) => Promise<KbPageImageRenderResponse> {
  return async (request) => {
    const adapter = resolveKbIngestAdapterCommand(repoRoot, options?.env ?? process.env);
    if (!adapter) {
      return {
        ok: false,
        code: "kb_page_renderer_unavailable",
        message: `No external kb-ingest-adapter/v1 adapter is installed or configured to render ${request.sourceFilename} page ${request.page}.`,
        requiredTool: "kb-ingest-adapter/v1 (tools/kb-adapters/cli.mjs or daemon HA_KB_INGEST_ADAPTER)",
        installHint:
          "Configure HA_KB_INGEST_ADAPTER on the daemon host (or install tools/kb-adapters/cli.mjs), and install poppler (pdftoppm) for PDF or LibreOffice (soffice) + poppler for PPTX.",
        fallbackAction: `Use ha kb read ${request.bundle.docId} --page ${request.page} --mode text to read extracted page text.`,
      };
    }

    const hasLocalFile = Boolean(request.sourceLocalPath && existsSync(request.sourceLocalPath));
    const ext = path.extname(request.sourceFilename).toLowerCase();
    const wireRequest: KbIngestAdapterRenderPageRequestV1 = {
      schema: KB_INGEST_ADAPTER_SCHEMA,
      operation: "render-page",
      ...(hasLocalFile
        ? { filePath: request.sourceLocalPath! }
        : { sourceBase64: Buffer.from(request.sourceBytes).toString("base64") }),
      filename: request.sourceFilename,
      extension: ext,
      mediaType: request.sourceMediaType,
      page: request.page,
      format: "png",
    };

    const proc = await runAdapterJsonAsync(adapter, wireRequest, options?.waitMs ?? ADAPTER_WAIT_MS);
    if (!proc.ok) {
      return {
        ok: false,
        code: "kb_page_render_failed",
        message: proc.message,
        fallbackAction: `Use ha kb read ${request.bundle.docId} --page ${request.page} --mode text to read extracted page text.`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(proc.stdout.trim());
    } catch (error) {
      return {
        ok: false,
        code: "kb_page_render_failed",
        message: `KB ingest adapter returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const validation = validateKbIngestAdapterRenderPageResultV1(parsed);
    if (!validation.ok) {
      const failed = parsed as Partial<Extract<KbIngestAdapterRenderPageResultV1, { readonly ok: false }>>;
      return {
        ok: false,
        code: validation.code ?? failed.code ?? "kb_page_render_failed",
        message: validation.issues.join("; "),
        ...(typeof failed.requiredTool === "string" ? { requiredTool: failed.requiredTool } : {}),
        ...(typeof failed.installHint === "string" ? { installHint: failed.installHint } : {}),
        ...(typeof failed.fallbackAction === "string" ? { fallbackAction: failed.fallbackAction } : {}),
      };
    }

    const okResult = parsed as Extract<KbIngestAdapterRenderPageResultV1, { readonly ok: true }>;
    return {
      ok: true,
      mediaType: "image/png",
      bytes: new Uint8Array(Buffer.from(okResult.base64, "base64")),
      renderer: okResult.renderer,
      ...(okResult.width === undefined ? {} : { width: okResult.width }),
      ...(okResult.height === undefined ? {} : { height: okResult.height }),
    };
  };
}
