// harness-test-tier: integration
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { compileKbDocumentUpserted } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const occurredAt = "2026-11-27T02:00:00.000Z";
const actor = { principal: { personId: "person_alice" }, executor: null } as const;

test("PostgreSQL matches SQLite parity across filters, tiered BM25 search, pre-filter ACL, and stale kb_document_version backfill", async () => {
  const fixture = await pgRuntimeFixture();
  const rootDir = join(fixture.root, "workspace"),
    repoId = "pg-kb",
    scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
    storage = {
      backend: "postgres" as const,
      connectionString: fixture.connectionString,
      scope,
    };

  const bundles = [
    compileKbDocumentUpserted({
      eventId: "event-pg-kb-1",
      opId: "op_pg_kb_1",
      workspaceRevision: 1,
      actor,
      source: "local",
      occurredAt,
      docId: "doc_pg_01",
      documentRevision: 1,
      manifest: {
        title: "PG Spec One",
        aliases: ["pg-1", "quorum-synonym"],
        summary: "First shared document.",
        domain: "architecture",
        tags: ["parity", "s1"],
        status: "active",
        relations: [{ type: "references", target: "doc_pg_02" }],
      },
      viewMarkdown: "# PG Spec One\n\n<!-- page:2 -->\n## Section A\n\nBody A general content.\n",
    }),
    compileKbDocumentUpserted({
      eventId: "event-pg-kb-2",
      opId: "op_pg_kb_2",
      workspaceRevision: 2,
      actor,
      source: "local",
      occurredAt,
      docId: "doc_pg_02",
      documentRevision: 1,
      manifest: {
        title: "PG Spec Two (Superseded)",
        aliases: ["quorum-synonym"],
        summary: "Superseded doc.",
        domain: "architecture",
        tags: ["parity"],
        status: "superseded",
        supersededBy: "doc_pg_01",
        relations: [],
      },
      viewMarkdown: "# PG Spec Two\n\nOld quorum-synonym text.\n",
    }),
    compileKbDocumentUpserted({
      eventId: "event-pg-kb-3",
      opId: "op_pg_kb_3",
      workspaceRevision: 3,
      actor,
      source: "local",
      occurredAt,
      docId: "doc_pg_03",
      documentRevision: 1,
      manifest: {
        title: "PG Spec Three",
        aliases: [],
        summary: "Active ops doc.",
        domain: "ops",
        tags: ["parity"],
        status: "active",
        relations: [],
      },
      viewMarkdown: "# PG Spec Three\n\n## Ops Body\n\nGeneric mention of quorum-synonym in body.\n",
    }),
    compileKbDocumentUpserted({
      eventId: "event-pg-kb-4",
      opId: "op_pg_kb_4",
      workspaceRevision: 4,
      actor,
      source: "local",
      occurredAt,
      docId: "doc_pg_04_secret",
      documentRevision: 1,
      manifest: {
        title: "Quorum-Synonym Restricted Policy",
        aliases: ["quorum-synonym"],
        summary: "Admin-only quorum-synonym doc.",
        domain: "security",
        tags: ["parity", "restricted"],
        status: "active",
        allowedReaders: ["person:admin"],
        relations: [],
      },
      viewMarkdown: "# Restricted\n\nSecret quorum-synonym instructions.\n",
    }),
    compileKbDocumentUpserted({
      eventId: "event-pg-kb-5",
      opId: "op_pg_kb_5",
      workspaceRevision: 5,
      actor,
      source: "local",
      occurredAt,
      docId: "doc_pg_05_cjk",
      documentRevision: 1,
      manifest: {
        title: "PG17切换复盘与后续优化路线图",
        aliases: ["PG17切换复盘"],
        summary: "可复用的存储迁移前置",
        domain: "ops",
        tags: ["parity", "cjk"],
        status: "active",
        relations: [],
      },
      viewMarkdown: [
        "# PG17切换复盘与后续优化路线图",
        "",
        "<!-- page:2 -->",
        "## 迁移前置条件",
        "",
        "可复用的存储迁移前置",
        "",
        "独立单字 甲 标号测试",
      ].join("\n"),
    }),
  ];

  const sqliteRoot = join(fixture.root, "sqlite-parity");
  const sqliteStore = makeTaskEventStore({ rootDir: sqliteRoot, repoId });
  const sqliteProj = makeTaskProjection({ rootDir: sqliteRoot, eventStore: sqliteStore });
  const pgStore = makeTaskEventStore({ rootDir, repoId, storage });
  const pgProj = makeTaskProjection({ rootDir, eventStore: pgStore, storage });
  try {
    try {
      for (const bundle of bundles) {
        sqliteStore.append(bundle);
        sqliteProj.apply(bundle.event, bundle.plan);
        pgStore.append(bundle);
      }

      for (const query of [
        { by: "id" as const, docId: "doc_pg_01" },
        { by: "list" as const },
        { by: "list" as const, includeArchived: true },
        { by: "list" as const, domain: "ops" },
        { by: "list" as const, tag: "parity", limit: 1 },
        { by: "list" as const, tag: "parity", limit: 1, cursor: "doc_pg_01" },
        { by: "relation-targets" as const, targetDocIds: ["doc_pg_02"], aclPrincipals: ["person:viewer"] },
      ]) {
        assert.deepEqual(pgProj.readKbDocuments(query), sqliteProj.readKbDocuments(query));
      }

      const searchQueries = [
        { query: "quorum-synonym", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "quorum-synonym", aclPrincipals: ["person:viewer"], limit: 1 },
        { query: "quorum-synonym", aclPrincipals: ["person:admin"], limit: 10 },
        { query: "quorum-synonym", aclPrincipals: ["person:viewer"], includeArchived: true, limit: 10 },
        { query: "quorum-synonym", domain: "ops", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "切换", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "复盘", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "存储迁移", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "PG17 切换", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "甲", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "的", aclPrincipals: ["person:viewer"], limit: 10 },
        { query: "量子纠缠", aclPrincipals: ["person:viewer"], limit: 10 },
      ];
      for (const sq of searchQueries) {
        const pgRes = pgProj.searchKbDocuments(sq);
        const sqliteRes = sqliteProj.searchKbDocuments(sq);
        assert.equal(pgRes.status, "ready");
        assert.equal(sqliteRes.status, "ready");
        if (pgRes.status === "ready" && sqliteRes.status === "ready") {
          assert.deepEqual(
            pgRes.hits.map((h) => ({
              docId: h.bundle.docId,
              matchedFields: h.matchedFields,
              hitHeading: h.hitHeading,
              hitLine: h.hitLine,
              hitPage: h.hitPage,
            })),
            sqliteRes.hits.map((h) => ({
              docId: h.bundle.docId,
              matchedFields: h.matchedFields,
              hitHeading: h.hitHeading,
              hitLine: h.hitLine,
              hitPage: h.hitPage,
            })),
            `SQLite/PG search parity mismatch for query ${JSON.stringify(sq)}`,
          );
        }
      }

      const viewerTop1 = pgProj.searchKbDocuments({
        query: "quorum-synonym",
        aclPrincipals: ["person:viewer"],
        limit: 1,
      });
      assert.equal(viewerTop1.status, "ready");
      if (viewerTop1.status === "ready") {
        assert.deepEqual(
          viewerTop1.hits.map((h) => h.bundle.docId),
          ["doc_pg_01"],
        );
      }

      const pgCjkBody = pgProj.searchKbDocuments({
        query: "存储迁移",
        aclPrincipals: ["person:viewer"],
        limit: 5,
      });
      assert.equal(pgCjkBody.status, "ready");
      if (pgCjkBody.status === "ready") {
        assert.equal(pgCjkBody.hits.length, 1);
        assert.equal(pgCjkBody.hits[0]!.bundle.docId, "doc_pg_05_cjk");
        assert.equal(pgCjkBody.hits[0]!.hitHeading, "迁移前置条件");
        assert.equal(pgCjkBody.hits[0]!.hitLine, 6);
        assert.equal(pgCjkBody.hits[0]!.hitPage, 2);
      }
      for (const neg of ["的", "量子纠缠"]) {
        const pgNeg = pgProj.searchKbDocuments({ query: neg, aclPrincipals: ["person:viewer"], limit: 5 });
        assert.equal(pgNeg.status, "ready");
        if (pgNeg.status === "ready") {
          assert.equal(pgNeg.hits.length, 0, `PG expected 0 hits for "${neg}"`);
        }
      }
    } finally {
      sqliteProj.close();
      await sqliteStore.drain();
      pgProj.close();
      await pgStore.drain();
    }

    const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
    await fixture.adminPool.query(`
      INSERT INTO ha_kb_links(tenant_id, project_id, policy_epoch, source_doc_id, target_doc_id, target_ref, relation_type)
      SELECT 't', 'p', 1, 'fixture-source-' || n, 'fixture-target-' || n, 'kb/fixture-target-' || n, 'references'
      FROM generate_series(1, 1024) AS n
    `);
    await fixture.adminPool.query("ANALYZE ha_kb_links");
    const linkPlan = await fixture.adminPool.query(
      `EXPLAIN ANALYZE SELECT source_doc_id FROM ha_kb_links
       WHERE tenant_id='t' AND project_id='p' AND policy_epoch=1 AND target_doc_id='doc_pg_02'`,
    );
    assert.match(JSON.stringify(linkPlan.rows), /ha_kb_links_target_doc/u);
    await fixture.adminPool.query("DELETE FROM ha_kb_links WHERE source_doc_id LIKE 'fixture-source-%'");
    await fixture.adminPool.query("DELETE FROM ha_projection_values WHERE model = 'kb-document'");
    await fixture.adminPool.query("DELETE FROM ha_kb_search_terms");
    await fixture.adminPool.query("DELETE FROM ha_kb_documents");
    await fixture.adminPool.query("UPDATE ha_projection_meta SET kb_document_version = 2");
    assert.equal((await backend.projection.readKbDocuments({ by: "id", docId: "doc_pg_01" })).status, "pending");
    assert.equal((await backend.projection.searchKbDocuments({ query: "quorum-synonym" })).status, "pending");

    const reopenedStore = makeTaskEventStore({ rootDir, repoId, storage });
    const reopenedProj = makeTaskProjection({ rootDir, eventStore: reopenedStore, storage });
    try {
      const backfilledSearch = reopenedProj.searchKbDocuments({
        query: "quorum-synonym",
        aclPrincipals: ["person:viewer"],
        limit: 10,
      });
      assert.equal(backfilledSearch.status, "ready");
      if (backfilledSearch.status === "ready") {
        assert.deepEqual(
          backfilledSearch.hits.map((h) => h.bundle.docId),
          ["doc_pg_01", "doc_pg_03"],
        );
      }
      const backfilledCjk = reopenedProj.searchKbDocuments({
        query: "PG17 切换",
        aclPrincipals: ["person:viewer"],
        limit: 10,
      });
      assert.equal(backfilledCjk.status, "ready");
      if (backfilledCjk.status === "ready") {
        assert.deepEqual(
          backfilledCjk.hits.map((h) => h.bundle.docId),
          ["doc_pg_05_cjk"],
        );
      }
    } finally {
      reopenedProj.close();
      await reopenedStore.drain();
    }
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
