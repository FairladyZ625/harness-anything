// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  PG_PROJECTION_TABLES,
  PG_SCHEMA_MIGRATION_REMEDIATION,
  PostgresSchemaMigrationError,
  expectedPostgresSchemaShape,
  normalizePostgresRuntimeError,
  redactPostgresUrl,
} from "../../src/pg/index.ts";
import {
  POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS,
  POSTGRES_EVENT_LEDGER_TABLES,
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  type PgDialectCapabilities,
} from "../../src/postgres/index.ts";

test("expectedPostgresSchemaShape derives tables, nullable columns, and validated constraints from SSoT DDL", () => {
  const shape = expectedPostgresSchemaShape(STANDARD_POSTGRES_DIALECT_CAPABILITIES);

  for (const table of [...POSTGRES_EVENT_LEDGER_TABLES, ...PG_PROJECTION_TABLES, "ha_repo_writer_epochs"]) {
    assert.ok(shape.tables.includes(table), `missing expected table ${table}`);
  }
  assert.ok(shape.columnsByTable.ha_content_blobs?.includes("storage_backend"));
  assert.ok(shape.columnsByTable.ha_content_blobs?.includes("body"));
  assert.ok(shape.columnsByTable.ha_events?.includes("list_row"));
  assert.ok(shape.columnsByTable.ha_events?.includes("read_index_version"));
  assert.deepEqual(shape.nullableColumns, [{ table: "ha_content_blobs", column: "body" }]);
  assert.deepEqual(shape.validatedConstraints, [
    { table: "ha_content_blobs", constraint: "ha_content_blobs_storage_backend_check" },
    { table: "ha_content_blobs", constraint: "ha_content_blobs_body_backend_check" },
  ]);
  assert.equal(shape.runtimeFunctionSignature, "ha_is_lsn_sync_confirmed(pg_lsn)");

  const openGaussCapabilities: PgDialectCapabilities = {
    ...STANDARD_POSTGRES_DIALECT_CAPABILITIES,
    engine: "opengauss",
    serverVersion: "5.0.0",
    sqlCompatibility: "PG",
    supportsRlsWithCheck: false,
    supportsPgPoliciesView: false,
    supportsStoredComputedColumns: false,
    supportsIdentityColumns: false,
    supportsWalLsn: false,
    supportsXlogLocation: true,
  };
  const ogShape = expectedPostgresSchemaShape(openGaussCapabilities);
  assert.equal(ogShape.runtimeFunctionSignature, "ha_is_lsn_sync_confirmed(text)");
  assert.ok(ogShape.columnsByTable.ha_content_blobs?.includes("storage_backend"));
});

test("POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS guards every policy creation with IF NOT EXISTS check", () => {
  const policyStatements = POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS.filter((sql) => sql.includes("CREATE POLICY"));
  assert.equal(policyStatements.length, POSTGRES_EVENT_LEDGER_TABLES.length);
  for (const sql of policyStatements) {
    assert.match(sql, /IF NOT EXISTS\s*\(\s*SELECT 1 FROM pg_policies/u);
  }
});

test("normalizePostgresRuntimeError translates 42703 and 42P01 into actionable pg_schema_migration_required", () => {
  const missingCol = Object.assign(new Error('column "storage_backend" does not exist'), { code: "42703" });
  const normalizedCol = normalizePostgresRuntimeError(missingCol);
  assert.ok(normalizedCol instanceof PostgresSchemaMigrationError);
  assert.equal(normalizedCol.code, "pg_schema_migration_required");
  assert.equal(normalizedCol.nextAction, PG_SCHEMA_MIGRATION_REMEDIATION);
  assert.match(normalizedCol.message, /42703: column "storage_backend" does not exist/u);
  assert.match(normalizedCol.message, /ha migrate pg --check/u);
  assert.equal(normalizedCol.data.pgCode, "42703");

  const missingRel = Object.assign(new Error('relation "ha_event_entity_refs" does not exist'), { code: "42P01" });
  const normalizedRel = normalizePostgresRuntimeError(missingRel);
  assert.ok(normalizedRel instanceof PostgresSchemaMigrationError);
  assert.equal(normalizedRel.code, "pg_schema_migration_required");

  // Already normalized and non-DDL errors pass through unchanged.
  assert.equal(normalizePostgresRuntimeError(normalizedCol), normalizedCol);
  const uniqueViolation = Object.assign(new Error("duplicate key value"), { code: "23505" });
  assert.equal(normalizePostgresRuntimeError(uniqueViolation), uniqueViolation);
});

test("redactPostgresUrl scrubs credentials and masks unparseable connection strings", () => {
  const redacted = redactPostgresUrl("postgres://ha_runtime:s3cr3tPass!@10.0.1.8:5432/harness?sslmode=require");
  assert.equal(redacted, "postgres://ha_runtime:***@10.0.1.8:5432/harness?sslmode=require");
  assert.equal(redacted.includes("s3cr3tPass"), false);
  assert.equal(
    redactPostgresUrl("postgres://postgres@127.0.0.1:5432/postgres"),
    "postgres://postgres@127.0.0.1:5432/postgres",
  );
  assert.equal(redactPostgresUrl("host=127.0.0.1 user=ha_runtime password=topsecret"), "<postgres-connection>");
});
