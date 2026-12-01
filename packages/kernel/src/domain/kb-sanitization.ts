import { sha256Text } from "../integrity/stable-hash.ts";
import {
  KB_DOC_ID_PATTERN,
  isValidKbDocId,
  parseKbMarkdownFrontmatter,
  parseMarkdownOutline,
  validateKbDocumentManifestV1,
  type KbDocumentManifestV1,
  type KbDocumentRelation,
} from "./kb-document-bundle.ts";

export const KB_PUBLISH_SCHEMA = "kb-publish/v1";

export const kbPublishTargets = Object.freeze(["doc", "proposal"] as const);
export type KbPublishTarget = (typeof kbPublishTargets)[number];

export interface KbPublishedPointerV1 {
  readonly repo: string;
  readonly docId: string;
  readonly revision: number;
  readonly sha256: string;
  readonly publishedAt: string;
  readonly publishedAs?: KbPublishTarget;
}

export interface KbPublishRedactionEntry {
  readonly kind:
    | "private-block"
    | "wikilink-stripped"
    | "wikilink-rewritten"
    | "local-path"
    | "frontmatter-stripped"
    | "private-relation-stripped";
  readonly count: number;
  readonly detail?: string;
}

export interface KbPublishLeakageHit {
  readonly rule:
    | "private-block-marker"
    | "private-wikilink"
    | "windows-abs-path"
    | "unix-user-path"
    | "unc-path"
    | "private-ledger-path"
    | "secret-token"
    | "private-boundary-marker"
    | "forbidden-center-field";
  readonly match: string;
  readonly location: "frontmatter" | "body" | "manifest" | "payload";
  readonly line?: number;
}

export interface KbPublishSanitizeInput {
  readonly rawMarkdown: string;
  readonly targetRepoId: string;
  readonly publishAs?: KbPublishTarget;
  readonly docIdOverride?: string;
  readonly localDocId?: string;
  readonly titleOverride?: string;
  readonly domainOverride?: string;
  readonly extraTags?: readonly string[];
  readonly fallbackTitle?: string;
  readonly fallbackDomain?: string;
  readonly fallbackTags?: readonly string[];
  readonly extraPrivateMarkers?: readonly string[];
  readonly knownPublishedLinks?: Readonly<Record<string, string>>;
}

export type KbPublishSanitizeResult =
  | {
      readonly ok: true;
      readonly docId: string;
      readonly publishAs: KbPublishTarget;
      readonly manifest: KbDocumentManifestV1;
      readonly sanitizedMarkdown: string;
      readonly sha256: string;
      readonly redactions: readonly KbPublishRedactionEntry[];
      readonly strippedFrontmatterKeys: readonly string[];
      readonly existingPointers: readonly KbPublishedPointerV1[];
    }
  | {
      readonly ok: false;
      readonly code: "kb_publish_blocked" | "invalid_field";
      readonly message: string;
      readonly hits: readonly KbPublishLeakageHit[];
      readonly redactions: readonly KbPublishRedactionEntry[];
    };

const ALLOWED_PUBLIC_FRONTMATTER_KEYS = new Set([
  "title",
  "docId",
  "doc_id",
  "id",
  "aliases",
  "summary",
  "domain",
  "tags",
  "status",
  "supersededBy",
  "superseded_by",
  "validFrom",
  "valid_from",
  "validTo",
  "valid_to",
  "relations",
]);

const FORBIDDEN_CENTER_KEYS = new Set([
  "mountId",
  "mountRelativePath",
  "mount_id",
  "mount_relative_path",
  "localPath",
  "local_path",
  "sourcePath",
  "source_path",
  "published_to",
  "publishedTo",
]);

const REPO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const PRIVATE_BLOCK_START_RE = /<!--\s*private:start\s*-->/giu;
const PRIVATE_BLOCK_END_RE = /<!--\s*private:end\s*-->/giu;
const PRIVATE_BLOCK_ANY_RE = /<!--\s*private:(?:start|end)\s*-->/giu;

const EMBED_WIKILINK_RE = /!\[\[([^\]]+)\]\]/gu;
const WIKILINK_RE = /\[\[([^\]]+)\]\]/gu;

const FILE_URI_LOCAL_PATH_RE = /file:\/\/\/(?:[A-Za-z]:[\\/]|(?:Users|home|root)\/)[^\s"'`,;)}\]<>]+/giu;
const WINDOWS_ABS_PATH_RE = /(?<![A-Za-z0-9_])([A-Za-z]:(?:\\|\/)[^\s"'`,;)}\]<>]+)/gu;
const WINDOWS_ENCODED_PATH_RE = /(?<![A-Za-z0-9_])([A-Za-z]:(?:%5[Cc]|%2[Ff])[^\s"'`,;)}\]<>]+)/gu;
const UNIX_USER_PATH_RE = /(?<![A-Za-z0-9_.-])((?:\/Users\/|\/home\/|\/root\/)[^\s"'`,;)}\]<>]+)/gu;
const UNIX_ENCODED_USER_PATH_RE = /(%2[Ff](?:Users|home|root)%2[Ff][^\s"'`,;)}\]<>]+)/giu;
const UNC_PATH_RE = /(?:^|[\s"'`(])(\\\\[A-Za-z0-9][A-Za-z0-9._-]+\\[A-Za-z0-9._$-][^\s"'`,;)}\]<>]*)/gu;
const PRIVATE_LEDGER_PATH_RE =
  /(?<![A-Za-z0-9_.-])((?:\.harness-private\/|\.harness\/|\.retro-local\/|\.worktrees\/)[^\s"'`,;)}\]<>]*)/gu;
const SECRET_TOKEN_RE =
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,})\b|-----BEGIN [A-Z ]+PRIVATE KEY-----/gu;

function detectLineEnding(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
  }
  return trimmed;
}

function quoteYamlString(value: string): string {
  return JSON.stringify(value);
}

interface FrontmatterSplit {
  readonly hasFrontmatter: boolean;
  readonly frontmatterLines: readonly string[];
  readonly body: string;
  readonly lineEnding: "\r\n" | "\n";
  readonly trailingNewline: boolean;
}

function splitFrontmatterPreserveBody(markdown: string): FrontmatterSplit {
  const lineEnding = detectLineEnding(markdown);
  const trailingNewline = markdown.endsWith("\n");
  const normalized = markdown.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.length >= 2 && lines[0]!.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        const bodyLines = lines.slice(i + 1);
        return {
          hasFrontmatter: true,
          frontmatterLines: lines.slice(1, i),
          body: bodyLines.join("\n"),
          lineEnding,
          trailingNewline,
        };
      }
    }
  }
  return {
    hasFrontmatter: false,
    frontmatterLines: [],
    body: normalized,
    lineEnding,
    trailingNewline,
  };
}

function extractTopLevelFrontmatterKeys(frontmatterLines: readonly string[]): readonly string[] {
  const keys: string[] = [];
  for (const line of frontmatterLines) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):/u.exec(line);
    if (match) keys.push(match[1]!);
  }
  return keys;
}

function parseFlowPointerObject(raw: string): KbPublishedPointerV1 | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return null;
  const fields = new Map<string, string>();
  for (const part of inner.split(",")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim();
    const val = unquoteYaml(part.slice(colon + 1));
    fields.set(key, val);
  }
  return buildPointerFromMap(fields);
}

function buildPointerFromMap(fields: ReadonlyMap<string, string>): KbPublishedPointerV1 | null {
  const repo = fields.get("repo")?.trim() ?? "";
  const docId = (fields.get("docId") ?? fields.get("doc_id") ?? "").trim();
  const revNum = Number(fields.get("revision") ?? "");
  const sha256 = (fields.get("sha256") ?? "").trim();
  const publishedAt = (fields.get("publishedAt") ?? fields.get("published_at") ?? "").trim();
  const rawAs = (fields.get("publishedAs") ?? fields.get("published_as") ?? "").trim();
  if (!repo || !REPO_ID_PATTERN.test(repo)) return null;
  if (!isValidKbDocId(docId)) return null;
  if (!Number.isSafeInteger(revNum) || revNum < 1) return null;
  if (!SHA256_PATTERN.test(sha256)) return null;
  if (!publishedAt) return null;
  const publishedAs: KbPublishTarget | undefined = rawAs === "proposal" || rawAs === "doc" ? rawAs : undefined;
  return {
    repo,
    docId,
    revision: revNum,
    sha256,
    publishedAt,
    ...(publishedAs ? { publishedAs } : {}),
  };
}

/** Parse `published_to` pointers from local Markdown frontmatter (block or flow YAML). */
export function parsePublishedToPointers(markdown: string): readonly KbPublishedPointerV1[] {
  const split = splitFrontmatterPreserveBody(markdown);
  if (!split.hasFrontmatter) return [];
  const lines = split.frontmatterLines;
  const pointers: KbPublishedPointerV1[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const headerMatch = /^published_to:[ \t]*(.*)$/u.exec(lines[i]!);
    if (!headerMatch) continue;
    const inlineVal = headerMatch[1]!.trim();
    if (inlineVal.startsWith("[") && inlineVal.endsWith("]")) {
      const inner = inlineVal.slice(1, -1).trim();
      if (inner) {
        const objects = inner.match(/\{[^}]+\}/gu) ?? [];
        for (const obj of objects) {
          const parsed = parseFlowPointerObject(obj);
          if (parsed) pointers.push(parsed);
        }
      }
      break;
    }

    let currentFields: Map<string, string> | null = null;
    const flush = (): void => {
      if (!currentFields) return;
      const parsed = buildPointerFromMap(currentFields);
      if (parsed) pointers.push(parsed);
      currentFields = null;
    };

    for (let j = i + 1; j < lines.length; j += 1) {
      const sub = lines[j]!;
      if (sub.trim() === "" || sub.trim().startsWith("#")) continue;
      if (!/^[ \t]/u.test(sub)) break;

      const itemStart = /^[ \t]+-[ \t]*(.*)$/u.exec(sub);
      if (itemStart) {
        flush();
        const rest = itemStart[1]!.trim();
        if (rest.startsWith("{") && rest.endsWith("}")) {
          const parsed = parseFlowPointerObject(rest);
          if (parsed) pointers.push(parsed);
          continue;
        }
        currentFields = new Map<string, string>();
        if (rest) {
          const kv = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/u.exec(rest);
          if (kv) currentFields.set(kv[1]!, unquoteYaml(kv[2]!));
        }
        continue;
      }

      if (currentFields) {
        const kv = /^[ \t]+([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/u.exec(sub);
        if (kv) currentFields.set(kv[1]!, unquoteYaml(kv[2]!));
      }
    }
    flush();
    break;
  }

  return pointers;
}

function renderPublishedToLines(pointers: readonly KbPublishedPointerV1[]): readonly string[] {
  const out: string[] = ["published_to:"];
  for (const ptr of pointers) {
    out.push(`  - repo: ${ptr.repo}`);
    out.push(`    docId: ${ptr.docId}`);
    out.push(`    revision: ${ptr.revision}`);
    out.push(`    sha256: ${quoteYamlString(ptr.sha256)}`);
    out.push(`    publishedAt: ${quoteYamlString(ptr.publishedAt)}`);
    if (ptr.publishedAs) {
      out.push(`    publishedAs: ${ptr.publishedAs}`);
    }
  }
  return out;
}

/**
 * Pure deterministic frontmatter updater for local source Markdown files.
 * Updates or appends the `published_to` entry for `pointer.repo` while preserving:
 *   - All other `published_to` repo entries (multi-Center publishing)
 *   - All other frontmatter keys and comments
 *   - The Markdown body byte-for-byte
 *   - Original line ending style (CRLF vs LF)
 */
export function upsertLocalPublishedToFrontmatter(originalMarkdown: string, pointer: KbPublishedPointerV1): string {
  const split = splitFrontmatterPreserveBody(originalMarkdown);
  const existing = parsePublishedToPointers(originalMarkdown);
  let replaced = false;
  const nextPointers: KbPublishedPointerV1[] = existing.map((entry) => {
    if (entry.repo === pointer.repo) {
      replaced = true;
      return pointer;
    }
    return entry;
  });
  if (!replaced) nextPointers.push(pointer);

  const renderedPointerLines = renderPublishedToLines(nextPointers);
  let nextFrontmatterLines: string[];

  if (!split.hasFrontmatter) {
    nextFrontmatterLines = [...renderedPointerLines];
  } else {
    nextFrontmatterLines = [];
    let skippingPublishedTo = false;
    for (let i = 0; i < split.frontmatterLines.length; i += 1) {
      const line = split.frontmatterLines[i]!;
      if (/^published_to:/u.test(line)) {
        skippingPublishedTo = true;
        continue;
      }
      if (skippingPublishedTo) {
        if (line.trim() === "" || /^[ \t]/u.test(line)) continue;
        skippingPublishedTo = false;
      }
      nextFrontmatterLines.push(line);
    }
    nextFrontmatterLines.push(...renderedPointerLines);
  }

  const frontmatterBlock = ["---", ...nextFrontmatterLines, "---"].join("\n");
  const combinedLf = split.hasFrontmatter ? `${frontmatterBlock}\n${split.body}` : `${frontmatterBlock}\n${split.body}`;
  return split.lineEnding === "\r\n" ? combinedLf.replace(/\n/gu, "\r\n") : combinedLf;
}

function stripPairedPrivateBlocks(body: string): { readonly text: string; readonly removedCount: number } {
  let cursor = 0;
  let removedCount = 0;
  let out = "";

  while (cursor < body.length) {
    PRIVATE_BLOCK_START_RE.lastIndex = cursor;
    const startMatch = PRIVATE_BLOCK_START_RE.exec(body);
    if (!startMatch) {
      out += body.slice(cursor);
      break;
    }
    PRIVATE_BLOCK_END_RE.lastIndex = startMatch.index + startMatch[0].length;
    const endMatch = PRIVATE_BLOCK_END_RE.exec(body);
    if (!endMatch) {
      // Leave unclosed private:start intact so Pass 2 fails closed!
      out += body.slice(cursor);
      break;
    }
    out += body.slice(cursor, startMatch.index);
    cursor = endMatch.index + endMatch[0].length;
    removedCount += 1;
  }

  return { text: out, removedCount };
}

function sanitizeWikilinkText(
  rawInner: string,
  knownPublishedLinks?: Readonly<Record<string, string>>,
): { readonly replacement: string; readonly kind: "wikilink-rewritten" | "wikilink-stripped" } {
  const pipeIndex = rawInner.indexOf("|");
  const rawTarget = (pipeIndex >= 0 ? rawInner.slice(0, pipeIndex) : rawInner).trim();
  const rawAlias = pipeIndex >= 0 ? rawInner.slice(pipeIndex + 1).trim() : "";
  const hashIndex = rawTarget.indexOf("#");
  const baseTarget = (hashIndex >= 0 ? rawTarget.slice(0, hashIndex) : rawTarget).trim();

  const mappedDocId = knownPublishedLinks?.[baseTarget] ?? knownPublishedLinks?.[rawTarget];
  if (mappedDocId && isValidKbDocId(mappedDocId)) {
    const label = rawAlias || baseTarget.split(/[\\/]/u).at(-1) || mappedDocId;
    return { replacement: `[${label}](kb://${mappedDocId})`, kind: "wikilink-rewritten" };
  }
  if (KB_DOC_ID_PATTERN.test(baseTarget)) {
    const label = rawAlias || baseTarget;
    return { replacement: `[${label}](kb://${baseTarget})`, kind: "wikilink-rewritten" };
  }
  if (rawAlias && !/[\\/]/u.test(rawAlias)) {
    return { replacement: rawAlias, kind: "wikilink-stripped" };
  }
  const baseSegment = baseTarget
    .split(/[\\/]/u)
    .filter(Boolean)
    .at(-1)
    ?.replace(/\.(?:md|markdown)$/iu, "")
    .trim();
  return { replacement: baseSegment || "linked note", kind: "wikilink-stripped" };
}

function sanitizeProseLine(
  line: string,
  knownPublishedLinks: Readonly<Record<string, string>> | undefined,
  counts: {
    wikilinkStripped: number;
    wikilinkRewritten: number;
    localPaths: number;
  },
): string {
  let next = line;

  next = next.replace(EMBED_WIKILINK_RE, () => {
    counts.wikilinkStripped += 1;
    return "";
  });

  next = next.replace(WIKILINK_RE, (_full, inner: string) => {
    const rewritten = sanitizeWikilinkText(inner, knownPublishedLinks);
    if (rewritten.kind === "wikilink-rewritten") counts.wikilinkRewritten += 1;
    else counts.wikilinkStripped += 1;
    return rewritten.replacement;
  });

  next = next.replace(FILE_URI_LOCAL_PATH_RE, () => {
    counts.localPaths += 1;
    return "<redacted-local-path>";
  });

  next = next.replace(UNC_PATH_RE, (full, captured: string) => {
    counts.localPaths += 1;
    return full.replace(captured, "<redacted-local-path>");
  });

  next = next.replace(WINDOWS_ABS_PATH_RE, () => {
    counts.localPaths += 1;
    return "<redacted-local-path>";
  });

  next = next.replace(UNIX_USER_PATH_RE, () => {
    counts.localPaths += 1;
    return "<redacted-local-path>";
  });

  next = next.replace(PRIVATE_LEDGER_PATH_RE, () => {
    counts.localPaths += 1;
    return "<redacted-private-path>";
  });

  return next;
}

function sanitizeBodyLines(
  rawBody: string,
  knownPublishedLinks?: Readonly<Record<string, string>>,
): {
  readonly body: string;
  readonly removedPrivateBlocks: number;
  readonly wikilinkStripped: number;
  readonly wikilinkRewritten: number;
  readonly localPaths: number;
} {
  const { text: withoutPrivateBlocks, removedCount } = stripPairedPrivateBlocks(rawBody);
  const lines = withoutPrivateBlocks.replace(/\r\n/gu, "\n").split("\n");
  const counts = { wikilinkStripped: 0, wikilinkRewritten: 0, localPaths: 0 };

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  const outLines: string[] = [];

  for (const line of lines) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
        outLines.push(line);
        continue;
      }
      if (fenceChar === ch && marker.length >= fenceLen && fenceMatch[2]!.trim() === "") {
        fenceChar = null;
        fenceLen = 0;
        outLines.push(line);
        continue;
      }
    }
    if (fenceChar !== null) {
      // Preserve fenced code blocks verbatim; Pass 2 residual scanner fails closed if a private path/link/secret hides here.
      outLines.push(line);
      continue;
    }
    outLines.push(sanitizeProseLine(line, knownPublishedLinks, counts));
  }

  const collapsed = outLines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return {
    body: collapsed,
    removedPrivateBlocks: removedCount,
    wikilinkStripped: counts.wikilinkStripped,
    wikilinkRewritten: counts.wikilinkRewritten,
    localPaths: counts.localPaths,
  };
}

function deriveSummaryFromCleanBody(body: string): string {
  const lines = body.split("\n");
  let inFence = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/u.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--")) continue;
    return trimmed.length > 240 ? `${trimmed.slice(0, 239).trimEnd()}…` : trimmed;
  }
  return "";
}

function renderPublicFrontmatter(manifest: KbDocumentManifestV1, publishAs: KbPublishTarget): string {
  const lines: string[] = [
    "---",
    `title: ${quoteYamlString(manifest.title)}`,
    `domain: ${manifest.domain}`,
    `status: ${manifest.status}`,
  ];
  if (publishAs === "proposal") {
    lines.push("publish_as: proposal");
  }
  if (manifest.summary) {
    lines.push(`summary: ${quoteYamlString(manifest.summary)}`);
  }
  if (manifest.aliases.length > 0) {
    lines.push("aliases:");
    for (const alias of manifest.aliases) lines.push(`  - ${quoteYamlString(alias)}`);
  }
  if (manifest.tags.length > 0) {
    lines.push(`tags: [${manifest.tags.map((tag) => quoteYamlString(tag)).join(", ")}]`);
  }
  if (manifest.supersededBy) {
    lines.push(`supersededBy: ${manifest.supersededBy}`);
  }
  if (manifest.validFrom) {
    lines.push(`validFrom: ${quoteYamlString(manifest.validFrom)}`);
  }
  if (manifest.validTo) {
    lines.push(`validTo: ${quoteYamlString(manifest.validTo)}`);
  }
  if (manifest.relations.length > 0) {
    lines.push("relations:");
    for (const rel of manifest.relations) {
      lines.push(`  - ${quoteYamlString(`${rel.type}:${rel.target}`)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function filterSharedRelations(relations: readonly KbDocumentRelation[]): readonly KbDocumentRelation[] {
  const safe: KbDocumentRelation[] = [];
  for (const rel of relations) {
    const target = rel.target.trim();
    if (
      target &&
      !target.includes("[[") &&
      !target.includes("]]") &&
      !target.includes("\\") &&
      !/^[A-Za-z]:/u.test(target) &&
      !target.startsWith("/Users/") &&
      !target.startsWith("/home/")
    ) {
      safe.push(rel);
    }
  }
  return safe;
}

function scanTextForResidualLeakage(
  text: string,
  location: "frontmatter" | "body" | "manifest" | "payload",
  extraPrivateMarkers: readonly string[],
  record: (hit: KbPublishLeakageHit) => void,
): void {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const patterns: readonly (readonly [KbPublishLeakageHit["rule"], RegExp])[] = [
    ["private-block-marker", PRIVATE_BLOCK_ANY_RE],
    ["private-wikilink", WIKILINK_RE],
    ["windows-abs-path", FILE_URI_LOCAL_PATH_RE],
    ["windows-abs-path", WINDOWS_ABS_PATH_RE],
    ["windows-abs-path", WINDOWS_ENCODED_PATH_RE],
    ["unix-user-path", UNIX_USER_PATH_RE],
    ["unix-user-path", UNIX_ENCODED_USER_PATH_RE],
    ["unc-path", UNC_PATH_RE],
    ["private-ledger-path", PRIVATE_LEDGER_PATH_RE],
    ["secret-token", SECRET_TOKEN_RE],
  ];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNo = i + 1;
    for (const [rule, pattern] of patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      for (const match of line.matchAll(regex)) {
        const matched = (match[1] ?? match[0]).trim();
        if (!matched) continue;
        // Classify file:///Users/... as unix-user-path for clarity.
        const effectiveRule =
          rule === "windows-abs-path" && /^file:\/\/\/(?:Users|home|root)\//iu.test(matched) ? "unix-user-path" : rule;
        record({ rule: effectiveRule, match: matched, location, line: lineNo });
      }
    }
    for (const marker of extraPrivateMarkers) {
      if (marker && line.includes(marker)) {
        record({ rule: "private-boundary-marker", match: marker, location, line: lineNo });
      }
    }
  }
}

function scanPayloadObjectForForbiddenKeys(
  node: unknown,
  record: (hit: KbPublishLeakageHit) => void,
  extraPrivateMarkers: readonly string[],
): void {
  if (typeof node === "string") {
    scanTextForResidualLeakage(node, "payload", extraPrivateMarkers, record);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) scanPayloadObjectForForbiddenKeys(item, record, extraPrivateMarkers);
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_CENTER_KEYS.has(key)) {
        record({ rule: "forbidden-center-field", match: key, location: "payload" });
      }
      scanPayloadObjectForForbiddenKeys(value, record, extraPrivateMarkers);
    }
  }
}

/**
 * Fail-Closed residual leakage scanner for outbound `center-shared` KB publish artifacts.
 * Checks body, manifest fields, and optional Center write payload for any remaining private
 * wikilinks, local Windows/POSIX/UNC/percent-encoded paths, unclosed private blocks, secrets,
 * private boundary markers, or forbidden local provenance keys.
 */
export function scanKbPublishResidualLeakage(input: {
  readonly sanitizedMarkdown?: string;
  readonly manifest?: KbDocumentManifestV1;
  readonly rawPayload?: unknown;
  readonly extraPrivateMarkers?: readonly string[];
}): { readonly ok: boolean; readonly hits: readonly KbPublishLeakageHit[] } {
  const hits: KbPublishLeakageHit[] = [];
  const seen = new Set<string>();
  const markers = input.extraPrivateMarkers ?? [];

  const record = (hit: KbPublishLeakageHit): void => {
    const key = `${hit.rule}\0${hit.location}\0${hit.line ?? 0}\0${hit.match}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push(hit);
  };

  if (typeof input.sanitizedMarkdown === "string") {
    const split = splitFrontmatterPreserveBody(input.sanitizedMarkdown);
    if (split.hasFrontmatter) {
      for (const key of extractTopLevelFrontmatterKeys(split.frontmatterLines)) {
        if (FORBIDDEN_CENTER_KEYS.has(key)) {
          record({ rule: "forbidden-center-field", match: key, location: "frontmatter" });
        }
      }
      scanTextForResidualLeakage(split.frontmatterLines.join("\n"), "frontmatter", markers, record);
    }
    scanTextForResidualLeakage(split.body, "body", markers, record);
  }

  if (input.manifest) {
    const manifestStrings = [
      input.manifest.title,
      input.manifest.summary,
      input.manifest.domain,
      ...input.manifest.aliases,
      ...input.manifest.tags,
      ...input.manifest.relations.map((r) => `${r.type}:${r.target}`),
    ];
    for (const text of manifestStrings) {
      scanTextForResidualLeakage(text, "manifest", markers, record);
    }
  }

  if (input.rawPayload !== undefined) {
    scanPayloadObjectForForbiddenKeys(input.rawPayload, record, markers);
  }

  return { ok: hits.length === 0, hits };
}

/**
 * Deterministic Bell-LaPadula one-way sanitization pipeline (`local-private` -> `center-shared`):
 *   Pass 1: Whitelist frontmatter, strip `<!-- private:start/end -->` blocks, rewrite/strip
 *           private `[[wikilink]]`s, redact local Windows/POSIX/UNC/ledger paths in prose.
 *   Pass 2: Fail-Closed residual scan over rendered Markdown + manifest (rejects any remaining
 *           local paths, code-fenced/encoded paths, wikilinks, unclosed private blocks, or secrets).
 */
export function sanitizeKnowledgePublishDraft(input: KbPublishSanitizeInput): KbPublishSanitizeResult {
  const targetRepoId = input.targetRepoId.trim();
  if (!REPO_ID_PATTERN.test(targetRepoId)) {
    return {
      ok: false,
      code: "invalid_field",
      message: `Invalid target repository id "${input.targetRepoId}".`,
      hits: [],
      redactions: [],
    };
  }

  const publishAs: KbPublishTarget = input.publishAs ?? "doc";
  if (!(kbPublishTargets as readonly string[]).includes(publishAs)) {
    return {
      ok: false,
      code: "invalid_field",
      message: `Invalid --as target "${String(input.publishAs)}". Expected "doc" or "proposal".`,
      hits: [],
      redactions: [],
    };
  }

  if (input.docIdOverride !== undefined && !isValidKbDocId(input.docIdOverride)) {
    return {
      ok: false,
      code: "invalid_field",
      message: `Invalid KB docId "${input.docIdOverride}". Expected doc_<id>.`,
      hits: [],
      redactions: [],
    };
  }

  const split = splitFrontmatterPreserveBody(input.rawMarkdown);
  const existingPointers = parsePublishedToPointers(input.rawMarkdown);
  const frontmatter = parseKbMarkdownFrontmatter(input.rawMarkdown);
  const allKeys = extractTopLevelFrontmatterKeys(split.frontmatterLines);
  const strippedFrontmatterKeys = allKeys.filter((key) => !ALLOWED_PUBLIC_FRONTMATTER_KEYS.has(key));

  const bodyResult = sanitizeBodyLines(split.body, input.knownPublishedLinks);
  const redactions: KbPublishRedactionEntry[] = [];
  if (strippedFrontmatterKeys.length > 0) {
    redactions.push({
      kind: "frontmatter-stripped",
      count: strippedFrontmatterKeys.length,
      detail: strippedFrontmatterKeys.join(", "),
    });
  }
  if (bodyResult.removedPrivateBlocks > 0) {
    redactions.push({ kind: "private-block", count: bodyResult.removedPrivateBlocks });
  }
  if (bodyResult.wikilinkRewritten > 0) {
    redactions.push({ kind: "wikilink-rewritten", count: bodyResult.wikilinkRewritten });
  }
  if (bodyResult.wikilinkStripped > 0) {
    redactions.push({ kind: "wikilink-stripped", count: bodyResult.wikilinkStripped });
  }
  if (bodyResult.localPaths > 0) {
    redactions.push({ kind: "local-path", count: bodyResult.localPaths });
  }

  const bodyOutline = parseMarkdownOutline(bodyResult.body);
  const existingForTarget = existingPointers.find((p) => p.repo === targetRepoId);
  const title =
    input.titleOverride?.trim() ||
    frontmatter.title?.trim() ||
    bodyOutline[0]?.heading?.trim() ||
    input.fallbackTitle?.trim() ||
    "Untitled Knowledge Document";

  const domain =
    input.domainOverride?.trim() || frontmatter.domain?.trim() || input.fallbackDomain?.trim() || "general";

  const derivedDocId =
    input.docIdOverride ??
    existingForTarget?.docId ??
    frontmatter.docId ??
    (input.localDocId && isValidKbDocId(input.localDocId) ? input.localDocId : undefined) ??
    `doc_pub_${sha256Text(`${title}:${domain}`).slice(0, 16)}`;

  if (!isValidKbDocId(derivedDocId)) {
    return {
      ok: false,
      code: "invalid_field",
      message: `Derived KB docId "${derivedDocId}" is invalid.`,
      hits: [],
      redactions,
    };
  }

  const safeRelations = filterSharedRelations(frontmatter.relations);
  const droppedRelations = frontmatter.relations.length - safeRelations.length;
  if (droppedRelations > 0) {
    redactions.push({ kind: "private-relation-stripped", count: droppedRelations });
  }

  const rawSummary = frontmatter.summary?.trim() || deriveSummaryFromCleanBody(bodyResult.body);
  const summaryCounts = { wikilinkStripped: 0, wikilinkRewritten: 0, localPaths: 0 };
  const cleanSummary = sanitizeProseLine(rawSummary, input.knownPublishedLinks, summaryCounts);

  const mergedTags = [
    ...new Set([
      ...(input.fallbackTags ?? []),
      ...frontmatter.tags,
      ...(input.extraTags ?? []),
      ...(publishAs === "proposal" ? ["proposal"] : []),
    ]),
  ]
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

  const preliminaryManifest: KbDocumentManifestV1 = {
    title,
    aliases: [...frontmatter.aliases],
    summary: cleanSummary,
    domain,
    tags: mergedTags,
    status: frontmatter.status ?? "active",
    ...(frontmatter.supersededBy === undefined ? {} : { supersededBy: frontmatter.supersededBy }),
    ...(frontmatter.validFrom === undefined ? {} : { validFrom: frontmatter.validFrom }),
    ...(frontmatter.validTo === undefined ? {} : { validTo: frontmatter.validTo }),
    relations: safeRelations,
    outline: [],
  };

  const publicFrontmatter = renderPublicFrontmatter(preliminaryManifest, publishAs);
  const sanitizedMarkdown = bodyResult.body ? `${publicFrontmatter}\n\n${bodyResult.body}\n` : `${publicFrontmatter}\n`;

  const manifest: KbDocumentManifestV1 = {
    ...preliminaryManifest,
    outline: parseMarkdownOutline(sanitizedMarkdown),
  };

  const manifestIssues = validateKbDocumentManifestV1(manifest);
  if (manifestIssues.length > 0) {
    return {
      ok: false,
      code: "invalid_field",
      message: `Sanitized KB manifest is invalid: ${manifestIssues.join("; ")}`,
      hits: [],
      redactions,
    };
  }

  const residualScan = scanKbPublishResidualLeakage({
    sanitizedMarkdown,
    manifest,
    extraPrivateMarkers: input.extraPrivateMarkers,
  });
  if (!residualScan.ok) {
    const summary = residualScan.hits
      .slice(0, 8)
      .map((hit) => `${hit.rule}@${hit.location}${hit.line ? `:${hit.line}` : ""}(${hit.match})`)
      .join(", ");
    return {
      ok: false,
      code: "kb_publish_blocked",
      message: `Publish blocked (fail-closed): residual private leakage detected: ${summary}`,
      hits: residualScan.hits,
      redactions,
    };
  }

  return {
    ok: true,
    docId: derivedDocId,
    publishAs,
    manifest,
    sanitizedMarkdown,
    sha256: sha256Text(sanitizedMarkdown),
    redactions,
    strippedFrontmatterKeys,
    existingPointers,
  };
}
