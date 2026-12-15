// harness-test-tier: integration
import test, { after, describe, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import {
  serializePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  OPAQUE_TEXTUAL_POLICY_ID,
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
} from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import {
  compileDecisionWrite,
  decisionDocumentProse,
  decisionReviewContentDigest,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event.ts";
import type { DecisionEventDraftV1 } from "@harness-anything/kernel/internal/domain/decision-event-types.ts";
import {
  deriveRelationId,
  type EntityRelationRecord,
} from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import { compileFactWrite, type FactEventDraftV1 } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { compileRelationCreatedEvent } from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { sha256Bytes, sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import type { BaseBackupFormat, BaseBackupMetadata, BaseBackupMode } from "../../src/fleet-basebackup.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../../src/fleet-basebackup-layout.ts";
import { COLD_BLOB_SIZE_THRESHOLD_BYTES } from "../../src/fleet-basebackup-hotset.ts";
import { SQLITE_IMPORT_BATCH_SIZE } from "../../src/postgres/pg-basebackup-sqlite.ts";
import { prepareSqlBaseBackup } from "../../src/postgres/pg-basebackup.ts";
import { projectDecisionListReview } from "../../src/projection/decision-projection-documents.ts";
import { sqliteDatabasePath } from "../../src/store/sqlite-ledger-layout.ts";
import { openReplicaProjection } from "../../src/replica-projection.ts";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { assertSealedSqlite } from "./assert-sealed-sqlite.ts";
import { tmpdir } from "node:os";
import {
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
  makePgCanonicalEventStore,
  makeTaskEventStore,
  migratePostgresSchema,
  postgresScopeRlsStatements,
} from "../../src/index.ts";
import { applyAttachMigrations, attachMigrationRegistry } from "../../src/store/attach-migrations.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { docBundle, initRepo } from "../store/task-event-store.fixtures.ts";
import { createSharedPgRuntimeCluster } from "./shared-pg-cluster.fixture.ts";

const sharedCluster = createSharedPgRuntimeCluster();
after(async () => {
  await sharedCluster.close();
});
const pgRuntimeFixture = () => sharedCluster.acquire();

describe("pg-basebackup-sqlite", () => {
  const scope = { tenantId: "tenant-sqlite-backup", projectId: "project-sqlite-backup", readers: [], policyEpoch: 1 };
  const recordedAt = "2026-11-28T00:00:00.000Z";
  const writerHolder = "center-writer";
  const batchCount = 2501;
  const pageLimit = 1000;

  const actor = {
    principal: { personId: "owner" },
    executor: { kind: "agent" as const, id: "codex" },
  };

  let fixture: Awaited<ReturnType<typeof pgRuntimeFixture>>;

  before(async () => {
    fixture = await pgRuntimeFixture();
  });

  after(async () => {
    if (!fixture) return;
    await fixture.pool.end();
    await fixture.close();
  });

  function digestText(text: string): `sha256:${string}` {
    return `sha256:${sha256Text(text)}`;
  }

  function makeTaskRecord(taskId: string, status: "planned" | "done") {
    return {
      schema: "task/v2" as const,
      taskId,
      title: `Task ${taskId}`,
      taskClass: "standard" as const,
      status,
      graph: REPLAY_TASK_GRAPH,
      currentNode: "implementation",
      iteration: 0,
      createdBy: actor,
      completionGateIds: [],
      presetSnapshotDigest: null,
      pinned: false,
    };
  }

  function makeTaskCreatedEvent(revision: number, taskId: string, opId: string): PersistedCanonicalEventV1 {
    return {
      schema: "task-event/v1",
      eventId: `ev_${opId}`,
      workspaceRevision: revision,
      opId,
      taskId,
      type: "task_created",
      actor,
      source: "local",
      occurredAt: recordedAt,
      payload: { task: makeTaskRecord(taskId, "planned") },
    } as unknown as PersistedCanonicalEventV1;
  }

  function makeTaskArchivedEvent(revision: number, taskId: string, opId: string): PersistedCanonicalEventV1 {
    return {
      schema: "task-event/v1",
      eventId: `ev_${opId}`,
      workspaceRevision: revision,
      opId,
      taskId,
      type: "task_archived",
      actor,
      source: "local",
      occurredAt: recordedAt,
      payload: {
        task: makeTaskRecord(taskId, "done"),
        mutation: { command: "archive", reason: "historical archive", fields: ["status"] },
        documentClaims: [],
      },
    } as unknown as PersistedCanonicalEventV1;
  }

  function makeDocEvent(input: {
    readonly repoId: string;
    readonly revision: number;
    readonly opId: string;
    readonly changes: readonly {
      readonly path: string;
      readonly sha256?: string;
      readonly size?: number;
      readonly baseBlobSha256?: string | null;
      readonly retire?: boolean;
      readonly mediaType?: string;
      readonly policyId?: string;
    }[];
  }): PersistedCanonicalEventV1 {
    const isRetirement = input.changes.length > 0 && input.changes.every((change) => change.retire === true);
    return {
      schema: "doc-event/v1",
      eventId: `ev_${input.opId}`,
      workspaceRevision: input.revision,
      opId: input.opId,
      type: "documents_written",
      actor,
      source: "local",
      occurredAt: recordedAt,
      payload: {
        executionId: isRetirement ? null : "exe_1",
        ...(isRetirement ? { retirementReason: "historical archive" } : {}),
        baseLedgerSha: {
          repoId: input.repoId,
          revision: Math.max(0, input.revision - 1),
          headDigest: `sha256:${"0".repeat(64)}`,
        },
        changes: input.changes.map((change) => {
          const policyId = change.policyId ?? DOC_POLICY_ID;
          if (change.retire) {
            return {
              path: change.path,
              baseBlobSha256: change.baseBlobSha256 ?? null,
              policyId,
              candidate: null,
              regionProofs: [],
            };
          }
          return {
            path: change.path,
            baseBlobSha256: change.baseBlobSha256 ?? null,
            policyId,
            candidate: {
              sha256: change.sha256!,
              size: change.size!,
              mediaType:
                change.mediaType ?? (policyId === RAW_ARTIFACT_POLICY_ID ? RAW_ARTIFACT_MEDIA_TYPE : "text/markdown"),
            },
            regionProofs:
              policyId === DOC_POLICY_ID
                ? [
                    {
                      regionId: "heading/shared",
                      policyId: DOC_POLICY_ID,
                      codecId: DOC_CODEC_ID,
                      baseSha256: sha256Text(""),
                      candidateSha256: change.sha256!,
                      insertBytes: change.size!,
                    },
                  ]
                : [],
          };
        }),
      },
    } as unknown as PersistedCanonicalEventV1;
  }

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

  function persistedEvent(event: PersistedCanonicalEventV1, allowUnknown = false): SeedEvent {
    const eventJson = serializePersistedCanonicalEvent(event, allowUnknown ? { allowUnknownForwardFields: true } : {});
    return {
      revision: event.workspaceRevision,
      opId: event.opId,
      eventType: event.type,
      eventId: event.eventId,
      occurredAt: event.occurredAt,
      eventJson,
      eventDigest: digestText(eventJson),
    };
  }

  async function seedRepository(input: {
    readonly repoId: string;
    readonly history: string;
    readonly epoch: number;
    readonly events: readonly SeedEvent[];
    readonly outcomes: readonly SeedOutcome[];
    readonly blobs?: readonly { readonly sha256: string; readonly body: Buffer }[];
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
    for (const blob of input.blobs ?? []) {
      await admin.query(
        `INSERT INTO ha_content_blobs(tenant_id,project_id,sha256,size,body,policy_epoch) VALUES($1,$2,$3,$4,$5,$6)`,
        [scope.tenantId, scope.projectId, blob.sha256, blob.body.length, blob.body, scope.policyEpoch],
      );
    }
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
          slice.map((outcome) => (outcome.firstRevision === null ? "" : String(outcome.firstRevision))),
          slice.map((outcome) => (outcome.lastRevision === null ? "" : String(outcome.lastRevision))),
          slice.map((outcome) => digestText(outcome.opId)),
          slice.map((outcome) => `summary ${outcome.opId}`),
          slice.map((outcome) => outcome.rejectionCode ?? ""),
          slice.map((outcome) => outcome.memberOpIds.join(",")),
          slice.map((outcome) => String(outcome.sequence)),
        ],
      );
    }
    for (let offset = 0; offset < input.outcomes.length; offset += 500) {
      const slice = input.outcomes.slice(offset, offset + 500);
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
    await admin.query(
      `UPDATE ha_repo_heads
          SET revision=$4, replication_history=$5, head_op_id=$6, head_event_digest=$7, head_digest=$8,
              writer_holder_id=$9, writer_epoch=$10
        WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3`,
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
        input.outcomes.reduce((max, outcome) => Math.max(max, outcome.sequence), 0),
        scope.policyEpoch,
      ],
    );
    return { headDigest, headEventDigest: head.eventDigest };
  }

  async function clearSeedRepository(repoId: string, blobSha256s: readonly string[] = []): Promise<void> {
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
    if (blobSha256s.length > 0)
      await fixture.adminPool.query(
        "DELETE FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
        [scope.tenantId, scope.projectId, blobSha256s],
      );
  }

  function observePool(pool: Pool, observe: (sql: string, params: readonly unknown[], rowCount: number) => void): Pool {
    return new Proxy(pool, {
      get(target, property, receiver) {
        if (property !== "connect") {
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty !== "query") {
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver);
                return typeof value === "function" ? value.bind(clientTarget) : value;
              }
              return async (text: unknown, values?: unknown) => {
                const sql = typeof text === "string" ? text : "";
                const params = Array.isArray(values) ? values : [];
                const result =
                  values === undefined
                    ? await clientTarget.query(text as string)
                    : await clientTarget.query(text as string, values as never);
                const rowCount =
                  result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)
                    ? result.rows.length
                    : 0;
                observe(sql, params, rowCount);
                return result;
              };
            },
          });
        };
      },
    }) as Pool;
  }

  function listObjectHashes(generationDir: string): string[] {
    const root = path.join(generationDir, "objects", "sha256");
    if (!existsSync(root)) return [];
    const hashes: string[] = [];
    for (const prefix of readdirSync(root)) {
      for (const name of readdirSync(path.join(root, prefix))) hashes.push(`${prefix}${name}`);
    }
    return hashes.sort();
  }

  async function installLikeOldEdge(
    payload: string,
    metadata: BaseBackupMetadata,
    expectedHeadDigest: `sha256:${string}`,
  ): Promise<string> {
    const generationDir = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
    const ledgerPath = path.join(generationDir, "ledger.sqlite");
    const projectionPath = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite");
    assert.equal(existsSync(path.join(generationDir, "canonical-seed.ndjson")), false);
    assert.equal(existsSync(path.join(generationDir, "canonical-seed.json")), false);
    assertSealedSqlite(ledgerPath);
    assertSealedSqlite(projectionPath);
    const ledger = openSqliteEventStore({
      databasePath: ledgerPath,
      repoId: metadata.repoId,
      generation: 3,
      readOnly: true,
    });
    try {
      const position = ledger.replicationPosition();
      assert.equal(position.history, metadata.position.history);
      assert.equal(position.sequence, metadata.position.sequence);
      assert.equal(position.revision, metadata.position.revision);
      const head = ledger.headIdentity();
      assert.ok(head);
      assert.equal(head.revision, metadata.position.revision);
      assert.equal(canonicalLedgerCut(metadata.repoId, head).headDigest, expectedHeadDigest);
      const projection = openReplicaProjection({
        repoId: metadata.repoId,
        rootDir: payload,
        ledgerPath,
        projectionPath,
        generation: 3,
      });
      try {
        await projection.projection.catchUpAsync();
        assert.equal(projection.projection.readCut().watermark, position.revision);
        const digest = projection.projection.readStateDigest();
        assert.equal(typeof digest, "string");
        assert.ok(digest);
        return digest;
      } finally {
        projection.close();
      }
    } finally {
      ledger.close();
    }
  }

  test("v3 and v4 split/full backups ship a sealed sqlite ledger and projection without seed files", async () => {
    const repoId = "repo-sqlite-rich";
    const planBody = Buffer.from("# Plan\n", "utf8");
    const decisionBody = Buffer.from("# Decision STORE\n", "utf8");
    const smallColdBody = Buffer.from('{"ok":true}\n', "utf8");
    const coldBody = Buffer.from(`# Cold\n${"y".repeat(COLD_BLOB_SIZE_THRESHOLD_BYTES)}\n`, "utf8");
    const planSha = sha256Bytes(planBody);
    const decisionSha = sha256Bytes(decisionBody);
    const smallColdSha = sha256Bytes(smallColdBody);
    const coldSha = sha256Bytes(coldBody);
    const future = {
      schema: "task-event/v1",
      eventId: "ev_op_future",
      workspaceRevision: 7,
      opId: "op_future",
      taskId: "task_future",
      type: "task_future_signal",
      actor,
      source: "local",
      occurredAt: recordedAt,
      payload: { note: "forward" },
    } as unknown as PersistedCanonicalEventV1;
    const events = [
      persistedEvent(makeTaskCreatedEvent(1, "task_arch", "op_create")),
      persistedEvent(
        makeDocEvent({
          repoId,
          revision: 2,
          opId: "op_doc",
          changes: [
            { path: "tasks/task_arch-slug/task_plan.md", sha256: planSha, size: planBody.length },
            {
              path: "decisions/decision-dec_STORE/decision.md",
              sha256: decisionSha,
              size: decisionBody.length,
            },
            {
              path: "tasks/task_arch-slug/artifacts/cold.bin",
              sha256: coldSha,
              size: coldBody.length,
              policyId: RAW_ARTIFACT_POLICY_ID,
              mediaType: RAW_ARTIFACT_MEDIA_TYPE,
            },
            {
              path: "tasks/task_arch-slug/artifacts/small.json",
              sha256: smallColdSha,
              size: smallColdBody.length,
              policyId: OPAQUE_TEXTUAL_POLICY_ID,
              mediaType: "application/json",
            },
          ],
        }),
      ),
      persistedEvent(
        makeDocEvent({
          repoId,
          revision: 3,
          opId: "op_retire_cold",
          changes: [
            {
              path: "tasks/task_arch-slug/artifacts/cold.bin",
              baseBlobSha256: coldSha,
              retire: true,
              policyId: RAW_ARTIFACT_POLICY_ID,
            },
          ],
        }),
      ),
      persistedEvent(makeTaskArchivedEvent(4, "task_arch", "op_archive")),
      persistedEvent(makeTaskCreatedEvent(5, "task_multi_a", "op_multi_a")),
      persistedEvent(makeTaskCreatedEvent(6, "task_multi_b", "op_multi_b")),
      persistedEvent(future, true),
    ];
    const outcomes: SeedOutcome[] = [
      {
        opId: "op_create",
        status: "accepted_durable",
        firstRevision: 1,
        lastRevision: 1,
        rejectionCode: null,
        memberOpIds: ["op_create"],
        sequence: 1,
      },
      {
        opId: "op_doc",
        status: "accepted_durable",
        firstRevision: 2,
        lastRevision: 2,
        rejectionCode: null,
        memberOpIds: ["op_doc"],
        sequence: 2,
      },
      {
        opId: "op_retire_cold",
        status: "accepted_durable",
        firstRevision: 3,
        lastRevision: 3,
        rejectionCode: null,
        memberOpIds: ["op_retire_cold"],
        sequence: 3,
      },
      {
        opId: "op_archive",
        status: "accepted_durable",
        firstRevision: 4,
        lastRevision: 4,
        rejectionCode: null,
        memberOpIds: ["op_archive"],
        sequence: 4,
      },
      {
        opId: "op_multi",
        status: "accepted_durable",
        firstRevision: 5,
        lastRevision: 6,
        rejectionCode: null,
        memberOpIds: ["op_multi_a", "op_multi_b"],
        sequence: 5,
      },
      {
        opId: "op_future",
        status: "accepted_durable",
        firstRevision: 7,
        lastRevision: 7,
        rejectionCode: null,
        memberOpIds: ["op_future"],
        sequence: 6,
      },
      {
        opId: "op_empty",
        status: "accepted_durable",
        firstRevision: null,
        lastRevision: null,
        rejectionCode: null,
        memberOpIds: [],
        sequence: 7,
      },
      {
        opId: "op_rejected",
        status: "rejected",
        firstRevision: null,
        lastRevision: null,
        rejectionCode: "command_rejected",
        memberOpIds: [],
        sequence: 8,
      },
    ];
    const head = await seedRepository({
      repoId,
      history: "rich-history",
      epoch: 3,
      events,
      outcomes,
      blobs: [
        { sha256: planSha, body: planBody },
        { sha256: decisionSha, body: decisionBody },
        { sha256: smallColdSha, body: smallColdBody },
        { sha256: coldSha, body: coldBody },
      ],
    });
    const expectedV3 = [
      { sha256: planSha, size: planBody.length },
      { sha256: decisionSha, size: decisionBody.length },
      { sha256: coldSha, size: coldBody.length },
      { sha256: smallColdSha, size: smallColdBody.length },
    ];
    const expectedV4 = [
      { sha256: planSha, size: planBody.length, tier: "hot" },
      { sha256: decisionSha, size: decisionBody.length, tier: "hot" },
      { sha256: smallColdSha, size: smallColdBody.length, tier: "hot" },
      { sha256: coldSha, size: coldBody.length, tier: "cold" },
    ];
    const digests = new Map<string, string>();
    let fullPayload = "";
    for (const format of ["v3", "v4"] as const) {
      for (const mode of ["split", "monolithic"] as const) {
        const observed: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
        const directory = path.join(fixture.root, `rich-${format}-${mode}`);
        const metadata = await prepareSqlBaseBackup(
          {
            repoId,
            directory,
            format: format satisfies BaseBackupFormat,
            mode: mode satisfies BaseBackupMode,
            storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          },
          () => undefined,
          observePool(fixture.pool, (sql, params, rowCount) => observed.push({ sql, params, rowCount })),
        );
        assert.equal(metadata.schema, format === "v4" ? "fleet-basebackup/v4" : "fleet-basebackup/v3");
        assert.deepEqual(metadata.position, { history: "rich-history", sequence: 8, revision: 7 });
        const payload = path.join(directory, "payload");
        const generationDir = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
        const ledgerPageRows = observed
          .filter(
            (query) =>
              query.sql.includes("LIMIT") &&
              (query.sql.includes("FROM ha_events") || query.sql.includes("FROM ha_command_outcomes")),
          )
          .map((query) => query.rowCount);
        assert.ok(ledgerPageRows.every((count) => count <= pageLimit));
        const interpreted = observed.filter((query) => query.sql.includes("SELECT sha256, body"));
        assert.equal(interpreted.length, 1);
        assert.deepEqual(interpreted[0]!.params[2], [planSha, decisionSha]);
        if (mode === "split") {
          assert.equal(
            observed.some((query) => query.sql.includes("SELECT sha256,body")),
            false,
          );
          assert.deepEqual(listObjectHashes(generationDir), []);
          const objects = JSON.parse(readFileSync(path.join(payload, "objects.json"), "utf8")) as {
            sha256: string;
            size: number;
            tier?: string;
          }[];
          assert.deepEqual(objects, format === "v4" ? expectedV4 : expectedV3);
        } else {
          assert.equal(existsSync(path.join(payload, "objects.json")), false);
          assert.deepEqual(listObjectHashes(generationDir), [coldSha, decisionSha, planSha, smallColdSha].sort());
          fullPayload = payload;
        }
        const ledger = openSqliteEventStore({
          databasePath: path.join(generationDir, "ledger.sqlite"),
          repoId,
          generation: 3,
          readOnly: true,
        });
        try {
          const rows = ledger.eventRows();
          assert.deepEqual(
            rows.map((row) => row.opId),
            ["op_create", "op_doc", "op_retire_cold", "op_archive", "op_multi_a", "op_multi_b", "op_future"],
          );
          const forwarded = JSON.parse(rows[6]!.eventJson) as { type: string; payload: { note: string } };
          assert.equal(forwarded.type, "task_future_signal");
          assert.equal(forwarded.payload.note, "forward");
          const stored = new Map(ledger.outcomes().map((outcome) => [outcome.opId, outcome]));
          assert.deepEqual(stored.get("op_multi"), {
            opId: "op_multi",
            status: "accepted_durable",
            firstRevision: 5,
            lastRevision: 6,
            intentDigest: digestText("op_multi"),
            summary: "summary op_multi",
            rejectionCode: null,
            recordedAt,
            memberOpIds: ["op_multi_a", "op_multi_b"],
          });
          assert.equal(stored.get("op_empty")?.status, "accepted_durable");
          assert.equal(stored.get("op_empty")?.firstRevision, null);
          assert.equal(stored.get("op_empty")?.rejectionCode, null);
          assert.equal(stored.get("op_rejected")?.status, "rejected");
          assert.equal(stored.get("op_rejected")?.rejectionCode, "command_rejected");
          assert.equal(stored.get("op_rejected")?.firstRevision, null);
          assert.equal(ledger.headIdentity()?.eventDigest, head.headEventDigest);
        } finally {
          ledger.close();
        }
        if (format === "v4" && mode === "monolithic") {
          const scratch = path.join(fixture.root, "scratch-replay");
          cpSync(path.join(payload, BASE_BACKUP_ARCHIVE_ROOT), path.join(scratch, BASE_BACKUP_ARCHIVE_ROOT), {
            recursive: true,
          });
          rmSync(path.join(scratch, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"));
        }
        digests.set(`${format}-${mode}`, await installLikeOldEdge(payload, metadata, head.headDigest));
      }
    }
    const scratchLedger = path.join(
      fixture.root,
      "scratch-replay",
      BASE_BACKUP_ARCHIVE_ROOT,
      "store",
      "generations",
      "3",
      "ledger.sqlite",
    );
    const scratchProjection = path.join(
      fixture.root,
      "scratch-replay",
      BASE_BACKUP_ARCHIVE_ROOT,
      "cache",
      "task.sqlite",
    );
    const replay = openReplicaProjection({
      repoId,
      rootDir: path.join(fixture.root, "scratch-replay"),
      ledgerPath: scratchLedger,
      projectionPath: scratchProjection,
      generation: 3,
    });
    try {
      await replay.projection.catchUpAsync();
      assert.equal(replay.projection.readCut().watermark, 7);
      const replayed = replay.projection.readStateDigest();
      assert.equal(replayed, digests.get("v4-monolithic"));
    } finally {
      replay.close();
    }
    assert.equal(digests.get("v3-split"), digests.get("v4-monolithic"));
    assert.equal(digests.get("v3-monolithic"), digests.get("v4-monolithic"));
    assert.equal(digests.get("v4-split"), digests.get("v4-monolithic"));
    assert.ok(fullPayload);
  });

  test("sqlite materialization pages a multi-batch PostgreSQL cut without loading it into one array", async () => {
    const repoId = "repo-sqlite-batch";
    const events: SeedEvent[] = [];
    const outcomes: SeedOutcome[] = [];
    for (let revision = 1; revision <= batchCount; revision += 1) {
      const opId = `op_batch_${revision}`;
      events.push(persistedEvent(makeTaskCreatedEvent(revision, `task_batch_${revision}`, opId)));
      outcomes.push({
        opId,
        status: "accepted_durable",
        firstRevision: revision,
        lastRevision: revision,
        rejectionCode: null,
        memberOpIds: [opId],
        sequence: revision < 1000 ? revision : revision + 2,
      });
    }
    outcomes.push(
      {
        opId: "op_batch_empty",
        status: "accepted_durable",
        firstRevision: null,
        lastRevision: null,
        rejectionCode: null,
        memberOpIds: [],
        sequence: 1000,
      },
      {
        opId: "op_batch_rejected",
        status: "rejected",
        firstRevision: null,
        lastRevision: null,
        rejectionCode: "command_rejected",
        memberOpIds: [],
        sequence: 1001,
      },
    );
    const head = await seedRepository({
      repoId,
      history: "batch-history",
      epoch: 5,
      events,
      outcomes,
    });
    const observed: { sql: string; rowCount: number }[] = [];
    const directory = path.join(fixture.root, "batch-v4-split");
    const rollingCacheDirectory = path.join(fixture.root, "batch-rolling-cache"),
      coldBuildStartedAt = performance.now();
    const metadata = await prepareSqlBaseBackup(
      {
        repoId,
        directory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, _params, rowCount) => observed.push({ sql, rowCount })),
    );
    const coldBuildMs = performance.now() - coldBuildStartedAt;
    const eventPages = observed.filter((query) => query.sql.includes("FROM ha_events") && query.sql.includes("LIMIT"));
    const outcomePages = observed.filter(
      (query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"),
    );
    assert.ok(eventPages.length >= 3);
    assert.equal(outcomePages.length, 3);
    assert.ok(outcomePages.every((query) => !/\bOFFSET\b/iu.test(query.sql)));
    assert.ok([...eventPages, ...outcomePages].every((query) => query.rowCount <= pageLimit));
    assert.equal(
      eventPages.reduce((total, query) => total + query.rowCount, 0),
      batchCount,
    );
    assert.equal(observed.filter((query) => query.sql.includes("SELECT sha256, body")).length, 0);
    const payload = path.join(directory, "payload");
    const generationDir = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3");
    assert.deepEqual(listObjectHashes(generationDir), []);
    assert.deepEqual(JSON.parse(readFileSync(path.join(payload, "objects.json"), "utf8")), []);
    assert.deepEqual(metadata.position, { history: "batch-history", sequence: batchCount + 2, revision: batchCount });
    const ledger = openSqliteEventStore({
      databasePath: path.join(generationDir, "ledger.sqlite"),
      repoId,
      generation: 3,
      readOnly: true,
    });
    try {
      assert.equal(ledger.revision(), batchCount);
      assert.equal(ledger.outcomes().length, batchCount + 2);
      assert.equal(ledger.outcome("op_batch_empty")?.firstRevision, null);
      assert.equal(ledger.outcome("op_batch_rejected")?.status, "rejected");
      assert.equal(ledger.eventsAfter(0, 1)[0]?.opId, "op_batch_1");
      assert.equal(ledger.eventsAfter(pageLimit, 1)[0]?.opId, `op_batch_${pageLimit + 1}`);
      assert.equal(ledger.eventsAfter(batchCount - 1, 1)[0]?.opId, `op_batch_${batchCount}`);
      assert.equal(ledger.headIdentity()?.eventDigest, head.headEventDigest);
    } finally {
      ledger.close();
    }
    const installPayload = path.join(fixture.root, "batch-install-check");
    cpSync(path.join(payload, BASE_BACKUP_ARCHIVE_ROOT), path.join(installPayload, BASE_BACKUP_ARCHIVE_ROOT), {
      recursive: true,
    });
    assert.equal(typeof (await installLikeOldEdge(installPayload, metadata, head.headDigest)), "string");

    await clearSeedRepository(repoId);
    const deltaEvents = Array.from({ length: 200 }, (_, index) => {
      const revision = batchCount + index + 1;
      return persistedEvent(makeTaskCreatedEvent(revision, `task_batch_${revision}`, `op_batch_${revision}`));
    });
    const targetEvents = [...events, ...deltaEvents],
      deltaOutcomes = deltaEvents.map((event) => ({
        opId: event.opId,
        status: "accepted_durable" as const,
        firstRevision: event.revision,
        lastRevision: event.revision,
        rejectionCode: null,
        memberOpIds: [event.opId],
        sequence: event.revision + 2,
      }));
    await seedRepository({
      repoId,
      history: "batch-history",
      epoch: 5,
      events: targetEvents,
      outcomes: [...outcomes, ...deltaOutcomes],
    });
    const incrementalObserved: { sql: string; rowCount: number }[] = [],
      incrementalStartedAt = performance.now();
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: path.join(fixture.root, "batch-incremental-v4"),
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        sqliteBaseBackupCacheDirectory: rollingCacheDirectory,
      },
      () => undefined,
      observePool(fixture.pool, (sql, _params, rowCount) => incrementalObserved.push({ sql, rowCount })),
    );
    const incrementalBuildMs = performance.now() - incrementalStartedAt,
      incrementalEventRows = incrementalObserved
        .filter((query) => query.sql.includes("FROM ha_events") && query.sql.includes("LIMIT"))
        .reduce((total, query) => total + query.rowCount, 0),
      incrementalOutcomeRows = incrementalObserved
        .filter((query) => query.sql.includes("FROM ha_command_outcomes") && query.sql.includes("LIMIT"))
        .reduce((total, query) => total + query.rowCount, 0);
    assert.equal(incrementalEventRows, deltaEvents.length);
    assert.equal(incrementalOutcomeRows, deltaEvents.length);
    const coldTargetStartedAt = performance.now();
    await prepareSqlBaseBackup(
      {
        repoId,
        directory: path.join(fixture.root, "batch-cold-target-v3"),
        format: "v3",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    const coldTargetBuildMs = performance.now() - coldTargetStartedAt;
    const maxRssKb = process.resourceUsage().maxRSS;
    assert.ok(maxRssKb < 1_048_576, `basebackup test process peak RSS was ${maxRssKb} KiB`);
    console.log(
      `BASEBACKUP_BENCHMARK ${JSON.stringify({
        initialRevision: batchCount,
        targetRevision: batchCount + deltaEvents.length,
        deltaRevisions: deltaEvents.length,
        coldBuildMs: Math.round(coldBuildMs),
        incrementalBuildMs: Math.round(incrementalBuildMs),
        coldTargetBuildMs: Math.round(coldTargetBuildMs),
        incrementalEventRows,
        incrementalOutcomeRows,
        maxRssKb,
        heapUsedBytes: process.memoryUsage().heapUsed,
        pageLimit,
      })}`,
    );
  });

  const decisionActor = { principal: { personId: "owner" }, executor: null };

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

  test("cross-window decision review re-reads an earlier decision.md and fails closed when that blob is missing", async () => {
    const repoId = "repo-sqlite-cross-window";
    const decisionId = "dec_CROSSWIN";
    const factId = "F-DEADBEEF";
    const fillerCount = SQLITE_IMPORT_BATCH_SIZE + 1;
    const relationRevision = 2 + fillerCount + 1;
    const reviewRevision = relationRevision + 1;
    const proposed = compileDecisionWrite({
      decisionReviewRequirement: "off",
      event: {
        schema: "decision-event/v1",
        eventId: "ev_op_decision",
        workspaceRevision: 1,
        opId: "op_decision",
        decisionId,
        type: "decision_proposed",
        actor: decisionActor,
        source: "local",
        occurredAt: recordedAt,
        payload: {
          title: "Cross-window Decision",
          question: "Can a later review read the original decision body?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "test",
          preset: "default",
          appliesTo: { modules: ["storage"], productLines: [] },
          decisionClass: "ordinary",
          chosen: [{ id: "CH1", text: "Keep the body addressable" }],
          rejected: [{ id: "RJ1", text: "Drop the body", whyNot: "Later reviews must read it." }],
          body: "\n# Cross-window Decision\n\nThe original prose must survive the next projection window.\n",
          claims: [],
          fulfillments: [],
          relations: [],
        },
      } satisfies DecisionEventDraftV1,
      currentDecision: null,
      currentRelations: [],
      currentDocument: null,
    });
    const proposedState = reduceDecisionDocument(null, proposed.event);
    const factDraft: FactEventDraftV1 = {
      schema: "fact-event/v1",
      eventId: "ev_op_fact",
      workspaceRevision: 2,
      opId: "op_fact",
      taskId: "task_evidence",
      factId,
      type: "fact_recorded",
      actor: decisionActor,
      source: "local",
      occurredAt: recordedAt,
      payload: {
        statement: "Event-backed evidence",
        evidenceSource: "test",
        observedAt: recordedAt,
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: [],
        provenance: [
          {
            runtime: "unavailable",
            sessionId: null,
            transcriptReachability: "unavailable",
            boundAt: recordedAt,
          },
        ],
      },
    };
    const factWrite = compileFactWrite({ event: factDraft });
    const source = `decision/${decisionId}`;
    const target = `fact/${factId}`;
    const relationId = deriveRelationId({ source, target, type: "evidenced-by", direction: "directed" });
    const relationEvent = compileRelationCreatedEvent({
      record: {
        relation_id: relationId,
        source,
        target,
        type: "evidenced-by",
        direction: "directed",
        origin: "declared",
        rationale: "Cross-window decision body remains readable",
        state: "active",
        targetObservedVersion: null,
      },
      actor: decisionActor,
      source: "local",
      opId: "op_evidence",
      workspaceRevision: relationRevision,
      occurredAt: recordedAt,
    });
    const reviewed = compileDecisionWrite({
      decisionReviewRequirement: "off",
      event: {
        schema: "decision-event/v1",
        eventId: "ev_op_review",
        workspaceRevision: reviewRevision,
        opId: "op_review",
        decisionId,
        type: "decision_review_recorded",
        actor: decisionActor,
        source: "local",
        occurredAt: recordedAt,
        payload: {
          reviewId: "review-cross-window",
          reviewContentDigest: decisionReviewContentDigest(proposedState, proposed.body),
          verdict: "approved",
          reason: "Later window still reads the original decision body",
          findings: [],
          evidenceChecked: [],
          reportRef: null,
        },
      },
      currentDecision: proposedState,
      currentRelations: [],
      currentDocument: { blobSha256: proposed.event.payload.decisionDocumentClaim.sha256, body: proposed.body },
    });
    const storedRelation: EntityRelationRecord = {
      relation_id: relationId,
      source,
      target,
      type: "evidenced-by",
      direction: "directed",
      strength: "strong",
      origin: "declared",
      rationale: "Cross-window decision body remains readable",
      state: "active",
    };
    const expectedReview = projectDecisionListReview(
      reduceDecisionDocument({ ...proposedState, relations: [storedRelation] }, reviewed.event),
      decisionDocumentProse(reviewed.body),
    );
    const events = [
      persistedEvent(proposed.event),
      persistedEvent(factWrite.event),
      ...Array.from({ length: fillerCount }, (_, index) => {
        const revision = index + 3;
        return persistedEvent(makeTaskCreatedEvent(revision, `task_pad_${revision}`, `op_pad_${revision}`));
      }),
      persistedEvent(relationEvent),
      persistedEvent(reviewed.event),
    ];
    const outcomes = events.map((event) => acceptedOutcome(event.opId, event.revision));
    assert.ok(fillerCount > SQLITE_IMPORT_BATCH_SIZE);
    assert.ok(relationRevision > SQLITE_IMPORT_BATCH_SIZE);
    const baseEvents = events.slice(0, 2),
      baseOutcomes = baseEvents.map((event) => acceptedOutcome(event.opId, event.revision)),
      priorDirectory = path.join(fixture.root, "cross-window-prior");
    await seedRepository({
      repoId,
      history: "cross-window-history",
      epoch: 4,
      events: baseEvents,
      outcomes: baseOutcomes,
      blobs: [
        { sha256: proposed.event.payload.decisionDocumentClaim.sha256, body: Buffer.from(proposed.body, "utf8") },
        { sha256: factWrite.blobs[0]!.sha256, body: Buffer.from(factWrite.body, "utf8") },
      ],
    });
    const priorMetadata = await prepareSqlBaseBackup(
      {
        repoId,
        directory: priorDirectory,
        format: "v3",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
      },
      () => undefined,
      fixture.pool,
    );
    await clearSeedRepository(repoId, [
      proposed.event.payload.decisionDocumentClaim.sha256,
      factWrite.blobs[0]!.sha256,
    ]);
    const head = await seedRepository({
      repoId,
      history: "cross-window-history",
      epoch: 4,
      events,
      outcomes,
      blobs: [
        { sha256: proposed.event.payload.decisionDocumentClaim.sha256, body: Buffer.from(proposed.body, "utf8") },
        { sha256: factWrite.blobs[0]!.sha256, body: Buffer.from(factWrite.body, "utf8") },
        { sha256: reviewed.event.payload.decisionDocumentClaim.sha256, body: Buffer.from(reviewed.body, "utf8") },
      ],
    });
    const directory = path.join(fixture.root, "cross-window-v4-split");
    const incrementalQueries: { sql: string; params: readonly unknown[]; rowCount: number }[] = [];
    const metadata = await prepareSqlBaseBackup(
      {
        repoId,
        directory,
        format: "v4",
        mode: "split",
        storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
        priorSqliteBaseBackupDirectory: path.join(priorDirectory, "payload"),
      },
      () => undefined,
      observePool(fixture.pool, (sql, params, rowCount) => incrementalQueries.push({ sql, params, rowCount })),
    );
    const crossWindowBlobReads = incrementalQueries.filter(
      (query) =>
        /SELECT\b[^]*\bbody\b[^]*\bFROM ha_content_blobs\b/u.test(query.sql) &&
        query.params[2] === proposed.event.payload.decisionDocumentClaim.sha256,
    );
    assert.equal(priorMetadata.position.revision, 2);
    assert.ok(
      crossWindowBlobReads.length > 0,
      "incremental projection catches up using PostgreSQL fallback for an earlier-window blob",
    );
    assert.deepEqual(metadata.position, {
      history: "cross-window-history",
      sequence: reviewRevision,
      revision: reviewRevision,
    });
    const payload = path.join(directory, "payload");
    const projectionPath = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite");
    assertSealedSqlite(projectionPath);
    assert.equal(typeof (await installLikeOldEdge(payload, metadata, head.headDigest)), "string");
    const projection = new DatabaseSync(sqliteDatabasePath(projectionPath), { readOnly: true });
    try {
      const meta = projection.prepare("SELECT watermark FROM projection_meta WHERE singleton=1").get() as {
        readonly watermark: number;
      };
      assert.equal(Number(meta.watermark), metadata.position.revision);
      const reviewRow = projection
        .prepare("SELECT value_json FROM decision_review_event WHERE decision_id=?")
        .get(decisionId) as { readonly value_json: string };
      const storedReview = JSON.parse(reviewRow.value_json) as {
        readonly reviewId: string;
        readonly verdict: string;
        readonly reason: string;
        readonly reviewContentDigest: string;
      };
      assert.equal(storedReview.reviewId, "review-cross-window");
      assert.equal(storedReview.verdict, "approved");
      assert.equal(storedReview.reason, "Later window still reads the original decision body");
      assert.equal(storedReview.reviewContentDigest, reviewed.event.payload.reviewContentDigest);
      const summary = projection
        .prepare("SELECT review_summary_json FROM decision WHERE decision_id=?")
        .get(decisionId) as { readonly review_summary_json: string };
      assert.deepEqual(JSON.parse(summary.review_summary_json), expectedReview);
    } finally {
      projection.close();
    }

    const missingRepoId = "repo-sqlite-missing-blob";
    const missing = compileDecisionWrite({
      decisionReviewRequirement: "off",
      event: {
        schema: "decision-event/v1",
        eventId: "ev_op_missing",
        workspaceRevision: 1,
        opId: "op_missing",
        decisionId: "dec_MISSING",
        type: "decision_proposed",
        actor: decisionActor,
        source: "local",
        occurredAt: recordedAt,
        payload: {
          title: "Missing Blob Decision",
          question: "What happens when the referenced body is absent?",
          riskTier: "low",
          urgency: "low",
          vertical: "test",
          preset: "default",
          appliesTo: { modules: ["storage"], productLines: [] },
          decisionClass: "ordinary",
          chosen: [{ id: "CH1", text: "Fail closed" }],
          rejected: [{ id: "RJ1", text: "Invent the body", whyNot: "A missing blob is not recoverable." }],
          body: "\n# Missing Blob Decision\n\nThis body is intentionally absent from PostgreSQL.\n",
          claims: [],
          fulfillments: [],
          relations: [],
        },
      },
      currentDecision: null,
      currentRelations: [],
      currentDocument: null,
    });
    await seedRepository({
      repoId: missingRepoId,
      history: "missing-blob-history",
      epoch: 6,
      events: [persistedEvent(missing.event)],
      outcomes: [acceptedOutcome(missing.event.opId, missing.event.workspaceRevision)],
      blobs: [],
    });
    await assert.rejects(
      () =>
        prepareSqlBaseBackup(
          {
            repoId: missingRepoId,
            directory: path.join(fixture.root, "missing-blob-v4-split"),
            format: "v4",
            mode: "split",
            storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          },
          () => undefined,
          fixture.pool,
        ),
      (error: unknown) => {
        assert.ok(error instanceof TaskEventStoreError);
        assert.match(error.message, /missing/u);
        return true;
      },
    );
  });
});

describe("pg-attach-migration-watermarks", () => {
  const eventMigrationNames = attachMigrationRegistry
    .filter((entry) => entry.kind === "event-migration")
    .map(({ name }) => name);

  function spyReadBatch(store: ReturnType<typeof makePgCanonicalEventStore>) {
    const calls = { count: 0, scannedRevisions: [] as number[] };
    const spied = {
      ...store,
      readBatch: (cursor: string | null, maxItems: number) => {
        calls.count += 1;
        const batch = store.readBatch(cursor, maxItems);
        calls.scannedRevisions.push(...batch.events.map(({ workspaceRevision }) => workspaceRevision));
        return batch;
      },
    };
    return { spied, calls };
  }

  test(
    "PG attach-migration scan watermarks persist across restarts, scan incrementally, enforce RLS/read-only, and degrade safely on 42P01 expand window",
    { timeout: 120_000 },
    async () => {
      const fixture = await pgRuntimeFixture(),
        workDir = mkdtempSync(path.join(tmpdir(), "ha-pg-attach-wm-")),
        { roles } = POSTGRES_SCOPE_SCHEMA_CONTRACT,
        repoId = "pg-attach-wm-repo",
        scopeA = { tenantId: "tenant-wm-a", projectId: "project-wm-a", policyEpoch: 1, readers: ["reader-a"] },
        scopeB = { tenantId: "tenant-wm-b", projectId: "project-wm-b", policyEpoch: 1, readers: ["reader-b"] };
      initRepo(workDir);
      const sqliteHelper = makeTaskEventStore({ repoId, rootDir: workDir });

      const openStore = (scope = scopeA, mutable = true) =>
        makePgCanonicalEventStore({
          storage: { backend: "postgres", connectionString: fixture.connectionString, scope },
          repoId,
          rootDir: workDir,
          mutable,
          writerFence: () => ({ repoId, holderId: "pg-wm-writer", epoch: 1 }),
        });

      try {
        // Seed 3 historical events in PostgreSQL via least-privilege ha_runtime.
        const seedStore = openStore(scopeA);
        try {
          seedStore.append(docBundle(sqliteHelper, "event-1\n", 1, "op-wm-1", "harness/doc-1.md"));
          seedStore.append(docBundle(sqliteHelper, "event-2\n", 2, "op-wm-2", "harness/doc-2.md"));
          seedStore.append(docBundle(sqliteHelper, "event-3\n", 3, "op-wm-3", "harness/doc-3.md"));

          // 1st attach: scans revisions 1..3 and persists watermarks at revision 3.
          const first = spyReadBatch(seedStore);
          const firstReport = applyAttachMigrations({ store: first.spied });
          assert.deepEqual(firstReport.applied, []);
          assert.equal(first.calls.count, 1);
          assert.deepEqual(first.calls.scannedRevisions, [1, 2, 3]);

          const persisted = seedStore.readAttachMigrationScanWatermarks!();
          assert.ok(eventMigrationNames.length > 0);
          for (const name of eventMigrationNames) {
            assert.equal(persisted.get(name), 3, `expected persisted watermark=3 for ${name}`);
          }
        } finally {
          await seedStore.drain();
        }

        // 2nd attach (fresh store simulating Pure Center restart): 0 readBatch queries!
        const secondStore = openStore(scopeA);
        try {
          const second = spyReadBatch(secondStore);
          const secondReport = applyAttachMigrations({ store: second.spied });
          assert.deepEqual(secondReport.applied, []);
          assert.equal(second.calls.count, 0, "second attach with no new events must issue 0 readBatch calls");
          assert.deepEqual(second.calls.scannedRevisions, []);

          // Monotonic GREATEST guard: attempting to write a lower revision must not regress watermark.
          secondStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 1 }]);
          assert.equal(secondStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 3);
        } finally {
          await secondStore.drain();
        }

        // 3rd attach (negative control): append 1 new event (rev 4), reopen -> scans ONLY [4].
        const thirdStore = openStore(scopeA);
        try {
          thirdStore.append(docBundle(sqliteHelper, "event-4\n", 4, "op-wm-4", "harness/doc-4.md"));
          const third = spyReadBatch(thirdStore);
          const thirdReport = applyAttachMigrations({ store: third.spied });
          assert.deepEqual(thirdReport.applied, []);
          assert.equal(third.calls.count, 1, "incremental attach must issue 1 readBatch for new revision");
          assert.deepEqual(third.calls.scannedRevisions, [4], "incremental attach must scan ONLY revision 4");
          for (const name of eventMigrationNames) {
            assert.equal(thirdStore.readAttachMigrationScanWatermarks!().get(name), 4);
          }
        } finally {
          await thirdStore.drain();
        }

        // Read-only store must allow reads and reject watermark writes with invalid_write_plan.
        const readOnlyStore = openStore(scopeA, false);
        try {
          assert.equal(readOnlyStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 4);
          assert.throws(
            () =>
              readOnlyStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 5 }]),
            (error: unknown) => error instanceof TaskEventStoreError && error.code === "invalid_write_plan",
          );
        } finally {
          await readOnlyStore.drain();
        }

        // Multi-tenant RLS isolation: tenant-b cannot observe tenant-a watermarks and writes independently.
        const tenantBStore = openStore(scopeB);
        try {
          assert.equal(tenantBStore.readAttachMigrationScanWatermarks!().size, 0);
          tenantBStore.recordAttachMigrationScanWatermarks!([{ migration: eventMigrationNames[0]!, revision: 1 }]);
          assert.equal(tenantBStore.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 1);
        } finally {
          await tenantBStore.drain();
        }
        const verifyTenantA = openStore(scopeA, false);
        try {
          assert.equal(verifyTenantA.readAttachMigrationScanWatermarks!().get(eventMigrationNames[0]!), 4);
        } finally {
          await verifyTenantA.drain();
        }

        // Online expand-window negative control 1: missing table (42P01) before ha migrate pg runs.
        await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
        try {
          await fixture.adminPool.query("DROP TABLE ha_attach_migration_watermarks");
        } finally {
          await fixture.adminPool.query("RESET ROLE");
        }

        const missingCheck = await migratePostgresSchema({
          connectionString: fixture.managementConnectionString,
          mode: "check",
        });
        assert.equal(missingCheck.ok, false);
        assert.ok(missingCheck.inspection.missingTables.includes("ha_attach_migration_watermarks"));

        // ha_runtime startup and applyAttachMigrations degrade gracefully on 42P01 without crashing.
        const expandMissingStore = openStore(scopeA);
        try {
          assert.equal(expandMissingStore.readAttachMigrationScanWatermarks!().size, 0);
          const expandSpy = spyReadBatch(expandMissingStore);
          const expandReport = applyAttachMigrations({ store: expandSpy.spied });
          assert.deepEqual(expandReport.applied, []);
          assert.equal(expandSpy.calls.count, 1);
          assert.deepEqual(expandSpy.calls.scannedRevisions, [1, 2, 3, 4]);
        } finally {
          await expandMissingStore.drain();
        }

        // Online expand-window negative control 2: table exists WITH RLS, but ha_runtime grants not applied yet.
        await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
        try {
          await fixture.adminPool.query(`CREATE TABLE ha_attach_migration_watermarks (
            tenant_id text NOT NULL,
            project_id text NOT NULL,
            repo_id text NOT NULL,
            migration_name text NOT NULL,
            scanned_revision bigint NOT NULL CHECK (scanned_revision >= 0),
            readers text[] NOT NULL DEFAULT '{}',
            policy_epoch bigint NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (tenant_id, project_id, repo_id, migration_name)
          )`);
          for (const stmt of postgresScopeRlsStatements("ha_attach_migration_watermarks", { ifNotExists: true })) {
            await fixture.adminPool.query(stmt);
          }
        } finally {
          await fixture.adminPool.query("RESET ROLE");
        }

        const expandNoGrantStore = openStore(scopeA);
        try {
          assert.equal(expandNoGrantStore.readAttachMigrationScanWatermarks!().size, 0);
          const noGrantSpy = spyReadBatch(expandNoGrantStore);
          applyAttachMigrations({ store: noGrantSpy.spied });
          assert.deepEqual(noGrantSpy.calls.scannedRevisions, [1, 2, 3, 4]);
        } finally {
          await expandNoGrantStore.drain();
        }

        // Security negative control: if table exists WITHOUT RLS, runtime startup MUST still fail closed!
        await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
        try {
          await fixture.adminPool.query(
            "DROP POLICY ha_attach_migration_watermarks_scope_policy ON ha_attach_migration_watermarks",
          );
        } finally {
          await fixture.adminPool.query("RESET ROLE");
        }
        assert.throws(
          () => openStore(scopeA),
          (error: unknown) =>
            error instanceof Error &&
            (error as { code?: string }).code === "pg_schema_migration_required" &&
            error.message.includes("ha_attach_migration_watermarks"),
        );

        // Applying online migration restores RLS + grants, and restart scanning drops back to 0 readBatch calls.
        const repaired = await migratePostgresSchema({
          connectionString: fixture.managementConnectionString,
          mode: "apply",
        });
        assert.equal(repaired.ok, true);
        assert.equal(repaired.migrationRequired, false);

        const postMigFirst = openStore(scopeA);
        try {
          const spy1 = spyReadBatch(postMigFirst);
          applyAttachMigrations({ store: spy1.spied });
          assert.deepEqual(spy1.calls.scannedRevisions, [1, 2, 3, 4]);
        } finally {
          await postMigFirst.drain();
        }

        const postMigSecond = openStore(scopeA);
        try {
          const spy2 = spyReadBatch(postMigSecond);
          applyAttachMigrations({ store: spy2.spied });
          assert.equal(spy2.calls.count, 0, "after migration, second attach must perform 0 readBatch calls");
        } finally {
          await postMigSecond.drain();
        }
      } finally {
        await sqliteHelper.drain();
        await fixture.pool.end();
        await fixture.close();
        removeTempRepository(workDir);
      }
    },
  );
});
