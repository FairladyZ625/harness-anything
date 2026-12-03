import { hash } from "node:crypto";
import { assertPgDecisionReadReady, finishPgDecisionReadBackfill } from "./pg-decision-read-status.ts";
import type { PoolClient } from "pg";
import type { DecisionDocumentState } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import { decisionDocumentProse } from "@harness-anything/kernel/internal/domain/decision-event.ts";
import type {
  DocumentState,
  PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type { EntityRelationRecord } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type { PgProjectionScope } from "./pg-task-event-materialize.ts";
import { unicode61Positions, phraseMatches } from "./pg-text-search.ts";
import { projectPgDecisionListReview } from "./pg-decision-review-summary.ts";
import { pgDecisionRelation, type PgDecisionReviewSummary } from "./pg-decision-reads.ts";
import {
  changedDecisionDocuments,
  changedDecisionEvidenceRelations,
  projectDecisionListReview,
} from "../projection/decision-projection-documents.ts";
import { getClientDialectCapabilities, type PgDialectCapabilities } from "../postgres/dialect.ts";
import type { ContentBlobStore } from "../postgres/content-blob-store.ts";
import { resolvePgContentBlobRow } from "../postgres/pg-blob-read.ts";

const REBUILD_DECISION_BATCH_SIZE = 64;
const TERM_BATCH_CHUNK_SIZE = 5_000;
const POSITION_INSERT_CHUNK_SIZE = 5_000;
const EMPTY_READERS: readonly string[] = Object.freeze([]);

interface DecisionBodyRow {
  readonly body: Buffer;
  readonly repo_id: string;
  readonly head_readers: readonly string[];
  readonly blob_readers: readonly string[];
}

interface RawDecisionBodyRow {
  readonly sha256: string;
  readonly size: string | number;
  readonly body: Buffer | null;
  readonly storage_backend: string | null;
  readonly repo_id: string;
  readonly head_readers: readonly string[];
  readonly blob_readers: readonly string[];
}

async function resolveDecisionBodyRows<Row extends RawDecisionBodyRow>(
  rows: readonly Row[],
  scope: PgProjectionScope,
  blobStore?: ContentBlobStore,
): Promise<readonly (Omit<Row, "body"> & { readonly body: Buffer })[]> {
  const resolved: (Omit<Row, "body"> & { readonly body: Buffer })[] = [];
  for (const row of rows) {
    const bytes = await resolvePgContentBlobRow(row, scope, blobStore);
    resolved.push({
      ...row,
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    });
  }
  return resolved;
}

interface PendingPosting {
  readonly term: string;
  readonly decisionId: string;
  readonly repoId: string;
  readonly columnId: number;
  readonly position: number;
  readonly readers: readonly string[];
  readonly headReaders: readonly string[];
  readonly blobReaders: readonly string[];
}

interface TermSlotEntry {
  readonly termKey: string;
  readonly termSlot: string;
  readonly termSlotNum: bigint;
}

interface ResolvedPosting {
  readonly termKey: string;
  readonly termSlot: string;
  readonly termSlotNum: bigint;
  readonly decisionId: string;
  readonly repoId: string;
  readonly columnId: number;
  readonly position: number;
}

interface PostingAclGroup {
  readonly readers: readonly string[];
  readonly headReaders: readonly string[];
  readonly blobReaders: readonly string[];
  readonly rows: ResolvedPosting[];
}

function md5Hex(term: string): string {
  return hash("md5", term, "hex");
}

function decisionDocumentPath(decisionId: string): string {
  return `decisions/decision-${decisionId}/decision.md`;
}

function decisionSearchPostings(
  decisionId: string,
  value: DecisionDocumentState,
  readers: readonly string[],
  bodies: readonly DecisionBodyRow[],
): PendingPosting[] {
  const postings: PendingPosting[] = [];
  for (const p of unicode61Positions([
    value.title,
    value.question,
    [...value.chosen, ...value.rejected].map((v) => v.text).join(" "),
    value.claims.map((v) => v.text).join(" "),
  ])) {
    postings.push({
      term: p.term,
      decisionId,
      repoId: "",
      columnId: p.column,
      position: p.offset,
      readers,
      headReaders: EMPTY_READERS,
      blobReaders: EMPTY_READERS,
    });
  }
  for (const doc of bodies) {
    for (const p of unicode61Positions([decisionDocumentProse(doc.body.toString("utf8"))])) {
      postings.push({
        term: p.term,
        decisionId,
        repoId: doc.repo_id,
        columnId: 4,
        position: p.offset,
        readers,
        headReaders: doc.head_readers,
        blobReaders: doc.blob_readers,
      });
    }
  }
  return postings;
}

async function insertSearchTerms(
  client: PoolClient,
  keys: readonly [string, string, number],
  capabilities: PgDialectCapabilities,
  terms: readonly (readonly [term: string, termKey: string])[],
  deduplicateExisting: boolean,
): Promise<{ readonly term: string; readonly term_key: string; readonly term_slot: string }[]> {
  if (terms.length === 0) return [];
  const notExistsSql = deduplicateExisting
    ? ` WHERE NOT EXISTS (SELECT 1 FROM ha_search_terms d WHERE d.tenant_id=$1 AND d.project_id=$2
        AND d.policy_epoch=$3 AND d.term_key=t.term_key AND d.term=t.term)`
    : "";
  const inserted: { readonly term: string; readonly term_key: string; readonly term_slot: string }[] = [];
  for (let offset = 0; offset < terms.length; offset += TERM_BATCH_CHUNK_SIZE) {
    const chunk = terms.slice(offset, offset + TERM_BATCH_CHUNK_SIZE);
    const result = capabilities.supportsWithOrdinality
      ? await client.query<{ readonly term: string; readonly term_key: string; readonly term_slot: string }>(
          `INSERT INTO ha_search_terms(tenant_id,project_id,policy_epoch,term_key,term)
           SELECT $1,$2,$3,t.term_key,t.term
           FROM unnest($4::text[],$5::text[]) AS t(term_key,term)${notExistsSql}
           RETURNING term,term_key,term_slot::text AS term_slot`,
          [...keys, chunk.map(([, termKey]) => termKey), chunk.map(([term]) => term)],
        )
      : await client.query<{ readonly term: string; readonly term_key: string; readonly term_slot: string }>(
          `INSERT INTO ha_search_terms(tenant_id,project_id,policy_epoch,term_key,term)
           SELECT $1,$2,$3,t.term_key,t.term
           FROM (SELECT v->>'k' AS term_key,v->>'t' AS term FROM jsonb_array_elements($4::jsonb) v) t${notExistsSql}
           RETURNING term,term_key,term_slot::text AS term_slot`,
          [...keys, JSON.stringify(chunk.map(([term, termKey]) => ({ k: termKey, t: term })))],
        );
    for (const row of result.rows) inserted.push(row);
  }
  return inserted;
}

async function resolveSearchTermSlots(
  client: PoolClient,
  keys: readonly [string, string, number],
  distinctTerms: ReadonlyMap<string, string>,
): Promise<Map<string, TermSlotEntry>> {
  const resolved = new Map<string, TermSlotEntry>(),
    termKeys = [...new Set(distinctTerms.values())];
  for (let offset = 0; offset < termKeys.length; offset += TERM_BATCH_CHUNK_SIZE) {
    const chunk = termKeys.slice(offset, offset + TERM_BATCH_CHUNK_SIZE);
    const rows = await client.query<{
      readonly term: string;
      readonly term_key: string;
      readonly term_slot: string;
    }>(
      `SELECT term,term_key,MIN(term_slot)::text AS term_slot
       FROM ha_search_terms
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND term_key=ANY($4::text[])
       GROUP BY term,term_key`,
      [...keys, chunk],
    );
    for (const row of rows.rows) {
      if (distinctTerms.has(row.term)) {
        resolved.set(row.term, {
          termKey: row.term_key,
          termSlot: row.term_slot,
          termSlotNum: BigInt(row.term_slot),
        });
      }
    }
  }
  return resolved;
}

function compareResolvedPostingPk(left: ResolvedPosting, right: ResolvedPosting): number {
  if (left.termKey !== right.termKey) return left.termKey < right.termKey ? -1 : 1;
  if (left.termSlotNum !== right.termSlotNum) return left.termSlotNum < right.termSlotNum ? -1 : 1;
  if (left.decisionId !== right.decisionId) return left.decisionId < right.decisionId ? -1 : 1;
  if (left.repoId !== right.repoId) return left.repoId < right.repoId ? -1 : 1;
  if (left.columnId !== right.columnId) return left.columnId - right.columnId;
  return left.position - right.position;
}

async function insertDecisionPositions(
  client: PoolClient,
  keys: readonly [string, string, number],
  capabilities: PgDialectCapabilities,
  postings: readonly PendingPosting[],
  termSlots: ReadonlyMap<string, TermSlotEntry>,
): Promise<void> {
  if (postings.length === 0) return;
  const groups = new Map<string, PostingAclGroup>();
  for (const posting of postings) {
    const slot = termSlots.get(posting.term);
    if (!slot) throw new Error(`Missing ha_search_terms slot for decision search token "${posting.term}"`);
    const groupKey = JSON.stringify([posting.readers, posting.headReaders, posting.blobReaders]);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        readers: posting.readers,
        headReaders: posting.headReaders,
        blobReaders: posting.blobReaders,
        rows: [],
      };
      groups.set(groupKey, group);
    }
    group.rows.push({
      termKey: slot.termKey,
      termSlot: slot.termSlot,
      termSlotNum: slot.termSlotNum,
      decisionId: posting.decisionId,
      repoId: posting.repoId,
      columnId: posting.columnId,
      position: posting.position,
    });
  }
  for (const group of groups.values()) {
    group.rows.sort(compareResolvedPostingPk);
    for (let offset = 0; offset < group.rows.length; offset += POSITION_INSERT_CHUNK_SIZE) {
      const chunk = group.rows.slice(offset, offset + POSITION_INSERT_CHUNK_SIZE);
      if (capabilities.supportsWithOrdinality) {
        const termKeys: string[] = [],
          slots: string[] = [],
          decisionIds: string[] = [],
          columnIds: number[] = [],
          positions: number[] = [],
          repoIds: string[] = [];
        for (const row of chunk) {
          termKeys.push(row.termKey);
          slots.push(row.termSlot);
          decisionIds.push(row.decisionId);
          columnIds.push(row.columnId);
          positions.push(row.position);
          repoIds.push(row.repoId);
        }
        await client.query(
          `INSERT INTO ha_decision_positions
            (tenant_id,project_id,policy_epoch,readers,term_key,term_slot,decision_id,column_id,position,repo_id,head_readers,blob_readers)
           SELECT $1,$2,$3,$4::text[],p.term_key,p.term_slot,p.decision_id,p.column_id,p.position,p.repo_id,$5::text[],$6::text[]
           FROM unnest($7::text[],$8::bigint[],$9::text[],$10::smallint[],$11::integer[],$12::text[])
             AS p(term_key,term_slot,decision_id,column_id,position,repo_id)`,
          [
            ...keys,
            group.readers,
            group.headReaders,
            group.blobReaders,
            termKeys,
            slots,
            decisionIds,
            columnIds,
            positions,
            repoIds,
          ],
        );
      } else {
        await client.query(
          `INSERT INTO ha_decision_positions
            (tenant_id,project_id,policy_epoch,readers,term_key,term_slot,decision_id,column_id,position,repo_id,head_readers,blob_readers)
           SELECT $1,$2,$3,$4::text[],v->>'k',(v->>'s')::bigint,v->>'d',(v->>'c')::smallint,(v->>'p')::integer,v->>'r',$5::text[],$6::text[]
           FROM jsonb_array_elements($7::jsonb) v`,
          [
            ...keys,
            group.readers,
            group.headReaders,
            group.blobReaders,
            JSON.stringify(
              chunk.map((row) => ({
                k: row.termKey,
                s: row.termSlot,
                d: row.decisionId,
                c: row.columnId,
                p: row.position,
                r: row.repoId,
              })),
            ),
          ],
        );
      }
    }
  }
}

async function analyzeDecisionSearchTables(client: PoolClient, capabilities: PgDialectCapabilities): Promise<void> {
  if (capabilities.engine !== "postgresql") return;
  await client.query("ANALYZE ha_search_terms, ha_decision_positions");
}

export async function projectPgDecisionReads(
  client: PoolClient,
  scope: PgProjectionScope,
  event: PersistedCanonicalEventV1,
  blobStore?: ContentBlobStore,
): Promise<void> {
  const documentOwners = changedDecisionDocuments(event);
  for (const id of documentOwners) await refreshPgDecisionSearch(client, scope, id, true, blobStore);

  const relationIds = changedDecisionEvidenceRelations(event);
  if (relationIds.length === 0) return;
  const edges = await client.query<{ readonly id: string }>(
    `SELECT DISTINCT split_part(source_ref,'/',2) AS id FROM ha_relations
      WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND relation_id=ANY($4::text[])
      AND source_ref LIKE 'decision/%' AND relation_type IN ('evidenced-by','refuted-by')`,
    [scope.tenantId, scope.projectId, scope.policyEpoch, relationIds],
  );
  for (const { id } of edges.rows)
    if (!documentOwners.has(id)) await refreshPgDecisionSearch(client, scope, id, false, blobStore);
}

/** Called only by projection writes/management backfill, inside their existing transaction. */
export async function refreshPgDecisionSearch(
  client: PoolClient,
  scope: PgProjectionScope,
  id: string,
  withSearch = true,
  blobStore?: ContentBlobStore,
): Promise<void> {
  const keys: readonly [string, string, number] = [scope.tenantId, scope.projectId, scope.policyEpoch],
    decision = (
      await client.query<{ value: DecisionDocumentState; readers: string[] }>(
        "SELECT value,readers FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4 FOR UPDATE",
        [...keys, id],
      )
    ).rows[0];
  if (!decision) return;
  const review = await projectPgDecisionListReview(client, scope, id, decision.value);
  if (withSearch) await refreshSearchPositions(client, scope, id, decision, blobStore);
  await client.query(
    `UPDATE ha_decisions SET search_ready=search_ready OR $5,review_summary=$6::jsonb,
        list_summary=COALESCE(list_summary,ha_decision_list_summary(value))
      WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4`,
    [...keys, id, withSearch, JSON.stringify(review)],
  );
}

async function refreshSearchPositions(
  client: PoolClient,
  scope: PgProjectionScope,
  id: string,
  decision: { readonly value: DecisionDocumentState; readonly readers: string[] },
  blobStore?: ContentBlobStore,
): Promise<void> {
  const keys: readonly [string, string, number] = [scope.tenantId, scope.projectId, scope.policyEpoch],
    rawBody = (
      await client.query<RawDecisionBodyRow>(
        `SELECT blob.sha256,blob.size,blob.body,blob.storage_backend,head.repo_id,head.readers AS head_readers,blob.readers AS blob_readers FROM ha_document_heads head
      JOIN ha_content_blobs blob ON blob.tenant_id=head.tenant_id AND blob.project_id=head.project_id AND blob.sha256=head.sha256
      WHERE head.tenant_id=$1 AND head.project_id=$2 AND head.policy_epoch=$3 AND head.path=$4`,
        [...keys, decisionDocumentPath(id)],
      )
    ).rows,
    body = await resolveDecisionBodyRows(rawBody, scope, blobStore),
    postings = decisionSearchPostings(id, decision.value, decision.readers, body);
  await client.query(
    "DELETE FROM ha_decision_positions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4",
    [...keys, id],
  );
  if (postings.length === 0) return;
  const distinctTerms = new Map<string, string>();
  for (const posting of postings) {
    if (!distinctTerms.has(posting.term)) distinctTerms.set(posting.term, md5Hex(posting.term));
  }
  const capabilities = getClientDialectCapabilities(client);
  // Tokens are identified by surrogate slots, not the digest. Concurrent initial
  // insertion may leave two equivalent dictionary entries; both remain valid and
  // readers union their postings. No shared hot-word row is locked or rewritten.
  await insertSearchTerms(client, keys, capabilities, [...distinctTerms.entries()], true);
  const termSlots = await resolveSearchTermSlots(client, keys, distinctTerms);
  await insertDecisionPositions(client, keys, capabilities, postings, termSlots);
}

interface RebuildDecisionRow {
  readonly decision_id: string;
  readonly value: DecisionDocumentState;
  readonly readers: string[];
}

/** Bulk rebuild for all surviving decisions in a scope inside an existing rebuild transaction. */
export async function rebuildPgDecisionSearchAll(
  client: PoolClient,
  scope: PgProjectionScope,
  options: { readonly assumeEmpty?: boolean; readonly blobStore?: ContentBlobStore } = {},
): Promise<void> {
  const keys: [string, string, number] = [scope.tenantId, scope.projectId, scope.policyEpoch],
    capabilities = getClientDialectCapabilities(client),
    termSlots = new Map<string, TermSlotEntry>();
  if (!options.assumeEmpty) {
    await client.query(
      "DELETE FROM ha_decision_positions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3",
      keys,
    );
    const existingTerms = await client.query<{
      readonly term: string;
      readonly term_key: string;
      readonly term_slot: string;
    }>(
      `SELECT term,term_key,MIN(term_slot)::text AS term_slot
       FROM ha_search_terms
       WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
       GROUP BY term,term_key`,
      keys,
    );
    for (const row of existingTerms.rows) {
      termSlots.set(row.term, {
        termKey: row.term_key,
        termSlot: row.term_slot,
        termSlotNum: BigInt(row.term_slot),
      });
    }
  }
  let afterDecisionId: string | null = null,
    processedAny = false;
  for (;;) {
    const page = await client.query<RebuildDecisionRow>(
      afterDecisionId === null
        ? `SELECT decision_id,value,readers FROM ha_decisions
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           ORDER BY decision_id LIMIT $4`
        : `SELECT decision_id,value,readers FROM ha_decisions
           WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id>$4
           ORDER BY decision_id LIMIT $5`,
      afterDecisionId === null
        ? [...keys, REBUILD_DECISION_BATCH_SIZE]
        : [...keys, afterDecisionId, REBUILD_DECISION_BATCH_SIZE],
    );
    const decisions: readonly RebuildDecisionRow[] = page.rows;
    if (decisions.length === 0) break;
    processedAny = true;
    const paths = decisions.map((row) => decisionDocumentPath(row.decision_id));
    const docRows = await client.query<{ readonly entity_id: string; readonly model: string; readonly value: string }>(
        `SELECT entity_id,model,value FROM ha_projection_values
         WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
           AND model IN ('document','document-history') AND owner_id='' AND entity_id=ANY($4::text[])`,
        [...keys, paths],
      ),
      rawBodyRows = await client.query<RawDecisionBodyRow & { readonly path: string }>(
        `SELECT head.path,blob.sha256,blob.size,blob.body,blob.storage_backend,head.repo_id,head.readers AS head_readers,blob.readers AS blob_readers
         FROM ha_document_heads head
         JOIN ha_content_blobs blob
           ON blob.tenant_id=head.tenant_id AND blob.project_id=head.project_id AND blob.sha256=head.sha256
         WHERE head.tenant_id=$1 AND head.project_id=$2 AND head.policy_epoch=$3 AND head.path=ANY($4::text[])`,
        [...keys, paths],
      ),
      bodyRows = await resolveDecisionBodyRows(rawBodyRows.rows, scope, options.blobStore);
    const docByPath = new Map<string, { readonly model: string; readonly value: string }>();
    for (const row of docRows.rows) {
      const previous = docByPath.get(row.entity_id);
      if (!previous || row.model < previous.model) docByPath.set(row.entity_id, row);
    }
    const rootsWithDoc: string[] = [];
    for (const row of decisions) {
      if (docByPath.has(decisionDocumentPath(row.decision_id))) rootsWithDoc.push(`decision/${row.decision_id}`);
    }
    const relationsByRoot = new Map<string, EntityRelationRecord[]>();
    if (rootsWithDoc.length > 0) {
      const edgeRows = await client.query<{ readonly root: string; readonly value: Record<string, unknown> }>(
        capabilities.supportsLateralJoin
          ? `SELECT requested.root,edge.value FROM unnest($4::text[]) AS requested(root)
             CROSS JOIN LATERAL (
               SELECT relation_id,value FROM ha_relations
               WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
                 AND relation_type IN ('evidenced-by','refuted-by') AND source_ref=requested.root
               UNION ALL
               SELECT relation_id,value FROM ha_relations
               WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
                 AND relation_type IN ('evidenced-by','refuted-by')
                 AND source_ref COLLATE "C">=(requested.root || '/') COLLATE "C"
                 AND source_ref COLLATE "C"<(requested.root || '0') COLLATE "C"
             ) edge ORDER BY edge.relation_id`
          : `SELECT edge.root,edge.value FROM (
               SELECT requested.root,r.relation_id,r.value FROM unnest($4::text[]) AS requested(root)
               JOIN ha_relations r ON r.tenant_id=$1 AND r.project_id=$2 AND r.policy_epoch=$3
                 AND r.relation_type IN ('evidenced-by','refuted-by') AND r.source_ref=requested.root
               UNION ALL
               SELECT requested.root,r.relation_id,r.value FROM unnest($4::text[]) AS requested(root)
               JOIN ha_relations r ON r.tenant_id=$1 AND r.project_id=$2 AND r.policy_epoch=$3
                 AND r.relation_type IN ('evidenced-by','refuted-by')
                 AND r.source_ref COLLATE "C">=(requested.root || '/') COLLATE "C"
                 AND r.source_ref COLLATE "C"<(requested.root || '0') COLLATE "C"
             ) edge ORDER BY edge.relation_id`,
        [...keys, rootsWithDoc],
      );
      for (const row of edgeRows.rows) {
        let bucket = relationsByRoot.get(row.root);
        if (!bucket) relationsByRoot.set(row.root, (bucket = []));
        bucket.push(pgDecisionRelation(row.value));
      }
    }
    const bodiesByPath = new Map<string, DecisionBodyRow[]>();
    for (const row of bodyRows) {
      let bucket = bodiesByPath.get(row.path);
      if (!bucket) bodiesByPath.set(row.path, (bucket = []));
      bucket.push(row);
    }
    const batchPostings: PendingPosting[] = [],
      missingTerms = new Map<string, string>(),
      reviewUpdates: { readonly decision_id: string; readonly review_summary: PgDecisionReviewSummary }[] = [];
    for (const row of decisions) {
      const docPath = decisionDocumentPath(row.decision_id),
        docEntry = docByPath.get(docPath);
      let reviewSummary: PgDecisionReviewSummary;
      if (!docEntry) {
        reviewSummary = { review: null, blobSha256: null, evidenceCount: 0 };
      } else {
        const document = JSON.parse(docEntry.value) as DocumentState,
          relations = relationsByRoot.get(`decision/${row.decision_id}`) ?? [];
        reviewSummary = {
          review: projectDecisionListReview(
            {
              ...row.value,
              reviews: row.value.reviews ?? [],
              reviewResponses: row.value.reviewResponses ?? [],
              reviewOverrides: row.value.reviewOverrides ?? [],
              relations,
            },
            decisionDocumentProse(document.body),
          ),
          blobSha256: document.blobSha256,
          evidenceCount: relations.length,
        };
      }
      reviewUpdates.push({ decision_id: row.decision_id, review_summary: reviewSummary });
      const decisionPostings = decisionSearchPostings(
        row.decision_id,
        row.value,
        row.readers,
        bodiesByPath.get(docPath) ?? [],
      );
      for (const posting of decisionPostings) {
        batchPostings.push(posting);
        if (!termSlots.has(posting.term) && !missingTerms.has(posting.term)) {
          missingTerms.set(posting.term, md5Hex(posting.term));
        }
      }
    }
    if (missingTerms.size > 0) {
      const inserted = await insertSearchTerms(client, keys, capabilities, [...missingTerms.entries()], false);
      for (const row of inserted) {
        termSlots.set(row.term, {
          termKey: row.term_key,
          termSlot: row.term_slot,
          termSlotNum: BigInt(row.term_slot),
        });
      }
    }
    await insertDecisionPositions(client, keys, capabilities, batchPostings, termSlots);
    if (capabilities.supportsExtendedJsonb) {
      await client.query(
        `UPDATE ha_decisions AS d
         SET search_ready=true,
             review_summary=batch.review_summary,
             list_summary=COALESCE(d.list_summary,ha_decision_list_summary(d.value))
         FROM jsonb_to_recordset($4::jsonb) AS batch(decision_id text, review_summary jsonb)
         WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.policy_epoch=$3
           AND d.decision_id=batch.decision_id`,
        [...keys, JSON.stringify(reviewUpdates)],
      );
    } else {
      for (const update of reviewUpdates) {
        await client.query(
          `UPDATE ha_decisions SET search_ready=true,review_summary=$5::jsonb,
              list_summary=COALESCE(list_summary,ha_decision_list_summary(value))
            WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND decision_id=$4`,
          [...keys, update.decision_id, JSON.stringify(update.review_summary)],
        );
      }
    }
    afterDecisionId = decisions.at(-1)!.decision_id;
    if (decisions.length < REBUILD_DECISION_BATCH_SIZE) break;
  }
  if (processedAny) await analyzeDecisionSearchTables(client, capabilities);
}

/** Each transaction locks at most 64 owners; processed=0 is the termination signal. */
export async function backfillPgDecisionSearchPage(
  client: PoolClient,
  scope: PgProjectionScope,
): Promise<{ readonly processed: number; readonly done: boolean }> {
  const pending = await client.query<{ decision_id: string; search_ready: boolean }>(
    `SELECT decision_id,search_ready FROM ha_decisions WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3
      AND (NOT search_ready OR review_summary IS NULL OR list_summary IS NULL)
      ORDER BY decision_id LIMIT 64 FOR UPDATE`,
    [scope.tenantId, scope.projectId, scope.policyEpoch],
  );
  for (const row of pending.rows) await refreshPgDecisionSearch(client, scope, row.decision_id, !row.search_ready);
  return {
    processed: pending.rows.length,
    done: pending.rows.length === 0 && (await finishPgDecisionReadBackfill(client, scope)),
  };
}

export async function searchPgDecisionIds(
  client: PoolClient,
  scope: PgProjectionScope,
  query: string,
  repoId: string,
): Promise<readonly string[]> {
  const keys = [scope.tenantId, scope.projectId, scope.policyEpoch],
    readers = [...(scope.readers ?? [])];
  await assertPgDecisionReadReady(client, scope, "search");
  const terms = unicode61Positions([query]).map((p) => p.term);
  if (terms.length === 0) return [];
  const result = await client.query<{ id: string; term: string; column: number; offset: number }>(
    `WITH requested AS MATERIALIZED (SELECT DISTINCT unnest($4::text[]) AS term),
      words AS MATERIALIZED (
        SELECT r.term,d.term_key,d.term_slot AS slot FROM requested r JOIN ha_search_terms d
          ON d.tenant_id=$1 AND d.project_id=$2 AND d.policy_epoch=$3 AND d.term_key=md5(r.term) AND d.term=r.term)
      SELECT p.decision_id AS id,w.term,p.column_id AS column,p.position AS offset
      FROM words w JOIN ha_decision_positions p ON p.tenant_id=$1 AND p.project_id=$2 AND p.policy_epoch=$3
        AND p.term_key=w.term_key AND p.term_slot=w.slot
      WHERE (p.column_id<>4 OR p.repo_id=$6) AND (cardinality($5::text[])=0 OR (p.readers && $5::text[]
        AND (p.column_id<>4 OR (p.head_readers && $5::text[] AND p.blob_readers && $5::text[]))))`,
    [...keys, [...new Set(terms)], readers, repoId],
  );
  return phraseMatches(terms, result.rows);
}
