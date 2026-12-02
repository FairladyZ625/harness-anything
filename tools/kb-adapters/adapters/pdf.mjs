/**
 * Pluggable PDF (`.pdf`) lightweight ingest & on-demand single-page PNG render adapter (`kb-ingest-adapter/v1`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 CH4:
 * - Preserves immutable `source.pdf`.
 * - Extracts per-page text with deterministic `<!-- page:N -->` anchors in `view.md` (zero npm deps;
 *   supports raw and `/FlateDecode` PDF content streams via built-in `node:zlib`).
 * - Supports on-demand single-page PNG rendering (`renderPdfPageToPng`) via optional external
 *   renderers (`HA_KB_PDF_RENDERER_CMD`, `pdftoppm`, `mutool`, `gs`), failing closed with
 *   deterministic `kb_page_renderer_unavailable` + install instructions when none is installed.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync as purgePathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";

const PDF_MEDIA_TYPE = "application/pdf";
const RENDER_TIMEOUT_MS = 30_000;

function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const next = raw[i];
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 1] === "\n") i += 1;
    } else if (next >= "0" && next <= "7") {
      let oct = next;
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") {
        oct += raw[i + 1];
        i += 1;
        if (raw[i + 1] >= "0" && raw[i + 1] <= "7") {
          oct += raw[i + 1];
          i += 1;
        }
      }
      out += String.fromCharCode(Number.parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex) {
  const cleaned = hex.replace(/\s+/gu, "");
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function readBalancedLiteral(text, startIdx) {
  let depth = 0;
  let content = "";
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      content += ch + (text[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === "(") {
      if (depth > 0) content += ch;
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { value: decodePdfLiteralString(content), end: i + 1 };
      content += ch;
    } else {
      content += ch;
    }
    i += 1;
  }
  return { value: decodePdfLiteralString(content), end: i };
}

function extractTextFromContentStream(streamText) {
  const lines = [];
  let currentLine = "";
  const btRegex = /BT\b([\s\S]*?)\bET\b/gu;

  const flushLine = () => {
    const trimmed = currentLine.trim();
    if (trimmed) lines.push(trimmed);
    currentLine = "";
  };

  for (const block of streamText.matchAll(btRegex)) {
    const body = block[1];
    let i = 0;
    while (i < body.length) {
      const ch = body[i];
      if (ch === "(") {
        const { value, end } = readBalancedLiteral(body, i);
        const rest = body.slice(end, end + 8);
        if (/^\s*(?:Tj|'|")/u.test(rest)) {
          if (/^\s*(?:'|")/u.test(rest)) flushLine();
          currentLine += value;
        }
        i = end;
        continue;
      }
      if (ch === "<" && body[i + 1] !== "<") {
        const close = body.indexOf(">", i + 1);
        if (close > i) {
          const hex = body.slice(i + 1, close);
          const rest = body.slice(close + 1, close + 9);
          if (/^\s*(?:Tj|'|")/u.test(rest)) {
            currentLine += decodePdfHexString(hex);
          }
          i = close + 1;
          continue;
        }
      }
      if (ch === "[") {
        const close = body.indexOf("]", i + 1);
        if (close > i && /^\s*TJ\b/u.test(body.slice(close + 1, close + 10))) {
          const arrayBody = body.slice(i + 1, close);
          let j = 0;
          while (j < arrayBody.length) {
            if (arrayBody[j] === "(") {
              const { value, end } = readBalancedLiteral(arrayBody, j);
              currentLine += value;
              j = end;
            } else if (arrayBody[j] === "<" && arrayBody[j + 1] !== "<") {
              const hexEnd = arrayBody.indexOf(">", j + 1);
              if (hexEnd > j) {
                currentLine += decodePdfHexString(arrayBody.slice(j + 1, hexEnd));
                j = hexEnd + 1;
              } else {
                j += 1;
              }
            } else {
              const numMatch = /^(-?\d+(?:\.\d+)?)/u.exec(arrayBody.slice(j));
              if (numMatch) {
                if (Number(numMatch[1]) < -180 && currentLine && !currentLine.endsWith(" ")) {
                  currentLine += " ";
                }
                j += numMatch[1].length;
              } else {
                j += 1;
              }
            }
          }
          i = close + 1;
          continue;
        }
      }
      const moveMatch = /^(?:T\*|Td\b|TD\b)/u.exec(body.slice(i));
      if (moveMatch) {
        flushLine();
        i += moveMatch[0].length;
        continue;
      }
      i += 1;
    }
    flushLine();
  }

  return lines.join("\n").trim();
}

function parsePdfObjects(buffer) {
  const raw = buffer.toString("latin1");
  const objects = new Map();
  const objRegex = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/gu;
  for (const match of raw.matchAll(objRegex)) {
    const objNum = Number(match[1]);
    const body = match[3];
    const objStartInRaw = match.index + match[0].indexOf(body);
    const streamIdx = body.indexOf("stream");
    let streamBytes = null;
    let dictText = body;
    if (streamIdx >= 0) {
      dictText = body.slice(0, streamIdx);
      let dataStart = streamIdx + "stream".length;
      if (body[dataStart] === "\r" && body[dataStart + 1] === "\n") dataStart += 2;
      else if (body[dataStart] === "\n" || body[dataStart] === "\r") dataStart += 1;
      const endStreamIdx = body.lastIndexOf("endstream");
      if (endStreamIdx >= dataStart) {
        let dataEnd = endStreamIdx;
        if (body[dataEnd - 1] === "\n") dataEnd -= 1;
        if (body[dataEnd - 1] === "\r") dataEnd -= 1;
        streamBytes = buffer.subarray(objStartInRaw + dataStart, objStartInRaw + dataEnd);
      }
    }
    objects.set(objNum, { objNum, dictText, streamBytes });
  }
  return objects;
}

function decodeStreamBytes(obj) {
  if (!obj?.streamBytes) return "";
  const isFlate = /\/Filter\s*(?:\[\s*)?\/FlateDecode\b/u.test(obj.dictText);
  if (isFlate) {
    return inflateSync(obj.streamBytes).toString("utf8");
  }
  return obj.streamBytes.toString("utf8");
}

function collectOrderedPageObjects(objects) {
  // Walk /Type /Pages tree if present to preserve canonical page ordering.
  const pagesNodes = [...objects.values()].filter((obj) => /\/Type\s*\/Pages\b/u.test(obj.dictText));
  const visited = new Set();
  const ordered = [];

  const visitPages = (obj) => {
    if (!obj || visited.has(obj.objNum)) return;
    visited.add(obj.objNum);
    const kidsMatch = /\/Kids\s*\[([^\]]*)\]/u.exec(obj.dictText);
    if (!kidsMatch) return;
    for (const refMatch of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R\b/gu)) {
      const child = objects.get(Number(refMatch[1]));
      if (!child) continue;
      if (/\/Type\s*\/Pages\b/u.test(child.dictText)) {
        visitPages(child);
      } else if (/\/Type\s*\/Page\b/u.test(child.dictText)) {
        if (!visited.has(child.objNum)) {
          visited.add(child.objNum);
          ordered.push(child);
        }
      }
    }
  };

  const rootPages = pagesNodes.find((n) => !/\/Parent\s+\d+\s+\d+\s+R\b/u.test(n.dictText)) ?? pagesNodes[0];
  if (rootPages) visitPages(rootPages);

  if (ordered.length === 0) {
    for (const obj of [...objects.values()].sort((a, b) => a.objNum - b.objNum)) {
      if (/\/Type\s*\/Page\b/u.test(obj.dictText) && !/\/Type\s*\/Pages\b/u.test(obj.dictText)) {
        ordered.push(obj);
      }
    }
  }
  return ordered;
}

function extractPdfTitle(objects, fallbackStem) {
  for (const obj of objects.values()) {
    const titleMatch = /\/Title\s*\(([^)]*)\)/u.exec(obj.dictText);
    if (titleMatch && titleMatch[1].trim()) {
      return decodePdfLiteralString(titleMatch[1]).trim();
    }
  }
  return fallbackStem || "PDF Document";
}

export function extractPdfPages(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!buf.subarray(0, 8).toString("latin1").startsWith("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }
  const objects = parsePdfObjects(buf);
  const pageObjs = collectOrderedPageObjects(objects);
  const pages = [];

  for (let idx = 0; idx < pageObjs.length; idx += 1) {
    const pageObj = pageObjs[idx];
    const contentRefs = [];
    const arrayMatch = /\/Contents\s*\[([^\]]*)\]/u.exec(pageObj.dictText);
    if (arrayMatch) {
      for (const ref of arrayMatch[1].matchAll(/(\d+)\s+\d+\s+R\b/gu)) {
        contentRefs.push(Number(ref[1]));
      }
    } else {
      const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R\b/u.exec(pageObj.dictText);
      if (singleMatch) contentRefs.push(Number(singleMatch[1]));
    }
    const textParts = [];
    for (const refNum of contentRefs) {
      const streamObj = objects.get(refNum);
      if (!streamObj) continue;
      const streamText = decodeStreamBytes(streamObj);
      const extracted = extractTextFromContentStream(streamText);
      if (extracted) textParts.push(extracted);
    }
    pages.push({
      page: idx + 1,
      text: textParts.join("\n").trim(),
    });
  }
  return { objects, pages };
}

/**
 * Ingest a `.pdf` buffer into `kb-ingest-adapter/v1` output with `<!-- page:N -->` anchors.
 */
export function ingestPdfBuffer(buffer, filename = "document.pdf") {
  let parsed;
  try {
    parsed = extractPdfPages(buffer);
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_ingest_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const fallbackStem = path.basename(filename, path.extname(filename)) || "PDF Document";
  const title = extractPdfTitle(parsed.objects, fallbackStem);
  const sections = [`# ${title}`];
  let firstSummary = "";

  for (const entry of parsed.pages) {
    const pageLines = entry.text
      ? entry.text.split("\n")
      : ["(No selectable text on this page; use --mode image to inspect visually.)"];
    if (!firstSummary && entry.text) {
      firstSummary = pageLines.find((line) => line.trim().length > 0) ?? "";
    }
    sections.push(`<!-- page:${entry.page} -->\n## Page ${entry.page}\n\n${pageLines.join("\n")}`);
  }

  const viewMarkdown = `${sections.join("\n\n")}\n`;
  const summary = (firstSummary || `Imported ${parsed.pages.length}-page PDF document (${filename}).`).slice(0, 240);

  return {
    schema: "kb-ingest-adapter/v1",
    ok: true,
    adapterId: "ha-office-pdf/v1",
    adapterVersion: "1.0.0",
    format: "pdf",
    title,
    summary,
    sourceFilename: "source.pdf",
    sourceMediaType: PDF_MEDIA_TYPE,
    viewMarkdown,
    pageCount: parsed.pages.length,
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
          resolve({
            ok: false,
            code: error.code,
            message: stderr?.toString()?.trim() || error.message,
          });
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
 * On-demand single-page PDF -> PNG renderer.
 * Uses optional `HA_KB_PDF_RENDERER_CMD` or external `pdftoppm` / `mutool`.
 * Fails closed with deterministic `kb_page_renderer_unavailable` + install hint when absent.
 */
export async function renderPdfPageToPng(filePath, page, options = {}) {
  const env = options.env ?? process.env;
  if (!Number.isSafeInteger(page) || page < 1) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_out_of_range",
      message: `Page must be a positive integer (got ${String(page)}).`,
    };
  }
  if (!existsSync(filePath)) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_render_failed",
      message: `PDF source file does not exist: ${filePath}`,
    };
  }

  let pageCount;
  try {
    const parsed = extractPdfPages(readFileSync(filePath));
    pageCount = parsed.pages.length;
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_render_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (pageCount > 0 && page > pageCount) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_out_of_range",
      message: `Requested PDF page ${page} exceeds document page count (${pageCount}).`,
    };
  }

  if (env.HA_KB_DISABLE_EXTERNAL_RENDERERS === "1") {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_renderer_unavailable",
      message: `PDF page image rendering for page ${page} is unavailable because no external PDF renderer is enabled.`,
      requiredTool: "pdftoppm (poppler) or mutool (mupdf)",
      installHint:
        "Install poppler (macOS: brew install poppler; Linux: apt-get install poppler-utils; Windows: winget install oschwartz10612.Poppler) or configure HA_KB_PDF_RENDERER_CMD.",
      fallbackAction: `Use ha kb read <doc-id> --page ${page} --mode text to read extracted page text.`,
    };
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-pdf-page-"));
  try {
    const outPng = path.join(tempDir, `page-${page}.png`);

    // 1. Optional custom renderer script/command via HA_KB_PDF_RENDERER_CMD (invoked with: <inputPdf> <page> <outPng>)
    const customCmd = env.HA_KB_PDF_RENDERER_CMD?.trim();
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
          adapterId: "ha-office-pdf/v1",
          page,
          mediaType: "image/png",
          base64: bytes.toString("base64"),
          renderer: "custom-pdf-renderer",
          ...pngDimensions(bytes),
        };
      }
      return {
        schema: "kb-ingest-adapter/v1",
        ok: false,
        adapterId: "ha-office-pdf/v1",
        code: "kb_page_render_failed",
        message: `Configured HA_KB_PDF_RENDERER_CMD failed for page ${page}: ${run.message ?? "no PNG emitted"}`,
      };
    }

    // 2. Try pdftoppm (Poppler)
    const outPrefix = path.join(tempDir, "render");
    const pdftoppm = await runExecFileAsync("pdftoppm", [
      "-png",
      "-r",
      String(options.dpi ?? 144),
      "-f",
      String(page),
      "-l",
      String(page),
      "-singlefile",
      filePath,
      outPrefix,
    ]);
    const pdftoppmPng = `${outPrefix}.png`;
    if (pdftoppm.ok && existsSync(pdftoppmPng)) {
      const bytes = readFileSync(pdftoppmPng);
      return {
        schema: "kb-ingest-adapter/v1",
        ok: true,
        adapterId: "ha-office-pdf/v1",
        page,
        mediaType: "image/png",
        base64: bytes.toString("base64"),
        renderer: "pdftoppm",
        ...pngDimensions(bytes),
      };
    }

    // 3. Try mutool (MuPDF)
    const mutool = await runExecFileAsync("mutool", [
      "draw",
      "-q",
      "-r",
      String(options.dpi ?? 144),
      "-o",
      outPng,
      filePath,
      String(page),
    ]);
    if (mutool.ok && existsSync(outPng)) {
      const bytes = readFileSync(outPng);
      return {
        schema: "kb-ingest-adapter/v1",
        ok: true,
        adapterId: "ha-office-pdf/v1",
        page,
        mediaType: "image/png",
        base64: bytes.toString("base64"),
        renderer: "mutool",
        ...pngDimensions(bytes),
      };
    }

    // Check if mutool produced a numbered output file
    const renderedPng = readdirSync(tempDir).find((name) => name.endsWith(".png"));
    if (renderedPng) {
      const bytes = readFileSync(path.join(tempDir, renderedPng));
      return {
        schema: "kb-ingest-adapter/v1",
        ok: true,
        adapterId: "ha-office-pdf/v1",
        page,
        mediaType: "image/png",
        base64: bytes.toString("base64"),
        renderer: "mutool",
        ...pngDimensions(bytes),
      };
    }

    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-pdf/v1",
      code: "kb_page_renderer_unavailable",
      message: `No external PDF page renderer (pdftoppm or mutool) was found on PATH to render page ${page}.`,
      requiredTool: "pdftoppm (poppler) or mutool (mupdf)",
      installHint:
        "Install poppler (macOS: brew install poppler; Linux: apt-get install poppler-utils; Windows: winget install oschwartz10612.Poppler) or set HA_KB_PDF_RENDERER_CMD.",
      fallbackAction: `Use ha kb read <doc-id> --page ${page} --mode text to read extracted page text.`,
    };
  } finally {
    purgeDir(tempDir);
  }
}
