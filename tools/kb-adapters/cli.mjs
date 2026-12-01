#!/usr/bin/env node
/**
 * Official reference pluggable `kb-ingest-adapter/v1` CLI entrypoint (`tools/kb-adapters/cli.mjs`).
 *
 * Shell-core separation (dec_D75C5F36D3E0C4D2346D4B3961 CH4/RJ4):
 * - Zero dependencies on `packages/**` and zero external npm packages.
 * - Deleting the entire `tools/kb-adapters/` directory leaves HA core compilation and native
 *   Markdown KB completely unaffected.
 * - Speaks `kb-ingest-adapter/v1` JSON over stdin/stdout (plus `--ingest` / `--render-page` /
 *   `--capabilities` convenience CLI flags).
 */
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync as purgePathSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { ingestDocxBuffer } from "./adapters/docx.mjs";
import { ingestPdfBuffer, renderPdfPageToPng } from "./adapters/pdf.mjs";
import { ingestPptxBuffer, renderPptxSlideToPng } from "./adapters/pptx.mjs";
import { ingestCsvBuffer, ingestXlsxBuffer } from "./adapters/xlsx.mjs";

const SCHEMA = "kb-ingest-adapter/v1";
const ADAPTER_ID = "ha-office-reference-adapter/v1";
const ADAPTER_VERSION = "1.0.0";

export async function handleAdapterRequest(request, options = {}) {
  if (!request || typeof request !== "object" || request.schema !== SCHEMA) {
    return {
      schema: SCHEMA,
      ok: false,
      adapterId: ADAPTER_ID,
      code: "kb_ingest_failed",
      message: `Invalid request schema; expected "${SCHEMA}".`,
    };
  }

  if (request.operation === "capabilities") {
    return {
      schema: SCHEMA,
      ok: true,
      adapterId: ADAPTER_ID,
      adapterVersion: ADAPTER_VERSION,
      supportedIngestExtensions: [".docx", ".pdf", ".pptx", ".xlsx", ".csv", ".md", ".markdown"],
      supportedPageImageExtensions: [".pdf", ".pptx"],
      spreadsheetCard: {
        fullTableMarkdownProhibited: true,
        maxSampleRows: 5,
        maxViewBytes: 8192,
      },
    };
  }

  let filePath = typeof request.filePath === "string" ? request.filePath : "";
  let tempDir = null;
  const filename =
    typeof request.filename === "string" && request.filename
      ? request.filename
      : filePath
        ? path.basename(filePath)
        : "source.bin";
  const ext = (
    typeof request.extension === "string" && request.extension ? request.extension : path.extname(filename)
  ).toLowerCase();

  try {
    if (
      (!filePath || !existsSync(filePath)) &&
      typeof request.sourceBase64 === "string" &&
      request.sourceBase64.length > 0
    ) {
      tempDir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-adapter-src-"));
      filePath = path.join(tempDir, path.basename(filename));
      const fd = openSync(filePath, "w");
      try {
        writeSync(fd, Buffer.from(request.sourceBase64, "base64"));
      } finally {
        closeSync(fd);
      }
    }

    if (!filePath || !existsSync(filePath)) {
      return {
        schema: SCHEMA,
        ok: false,
        adapterId: ADAPTER_ID,
        code: "kb_ingest_failed",
        message: `Source file not found: ${filePath || "<missing>"}`,
      };
    }

    if (request.operation === "ingest") {
      const buffer = readFileSync(filePath);
      if (ext === ".docx") return ingestDocxBuffer(buffer, filename);
      if (ext === ".pdf") return ingestPdfBuffer(buffer, filename);
      if (ext === ".pptx") return ingestPptxBuffer(buffer, filename);
      if (ext === ".xlsx") return ingestXlsxBuffer(buffer, filename, request.options);
      if (ext === ".csv") return ingestCsvBuffer(buffer, filename, request.options);
      if (ext === ".md" || ext === ".markdown") {
        const md = buffer.toString("utf8");
        const firstHeading = /^#\s+(.+)$/mu.exec(md)?.[1]?.trim();
        const title = firstHeading || path.basename(filename, ext) || "Markdown Document";
        return {
          schema: SCHEMA,
          ok: true,
          adapterId: ADAPTER_ID,
          adapterVersion: ADAPTER_VERSION,
          format: "markdown",
          title,
          summary: `Imported Markdown document (${filename}).`,
          sourceFilename: "source.md",
          sourceMediaType: "text/markdown",
          viewMarkdown: md,
        };
      }
      return {
        schema: SCHEMA,
        ok: false,
        adapterId: ADAPTER_ID,
        code: "kb_adapter_unsupported_format",
        message: `Unsupported file extension "${ext}" for kb-ingest-adapter/v1.`,
      };
    }

    if (request.operation === "render-page") {
      const page = Number(request.page);
      if (ext === ".pdf") {
        return await renderPdfPageToPng(filePath, page, { dpi: request.dpi, env: options.env ?? process.env });
      }
      if (ext === ".pptx") {
        return await renderPptxSlideToPng(filePath, page, { dpi: request.dpi, env: options.env ?? process.env });
      }
      return {
        schema: SCHEMA,
        ok: false,
        adapterId: ADAPTER_ID,
        code: "kb_adapter_unsupported_format",
        message: `Page image rendering is only supported for .pdf and .pptx (got "${ext}").`,
      };
    }

    return {
      schema: SCHEMA,
      ok: false,
      adapterId: ADAPTER_ID,
      code: "kb_ingest_failed",
      message: `Unsupported adapter operation "${String(request.operation)}".`,
    };
  } finally {
    if (tempDir) {
      purgePathSync(tempDir, { recursive: true, force: true });
    }
  }
}

function parseCliRequest(argv) {
  if (argv.includes("--capabilities")) {
    return { schema: SCHEMA, operation: "capabilities" };
  }
  const ingestIdx = argv.indexOf("--ingest");
  if (ingestIdx >= 0 && argv[ingestIdx + 1]) {
    const filePath = path.resolve(argv[ingestIdx + 1]);
    return {
      schema: SCHEMA,
      operation: "ingest",
      filePath,
      filename: path.basename(filePath),
      extension: path.extname(filePath).toLowerCase(),
    };
  }
  const renderIdx = argv.indexOf("--render-page");
  if (renderIdx >= 0 && argv[renderIdx + 1]) {
    const filePath = path.resolve(argv[renderIdx + 1]);
    const pageIdx = argv.indexOf("--page");
    const page = pageIdx >= 0 ? Number(argv[pageIdx + 1]) : 1;
    return {
      schema: SCHEMA,
      operation: "render-page",
      filePath,
      filename: path.basename(filePath),
      extension: path.extname(filePath).toLowerCase(),
      page,
      format: "png",
    };
  }
  return null;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const cliRequest = parseCliRequest(process.argv.slice(2));
  let request = cliRequest;
  if (!request) {
    const raw = await readStdinText();
    if (!raw) {
      console.log(
        JSON.stringify({
          schema: SCHEMA,
          ok: false,
          adapterId: ADAPTER_ID,
          code: "kb_ingest_failed",
          message:
            "Empty stdin request. Pass a kb-ingest-adapter/v1 JSON object on stdin or use --capabilities / --ingest <file>.",
        }),
      );
      process.exitCode = 1;
      return;
    }
    request = JSON.parse(raw);
  }

  const response = await handleAdapterRequest(request);
  console.log(JSON.stringify(response));
  if (!response.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.log(
      JSON.stringify({
        schema: SCHEMA,
        ok: false,
        adapterId: ADAPTER_ID,
        code: "kb_ingest_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  });
}
