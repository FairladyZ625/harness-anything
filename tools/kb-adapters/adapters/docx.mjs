/**
 * Pluggable Word (`.docx`) lightweight ingest adapter (`kb-ingest-adapter/v1`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 CH4:
 * - Preserves immutable `source.docx`.
 * - Generates `view.md` keeping heading tree (`#..######`) and regular Markdown tables.
 * - Extracts embedded media (`word/media/*`) into `assets/` and references them in `view.md`.
 * - Extracts Word comments (`word/comments.xml`) into an explicit `## Comments Appendix` section.
 */
import path from "node:path";
import { readZipEntries } from "../lib/zip.mjs";
import {
  escapeMarkdownCell,
  extractTagText,
  findBalancedElements,
  mediaTypeForExtension,
  parseRelationshipsXml,
  parseXmlAttributes,
} from "../lib/xml.mjs";

const DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function detectHeadingLevel(paragraphXml) {
  const pStyleMatch = /<w:pStyle\b([^>]*)\/?>/u.exec(paragraphXml);
  if (pStyleMatch) {
    const attrs = parseXmlAttributes(pStyleMatch[1]);
    const val = (attrs["w:val"] ?? attrs.val ?? "").trim();
    const headingMatch = /^(?:Heading|heading|标题|Title)\s*([1-6])?$/iu.exec(val);
    if (headingMatch) {
      if (val.toLowerCase() === "title") return 1;
      const lvl = Number(headingMatch[1] ?? "1");
      if (lvl >= 1 && lvl <= 6) return lvl;
    }
    if (/^Subtitle$/iu.test(val)) return 2;
  }
  const outlineMatch = /<w:outlineLvl\b([^>]*)\/?>/u.exec(paragraphXml);
  if (outlineMatch) {
    const attrs = parseXmlAttributes(outlineMatch[1]);
    const raw = Number(attrs["w:val"] ?? attrs.val);
    if (Number.isInteger(raw) && raw >= 0 && raw <= 5) return raw + 1;
  }
  return null;
}

function isListParagraph(paragraphXml) {
  return /<w:numPr\b/u.test(paragraphXml);
}

function extractParagraphText(paragraphXml) {
  const normalized = paragraphXml.replace(/<w:tab\b[^>]*\/?>/gu, "\t").replace(/<w:br\b[^>]*\/?>/gu, "\n");
  return extractTagText(normalized, "w:t").trim();
}

function extractParagraphImageRelIds(paragraphXml) {
  const ids = [];
  const blipRegex = /<a:blip\b([^>]*)\/?>/gu;
  for (const match of paragraphXml.matchAll(blipRegex)) {
    const attrs = parseXmlAttributes(match[1]);
    const embed = attrs["r:embed"] ?? attrs.embed;
    if (embed) ids.push(embed);
  }
  return ids;
}

function renderDocxTable(tableXml) {
  const rows = findBalancedElements(tableXml, "w:tr").map((row) =>
    findBalancedElements(row.innerXml, "w:tc").map((cell) => {
      const paras = findBalancedElements(cell.innerXml, "w:p")
        .map((p) => extractParagraphText(p.innerXml))
        .filter(Boolean);
      return escapeMarkdownCell(paras.join(" "));
    }),
  );
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const pad = (row) => Array.from({ length: colCount }, (_, idx) => row[idx] ?? "");
  const header = pad(rows[0]);
  const separator = Array.from({ length: colCount }, () => "---");
  const body = rows.slice(1).map(pad);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ];
  return lines.join("\n");
}

function extractTopLevelBodyBlocks(bodyXml) {
  const paragraphs = findBalancedElements(bodyXml, "w:p").map((el) => ({ kind: "p", ...el }));
  const tables = findBalancedElements(bodyXml, "w:tbl").map((el) => ({ kind: "tbl", ...el }));
  // Filter out paragraphs nested inside tables.
  const filteredParagraphs = paragraphs.filter((p) => !tables.some((t) => p.start >= t.start && p.end <= t.end));
  return [...filteredParagraphs, ...tables].sort((a, b) => a.start - b.start);
}

function parseDocxComments(commentsXml) {
  if (!commentsXml) return [];
  return findBalancedElements(commentsXml, "w:comment")
    .map((el) => {
      const id = el.attrs["w:id"] ?? el.attrs.id ?? "";
      const author = el.attrs["w:author"] ?? el.attrs.author ?? "Unknown";
      const date = el.attrs["w:date"] ?? el.attrs.date ?? "";
      const text = findBalancedElements(el.innerXml, "w:p")
        .map((p) => extractParagraphText(p.innerXml))
        .filter(Boolean)
        .join(" ");
      return { id, author, date, text };
    })
    .filter((entry) => entry.text.length > 0);
}

/**
 * Ingest a `.docx` buffer into `kb-ingest-adapter/v1` output.
 */
export function ingestDocxBuffer(buffer, filename = "document.docx") {
  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (error) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-docx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .docx archive "${filename}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const documentBuf = entries.get("word/document.xml");
  if (!documentBuf) {
    return {
      schema: "kb-ingest-adapter/v1",
      ok: false,
      adapterId: "ha-office-docx/v1",
      code: "kb_ingest_failed",
      message: `Invalid .docx archive "${filename}": missing word/document.xml.`,
    };
  }

  const documentXml = documentBuf.toString("utf8");
  const bodyEl = findBalancedElements(documentXml, "w:body")[0];
  const bodyXml = bodyEl ? bodyEl.innerXml : documentXml;

  const relsXml = entries.get("word/_rels/document.xml.rels")?.toString("utf8") ?? "";
  const rels = parseRelationshipsXml(relsXml);

  const assets = [];
  const assetByZipPath = new Map();

  const registerMediaAsset = (zipPath) => {
    if (assetByZipPath.has(zipPath)) return assetByZipPath.get(zipPath);
    const data = entries.get(zipPath);
    if (!data) return null;
    const baseName = path.posix.basename(zipPath).replace(/[^A-Za-z0-9._-]+/gu, "_");
    const assetPath = `assets/${baseName}`;
    const ext = path.posix.extname(baseName);
    assets.push({
      path: assetPath,
      mediaType: mediaTypeForExtension(ext),
      base64: data.toString("base64"),
    });
    assetByZipPath.set(zipPath, assetPath);
    return assetPath;
  };

  const markdownBlocks = [];
  let firstHeading = "";
  let firstSummary = "";

  for (const block of extractTopLevelBodyBlocks(bodyXml)) {
    if (block.kind === "tbl") {
      const mdTable = renderDocxTable(block.innerXml);
      if (mdTable) markdownBlocks.push(mdTable);
      continue;
    }

    const level = detectHeadingLevel(block.innerXml);
    const text = extractParagraphText(block.innerXml);
    const relIds = extractParagraphImageRelIds(block.innerXml);

    if (text) {
      if (level !== null) {
        if (!firstHeading) firstHeading = text;
        markdownBlocks.push(`${"#".repeat(level)} ${text}`);
      } else if (isListParagraph(block.innerXml)) {
        if (!firstSummary) firstSummary = text;
        markdownBlocks.push(`- ${text}`);
      } else {
        if (!firstSummary) firstSummary = text;
        markdownBlocks.push(text);
      }
    }

    for (const relId of relIds) {
      const rel = rels.get(relId);
      if (!rel) continue;
      const zipPath = rel.target.startsWith("word/")
        ? rel.target
        : path.posix.normalize(path.posix.join("word", rel.target));
      const assetPath = registerMediaAsset(zipPath);
      if (assetPath) {
        const label = path.posix.basename(assetPath);
        markdownBlocks.push(`![${label}](${assetPath})`);
      }
    }
  }

  // Also capture any remaining unreferenced word/media/* files so no embedded image is silently lost.
  for (const zipPath of [...entries.keys()].sort()) {
    if (zipPath.startsWith("word/media/") && !assetByZipPath.has(zipPath)) {
      const assetPath = registerMediaAsset(zipPath);
      if (assetPath) {
        markdownBlocks.push(`![${path.posix.basename(assetPath)}](${assetPath})`);
      }
    }
  }

  const commentsXml = entries.get("word/comments.xml")?.toString("utf8") ?? "";
  const comments = parseDocxComments(commentsXml);
  if (comments.length > 0) {
    const commentLines = ["## Comments Appendix", ""];
    for (const comment of comments) {
      const meta = [comment.author, comment.date].filter(Boolean).join(", ");
      commentLines.push(`- **[C${comment.id || "?"}]** (${meta}): ${comment.text}`);
    }
    markdownBlocks.push(commentLines.join("\n"));
  }

  const fallbackStem = path.basename(filename, path.extname(filename)) || "Word Document";
  const title = firstHeading || fallbackStem;
  if (!firstHeading && markdownBlocks.length > 0) {
    markdownBlocks.unshift(`# ${title}`);
  } else if (markdownBlocks.length === 0) {
    markdownBlocks.push(`# ${title}`);
  }

  const viewMarkdown = `${markdownBlocks.join("\n\n")}\n`;
  const summary = (firstSummary || `Imported Word document (${filename}).`).slice(0, 240);

  return {
    schema: "kb-ingest-adapter/v1",
    ok: true,
    adapterId: "ha-office-docx/v1",
    adapterVersion: "1.0.0",
    format: "docx",
    title,
    summary,
    sourceFilename: "source.docx",
    sourceMediaType: DOCX_MEDIA_TYPE,
    viewMarkdown,
    ...(assets.length > 0 ? { assets } : {}),
  };
}
