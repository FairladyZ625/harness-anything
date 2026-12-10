// Shared KB document read model & FTS5 search index (dec_D75C5F36D3E0C4D2346D4B3961 CH1/CH2):
// the kernel bundle reducer folded over accepted `kb-document-event/v1` events with an incremental
// document-level SQLite FTS5 tiered BM25 index (title=4 > aliases=3 > summary=2 > body=1).
// Derived state only: any cache built before these tables existed, or by another model version,
// is refolded from event rows on open.
import type { DatabaseSync } from "node:sqlite";
import { KB_DOC_ID_PATTERN } from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  KB_BM25_WEIGHTS,
  KB_DOCUMENT_MODEL_VERSION,
  buildKbFtsMatchQuery,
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
  tokenizeKbQueryTerms,
  type KbDocumentEventV1,
  type KbDocumentQuery,
  type KbDocumentRead,
  type KbDocumentRecord,
  type KbDocumentSearchQuery,
  type KbDocumentSearchRead,
  type KbSearchBackendHit,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";
import { hydrateEventsByRevisions, type BatchEventsByRevisionsReader } from "./rebuildable-task-projection-sql.ts";
import { prepareQuery, queryRows, runSql, transaction } from "./rebuildable-task-projection-sql.ts";

const KB_DOCUMENT_TABLES = ["kb_fts", "kb_document", "kb_document_cursor", "kb_links"] as const;
const CATCH_UP_BATCH = 512;
const kbEventTypeSql = kbDocumentEventTypes.map((type) => `'${type}'`).join(",");
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export const KB_DOCUMENT_TABLES_SQL = `
    /* @gate-identity state-store/task.projection.kb_document */ CREATE TABLE IF NOT EXISTS kb_document (
      doc_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      domain TEXT NOT NULL,
      revision INTEGER NOT NULL,
      workspace_revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      readers_json TEXT NOT NULL DEFAULT '[]',
      view_text TEXT NOT NULL DEFAULT '',
      record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_document_status_domain
      ON kb_document(status, domain, doc_id);
    CREATE INDEX IF NOT EXISTS kb_document_domain
      ON kb_document(domain, doc_id);
    /* @gate-identity state-store/task.projection.kb_links */ CREATE TABLE IF NOT EXISTS kb_links (
      source_doc_id TEXT NOT NULL,
      target_doc_id TEXT,
      target_ref TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      label TEXT,
      PRIMARY KEY(source_doc_id, target_ref, relation_type)
    );
    CREATE INDEX IF NOT EXISTS kb_links_target_doc ON kb_links(target_doc_id, source_doc_id);
    CREATE INDEX IF NOT EXISTS kb_links_target_ref ON kb_links(target_ref, source_doc_id);
    /* @gate-identity state-store/task.projection.kb_fts */ CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
      doc_id UNINDEXED,
      title,
      aliases,
      summary,
      body,
      tokenize='unicode61 remove_diacritics 2'
    );
    /* @gate-identity state-store/task.projection.kb_document_cursor */ CREATE TABLE IF NOT EXISTS kb_document_cursor (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      revision INTEGER NOT NULL,
      model_version INTEGER NOT NULL
    );`;

function decodeViewMarkdown(viewSha256: string, readBlob?: EventStreamPort["readContentBlob"]): string {
  if (!readBlob) return "";
  const bytes = readBlob(viewSha256);
  if (bytes === null) return "";
  return utf8Decoder.decode(bytes);
}

/** Fold one accepted canonical KB event; runs inside the SQLite projection event transaction. */
export function projectKbDocumentEvent(
  db: DatabaseSync,
  event: { readonly schema: string; readonly type: string },
  readBlob?: EventStreamPort["readContentBlob"],
): void {
  if (!isKbDocumentEvent(event)) return;
  const input = event as KbDocumentEventV1,
    existing = readExistingKbRow(db, input.payload.docId),
    next = reduceKbDocumentEvent(existing, input),
    viewMarkdown = decodeViewMarkdown(next.view.sha256, readBlob);
  writeKbRow(db, next, viewMarkdown);
  replaceKbLinks(db, next);
  runSql(
    db,
    `INSERT INTO kb_document_cursor(singleton, revision, model_version) VALUES (1, ?, ?)
     ON CONFLICT(singleton) DO UPDATE SET revision = max(revision, excluded.revision),
       model_version = excluded.model_version`,
    input.workspaceRevision,
    KB_DOCUMENT_MODEL_VERSION,
  );
}

function relationTargetDocId(target: string): string | null {
  const docId = target.startsWith("kb/") ? target.slice(3) : target;
  return KB_DOC_ID_PATTERN.test(docId) ? docId : null;
}

export function replaceKbLinks(db: DatabaseSync, record: KbDocumentRecord): void {
  runSql(db, "DELETE FROM kb_links WHERE source_doc_id = ?", record.docId);
  const links: Array<{
    readonly targetDocId: string | null;
    readonly targetRef: string;
    readonly relationType: string;
    readonly label: string | null;
  }> = (record.manifest.relations ?? []).map((relation) => ({
    targetDocId: relationTargetDocId(relation.target),
    targetRef: relation.target,
    relationType: relation.type,
    label: relation.label ?? null,
  }));
  if (record.manifest.supersededBy) {
    links.push({
      targetDocId: relationTargetDocId(record.manifest.supersededBy),
      targetRef: record.manifest.supersededBy,
      relationType: "superseded_by",
      label: null,
    });
  }
  for (const link of links) {
    runSql(
      db,
      "INSERT OR IGNORE INTO kb_links(source_doc_id,target_doc_id,target_ref,relation_type,label) VALUES(?,?,?,?,?)",
      record.docId,
      link.targetDocId,
      link.targetRef,
      link.relationType,
      link.label,
    );
  }
}

/** Refold KB document events this cache holds but has not folded: O(unfolded KB events). */
export function catchUpKbDocuments(
  db: DatabaseSync,
  onProgress?: (progress: { applied: number; total: number }) => void,
  readEventsByRevisions?: BatchEventsByRevisionsReader,
  readBlob?: EventStreamPort["readContentBlob"],
): void {
  ensureKbDocumentModel(db);
  let applied = 0,
    total = 0;
  for (;;) {
    const after = kbFoldedThrough(db),
      revisions = queryRows<{ readonly workspace_revision: number }>(
        db,
        `SELECT s.workspace_revision FROM event_summary s
         WHERE s.event_type IN (${kbEventTypeSql}) AND s.workspace_revision > ?
         ORDER BY s.workspace_revision LIMIT ${CATCH_UP_BATCH}`,
        after,
      ).map(({ workspace_revision }) => Number(workspace_revision));
    if (revisions.length === 0) return;
    if (total === 0)
      total = Number(
        queryRows<{ count: number }>(
          db,
          `SELECT count(*) AS count FROM event_summary WHERE event_type IN (${kbEventTypeSql}) AND workspace_revision > ?`,
          after,
        )[0]!.count,
      );
    const hydrated = hydrateEventsByRevisions(revisions, readEventsByRevisions);
    transaction(db, () => {
      for (const revision of revisions) {
        projectKbDocumentEvent(db, hydrated.get(revision)! as KbDocumentEventV1, readBlob);
      }
    });
    applied += revisions.length;
    onProgress?.({ applied, total });
  }
}

function kbModelVersion(db: DatabaseSync): number | undefined | null {
  const cursorColumns = queryRows<{ name: string }>(db, "PRAGMA table_info(kb_document_cursor)").map(
      ({ name }) => name,
    ),
    docColumns = queryRows<{ name: string }>(db, "PRAGMA table_info(kb_document)").map(({ name }) => name),
    ftsTable = queryRows<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_fts'",
    );
  if (
    !cursorColumns.includes("model_version") ||
    !docColumns.includes("doc_id") ||
    !docColumns.includes("record_json") ||
    !docColumns.includes("tags_json") ||
    !docColumns.includes("readers_json") ||
    !docColumns.includes("view_text") ||
    ftsTable.length === 0
  )
    return null;
  return queryRows<{ model_version: number }>(db, "SELECT model_version FROM kb_document_cursor WHERE singleton = 1")[0]
    ?.model_version;
}

/** KB state of another model version is discarded and refolded from the event rows. */
export function ensureKbDocumentModel(db: DatabaseSync): void {
  const version = kbModelVersion(db);
  if (
    version === null ||
    (version !== undefined && version !== KB_DOCUMENT_MODEL_VERSION) ||
    queryRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='kb_links'").length === 0
  ) {
    for (const table of KB_DOCUMENT_TABLES) runSql(db, `DROP TABLE IF EXISTS ${table}`);
    for (const statement of KB_DOCUMENT_TABLES_SQL.split(";")) if (statement.trim()) runSql(db, statement);
  }
}

function kbDocumentModelCurrent(db: DatabaseSync): boolean {
  const version = kbModelVersion(db);
  return version === undefined || version === KB_DOCUMENT_MODEL_VERSION;
}

function kbFoldedThrough(db: DatabaseSync): number {
  return Number(
    queryRows<{ revision: number }>(db, "SELECT revision FROM kb_document_cursor WHERE singleton = 1")[0]?.revision ??
      0,
  );
}

function readExistingKbRow(db: DatabaseSync, docId: string): KbDocumentRecord | null {
  const row = queryRows<{ record_json: string }>(db, "SELECT record_json FROM kb_document WHERE doc_id = ?", docId)[0];
  return row ? (JSON.parse(row.record_json) as KbDocumentRecord) : null;
}

function writeKbRow(db: DatabaseSync, record: KbDocumentRecord, viewMarkdown: string): void {
  const tagsJson = JSON.stringify(record.manifest.tags);
  const readersJson = JSON.stringify(record.manifest.allowedReaders ?? []);
  runSql(
    db,
    `INSERT INTO kb_document(doc_id, status, domain, revision, workspace_revision, updated_at, tags_json, readers_json, view_text, record_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET
       status = excluded.status,
       domain = excluded.domain,
       revision = excluded.revision,
       workspace_revision = excluded.workspace_revision,
       updated_at = excluded.updated_at,
       tags_json = excluded.tags_json,
       readers_json = excluded.readers_json,
       view_text = excluded.view_text,
       record_json = excluded.record_json`,
    record.docId,
    record.manifest.status,
    record.manifest.domain,
    record.revision,
    record.workspaceRevision,
    record.updatedAt,
    tagsJson,
    readersJson,
    viewMarkdown,
    JSON.stringify(record),
  );
  // Key kb_fts by kb_document.rowid for O(1) incremental document-level updates (zero full rebuild).
  const row = prepareQuery(db, "SELECT rowid FROM kb_document WHERE doc_id = ?").get(record.docId) as
    | { readonly rowid: number }
    | undefined;
  if (!row) return;
  prepareQuery(db, "DELETE FROM kb_fts WHERE rowid = ?").run(row.rowid);
  prepareQuery(db, "INSERT INTO kb_fts(rowid, doc_id, title, aliases, summary, body) VALUES (?, ?, ?, ?, ?, ?)").run(
    row.rowid,
    record.docId,
    prepareKbSearchText(record.manifest.title),
    prepareKbSearchText(record.manifest.aliases.join(" ")),
    prepareKbSearchText(record.manifest.summary),
    prepareKbSearchText(viewMarkdown),
  );
}

/** Point read (`id`) or ordered, bounded catalog list (`list`), with pre-filter ACL support. */
export function readKbDocumentRows(
  db: DatabaseSync,
  query: KbDocumentQuery,
  cut: { readonly watermark: number; readonly sourceRevision: number },
): KbDocumentRead {
  if (!kbDocumentModelCurrent(db)) return { status: "pending", ...cut };
  if (query.by === "id") {
    const row = queryRows<{ record_json: string }>(
      db,
      "SELECT record_json FROM kb_document WHERE doc_id = ?",
      query.docId,
    )[0];
    const parsed = row ? (JSON.parse(row.record_json) as KbDocumentRecord) : null;
    const allowed =
      parsed !== null && isKbDocumentAllowedForPrincipals(parsed.manifest.allowedReaders, query.aclPrincipals)
        ? [parsed]
        : [];
    return {
      status: "ready",
      ...cut,
      records: allowed,
      nextCursor: null,
    };
  }
  if (query.by === "relation-targets") {
    if ((query.targetDocIds?.length ?? 0) === 0 && (query.targetRefs?.length ?? 0) === 0)
      return { status: "ready", ...cut, records: [], nextCursor: null };
    const limit = kbDocumentPageLimit(query.limit),
      afterKey = kbDocumentCursor(query.cursor),
      targetDocIds = JSON.stringify(query.targetDocIds ?? []),
      targetRefs = JSON.stringify(query.targetRefs ?? []),
      predicates = [
        "doc_id > ?",
        `doc_id IN (
          SELECT source_doc_id FROM kb_links
          WHERE target_doc_id IN (SELECT value FROM json_each(?))
             OR target_ref IN (SELECT value FROM json_each(?))
        )`,
      ],
      parameters: (string | number)[] = [afterKey, targetDocIds, targetRefs];
    if (query.aclPrincipals !== undefined) {
      if (query.aclPrincipals.length === 0) predicates.push("readers_json = '[]'");
      else {
        predicates.push(
          "(readers_json = '[]' OR EXISTS (SELECT 1 FROM json_each(readers_json) r WHERE r.value IN (SELECT value FROM json_each(?))))",
        );
        parameters.push(JSON.stringify(query.aclPrincipals));
      }
    }
    const rows = queryRows<{ doc_id: string; record_json: string }>(
      db,
      `SELECT doc_id,record_json FROM kb_document WHERE ${predicates.join(" AND ")}
       ORDER BY doc_id COLLATE BINARY LIMIT ?`,
      ...parameters,
      limit + 1,
    );
    const records = rows.slice(0, limit).map((row) => JSON.parse(row.record_json) as KbDocumentRecord);
    return {
      status: "ready",
      ...cut,
      records,
      nextCursor: rows.length > limit ? kbDocumentNextCursor(records, limit) : null,
    };
  }
  const limit = kbDocumentPageLimit(query.limit);
  let afterKey = kbDocumentCursor(query.cursor);
  const matched: KbDocumentRecord[] = [];
  const batchSize = Math.max(limit + 1, 64);
  for (;;) {
    const predicates = ["doc_id > ?"];
    const parameters: (string | number)[] = [afterKey];
    if (query.includeArchived !== true) {
      predicates.push("status = 'active'");
    }
    if (query.domain !== undefined) {
      predicates.push("domain = ?");
      parameters.push(query.domain);
    }
    if (query.tag !== undefined) {
      predicates.push("EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)");
      parameters.push(query.tag);
    }
    if (query.aclPrincipals !== undefined) {
      if (query.aclPrincipals.length === 0) {
        predicates.push("readers_json = '[]'");
      } else {
        predicates.push(
          "(readers_json = '[]' OR EXISTS (SELECT 1 FROM json_each(readers_json) r WHERE r.value IN (SELECT value FROM json_each(?))))",
        );
        parameters.push(JSON.stringify(query.aclPrincipals));
      }
    }
    const rows = queryRows<{ doc_id: string; record_json: string }>(
      db,
      `SELECT doc_id, record_json FROM kb_document
       WHERE ${predicates.join(" AND ")}
       ORDER BY doc_id ASC LIMIT ?`,
      ...parameters,
      batchSize,
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      afterKey = row.doc_id;
      const record = JSON.parse(row.record_json) as KbDocumentRecord;
      if (matchesKbDocumentListFilter(record, query)) {
        matched.push(record);
        if (matched.length > limit) break;
      }
    }
    if (matched.length > limit || rows.length < batchSize) break;
  }
  return {
    status: "ready",
    ...cut,
    records: matched.slice(0, limit),
    nextCursor: kbDocumentNextCursor(matched, limit),
  };
}

/**
 * Tiered BM25 search over `kb_fts` with SQL pre-filtering on ACL (`readers_json`),
 * active-status shielding (`status = 'active'`), `domain`, and `tag` BEFORE ranking and LIMIT.
 */
export function searchKbDocumentRows(
  db: DatabaseSync,
  query: KbDocumentSearchQuery,
  cut: { readonly watermark: number; readonly sourceRevision: number },
): KbDocumentSearchRead {
  if (!kbDocumentModelCurrent(db)) return { status: "pending", ...cut };
  const matchExpr = buildKbFtsMatchQuery(query.query);
  if (matchExpr === null) {
    return { status: "ready", ...cut, hits: [] };
  }
  const limit = kbSearchLimit(query.limit);
  const queryTerms = tokenizeKbQueryTerms(query.query);
  const predicates = ["kb_fts MATCH ?"];
  const parameters: (string | number)[] = [matchExpr];

  if (query.includeArchived !== true) {
    predicates.push("d.status = 'active'");
  }
  if (query.domain !== undefined) {
    predicates.push("d.domain = ?");
    parameters.push(query.domain);
  }
  if (query.tag !== undefined) {
    predicates.push("EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE value = ?)");
    parameters.push(query.tag);
  }
  if (query.aclPrincipals !== undefined) {
    if (query.aclPrincipals.length === 0) {
      predicates.push("d.readers_json = '[]'");
    } else {
      predicates.push(
        "(d.readers_json = '[]' OR EXISTS (SELECT 1 FROM json_each(d.readers_json) r WHERE r.value IN (SELECT value FROM json_each(?))))",
      );
      parameters.push(JSON.stringify(query.aclPrincipals));
    }
  }

  const rows = queryRows<{
    readonly doc_id: string;
    readonly record_json: string;
    readonly body: string;
    readonly rank: number;
  }>(
    db,
    `SELECT d.doc_id, d.record_json, d.view_text AS body,
       bm25(kb_fts, 0.0, ${KB_BM25_WEIGHTS.title}.0, ${KB_BM25_WEIGHTS.aliases}.0, ${KB_BM25_WEIGHTS.summary}.0, ${KB_BM25_WEIGHTS.body}.0) AS rank
     FROM kb_fts
     JOIN kb_document d ON d.rowid = kb_fts.rowid
     WHERE ${predicates.join(" AND ")}
     ORDER BY rank ASC, d.doc_id ASC
     LIMIT ?`,
    ...parameters,
    limit,
  );

  const hits: KbSearchBackendHit[] = rows.map((row) => {
    const record = JSON.parse(row.record_json) as KbDocumentRecord;
    const location = locateKbSearchHit({
      manifest: record.manifest,
      viewMarkdown: row.body ?? "",
      queryTerms,
    });
    return {
      bundle: record,
      score: Math.max(0, -Number(row.rank)),
      matchedFields: location.matchedFields,
      hitHeading: location.hitHeading,
      hitLine: location.hitLine,
      hitPage: location.hitPage,
    };
  });

  return {
    status: "ready",
    ...cut,
    hits,
  };
}
