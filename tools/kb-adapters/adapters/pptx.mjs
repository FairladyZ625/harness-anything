/**
 * Pluggable PowerPoint (`.pptx`) lightweight ingest & single-slide PNG render adapter (`kb-ingest-adapter/v1`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 CH4:
 * - Preserves immutable `source.pptx`.
 * - Generates per-slide sectioned `view.md` with `<!-- page:N -->` anchors, text frames,
 *   embedded slide tables, Speaker Notes, and extracted slide media in `assets/`.
 * - Supports on-demand single-slide PNG rendering (`renderPptxSlideToPng`) via optional
 *   external renderer (`HA_KB_PPTX_RENDERER_CMD` or LibreOffice `soffice` + `pdftoppm`),
 *   failing closed with deterministic `kb_page_renderer_unavailable` + install hint when absent.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync as purgePathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderPdfPageToPng } from "./pdf.mjs";
import { readZipEntries } from "../lib/zip.mjs";
import {
  escapeMarkdownCell,
  extractTagText,
  findBalancedElements,
  mediaTypeForExtension,
  parseRelationshipsXml,
  parseXmlAttributes,
} from "../lib/xml.mjs";

const PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const RENDER_TIMEOUT_MS = 45_000;

function orderedSlidePaths(entries) {
  const presXml = entries.get("ppt/presentation.xml")?.toString("utf8") ?? "";
  const relsXml = entries.get("ppt/_rels/presentation.xml.rels")?.toString("utf8") ?? "";
  const rels = parseRelationshipsXml(relsXml);
  const ordered = [];

  if (presXml && rels.size > 0) {
    const sldIds = findBalancedElements(presXml, "p:sldId");
    for (const sld of sldIds) {
      const relId = sld.attrs["r:id"] ?? sld.attrs.id;
      const rel = relId ? rels.get(relId) : null;
      if (!rel) continue;
      const normalized = rel.target.startsWith("ppt/")
        ? rel.target
        : path.posix.normalize(path.posix.join("ppt", rel.target));
      if (entries.has(normalized) && !ordered.includes(normalized)) {
        ordered.push(normalized);
      }
    }
  }

  if (ordered.length === 0) {
    const fallback = [...entries.keys()]
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/iu.test(name))
      .sort((a, b) => {
        const numA = Number(/slide(\d+)\.xml$/iu.exec(a)?.[1] ?? "0");
        const numB = Number(/slide(\d+)\.xml$/iu.exec(b)?.[1] ?? "0");
        return numA - numB;
      });
    ordered.push(...fallback);
  }
  return ordered;
}

function extractParagraphLines(xml) {
  return findBalancedElements(xml, "a:p")
    .map((p) => extractTagText(p.innerXml, "a:t").trim())
    .filter(Boolean);
}

function renderPptxTable(tableXml) {
  const rows = findBalancedElements(tableXml, "a:tr").map((row) =>
    findBalancedElements(row.innerXml, "a:tc").map((cell) =>
      escapeMarkdownCell(extractParagraphLines(cell.innerXml).join(" ")),
    ),
  );
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const pad = (row) => Array.from({ length: colCount }, (_, idx) => row[idx] ?? "");
  const header = pad(rows[0]);
  const sep = Array.from({ length: colCount }, () => "---");
  return [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`),
  ].join("\n");
}

function resolveSlideRelsPath(slidePath) {
  const dir = path.posix.dirname(slidePath);
  const base = path.posix.basename(slidePath);
  return `${dir}/_rels/${base}.rels`;
}

function extractSlideSpeakerNotes(entries, slidePath, slideRels) {
  for (const rel of slideRels.values()) {
    if (!rel.type.toLowerCase().includes("notesslide") && !rel.target.toLowerCase().includes("notesslide")) {
      continue;
    }
    const notesPath = path.posix.normalize(path.posix.join(path.posix.dirname(slidePath), rel.target));
    const notesXml = entries.get(notesPath)?.toString("utf8");
    if (!notesXml) continue;
    const shapes = findBalancedElements(notesXml, "p:sp");
    const lines = [];
    for (const sp of shapes) {
      // Skip slide-number placeholders in notes master.
      if (/<p:ph\b[^>]*type=["']sldNum["']/iu.test(sp.innerXml)) continue;
      lines.push(...extractParagraphLines(sp.innerXml));
    }
    if (lines.length > 0) return lines;
  }
  return [];
}

/**
 * Ingest a `.pptx` buffer into `kb-ingest-adapter/v1` output with `<!-- page:N -->` anchors & Speaker Notes.
 */
export function ingestPptxBuffer(buffer, filename = "deck.pptx") {
  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .pptx archive "${filename}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const slidePaths = orderedSlidePaths(entries);
  if (slidePaths.length === 0) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .pptx archive "${filename}": no slides found under ppt/slides/.`,
    };
  }

  const assets = [];
  const assetByZipPath = new Map();
  const sections = [];
  let deckTitle = "";
  let firstSummary = "";

  for (let i = 0; i < slidePaths.length; i += 1) {
    const page = i + 1;
    const slidePath = slidePaths[i];
    const slideXml = entries.get(slidePath)?.toString("utf8") ?? "";
    const slideRelsXml = entries.get(resolveSlideRelsPath(slidePath))?.toString("utf8") ?? "";
    const slideRels = parseRelationshipsXml(slideRelsXml);

    let slideTitle = "";
    const bodyLines = [];
    for (const sp of findBalancedElements(slideXml, "p:sp")) {
      const lines = extractParagraphLines(sp.innerXml);
      if (lines.length === 0) continue;
      if (!slideTitle && /<p:ph\b[^>]*type=["'](?:title|ctrTitle)["']/iu.test(sp.innerXml)) {
        slideTitle = lines.join(" ");
        continue;
      }
      if (!slideTitle && bodyLines.length === 0) {
        slideTitle = lines[0];
        bodyLines.push(...lines.slice(1));
      } else {
        bodyLines.push(...lines);
      }
    }

    const tables = findBalancedElements(slideXml, "a:tbl")
      .map((tbl) => renderPptxTable(tbl.innerXml))
      .filter(Boolean);

    const slideImages = [];
    for (const match of slideXml.matchAll(/<a:blip\b([^>]*)\/?>/gu)) {
      const attrs = parseXmlAttributes(match[1]);
      const embed = attrs["r:embed"] ?? attrs.embed;
      const rel = embed ? slideRels.get(embed) : null;
      if (!rel) continue;
      const mediaZipPath = path.posix.normalize(path.posix.join(path.posix.dirname(slidePath), rel.target));
      const mediaData = entries.get(mediaZipPath);
      if (!mediaData) continue;
      let assetPath = assetByZipPath.get(mediaZipPath);
      if (!assetPath) {
        const safeName = path.posix.basename(mediaZipPath).replace(/[^A-Za-z0-9._-]+/gu, "_");
        assetPath = `assets/slide${page}_${safeName}`;
        assetByZipPath.set(mediaZipPath, assetPath);
        assets.push({
          path: assetPath,
          mediaType: mediaTypeForExtension(path.posix.extname(safeName)),
          base64: mediaData.toString("base64"),
          page,
        });
      }
      slideImages.push(`![slide-${page}](${assetPath})`);
    }

    const notes = extractSlideSpeakerNotes(entries, slidePath, slideRels);
    if (page === 1 && slideTitle) deckTitle = slideTitle;
    if (!firstSummary && bodyLines.length > 0) firstSummary = bodyLines[0];

    const headingTitle = slideTitle ? `Slide ${page}: ${slideTitle}` : `Slide ${page}`;
    const slideBlocks = [`<!-- page:${page} -->\n## ${headingTitle}`];
    if (bodyLines.length > 0) {
      slideBlocks.push(bodyLines.map((line) => `- ${line}`).join("\n"));
    }
    if (tables.length > 0) {
      slideBlocks.push(...tables);
    }
    if (slideImages.length > 0) {
      slideBlocks.push(slideImages.join("\n"));
    }
    if (notes.length > 0) {
      slideBlocks.push(`### Speaker Notes (Slide ${page})\n\n${notes.join("\n")}`);
    }
    sections.push(slideBlocks.join("\n\n"));
  }

  const fallbackStem = path.basename(filename, path.extname(filename)) || "Presentation";
  const title = deckTitle || fallbackStem;
  const viewMarkdown = `# ${title}\n\n${sections.join("\n\n")}\n`;
  const summary = (firstSummary || `Imported ${slidePaths.length}-slide presentation (${filename}).`).slice(0, 240);

  return {
    schema: "kb-ingest-adapter/v1",
    ok: true,
    adapterId: "ha-office-pptx/v1",
    adapterVersion: "1.0.0",
    format: "pptx",
    title,
    summary,
    sourceFilename: "source.pptx",
    sourceMediaType: PPTX_MEDIA_TYPE,
    viewMarkdown,
    pageCount: slidePaths.length,
    ...(assets.length > 0 ? { assets } : {}),
  };
}

function runExecFileAsync(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs ?? RENDER_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, code: error.code, message: stderr?.toString()?.trim() || error.message });
          return;
        }
        resolve({ ok: true, stdout, stderr });
      },
    );
  });
}

function pngDimensions(bytes) {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  return {};
}

function purgeDir(dirPath) {
  if (!dirPath) return;
  try {
    purgePathSync(dirPath, { recursive: true, force: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
}

/**
 * On-demand single-slide PPTX -> PNG renderer.
 * Uses optional `HA_KB_PPTX_RENDERER_CMD` or LibreOffice `soffice` -> PDF -> `pdftoppm`.
 * Fails closed with deterministic `kb_page_renderer_unavailable` + install hint when absent.
 */
export async function renderPptxSlideToPng(filePath, page, options = {}) {
  const env = options.env ?? process.env;
  if (!Number.isSafeInteger(page) || page < 1) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_out_of_range",
      message: `Slide page must be a positive integer (got ${String(page)}).`,
    };
  }
  if (!existsSync(filePath)) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_render_failed",
      message: `PPTX source file does not exist: ${filePath}`,
    };
  }

  let slideCount;
  try {
    const entries = readZipEntries(readFileSync(filePath));
    slideCount = orderedSlidePaths(entries).length;
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_render_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (slideCount > 0 && page > slideCount) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_out_of_range",
      message: `Requested PPTX slide ${page} exceeds presentation slide count (${slideCount}).`,
    };
  }

  if (env.HA_KB_DISABLE_EXTERNAL_RENDERERS === "1") {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_renderer_unavailable",
      message: `PPTX slide image rendering for slide ${page} is unavailable because no external renderer is enabled.`,
      requiredTool: "soffice (LibreOffice) + pdftoppm (poppler)",
      installHint:
        "Install LibreOffice + poppler (macOS: brew install --cask libreoffice && brew install poppler; Linux: apt-get install libreoffice poppler-utils) or set HA_KB_PPTX_RENDERER_CMD.",
      fallbackAction: `Use ha kb read <doc-id> --page ${page} --mode text to read slide text and Speaker Notes.`,
    };
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-pptx-page-"));
  try {
    const outPng = path.join(tempDir, `slide-${page}.png`);

    const customCmd = env.HA_KB_PPTX_RENDERER_CMD?.trim();
    if (customCmd) {
      const isJs = /\.(?:mjs|cjs|js)$/iu.test(customCmd);
      const isWinBatch = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(customCmd);
      const execBin = isJs ? process.execPath : isWinBatch ? env.ComSpec || "cmd.exe" : customCmd;
      const execArgs = isJs
        ? [customCmd, filePath, String(page), outPng]
        : isWinBatch
          ? ["/d", "/s", "/c", customCmd, filePath, String(page), outPng]
          : [filePath, String(page), outPng];
      const run = await runExecFileAsync(execBin, execArgs);
      if (run.ok && existsSync(outPng)) {
        const bytes = readFileSync(outPng);
        return {
          schema: "kb-ingest-adapter/v1",
          ok: true,
          adapterId: "ha-office-pptx/v1",
          page,
          mediaType: "image/png",
          base64: bytes.toString("base64"),
          renderer: "custom-pptx-renderer",
          ...pngDimensions(bytes),
        };
      }
      return {
        schema: "kb-ingest-adapter/v1",
        ok: false,
        adapterId: "ha-office-pptx/v1",
        code: "kb_page_render_failed",
        message: `Configured HA_KB_PPTX_RENDERER_CMD failed for slide ${page}: ${run.message ?? "no PNG emitted"}`,
      };
    }

    // Try headless LibreOffice -> PDF -> single-page PNG
    const soffice = await runExecFileAsync("soffice", [
      "--headless",
      "--convert-to",
      "pdf",
      "--outdir",
      tempDir,
      filePath,
    ]);
    const stem = path.basename(filePath, path.extname(filePath));
    const convertedPdf = path.join(tempDir, `${stem}.pdf`);
    if (soffice.ok && existsSync(convertedPdf)) {
      const pdfRender = await renderPdfPageToPng(convertedPdf, page, options);
      if (pdfRender.ok) {
        return {
          ...pdfRender,
          adapterId: "ha-office-pptx/v1",
          renderer: `soffice+${pdfRender.renderer}`,
        };
      }
      return {
        ...pdfRender,
        adapterId: "ha-office-pptx/v1",
      };
    }

    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pptx/v1",
      code: "kb_page_renderer_unavailable",
      message: `No external PPTX slide renderer (soffice / LibreOffice) was found on PATH to render slide ${page}.`,
      requiredTool: "soffice (LibreOffice) + pdftoppm (poppler)",
      installHint:
        "Install LibreOffice + poppler (macOS: brew install --cask libreoffice && brew install poppler; Linux: apt-get install libreoffice poppler-utils) or set HA_KB_PPTX_RENDERER_CMD.",
      fallbackAction: `Use ha kb read <doc-id> --page ${page} --mode text to read slide text and Speaker Notes.`,
    };
  } finally {
    purgeDir(tempDir);
  }
}
