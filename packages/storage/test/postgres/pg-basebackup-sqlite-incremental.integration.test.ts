// harness-test-tier: integration
import test, { after, describe, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, createReadStream, existsSync, readFileSync, realpathSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import * as tar from "tar";
import type { Pool } from "pg";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text, sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { startBaseBackup } from "../../src/fleet-basebackup.ts";
import { HOTSET_STATE_FILENAME, SQLITE_IMPORT_BATCH_SIZE } from "../../src/postgres/pg-basebackup-sqlite.ts";
import { prepareSqlBaseBackup } from "../../src/postgres/pg-basebackup.ts";
import { openReplicaProjection } from "../../src/replica-projection.ts";
import { sqliteDatabasePath } from "../../src/store/sqlite-ledger-layout.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { assertSealedSqlite } from "./assert-sealed-sqlite.ts";
import { tmpdir } from "node:os";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import {
  postgresContentBlobSchemaStatements,
  POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS,
} from "../../src/postgres/event-ledger-schema.ts";
import { makePostgresTaskEventStore } from "../../src/postgres/pg-task-event-store.ts";
import { S3ContentBlobStore } from "../../src/postgres/s3-content-blob-store.ts";
import { openPgMigrationEndpoint } from "../../src/migration/postgres-endpoint.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { assertContentBlobRangeContract } from "../content-blob-range.assertions.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { startLocalS3Fixture } from "./s3-mock-server.fixture.ts";
import { readPgContentBlobDual } from "../../src/postgres/pg-blob-read.ts";
import { migratePgContentBlobsToS3 } from "../../src/postgres/migrate-pg-content-blobs.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { ensurePgProjectionSchema } from "../../src/pg/pg-projection-schema.ts";
import { assertContentParity } from "./pg-migration-content-compatibility.fixture.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-basebackup-sqlite-incremental", () => {
  const scope = {
      tenantId: "tenant-sqlite-incremental",
      projectId: "project-sqlite-incremental",
      readers: [],
      policyEpoch: 1,
    },
    recordedAt = "2026-11-28T00:00:00.000Z",
    writerHolder = "center-writer",
    actor = { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "codex" } };
  let fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>;

  before(async () => {
    fixture = await pgRuntimeFixture();
  });

  after(async () => {
    if (!fixture) return;
    await fixture.pool.end();
    await fixture.close();
  });

  interface SeedEvent {
    readonly revision: number;
    readonly opId: string;
    readonly eventType: string;
    readonly eventId: string;
    readonly occurredAt: string;
    readonly eventJson: string;
    readonly eventDigest: `sha256:${string}`;
  }

  interface SeedOutcome {
    readonly opId: string;
    readonly status: "accepted_durable" | "rejected";
    readonly firstRevision: number | null;
    readonly lastRevision: number | null;
    readonly rejectionCode: string | null;
    readonly memberOpIds: readonly string[];
    readonly sequence: number;
  }

  function digestText(text: string): `sha256:${string}` {
    return `sha256:${sha256Text(text)}`;
  }

  function seedEvent(revision: number, opId = `op_incremental_${revision}`): SeedEvent {
    const event = {
        schema: "task-event/v1",
        eventId: `ev_${opId}`,
        workspaceRevision: revision,
        opId,
        taskId: `task_incremental_${revision}`,
        type: "task_created",
        actor,
        source: "local",
        occurredAt: recordedAt,
        payload: {
          task: {
            schema: "task/v2",
            taskId: `task_incremental_${revision}`,
            title: `Task ${revision}`,
            taskClass: "standard",
            status: "planned",
            graph: REPLAY_TASK_GRAPH,
            currentNode: "implementation",
            iteration: 0,
            createdBy: actor,
            completionGateIds: [],
            presetSnapshotDigest: null,
            pinned: false,
          },
        },
      } as unknown as PersistedCanonicalEventV1,
      eventJson = serializePersistedCanonicalEvent(event);
    return {
      revision,
      opId,
      eventType: event.type,
      eventId: event.eventId,
      occurredAt: event.occurredAt,
      eventJson,
      eventDigest: digestText(eventJson),
    };
  }

  function seedEventShapeMigrationEvent(revision: number, sourceRevision: number, opId: string): SeedEvent {
    const event = {
        schema: "event-shape-migration/v1",
        eventId: `ev_${opId}`,
        workspaceRevision: revision,
        opId,
        type: "event_shape_migration_applied",
        actor,
        source: "local",
        occurredAt: recordedAt,
        payload: {
          migration: "settings.ci",
          version: 1,
          sourceRevision,
          affectedEvents: 1,
        },
      } as unknown as PersistedCanonicalEventV1,
      eventJson = serializePersistedCanonicalEvent(event);
    return {
      revision,
      opId,
      eventType: event.type,
      eventId: event.eventId,
      occurredAt: event.occurredAt,
      eventJson,
      eventDigest: digestText(eventJson),
    };
  }

  function acceptedOutcome(opId: string, revision: number, sequence = revision): SeedOutcome {
    return {
      opId,
      status: "accepted_durable",
      firstRevision: revision,
      lastRevision: revision,
      rejectionCode: null,
      memberOpIds: [opId],
      sequence,
    };
  }

  async function seedRepository(input: {
    readonly repoId: string;
    readonly history: string;
    readonly epoch: number;
    readonly events: readonly SeedEvent[];
    readonly outcomes: readonly SeedOutcome[];
  }): Promise<{ readonly headDigest: `sha256:${string}`; readonly headEventDigest: `sha256:${string}` }> {
    const head = input.events.reduce((current, event) => (event.revision > current.revision ? event : current));
    const headDigest = canonicalLedgerCut(input.repoId, {
      revision: head.revision,
      opId: head.opId,
      eventDigest: head.eventDigest,
    }).headDigest;
    const admin = fixture.adminPool;
    await admin.query(
      `INSERT INTO ha_repo_heads(tenant_id,project_id,repo_id,policy_epoch,writer_holder_id,writer_epoch)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [scope.tenantId, scope.projectId, input.repoId, scope.policyEpoch, writerHolder, input.epoch],
    );
    for (let offset = 0; offset < input.events.length; offset += 500) {
      const slice = input.events.slice(offset, offset + 500);
      await admin.query(
        `INSERT INTO ha_events(
           tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,
           policy_epoch,recorded_at,recorded_at_text)
         SELECT $1,$2,$3,revision::bigint,op_id,event_id,event_type,event_json,event_digest,occurred_at,$4,$5::timestamptz,$6
         FROM unnest($7::text[],$8::text[],$9::text[],$10::text[],$11::text[],$12::text[],$13::text[])
           AS row(revision,op_id,event_id,event_type,event_json,event_digest,occurred_at)`,
        [
          scope.tenantId,
          scope.projectId,
          input.repoId,
          scope.policyEpoch,
          recordedAt,
          recordedAt,
          slice.map((event) => String(event.revision)),
          slice.map((event) => event.opId),
          slice.map((event) => event.eventId),
          slice.map((event) => event.eventType),
          slice.map((event) => event.eventJson),
          slice.map((event) => event.eventDigest),
          slice.map((event) => event.occurredAt),
        ],
      );
    }
    for (let offset = 0; offset < input.outcomes.length; offset += 500) {
      const slice = input.outcomes.slice(offset, offset + 500);
      await admin.query(
        `INSERT INTO ha_command_outcomes(
           tenant_id,project_id,repo_id,op_id,status,first_revision,last_revision,intent_digest,intent_summary,
           rejection_code,recorded_at,member_op_ids,policy_epoch,recorded_at_text,replication_sequence)
         SELECT $1,$2,$3,op_id,status,NULLIF(first_revision,'')::bigint,NULLIF(last_revision,'')::bigint,
                intent_digest,intent_summary,NULLIF(rejection_code,''),$4::timestamptz,
                CASE WHEN members = '' THEN '{}'::text[] ELSE string_to_array(members, ',') END,
                $5,$6,sequence::bigint
         FROM unnest($7::text[],$8::text[],$9::text[],$10::text[],$11::text[],$12::text[],$13::text[],$14::text[],$15::text[])
           AS row(op_id,status,first_revision,last_revision,intent_digest,intent_summary,rejection_code,members,sequence)`,
        [
          scope.tenantId,
          scope.projectId,
          input.repoId,
          recordedAt,
          scope.policyEpoch,
          recordedAt,
          slice.map((outcome) => outcome.opId),
          slice.map((outcome) => outcome.status),
          slice.map((outcome) => String(outcome.firstRevision ?? "")),
          slice.map((outcome) => String(outcome.lastRevision ?? "")),
          slice.map((outcome) => digestText(outcome.opId)),
          slice.map((outcome) => `summary ${outcome.opId}`),
          slice.map((outcome) => outcome.rejectionCode ?? ""),
          slice.map((outcome) => outcome.memberOpIds.join(",")),
          slice.map((outcome) => String(outcome.sequence)),
        ],
      );
    }
    const sequencedOutcomes = input.outcomes.filter((outcome) => outcome.sequence > 0);
    for (let offset = 0; offset < sequencedOutcomes.length; offset += 500) {
      const slice = sequencedOutcomes.slice(offset, offset + 500);
      await admin.query(
        `INSERT INTO ha_replication_positions(
           tenant_id,project_id,repo_id,history,sequence,revision,last_op_id,head_digest,writer_holder_id,writer_epoch,policy_epoch)
         SELECT $1,$2,$3,$4,sequence::bigint,revision::bigint,op_id,$5,$6,$7,$8
         FROM unnest($9::text[],$10::text[],$11::text[]) AS row(sequence,revision,op_id)`,
        [
          scope.tenantId,
          scope.projectId,
          input.repoId,
          input.history,
          headDigest,
          writerHolder,
          input.epoch,
          scope.policyEpoch,
          slice.map((outcome) => String(outcome.sequence)),
          slice.map((outcome) => String(outcome.lastRevision ?? head.revision)),
          slice.map((outcome) => outcome.opId),
        ],
      );
    }
    const confirmedSequence = sequencedOutcomes.reduce((max, outcome) => Math.max(max, outcome.sequence), 0);
    await admin.query(
      `UPDATE ha_repo_heads SET revision=$4, replication_history=$5, head_op_id=$6, head_event_digest=$7,
         head_digest=$8, writer_holder_id=$9, writer_epoch=$10 WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3`,
      [
        scope.tenantId,
        scope.projectId,
        input.repoId,
        head.revision,
        input.history,
        head.opId,
        head.eventDigest,
        headDigest,
        writerHolder,
        input.epoch,
      ],
    );
    await admin.query(
      `INSERT INTO ha_repo_sync_watermarks(
         tenant_id,project_id,repo_id,replication_history,confirmed_revision,confirmed_sequence,policy_epoch)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        scope.tenantId,
        scope.projectId,
        input.repoId,
        input.history,
        head.revision,
        confirmedSequence,
        scope.policyEpoch,
      ],
    );
    return { headDigest, headEventDigest: head.eventDigest };
  }

  async function clearRepository(repoId: string): Promise<void> {
    for (const table of [
      "ha_repo_sync_watermarks",
      "ha_replication_positions",
      "ha_command_outcomes",
      "ha_events",
      "ha_repo_heads",
    ])
      await fixture.adminPool.query(`DELETE FROM ${table} WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3`, [
        scope.tenantId,
        scope.projectId,
        repoId,
      ]);
  }

  function observePool(pool: Pool, observe: (sql: string, params: readonly unknown[], rowCount: number) => void): Pool {
    return new Proxy(pool, {
      get(target, property, receiver) {
        if (property !== "connect") return Reflect.get(target, property, receiver);
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty !== "query") return Reflect.get(clientTarget, clientProperty, clientReceiver);
              return async (text: unknown, values?: unknown) => {
                const result =
                  values === undefined
                    ? await clientTarget.query(text as string)
                    : await clientTarget.query(text as string, values as never);
                observe(typeof text === "string" ? text : "", Array.isArray(values) ? values : [], result.rows.length);
                return result;
              };
            },
          });
        };
      },
    }) as Pool;
  }

  test("incremental SQLite materialization matches a cold build and rejects a mismatched history cache", async () => {
    const repoId = "repo-sqlite-incremental",
      seed = (count: number) => {
        const events = Array.from({ length: count }, (_, index) => seedEvent(index + 1));
        return { events, outcomes: events.map((event) => acceptedOutcome(event.opId, event.revision)) };
      },
      rollingCacheDirectory = path.join(fixture.root, "incremental-rolling-cache");
    await seedRepository({ repoId, history: "incremental-history", epoch: 7, ...seed(2) });
    const priorDirectory = path.join(fixture.root, "incremental-prior"),
      priorMetadata = await prepareSqlBaseBackup(
        {
          repoId,
          directory: priorDirectory,
          format: "v3",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
        },
        () => undefined,
        fixture.pool,
      );
    await clearRepository(repoId);
    const target = seed(4),
      targetHead = await seedRepository({ repoId, history: "incremental-history", epoch: 7, ...target }),
      observed: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    const incrementalDirectory = path.join(fixture.root, "incremental-catchup"),
      incrementalMetadata = await prepareSqlBaseBackup(
        {
          repoId,
          directory: incrementalDirectory,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
        },
        () => undefined,
        observePool(fixture.pool, (sql, params, rowCount) => observed.push({ sql, params, rowCount })),
      );
    assert.equal(priorMetadata.position.revision, 2);
    assert.equal(incrementalMetadata.position.revision, 4);
    const deltaQueries = observed.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(deltaQueries.length, 1);
    assert.equal(deltaQueries[0]!.params[3], 2);
    assert.equal(deltaQueries[0]!.rowCount, 2);

    const coldDirectory = path.join(fixture.root, "incremental-cold");
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: coldDirectory,
        format: "v3",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    const incrementalPayload = path.join(incrementalDirectory, "payload"),
      coldPayload = path.join(coldDirectory, "payload"),
      databasePath = (payload: string, relative: string) => path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, relative),
      incrementalLedgerPath = databasePath(incrementalPayload, "store/generations/3/ledger.sqlite"),
      coldLedgerPath = databasePath(coldPayload, "store/generations/3/ledger.sqlite"),
      incrementalProjectionPath = databasePath(incrementalPayload, "cache/task.sqlite");
    const incrementalLedger = openSqliteEventStore({
        databasePath: incrementalLedgerPath,
        repoId,
        generation: 3,
        readOnly: true,
      }),
      coldLedger = openSqliteEventStore({ databasePath: coldLedgerPath, repoId, generation: 3, readOnly: true });
    try {
      assert.deepEqual(incrementalLedger.eventRows(), coldLedger.eventRows());
      assert.deepEqual(incrementalLedger.outcomes(), coldLedger.outcomes());
      assert.equal(incrementalLedger.headIdentity()?.eventDigest, targetHead.headEventDigest);
    } finally {
      incrementalLedger.close();
      coldLedger.close();
    }
    assertSealedSqlite(incrementalLedgerPath);
    assertSealedSqlite(incrementalProjectionPath);
    const readCopy = (payload: string, name: string) => {
      const root = path.join(fixture.root, name);
      cpSync(path.join(payload, BASE_BACKUP_ARCHIVE_ROOT), root, { recursive: true });
      return root;
    };
    const incrementalRoot = readCopy(incrementalPayload, "incremental-readonly"),
      coldRoot = readCopy(coldPayload, "cold-readonly"),
      incrementalProjection = openReplicaProjection({
        repoId,
        rootDir: incrementalRoot,
        ledgerPath: path.join(incrementalRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(incrementalRoot, "cache/task.sqlite"),
        generation: 3,
      }),
      coldProjection = openReplicaProjection({
        repoId,
        rootDir: coldRoot,
        ledgerPath: path.join(coldRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(coldRoot, "cache/task.sqlite"),
        generation: 3,
      });
    try {
      assert.equal(incrementalProjection.projection.readCut().watermark, 4);
      assert.equal(incrementalProjection.projection.readStateDigest(), coldProjection.projection.readStateDigest());
    } finally {
      incrementalProjection.close();
      coldProjection.close();
    }

    const sharedFormatQueries: { sql: string; rowCount: number }[] = [];
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: path.join(fixture.root, "incremental-shared-v3"),
        format: "v3",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, _params, rowCount) => sharedFormatQueries.push({ sql, rowCount })),
    );
    const sharedOutcomeQueries = sharedFormatQueries.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(sharedOutcomeQueries[0]?.rowCount, 0);

    const mismatchedDirectory = path.join(fixture.root, "incremental-wrong-history");
    cpSync(path.join(priorDirectory, "payload"), mismatchedDirectory, { recursive: true });
    const wrongLedger = new DatabaseSync(
      sqliteDatabasePath(databasePath(mismatchedDirectory, "store/generations/3/ledger.sqlite")),
    );
    try {
      wrongLedger.prepare("UPDATE replication_state SET history=? WHERE singleton=1").run("different-history");
    } finally {
      wrongLedger.close();
    }
    const fallbackQueries: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: path.join(fixture.root, "incremental-history-fallback"),
        format: "v3",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        priorSqliteBaseBackupDirectory: mismatchedDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => fallbackQueries.push({ sql, params, rowCount })),
    );
    const fullOutcomeQueries = fallbackQueries.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(fullOutcomeQueries[0]?.params[3], -1);
    assert.equal(fullOutcomeQueries[0]?.rowCount, 4);
  });

  test("cold and incremental SQLite materialization preserve all legacy replication_sequence=0 outcomes across pages", async () => {
    const repoId = "repo-sqlite-legacy-seq0",
      legacyEventCount = 600,
      legacyNullOutcomeCount = SQLITE_IMPORT_BATCH_SIZE - legacyEventCount + 50,
      sequencedCount = 5;
    assert.ok(legacyEventCount + legacyNullOutcomeCount > SQLITE_IMPORT_BATCH_SIZE);
    // Deliberately reverse lexicographic op_id order on legacy event rows so ordering by op_id alone
    // would violate monotonic workspaceRevision allocation during SQLite import.
    const legacyEvents = Array.from({ length: legacyEventCount }, (_, index) => {
        const revision = index + 1;
        const opId = `op_legacy_${String(legacyEventCount - index).padStart(4, "0")}_r${revision}`;
        return seedEvent(revision, opId);
      }),
      legacyEventOutcomes: SeedOutcome[] = legacyEvents.map((event) => acceptedOutcome(event.opId, event.revision, 0)),
      legacyNullOutcomes: SeedOutcome[] = Array.from({ length: legacyNullOutcomeCount }, (_, index) => ({
        opId: `op_legacy_null_${String(index + 1).padStart(4, "0")}`,
        status: index % 2 === 0 ? "accepted_durable" : "rejected",
        firstRevision: null,
        lastRevision: null,
        rejectionCode: index % 2 === 0 ? null : "legacy_rejected",
        memberOpIds: [],
        sequence: 0,
      })),
      sequencedEvents = Array.from({ length: sequencedCount }, (_, index) => {
        const revision = legacyEventCount + index + 1;
        return seedEvent(revision, `op_seq_${index + 1}`);
      }),
      sequencedOutcomes: SeedOutcome[] = sequencedEvents.map((event, index) =>
        acceptedOutcome(event.opId, event.revision, index + 1),
      ),
      baseEvents = [...legacyEvents, ...sequencedEvents],
      baseOutcomes = [...legacyEventOutcomes, ...legacyNullOutcomes, ...sequencedOutcomes];
    await seedRepository({
      repoId,
      history: "legacy-seq0-history",
      epoch: 8,
      events: baseEvents,
      outcomes: baseOutcomes,
    });
    await fixture.adminPool.query(
      `INSERT INTO ha_command_outcomes(
         tenant_id,project_id,repo_id,op_id,status,first_revision,last_revision,intent_digest,intent_summary,
         rejection_code,recorded_at,member_op_ids,policy_epoch,recorded_at_text,replication_sequence)
       VALUES($1,$2,$3,'op_unconfirmed_null','rejected',NULL,NULL,$4,'unconfirmed','unconfirmed',$5::timestamptz,'{}'::text[],$6,$7,NULL)`,
      [
        scope.tenantId,
        scope.projectId,
        repoId,
        digestText("op_unconfirmed_null"),
        recordedAt,
        scope.policyEpoch,
        recordedAt,
      ],
    );
    const rollingCacheDirectory = path.join(fixture.root, "legacy-seq0-rolling-cache"),
      coldDirectory = path.join(fixture.root, "legacy-seq0-cold"),
      observedCold: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    const coldMetadata = await prepareSqlBaseBackup(
      {
        repoId,
        directory: coldDirectory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => observedCold.push({ sql, params, rowCount })),
    );
    assert.deepEqual(coldMetadata.position, {
      history: "legacy-seq0-history",
      sequence: sequencedCount,
      revision: legacyEventCount + sequencedCount,
    });
    const coldOutcomeQueries = observedCold.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(coldOutcomeQueries.length, 2);
    assert.ok(coldOutcomeQueries.every((query) => !/\bOFFSET\b/iu.test(query.sql)));
    const coldLedgerPath = path.join(
        coldDirectory,
        "payload",
        BASE_BACKUP_ARCHIVE_ROOT,
        "store/generations/3/ledger.sqlite",
      ),
      coldLedger = openSqliteEventStore({ databasePath: coldLedgerPath, repoId, generation: 3, readOnly: true });
    try {
      assert.equal(coldLedger.revision(), legacyEventCount + sequencedCount);
      const outcomes = coldLedger.outcomes();
      assert.equal(outcomes.length, baseOutcomes.length);
      const opIds = new Set(outcomes.map((row) => row.opId));
      assert.equal(opIds.size, baseOutcomes.length);
      assert.equal(coldLedger.outcome(legacyEvents[0]!.opId)?.firstRevision, 1);
      assert.equal(coldLedger.outcome(legacyNullOutcomes[0]!.opId)?.status, "accepted_durable");
      assert.equal(coldLedger.outcome(legacyNullOutcomes.at(-1)!.opId)?.status, "rejected");
      assert.equal(coldLedger.outcome("op_seq_5")?.firstRevision, legacyEventCount + sequencedCount);
      assert.equal(coldLedger.outcome("op_unconfirmed_null"), null);
    } finally {
      coldLedger.close();
    }

    // Incremental reuse on top of a cache containing legacy replication_sequence=0 outcomes.
    await clearRepository(repoId);
    const deltaEvents = Array.from({ length: 3 }, (_, index) => {
        const revision = legacyEventCount + sequencedCount + index + 1;
        return seedEvent(revision, `op_seq_${sequencedCount + index + 1}`);
      }),
      deltaOutcomes = deltaEvents.map((event, index) =>
        acceptedOutcome(event.opId, event.revision, sequencedCount + index + 1),
      );
    await seedRepository({
      repoId,
      history: "legacy-seq0-history",
      epoch: 8,
      events: [...baseEvents, ...deltaEvents],
      outcomes: [...baseOutcomes, ...deltaOutcomes],
    });
    const observedIncremental: { sql: string; params: readonly unknown[]; rowCount: number }[] = [],
      incrementalDirectory = path.join(fixture.root, "legacy-seq0-incremental");
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: incrementalDirectory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => observedIncremental.push({ sql, params, rowCount })),
    );
    const incOutcomeQueries = observedIncremental.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(incOutcomeQueries.length, 1);
    assert.equal(incOutcomeQueries[0]?.params[3], sequencedCount);
    assert.equal(incOutcomeQueries[0]?.rowCount, deltaOutcomes.length);
    const incLedger = openSqliteEventStore({
      databasePath: path.join(
        incrementalDirectory,
        "payload",
        BASE_BACKUP_ARCHIVE_ROOT,
        "store/generations/3/ledger.sqlite",
      ),
      repoId,
      generation: 3,
      readOnly: true,
    });
    try {
      assert.equal(incLedger.revision(), legacyEventCount + sequencedCount + deltaEvents.length);
      assert.equal(incLedger.outcomes().length, baseOutcomes.length + deltaOutcomes.length);
    } finally {
      incLedger.close();
    }

    // Also verify prior.sequence === 0 reuse -> sequence > 0 transition has zero duplicates or drops.
    const onlySeq0RepoId = "repo-sqlite-only-seq0",
      onlySeq0Events = [seedEvent(1, "op_only0_b"), seedEvent(2, "op_only0_a")],
      onlySeq0Outcomes = onlySeq0Events.map((event) => acceptedOutcome(event.opId, event.revision, 0)),
      onlySeq0Cache = path.join(fixture.root, "only-seq0-cache");
    await seedRepository({
      repoId: onlySeq0RepoId,
      history: "only-seq0-history",
      epoch: 9,
      events: onlySeq0Events,
      outcomes: onlySeq0Outcomes,
    });
    const seq0Meta = await prepareSqlBaseBackup(
      {
        repoId: onlySeq0RepoId,
        directory: path.join(fixture.root, "only-seq0-cold"),
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: onlySeq0Cache,
      },
      () => undefined,
      fixture.pool,
    );
    assert.deepEqual(seq0Meta.position, { history: "only-seq0-history", sequence: 0, revision: 2 });
    await clearRepository(onlySeq0RepoId);
    const nextEvent = seedEvent(3, "op_only0_seq1"),
      nextOutcome = acceptedOutcome(nextEvent.opId, nextEvent.revision, 1),
      observedSeq0Inc: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    await seedRepository({
      repoId: onlySeq0RepoId,
      history: "only-seq0-history",
      epoch: 9,
      events: [...onlySeq0Events, nextEvent],
      outcomes: [...onlySeq0Outcomes, nextOutcome],
    });
    const seq0IncDir = path.join(fixture.root, "only-seq0-inc");
    await prepareSqlBaseBackup(
      {
        repoId: onlySeq0RepoId,
        directory: seq0IncDir,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: onlySeq0Cache,
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => observedSeq0Inc.push({ sql, params, rowCount })),
    );
    const seq0IncQueries = observedSeq0Inc.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(seq0IncQueries.length, 1);
    assert.equal(seq0IncQueries[0]?.params[3], 0);
    assert.equal(seq0IncQueries[0]?.rowCount, 1);
    const seq0IncLedger = openSqliteEventStore({
      databasePath: path.join(seq0IncDir, "payload", BASE_BACKUP_ARCHIVE_ROOT, "store/generations/3/ledger.sqlite"),
      repoId: onlySeq0RepoId,
      generation: 3,
      readOnly: true,
    });
    try {
      assert.equal(seq0IncLedger.revision(), 3);
      assert.equal(seq0IncLedger.outcomes().length, 3);
    } finally {
      seq0IncLedger.close();
    }
  });

  test("incremental SQLite materialization replays task.sqlite from revision 0 when delta contains event-shape-migration/v1", async () => {
    const repoId = "repo-sqlite-shape-migration",
      rollingCacheDirectory = path.join(fixture.root, "shape-migration-rolling-cache"),
      baseEvents = [seedEvent(1), seedEvent(2)],
      baseOutcomes = baseEvents.map((event) => acceptedOutcome(event.opId, event.revision));
    await seedRepository({
      repoId,
      history: "shape-migration-history",
      epoch: 10,
      events: baseEvents,
      outcomes: baseOutcomes,
    });
    const priorDirectory = path.join(fixture.root, "shape-migration-prior"),
      priorMetadata = await prepareSqlBaseBackup(
        {
          repoId,
          directory: priorDirectory,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
        },
        () => undefined,
        fixture.pool,
      );
    assert.equal(priorMetadata.position.revision, 2);

    await clearRepository(repoId);
    const migrationEvent = seedEventShapeMigrationEvent(3, 2, "op_shape_migration_3"),
      afterMigrationEvent = seedEvent(4),
      targetEvents = [...baseEvents, migrationEvent, afterMigrationEvent],
      targetOutcomes = targetEvents.map((event) => acceptedOutcome(event.opId, event.revision));
    await seedRepository({
      repoId,
      history: "shape-migration-history",
      epoch: 10,
      events: targetEvents,
      outcomes: targetOutcomes,
    });
    const incrementalDirectory = path.join(fixture.root, "shape-migration-incremental"),
      incrementalMetadata = await prepareSqlBaseBackup(
        {
          repoId,
          directory: incrementalDirectory,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
        },
        () => undefined,
        fixture.pool,
      );
    assert.deepEqual(incrementalMetadata.position, {
      history: "shape-migration-history",
      sequence: 4,
      revision: 4,
    });
    const manifest = JSON.parse(readFileSync(path.join(rollingCacheDirectory, "current.json"), "utf8")) as {
      readonly revision: number;
      readonly sequence: number;
    };
    assert.equal(manifest.revision, 4);
    assert.equal(manifest.sequence, 4);

    const coldDirectory = path.join(fixture.root, "shape-migration-cold");
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: coldDirectory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    const incrementalPayload = path.join(incrementalDirectory, "payload"),
      coldPayload = path.join(coldDirectory, "payload"),
      incLedgerPath = path.join(incrementalPayload, BASE_BACKUP_ARCHIVE_ROOT, "store/generations/3/ledger.sqlite"),
      incProjectionPath = path.join(incrementalPayload, BASE_BACKUP_ARCHIVE_ROOT, "cache/task.sqlite");
    assertSealedSqlite(incLedgerPath);
    assertSealedSqlite(incProjectionPath);
    const copyRoot = (payload: string, name: string) => {
      const root = path.join(fixture.root, name);
      cpSync(path.join(payload, BASE_BACKUP_ARCHIVE_ROOT), root, { recursive: true });
      return root;
    };
    const incRoot = copyRoot(incrementalPayload, "shape-migration-inc-readonly"),
      coldRoot = copyRoot(coldPayload, "shape-migration-cold-readonly"),
      incProjection = openReplicaProjection({
        repoId,
        rootDir: incRoot,
        ledgerPath: path.join(incRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(incRoot, "cache/task.sqlite"),
        generation: 3,
      }),
      coldProjection = openReplicaProjection({
        repoId,
        rootDir: coldRoot,
        ledgerPath: path.join(coldRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(coldRoot, "cache/task.sqlite"),
        generation: 3,
      });
    try {
      assert.equal(incProjection.projection.readCut().watermark, 4);
      assert.equal(incProjection.projection.readStateDigest(), coldProjection.projection.readStateDigest());
    } finally {
      incProjection.close();
      coldProjection.close();
    }

    // Subsequent incremental reuse after the migration advances normally from revision 4 -> 5.
    await clearRepository(repoId);
    const fifthEvent = seedEvent(5),
      fifthEvents = [...targetEvents, fifthEvent],
      fifthOutcomes = fifthEvents.map((event) => acceptedOutcome(event.opId, event.revision)),
      followUpObserved: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    await seedRepository({
      repoId,
      history: "shape-migration-history",
      epoch: 10,
      events: fifthEvents,
      outcomes: fifthOutcomes,
    });
    const followUpMetadata = await prepareSqlBaseBackup(
      {
        repoId,
        directory: path.join(fixture.root, "shape-migration-followup"),
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => followUpObserved.push({ sql, params, rowCount })),
    );
    assert.equal(followUpMetadata.position.revision, 5);
    const followUpOutcomeQueries = followUpObserved.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(followUpOutcomeQueries.length, 1);
    assert.equal(followUpOutcomeQueries[0]?.params[3], 4);
    assert.equal(followUpOutcomeQueries[0]?.rowCount, 1);
    const followUpManifest = JSON.parse(readFileSync(path.join(rollingCacheDirectory, "current.json"), "utf8")) as {
      readonly revision: number;
      readonly sequence: number;
    };
    assert.equal(followUpManifest.revision, 5);
    assert.equal(followUpManifest.sequence, 5);
  });

  test("pre-transaction prior SQLite cache prep runs before PG BEGIN and fails closed on corruption or cut mismatch", async () => {
    const repoId = "repo-sqlite-pre-tx-contract",
      makeSeed = (count: number) => {
        const events = Array.from({ length: count }, (_, index) => seedEvent(index + 1));
        return { events, outcomes: events.map((event) => acceptedOutcome(event.opId, event.revision)) };
      },
      databasePath = (payload: string, relative: string) => path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, relative);

    // 1. Seed revision 1..2 and build a valid prior SQLite cache.
    await seedRepository({ repoId, history: "pre-tx-history", epoch: 11, ...makeSeed(2) });
    const priorDirectory = path.join(fixture.root, "pre-tx-prior");
    const priorMeta = await prepareSqlBaseBackup(
      {
        repoId,
        directory: priorDirectory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    assert.equal(priorMeta.position.revision, 2);
    const validPriorPayload = path.join(priorDirectory, "payload");

    // 2. Advance PG repository to revision 4 and prove prior validation, copy, and 0..prior.revision event scan finish BEFORE pool.connect() / BEGIN.
    await clearRepository(repoId);
    await seedRepository({ repoId, history: "pre-tx-history", epoch: 11, ...makeSeed(4) });
    const orderingDirectory = path.join(fixture.root, "pre-tx-ordering"),
      orderingPayload = path.join(orderingDirectory, "payload"),
      stagedLedgerPath = databasePath(orderingPayload, "store/generations/3/ledger.sqlite"),
      stagedProjectionPath = databasePath(orderingPayload, "cache/task.sqlite"),
      priorLedgerPath = databasePath(validPriorPayload, "store/generations/3/ledger.sqlite"),
      priorProjectionPath = databasePath(validPriorPayload, "cache/task.sqlite"),
      canonicalFixtureRoot = realpathSync(fixture.root),
      canonicalUnderFixture = (target: string) => path.join(canonicalFixtureRoot, path.relative(fixture.root, target)),
      canonicalStagedLedgerPath = canonicalUnderFixture(stagedLedgerPath),
      canonicalPriorLedgerPath = canonicalUnderFixture(priorLedgerPath),
      canonicalPriorProjectionPath = canonicalUnderFixture(priorProjectionPath),
      orderingEvents: string[] = [],
      priorScannedRevisionsBeforeBegin: number[] = [],
      priorScannedRevisionsAfterBegin: number[] = [],
      priorScanReaders = new WeakSet<DatabaseSync>();
    let ledgerExistedBeforeConnect = false;
    let projectionExistedBeforeConnect = false;
    let stagedRevisionBeforeBegin: number | null = null;
    let pgBeginSeen = false;
    const orderingPool = new Proxy(fixture.pool, {
      get(target, property, receiver) {
        if (property !== "connect") return Reflect.get(target, property, receiver);
        return async () => {
          orderingEvents.push("pg_connect");
          ledgerExistedBeforeConnect = existsSync(stagedLedgerPath);
          projectionExistedBeforeConnect = existsSync(stagedProjectionPath);
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty !== "query") return Reflect.get(clientTarget, clientProperty, clientReceiver);
              return async (text: unknown, values?: unknown) => {
                if (typeof text === "string" && text.startsWith("BEGIN")) {
                  pgBeginSeen = true;
                  orderingEvents.push(text);
                  if (existsSync(stagedLedgerPath)) {
                    const probe = openSqliteEventStore({
                      databasePath: stagedLedgerPath,
                      repoId,
                      generation: 3,
                      readOnly: true,
                    });
                    try {
                      stagedRevisionBeforeBegin = probe.revision();
                    } finally {
                      probe.close();
                    }
                  }
                }
                return values === undefined
                  ? clientTarget.query(text as string)
                  : clientTarget.query(text as string, values as never);
              };
            },
          });
        };
      },
    }) as Pool;
    const origPrepare = DatabaseSync.prototype.prepare;
    const origClose = DatabaseSync.prototype.close;
    const recordScannedEventRows = (db: DatabaseSync, rows: ReadonlyArray<{ readonly event_json?: unknown }>): void => {
      const priorRevs: number[] = [];
      for (const row of rows) {
        if (typeof row.event_json === "string") {
          const parsed = JSON.parse(row.event_json) as { readonly workspaceRevision?: unknown };
          if (typeof parsed.workspaceRevision === "number" && parsed.workspaceRevision <= 2) {
            priorRevs.push(parsed.workspaceRevision);
          }
        }
      }
      if (priorRevs.length > 0) {
        priorScanReaders.add(db);
        if (pgBeginSeen) {
          priorScannedRevisionsAfterBegin.push(...priorRevs);
          orderingEvents.push(`prior_event_scan_read_after_begin:${priorRevs.join(",")}`);
        } else {
          priorScannedRevisionsBeforeBegin.push(...priorRevs);
          orderingEvents.push(`prior_event_scan_read:${priorRevs.join(",")}`);
        }
      }
    };
    const wrapPriorEventScanStatement = (db: DatabaseSync, stmt: ReturnType<DatabaseSync["prepare"]>): void => {
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...args: Parameters<typeof origAll>) => {
        const rows = origAll(...args) as ReadonlyArray<{ readonly event_json?: unknown }>;
        recordScannedEventRows(db, rows);
        return rows;
      }) as typeof stmt.all;
      const origIterate = stmt.iterate.bind(stmt);
      stmt.iterate = ((...args: Parameters<typeof origIterate>) => {
        const iter = origIterate(...args);
        return {
          [Symbol.iterator]() {
            return this;
          },
          next() {
            const step = iter.next();
            if (!step.done && step.value && typeof step.value === "object") {
              recordScannedEventRows(db, [step.value as { readonly event_json?: unknown }]);
            }
            return step;
          },
          return(value?: unknown) {
            return iter.return ? iter.return(value) : { done: true, value };
          },
        } as ReturnType<typeof origIterate>;
      }) as typeof stmt.iterate;
    };
    DatabaseSync.prototype.prepare = function prepare(this: DatabaseSync, sql: string) {
      const stmt = origPrepare.call(this, sql);
      const rawLocation = this.location();
      const canonicalLocation =
        typeof rawLocation === "string" && existsSync(rawLocation) ? realpathSync(rawLocation) : null;
      if (sql.includes("PRAGMA quick_check")) {
        if (canonicalLocation === canonicalPriorLedgerPath || canonicalLocation === canonicalPriorProjectionPath) {
          const label =
            canonicalLocation === canonicalPriorLedgerPath
              ? "prior_quick_check:ledger"
              : "prior_quick_check:projection";
          const origGet = stmt.get.bind(stmt);
          stmt.get = ((...args: Parameters<typeof origGet>) => {
            orderingEvents.push(label);
            return origGet(...args);
          }) as typeof stmt.get;
        }
      } else if (
        canonicalLocation === canonicalStagedLedgerPath &&
        /FROM\s+event\b/iu.test(sql) &&
        sql.includes("event_json")
      ) {
        wrapPriorEventScanStatement(this, stmt);
      }
      return stmt;
    };
    DatabaseSync.prototype.close = function close(this: DatabaseSync) {
      if (priorScanReaders.has(this)) {
        priorScanReaders.delete(this);
        orderingEvents.push(pgBeginSeen ? "prior_event_scan_closed_after_begin" : "prior_event_scan_closed");
      }
      return origClose.call(this);
    };
    let orderingMeta: Awaited<ReturnType<typeof prepareSqlBaseBackup>>;
    try {
      orderingMeta = await prepareSqlBaseBackup(
        {
          repoId,
          directory: orderingDirectory,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          priorSqliteBaseBackupDirectory: validPriorPayload,
        },
        () => undefined,
        orderingPool,
      );
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
      DatabaseSync.prototype.close = origClose;
    }
    assert.equal(orderingMeta.position.revision, 4);
    assert.equal(ledgerExistedBeforeConnect, true, "prior ledger.sqlite must be staged BEFORE pool.connect()");
    assert.equal(projectionExistedBeforeConnect, true, "prior task.sqlite must be staged BEFORE pool.connect()");
    assert.equal(stagedRevisionBeforeBegin, 2, "prior ledger.sqlite revision 2 must be staged BEFORE PG BEGIN");
    assert.deepEqual(
      priorScannedRevisionsBeforeBegin,
      [1, 2],
      `prior events 1..2 must be scanned into hotset tracker BEFORE PG BEGIN (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.deepEqual(
      priorScannedRevisionsAfterBegin,
      [],
      `prior events 1..2 must not be scanned after PG BEGIN (timeline=${JSON.stringify(orderingEvents)})`,
    );
    const quickCheckLedgerIndex = orderingEvents.indexOf("prior_quick_check:ledger");
    const quickCheckProjectionIndex = orderingEvents.indexOf("prior_quick_check:projection");
    const priorScanReadIndex = orderingEvents.indexOf("prior_event_scan_read:1,2");
    const priorScanClosedIndex = orderingEvents.indexOf("prior_event_scan_closed");
    const connectIndex = orderingEvents.indexOf("pg_connect");
    const beginIndex = orderingEvents.findIndex((entry) => entry.includes("BEGIN ISOLATION LEVEL REPEATABLE READ"));
    assert.ok(
      quickCheckLedgerIndex >= 0,
      `expected prior ledger PRAGMA quick_check (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.ok(
      quickCheckProjectionIndex >= 0,
      `expected prior projection PRAGMA quick_check (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.ok(
      priorScanReadIndex > Math.max(quickCheckLedgerIndex, quickCheckProjectionIndex),
      `expected prior event scan after PRAGMA quick_check (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.ok(
      priorScanClosedIndex > priorScanReadIndex,
      `expected prior event scan reader to close after scanning events (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.ok(
      connectIndex > priorScanClosedIndex,
      `expected prior event scan to finish BEFORE pool.connect() (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assert.ok(
      beginIndex > connectIndex,
      `expected REPEATABLE READ PG BEGIN after pool.connect() (timeline=${JSON.stringify(orderingEvents)})`,
    );
    assertSealedSqlite(stagedLedgerPath);
    assertSealedSqlite(stagedProjectionPath);

    // Cold reference at revision 4 for parity checks.
    const coldRev4Dir = path.join(fixture.root, "pre-tx-cold-rev4");
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: coldRev4Dir,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    const coldRev4Payload = path.join(coldRev4Dir, "payload");

    // 3. Corrupted prior ledger.sqlite (interior B-tree page) and task.sqlite (header) both fail closed via PRAGMA quick_check -> full PG fallback.
    for (const [label, relativeCorruptPath, corruptOffset] of [
      ["corrupt-ledger-btree-page", "store/generations/3/ledger.sqlite", 4096],
      ["corrupt-projection-header", "cache/task.sqlite", 0],
    ] as const) {
      const corruptPriorDir = path.join(fixture.root, `pre-tx-${label}-prior`);
      cpSync(validPriorPayload, corruptPriorDir, { recursive: true });
      const targetCorruptFile = databasePath(corruptPriorDir, relativeCorruptPath);
      const bytes = Buffer.from(readFileSync(targetCorruptFile));
      const start = bytes.length > corruptOffset + 512 ? corruptOffset : 0;
      bytes.fill(0xff, start, Math.min(bytes.length, start + 512));
      writeFileSync(targetCorruptFile, bytes);

      const fallbackObserved: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
      const fallbackDir = path.join(fixture.root, `pre-tx-${label}-out`);
      const fallbackMeta = await prepareSqlBaseBackup(
        {
          repoId,
          directory: fallbackDir,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          priorSqliteBaseBackupDirectory: corruptPriorDir,
        },
        () => undefined,
        observePool(fixture.pool, (sql, params, rowCount) => fallbackObserved.push({ sql, params, rowCount })),
      );
      assert.equal(fallbackMeta.position.revision, 4, `${label}: fallback must reach revision 4`);
      const outcomeQueries = fallbackObserved.filter(
        (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
      );
      assert.equal(outcomeQueries[0]?.params[3], -1, `${label}: corrupted prior must fall back to full PG import`);
      assert.equal(outcomeQueries[0]?.rowCount, 4, `${label}: full PG import must read all 4 outcomes`);
      const fallbackPayload = path.join(fallbackDir, "payload");
      assertSealedSqlite(databasePath(fallbackPayload, "store/generations/3/ledger.sqlite"));
      assertSealedSqlite(databasePath(fallbackPayload, "cache/task.sqlite"));
      const fallbackLedger = openSqliteEventStore({
        databasePath: databasePath(fallbackPayload, "store/generations/3/ledger.sqlite"),
        repoId,
        generation: 3,
        readOnly: true,
      });
      const coldLedger = openSqliteEventStore({
        databasePath: databasePath(coldRev4Payload, "store/generations/3/ledger.sqlite"),
        repoId,
        generation: 3,
        readOnly: true,
      });
      try {
        assert.deepEqual(fallbackLedger.eventRows(), coldLedger.eventRows(), `${label}: ledger rows match cold build`);
        assert.deepEqual(fallbackLedger.outcomes(), coldLedger.outcomes(), `${label}: outcomes match cold build`);
      } finally {
        fallbackLedger.close();
        coldLedger.close();
      }
    }

    // 4. Cut mismatch (prior.revision=4 > cut.confirmedRevision=2): pre-staged prior is discarded cleanly inside tx -> full PG fallback at rev 2.
    await clearRepository(repoId);
    await seedRepository({ repoId, history: "pre-tx-history", epoch: 11, ...makeSeed(2) });
    const aheadObserved: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    const aheadOutDir = path.join(fixture.root, "pre-tx-ahead-fallback"),
      aheadOutPayload = path.join(aheadOutDir, "payload"),
      aheadStagedLedger = databasePath(aheadOutPayload, "store/generations/3/ledger.sqlite");
    let aheadWasStagedBeforeBegin = false;
    const aheadPool = new Proxy(
      observePool(fixture.pool, (sql, params, rowCount) => aheadObserved.push({ sql, params, rowCount })),
      {
        get(target, property, receiver) {
          if (property !== "connect") return Reflect.get(target, property, receiver);
          return async () => {
            aheadWasStagedBeforeBegin = existsSync(aheadStagedLedger);
            return target.connect();
          };
        },
      },
    ) as Pool;
    const aheadMeta = await prepareSqlBaseBackup(
      {
        repoId,
        directory: aheadOutDir,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        priorSqliteBaseBackupDirectory: coldRev4Payload,
      },
      () => undefined,
      aheadPool,
    );
    assert.equal(aheadWasStagedBeforeBegin, true, "valid revision-4 prior was pre-staged before PG cut check");
    assert.equal(aheadMeta.position.revision, 2, "cut mismatch must fall back cleanly to confirmed revision 2");
    const aheadOutcomeQueries = aheadObserved.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.equal(aheadOutcomeQueries[0]?.params[3], -1, "ahead prior must discard staged files and run full PG import");
    assert.equal(aheadOutcomeQueries[0]?.rowCount, 2, "full PG import must load only confirmed revisions 1..2");
    assertSealedSqlite(aheadStagedLedger);
    assertSealedSqlite(databasePath(aheadOutPayload, "cache/task.sqlite"));
    const aheadLedger = openSqliteEventStore({
      databasePath: aheadStagedLedger,
      repoId,
      generation: 3,
      readOnly: true,
    });
    const rev2Ledger = openSqliteEventStore({
      databasePath: databasePath(validPriorPayload, "store/generations/3/ledger.sqlite"),
      repoId,
      generation: 3,
      readOnly: true,
    });
    try {
      assert.equal(aheadLedger.revision(), 2);
      assert.deepEqual(aheadLedger.eventRows(), rev2Ledger.eventRows());
      assert.deepEqual(aheadLedger.outcomes(), rev2Ledger.outcomes());
    } finally {
      aheadLedger.close();
      rev2Ledger.close();
    }
    const readCopy = (payload: string, name: string) => {
      const root = path.join(fixture.root, name);
      cpSync(path.join(payload, BASE_BACKUP_ARCHIVE_ROOT), root, { recursive: true });
      return root;
    };
    const aheadProjRoot = readCopy(aheadOutPayload, "pre-tx-ahead-proj-readonly"),
      rev2ProjRoot = readCopy(validPriorPayload, "pre-tx-rev2-proj-readonly"),
      aheadProj = openReplicaProjection({
        repoId,
        rootDir: aheadProjRoot,
        ledgerPath: path.join(aheadProjRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(aheadProjRoot, "cache/task.sqlite"),
        generation: 3,
      }),
      rev2Proj = openReplicaProjection({
        repoId,
        rootDir: rev2ProjRoot,
        ledgerPath: path.join(rev2ProjRoot, "store/generations/3/ledger.sqlite"),
        projectionPath: path.join(rev2ProjRoot, "cache/task.sqlite"),
        generation: 3,
      });
    try {
      assert.equal(aheadProj.projection.readCut().watermark, 2);
      assert.equal(aheadProj.projection.readStateDigest(), rev2Proj.projection.readStateDigest());
    } finally {
      aheadProj.close();
      rev2Proj.close();
    }
  });

  test("rolling PG v4 worker basebackup publishes hotset-state.json without leaking into base.tar.zst and hits cache with 0 prior event reads", async () => {
    const repoId = "repo-sqlite-hotset-worker-v4";
    const makeSeed = (count: number) => {
      const events = Array.from({ length: count }, (_, index) => seedEvent(index + 1));
      return { events, outcomes: events.map((event) => acceptedOutcome(event.opId, event.revision)) };
    };
    const rollingCacheDir = path.join(fixture.root, "worker-v4-rolling-cache");

    // 1. First rolling backup via startBaseBackup (exercises zstd level 1 + deferSqliteBaseBackupCachePublish).
    await seedRepository({ repoId, history: "worker-v4-history", epoch: 12, ...makeSeed(3) });
    const firstOutDir = path.join(fixture.root, "worker-v4-first");
    const firstStarted = await startBaseBackup({
      repoId,
      directory: firstOutDir,
      format: "v4",
      mode: "split",
      storage: {
        backend: "postgres",
        connectionString: fixture.connectionString,
        authorityConnectionString: fixture.managementConnectionString,
        scope,
      },
      sqliteBaseBackupCacheDirectory: rollingCacheDir,
      deferSqliteBaseBackupCachePublish: true,
    });
    const firstArchive = await firstStarted.complete;
    assert.equal(firstArchive.metadata.schema, "fleet-basebackup/v4");
    assert.equal(path.basename(firstArchive.file), "base.tar.zst");
    assert.equal(existsSync(path.join(rollingCacheDir, HOTSET_STATE_FILENAME)), true);
    assert.equal(existsSync(path.join(rollingCacheDir, "current.json")), true);

    // Decompress base.tar.zst and verify hotset-state.json NEVER enters the archive.
    const archiveEntries: string[] = [];
    await pipeline(createReadStream(firstArchive.file), createZstdDecompress(), async (tarStream) => {
      const iterator = tarStream[Symbol.asyncIterator]();
      await tar.list({
        input: {
          [Symbol.asyncIterator]: () => ({
            next: () => iterator.next(),
            return: async () => ({ value: undefined, done: true }),
          }),
        },
        onEntry(entry) {
          archiveEntries.push(entry.path);
        },
      });
      for (;;) {
        const trailing = await iterator.next();
        if (trailing.done) break;
      }
    });
    assert.ok(archiveEntries.includes("backup.json"), `expected backup.json in archive: ${archiveEntries.join(", ")}`);
    assert.ok(
      archiveEntries.some((entry) => entry.endsWith("ledger.sqlite")),
      `expected ledger.sqlite in archive: ${archiveEntries.join(", ")}`,
    );
    assert.ok(
      archiveEntries.some((entry) => entry.endsWith("task.sqlite")),
      `expected task.sqlite in archive: ${archiveEntries.join(", ")}`,
    );
    assert.equal(
      archiveEntries.some((entry) => entry.includes(HOTSET_STATE_FILENAME) || entry.includes("objects.json")),
      false,
      `hotset-state.json and objects.json must never leak into base.tar.zst: ${archiveEntries.join(", ")}`,
    );

    // 2. Advance PG to revision 5 and verify next rolling prepareSqlBaseBackup skips prior event scan (0 prior reads).
    await clearRepository(repoId);
    await seedRepository({ repoId, history: "worker-v4-history", epoch: 12, ...makeSeed(5) });
    const secondOutDir = path.join(fixture.root, "worker-v4-second");
    const canonicalSecondLedger = path.join(
      realpathSync(fixture.root),
      "worker-v4-second",
      "payload",
      BASE_BACKUP_ARCHIVE_ROOT,
      "store/generations/3/ledger.sqlite",
    );
    let priorEventReads = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function prepare(this: DatabaseSync, sql: string) {
      const stmt = origPrepare.call(this, sql);
      const rawLocation = this.location();
      const canonicalLocation =
        typeof rawLocation === "string" && existsSync(rawLocation) ? realpathSync(rawLocation) : null;
      if (canonicalLocation === canonicalSecondLedger && /FROM\s+event\b/iu.test(sql) && sql.includes("event_json")) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: Parameters<typeof origAll>) => {
          const rows = origAll(...args) as ReadonlyArray<{ readonly event_json?: unknown }>;
          for (const row of rows) {
            if (typeof row.event_json === "string") {
              const parsed = JSON.parse(row.event_json) as { readonly workspaceRevision?: unknown };
              if (typeof parsed.workspaceRevision === "number" && parsed.workspaceRevision <= 3) priorEventReads += 1;
            }
          }
          return rows;
        }) as typeof stmt.all;
      }
      return stmt;
    };
    try {
      const secondMeta = await prepareSqlBaseBackup(
        {
          repoId,
          directory: secondOutDir,
          format: "v4",
          mode: "split",
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          sqliteBaseBackupCacheDirectory: rollingCacheDir,
        },
        () => undefined,
        fixture.pool,
      );
      assert.equal(secondMeta.position.revision, 5);
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }
    assert.equal(priorEventReads, 0, "rolling PG backup with valid hotset-state.json must perform 0 prior event reads");
    const updatedCheckpoint = JSON.parse(readFileSync(path.join(rollingCacheDir, HOTSET_STATE_FILENAME), "utf8")) as {
      readonly revision: number;
      readonly sequence: number;
    };
    assert.equal(updatedCheckpoint.revision, 5);
    assert.equal(updatedCheckpoint.sequence, 5);
  });
});

describe("pg-content-blob-range", () => {
  test("managed PostgreSQL content blob storage fulfills inline default, online migration, S3 Claim-Check dual-read, RLS gate, tamper rejection, basebackup, and migration export", async (t) => {
    const fixture = await pgRuntimeFixture();
    const s3 = await startLocalS3Fixture();
    const blobStore = new S3ContentBlobStore(s3.config());
    const workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-s3-blob-int-"));
    initRepo(workDir);
    const sqlite = makeTaskEventStore({ repoId: "pg-s3-claim-repo", rootDir: workDir });

    try {
      const scope = {
        tenantId: "tenant-content-range",
        projectId: "project-content-range",
        policyEpoch: 1,
        readers: ["reader-a"],
      };

      await t.test("unconfigured blobStore preserves exact PG inline behavior and range-read contract", async (sub) => {
        const inlineStore = makePostgresTaskEventStore({
          pool: fixture.pool,
          repoId: "pg-content-range-contract",
          scope,
        });
        const body = Buffer.from("range reads stay bounded across storage backends");
        const sha256 = sha256Bytes(body);
        const inlineBundle = docBundle(sqlite, body.toString("utf8"), 1, "op-inline-1", "harness/inline.md");
        await inlineStore.append(inlineBundle, 0, {
          repoId: "pg-content-range-contract",
          holderId: "writer-inline",
          epoch: 1,
        });

        const stored = (
          await fixture.adminPool.query<{ readonly storage_backend: string; readonly body: Buffer | null }>(
            "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
            [scope.tenantId, scope.projectId, sha256],
          )
        ).rows[0]!;
        assert.equal(stored.storage_backend, "pg");
        assert.deepEqual(stored.body, body);
        assert.equal(s3.requests.length, 0);

        await assertContentBlobRangeContract(
          sub,
          {
            readContentBlobRange: async (digest, offset, maxBytes) =>
              (await inlineStore.execute({
                operation: "content-range",
                sha256: digest,
                offset,
                maxBytes,
              })) as Uint8Array | null,
            readContentBlobSize: async (digest) =>
              (await inlineStore.execute({ operation: "content-size", sha256: digest })) as number | null,
          },
          sha256,
          body,
        );
        assert.equal(s3.requests.length, 0);
      });

      await t.test(
        "online-safe schema migration upgrades legacy non-null ha_content_blobs without data loss",
        async () => {
          const client = await fixture.adminPool.connect();
          try {
            await client.query("BEGIN");
            await client.query("CREATE SCHEMA legacy_blob_mig");
            await client.query("SET LOCAL search_path TO legacy_blob_mig, public");
            await client.query(`CREATE TABLE ha_content_blobs (
            tenant_id text NOT NULL,
            project_id text NOT NULL,
            sha256 text NOT NULL,
            size bigint NOT NULL CHECK (size >= 0),
            body bytea NOT NULL,
            readers text[] NOT NULL DEFAULT '{}',
            policy_epoch bigint NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (tenant_id, project_id, sha256),
            CHECK (octet_length(body) = size)
          )`);
            const legacyBody = Buffer.from("legacy-inline-row-before-migration");
            const legacySha = sha256Bytes(legacyBody);
            await client.query(
              "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch) VALUES($1,$2,$3,$4,$5,$6,$7)",
              ["t1", "p1", legacySha, legacyBody.byteLength, legacyBody, ["reader-a"], 1],
            );

            for (const stmt of postgresContentBlobSchemaStatements()) await client.query(stmt);
            // Re-running migration statements is idempotent.
            for (const stmt of postgresContentBlobSchemaStatements()) await client.query(stmt);

            const migrated = (
              await client.query<{ readonly storage_backend: string; readonly body: Buffer | null }>(
                "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id='t1' AND project_id='p1' AND sha256=$1",
                [legacySha],
              )
            ).rows[0]!;
            assert.equal(migrated.storage_backend, "pg");
            assert.deepEqual(migrated.body, legacyBody);
            // The trailing VALIDATE CONSTRAINT statements validated both NOT VALID constraints on the legacy table.
            const constraints = (
              await client.query<{ readonly conname: string; readonly convalidated: boolean }>(
                `SELECT c.conname, c.convalidated FROM pg_catalog.pg_constraint c
                   JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
                  WHERE t.relname = 'ha_content_blobs' AND pg_catalog.pg_table_is_visible(t.oid) AND c.contype = 'c'
                  ORDER BY c.conname`,
              )
            ).rows;
            assert.deepEqual(
              constraints.filter((row) => row.conname.startsWith("ha_content_blobs_")),
              [
                { conname: "ha_content_blobs_body_backend_check", convalidated: true },
                { conname: "ha_content_blobs_size_check", convalidated: true },
                { conname: "ha_content_blobs_storage_backend_check", convalidated: true },
              ],
            );

            // New S3 row with body=NULL and storage_backend='s3' is accepted; invalid combinations are rejected.
            const s3Sha = sha256Bytes(Buffer.from("new-s3-row-after-migration"));
            await client.query(
              "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch,storage_backend) VALUES($1,$2,$3,$4,NULL,$5,$6,'s3')",
              ["t1", "p1", s3Sha, 26, ["reader-a"], 1],
            );
            await client.query("SAVEPOINT invalid_backend_check");
            await assert.rejects(
              client.query(
                "INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,readers,policy_epoch,storage_backend) VALUES($1,$2,$3,$4,NULL,$5,$6,'pg')",
                ["t1", "p1", "a".repeat(64), 10, ["reader-a"], 1],
              ),
              /ha_content_blobs_body_backend_check/u,
            );
            await client.query("ROLLBACK TO SAVEPOINT invalid_backend_check");
            await client.query("ROLLBACK");
          } finally {
            client.release();
          }
        },
      );

      await t.test(
        "S3 Claim-Check write, zero-downtime dual-read, FORCE RLS gate, tamper/missing fail-closed, basebackup, and migration export",
        async (sub) => {
          const repoId = "pg-s3-dual-read-repo";
          const dualScope = {
            tenantId: "tenant-s3-dual",
            projectId: "project-s3-dual",
            policyEpoch: 1,
            readers: ["reader-a"],
          };
          const fence = { repoId, holderId: "writer-s3", epoch: 1 };

          // 1. Seed a legacy inline row via an inline backend (unconfigured blobStore) with full projection.
          const inlineBackend = createPgStorageBackend({ pool: fixture.pool, repoId, scope: dualScope });
          const legacyText = "legacy inline document before S3 rollout\n";
          const legacyBundle = docBundle(sqlite, legacyText, 1, "op-dual-1", "harness/legacy.md");
          const legacySha = legacyBundle.blobs[0]!.sha256;
          await inlineBackend.eventStore.append(legacyBundle, 0, fence);

          // 2. Append a new S3-backed blob via S3-enabled backend (tests Claim-Check + projection materialization).
          const s3Backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope: dualScope, blobStore });
          const s3Store = s3Backend.eventStore;
          const s3Text = "offloaded S3 document body with Claim-Check and native range reads\n";
          const s3Body = Buffer.from(s3Text, "utf8");
          const s3Bundle = docBundle(sqlite, s3Text, 2, "op-dual-2", "harness/offloaded.md");
          const s3Sha = s3Bundle.blobs[0]!.sha256;
          s3.clearRequests();
          await s3Store.append(s3Bundle, 1, fence);

          // Verify PG stores NULL body + storage_backend='s3' and S3 holds deterministic key.
          const s3Row = (
            await fixture.adminPool.query<{
              readonly size: string;
              readonly body: Buffer | null;
              readonly storage_backend: string;
            }>(
              "SELECT size, body, storage_backend FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
              [dualScope.tenantId, dualScope.projectId, s3Sha],
            )
          ).rows[0]!;
          assert.equal(Number(s3Row.size), s3Body.byteLength);
          assert.equal(s3Row.body, null);
          assert.equal(s3Row.storage_backend, "s3");

          const expectedKey = blobStore.keyFor({
            tenantId: dualScope.tenantId,
            projectId: dualScope.projectId,
            sha256: s3Sha,
          });
          assert.ok(s3.objects.has(`${s3.bucket}/${expectedKey}`));

          // 3. Zero-downtime dual-read: legacy inline row reads from PG with ZERO S3 requests.
          s3.clearRequests();
          const readLegacy = (await s3Store.execute({ operation: "content", sha256: legacySha })) as Uint8Array;
          assert.equal(Buffer.from(readLegacy).toString("utf8"), legacyText);
          assert.equal(s3.requests.length, 0, "inline PG row must never trigger an S3 request");

          // New S3 row reads back identically (full read + range contract + size).
          const readS3 = (await s3Store.execute({ operation: "content", sha256: s3Sha })) as Uint8Array;
          assert.deepEqual(Buffer.from(readS3), s3Body);
          await assertContentBlobRangeContract(
            sub,
            {
              readContentBlobRange: async (digest, offset, maxBytes) =>
                (await s3Store.execute({
                  operation: "content-range",
                  sha256: digest,
                  offset,
                  maxBytes,
                })) as Uint8Array | null,
              readContentBlobSize: async (digest) =>
                (await s3Store.execute({ operation: "content-size", sha256: digest })) as number | null,
            },
            s3Sha,
            s3Body,
          );

          // 4. PG FORCE ROW LEVEL SECURITY rejects unauthorized scopes BEFORE any S3 GetObject is issued.
          for (const [label, unauthorizedScope] of [
            ["wrong tenantId", { ...dualScope, tenantId: "tenant-other" }],
            ["wrong projectId", { ...dualScope, projectId: "project-other" }],
            ["wrong policyEpoch", { ...dualScope, policyEpoch: dualScope.policyEpoch + 1 }],
          ] as const) {
            const unauthorizedStore = makePostgresTaskEventStore({
              pool: fixture.pool,
              repoId,
              scope: unauthorizedScope,
              blobStore,
            });
            s3.clearRequests();
            assert.equal(await unauthorizedStore.execute({ operation: "content", sha256: s3Sha }), null, label);
            assert.equal(
              await unauthorizedStore.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }),
              null,
              label,
            );
            assert.equal(await unauthorizedStore.execute({ operation: "content-size", sha256: s3Sha }), null, label);
            assert.equal(s3.requests.length, 0, `${label}: PG RLS must block before any S3 call`);
          }

          // 4b. RLS admits the scope but the application-layer readers gate rejects a principal outside
          //     the row's readers set, again before any S3 GetObject (RLS does not compare readers).
          const outsiderStore = makePostgresTaskEventStore({
            pool: fixture.pool,
            repoId,
            scope: { ...dualScope, readers: ["reader-outsider"] },
            blobStore,
          });
          s3.clearRequests();
          assert.equal(await outsiderStore.execute({ operation: "content", sha256: s3Sha }), null);
          assert.equal(
            await outsiderStore.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }),
            null,
          );
          assert.equal(await outsiderStore.execute({ operation: "content-size", sha256: s3Sha }), null);
          assert.equal(s3.requests.length, 0, "readers gate must block before any S3 call");

          // 5. Basebackup (split + monolithic) handles mixed legacy inline + S3 rows identically.
          const backupStorage = {
            backend: "postgres" as const,
            connectionString: fixture.connectionString,
            authorityConnectionString: fixture.managementConnectionString,
            scope: dualScope,
            blobStore: s3.config(),
          };
          const splitDir = path.join(workDir, "backup-split");
          await prepareSqlBaseBackup(
            { repoId, directory: splitDir, mode: "split", format: "v4", storage: backupStorage },
            () => undefined,
            fixture.pool,
            blobStore,
          );
          const splitObjects = JSON.parse(readFileSync(path.join(splitDir, "payload", "objects.json"), "utf8")) as {
            readonly sha256: string;
            readonly size: number;
          }[];
          const sizeBySha = new Map(splitObjects.map((entry) => [entry.sha256, entry.size]));
          assert.equal(sizeBySha.get(legacySha), Buffer.byteLength(legacyText));
          assert.equal(sizeBySha.get(s3Sha), s3Body.byteLength);

          const monoDir = path.join(workDir, "backup-mono");
          await prepareSqlBaseBackup(
            { repoId, directory: monoDir, mode: "monolithic", format: "v3", storage: backupStorage },
            () => undefined,
            fixture.pool,
            blobStore,
          );
          const monoObjectPath = (digest: string) =>
            path.join(
              monoDir,
              "payload",
              BASE_BACKUP_ARCHIVE_ROOT,
              "store",
              "generations",
              "3",
              "objects",
              "sha256",
              digest.slice(0, 2),
              digest.slice(2),
            );
          assert.equal(readFileSync(monoObjectPath(legacySha), "utf8"), legacyText);
          assert.deepEqual(readFileSync(monoObjectPath(s3Sha)), s3Body);

          // 6. Storage migration export + projection audit reads mixed inline + S3 blobs cleanly.
          const exportDir = path.join(workDir, "migration-export");
          const endpoint = await openPgMigrationEndpoint({
            pool: fixture.adminPool,
            repoId,
            scope: dualScope,
            blobStore,
          });
          const exported = await endpoint.export("mig-s3-export-1", { exportDirectory: exportDir });
          assert.equal(exported.length, 1);
          assert.ok(exported[0]!.counts.blobs >= 2);
          const exportedS3Blob = readFileSync(
            path.join(exportDir, exported[0]!.files!.blobDirectory, s3Sha.slice(0, 2), s3Sha.slice(2)),
          );
          assert.deepEqual(exportedS3Blob, s3Body);

          // 7. Fail-closed on S3 byte corruption (SHA-256 mismatch) and missing S3 object.
          const tampered = Buffer.from(s3Body);
          tampered[3] ^= 0x55;
          s3.tamperObject(expectedKey, tampered);
          await assert.rejects(s3Store.execute({ operation: "content", sha256: s3Sha }), {
            code: "invalid_store",
            message: /SHA-256 integrity verification/u,
          });
          // A partial range read whose window lies inside the tampered bytes also fails closed.
          await assert.rejects(s3Store.execute({ operation: "content-range", sha256: s3Sha, offset: 2, maxBytes: 4 }), {
            code: "invalid_store",
            message: /SHA-256 integrity verification/u,
          });

          assert.equal(s3.deleteObject(expectedKey), true);
          await assert.rejects(s3Store.execute({ operation: "content", sha256: s3Sha }), {
            code: "invalid_store",
            message: /missing from S3 backend/u,
          });
          await assert.rejects(s3Store.execute({ operation: "content-range", sha256: s3Sha, offset: 0, maxBytes: 8 }), {
            code: "invalid_store",
            message: /missing from S3 backend/u,
          });
        },
      );
    } finally {
      await sqlite.drain();
      await blobStore.close();
      await s3.close();
      await fixture.pool.end();
      await fixture.close();
      removeTempRepository(workDir);
    }
  });
});

describe("migrate-pg-content-blobs", () => {
  test("PG inline blob migration verifies S3 before switching and safely resumes", async () => {
    const pg = await pgRuntimeFixture(),
      s3 = await startLocalS3Fixture(),
      blobStore = new S3ContentBlobStore(s3.config()),
      scope = {
        tenantId: "migration-test-tenant",
        projectId: "migration-test-project",
        policyEpoch: 1,
        readers: ["reader"],
      },
      bodies = [
        Buffer.from("first migration payload"),
        Buffer.from("second migration payload"),
        Buffer.from("third migration payload"),
      ],
      rows = bodies.map((body) => ({ body, sha256: sha256Bytes(body) }));
    try {
      for (const row of rows) {
        await pg.adminPool.query(
          `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
          [
            scope.tenantId,
            scope.projectId,
            row.sha256,
            row.body.byteLength,
            row.body,
            scope.readers,
            scope.policyEpoch,
          ],
        );
      }

      const migrated = await migratePgContentBlobsToS3({
        pool: pg.pool,
        scope,
        blobStore,
        batchSize: 2,
        parallelism: 2,
      });
      assert.equal(migrated.migrated, 3);
      assert.equal(migrated.verified, 3);
      assert.deepEqual(migrated.failed, []);
      assert.ok(migrated.cursor);

      for (const row of rows) {
        const stored = (
          await pg.adminPool.query(
            "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
            [scope.tenantId, scope.projectId, row.sha256],
          )
        ).rows[0]!;
        assert.equal(stored.storage_backend, "s3");
        assert.equal(stored.body, null);
        const content = await withPostgresTransaction(
          pg.pool,
          (client) => readPgContentBlobDual(client, scope, row.sha256, blobStore),
          scope,
          { readOnly: true },
        );
        assert.deepEqual(Buffer.from(content!), row.body);
        assert.equal(sha256Bytes(content!), row.sha256);
      }

      const repeated = await migratePgContentBlobsToS3({ pool: pg.pool, scope, blobStore, cursor: undefined });
      assert.equal(repeated.scanned, 0);
      assert.equal(repeated.migrated, 0);

      const verificationBody = Buffer.from("verification does not switch the PostgreSQL pointer"),
        verificationDigest = sha256Bytes(verificationBody);
      await pg.adminPool.query(
        `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
        [
          scope.tenantId,
          scope.projectId,
          verificationDigest,
          verificationBody.byteLength,
          verificationBody,
          scope.readers,
          scope.policyEpoch,
        ],
      );
      await blobStore.put(
        { tenantId: scope.tenantId, projectId: scope.projectId, sha256: verificationDigest },
        verificationBody,
      );
      const verification = await migratePgContentBlobsToS3({ pool: pg.pool, scope, blobStore, verifyOnly: true });
      assert.equal(verification.verified, 1);
      assert.equal(verification.migrated, 0);
      assert.equal(verification.cursor, undefined);
      const stillInline = (
        await pg.adminPool.query(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [scope.tenantId, scope.projectId, verificationDigest],
        )
      ).rows[0]!;
      assert.equal(stillInline.storage_backend, "pg");
      assert.deepEqual(stillInline.body, verificationBody);

      const failingScope = { ...scope, tenantId: "migration-failure-tenant" },
        failureBody = Buffer.from("preserve inline data when S3 is missing the object"),
        failureDigest = sha256Bytes(failureBody);
      await pg.adminPool.query(
        `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
        [
          failingScope.tenantId,
          failingScope.projectId,
          failureDigest,
          failureBody.byteLength,
          failureBody,
          scope.readers,
          scope.policyEpoch,
        ],
      );
      const missingObjectStore = {
        backend: "s3" as const,
        put: async () => undefined,
        stat: async () => null,
        get: async () => null,
        getRange: async () => null,
        exists: async () => false,
      };
      const failed = await migratePgContentBlobsToS3({
        pool: pg.pool,
        scope: failingScope,
        blobStore: missingObjectStore,
      });
      assert.equal(failed.failed.length, 1);
      const preserved = (
        await pg.adminPool.query(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [failingScope.tenantId, failingScope.projectId, failureDigest],
        )
      ).rows[0]!;
      assert.equal(preserved.storage_backend, "pg");
      assert.deepEqual(preserved.body, failureBody);

      const putFailureScope = { ...scope, tenantId: "migration-put-failure-tenant" },
        putFailureBody = Buffer.from("preserve inline data when the upload fails"),
        putFailureDigest = sha256Bytes(putFailureBody);
      await pg.adminPool.query(
        `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
        [
          putFailureScope.tenantId,
          putFailureScope.projectId,
          putFailureDigest,
          putFailureBody.byteLength,
          putFailureBody,
          scope.readers,
          scope.policyEpoch,
        ],
      );
      const putFailure = await migratePgContentBlobsToS3({
        pool: pg.pool,
        scope: putFailureScope,
        blobStore: {
          ...missingObjectStore,
          put: async () => {
            throw new Error("injected S3 upload failure");
          },
        },
      });
      assert.equal(putFailure.failed.length, 1);
      const putPreserved = (
        await pg.adminPool.query(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [putFailureScope.tenantId, putFailureScope.projectId, putFailureDigest],
        )
      ).rows[0]!;
      assert.equal(putPreserved.storage_backend, "pg");
      assert.deepEqual(putPreserved.body, putFailureBody);

      const tamperedScope = { ...scope, tenantId: "migration-tampered-object-tenant" },
        tamperedBody = Buffer.from("intended payload"),
        tamperedDigest = sha256Bytes(tamperedBody);
      await pg.adminPool.query(
        `INSERT INTO ha_content_blobs (tenant_id, project_id, sha256, size, body, readers, policy_epoch, storage_backend)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pg')`,
        [
          tamperedScope.tenantId,
          tamperedScope.projectId,
          tamperedDigest,
          tamperedBody.byteLength,
          tamperedBody,
          scope.readers,
          scope.policyEpoch,
        ],
      );
      const tampered = await migratePgContentBlobsToS3({
        pool: pg.pool,
        scope: tamperedScope,
        blobStore: {
          ...missingObjectStore,
          stat: async () => ({ size: tamperedBody.byteLength, sha256: tamperedDigest }),
          get: async () => Buffer.from("tampered payload"),
        },
      });
      assert.equal(tampered.failed.length, 1);
      const tamperedPreserved = (
        await pg.adminPool.query(
          "SELECT storage_backend, body FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=$3",
          [tamperedScope.tenantId, tamperedScope.projectId, tamperedDigest],
        )
      ).rows[0]!;
      assert.equal(tamperedPreserved.storage_backend, "pg");
      assert.deepEqual(tamperedPreserved.body, tamperedBody);
    } finally {
      await blobStore.close();
      await Promise.all([pg.pool.end(), pg.close(), s3.close()]);
    }
  });
});

describe("pg-migration-content-compatibility", () => {
  test("canonical NUL documents retain bytes, queries and headDigest on PostgreSQL", async (t) => {
    await t.test("PostgreSQL", async () => {
      const fixture = await sharedCluster.acquireBareDatabase();
      try {
        const version = (await fixture.adminPool.query<{ version: string }>("SELECT version() AS version")).rows[0]!
          .version;
        assert.match(version, /^PostgreSQL 18\.3(?:\s|$)/u);
        process.stdout.write(`CONTENT_SERVER PostgreSQL ${version}\n`);
        await withPostgresTransaction(fixture.adminPool, async (client) => {
          for (const statement of POSTGRES_EVENT_LEDGER_SCHEMA_STATEMENTS) await client.query(statement);
          await ensurePgProjectionSchema(client, { indexBuild: "isolated" });
        });
        await assertContentParity(fixture.adminPool, "PostgreSQL");
      } finally {
        await fixture.close();
      }
    });
  });
});
