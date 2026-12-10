// Lightweight incremental SQLite FTS5 search index for host-local `local-private` KB bundles
// and mounted Markdown directories (dec_D75C5F36D3E0C4D2346D4B3961 CH1/CH2).
// Strictly in-memory per (userRoot, repoId) with document-level fingerprint diffing:
// never writes to CanonicalEventStore or Fleet replication streams, and never rebuilds the full
// corpus when only a subset of documents changed.
import {
  KB_DOC_ID_PATTERN,
  type KbDocumentBundleV1,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import {
  KB_BM25_WEIGHTS,
  buildKbFtsMatchQuery,
  kbSearchLimit,
  locateKbSearchHit,
  prepareKbSearchText,
  tokenizeKbQueryTerms,
  type KbSearchBackendHit,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { openInMemoryLocalKbFtsDatabase } from "./rebuildable-task-projection-database.ts";
import { runSql } from "./rebuildable-task-projection-sql.ts";

export interface LocalKbIndexSyncStats {
  readonly added: number;
  readonly updated: number;
  readonly deleted: number;
  readonly unchanged: number;
}

export interface LocalKbSearchQuery {
  readonly query: string;
  readonly domain?: string;
  readonly tag?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly aclPrincipals?: readonly string[];
}

export interface LocalKbFtsIndex {
  readonly synchronized: boolean;
  readonly sync: (
    bundles: readonly KbDocumentBundleV1[],
    readView: (docId: string) => string | null,
  ) => LocalKbIndexSyncStats;
  readonly search: (query: LocalKbSearchQuery) => readonly KbSearchBackendHit[];
  readonly readRelatedBundles: (query: {
    readonly targetDocIds?: readonly string[];
    readonly targetRefs?: readonly string[];
    readonly aclPrincipals?: readonly string[];
  }) => readonly KbDocumentBundleV1[];
  readonly close: () => void;
}

function bundleFingerprint(bundle: KbDocumentBundleV1): string {
  return [
    bundle.revision,
    bundle.view.sha256,
    bundle.updatedAt,
    bundle.manifest.status,
    bundle.manifest.domain,
    bundle.manifest.title,
    bundle.manifest.aliases.join("\u001f"),
    bundle.manifest.summary,
    bundle.manifest.tags.join("\u001f"),
    (bundle.manifest.allowedReaders ?? []).join("\u001f"),
    JSON.stringify(bundle.manifest.relations),
    bundle.manifest.supersededBy ?? "",
  ].join("\u001e");
}

export function createLocalKbFtsIndex(): LocalKbFtsIndex {
  const db = openInMemoryLocalKbFtsDatabase();
  const existingCols =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db
      .prepare("PRAGMA table_info(local_kb_doc)")
      .all() as unknown as readonly { readonly name: string }[];
  if (existingCols.length > 0 && !existingCols.some((col) => col.name === "view_text")) {
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.exec(
      "DROP TABLE IF EXISTS local_kb_fts; DROP TABLE IF EXISTS local_kb_doc;",
    );
  }
  /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.exec(`
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ CREATE TABLE IF NOT EXISTS local_kb_doc (
      doc_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      domain TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      readers_json TEXT NOT NULL,
      view_text TEXT NOT NULL DEFAULT '',
      record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS local_kb_doc_status_domain ON local_kb_doc(status, domain, doc_id);
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ CREATE TABLE IF NOT EXISTS local_kb_links (
      source_doc_id TEXT NOT NULL,
      target_doc_id TEXT,
      target_ref TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      label TEXT,
      PRIMARY KEY(source_doc_id, target_ref, relation_type)
    );
    CREATE INDEX IF NOT EXISTS local_kb_links_target_doc ON local_kb_links(target_doc_id, source_doc_id);
    CREATE INDEX IF NOT EXISTS local_kb_links_target_ref ON local_kb_links(target_ref, source_doc_id);
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ CREATE VIRTUAL TABLE IF NOT EXISTS local_kb_fts USING fts5(
      doc_id UNINDEXED,
      title,
      aliases,
      summary,
      body,
      tokenize='unicode61 remove_diacritics 2'
    );
  `);

  const fingerprints = new Map<string, string>();
  let closed = false;
  let synchronized = false;

  const selectRowId =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.prepare(
      "SELECT rowid FROM local_kb_doc WHERE doc_id = ?",
    );
  const upsertDoc =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.prepare(
      `INSERT INTO local_kb_doc(doc_id, fingerprint, status, domain, tags_json, readers_json, view_text, record_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_id) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         status = excluded.status,
         domain = excluded.domain,
         tags_json = excluded.tags_json,
         readers_json = excluded.readers_json,
         view_text = excluded.view_text,
         record_json = excluded.record_json`,
    );
  const deleteDoc =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.prepare(
      "DELETE FROM local_kb_doc WHERE doc_id = ?",
    );
  const deleteFts =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.prepare(
      "DELETE FROM local_kb_fts WHERE rowid = ?",
    );
  const insertFts =
    /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db.prepare(
      "INSERT INTO local_kb_fts(rowid, doc_id, title, aliases, summary, body) VALUES (?, ?, ?, ?, ?, ?)",
    );

  return {
    get synchronized() {
      return synchronized;
    },
    sync: (bundles, readView) => {
      if (closed) throw new Error("Local KB FTS index is closed.");
      let added = 0;
      let updated = 0;
      let deleted = 0;
      let unchanged = 0;
      const seenIds = new Set<string>();

      for (const bundle of bundles) {
        seenIds.add(bundle.docId);
        const nextFp = bundleFingerprint(bundle);
        const prevFp = fingerprints.get(bundle.docId);
        if (prevFp === nextFp) {
          unchanged += 1;
          continue;
        }
        const viewMarkdown = readView(bundle.docId) ?? "";
        upsertDoc.run(
          bundle.docId,
          nextFp,
          bundle.manifest.status,
          bundle.manifest.domain,
          JSON.stringify(bundle.manifest.tags),
          JSON.stringify(bundle.manifest.allowedReaders ?? []),
          viewMarkdown,
          JSON.stringify(bundle),
        );
        runSql(db, "DELETE FROM local_kb_links WHERE source_doc_id = ?", bundle.docId);
        for (const relation of bundle.manifest.relations) {
          const targetDocId = relation.target.startsWith("kb/") ? relation.target.slice(3) : relation.target;
          runSql(
            db,
            "INSERT OR IGNORE INTO local_kb_links(source_doc_id,target_doc_id,target_ref,relation_type,label) VALUES(?,?,?,?,?)",
            bundle.docId,
            KB_DOC_ID_PATTERN.test(targetDocId) ? targetDocId : null,
            relation.target,
            relation.type,
            relation.label ?? null,
          );
        }
        if (bundle.manifest.supersededBy) {
          const targetDocId = bundle.manifest.supersededBy;
          runSql(
            db,
            "INSERT OR IGNORE INTO local_kb_links(source_doc_id,target_doc_id,target_ref,relation_type,label) VALUES(?,?,?,?,?)",
            bundle.docId,
            KB_DOC_ID_PATTERN.test(targetDocId) ? targetDocId : null,
            targetDocId,
            "superseded_by",
            null,
          );
        }
        const row = selectRowId.get(bundle.docId) as { readonly rowid: number } | undefined;
        if (row) {
          deleteFts.run(row.rowid);
          insertFts.run(
            row.rowid,
            bundle.docId,
            prepareKbSearchText(bundle.manifest.title),
            prepareKbSearchText(bundle.manifest.aliases.join(" ")),
            prepareKbSearchText(bundle.manifest.summary),
            prepareKbSearchText(viewMarkdown),
          );
        }
        fingerprints.set(bundle.docId, nextFp);
        if (prevFp === undefined) added += 1;
        else updated += 1;
      }

      for (const existingId of [...fingerprints.keys()]) {
        if (seenIds.has(existingId)) continue;
        const row = selectRowId.get(existingId) as { readonly rowid: number } | undefined;
        if (row) deleteFts.run(row.rowid);
        deleteDoc.run(existingId);
        runSql(db, "DELETE FROM local_kb_links WHERE source_doc_id = ?", existingId);
        fingerprints.delete(existingId);
        deleted += 1;
      }

      synchronized = true;
      return { added, updated, deleted, unchanged };
    },
    search: (query) => {
      if (closed) throw new Error("Local KB FTS index is closed.");
      const matchExpr = buildKbFtsMatchQuery(query.query);
      if (matchExpr === null) return [];
      const limit = kbSearchLimit(query.limit);
      const queryTerms = tokenizeKbQueryTerms(query.query);
      const predicates = ["local_kb_fts MATCH ?"];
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

      const rows =
        /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db
          .prepare(
            `SELECT d.doc_id, d.record_json, d.view_text AS body,
               bm25(local_kb_fts, 0.0, ${KB_BM25_WEIGHTS.title}.0, ${KB_BM25_WEIGHTS.aliases}.0, ${KB_BM25_WEIGHTS.summary}.0, ${KB_BM25_WEIGHTS.body}.0) AS rank
             FROM local_kb_fts
             JOIN local_kb_doc d ON d.rowid = local_kb_fts.rowid
             WHERE ${predicates.join(" AND ")}
             ORDER BY rank ASC, d.doc_id ASC
             LIMIT ?`,
          )
          .all(...parameters, limit) as unknown as readonly {
          readonly doc_id: string;
          readonly record_json: string;
          readonly body: string;
          readonly rank: number;
        }[];

      return rows.map((row) => {
        const bundle = JSON.parse(row.record_json) as KbDocumentBundleV1;
        const location = locateKbSearchHit({
          manifest: bundle.manifest,
          viewMarkdown: row.body ?? "",
          queryTerms,
        });
        return {
          bundle,
          score: Math.max(0, -Number(row.rank)),
          matchedFields: location.matchedFields,
          hitHeading: location.hitHeading,
          hitLine: location.hitLine,
          hitPage: location.hitPage,
        };
      });
    },
    readRelatedBundles: (query) => {
      if (closed) throw new Error("Local KB FTS index is closed.");
      const predicates = [
        `EXISTS (
          SELECT 1 FROM local_kb_links l
          WHERE l.source_doc_id=d.doc_id
            AND (l.target_doc_id IN (SELECT value FROM json_each(?))
              OR l.target_ref IN (SELECT value FROM json_each(?)))
        )`,
      ];
      const parameters: (string | number)[] = [
        JSON.stringify(query.targetDocIds ?? []),
        JSON.stringify(query.targetRefs ?? []),
      ];
      if (query.aclPrincipals !== undefined) {
        if (query.aclPrincipals.length === 0) predicates.push("d.readers_json = '[]'");
        else {
          predicates.push(
            "(d.readers_json = '[]' OR EXISTS (SELECT 1 FROM json_each(d.readers_json) r WHERE r.value IN (SELECT value FROM json_each(?))))",
          );
          parameters.push(JSON.stringify(query.aclPrincipals));
        }
      }
      const rows =
        /* @gate-identity state-store/task.source.storage.src.projection.local-kb-fts-index.sqlite-database */ db
          .prepare(`SELECT d.record_json FROM local_kb_doc d WHERE ${predicates.join(" AND ")} ORDER BY d.doc_id`)
          .all(...parameters) as unknown as readonly { readonly record_json: string }[];
      return rows.map(({ record_json }) => JSON.parse(record_json) as KbDocumentBundleV1);
    },
    close: () => {
      if (closed) return;
      closed = true;
      fingerprints.clear();
      db.close();
    },
  };
}
