// harness-test-tier: integration
import test, { after, describe } from "node:test";
import { join } from "node:path";
import { assertInboxBackendParity, assertInboxReopenedReads } from "../inbox-parity.assertions.ts";
import assert from "node:assert/strict";
import { compileKbDocumentUpserted } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import type { PeerRequestEventV1, PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { canonicalEventWritePlan } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { getPgProjectionValue, pgRuntimeSessionReadStatement } from "../../src/pg/pg-projection-values.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { assertRuntimeProviderBytes } from "../runtime-provider-bytes.assertions.ts";
import { withTempStoreAsync } from "../store/helpers.ts";
import { assertRuntimeIndexReplacement } from "./pg-runtime-index-replacement.fixture.ts";
import { ensurePgProjectionSchema } from "../../src/pg/index.ts";
import { explainNodes } from "./pg-explain.fixture.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-inbox", () => {
  test("(e) real PostgreSQL answers every Inbox read exactly like SQLite, before and after reopening", async () => {
    const fixture = await pgRuntimeFixture(),
      rootDir = join(fixture.root, "workspace"),
      repoId = "pg-inbox",
      storage = {
        backend: "postgres" as const,
        connectionString: fixture.connectionString,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-fixture"], policyEpoch: 1 },
      };
    try {
      const expected = await assertInboxBackendParity({ rootDir, repoId, storage });
      await assertInboxReopenedReads({ rootDir, repoId, storage, expected });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-kb-document", () => {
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
});

describe("pg-peer-request", () => {
  const start = "2026-11-22T11:00:00.000Z";
  const expiry = "2026-11-22T11:05:00.000Z";

  function peerEvents(): readonly PeerRequestEventV1[] {
    return [
      {
        schema: "peer-request-event/v1",
        eventId: "event-pg-peer-1",
        workspaceRevision: 1,
        opId: "op_pg_peer_1",
        type: "peer_request_opened",
        actor: { principal: { personId: "person_alice" }, executor: null },
        source: "remote_direct",
        occurredAt: start,
        payload: {
          requestRevision: 1,
          request: {
            requestId: "peer_pg_1",
            from: { personId: "person_alice", nodeId: "node-a" },
            to: { personId: "person_bob", workId: "work_alpha", lane: "ops" },
            kind: "handoff",
            summary: "Handoff work_alpha to Bob",
            structuredBody: { claim: "WIP pushed.", requestedAction: "Continue verification." },
            attachments: [],
            continuationPacket: {
              anchorRef: "task/task_alpha",
              wipCommitSha: "1234567890abcdef",
              verifiedReceipts: ["colab_run_1"],
              inFlightDispatches: [],
              blockingGate: null,
              nextAction: "Run preflight.",
            },
          },
        },
      },
      {
        schema: "peer-request-event/v1",
        eventId: "event-pg-peer-2",
        workspaceRevision: 2,
        opId: "op_pg_peer_2",
        type: "peer_request_claimed",
        actor: { principal: { personId: "person_bob" }, executor: null },
        source: "remote_direct",
        occurredAt: start,
        payload: { requestId: "peer_pg_1", requestRevision: 2, expiresAt: expiry },
      },
      {
        schema: "peer-request-event/v1",
        eventId: "event-pg-peer-3",
        workspaceRevision: 3,
        opId: "op_pg_peer_3",
        type: "peer_request_done",
        actor: { principal: { personId: "person_bob" }, executor: null },
        source: "remote_direct",
        occurredAt: start,
        payload: { requestId: "peer_pg_1", requestRevision: 3, claimId: "event-pg-peer-2" },
      },
    ];
  }

  test("PostgreSQL matches SQLite parity, enforces dual-principal readers, and backfills stale versions", async () => {
    const fixture = await pgRuntimeFixture();
    const rootDir = join(fixture.root, "workspace"),
      repoId = "pg-peer",
      scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
      storage = {
        backend: "postgres" as const,
        connectionString: fixture.connectionString,
        scope,
      },
      events = peerEvents();

    const sqliteRoot = join(fixture.root, "sqlite-parity");
    const sqliteStore = makeTaskEventStore({ rootDir: sqliteRoot, repoId });
    const sqliteProj = makeTaskProjection({ rootDir: sqliteRoot, eventStore: sqliteStore });
    const pgStore = makeTaskEventStore({ rootDir, repoId, storage });
    const pgProj = makeTaskProjection({ rootDir, eventStore: pgStore, storage });
    try {
      try {
        for (const event of events) {
          const reqId =
            event.type === "peer_request_opened" ? event.payload.request.requestId : event.payload.requestId;
          const plan = canonicalEventWritePlan(event, "peer-request", reqId);
          sqliteStore.append({ event, plan, blobs: [] });
          sqliteProj.apply(event, plan);
          pgStore.append({ event, plan, blobs: [] });
        }

        for (const query of [
          { by: "id" as const, requestId: "peer_pg_1" },
          { by: "list" as const, recipientPersonId: "person_bob", state: "DONE" as const },
          { by: "list" as const, senderPersonId: "person_alice", kind: "handoff" as const },
        ]) {
          assert.deepEqual(pgProj.readPeerRequests(query), sqliteProj.readPeerRequests(query));
        }
      } finally {
        sqliteProj.close();
        await sqliteStore.drain();
        pgProj.close();
        await pgStore.drain();
      }

      const readersRow = (
        await fixture.adminPool.query<{ readonly readers: string[] }>(
          `SELECT readers FROM ha_projection_values
           WHERE tenant_id='t' AND project_id='p' AND policy_epoch=1
             AND model='peer-request' AND owner_id='peer' AND entity_id='peer_pg_1'`,
        )
      ).rows[0];
      assert.ok(readersRow?.readers.includes("person_alice"), "sender principal is in readers");
      assert.ok(readersRow?.readers.includes("person_bob"), "recipient principal is in readers");
      assert.ok(!readersRow?.readers.includes("person_carol"), "unrelated principal is excluded");

      for (const personId of ["person_alice", "person_bob"]) {
        const value = await withPostgresTransaction(
          fixture.pool,
          (client) =>
            getPgProjectionValue<{ readonly request: PeerRequestV1 }>(
              client,
              { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [personId] },
              "peer-request",
              "peer_pg_1",
              "peer",
            ),
          { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [personId] },
        );
        assert.equal(value?.request.requestId, "peer_pg_1");
      }
      const denied = await withPostgresTransaction(
        fixture.pool,
        (client) =>
          getPgProjectionValue<{ readonly request: PeerRequestV1 }>(
            client,
            { tenantId: "t", projectId: "p", policyEpoch: 1, readers: ["person_carol"] },
            "peer-request",
            "peer_pg_1",
            "peer",
          ),
        { tenantId: "t", projectId: "p", policyEpoch: 1, readers: ["person_carol"] },
      );
      assert.equal(denied, null, "unrelated principal cannot read peer request");

      const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
      await fixture.adminPool.query(
        "DELETE FROM ha_projection_values WHERE model IN ('peer-request', 'peer-request-list')",
      );
      await fixture.adminPool.query("UPDATE ha_projection_meta SET peer_request_version=0");
      assert.equal((await backend.projection.readPeerRequests({ by: "id", requestId: "peer_pg_1" })).status, "pending");

      const reopenedStore = makeTaskEventStore({ rootDir, repoId, storage });
      const reopenedProj = makeTaskProjection({ rootDir, eventStore: reopenedStore, storage });
      try {
        const backfilled = reopenedProj.readPeerRequests({ by: "id", requestId: "peer_pg_1" });
        assert.equal(backfilled.status, "ready");
        if (backfilled.status === "ready") {
          assert.equal(backfilled.requests.length, 1);
          assert.equal(backfilled.requests[0]!.state, "DONE");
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
});

describe("pg-runtime-provider-bytes", () => {
  test("sqlite preserves accepted opaque provider bytes", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const store = makeTaskEventStore({ repoId: "provider-bytes", rootDir, storage: { backend: "sqlite" } });
      try {
        assertRuntimeProviderBytes(store);
      } finally {
        await store.drain();
      }
    });
  });

  test("isolated PG candidate: retiring only the expression index repairs the same accepted bytes", async () => {
    const fixture = await pgRuntimeFixture();
    try {
      await assertRuntimeIndexReplacement(fixture.pool, fixture.adminPool, {
        tenantId: "candidate",
        projectId: "candidate",
        policyEpoch: 1,
      });
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });

  test("PG preserves accepted opaque provider bytes", async () => {
    const fixture = await pgRuntimeFixture(),
      storage = {
        backend: "postgres" as const,
        connectionString: fixture.connectionString,
        scope: { tenantId: "provider", projectId: "provider", policyEpoch: 1 },
      },
      store = makeTaskEventStore({ repoId: "provider-bytes", rootDir: join(fixture.root, "workspace"), storage });
    try {
      assertRuntimeProviderBytes(store);
    } finally {
      await store.drain();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-runtime-session-scale", () => {
  test("PG unsettled runtime read touches only unsettled rows, not the settled history", async () => {
    const fixture = await pgRuntimeFixture(),
      client = await fixture.adminPool.connect();
    try {
      await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
      // A settled history far larger than the two sessions recovery still needs.
      await client.query(
        `INSERT INTO ha_projection_values
          (tenant_id,project_id,policy_epoch,readers,model,entity_id,owner_id,workspace_revision,value)
         SELECT 'tenant','project',0,'{}','runtime-session','runtime-settled-'||g,'',g,
           json_build_object('runtimeSessionId','runtime-settled-'||g,'outcome','succeeded')::text
         FROM generate_series(1,5000) g`,
      );
      await client.query(
        `INSERT INTO ha_projection_values
          (tenant_id,project_id,policy_epoch,readers,model,entity_id,owner_id,workspace_revision,value)
         VALUES
          ('tenant','project',0,'{}','runtime-session','runtime-open-a','',5001,'{"runtimeSessionId":"runtime-open-a","outcome":null}'),
          ('tenant','project',0,'{}','runtime-session','runtime-open-b','',5002,'{"runtimeSessionId":"runtime-open-b","outcome":null}')`,
      );
      await client.query("ANALYZE ha_projection_values");

      const statement = pgRuntimeSessionReadStatement(
          { tenantId: "tenant", projectId: "project", policyEpoch: 0, readers: [] },
          "repo",
          { unsettledOnly: true },
        ),
        explained = await client.query<{ "QUERY PLAN": { Plan: Record<string, unknown> }[] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`,
          [...statement.values],
        ),
        plan = explained.rows[0]!["QUERY PLAN"][0]!.Plan,
        planText = JSON.stringify(plan);
      for (const node of explainNodes(plan).filter((row) => row["Relation Name"] === "ha_projection_values"))
        assert.ok(
          (Number(node["Actual Rows"]) + Number(node["Rows Removed by Filter"] ?? 0)) * Number(node["Actual Loops"]) <=
            2,
          `unsettled read examined settled history: ${JSON.stringify(node)}`,
        );
      assert.equal(plan["Actual Rows"], 2, `the read touched history rows: ${planText}`);
    } finally {
      client.release();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("pg-runtime-unsettled-rls", () => {
  test("ha_runtime_unsettled keeps forced RLS and the scope policy under a non-owner role", async () => {
    const fixture = await pgRuntimeFixture();
    try {
      const relation = (
        await fixture.adminPool.query(
          "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='ha_runtime_unsettled'::regclass",
        )
      ).rows[0];
      assert.deepEqual(relation, { relrowsecurity: true, relforcerowsecurity: true });
      const policies = (
        await fixture.adminPool.query(
          "SELECT polname, polqual IS NOT NULL AS has_using, polwithcheck IS NOT NULL AS has_check FROM pg_policy WHERE polrelid='ha_runtime_unsettled'::regclass",
        )
      ).rows;
      assert.ok(
        policies.some(
          (policy) => policy.polname === "ha_runtime_unsettled_scope_policy" && policy.has_using && policy.has_check,
        ),
      );

      // Scope isolation under a real non-owner role, not just the query's own WHERE.
      await fixture.adminPool.query(
        "INSERT INTO ha_runtime_unsettled(tenant_id,project_id,policy_epoch,readers,entity_id,value) VALUES ('t','p',0,'{}','session-1','{}')",
      );
      const client = await fixture.pool.connect();
      try {
        await client.query(
          "SELECT set_config('ha.tenant_id','other',false), set_config('ha.project_id','other',false), set_config('ha.policy_epoch','0',false)",
        );
        assert.equal((await client.query("SELECT count(*)::int AS count FROM ha_runtime_unsettled")).rows[0].count, 0);
        await assert.rejects(
          () =>
            client.query(
              "INSERT INTO ha_runtime_unsettled(tenant_id,project_id,policy_epoch,readers,entity_id,value) VALUES ('t','p',0,'{}','session-2','{}')",
            ),
          /row-level security policy/u,
        );
        await client.query("SELECT set_config('ha.tenant_id','t',false), set_config('ha.project_id','p',false)");
        assert.equal((await client.query("SELECT count(*)::int AS count FROM ha_runtime_unsettled")).rows[0].count, 1);
      } finally {
        client.release();
      }
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
