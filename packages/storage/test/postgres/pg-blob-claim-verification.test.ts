// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import {
  STANDARD_POSTGRES_DIALECT_CAPABILITIES,
  capabilitiesFromProbeRow,
  setClientDialectCapabilities,
  type PgDialectCapabilities,
} from "../../src/postgres/dialect.ts";
import { executePostgresAppend, type PostgresEventStoreScope } from "../../src/postgres/pg-event-store.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const scope: PostgresEventStoreScope = {
  tenantId: "tenant-claim",
  projectId: "project-claim",
  readers: ["reader-a"],
  policyEpoch: 7,
};

const OPENGAUSS_CAPABILITIES: PgDialectCapabilities = capabilitiesFromProbeRow({
  version_text: "PostgreSQL 9.2.4 (openGauss-lite 5.0.3 build 89d144c2) compiled at 2024-08-01",
  server_version: "9.2.4",
  server_version_num: "90204",
  sql_compatibility: "PG",
  has_pg_lsn: false,
  has_xid8: false,
  has_wal_flush_lsn: false,
  has_xlog_location: true,
  has_current_setting_2arg: false,
  has_gen_random_uuid: false,
  has_starts_with: false,
  has_cardinality: false,
  has_to_regclass: false,
  has_row_security_active: false,
  has_jsonb_to_recordset: false,
  has_jsonb_build_object: false,
  has_jsonb_set: false,
  has_transaction_timeout: false,
  has_rolbypassrls: false,
  has_stat_rep_flush_lsn: false,
  has_stat_rep_receiver_flush: true,
  has_pg_policies: false,
  has_pg_rlspolicies: true,
});

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[] | undefined;
}

interface StoredBlobEntry {
  readonly sha256: string;
  readonly size: number;
  readonly body?: Buffer;
  readonly policyEpoch: number;
  readonly tenantId: string;
  readonly projectId: string;
}

function makeMockAppendPool(options: {
  readonly capabilities?: PgDialectCapabilities;
  readonly existingBlobs?: readonly StoredBlobEntry[];
  readonly headRevision?: number;
}) {
  const capabilities = options.capabilities ?? STANDARD_POSTGRES_DIALECT_CAPABILITIES;
  const queries: RecordedQuery[] = [];
  const blobs = new Map<string, StoredBlobEntry>();
  for (const entry of options.existingBlobs ?? []) {
    blobs.set(`${entry.tenantId}:${entry.projectId}:${entry.sha256}`, entry);
  }
  const client = {
    on: () => client,
    off: () => client,
    once: () => client,
    removeListener: () => client,
    release: () => {},
    query: async (sql: string, params?: readonly unknown[]): Promise<Partial<QueryResult>> => {
      const normalized = sql.replace(/\s+/gu, " ").trim();
      queries.push({ sql: normalized, params });
      if (
        normalized === "BEGIN" ||
        normalized === "COMMIT" ||
        normalized === "ROLLBACK" ||
        normalized.startsWith("SET LOCAL ") ||
        normalized.startsWith("SELECT set_config(") ||
        normalized.startsWith("SELECT public.ha_acquire_repo_writer_epoch_share(") ||
        normalized.startsWith("SELECT pg_notify(") ||
        normalized.startsWith("INSERT INTO ha_repo_heads") ||
        normalized.startsWith("MERGE INTO ha_repo_heads") ||
        normalized.startsWith("INSERT INTO ha_events") ||
        normalized.startsWith("INSERT INTO ha_document_heads") ||
        normalized.startsWith("MERGE INTO ha_document_heads") ||
        normalized.startsWith("UPDATE ha_repo_heads") ||
        normalized.startsWith("INSERT INTO ha_command_outcomes") ||
        normalized.includes("ha_repo_sync_watermarks")
      ) {
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM ha_command_outcomes")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("FROM ha_repo_heads") && normalized.includes("FOR UPDATE")) {
        return {
          rows: [
            {
              revision: options.headRevision ?? 0,
              head_op_id: null,
              head_event_digest: null,
              head_digest: null,
              writer_holder_id: null,
              writer_epoch: 0,
              replication_history: "00000000-0000-4000-8000-000000000001",
              migration_control: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.includes("FROM ha_document_heads")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("FROM ha_events")) {
        return { rows: [], rowCount: 0 };
      }
      if (
        normalized.startsWith("INSERT INTO ha_content_blobs") ||
        normalized.startsWith("MERGE INTO ha_content_blobs")
      ) {
        const [tenantId, projectId, sha256, size, body, , policyEpoch] = params as [
          string,
          string,
          string,
          number,
          Buffer,
          readonly string[],
          number,
        ];
        const key = `${tenantId}:${projectId}:${sha256}`;
        if (blobs.has(key)) {
          return { rows: [], rowCount: 0 };
        }
        blobs.set(key, { tenantId, projectId, sha256, size, body, policyEpoch });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM ha_content_blobs")) {
        const [tenantId, projectId, third] = params as [string, string, string | readonly string[]];
        const requested = Array.isArray(third) ? third : [third];
        const rows = requested
          .map((sha256) => blobs.get(`${tenantId}:${projectId}:${sha256}`))
          .filter(
            (entry): entry is StoredBlobEntry =>
              entry !== undefined &&
              entry.tenantId === scope.tenantId &&
              entry.projectId === scope.projectId &&
              entry.policyEpoch === scope.policyEpoch,
          )
          .map((entry) => ({
            sha256: entry.sha256,
            size: String(entry.size),
            ...(entry.body ? { body: entry.body } : {}),
          }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("INSERT INTO ha_replication_positions")) {
        return { rows: [{ sequence: "1" }], rowCount: 1 };
      }
      throw new Error(`Unexpected mock SQL: ${normalized}`);
    },
  } as unknown as PoolClient;
  setClientDialectCapabilities(client, capabilities);
  const pool = {
    connect: async () => client,
  } as unknown as Pool;
  return { pool, queries };
}

function assertNoBodySelectedInClaimChecks(queries: readonly RecordedQuery[]): void {
  const claimSelects = queries.filter(
    (entry) => entry.sql.startsWith("SELECT ") && entry.sql.includes("FROM ha_content_blobs"),
  );
  for (const entry of claimSelects) {
    assert.doesNotMatch(
      entry.sql,
      /^SELECT\b[^]*\bbody\b[^]*\bFROM ha_content_blobs\b/iu,
      `claim verification must never select body column: ${entry.sql}`,
    );
  }
}

test("newly inserted blobs skip ha_content_blobs SELECT on both PostgreSQL and openGauss", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-pg-blob-skip-"));
  initRepo(rootDir);
  const sqlite = makeTaskEventStore({ repoId: "claim-repo", rootDir });
  try {
    const first = docBundle(sqlite, "fresh blob body\n", 1, "op-fresh-1", "harness/fresh-1.md");
    const second = docBundle(sqlite, "second fresh blob\n", 2, "op-fresh-2", "harness/fresh-2.md");
    const combined = { ...second, preceding: [first] };

    for (const [label, capabilities] of [
      ["postgresql", STANDARD_POSTGRES_DIALECT_CAPABILITIES],
      ["opengauss", OPENGAUSS_CAPABILITIES],
    ] as const) {
      const { pool, queries } = makeMockAppendPool({ capabilities });
      await executePostgresAppend(pool, scope, {
        repoId: "claim-repo",
        writerFence: { repoId: "claim-repo", holderId: "writer-1", epoch: 1 },
        expectedRevision: 0,
        bundle: combined,
      });

      const blobSelects = queries.filter(
        (entry) => entry.sql.startsWith("SELECT ") && entry.sql.includes("FROM ha_content_blobs"),
      );
      assert.equal(blobSelects.length, 0, `${label}: expected 0 SELECTs for newly inserted blobs`);

      const forUpdateIndex = queries.findIndex(
        (entry) => entry.sql.includes("FROM ha_repo_heads") && entry.sql.includes("FOR UPDATE"),
      );
      const blobUpsertIndex = queries.findIndex(
        (entry) =>
          entry.sql.startsWith("INSERT INTO ha_content_blobs") || entry.sql.startsWith("MERGE INTO ha_content_blobs"),
      );
      assert.ok(forUpdateIndex >= 0 && blobUpsertIndex > forUpdateIndex, `${label}: lock order must be preserved`);
      if (label === "opengauss") {
        const shareIndex = queries.findIndex((entry) =>
          entry.sql.includes("public.ha_acquire_repo_writer_epoch_share"),
        );
        assert.ok(shareIndex >= 0 && shareIndex < forUpdateIndex, "openGauss must keep authority->head lock order");
      }
    }
  } finally {
    await sqlite.drain();
    removeTempRepository(rootDir);
  }
});

test("pre-existing blob claims use one batched metadata-only SELECT without body column", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-pg-blob-batch-"));
  initRepo(rootDir);
  const sqlite = makeTaskEventStore({ repoId: "claim-repo", rootDir });
  try {
    const first = docBundle(sqlite, "preexisting blob one\n", 1, "op-pre-1", "harness/pre-1.md");
    const second = docBundle(sqlite, "preexisting blob two\n", 2, "op-pre-2", "harness/pre-2.md");
    const third = docBundle(sqlite, "newly inserted blob three\n", 3, "op-new-3", "harness/new-3.md");
    const combined = {
      ...third,
      preceding: [
        { ...first, blobs: [] },
        { ...second, blobs: [] },
      ],
    };

    for (const [label, capabilities] of [
      ["postgresql", STANDARD_POSTGRES_DIALECT_CAPABILITIES],
      ["opengauss", OPENGAUSS_CAPABILITIES],
    ] as const) {
      const { pool, queries } = makeMockAppendPool({
        capabilities,
        existingBlobs: [
          {
            tenantId: scope.tenantId,
            projectId: scope.projectId,
            sha256: first.blobs[0]!.sha256,
            size: first.blobs[0]!.size,
            body: Buffer.from(first.blobs[0]!.body),
            policyEpoch: scope.policyEpoch,
          },
          {
            tenantId: scope.tenantId,
            projectId: scope.projectId,
            sha256: second.blobs[0]!.sha256,
            size: second.blobs[0]!.size,
            body: Buffer.from(second.blobs[0]!.body),
            policyEpoch: scope.policyEpoch,
          },
        ],
      });

      await executePostgresAppend(pool, scope, {
        repoId: "claim-repo",
        writerFence: { repoId: "claim-repo", holderId: "writer-1", epoch: 1 },
        expectedRevision: 0,
        bundle: combined,
      });

      assertNoBodySelectedInClaimChecks(queries);
      const blobSelects = queries.filter(
        (entry) => entry.sql.startsWith("SELECT ") && entry.sql.includes("FROM ha_content_blobs"),
      );
      assert.equal(blobSelects.length, 1, `${label}: expected exactly one batched metadata SELECT`);
      assert.match(blobSelects[0]!.sql, /SELECT sha256,\s*size FROM ha_content_blobs/u);
      assert.match(blobSelects[0]!.sql, /sha256\s*=\s*ANY\(\$3::text\[\]\)/u);
      assert.deepEqual(blobSelects[0]!.params?.[2], [first.blobs[0]!.sha256, second.blobs[0]!.sha256]);
    }
  } finally {
    await sqlite.drain();
    removeTempRepository(rootDir);
  }
});

test("missing, size-mismatched, and RLS-hidden pre-existing claims fail closed with invalid_write_plan", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-pg-blob-fail-"));
  initRepo(rootDir);
  const sqlite = makeTaskEventStore({ repoId: "claim-repo", rootDir });
  try {
    const first = docBundle(sqlite, "claim failure blob\n", 1, "op-fail-1", "harness/fail-1.md");
    const sha256 = first.blobs[0]!.sha256;
    const size = first.blobs[0]!.size;

    const cases: readonly {
      readonly name: string;
      readonly existingBlobs: readonly StoredBlobEntry[];
      readonly supplyBlob: boolean;
    }[] = [
      { name: "missing blob", existingBlobs: [], supplyBlob: false },
      {
        name: "size mismatch",
        existingBlobs: [
          {
            tenantId: scope.tenantId,
            projectId: scope.projectId,
            sha256,
            size: size + 1,
            policyEpoch: scope.policyEpoch,
          },
        ],
        supplyBlob: false,
      },
      {
        name: "RLS-hidden policy_epoch with blobs: []",
        existingBlobs: [
          {
            tenantId: scope.tenantId,
            projectId: scope.projectId,
            sha256,
            size,
            policyEpoch: scope.policyEpoch - 1,
          },
        ],
        supplyBlob: false,
      },
      {
        name: "RLS-hidden policy_epoch collision when blob is supplied (rowCount=0)",
        existingBlobs: [
          {
            tenantId: scope.tenantId,
            projectId: scope.projectId,
            sha256,
            size,
            policyEpoch: scope.policyEpoch - 1,
          },
        ],
        supplyBlob: true,
      },
    ];

    for (const scenario of cases) {
      const { pool, queries } = makeMockAppendPool({ existingBlobs: scenario.existingBlobs });
      await assert.rejects(
        executePostgresAppend(pool, scope, {
          repoId: "claim-repo",
          writerFence: { repoId: "claim-repo", holderId: "writer-1", epoch: 1 },
          expectedRevision: 0,
          bundle: scenario.supplyBlob ? first : { ...first, blobs: [] },
        }),
        {
          code: "invalid_write_plan",
          message: "canonical event references a missing or mismatched content blob",
        },
        scenario.name,
      );
      assertNoBodySelectedInClaimChecks(queries);
    }
  } finally {
    await sqlite.drain();
    removeTempRepository(rootDir);
  }
});
