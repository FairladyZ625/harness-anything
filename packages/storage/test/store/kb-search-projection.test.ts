// harness-test-tier: contract
import { assertPerformanceBudget } from "../../../../tools/fixtures/performance-budget.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { performance } from "node:perf_hooks";
import {
  KB_DOCUMENT_MODEL_VERSION,
  compileKbDocumentUpserted,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { createLocalKbFtsIndex } from "../../src/projection/local-kb-fts-index.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { withTempStoreAsync } from "./helpers.ts";

const actor = { principal: { personId: "person_alice" }, executor: null } as const;
const occurredAt = "2026-11-29T08:00:00.000Z";

test("SQLite kb_fts tiered BM25: aliases beat body, pre-filter ACL before LIMIT, and superseded shielding", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const store = makeTaskEventStore({ rootDir, repoId: "kb-fts-test" });
    const projection = makeTaskProjection({ rootDir, eventStore: store });
    try {
      const docs = [
        compileKbDocumentUpserted({
          eventId: "ev-kb-1",
          opId: "op-kb-1",
          workspaceRevision: 1,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_body_generic",
          documentRevision: 1,
          manifest: {
            title: "General Architecture Notes",
            aliases: [],
            summary: "Broad engineering notes across subsystems.",
            domain: "architecture",
            tags: ["kb"],
            status: "active",
            relations: [],
          },
          viewMarkdown:
            "# Architecture Notes\n\n## Misc Section\n\nThis paragraph briefly mentions zerochunking in passing.\n",
        }),
        compileKbDocumentUpserted({
          eventId: "ev-kb-2",
          opId: "op-kb-2",
          workspaceRevision: 2,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_alias_exact",
          documentRevision: 1,
          manifest: {
            title: "Constitutional Library Charter",
            aliases: ["zerochunking", "constitutional-rag"],
            summary: "Full-chapter borrowing protocol.",
            domain: "architecture",
            tags: ["kb"],
            status: "active",
            relations: [],
          },
          viewMarkdown: "# Charter\n\n## Chapter Reading\n\nRead complete sections without arbitrary cuts.\n",
        }),
        compileKbDocumentUpserted({
          eventId: "ev-kb-3",
          opId: "op-kb-3",
          workspaceRevision: 3,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_title_exact",
          documentRevision: 1,
          manifest: {
            title: "Zerochunking Storage Specification",
            aliases: [],
            summary: "How document bundles preserve original views.",
            domain: "architecture",
            tags: ["kb"],
            status: "active",
            relations: [],
          },
          viewMarkdown: "# Storage\n\n<!-- page:4 -->\n## Bundle Layout\n\nImmutable source plus view.md.\n",
        }),
        // Top-scoring restricted docs for sensitive keyword "vaultsecret"
        compileKbDocumentUpserted({
          eventId: "ev-kb-4",
          opId: "op-kb-4",
          workspaceRevision: 4,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_secret_1",
          documentRevision: 1,
          manifest: {
            title: "Vaultsecret Rotation Runbook",
            aliases: ["vaultsecret"],
            summary: "Restricted secret handling.",
            domain: "security",
            tags: ["restricted"],
            status: "active",
            allowedReaders: ["person:admin"],
            relations: [],
          },
          viewMarkdown: "# Vaultsecret\n\nOnly admins may see vaultsecret.\n",
        }),
        compileKbDocumentUpserted({
          eventId: "ev-kb-5",
          opId: "op-kb-5",
          workspaceRevision: 5,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_secret_2",
          documentRevision: 1,
          manifest: {
            title: "Vaultsecret Incident Matrix",
            aliases: ["vaultsecret"],
            summary: "Restricted incident steps.",
            domain: "security",
            tags: ["restricted"],
            status: "active",
            allowedReaders: ["person:admin"],
            relations: [],
          },
          viewMarkdown: "# Matrix\n\nVaultsecret escalation.\n",
        }),
        compileKbDocumentUpserted({
          eventId: "ev-kb-6",
          opId: "op-kb-6",
          workspaceRevision: 6,
          actor,
          source: "local",
          occurredAt,
          docId: "doc_public_ref",
          documentRevision: 1,
          manifest: {
            title: "Public Security Overview",
            aliases: [],
            summary: "General security guidelines.",
            domain: "security",
            tags: ["public"],
            status: "active",
            relations: [],
          },
          viewMarkdown: "# Security\n\n## Policy\n\nDo not embed vaultsecret values in logs.\n",
        }),
      ];

      for (const bundle of docs) {
        store.append(bundle);
        projection.apply(bundle.event, bundle.plan);
      }

      // Evidence 1: title(4) > aliases(3) > body(1)
      const aliasSearch = projection.searchKbDocuments({ query: "zerochunking", limit: 10 });
      assert.equal(aliasSearch.status, "ready");
      if (aliasSearch.status === "ready") {
        assert.deepEqual(
          aliasSearch.hits.map((h) => h.bundle.docId),
          ["doc_title_exact", "doc_alias_exact", "doc_body_generic"],
        );
        assert.ok(aliasSearch.hits[1]!.matchedFields.includes("aliases"));
        assert.equal(aliasSearch.hits[2]!.hitHeading, "Misc Section");
        assert.equal(aliasSearch.hits[2]!.hitLine, 5);
      }

      // Evidence 2 (pre-filter ACL before LIMIT):
      // With limit=1, the two restricted docs outscore doc_public_ref.
      // Post-filter after LIMIT 1 would return 0 hits for viewer; true pre-filter returns doc_public_ref!
      const viewerLimited = projection.searchKbDocuments({
        query: "vaultsecret",
        limit: 1,
        aclPrincipals: ["person:viewer"],
      });
      assert.equal(viewerLimited.status, "ready");
      if (viewerLimited.status === "ready") {
        assert.deepEqual(
          viewerLimited.hits.map((h) => h.bundle.docId),
          ["doc_public_ref"],
        );
      }

      // Sensitive keyword restricted ONLY to admin docs returns 0 hits for viewer.
      const viewerOnlyRestricted = projection.searchKbDocuments({
        query: "Rotation Runbook",
        limit: 10,
        aclPrincipals: ["person:viewer"],
      });
      assert.equal(viewerOnlyRestricted.status, "ready");
      if (viewerOnlyRestricted.status === "ready") {
        assert.equal(viewerOnlyRestricted.hits.length, 0);
      }

      // Admin sees restricted docs ranked ahead of doc_public_ref.
      const adminSearch = projection.searchKbDocuments({
        query: "vaultsecret",
        limit: 10,
        aclPrincipals: ["person:admin"],
      });
      assert.equal(adminSearch.status, "ready");
      if (adminSearch.status === "ready") {
        assert.equal(adminSearch.hits.length, 3);
        assert.deepEqual(
          adminSearch.hits
            .slice(0, 2)
            .map((h) => h.bundle.docId)
            .sort(),
          ["doc_secret_1", "doc_secret_2"],
        );
        assert.equal(adminSearch.hits[2]!.bundle.docId, "doc_public_ref");
      }

      // Evidence 3: incremental transition to superseded hides immediately by default, visible with includeArchived.
      const supersede = compileKbDocumentUpserted({
        eventId: "ev-kb-7",
        opId: "op-kb-7",
        workspaceRevision: 7,
        actor,
        source: "local",
        occurredAt,
        docId: "doc_alias_exact",
        documentRevision: 2,
        manifest: {
          title: "Constitutional Library Charter",
          aliases: ["zerochunking", "constitutional-rag"],
          summary: "Full-chapter borrowing protocol.",
          domain: "architecture",
          tags: ["kb"],
          status: "superseded",
          supersededBy: "doc_title_exact",
          relations: [],
        },
        viewMarkdown: "# Charter\n\n## Chapter Reading\n\nRead complete sections without arbitrary cuts.\n",
      });
      store.append(supersede);
      projection.apply(supersede.event, supersede.plan);

      const defaultAfterSupersede = projection.searchKbDocuments({ query: "constitutional-rag", limit: 10 });
      assert.equal(defaultAfterSupersede.status, "ready");
      if (defaultAfterSupersede.status === "ready") {
        assert.equal(defaultAfterSupersede.hits.length, 0);
      }

      const archivedAfterSupersede = projection.searchKbDocuments({
        query: "constitutional-rag",
        includeArchived: true,
        limit: 10,
      });
      assert.equal(archivedAfterSupersede.status, "ready");
      if (archivedAfterSupersede.status === "ready") {
        assert.deepEqual(
          archivedAfterSupersede.hits.map((h) => h.bundle.docId),
          ["doc_alias_exact"],
        );
      }
    } finally {
      projection.close();
      await store.drain();
    }
  });
});

test("SQLite kb_fts 1,000-document scale benchmark achieves p95 < 100ms and incremental updates", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    const store = makeTaskEventStore({ rootDir, repoId: "kb-bench-1000" });
    const projection = makeTaskProjection({ rootDir, eventStore: store });
    try {
      const totalDocs = 1000;
      for (let i = 1; i <= totalDocs; i += 1) {
        const isNeedle = i === 777;
        const bundle = compileKbDocumentUpserted({
          eventId: `ev-bench-${i}`,
          opId: `op-bench-${i}`,
          workspaceRevision: i,
          actor,
          source: "local",
          occurredAt,
          docId: `doc_scale_${String(i).padStart(4, "0")}`,
          documentRevision: 1,
          manifest: {
            title: isNeedle ? "Hyperion Consensus Protocol" : `Engineering Runbook ${i}`,
            aliases: isNeedle ? ["hyperion-quorum"] : [`runbook-${i}`],
            summary: `Operational runbook for subsystem ${i % 25}.`,
            domain: i % 2 === 0 ? "ops" : "architecture",
            tags: [`batch-${i % 10}`],
            status: i % 50 === 0 ? "superseded" : "active",
            relations: [],
          },
          viewMarkdown: [
            `# Document ${i}`,
            "",
            `## Section ${i}`,
            "",
            isNeedle
              ? "Hyperion quorum consensus achieves deterministic finality under partition."
              : `Standard operational procedure ${i} covering telemetry, storage, and retries.`,
          ].join("\n"),
        });
        store.append(bundle);
        projection.apply(bundle.event, bundle.plan);
      }

      const durationsMs: number[] = [];
      for (let run = 0; run < 20; run += 1) {
        const start = performance.now();
        const res = projection.searchKbDocuments({
          query: run % 2 === 0 ? "hyperion-quorum" : "operational telemetry",
          limit: 20,
        });
        const elapsed = performance.now() - start;
        durationsMs.push(elapsed);
        assert.equal(res.status, "ready");
        if (res.status === "ready" && run % 2 === 0) {
          assert.equal(res.hits[0]?.bundle.docId, "doc_scale_0777");
        }
      }
      durationsMs.sort((a, b) => a - b);
      const p50 = durationsMs[Math.floor(durationsMs.length * 0.5)] ?? durationsMs[0]!;
      const p95 = durationsMs[Math.floor(durationsMs.length * 0.95) - 1] ?? durationsMs.at(-1)!;
      t.diagnostic(
        `kb_fts 1000-doc search latency: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${durationsMs.at(-1)!.toFixed(2)}ms`,
      );
      assertPerformanceBudget(p95, 100, `Expected 1,000-doc kb search p95 < 100ms, got ${p95.toFixed(2)}ms`);
    } finally {
      projection.close();
      await store.drain();
    }
  });
});

test("LocalKbFtsIndex syncs incrementally without rebuilding unchanged documents", () => {
  const index = createLocalKbFtsIndex();
  try {
    const views = new Map<string, string>();
    let readViewCalls = 0;
    const makeBundle = (id: string, title: string, rev: number, view: string) => {
      views.set(id, view);
      return {
        schema: "kb-document-bundle/v1" as const,
        docId: id,
        scope: "local" as const,
        revision: rev,
        manifest: {
          title,
          aliases: [],
          summary: `Summary for ${id}`,
          domain: "notes",
          tags: ["local"],
          status: "active" as const,
          relations: id === "doc_inc_1" ? [{ type: "references" as const, target: "doc_inc_0" }] : [],
          outline: [{ heading: title, level: 1 as const, startLine: 1, endLine: 3, slug: "h1" }],
        },
        source: { filename: "source.md", mediaType: "text/markdown", sha256: "a".repeat(64), byteLength: view.length },
        view: {
          filename: "view.md",
          mediaType: "text/markdown",
          sha256: (rev === 1 ? "b" : "c").repeat(64),
          byteLength: view.length,
          lineCount: 3,
        },
        assets: [],
        updatedAt: occurredAt,
      };
    };

    const bundles = Array.from({ length: 10 }, (_, idx) =>
      makeBundle(`doc_inc_${idx}`, `Local Note ${idx}`, 1, `# Local Note ${idx}\n\nBody ${idx}\n`),
    );
    const readView = (docId: string) => {
      readViewCalls += 1;
      return views.get(docId) ?? null;
    };

    const first = index.sync(bundles, readView);
    assert.deepEqual(first, { added: 10, updated: 0, deleted: 0, unchanged: 0 });
    assert.equal(readViewCalls, 10);

    // Modify only 1 doc and remove 1 doc -> 8 unchanged, 0 redundant readView calls for unchanged docs!
    const nextBundles = [
      makeBundle("doc_inc_0", "Local Note 0 Updated", 2, "# Local Note 0 Updated\n\nIncremental token.\n"),
      ...bundles.slice(1, 9),
    ];
    const second = index.sync(nextBundles, readView);
    assert.deepEqual(second, { added: 0, updated: 1, deleted: 1, unchanged: 8 });
    assert.equal(readViewCalls, 11);

    const hits = index.search({ query: "Incremental token", limit: 5 });
    assert.deepEqual(
      hits.map((h) => h.bundle.docId),
      ["doc_inc_0"],
    );
    assert.deepEqual(
      index.readRelatedBundles({ targetDocIds: ["doc_inc_0"] }).map(({ docId }) => docId),
      ["doc_inc_1"],
    );
  } finally {
    index.close();
  }
});

test("SQLite shared kb_fts and LocalKbFtsIndex support CJK bigrams, mixed CJK/Latin, abstention, and view_text localization", async () => {
  const zhView = [
    "# PG17切换复盘与后续优化路线图",
    "",
    "<!-- page:2 -->",
    "## 迁移前置条件",
    "",
    "可复用的存储迁移前置",
    "",
    "独立单字 甲 标号测试",
  ].join("\n");

  await withTempStoreAsync(async (rootDir) => {
    const store = makeTaskEventStore({ rootDir, repoId: "kb-cjk-test" });
    const projection = makeTaskProjection({ rootDir, eventStore: store });
    const localIndex = createLocalKbFtsIndex();
    try {
      const bundle = compileKbDocumentUpserted({
        eventId: "ev-cjk-1",
        opId: "op-cjk-1",
        workspaceRevision: 1,
        actor,
        source: "local",
        occurredAt,
        docId: "doc_cjk_postmortem",
        documentRevision: 1,
        manifest: {
          title: "PG17切换复盘与后续优化路线图",
          aliases: ["PG17切换复盘"],
          summary: "可复用的存储迁移前置",
          domain: "ops",
          tags: ["pg17"],
          status: "active",
          relations: [],
        },
        viewMarkdown: zhView,
      });
      store.append(bundle);
      projection.apply(bundle.event, bundle.plan);
      localIndex.sync(
        [
          {
            ...bundle.event.payload,
            schema: "kb-document-bundle/v1",
            scope: "local",
            revision: 1,
            updatedAt: occurredAt,
          },
        ],
        () => zhView,
      );

      for (const q of ["切换", "复盘", "PG17 切换"]) {
        const sharedRes = projection.searchKbDocuments({ query: q, limit: 5 });
        const localHits = localIndex.search({ query: q, limit: 5 });
        assert.equal(sharedRes.status, "ready");
        if (sharedRes.status === "ready") {
          assert.equal(sharedRes.hits.length, 1, `shared kb_fts should match "${q}"`);
          assert.equal(sharedRes.hits[0]!.bundle.docId, "doc_cjk_postmortem");
          assert.equal(sharedRes.hits[0]!.hitLine, 1);
          assert.equal(sharedRes.hits[0]!.hitHeading, "PG17切换复盘与后续优化路线图");
          assert.equal(localHits.length, 1, `local FTS should match "${q}"`);
          assert.equal(localHits[0]!.bundle.docId, "doc_cjk_postmortem");
          assert.equal(localHits[0]!.hitLine, 1);
          assert.equal(localHits[0]!.hitHeading, "PG17切换复盘与后续优化路线图");
        }
      }

      // Page-2 body hit preserves exact raw line number (6) and page anchor (2), unpolluted by bigram expansion.
      const bodyShared = projection.searchKbDocuments({ query: "存储迁移", limit: 5 });
      const bodyLocal = localIndex.search({ query: "存储迁移", limit: 5 });
      assert.equal(bodyShared.status, "ready");
      if (bodyShared.status === "ready") {
        assert.equal(bodyShared.hits.length, 1);
        assert.equal(bodyShared.hits[0]!.hitHeading, "迁移前置条件");
        assert.equal(bodyShared.hits[0]!.hitLine, 6);
        assert.equal(bodyShared.hits[0]!.hitPage, 2);
      }
      assert.equal(bodyLocal.length, 1);
      assert.equal(bodyLocal[0]!.hitHeading, "迁移前置条件");
      assert.equal(bodyLocal[0]!.hitLine, 6);
      assert.equal(bodyLocal[0]!.hitPage, 2);

      // Isolated 1-char CJK hits; common 1-char inside L>=2 string and unrecorded Chinese abstain cleanly.
      const singleHitShared = projection.searchKbDocuments({ query: "甲", limit: 5 });
      const singleHitLocal = localIndex.search({ query: "甲", limit: 5 });
      assert.equal(singleHitShared.status, "ready");
      if (singleHitShared.status === "ready") assert.equal(singleHitShared.hits.length, 1);
      assert.equal(singleHitLocal.length, 1);

      for (const neg of ["的", "与", "量子纠缠"]) {
        const negShared = projection.searchKbDocuments({ query: neg, limit: 5 });
        const negLocal = localIndex.search({ query: neg, limit: 5 });
        assert.equal(negShared.status, "ready");
        if (negShared.status === "ready") assert.equal(negShared.hits.length, 0, `expected abstention for "${neg}"`);
        assert.equal(negLocal.length, 0, `expected local abstention for "${neg}"`);
      }
    } finally {
      localIndex.close();
      projection.close();
    }

    // Legacy v2 schema missing `view_text` column must auto-detect and rebuild on reopen.
    const db = new DatabaseSync(projection.path);
    try {
      db.exec(`
        DROP TABLE IF EXISTS kb_fts;
        DROP TABLE IF EXISTS kb_document;
        CREATE TABLE kb_document (
          doc_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          domain TEXT NOT NULL,
          revision INTEGER NOT NULL,
          workspace_revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          readers_json TEXT NOT NULL DEFAULT '[]',
          record_json TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE kb_fts USING fts5(doc_id UNINDEXED, title, aliases, summary, body, tokenize='unicode61 remove_diacritics 2');
        UPDATE kb_document_cursor SET model_version = ${KB_DOCUMENT_MODEL_VERSION - 1};
      `);
    } finally {
      db.close();
    }

    const reopened = makeTaskProjection({ rootDir, eventStore: store });
    try {
      const rebuilt = reopened.searchKbDocuments({ query: "存储迁移", limit: 5 });
      assert.equal(rebuilt.status, "ready");
      if (rebuilt.status === "ready") {
        assert.equal(rebuilt.hits.length, 1);
        assert.equal(rebuilt.hits[0]!.bundle.docId, "doc_cjk_postmortem");
        assert.equal(rebuilt.hits[0]!.hitLine, 6);
        assert.equal(rebuilt.hits[0]!.hitPage, 2);
      }
    } finally {
      reopened.close();
      await store.drain();
    }
  });
});
