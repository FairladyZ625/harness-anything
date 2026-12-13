import type { PoolClient } from "pg";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  detectPgDialectCapabilities,
  dialectLsnSyncFunctionSignature,
  type PgDialectCapabilities,
} from "../postgres/dialect.ts";
import { POSTGRES_EVENT_LEDGER_TABLES, postgresEventLedgerSchemaStatements } from "../postgres/event-ledger-schema.ts";
import { POSTGRES_SCOPE_SCHEMA_CONTRACT } from "../postgres/scope-schema.ts";
import { createPostgresPool } from "../postgres/transaction.ts";
import { eventRefIndexGrantDdl } from "./pg-event-read-index-migration.ts";
import { PG_PROJECTION_TABLES, ensurePgProjectionSchema, projectionDdl } from "./pg-projection-schema.ts";

export type PostgresSchemaMigrationMode = "check" | "dry-run" | "apply";

export interface PostgresExpectedSchemaShape {
  readonly tables: readonly string[];
  readonly columnsByTable: Readonly<Record<string, readonly string[]>>;
  readonly nullableColumns: readonly { readonly table: string; readonly column: string }[];
  readonly validatedConstraints: readonly { readonly table: string; readonly constraint: string }[];
  readonly rlsTables: readonly string[];
  readonly runtimeTables: readonly string[];
  readonly runtimeSequences: readonly string[];
  readonly runtimeFunctionSignature: string;
}

export interface PostgresSchemaInspection {
  readonly engine: PgDialectCapabilities["engine"];
  readonly serverVersion: string;
  readonly currentUser: string;
  readonly sessionUser: string;
  readonly migrationRequired: boolean;
  readonly missingTables: readonly string[];
  readonly missingColumns: readonly string[];
  readonly legacyNotNullColumns: readonly string[];
  readonly missingConstraints: readonly string[];
  readonly unvalidatedConstraints: readonly string[];
  readonly missingRlsTables: readonly string[];
  readonly missingRuntimePrivileges: readonly string[];
}

export interface PostgresSchemaMigrationPlan {
  readonly schemaOwner: string;
  readonly indexBuild: "concurrent" | "isolated";
  readonly ledgerStatements: number;
  readonly projectionStatements: number;
  readonly steps: readonly string[];
}

export interface PostgresSchemaMigrationResult {
  readonly ok: boolean;
  readonly schema: "pg-schema-migration-receipt/v1";
  readonly mode: PostgresSchemaMigrationMode;
  readonly target: string;
  readonly migrationRequired: boolean;
  readonly inspection: PostgresSchemaInspection;
  readonly summary: string;
  readonly code?: string;
  readonly hint?: string;
  readonly next?: string;
  readonly plan?: PostgresSchemaMigrationPlan;
  readonly effectiveSchemaOwner?: string;
  readonly grantedRoles?: readonly string[];
  readonly before?: PostgresSchemaInspection;
  readonly after?: PostgresSchemaInspection;
}

export const PG_SCHEMA_MIGRATION_REMEDIATION =
  "Run `ha migrate pg --check --url <schema-owner-url>` to inspect pending PostgreSQL DDL, then run `ha migrate pg --url <schema-owner-url>` with a `ha_schema_owner` or database admin connection before retrying.";

export class PostgresSchemaMigrationError extends Error {
  readonly code: "pg_schema_migration_required" | "pg_migration_role_forbidden" | "pg_schema_migration_incomplete";
  readonly nextAction: string;
  readonly data: Readonly<Record<string, unknown>>;

  constructor(
    code: PostgresSchemaMigrationError["code"],
    message: string,
    nextAction: string,
    data: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "PostgresSchemaMigrationError";
    this.code = code;
    this.nextAction = nextAction;
    this.data = Object.freeze({ ...data, nextAction });
  }
}

const shapeCache = new Map<string, PostgresExpectedSchemaShape>();

/** Derive the expected PostgreSQL tables, columns, and validated constraints directly from SSoT DDL. */
export function expectedPostgresSchemaShape(
  capabilities: PgDialectCapabilities = STANDARD_POSTGRES_DIALECT_CAPABILITIES,
): PostgresExpectedSchemaShape {
  const cacheKey = `${capabilities.engine}:${capabilities.supportsStoredComputedColumns ? 1 : 0}:${capabilities.supportsIdentityColumns ? 1 : 0}:${capabilities.supportsWalLsn ? 1 : 0}`;
  const cached = shapeCache.get(cacheKey);
  if (cached) return cached;

  const statements = [...postgresEventLedgerSchemaStatements(capabilities), ...projectionDdl(capabilities)],
    columnsMap = new Map<string, Set<string>>(),
    nullableMap = new Map<string, { readonly table: string; readonly column: string }>(),
    constraintsMap = new Map<string, { readonly table: string; readonly constraint: string }>(),
    addColumn = (table: string, column: string) => {
      let cols = columnsMap.get(table);
      if (!cols) {
        cols = new Set<string>();
        columnsMap.set(table, cols);
      }
      cols.add(column);
    };

  for (const table of [...POSTGRES_EVENT_LEDGER_TABLES, ...PG_PROJECTION_TABLES, "ha_repo_writer_epochs"]) {
    if (!columnsMap.has(table)) columnsMap.set(table, new Set<string>());
  }

  for (const statement of statements) {
    for (const match of statement.matchAll(
      /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+"?([a-z0-9_]+)"?\s*\(([\s\S]*)\)\s*$/giu,
    )) {
      const table = match[1]!,
        body = match[2]!;
      for (const rawClause of splitTopLevelSqlClauses(body)) {
        const clause = stripLeadingSqlComments(rawClause).trim();
        if (!clause) continue;
        const namedCheck = /^CONSTRAINT\s+"?([a-z0-9_]+)"?\s+CHECK\b/iu.exec(clause);
        if (namedCheck) {
          constraintsMap.set(`${table}.${namedCheck[1]!}`, { table, constraint: namedCheck[1]! });
          continue;
        }
        if (/^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT|EXCLUDE)\b/iu.test(clause)) continue;
        const col = /^"?([a-z0-9_]+)"?\s+/iu.exec(clause);
        if (col) addColumn(table, col[1]!);
      }
    }
    for (const match of statement.matchAll(
      /ALTER\s+TABLE\s+(?:ONLY\s+)?"?([a-z0-9_]+)"?\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+"?([a-z0-9_]+)"?/giu,
    )) {
      addColumn(match[1]!, match[2]!);
    }
    for (const match of statement.matchAll(
      /WHERE\s+c\.relname\s*=\s*'([a-z0-9_]+)'[\s\S]*?a\.attname\s*=\s*'([a-z0-9_]+)'[\s\S]*?ALTER\s+TABLE\s+"?[a-z0-9_]+"?\s+ADD\s+COLUMN/giu,
    )) {
      addColumn(match[1]!, match[2]!);
    }
    for (const match of statement.matchAll(
      /ALTER\s+TABLE\s+(?:ONLY\s+)?"?([a-z0-9_]+)"?\s+ALTER\s+COLUMN\s+"?([a-z0-9_]+)"?\s+DROP\s+NOT\s+NULL/giu,
    )) {
      nullableMap.set(`${match[1]!}.${match[2]!}`, { table: match[1]!, column: match[2]! });
    }
    for (const match of statement.matchAll(
      /ALTER\s+TABLE\s+(?:ONLY\s+)?"?([a-z0-9_]+)"?\s+ADD\s+CONSTRAINT\s+"?([a-z0-9_]+)"?\s+CHECK\b/giu,
    )) {
      constraintsMap.set(`${match[1]!}.${match[2]!}`, { table: match[1]!, constraint: match[2]! });
    }
  }

  const rlsTables = Object.freeze([...new Set([...POSTGRES_EVENT_LEDGER_TABLES, ...PG_PROJECTION_TABLES])].sort()),
    tables = Object.freeze([...columnsMap.keys()].sort()),
    columnsByTable = Object.freeze(
      Object.fromEntries(tables.map((table) => [table, Object.freeze([...(columnsMap.get(table) ?? [])].sort())])),
    ),
    shape: PostgresExpectedSchemaShape = Object.freeze({
      tables,
      columnsByTable,
      nullableColumns: Object.freeze([...nullableMap.values()]),
      validatedConstraints: Object.freeze([...constraintsMap.values()]),
      rlsTables,
      runtimeTables: rlsTables,
      runtimeSequences: Object.freeze(["ha_search_terms_term_slot_seq"]),
      runtimeFunctionSignature: dialectLsnSyncFunctionSignature(capabilities),
    });
  shapeCache.set(cacheKey, shape);
  return shape;
}

/** Read-only catalog inspection usable by both `--check` / `--dry-run` and `ha_runtime` startup preflight. */
export async function inspectPostgresSchema(
  client: PoolClient,
  options: {
    readonly capabilities?: PgDialectCapabilities;
    readonly runtimeRole?: string | null;
  } = {},
): Promise<PostgresSchemaInspection> {
  const capabilities = options.capabilities ?? (await detectPgDialectCapabilities(client)),
    expected = expectedPostgresSchemaShape(capabilities),
    identity = (
      await client.query<{ readonly currentUser: string; readonly sessionUser: string }>(
        'SELECT current_user AS "currentUser", session_user AS "sessionUser"',
      )
    ).rows[0]!;

  const visibleTables = (
      await client.query<{
        readonly table_name: string;
        readonly rls_enabled: boolean;
        readonly rls_forced: boolean;
      }>(
        `SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
         FROM pg_catalog.pg_class c
         WHERE c.relkind IN ('r', 'p')
           AND pg_catalog.pg_table_is_visible(c.oid)
           AND c.relname = ANY($1::text[])`,
        [expected.tables],
      )
    ).rows,
    existingTableMap = new Map(visibleTables.map((row) => [row.table_name, row])),
    missingTables = expected.tables.filter((table) => !existingTableMap.has(table)),
    presentTables = expected.tables.filter((table) => existingTableMap.has(table));

  const missingColumns: string[] = [],
    legacyNotNullColumns: string[] = [],
    missingConstraints: string[] = [],
    unvalidatedConstraints: string[] = [],
    missingRlsSet = new Set<string>();

  if (presentTables.length > 0) {
    const columnRows = (
        await client.query<{
          readonly table_name: string;
          readonly column_name: string;
          readonly not_null: boolean;
        }>(
          `SELECT c.relname AS table_name, a.attname AS column_name, a.attnotnull AS not_null
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           WHERE pg_catalog.pg_table_is_visible(c.oid)
             AND c.relname = ANY($1::text[])
             AND a.attnum > 0
             AND NOT a.attisdropped`,
          [presentTables],
        )
      ).rows,
      columnsPresent = new Map<string, Map<string, boolean>>();
    for (const row of columnRows) {
      let tableCols = columnsPresent.get(row.table_name);
      if (!tableCols) {
        tableCols = new Map<string, boolean>();
        columnsPresent.set(row.table_name, tableCols);
      }
      tableCols.set(row.column_name, row.not_null);
    }
    for (const table of presentTables) {
      const tableCols = columnsPresent.get(table);
      for (const expectedCol of expected.columnsByTable[table] ?? []) {
        if (!tableCols?.has(expectedCol)) missingColumns.push(`${table}.${expectedCol}`);
      }
    }
    for (const entry of expected.nullableColumns) {
      const notNull = columnsPresent.get(entry.table)?.get(entry.column);
      if (notNull === true) legacyNotNullColumns.push(`${entry.table}.${entry.column}`);
    }

    const constraintRows = (
        await client.query<{
          readonly table_name: string;
          readonly constraint_name: string;
          readonly validated: boolean;
        }>(
          `SELECT t.relname AS table_name, c.conname AS constraint_name,
                  ${capabilities.engine === "postgresql" ? "c.convalidated" : "true"} AS validated
           FROM pg_catalog.pg_constraint c
           JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
           WHERE pg_catalog.pg_table_is_visible(t.oid)
             AND t.relname = ANY($1::text[])
             AND c.contype = 'c'`,
          [presentTables],
        )
      ).rows,
      constraintState = new Map(
        constraintRows.map((row) => [`${row.table_name}.${row.constraint_name}`, row.validated]),
      );
    for (const item of expected.validatedConstraints) {
      if (!existingTableMap.has(item.table)) continue;
      const key = `${item.table}.${item.constraint}`;
      if (!constraintState.has(key)) missingConstraints.push(key);
      else if (constraintState.get(key) !== true) unvalidatedConstraints.push(key);
    }

    const presentRlsTables = expected.rlsTables.filter((table) => existingTableMap.has(table));
    for (const table of presentRlsTables) {
      const state = existingTableMap.get(table)!;
      if (!state.rls_enabled || (capabilities.supportsForceRls && !state.rls_forced)) missingRlsSet.add(table);
    }
    if (presentRlsTables.length > 0) {
      const rlsRows = capabilities.supportsRlsWithCheck
          ? (
              await client.query<{ readonly table_name: string; readonly rls_name: string }>(
                `SELECT c.relname AS table_name, p.polname AS rls_name
                 FROM pg_catalog.pg_policy p
                 JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
                 WHERE pg_catalog.pg_table_is_visible(c.oid)
                   AND c.relname = ANY($1::text[])`,
                [presentRlsTables],
              )
            ).rows
          : (
              await client.query<{ readonly table_name: string; readonly rls_name: string }>(
                `SELECT tablename AS table_name, policyname AS rls_name
                 FROM ${capabilities.supportsPgPoliciesView ? "pg_policies" : "pg_rlspolicies"}
                 WHERE schemaname = current_schema()
                   AND tablename = ANY($1::text[])`,
                [presentRlsTables],
              )
            ).rows,
        installedRls = new Set(rlsRows.map((row) => `${row.table_name}.${row.rls_name}`));
      for (const table of presentRlsTables) {
        if (!installedRls.has(`${table}.${table}_scope_policy`)) missingRlsSet.add(table);
      }
    }
  }

  const missingRuntimePrivileges = await inspectRuntimePrivileges(
    client,
    expected,
    existingTableMap,
    options.runtimeRole === undefined ? POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.runtime : options.runtimeRole,
  );
  const missingRlsTables = [...missingRlsSet].sort();
  missingColumns.sort();
  legacyNotNullColumns.sort();
  missingConstraints.sort();
  unvalidatedConstraints.sort();

  const migrationRequired =
    missingTables.length > 0 ||
    missingColumns.length > 0 ||
    legacyNotNullColumns.length > 0 ||
    missingConstraints.length > 0 ||
    unvalidatedConstraints.length > 0 ||
    missingRlsTables.length > 0 ||
    missingRuntimePrivileges.length > 0;

  return Object.freeze({
    engine: capabilities.engine,
    serverVersion: capabilities.serverVersion,
    currentUser: identity.currentUser,
    sessionUser: identity.sessionUser,
    migrationRequired,
    missingTables: Object.freeze(missingTables),
    missingColumns: Object.freeze(missingColumns),
    legacyNotNullColumns: Object.freeze(legacyNotNullColumns),
    missingConstraints: Object.freeze(missingConstraints),
    unvalidatedConstraints: Object.freeze(unvalidatedConstraints),
    missingRlsTables: Object.freeze(missingRlsTables),
    missingRuntimePrivileges: Object.freeze(missingRuntimePrivileges),
  });
}

/**
 * Additive ledger tables whose runtime callers degrade gracefully (`42P01` / missing table grant)
 * during an online expand window before `ha migrate pg` runs (dec_659E15CF).
 * Note: `inspectPostgresSchema` / `ha migrate pg --check` still reports them as required, and once
 * the table exists in the DB, missing columns or missing RLS/scope policies still fail closed.
 */
const RUNTIME_EXPAND_OPTIONAL_TABLES = new Set<string>(["ha_attach_migration_watermarks"]);

function isRuntimeExpandOptionalPrivilege(entry: string): boolean {
  const parts = entry.split(":");
  return parts.length === 3 && RUNTIME_EXPAND_OPTIONAL_TABLES.has(parts[1]!);
}

/** Startup guard for `ha_runtime` connections: fails fast with an actionable migration message before queries run. */
export async function verifyPostgresRuntimeSchema(
  client: PoolClient,
  capabilities?: PgDialectCapabilities,
): Promise<void> {
  const detected = capabilities ?? (await detectPgDialectCapabilities(client)),
    currentUser = (await client.query<{ readonly current_user: string }>("SELECT current_user")).rows[0]!.current_user,
    rawInspection = await inspectPostgresSchema(client, { capabilities: detected, runtimeRole: currentUser }),
    missingTables = rawInspection.missingTables.filter((table) => !RUNTIME_EXPAND_OPTIONAL_TABLES.has(table)),
    missingRuntimePrivileges = rawInspection.missingRuntimePrivileges.filter(
      (entry) => !isRuntimeExpandOptionalPrivilege(entry),
    ),
    blockingMigrationRequired =
      missingTables.length > 0 ||
      rawInspection.missingColumns.length > 0 ||
      rawInspection.legacyNotNullColumns.length > 0 ||
      rawInspection.missingConstraints.length > 0 ||
      rawInspection.unvalidatedConstraints.length > 0 ||
      rawInspection.missingRlsTables.length > 0 ||
      missingRuntimePrivileges.length > 0;
  if (!blockingMigrationRequired) return;
  const inspection: PostgresSchemaInspection = {
    ...rawInspection,
    migrationRequired: blockingMigrationRequired,
    missingTables,
    missingRuntimePrivileges,
  };
  const detail = summarizeSchemaGaps(inspection);
  throw new PostgresSchemaMigrationError(
    "pg_schema_migration_required",
    `PostgreSQL schema migration required before runtime role "${currentUser}" can attach (${detail}). Least-privilege role "${currentUser}" is DML-only and cannot run DDL. ${PG_SCHEMA_MIGRATION_REMEDIATION}`,
    PG_SCHEMA_MIGRATION_REMEDIATION,
    {
      currentUser,
      missingTables: inspection.missingTables,
      missingColumns: inspection.missingColumns,
      legacyNotNullColumns: inspection.legacyNotNullColumns,
      missingConstraints: inspection.missingConstraints,
      unvalidatedConstraints: inspection.unvalidatedConstraints,
      missingRlsTables: inspection.missingRlsTables,
      missingRuntimePrivileges: inspection.missingRuntimePrivileges,
    },
  );
}

/** Enrich raw PostgreSQL undefined_column (42703) / undefined_table (42P01) errors with actionable DDL guidance. */
export function normalizePostgresRuntimeError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof PostgresSchemaMigrationError) return error;
  const pgCode = "code" in error && typeof error.code === "string" ? error.code : null;
  if (pgCode !== "42703" && pgCode !== "42P01") return error;
  return new PostgresSchemaMigrationError(
    "pg_schema_migration_required",
    `PostgreSQL runtime query failed due to unmigrated schema (${pgCode}: ${error.message}). ${PG_SCHEMA_MIGRATION_REMEDIATION}`,
    PG_SCHEMA_MIGRATION_REMEDIATION,
    { pgCode, originalMessage: error.message },
  );
}

/** Apply event-ledger DDL in autocommit mode, upgrading index builds to CONCURRENTLY on online PostgreSQL. */
export async function applyPostgresEventLedgerSchemaOnline(
  client: PoolClient,
  options: {
    readonly capabilities?: PgDialectCapabilities;
    readonly indexBuild?: "concurrent" | "isolated";
  } = {},
): Promise<PgDialectCapabilities> {
  const capabilities = options.capabilities ?? (await detectPgDialectCapabilities(client));
  for (const statement of postgresEventLedgerSchemaStatements(capabilities)) {
    const index = /^CREATE INDEX IF NOT EXISTS ([a-z0-9_]+)/u.exec(statement);
    if (index && options.indexBuild !== "isolated" && capabilities.engine === "postgresql") {
      const existing = await client.query<{ readonly indisvalid: boolean }>(
        "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)",
        [index[1]!],
      );
      if (existing.rows[0]?.indisvalid === false) await client.query(`DROP INDEX CONCURRENTLY ${index[1]!}`);
      await client.query(statement.replace("CREATE INDEX IF NOT EXISTS", "CREATE INDEX CONCURRENTLY IF NOT EXISTS"));
    } else {
      await client.query(statement);
    }
  }
  return capabilities;
}

/** Grant least-privilege DML access on all ledger and projection objects to existing runtime/migration roles. */
export async function grantPostgresRuntimeAccess(
  client: PoolClient,
  capabilities?: PgDialectCapabilities,
): Promise<readonly string[]> {
  const detected = capabilities ?? (await detectPgDialectCapabilities(client)),
    roles = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles,
    existingRoles = (
      await client.query<{ readonly rolname: string }>(
        "SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname",
        [[roles.runtime, roles.migration]],
      )
    ).rows.map((row) => row.rolname);
  if (existingRoles.length === 0) return [];

  const roleList = existingRoles.map((role) => `"${quotePgIdentifier(role)}"`).join(", ");
  for (const role of existingRoles) {
    const usageState = (
      await client.query<{ readonly has_usage: boolean; readonly can_grant: boolean }>(
        `SELECT pg_catalog.has_schema_privilege($1, current_schema(), 'USAGE') AS has_usage,
                pg_catalog.has_schema_privilege(current_user, current_schema(), 'USAGE WITH GRANT OPTION') AS can_grant`,
        [role],
      )
    ).rows[0]!;
    if (!usageState.has_usage && usageState.can_grant) {
      await client.query(`GRANT USAGE ON SCHEMA public TO "${quotePgIdentifier(role)}"`);
    }
  }
  await client.query(`GRANT USAGE ON SEQUENCE ha_search_terms_term_slot_seq TO ${roleList}`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${PG_PROJECTION_TABLES.map((table) => `"${table}"`).join(", ")} TO ${roleList}`,
  );
  const fullDmlLedgerTables = POSTGRES_EVENT_LEDGER_TABLES.filter((table) => table !== "ha_event_entity_refs");
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${fullDmlLedgerTables.map((table) => `"${table}"`).join(", ")} TO ${roleList}`,
  );
  for (const statement of eventRefIndexGrantDdl()) await client.query(statement);
  await client.query(`GRANT EXECUTE ON FUNCTION ${dialectLsnSyncFunctionSignature(detected)} TO ${roleList}`);
  return existingRoles;
}

/** Check, preview (`--dry-run`), or apply online-safe idempotent PostgreSQL DDL + runtime DML grants. */
export async function migratePostgresSchema(options: {
  readonly connectionString: string;
  readonly mode?: PostgresSchemaMigrationMode;
  readonly schemaOwner?: string;
  readonly indexBuild?: "concurrent" | "isolated";
}): Promise<PostgresSchemaMigrationResult> {
  const mode = options.mode ?? "apply",
    requestedOwner = options.schemaOwner ?? POSTGRES_SCOPE_SCHEMA_CONTRACT.roles.schemaOwner,
    target = redactPostgresUrl(options.connectionString),
    pool = createPostgresPool(options.connectionString, { max: 1 });
  try {
    const client = await pool.connect();
    let switchedRole = false;
    try {
      const capabilities = await detectPgDialectCapabilities(client),
        indexBuild = options.indexBuild ?? (capabilities.engine === "postgresql" ? "concurrent" : "isolated");

      if (mode === "check") {
        const inspection = await inspectPostgresSchema(client, { capabilities }),
          detail = inspection.migrationRequired
            ? summarizeSchemaGaps(inspection)
            : "all tables, columns, constraints, RLS policies, and runtime grants verified";
        return {
          ok: !inspection.migrationRequired,
          schema: "pg-schema-migration-receipt/v1",
          mode: "check",
          target,
          migrationRequired: inspection.migrationRequired,
          inspection,
          summary: inspection.migrationRequired
            ? `migrate pg --check: migration required (${detail})`
            : `migrate pg --check: PostgreSQL schema is up to date (${detail})`,
          ...(inspection.migrationRequired
            ? {
                code: "pg_schema_migration_required",
                hint: `PostgreSQL schema requires migration (${detail}). Run \`ha migrate pg --url <schema-owner-url>\` as \`ha_schema_owner\` to apply.`,
                next: `ha migrate pg --url <schema-owner-url>`,
              }
            : {}),
        };
      }

      if (mode === "dry-run") {
        const inspection = await inspectPostgresSchema(client, { capabilities }),
          ledgerStatements = postgresEventLedgerSchemaStatements(capabilities).length,
          projectionStatements = projectionDdl(capabilities).length,
          detail = inspection.migrationRequired
            ? summarizeSchemaGaps(inspection)
            : "schema already up to date (re-apply is idempotent)";
        return {
          ok: true,
          schema: "pg-schema-migration-receipt/v1",
          mode: "dry-run",
          target,
          migrationRequired: inspection.migrationRequired,
          inspection,
          plan: {
            schemaOwner: requestedOwner,
            indexBuild,
            ledgerStatements,
            projectionStatements,
            steps: ["event-ledger-ddl", "projection-ddl", "runtime-grants", "post-verify"],
          },
          summary: `migrate pg --dry-run: ${detail}; plan=${ledgerStatements} ledger + ${projectionStatements} projection statements (${indexBuild})`,
          ...(inspection.migrationRequired ? { next: "ha migrate pg --url <schema-owner-url>" } : {}),
        };
      }

      const effectiveSchemaOwner = await enterSchemaOwnerSession(client, requestedOwner, (switched) => {
        switchedRole = switched;
      });
      const before = await inspectPostgresSchema(client, { capabilities });
      await applyPostgresEventLedgerSchemaOnline(client, { capabilities, indexBuild });
      await ensurePgProjectionSchema(client, { capabilities, indexBuild });
      const grantedRoles = await grantPostgresRuntimeAccess(client, capabilities);
      if (switchedRole) {
        await client.query("RESET ROLE");
        switchedRole = false;
      }
      const after = await inspectPostgresSchema(client, { capabilities });
      if (after.migrationRequired) {
        const remaining = summarizeSchemaGaps(after);
        throw new PostgresSchemaMigrationError(
          "pg_schema_migration_incomplete",
          `PostgreSQL schema migration finished with remaining gaps (${remaining}).`,
          "Inspect role ownership and schema privileges for `ha_schema_owner`, then rerun `ha migrate pg --check`.",
          { remaining: after },
        );
      }
      return {
        ok: true,
        schema: "pg-schema-migration-receipt/v1",
        mode: "apply",
        target,
        effectiveSchemaOwner,
        grantedRoles,
        migrationRequired: false,
        inspection: after,
        before,
        after,
        summary: before.migrationRequired
          ? `migrate pg: applied online PostgreSQL DDL as ${effectiveSchemaOwner} (repaired: ${summarizeSchemaGaps(before)})`
          : `migrate pg: verified idempotent PostgreSQL DDL as ${effectiveSchemaOwner} (0 pending changes)`,
      };
    } finally {
      if (switchedRole) {
        await client.query("RESET ROLE").catch(() => undefined);
      }
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function enterSchemaOwnerSession(
  client: PoolClient,
  requestedOwner: string,
  onSwitched: (switched: boolean) => void,
): Promise<string> {
  const roles = POSTGRES_SCOPE_SCHEMA_CONTRACT.roles,
    row = (
      await client.query<{
        readonly current_user: string;
        readonly session_user: string;
        readonly owner_exists: boolean;
        readonly can_grant_schema_usage: boolean;
      }>(
        `SELECT current_user,
                session_user,
                EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS owner_exists,
                pg_catalog.has_schema_privilege(current_user, current_schema(), 'USAGE WITH GRANT OPTION') AS can_grant_schema_usage`,
        [requestedOwner],
      )
    ).rows[0]!;

  if (
    row.current_user === roles.runtime ||
    row.session_user === roles.runtime ||
    row.current_user === roles.migration ||
    row.session_user === roles.migration
  ) {
    throw new PostgresSchemaMigrationError(
      "pg_migration_role_forbidden",
      `Role "${row.current_user}" is restricted to runtime DML by least-privilege contract and cannot execute PostgreSQL DDL migrations.`,
      "Re-run `ha migrate pg` using a `ha_schema_owner` or database admin connection (never grant DDL privileges to `ha_runtime`).",
      { currentUser: row.current_user, sessionUser: row.session_user },
    );
  }

  if (row.owner_exists && row.current_user !== requestedOwner) {
    if (row.can_grant_schema_usage) {
      const targetRoles = (
        await client.query<{ readonly rolname: string }>(
          "SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname",
          [[roles.runtime, roles.migration]],
        )
      ).rows.map((r) => r.rolname);
      for (const role of targetRoles) {
        await client.query(`GRANT USAGE ON SCHEMA public TO "${quotePgIdentifier(role)}"`);
      }
    }
    try {
      await client.query(`SET ROLE "${quotePgIdentifier(requestedOwner)}"`);
      onSwitched(true);
    } catch (error) {
      throw new PostgresSchemaMigrationError(
        "pg_migration_role_forbidden",
        `Role "${row.current_user}" cannot assume schema owner role "${requestedOwner}" (${error instanceof Error ? error.message : String(error)}).`,
        `Connect as "${requestedOwner}" or a database admin role granted membership in "${requestedOwner}".`,
        { currentUser: row.current_user, requestedOwner },
      );
    }
  }

  const privilege = (
    await client.query<{
      readonly effective_user: string;
      readonly can_create: boolean;
      readonly owns_heads: boolean;
    }>(
      `SELECT current_user AS effective_user,
              pg_catalog.has_schema_privilege(current_user, current_schema(), 'CREATE') AS can_create,
              COALESCE(
                (SELECT pg_catalog.pg_get_userbyid(c.relowner) = current_user
                 FROM pg_catalog.pg_class c
                 WHERE c.relname = 'ha_repo_heads' AND pg_catalog.pg_table_is_visible(c.oid)),
                true
              ) AS owns_heads`,
    )
  ).rows[0]!;
  if (!privilege.can_create || !privilege.owns_heads) {
    throw new PostgresSchemaMigrationError(
      "pg_migration_role_forbidden",
      `Role "${privilege.effective_user}" lacks schema CREATE privilege or ownership of existing Harness tables (can_create=${String(privilege.can_create)}, owns_heads=${String(privilege.owns_heads)}).`,
      `Run \`ha migrate pg\` with "${requestedOwner}" or the database admin role that owns the schema.`,
      {
        effectiveUser: privilege.effective_user,
        canCreate: privilege.can_create,
        ownsHeads: privilege.owns_heads,
      },
    );
  }
  return privilege.effective_user;
}

async function inspectRuntimePrivileges(
  client: PoolClient,
  expected: PostgresExpectedSchemaShape,
  existingTableMap: ReadonlyMap<string, unknown>,
  runtimeRole: string | null,
): Promise<string[]> {
  if (!runtimeRole) return [];
  const roleExists = (
    await client.query<{ readonly exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS exists",
      [runtimeRole],
    )
  ).rows[0]?.exists;
  if (!roleExists) return [];

  const missing: string[] = [],
    schemaUsage = (
      await client.query<{ readonly ok: boolean }>(
        "SELECT pg_catalog.has_schema_privilege($1, current_schema(), 'USAGE') AS ok",
        [runtimeRole],
      )
    ).rows[0]?.ok;
  if (!schemaUsage) missing.push(`${runtimeRole}:schema:public:USAGE`);

  const presentRuntimeTables = expected.runtimeTables.filter((table) => existingTableMap.has(table));
  if (presentRuntimeTables.length > 0) {
    const checks: { readonly table: string; readonly priv: string }[] = [];
    for (const table of presentRuntimeTables) {
      const privs =
        table === "ha_event_entity_refs"
          ? ["SELECT", "INSERT", "DELETE"]
          : table === "ha_fleet_node_tasks"
            ? ["SELECT", "INSERT", "UPDATE"]
            : ["SELECT", "INSERT", "UPDATE", "DELETE"];
      for (const priv of privs) checks.push({ table, priv });
    }
    const rows = (
      await client.query<{ readonly table_name: string; readonly priv: string; readonly ok: boolean }>(
        `SELECT item.table_name, item.priv,
                pg_catalog.has_table_privilege($1, quote_ident(item.table_name), item.priv) AS ok
         FROM unnest($2::text[], $3::text[]) AS item(table_name, priv)`,
        [runtimeRole, checks.map((c) => c.table), checks.map((c) => c.priv)],
      )
    ).rows;
    for (const row of rows) {
      if (!row.ok) missing.push(`${runtimeRole}:${row.table_name}:${row.priv}`);
    }
  }

  for (const seq of expected.runtimeSequences) {
    const seqRow = (
      await client.query<{ readonly exists: boolean; readonly ok: boolean }>(
        `SELECT to_regclass($2) IS NOT NULL AS exists,
                CASE WHEN to_regclass($2) IS NOT NULL
                  THEN pg_catalog.has_sequence_privilege($1, $2, 'USAGE')
                  ELSE true
                END AS ok`,
        [runtimeRole, seq],
      )
    ).rows[0];
    if (seqRow?.exists && !seqRow.ok) missing.push(`${runtimeRole}:sequence:${seq}:USAGE`);
  }

  const fnRow = (
    await client.query<{ readonly exists: boolean; readonly ok: boolean }>(
      `SELECT to_regprocedure($2) IS NOT NULL AS exists,
              CASE WHEN to_regprocedure($2) IS NOT NULL
                THEN pg_catalog.has_function_privilege($1, to_regprocedure($2), 'EXECUTE')
                ELSE true
              END AS ok`,
      [runtimeRole, expected.runtimeFunctionSignature],
    )
  ).rows[0];
  if (fnRow?.exists && !fnRow.ok) {
    missing.push(`${runtimeRole}:function:${expected.runtimeFunctionSignature}:EXECUTE`);
  }
  return missing.sort();
}

function summarizeSchemaGaps(inspection: PostgresSchemaInspection): string {
  const parts: string[] = [];
  if (inspection.missingTables.length > 0) parts.push(`missing tables: ${inspection.missingTables.join(", ")}`);
  if (inspection.missingColumns.length > 0) parts.push(`missing columns: ${inspection.missingColumns.join(", ")}`);
  if (inspection.legacyNotNullColumns.length > 0)
    parts.push(`legacy NOT NULL columns: ${inspection.legacyNotNullColumns.join(", ")}`);
  if (inspection.missingConstraints.length > 0)
    parts.push(`missing constraints: ${inspection.missingConstraints.join(", ")}`);
  if (inspection.unvalidatedConstraints.length > 0)
    parts.push(`unvalidated constraints: ${inspection.unvalidatedConstraints.join(", ")}`);
  if (inspection.missingRlsTables.length > 0)
    parts.push(`missing RLS/scope policy: ${inspection.missingRlsTables.join(", ")}`);
  if (inspection.missingRuntimePrivileges.length > 0)
    parts.push(`missing runtime privileges: ${inspection.missingRuntimePrivileges.join(", ")}`);
  return parts.join("; ");
}

function splitTopLevelSqlClauses(body: string): string[] {
  const clauses: string[] = [];
  let depth = 0,
    inSingleQuote = false,
    start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inSingleQuote) {
      if (ch === "'" && body[i + 1] === "'") i += 1;
      else if (ch === "'") inSingleQuote = false;
      continue;
    }
    if (ch === "'") inSingleQuote = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      clauses.push(body.slice(start, i));
      start = i + 1;
    }
  }
  clauses.push(body.slice(start));
  return clauses;
}

function stripLeadingSqlComments(clause: string): string {
  let text = clause.trimStart();
  while (text.startsWith("--") || text.startsWith("/*")) {
    if (text.startsWith("--")) {
      const newline = text.indexOf("\n");
      text = newline < 0 ? "" : text.slice(newline + 1).trimStart();
    } else {
      const end = text.indexOf("*/");
      text = end < 0 ? "" : text.slice(end + 2).trimStart();
    }
  }
  return text;
}

function quotePgIdentifier(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(identifier)) {
    throw new TypeError(`Invalid PostgreSQL role identifier: ${identifier}`);
  }
  return identifier;
}

export function redactPostgresUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = "***";
    return parsed.href;
  } catch {
    return "<postgres-connection>";
  }
}
