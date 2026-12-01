// harness-test-tier: fast
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import type { TaskLifecycleSnapshot } from "@harness-anything/kernel";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle-contract-support.ts";
import { createTextDigestAccumulator } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { feedCanonicalJson } from "../../src/migration/stream-files.ts";
import { auditPgProjectionRows } from "../../src/migration/postgres-projection-audit.ts";
import { STANDARD_POSTGRES_DIALECT_CAPABILITIES } from "../../src/postgres/dialect.ts";
import { readPgProjectionStoredRows } from "../../src/pg/pg-projection-stored-rows.ts";
import { createPgTaskProjectionSource } from "../../src/pg/pg-task-source.ts";

const scope = { tenantId: "t1", projectId: "p1", policyEpoch: 1 };
const marker = "WIDE_TAIL_MARK";
const wideValue = `{"nested":{"body":"${'quote\\"slash\\\\'.repeat(40)}${marker}","list":[1,{"inner":"json"}]}}`;
const mutatedValue = wideValue.replace(marker, "WIDE_TAIL_MARL");
const columnsByTable: Readonly<Record<string, readonly string[]>> = {
  ha_projection_values: [
    "tenant_id",
    "project_id",
    "policy_epoch",
    "readers",
    "model",
    "entity_id",
    "owner_id",
    "workspace_revision",
    "value",
    "document_metadata",
    "updated_at",
  ],
  ha_entity_declaration_heads: [
    "tenant_id",
    "project_id",
    "policy_epoch",
    "readers",
    "entity_kind",
    "entity_id",
    "state",
    "live",
    "workspace_revision",
  ],
  ha_runtime_unsettled: ["tenant_id", "project_id", "policy_epoch", "readers", "entity_id", "value"],
};

function auditRowDigest(row: Record<string, unknown>): string {
  const accumulator = createTextDigestAccumulator("sha256");
  feedCanonicalJson(accumulator.feed, row);
  return accumulator.digest();
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function queryText(sql: unknown): string {
  if (typeof sql === "string") return sql;
  if (sql !== null && typeof sql === "object" && "text" in sql) return String(sql.text);
  return "";
}

function mockClient(
  executed: string[],
  rowsFor: (sql: string, params: readonly unknown[]) => { rows: unknown[] },
): PoolClient {
  return {
    on() {
      return this;
    },
    removeListener() {
      return this;
    },
    release() {},
    async query(sql: unknown, params?: unknown) {
      const text = queryText(sql);
      executed.push(text);
      const values = Array.isArray(params) ? params : [];
      if (text.includes("pg_attribute")) {
        const table = String(values[0] ?? "");
        const names = columnsByTable[table] ?? [];
        return { rows: names.map((attname) => ({ attname })) };
      }
      return rowsFor(text, values);
    },
  } as unknown as PoolClient;
}

function mockPool(client: PoolClient): Pool {
  return {
    async connect() {
      return client;
    },
  } as unknown as Pool;
}

function assertPayloadSelect(sql: string): void {
  assert.doesNotMatch(sql, /to_jsonb\s*\(\s*projection\s*\)/u);
  assert.match(sql, /projection\.(?:"value"|value\b)/u);
  assert.doesNotMatch(sql, /'value'\s*,\s*projection\.(?:"value"|value)\b/u);
  assert.doesNotMatch(sql, /to_jsonb\s*\(\s*projection\.(?:"value"|value)\s*\)/u);
}

test("wide projection rows keep every payload byte and a one-byte tail change out of to_jsonb", async () => {
  const executed: string[] = [];
  const client = mockClient(executed, (sql) => {
    if (!sql.includes("row_value")) return { rows: [] };
    return {
      rows: [
        {
          row_value: {
            tenant_id: "t1",
            project_id: "p1",
            policy_epoch: 1,
            readers: [],
            model: "wide-audit",
            entity_id: "wide-1",
            owner_id: "",
            workspace_revision: 3,
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          value: wideValue,
          document_metadata: null,
        },
      ],
    };
  });
  const rows = await readPgProjectionStoredRows(client, "ha_projection_values", scope, {
    capabilities: STANDARD_POSTGRES_DIALECT_CAPABILITIES,
    excludeColumns: ["updated_at", "state_digest"],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.value, wideValue);
  assert.equal(rows[0]?.document_metadata, null);
  assert.equal(rows[0]?.updated_at, undefined);
  assert.ok(String(rows[0]?.value).includes(marker));
  const select = executed.find((sql) => sql.includes("row_value"));
  assert.ok(select);
  assertPayloadSelect(select);
  assert.match(select, /jsonb_build_object\(/u);

  const mutatedClient = mockClient([], (sql) => {
    if (!sql.includes("row_value")) return { rows: [] };
    return {
      rows: [
        {
          row_value: {
            tenant_id: "t1",
            model: "wide-audit",
            entity_id: "wide-1",
            owner_id: "",
            workspace_revision: 3,
          },
          value: mutatedValue,
          document_metadata: null,
        },
      ],
    };
  });
  const mutated = await readPgProjectionStoredRows(mutatedClient, "ha_projection_values", scope, {
    capabilities: STANDARD_POSTGRES_DIALECT_CAPABILITIES,
    excludeColumns: ["updated_at", "state_digest"],
  });
  assert.equal(mutated[0]?.value, mutatedValue);
  assert.notEqual(auditRowDigest(rows[0]!), auditRowDigest(mutated[0]!));
  assert.equal(wideValue.length, mutatedValue.length);
  assert.notEqual(wideValue.at(-1), undefined);
});

test("openGauss wide rows use row_to_json for non-payload columns and still return the raw value", async () => {
  const executed: string[] = [];
  const client = mockClient(executed, (sql) => {
    if (!sql.includes("row_value")) return { rows: [] };
    return {
      rows: [
        {
          row_value: { tenant_id: "t1", model: "wide-audit", entity_id: "wide-1", updated_at: "stamp" },
          value: wideValue,
          document_metadata: '{"kind":"doc"}',
        },
      ],
    };
  });
  const rows = await readPgProjectionStoredRows(client, "ha_projection_values", scope, {
    capabilities: { ...STANDARD_POSTGRES_DIALECT_CAPABILITIES, supportsExtendedJsonb: false },
    excludeColumns: ["updated_at", "state_digest"],
  });
  assert.equal(rows[0]?.value, wideValue);
  assert.equal(rows[0]?.document_metadata, '{"kind":"doc"}');
  assert.equal(rows[0]?.updated_at, undefined);
  const select = executed.find((sql) => sql.includes("row_value"));
  assert.ok(select);
  assertPayloadSelect(select);
  assert.match(select, /row_to_json\(\(SELECT narrow_row FROM/u);
  assert.doesNotMatch(select, /\bto_jsonb\b|\bjsonb_build_object\b/u);
});

test("audit and state digest read ha_projection_values without to_jsonb(projection)", async () => {
  const executed: string[] = [];
  const client = mockClient(executed, (sql) => {
    if (sql.includes("FROM ha_projection_meta")) return { rows: [{ watermark: "0", schema_version: 5 }] };
    return { rows: [] };
  });
  const pool = mockPool(client);
  const source = createPgTaskProjectionSource({
    pool,
    scope,
    repoId: "repo-1",
    ownsPool: false,
  });
  const digest = await source.readStateDigest();
  assert.match(digest ?? "", /^sha256:/u);
  let auditError: unknown;
  try {
    await auditPgProjectionRows(pool, pool, { scope, repoId: "repo-1", cutRevision: 0 });
  } catch (error) {
    auditError = error;
  }
  const selects = executed.filter((sql) => sql.includes("ha_projection_values") && sql.includes("row_value"));
  assert.ok(selects.length >= 2, executed.filter((sql) => sql.includes("ha_projection_values")).join("\n"));
  for (const sql of selects) assertPayloadSelect(sql);
  if (auditError instanceof Error)
    assert.doesNotMatch(auditError.message, /string too long to represent as jsonb string/u);
});

test("reviews and executions follow SQLite binary code-point order", async () => {
  const reviewIds = ["rev_a", "rev-b", "rev_B", "rev-A", "review-dispatch_z", "review_dispatch-a"];
  const executions = [
    { iteration: 2, claimedAt: "2026-01-01T00:00:00.000Z", executionId: "exec-b" },
    { iteration: 1, claimedAt: "2026-02-01T00:00:00.000Z", executionId: "exec_A" },
    { iteration: 1, claimedAt: "2026-01-01T00:00:00.000Z", executionId: "exec_A" },
    { iteration: 1, claimedAt: "2026-01-01T00:00:00.000Z", executionId: "exec-b" },
  ];
  const codePointReviews = [...reviewIds].sort(compareCodePoint);
  assert.notDeepEqual(
    codePointReviews,
    [...reviewIds].sort((left, right) => left.localeCompare(right)),
    "fixture must separate code-point order from localeCompare",
  );
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE review_row(task_id TEXT, entity_id TEXT); CREATE TABLE execution_row(task_id TEXT, iteration INT, claimed_at TEXT, entity_id TEXT)",
  );
  const insertReview = db.prepare("INSERT INTO review_row(task_id, entity_id) VALUES (?, ?)");
  for (const reviewId of reviewIds) insertReview.run("task-1", reviewId);
  const insertExecution = db.prepare(
    "INSERT INTO execution_row(task_id, iteration, claimed_at, entity_id) VALUES (?, ?, ?, ?)",
  );
  for (const execution of executions)
    insertExecution.run("task-1", execution.iteration, execution.claimedAt, execution.executionId);
  const sqliteReviews = db
    .prepare("SELECT entity_id FROM review_row ORDER BY task_id, entity_id")
    .all()
    .map((row) => String(row.entity_id));
  const sqliteExecutions = db
    .prepare("SELECT entity_id FROM execution_row ORDER BY iteration, claimed_at, entity_id")
    .all()
    .map((row) => String(row.entity_id));
  db.close();
  assert.deepEqual(sqliteReviews, codePointReviews);

  const snapshot = {
    ...emptyTaskLifecycleSnapshot(4),
    reviews: reviewIds.map((reviewId) => ({ reviewId })),
    executions,
  } as TaskLifecycleSnapshot;
  const client = mockClient([], (sql) =>
    sql.includes("FROM ha_task_snapshots") ? { rows: [{ snapshot }] } : { rows: [] },
  );
  const source = createPgTaskProjectionSource({
    pool: mockPool(client),
    scope,
    repoId: "repo-1",
    ownsPool: false,
  });
  const read = await source.readSnapshot("task-1");
  assert.deepEqual(
    read?.reviews.map((review) => review.reviewId),
    sqliteReviews,
  );
  assert.deepEqual(
    read?.executions.map((execution) => execution.executionId),
    sqliteExecutions,
  );
  assert.deepEqual(sqliteExecutions, ["exec-b", "exec_A", "exec_A", "exec-b"]);
});
