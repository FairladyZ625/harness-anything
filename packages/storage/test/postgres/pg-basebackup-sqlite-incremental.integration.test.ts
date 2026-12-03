// harness-test-tier: integration
import assert from "node:assert/strict";
import { cpSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import type { Pool } from "pg";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { SQLITE_IMPORT_BATCH_SIZE } from "../../src/postgres/pg-basebackup-sqlite.ts";
import { prepareSqlBaseBackup } from "../../src/postgres/pg-basebackup.ts";
import { openReplicaProjection } from "../../src/replica-projection.ts";
import { sqliteDatabasePath } from "../../src/store/sqlite-ledger-layout.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";
import { assertSealedSqlite } from "./assert-sealed-sqlite.ts";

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
    [scope.tenantId, scope.projectId, input.repoId, input.history, head.revision, confirmedSequence, scope.policyEpoch],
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
