/**
 * Lightweight deterministic XML helpers for OOXML (.docx, .pptx, .xlsx) parsing.
 * Zero external dependencies, safe against nested elements of the same tag name.
 */

export function decodeXmlEntities(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (_full, entity) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    return "";
  });
}

export function encodeXmlEntities(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function parseXmlAttributes(attrSource) {
  const attrs = {};
  if (!attrSource) return attrs;
  const pattern = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of attrSource.matchAll(pattern)) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

/**
 * Find top-level (non-overlapping) elements with exact tag name `tagName` (e.g. `w:p`, `w:tbl`, `row`).
 * Properly tracks nesting depth when an element contains nested elements of the same tag name.
 */
export function findBalancedElements(xml, tagName) {
  const results = [];
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const tokenRegex = new RegExp(`<(\\/)?${escaped}(?=[\\s/>])([^>]*)>`, "gu");

  let depth = 0;
  let openStart = -1;
  let openEnd = -1;
  let openAttrs = "";

  for (const match of xml.matchAll(tokenRegex)) {
    const isClose = Boolean(match[1]);
    const attrPart = match[2] ?? "";
    const isSelfClosing = !isClose && /\/\s*$/u.test(attrPart);
    const tokenStart = match.index;
    const tokenEnd = tokenStart + match[0].length;

    if (isSelfClosing) {
      if (depth === 0) {
        results.push({
          tag: tagName,
          attrs: parseXmlAttributes(attrPart.replace(/\/\s*$/u, "")),
          innerXml: "",
          start: tokenStart,
          end: tokenEnd,
        });
      }
      continue;
    }

    if (!isClose) {
      if (depth === 0) {
        openStart = tokenStart;
        openEnd = tokenEnd;
        openAttrs = attrPart;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) {
        results.push({
          tag: tagName,
          attrs: parseXmlAttributes(openAttrs),
          innerXml: xml.slice(openEnd, tokenStart),
          start: openStart,
          end: tokenEnd,
        });
      }
    }
  }
  return results;
}

/**
 * Extract all text inside `<tagName ...>...</tagName>` elements concatenated in document order.
 */
export function extractTagText(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gu");
  const parts = [];
  for (const match of xml.matchAll(regex)) {
    parts.push(decodeXmlEntities(match[1]));
  }
  return parts.join("");
}

/** Parse an OOXML `.rels` file into a Map<Id, { target, type }>. */
export function parseRelationshipsXml(xml) {
  const rels = new Map();
  if (!xml) return rels;
  for (const el of findBalancedElements(xml, "Relationship")) {
    if (el.attrs.Id && el.attrs.Target) {
      rels.set(el.attrs.Id, {
        target: el.attrs.Target,
        type: el.attrs.Type ?? "",
      });
    }
  }
  return rels;
}

export function mediaTypeForExtension(ext) {
  switch (ext.toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".bmp":
      return "image/bmp";
    default:
      return "application/octet-stream";
  }
}

export function escapeMarkdownCell(text) {
  return String(text ?? "")
    .replace(/\r?\n/gu, " ")
    .replaceAll("|", "\\|")
    .trim();
}
