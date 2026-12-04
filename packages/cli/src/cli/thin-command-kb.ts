import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { nonEmpty, rejected } from "./thin-command-flags.ts";
import { parseProjected } from "./thin-command-projection.ts";
import { isRecord } from "./receipt-render-values.ts";
import type { ProtocolCommand, ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";

export function parseKb(
  route: ProtocolCommand,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const positionalField =
    route.id === "kb-outline" || route.id === "kb-read" || route.id === "kb-put"
      ? "docId"
      : route.id === "kb-search"
        ? "query"
        : route.id === "kb-trace"
          ? "target"
          : route.id === "kb-publish"
            ? "sourceRef"
            : route.id === "kb-import"
              ? "file"
              : null;
  const positionalValue = positionalField !== null ? args[2] : undefined;
  if (positionalField !== null && (!nonEmpty(positionalValue) || positionalValue!.startsWith("--"))) {
    return rejected("missing_field", `Use ${route.usage}.`, json);
  }
  return parseProjected(
    route.id,
    args.slice(positionalField !== null ? 3 : 2),
    rootDir,
    repoId,
    json,
    inputs,
    positionalField !== null ? { [positionalField]: positionalValue } : {},
    {},
    route.method,
  );
}

export function renderKbCatalog(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-catalog/v1" || !Array.isArray(payload.items)) {
    return String(receipt.summary ?? "kb-catalog: applied");
  }
  const items = payload.items.filter(isRecord);
  if (items.length === 0) return "No KB documents.";
  const lines = [
    "DOC_ID\tSCOPE\tSTATUS\tDOMAIN\tTITLE\tSUMMARY",
    ...items.map((item) =>
      [
        String(item.docId ?? ""),
        String(item.scope ?? ""),
        String(item.status ?? ""),
        String(item.domain ?? ""),
        String(item.title ?? ""),
        String(item.summary ?? ""),
      ].join("\t"),
    ),
  ];
  if (typeof payload.nextCursor === "string" && payload.nextCursor.length > 0) {
    lines.push(`more: use --cursor ${payload.nextCursor}`);
  }
  return lines.join("\n");
}

export function renderKbSearch(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-search/v1" || !Array.isArray(payload.hits)) {
    return String(receipt.summary ?? "kb-search: applied");
  }
  const hits = payload.hits.filter(isRecord);
  if (hits.length === 0) return `No KB matches for ${JSON.stringify(String(payload.query ?? ""))}.`;
  const lines = [
    "DOC_ID\tSCOPE\tSTATUS\tHEADING\tLOC\tTITLE\tSUMMARY",
    ...hits.map((hit) => {
      const card = isRecord(hit.card) ? hit.card : {};
      const linePart = typeof hit.hitLine === "number" ? `L${hit.hitLine}` : "-";
      const pagePart = typeof hit.hitPage === "number" ? ` p.${hit.hitPage}` : "";
      return [
        String(card.docId ?? ""),
        String(hit.scope ?? card.scope ?? ""),
        String(card.status ?? ""),
        String(hit.hitHeading ?? "-"),
        `${linePart}${pagePart}`,
        String(card.title ?? ""),
        String(card.summary ?? ""),
      ].join("\t");
    }),
  ];
  return lines.join("\n");
}

export function renderKbOutline(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-outline/v1" || !Array.isArray(payload.outline)) {
    return String(receipt.summary ?? "kb-outline: applied");
  }
  const header = `${String(payload.docId)} [${String(payload.scope)}] (${String(payload.status)}) — ${String(payload.title)} (${String(payload.lineCount)} lines)`;
  const headings = payload.outline.filter(isRecord);
  if (headings.length === 0) return `${header}\n(no headings)`;
  const rows = headings.map((node) => {
    const level = Math.max(1, Number(node.level ?? 1));
    const indent = "  ".repeat(level - 1);
    const page = typeof node.page === "number" ? ` [p.${node.page}]` : "";
    return `${indent}${"#".repeat(level)} ${String(node.heading)} (L${String(node.startLine)}..L${String(node.endLine)})${page}`;
  });
  return [header, ...rows].join("\n");
}

export function renderKbRead(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-read/v1") {
    return String(receipt.summary ?? "kb-read: applied");
  }
  if (payload.mode === "image") {
    const dims =
      typeof payload.width === "number" && typeof payload.height === "number"
        ? ` ${payload.width}x${payload.height}`
        : "";
    const cachedLabel = payload.cached === true ? " cached" : "";
    const readRefLabel =
      isRecord(payload.readRef) && typeof payload.readRef.ref === "string" ? ` ref=${payload.readRef.ref}` : "";
    return `${String(payload.docId)} [${String(payload.scope)}] (image page=${String(payload.page)} ${String(payload.mediaType ?? "image/png")}${dims} ${String(payload.byteLength ?? 0)} bytes renderer=${String(payload.renderer ?? "unknown")}${cachedLabel} sha256=${String(payload.sha256 ?? "").slice(0, 12)}${readRefLabel})`;
  }
  if (typeof payload.content !== "string") {
    return String(receipt.summary ?? "kb-read: applied");
  }
  const sectionLabel = typeof payload.section === "string" ? ` section=${JSON.stringify(payload.section)}` : "";
  const pageLabel = typeof payload.page === "number" ? ` page=${payload.page}` : "";
  const readRefLabel =
    isRecord(payload.readRef) && typeof payload.readRef.ref === "string" ? ` ref=${payload.readRef.ref}` : "";
  const header = `${String(payload.docId)} [${String(payload.scope)}] (${String(payload.mode)}${sectionLabel}${pageLabel} L${String(payload.startLine)}..L${String(payload.endLine)}/${String(payload.totalLines)}${readRefLabel})`;
  const handleNote =
    isRecord(payload.sourceHandle) && typeof payload.sourceHandle.filename === "string"
      ? `\n[readonly source handle: ${payload.sourceHandle.filename} sha256=${String(payload.sourceHandle.sha256 ?? "").slice(0, 12)} bytes=${String(payload.sourceHandle.byteLength ?? 0)}]`
      : "";
  return `${header}\n${payload.content}${handleNote}`;
}

export function renderKbImport(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-import/v1") {
    return String(receipt.summary ?? "kb-import: applied");
  }
  return `kb-import: ${String(payload.docId)} [${String(payload.scope)}] format=${String(payload.format)} adapter=${String(payload.adapterId)} source=${String(payload.sourceFilename)} (${String(payload.sourceByteLength)} bytes, sha256=${String(payload.sourceSha256 ?? "").slice(0, 12)}) view=${String(payload.viewByteLength)} bytes assets=${String(payload.assetCount ?? 0)}`;
}

export function renderKbTrace(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-trace/v1" || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
    return String(receipt.summary ?? "kb-trace: applied");
  }
  const lines = [
    `kb-trace: ${String(payload.target)} (${String(payload.targetKind)}, scope=${String(payload.scope)}, depth=${String(payload.depth)})`,
  ];
  const nodes = payload.nodes.filter(isRecord);
  const edges = payload.edges.filter(isRecord);
  lines.push("NODES:");
  for (const node of nodes) {
    const meta = [
      `hop=${String(node.hop ?? 0)}`,
      String(node.kind ?? ""),
      ...(typeof node.scope === "string" ? [`scope=${node.scope}`] : []),
      ...(typeof node.status === "string" ? [`status=${node.status}`] : []),
    ].join(" ");
    const title = typeof node.title === "string" && node.title.length > 0 ? ` — ${node.title}` : "";
    lines.push(`  ${String(node.id ?? "")} [${meta}]${title}`);
  }
  if (edges.length === 0) {
    lines.push("EDGES: (none)");
  } else {
    lines.push("EDGES:");
    for (const edge of edges) {
      lines.push(
        `  ${String(edge.from ?? "")} --[${String(edge.type ?? "")} hop=${String(edge.hop ?? 1)}]--> ${String(edge.to ?? "")}`,
      );
    }
  }
  return lines.join("\n");
}

export function renderKbPut(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-put/v1" || !isRecord(payload.bundle)) {
    return String(receipt.summary ?? "kb-put: applied");
  }
  const bundle = payload.bundle;
  const manifest = isRecord(bundle.manifest) ? bundle.manifest : {};
  return `kb-put: ${String(bundle.docId)} [${String(payload.scope)}] rev=${String(bundle.revision)} status=${String(manifest.status ?? "active")} title=${JSON.stringify(String(manifest.title ?? ""))}`;
}

export function renderKbMount(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-mount/v1") {
    return String(receipt.summary ?? "kb-mount: applied");
  }
  if (payload.operation === "list" && Array.isArray(payload.mounts)) {
    const mounts = payload.mounts.filter(isRecord);
    if (mounts.length === 0) return "No local KB mounts.";
    return [
      "MOUNT_ID\tMODE\tDOMAIN\tROOT_PATH",
      ...mounts.map((m) =>
        [String(m.mountId ?? ""), String(m.mode ?? ""), String(m.domain ?? ""), String(m.rootPath ?? "")].join("\t"),
      ),
    ].join("\n");
  }
  if (payload.operation === "add" && isRecord(payload.mount)) {
    return `kb-mount: added ${String(payload.mount.mountId)} (${String(payload.mount.mode)}) -> ${String(payload.mount.rootPath)}`;
  }
  if (payload.operation === "remove") {
    return `kb-mount: removed ${String(payload.mountId)} (changed=${String(payload.removed)})`;
  }
  return String(receipt.summary ?? "kb-mount: applied");
}

export function kbCommandRenderers(
  parseEvidence: (receipt: Record<string, unknown>) => Record<string, unknown> | null,
): readonly (readonly [string, (receipt: Record<string, unknown>) => string])[] {
  return [
    ["kb-catalog", (receipt) => renderKbCatalog(receipt, parseEvidence(receipt))],
    ["kb-search", (receipt) => renderKbSearch(receipt, parseEvidence(receipt))],
    ["kb-outline", (receipt) => renderKbOutline(receipt, parseEvidence(receipt))],
    ["kb-read", (receipt) => renderKbRead(receipt, parseEvidence(receipt))],
    ["kb-trace", (receipt) => renderKbTrace(receipt, parseEvidence(receipt))],
    ["kb-put", (receipt) => renderKbPut(receipt, parseEvidence(receipt))],
    ["kb-mount", (receipt) => renderKbMount(receipt, parseEvidence(receipt))],
    ["kb-publish", (receipt) => renderKbPublish(receipt, parseEvidence(receipt))],
    ["kb-import", (receipt) => renderKbImport(receipt, parseEvidence(receipt))],
  ];
}

function renderKbProposalReminder(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (value.status === "triggered") {
    return `proposal-reminder=triggered request=${String(value.requestId ?? "")} to=${String(value.toPersonId ?? "")}`;
  }
  if (value.status === "failed") {
    return `proposal-reminder=failed code=${String(value.code ?? "peer_ask_failed")} to=${String(value.toPersonId ?? "")} reason=${String(value.reason ?? "")}`;
  }
  return `proposal-reminder=skipped reason=${String(value.reason ?? "unknown")}`;
}

function renderKbPublishRedactions(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const summary = value
    .filter(isRecord)
    .map((entry) => `${String(entry.kind)}=${String(entry.count)}`)
    .join(", ");
  return summary ? [`redactions: ${summary}`] : [];
}

function renderKbPublishDiff(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return value.unchanged === true
    ? "diff: unchanged (matches published sha256)"
    : `diff: +${String(value.addedLines ?? 0)} / -${String(value.removedLines ?? 0)}`;
}

export function renderKbPublish(receipt: Record<string, unknown>, payload: Record<string, unknown> | null): string {
  if (!payload || payload.schema !== "kb-publish/v1") {
    return String(receipt.summary ?? "kb-publish: applied");
  }
  const mode = String(payload.mode ?? "publish");
  const changeKind = String(payload.changeKind ?? "updated");
  const docId = String(payload.docId ?? "");
  const targetRepoId = String(payload.targetRepoId ?? "");
  const publishAs = String(payload.publishAs ?? "doc");
  const revision = String(payload.revision ?? 0);
  const sha256 = typeof payload.sha256 === "string" ? payload.sha256.slice(0, 12) : "";
  const lines = [
    `kb-publish [${mode}]: ${docId} -> ${targetRepoId} (${changeKind}, as=${publishAs}, rev=${revision}, sha256=${sha256})`,
  ];
  const reminder = renderKbProposalReminder(payload.proposalReminder);
  if (reminder) lines.push(reminder);
  lines.push(...renderKbPublishRedactions(payload.redactions));
  if (Array.isArray(payload.strippedFrontmatterKeys) && payload.strippedFrontmatterKeys.length > 0) {
    lines.push(`stripped-frontmatter: ${payload.strippedFrontmatterKeys.map(String).join(", ")}`);
  }
  const diff = isRecord(payload.diff) ? payload.diff : null;
  const diffSummary = renderKbPublishDiff(diff);
  if (diffSummary) lines.push(diffSummary);
  if (mode === "dry-run") {
    if (diff && typeof diff.unified === "string" && diff.unified.length > 0) {
      lines.push("", "--- diff ---", diff.unified);
    }
    if (typeof payload.sanitizedMarkdown === "string") {
      lines.push("", "--- sanitized ---", payload.sanitizedMarkdown.trimEnd());
    }
  } else {
    lines.push(
      `center-write=${String(payload.centerWritePerformed === true)} local-pointer-updated=${String(payload.localPointerUpdated === true)}`,
    );
  }
  return lines.join("\n");
}
