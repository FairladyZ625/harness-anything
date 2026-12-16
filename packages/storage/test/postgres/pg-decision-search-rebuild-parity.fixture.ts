import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
  renderDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import {
  serializeCanonicalEventUnchecked,
  type DocumentState,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  compileRelationCreatedEvent,
  reduceRelationEntity,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  setClientDialectCapabilities,
  type PgDialectCapabilities,
} from "../../src/postgres/dialect.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { ensurePgProjectionSchema, PG_PROJECTION_SCHEMA_VERSION } from "../../src/pg/pg-projection-schema.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { putPgProjectionValue } from "../../src/pg/pg-projection-values.ts";
import { initializePgDecisionReadStatus } from "../../src/pg/pg-decision-read-status.ts";
import {
  rebuildPgDecisionSearchAll,
  refreshPgDecisionSearch,
  searchPgDecisionIds,
} from "../../src/pg/pg-decision-search.ts";
import { auditPgProjectionRows } from "../../src/migration/postgres-projection-audit.ts";
import { materializePgProjectionEvent } from "../../src/pg/pg-task-event-materialize.ts";
import { canonicalEventEntityRefs, sha256Text } from "@harness-anything/kernel";
import { pgDefaultEventSummaryEntry } from "../../src/pg/pg-event-read-index-migration.ts";
import { actor, proposal, relation as relationDraft } from "../store/relation-graph-projection.fixtures.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const DECISION_TABLES = [
  "ha_search_terms",
  "ha_decision_positions",
  "ha_decision_read_status",
  "ha_decisions",
] as const;

const SIMULATED_OPENGAUSS_CAPABILITIES: PgDialectCapabilities = Object.freeze({
  ...STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  engine: "opengauss",
  supportsOnConflict: false,
  supportsExtendedJsonb: false,
  supportsLateralJoin: false,
  supportsWithOrdinality: false,
  supportsTriggerTransitionTables: false,
  supportsIdentityColumns: false,
  supportsCreateOrReplaceTrigger: false,
  supportsAddColumnIfNotExists: false,
});

interface SeedDecisionSpec {
  readonly id: string;
  readonly title: string;
  readonly question: string;
  readonly readers: readonly string[];
  readonly activeDocBody?: string;
  readonly historyDocBody?: string;
  readonly heads: readonly {
    readonly repoId: string;
    readonly body: string;
    readonly headReaders: readonly string[];
    readonly blobReaders: readonly string[];
  }[];
  readonly relations?: readonly {
    readonly source: string;
    readonly target: string;
    readonly type: "evidenced-by" | "refuted-by" | "relates";
  }[];
}

function buildDecisionSpecs(): SeedDecisionSpec[] {
  const specs: SeedDecisionSpec[] = [
    {
      id: "dec_01",
      title: 'CAFÉ naïve Straße 中文 "quoted" path\\slash',
      question: "Prefix collision guard for dec_01 vs dec_010?",
      readers: ["alice", "bob"],
      activeDocBody: "Active body alpha needle CAFÉ 中文 sharedtoken",
      historyDocBody: "Stale history body that must NOT override active document",
      heads: [
        {
          repoId: "repo-a",
          body: "Active body alpha needle CAFÉ 中文 sharedtoken",
          headReaders: ["alice"],
          blobReaders: ["alice", "bob"],
        },
        {
          repoId: "repo-b",
          body: "Secondary repo prose beta needle sharedtoken",
          headReaders: ["bob"],
          blobReaders: ["bob"],
        },
      ],
      relations: [
        { source: "decision/dec_01", target: "fact/F-1", type: "evidenced-by" },
        { source: "decision/dec_01/CH1", target: "fact/F-2", type: "refuted-by" },
        { source: "decision/dec_01", target: "task/task_ignored", type: "relates" },
      ],
    },
    {
      id: "dec_010",
      title: "Prefix neighbor dec_010",
      question: "Must not leak relations into dec_01",
      readers: ["alice"],
      historyDocBody: "History-only body gamma needle sharedtoken",
      heads: [
        {
          repoId: "repo-a",
          body: "History-only body gamma needle sharedtoken",
          headReaders: ["alice"],
          blobReaders: ["alice"],
        },
      ],
      relations: [{ source: "decision/dec_010", target: "fact/F-10", type: "evidenced-by" }],
    },
    {
      id: "dec_empty",
      title: "",
      question: "",
      readers: [],
      heads: [{ repoId: "repo-a", body: "", headReaders: [], blobReaders: [] }],
    },
    {
      id: "dec_long_word",
      title: "a".repeat(2050),
      question: "Long token and repeated word word word check",
      readers: ["bob", "carol"],
      activeDocBody: `${"word ".repeat(50)}special_marker_omega`,
      heads: [
        {
          repoId: "repo-a",
          body: `${"word ".repeat(50)}special_marker_omega`,
          headReaders: ["bob", "carol"],
          blobReaders: ["carol"],
        },
      ],
    },
    {
      id: "dec_no_doc",
      title: "Decision without projection document row",
      question: "Review summary must stay null when no document exists",
      readers: ["carol"],
      heads: [],
    },
  ];
  // Add 65 more decisions (total 70 > 64 batch size) to exercise multi-page keyset pagination.
  for (let index = 1; index <= 65; index++) {
    const id = `dec_batch_${String(index).padStart(3, "0")}`,
      readers = index % 3 === 0 ? ["alice", "bob"] : index % 3 === 1 ? ["alice"] : [];
    specs.push({
      id,
      title: `Batch decision ${index} sharedtoken`,
      question: `Question for batch item ${index}`,
      readers,
      activeDocBody: `Batch prose ${index} sharedtoken bucket_${index % 7}`,
      heads: [
        {
          repoId: "repo-a",
          body: `Batch prose ${index} sharedtoken bucket_${index % 7}`,
          headReaders: readers,
          blobReaders: readers,
        },
      ],
    });
  }
  return specs;
}

async function seedDecisionsInScope(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
  specs: readonly SeedDecisionSpec[],
): Promise<void> {
  const keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
  await initializePgDecisionReadStatus(client, scope);
  await client.query(
    `INSERT INTO ha_repo_heads(tenant_id,project_id,policy_epoch,repo_id,revision,head_op_id,head_event_digest,head_digest,readers)
     VALUES($1,$2,$3,'repo-a',$4,'op-a','dig-a','head-a',ARRAY['alice','bob','carol']),
           ($1,$2,$3,'repo-b',$4,'op-b','dig-b','head-b',ARRAY['alice','bob','carol'])`,
    [...keys, specs.length],
  );
  await client.query(
    `INSERT INTO ha_projection_meta(tenant_id,project_id,policy_epoch,schema_version,watermark,source_revision)
     VALUES($1,$2,$3,$4,$5,$5)`,
    [...keys, PG_PROJECTION_SCHEMA_VERSION, specs.length],
  );
  let rev = 1,
    blobSeq = 1;
  for (const spec of specs) {
    const draft = proposal(rev, spec.id),
      compiled = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: {
          ...draft,
          payload: {
            ...draft.payload,
            title: spec.title,
            question: spec.question,
            chosen: spec.id === "dec_empty" ? [] : draft.payload.chosen,
            rejected: spec.id === "dec_empty" ? [] : draft.payload.rejected,
            claims: spec.id === "dec_empty" ? [] : draft.payload.claims,
            body: spec.activeDocBody ?? spec.historyDocBody ?? "",
          },
        },
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      }),
      state = reduceDecisionDocument(null, compiled.event),
      docPath = `decisions/decision-${spec.id}/decision.md`;
    await client.query(
      `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,readers,decision_id,workspace_revision,value)
       VALUES($1,$2,$3,$4::text[],$5,$6,$7::jsonb)`,
      [...keys, [...spec.readers], spec.id, rev, JSON.stringify(state)],
    );
    if (spec.activeDocBody !== undefined) {
      const renderedActive = renderDecisionDocument(state, null, spec.activeDocBody),
        doc: DocumentState = {
          path: docPath,
          blobSha256: `sha256:active_${spec.id}`,
          size: Buffer.byteLength(renderedActive),
          mediaType: "text/markdown",
          workspaceRevision: rev,
          body: renderedActive,
        };
      await putPgProjectionValue(client, { ...scope, readers: spec.readers }, "document", docPath, "", rev, doc);
    }
    if (spec.historyDocBody !== undefined) {
      const renderedHistory = renderDecisionDocument(state, null, spec.historyDocBody),
        histDoc: DocumentState = {
          path: docPath,
          blobSha256: `sha256:history_${spec.id}`,
          size: Buffer.byteLength(renderedHistory),
          mediaType: "text/markdown",
          workspaceRevision: rev,
          body: renderedHistory,
        };
      await putPgProjectionValue(
        client,
        { ...scope, readers: spec.readers },
        "document-history",
        docPath,
        "",
        rev,
        histDoc,
      );
    }
    for (const head of spec.heads) {
      const sha256 = `sha256:blob_${spec.id}_${head.repoId}_${blobSeq++}`,
        renderedHead = renderDecisionDocument(state, null, head.body),
        buf = Buffer.from(renderedHead, "utf8");
      await client.query(
        `INSERT INTO ha_content_blobs(tenant_id,project_id,policy_epoch,readers,sha256,size,body)
         VALUES($1,$2,$3,$4::text[],$5,$6,$7)`,
        [...keys, [...head.blobReaders], sha256, buf.byteLength, buf],
      );
      await client.query(
        `INSERT INTO ha_document_heads(tenant_id,project_id,policy_epoch,readers,repo_id,path,sha256,size,node_kind,revision)
         VALUES($1,$2,$3,$4::text[],$5,$6,$7,$8,'file',$9)`,
        [...keys, [...head.headReaders], head.repoId, docPath, sha256, buf.byteLength, rev],
      );
    }
    for (const rel of spec.relations ?? []) {
      const { strength: _s, ...record } = relationDraft({ source: rel.source, target: rel.target, type: rel.type }),
        relEvent = compileRelationCreatedEvent({
          opId: `op-rel-${spec.id}-${rev}`,
          workspaceRevision: rev,
          actor,
          source: "local",
          occurredAt: "2026-11-30T00:00:00.000Z",
          record: { ...record, targetObservedVersion: rev },
        }),
        entity = reduceRelationEntity(null, relEvent);
      await client.query(
        `INSERT INTO ha_relations(tenant_id,project_id,policy_epoch,readers,relation_id,source_ref,target_ref,relation_type,relation_state,workspace_revision,value)
         VALUES($1,$2,$3,$4::text[],$5,$6,$7,$8,$9,$10,$11::jsonb)`,
        [
          ...keys,
          [...spec.readers],
          record.relation_id,
          entity.source,
          entity.target,
          entity.type,
          entity.state,
          rev,
          JSON.stringify(entity),
        ],
      );
    }
    rev++;
  }
}

async function snapshotDecisionTables(
  client: PoolClient,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
) {
  const result: Record<string, unknown[]> = {};
  for (const table of DECISION_TABLES) {
    result[table] = (
      await readPgProjectionStoredRows(client, table, scope, {
        excludeColumns: ["tenant_id", "updated_at", "state_digest"],
      })
    ).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return result;
}

export async function assertPgDecisionSearchRebuildBitForBitParity(
  acquireFixture: () => Promise<Awaited<ReturnType<typeof pgRuntimeFixture>>> = pgRuntimeFixture,
): Promise<void> {
  const fixture = await acquireFixture(),
    specs = buildDecisionSpecs(),
    incScope = { tenantId: "ds-parity-inc", projectId: "ds-parity", policyEpoch: 1 },
    bulkPgScope = { tenantId: "ds-parity-pg", projectId: "ds-parity", policyEpoch: 1 },
    bulkOgScope = { tenantId: "ds-parity-og", projectId: "ds-parity", policyEpoch: 1 };
  try {
    let incSnapshot!: Record<string, unknown[]>,
      pgSnapshot!: Record<string, unknown[]>,
      ogSnapshot!: Record<string, unknown[]>;

    // 1. Per-decision refreshPgDecisionSearch baseline + SQL plan assertion (zero LATERAL / zero ARRAY subplans)
    const incSqls: string[] = [];
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedDecisionsInScope(client, incScope, specs);
        const rawQuery = client.query.bind(client);
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string") incSqls.push(sql);
          return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
        }) as PoolClient["query"];
        try {
          for (const spec of specs) await refreshPgDecisionSearch(client, incScope, spec.id, true);
        } finally {
          client.query = rawQuery as PoolClient["query"];
        }
        incSnapshot = await snapshotDecisionTables(client, incScope);
      },
      incScope,
    );
    assert.ok(
      incSqls.every(
        (sql) => !sql.includes("CROSS JOIN LATERAL") && !sql.includes("ARRAY(SELECT jsonb_array_elements_text"),
      ),
      "incremental refreshSearchPositions must use neither CROSS JOIN LATERAL nor ARRAY(SELECT jsonb_array_elements_text)",
    );

    // 2. Bulk rebuildPgDecisionSearchAll on standard PostgreSQL capabilities
    const pgSqls: string[] = [];
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedDecisionsInScope(client, bulkPgScope, specs);
        const rawQuery = client.query.bind(client);
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string") pgSqls.push(sql);
          return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
        }) as PoolClient["query"];
        try {
          await rebuildPgDecisionSearchAll(client, bulkPgScope, { assumeEmpty: true });
        } finally {
          client.query = rawQuery as PoolClient["query"];
        }
        pgSnapshot = await snapshotDecisionTables(client, bulkPgScope);
      },
      bulkPgScope,
    );
    assert.ok(
      pgSqls.every((sql) => !sql.includes("DELETE FROM ha_decision_positions")),
      "bulk rebuild with assumeEmpty must skip redundant DELETE FROM ha_decision_positions",
    );
    assert.ok(
      pgSqls.every((sql) => !sql.includes("ARRAY(SELECT jsonb_array_elements_text")),
      "bulk rebuild must not use ARRAY(SELECT jsonb_array_elements_text)",
    );
    assert.ok(
      pgSqls.some((sql) => sql.includes("ANALYZE ha_search_terms, ha_decision_positions")),
      "bulk rebuild must ANALYZE ha_search_terms and ha_decision_positions on PostgreSQL",
    );
    assert.ok(
      pgSqls.some((sql) => sql.includes("jsonb_to_recordset")),
      "bulk rebuild on PG must batch-UPDATE ha_decisions via jsonb_to_recordset",
    );

    // 3. Bulk rebuildPgDecisionSearchAll under openGauss dialect fallback (non-empty pre-existing terms/positions)
    const ogSqls: string[] = [];
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await seedDecisionsInScope(client, bulkOgScope, specs);
        // Pre-seed one decision so assumeEmpty=false cleanup and term preloading are exercised too.
        await refreshPgDecisionSearch(client, bulkOgScope, "dec_01", true);
        setClientDialectCapabilities(client, SIMULATED_OPENGAUSS_CAPABILITIES);
        const rawQuery = client.query.bind(client);
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          if (typeof sql === "string") ogSqls.push(sql);
          return (rawQuery as (...args: unknown[]) => unknown)(sql, ...rest);
        }) as PoolClient["query"];
        try {
          await rebuildPgDecisionSearchAll(client, bulkOgScope);
        } finally {
          client.query = rawQuery as PoolClient["query"];
          setClientDialectCapabilities(client, STANDARD_POSTGRES_DIALECT_CAPABILITIES);
        }
        ogSnapshot = await snapshotDecisionTables(client, bulkOgScope);
      },
      bulkOgScope,
    );
    assert.ok(
      ogSqls.every((sql) => !sql.includes("CROSS JOIN LATERAL") && !sql.includes("jsonb_to_recordset")),
      "openGauss fallback must use neither CROSS JOIN LATERAL nor jsonb_to_recordset",
    );

    assert.deepEqual(pgSnapshot, incSnapshot, "bulk PG rebuild must match per-decision refresh bit-for-bit");
    assert.deepEqual(ogSnapshot, incSnapshot, "openGauss fallback rebuild must match per-decision refresh bit-for-bit");

    // Verify search queries match identically across all 3 scopes, including multi-repo & ACL filtering.
    for (const check of [
      { query: "cafe naive", repoId: "repo-a", readers: ["alice"] },
      { query: "beta needle", repoId: "repo-b", readers: ["bob"] },
      { query: "beta needle", repoId: "repo-a", readers: ["bob"] },
      { query: "special_marker_omega", repoId: "repo-a", readers: ["carol"] },
      { query: "sharedtoken", repoId: "repo-a", readers: ["alice"] },
    ]) {
      const results = await Promise.all(
        [incScope, bulkPgScope, bulkOgScope].map((scope) =>
          withPostgresTransaction(
            fixture.adminPool,
            (client) => searchPgDecisionIds(client, { ...scope, readers: check.readers }, check.query, check.repoId),
            { ...scope, readers: check.readers },
          ),
        ),
      );
      assert.deepEqual(results[1], results[0], `PG bulk search mismatch for ${JSON.stringify(check)}`);
      assert.deepEqual(results[2], results[0], `openGauss bulk search mismatch for ${JSON.stringify(check)}`);
    }
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
}

export async function assertPgDecisionDocumentSearchTriggerPathFilter(
  acquireFixture: () => Promise<Awaited<ReturnType<typeof pgRuntimeFixture>>> = pgRuntimeFixture,
): Promise<void> {
  const fixture = await acquireFixture(),
    scope = { tenantId: "ds-trigger-filter", projectId: "ds-trigger-filter", policyEpoch: 1 },
    keys = [scope.tenantId, scope.projectId, scope.policyEpoch];
  try {
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        const defs = await client.query<{ readonly tgname: string; readonly def: string }>(
          `SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
           WHERE tgname IN ('ha_decision_document_search_invalidate','ha_decision_document_search_delete')
           ORDER BY tgname`,
        );
        assert.equal(defs.rows.length, 2);
        for (const row of defs.rows) {
          assert.match(
            row.def,
            /decisions\/decision-%\/decision\.md/u,
            `trigger ${row.tgname} must include decision path LIKE filter in WHEN clause`,
          );
        }

        const draft = proposal(1, "dec_trig_1"),
          state = reduceDecisionDocument(null, draft);
        await initializePgDecisionReadStatus(client, scope);
        await client.query(
          `INSERT INTO ha_decisions(tenant_id,project_id,policy_epoch,readers,decision_id,workspace_revision,value)
           VALUES($1,$2,$3,'{}','dec_trig_1',1,$4::jsonb)`,
          [...keys, JSON.stringify(state)],
        );
        await refreshPgDecisionSearch(client, scope, "dec_trig_1", true);

        const isReady = async () =>
          (
            await client.query<{ readonly search_ready: boolean }>(
              "SELECT search_ready FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id='dec_trig_1'",
              keys,
            )
          ).rows[0]!.search_ready;

        assert.equal(await isReady(), true);

        // Non-decision document INSERT, UPDATE, DELETE must NOT invalidate search_ready
        for (const nonDecisionPath of [
          "facts/F-001.md",
          "tasks/task_1/task_plan.md",
          "decisions/decision-dec_trig_1/notes.md",
        ]) {
          await putPgProjectionValue(client, scope, "document", nonDecisionPath, "", 2, {
            path: nonDecisionPath,
            blobSha256: "sha256:1",
            size: 4,
            mediaType: "text/markdown",
            workspaceRevision: 2,
            body: "body",
          });
          await putPgProjectionValue(client, scope, "document", nonDecisionPath, "", 3, {
            path: nonDecisionPath,
            blobSha256: "sha256:2",
            size: 5,
            mediaType: "text/markdown",
            workspaceRevision: 3,
            body: "body2",
          });
          await client.query(
            "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='document' AND owner_id='' AND entity_id=$4",
            [...keys, nonDecisionPath],
          );
          assert.equal(await isReady(), true, `non-decision path ${nonDecisionPath} must not invalidate search_ready`);
        }

        // Decision document INSERT must invalidate search_ready
        const decisionPath = "decisions/decision-dec_trig_1/decision.md",
          decisionBodyV1 = renderDecisionDocument(state, null, "v1"),
          decisionBodyV2 = renderDecisionDocument(state, null, "v2");
        await putPgProjectionValue(client, scope, "document", decisionPath, "", 4, {
          path: decisionPath,
          blobSha256: "sha256:d1",
          size: Buffer.byteLength(decisionBodyV1),
          mediaType: "text/markdown",
          workspaceRevision: 4,
          body: decisionBodyV1,
        });
        assert.equal(await isReady(), false, "decision document INSERT must invalidate search_ready");

        // Re-mark ready, then verify UPDATE invalidates
        await refreshPgDecisionSearch(client, scope, "dec_trig_1", true);
        assert.equal(await isReady(), true);
        await putPgProjectionValue(client, scope, "document", decisionPath, "", 5, {
          path: decisionPath,
          blobSha256: "sha256:d2",
          size: Buffer.byteLength(decisionBodyV2),
          mediaType: "text/markdown",
          workspaceRevision: 5,
          body: decisionBodyV2,
        });
        assert.equal(await isReady(), false, "decision document UPDATE must invalidate search_ready");

        // Re-mark ready, then verify DELETE invalidates
        await refreshPgDecisionSearch(client, scope, "dec_trig_1", true);
        assert.equal(await isReady(), true);
        await client.query(
          "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model='document' AND owner_id='' AND entity_id=$4",
          [...keys, decisionPath],
        );
        assert.equal(await isReady(), false, "decision document DELETE must invalidate search_ready");
      },
      scope,
    );
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
}

export async function assertPgAuditSkipsUnusedEventReadIndexesAndSummaries(
  acquireFixture: () => Promise<Awaited<ReturnType<typeof pgRuntimeFixture>>> = pgRuntimeFixture,
): Promise<void> {
  const fixture = await acquireFixture(),
    scope = { tenantId: "ds-audit-opt", projectId: "ds-audit-opt", policyEpoch: 1, readers: [] as readonly string[] },
    repoId = "audit-opt-repo";
  try {
    // 1. Verify ensurePgProjectionSchema({ indexBuild: "isolated", skipEventReadIndexes: true })
    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        const schema = "ha_skip_event_idx_test";
        // A replay schema starts empty. Unqualified drops could otherwise resolve to public.
        await client.query("CREATE INDEX ha_projection_values_lookup ON public.ha_projection_values(entity_id)");
        await client.query("CREATE INDEX ha_events_dispatch_page ON public.ha_events(dispatch_started_at)");
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(
          `CREATE TABLE "${schema}".ha_events (LIKE ha_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
        );
        await client.query(`CREATE TABLE "${schema}".ha_event_entity_refs (LIKE ha_event_entity_refs INCLUDING ALL)`);
        await client.query(`SET LOCAL search_path TO "${schema}", public`);
        await ensurePgProjectionSchema(client, { indexBuild: "isolated", skipEventReadIndexes: true });
        assert.equal(
          (
            await client.query(`SELECT count(*)::int AS retained FROM pg_indexes WHERE schemaname='public'
            AND indexname IN ('ha_projection_values_lookup','ha_events_dispatch_page')`)
          ).rows[0].retained,
          2,
        );

        const eventIndexes = (
          await client.query<{ readonly indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='ha_events' ORDER BY indexname",
            [schema],
          )
        ).rows.map((row) => row.indexname);
        assert.deepEqual(
          eventIndexes,
          ["ha_events_projection_dispatch_session"],
          "skipEventReadIndexes must skip all secondary event read indexes while keeping trigger support index",
        );

        const projectionIndexes = (
          await client.query<{ readonly indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='ha_search_terms'",
            [schema],
          )
        ).rows.map((row) => row.indexname);
        assert.ok(projectionIndexes.includes("ha_search_terms_lookup"), "projection table indexes must still be built");
        await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      },
      scope,
      { rollbackOnly: () => true },
    );

    // 2. Seed a live decision event, materialize it, and run auditPgProjectionRows with SQL spy
    const draft = proposal(1, "dec_audit_1"),
      compiled = compileDecisionWrite({
        decisionReviewRequirement: "off",
        event: draft,
        currentDecision: null,
        currentRelations: [],
        currentDocument: null,
      }),
      event = compiled.event,
      blobs = new Map(compiled.blobs.map((b) => [b.sha256, Buffer.from(b.body)]));

    await withPostgresTransaction(
      fixture.adminPool,
      async (client) => {
        await client.query(
          "INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch,readers) VALUES($1,$2,$3,$4,$5)",
          [scope.tenantId, scope.projectId, repoId, scope.policyEpoch, []],
        );
        for (const [sha256, bytes] of blobs) {
          await client.query(
            "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [scope.tenantId, scope.projectId, sha256, bytes.byteLength, bytes, [], scope.policyEpoch],
          );
        }
        const docBlob = compiled.blobs[0]!;
        await client.query(
          `INSERT INTO ha_document_heads(tenant_id,project_id,policy_epoch,readers,repo_id,path,sha256,size,node_kind,revision)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,'file',$9)`,
          [
            scope.tenantId,
            scope.projectId,
            scope.policyEpoch,
            [],
            repoId,
            compiled.path,
            docBlob.sha256,
            docBlob.size,
            event.workspaceRevision,
          ],
        );
        const canonicalEventJson = serializeCanonicalEventUnchecked(event);
        await client.query(
          `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,actor_refs,entity_refs,readers,policy_epoch,recorded_at,recorded_at_text,default_summary_json)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz,$15,$16)`,
          [
            scope.tenantId,
            scope.projectId,
            repoId,
            event.workspaceRevision,
            event.opId,
            event.eventId,
            event.type,
            canonicalEventJson,
            `sha256:${sha256Text(canonicalEventJson)}`,
            event.occurredAt,
            [event.actor.principal.personId, ...(event.actor.executor ? [event.actor.executor.id] : [])],
            canonicalEventEntityRefs(event),
            [],
            scope.policyEpoch,
            event.occurredAt,
            pgDefaultEventSummaryEntry(event).summaryJson,
          ],
        );
        await materializePgProjectionEvent(client, scope, {
          event,
          sourceRevision: event.workspaceRevision,
          sourceHeadRevision: event.workspaceRevision,
          readContentBlob: (sha) => blobs.get(sha) ?? null,
        });
      },
      scope,
    );

    const auditSqls: string[] = [],
      origConnect = fixture.adminPool.connect.bind(fixture.adminPool),
      restores: (() => void)[] = [],
      wrapped = new WeakSet<PoolClient>();
    fixture.adminPool.connect = ((...args: unknown[]) => {
      if (typeof args[0] === "function") return (origConnect as (...a: unknown[]) => unknown)(...args);
      return (origConnect as (...a: unknown[]) => Promise<PoolClient>)(...args).then((client) => {
        if (!wrapped.has(client)) {
          wrapped.add(client);
          const raw = client.query.bind(client);
          client.query = ((sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string") auditSqls.push(sql);
            return (raw as (...a: unknown[]) => unknown)(sql, ...rest);
          }) as PoolClient["query"];
          restores.push(() => {
            client.query = raw as PoolClient["query"];
          });
        }
        return client;
      });
    }) as typeof fixture.adminPool.connect;
    try {
      await auditPgProjectionRows(fixture.adminPool, fixture.adminPool, {
        scope,
        repoId,
        cutRevision: 1,
      });
    } finally {
      fixture.adminPool.connect = origConnect;
      for (const restore of restores) restore();
    }

    assert.ok(
      auditSqls.every((sql) => !(sql.includes("UPDATE ha_events AS e") && sql.includes("SET default_summary_json"))),
      "auditPgProjectionRows must skip fillPgDefaultEventSummaries completely",
    );
    assert.ok(
      auditSqls.some((sql) => sql.startsWith("FETCH 2000 FROM ")),
      "auditPgProjectionRows must use FETCH 2000 for narrow tables",
    );
    assert.ok(
      auditSqls.some((sql) => sql.startsWith("FETCH 500 FROM ")),
      "auditPgProjectionRows must keep FETCH 500 for ha_projection_values",
    );
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
}
