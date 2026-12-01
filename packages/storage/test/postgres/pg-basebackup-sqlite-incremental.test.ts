// harness-test-tier: fast
import assert from "node:assert/strict";
import { cpSync } from "node:fs";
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

function seedEvent(revision: number): SeedEvent {
  const opId = `op_incremental_${revision}`,
    event = {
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

function acceptedOutcome(opId: string, revision: number): SeedOutcome {
  return {
    opId,
    status: "accepted_durable",
    firstRevision: revision,
    lastRevision: revision,
    rejectionCode: null,
    memberOpIds: [opId],
    sequence: revision,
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
      input.events.map((event) => String(event.revision)),
      input.events.map((event) => event.opId),
      input.events.map((event) => event.eventId),
      input.events.map((event) => event.eventType),
      input.events.map((event) => event.eventJson),
      input.events.map((event) => event.eventDigest),
      input.events.map((event) => event.occurredAt),
    ],
  );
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
      input.outcomes.map((outcome) => outcome.opId),
      input.outcomes.map((outcome) => outcome.status),
      input.outcomes.map((outcome) => String(outcome.firstRevision ?? "")),
      input.outcomes.map((outcome) => String(outcome.lastRevision ?? "")),
      input.outcomes.map((outcome) => digestText(outcome.opId)),
      input.outcomes.map((outcome) => `summary ${outcome.opId}`),
      input.outcomes.map((outcome) => outcome.rejectionCode ?? ""),
      input.outcomes.map((outcome) => outcome.memberOpIds.join(",")),
      input.outcomes.map((outcome) => String(outcome.sequence)),
    ],
  );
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
      input.outcomes.map((outcome) => String(outcome.sequence)),
      input.outcomes.map((outcome) => String(outcome.lastRevision ?? head.revision)),
      input.outcomes.map((outcome) => outcome.opId),
    ],
  );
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
      input.outcomes.length,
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
  assert.equal(fullOutcomeQueries[0]?.params[3], 0);
  assert.equal(fullOutcomeQueries[0]?.rowCount, 4);
});
