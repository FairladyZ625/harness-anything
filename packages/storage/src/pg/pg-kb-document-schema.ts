import { STANDARD_POSTGRES_DIALECT_CAPABILITIES, type PgDialectCapabilities } from "../postgres/dialect.ts";
import { POSTGRES_SCOPE_COLUMNS_SQL } from "../postgres/scope-schema.ts";

/**
 * Postgres / PGlite KB tiered BM25 search tables (dec_D75C5F36D3E0C4D2346D4B3961 CH1/CH2).
 * `term_key` is the bounded 64-char SHA-256 hex digest of the Unicode61 folded term so B-tree
 * keys stay well below PostgreSQL's page limit while maintaining exact term equality.
 */
export function kbDocumentSearchDdl(
  _capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
): readonly string[] {
  return [
    /* @gate-identity state-store/task.projection.ha_kb_documents */ `CREATE TABLE IF NOT EXISTS ha_kb_documents (
      ${POSTGRES_SCOPE_COLUMNS_SQL},
      readers text[] NOT NULL DEFAULT '{}',
      doc_id text NOT NULL,
      status text NOT NULL,
      domain text NOT NULL,
      tags text[] NOT NULL DEFAULT '{}',
      allowed_readers text[] NOT NULL DEFAULT '{}',
      total_len integer NOT NULL DEFAULT 0,
      view_text text NOT NULL DEFAULT '',
      record_json text NOT NULL,
      workspace_revision bigint NOT NULL,
      PRIMARY KEY (tenant_id, project_id, policy_epoch, doc_id)
    )`,
    `CREATE INDEX IF NOT EXISTS ha_kb_documents_filter ON ha_kb_documents
      (tenant_id, project_id, policy_epoch, status, domain, doc_id)`,
    /* @gate-identity state-store/task.projection.ha_kb_links */ `CREATE TABLE IF NOT EXISTS ha_kb_links (
      ${POSTGRES_SCOPE_COLUMNS_SQL},
      readers text[] NOT NULL DEFAULT '{}',
      source_doc_id text NOT NULL,
      target_doc_id text,
      target_ref text NOT NULL,
      relation_type text NOT NULL,
      label text,
      PRIMARY KEY (tenant_id, project_id, policy_epoch, source_doc_id, target_ref, relation_type)
    )`,
    `CREATE INDEX IF NOT EXISTS ha_kb_links_target_doc ON ha_kb_links
      (tenant_id, project_id, policy_epoch, target_doc_id, source_doc_id)`,
    `CREATE INDEX IF NOT EXISTS ha_kb_links_target_ref ON ha_kb_links
      (tenant_id, project_id, policy_epoch, target_ref, source_doc_id)`,
    /* @gate-identity state-store/task.projection.ha_kb_search_terms */ `CREATE TABLE IF NOT EXISTS ha_kb_search_terms (
      ${POSTGRES_SCOPE_COLUMNS_SQL},
      readers text[] NOT NULL DEFAULT '{}',
      term_key text NOT NULL,
      term text NOT NULL,
      doc_id text NOT NULL,
      tf_title integer NOT NULL DEFAULT 0,
      tf_aliases integer NOT NULL DEFAULT 0,
      tf_summary integer NOT NULL DEFAULT 0,
      tf_body integer NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, project_id, policy_epoch, term_key, doc_id)
    )`,
    `CREATE INDEX IF NOT EXISTS ha_kb_search_terms_doc ON ha_kb_search_terms
      (tenant_id, project_id, policy_epoch, doc_id)`,
  ];
}
