// Postgres/PGlite half of the shared KB document read model & tiered BM25 search index
// (dec_D75C5F36D3E0C4D2346D4B3961 CH1/CH2):
// the same kernel reducer as SQLite, folded in the canonical event transaction into generic
// projection values plus incremental `ha_kb_documents` / `ha_kb_search_terms` tables tokenized
// with `unicode61Positions` (pg-text-search.ts) for exact SQLite FTS5 BM25 parity and pre-filter ACL.
//   kb-document  owner="kb"  entity=docId  KbDocumentRecord
import type { Pool, PoolClient } from "pg";
import { KB_DOC_ID_PATTERN } from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  KB_DOCUMENT_EVENT_SCHEMA,
  KB_DOCUMENT_MODEL_VERSION,
  computeTieredBm25Score,
  isKbDocumentAllowedForPrincipals,
  isKbDocumentEvent,
  kbDocumentCursor,
  kbDocumentEventTypes,
  kbDocumentNextCursor,
  kbDocumentPageLimit,
  kbSearchLimit,
  locateKbSearchHit,
  matchesKbDocumentListFilter,
  prepareKbSearchText,
  reduceKbDocumentEvent,
  type KbDocumentEventV1,
  type KbDocumentQuery,
  type KbDocumentRead,
  type KbDocumentRecord,
  type KbDocumentSearchQuery,
  type KbDocumentSearchRead,
  type KbSearchBackendHit,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { dialectUpsertValuesSql, getClientDialectCapabilities } from "../postgres/dialect.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { readPgContentBlobDual } from "../postgres/pg-blob-read.ts";
import { withPostgresTransaction, type PostgresScopeClaims } from "../postgres/transaction.ts";
import { getPgProjectionValue, putPgProjectionValue } from "./pg-projection-values.ts";
import { readCutInTransaction } from "./pg-event-queries.ts";
import { unicode61Positions } from "./pg-text-search.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";

const MODEL = "kb-document",
  OWNER = "kb";
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

async function readPgViewMarkdown(
  client: PoolClient,
  scope: PgProjectionScope,
  viewSha256: string,
  readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>,
  blobStore?: ContentBlobStore,
): Promise<string> {
  if (readContentBlob) {
    const bytes = await readContentBlob(viewSha256);
    if (bytes !== null) return utf8Decoder.decode(bytes);
  }
  const bytes = await readPgContentBlobDual(client, scope, viewSha256, blobStore);
  return bytes === null ? "" : utf8Decoder.decode(bytes);
}

interface TermCounts {
  readonly termKey: string;
  readonly term: string;
  tfTitle: number;
  tfAliases: number;
  tfSummary: number;
  tfBody: number;
}

function buildTermPostings(
  record: KbDocumentRecord,
  viewMarkdown: string,
): {
  readonly totalLen: number;
  readonly postings: readonly TermCounts[];
} {
  const positions = unicode61Positions([
    prepareKbSearchText(record.manifest.title),
    prepareKbSearchText(record.manifest.aliases.join(" ")),
    prepareKbSearchText(record.manifest.summary),
    prepareKbSearchText(viewMarkdown),
  ]);
  const byTerm = new Map<string, TermCounts>();
  for (const pos of positions) {
    let entry = byTerm.get(pos.term);
    if (!entry) {
      entry = {
        termKey: sha256Text(pos.term),
        term: pos.term,
        tfTitle: 0,
        tfAliases: 0,
        tfSummary: 0,
        tfBody: 0,
      };
      byTerm.set(pos.term, entry);
    }
    if (pos.column === 0) entry.tfTitle += 1;
    else if (pos.column === 1) entry.tfAliases += 1;
    else if (pos.column === 2) entry.tfSummary += 1;
    else if (pos.column === 3) entry.tfBody += 1;
  }
  return { totalLen: positions.length, postings: [...byTerm.values()] };
}

async function upsertPgKbSearchIndex(
  client: PoolClient,
  scope: PgProjectionScope,
  record: KbDocumentRecord,
  viewMarkdown: string,
): Promise<void> {
  const readers = [...(scope.readers ?? [])];
  const { totalLen, postings } = buildTermPostings(record, viewMarkdown);
  const capabilities = getClientDialectCapabilities(client);
  await client.query(
    dialectUpsertValuesSql(capabilities, {
      table: "ha_kb_documents",
      columns: [
        { name: "tenant_id", valueSql: "$1::text" },
        { name: "project_id", valueSql: "$2::text" },
        { name: "policy_epoch", valueSql: "$3::bigint" },
        { name: "readers", valueSql: "$4::text[]" },
        { name: "doc_id", valueSql: "$5::text" },
        { name: "status", valueSql: "$6::text" },
        { name: "domain", valueSql: "$7::text" },
        { name: "tags", valueSql: "$8::text[]" },
        { name: "allowed_readers", valueSql: "$9::text[]" },
        { name: "total_len", valueSql: "$10::integer" },
        { name: "view_text", valueSql: "$11::text" },
        { name: "record_json", valueSql: "$12::text" },
        { name: "workspace_revision", valueSql: "$13::bigint" },
      ],
      conflictColumns: ["tenant_id", "project_id", "policy_epoch", "doc_id"],
      updates: [
        { column: "readers", valueSql: "excluded.readers" },
        { column: "status", valueSql: "excluded.status" },
        { column: "domain", valueSql: "excluded.domain" },
        { column: "tags", valueSql: "excluded.tags" },
        { column: "allowed_readers", valueSql: "excluded.allowed_readers" },
        { column: "total_len", valueSql: "excluded.total_len" },
        { column: "view_text", valueSql: "excluded.view_text" },
        { column: "record_json", valueSql: "excluded.record_json" },
        { column: "workspace_revision", valueSql: "excluded.workspace_revision" },
      ],
      whereSql: "ha_kb_documents.workspace_revision <= excluded.workspace_revision",
    }),
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      readers,
      record.docId,
      record.manifest.status,
      record.manifest.domain,
      [...record.manifest.tags],
      [...(record.manifest.allowedReaders ?? [])],
      totalLen,
      viewMarkdown,
      JSON.stringify(record),
      record.workspaceRevision,
    ],
  );
  await client.query(
    `DELETE FROM ha_kb_links
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND source_doc_id=$4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, record.docId],
  );
  const links: Array<{
    readonly targetDocId: string | null;
    readonly targetRef: string;
    readonly relationType: string;
    readonly label: string | null;
  }> = record.manifest.relations.map((relation) => {
    const targetDocId = relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target;
    return {
      targetDocId: KB_DOC_ID_PATTERN.test(targetDocId) ? targetDocId : null,
      targetRef: relation.target,
      relationType: relation.type,
      label: relation.label ?? null,
    };
  });
  if (record.manifest.supersededBy) {
    links.push({
      targetDocId: KB_DOC_ID_PATTERN.test(record.manifest.supersededBy) ? record.manifest.supersededBy : null,
      targetRef: record.manifest.supersededBy,
      relationType: "superseded_by",
      label: null,
    });
  }
  if (links.length > 0) {
    await client.query(
      `INSERT INTO ha_kb_links
        (tenant_id,project_id,policy_epoch,readers,source_doc_id,target_doc_id,target_ref,relation_type,label)
       SELECT $1,$2,$3,$4,$5,(v->>'targetDocId'),v->>'targetRef',v->>'relationType',v->>'label'
       FROM jsonb_array_elements($6::jsonb) v
       ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, readers, record.docId, JSON.stringify(links)],
    );
  }
  // Document-level incremental posting replacement: touches only this docId.
  await client.query(
    `DELETE FROM ha_kb_search_terms
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND doc_id=$4`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, record.docId],
  );
  if (postings.length > 0) {
    await client.query(
      `INSERT INTO ha_kb_search_terms
         (tenant_id, project_id, policy_epoch, readers, term_key, term, doc_id, tf_title, tf_aliases, tf_summary, tf_body)
       SELECT $1, $2, $3, $4::text[],
         v->>'termKey', v->>'term', $5,
         (v->>'tfTitle')::integer, (v->>'tfAliases')::integer,
         (v->>'tfSummary')::integer, (v->>'tfBody')::integer
       FROM jsonb_array_elements($6::jsonb) v`,
      [scope.tenantId, scope.projectId, scope.policyEpoch, readers, record.docId, JSON.stringify(postings)],
    );
  }
}

/** Fold one accepted KB document event into Postgres/PGlite projection values and search index. */
export async function projectPgKbDocument(
  client: PoolClient,
  scope: PgProjectionScope,
  event: { readonly schema: string; readonly type: string },
  readContentBlob?: (sha256: string) => Uint8Array | null | Promise<Uint8Array | null>,
  blobStore?: ContentBlobStore,
): Promise<void> {
  if (!isKbDocumentEvent(event)) return;
  const input = event as KbDocumentEventV1,
    existing = await getPgProjectionValue<KbDocumentRecord>(client, scope, MODEL, input.payload.docId, OWNER),
    next = reduceKbDocumentEvent(existing, input);
  await putPgProjectionValue(client, scope, MODEL, input.payload.docId, OWNER, input.workspaceRevision, next);
  const viewMarkdown = await readPgViewMarkdown(client, scope, next.view.sha256, readContentBlob, blobStore);
  await upsertPgKbSearchIndex(client, scope, next, viewMarkdown);
}

async function kbDocumentModelCurrent(client: PoolClient, scope: PgProjectionScope): Promise<boolean> {
  const meta = await client.query<{ kb_document_version: number }>(
    `SELECT kb_document_version FROM ha_projection_meta
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  return (meta.rows[0]?.kb_document_version ?? KB_DOCUMENT_MODEL_VERSION) === KB_DOCUMENT_MODEL_VERSION;
}

/** Refold KB document events when the projection meta row names an older model version. */
export async function backfillPgKbDocuments(
  client: PoolClient,
  scope: PgProjectionScope,
  repoId: string,
  blobStore?: ContentBlobStore,
): Promise<number> {
  const keys = [scope.tenantId, scope.projectId, repoId];
  await client.query(
    "SELECT revision FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3 FOR UPDATE",
    keys,
  );
  if (await kbDocumentModelCurrent(client, scope)) return 0;
  await client.query(
    "DELETE FROM ha_projection_values WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND model = $4",
    [scope.tenantId, scope.projectId, scope.policyEpoch, MODEL],
  );
  await client.query("DELETE FROM ha_kb_search_terms WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3", [
    scope.tenantId,
    scope.projectId,
    scope.policyEpoch,
  ]);
  await client.query("DELETE FROM ha_kb_links WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3", [
    scope.tenantId,
    scope.projectId,
    scope.policyEpoch,
  ]);
  await client.query("DELETE FROM ha_kb_documents WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3", [
    scope.tenantId,
    scope.projectId,
    scope.policyEpoch,
  ]);
  const events = await client.query<{ event_json: string; readers: string[] }>(
    `SELECT event_json, readers FROM ha_events WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3
     AND event_schema=$4 AND event_type = ANY($5::text[]) ORDER BY revision`,
    [...keys, KB_DOCUMENT_EVENT_SCHEMA, [...kbDocumentEventTypes]],
  );
  let folded = 0;
  for (const row of events.rows) {
    const event = JSON.parse(row.event_json) as { readonly schema: string; readonly type: string };
    if (!isKbDocumentEvent(event)) continue;
    await projectPgKbDocument(client, { ...scope, readers: row.readers }, event, undefined, blobStore);
    folded += 1;
  }
  await client.query(
    `UPDATE ha_projection_meta SET kb_document_version=$4
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND projection_name='task/v1'`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, KB_DOCUMENT_MODEL_VERSION],
  );
  return folded;
}

async function readList(
  client: PoolClient,
  scope: PostgresScopeClaims,
  readers: readonly string[],
  query: Extract<KbDocumentQuery, { by: "list" }>,
): Promise<{ readonly records: readonly KbDocumentRecord[]; readonly nextCursor: string | null }> {
  const limit = kbDocumentPageLimit(query.limit);
  let afterKey = kbDocumentCursor(query.cursor);
  const matched: KbDocumentRecord[] = [];
  const batchSize = Math.max(limit + 1, 64);
  for (;;) {
    const rows = (
      await client.query<{ entity_id: string; value: string }>(
        `SELECT entity_id, value FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model='${MODEL}' AND owner_id='${OWNER}'
           AND (cardinality($4::text[])=0 OR readers && $4::text[])
           AND entity_id COLLATE "C" > $5
         ORDER BY entity_id COLLATE "C" LIMIT $6`,
        [scope.tenantId, scope.projectId, scope.policyEpoch, [...readers], afterKey, batchSize],
      )
    ).rows;
    if (rows.length === 0) break;
    for (const row of rows) {
      afterKey = row.entity_id;
      const record = JSON.parse(row.value) as KbDocumentRecord;
      if (matchesKbDocumentListFilter(record, query)) {
        matched.push(record);
        if (matched.length > limit) break;
      }
    }
    if (matched.length > limit || rows.length < batchSize) break;
  }
  return {
    records: matched.slice(0, limit),
    nextCursor: kbDocumentNextCursor(matched, limit),
  };
}

async function readRelationTargets(
  client: PoolClient,
  scope: PgProjectionScope,
  readers: readonly string[],
  query: Extract<KbDocumentQuery, { readonly by: "relation-targets" }>,
): Promise<Pick<Extract<KbDocumentRead, { readonly status: "ready" }>, "records" | "nextCursor">> {
  if ((query.targetDocIds?.length ?? 0) === 0 && (query.targetRefs?.length ?? 0) === 0)
    return { records: [], nextCursor: null };
  const limit = kbDocumentPageLimit(query.limit),
    after = kbDocumentCursor(query.cursor),
    rows = await client.query<{ readonly doc_id: string; readonly record_json: string }>(
      `SELECT DISTINCT d.doc_id COLLATE "C" AS doc_id, d.record_json FROM ha_kb_links l
       JOIN ha_kb_documents d ON d.tenant_id=l.tenant_id AND d.project_id=l.project_id
         AND d.policy_epoch=l.policy_epoch AND d.doc_id=l.source_doc_id
       WHERE l.tenant_id=$1 AND l.project_id=$2 AND l.policy_epoch=$3
         AND (cardinality($4::text[])=0 OR l.readers && $4::text[])
         AND (cardinality($4::text[])=0 OR d.readers && $4::text[])
         AND ($5::boolean = false OR cardinality(d.allowed_readers)=0 OR d.allowed_readers && $6::text[])
         AND ((cardinality($7::text[])=0 AND cardinality($8::text[])=0)
           OR l.target_doc_id=ANY($7::text[]) OR l.target_ref=ANY($8::text[]))
         AND d.doc_id COLLATE "C" > $9
       ORDER BY doc_id LIMIT $10`,
      [
        scope.tenantId,
        scope.projectId,
        scope.policyEpoch,
        [...readers],
        query.aclPrincipals !== undefined,
        [...(query.aclPrincipals ?? [])],
        [...(query.targetDocIds ?? [])],
        [...(query.targetRefs ?? [])],
        after,
        limit + 1,
      ],
    );
  const records = rows.rows.slice(0, limit).map(({ record_json }) => JSON.parse(record_json) as KbDocumentRecord);
  return { records, nextCursor: rows.rows.length > limit ? kbDocumentNextCursor(records, limit) : null };
}

async function searchDocumentsInTransaction(
  client: PoolClient,
  scope: PostgresScopeClaims,
  readers: readonly string[],
  query: KbDocumentSearchQuery,
): Promise<readonly KbSearchBackendHit[]> {
  const rawTerms = [...new Set(unicode61Positions([prepareKbSearchText(query.query)]).map((pos) => pos.term))];
  if (rawTerms.length === 0) return [];
  const termKeys = rawTerms.map((term) => sha256Text(term));
  const limit = kbSearchLimit(query.limit);
  const enforceAcl = query.aclPrincipals !== undefined;
  const aclPrincipals = [...(query.aclPrincipals ?? [])];
  const includeArchived = query.includeArchived === true;

  // Corpus stats restricted to the caller's visible PG reader scope (no IDF side-channel).
  const statsResult = await client.query<{ readonly corpus_size: string; readonly avg_len: string }>(
    `SELECT COUNT(*)::text AS corpus_size, COALESCE(AVG(total_len), 1)::text AS avg_len
     FROM ha_kb_documents
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
       AND (cardinality($4::text[])=0 OR readers && $4::text[])`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, [...readers]],
  );
  const corpusSize = Number(statsResult.rows[0]?.corpus_size ?? 0);
  if (corpusSize === 0) return [];
  const avgDocLength = Number(statsResult.rows[0]?.avg_len ?? 1);

  const dfResult = await client.query<{ readonly term_key: string; readonly df: string }>(
    `SELECT term_key, COUNT(DISTINCT doc_id)::text AS df
     FROM ha_kb_search_terms
     WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
       AND (cardinality($4::text[])=0 OR readers && $4::text[])
       AND term_key = ANY($5::text[])
       AND term = ANY($6::text[])
     GROUP BY term_key`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, [...readers], termKeys, rawTerms],
  );
  const dfByKey = new Map<string, number>();
  for (const row of dfResult.rows) dfByKey.set(row.term_key, Number(row.df));
  if (dfByKey.size < termKeys.length) return [];

  // Pre-filter ACL (both PG readers and document allowed_readers), active status, domain, and tag
  // inside SQL WHERE BEFORE scoring and LIMIT.
  const matchedPostings = await client.query<{
    readonly doc_id: string;
    readonly total_len: number;
    readonly view_text: string;
    readonly record_json: string;
    readonly term_key: string;
    readonly tf_title: number;
    readonly tf_aliases: number;
    readonly tf_summary: number;
    readonly tf_body: number;
  }>(
    `WITH eligible AS (
       SELECT d.doc_id, d.total_len, d.view_text, d.record_json
       FROM ha_kb_documents d
       WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.policy_epoch=$3
         AND (cardinality($4::text[])=0 OR d.readers && $4::text[])
         AND ($5::boolean = false OR cardinality(d.allowed_readers)=0 OR d.allowed_readers && $6::text[])
         AND ($7::boolean = true OR d.status = 'active')
         AND ($8::text IS NULL OR d.domain = $8::text)
         AND ($9::text IS NULL OR $9::text = ANY(d.tags))
     ),
     matched_docs AS (
       SELECT p.doc_id
       FROM ha_kb_search_terms p
       JOIN eligible e ON e.doc_id = p.doc_id
       WHERE p.tenant_id=$1 AND p.project_id=$2 AND p.policy_epoch=$3
         AND (cardinality($4::text[])=0 OR p.readers && $4::text[])
         AND p.term_key = ANY($10::text[])
         AND p.term = ANY($11::text[])
       GROUP BY p.doc_id
       HAVING COUNT(DISTINCT p.term_key) = $12
     )
     SELECT e.doc_id, e.total_len, e.view_text, e.record_json,
            p.term_key, p.tf_title, p.tf_aliases, p.tf_summary, p.tf_body
     FROM matched_docs m
     JOIN eligible e ON e.doc_id = m.doc_id
     JOIN ha_kb_search_terms p
       ON p.tenant_id=$1 AND p.project_id=$2 AND p.policy_epoch=$3
      AND p.doc_id = m.doc_id
      AND p.term_key = ANY($10::text[])
      AND p.term = ANY($11::text[])`,
    [
      scope.tenantId,
      scope.projectId,
      scope.policyEpoch,
      [...readers],
      enforceAcl,
      aclPrincipals,
      includeArchived,
      query.domain ?? null,
      query.tag ?? null,
      termKeys,
      rawTerms,
      termKeys.length,
    ],
  );

  const grouped = new Map<
    string,
    {
      readonly totalLen: number;
      readonly viewText: string;
      readonly recordJson: string;
      readonly terms: Array<{
        readonly docFreq: number;
        readonly tfTitle: number;
        readonly tfAliases: number;
        readonly tfSummary: number;
        readonly tfBody: number;
      }>;
    }
  >();

  for (const row of matchedPostings.rows) {
    let bucket = grouped.get(row.doc_id);
    if (!bucket) {
      bucket = {
        totalLen: Number(row.total_len),
        viewText: row.view_text,
        recordJson: row.record_json,
        terms: [],
      };
      grouped.set(row.doc_id, bucket);
    }
    bucket.terms.push({
      docFreq: dfByKey.get(row.term_key) ?? 1,
      tfTitle: Number(row.tf_title),
      tfAliases: Number(row.tf_aliases),
      tfSummary: Number(row.tf_summary),
      tfBody: Number(row.tf_body),
    });
  }

  const scored = [...grouped.entries()]
    .map(([docId, bucket]) => ({
      docId,
      bucket,
      score: computeTieredBm25Score({
        corpusSize,
        avgDocLength,
        docTotalLength: bucket.totalLen,
        terms: bucket.terms,
      }),
    }))
    .sort((left, right) => right.score - left.score || left.docId.localeCompare(right.docId))
    .slice(0, limit);

  return scored.map(({ bucket, score }) => {
    const record = JSON.parse(bucket.recordJson) as KbDocumentRecord;
    const location = locateKbSearchHit({
      manifest: record.manifest,
      viewMarkdown: bucket.viewText,
      queryTerms: rawTerms,
    });
    return {
      bundle: record,
      score,
      matchedFields: location.matchedFields,
      hitHeading: location.hitHeading,
      hitLine: location.hitLine,
      hitPage: location.hitPage,
    };
  });
}

export interface PgKbDocumentQueries {
  readonly readKbDocuments: (query: KbDocumentQuery) => Promise<KbDocumentRead>;
  readonly searchKbDocuments: (query: KbDocumentSearchQuery) => Promise<KbDocumentSearchRead>;
}

export function pgKbDocumentQueries(options: {
  readonly pool: Pool;
  readonly scope: PostgresScopeClaims & { readonly readers?: readonly string[] };
  readonly repoId: string;
}): PgKbDocumentQueries {
  const scope = options.scope,
    readers = [...(scope.readers ?? [])],
    valueScope = { ...scope, readers };
  return {
    readKbDocuments: (query) =>
      withPostgresTransaction(
        options.pool,
        async (client) => {
          const cut = await readCutInTransaction(client, scope, readers, options.repoId);
          if (cut.status !== "ready" || !(await kbDocumentModelCurrent(client, scope)))
            return { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
          const base = { status: "ready" as const, watermark: cut.watermark, sourceRevision: cut.sourceRevision };
          if (query.by === "list") return { ...base, ...(await readList(client, scope, readers, query)) };
          if (query.by === "relation-targets")
            return { ...base, ...(await readRelationTargets(client, scope, readers, query)) };
          const record = await getPgProjectionValue<KbDocumentRecord>(client, valueScope, MODEL, query.docId, OWNER);
          const allowed =
            record !== null && isKbDocumentAllowedForPrincipals(record.manifest.allowedReaders, query.aclPrincipals)
              ? [record]
              : [];
          return { ...base, records: allowed, nextCursor: null };
        },
        scope,
        { isolationLevel: "repeatable read" },
      ),
    searchKbDocuments: (query) =>
      withPostgresTransaction(
        options.pool,
        async (client) => {
          const cut = await readCutInTransaction(client, scope, readers, options.repoId);
          if (cut.status !== "ready" || !(await kbDocumentModelCurrent(client, scope)))
            return { status: "pending", watermark: cut.watermark, sourceRevision: cut.sourceRevision };
          const hits = await searchDocumentsInTransaction(client, scope, readers, query);
          return { status: "ready", watermark: cut.watermark, sourceRevision: cut.sourceRevision, hits };
        },
        scope,
        { isolationLevel: "repeatable read" },
      ),
  };
}
