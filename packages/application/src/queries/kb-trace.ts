import {
  KB_CATALOG_MAX_LIMIT,
  KB_DOC_ID_PATTERN,
  kbQueryScopes,
  type KbDocumentBundleV1,
  type KbQueryScope,
  type KbScope,
  type LocalKbStorePort,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  KB_TRACE_DEFAULT_DEPTH,
  KB_TRACE_MAX_DEPTH,
  KB_TRACE_SCHEMA,
  isKbDocumentAllowedForPrincipals,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { TaskProjectionQueries } from "@harness-anything/kernel";
import {
  normalizeTraceTargetPath,
  traceFileCausalHistory,
  type FileTraceReadResult,
  type GitHistoryPort,
  type TraceProjection,
} from "./file-trace-read.ts";
import { KbQueryError } from "./kb-read.ts";

export interface KbTracePorts {
  readonly projection?: Pick<
    TaskProjectionQueries,
    | "readCut"
    | "readKbDocuments"
    | "readTaskIndex"
    | "readTaskRelationsByTargets"
    | "readDecisions"
    | "listDecisions"
    | "searchFacts"
    | "readFact"
  >;
  readonly localStore?: Pick<LocalKbStorePort, "listBundles" | "getBundle" | "readRelatedBundles">;
  readonly gitHistory?: GitHistoryPort | null;
}

export interface KbTraceQueryInput {
  readonly target: string;
  readonly scope?: KbQueryScope;
  readonly depth?: number;
  readonly aclPrincipals?: readonly string[];
}

export type KbTraceNodeKind = "kb_document" | "decision" | "task" | "fact" | "file_path";

export interface KbTraceNode {
  readonly id: string;
  readonly kind: KbTraceNodeKind;
  readonly hop: number;
  readonly scope?: KbScope;
  readonly docId?: string;
  readonly revision?: number;
  readonly status?: string;
  readonly domain?: string;
  readonly title?: string;
}

export interface KbTraceEdge {
  readonly from: string;
  readonly to: string;
  readonly type: string;
  readonly direction: "outgoing" | "incoming";
  readonly hop: number;
  readonly label?: string;
}

export interface KbTraceResult {
  readonly schema: typeof KB_TRACE_SCHEMA;
  readonly target: string;
  readonly targetKind: "kb_document" | "file_path";
  readonly scope: KbQueryScope;
  readonly depth: number;
  readonly root: KbTraceNode;
  readonly nodes: readonly KbTraceNode[];
  readonly edges: readonly KbTraceEdge[];
  readonly codeLineage: FileTraceReadResult | null;
  readonly watermark: number;
  readonly sourceRevision: number;
}

function resolveTraceScope(raw: unknown): KbQueryScope {
  if (raw === undefined) return "all";
  if (typeof raw === "string" && (kbQueryScopes as readonly string[]).includes(raw)) {
    return raw as KbQueryScope;
  }
  throw new KbQueryError("invalid_field", `KB scope must be one of: ${kbQueryScopes.join(", ")}.`);
}

function resolveTraceDepth(raw: unknown): number {
  if (raw === undefined || raw === null) return KB_TRACE_DEFAULT_DEPTH;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > KB_TRACE_MAX_DEPTH) {
    throw new KbQueryError("invalid_field", `KB trace --depth must be an integer between 1 and ${KB_TRACE_MAX_DEPTH}.`);
  }
  return parsed;
}

function loadRelatedBundles(
  ports: KbTracePorts,
  scope: KbQueryScope,
  targetDocIds: readonly string[],
  targetRefs: readonly string[],
  aclPrincipals?: readonly string[],
): { readonly bundles: readonly KbDocumentBundleV1[]; readonly watermark: number; readonly sourceRevision: number } {
  const localBundles =
      scope === "local" || scope === "all"
        ? (ports.localStore?.readRelatedBundles({ targetDocIds, targetRefs, aclPrincipals }) ?? [])
        : [],
    sharedBundles: KbDocumentBundleV1[] = [];
  let watermark = 0;
  let sourceRevision = 0;
  if (scope === "shared" || scope === "all") {
    if (!ports.projection) throw new KbQueryError("repo_unavailable", "Shared KB projection is unavailable.");
    let cursor: string | undefined;
    for (;;) {
      const page = ports.projection.readKbDocuments({
        by: "relation-targets",
        targetDocIds,
        targetRefs,
        ...(aclPrincipals === undefined ? {} : { aclPrincipals }),
        limit: KB_CATALOG_MAX_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (page.status !== "ready")
        throw new KbQueryError(
          "projection_pending",
          `Shared KB projection is catching up (${page.watermark}/${page.sourceRevision}).`,
        );
      watermark = page.watermark;
      sourceRevision = page.sourceRevision;
      sharedBundles.push(...page.records);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
  } else if (ports.projection) {
    const cut = ports.projection.readCut();
    watermark = cut.watermark;
    sourceRevision = cut.sourceRevision;
  }
  const byId = new Map<string, KbDocumentBundleV1>();
  for (const bundle of localBundles)
    if (isKbDocumentAllowedForPrincipals(bundle.manifest.allowedReaders, aclPrincipals)) byId.set(bundle.docId, bundle);
  for (const bundle of sharedBundles)
    if (isKbDocumentAllowedForPrincipals(bundle.manifest.allowedReaders, aclPrincipals)) byId.set(bundle.docId, bundle);
  return { bundles: [...byId.values()], watermark, sourceRevision };
}

function normalizeKbRelationTarget(rawTarget: string): {
  readonly nodeId: string;
  readonly kind: KbTraceNodeKind;
  readonly kbDocId?: string;
  readonly decisionId?: string;
  readonly taskId?: string;
  readonly factId?: string;
  readonly filePath?: string;
} {
  const trimmed = rawTarget.trim();
  if (KB_DOC_ID_PATTERN.test(trimmed)) {
    return { nodeId: `kb/${trimmed}`, kind: "kb_document", kbDocId: trimmed };
  }
  if (trimmed.startsWith("kb/") && KB_DOC_ID_PATTERN.test(trimmed.slice(3))) {
    const docId = trimmed.slice(3);
    return { nodeId: `kb/${docId}`, kind: "kb_document", kbDocId: docId };
  }
  const decMatch = /^decision\/([^/\s]+)(?:\/.*)?$/u.exec(trimmed);
  if (decMatch) {
    return { nodeId: `decision/${decMatch[1]!}`, kind: "decision", decisionId: decMatch[1]! };
  }
  if (/^dec_[A-Za-z0-9_-]+$/u.test(trimmed)) {
    return { nodeId: `decision/${trimmed}`, kind: "decision", decisionId: trimmed };
  }
  const taskMatch = /^task\/(task_[0-9a-f]{26})$/iu.exec(trimmed);
  if (taskMatch) {
    return { nodeId: `task/${taskMatch[1]!}`, kind: "task", taskId: taskMatch[1]! };
  }
  if (/^task_[0-9a-f]{26}$/iu.test(trimmed)) {
    return { nodeId: `task/${trimmed}`, kind: "task", taskId: trimmed };
  }
  const factMatch = /^fact\/(F-[0-9A-HJKMNP-TV-Z]{8})$/iu.exec(trimmed);
  if (factMatch) {
    return { nodeId: `fact/${factMatch[1]!}`, kind: "fact", factId: factMatch[1]! };
  }
  if (/^F-[0-9A-HJKMNP-TV-Z]{8}$/iu.test(trimmed)) {
    return { nodeId: `fact/${trimmed}`, kind: "fact", factId: trimmed };
  }
  const normalizedPath = normalizeTraceTargetPath(trimmed);
  if (normalizedPath.ok) {
    return { nodeId: `file:${normalizedPath.path}`, kind: "file_path", filePath: normalizedPath.path };
  }
  return { nodeId: trimmed, kind: "file_path" };
}

function bundleToTraceNode(bundle: KbDocumentBundleV1, hop: number): KbTraceNode {
  return {
    id: `kb/${bundle.docId}`,
    kind: "kb_document",
    hop,
    scope: bundle.scope,
    docId: bundle.docId,
    revision: bundle.revision,
    status: bundle.manifest.status,
    domain: bundle.manifest.domain,
    title: bundle.manifest.title,
  };
}

function resolveExternalTargetNode(
  ports: KbTracePorts,
  parsed: ReturnType<typeof normalizeKbRelationTarget>,
  hop: number,
): KbTraceNode {
  if (parsed.kind === "decision" && parsed.decisionId && ports.projection) {
    const read = ports.projection.readDecisions([parsed.decisionId], false);
    const row = read.decisions[0];
    if (row) {
      return {
        id: parsed.nodeId,
        kind: "decision",
        hop,
        status: row.state,
        title: row.title,
      };
    }
  }
  if (parsed.kind === "task" && parsed.taskId && ports.projection) {
    const read = ports.projection.readTaskIndex({ taskIds: [parsed.taskId] });
    const row = read.rows[0];
    if (row) {
      return {
        id: parsed.nodeId,
        kind: "task",
        hop,
        status: row.status,
        title: row.title,
      };
    }
  }
  if (parsed.kind === "fact" && parsed.factId && ports.projection) {
    const read = ports.projection.readFact(parsed.factId);
    if (read.fact) {
      return {
        id: parsed.nodeId,
        kind: "fact",
        hop,
        status: read.fact.archived ? "archived" : "active",
        title: read.fact.statement,
      };
    }
  }
  return {
    id: parsed.nodeId,
    kind: parsed.kind,
    hop,
    ...(parsed.filePath ? { title: parsed.filePath } : {}),
  };
}

function expandKbDocumentHops(input: {
  readonly ports: KbTracePorts;
  readonly scope: KbQueryScope;
  readonly aclPrincipals?: readonly string[];
  readonly seedDocIds: readonly { readonly docId: string; readonly hop: number }[];
  readonly maxDepth: number;
  readonly bundleById: Map<string, KbDocumentBundleV1>;
  readonly nodes: Map<string, KbTraceNode>;
  readonly edges: KbTraceEdge[];
  readonly seenEdges: Set<string>;
}): string | null {
  const { ports, scope, aclPrincipals, maxDepth, bundleById, nodes, edges, seenEdges } = input;

  const pushEdge = (edge: KbTraceEdge) => {
    const key = `${edge.from}\0${edge.to}\0${edge.type}\0${edge.direction}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push(edge);
  };

  let firstLinkedFilePath: string | null = null;
  const queue: Array<{ readonly docId: string; readonly hop: number }> = [...input.seedDocIds];
  const expanded = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.hop >= maxDepth || expanded.has(current.docId)) continue;
    expanded.add(current.docId);
    const bundle = bundleById.get(current.docId);
    if (!bundle) continue;
    const related = loadRelatedBundles(ports, scope, [bundle.docId], [], aclPrincipals);
    for (const neighbor of related.bundles) bundleById.set(neighbor.docId, neighbor);
    const outgoingDocIds = bundle.manifest.relations
      .map((relation) => normalizeKbRelationTarget(relation.target).kbDocId)
      .filter((docId): docId is string => docId !== undefined);
    if (bundle.manifest.supersededBy) outgoingDocIds.push(bundle.manifest.supersededBy);
    for (const docId of outgoingDocIds) {
      if (bundleById.has(docId)) continue;
      if (scope === "local" || scope === "all") {
        const local = ports.localStore?.getBundle(docId);
        if (local && isKbDocumentAllowedForPrincipals(local.manifest.allowedReaders, aclPrincipals))
          bundleById.set(docId, local);
      }
      const sharedRead =
        scope === "shared" || scope === "all"
          ? ports.projection?.readKbDocuments({ by: "id", docId, aclPrincipals })
          : undefined;
      if (sharedRead?.status === "pending")
        throw new KbQueryError(
          "projection_pending",
          `Shared KB projection is catching up (${sharedRead.watermark}/${sharedRead.sourceRevision}).`,
        );
      const neighbor = sharedRead?.status === "ready" ? sharedRead.records[0] : undefined;
      if (neighbor && isKbDocumentAllowedForPrincipals(neighbor.manifest.allowedReaders, aclPrincipals))
        bundleById.set(docId, neighbor);
    }
    const fromId = `kb/${bundle.docId}`;
    const nextHop = current.hop + 1;

    // Outgoing explicit directed relations
    for (const rel of bundle.manifest.relations) {
      const parsed = normalizeKbRelationTarget(rel.target);
      if (parsed.kbDocId) {
        const targetBundle = bundleById.get(parsed.kbDocId);
        if (!targetBundle) continue; // Respect ACL/scope: never expose inaccessible KB targets.
        if (!nodes.has(parsed.nodeId)) {
          nodes.set(parsed.nodeId, bundleToTraceNode(targetBundle, nextHop));
        }
        pushEdge({
          from: fromId,
          to: parsed.nodeId,
          type: rel.type,
          direction: "outgoing",
          hop: nextHop,
          ...(rel.label ? { label: rel.label } : {}),
        });
        if (nextHop < maxDepth && !expanded.has(targetBundle.docId)) {
          queue.push({ docId: targetBundle.docId, hop: nextHop });
        }
      } else {
        if (parsed.filePath && firstLinkedFilePath === null) {
          firstLinkedFilePath = parsed.filePath;
        }
        if (!nodes.has(parsed.nodeId)) {
          nodes.set(parsed.nodeId, resolveExternalTargetNode(ports, parsed, nextHop));
        }
        pushEdge({
          from: fromId,
          to: parsed.nodeId,
          type: rel.type,
          direction: "outgoing",
          hop: nextHop,
          ...(rel.label ? { label: rel.label } : {}),
        });
      }
    }

    // Explicit `supersededBy` manifest link
    if (bundle.manifest.supersededBy) {
      const successor = bundleById.get(bundle.manifest.supersededBy);
      if (successor) {
        const successorId = `kb/${successor.docId}`;
        if (!nodes.has(successorId)) {
          nodes.set(successorId, bundleToTraceNode(successor, nextHop));
        }
        pushEdge({
          from: successorId,
          to: fromId,
          type: "supersedes",
          direction: "incoming",
          hop: nextHop,
        });
        if (nextHop < maxDepth && !expanded.has(successor.docId)) {
          queue.push({ docId: successor.docId, hop: nextHop });
        }
      }
    }

    // Incoming explicit edges from other accessible KB documents
    for (const incoming of related.bundles.flatMap((source) => [
      ...source.manifest.relations
        .filter((relation) => normalizeKbRelationTarget(relation.target).kbDocId === bundle.docId)
        .map((relation) => ({ from: source, type: relation.type, label: relation.label })),
      ...(source.manifest.supersededBy === bundle.docId
        ? [{ from: source, type: "superseded_by", label: undefined }]
        : []),
    ])) {
      const sourceId = `kb/${incoming.from.docId}`;
      if (!nodes.has(sourceId)) {
        nodes.set(sourceId, bundleToTraceNode(incoming.from, nextHop));
      }
      pushEdge({
        from: sourceId,
        to: fromId,
        type: incoming.type,
        direction: "incoming",
        hop: nextHop,
        ...(incoming.label ? { label: incoming.label } : {}),
      });
      if (nextHop < maxDepth && !expanded.has(incoming.from.docId)) {
        queue.push({ docId: incoming.from.docId, hop: nextHop });
      }
    }
  }

  return firstLinkedFilePath;
}

/**
 * 1–2 hop explicit directed-edge and code-lineage tracer (`ha kb trace <doc-id | file-path>`).
 * Reuses `traceFileCausalHistory` from `file-trace-read.ts` and enforces pre-filter ACL on all KB nodes.
 */
export function traceKbGraph(ports: KbTracePorts, input: KbTraceQueryInput): KbTraceResult {
  const rawTarget = typeof input.target === "string" ? input.target.trim() : "";
  if (!rawTarget) {
    throw new KbQueryError("invalid_field", "KB trace target (<doc-id | file-path>) is required.");
  }
  const scope = resolveTraceScope(input.scope);
  const depth = resolveTraceDepth(input.depth);

  const target = normalizeKbRelationTarget(rawTarget),
    targetDocIds = target.kbDocId ? [target.kbDocId] : [],
    targetRefs = [rawTarget, ...(target.filePath ? [target.filePath] : [])],
    { bundles, watermark, sourceRevision } = loadRelatedBundles(
      ports,
      scope,
      targetDocIds,
      targetRefs,
      input.aclPrincipals,
    );
  const bundleById = new Map<string, KbDocumentBundleV1>();
  for (const bundle of bundles) bundleById.set(bundle.docId, bundle);
  if (target.kbDocId && !bundleById.has(target.kbDocId)) {
    const local = scope === "local" || scope === "all" ? ports.localStore?.getBundle(target.kbDocId) : null,
      sharedRead =
        scope === "shared" || scope === "all"
          ? ports.projection?.readKbDocuments({
              by: "id",
              docId: target.kbDocId,
              aclPrincipals: input.aclPrincipals,
            })
          : undefined,
      shared = sharedRead?.status === "ready" ? sharedRead.records[0] : undefined,
      rootBundle = shared ?? local;
    if (sharedRead?.status === "pending")
      throw new KbQueryError(
        "projection_pending",
        `Shared KB projection is catching up (${sharedRead.watermark}/${sharedRead.sourceRevision}).`,
      );
    if (rootBundle && isKbDocumentAllowedForPrincipals(rootBundle.manifest.allowedReaders, input.aclPrincipals))
      bundleById.set(rootBundle.docId, rootBundle);
  }

  const nodes = new Map<string, KbTraceNode>();
  const edges: KbTraceEdge[] = [];
  const seenEdges = new Set<string>();

  if (KB_DOC_ID_PATTERN.test(rawTarget)) {
    const rootBundle = bundleById.get(rawTarget);
    if (!rootBundle) {
      throw new KbQueryError("entity_not_found", `KB document ${rawTarget} was not found in scope "${scope}".`);
    }
    const root = bundleToTraceNode(rootBundle, 0);
    nodes.set(root.id, root);

    const linkedFilePath = expandKbDocumentHops({
      ports,
      scope,
      ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
      seedDocIds: [{ docId: rootBundle.docId, hop: 0 }],
      maxDepth: depth,
      bundleById,
      nodes,
      edges,
      seenEdges,
    });

    let codeLineage: FileTraceReadResult | null = null;
    if (linkedFilePath !== null && ports.projection) {
      const traced = traceFileCausalHistory({
        projection: ports.projection as TraceProjection,
        path: linkedFilePath,
        gitHistory: ports.gitHistory ?? null,
      });
      if (traced.ok) codeLineage = traced;
    }

    return {
      schema: KB_TRACE_SCHEMA,
      target: rawTarget,
      targetKind: "kb_document",
      scope,
      depth,
      root,
      nodes: [...nodes.values()],
      edges,
      codeLineage,
      watermark,
      sourceRevision,
    };
  }

  const normalized = normalizeTraceTargetPath(rawTarget);
  if (!normalized.ok) {
    throw new KbQueryError("invalid_field", normalized.message);
  }
  if (!ports.projection) {
    throw new KbQueryError("repo_unavailable", "Projection is unavailable for code-lineage KB trace.");
  }
  const traced = traceFileCausalHistory({
    projection: ports.projection as TraceProjection,
    path: normalized.path,
    gitHistory: ports.gitHistory ?? null,
  });
  if (!traced.ok) {
    throw new KbQueryError(traced.code, traced.message);
  }

  const root: KbTraceNode = {
    id: `file:${normalized.path}`,
    kind: "file_path",
    hop: 0,
    title: normalized.path,
  };
  nodes.set(root.id, root);

  const decisionIds = new Set(traced.decisions.map((d) => d.decisionId));
  const taskIds = new Set(
    traced.touchHistory.map((t) => t.taskId).filter((id): id is string => typeof id === "string" && id.length > 0),
  );

  const expandedTargetRefs = new Set<string>();
  const pathSegments = normalized.path.split("/");
  for (let i = 1; i < pathSegments.length; i += 1) {
    expandedTargetRefs.add(pathSegments.slice(0, i).join("/"));
  }
  for (const decisionId of decisionIds) {
    expandedTargetRefs.add(decisionId);
    expandedTargetRefs.add(`decision/${decisionId}`);
  }
  for (const taskId of taskIds) {
    expandedTargetRefs.add(taskId);
    expandedTargetRefs.add(`task/${taskId}`);
  }
  if (expandedTargetRefs.size > 0) {
    const indirect = loadRelatedBundles(ports, scope, [], [...expandedTargetRefs], input.aclPrincipals);
    for (const bundle of indirect.bundles) {
      bundleById.set(bundle.docId, bundle);
    }
  }

  for (const decision of traced.decisions) {
    const decisionNodeId = `decision/${decision.decisionId}`;
    nodes.set(decisionNodeId, {
      id: decisionNodeId,
      kind: "decision",
      hop: 1,
      status: decision.state,
      title: decision.title,
    });
    const edgeKey = `${decisionNodeId}\0${root.id}\0governs\0incoming`;
    if (!seenEdges.has(edgeKey)) {
      seenEdges.add(edgeKey);
      edges.push({
        from: decisionNodeId,
        to: root.id,
        type: "governs",
        direction: "incoming",
        hop: 1,
      });
    }
  }

  const linkedDocSeeds: Array<{ readonly docId: string; readonly hop: number }> = [];
  for (const bundle of bundleById.values()) {
    for (const rel of bundle.manifest.relations) {
      const parsed = normalizeKbRelationTarget(rel.target);
      const matchesPath =
        parsed.filePath !== undefined &&
        (normalized.path === parsed.filePath ||
          normalized.path.startsWith(`${parsed.filePath}/`) ||
          parsed.filePath.startsWith(`${normalized.path}/`));
      const matchesDecision = parsed.decisionId !== undefined && decisionIds.has(parsed.decisionId);
      const matchesTask = parsed.taskId !== undefined && taskIds.has(parsed.taskId);
      if (!matchesPath && !matchesDecision && !matchesTask) continue;

      const kbNodeId = `kb/${bundle.docId}`;
      const hop = matchesPath ? 1 : Math.min(depth, 2);
      if (!nodes.has(kbNodeId)) {
        nodes.set(kbNodeId, bundleToTraceNode(bundle, hop));
      }
      const targetNodeId = matchesPath
        ? root.id
        : matchesDecision
          ? `decision/${parsed.decisionId!}`
          : `task/${parsed.taskId!}`;
      if (matchesTask && !nodes.has(targetNodeId)) {
        const touch = traced.touchHistory.find((t) => t.taskId === parsed.taskId);
        nodes.set(targetNodeId, {
          id: targetNodeId,
          kind: "task",
          hop: 1,
          ...(touch?.taskStatus ? { status: touch.taskStatus } : {}),
          ...(touch?.taskTitle ? { title: touch.taskTitle } : {}),
        });
      }
      const edgeKey = `${kbNodeId}\0${targetNodeId}\0${rel.type}\0incoming`;
      if (!seenEdges.has(edgeKey)) {
        seenEdges.add(edgeKey);
        edges.push({
          from: kbNodeId,
          to: targetNodeId,
          type: rel.type,
          direction: "incoming",
          hop,
          ...(rel.label ? { label: rel.label } : {}),
        });
      }
      if (hop < depth) {
        linkedDocSeeds.push({ docId: bundle.docId, hop });
      }
    }
  }

  if (linkedDocSeeds.length > 0 && depth > 1) {
    expandKbDocumentHops({
      ports,
      scope,
      ...(input.aclPrincipals === undefined ? {} : { aclPrincipals: input.aclPrincipals }),
      seedDocIds: linkedDocSeeds,
      maxDepth: depth,
      bundleById,
      nodes,
      edges,
      seenEdges,
    });
  }

  return {
    schema: KB_TRACE_SCHEMA,
    target: normalized.path,
    targetKind: "file_path",
    scope,
    depth,
    root,
    nodes: [...nodes.values()],
    edges,
    codeLineage: traced,
    watermark: traced.projectionCut.watermark,
    sourceRevision: traced.projectionCut.sourceRevision,
  };
}
