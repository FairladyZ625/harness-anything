import type { PoolClient } from "pg";
import { getClientDialectCapabilities, type PgDialectCapabilities } from "../postgres/dialect.ts";
import { canonicalJson } from "../projection/iso-timestamp-sql.ts";

/** Text payloads stored outside jsonb. `to_jsonb` of the whole row re-encodes each of them as one
 * jsonb string and fails once that string exceeds PostgreSQL's jsonb string limit.
 */
const PAYLOAD_TEXT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ha_projection_values: ["value", "document_metadata"],
  ha_runtime_unsettled: ["value"],
  ha_entity_declaration_heads: ["state"],
};

function quoteIdent(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(identifier)) throw new Error(`unsafe projection column ${identifier}`);
  return `"${identifier}"`;
}

async function visibleColumnNames(client: PoolClient, table: string): Promise<readonly string[]> {
  const result = await client.query<{ attname: string }>(
    `SELECT a.attname FROM pg_catalog.pg_attribute a
     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     WHERE c.relname = $1 AND pg_catalog.pg_table_is_visible(c.oid)
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [table],
  );
  if (result.rows.length === 0) throw new Error(`projection table ${table} has no visible columns`);
  return result.rows.map((row) => row.attname);
}

function jsonbObject(columns: readonly string[]): string {
  if (columns.length === 0) return `'{}'::jsonb`;
  return `jsonb_build_object(${columns.map((column) => `'${column}',projection.${quoteIdent(column)}`).join(",")})`;
}

function rowToJsonRecord(columns: readonly string[]): string {
  if (columns.length === 0) return `'{}'::json`;
  const fields = columns.map((column) => `projection.${quoteIdent(column)}`).join(",");
  return `row_to_json((SELECT narrow_row FROM (SELECT ${fields}) AS narrow_row))`;
}

function excludeJsonb(expr: string, columns: readonly string[], arrayForm: boolean): string {
  if (columns.length === 0) return expr;
  for (const column of columns) quoteIdent(column);
  const keys = columns.map((column) => `'${column}'`);
  return arrayForm ? `(${expr}) - ARRAY[${keys.join(",")}]` : `(${expr})-${keys.join("-")}`;
}

export interface PgProjectionRowSource {
  readonly fromSql: string;
  /** JSON/jsonb object of every column except raw text payloads. */
  readonly rowExpr: string;
  /** Payload columns selected as raw text and merged after the query. */
  readonly rawColumns: readonly string[];
}

/** Build the stored-row select without passing payload text through `to_jsonb(projection)`. */
export async function pgProjectionRowSource(
  client: PoolClient,
  table: string,
  options: {
    readonly capabilities: PgDialectCapabilities;
    readonly excludeColumns?: readonly string[];
    readonly arrayExclude?: boolean;
  },
): Promise<PgProjectionRowSource> {
  const stored = pgProjectionStoredRows(table),
    payload = PAYLOAD_TEXT_COLUMNS[table];
  if (payload === undefined) {
    return {
      fromSql: stored.from,
      rowExpr: options.capabilities.supportsExtendedJsonb
        ? excludeJsonb(stored.row, options.excludeColumns ?? [], options.arrayExclude === true)
        : "row_to_json(projection)",
      rawColumns: [],
    };
  }
  const columns = await visibleColumnNames(client, table),
    payloadSet = new Set(payload),
    rawColumns = columns.filter((column) => payloadSet.has(column)),
    jsonColumns = columns.filter((column) => !payloadSet.has(column)),
    rowExpr = options.capabilities.supportsExtendedJsonb
      ? excludeJsonb(jsonbObject(jsonColumns), options.excludeColumns ?? [], options.arrayExclude === true)
      : rowToJsonRecord(jsonColumns);
  return { fromSql: `${table} projection`, rowExpr, rawColumns };
}

export function pgProjectionRawSelectSql(columns: readonly string[]): string {
  return columns.map((column) => `, projection.${quoteIdent(column)} AS ${quoteIdent(column)}`).join("");
}

export function mergeRawProjectionColumns(
  rowValue: Record<string, unknown> | null | undefined,
  raw: Record<string, unknown>,
  rawColumns: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(rowValue ?? {}) };
  for (const column of rawColumns) next[column] = raw[column] ?? null;
  return next;
}

function withoutColumns(row: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  if (columns.length === 0) return row;
  const excluded = new Set(columns),
    next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) if (!excluded.has(key)) next[key] = value;
  return next;
}

/** A dictionary slot is an allocation address. Digests and replay audits compare the
 * exact word it addresses, preserving every posting column and exposing dangling slots.
 * Unreferenced dictionary addresses have no search meaning and are excluded, like free index pages.
 */
export function pgProjectionStoredRows(table: string): { readonly from: string; readonly row: string } {
  if (table === "ha_decision_read_status")
    return { from: `${table} projection`, row: "to_jsonb(projection)-'generation'" };
  if (table === "ha_search_terms")
    return {
      from: `(SELECT DISTINCT word.tenant_id,word.project_id,word.policy_epoch,word.readers,word.term_key,word.term
        FROM ha_search_terms word WHERE EXISTS (SELECT 1 FROM ha_decision_positions position
          WHERE (position.tenant_id,position.project_id,position.policy_epoch,position.term_slot,position.term_key)
            =(word.tenant_id,word.project_id,word.policy_epoch,word.term_slot,word.term_key))) projection`,
      row: "to_jsonb(projection)",
    };
  if (table === "ha_decision_positions")
    return {
      from: `ha_decision_positions projection LEFT JOIN ha_search_terms dictionary
      ON (dictionary.tenant_id,dictionary.project_id,dictionary.policy_epoch,dictionary.term_slot)
        =(projection.tenant_id,projection.project_id,projection.policy_epoch,projection.term_slot)`,
      row: "(to_jsonb(projection)-'term_slot')||jsonb_build_object('term',dictionary.term)",
    };
  return { from: `${table} projection`, row: "to_jsonb(projection)" };
}

function normalizeStoredRow(
  table: string,
  raw: Record<string, unknown>,
  excludeColumns: readonly string[],
  resolvedTerm?: string | null,
): Record<string, unknown> {
  const excluded = new Set(excludeColumns),
    next: Record<string, unknown> = {};
  if (table === "ha_decision_read_status") excluded.add("generation");
  if (table === "ha_decision_positions") excluded.add("term_slot");
  for (const [key, value] of Object.entries(raw)) {
    if (!excluded.has(key)) next[key] = value;
  }
  if (table === "ha_decision_positions") next.term = resolvedTerm ?? null;
  return next;
}

/**
 * Read complete stored projection rows in a dialect-compatible JSON representation.
 * Payload text stays a raw column so PostgreSQL never re-encodes it as a jsonb string.
 * Dialects without jsonb subtraction use `row_to_json` on the same non-payload columns
 * and strip the excluded columns in process. Both paths keep every remaining byte.
 */
export async function readPgProjectionStoredRows(
  client: PoolClient,
  table: string,
  scope: { readonly tenantId: string; readonly projectId: string; readonly policyEpoch: number },
  options: {
    readonly excludeColumns: readonly string[];
    readonly readers?: readonly string[];
    readonly orderBy?: "declaration_head_or_row";
    readonly capabilities?: PgDialectCapabilities;
  },
): Promise<Record<string, unknown>[]> {
  const capabilities = options.capabilities ?? getClientDialectCapabilities(client),
    hasReaders = options.readers !== undefined,
    params: unknown[] = hasReaders
      ? [scope.tenantId, scope.projectId, scope.policyEpoch, options.readers]
      : [scope.tenantId, scope.projectId, scope.policyEpoch],
    whereSql = hasReaders
      ? "projection.tenant_id=$1 AND projection.project_id=$2 AND projection.policy_epoch=$3 AND (cardinality($4::text[])=0 OR projection.readers && $4::text[])"
      : "projection.tenant_id=$1 AND projection.project_id=$2 AND projection.policy_epoch=$3",
    source = await pgProjectionRowSource(client, table, {
      capabilities,
      excludeColumns: capabilities.supportsExtendedJsonb ? options.excludeColumns : [],
      arrayExclude: hasReaders,
    }),
    orderSql =
      options.orderBy === "declaration_head_or_row" &&
      (table === "ha_entity_declaration_heads" ||
        (capabilities.supportsExtendedJsonb && source.rawColumns.length === 0))
        ? table === "ha_entity_declaration_heads"
          ? " ORDER BY projection.entity_kind, projection.entity_id"
          : ` ORDER BY (${source.rowExpr})::text`
        : "",
    extraSelect =
      !capabilities.supportsExtendedJsonb && table === "ha_decision_positions"
        ? ", dictionary.term AS resolved_term"
        : "";
  const result = await client.query<
    Record<string, unknown> & { row_value: Record<string, unknown>; resolved_term?: string | null }
  >(
    `SELECT (${source.rowExpr}) AS row_value${pgProjectionRawSelectSql(source.rawColumns)}${extraSelect} FROM ${source.fromSql} WHERE ${whereSql}${orderSql}`,
    params,
  );
  const normalized = result.rows.map((row) => {
    const merged = mergeRawProjectionColumns(row.row_value, row, source.rawColumns);
    return capabilities.supportsExtendedJsonb
      ? source.rawColumns.length === 0
        ? row.row_value
        : withoutColumns(merged, options.excludeColumns)
      : normalizeStoredRow(table, merged, options.excludeColumns, row.resolved_term);
  });
  if (
    options.orderBy === "declaration_head_or_row" &&
    table !== "ha_entity_declaration_heads" &&
    !(capabilities.supportsExtendedJsonb && source.rawColumns.length === 0)
  ) {
    normalized.sort((left, right) => {
      const a = canonicalJson(left),
        b = canonicalJson(right);
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }
  return normalized;
}
