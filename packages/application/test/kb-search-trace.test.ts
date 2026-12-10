// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  KB_DOCUMENT_BUNDLE_SCHEMA,
  parseMarkdownOutline,
  type KbDocumentBundleV1,
  type LocalKbStorePort,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  DISABLED_SEMANTIC_RECALL_PROVIDER,
  type OptionalSemanticRecallProvider,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { searchKbDocuments } from "../src/queries/kb-search.ts";
import { traceKbGraph } from "../src/queries/kb-trace.ts";
import type { KbSearchPorts } from "../src/queries/kb-search.ts";
import type { KbTracePorts } from "../src/queries/kb-trace.ts";

function makeBundle(input: {
  readonly docId: string;
  readonly scope: "local" | "shared";
  readonly title: string;
  readonly aliases?: readonly string[];
  readonly summary?: string;
  readonly domain?: string;
  readonly tags?: readonly string[];
  readonly status?: "active" | "superseded" | "rejected";
  readonly supersededBy?: string | null;
  readonly allowedReaders?: readonly string[];
  readonly relations?: KbDocumentBundleV1["manifest"]["relations"];
  readonly viewMarkdown: string;
}): { readonly bundle: KbDocumentBundleV1; readonly view: string } {
  const outline = parseMarkdownOutline(input.viewMarkdown);
  const sha = "a".repeat(64);
  return {
    view: input.viewMarkdown,
    bundle: {
      schema: KB_DOCUMENT_BUNDLE_SCHEMA,
      docId: input.docId,
      scope: input.scope,
      revision: 1,
      manifest: {
        title: input.title,
        aliases: input.aliases ?? [],
        summary: input.summary ?? "",
        domain: input.domain ?? "architecture",
        tags: input.tags ?? [],
        status: input.status ?? "active",
        ...(input.supersededBy === undefined ? {} : { supersededBy: input.supersededBy }),
        ...(input.allowedReaders === undefined ? {} : { allowedReaders: input.allowedReaders }),
        relations: input.relations ?? [],
        outline,
      },
      source: { filename: "source.md", mediaType: "text/markdown", sha256: sha, byteLength: input.viewMarkdown.length },
      view: {
        filename: "view.md",
        mediaType: "text/markdown",
        sha256: sha,
        byteLength: input.viewMarkdown.length,
        lineCount: input.viewMarkdown.split("\n").length,
      },
      assets: [],
      updatedAt: "2026-11-29T08:00:00.000Z",
    },
  };
}

function makeMockLocalStore(
  items: readonly { readonly bundle: KbDocumentBundleV1; readonly view: string }[],
): Pick<LocalKbStorePort, "listBundles" | "getBundle" | "readView" | "readRelatedBundles"> {
  const byId = new Map(items.map((item) => [item.bundle.docId, item]));
  return {
    listBundles: () => items.map((i) => i.bundle),
    getBundle: (docId) => byId.get(docId)?.bundle ?? null,
    readRelatedBundles: ({ targetDocIds = [], targetRefs = [], aclPrincipals }) =>
      items
        .map(({ bundle }) => bundle)
        .filter(
          (bundle) =>
            bundle.manifest.relations.some(
              (relation) =>
                targetDocIds.includes(relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target) ||
                targetRefs.includes(relation.target),
            ) || (bundle.manifest.supersededBy ? targetDocIds.includes(bundle.manifest.supersededBy) : false),
        )
        .filter(
          (bundle) =>
            !aclPrincipals ||
            !bundle.manifest.allowedReaders?.length ||
            bundle.manifest.allowedReaders.some((reader) => aclPrincipals.includes(reader)),
        ),
    readView: (docId) => byId.get(docId)?.view ?? null,
  };
}

test("searchKbDocuments merges local & shared scopes, keeps OptionalSemanticRecallProvider disabled by default, and fail-closes semantic candidates on ACL", () => {
  const localItem = makeBundle({
    docId: "doc_local_1",
    scope: "local",
    title: "Local Constitutional Notes",
    aliases: ["local-lexicon"],
    summary: "Private engineering notes.",
    viewMarkdown: "# Local Notes\n\n## Lexicon\n\nDetails on local-lexicon.\n",
  });
  const localRestricted = makeBundle({
    docId: "doc_local_secret",
    scope: "local",
    title: "Restricted Private Note",
    allowedReaders: ["person:owner"],
    viewMarkdown: "# Secret\n\nRestricted content.\n",
  });
  const localArchived = makeBundle({
    docId: "doc_local_old",
    scope: "local",
    title: "Old Private Note",
    status: "superseded",
    viewMarkdown: "# Old\n\nDeprecated content.\n",
  });
  const sharedItem = makeBundle({
    docId: "doc_shared_1",
    scope: "shared",
    title: "Shared Lexicon Reference",
    summary: "Shared guidelines.",
    viewMarkdown: "# Shared\n\n## Guide\n\nShared mention of local-lexicon.\n",
  });

  const sharedRecords = [
    { ...sharedItem.bundle, scope: "shared" as const, workspaceRevision: 1, createdAt: sharedItem.bundle.updatedAt },
  ];
  const basePorts: KbSearchPorts = {
    localStore: makeMockLocalStore([localItem, localRestricted, localArchived]),
    projection: {
      readCut: () => ({ status: "ready", watermark: 1, sourceRevision: 1 }),
      readKbDocuments: (query) => {
        if (query.by === "id") {
          const hit = sharedRecords.find((r) => r.docId === query.docId);
          return { status: "ready", watermark: 1, sourceRevision: 1, records: hit ? [hit] : [], nextCursor: null };
        }
        return { status: "ready", watermark: 1, sourceRevision: 1, records: sharedRecords, nextCursor: null };
      },
      searchKbDocuments: () => ({
        status: "ready",
        watermark: 1,
        sourceRevision: 1,
        hits: [
          {
            bundle: sharedRecords[0]!,
            score: 1.5,
            matchedFields: ["body"],
            hitHeading: "Guide",
            hitLine: 5,
            hitPage: null,
          },
        ],
      }),
    },
  };

  // Default: semanticProvider is null (DISABLED_SEMANTIC_RECALL_PROVIDER) -> zero external calls
  assert.equal(DISABLED_SEMANTIC_RECALL_PROVIDER, null);
  const defaultRes = searchKbDocuments(basePorts, { query: "local-lexicon", scope: "all", limit: 10 });
  assert.equal(defaultRes.semanticRecallUsed, false);
  assert.equal(defaultRes.hits.length, 2);
  assert.deepEqual(
    new Set(defaultRes.hits.map((h) => `${h.scope}:${h.card.docId}`)),
    new Set(["local:doc_local_1", "shared:doc_shared_1"]),
  );

  // Disabled provider must NEVER be invoked.
  let disabledCalled = 0;
  const disabledProvider: OptionalSemanticRecallProvider = {
    id: "disabled-mock",
    enabled: false,
    recall: () => {
      disabledCalled += 1;
      return [];
    },
  };
  const disabledRes = searchKbDocuments(
    { ...basePorts, semanticProvider: disabledProvider },
    { query: "local-lexicon", scope: "all" },
  );
  assert.equal(disabledCalled, 0);
  assert.equal(disabledRes.semanticRecallUsed, false);

  // Enabled provider attempting to inject restricted or superseded docs is fail-closed filtered!
  const enabledProvider: OptionalSemanticRecallProvider = {
    id: "mock-semantic",
    enabled: true,
    recall: () => [
      { scope: "local", docId: "doc_local_secret", score: 9.9 },
      { scope: "local", docId: "doc_local_old", score: 8.8 },
      { scope: "shared", docId: "doc_shared_1", score: 0.5 },
    ],
  };
  const enabledRes = searchKbDocuments(
    { ...basePorts, semanticProvider: enabledProvider },
    { query: "local-lexicon", scope: "all", aclPrincipals: ["person:viewer"] },
  );
  assert.equal(enabledRes.semanticRecallUsed, true);
  assert.ok(!enabledRes.hits.some((h) => h.card.docId === "doc_local_secret"));
  assert.ok(!enabledRes.hits.some((h) => h.card.docId === "doc_local_old"));
});

test("traceKbGraph traverses 1-2 hops along explicit directed edges, respects ACL, and integrates file-trace-read code lineage", () => {
  const docV1 = makeBundle({
    docId: "doc_v1",
    scope: "shared",
    title: "Architecture v1",
    status: "superseded",
    supersededBy: "doc_v2",
    relations: [{ type: "related_decision", target: "decision/dec_KB_CHARTER" }],
    viewMarkdown: "# v1\n",
  });
  const docV2 = makeBundle({
    docId: "doc_v2",
    scope: "shared",
    title: "Architecture v2",
    relations: [
      { type: "supersedes", target: "doc_v1" },
      { type: "supports", target: "doc_guide" },
      { type: "contradicts", target: "doc_secret_rival" },
      { type: "related_work", target: "task/task_11111111111111111111111111" },
    ],
    viewMarkdown: "# v2\n",
  });
  const docGuide = makeBundle({
    docId: "doc_guide",
    scope: "shared",
    title: "Storage Guide",
    relations: [{ type: "references", target: "packages/kernel/src/domain/kb-document-event.ts" }],
    viewMarkdown: "# Guide\n",
  });
  const docSecretRival = makeBundle({
    docId: "doc_secret_rival",
    scope: "shared",
    title: "Secret Proposal",
    allowedReaders: ["person:admin"],
    viewMarkdown: "# Secret\n",
  });

  const allShared = [docV1, docV2, docGuide, docSecretRival].map((item, idx) => ({
    ...item.bundle,
    scope: "shared" as const,
    workspaceRevision: idx + 1,
    createdAt: item.bundle.updatedAt,
  }));

  const projection: NonNullable<KbTracePorts["projection"]> = {
    readCut: () => ({ status: "ready", watermark: 4, sourceRevision: 4 }),
    readKbDocuments: (query) => {
      const acl = query.aclPrincipals;
      const visible = allShared.filter(
        (rec) =>
          !rec.manifest.allowedReaders ||
          rec.manifest.allowedReaders.length === 0 ||
          acl === undefined ||
          rec.manifest.allowedReaders.some((r) => acl.includes(r)),
      );
      if (query.by === "id") {
        const hit = visible.find((r) => r.docId === query.docId);
        return { status: "ready", watermark: 4, sourceRevision: 4, records: hit ? [hit] : [], nextCursor: null };
      }
      const records =
        query.by === "relation-targets"
          ? visible.filter(
              (record) =>
                record.manifest.relations.some(
                  (relation) =>
                    (query.targetDocIds ?? []).includes(
                      relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target,
                    ) || (query.targetRefs ?? []).includes(relation.target),
                ) ||
                (record.manifest.supersededBy
                  ? (query.targetDocIds ?? []).includes(record.manifest.supersededBy)
                  : false),
            )
          : visible;
      return { status: "ready", watermark: 4, sourceRevision: 4, records, nextCursor: null };
    },
    readTaskIndex: () => ({
      status: "ready",
      watermark: 4,
      sourceRevision: 4,
      rows: [
        {
          taskId: "task_11111111111111111111111111",
          title: "KB S2 Implementation",
          status: "active",
          packagePath: "tasks/task_11111111111111111111111111",
          submissionCommitShas: [],
        } as never,
      ],
    }),
    readTaskRelationsByTargets: () => ({ status: "ready", watermark: 4, sourceRevision: 4, rows: [] }),
    readDecisions: (ids) => ({
      status: "ready",
      watermark: 4,
      sourceRevision: 4,
      decisions: ids.includes("dec_KB_CHARTER")
        ? [
            {
              decisionId: "dec_KB_CHARTER",
              title: "Constitutional Library Charter",
              state: "in_effect",
              question: "How to build KB?",
              appliesTo: { modules: ["packages/kernel/src/domain"], productLines: [] },
              chosen: [{ id: "CH1", text: "Tiered BM25" }],
              rejected: [],
            } as never,
          ]
        : [],
    }),
    listDecisions: () => ({
      status: "ready",
      watermark: 4,
      sourceRevision: 4,
      decisions: [
        {
          decisionId: "dec_KB_CHARTER",
          title: "Constitutional Library Charter",
          state: "in_effect",
          question: "How to build KB?",
          appliesTo: { modules: ["packages/kernel/src/domain"], productLines: [] },
          chosen: [{ id: "CH1", text: "Tiered BM25" }],
          rejected: [],
        } as never,
      ],
    }),
    searchFacts: () => ({ status: "ready", watermark: 4, sourceRevision: 4, facts: [] }),
    readFact: () => ({ status: "ready", watermark: 4, sourceRevision: 4, fact: null }),
  };

  // 2-hop trace from doc_v2 as viewer:
  // hop 1: doc_v1 (supersedes), doc_guide (supports), task_111... (related_work); doc_secret_rival HIDDEN by ACL!
  // hop 2: decision/dec_KB_CHARTER (from doc_v1), file:packages/kernel/src/domain/kb-document-event.ts (from doc_guide)!
  const docTrace = traceKbGraph(
    { projection, gitHistory: null },
    { target: "doc_v2", scope: "shared", depth: 2, aclPrincipals: ["person:viewer"] },
  );
  assert.equal(docTrace.targetKind, "kb_document");
  assert.equal(docTrace.depth, 2);
  const nodeIds = new Set(docTrace.nodes.map((n) => n.id));
  assert.ok(nodeIds.has("kb/doc_v2"));
  assert.ok(nodeIds.has("kb/doc_v1"));
  assert.ok(nodeIds.has("kb/doc_guide"));
  assert.ok(nodeIds.has("task/task_11111111111111111111111111"));
  assert.ok(nodeIds.has("decision/dec_KB_CHARTER"));
  assert.ok(nodeIds.has("file:packages/kernel/src/domain/kb-document-event.ts"));
  assert.ok(!nodeIds.has("kb/doc_secret_rival"), "ACL-restricted KB document must not appear in trace");
  assert.ok(docTrace.codeLineage !== null);
  assert.equal(docTrace.codeLineage?.path, "packages/kernel/src/domain/kb-document-event.ts");

  // File-path trace via file-trace-read.ts links file -> decision/dec_KB_CHARTER + kb/doc_guide (hop 1) -> kb/doc_v2 (hop 2)
  const fileTrace = traceKbGraph(
    { projection, gitHistory: null },
    {
      target: "packages/kernel/src/domain/kb-document-event.ts",
      scope: "shared",
      depth: 2,
      aclPrincipals: ["person:viewer"],
    },
  );
  assert.equal(fileTrace.targetKind, "file_path");
  assert.equal(fileTrace.codeLineage?.path, "packages/kernel/src/domain/kb-document-event.ts");
  const fileNodeIds = new Set(fileTrace.nodes.map((n) => n.id));
  assert.ok(fileNodeIds.has("decision/dec_KB_CHARTER"));
  assert.ok(fileNodeIds.has("kb/doc_guide"));
  assert.ok(fileNodeIds.has("kb/doc_v2"));
  assert.ok(!fileNodeIds.has("kb/doc_secret_rival"));
});

test("traceKbGraph reads only indexed local KB links", () => {
  const root = makeBundle({
      docId: "doc_local_trace_root",
      scope: "local",
      title: "Local trace root",
      viewMarkdown: "# Root\n",
    }),
    child = makeBundle({
      docId: "doc_local_trace_child",
      scope: "local",
      title: "Local trace child",
      relations: [{ type: "references", target: "doc_local_trace_root" }],
      viewMarkdown: "# Child\n",
    });
  let listBundlesCalls = 0;
  const localStore = {
    listBundles: () => {
      listBundlesCalls += 1;
      throw new Error("KB trace must not enumerate local bundles");
    },
    getBundle: (docId: string) => [root.bundle, child.bundle].find((bundle) => bundle.docId === docId) ?? null,
    readRelatedBundles: ({ targetDocIds = [] }: { readonly targetDocIds?: readonly string[] }) =>
      targetDocIds.includes(root.bundle.docId) ? [child.bundle] : [],
  };
  const result = traceKbGraph({ localStore }, { target: root.bundle.docId, scope: "local", depth: 2 });
  assert.ok(result.nodes.some(({ id }) => id === `kb/${child.bundle.docId}`));
  assert.equal(listBundlesCalls, 0);
});

test("traceKbGraph file-path trace discovers KB docs linked via governing decision, touching task, and ancestor directory", () => {
  const docDir = makeBundle({
      docId: "doc_auth_dir",
      scope: "shared",
      title: "Auth Module Guide",
      relations: [{ type: "references", target: "src/auth" }],
      viewMarkdown: "# Auth Module\n",
    }),
    docDec = makeBundle({
      docId: "doc_auth_dec",
      scope: "shared",
      title: "Auth Policy Rationale",
      relations: [{ type: "related_decision", target: "decision/dec_AUTH_POLICY" }],
      viewMarkdown: "# Auth Policy\n",
    }),
    docTask = makeBundle({
      docId: "doc_auth_task",
      scope: "shared",
      title: "Login Implementation Notes",
      relations: [{ type: "related_work", target: "task/task_22222222222222222222222222" }],
      viewMarkdown: "# Login Task\n",
    }),
    docUnrelated = makeBundle({
      docId: "doc_unrelated",
      scope: "shared",
      title: "Billing Guide",
      relations: [{ type: "references", target: "src/billing/invoice.ts" }],
      viewMarkdown: "# Billing\n",
    });

  const allShared = [docDir, docDec, docTask, docUnrelated].map((item, idx) => ({
    ...item.bundle,
    scope: "shared" as const,
    workspaceRevision: idx + 1,
    createdAt: item.bundle.updatedAt,
  }));

  const projection: NonNullable<KbTracePorts["projection"]> = {
    readCut: () => ({ status: "ready", watermark: 4, sourceRevision: 4 }),
    readKbDocuments: (query) => {
      if (query.by === "relation-targets") {
        const targetDocIds = query.targetDocIds ?? [];
        const targetRefs = query.targetRefs ?? [];
        const records = allShared.filter(
          (record) =>
            record.manifest.relations.some(
              (relation) =>
                targetDocIds.includes(relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target) ||
                targetRefs.includes(relation.target),
            ) || (record.manifest.supersededBy ? targetDocIds.includes(record.manifest.supersededBy) : false),
        );
        return { status: "ready", watermark: 4, sourceRevision: 4, records, nextCursor: null };
      }
      if (query.by === "id") {
        const hit = allShared.find((r) => r.docId === query.docId);
        return { status: "ready", watermark: 4, sourceRevision: 4, records: hit ? [hit] : [], nextCursor: null };
      }
      throw new Error(`Unexpected full scan query: ${query.by}`);
    },
    readTaskIndex: () => ({
      status: "ready",
      watermark: 4,
      sourceRevision: 4,
      rows: [
        {
          taskId: "task_22222222222222222222222222",
          title: "Implement Auth Login",
          status: "done",
          packagePath: "tasks/task_22222222222222222222222222",
          submissionCommitShas: ["a".repeat(40)],
        } as never,
      ],
    }),
    readTaskRelationsByTargets: () => ({ status: "ready", watermark: 4, sourceRevision: 4, rows: [] }),
    readDecisions: () => ({ status: "ready", watermark: 4, sourceRevision: 4, decisions: [] }),
    listDecisions: () => ({
      status: "ready",
      watermark: 4,
      sourceRevision: 4,
      decisions: [
        {
          decisionId: "dec_AUTH_POLICY",
          title: "Auth Token Policy",
          state: "in_effect",
          question: "How should login issue tokens?",
          appliesTo: { modules: ["src/auth"], productLines: [] },
          chosen: [{ id: "CH1", text: "Short-lived JWT" }],
          rejected: [],
        } as never,
      ],
    }),
    searchFacts: () => ({ status: "ready", watermark: 4, sourceRevision: 4, facts: [] }),
    readFact: () => ({ status: "ready", watermark: 4, sourceRevision: 4, fact: null }),
  };

  const gitHistory = {
    readPathHistory: () => ({
      availability: "available" as const,
      stdout: `\x1e${"a".repeat(40)}\x1f\x1ffeat(auth): login flow task_22222222222222222222222222\nsrc/auth/login.ts\n`,
    }),
  };

  const traced = traceKbGraph({ projection, gitHistory }, { target: "src/auth/login.ts", scope: "shared", depth: 2 });
  assert.equal(traced.targetKind, "file_path");
  const nodeIds = new Set(traced.nodes.map((node) => node.id));
  assert.ok(nodeIds.has("file:src/auth/login.ts"));
  assert.ok(nodeIds.has("kb/doc_auth_dir"), "must discover KB doc linked to ancestor directory");
  assert.ok(nodeIds.has("kb/doc_auth_dec"), "must discover KB doc linked to governing decision");
  assert.ok(nodeIds.has("kb/doc_auth_task"), "must discover KB doc linked to touching task");
  assert.ok(nodeIds.has("decision/dec_AUTH_POLICY"));
  assert.ok(nodeIds.has("task/task_22222222222222222222222222"));
  assert.ok(!nodeIds.has("kb/doc_unrelated"));
});
